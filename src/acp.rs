//! The Agent Client Protocol, for CLIs that loop over the model and run their own tools: JSON-RPC over stdio. Kiro, Codex,
//! Claude Code, OpenCode, Grok Build, Antigravity and Mistral Vibe run this way. Scout shows what they do and answers their permission requests, but their edits are outside
//! Scout's undo. Each turn is one process, so the conversation always comes from Scout's messages and compaction and
//! switching provider have nothing to keep in step.

use crate::tools::{Todo, kill_tree, no_window};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Downloads a CLI's package into `root`/`version`. The download must match `want`, and the folder only appears once it's
/// fully unpacked. Older versions are deleted afterwards.
pub fn install(name: &str, url: &str, want: &str, root: &Path, version: &str, unpack: &dyn Fn(&Path, &Path) -> std::io::Result<()>, progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    let res = crate::api::http().get(url).call().map_err(|e| format!("Couldn't download {name}: {e}"))?;
    if res.status().as_u16() != 200 {
        return Err(format!("Couldn't download {name}: HTTP {}", res.status().as_u16()));
    }
    let total = res.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(0);

    let (tmp, file_path) = (root.join(format!("{version}.partial")), root.join(format!("{version}.download")));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let mut file = std::fs::File::create(&file_path).map_err(|e| e.to_string())?;
    let (mut body, mut hash, mut buf, mut done) = (res.into_body().into_reader(), Sha256::new(), vec![0u8; 256 * 1024], 0u64);
    loop {
        let n = body.read(&mut buf).map_err(|e| format!("The {name} download stopped: {e}"))?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        done += n as u64;
        progress(done, total);
    }
    drop(file);
    let finish = (|| {
        if hash.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>() != want {
            return Err(format!("The {name} download didn't match its expected hash, so it wasn't installed."));
        }
        unpack(&file_path, &tmp).map_err(|e| format!("Couldn't unpack {name}: {e}"))?;
        let _ = std::fs::remove_dir_all(root.join(version));
        std::fs::rename(&tmp, root.join(version)).map_err(|e| e.to_string())
    })();
    let _ = std::fs::remove_file(&file_path);
    if finish.is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    finish?;
    for e in std::fs::read_dir(root).into_iter().flatten().flatten() {
        if e.file_name() != version {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
    Ok(())
}

/// Whether the answer to `initialize` says the CLI takes images in a prompt.
pub fn takes_images(hello: &Value) -> bool {
    hello.pointer("/agentCapabilities/promptCapabilities/image").and_then(Value::as_bool).unwrap_or(false)
}

/// A prompt's content: the text, then the images as (media type, base64) when the CLI takes them.
pub fn prompt_blocks(text: String, images: &[(String, String)]) -> Value {
    let mut blocks = vec![json!({"type": "text", "text": text})];
    blocks.extend(images.iter().map(|(mime, data)| json!({"type": "image", "mimeType": mime, "data": data})));
    Value::Array(blocks)
}

/// What a run tells the agent's thread. Permission waits for a reply through the run.
pub enum Msg {
    Text(String),
    Reasoning(String),
    ToolStart { id: String, kind: String, title: String, input: Value },
    ToolEnd { id: String, failed: bool, text: String },
    Todos(Vec<Todo>),
    /// `command` is the shell command it wants to run, when it says so.
    Permission { id: Value, kind: String, title: String, command: Option<String>, options: Vec<(String, String)> },
    /// The CLI's request to its model failed and it's trying again by itself, as Mistral Vibe says with
    /// `_session/retrying`: why (such as "rate_limited"), and the details (such as "HTTP 429").
    Retrying { category: String, detail: String },
    /// The title the CLI gave the session (`session_info_update`).
    Title(String),
    /// The prompt is finished, and why.
    Idle(String),
    Failed(String),
}

/// What a tool call has said so far: its text, or failing that its raw output.
fn tool_output(u: &Value) -> String {
    let parts = u.get("content").and_then(Value::as_array).map_or(vec![], |a| a.iter().filter_map(|c| c.pointer("/content/text").and_then(Value::as_str)).collect::<Vec<_>>());
    if !parts.is_empty() {
        return parts.join("\n");
    }
    match u.get("rawOutput") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(v) => v.to_string(),
    }
}

/// A todo list written through a tool call, as OpenCode's `todowrite` (and Claude Code's TodoWrite, if its adapter
/// doesn't send a plan for it) carries it: `{"todos": [{"content", "status"}, ...]}` in its input or output. OpenCode's
/// ACP never sends a `plan` update, so this is the only place its list shows up.
fn todos_of(u: &Value) -> Option<Vec<Todo>> {
    u.get("rawInput").and_then(todo_list).or_else(|| u.get("rawOutput").and_then(todo_list))
}

/// `{"todos": [...]}`, or the list itself, or either as JSON text, when every entry has a content and a status.
pub fn todo_list(v: &Value) -> Option<Vec<Todo>> {
    let parsed;
    let v = match v {
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).ok()?;
            &parsed
        }
        v => v,
    };
    let list = v.get("todos").unwrap_or(v).as_array().filter(|a| !a.is_empty())?;
    if !list.iter().all(|t| t.get("content").is_some_and(Value::is_string) && t.get("status").is_some_and(Value::is_string)) {
        return None;
    }
    Some(list.iter().map(|e| Todo { content: e["content"].as_str().unwrap_or("").to_string(), status: e["status"].as_str().unwrap_or("pending").to_string() }).collect())
}

