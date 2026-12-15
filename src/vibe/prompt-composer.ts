import { t } from '../i18n';
import type { TerminalPane } from '../terminal/terminal-pane';
import type { AppSettings } from '../types';
import { quotePathForShell } from './media-drop';
import { listProjectFiles, saveClipboardImage } from './vibe-bridge';

const HISTORY_KEY = 'cajuterm:prompt-history';
const MAX_HISTORY = 50;

export interface VariableContext {
  pane: TerminalPane | null;
  getBranch?: () => string;
}

export async function expandPromptVariables(
  template: string,
  ctx: VariableContext
): Promise<string> {
  if (!template.includes('{{')) return template;
  let clipboardText = '';
  if (template.includes('{{clipboard}}')) {
    clipboardText = await navigator.clipboard.readText().catch(() => '');
  }
  const selection = ctx.pane?.getSelectionText() ?? '';
  const cwd = ctx.pane?.cwd ?? '';
  const branch = ctx.getBranch?.() ?? '';

  return template
    .replace(/\{\{clipboard\}\}/g, clipboardText)
    .replace(/\{\{selection\}\}/g, selection)
    .replace(/\{\{cwd\}\}/g, cwd)
    .replace(/\{\{branch\}\}/g, branch);
}

interface SpeechRecLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechCtor = new () => SpeechRecLike;

function getSpeechCtor(): SpeechCtor | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function' ? (ctor as SpeechCtor) : null;
}

export interface PromptComposerOptions {
  root: HTMLElement;
  getSettings: () => AppSettings;
  getBranch: () => string;
  onToast: (msg: string, kind?: 'success' | 'error') => void;
  onSendFeedback?: () => void;
}

export class PromptComposer {
  private opts: PromptComposerOptions;
  private overlayEl: HTMLDivElement;
  private targetEl: HTMLSpanElement;
  private textareaEl: HTMLTextAreaElement;
  private mentionEl: HTMLDivElement;
  private countEl: HTMLSpanElement;
  private voiceBtn: HTMLButtonElement;
  private sendBtn: HTMLButtonElement;
  private insertBtn: HTMLButtonElement;
  private clipBtn: HTMLButtonElement;
  private closeBtn: HTMLButtonElement;

  private activePane: TerminalPane | null = null;
  private drafts = new Map<string, string>();
  private history: string[] = [];
  private historyIdx = -1;
  private historyScratch = '';

  private mentionQueryStart = -1;
  private mentionItems: string[] = [];
  private mentionSelected = 0;
  private mentionDebounce: number | null = null;

  private recognition: SpeechRecLike | null = null;
  private listening = false;
  private openState = false;

