use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use notify::{recommended_watcher, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

const MAX_CLIP_IMAGE_BYTES: usize = 15 * 1024 * 1024;
const CLIP_MAX_AGE_SECS: u64 = 24 * 60 * 60;
static CLIP_COUNTER: AtomicU64 = AtomicU64::new(1);

fn clip_dir() -> PathBuf {
    std::env::temp_dir().join("cajuterm-clips")
}

/// Remove capturas temporárias com mais de 24h ao iniciar o app.
pub fn cleanup_old_clip_images() {
    let dir = clip_dir();
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let now = SystemTime::now();
    let max_age = Duration::from_secs(CLIP_MAX_AGE_SECS);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if let Ok(age) = now.duration_since(modified) {
                    if age > max_age {
                        let _ = fs::remove_file(path);
                    }
                }
            }
        }
    }
}

pub fn save_clipboard_image_sync(base64_png: &str) -> Result<String, String> {
    let payload = base64_png
        .split(',')
        .next_back()
        .unwrap_or(base64_png)
        .trim();
    if payload.is_empty() {
        return Err("Imagem vazia".to_string());
    }
    if payload.len() / 4 * 3 > MAX_CLIP_IMAGE_BYTES + 3 {
        return Err("Imagem excede o limite de 15 MB".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("Falha ao decodificar PNG: {e}"))?;
    if bytes.is_empty() {
        return Err("Imagem vazia".to_string());
    }
    if bytes.len() > MAX_CLIP_IMAGE_BYTES {
        return Err("Imagem excede o limite de 15 MB".to_string());
    }

    let dir = clip_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("Falha ao criar pasta temporária: {e}"))?;

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = CLIP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let file_path = dir.join(format!("clip-{ts}-{seq}.png"));
    fs::write(&file_path, &bytes).map_err(|e| format!("Falha ao gravar imagem: {e}"))?;
    Ok(file_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn save_clipboard_image(base64_png: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || save_clipboard_image_sync(&base64_png))
        .await
        .map_err(|e| format!("Falha interna ao salvar imagem: {e}"))?
}

const IGNORED_PROJECT_DIRS: [&str; 10] = [
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".venv",
    "__pycache__",
    "bin",
    "obj",
];

fn expand_cwd_dir(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = if trimmed == "~" {
        dirs::home_dir()?
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        dirs::home_dir()?.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if path.is_dir() {
        Some(path)
    } else {
        None
    }
}

pub fn list_project_files_sync(cwd: &str, query: &str, limit: usize) -> Result<Vec<String>, String> {
    let Some(root) = expand_cwd_dir(cwd) else {
        return Ok(Vec::new());
    };

    let max_results = limit.clamp(1, 100);
    let max_entries = 4000usize;
    let max_depth = 6usize;
    let q = query.trim().to_ascii_lowercase();

    let mut matches: Vec<(u8, String)> = Vec::new();
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((root, String::new(), 0));
    let mut visited = 0usize;

    while let Some((dir, rel_prefix, depth)) = queue.pop_front() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            visited += 1;
            if visited > max_entries {
                break;
            }
            let path = entry.path();
            let Some(name_os) = path.file_name() else {
                continue;
            };
            let name = name_os.to_string_lossy();
            let rel = if rel_prefix.is_empty() {
                name.to_string()
            } else {
                format!("{rel_prefix}/{name}")
            };

            if path.is_dir() {
                let lower_name = name.to_ascii_lowercase();
                if depth < max_depth && !IGNORED_PROJECT_DIRS.contains(&lower_name.as_str()) {
                    queue.push_back((path, rel, depth + 1));
                }
                continue;
            }

            if q.is_empty() {
                matches.push((1, rel));
            } else {
                let rel_low = rel.to_ascii_lowercase();
                let name_low = name.to_ascii_lowercase();
                if name_low.starts_with(&q) {
                    matches.push((0, rel));
                } else if name_low.contains(&q) {
                    matches.push((1, rel));
                } else if rel_low.contains(&q) {
                    matches.push((2, rel));
                }
            }
        }
        if visited > max_entries {
            break;
        }
    }

    matches.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.len().cmp(&b.1.len())).then_with(|| a.1.cmp(&b.1)));
    Ok(matches.into_iter().take(max_results).map(|(_, p)| p).collect())
}

