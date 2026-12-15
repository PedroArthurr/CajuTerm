import type { TerminalPane } from '../terminal/terminal-pane';
import type { TabRecord, WorkspaceManager } from '../terminal/workspace';
import type { AppSettings, PaneRole } from '../types';
import { ptyChildProcesses, requestUserAttention } from './vibe-bridge';

export type AgentStatus = 'idle' | 'running' | 'waiting_approval' | 'done' | 'error';
export type AgentKind = 'claude' | 'agy' | 'codex' | 'aider' | 'other' | null;

export interface PaneAgentState {
  status: AgentStatus;
  agentKind: AgentKind;
  progress: number | null;
  updatedAt: number;
  role?: PaneRole;
}

const STATUS_PRIORITY: Record<AgentStatus, number> = {
  waiting_approval: 5,
  error: 4,
  running: 3,
  done: 2,
  idle: 1,
};

function detectKindFromNames(names: string[], title: string): AgentKind {
  const joined = `${names.join(' ')} ${title}`.toLowerCase();
  if (joined.includes('claude')) return 'claude';
  if (joined.includes('agy') || joined.includes('antigravity')) return 'agy';
  if (joined.includes('codex')) return 'codex';
  if (joined.includes('aider')) return 'aider';
  return null;
}

export function agentKindLabel(kind: AgentKind): string | null {
  switch (kind) {
    case 'claude':
      return 'CLAUDE';
    case 'agy':
      return 'AGY';
    case 'codex':
      return 'CODEX';
    case 'aider':
      return 'AIDER';
    case 'other':
      return 'AGENT';
    default:
      return null;
  }
}

export class AgentMonitor {
  private states = new Map<string, PaneAgentState>();
  private workspace: WorkspaceManager;
  private getSettings: () => AppSettings;
  private pollTimer: number | null = null;
  private polling = false;

  constructor(workspace: WorkspaceManager, getSettings: () => AppSettings) {
    this.workspace = workspace;
    this.getSettings = getSettings;

    this.pollTimer = window.setInterval(() => {
      void this.pollActiveProcesses();
    }, 2500);
  }

  public dispose(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.states.clear();
  }

  public getState(paneId: string): PaneAgentState {
    return (
      this.states.get(paneId) ?? {
        status: 'idle',
        agentKind: null,
        progress: null,
        updatedAt: 0,
      }
    );
  }

  public registerPane(pane: TerminalPane): void {
    const existing = this.states.get(pane.paneId);
    this.states.set(pane.paneId, {
      status: existing?.status ?? 'idle',
      agentKind: existing?.agentKind ?? (pane.role === 'agent' ? 'other' : null),
      progress: existing?.progress ?? null,
      updatedAt: performance.now(),
      role: pane.role,
    });
    this.syncUiForPane(pane);
  }

  public unregisterPane(paneId: string): void {
    this.states.delete(paneId);
  }

  public onCommandSent(pane: TerminalPane, cmd: string): void {
    const lower = cmd.trim().toLowerCase();
    const st = this.ensureState(pane);
    if (/\bclaude\b/.test(lower)) st.agentKind = 'claude';
    else if (/\bagy\b/.test(lower)) st.agentKind = 'agy';
    else if (/\bcodex\b/.test(lower)) st.agentKind = 'codex';
    else if (/\baider\b/.test(lower)) st.agentKind = 'aider';
    st.updatedAt = performance.now();
    this.syncUiForPane(pane);
  }

  public onStreamStart(pane: TerminalPane): void {
    const st = this.ensureState(pane);
    if (st.status !== 'running') {
      st.status = 'running';
      st.updatedAt = performance.now();
      this.syncUiForPane(pane);
    }
  }

  public onProgressOsc(pane: TerminalPane, state: number, progress: number | null): void {
    const st = this.ensureState(pane);
    st.progress = progress;
    st.updatedAt = performance.now();
    if (state === 0) st.status = 'idle';
    else if (state === 2) st.status = 'error';
    else if (state === 4) st.status = 'waiting_approval';
    else st.status = 'running';
    this.syncUiForPane(pane);
    if (st.status === 'error' || st.status === 'waiting_approval') {
      this.maybeNotifyAttention(pane, st.status);
    }
  }

  public onApprovalPrompt(pane: TerminalPane): void {
    const st = this.ensureState(pane);
    st.status = 'waiting_approval';
    st.updatedAt = performance.now();
    this.syncUiForPane(pane);
    this.maybeNotifyAttention(pane, 'waiting_approval');
  }

