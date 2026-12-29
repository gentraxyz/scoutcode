use crate::api::{Content, Message};
use crate::config::{home, write_safely};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cost: f64,
    pub requests: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<f64>,
    #[serde(default)]
    pub cached_tokens: u64,
}

/// A saved conversation. The old CLI used the same format, so its chats can still be resumed.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Session {
    pub id: String,
    pub cwd: String,
    pub created: u64,
    pub updated: u64,
    pub title: String,
    pub model: String,
    /// Without the system prompt, which is rebuilt each run.
    pub messages: Vec<Message>,
    pub totals: Totals,
    /// The permission mode last told to the model in the messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// The date, branch, listing and memories last told to the model in the messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<crate::prompt::Workspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// The last turn ended in an error, so the sidebar shows it red until the next turn starts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub errored: bool,
    /// The CLI's own session that holds this conversation up to message `at`, so the next turn resumes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<CliSession>,
    /// A chat held by a coding agent's own terminal app (only "freebuff"), which the user types to by hand. Scout
    /// keeps no messages for it: the chat shows that app in the middle of the window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// That app's own conversation in this chat, so reopening the chat continues it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_chat: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CliSession {
    pub provider: String,
    pub id: String,
    pub model: String,
    pub at: usize,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn dir() -> PathBuf {
    home().join("sessions")
}

pub fn new_session(cwd: &str, model: &str) -> Session {
    let secs = now_ms() / 1000;
    let (y, mo, d, h, mi, s) = civil(secs);
    let mut rnd = [0u8; 2];
    let _ = getrandom::fill(&mut rnd);
    let id = format!("{y:04}{mo:02}{d:02}{h:02}{mi:02}{s:02}-{:04x}", u16::from_le_bytes(rnd));
    Session { id, cwd: cwd.to_string(), created: now_ms(), updated: now_ms(), title: String::new(), model: model.to_string(), messages: vec![], totals: Totals::default(), mode: None, workspace: None, provider: None, errored: false, cli: None, app: None, app_chat: None }
}

/// UTC date and time from Unix seconds.
pub fn civil(secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (y, m, d, (rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32)
}

pub fn save_session(s: &mut Session) {
    flush_saves();
    stamp_and_write(s);
}

fn stamp_and_write(s: &mut Session) {
    if s.messages.is_empty() && s.app.is_none() {
        return;
    }
    s.updated = now_ms();
    if s.title.is_empty() {
        let first = s.messages.iter().find_map(|m| match m {
            Message::User { content } => Some(crate::attach::split(&content.text()).0),
            _ => None,
        });
        let t: String = first.unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
        s.title = if t.is_empty() { "untitled".into() } else { t };
    }
    write_now(s);
}

enum SaveJob {
    Save(Box<Session>),
    /// Answered once every save queued before it is on disk.
    Flush(std::sync::mpsc::Sender<()>),
}

static SAVER: std::sync::OnceLock<std::sync::mpsc::Sender<SaveJob>> = std::sync::OnceLock::new();

/// Queues the chat to be written on a saver thread, so serializing a long conversation doesn't stall the turn.
/// Saves are written in the order they're sent. Every direct write (save_session, write_session, delete_session) waits
/// for the queue first, so a queued save can't land on top of a newer one or bring back a deleted chat.
pub fn save_session_bg(s: &Session) {
    let tx = SAVER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<SaveJob>();
        std::thread::spawn(move || {
            while let Ok(job) = rx.recv() {
                match job {
                    SaveJob::Save(mut s) => stamp_and_write(&mut s),
                    SaveJob::Flush(done) => {
                        let _ = done.send(());
                    }
                }
            }
        });
        tx
    });
    let _ = tx.send(SaveJob::Save(Box::new(s.clone())));
}

/// Waits until every queued background save is written. Nothing to wait for if none was ever queued.
pub fn flush_saves() {
    if let Some(tx) = SAVER.get() {
        let (done, wait) = std::sync::mpsc::channel();
        if tx.send(SaveJob::Flush(done)).is_ok() {
            let _ = wait.recv();
        }
    }
}