/// What a session/update means for Scout: nothing for most, and both ends of a tool call that arrives finished.
pub fn updates_of(u: &Value) -> Vec<Msg> {
    let text = |v: &Value| v.pointer("/content/text").and_then(Value::as_str).unwrap_or("").to_string();
    let s = |k: &str| u.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let end = |u: &Value| {
        let status = u.get("status").and_then(Value::as_str).unwrap_or("");
        (status == "completed" || status == "failed").then(|| Msg::ToolEnd { id: u.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string(), failed: status == "failed", text: tool_output(u) })
    };
    match u.get("sessionUpdate").and_then(Value::as_str).unwrap_or("") {
        "agent_message_chunk" => vec![Msg::Text(text(u))],
        "agent_thought_chunk" => vec![Msg::Reasoning(text(u))],
        "tool_call" => std::iter::once(Msg::ToolStart { id: s("toolCallId"), kind: s("kind"), title: s("title"), input: u.get("rawInput").cloned().unwrap_or(json!({})) }).chain(end(u)).chain(todos_of(u).map(Msg::Todos)).collect(),
        "tool_call_update" => {
            let mut msgs = Vec::new();
            let title = s("title");
            let kind = s("kind");
            let raw_input = u.get("rawInput");
            if !title.is_empty() || !kind.is_empty() || raw_input.is_some() {
                msgs.push(Msg::ToolStart { id: s("toolCallId"), kind, title, input: raw_input.cloned().unwrap_or(json!({})) });
            }
            if let Some(e) = end(u) {
                msgs.push(e);
            }
            if let Some(t) = todos_of(u) {
                msgs.push(Msg::Todos(t));
            }
            msgs
        }
        "plan" => {
            let list = u.get("entries").and_then(Value::as_array).map_or(&[][..], |a| a.as_slice());
            vec![Msg::Todos(list.iter().map(|e| Todo { content: e.get("content").and_then(Value::as_str).unwrap_or("").to_string(), status: e.get("status").and_then(Value::as_str).unwrap_or("pending").to_string() }).collect())]
        }
        "session_info_update" => u.get("title").and_then(Value::as_str).filter(|t| !t.trim().is_empty()).map(|t| Msg::Title(t.to_string())).into_iter().collect(),
        _ => vec![],
    }
}

pub struct Conn {
    name: &'static str,
    stdin: Mutex<ChildStdin>,
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, Sender<Result<Value, String>>>>,
}

impl Conn {
    fn write(&self, m: &Value) {
        let mut stdin = self.stdin.lock().unwrap();
        let _ = writeln!(stdin, "{m}").and_then(|_| stdin.flush());
    }

    fn ask(&self, method: &str, params: Value) -> Receiver<Result<Value, String>> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = channel();
        self.waiting.lock().unwrap().insert(id, tx);
        self.write(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        rx
    }

    pub fn call(&self, method: &str, params: Value, wait: Duration) -> Result<Value, String> {
        match self.ask(method, params).recv_timeout(wait) {
            Ok(r) => r,
            Err(RecvTimeoutError::Timeout) => Err(format!("{} didn't answer {method} in time.", self.name)),
            Err(RecvTimeoutError::Disconnected) => Err(format!("The {} CLI stopped unexpectedly.", self.name)),
        }
    }

    fn reply(&self, id: &Value, result: Value) {
        self.write(&json!({"jsonrpc": "2.0", "id": id, "result": result}));
    }
}

/// What a JSON-RPC error says. Its details are often the only useful part, as with Grok's "Internal error".
fn error_text(e: &Value, name: &str) -> String {
    let Some(message) = e.get("message").and_then(Value::as_str) else { return format!("{name} refused the request.") };
    match e.get("data").and_then(Value::as_str) {
        Some(data) => format!("{message}: {data}"),
        None => message.to_string(),
    }
}

