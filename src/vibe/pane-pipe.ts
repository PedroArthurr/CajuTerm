import { t } from '../i18n';
import type { TerminalPane } from '../terminal/terminal-pane';
import type { WorkspaceManager } from '../terminal/workspace';
import { agentKindLabel, type AgentMonitor } from './agent-monitor';
import type { PromptComposer } from './prompt-composer';

export function findAgentPanes(
  workspace: WorkspaceManager,
  agentMonitor: AgentMonitor,
  excludePaneId?: string
): TerminalPane[] {
  const activeTab = workspace.getActiveTab();
  const inActiveTab = activeTab
    ? workspace
        .getPanesInTab(activeTab.id)
        .filter((p) => p.paneId !== excludePaneId)
        .filter((p) => {
          const st = agentMonitor.getState(p.paneId);
          return st.agentKind !== null || st.role === 'agent';
        })
    : [];

  const inOtherTabs = workspace
    .getAllPanes()
    .filter((p) => p.paneId !== excludePaneId && !inActiveTab.some((a) => a.paneId === p.paneId))
    .filter((p) => {
      const st = agentMonitor.getState(p.paneId);
      return st.agentKind !== null || st.role === 'agent';
    });

  return [...inActiveTab, ...inOtherTabs];
}

function chooseTargetPane(
  candidates: TerminalPane[],
  agentMonitor: AgentMonitor,
  lang: string
): Promise<TerminalPane | null> {
  if (candidates.length === 0) return Promise.resolve(null);
  if (candidates.length === 1) return Promise.resolve(candidates[0]);

  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'agent-picker-overlay';
    const card = document.createElement('div');
    card.className = 'agent-picker-card';

    const title = document.createElement('div');
    title.className = 'agent-picker-title';
    title.textContent = t('vibe.chooseAgentTitle', lang);
    card.appendChild(title);

    const cleanup = (picked: TerminalPane | null) => {
      window.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(picked);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        cleanup(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) cleanup(null);
    });

    for (const pane of candidates) {
      const st = agentMonitor.getState(pane.paneId);
      const badge = agentKindLabel(st.agentKind) ?? 'SHELL';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-picker-opt';
      btn.textContent = `[${badge}] ${pane.title || pane.profile.name} (${pane.cwd || '~'})`;
      btn.addEventListener('click', () => cleanup(pane));
      card.appendChild(btn);
    }

    overlay.appendChild(card);
    document.body.appendChild(overlay);
  });
}

export interface SendContextOptions {
  sourcePane: TerminalPane;
  workspace: WorkspaceManager;
  agentMonitor: AgentMonitor;
  composer: PromptComposer;
  lang: string;
  directSend?: boolean;
  customText?: string;
  prefix?: string;
  onToast: (msg: string) => void;
}

export async function sendContextToAgent(opts: SendContextOptions): Promise<void> {
  const { sourcePane, workspace, agentMonitor, composer, lang } = opts;
  const rawContent = (
    opts.customText ??
    (sourcePane.getSelectionText().trim() || sourcePane.getLastCommandOutput(100))
  ).trim();

  const header = opts.prefix ?? 'Analise/corrija esta saída:';
  const payload = rawContent ? `${header}\n\`\`\`\n${rawContent}\n\`\`\`\n` : '';

  let candidates = findAgentPanes(workspace, agentMonitor, sourcePane.paneId);
  if (candidates.length === 0) {
    const activeTab = workspace.getActiveTab();
    const siblings = activeTab
      ? workspace.getPanesInTab(activeTab.id).filter((p) => p.paneId !== sourcePane.paneId)
      : [];
    if (siblings.length > 0) {
      candidates = siblings;
    } else {
      opts.onToast(t('vibe.noAgentFound', lang));
      composer.open(sourcePane, payload);
      return;
    }
  }

  const target = await chooseTargetPane(candidates, agentMonitor, lang);
  if (!target) return;

  workspace.focusPaneById(target.paneId);
  if (opts.directSend && payload) {
    target.pastePrompt(payload, true);
  } else {
    composer.open(target, payload);
  }
}

const activeErrorChips = new Map<string, { el: HTMLButtonElement; timer: number }>();

export function maybeShowErrorPipeChip(opts: {
  pane: TerminalPane;
  workspace: WorkspaceManager;
  agentMonitor: AgentMonitor;
  composer: PromptComposer;
  lang: string;
  onToast: (msg: string) => void;
}): void {
  const { pane, workspace, agentMonitor } = opts;
  const st = agentMonitor.getState(pane.paneId);
  // Só exibe no painel que NÃO é o próprio agente (ex.: dev server / testes)
  if (st.agentKind !== null || st.role === 'agent') return;

  const tab = workspace.getTabForPane(pane.paneId);
  if (!tab) return;
  const hasSiblingAgent = workspace
    .getPanesInTab(tab.id)
    .some((p) => {
      if (p.paneId === pane.paneId) return false;
      const pst = agentMonitor.getState(p.paneId);
      return pst.agentKind !== null || pst.role === 'agent';
    });
  if (!hasSiblingAgent) return;

  const existing = activeErrorChips.get(pane.paneId);
  if (existing) {
    window.clearTimeout(existing.timer);
    existing.el.remove();
  }

  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'pane-error-chip';
  chip.textContent = t('vibe.sendErrorToAgent', opts.lang);
  chip.addEventListener('click', (ev) => {
    ev.stopPropagation();
    window.clearTimeout(timer);
    chip.remove();
    activeErrorChips.delete(pane.paneId);
    void sendContextToAgent({
      sourcePane: pane,
      workspace,
      agentMonitor,
      composer: opts.composer,
      lang: opts.lang,
      onToast: opts.onToast,
    });
  });

  const timer = window.setTimeout(() => {
    chip.remove();
    activeErrorChips.delete(pane.paneId);
  }, 12000);

  pane.element.appendChild(chip);
  activeErrorChips.set(pane.paneId, { el: chip, timer });
}