/// Writes the chat as it is, without stamping it as just used or titling it.
pub fn write_session(s: &Session) {
    flush_saves();
    write_now(s);
}

fn write_now(s: &Session) {
    if let Ok(text) = serde_json::to_vec(s) {
        let _ = write_safely(&dir().join(format!("{}.json", s.id)), &text);
    }
}

pub fn load_session(id: &str) -> Option<Session> {
    serde_json::from_slice(&std::fs::read(dir().join(format!("{id}.json"))).ok()?).ok()
}

pub fn delete_session(id: &str) -> std::io::Result<()> {
    flush_saves();
    let _ = std::fs::remove_file(checkpoints_file(id));
    std::fs::remove_file(dir().join(format!("{id}.json")))
}

/// Kept apart from the chats, since they hold whole files and the sidebar reads every chat.
fn checkpoints_file(id: &str) -> PathBuf {
    home().join("checkpoints").join(format!("{id}.json"))
}

/// What a chat's turns changed, so it can be rewound after it's reopened. Removed when there's nothing to keep.
pub fn save_checkpoints<T: Serialize>(id: &str, cps: &[T]) {
    let file = checkpoints_file(id);
    if cps.is_empty() {
        let _ = std::fs::remove_file(&file);
        return;
    }
    if let Ok(text) = serde_json::to_vec(cps) {
        let _ = write_safely(&file, &text);
    }
}

pub fn load_checkpoints<T: serde::de::DeserializeOwned>(id: &str) -> Option<Vec<T>> {
    serde_json::from_slice(&std::fs::read(checkpoints_file(id)).ok()?).ok()
}

/// Ids of the saved chats whose title or text contains `q`, ignoring case. Only the files that changed since the last
/// search are read (the rest are remembered), but run it off the UI thread.
pub fn search_sessions(q: &str) -> Vec<String> {
    let q = q.to_lowercase();
    let mut cache = SEARCH.lock().unwrap();
    let mut seen = HashMap::with_capacity(cache.len());
    let mut out = vec![];
    for e in std::fs::read_dir(dir()).into_iter().flatten().flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "json") {
            continue;
        }
        let Ok(m) = e.metadata() else { continue };
        let st = stamp(&m);
        let name = e.file_name().to_string_lossy().into_owned();
        let entry = match cache.remove(&name) {
            Some(c) if c.0 == st => c,
            _ => {
                let Ok(s) = std::fs::read(&p).map(|b| serde_json::from_slice::<Session>(&b)) else { continue };
                let Ok(s) = s else { continue };
                (st, s.id.clone(), searchable(&s))
            }
        };
        if entry.2.contains(&q) {
            out.push(entry.1.clone());
        }
        seen.insert(name, entry);
    }
    *cache = seen;
    out
}

/// What a search looks through in a chat, lowercased: its title, what the user wrote and what Scout answered.
fn searchable(s: &Session) -> String {
    let mut text = s.title.to_lowercase();
    for m in &s.messages {
        let part = match m {
            Message::User { content } => crate::attach::split(&content.text()).0.to_lowercase(),
            Message::Assistant { content: Some(c), .. } => c.to_lowercase(),
            _ => continue,
        };
        // A separator no query has, so a match can't span two messages.
        text.push('\0');
        text.push_str(&part);
    }
    text
}

/// A chat file's size and last write (in nanoseconds), to tell whether what was read from it before still holds.
type Stamp = (u64, u64);

fn stamp(m: &std::fs::Metadata) -> Stamp {
    let t = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64);
    (m.len(), t)
}

/// The searchable text of each chat file, by file name, with the file's stamp and the chat's id.
static SEARCH: std::sync::LazyLock<Mutex<HashMap<String, (Stamp, String, String)>>> = std::sync::LazyLock::new(Default::default);

#[derive(Clone, Debug)]
pub struct SessionInfo {
    pub id: String,
    pub cwd: String,
    pub title: String,
    pub updated: u64,
    pub errored: bool,
    /// Set on a chat held by a coding agent's own terminal app (see `Session::app`).
    pub app: Option<String>,
}