/// Handles a request from the CLI. Only permissions need the agent. Any other must get an answer, or the CLI waits for it.
fn request(method: &str, id: Value, p: &Value, conn: &Conn, tx: &Sender<Msg>) {
    if method != "session/request_permission" {
        return conn.write(&json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "Scout doesn't support this call."}}));
    }
    let call = |k: &str| p.pointer(&format!("/toolCall/{k}")).and_then(Value::as_str).unwrap_or("").to_string();
    let options = p.get("options").and_then(Value::as_array).map(|a| a.iter().filter_map(|o| Some((o.get("optionId")?.as_str()?.to_string(), o.get("kind")?.as_str()?.to_string()))).collect()).unwrap_or_default();
    let kind = call("kind");
    let mut title = call("title");
    if (title.is_empty() || title == "Terminal") && (kind == "execute" || kind.is_empty()) {
        if let Some(cmd) = p.pointer("/toolCall/rawInput/command").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            title = cmd.to_string();
        }
    }
    let command = p.pointer("/toolCall/rawInput/command").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let tool_call_id = call("toolCallId");
    if !tool_call_id.is_empty() {
        let raw_input = p.pointer("/toolCall/rawInput").cloned().unwrap_or(json!({}));
        let _ = tx.send(Msg::ToolStart { id: tool_call_id, kind: kind.clone(), title: title.clone(), input: raw_input });
    }
    let _ = tx.send(Msg::Permission { id, kind, title, command, options });
}

/// The first web address in a line of a CLI's output.
pub fn url_in(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let url: String = line[start..].chars().take_while(|c| !c.is_whitespace() && !c.is_control() && !matches!(c, '"' | '\'' | ')' | '>' | '<')).collect();
    Some(url.trim_end_matches(['.', ',']).to_string())
}

/// The last web address a CLI printed, kept by `watch_pages`.
pub type Page = Arc<Mutex<Option<String>>>;

/// Reads a CLI's output to the end on a thread of its own, so a full pipe never stops it, and keeps the last web address
/// in it: the page its sign-in opens, shown in case the browser didn't open.
pub fn watch_pages(out: impl Read + Send + 'static, page: Page) {
    std::thread::spawn(move || {
        for line in BufReader::new(out).split(b'\n') {
            let Ok(line) = line else { break };
            if let Some(url) = url_in(&String::from_utf8_lossy(&line)) {
                *page.lock().unwrap() = Some(url);
            }
        }
    });
}

/// Passes on the page in `page` when it isn't the one `told` already.
pub fn tell_page(page: &Page, told: &mut Option<String>, tell: &dyn Fn(String)) {
    let now = page.lock().unwrap().clone();
    if let Some(url) = now.filter(|u| told.as_ref() != Some(u)) {
        *told = Some(url.clone());
        tell(url);
    }
}

/// The newest settings the CLI has sent for a session, as (session, configOptions).
pub type Latest = Arc<Mutex<Option<(String, Value)>>>;

/// The CLI running as an ACP server, after its handshake.
pub struct Server {
    name: &'static str,
    child: Child,
    pub conn: Arc<Conn>,
    pub latest: Latest,
    /// It said it takes images in a prompt.
    images: bool,
    /// Its answer to `initialize`, with the ways it can sign in.
    pub hello: Value,
    /// The last web address in its error output, where some CLIs say which page their sign-in opened.
    page: Page,
}

