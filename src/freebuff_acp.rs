//! Freebuff's CLI has no ACP mode and no print mode, only its terminal UI. `Scout.exe freebuff-acp <exe>` is an ACP
//! server of Scout's own that drives that UI, so `freebuff.rs` can start it like any other ACP server. Each prompt runs
//! `freebuff` in a pseudo-terminal, pastes the prompt and presses Enter, as a person would, and reads the answer back
//! from the chat Freebuff saves (`chat-messages.json`, rewritten every few seconds while it works). The screen says what
//! the file doesn't: when it's ready, and the boxes it puts up before a send.
//!
//! Freebuff gave Scout written permission for this. It still checks for scripted use, so this only ever does what a
//! person at the keyboard would: one Freebuff at a time per account, a pause before Enter, no confirming a send that
//! spends Freebucks, no taking over a session open elsewhere, and only for messages the user sent (see `freebuff.rs`).

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ROWS: u16 = 50;
const COLS: u16 = 160;

/// The `/model` picker's key hint, while it's open.
const PICKER: &str = "Enter select · Esc cancel";

/// What the screen shows once the chat is up: the line under the composer.
const READY: &str = "for history";
const LOGIN: &str = "Press ENTER to login";
/// The boxes a first send can bring up (Freebuff's `freebuff-chat-controls.tsx`).
const CONFIRM_SPEND: &str = "Enter: confirm and send";
const RETRY: &str = "Enter: retry";
const TAKE_OVER: &str = "Enter: take over";
/// A refusal another model would get past, such as too few free hours left for this one.
const OTHER_MODEL: &str = "Enter: choose another model";
/// Every one of those boxes has this button.
const BOX: &str = "Esc: back to draft";
/// The question before it loads a repository's own `.agents` code, which it then skips.
const TRUST_AGENTS: &str = "Only load them if you trust this repository";

/// Where Freebuff keeps its login, settings and chats: Scout's own folder for it, from `FREEBUFF_CONFIG_DIR`.
fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("FREEBUFF_CONFIG_DIR").unwrap_or_default())
}