#[derive(Deserialize)]
struct Head {
    id: String,
    cwd: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    updated: u64,
    #[serde(default)]
    errored: bool,
    #[serde(default)]
    app: Option<String>,
}

pub fn same_dir(a: &str, b: &str) -> bool {
    let n = |p: &str| {
        let p = Path::new(p).components().collect::<PathBuf>();
        let s = p.to_string_lossy().to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    n(a) == n(b)
}

/// Titles the model wrote for chats, by session id. Kept apart from the chat files so a title that arrives while the
/// chat is still being saved can't be overwritten by that save.
fn titles_file() -> PathBuf {
    home().join("titles.json")
}

pub fn generated_titles() -> HashMap<String, String> {
    std::fs::read(titles_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save_generated_title(id: &str, title: &str) {
    let mut all = generated_titles();
    all.insert(id.to_string(), title.to_string());
    if let Ok(text) = serde_json::to_vec(&all) {
        let _ = write_safely(&titles_file(), &text);
    }
}

/// What the sidebar needs from a chat file, as of the file's size and last write.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Indexed {
    len: u64,
    modified: u64,
    id: String,
    cwd: String,
    title: String,
    updated: u64,
    errored: bool,
    #[serde(default)]
    app: Option<String>,
}

/// The heads of the chat files, by file name. Kept in memory and in sessions-index.json, so listing the chats (at start,
/// after every turn, on every chat switch) reads only the files that changed instead of every chat in full.
static INDEX: Mutex<Option<HashMap<String, Indexed>>> = Mutex::new(None);

/// Every saved session in every folder, newest first.
pub fn list_sessions() -> Vec<SessionInfo> {
    let titles = generated_titles();
    let mut out = heads(&dir(), &home().join("sessions-index.json"), &mut INDEX.lock().unwrap());
    for s in &mut out {
        if let Some(t) = titles.get(&s.id) {
            s.title = t.clone();
        }
    }
    out
}

fn heads(dir: &Path, index_file: &Path, cache: &mut Option<HashMap<String, Indexed>>) -> Vec<SessionInfo> {
    let old = cache.take().unwrap_or_else(|| std::fs::read(index_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default());
    let mut new = HashMap::with_capacity(old.len());
    // A file written in the last few seconds is read again even when its stamp matches: on a file system with a coarse
    // clock (FAT's two seconds), a quick second save of the same size would look unchanged.
    let recent = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64).saturating_sub(3_000_000_000);
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "json") {
            continue;
        }
        let Ok(m) = e.metadata() else { continue };
        let (len, modified) = stamp(&m);
        let name = e.file_name().to_string_lossy().into_owned();
        let h = match old.get(&name) {
            Some(h) if h.len == len && h.modified == modified && modified < recent => h.clone(),
            _ => {
                let Ok(bytes) = std::fs::read(&p) else { continue };
                let Ok(h) = serde_json::from_slice::<Head>(&bytes) else { continue };
                Indexed { len, modified, id: h.id, cwd: h.cwd, title: h.title, updated: h.updated, errored: h.errored, app: h.app }
            }
        };
        new.insert(name, h);
    }
    if new != old {
        if let Ok(text) = serde_json::to_vec(&new) {
            let _ = write_safely(index_file, &text);
        }
    }
    let mut out: Vec<SessionInfo> = new.values().map(|h| SessionInfo { id: h.id.clone(), cwd: h.cwd.clone(), title: h.title.clone(), updated: h.updated, errored: h.errored, app: h.app.clone() }).collect();
    out.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| b.id.cmp(&a.id)));
    *cache = Some(new);
    out
}

pub fn ago(ts: u64) -> String {
    let s = now_ms().saturating_sub(ts) / 1000;
    match s {
        0..60 => format!("{s}s ago"),
        60..3600 => format!("{}m ago", s / 60),
        3600..86_400 => format!("{}h ago", s / 3600),
        _ => format!("{}d ago", s / 86_400),
    }
}

