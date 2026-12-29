//! Freebuff, Codebuff's free coding agent (paid for by ads). Scout only opens its own terminal UI in a panel tab, where
//! the user types to it by hand: Scout sends it nothing and doesn't run models on it. Its terms forbid wrappers and
//! automation, so keep it that way.
//!
//! The CLI is downloaded the first time it's opened and checked against the hashes its npm package lists. Its login,
//! settings and chats are in ~/.scoutcode/runtime/freebuff-home (`FREEBUFF_CONFIG_DIR`), apart from any other Freebuff
//! on this PC; it signs in from its own screen.

use portable_pty::CommandBuilder;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The CLI's version, from npm's `freebuff` package. It only changes with a Scout release.
const VERSION: &str = "0.2.38";
/// Each platform's archive at that version and its SHA-256, from `binaryChecksums` in that package's package.json.
/// Windows on Arm runs the x64 build through emulation.
const PACKAGES: [(&str, &str); 5] = [
    ("freebuff-win32-x64.tar.gz", "7a122a37dd18342e21de7d3b9d1566ea5bc7f7f71ae35e8ecd184972eab548e8"),
    ("freebuff-darwin-arm64.tar.gz", "e546fab25f8459f2d7dd3f96616dfcb5eab8a878314fd477a3fc01a2c7d6d23e"),
    ("freebuff-darwin-x64.tar.gz", "ea15a5aba574b44495bb9f9e04c48a47abd445d45b55cb7ece26c15c15e8c379"),
    ("freebuff-linux-arm64.tar.gz", "cd68e2e41295578a545cd020437fb913cfb6e9aac247319156759985939b270f"),
    ("freebuff-linux-x64.tar.gz", "0712b3653a0c06bb0bd1aa9b78dee51982a29b2edd5cff2f1c1007ce7a355e13"),
];
const NAME: &str = "Freebuff";

fn package() -> Result<(&'static str, &'static str), String> {
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let name = if cfg!(windows) {
        "freebuff-win32-x64.tar.gz".to_string()
    } else if cfg!(target_os = "macos") {
        format!("freebuff-darwin-{arch}.tar.gz")
    } else {
        format!("freebuff-linux-{arch}.tar.gz")
    };
    PACKAGES.iter().find(|p| p.0 == name).copied().ok_or_else(|| format!("Freebuff isn't available as {name}."))
}

fn root() -> PathBuf {
    crate::config::home().join("runtime").join("freebuff")
}

/// A folder only gets this name once it's complete, so one that exists can be used.
fn exe() -> PathBuf {
    root().join(VERSION).join(if cfg!(windows) { "freebuff.exe" } else { "freebuff" })
}

pub fn installed() -> bool {
    exe().is_file()
}

/// Downloads the CLI (about 50 MB, 125 MB unpacked) unless it's there. The download must match its hash.
fn ensure_runtime(progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    static INSTALLING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    if installed() {
        return Ok(());
    }
    let (name, want) = package()?;
    let url = format!("https://codebuff.com/api/releases/download/{VERSION}/{name}");
    crate::acp::install(NAME, &url, want, &root(), VERSION, &|file, to| crate::devin::unpack(file, name, to), progress)
}

/// Freebuff's own folder: its login, settings and chats.
fn home() -> PathBuf {
    crate::config::home().join("runtime").join("freebuff-home")
}

/// Settings from outside that would change which account, server or trust it runs with (an API key, a development
/// server, `CODEBUFF_TRUST_AGENT_DIRS`). Its config folder is Scout's own.
fn is_outside_setting(name: &str) -> bool {
    let n = name.to_uppercase();
    (n.starts_with("CODEBUFF_") || n.starts_with("FREEBUFF_") || n.starts_with("NEXT_PUBLIC_")) && n != "FREEBUFF_CONFIG_DIR"
}