/// The login Freebuff saved: `credentials.json` with a user in it.
pub fn signed_in(home: &Path) -> bool {
    std::fs::read(home.join("credentials.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).is_some_and(|v| v.pointer("/default/id").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
}

/// The folder Freebuff keeps a project's chats in: it goes by the folder's name only.
pub fn chats_dir(home: &Path, cwd: &Path) -> PathBuf {
    home.join("projects").join(cwd.file_name().unwrap_or_default()).join("chats")
}

/// The CLI's terminal UI, as a screen Scout can read and a keyboard it can type on.
struct Screen {
    parser: Arc<Mutex<vt100::Parser>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    _master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    exited: Arc<AtomicBool>,
}

impl Screen {
    fn open(cmd: CommandBuilder) -> Result<Screen, String> {
        let pair = native_pty_system().openpty(PtySize { rows: ROWS, cols: COLS, pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string())?;
        let child = pair.slave.spawn_command(cmd).map_err(|e| format!("Couldn't start Freebuff: {e}"))?;
        if let Some(pid) = child.process_id() {
            crate::tools::contain(pid);
        }
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer().map_err(|e| e.to_string())?));
        let parser = Arc::new(Mutex::new(vt100::Parser::new(ROWS, COLS, 0)));
        let exited = Arc::new(AtomicBool::new(false));
        let (p, w, x) = (parser.clone(), writer.clone(), exited.clone());
        std::thread::spawn(move || {
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = reader.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    x.store(true, Ordering::Relaxed);
                    return;
                }
                let replies = {
                    let mut p = p.lock().unwrap();
                    p.process(&buf[..n]);
                    answers(&buf[..n], &p)
                };
                if !replies.is_empty() {
                    let mut w = w.lock().unwrap();
                    let _ = w.write_all(&replies).and_then(|_| w.flush());
                }
            }
        });
        Ok(Screen { parser, writer, _master: pair.master, child, exited })
    }

    fn text(&self) -> String {
        let parser = self.parser.lock().unwrap();
        parser.screen().rows(0, COLS).map(|r| r.trim_end().to_string()).collect::<Vec<_>>().join("\n")
    }

    fn exited(&self) -> bool {
        self.exited.load(Ordering::Relaxed)
    }

    fn write(&self, bytes: &[u8]) {
        let mut w = self.writer.lock().unwrap();
        let _ = w.write_all(bytes).and_then(|_| w.flush());
    }

    fn paste(&self, text: &str) {
        let clean: String = text.chars().filter(|c| *c != '\x1b').collect::<String>().replace("\r\n", "\n");
        self.write(format!("\x1b[200~{clean}\x1b[201~").as_bytes());
    }

    /// Waits until the screen shows one of `want`, and says which, or why not.
    fn wait_for(&self, want: &[&str], wait: Duration, cancel: &AtomicBool) -> Result<usize, String> {
        let until = Instant::now() + wait;
        loop {
            let text = self.text();
            if let Some(i) = want.iter().position(|w| text.contains(w)) {
                return Ok(i);
            }
            if self.exited() {
                return Err(format!("Freebuff stopped: {}", last_lines(&text, 6)));
            }
            if cancel.load(Ordering::Relaxed) {
                return Err(String::new());
            }
            if Instant::now() > until {
                return Err(format!("Freebuff didn't get ready in time. Its screen said: {}", last_lines(&text, 6)));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Replies to what a program asks its terminal: where the cursor is (`ESC[6n`) and what kind of terminal it is (`ESC[c`).
fn answers(bytes: &[u8], parser: &vt100::Parser) -> Vec<u8> {
    let has = |seq: &[u8]| bytes.windows(seq.len()).any(|w| w == seq);
    let mut out = Vec::new();
    if has(b"\x1b[6n") {
        let (row, col) = parser.screen().cursor_position();
        out.extend(format!("\x1b[{};{}R", row + 1, col + 1).into_bytes());
    }
    if has(b"\x1b[c") || has(b"\x1b[0c") {
        out.extend(b"\x1b[?62;22c");
    }
    out
}

/// The last `n` lines of the screen that have words on them, without the boxes drawn around them.
fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<String> = text.lines().map(|l| l.trim_matches(|c: char| c.is_whitespace() || "│╭╮╰╯─┌┐└┘▍".contains(c)).to_string()).filter(|l| l.chars().any(char::is_alphanumeric)).collect();
    lines[lines.len().saturating_sub(n)..].join(" / ")
}

/// What the box over the composer says ("Starting your model session… Your message is saved.", a refusal), above its
/// buttons.
fn box_message(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().collect();
    let at = lines.iter().position(|l| l.contains(BOX))?;
    let top = lines[..at].iter().rposition(|l| l.trim_start().starts_with(['╭', '┌']))?;
    Some(last_lines(&lines[top + 1..at].join("\n"), 6))
}

/// Its footer, which names the model the next send uses: "DeepSeek V4.1 Flash Fast • high · ~/project · /model to change".
fn footer_model(text: &str) -> Option<String> {
    let line = text.lines().find(|l| l.contains("/model to change"))?;
    let name = line.trim().split(" · ").next()?;
    Some(name.split(" • ").next().unwrap_or(name).trim().to_string())
}

/// Whether the footer's model is `want`. Names can carry a release date ("DeepSeek V4.1 Flash 10/17"), and one name
/// starts another ("DeepSeek V4.1 Flash Fast").
fn is_model(footer: &str, want: &str) -> bool {
    footer.strip_prefix(want).is_some_and(|rest| rest.is_empty() || rest.trim_start().chars().next().is_some_and(|c| c.is_ascii_digit()))
}

/// The row the `/model` picker's cursor is on, as (name, the rest of the row): "› Solar Pro 4 · Upstage flagship ·
/// Promotional" is ("Solar Pro 4", "Upstage flagship · Promotional"). A release date after the name is left out.
fn focused_row(text: &str) -> Option<(String, String)> {
    let line = text.lines().find_map(|l| l.find("│ › ").map(|i| &l[i + "│ › ".len()..]))?;
    let line = line.trim_end_matches(|c: char| c.is_whitespace() || "│▄▀█".contains(c));
    let cut = [" • ", " · ", "  "].iter().filter_map(|s| line.find(s)).min().unwrap_or(line.len());
    let name = line[..cut].trim();
    let name = match name.rsplit_once(' ') {
        Some((head, date)) if date.contains('/') && date.chars().all(|c| c.is_ascii_digit() || c == '/') => head,
        _ => name,
    };
    let rest = line[cut..].trim_start_matches([' ', '•', '·']).trim();
    (!name.is_empty()).then(|| (name.to_string(), rest.to_string()))
}

/// Waits for the screen to redraw after a key, then a little more.
fn settle(screen: &Screen, before: &str) {
    let until = Instant::now() + Duration::from_millis(1500);
    while screen.text() == before && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_millis(300));
}

/// Opens the `/model` picker and waits for its server catalog, which replaces the list built into the CLI a moment
/// after it opens: the screen has to stay the same for a while.
fn open_picker(screen: &Screen, cancel: &AtomicBool) -> Result<(), String> {
    let before = screen.text();
    screen.write(b"/model");
    settle(screen, &before);
    screen.write(b"\r");
    screen.wait_for(&[PICKER], Duration::from_secs(30), cancel)?;
    screen.wait_for(&["│ › "], Duration::from_secs(30), cancel)?;
    let (start, mut last, mut since) = (Instant::now(), screen.text(), Instant::now());
    while start.elapsed() < Duration::from_secs(20) && (start.elapsed() < Duration::from_secs(3) || since.elapsed() < Duration::from_millis(2000)) {
        std::thread::sleep(Duration::from_millis(200));
        let now = screen.text();
        if now != last {
            (last, since) = (now, Instant::now());
        }
    }
    Ok(())
}

/// Moves the picker's cursor down a row at a time, from where it is, until `stop` says so or it has come back round.
/// The collapse toggle at the end of the list has no cursor mark, and Down goes on past it to the top.
fn walk_picker(screen: &Screen, cancel: &AtomicBool, mut stop: impl FnMut(&(String, String)) -> bool) -> bool {
    let (mut seen, mut blank) = (HashSet::new(), 0);
    for _ in 0..80 {
        let text = screen.text();
        match focused_row(&text) {
            Some(row) => {
                if stop(&row) {
                    return true;
                }
                if !seen.insert(row.0) {
                    return false;
                }
                blank = 0;
            }
            None if blank < 3 => blank += 1,
            None => return false,
        }
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        screen.write(b"\x1b[B");
        settle(screen, &text);
    }
    false
}

/// Every row of the open picker, starting from the model in use.
fn picker_rows(screen: &Screen, cancel: &AtomicBool) -> Vec<(String, String)> {
    let mut rows = vec![];
    walk_picker(screen, cancel, |row| {
        rows.push(row.clone());
        false
    });
    rows
}

/// The models Freebuff's picker offers this account right now, as (name, what its row says), with the CLI started in
/// `home` (its folder of chats for no project). Nothing is sent. Waits for nothing: when a turn is running it says so.
pub fn list_models(exe: &Path, home: &Path) -> Result<Vec<(String, String)>, String> {
    if !signed_in(home) {
        return Err("Freebuff isn't signed in.".into());
    }
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(home.join("scout-turn.lock")).map_err(|e| e.to_string())?;
    if lock.try_lock().is_err() {
        return Err("Freebuff is busy with a chat.".into());
    }
    let cwd = home.join("scout-models");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let no = AtomicBool::new(false);
    let screen = Screen::open(command(exe, &cwd, home, None))?;
    screen.wait_for(&[READY], Duration::from_secs(120), &no)?;
    std::thread::sleep(Duration::from_millis(800));
    open_picker(&screen, &no)?;
    let rows = picker_rows(&screen, &no);
    screen.write(b"\x1b");
    std::thread::sleep(Duration::from_millis(500));
    if rows.is_empty() {
        return Err(format!("Freebuff's model list didn't show. Its screen said: {}", last_lines(&screen.text(), 6)));
    }
    Ok(rows)
}

/// `freebuff` in `cwd`, with Scout's folder for it and nothing from outside that would change its account or server.
fn command(exe: &Path, cwd: &Path, home: &Path, chat: Option<&str>) -> CommandBuilder {
    let mut c = CommandBuilder::new(exe);
    c.arg("--cwd");
    c.arg(cwd);
    if let Some(chat) = chat {
        c.args(["--continue", chat]);
    }
    c.cwd(cwd);
    for (k, _) in std::env::vars_os() {
        if is_outside_setting(&k.to_string_lossy()) {
            c.env_remove(&k);
        }
    }
    c.env("FREEBUFF_CONFIG_DIR", home);
    c.env("TERM", "xterm-256color");
    c.env("COLORTERM", "truecolor");
    c
}

/// The model the footer names once it stops changing. Right after start it can still show the CLI's built-in name for
/// the model, before its server catalog arrives.
fn steady_footer(screen: &Screen) -> String {
    let start = Instant::now();
    let (mut last, mut since) = (footer_model(&screen.text()).unwrap_or_default(), Instant::now());
    while start.elapsed() < Duration::from_secs(10) && (start.elapsed() < Duration::from_secs(2) || since.elapsed() < Duration::from_millis(1500)) {
        std::thread::sleep(Duration::from_millis(200));
        let now = footer_model(&screen.text()).unwrap_or_default();
        if now != last {
            (last, since) = (now, Instant::now());
        }
    }
    last
}

/// Picks `name` in Freebuff's `/model` picker, as a person would: opens it, moves down a row at a time until the cursor
/// is on it, and presses Enter. Each key waits for the screen to redraw first.
fn pick_model(screen: &Screen, name: &str, cancel: &AtomicBool) -> Result<(), String> {
    open_picker(screen, cancel)?;
    if !walk_picker(screen, cancel, |row| row.0 == name) {
        screen.write(b"\x1b");
        return Err(format!("Freebuff's model list doesn't have {name} right now, so nothing was sent. Pick another model."));
    }
    screen.write(b"\r");
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        let text = screen.text();
        let shown = footer_model(&text).unwrap_or_default();
        if !text.contains(PICKER) && is_model(&shown, name) {
            return Ok(());
        }
        if Instant::now() > until {
            screen.write(b"\x1b");
            return Err(format!("Freebuff didn't switch to {name} (it's on {shown}), so nothing was sent. Pick another model, or try again."));
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// What one session is set to.
#[derive(Clone)]
struct Session {
    cwd: PathBuf,
    model: String,
    /// The Freebuff chat it carries on, with `--continue`.
    chat: Option<String>,
    /// A file to write the chat's id in, once it's known, for Scout to carry it on next turn.
    report: Option<PathBuf>,
}

/// A tool call as Scout's ACP side reads it: (kind, title, input). None for Freebuff's own bookkeeping.
fn tool_of(name: &str, input: &Value) -> Option<(&'static str, String, Value)> {
    let s = |k: &str| input.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let paths = || input.get("paths").and_then(Value::as_array).map(|a| a.iter().filter_map(|p| p.as_str().map(str::to_string).or_else(|| p.get("path").and_then(Value::as_str).map(str::to_string))).collect::<Vec<_>>()).unwrap_or_default();
    Some(match name {
        "run_terminal_command" => ("execute", s("command"), json!({"command": s("command")})),
        "read_files" | "read_subtree" => {
            let p = paths();
            ("read", p.join(", "), json!({"path": p.first().cloned().unwrap_or_default()}))
        }
        "list_directory" => ("read", s("path"), json!({"path": s("path")})),
        "write_file" | "str_replace" | "apply_patch" | "propose_write_file" | "propose_str_replace" => ("edit", s("path"), json!({"path": s("path")})),
        "code_search" | "glob" => ("search", s("pattern"), json!({"pattern": s("pattern")})),
        "find_files" => ("search", s("prompt"), json!({"query": s("prompt")})),
        "web_search" => ("fetch", s("query"), json!({"query": s("query")})),
        "read_url" => ("fetch", s("url"), json!({"url": s("url")})),
        "read_docs" => ("fetch", s("libraryTitle"), input.clone()),
        "end_turn" | "set_output" | "think_deeply" | "add_message" | "set_messages" | "suggest_followups" | "task_completed" | "report_project_profile" | "run_file_change_hooks" | "add_subgoal" | "update_subgoal" | "lookup_agent_info" | "read_tool_output" | "spawn_agents" | "spawn_agent_inline" | "write_todos" | "ask_user" | "skill" => return None,
        _ => ("other", name.to_string(), input.clone()),
    })
}

/// A tool's saved output, as text: Freebuff keeps its JSON result.
fn output_text(output: &str) -> (String, bool) {
    let Ok(v) = serde_json::from_str::<Value>(output) else { return (output.to_string(), false) };
    let v = v.as_array().and_then(|a| a.first()).and_then(|f| f.get("value")).cloned().unwrap_or(v);
    let s = |k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
    if let Some(e) = s("errorMessage") {
        return (e.to_string(), true);
    }
    let text = match (s("stdout"), s("stderr")) {
        (Some(o), Some(e)) => format!("{o}\n{e}"),
        (Some(o), None) => o.to_string(),
        (None, Some(e)) => e.to_string(),
        (None, None) => s("message").map(str::to_string).unwrap_or_else(|| if v.is_string() { v.as_str().unwrap_or("").to_string() } else { v.to_string() }),
    };
    let failed = v.get("exitCode").and_then(Value::as_i64).is_some_and(|c| c != 0);
    (text.chars().take(20_000).collect(), failed)
}

/// What's been passed on of a chat so far, so each save only sends what's new.
#[derive(Default)]
struct Follow {
    text: HashMap<String, usize>,
    started: HashSet<String>,
    ended: HashSet<String>,
    asked: HashSet<String>,
    todos: String,
}

impl Follow {
    /// The updates for the blocks of one of Freebuff's replies. `top` is the reply itself, not a helper agent's: only
    /// its words are the answer.
    fn blocks(&mut self, key: &str, blocks: &[Value], top: bool, done: bool, out: &mut Vec<Value>) {
        for (i, b) in blocks.iter().enumerate() {
            let s = |k: &str| b.get(k).and_then(Value::as_str).unwrap_or("");
            match s("type") {
                "text" if top => {
                    let at = format!("{key}:{i}");
                    let content = s("content");
                    let sent = self.text.get(&at).copied().unwrap_or(0);
                    if content.len() > sent && content.is_char_boundary(sent) {
                        let kind = if s("textType") == "reasoning" { "agent_thought_chunk" } else { "agent_message_chunk" };
                        out.push(json!({"sessionUpdate": kind, "content": {"type": "text", "text": &content[sent..]}}));
                        self.text.insert(at, content.len());
                    }
                }
                "tool" => {
                    let (id, name, input) = (s("toolCallId").to_string(), s("toolName"), b.get("input").cloned().unwrap_or(json!({})));
                    if name == "write_todos" {
                        self.plan(&input, out);
                    }
                    let Some((kind, title, raw)) = tool_of(name, &input) else { continue };
                    if self.started.insert(id.clone()) {
                        out.push(json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": title, "kind": kind, "rawInput": raw, "status": "in_progress"}));
                    }
                    let output = b.get("output").and_then(Value::as_str);
                    if (output.is_some() || done) && self.ended.insert(id.clone()) {
                        let (text, failed) = output.map(output_text).unwrap_or_default();
                        out.push(json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": if failed { "failed" } else { "completed" }, "content": [{"type": "content", "content": {"type": "text", "text": text}}]}));
                    }
                }
                "agent" => {
                    let id = format!("agent-{}", s("agentId"));
                    let status = s("status");
                    if self.started.insert(id.clone()) {
                        let prompt: String = s("initialPrompt").chars().take(200).collect();
                        out.push(json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": s("agentName"), "kind": "other", "rawInput": {"prompt": prompt}, "status": "in_progress"}));
                    }
                    if let Some(inner) = b.get("blocks").and_then(Value::as_array) {
                        self.blocks(&id, inner, false, done || status != "running", out);
                    }
                    if (status != "running" || done) && self.ended.insert(id.clone()) {
                        let text: String = s("content").chars().take(20_000).collect();
                        out.push(json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": if status == "failed" { "failed" } else { "completed" }, "content": [{"type": "content", "content": {"type": "text", "text": text}}]}));
                    }
                }
                // Its questions for the user end up as words of the reply; the answer is the user's next message.
                "ask-user" if top => {
                    if self.asked.insert(format!("{key}:{i}")) {
                        let qs: Vec<String> = b.get("questions").and_then(Value::as_array).map(|a| a.iter().filter_map(|q| q.get("question").and_then(Value::as_str).map(|q| format!("- {q}"))).collect()).unwrap_or_default();
                        out.push(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": format!("\n\n{}\n", qs.join("\n"))}}));
                    }
                }
                _ => {}
            }
        }
    }

    fn plan(&mut self, input: &Value, out: &mut Vec<Value>) {
        let Some(list) = input.get("todos").and_then(Value::as_array) else { return };
        let entries: Vec<Value> = list.iter().map(|t| json!({"content": t.get("task").and_then(Value::as_str).unwrap_or(""), "status": if t.get("completed").and_then(Value::as_bool).unwrap_or(false) { "completed" } else { "pending" }})).collect();
        let key = Value::Array(entries.clone()).to_string();
        if key != self.todos {
            self.todos = key;
            out.push(json!({"sessionUpdate": "plan", "entries": entries}));
        }
    }
}

/// How a turn ended, from the messages saved after the user's: None while it's still going.
fn follow(messages: &[Value], f: &mut Follow, out: &mut Vec<Value>) -> Option<Result<(), String>> {
    let mut end = None;
    for m in messages {
        let s = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("");
        let id = s("id");
        let done = m.get("isComplete").and_then(Value::as_bool).unwrap_or(false);
        match s("variant") {
            "error" => return Some(Err(s("content").trim_start_matches("**Error:**").trim().to_string())),
            "ai" | "agent" => {
                match m.get("blocks").and_then(Value::as_array).filter(|b| !b.is_empty()) {
                    Some(blocks) => f.blocks(id, blocks, true, done, out),
                    None => f.blocks(id, &[json!({"type": "text", "content": s("content")})], true, done, out),
                }
                if let Some(e) = m.get("userError").and_then(Value::as_str).filter(|e| !e.is_empty()) {
                    return Some(Err(e.to_string()));
                }
                end = Some(done);
            }
            _ => {}
        }
    }
    end.filter(|d| *d).map(|_| Ok(()))
}

/// One Freebuff at a time on this account: a second would bring up "take over", or end the first one's session.
fn one_at_a_time(home: &Path, cancel: &AtomicBool, status: &dyn Fn(&str)) -> Result<std::fs::File, String> {
    std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(home.join("scout-turn.lock")).map_err(|e| e.to_string())?;
    let mut said = false;
    loop {
        if file.try_lock().is_ok() {
            return Ok(file);
        }
        if !said {
            status("Waiting for the other Freebuff chat to finish");
            said = true;
        }
        if cancel.load(Ordering::Relaxed) {
            return Err(String::new());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Runs one prompt and passes on what Freebuff does. Ok is the stop reason.
fn turn(exe: &Path, s: &Session, text: &str, images: &[(String, String)], cancel: &AtomicBool, update: &dyn Fn(Value), status: &dyn Fn(&str)) -> Result<&'static str, String> {
    let home = home();
    if !signed_in(&home) {
        return Err("Authentication required: Freebuff isn't signed in.".into());
    }
    if dirs_home().is_some_and(|h| h.starts_with(&s.cwd)) {
        return Err("Freebuff doesn't work in your home folder or above it. Open a project folder first.".into());
    }
    let _lock = one_at_a_time(&home, cancel, status)?;
    let chats = chats_dir(&home, &s.cwd);
    let before: HashSet<String> = std::fs::read_dir(&chats).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    let seen = s.chat.as_ref().map_or(0, |c| read_chat(&chats.join(c)).map_or(0, |m| m.len()));

    let screen = Screen::open(command(exe, &s.cwd, &home, s.chat.as_deref()))?;
    match screen.wait_for(&[READY, LOGIN, TRUST_AGENTS], Duration::from_secs(120), cancel) {
        Ok(0) => {}
        Ok(1) => return Err("Authentication required: Freebuff isn't signed in.".into()),
        Ok(_) => {
            screen.write(b"n\r");
            screen.wait_for(&[READY, LOGIN], Duration::from_secs(120), cancel)?;
        }
        Err(e) if e.is_empty() => return Ok("cancelled"),
        Err(e) => return Err(e),
    }
    let footer = steady_footer(&screen);
    if s.model != "auto" {
        let name = s.model.as_str();
        if !is_model(&footer, name) {
            status(&format!("Switching Freebuff to {name}"));
            pick_model(&screen, name, cancel)?;
            std::thread::sleep(Duration::from_millis(600));
        }
    }

    // Images go in as files, the way dropping one on the terminal does.
    let pictures = home.join("scout-images");
    for (i, (mime, data)) in images.iter().enumerate() {
        use base64::Engine;
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else { continue };
        let ext = mime.rsplit('/').next().unwrap_or("png").replace("jpeg", "jpg");
        let _ = std::fs::create_dir_all(&pictures);
        let path = pictures.join(format!("image-{}-{i}.{ext}", std::process::id()));
        if std::fs::write(&path, bytes).is_ok() {
            screen.paste(&path.to_string_lossy());
            std::thread::sleep(Duration::from_millis(600));
        }
    }
    screen.paste(text);
    let start: String = text.split_whitespace().take(4).collect::<Vec<_>>().join(" ").chars().take(30).collect();
    let _ = screen.wait_for(&[start.as_str(), "Pasted text ("], Duration::from_secs(8), cancel);
    std::thread::sleep(Duration::from_millis(900));
    screen.write(b"\r");

    let result = watch(&screen, &chats, s.chat.as_deref(), s.report.as_deref(), &before, seen, cancel, update, status);
    let _ = std::fs::remove_dir_all(&pictures);
    result
}

/// Settings from outside that would change which account, server or trust it runs with (an API key, a development
/// server, `CODEBUFF_TRUST_AGENT_DIRS`). Its config folder is Scout's own.
fn is_outside_setting(name: &str) -> bool {
    let n = name.to_uppercase();
    (n.starts_with("CODEBUFF_") || n.starts_with("FREEBUFF_") || n.starts_with("NEXT_PUBLIC_")) && n != "FREEBUFF_CONFIG_DIR"
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

fn read_chat(dir: &Path) -> Option<Vec<Value>> {
    serde_json::from_slice::<Value>(&std::fs::read(dir.join("chat-messages.json")).ok()?).ok()?.as_array().cloned()
}

#[allow(clippy::too_many_arguments)]
fn watch(screen: &Screen, chats: &Path, chat: Option<&str>, report: Option<&Path>, before: &HashSet<String>, seen: usize, cancel: &AtomicBool, update: &dyn Fn(Value), status: &dyn Fn(&str)) -> Result<&'static str, String> {
    let mut reported = false;
    let mut f = Follow::default();
    let (mut retries, mut stopping, mut last_said) = (0, None::<Instant>, String::new());
    let (mut modified, mut titled) = (None, false);
    let sent = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(300));
        if cancel.load(Ordering::Relaxed) && stopping.is_none() {
            screen.write(b"\x1b");
            stopping = Some(Instant::now());
        }
        if stopping.is_some_and(|t| t.elapsed() > Duration::from_secs(8)) {
            return Ok("cancelled");
        }
        let text = screen.text();
        if screen.exited() {
            return Err(format!("Freebuff stopped: {}", last_lines(&text, 6)));
        }
        if text.contains(CONFIRM_SPEND) {
            screen.write(b"\x1b");
            return Err("This model spends Freebucks on Freebuff, and Scout doesn't confirm spending for you, so nothing was sent. Pick one of Freebuff's free models, or confirm it in Freebuff itself.".into());
        }
        if text.contains(TAKE_OVER) {
            screen.write(b"\x1b");
            return Err("Freebuff is already open somewhere else on this account (another terminal, its app or its website). Close it there, then send again.".into());
        }
        let said = box_message(&text).unwrap_or_default();
        if text.contains(OTHER_MODEL) {
            screen.write(b"\x1b");
            return Err(format!("Freebuff refused this model: {said} Pick another model."));
        }
        if text.contains(RETRY) {
            if retries == 2 {
                screen.write(b"\x1b");
                return Err(format!("Freebuff couldn't start a session: {said}"));
            }
            retries += 1;
            status("Freebuff is busy, trying again");
            std::thread::sleep(Duration::from_secs(3 * retries));
            screen.write(b"\r");
            let until = Instant::now() + Duration::from_secs(15);
            while screen.text().contains(RETRY) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(500));
            }
            continue;
        }
        if text.contains(LOGIN) {
            return Err("Authentication required: Freebuff isn't signed in.".into());
        }
        // Starting a model session, or waiting for one, shows on the screen only.
        if !said.is_empty() && said != last_said {
            status(&said);
            last_said = said;
        }

        let dir = match chat {
            Some(c) => chats.join(c),
            None => match std::fs::read_dir(chats).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| !before.contains(n)).max() {
                Some(n) => chats.join(n),
                None => continue,
            },
        };
        if let (Some(file), false) = (report, reported) {
            let name = dir.file_name().unwrap_or_default().to_string_lossy().to_string();
            reported = file.parent().is_some_and(|p| std::fs::create_dir_all(p).is_ok()) && std::fs::write(file, name).is_ok();
        }
        let stamp = std::fs::metadata(dir.join("chat-messages.json")).and_then(|m| m.modified()).ok();
        if stamp.is_none() || stamp == modified {
            if stopping.is_none() && sent.elapsed() > Duration::from_secs(30 * 60) {
                return Err("Freebuff has said nothing for half an hour, so the turn was ended.".into());
            }
            continue;
        }
        modified = stamp;
        let Some(all) = read_chat(&dir) else { continue };
        let new: Vec<Value> = all.into_iter().skip(seen).skip_while(|m| m.get("variant").and_then(Value::as_str) != Some("user")).skip(1).collect();
        let mut out = Vec::new();
        if !titled {
            if let Ok(t) = std::fs::read_to_string(dir.join("chat-title.txt")).map(|t| t.trim().to_string()) {
                titled = !t.is_empty();
                if titled {
                    out.push(json!({"sessionUpdate": "session_info_update", "title": t}));
                }
            }
        }
        let end = follow(&new, &mut f, &mut out);
        for u in out {
            update(u);
        }
        match end {
            Some(Ok(())) => return Ok(if stopping.is_some() { "cancelled" } else { "end_turn" }),
            Some(Err(e)) => return Err(e),
            None => {}
        }
    }
}

/// The ACP server: `Scout.exe freebuff-acp <path to freebuff>`, with `FREEBUFF_CONFIG_DIR` set.
pub fn serve(args: &[String]) {
    let Some(exe) = args.first().map(PathBuf::from) else { return };
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let send = {
        let out = out.clone();
        move |v: Value| {
            let mut o = out.lock().unwrap();
            let _ = writeln!(o, "{v}").and_then(|_| o.flush());
        }
    };
    let sessions: Arc<Mutex<HashMap<String, (Session, Arc<AtomicBool>)>>> = Default::default();
    let mut next = 0;
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(m) = serde_json::from_str::<Value>(&line) else { continue };
        let (method, id, p) = (m.get("method").and_then(Value::as_str).unwrap_or(""), m.get("id").cloned(), m.get("params").cloned().unwrap_or(Value::Null));
        let sid = p.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
        let reply = |r: Result<Value, String>| {
            if let Some(id) = &id {
                send(match r {
                    Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                    Err(e) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": e}}),
                });
            }
        };
        match method {
            "initialize" => reply(Ok(json!({"protocolVersion": 1, "agentCapabilities": {"promptCapabilities": {"image": true}}, "authMethods": [], "agentInfo": {"name": "freebuff-acp", "version": env!("CARGO_PKG_VERSION")}}))),
            "session/new" => {
                if !signed_in(&home()) {
                    reply(Err("Authentication required: Freebuff isn't signed in.".into()));
                    continue;
                }
                next += 1;
                let meta = |k: &str| p.pointer(&format!("/_meta/freebuff/{k}")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
                let chat = meta("chat").filter(|c| !c.contains(['/', '\\']) && c != "..");
                let session = Session { cwd: PathBuf::from(p.get("cwd").and_then(Value::as_str).unwrap_or(".")), model: "auto".into(), chat, report: meta("report").map(PathBuf::from) };
                let sid = format!("scout-{}-{next}", std::process::id());
                sessions.lock().unwrap().insert(sid.clone(), (session, Arc::new(AtomicBool::new(false))));
                reply(Ok(json!({"sessionId": sid})));
            }
            "session/set_model" => {
                if let Some((s, _)) = sessions.lock().unwrap().get_mut(&sid) {
                    s.model = p.get("modelId").and_then(Value::as_str).unwrap_or("auto").to_string();
                }
                reply(Ok(json!({})));
            }
            "session/prompt" => {
                let Some((s, cancel)) = sessions.lock().unwrap().get(&sid).cloned() else {
                    reply(Err("No such session.".into()));
                    continue;
                };
                cancel.store(false, Ordering::Relaxed);
                let blocks = p.get("prompt").and_then(Value::as_array).cloned().unwrap_or_default();
                let text = blocks.iter().filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n");
                let images: Vec<(String, String)> = blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("image")).filter_map(|b| Some((b.get("mimeType")?.as_str()?.to_string(), b.get("data")?.as_str()?.to_string()))).collect();
                let (send, exe, id) = (send.clone(), exe.clone(), id.clone());
                std::thread::spawn(move || {
                    let update = |u: Value| send(json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": u}}));
                    let status = |t: &str| send(json!({"jsonrpc": "2.0", "method": "_session/retrying", "params": {"sessionId": sid, "category": "waiting", "detail": t}}));
                    let r = turn(&exe, &s, &text, &images, &cancel, &update, &status);
                    if let Some(id) = id {
                        send(match r {
                            Ok(stop) => json!({"jsonrpc": "2.0", "id": id, "result": {"stopReason": stop}}),
                            Err(e) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": e}}),
                        });
                    }
                });
            }
            "session/cancel" => {
                if let Some((_, cancel)) = sessions.lock().unwrap().get(&sid) {
                    cancel.store(true, Ordering::Relaxed);
                }
            }
            "session/delete" | "_session/delete" => {
                sessions.lock().unwrap().remove(&sid);
                reply(Ok(json!({})));
            }
            _ => {
                if let Some(id) = &id {
                    send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "Not supported."}}));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_footer_names_the_model() {
        let screen = " DeepSeek V4.1 Flash Fast • high · ~\\AppData\\Local\\Temp\\fbproj · /model to change · Chat: New chat\n ← for history";
        let shown = footer_model(screen).unwrap();
        assert_eq!(shown, "DeepSeek V4.1 Flash Fast");
        assert!(is_model(&shown, "DeepSeek V4.1 Flash Fast"));
        assert!(!is_model(&shown, "DeepSeek V4.1 Flash"), "one name starts the other");
        assert!(is_model("DeepSeek V4.1 Flash 10/17", "DeepSeek V4.1 Flash"));
        assert!(footer_model("nothing here").is_none());
    }

    #[test]
    fn the_box_over_the_composer_is_read() {
        let screen = " ┌──────────────────────┐\n │ Starting your model session… Your message is saved. │\n │ Enter: retry  Esc: back to draft │\n └──────────────────────┘\n ╭────╮\n │  ▍Enter a coding task │";
        assert_eq!(box_message(screen).as_deref(), Some("Starting your model session… Your message is saved."));
        assert!(box_message("no box").is_none());
    }

    /// Rows as the picker drew them (CLI 0.2.38, with its server catalog).
    #[test]
    fn the_picker_row_is_read() {
        let row = |l: &str| focused_row(&format!(" ┌──┐\n{l}\n └──┘"));
        assert_eq!(row(" │ › DeepSeek V4.1 Flash 10/17 • high · Smart & Fast · Images                │"), Some(("DeepSeek V4.1 Flash".into(), "high · Smart & Fast · Images".into())));
        assert_eq!(row(" │ › Solar Pro 4 · Upstage flagship · Promotional                               │").unwrap().0, "Solar Pro 4");
        assert_eq!(row(" │ › Claude Haiku 5.5 · 100k context • medium · Anthropic · fast · Images       │").unwrap().0, "Claude Haiku 5.5");
        assert_eq!(row(" │ › DeepSeek V4.1 Flash Fast • high · Fastest · Images                         │▄").unwrap().0, "DeepSeek V4.1 Flash Fast");
        assert_eq!(row(" │   GLM 5.3 Flash • high · Deep reasoning · Images                          │"), None, "not the cursor's row");
    }

    /// The shape of `chat-messages.json`, as Freebuff's `ChatMessage` type has it.
    #[test]
    fn a_saved_chat_becomes_updates() {
        let mut f = Follow::default();
        let working = vec![json!({"id": "a1", "variant": "ai", "content": "", "blocks": [
            {"type": "text", "content": "Looking", "textType": "reasoning"},
            {"type": "tool", "toolCallId": "t1", "toolName": "read_files", "input": {"paths": ["shop.py"]}},
            {"type": "tool", "toolCallId": "t2", "toolName": "end_turn", "input": {}},
        ]})];
        let mut out = vec![];
        assert!(follow(&working, &mut f, &mut out).is_none());
        assert_eq!(out[0]["sessionUpdate"], "agent_thought_chunk");
        assert_eq!(out[1]["kind"], "read");
        assert_eq!(out[1]["rawInput"]["path"], "shop.py");
        assert_eq!(out.len(), 2, "its own bookkeeping isn't shown");
        let done = vec![json!({"id": "a1", "variant": "ai", "isComplete": true, "content": "", "blocks": [
            {"type": "text", "content": "Looking", "textType": "reasoning"},
            {"type": "tool", "toolCallId": "t1", "toolName": "read_files", "input": {"paths": ["shop.py"]}, "output": "[{\"type\":\"json\",\"value\":[{\"path\":\"shop.py\",\"content\":\"x\"}]}]"},
            {"type": "tool", "toolCallId": "t3", "toolName": "run_terminal_command", "input": {"command": "python shop.py"}, "output": "[{\"type\":\"json\",\"value\":{\"command\":\"python shop.py\",\"stdout\":\"milk\",\"exitCode\":0}}]"},
            {"type": "tool", "toolCallId": "t4", "toolName": "write_todos", "input": {"todos": [{"task": "Add remove", "completed": true}]}},
            {"type": "text", "content": "Done."},
        ]})];
        let mut out = vec![];
        assert_eq!(follow(&done, &mut f, &mut out), Some(Ok(())));
        let kinds: Vec<&str> = out.iter().map(|u| u["sessionUpdate"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["tool_call_update", "tool_call", "tool_call_update", "plan", "agent_message_chunk"]);
        assert_eq!(out[2]["content"][0]["content"]["text"], "milk");
        assert_eq!(out[4]["content"]["text"], "Done.");
        let failed = vec![json!({"id": "e", "variant": "error", "content": "**Error:** Out of free hours"})];
        assert_eq!(follow(&failed, &mut Follow::default(), &mut vec![]), Some(Err("Out of free hours".into())));
    }

    #[test]
    fn text_only_goes_out_once() {
        let mut f = Follow::default();
        let mut out = vec![];
        follow(&[json!({"id": "a", "variant": "ai", "content": "Hel"})], &mut f, &mut out);
        follow(&[json!({"id": "a", "variant": "ai", "content": "Hello", "isComplete": true})], &mut f, &mut out);
        let said: String = out.iter().map(|u| u["content"]["text"].as_str().unwrap()).collect();
        assert_eq!(said, "Hello");
    }

    /// Boots Freebuff and shows its screen, sending nothing:
    /// `FREEBUFF_EXE=<exe> FREEBUFF_CONFIG_DIR=<dir> FREEBUFF_CWD=<project> cargo test -- --ignored live_freebuff_boot --nocapture`.
    #[test]
    #[ignore]
    fn live_freebuff_boot() {
        let cwd = std::env::var("FREEBUFF_CWD").unwrap();
        let mut c = CommandBuilder::new(std::env::var("FREEBUFF_EXE").unwrap());
        c.args(["--cwd", &cwd]);
        c.cwd(&cwd);
        c.env("TERM", "xterm-256color");
        let screen = Screen::open(c).unwrap();
        screen.wait_for(&[READY], Duration::from_secs(90), &AtomicBool::new(false)).unwrap();
        println!("{}\nmodel: {:?}", screen.text(), footer_model(&screen.text()));
    }

    /// Reads the models from Freebuff's picker and sends nothing:
    /// `FREEBUFF_EXE=<exe> FREEBUFF_CONFIG_DIR=<dir> cargo test -- --ignored live_freebuff_models --nocapture`.
    #[test]
    #[ignore]
    fn live_freebuff_models() {
        let started = Instant::now();
        let rows = list_models(Path::new(&std::env::var("FREEBUFF_EXE").unwrap()), &home()).unwrap();
        println!("{} models in {:?}", rows.len(), started.elapsed());
        for r in &rows {
            println!("  {} | {}", r.0, r.1);
        }
        assert!(rows.len() > 3);
    }

    /// Switches the model in Freebuff's `/model` picker and sends nothing:
    /// `FREEBUFF_EXE=<exe> FREEBUFF_CONFIG_DIR=<dir> FREEBUFF_CWD=<project> FREEBUFF_MODEL=<id> cargo test -- --ignored live_freebuff_pick --nocapture`.
    #[test]
    #[ignore]
    fn live_freebuff_pick() {
        let cwd = std::env::var("FREEBUFF_CWD").unwrap();
        let name = std::env::var("FREEBUFF_MODEL").unwrap();
        let name = name.as_str();
        let screen = Screen::open(command(Path::new(&std::env::var("FREEBUFF_EXE").unwrap()), Path::new(&cwd), &home(), None)).unwrap();
        let no = AtomicBool::new(false);
        screen.wait_for(&[READY], Duration::from_secs(90), &no).unwrap();
        println!("before: {:?}", footer_model(&screen.text()));
        let started = Instant::now();
        let r = pick_model(&screen, name, &no);
        println!("{r:?} in {:?}\nafter: {:?}", started.elapsed(), footer_model(&screen.text()));
        r.unwrap();
    }

    /// One real prompt through Freebuff's UI, as Scout sends it. It runs on the account signed in to FREEBUFF_CONFIG_DIR
    /// and Freebuff checks for scripted use, so run it by hand, rarely, with a prompt of your own:
    /// `FREEBUFF_EXE=<exe> FREEBUFF_CONFIG_DIR=<dir> FREEBUFF_CWD=<project> FREEBUFF_PROMPT=<prompt> [FREEBUFF_MODEL=<id>]
    /// [FREEBUFF_CHAT=<id>] cargo test -- --ignored live_freebuff_turn --nocapture`.
    #[test]
    #[ignore]
    fn live_freebuff_turn() {
        let s = Session { cwd: PathBuf::from(std::env::var("FREEBUFF_CWD").unwrap()), model: std::env::var("FREEBUFF_MODEL").unwrap_or("auto".into()), chat: std::env::var("FREEBUFF_CHAT").ok(), report: None };
        let r = turn(Path::new(&std::env::var("FREEBUFF_EXE").unwrap()), &s, &std::env::var("FREEBUFF_PROMPT").unwrap(), &[], &AtomicBool::new(false), &|u| println!("update: {u}"), &|t| println!("status: {t}"));
        println!("result: {r:?}");
        assert!(r.is_ok());
    }
}