#[tauri::command]
pub async fn list_project_files(
    cwd: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    let lim = limit.unwrap_or(40);
    tauri::async_runtime::spawn_blocking(move || list_project_files_sync(&cwd, &query, lim))
        .await
        .map_err(|e| format!("Falha interna ao listar arquivos: {e}"))?
}

// ---------------------------------------------------------------------------
// Git helpers, Worktrees, HUD, Checkpoints, Diff e Watcher
// ---------------------------------------------------------------------------

fn run_git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let dir = expand_cwd_dir(cwd).ok_or_else(|| format!("Diretório inválido: {cwd}"))?;

    let mut cmd = Command::new("git");
    cmd.current_dir(&dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0");

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Falha ao executar git: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        Err(if msg.is_empty() {
            "Comando git falhou".to_string()
        } else {
            msg
        })
    }
}

fn validate_git_branch(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 120 {
        return Err("Nome de branch inválido".to_string());
    }
    if s.starts_with('-')
        || s.starts_with('.')
        || s.ends_with('.')
        || s.ends_with('/')
        || s.ends_with(".lock")
        || s.contains("..")
        || s.contains("//")
        || s.contains("@{")
        || s.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '\\' | ':' | '?' | '*' | '[' | '~' | '^')
        })
    {
        return Err(format!("Nome de branch não permitido: '{s}'"));
    }
    Ok(s.to_string())
}

fn validate_rel_path(raw: &str) -> Result<String, String> {
    let s = raw.trim().replace('\\', "/");
    if s.is_empty() || s.starts_with('-') {
        return Err("Caminho inválido".to_string());
    }
    let p = Path::new(&s);
    if p.is_absolute() {
        return Err("Caminho absoluto não permitido".to_string());
    }
    for comp in p.components() {
        if matches!(comp, Component::ParentDir | Component::Prefix(_) | Component::RootDir) {
            return Err("Traversal de caminho não permitido".to_string());
        }
    }
    Ok(s)
}

