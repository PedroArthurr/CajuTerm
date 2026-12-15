import { t } from '../i18n';
import type { WorkspaceManager } from '../terminal/workspace';
import type { AppSettings } from '../types';
import type { ConfirmOptions } from '../ui/confirm-modal';
import type { AgentMonitor } from './agent-monitor';
import { sendContextToAgent } from './pane-pipe';
import type { PromptComposer } from './prompt-composer';
import {
  gitCheckpointCreate,
  gitCheckpointList,
  gitCheckpointRestore,
  gitDiffFile,
  gitDiffFiles,
  gitStatusSummary,
  onGitChanged,
  watchGitRepo,
  type GitDiffFileSummary,
  type GitStatusSummary,
} from './vibe-bridge';

export interface GitHudOptions {
  statusEl: HTMLElement;
  drawerRoot: HTMLElement;
  workspace: WorkspaceManager;
  agentMonitor: AgentMonitor;
  composer: PromptComposer;
  getSettings: () => AppSettings;
  confirm: (opts: ConfirmOptions) => void;
  onToast: (msg: string, kind?: 'success' | 'error') => void;
}

export class GitHudController {
  private opts: GitHudOptions;
  private currentCwd = '';
  private currentSummary: GitStatusSummary | null = null;
  private refreshSeq = 0;

  private drawerEl: HTMLDivElement;
  private filesEl: HTMLDivElement;
  private diffEl: HTMLDivElement;
  private drawerTitleEl: HTMLSpanElement;
  private sendDiffBtn: HTMLButtonElement;
  private citeBtn: HTMLButtonElement;

  private drawerOpen = false;
  private diffFiles: GitDiffFileSummary[] = [];
  private selectedFile = '';
  private selectedDiffText = '';
  private unlistenGit: (() => void) | null = null;

  constructor(opts: GitHudOptions) {
    this.opts = opts;

    this.drawerEl = document.createElement('div');
    this.drawerEl.className = 'vibe-diff-drawer hidden';
    this.drawerEl.setAttribute('role', 'dialog');

    const header = document.createElement('div');
    header.className = 'vibe-diff-header';

    this.drawerTitleEl = document.createElement('span');
    this.drawerTitleEl.style.fontWeight = '700';

    const spacer = document.createElement('span');
    spacer.style.flex = '1';

    this.citeBtn = document.createElement('button');
    this.citeBtn.type = 'button';
    this.citeBtn.className = 'composer-btn';
    this.citeBtn.addEventListener('click', () => this.citeCurrentFileInComposer());

    this.sendDiffBtn = document.createElement('button');
    this.sendDiffBtn.type = 'button';
    this.sendDiffBtn.className = 'composer-btn composer-btn-primary';
    this.sendDiffBtn.addEventListener('click', () => void this.sendCurrentDiffToAgent());

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'composer-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => this.closeDrawer());

    header.append(this.drawerTitleEl, spacer, this.citeBtn, this.sendDiffBtn, closeBtn);

    const body = document.createElement('div');
    body.className = 'vibe-diff-body';

    this.filesEl = document.createElement('div');
    this.filesEl.className = 'vibe-diff-files';

    this.diffEl = document.createElement('div');
    this.diffEl.className = 'vibe-diff-content';

    body.append(this.filesEl, this.diffEl);
    this.drawerEl.append(header, body);
    opts.drawerRoot.appendChild(this.drawerEl);

    void onGitChanged((repoRoot) => {
      if (this.currentSummary?.isRepo && this.currentSummary.repoRoot === repoRoot) {
        void this.refresh(this.currentCwd);
        if (this.drawerOpen) {
          void this.reloadDiffDrawer();
        }
      }
    }).then((fn) => {
      this.unlistenGit = fn;
    });
  }

  public dispose(): void {
    this.unlistenGit?.();
    this.unlistenGit = null;
  }

  public isDrawerOpen(): boolean {
    return this.drawerOpen;
  }

  public closeDrawer(): void {
    this.drawerOpen = false;
    this.drawerEl.classList.add('hidden');
    this.opts.workspace.getActivePane()?.focus();
  }

  public getCurrentBranch(): string {
    return this.currentSummary?.isRepo ? this.currentSummary.branch : '';
  }