impl Server {
    /// Starts `c`, which only needs its program, arguments, environment and folder set.
    pub fn open(mut c: Command, name: &'static str, tx: Sender<Msg>) -> Result<Server, String> {
        c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        no_window(&mut c);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            c.process_group(0);
        }
        let mut child = c.spawn().map_err(|e| format!("Couldn't start {name}: {e}"))?;
        crate::tools::contain(child.id());
        let (stdin, stdout) = (child.stdin.take().ok_or(format!("{name} has no input."))?, child.stdout.take().ok_or(format!("{name} has no output."))?);
        let page: Page = Default::default();
        if let Some(err) = child.stderr.take() {
            watch_pages(err, page.clone());
        }
        let conn = Arc::new(Conn { name, stdin: Mutex::new(stdin), next: AtomicU64::new(1), waiting: Default::default() });
        let reader_conn = conn.clone();
        let latest: Latest = Default::default();
        let reader_latest = latest.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(m) = serde_json::from_str::<Value>(&line) else { continue };
                let method = m.get("method").and_then(Value::as_str);
                match (method, m.get("id")) {
                    (None, Some(id)) => {
                        let Some(waiter) = id.as_u64().and_then(|id| reader_conn.waiting.lock().unwrap().remove(&id)) else { continue };
                        let answer = match m.get("error") {
                            Some(e) => Err(error_text(e, name)),
                            None => Ok(m.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = waiter.send(answer);
                    }
                    (Some(method), Some(id)) => request(method, id.clone(), m.get("params").unwrap_or(&Value::Null), &reader_conn, &tx),
                    (Some("session/update"), None) => {
                        // Claude Code's adapter passes its plan's limits along with each answer.
                        if let Some(info) = m.pointer("/params/update/_meta/_claude~1rateLimit") {
                            crate::quota::record_claude_rate_limit(info);
                        }
                        if let (Some("config_option_update"), Some(session), Some(options)) = (m.pointer("/params/update/sessionUpdate").and_then(Value::as_str), m.pointer("/params/sessionId").and_then(Value::as_str), m.pointer("/params/update/configOptions")) {
                            *reader_latest.lock().unwrap() = Some((session.to_string(), options.clone()));
                        }
                        for msg in m.pointer("/params/update").map(updates_of).unwrap_or_default() {
                            let _ = tx.send(msg);
                        }
                    }
                    (Some(method), None) if method.ends_with("session/retrying") => {
                        let s = |k: &str| m.pointer(&format!("/params/{k}")).and_then(Value::as_str).unwrap_or("").to_string();
                        let _ = tx.send(Msg::Retrying { category: s("category"), detail: s("detail") });
                    }
                    _ => {}
                }
            }
            // Whoever is still waiting hears it stopped.
            reader_conn.waiting.lock().unwrap().clear();
        });
        let mut server = Server { name, child, conn, latest, images: false, hello: Value::Null, page };
        // No file or terminal calls are offered, so the CLI runs its own tools.
        let hello = json!({"protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "scout-desktop", "version": env!("CARGO_PKG_VERSION")}});
        match server.conn.call("initialize", hello, Duration::from_secs(30)) {
            Ok(r) => {
                server.images = takes_images(&r);
                server.hello = r;
                Ok(server)
            }
            Err(e) => {
                server.stop();
                Err(e)
            }
        }
    }

    pub fn new_session(&self, cwd: &str) -> Result<Value, String> {
        self.new_session_with(cwd, Value::Null)
    }

    /// A new session, with `meta` for the CLI's own extensions when it isn't null.
    pub fn new_session_with(&self, cwd: &str, meta: Value) -> Result<Value, String> {
        self.new_session_full(cwd, meta, vec![])
    }

    /// A new session with MCP servers of Scout's own, such as explore's (see `explore::acp_server`).
    pub fn new_session_full(&self, cwd: &str, meta: Value, servers: Vec<Value>) -> Result<Value, String> {
        let mut params = json!({"cwd": cwd, "mcpServers": servers});
        if !meta.is_null() {
            params["_meta"] = meta;
        }
        self.conn.call("session/new", params, Duration::from_secs(60))
    }

    pub fn delete_session(&self, session: &Value) {
        if let Some(id) = session.get("sessionId") {
            let _ = self.conn.call("session/delete", json!({"sessionId": id}), Duration::from_secs(3));
        }
    }

    pub fn stop(&mut self) {
        kill_tree(&mut self.child);
        let _ = self.child.wait();
    }

    /// One of the CLI's own extension calls. The protocol puts an underscore before their names, which some CLIs
    /// don't expect, so it's tried both ways.
    pub fn ext(&self, method: &str, params: Value, wait: Duration) -> Result<Value, String> {
        self.conn.call(&format!("_{method}"), params.clone(), wait).or_else(|_| self.conn.call(method, params, wait))
    }

    /// Signs in with one of the ways `initialize` offered: the CLI opens the browser and keeps what it gets, so Scout
    /// never sees a token. Waits up to ten minutes, and gives up quietly when `cancel` is set. `on_page` gets the page the
    /// CLI says it opened, in case the browser didn't open.
    pub fn authenticate(&self, method: &str, cancel: &AtomicBool, on_page: &dyn Fn(String)) -> Result<Value, String> {
        *self.page.lock().unwrap() = None;
        let answer = self.conn.ask("authenticate", json!({"methodId": method}));
        let give_up = Instant::now() + Duration::from_secs(600);
        let mut told = None;
        loop {
            tell_page(&self.page, &mut told, on_page);
            if cancel.load(Ordering::Relaxed) {
                return Err(String::new());
            }
            if Instant::now() > give_up {
                return Err("The sign-in timed out. Try again.".into());
            }
            match answer.recv_timeout(Duration::from_millis(100)) {
                Ok(r) => return r,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(format!("The {} CLI stopped unexpectedly.", self.name)),
            }
        }
    }

    /// Moves a session to `model`, whichever way it listed its models: see `models_of`.
    /// Moves `session` to `model`, and returns the answer: with a config option, the settings as they are on it now.
    pub fn set_model(&self, session: &Value, model: &str, wait: Duration) -> Result<Value, String> {
        let id = session.get("sessionId").cloned().unwrap_or(Value::Null);
        if options_of(session, "model").iter().any(|o| o.0 == model) {
            self.conn.call("session/set_config_option", json!({"sessionId": id, "configId": "model", "value": model}), wait)
        } else {
            self.conn.call("session/set_model", json!({"sessionId": id, "modelId": model}), wait)
        }
    }
}

/// The ways `initialize` says the CLI can sign in, as (id, name, type). The type is empty for the usual kind, which the
/// CLI does itself when asked.
pub fn auth_methods(hello: &Value) -> Vec<(String, String, String)> {
    let Some(list) = hello.get("authMethods").and_then(Value::as_array) else { return vec![] };
    let s = |m: &Value, k: &str| m.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    list.iter().filter(|m| m.get("id").is_some_and(Value::is_string)).map(|m| (s(m, "id"), s(m, "name"), s(m, "type"))).collect()
}