fn resolve_repo_root(cwd: &str) -> Result<String, String> {
    let out = run_git(cwd, &["rev-parse", "--show-toplevel"])?;
    Ok(out.trim().to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub head: String,
    pub branch: String,
    pub is_bare: bool,
}

pub fn git_list_worktrees_sync(cwd: &str) -> Result<Vec<WorktreeInfo>, String> {
    let out = run_git(cwd, &["worktree", "list", "--porcelain"])?;
    let mut list = Vec::new();
    let mut cur: Option<WorktreeInfo> = None;

    for line in out.lines() {
        if line.trim().is_empty() {
            if let Some(item) = cur.take() {
                list.push(item);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            if let Some(item) = cur.take() {
                list.push(item);
            }
            cur = Some(WorktreeInfo {
                path: rest.trim().to_string(),
                head: String::new(),
                branch: "(detached)".to_string(),
                is_bare: false,
            });
        } else if let Some(item) = cur.as_mut() {
            if let Some(head) = line.strip_prefix("HEAD ") {
                item.head = head.trim().chars().take(8).collect();
            } else if let Some(b) = line.strip_prefix("branch ") {
                item.branch = b.trim().trim_start_matches("refs/heads/").to_string();
            } else if line.trim() == "bare" {
                item.is_bare = true;
            }
        }
    }
    if let Some(item) = cur.take() {
        list.push(item);
    }
    Ok(list)
}

pub fn git_create_worktree_sync(
    cwd: &str,
    branch: &str,
    base_branch: Option<&str>,
) -> Result<String, String> {
    let branch = validate_git_branch(branch)?;
    let root = resolve_repo_root(cwd)?;
    let root_path = Path::new(&root);
    let repo_name = root_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("repo");
    let parent = root_path
        .parent()
        .ok_or_else(|| "Não foi possível localizar pasta pai do repositório".to_string())?;
    let slug: String = branch
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let dest_path = parent.join(format!("{repo_name}-wt-{slug}"));
    if dest_path.exists() {
        return Err(format!("Pasta já existe: {}", dest_path.display()));
    }
    let dest_str = dest_path.to_string_lossy().into_owned();

    let branch_ref = format!("refs/heads/{branch}");
    let branch_exists = run_git(&root, &["show-ref", "--verify", "--quiet", &branch_ref]).is_ok();

    if branch_exists {
        run_git(&root, &["worktree", "add", &dest_str, &branch])?;
    } else if let Some(base) = base_branch.map(str::trim).filter(|s| !s.is_empty()) {
        let valid_base = validate_git_branch(base)?;
        run_git(&root, &["worktree", "add", "-b", &branch, &dest_str, &valid_base])?;
    } else {
        run_git(&root, &["worktree", "add", "-b", &branch, &dest_str])?;
    }

    Ok(dest_str.replace('\\', "/"))
}

pub fn git_remove_worktree_sync(cwd: &str, path: &str, force: bool) -> Result<(), String> {
    let clean = path.trim();
    if clean.is_empty() || clean.starts_with('-') {
        return Err("Caminho de worktree inválido".to_string());
    }
    if force {
        run_git(cwd, &["worktree", "remove", "--force", clean])?;
    } else {
        run_git(cwd, &["worktree", "remove", clean])?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSummary {
    pub is_repo: bool,
    pub repo_root: String,
    pub branch: String,
    pub staged: u32,
    pub modified: u32,
    pub untracked: u32,
    pub ahead: u32,
    pub behind: u32,
}

impl GitStatusSummary {
    fn not_repo() -> Self {
        Self {
            is_repo: false,
            repo_root: String::new(),
            branch: String::new(),
            staged: 0,
            modified: 0,
            untracked: 0,
            ahead: 0,
            behind: 0,
        }
    }
}

pub fn git_status_summary_sync(cwd: &str) -> GitStatusSummary {
    let Ok(repo_root) = resolve_repo_root(cwd) else {
        return GitStatusSummary::not_repo();
    };
    let Ok(out) = run_git(&repo_root, &["status", "--porcelain=v2", "--branch"]) else {
        return GitStatusSummary::not_repo();
    };

    let mut summary = GitStatusSummary {
        is_repo: true,
        repo_root,
        branch: "HEAD".to_string(),
        staged: 0,
        modified: 0,
        untracked: 0,
        ahead: 0,
        behind: 0,
    };

    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            summary.branch = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for part in rest.split_whitespace() {
                if let Some(a) = part.strip_prefix('+') {
                    summary.ahead = a.parse().unwrap_or(0);
                } else if let Some(b) = part.strip_prefix('-') {
                    summary.behind = b.parse().unwrap_or(0);
                }
            }
        } else if line.starts_with("? ") {
            summary.untracked += 1;
        } else if line.starts_with("1 ") || line.starts_with("2 ") || line.starts_with("u ") {
            let xy = line.split_whitespace().nth(1).unwrap_or("..");
            let bytes = xy.as_bytes();
            if bytes.len() >= 2 {
                if bytes[0] != b'.' {
                    summary.staged += 1;
                }
                if bytes[1] != b'.' {
                    summary.modified += 1;
                }
            }
        }
    }

    summary
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointInfo {
    pub ref_name: String,
    pub short_hash: String,
    pub created_at: i64,
    pub label: String,
}

pub fn git_checkpoint_create_sync(cwd: &str, label: Option<&str>) -> Result<CheckpointInfo, String> {
    let root = resolve_repo_root(cwd)?;
    let msg = label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("CajuTerm checkpoint")
        .to_string();

    let hash_out = run_git(&root, &["stash", "create", &msg])?;
    let hash = hash_out.trim().to_string();
    if hash.is_empty() {
        return Err("Nenhuma alteração rastreada pendente para salvar no checkpoint.".to_string());
    }
    if hash.starts_with('-') || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Hash de checkpoint inválido".to_string());
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let seq = CLIP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let ref_name = format!("refs/cajuterm/checkpoints/{ts}-{seq}");
    run_git(&root, &["update-ref", &ref_name, &hash])?;

    Ok(CheckpointInfo {
        ref_name,
        short_hash: hash.chars().take(8).collect(),
        created_at: ts as i64,
        label: msg,
    })
}

pub fn git_checkpoint_list_sync(cwd: &str) -> Result<Vec<CheckpointInfo>, String> {
    let root = resolve_repo_root(cwd)?;
    let out = run_git(
        &root,
        &[
            "for-each-ref",
            "--sort=-creatordate",
            "--format=%(refname)\t%(objectname:short)\t%(creatordate:unix)\t%(subject)",
            "refs/cajuterm/checkpoints",
        ],
    )?;

    let mut list = Vec::new();
    for line in out.lines().take(20) {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() >= 4 {
            list.push(CheckpointInfo {
                ref_name: parts[0].to_string(),
                short_hash: parts[1].to_string(),
                created_at: parts[2].parse().unwrap_or(0),
                label: parts[3].to_string(),
            });
        }
    }
    Ok(list)
}

pub fn git_checkpoint_restore_sync(cwd: &str, ref_name: &str) -> Result<(), String> {
    let clean = ref_name.trim();
    if !clean.starts_with("refs/cajuterm/checkpoints/")
        || clean.contains("..")
        || clean.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Referência de checkpoint inválida".to_string());
    }
    let root = resolve_repo_root(cwd)?;
    run_git(&root, &["checkout", clean, "--", "."])?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffFileSummary {
    pub path: String,
    pub status: String,
    pub added: u32,
    pub removed: u32,
}

pub fn git_diff_files_sync(cwd: &str) -> Result<Vec<GitDiffFileSummary>, String> {
    let root = resolve_repo_root(cwd)?;
    let mut map: BTreeMap<String, GitDiffFileSummary> = BTreeMap::new();

    if let Ok(unstaged) = run_git(&root, &["diff", "--numstat"]) {
        for line in unstaged.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() >= 3 {
                let p = parts[2].to_string();
                let add = parts[0].parse().unwrap_or(0);
                let rem = parts[1].parse().unwrap_or(0);
                let entry = map.entry(p.clone()).or_insert(GitDiffFileSummary {
                    path: p,
                    status: "M".to_string(),
                    added: 0,
                    removed: 0,
                });
                entry.added += add;
                entry.removed += rem;
            }
        }
    }

    if let Ok(staged) = run_git(&root, &["diff", "--cached", "--numstat"]) {
        for line in staged.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() >= 3 {
                let p = parts[2].to_string();
                let add = parts[0].parse().unwrap_or(0);
                let rem = parts[1].parse().unwrap_or(0);
                let entry = map.entry(p.clone()).or_insert(GitDiffFileSummary {
                    path: p,
                    status: "S".to_string(),
                    added: 0,
                    removed: 0,
                });
                entry.added += add;
                entry.removed += rem;
            }
        }
    }

    if let Ok(untracked) = run_git(&root, &["ls-files", "--others", "--exclude-standard"]) {
        for line in untracked.lines() {
            let p = line.trim().to_string();
            if p.is_empty() {
                continue;
            }
            map.entry(p.clone()).or_insert(GitDiffFileSummary {
                path: p,
                status: "?".to_string(),
                added: 0,
                removed: 0,
            });
        }
    }

    Ok(map.into_values().collect())
}

const MAX_DIFF_BYTES: usize = 200 * 1024;

pub fn git_diff_file_sync(cwd: &str, path: &str) -> Result<String, String> {
    let rel = validate_rel_path(path)?;
    let root = resolve_repo_root(cwd)?;

    let diff = run_git(&root, &["diff", "HEAD", "--", &rel]).unwrap_or_default();
    let content = if !diff.trim().is_empty() {
        diff
    } else {
        // Arquivo untracked ou apenas staged sem HEAD
        let cached = run_git(&root, &["diff", "--cached", "--", &rel]).unwrap_or_default();
        if !cached.trim().is_empty() {
            cached
        } else {
            let full = Path::new(&root).join(&rel);
            if full.is_file() {
                let bytes = fs::read(&full).map_err(|e| format!("Falha ao ler arquivo: {e}"))?;
                let slice = &bytes[..bytes.len().min(MAX_DIFF_BYTES)];
                let body = String::from_utf8_lossy(slice);
                body.lines()
                    .map(|l| format!("+{l}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            } else {
                String::new()
            }
        }
    };

    if content.len() > MAX_DIFF_BYTES {
        let mut cut = MAX_DIFF_BYTES;
        while !content.is_char_boundary(cut) && cut > 0 {
            cut -= 1;
        }
        Ok(format!(
            "{}\n\n... (diff truncado em 200 KB)",
            &content[..cut]
        ))
    } else {
        Ok(content)
    }
}

pub struct GitWatcherState {
    inner: Mutex<Option<ActiveGitWatcher>>,
}

struct ActiveGitWatcher {
    git_dir: PathBuf,
    stop: Arc<AtomicBool>,
    _watcher: RecommendedWatcher,
}

impl GitWatcherState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

fn resolve_git_watch_dirs(cwd: &str) -> Option<(String, PathBuf, Option<PathBuf>)> {
    let root = resolve_repo_root(cwd).ok()?;
    let git_dir_raw = run_git(&root, &["rev-parse", "--git-dir"]).ok()?;
    let git_dir_p = PathBuf::from(git_dir_raw.trim());
    let git_dir = if git_dir_p.is_absolute() {
        git_dir_p
    } else {
        Path::new(&root).join(git_dir_p)
    };
    let common_raw = run_git(&root, &["rev-parse", "--git-common-dir"]).ok();
    let common_dir = common_raw.and_then(|s| {
        let p = PathBuf::from(s.trim());
        let resolved = if p.is_absolute() { p } else { Path::new(&root).join(p) };
        if resolved != git_dir && resolved.is_dir() {
            Some(resolved)
        } else {
            None
        }
    });
    Some((root, git_dir, common_dir))
}

fn is_relevant_git_event_path(p: &Path) -> bool {
    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    matches!(name, "HEAD" | "index" | "MERGE_HEAD" | "ORIG_HEAD" | "packed-refs")
        || p.to_string_lossy().contains("refs")
}

#[tauri::command]
pub async fn watch_git_repo(
    app: AppHandle,
    state: State<'_, Arc<GitWatcherState>>,
    cwd: String,
) -> Result<(), String> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let Some((repo_root, git_dir, common_dir)) = resolve_git_watch_dirs(&cwd) else {
            *state.inner.lock() = None;
            return Ok(());
        };

        {
            let guard = state.inner.lock();
            if let Some(active) = guard.as_ref() {
                if active.git_dir == git_dir {
                    return Ok(());
                }
            }
        }

        let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
        let mut watcher = recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(event) = res {
                match event.kind {
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_) => {
                        let _ = tx.send(event.paths);
                    }
                    _ => {}
                }
            }
        })
        .map_err(|e| format!("Falha ao criar watcher Git: {e}"))?;

        watcher
            .watch(&git_dir, RecursiveMode::NonRecursive)
            .map_err(|e| format!("Falha ao observar .git: {e}"))?;
        if let Some(ref cdir) = common_dir {
            let _ = watcher.watch(cdir, RecursiveMode::NonRecursive);
        }

        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop);
        let emit_root = repo_root.clone();

        std::thread::Builder::new()
            .name("cajuterm-git-watcher".to_string())
            .spawn(move || {
                let debounce = Duration::from_millis(400);
                while let Ok(first) = rx.recv() {
                    if stop_thread.load(Ordering::Relaxed) {
                        break;
                    }
                    let mut paths: HashSet<PathBuf> = first.into_iter().collect();
                    let mut deadline = Instant::now() + debounce;
                    loop {
                        let now = Instant::now();
                        if now >= deadline {
                            break;
                        }
                        match rx.recv_timeout(deadline - now) {
                            Ok(more) => {
                                paths.extend(more);
                                deadline = Instant::now() + debounce;
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => break,
                            Err(mpsc::RecvTimeoutError::Disconnected) => return,
                        }
                    }
                    if stop_thread.load(Ordering::Relaxed) {
                        break;
                    }
                    if paths.iter().any(|p| is_relevant_git_event_path(p)) {
                        let _ = app.emit("cajuterm://git-changed", emit_root.clone());
                    }
                }
            })
            .map_err(|e| format!("Falha ao iniciar thread do watcher Git: {e}"))?;

        let mut guard = state.inner.lock();
        if let Some(prev) = guard.take() {
            prev.stop.store(true, Ordering::Relaxed);
        }
        *guard = Some(ActiveGitWatcher {
            git_dir,
            stop,
            _watcher: watcher,
        });
        Ok(())
    })
    .await
    .map_err(|e| format!("Falha interna em watch_git_repo: {e}"))?
}