/// A conversation found in a standalone Claude Code (`~/.claude`) or Codex (`~/.codex`) install on this PC.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DetectedChat {
    pub id: String,
    /// `"claude"` or `"codex"`.
    pub source: String,
    pub cwd: String,
    pub project: String,
    pub title: String,
    pub messages: usize,
    pub updated: u64,
    pub ago: String,
}

fn user_home() -> PathBuf {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_default()
}

fn claude_home() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).unwrap_or_else(|| user_home().join(".claude"))
}

fn codex_home() -> PathBuf {
    std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| user_home().join(".codex"))
}

fn walk_jsonl(root: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 || !root.is_dir() {
        return;
    }
    let Ok(rd) = std::fs::read_dir(root) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name();
        let name_str = name.to_string_lossy();
        if p.is_dir() {
            if name_str != "subagents" {
                walk_jsonl(&p, depth - 1, out);
            }
        } else if p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
}

fn extract_text_blocks(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|b| {
                let kind = b.get("type").and_then(Value::as_str).unwrap_or("text");
                if matches!(kind, "text" | "input_text" | "output_text") {
                    b.get("text").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn is_system_injection(t: &str) -> bool {
    let t = t.trim_start();
    t.starts_with("<environment_context>")
        || t.starts_with("<user_instructions>")
        || t.starts_with("<permissions")
        || t.starts_with("<INSTRUCTIONS>")
        || t.starts_with("# AGENTS.md")
        || t.starts_with("<command-name>")
        || t.starts_with("<local-command-")
        || t.starts_with("[Request interrupted")
}

fn push_turn(messages: &mut Vec<Message>, role: &str, text: String) {
    let text = text.trim();
    if text.is_empty() || is_system_injection(text) {
        return;
    }
    match (role, messages.last_mut()) {
        ("user", Some(Message::User { content: Content::Text(prev) })) => {
            if prev != text {
                prev.push_str("\n\n");
                prev.push_str(text);
            }
        }
        ("assistant", Some(Message::Assistant { content: Some(prev), .. })) => {
            if prev != text {
                prev.push_str("\n\n");
                prev.push_str(text);
            }
        }
        ("user", _) => messages.push(Message::User { content: Content::Text(text.to_string()) }),
        ("assistant", _) => messages.push(Message::Assistant { content: Some(text.to_string()), reasoning_content: None, tool_calls: None, model: None, provider: None }),
        _ => {}
    }
}

fn parse_external_file(source: &str, file: &Path) -> Option<Session> {
    let meta = std::fs::metadata(file).ok()?;
    if meta.len() == 0 || meta.len() > 16 * 1024 * 1024 {
        return None;
    }
    let updated = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or_else(now_ms);
    let raw = std::fs::read_to_string(file).ok()?;

    let mut cwd = String::new();
    let mut summary = String::new();
    let mut messages = Vec::new();
    let mut event_messages = Vec::new();

    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(Value::as_str).or_else(|| v.pointer("/payload/cwd").and_then(Value::as_str)).filter(|s| !s.trim().is_empty()) {
                cwd = c.to_string();
            }
        }
        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
        if source == "claude" {
            if kind == "summary" {
                if let Some(s) = v.get("summary").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    summary = s.to_string();
                }
                continue;
            }
            let msg = v.get("message").unwrap_or(&v);
            let role = msg.get("role").and_then(Value::as_str).unwrap_or(kind);
            if matches!(role, "user" | "assistant") {
                let text = extract_text_blocks(msg.get("content"));
                push_turn(&mut messages, role, text);
            }
        } else {
            if kind == "event_msg" {
                if let Some(p) = v.get("payload") {
                    match p.get("type").and_then(Value::as_str).unwrap_or("") {
                        "user_message" => {
                            if let Some(m) = p.get("message").or_else(|| p.get("text")).and_then(Value::as_str) {
                                push_turn(&mut event_messages, "user", m.to_string());
                            }
                        }
                        "agent_message" => {
                            if let Some(m) = p.get("message").or_else(|| p.get("text")).and_then(Value::as_str) {
                                push_turn(&mut event_messages, "assistant", m.to_string());
                            }
                        }
                        _ => {}
                    }
                }
                continue;
            }
            let item = if kind == "response_item" { v.get("payload").unwrap_or(&v) } else { &v };
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            if item_type == "message" || matches!(kind, "user" | "assistant") {
                let role = item.get("role").and_then(Value::as_str).unwrap_or(kind);
                if matches!(role, "user" | "assistant") {
                    let text = extract_text_blocks(item.get("content"));
                    push_turn(&mut messages, role, text);
                }
            }
        }
    }

    if !event_messages.is_empty() {
        messages = event_messages;
    }
    if !messages.iter().any(|m| matches!(m, Message::User { .. })) {
        return None;
    }
    if cwd.is_empty() {
        cwd = user_home().to_string_lossy().to_string();
    }
    let first_user = messages.iter().find_map(|m| match m {
        Message::User { content } => Some(content.text()),
        _ => None,
    }).unwrap_or_default();
    let fallback_title: String = first_user.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    let title: String = if !summary.is_empty() { summary.chars().take(80).collect() } else if !fallback_title.is_empty() { fallback_title } else { "Imported chat".into() };

    let mut hash = Sha256::new();
    hash.update(source.as_bytes());
    hash.update(b":");
    hash.update(file.to_string_lossy().as_bytes());
    let digest = hash.finalize();
    let hex: String = digest[..6].iter().map(|b| format!("{b:02x}")).collect();
    let id = format!("{source}-{hex}");
    let model = if source == "claude" { "claude/auto".into() } else { "codex/auto".into() };

    Some(Session {
        id,
        cwd,
        created: updated,
        updated,
        title,
        model,
        messages,
        totals: Totals::default(),
        mode: None,
        workspace: None,
        provider: if source == "claude" { Some("claude".into()) } else { Some("codex".into()) },
        errored: false,
        cli: None,
        app: None,
        app_chat: None,
    })
}