/// The way to sign in through the browser: the first whose id or name says so, else the first the CLI can do by itself.
/// Keys, cloud projects and terminal setups are left out, since they'd need more than a click.
pub fn browser_sign_in(hello: &Value) -> Option<String> {
    let methods: Vec<_> = auth_methods(hello).into_iter().filter(|m| m.2.is_empty() || m.2 == "agent").collect();
    let text = |m: &(String, String, String)| format!("{} {}", m.0, m.1).to_lowercase();
    let unwanted = |m: &(String, String, String)| ["api key", "api-key", "apikey", "api_key", "vertex", "enterprise", "delegated", "gcp", "cloud project"].iter().any(|w| text(m).contains(w));
    let wanted = |m: &(String, String, String)| ["browser", "google", "oauth", "sign in", "sign-in", "login", "log in", "account"].iter().any(|w| text(m).contains(w));
    methods.iter().find(|m| wanted(m) && !unwanted(m)).or_else(|| methods.iter().find(|m| !unwanted(m))).map(|m| m.0.clone())
}

/// The CLI's mode that matches Scout's `mode`, among the ones a session offers: the first name each one is known by.
/// None leaves the CLI's own default, which asks first. A one-off answer (`quiet`) only ever plans. Muse Code's modes are
/// only approval modes, so its Plan refuses what its rules don't allow (`denyUnmatched`).
pub fn mode_for(offered: &[String], mode: &str, quiet: bool) -> Option<String> {
    let wanted: &[&str] = match if quiet { "plan" } else { mode } {
        "plan" => &["plan", "denyUnmatched"],
        "yolo" => &["auto-approve", "yolo", "bypassPermissions", "full-access", "allowAll"],
        "auto" => &["smart-approve", "auto", "accept-edits", "acceptEdits", "auto_edit", "onRequest"],
        _ => &["accept-edits", "acceptEdits", "auto_edit", "auto-edit", "promptUnmatched"],
    };
    wanted.iter().find(|w| offered.iter().any(|o| o == *w)).map(|w| w.to_string())
}

/// Starts a session on a CLI that signs in by itself and lists its models in the session, such as Antigravity and
/// Mistral Vibe, and sends `prompt`. Only the settings it offers are set; a model it doesn't offer stops it, rather
/// than quietly running on another.
#[allow(clippy::too_many_arguments)]
pub fn start_with(mut server: Server, tx: Sender<Msg>, rx: Receiver<Msg>, id: &str, name: &str, model: &str, cwd: &str, mode: &str, effort: &str, prompt: String, images: Vec<(String, String)>, quiet: bool) -> Result<Run, String> {
    let wait = Duration::from_secs(60);
    let started = (|| -> Result<Value, String> {
        let new = server.new_session(cwd)?;
        let session = new.get("sessionId").cloned().ok_or(format!("{name} didn't start a session."))?;
        // The settings as they are on the chosen model, where moving to it says: its effort levels can be its own.
        let mut options = new.clone();
        if model != "auto" {
            if !models_of(&new).iter().any(|o| o.0 == model) {
                return Err(format!("{name} isn't offering {model} right now, so nothing was sent. Try again, or pick another model."));
            }
            let answer = server.set_model(&new, model, wait)?;
            if answer.get("configOptions").is_some() {
                options = answer;
            }
        }
        let modes = modes_of(&new);
        let mode_options: Vec<String> = options_of(&new, "mode").into_iter().map(|o| o.0).collect();
        if let Some(m) = mode_for(&modes, mode, quiet) {
            server.conn.call("session/set_mode", json!({"sessionId": session, "modeId": m}), wait)?;
        } else if let Some(m) = mode_for(&mode_options, mode, quiet) {
            server.conn.call("session/set_config_option", json!({"sessionId": session, "configId": "mode", "value": m}), wait)?;
        }
        let effort_options = ["thinking", "thinking_level", "effort", "effortLevel", "reasoningEffort"];
        if let Some((option, level)) = crate::efforts::choose(id, model, &options, &effort_options, effort) {
            server.conn.call("session/set_config_option", json!({"sessionId": session, "configId": option, "value": level}), wait)?;
        }
        Ok(session)
    })();
    match started {
        Ok(session) => Ok(Run::begin(server, session, tx, rx, prompt, images)),
        Err(e) => {
            server.stop();
            Err(e)
        }
    }
}

/// The models a CLI offers in a new session in `cwd`, or why they can't be told.
pub fn list_models_on(mut server: Server, name: &str, cwd: &str) -> Result<Vec<(String, String)>, String> {
    let session = server.new_session(cwd);
    if let Ok(s) = &session {
        if server.conn.call("session/delete", json!({"sessionId": s["sessionId"]}), Duration::from_secs(3)).is_err() {
            let _ = server.conn.call("_session/delete", json!({"sessionId": s["sessionId"]}), Duration::from_secs(3));
        }
    }
    server.stop();
    let models = models_of(&session?);
    if models.is_empty() {
        return Err(format!("{name} didn't list its models."));
    }
    Ok(models)
}

