import { t } from '../i18n';
import { openExternalUrl } from '../terminal/pty-bridge';

export interface PreviewErrorEntry {
  level: string;
  message: string;
  ts: number;
}

export interface PreviewPaneOptions {
  paneId: string;
  initialUrl: string;
  sourcePaneId?: string;
  getLang: () => string;
  onClose: (paneId: string) => void;
  onSendErrorsToAgent: (preview: PreviewPane) => void;
  onToast: (msg: string, kind?: 'success' | 'error') => void;
}

const LOOPBACK_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?:\/.*)?$/i;

const CONSOLE_HOOK_SNIPPET = `<script>(function(){var s=function(l,a){try{window.parent.postMessage({source:'cajuterm-preview',level:l,message:Array.from(a).map(function(x){return typeof x==='string'?x:JSON.stringify(x)}).join(' ')},'*')}catch(e){}};var oe=console.error;console.error=function(){s('error',arguments);return oe.apply(console,arguments)};window.addEventListener('error',function(e){s('error',[e.message+' ('+e.filename+':'+e.lineno+')'])});window.addEventListener('unhandledrejection',function(e){s('error',['UnhandledRejection: '+e.reason])})})();</script>`;

export function isValidLocalhostUrl(raw: string): boolean {
  return LOOPBACK_URL_RE.test(raw.trim());
}

export class PreviewPane {
  public readonly paneId: string;
  public readonly element: HTMLDivElement;
  public url: string;
  public sourcePaneId?: string;
  public consoleErrors: PreviewErrorEntry[] = [];

  private opts: PreviewPaneOptions;
  private urlInput: HTMLInputElement;
  private errBtn: HTMLButtonElement;
  private stageEl: HTMLDivElement;
  private iframeEl: HTMLIFrameElement;
  private mobileBtn: HTMLButtonElement;
  private isMobile = false;
  private disposed = false;

  private onWindowMessage = (ev: MessageEvent): void => {
    if (this.disposed) return;
    if (!ev.origin || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/i.test(ev.origin)) {
      return;
    }
    const data = ev.data as { source?: string; level?: string; message?: string } | null;
    if (!data || data.source !== 'cajuterm-preview' || !data.message) return;

    this.consoleErrors.push({
      level: data.level || 'error',
      message: String(data.message).slice(0, 2000),
      ts: Date.now(),
    });
    if (this.consoleErrors.length > 30) {
      this.consoleErrors.shift();
    }
    this.updateErrorBadge();
  };

  constructor(opts: PreviewPaneOptions) {
    this.opts = opts;
    this.paneId = opts.paneId;
    this.sourcePaneId = opts.sourcePaneId;
    this.url = isValidLocalhostUrl(opts.initialUrl) ? opts.initialUrl.trim() : 'http://localhost:3000';

    this.element = document.createElement('div');
    this.element.className = 'preview-pane';
    this.element.dataset.previewId = opts.paneId;

    const toolbar = document.createElement('div');
    toolbar.className = 'preview-toolbar';

    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'preview-btn';
    reloadBtn.textContent = '↻';
    reloadBtn.title = 'Reload';
    reloadBtn.addEventListener('click', () => this.reload());

    this.urlInput = document.createElement('input');
    this.urlInput.type = 'text';
    this.urlInput.className = 'preview-url-input';
    this.urlInput.value = this.url;
    this.urlInput.spellcheck = false;
    this.urlInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        this.navigate(this.urlInput.value);
      }
    });

    this.mobileBtn = document.createElement('button');
    this.mobileBtn.type = 'button';
    this.mobileBtn.className = 'preview-btn';
    this.mobileBtn.textContent = '📱';
    this.mobileBtn.title = 'Desktop / Mobile (390px)';
    this.mobileBtn.addEventListener('click', () => {
      this.isMobile = !this.isMobile;
      this.stageEl.classList.toggle('mobile', this.isMobile);
    });

    const hookBtn = document.createElement('button');
    hookBtn.type = 'button';
    hookBtn.className = 'preview-btn';
    hookBtn.textContent = '🪝';
    hookBtn.title = t('vibe.previewCopyHook', opts.getLang());
    hookBtn.addEventListener('click', () => {
      void navigator.clipboard.writeText(CONSOLE_HOOK_SNIPPET).then(() => {
        opts.onToast(t('vibe.previewHookCopied', opts.getLang()), 'success');
      });
    });

    this.errBtn = document.createElement('button');
    this.errBtn.type = 'button';
    this.errBtn.className = 'preview-btn preview-err-btn';
    this.errBtn.addEventListener('click', () => opts.onSendErrorsToAgent(this));

    const extBtn = document.createElement('button');
    extBtn.type = 'button';
    extBtn.className = 'preview-btn';
    extBtn.textContent = '↗';
    extBtn.title = 'Abrir no navegador externo';
    extBtn.addEventListener('click', () => void openExternalUrl(this.url));

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'preview-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => opts.onClose(this.paneId));

    toolbar.append(
      reloadBtn,
      this.urlInput,
      this.mobileBtn,
      hookBtn,
      this.errBtn,
      extBtn,
      closeBtn
    );

    this.stageEl = document.createElement('div');
    this.stageEl.className = 'preview-stage';

    this.iframeEl = document.createElement('iframe');
    this.iframeEl.className = 'preview-iframe';
    this.iframeEl.setAttribute(
      'sandbox',
      'allow-scripts allow-same-origin allow-forms allow-popups allow-modals'
    );
    this.iframeEl.src = this.url;

    this.stageEl.appendChild(this.iframeEl);
    this.element.append(toolbar, this.stageEl);

    window.addEventListener('message', this.onWindowMessage);
    this.updateErrorBadge();
  }

  public navigate(nextUrl: string): void {
    const clean = nextUrl.trim();
    if (!isValidLocalhostUrl(clean)) {
      this.opts.onToast(t('vibe.previewInvalidUrl', this.opts.getLang()), 'error');
      this.urlInput.value = this.url;
      return;
    }
    this.url = clean;
    this.urlInput.value = clean;
    this.consoleErrors = [];
    this.updateErrorBadge();
    this.iframeEl.src = clean;
  }

  public reload(): void {
    this.consoleErrors = [];
    this.updateErrorBadge();
    this.iframeEl.src = this.url;
  }

  public formatErrorsForAgent(): string {
    if (this.consoleErrors.length === 0) return '';
    return this.consoleErrors
      .map((e) => `[${e.level}] ${e.message}`)
      .join('\n');
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('message', this.onWindowMessage);
    this.iframeEl.src = 'about:blank';
    this.element.remove();
  }

  private updateErrorBadge(): void {
    const l = this.opts.getLang();
    const count = this.consoleErrors.length;
    this.errBtn.textContent =
      count > 0
        ? `⚠ ${count} ${t('vibe.previewErrors', l)} ${t('vibe.previewSendErrors', l)}`
        : `⚡ ${t('vibe.previewSendErrors', l)}`;
  }
}