pub fn collect_external_sessions(claude_root: &Path, codex_root: &Path, sessions_dir: &Path) -> Vec<(String, Session)> {
    let mut claude_files = Vec::new();
    walk_jsonl(&claude_root.join("projects"), 3, &mut claude_files);
    let mut codex_files = Vec::new();
    walk_jsonl(&codex_root.join("sessions"), 4, &mut codex_files);
    walk_jsonl(&codex_root.join("archived_sessions"), 2, &mut codex_files);

    let mut found = Vec::new();
    for f in claude_files {
        if let Some(s) = parse_external_file("claude", &f) {
            if !sessions_dir.join(format!("{}.json", s.id)).exists() {
                found.push(("claude".to_string(), s));
            }
        }
    }
    for f in codex_files {
        if let Some(s) = parse_external_file("codex", &f) {
            if !sessions_dir.join(format!("{}.json", s.id)).exists() {
                found.push(("codex".to_string(), s));
            }
        }
    }
    found.sort_by(|a, b| b.1.updated.cmp(&a.1.updated));
    found.truncate(40);
    found
}

pub fn detect_external_chats() -> Vec<DetectedChat> {
    collect_external_sessions(&claude_home(), &codex_home(), &dir())
        .into_iter()
        .map(|(source, s)| {
            let project = Path::new(&s.cwd).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| s.cwd.clone());
            DetectedChat {
                id: s.id,
                source,
                cwd: s.cwd,
                project,
                title: s.title,
                messages: s.messages.len(),
                ago: ago(s.updated),
                updated: s.updated,
            }
        })
        .collect()
}

pub fn import_external_sessions(ids: &[String]) -> Vec<Session> {
    import_external_from(&claude_home(), &codex_home(), &dir(), ids)
}