/// The models a session offers, as (id, name): from its config options, or from the protocol's own model list.
pub fn models_of(session: &Value) -> Vec<(String, String)> {
    let listed = options_of(session, "model");
    if !listed.is_empty() {
        return listed;
    }
    let Some(list) = session.pointer("/models/availableModels").and_then(Value::as_array) else { return vec![] };
    list.iter()
        .filter_map(|m| {
            let id = m.get("modelId")?.as_str()?;
            Some((id.to_string(), m.get("name").and_then(Value::as_str).unwrap_or(id).to_string()))
        })
        .collect()
}

/// The choices a session offers for a config option, as (value, name).
pub fn options_of(session: &Value, option: &str) -> Vec<(String, String)> {
    let Some(options) = session.get("configOptions").and_then(Value::as_array) else { return vec![] };
    let found = options.iter().find(|o| o.get("id").and_then(Value::as_str) == Some(option));
    found.and_then(|m| m.get("options")).and_then(Value::as_array).map_or(vec![], |list| list.iter().filter_map(|o| Some((o.get("value")?.as_str()?.to_string(), o.get("name")?.as_str()?.to_string()))).collect())
}

/// The ids of the modes a session offers.
pub fn modes_of(session: &Value) -> Vec<String> {
    session.pointer("/modes/availableModes").and_then(Value::as_array).map_or(vec![], |list| list.iter().filter_map(|m| Some(m.get("id")?.as_str()?.to_string())).collect())
}

/// One session, on its own process: started for a turn and gone after it.
pub struct Run {
    rx: Receiver<Msg>,
    tx: Sender<Msg>,
    server: Server,
    session: Value,
}

impl Run {
    /// Takes over a server with a session set up, and sends `prompt`. `rx` is the other end of the sender it was opened with.
    pub fn begin(server: Server, session: Value, tx: Sender<Msg>, rx: Receiver<Msg>, prompt: String, images: Vec<(String, String)>) -> Run {
        let images = if server.images { images } else { vec![] };
        let run = Run { rx, tx, server, session };
        run.send_prompt(prompt_blocks(prompt, &images));
        run
    }

    pub fn next(&self, wait: Duration) -> Option<Msg> {
        self.rx.recv_timeout(wait).ok()
    }

    /// Sends a prompt; Msg::Idle says when it's done. Only one runs at a time, and the agent waits for that.
    pub fn send(&self, text: String) {
        self.send_prompt(prompt_blocks(text, &[]));
    }

