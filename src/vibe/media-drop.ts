import { getCurrentWebview } from '@tauri-apps/api/webview';
import { isTauriRuntime } from '../terminal/pty-bridge';
import type { TerminalPane } from '../terminal/terminal-pane';
import type { WorkspaceManager } from '../terminal/workspace';
import type { AppSettings } from '../types';
import type { AgentMonitor } from './agent-monitor';

export function quotePathForShell(path: string): string {
  const clean = path.trim();
  if (!clean) return '';
  if (/[\s"'()&|<>^]/.test(clean)) {
    return `"${clean.replace(/"/g, '\\"')}"`;
  }
  return clean;
}

export function formatDroppedPaths(paths: string[], prefixAt: boolean): string {
  return paths
    .map((p) => {
      const quoted = quotePathForShell(p);
      if (!quoted) return '';
      if (prefixAt && !quoted.startsWith('@')) {
        return `@${quoted}`;
      }
      return quoted;
    })
    .filter(Boolean)
    .join(' ');
}

export interface NativeDragDropOptions {
  workspace: WorkspaceManager;
  agentMonitor: AgentMonitor;
  getSettings: () => AppSettings;
  dropHintLabel: () => string;
}

export async function setupNativeDragDrop(opts: NativeDragDropOptions): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};

  let highlightedPane: TerminalPane | null = null;
  let badgeEl: HTMLDivElement | null = null;

  const clearHighlight = () => {
    if (highlightedPane) {
      highlightedPane.element.classList.remove('pane-drop-target');
      highlightedPane = null;
    }
    if (badgeEl) {
      badgeEl.remove();
      badgeEl = null;
    }
  };

  const paneAtPhysicalPos = (pos: { x: number; y: number }): TerminalPane | null => {
    const dpr = window.devicePixelRatio || 1;
    const lx = pos.x / dpr;
    const ly = pos.y / dpr;
    const els = document.elementsFromPoint(lx, ly);
    for (const el of els) {
      const paneEl = (el as HTMLElement).closest?.('.terminal-pane') as HTMLElement | null;
      const paneId = paneEl?.dataset?.paneId;
      if (paneId) {
        const found = opts.workspace.getAllPanes().find((p) => p.paneId === paneId);
        if (found) return found;
      }
    }
    return opts.workspace.getActivePane();
  };

  try {
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === 'enter' || payload.type === 'over') {
        const pane = paneAtPhysicalPos(payload.position);
        if (pane !== highlightedPane) {
          clearHighlight();
          highlightedPane = pane;
          if (pane) {
            pane.element.classList.add('pane-drop-target');
            badgeEl = document.createElement('div');
            badgeEl.className = 'pane-drop-badge';
            badgeEl.textContent = opts.dropHintLabel();
            pane.element.appendChild(badgeEl);
          }
        }
      } else if (payload.type === 'leave') {
        clearHighlight();
      } else if (payload.type === 'drop') {
        const pane = paneAtPhysicalPos(payload.position);
        clearHighlight();
        if (!pane || payload.paths.length === 0) return;

        const settings = opts.getSettings();
        const st = opts.agentMonitor.getState(pane.paneId);
        const prefixAt = Boolean(
          settings.vibe?.dropPrefixAtForAgents &&
            (st.agentKind !== null || st.role === 'agent')
        );
        const formatted = formatDroppedPaths(payload.paths, prefixAt);
        if (!formatted) return;

        opts.workspace.focusPaneById(pane.paneId);
        pane.pasteText(`${formatted} `);
      }
    });
    return () => {
      clearHighlight();
      unlisten();
    };
  } catch {
    return () => {};
  }
}