/// Freebuff's own terminal UI in `cwd`, for the user to type to by hand in a Freebuff chat or Scout's panel. With
/// `resume`, it opens on that conversation of its own (`--continue`, as the user could type themselves).
pub fn cli(cwd: &str, resume: Option<&str>, progress: &mut dyn FnMut(u64, u64)) -> Result<CommandBuilder, String> {
    ensure_runtime(progress)?;
    std::fs::create_dir_all(home()).map_err(|e| e.to_string())?;
    let cwd = Path::new(cwd);
    let mut c = CommandBuilder::new(exe());
    c.arg("--cwd");
    c.arg(cwd);
    if let Some(id) = resume.filter(|id| is_chat_id(id) && chats_dir(cwd).join(id).is_dir()) {
        c.arg("--continue");
        c.arg(id);
    }
    c.cwd(cwd);
    for (k, _) in std::env::vars_os() {
        if is_outside_setting(&k.to_string_lossy()) {
            c.env_remove(&k);
        }
    }
    c.env("FREEBUFF_CONFIG_DIR", home());
    Ok(c)
}

/// Its conversations are folders named for when they began, like `2026-12-08T17-43-12.890Z`.
fn is_chat_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
}

/// Where Freebuff keeps the conversations of the project in `cwd`: under the project root's folder name. That root is
/// the git repo's top when there is one, so the nearest folder up with a `.git` that has chats wins over `cwd`.
fn chats_dir(cwd: &Path) -> PathBuf {
    let of = |d: &Path| home().join("projects").join(d.file_name().unwrap_or(d.as_os_str())).join("chats");
    cwd.ancestors().find(|d| d.join(".git").exists()).map(of).filter(|d| d.is_dir()).unwrap_or_else(|| of(cwd))
}

/// One of Freebuff's conversations, as a Scout chat shows it.
pub struct Conversation {
    pub id: String,
    /// Its first message, cut to a line.
    pub title: String,
    /// When it last changed, in ms since the epoch.
    pub updated: u64,
    /// Its last message is an answer Freebuff hasn't finished.
    pub working: bool,
}

/// When a conversation last changed, in ms since the epoch; None before its first message.
fn written(dir: &Path) -> Option<u64> {
    Some(std::fs::metadata(dir.join("chat-messages.json")).ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
}

fn read_conversation(dir: &Path) -> Option<Conversation> {
    let file = dir.join("chat-messages.json");
    let updated = written(dir)?;
    let messages: Vec<serde_json::Value> = serde_json::from_slice(&std::fs::read(&file).ok()?).ok()?;
    let first = messages.iter().find(|m| m["variant"] == "user").and_then(|m| m["content"].as_str()).unwrap_or("");
    let title: String = first.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    let working = messages.iter().rev().find_map(shown_message).is_some_and(|m| m["who"] == "ai" && m["done"] == false);
    Some(Conversation { id: dir.file_name()?.to_string_lossy().into_owned(), title, updated, working })
}

/// The conversation a Freebuff chat in `cwd` holds: the one it had (`current`) while it's still being written to, else
/// the newest written since `since` (when this chat's Freebuff started) that no other chat holds (`taken`), else still
/// `current`. Freebuff starts a new one on /new, so the chat follows it there.
pub fn conversation(cwd: &str, since: u64, current: Option<&str>, taken: &[String]) -> Option<Conversation> {
    let dir = chats_dir(Path::new(cwd));
    let had = current.filter(|id| is_chat_id(id)).and_then(|id| read_conversation(&dir.join(id)));
    let newest = newest(&dir, since, taken);
    match (had, newest) {
        // Written to since it started: it's still this chat's, unless one begun after it (by /new) is newer.
        (Some(h), Some(n)) if h.updated >= since && n.id <= h.id => Some(h),
        (h, n) => n.or(h),
    }
}

/// Only the newest one's messages are read: this runs every few seconds while a Freebuff chat is open.
fn newest(dir: &Path, since: u64, taken: &[String]) -> Option<Conversation> {
    let path = std::fs::read_dir(dir).ok()?.flatten()
        .filter(|e| { let n = e.file_name().to_string_lossy().into_owned(); is_chat_id(&n) && !taken.contains(&n) })
        .filter_map(|e| Some((written(&e.path())?, e.path())))
        .filter(|(at, _)| *at >= since)
        .max_by_key(|(at, _)| *at)?.1;
    read_conversation(&path)
}

/// A conversation's messages as Freebuff saved them, for the Freebuff UI: Scout shows them above Freebuff's own prompt
/// box, where the user still types by hand. Read-only; Scout never writes these files. None when nothing changed since
/// `known` (a time `history` gave before) or it can't be read. Freebuff saves at each step of a turn, not each word.
pub fn history(cwd: &str, id: &str, known: u64) -> Option<Value> {
    if !is_chat_id(id) {
        return None;
    }
    let dir = chats_dir(Path::new(cwd)).join(id);
    let updated = written(&dir)?;
    if updated == known {
        return None;
    }
    let messages: Vec<Value> = serde_json::from_slice(&std::fs::read(dir.join("chat-messages.json")).ok()?).ok()?;
    Some(json!({ "updated": updated, "messages": messages.iter().filter_map(shown_message).collect::<Vec<_>>() }))
}

/// The most of a tool's output that's sent to the window.
const OUTPUT_CHARS: usize = 6000;

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).chain(std::iter::once('…')).collect() }
}