    fn send_prompt(&self, prompt: Value) {
        let answer = self.server.conn.ask("session/prompt", json!({"sessionId": self.session, "prompt": prompt}));
        let tx = self.tx.clone();
        let name = self.server.name;
        std::thread::spawn(move || {
            let _ = tx.send(match answer.recv() {
                Ok(Ok(r)) => Msg::Idle(r.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn").to_string()),
                Ok(Err(e)) => Msg::Failed(e),
                Err(_) => Msg::Failed(format!("The {name} CLI stopped unexpectedly.")),
            });
        });
    }

    pub fn abort(&self) {
        self.server.conn.write(&json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": self.session}}));
    }

    /// Answers a permission request for this once. The "always" options want a rule sent with them, and Scout's own mode
    /// already decides what's asked.
    pub fn reply_permission(&self, id: &Value, allow: bool, options: &[(String, String)]) {
        self.server.conn.reply(id, json!({"outcome": permission_outcome(allow, options)}));
    }

    /// Removes the session from the CLI's own history where it can, and stops the process. Returns the session's id, for
    /// a CLI that can only forget it from outside.
    pub fn finish(mut self) -> String {
        // Mistral Vibe only has it as its own extension.
        if self.server.conn.call("session/delete", json!({"sessionId": self.session}), Duration::from_secs(3)).is_err() {
            let _ = self.server.conn.call("_session/delete", json!({"sessionId": self.session}), Duration::from_secs(3));
        }
        self.server.stop();
        self.session.as_str().unwrap_or("").to_string()
    }
}

/// The option to pick: only ever a one-time one. With none of those, the request is cancelled, which refuses it.
pub fn permission_outcome(allow: bool, options: &[(String, String)]) -> Value {
    let want = if allow { "allow_once" } else { "reject_once" };
    match options.iter().find(|o| o.1 == want) {
        Some(o) => json!({"outcome": "selected", "optionId": o.0}),
        None => json!({"outcome": "cancelled"}),
    }
}

/// A channel for a run's messages.
pub fn messages() -> (Sender<Msg>, Receiver<Msg>) {
    channel()
}

/// Starts `c`, writes `lines` to it one JSON value per line, and gives back the first line it prints that `want` picks.
/// For a one-off question to a CLI that isn't an ACP server, such as Codex's app server. It's stopped afterwards.
pub fn exchange(mut c: Command, name: &str, lines: &[Value], want: impl Fn(&Value) -> bool, wait: Duration) -> Result<Value, String> {
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    no_window(&mut c);
    let mut child = c.spawn().map_err(|e| format!("Couldn't start {name}: {e}"))?;
    crate::tools::contain(child.id());
    let stdout = child.stdout.take().ok_or(format!("{name} has no output."))?;
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if tx.send(v).is_err() {
                    break;
                }
            }
        }
    });
    // Kept open until the end: some stop as soon as their input ends, before they answer.
    let mut stdin = child.stdin.take();
    if let Some(s) = stdin.as_mut() {
        for l in lines {
            let _ = writeln!(s, "{l}");
        }
        let _ = s.flush();
    }
    let until = std::time::Instant::now() + wait;
    let answer = loop {
        match rx.recv_timeout(until.saturating_duration_since(std::time::Instant::now())) {
            Ok(v) if want(&v) => break Ok(v),
            Ok(_) => continue,
            Err(RecvTimeoutError::Timeout) => break Err(format!("{name} didn't answer.")),
            Err(RecvTimeoutError::Disconnected) => break Err(format!("{name} stopped without answering.")),
        }
    };
    kill_tree(&mut child);
    drop(stdin);
    let _ = child.wait();
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sign_in_page_is_passed_on_once() {
        let page: Page = Default::default();
        let out = b"\xff\xfe spinner\r\nOpen this URL: https://example.com/a\nhttps://example.com/b.\n".to_vec();
        watch_pages(std::io::Cursor::new(out), page.clone());
        let give_up = Instant::now() + Duration::from_secs(5);
        while page.lock().unwrap().as_deref() != Some("https://example.com/b") && Instant::now() < give_up {
            std::thread::sleep(Duration::from_millis(10));
        }
        let (told, seen) = (&mut None, std::cell::RefCell::new(vec![]));
        tell_page(&page, told, &|u| seen.borrow_mut().push(u));
        tell_page(&page, told, &|u| seen.borrow_mut().push(u));
        assert_eq!(seen.into_inner(), vec!["https://example.com/b".to_string()]);
    }

    #[test]
    fn updates_are_understood() {
        assert!(matches!(&updates_of(&json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}))[..], [Msg::Text(t)] if t == "hi"));
        assert!(updates_of(&json!({"sessionUpdate": "session_info_update", "_meta": {"kiro": {"kind": "context_usage"}}})).is_empty());
        assert!(matches!(&updates_of(&json!({"sessionUpdate": "session_info_update", "title": "Fix login"}))[..], [Msg::Title(t)] if t == "Fix login"));
        assert!(updates_of(&json!({"sessionUpdate": "session_info_update", "title": null})).is_empty());
        let call = json!({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Read a", "kind": "read", "status": "pending"});
        assert!(matches!(&updates_of(&call)[..], [Msg::ToolStart { kind, .. }] if kind == "read"));
        let done_at_once = json!({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Read a", "status": "completed", "rawOutput": "text"});
        assert!(matches!(&updates_of(&done_at_once)[..], [Msg::ToolStart { .. }, Msg::ToolEnd { failed: false, text, .. }] if text == "text"));
        assert!(updates_of(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "in_progress"})).is_empty());
        let refined = json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "title": "cargo test", "kind": "execute", "rawInput": {"command": "cargo test"}});
        assert!(matches!(&updates_of(&refined)[..], [Msg::ToolStart { id, kind, title, input }] if id == "c1" && kind == "execute" && title == "cargo test" && input.get("command").and_then(Value::as_str) == Some("cargo test")));
        let end = json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "failed", "content": [{"type": "content", "content": {"type": "text", "text": "no"}}]});
        assert!(matches!(&updates_of(&end)[..], [Msg::ToolEnd { failed: true, text, .. }] if text == "no"));
        // OpenCode's todowrite: the list is in the call itself, as there's no plan update.
        let todo = json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "title": "todowrite", "kind": "other", "status": "completed", "rawInput": {"todos": [{"content": "a", "status": "completed", "priority": "high"}, {"content": "b", "status": "in_progress"}]}, "rawOutput": {"output": "[]"}});
        assert!(matches!(&updates_of(&todo)[..], [Msg::ToolStart { .. }, Msg::ToolEnd { .. }, Msg::Todos(t)] if t.len() == 2 && t[1].status == "in_progress"));
        let text_out = json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawOutput": "[{\"content\":\"x\",\"status\":\"pending\"}]"});
        assert!(updates_of(&text_out).iter().any(|m| matches!(m, Msg::Todos(t) if t[0].content == "x")));
        assert!(!updates_of(&json!({"sessionUpdate": "tool_call", "toolCallId": "c", "rawInput": {"command": "ls"}})).iter().any(|m| matches!(m, Msg::Todos(_))));
    }

    #[test]
    fn errors_keep_their_details() {
        assert_eq!(error_text(&json!({"code": -32000, "message": "Authentication required", "data": "no auth method id provided"}), "X"), "Authentication required: no auth method id provided");
        assert_eq!(error_text(&json!({"message": "no"}), "X"), "no");
        assert_eq!(error_text(&json!({"code": 1}), "X"), "X refused the request.");
    }

    /// The shape the CLIs really send, with models that only show up once signed in.
    #[test]
    fn only_offered_settings_are_read() {
        let session = json!({"configOptions": [{"type": "select", "id": "autopilot", "currentValue": "on", "options": [{"value": "on", "name": "Autopilot"}, {"value": "off", "name": "Supervised"}]}]});
        assert_eq!(options_of(&session, "autopilot")[1], ("off".to_string(), "Supervised".to_string()));
        assert!(options_of(&session, "model").is_empty());
        assert!(options_of(&json!({}), "model").is_empty());
        let session = json!({"modes": {"currentModeId": "default", "availableModes": [{"id": "default", "name": "Default"}, {"id": "plan", "name": "Plan"}]}});
        assert_eq!(modes_of(&session), ["default", "plan"]);
        assert!(modes_of(&json!({})).is_empty());
    }

    /// As Antigravity and Mistral Vibe offer them: a browser sign-in wins over keys, projects and terminals.
    #[test]
    fn the_browser_sign_in_is_picked() {
        let vibe = json!({"authMethods": [{"id": "vibe-setup", "name": "Register your API Key", "type": "terminal"}, {"id": "browser-auth", "name": "Sign in through Mistral AI Studio"}]});
        assert_eq!(browser_sign_in(&vibe).as_deref(), Some("browser-auth"));
        let google = json!({"authMethods": [{"id": "gemini-api-key", "name": "Use Gemini API key"}, {"id": "vertex-ai", "name": "Vertex AI"}, {"id": "oauth-personal", "name": "Log in with Google"}]});
        assert_eq!(browser_sign_in(&google).as_deref(), Some("oauth-personal"));
        assert_eq!(browser_sign_in(&json!({"authMethods": [{"id": "x", "name": "Something"}]})).as_deref(), Some("x"));
        assert!(browser_sign_in(&json!({"authMethods": [{"id": "k", "name": "API key"}]})).is_none());
        assert!(browser_sign_in(&json!({})).is_none());
    }

    #[test]
    fn modes_match_scouts() {
        let vibe: Vec<String> = ["accept-edits", "ask", "smart-approve", "auto-approve", "plan"].map(String::from).to_vec();
        assert_eq!(mode_for(&vibe, "yolo", false).as_deref(), Some("auto-approve"));
        assert_eq!(mode_for(&vibe, "auto", false).as_deref(), Some("smart-approve"));
        assert_eq!(mode_for(&vibe, "acceptEdits", false).as_deref(), Some("accept-edits"));
        assert_eq!(mode_for(&vibe, "yolo", true).as_deref(), Some("plan"));
        let muse: Vec<String> = ["allowAll", "promptUnmatched", "onRequest", "denyUnmatched"].map(String::from).to_vec();
        assert_eq!(mode_for(&muse, "yolo", false).as_deref(), Some("allowAll"));
        assert_eq!(mode_for(&muse, "auto", false).as_deref(), Some("onRequest"));
        assert_eq!(mode_for(&muse, "default", false).as_deref(), Some("promptUnmatched"));
        assert_eq!(mode_for(&muse, "plan", false).as_deref(), Some("denyUnmatched"));
        assert_eq!(mode_for(&muse, "yolo", true).as_deref(), Some("denyUnmatched"));
        assert_eq!(mode_for(&["default".to_string()], "yolo", false), None);
        assert_eq!(mode_for(&[], "plan", false), None);
    }

    #[test]
    fn models_come_either_way() {
        let options = json!({"configOptions": [{"id": "model", "options": [{"value": "devstral", "name": "Devstral"}]}]});
        assert_eq!(models_of(&options), [("devstral".to_string(), "Devstral".to_string())]);
        let listed = json!({"models": {"currentModelId": "a", "availableModels": [{"modelId": "a", "name": "Gemini A"}, {"modelId": "b"}]}});
        assert_eq!(models_of(&listed), [("a".to_string(), "Gemini A".to_string()), ("b".to_string(), "b".to_string())]);
        assert!(models_of(&json!({})).is_empty());
    }

    #[test]
    fn permissions_are_only_ever_given_once() {
        let options = [("a".to_string(), "allow_always".to_string()), ("b".to_string(), "allow_once".to_string()), ("c".to_string(), "reject_once".to_string())];
        assert_eq!(permission_outcome(true, &options), json!({"outcome": "selected", "optionId": "b"}));
        assert_eq!(permission_outcome(false, &options), json!({"outcome": "selected", "optionId": "c"}));
        assert_eq!(permission_outcome(true, &options[..1]), json!({"outcome": "cancelled"}));
    }
}