  public onMessageEnd(pane: TerminalPane): void {
    const st = this.ensureState(pane);
    if (st.status === 'waiting_approval' || st.status === 'error') return;
    st.status = 'done';
    st.progress = null;
    st.updatedAt = performance.now();
    this.syncUiForPane(pane);
    this.maybeNotifyAttention(pane, 'done');
  }

  public onErrorDetected(pane: TerminalPane): void {
    const st = this.ensureState(pane);
    st.status = 'error';
    st.updatedAt = performance.now();
    this.syncUiForPane(pane);
    this.maybeNotifyAttention(pane, 'error');
  }

  public onPaneFocused(pane: TerminalPane): void {
    const st = this.states.get(pane.paneId);
    if (!st) return;
    if (st.status === 'done' || st.status === 'error') {
      st.status = 'idle';
      st.updatedAt = performance.now();
      this.syncUiForPane(pane);
    }
  }

  public syncAllTabs(): void {
    const enabled = this.getSettings().vibe?.agentBadges !== false;
    for (const tab of this.workspace.tabs) {
      const summary = this.getTabSummary(tab);
      this.workspace.setTabAgentStatus(tab.id, summary.status, agentKindLabel(summary.agentKind), enabled);
      for (const pane of this.workspace.collectPanes(tab.root)) {
        const st = this.getState(pane.paneId);
        this.workspace.setPaneStatusClass(pane, st.status, enabled);
      }
    }
  }

  public getTabSummary(tab: TabRecord): { status: AgentStatus; agentKind: AgentKind } {
    const panes = this.workspace.collectPanes(tab.root);
    let bestStatus: AgentStatus = 'idle';
    let bestKind: AgentKind = null;
    for (const p of panes) {
      const st = this.getState(p.paneId);
      if (STATUS_PRIORITY[st.status] > STATUS_PRIORITY[bestStatus]) {
        bestStatus = st.status;
      }
      if (!bestKind && st.agentKind) {
        bestKind = st.agentKind;
      }
    }
    return { status: bestStatus, agentKind: bestKind };
  }

  private ensureState(pane: TerminalPane): PaneAgentState {
    let st = this.states.get(pane.paneId);
    if (!st) {
      st = {
        status: 'idle',
        agentKind: pane.role === 'agent' ? 'other' : null,
        progress: null,
        updatedAt: performance.now(),
        role: pane.role,
      };
      this.states.set(pane.paneId, st);
    }
    return st;
  }

  private syncUiForPane(pane: TerminalPane): void {
    const enabled = this.getSettings().vibe?.agentBadges !== false;
    const st = this.getState(pane.paneId);
    this.workspace.setPaneStatusClass(pane, st.status, enabled);
    const tab = this.workspace.getTabForPane(pane.paneId);
    if (tab) {
      const summary = this.getTabSummary(tab);
      this.workspace.setTabAgentStatus(tab.id, summary.status, agentKindLabel(summary.agentKind), enabled);
    }
  }

  private maybeNotifyAttention(pane: TerminalPane, status: AgentStatus): void {
    const vibe = this.getSettings().vibe;
    if (!vibe) return;
    const isActivePane =
      document.hasFocus() && this.workspace.getActivePane()?.paneId === pane.paneId;
    if (isActivePane) return;

    if (status === 'waiting_approval' || status === 'error') {
      if (vibe.notifyOnApproval) {
        void requestUserAttention(true);
      }
    } else if (status === 'done' && vibe.notifyOnAgentDone) {
      void requestUserAttention(false);
    }
  }

  private async pollActiveProcesses(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const panes = this.workspace.getAllPanes();
      for (const pane of panes) {
        const ptyId = pane.getPtyId();
        if (ptyId === null || pane.exited) continue;
        const st = this.ensureState(pane);
        const shouldPoll =
          st.status === 'running' ||
          st.agentKind !== null ||
          pane.role === 'agent' ||
          this.workspace.getActivePane()?.paneId === pane.paneId;
        if (!shouldPoll) continue;

        const names = await ptyChildProcesses(ptyId);
        const detected = detectKindFromNames(names, pane.title);
        let changed = false;
        if (detected && detected !== st.agentKind) {
          st.agentKind = detected;
          changed = true;
        } else if (!detected && names.length === 0 && st.agentKind && st.role !== 'agent') {
          st.agentKind = null;
          changed = true;
        }
        if (st.status === 'running' && names.length === 0 && performance.now() - st.updatedAt > 4000) {
          st.status = 'idle';
          changed = true;
        }
        if (changed) {
          this.syncUiForPane(pane);
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