#[tauri::command]
pub async fn git_list_worktrees(cwd: String) -> Result<Vec<WorktreeInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || git_list_worktrees_sync(&cwd))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_create_worktree(
    cwd: String,
    branch: String,
    base_branch: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_create_worktree_sync(&cwd, &branch, base_branch.as_deref())
    })
    .await
    .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_remove_worktree(cwd: String, path: String, force: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_remove_worktree_sync(&cwd, &path, force))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_status_summary(cwd: String) -> Result<GitStatusSummary, String> {
    tauri::async_runtime::spawn_blocking(move || git_status_summary_sync(&cwd))
        .await
        .map_err(|e| format!("Erro interno: {e}"))
}

#[tauri::command]
pub async fn git_checkpoint_create(
    cwd: String,
    label: Option<String>,
) -> Result<CheckpointInfo, String> {
    tauri::async_runtime::spawn_blocking(move || git_checkpoint_create_sync(&cwd, label.as_deref()))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_checkpoint_list(cwd: String) -> Result<Vec<CheckpointInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || git_checkpoint_list_sync(&cwd))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_checkpoint_restore(cwd: String, ref_name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_checkpoint_restore_sync(&cwd, &ref_name))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_diff_files(cwd: String) -> Result<Vec<GitDiffFileSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || git_diff_files_sync(&cwd))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[tauri::command]
