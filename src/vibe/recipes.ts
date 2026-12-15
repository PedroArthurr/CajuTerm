import { t } from '../i18n';
import type { WorkspaceManager } from '../terminal/workspace';
import type { WorkspaceRecipe } from '../types';
import { gitCreateWorktree } from './vibe-bridge';

export const BUILTIN_RECIPES: WorkspaceRecipe[] = [
  {
    id: 'builtin-vibe-claude',
    name: 'Vibecoding: Claude + Shell',
    cwd: '',
    layout: {
      type: 'split',
      direction: 'vertical',
      ratio: 0.62,
      first: {
        type: 'leaf',
        role: 'agent',
        command: 'claude --dangerously-skip-permissions',
        title: 'Claude Code',
      },
      second: {
        type: 'leaf',
        role: 'shell',
        title: 'Shell',
      },
    },
  },
  {
    id: 'builtin-vibe-agy',
    name: 'Vibecoding: AGY + Shell',
    cwd: '',
    layout: {
      type: 'split',
      direction: 'vertical',
      ratio: 0.62,
      first: {
        type: 'leaf',
        role: 'agent',
        command: 'agy --dangerously-skip-permissions',
        title: 'AGY',
      },
      second: {
        type: 'leaf',
        role: 'shell',
        title: 'Shell',
      },
    },
  },
  {
    id: 'builtin-vibe-fullstack',
    name: 'Fullstack: Agente + Server + Shell',
    cwd: '',
    layout: {
      type: 'split',
      direction: 'vertical',
      ratio: 0.56,
      first: {
        type: 'leaf',
        role: 'agent',
        title: 'Agente',
      },
      second: {
        type: 'split',
        direction: 'horizontal',
        ratio: 0.55,
        first: {
          type: 'leaf',
          role: 'server',
          title: 'Dev Server',
        },
        second: {
          type: 'leaf',
          role: 'shell',
          title: 'Testes / Git',
        },
      },
    },
  },
];

export function askInlinePrompt(titleText: string, placeholder = ''): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'agent-picker-overlay';
    const card = document.createElement('div');
    card.className = 'agent-picker-card';

    const title = document.createElement('div');
    title.className = 'agent-picker-title';
    title.textContent = titleText;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'composer-textarea';
    input.style.minHeight = '34px';
    input.style.resize = 'none';
    input.placeholder = placeholder;

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.justifyContent = 'flex-end';
    actions.style.gap = '6px';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'composer-btn';
    cancelBtn.textContent = 'Cancelar';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'composer-btn composer-btn-primary';
    okBtn.textContent = 'OK';

    const finish = (val: string | null) => {
      window.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(val);
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        const v = input.value.trim();
        finish(v || null);
      }
    };

    cancelBtn.addEventListener('click', () => finish(null));
    okBtn.addEventListener('click', () => {
      const v = input.value.trim();
      finish(v || null);
    });
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) finish(null);
    });

    actions.append(cancelBtn, okBtn);
    card.append(title, input, actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    window.addEventListener('keydown', onKey, true);
    requestAnimationFrame(() => input.focus());
  });
}

export async function runNewWorktreeFlow(opts: {
  workspace: WorkspaceManager;
  recipe?: WorkspaceRecipe;
  lang: string;
  onToast: (msg: string, kind?: 'success' | 'error') => void;
}): Promise<void> {
  const cwd = opts.workspace.getActivePane()?.cwd;
  if (!cwd) {
    opts.onToast('Abra um repositório Git primeiro.', 'error');
    return;
  }
  const branch = await askInlinePrompt(t('vibe.worktreePrompt', opts.lang), 'feat/minha-tarefa');
  if (!branch) return;

  try {
    const wtPath = await gitCreateWorktree(cwd, branch);
    opts.onToast(`${t('vibe.worktreeCreated', opts.lang)} ${wtPath}`, 'success');
    const recipe = opts.recipe ?? BUILTIN_RECIPES[0];
    opts.workspace.createTabFromRecipe(
      { ...recipe, name: `${branch} (${recipe.name})` },
      wtPath
    );
  } catch (err) {
    opts.onToast(String(err), 'error');
  }
}

export function captureCurrentTabAsRecipe(
  workspace: WorkspaceManager,
  name: string
): WorkspaceRecipe | null {
  const layout = workspace.exportActiveTabLayout();
  if (!layout) return null;
  const cwd = workspace.getActivePane()?.cwd ?? '';
  return {
    id: `recipe-${Date.now()}`,
    name: name.trim(),
    cwd,
    layout,
  };
}