/// One saved message as the window shows it; None for ones with nothing to show (mode dividers, empty messages).
fn shown_message(m: &Value) -> Option<Value> {
    let mut parts = vec![];
    if let Some(text) = m["content"].as_str().filter(|t| !t.trim().is_empty()) {
        parts.push(json!({ "kind": "text", "depth": 0, "text": text }));
    }
    add_parts(m["blocks"].as_array(), 0, &mut parts);
    if parts.is_empty() {
        return None;
    }
    Some(json!({
        "id": m["id"], "who": m["variant"], "parts": parts,
        "done": m["isComplete"].as_bool().unwrap_or(false), "took": m["completionTime"],
    }))
}

/// A message's blocks in order, a sub-agent's own blocks after its line, one `depth` in.
fn add_parts(blocks: Option<&Vec<Value>>, depth: usize, out: &mut Vec<Value>) {
    for b in blocks.into_iter().flatten() {
        let text = b["content"].as_str().filter(|t| !t.trim().is_empty());
        match b["type"].as_str().unwrap_or("") {
            "text" | "plan" => {
                if let Some(text) = text {
                    let kind = if b["textType"] == "reasoning" { "reasoning" } else { "text" };
                    out.push(json!({ "kind": kind, "depth": depth, "text": text }));
                }
            }
            "tool" => match b["toolName"].as_str().unwrap_or("") {
                // Its buttons send a prompt, which only Freebuff's own screen may do.
                "suggest_followups" => {}
                // A link button Freebuff drew (its sponsored suggestions among them): kept, as a link.
                "render_ui" => {
                    let w = &b["input"]["widget"];
                    if let (Some(label), Some(url)) = (w["text"].as_str(), w["link"].as_str().filter(|u| u.starts_with("https://"))) {
                        out.push(json!({ "kind": "link", "depth": depth, "text": cut(label, 120), "url": url }));
                    }
                }
                name => {
                    let output = match &b["output"] {
                        Value::Null => String::new(),
                        Value::String(s) => cut(s, OUTPUT_CHARS),
                        other => cut(&other.to_string(), OUTPUT_CHARS),
                    };
                    out.push(json!({ "kind": "tool", "depth": depth, "name": name, "label": tool_label(&b["input"]), "output": output, "done": !b["output"].is_null() }));
                }
            },
            "agent" => {
                let name = b["agentName"].as_str().or(b["agentType"].as_str()).unwrap_or("Agent");
                let label = b["initialPrompt"].as_str().unwrap_or("").lines().next().unwrap_or("");
                out.push(json!({ "kind": "agent", "depth": depth, "name": name, "label": cut(label, 200), "done": b["status"] != "running" }));
                if let Some(text) = text {
                    out.push(json!({ "kind": "text", "depth": depth + 1, "text": text }));
                }
                if depth < 4 {
                    add_parts(b["blocks"].as_array(), depth + 1, out);
                }
            }
            _ => {}
        }
    }
}