pub async fn git_diff_file(cwd: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_diff_file_sync(&cwd, &path))
        .await
        .map_err(|e| format!("Erro interno: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_and_rejects_oversized_clipboard_images() {
        let png_bytes: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        let b64 = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png_bytes)
        );
        let saved = save_clipboard_image_sync(&b64).expect("save valid png");
        let read_back = fs::read(&saved).expect("read saved png");
        assert_eq!(read_back, png_bytes);
        let _ = fs::remove_file(&saved);

        let huge_b64 = "A".repeat((MAX_CLIP_IMAGE_BYTES + 100) * 4 / 3);
        assert!(save_clipboard_image_sync(&huge_b64).is_err());
    }

    #[test]
    fn lists_project_files_ignoring_heavy_dirs() {
        let base = std::env::temp_dir().join(format!(
            "cajuterm-files-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(1)
        ));
        let _ = fs::create_dir_all(base.join("src"));
        let _ = fs::create_dir_all(base.join("node_modules/pkg"));
        let _ = fs::create_dir_all(base.join(".git/objects"));
        let _ = fs::write(base.join("src/main.ts"), b"");
        let _ = fs::write(base.join("node_modules/pkg/main.ts"), b"");
        let _ = fs::write(base.join(".git/HEAD"), b"");

        let found = list_project_files_sync(base.to_string_lossy().as_ref(), "main", 20)
            .expect("list files");
        assert_eq!(found, vec!["src/main.ts".to_string()]);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn validates_git_inputs_against_flag_injection() {
        assert!(validate_git_branch("--upload-pack=evil").is_err());
        assert!(validate_git_branch("feat/a..b").is_err());
        assert!(validate_git_branch("feat/new-ui").is_ok());
        assert!(validate_rel_path("../secret").is_err());
        assert!(validate_rel_path("--option").is_err());
        assert!(validate_rel_path("src/main.ts").is_ok());
    }

    #[test]
    fn git_hud_checkpoint_diff_and_worktree_roundtrip() {
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let base = std::env::temp_dir().join(format!(
            "cajuterm-git-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(1)
        ));
        fs::create_dir_all(&base).unwrap();
        let cwd = base.to_string_lossy().into_owned();

        run_git(&cwd, &["init"]).unwrap();
        run_git(&cwd, &["config", "user.email", "test@cajuterm.dev"]).unwrap();
        run_git(&cwd, &["config", "user.name", "CajuTerm Test"]).unwrap();
        fs::write(base.join("app.txt"), "v1\n").unwrap();
        run_git(&cwd, &["add", "app.txt"]).unwrap();
        run_git(&cwd, &["commit", "-m", "init"]).unwrap();

        fs::write(base.join("app.txt"), "v2\n").unwrap();
        let st = git_status_summary_sync(&cwd);
        assert!(st.is_repo);
        assert_eq!(st.modified, 1);

        let files = git_diff_files_sync(&cwd).unwrap();
        assert!(files.iter().any(|f| f.path == "app.txt"));
        let diff = git_diff_file_sync(&cwd, "app.txt").unwrap();
        assert!(diff.contains("+v2"));

        let cp = git_checkpoint_create_sync(&cwd, Some("before-risk")).unwrap();
        let cps = git_checkpoint_list_sync(&cwd).unwrap();
        assert!(cps.iter().any(|c| c.ref_name == cp.ref_name));

        fs::write(base.join("app.txt"), "v3-broken\n").unwrap();
        git_checkpoint_restore_sync(&cwd, &cp.ref_name).unwrap();
        assert_eq!(fs::read_to_string(base.join("app.txt")).unwrap().trim(), "v2");

        let wt_path = git_create_worktree_sync(&cwd, "feat/wt-test", None).unwrap();
        let wts = git_list_worktrees_sync(&cwd).unwrap();
        assert!(wts.iter().any(|w| w.branch == "feat/wt-test"));
        git_remove_worktree_sync(&cwd, &wt_path, true).unwrap();

        let _ = fs::remove_dir_all(&base);
    }
}