  constructor(opts: PromptComposerOptions) {
    this.opts = opts;
    this.history = this.loadHistory();

    this.overlayEl = document.createElement('div');
    this.overlayEl.className = 'composer-overlay hidden';
    this.overlayEl.setAttribute('role', 'dialog');

    const header = document.createElement('div');
    header.className = 'composer-header';

    const title = document.createElement('span');
    title.className = 'composer-title';
    title.textContent = t('vibe.composerTitle', this.lang());

    this.targetEl = document.createElement('span');
    this.targetEl.className = 'composer-target';

    const spacer = document.createElement('span');
    spacer.className = 'composer-spacer';

    this.countEl = document.createElement('span');
    this.countEl.className = 'composer-hint';

    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.className = 'composer-btn';
    this.closeBtn.textContent = '✕';
    this.closeBtn.addEventListener('click', () => this.close());

    header.append(title, this.targetEl, spacer, this.countEl, this.closeBtn);

    const body = document.createElement('div');
    body.className = 'composer-body';

    this.textareaEl = document.createElement('textarea');
    this.textareaEl.className = 'composer-textarea';
    this.textareaEl.spellcheck = false;

    this.mentionEl = document.createElement('div');
    this.mentionEl.className = 'composer-mention-popup hidden';

    body.append(this.mentionEl, this.textareaEl);

    const footer = document.createElement('div');
    footer.className = 'composer-footer';

    const varsHint = document.createElement('span');
    varsHint.className = 'composer-hint';
    varsHint.textContent = t('vibe.composerVarsHint', this.lang());

    const fSpacer = document.createElement('span');
    fSpacer.className = 'composer-spacer';

    this.clipBtn = document.createElement('button');
    this.clipBtn.type = 'button';
    this.clipBtn.className = 'composer-btn';
    this.clipBtn.addEventListener('click', () => void this.pasteFromClipboardIntoComposer());

    this.voiceBtn = document.createElement('button');
    this.voiceBtn.type = 'button';
    this.voiceBtn.className = 'composer-btn';
    if (!getSpeechCtor()) {
      this.voiceBtn.style.display = 'none';
    }
    this.voiceBtn.addEventListener('click', () => this.toggleVoice());

    this.insertBtn = document.createElement('button');
    this.insertBtn.type = 'button';
    this.insertBtn.className = 'composer-btn';
    this.insertBtn.addEventListener('click', () => void this.submit(false));

    this.sendBtn = document.createElement('button');
    this.sendBtn.type = 'button';
    this.sendBtn.className = 'composer-btn composer-btn-primary';
    this.sendBtn.addEventListener('click', () => void this.submit(true));

    footer.append(varsHint, fSpacer, this.clipBtn, this.voiceBtn, this.insertBtn, this.sendBtn);
    this.overlayEl.append(header, body, footer);
    opts.root.appendChild(this.overlayEl);

    this.textareaEl.addEventListener('input', () => {
      this.saveCurrentDraft();
      this.updateCount();
      this.scheduleMentionCheck();
    });

    this.textareaEl.addEventListener('keydown', (ev) => this.handleKeydown(ev));
    this.textareaEl.addEventListener('paste', (ev) => this.handlePasteImage(ev));

    this.refreshLabels();
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public open(pane: TerminalPane, initialText?: string): void {
    this.activePane = pane;
    this.openState = true;
    this.historyIdx = -1;
    this.refreshLabels();

    if (initialText !== undefined) {
      this.textareaEl.value = initialText;
      this.drafts.set(pane.paneId, initialText);
    } else {
      this.textareaEl.value = this.drafts.get(pane.paneId) ?? '';
    }

    this.targetEl.textContent = `${t('vibe.composerTarget', this.lang())} ${pane.title || pane.profile.name}`;
    this.updateCount();
    this.hideMentions();
    this.overlayEl.classList.remove('hidden');

    requestAnimationFrame(() => {
      this.textareaEl.focus();
      const len = this.textareaEl.value.length;
      this.textareaEl.setSelectionRange(len, len);
    });
  }

  public close(): void {
    if (!this.openState) return;
    this.saveCurrentDraft();
    this.stopVoice();
    this.hideMentions();
    this.openState = false;
    this.overlayEl.classList.add('hidden');
    this.activePane?.focus();
  }

  public toggle(pane: TerminalPane): void {
    if (this.openState) this.close();
    else this.open(pane);
  }

  public insertToken(token: string): void {
    if (!token) return;
    const ta = this.textareaEl;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, start);
    const after = ta.value.slice(end);
    const padBefore = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const next = `${before}${padBefore}${token} ${after}`;
    ta.value = next;
    const caret = before.length + padBefore.length + token.length + 1;
    ta.setSelectionRange(caret, caret);
    this.saveCurrentDraft();
    this.updateCount();
    ta.focus();
  }

  private lang(): string {
    return this.opts.getSettings().language;
  }

  private refreshLabels(): void {
    const l = this.lang();
    this.textareaEl.placeholder = t('vibe.composerPlaceholder', l);
    this.sendBtn.textContent = t('vibe.composerSend', l);
    this.insertBtn.textContent = t('vibe.composerInsert', l);
    this.clipBtn.textContent = `📎 ${t('vibe.composerPasteClip', l)}`;
    this.closeBtn.title = t('vibe.composerClose', l);
    this.voiceBtn.textContent = this.listening
      ? `🎙 ${t('vibe.composerVoiceListening', l)}`
      : `🎙 ${t('vibe.composerVoice', l)}`;
  }

