import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauriRuntime } from '../terminal/pty-bridge';

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string;
  isBare: boolean;
}

export interface GitStatusSummary {
  isRepo: boolean;
  repoRoot: string;
  branch: string;
  staged: number;
  modified: number;
  untracked: number;
  ahead: number;
  behind: number;
}

export interface CheckpointInfo {
  refName: string;
  shortHash: string;
  createdAt: number;
  label: string;
}

export interface GitDiffFileSummary {
  path: string;
  status: string;
  added: number;
  removed: number;
}

export async function ptyChildProcesses(id: number): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<string[]>('pty_child_processes', { id });
  } catch {
    return [];
  }
}

export async function requestUserAttention(urgent: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('request_user_attention', { urgent });
  } catch {
    // Sem suporte ou janela não pronta
  }
}

export async function saveClipboardImage(base64Png: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Clipboard de imagem em disco requer o app desktop CajuTerm.');
  }
  return invoke<string>('save_clipboard_image', { base64Png });
}

export async function listProjectFiles(
  cwd: string,
  query: string,
  limit = 25
): Promise<string[]> {
  if (!isTauriRuntime() || !cwd) return [];
  try {
    return await invoke<string[]>('list_project_files', { cwd, query, limit });
  } catch {
    return [];
  }
}

export async function watchGitRepo(cwd: string): Promise<void> {
  if (!isTauriRuntime() || !cwd) return;
  try {
    await invoke('watch_git_repo', { cwd });
  } catch {
    // Sem suporte
  }
}

export async function onGitChanged(cb: (repoRoot: string) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<string>('cajuterm://git-changed', (ev) => cb(ev.payload));
}

export async function gitStatusSummary(cwd: string): Promise<GitStatusSummary> {
  if (!isTauriRuntime() || !cwd) {
    return {
      isRepo: false,
      repoRoot: '',
      branch: '',
      staged: 0,
      modified: 0,
      untracked: 0,
      ahead: 0,
      behind: 0,
    };
  }
  try {
    return await invoke<GitStatusSummary>('git_status_summary', { cwd });
  } catch {
    return {
      isRepo: false,
      repoRoot: '',
      branch: '',
      staged: 0,
      modified: 0,
      untracked: 0,
      ahead: 0,
      behind: 0,
    };
  }
}

export async function gitListWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  if (!isTauriRuntime() || !cwd) return [];
  return invoke<WorktreeInfo[]>('git_list_worktrees', { cwd });
}

export async function gitCreateWorktree(
  cwd: string,
  branch: string,
  baseBranch?: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Git worktree requer o app desktop CajuTerm.');
  }
  return invoke<string>('git_create_worktree', {
    cwd,
    branch,
    baseBranch: baseBranch ?? null,
  });
}

export async function gitRemoveWorktree(
  cwd: string,
  path: string,
  force = false
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('git_remove_worktree', { cwd, path, force });
}

export async function gitCheckpointCreate(
  cwd: string,
  label?: string
): Promise<CheckpointInfo> {
  if (!isTauriRuntime()) {
    throw new Error('Git checkpoint requer o app desktop CajuTerm.');
  }
  return invoke<CheckpointInfo>('git_checkpoint_create', {
    cwd,
    label: label ?? null,
  });
}

export async function gitCheckpointList(cwd: string): Promise<CheckpointInfo[]> {
  if (!isTauriRuntime() || !cwd) return [];
  try {
    return await invoke<CheckpointInfo[]>('git_checkpoint_list', { cwd });
  } catch {
    return [];
  }
}

export async function gitCheckpointRestore(cwd: string, refName: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('git_checkpoint_restore', { cwd, refName });
}

export async function gitDiffFiles(cwd: string): Promise<GitDiffFileSummary[]> {
  if (!isTauriRuntime() || !cwd) return [];
  try {
    return await invoke<GitDiffFileSummary[]>('git_diff_files', { cwd });
  } catch {
    return [];
  }
}

export async function gitDiffFile(cwd: string, path: string): Promise<string> {
  if (!isTauriRuntime() || !cwd) return '';
  return invoke<string>('git_diff_file', { cwd, path });
}