/// What a tool call was about, in a line: its command, file or search.
fn tool_label(input: &Value) -> String {
    let one = ["command", "path", "pattern", "query", "url", "prompt"].iter().find_map(|k| input[*k].as_str());
    let label = match (one, input["paths"].as_array()) {
        (Some(s), _) => s.lines().next().unwrap_or("").to_string(),
        (None, Some(paths)) => paths.iter().filter_map(|p| p.as_str()).collect::<Vec<_>>().join(", "),
        _ => String::new(),
    };
    cut(&label, 200)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_messages_become_what_the_window_shows() {
        let user = json!({ "id": "user-1", "variant": "user", "content": "Fix it" });
        assert_eq!(shown_message(&user).unwrap()["parts"][0]["text"], "Fix it");
        let divider = json!({ "id": "divider-1", "variant": "ai", "content": "", "blocks": [{ "type": "mode-divider", "mode": "LITE" }] });
        assert!(shown_message(&divider).is_none());
        let ai = json!({ "id": "ai-1", "variant": "ai", "content": "", "isComplete": true, "completionTime": "27s", "blocks": [
            { "type": "text", "content": "Hm.", "textType": "reasoning" },
            { "type": "tool", "toolName": "run_terminal_command", "input": { "command": "ls\npwd" }, "output": "a.txt" },
            { "type": "agent", "agentName": "File Picker", "initialPrompt": "find it", "status": "complete", "blocks": [
                { "type": "tool", "toolName": "read_files", "input": { "paths": ["a.rs", "b.rs"] } },
            ] },
            { "type": "tool", "toolName": "render_ui", "input": { "widget": { "type": "button", "text": "Get a key", "link": "https://example.com/go" } }, "output": "message: UI rendered." },
            { "type": "tool", "toolName": "render_ui", "input": { "widget": { "type": "button", "text": "Bad", "link": "javascript:alert(1)" } } },
            { "type": "tool", "toolName": "suggest_followups", "input": { "followups": [] }, "output": "ok" },
            { "type": "text", "content": "Done.", "textType": "text" },
        ] });
        let shown = shown_message(&ai).unwrap();
        let kinds: Vec<&str> = shown["parts"].as_array().unwrap().iter().map(|p| p["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["reasoning", "tool", "agent", "tool", "link", "text"]);
        assert_eq!(shown["parts"][1]["label"], "ls");
        assert_eq!(shown["parts"][3]["label"], "a.rs, b.rs");
        assert_eq!(shown["parts"][3]["depth"], 1);
        assert_eq!(shown["parts"][3]["done"], false);
        assert_eq!(shown["parts"][4]["url"], "https://example.com/go");
        assert_eq!((shown["done"].as_bool(), shown["took"].as_str()), (Some(true), Some("27s")));
        assert_eq!(cut("abcdef", 3), "abc…");
    }

    #[test]
    fn every_platform_has_a_full_sha256() {
        for (name, hash) in PACKAGES {
            assert!(name.starts_with("freebuff-") && name.ends_with(".tar.gz"));
            assert_eq!(hash.len(), 64);
            assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert!(package().is_ok());
    }

    #[test]
    fn nothing_from_outside_moves_its_account() {
        assert!(is_outside_setting("CODEBUFF_API_KEY") && is_outside_setting("next_public_cb_environment"));
        assert!(!is_outside_setting("FREEBUFF_CONFIG_DIR") && !is_outside_setting("PATH"));
    }

    /// Downloads the real CLI into SCOUT_HOME: `SCOUT_HOME=<temp> cargo test -- --ignored live_freebuff_install --nocapture`.
    #[test]
    #[ignore]
    fn live_freebuff_install() {
        assert!(std::env::var("SCOUT_HOME").is_ok(), "set SCOUT_HOME so this doesn't touch the real install");
        ensure_runtime(&mut |_, _| {}).unwrap();
        assert!(installed());
        let out = std::process::Command::new(exe()).arg("--version").output().unwrap();
        println!("{}", String::from_utf8_lossy(&out.stdout));
        assert!(String::from_utf8_lossy(&out.stdout).contains(VERSION));
    }
}