  private saveCurrentDraft(): void {
    if (this.activePane) {
      this.drafts.set(this.activePane.paneId, this.textareaEl.value);
    }
  }

  private updateCount(): void {
    const val = this.textareaEl.value;
    const lines = val ? val.split(/\r?\n/).length : 0;
    this.countEl.textContent = `${lines}L · ${val.length}c`;
  }

  private handleKeydown(ev: KeyboardEvent): void {
    if (this.mentionEl && !this.mentionEl.classList.contains('hidden') && this.mentionItems.length > 0) {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        this.mentionSelected = (this.mentionSelected + 1) % this.mentionItems.length;
        this.renderMentions();
        return;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        this.mentionSelected =
          (this.mentionSelected - 1 + this.mentionItems.length) % this.mentionItems.length;
        this.renderMentions();
        return;
      }
      if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.ctrlKey)) {
        ev.preventDefault();
        this.applyMention(this.mentionItems[this.mentionSelected]);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.hideMentions();
        return;
      }
    }

    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      this.close();
      return;
    }

    if (ev.ctrlKey && ev.key === 'Enter') {
      ev.preventDefault();
      void this.submit(!ev.shiftKey);
      return;
    }

    if (ev.altKey && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
      ev.preventDefault();
      this.stepHistory(ev.key === 'ArrowUp' ? -1 : 1);
    }
  }

  private stepHistory(dir: -1 | 1): void {
    if (this.history.length === 0) return;
    if (this.historyIdx === -1) {
      this.historyScratch = this.textareaEl.value;
    }
    if (dir < 0) {
      this.historyIdx =
        this.historyIdx === -1 ? this.history.length - 1 : Math.max(0, this.historyIdx - 1);
      this.textareaEl.value = this.history[this.historyIdx];
    } else {
      if (this.historyIdx === -1) return;
      if (this.historyIdx >= this.history.length - 1) {
        this.historyIdx = -1;
        this.textareaEl.value = this.historyScratch;
      } else {
        this.historyIdx++;
        this.textareaEl.value = this.history[this.historyIdx];
      }
    }
    this.saveCurrentDraft();
    this.updateCount();
  }

  private async submit(sendEnter: boolean): Promise<void> {
    const pane = this.activePane;
    const raw = this.textareaEl.value;
    if (!pane || !raw.trim()) return;

    const resolved = await expandPromptVariables(raw, {
      pane,
      getBranch: this.opts.getBranch,
    });

    this.pushHistory(raw);
    this.drafts.delete(pane.paneId);
    this.textareaEl.value = '';
    this.stopVoice();
    this.hideMentions();
    this.openState = false;
    this.overlayEl.classList.add('hidden');
    this.opts.onSendFeedback?.();
    pane.pastePrompt(resolved, sendEnter);
  }

  private scheduleMentionCheck(): void {
    if (this.mentionDebounce !== null) {
      window.clearTimeout(this.mentionDebounce);
    }
    this.mentionDebounce = window.setTimeout(() => {
      this.mentionDebounce = null;
      void this.checkMentionTrigger();
    }, 120);
  }

  private async checkMentionTrigger(): Promise<void> {
    const pane = this.activePane;
    if (!pane || !pane.cwd) {
      this.hideMentions();
      return;
    }
    const caret = this.textareaEl.selectionStart ?? 0;
    const before = this.textareaEl.value.slice(0, caret);
    const m = /(?:^|\s)@([^\s@]{0,80})$/.exec(before);
    if (!m) {
      this.hideMentions();
      return;
    }
    this.mentionQueryStart = before.length - m[1].length - 1;
    const files = await listProjectFiles(pane.cwd, m[1], 25);
    if (!this.openState || files.length === 0) {
      this.hideMentions();
      return;
    }
    this.mentionItems = files;
    this.mentionSelected = 0;
    this.renderMentions();
  }

  private renderMentions(): void {
    this.mentionEl.innerHTML = '';
    this.mentionEl.classList.remove('hidden');
    this.mentionItems.forEach((rel, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `composer-mention-item${idx === this.mentionSelected ? ' selected' : ''}`;
      btn.textContent = `@${rel}`;
      btn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        this.applyMention(rel);
      });
      this.mentionEl.appendChild(btn);
    });
  }

  private applyMention(relPath: string): void {
    if (this.mentionQueryStart < 0) return;
    const ta = this.textareaEl;
    const caret = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, this.mentionQueryStart);
    const after = ta.value.slice(caret);
    const token = `@${relPath} `;
    ta.value = `${before}${token}${after}`;
    const nextPos = before.length + token.length;
    ta.setSelectionRange(nextPos, nextPos);
    this.hideMentions();
    this.saveCurrentDraft();
    this.updateCount();
    ta.focus();
  }

  private hideMentions(): void {
    this.mentionQueryStart = -1;
    this.mentionItems = [];
    this.mentionEl.classList.add('hidden');
    this.mentionEl.innerHTML = '';
  }

  private handlePasteImage(ev: ClipboardEvent): void {
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (!file) continue;
        ev.preventDefault();
        void this.saveImageBlobAndInsert(file);
        return;
      }
    }
  }

  private async pasteFromClipboardIntoComposer(): Promise<void> {
    const cb = navigator.clipboard;
    if (typeof cb.read === 'function') {
      try {
        const items = await cb.read();
        for (const item of items) {
          const imgType = item.types.find((tp) => tp.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            await this.saveImageBlobAndInsert(blob);
            return;
          }
        }
      } catch {
        // Fallback para texto
      }
    }
    const text = await cb.readText().catch(() => '');
    if (text) this.insertToken(text);
  }

  private async saveImageBlobAndInsert(blob: Blob): Promise<void> {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(typeof r.result === 'string' ? r.result : '');
        r.onerror = () => reject(r.error ?? new Error('FileReader'));
        r.readAsDataURL(blob);
      });
      if (!dataUrl) return;
      const saved = await saveClipboardImage(dataUrl);
      this.insertToken(quotePathForShell(saved));
      this.opts.onToast(`${t('vibe.clipSaved', this.lang())} ${saved}`);
    } catch (err) {
      this.opts.onToast(`${t('vibe.clipError', this.lang())} ${String(err)}`, 'error');
    }
  }

  private toggleVoice(): void {
    if (this.listening) {
      this.stopVoice();
      return;
    }
    const Ctor = getSpeechCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = this.lang();
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const last = ev.results[ev.results.length - 1];
      const txt = last?.[0]?.transcript?.trim();
      if (txt) this.insertToken(txt);
    };
    rec.onend = () => {
      this.listening = false;
      this.voiceBtn.classList.remove('composer-btn-listening');
      this.refreshLabels();
    };
    rec.onerror = () => {
      this.stopVoice();
    };
    this.recognition = rec;
    this.listening = true;
    this.voiceBtn.classList.add('composer-btn-listening');
    this.refreshLabels();
    try {
      rec.start();
    } catch {
      this.stopVoice();
    }
  }

  private stopVoice(): void {
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // noop
      }
      this.recognition = null;
    }
    this.listening = false;
    this.voiceBtn.classList.remove('composer-btn-listening');
    this.refreshLabels();
  }

  private loadHistory(): string[] {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private pushHistory(entry: string): void {
    const trimmed = entry.trim();
    if (!trimmed) return;
    const deduped = this.history.filter((h) => h !== trimmed);
    deduped.push(trimmed);
    this.history = deduped.slice(-MAX_HISTORY);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(this.history));
    } catch {
      // Storage cheio
    }
  }
}