  public async refresh(cwd?: string | null): Promise<void> {
    const enabled = this.opts.getSettings().vibe?.gitHudEnabled !== false;
    const targetCwd = (cwd ?? this.opts.workspace.getActivePane()?.cwd ?? '').trim();
    if (!enabled || !targetCwd) {
      this.currentCwd = '';
      this.currentSummary = null;
      this.renderStatusPill();
      return;
    }

    this.currentCwd = targetCwd;
    const seq = ++this.refreshSeq;
    const [summary] = await Promise.all([
      gitStatusSummary(targetCwd),
      watchGitRepo(targetCwd),
    ]);
    if (seq !== this.refreshSeq) return;
    this.currentSummary = summary;
    this.renderStatusPill();
  }

  public async createCheckpoint(): Promise<void> {
    const cwd = this.currentCwd || this.opts.workspace.getActivePane()?.cwd || '';
    if (!cwd) return;
    const l = this.lang();
    try {
      const cp = await gitCheckpointCreate(cwd);
      this.opts.onToast(`${t('vibe.gitCheckpointOk', l)} ${cp.shortHash}`, 'success');
    } catch (err) {
      this.opts.onToast(String(err), 'error');
    }
  }

  public async promptRevertCheckpoint(): Promise<void> {
    const cwd = this.currentCwd || this.opts.workspace.getActivePane()?.cwd || '';
    if (!cwd) return;
    const l = this.lang();
    const list = await gitCheckpointList(cwd);
    if (list.length === 0) {
      this.opts.onToast(t('vibe.gitNoCheckpoints', l), 'error');
      return;
    }

    // Se houver 1 ou vários, abre seletor rápido e depois confirma
    const picked = await new Promise<(typeof list)[0] | null>((resolve) => {
      if (list.length === 1) {
        resolve(list[0]);
        return;
      }
      const overlay = document.createElement('div');
      overlay.className = 'agent-picker-overlay';
      const card = document.createElement('div');
      card.className = 'agent-picker-card';
      const title = document.createElement('div');
      title.className = 'agent-picker-title';
      title.textContent = t('vibe.gitRevertTitle', l);
      card.appendChild(title);

      const close = (cp: (typeof list)[0] | null) => {
        window.removeEventListener('keydown', onKey, true);
        overlay.remove();
        resolve(cp);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          close(null);
        }
      };
      window.addEventListener('keydown', onKey, true);
      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) close(null);
      });

      for (const cp of list.slice(0, 8)) {
        const dt = cp.createdAt ? new Date(cp.createdAt * 1000).toLocaleTimeString() : '';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-picker-opt';
        btn.textContent = `${cp.shortHash} · ${dt} — ${cp.label}`;
        btn.addEventListener('click', () => close(cp));
        card.appendChild(btn);
      }
      overlay.appendChild(card);
      document.body.appendChild(overlay);
    });

    if (!picked) return;
    this.opts.confirm({
      title: t('vibe.gitRevertTitle', l),
      message: t('vibe.gitRevertConfirm', l),
      preview: `${picked.shortHash} — ${picked.label}`,
      danger: true,
      onConfirm: () => {
        void gitCheckpointRestore(cwd, picked.refName)
          .then(() => {
            this.opts.onToast(`${t('vibe.gitReverted', l)} ${picked.shortHash}`, 'success');
            void this.refresh(cwd);
          })
          .catch((err) => this.opts.onToast(String(err), 'error'));
      },
    });
  }

  public async openDiffDrawer(): Promise<void> {
    const cwd = this.currentCwd || this.opts.workspace.getActivePane()?.cwd || '';
    if (!cwd) return;
    this.drawerOpen = true;
    this.drawerEl.classList.remove('hidden');
    await this.reloadDiffDrawer();
  }

  private lang(): string {
    return this.opts.getSettings().language;
  }

  private renderStatusPill(): void {
    const el = this.opts.statusEl;
    const s = this.currentSummary;
    if (!s || !s.isRepo) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const l = this.lang();
    el.classList.remove('hidden');
    el.innerHTML = '';

    const branchSpan = document.createElement('span');
    const counts: string[] = [];
    if (s.staged > 0) counts.push(`+${s.staged}`);
    if (s.modified > 0) counts.push(`~${s.modified}`);
    if (s.untracked > 0) counts.push(`?${s.untracked}`);
    const countText = counts.length > 0 ? ` ${counts.join(' ')}` : '';
    branchSpan.textContent = `🌿 ${s.branch}${countText}`;

    const cpBtn = document.createElement('button');
    cpBtn.type = 'button';
    cpBtn.className = 'status-git-btn';
    cpBtn.textContent = `📸 ${t('vibe.gitCheckpoint', l)}`;
    cpBtn.addEventListener('click', () => void this.createCheckpoint());

    const revBtn = document.createElement('button');
    revBtn.type = 'button';
    revBtn.className = 'status-git-btn';
    revBtn.textContent = `↶ ${t('vibe.gitRevert', l)}`;
    revBtn.addEventListener('click', () => void this.promptRevertCheckpoint());

    const diffBtn = document.createElement('button');
    diffBtn.type = 'button';
    diffBtn.className = 'status-git-btn';
    diffBtn.textContent = `Δ ${t('vibe.gitDiff', l)}`;
    diffBtn.addEventListener('click', () => void this.openDiffDrawer());

    el.append(branchSpan, cpBtn, revBtn, diffBtn);
  }

  private async reloadDiffDrawer(): Promise<void> {
    const cwd = this.currentCwd || this.opts.workspace.getActivePane()?.cwd || '';
    const l = this.lang();
    this.drawerTitleEl.textContent = `${t('vibe.diffTitle', l)} (${this.getCurrentBranch() || 'git'})`;
    this.citeBtn.textContent = t('vibe.diffCiteComposer', l);
    this.sendDiffBtn.textContent = t('vibe.diffSendAgent', l);

    this.diffFiles = cwd ? await gitDiffFiles(cwd) : [];
    this.filesEl.innerHTML = '';

    if (this.diffFiles.length === 0) {
      this.selectedFile = '';
      this.selectedDiffText = '';
      const empty = document.createElement('div');
      empty.className = 'composer-hint';
      empty.style.padding = '12px';
      empty.textContent = t('vibe.diffEmpty', l);
      this.filesEl.appendChild(empty);
      this.diffEl.textContent = '';
      return;
    }

    if (!this.diffFiles.some((f) => f.path === this.selectedFile)) {
      this.selectedFile = this.diffFiles[0].path;
    }

    for (const f of this.diffFiles) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `vibe-diff-file-btn${f.path === this.selectedFile ? ' active' : ''}`;

      const name = document.createElement('span');
      name.className = 'vibe-diff-file-name';
      name.textContent = `${f.status} ${f.path}`;

      const stats = document.createElement('span');
      stats.className = 'vibe-diff-stats';
      stats.textContent = f.status === '?' ? 'new' : `+${f.added}/-${f.removed}`;

      btn.append(name, stats);
      btn.addEventListener('click', () => {
        this.selectedFile = f.path;
        void this.reloadDiffDrawer();
      });
      this.filesEl.appendChild(btn);
    }

    if (this.selectedFile && cwd) {
      try {
        this.selectedDiffText = await gitDiffFile(cwd, this.selectedFile);
      } catch (err) {
        this.selectedDiffText = String(err);
      }
      this.renderDiffLines(this.selectedDiffText);
    }
  }

  private renderDiffLines(text: string): void {
    this.diffEl.innerHTML = '';
    for (const line of text.split(/\r?\n/)) {
      const div = document.createElement('div');
      if (line.startsWith('+') && !line.startsWith('+++')) div.className = 'diff-line-add';
      else if (line.startsWith('-') && !line.startsWith('---')) div.className = 'diff-line-del';
      else if (line.startsWith('@@')) div.className = 'diff-line-hunk';
      div.textContent = line || ' ';
      this.diffEl.appendChild(div);
    }
  }

  private citeCurrentFileInComposer(): void {
    const pane = this.opts.workspace.getActivePane();
    if (!pane || !this.selectedFile) return;
    this.closeDrawer();
    if (!this.opts.composer.isOpen()) {
      this.opts.composer.open(pane, `@${this.selectedFile} `);
    } else {
      this.opts.composer.insertToken(`@${this.selectedFile}`);
    }
  }

  private async sendCurrentDiffToAgent(): Promise<void> {
    const pane = this.opts.workspace.getActivePane();
    if (!pane || !this.selectedDiffText) return;
    this.closeDrawer();
    await sendContextToAgent({
      sourcePane: pane,
      workspace: this.opts.workspace,
      agentMonitor: this.opts.agentMonitor,
      composer: this.opts.composer,
      lang: this.lang(),
      customText: this.selectedDiffText,
      prefix: `Revise estas alterações em ${this.selectedFile}:`,
      onToast: (m) => this.opts.onToast(m),
    });
  }
}