pub fn import_external_from(claude_root: &Path, codex_root: &Path, sessions_dir: &Path, ids: &[String]) -> Vec<Session> {
    let _ = std::fs::create_dir_all(sessions_dir);
    let mut imported = Vec::new();
    for (_, s) in collect_external_sessions(claude_root, codex_root, sessions_dir) {
        if !ids.iter().any(|id| id == &s.id) {
            continue;
        }
        let file = sessions_dir.join(format!("{}.json", s.id));
        if let Ok(bytes) = serde_json::to_vec(&s) {
            if std::fs::write(&file, bytes).is_ok() {
                imported.push(s);
            }
        }
    }
    imported
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_chats_from_the_index_and_follows_changes() {
        let base = std::env::temp_dir().join(format!("scout-index-{}", now_ms()));
        let sessions = base.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let index = base.join("sessions-index.json");
        let write = |id: &str, title: &str, updated: u64| {
            let body = serde_json::json!({"id": id, "cwd": "C:\\dev", "created": 1, "updated": updated, "title": title, "model": "m", "messages": [], "totals": Totals::default()});
            std::fs::write(sessions.join(format!("{id}.json")), body.to_string()).unwrap();
        };
        write("a", "first", 10);
        write("b", "second", 20);
        let mut cache = None;
        let ids = |v: Vec<SessionInfo>| v.into_iter().map(|s| (s.id, s.title)).collect::<Vec<_>>();
        assert_eq!(ids(heads(&sessions, &index, &mut cache)), [("b".into(), "second".into()), ("a".into(), "first".into())]);
        assert!(index.exists());

        // A file that changed is read again; a removed one goes; what's on disk is read when nothing is in memory.
        write("a", "first, renamed", 30);
        std::fs::remove_file(sessions.join("b.json")).unwrap();
        assert_eq!(ids(heads(&sessions, &index, &mut cache)), [("a".into(), "first, renamed".into())]);
        let mut fresh = None;
        assert_eq!(ids(heads(&sessions, &index, &mut fresh)), [("a".into(), "first, renamed".into())]);

        // An entry whose stamp doesn't match the file is read again.
        let mut stale = cache.clone();
        let e = stale.as_mut().unwrap().get_mut("a.json").unwrap();
        e.modified = 1;
        e.title = "from the index".into();
        assert_eq!(ids(heads(&sessions, &index, &mut stale)), [("a".into(), "first, renamed".into())]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn detects_and_imports_claude_and_codex_chats() {
        let base = std::env::temp_dir().join(format!("scout-ext-chats-{}", now_ms()));
        let claude = base.join("claude");
        let codex = base.join("codex");
        let sessions = base.join("sessions");
        std::fs::create_dir_all(claude.join("projects").join("proj-a")).unwrap();
        std::fs::create_dir_all(codex.join("sessions").join("2026").join("11").join("05")).unwrap();

        let claude_jsonl = claude.join("projects").join("proj-a").join("chat1.jsonl");
        std::fs::write(
            &claude_jsonl,
            concat!(
                r#"{"type":"user","cwd":"C:\\dev\\alpha","message":{"role":"user","content":"Fix the auth middleware bug"}}"#, "\n",
                r#"{"type":"assistant","cwd":"C:\\dev\\alpha","message":{"role":"assistant","content":[{"type":"text","text":"I fixed the token check in auth.ts."}]}}"#, "\n"
            ),
        ).unwrap();

        let codex_jsonl = codex.join("sessions").join("2026").join("11").join("05").join("rollout-1.jsonl");
        std::fs::write(
            &codex_jsonl,
            concat!(
                r#"{"type":"session_meta","payload":{"id":"1","cwd":"C:\\dev\\beta"}}"#, "\n",
                r#"{"type":"event_msg","payload":{"type":"user_message","message":"Add dark mode support"}}"#, "\n",
                r#"{"type":"event_msg","payload":{"type":"agent_message","message":"Added dark theme variables."}}"#, "\n"
            ),
        ).unwrap();

        let found = collect_external_sessions(&claude, &codex, &sessions);
        assert_eq!(found.len(), 2);
        let ids: Vec<String> = found.iter().map(|(_, s)| s.id.clone()).collect();
        let imported = import_external_from(&claude, &codex, &sessions, &ids);
        assert_eq!(imported.len(), 2);
        assert!(collect_external_sessions(&claude, &codex, &sessions).is_empty(), "already imported chats are skipped");
        let _ = std::fs::remove_dir_all(&base);
    }
}
