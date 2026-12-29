//! Scout as an agent other apps drive: `Scout.exe acp` speaks the Agent Client Protocol (JSON-RPC over stdio), so an
//! editor or any other ACP client gets Scout's own loop, tools, providers and saved chats. The other direction, Scout
//! driving a CLI's ACP server, is acp.rs. MCP servers aren't used here: only the window connects them.

use crate::agent::{Agent, Ev, Hooks, PermissionAnswer, PermissionRequest, PlanAnswer, Question, QuestionAnswer, Shared, cap_output};
use crate::api::{self, Content, Message, ModelInfo};
use crate::config::{self, Config, ModelRef};
use crate::core::{assemble, fetch_source, home_steps, model_sources, provider_name};
use crate::diff::Kind;
use crate::session::{self, Session};
use crate::tools::{self, Display, EditTool, Permission, ToolResult};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PROTOCOL: u64 = 1;
const AUTH_REQUIRED: i32 = -32000;
const NOT_FOUND: i32 = -32002;
const BAD_PARAMS: i32 = -32602;

/// The permission modes as a client lists them: id, name, what it does.
const MODE_INFO: [(&str, &str, &str); 4] = [
    ("plan", "Plan", "Read-only. Scout looks around, then shows a plan to approve."),
    ("acceptEdits", "Code", "Edits files without asking, and asks before each command."),
    ("auto", "Auto", "Runs edits and commands. A safety check holds risky ones for you."),
    ("yolo", "Yolo", "Runs everything without asking."),
];

type Fail = (i32, String);

fn text_block(text: &str) -> Value {
    json!({"type": "content", "content": {"type": "text", "text": text}})
}

/// The connection to the client: what Scout writes, and its own requests still waiting for an answer.
struct Wire {
    out: Mutex<Box<dyn Write + Send>>,
    next: AtomicU64,
    /// Each waiting request, with the chat it's for.
    waiting: Mutex<HashMap<u64, (String, Sender<Value>)>>,
    /// The client shows `notice` updates.
    notices: AtomicBool,
}

impl Wire {
    fn write(&self, m: Value) {
        let mut out = self.out.lock().unwrap();
        let _ = writeln!(out, "{m}").and_then(|_| out.flush());
    }

    fn update(&self, chat: &str, update: Value) {
        self.write(json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": chat, "update": update}}));
    }

    /// Asks the client and waits for its answer. None when it refused, or the turn was cancelled meanwhile.
    fn ask(&self, chat: &str, method: &str, params: Value, cancel: &AtomicBool) -> Option<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = channel();
        self.waiting.lock().unwrap().insert(id, (chat.to_string(), tx));
        // A cancel that came just before the insert didn't see this request to drop it.
        if cancel.load(Ordering::Relaxed) {
            self.waiting.lock().unwrap().remove(&id);
            return None;
        }
        self.write(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        rx.recv().ok().filter(|v| !v.is_null())
    }

    fn answered(&self, id: u64, result: Value) {
        if let Some((_, tx)) = self.waiting.lock().unwrap().remove(&id) {
            let _ = tx.send(result);
        }
    }

    /// Ends the wait of every request made for `chat`, as if the client had refused.
    fn drop_asks(&self, chat: &str) {
        self.waiting.lock().unwrap().retain(|_, (c, _)| c != chat);
    }
}

struct Chat {
    shared: Arc<Shared>,
    /// None while its turn runs.
    agent: Option<Agent>,
    /// The model the client chose. A Home model or custom agent's turn runs on its steps, then comes back to this.
    picked: ModelRef,
}

/// One model a turn tries, and whether a 429 on it waits and retries (custom agents say).
struct Step {
    model: ModelRef,
    retry: Option<bool>,
}

struct Server {
    wire: Wire,
    cfg: Config,
    /// The providers linked here, as the model list groups them.
    sources: Vec<&'static str>,
    models: Vec<ModelInfo>,
    /// The mode chats start in.
    mode: String,
    chats: Mutex<HashMap<String, Chat>>,
    edit_tools: Arc<Mutex<HashMap<String, EditTool>>>,
    model_names: Arc<Mutex<HashMap<String, String>>>,
    no_vision: Arc<Mutex<HashSet<String>>>,
}

/// What a tool call is, for the client's icon.
fn kind(tool: &str) -> &'static str {
    match tool {
        "view" => "read",
        "write_file" | "edit_file" | "multi_edit" | "apply_patch" | "update_memory" => "edit",
        "list_dir" | "glob" | "grep" => "search",
        "bash" | "shell_output" | "kill_shell" => "execute",
        "web_fetch" | "web_search" => "fetch",
        "todo_write" | "present_plan" | "ask_questions" | "task" => "think",
        _ => "other",
    }
}

fn title(tool: &str, label: &str) -> String {
    let verb = match tool {
        "bash" | "task" => "",
        "view" => "Read",
        "write_file" => "Write",
        "edit_file" | "multi_edit" | "apply_patch" => "Edit",
        "list_dir" => "List",
        "glob" | "grep" => "Search",
        "web_fetch" => "Fetch",
        "web_search" => "Search the web for",
        "todo_write" => "Update the todo list:",
        "update_memory" => "Update the",
        t if tools::is_mcp(t) => return format!("{} {label}", t.trim_start_matches(tools::MCP_PREFIX).replacen("__", " / ", 1)).trim().to_string(),
        t => t,
    };
    let out = format!("{verb} {label}");
    if out.trim().is_empty() { tool.to_string() } else { out.trim().to_string() }
}

/// What the client shows under a tool call for `d`. A diff goes as the file's two versions, which is how ACP takes one.
fn blocks(d: &Display, cwd: &str) -> Vec<Value> {
    match d {
        Display::Text(t) => vec![text_block(t)],
        Display::Diff { path, lines, created } => {
            let without = |skip: Kind| lines.iter().filter(|l| l.kind != skip).map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n");
            let abs = tools::resolve(cwd, path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| path.clone());
            vec![json!({"type": "diff", "path": abs, "oldText": if *created { Value::Null } else { json!(without(Kind::Add)) }, "newText": without(Kind::Del)})]
        }
        Display::Diffs(list) => list.iter().flat_map(|d| blocks(d, cwd)).collect(),
        Display::Todos(_) | Display::Agent { .. } => vec![],
    }
}

fn shown(r: &ToolResult, cwd: &str) -> Vec<Value> {
    match &r.display {
        Some(d @ (Display::Diff { .. } | Display::Diffs(_))) => blocks(d, cwd),
        _ if r.output.is_empty() => vec![],
        _ => vec![text_block(&cap_output(r.output.clone()))],
    }
}

/// A prompt's blocks as Scout takes a message: its text, the files to attach, and its images.
fn prompt_parts(prompt: &Value, cwd: &str) -> (String, Vec<String>, Vec<Value>) {
    let (mut text, mut embedded, mut files, mut images) = (String::new(), vec![], vec![], vec![]);
    let path_of = |b: &Value| {
        let uri = b.get("uri").and_then(Value::as_str)?;
        let path = url::Url::parse(uri).ok().filter(|u| u.scheme() == "file")?.to_file_path().ok()?;
        Some(crate::attach::display_path(cwd, &path))
    };
    for b in prompt.as_array().into_iter().flatten() {
        match b["type"].as_str().unwrap_or("") {
            "text" => text.push_str(b["text"].as_str().unwrap_or("")),
            // A mention: the path stands where it was typed, and the file goes along.
            "resource_link" => match path_of(b) {
                Some(p) => {
                    text.push_str(&p);
                    files.push(p);
                }
                None => text.push_str(b["uri"].as_str().unwrap_or("")),
            },
            // The client's copy of a file, which may be newer than the one on disk.
            "resource" => {
                let r = &b["resource"];
                let name = path_of(r).unwrap_or_else(|| r["uri"].as_str().unwrap_or("").to_string());
                text.push_str(&name);
                if let Some(t) = r["text"].as_str() {
                    embedded.push(format!("<file path=\"{name}\">\n{t}\n</file>"));
                }
            }
            "image" => {
                if let (Some(mime), Some(data)) = (b["mimeType"].as_str(), b["data"].as_str()) {
                    images.push(json!({"type": "image_url", "image_url": {"url": format!("data:{mime};base64,{data}")}}));
                }
            }
            _ => {}
        }
    }
    if !embedded.is_empty() {
        text = format!("{text}\n\n{}", embedded.join("\n\n"));
    }
    (text, files, images)
}

fn iso(ms: u64) -> String {
    let (y, mo, d, h, mi, s) = session::civil(ms / 1000);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

impl Server {
    fn new(cfg: Config, mode: String, out: Box<dyn Write + Send>) -> Server {
        let sources: Vec<&'static str> = model_sources(&cfg).into_iter().filter(|s| *s != "kilo" || cfg.kilo_on()).collect();
        let mut lists = api::load_model_cache();
        // Nothing is saved before the window's first start. ScoutCode's list also brings the Home models.
        if !lists.contains_key("scoutcode") && sources.contains(&"scoutcode") {
            let (tx, _rx) = channel();
            if let Ok(list) = fetch_source(&cfg, "scoutcode", &Hooks { chat: None, tx, ctx: Default::default() }) {
                lists.insert("scoutcode".into(), list);
            }
        }
        let models = assemble(&sources, &lists);
        // A model goes by its list id or by the id its provider knows it by.
        let ids = |m: &ModelInfo| std::iter::once(m.id.clone()).chain(sources.iter().map(|p| m.request_id(p).to_string())).collect::<Vec<_>>();
        Server {
            wire: Wire { out: Mutex::new(out), next: AtomicU64::new(1), waiting: Default::default(), notices: AtomicBool::new(false) },
            edit_tools: Arc::new(Mutex::new(models.iter().flat_map(|m| ids(m).into_iter().map(move |id| (id, m.edit_tool))).collect())),
            model_names: Arc::new(Mutex::new(models.iter().flat_map(|m| ids(m).into_iter().map(move |id| (id, m.label()))).collect())),
            no_vision: Arc::new(Mutex::new(models.iter().filter(|m| m.vision == Some(false)).flat_map(ids).collect())),
            cfg,
            sources,
            models,
            mode,
            chats: Default::default(),
        }
    }

    /// The list entry a saved provider and model id stand for.
    fn pick_of(&self, provider: &str, model: &str) -> ModelRef {
        let key = match provider {
            "home" | "router" => model.to_string(),
            p => self.models.iter().find(|m| m.request_id(p) == model).map_or_else(|| model.to_string(), |m| m.id.clone()),
        };
        ModelRef { key, provider: provider.to_string() }
    }

    /// The id `m`'s provider knows it by.
    fn request_id(&self, m: &ModelRef) -> String {
        self.models.iter().find(|x| x.id == m.key).map_or_else(|| m.key.clone(), |x| x.request_id(&m.provider).to_string())
    }

    fn label(&self, m: &ModelRef) -> String {
        self.models.iter().find(|x| x.id == m.key).map_or_else(|| api::short_id(&m.key), |x| x.label())
    }

    fn shared(&self, picked: &ModelRef) -> Arc<Shared> {
        Arc::new(Shared {
            mode: Mutex::new(self.mode.clone()),
            model: Mutex::new(self.request_id(picked)),
            provider: Mutex::new(picked.provider.clone()),
            effort: Mutex::new(self.cfg.effort.clone()),
            cancel: Default::default(),
            edit_tools: self.edit_tools.clone(),
            model_names: self.model_names.clone(),
            no_vision: self.no_vision.clone(),
            steer: Default::default(),
        })
    }

    /// Puts the chat back on the model the client chose.
    fn apply(&self, chat: &Chat) {
        *chat.shared.model.lock().unwrap() = self.request_id(&chat.picked);
        *chat.shared.provider.lock().unwrap() = chat.picked.provider.clone();
    }

    fn modes(&self, chat: &Chat) -> Value {
        json!({
            "currentModeId": chat.shared.mode(),
            "availableModes": MODE_INFO.iter().map(|(id, name, what)| json!({"id": id, "name": name, "description": what})).collect::<Vec<_>>(),
        })
    }

    /// The chat's settings a client can change: its model ("provider/key"), mode and reasoning effort.
    fn options(&self, chat: &Chat) -> Value {
        let option = |value: String, name: String| json!({"value": value, "name": name});
        let current = format!("{}/{}", chat.picked.provider, chat.picked.key);
        let mut groups = vec![];
        let mut home: Vec<Value> = api::home_models().iter().filter(|h| home_steps(&self.cfg, &self.models, &h.id).is_some_and(|(_, steps)| !steps.is_empty())).map(|h| option(format!("home/{}", h.id), h.name.clone())).collect();
        home.extend(self.cfg.agent_routers.iter().filter(|r| !r.steps.is_empty()).map(|r| option(format!("router/{}", r.id), r.name.clone())));
        if !home.is_empty() {
            groups.push(json!({"group": "home", "name": "Home", "options": home}));
        }
        for p in &self.sources {
            let list: Vec<Value> = self.models.iter().filter(|m| m.served_by(p) && m.available != Some(false)).map(|m| option(format!("{p}/{}", m.id), m.label())).collect();
            if !list.is_empty() {
                groups.push(json!({"group": p, "name": provider_name(p), "options": list}));
            }
        }
        // The saved model may be one no list has (any more): it still runs, so it's still shown as chosen.
        if !groups.iter().flat_map(|g| g["options"].as_array().into_iter().flatten()).any(|o| o["value"] == current.as_str()) {
            groups.insert(0, json!({"group": "current", "name": "Current", "options": [option(current.clone(), self.label(&chat.picked))]}));
        }
        let mut out = vec![
            json!({"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": current, "options": groups}),
            json!({"id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": chat.shared.mode(),
                "options": MODE_INFO.iter().map(|(id, name, what)| json!({"value": id, "name": name, "description": what})).collect::<Vec<_>>()}),
        ];
        // A Home model or custom agent's effort depends on the step it lands on, so there's nothing to list.
        let (provider, model) = (chat.picked.provider.as_str(), self.request_id(&chat.picked));
        let levels = if matches!(provider, "home" | "router") { vec![] } else { crate::efforts::levels(provider, &model) };
        if !levels.is_empty() {
            let named = |v: &str| {
                let mut c = v.chars();
                c.next().map(|f| f.to_uppercase().chain(c).collect::<String>()).unwrap_or_default()
            };
            let mut list: Vec<Value> = levels.iter().map(|l| option(l.value.clone(), if l.name.is_empty() { named(&l.value) } else { l.name.clone() })).collect();
            // "none" on a model that can't turn reasoning off leaves it to the model.
            if !levels.iter().any(|l| l.value == "none") {
                list.insert(0, option("none".into(), "Default".into()));
            }
            let now = crate::efforts::effective(provider, &model, &chat.shared.effort.lock().unwrap()).unwrap_or_else(|| "none".into());
            out.push(json!({"id": "effort", "name": "Reasoning effort", "category": "thought_level", "type": "select", "currentValue": now, "options": list}));
        }
        json!(out)
    }

    fn tell_mode(&self, id: &str, chat: &Chat) {
        self.wire.update(id, json!({"sessionUpdate": "current_mode_update", "currentModeId": chat.shared.mode()}));
        self.wire.update(id, json!({"sessionUpdate": "config_option_update", "configOptions": self.options(chat)}));
    }

    /// Handles a message from the client. A prompt answers when its turn ends, so reading goes on meanwhile.
    fn receive(self: &Arc<Self>, msg: &Value) {
        let id = msg.get("id").filter(|i| !i.is_null());
        let p = msg.get("params").unwrap_or(&Value::Null);
        match (msg.get("method").and_then(Value::as_str), id) {
            (None, Some(id)) => {
                if let Some(n) = id.as_u64() {
                    self.wire.answered(n, if msg.get("error").is_some() { Value::Null } else { msg["result"].clone() });
                }
            }
            (Some("session/cancel"), None) => self.cancel(p["sessionId"].as_str().unwrap_or("")),
            (Some("session/prompt"), Some(id)) => self.prompt(id.clone(), p),
            (Some(method), Some(id)) => self.wire.write(match self.request(method, p) {
                Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                Err((code, message)) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
            }),
            _ => {}
        }
    }

    fn request(&self, method: &str, p: &Value) -> Result<Value, Fail> {
        let chat_id = p["sessionId"].as_str().unwrap_or("");
        match method {
            "initialize" => {
                self.wire.notices.store(p.pointer("/clientCapabilities/session/notices").is_some_and(|v| !v.is_null()), Ordering::Relaxed);
                Ok(json!({
                    "protocolVersion": PROTOCOL,
                    "agentCapabilities": {"loadSession": true, "promptCapabilities": {"image": true, "embeddedContext": true}, "sessionCapabilities": {"list": {}, "resume": {}}},
                    "agentInfo": {"name": "scout", "title": "Scout", "version": crate::update::VERSION},
                    "authMethods": [],
                }))
            }
            "authenticate" => Ok(json!({})),
            "session/new" => self.new_chat(p),
            "session/load" => self.open(chat_id, true),
            "session/resume" => self.open(chat_id, false),
            "session/list" => {
                let cwd = p["cwd"].as_str();
                let sessions: Vec<Value> = session::list_sessions()
                    .into_iter()
                    .filter(|s| s.app.is_none() && cwd.is_none_or(|c| session::same_dir(&s.cwd, c)))
                    .take(200)
                    .map(|s| json!({"sessionId": s.id, "cwd": s.cwd, "title": s.title, "updatedAt": iso(s.updated)}))
                    .collect();
                Ok(json!({"sessions": sessions}))
            }
            "session/set_mode" => self.set(chat_id, "mode", p["modeId"].as_str().unwrap_or("")).map(|_| json!({})),
            "session/set_config_option" => self.set(chat_id, p["configId"].as_str().unwrap_or(""), p["value"].as_str().unwrap_or("")).map(|options| json!({"configOptions": options})),
            _ => Err((-32601, format!("Method not found: {method}"))),
        }
    }

    fn started(&self, id: &str, chat: Chat) -> Value {
        let state = json!({"sessionId": id, "modes": self.modes(&chat), "configOptions": self.options(&chat)});
        self.chats.lock().unwrap().insert(id.to_string(), chat);
        state
    }

    fn new_chat(&self, p: &Value) -> Result<Value, Fail> {
        let cwd = p["cwd"].as_str().filter(|c| std::path::Path::new(c).is_absolute()).ok_or((BAD_PARAMS, "session/new needs an absolute cwd.".to_string()))?;
        if self.cfg.nothing_to_run_on() {
            return Err((AUTH_REQUIRED, "Scout has no provider to run models on yet. Open Scout and sign in to one first.".into()));
        }
        let picked = self.pick_of(&self.cfg.provider, &self.cfg.model);
        let shared = self.shared(&picked);
        let s = session::new_session(cwd, &self.request_id(&picked));
        let id = s.id.clone();
        Ok(self.started(&id, Chat { agent: Some(Agent::new(self.cfg.clone(), s, shared.clone())), shared, picked }))
    }

    /// Opens a saved chat, one from the window included. `replay` sends what was said in it so far.
    fn open(&self, id: &str, replay: bool) -> Result<Value, Fail> {
        if self.chats.lock().unwrap().get(id).is_some_and(|c| c.agent.is_none()) {
            return Err((BAD_PARAMS, format!("Chat {id} is in the middle of a turn.")));
        }
        let s = session::load_session(id).filter(|s| s.app.is_none()).ok_or((NOT_FOUND, format!("There's no chat {id}.")))?;
        // The provider it last ran on, when that's still linked here.
        let picked = match s.provider.as_deref().filter(|p| self.sources.contains(p)) {
            Some(p) => self.pick_of(p, &s.model),
            None => self.pick_of(&self.cfg.provider, &self.cfg.model),
        };
        if replay {
            self.replay(&s);
        }
        let shared = self.shared(&picked);
        Ok(self.started(id, Chat { agent: Some(Agent::new(self.cfg.clone(), s, shared.clone())), shared, picked }))
    }

    fn replay(&self, s: &Session) {
        let say = |kind: &str, text: &str| {
            if !text.trim().is_empty() {
                self.wire.update(&s.id, json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}}));
            }
        };
        let results: HashMap<&str, &str> = s.messages.iter().filter_map(|m| if let Message::Tool { tool_call_id, content } = m { Some((tool_call_id.as_str(), content.as_str())) } else { None }).collect();
        for m in &s.messages {
            match m {
                Message::User { content } => {
                    let text = content.text();
                    say("user_message_chunk", &crate::attach::split(crate::prompt::strip_notes(&text)).0);
                }
                Message::Assistant { content, tool_calls, reasoning_content, .. } => {
                    say("agent_thought_chunk", reasoning_content.as_deref().unwrap_or(""));
                    say("agent_message_chunk", content.as_deref().unwrap_or(""));
                    for c in tool_calls.iter().flatten() {
                        let (name, args) = tools::canonical(&c.function.name, serde_json::from_str(&c.function.arguments).unwrap_or_else(|_| json!({})));
                        let output: String = results.get(c.id.as_str()).map(|o| o.chars().take(4000).collect()).unwrap_or_default();
                        self.wire.update(&s.id, json!({
                            "sessionUpdate": "tool_call", "toolCallId": c.id, "title": title(&name, &tools::label(&name, &args)), "kind": kind(&name), "status": "completed",
                            "rawInput": args, "content": if output.is_empty() { vec![] } else { vec![text_block(&output)] },
                        }));
                    }
                }
                _ => {}
            }
        }
    }

    /// Changes one of a chat's settings and returns them all, as `options` lists them.
    fn set(&self, id: &str, what: &str, value: &str) -> Result<Value, Fail> {
        let mut chats = self.chats.lock().unwrap();
        let chat = chats.get_mut(id).ok_or((NOT_FOUND, format!("There's no open chat {id}.")))?;
        let refuse = || (BAD_PARAMS, format!("\"{value}\" isn't a {what} Scout has here."));
        match what {
            "mode" => {
                if !config::MODES.contains(&value) {
                    return Err(refuse());
                }
                *chat.shared.mode.lock().unwrap() = value.to_string();
                self.tell_mode(id, chat);
            }
            "model" => {
                let (provider, key) = value.split_once('/').ok_or_else(refuse)?;
                let known = match provider {
                    "home" => api::home_models().iter().any(|h| h.id == key),
                    "router" => self.cfg.agent_routers.iter().any(|r| r.id == key),
                    p => self.sources.contains(&p),
                };
                if !known {
                    return Err(refuse());
                }
                chat.picked = ModelRef { key: key.to_string(), provider: provider.to_string() };
                // A running turn finishes on the model it has; the next one starts on this.
                if chat.agent.is_some() {
                    self.apply(chat);
                }
            }
            "effort" => {
                if !crate::efforts::valid(value) {
                    return Err(refuse());
                }
                *chat.shared.effort.lock().unwrap() = value.to_string();
            }
            _ => return Err((BAD_PARAMS, format!("Scout has no setting \"{what}\"."))),
        }
        Ok(self.options(chat))
    }

    fn cancel(&self, id: &str) {
        if let Some(c) = self.chats.lock().unwrap().get(id) {
            c.shared.cancel.store(true, Ordering::Relaxed);
        }
        // Dropped after the flag is set, so a request made from now on sees it (see `Wire::ask`).
        self.wire.drop_asks(id);
    }

    /// Runs a prompt's turn on a thread of its own and answers the request when it ends.
    fn prompt(self: &Arc<Self>, id: Value, p: &Value) {
        let chat_id = p["sessionId"].as_str().unwrap_or("").to_string();
        let fail = |code: i32, message: String| self.wire.write(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}));
        let (mut agent, shared, picked) = {
            let mut chats = self.chats.lock().unwrap();
            let Some(chat) = chats.get_mut(&chat_id) else { return fail(NOT_FOUND, format!("There's no open chat {chat_id}.")) };
            let Some(agent) = chat.agent.take() else { return fail(BAD_PARAMS, format!("Chat {chat_id} is in the middle of a turn.")) };
            (agent, chat.shared.clone(), chat.picked.clone())
        };
        let (server, prompt) = (self.clone(), p["prompt"].clone());
        let spawned = std::thread::Builder::new().name("scout-agent".into()).spawn(move || {
            let outcome = server.turn(&chat_id, &mut agent, &shared, &picked, &prompt);
            if let Some(chat) = server.chats.lock().unwrap().get_mut(&chat_id) {
                chat.agent = Some(agent);
                server.apply(chat);
            }
            server.wire.write(match outcome {
                Ok(reason) => json!({"jsonrpc": "2.0", "id": id, "result": {"stopReason": reason}}),
                Err(e) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32603, "message": e}}),
            });
        });
        if let Err(e) = spawned {
            crate::logs::error("acp", format!("couldn't start a turn: {e}"));
        }
    }

    /// The models a turn on `picked` tries, in order.
    fn steps(&self, picked: &ModelRef, cfg: &Config, text: &str) -> Result<Vec<Step>, String> {
        match picked.provider.as_str() {
            "home" => {
                let (home, steps) = home_steps(cfg, &self.models, &picked.key).ok_or("That Home model isn't offered any more. Pick another model.")?;
                if steps.is_empty() {
                    return Err(format!("None of the providers {} runs on is linked here. Link one in Scout.", home.name));
                }
                Ok(steps.into_iter().map(|model| Step { model, retry: None }).collect())
            }
            "router" => {
                let router = cfg.agent_router(&picked.key).ok_or("There's no custom agent yet. Make one in Scout's model menu.")?;
                let tier = (router.use_jev && router.steps.len() > 1).then(|| api::classify_with_jev(cfg, text)).flatten();
                let steps = router.ordered_steps(tier);
                if steps.is_empty() {
                    return Err(format!("The custom agent \"{}\" has no models yet. Add some in Scout's model menu.", router.name));
                }
                Ok(steps.iter().map(|s| Step { model: s.model_ref(), retry: Some(s.retry_rate_limit) }).collect())
            }
            _ => Ok(vec![Step { model: picked.clone(), retry: None }]),
        }
    }

    /// One prompt's turn: Ok with the reason it stopped, or what went wrong.
    fn turn(self: &Arc<Self>, chat: &str, agent: &mut Agent, shared: &Arc<Shared>, picked: &ModelRef, prompt: &Value) -> Result<&'static str, String> {
        shared.cancel.store(false, Ordering::Relaxed);
        // Read again, so a provider linked in the window since this started is usable.
        let cfg = config::load_config();
        agent.cfg.take_keys(&cfg);
        let cwd = agent.session.cwd.clone();
        let (text, files, images) = prompt_parts(prompt, &cwd);
        let steps = self.steps(picked, &cfg, &text)?;
        if agent.session.messages.is_empty() && !text.trim().is_empty() {
            let (server, id, first) = (self.clone(), chat.to_string(), text.clone());
            std::thread::spawn(move || {
                if let Some(title) = crate::title::generate(&cfg, &first) {
                    session::save_generated_title(&id, &title);
                    server.wire.update(&id, json!({"sessionUpdate": "session_info_update", "title": title}));
                }
            });
        }
        let (content, read) = crate::attach::build(&cwd, &crate::prompt::command_prompt(&text), &files);
        let content = if images.is_empty() {
            content
        } else {
            let mut parts = match content {
                Content::Parts(p) => p,
                Content::Text(t) => vec![json!({"type": "text", "text": t})],
            };
            parts.extend(images);
            Content::Parts(parts)
        };
        agent.read_files.extend(read);
        agent.session.errored = false;

        let (tx, rx) = channel();
        let h = Hooks { chat: None, tx, ctx: Default::default() };
        let (finished, (done_tx, done_rx)) = (Arc::new(AtomicBool::new(false)), channel());
        {
            let (server, chat, shared, finished) = (self.clone(), chat.to_string(), shared.clone(), finished.clone());
            std::thread::spawn(move || server.relay(&chat, &shared, &cwd, rx, &finished, done_tx));
        }
        let mut input = Some(content);
        let mut result = Ok(());
        for (i, step) in steps.iter().enumerate() {
            *shared.model.lock().unwrap() = self.request_id(&step.model);
            *shared.provider.lock().unwrap() = step.model.provider.clone();
            agent.fail_fast = i + 1 < steps.len();
            agent.rate_limit_retry = step.retry;
            result = match input.take() {
                Some(c) => agent.turn(c, &h),
                None => agent.retry(&h),
            };
            let Err(e) = &result else { break };
            // Another model can't help a turn that was stopped, failed before asking one, or has no connection.
            if e.aborted || shared.cancel.load(Ordering::Relaxed) || agent.before_model || api::is_offline(&e.message) || i + 1 == steps.len() {
                break;
            }
            let short: String = e.message.chars().take(200).collect();
            h.send(Ev::Notice(format!("{} failed: {short} Trying {}.", self.label(&step.model), self.label(&steps[i + 1].model))));
        }
        finished.store(true, Ordering::Relaxed);
        let partial = done_rx.recv().unwrap_or_default();
        let cancelled = shared.cancel.load(Ordering::Relaxed);
        if cancelled {
            agent.keep_partial(&partial);
        }
        let failed = result.is_err() && !cancelled;
        if failed != agent.session.errored {
            agent.session.errored = failed;
            session::save_session(&mut agent.session);
        }
        match result {
            _ if cancelled => Ok("cancelled"),
            Ok(()) => Ok("end_turn"),
            Err(e) => Err(agent.failed(e)),
        }
    }

    /// Passes a turn's events on to the client and answers what the agent asks. Once the turn is `finished` and
    /// everything it sent has gone out, `done` gets the answer that was being written, for a turn that was stopped.
    /// It then stays for what comes late, such as a CLI's own title for the chat.
    fn relay(&self, chat: &str, shared: &Shared, cwd: &str, rx: Receiver<Ev>, finished: &AtomicBool, done: Sender<String>) {
        let say = |kind: &str, text: &str| self.wire.update(chat, json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}}));
        let (mut last, mut partial, mut mode, mut told) = (String::new(), String::new(), shared.mode(), false);
        let mut calls = HashSet::new();
        loop {
            let ev = match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(ev) => ev,
                Err(RecvTimeoutError::Timeout) => {
                    if finished.load(Ordering::Relaxed) && !told {
                        told = true;
                        let _ = done.send(partial.clone());
                    }
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            };
            match ev {
                Ev::RequestStart | Ev::AssistantDone => partial.clear(),
                Ev::Text(t) => {
                    say("agent_message_chunk", &t);
                    partial.push_str(&t);
                }
                Ev::Reasoning(t) => say("agent_thought_chunk", &t),
                Ev::ToolCall { id, name, label } => {
                    // A CLI provider names a call again as it learns more about it.
                    let update = if calls.insert(id.clone()) { "tool_call" } else { "tool_call_update" };
                    self.wire.update(chat, json!({"sessionUpdate": update, "toolCallId": id, "title": title(&name, &label), "kind": kind(&name), "status": "in_progress"}));
                    last = id;
                }
                Ev::ToolProgress { id, text } => self.wire.update(chat, json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "content": [text_block(&text)]})),
                Ev::ToolResult { id, result } => {
                    self.wire.update(chat, json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": if result.is_error { "failed" } else { "completed" }, "content": shown(&result, cwd)}));
                }
                Ev::Todos(todos) => {
                    let entries: Vec<Value> = todos.iter().map(|t| json!({"content": t.content, "priority": "medium", "status": t.status})).collect();
                    self.wire.update(chat, json!({"sessionUpdate": "plan", "entries": entries}));
                }
                Ev::Notice(n) => {
                    if self.wire.notices.load(Ordering::Relaxed) {
                        self.wire.update(chat, json!({"sessionUpdate": "notice", "severity": "info", "title": n}));
                    } else {
                        say("agent_message_chunk", &format!("\n\n_{n}_\n\n"));
                    }
                }
                Ev::Retrying { message, wait, attempt, max } if self.wire.notices.load(Ordering::Relaxed) => {
                    self.wire.update(chat, json!({"sessionUpdate": "notice", "severity": "warning", "title": format!("{message} · retrying in {wait}s ({attempt}/{max})")}));
                }
                Ev::ChatTitle { session_id, title, .. } => {
                    session::save_generated_title(&session_id, &title);
                    self.wire.update(chat, json!({"sessionUpdate": "session_info_update", "title": title}));
                }
                Ev::AskPermission(req, reply) => {
                    let _ = reply.send(self.ask_permission(chat, &last, &req, cwd, &shared.cancel));
                }
                Ev::AskPlan(plan, reply) => {
                    let call = json!({"toolCallId": last, "title": "Scout's plan", "kind": "think", "status": "pending", "content": [text_block(&plan)]});
                    let options = vec![json!({"optionId": "approve", "name": "Approve", "kind": "allow_once"}), json!({"optionId": "revise", "name": "Keep planning", "kind": "reject_once"})];
                    let _ = reply.send(match self.choice(chat, call, options, &shared.cancel).as_deref() {
                        Some("approve") => PlanAnswer::Approve(config::DEFAULT_MODE.into()),
                        _ => PlanAnswer::Revise(String::new()),
                    });
                }
                Ev::AskQuestions(questions, reply) => {
                    let _ = reply.send(self.ask_questions(chat, &last, &questions, &shared.cancel));
                }
                _ => {}
            }
            // An "always" answer or an approved plan changes the mode from inside the turn.
            let now = shared.mode();
            if now != mode {
                mode = now;
                if let Some(c) = self.chats.lock().unwrap().get(chat) {
                    self.tell_mode(chat, c);
                }
            }
        }
        if !told {
            let _ = done.send(partial);
        }
    }

    /// The option the client's user picked, or None when they closed the question or the turn was cancelled.
    fn choice(&self, chat: &str, call: Value, options: Vec<Value>, cancel: &AtomicBool) -> Option<String> {
        let r = self.wire.ask(chat, "session/request_permission", json!({"sessionId": chat, "toolCall": call, "options": options}), cancel)?;
        if r.pointer("/outcome/outcome").and_then(Value::as_str) != Some("selected") {
            return None;
        }
        r.pointer("/outcome/optionId").and_then(Value::as_str).map(String::from)
    }

    fn ask_permission(&self, chat: &str, call: &str, req: &PermissionRequest, cwd: &str, cancel: &AtomicBool) -> PermissionAnswer {
        let mut content = req.preview.as_ref().map(|d| blocks(d, cwd)).unwrap_or_default();
        if let Some(r) = &req.reason {
            content.push(text_block(r));
        }
        // What "always" does (see `Agent::permit`): accept edits from now on, or allow the command's prefix here.
        let always = match (tools::permission(&req.tool), &req.prefix) {
            (Permission::Edit, _) => Some("Always allow edits".to_string()),
            (_, Some(p)) => Some(format!("Always allow {p}")),
            _ => None,
        };
        let mut options = vec![json!({"optionId": "allow", "name": "Allow", "kind": "allow_once"})];
        options.extend(always.map(|name| json!({"optionId": "always", "name": name, "kind": "allow_always"})));
        options.push(json!({"optionId": "deny", "name": "Deny", "kind": "reject_once"}));
        let call = json!({"toolCallId": call, "title": title(&req.tool, &req.label), "kind": kind(&req.tool), "status": "pending", "content": content});
        match self.choice(chat, call, options, cancel).as_deref() {
            Some("allow") => PermissionAnswer::Allow,
            Some("always") => PermissionAnswer::Always,
            _ => PermissionAnswer::Deny(String::new()),
        }
    }

    /// ACP has no question form every client shows, so each question goes as a permission request whose options are
    /// its answers. A question that takes several answers can't be asked that way, and is skipped.
    fn ask_questions(&self, chat: &str, call: &str, questions: &[Question], cancel: &AtomicBool) -> QuestionAnswer {
        if questions.iter().any(|q| q.multi_select || q.options.is_empty()) {
            return QuestionAnswer::Skipped;
        }
        let mut answers = vec![];
        for q in questions {
            let mut options: Vec<Value> = q.options.iter().enumerate().map(|(i, o)| json!({"optionId": i.to_string(), "name": o.label, "kind": "allow_once"})).collect();
            options.push(json!({"optionId": "skip", "name": "Skip", "kind": "reject_once"}));
            let about: Vec<String> = q.options.iter().filter(|o| !o.description.is_empty()).map(|o| format!("{}: {}", o.label, o.description)).collect();
            let call = json!({"toolCallId": call, "title": q.question, "kind": "think", "status": "pending", "content": if about.is_empty() { vec![] } else { vec![text_block(&about.join("\n"))] }});
            let picked = self.choice(chat, call, options, cancel).and_then(|c| c.parse::<usize>().ok()).and_then(|i| q.options.get(i));
            match picked {
                Some(o) => answers.push(o.label.clone()),
                None => return QuestionAnswer::Skipped,
            }
        }
        QuestionAnswer::Answered(answers)
    }
}

/// `Scout.exe acp [--mode <mode>]`: serves the Agent Client Protocol over stdin and stdout until the app that started
/// it closes them. Chats start in the mode saved in Scout unless --mode says otherwise.
pub fn serve_stdio(args: &[String]) {
    let flag = |f: &str| args.iter().position(|a| a == f).and_then(|i| args.get(i + 1)).cloned();
    let cfg = config::load_config();
    let mode = flag("--mode").filter(|m| config::MODES.contains(&m.as_str())).unwrap_or_else(|| cfg.mode.clone());
    let server = Arc::new(Server::new(cfg, mode, Box::new(std::io::stdout())));
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(msg) => server.receive(&msg),
            Err(_) => server.wire.write(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "Parse error"}})),
        }
    }
    // The client is gone: nothing it started should outlive it.
    let open: Vec<String> = server.chats.lock().unwrap().keys().cloned().collect();
    for id in open {
        server.cancel(&id);
    }
    tools::kill_background_shells();
    crate::local::stop();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the server wrote, a message a line.
    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);

    impl Write for Sink {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Sink {
        fn take(&self) -> Vec<Value> {
            String::from_utf8(std::mem::take(&mut *self.0.lock().unwrap())).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
        }
    }

    fn server() -> (Arc<Server>, Sink) {
        let sink = Sink::default();
        let mut cfg = config::load_config();
        // Any provider, so a chat can be opened on a PC that has none linked.
        cfg.kilo_enabled = true;
        (Arc::new(Server::new(cfg, "acceptEdits".into(), Box::new(sink.clone()))), sink)
    }

    fn cwd() -> String {
        std::env::temp_dir().to_string_lossy().into_owned()
    }

    #[test]
    fn a_new_chat_lists_its_modes_and_models_and_takes_changes() {
        let (server, sink) = server();
        let hello = server.request("initialize", &json!({"protocolVersion": 1})).unwrap();
        assert_eq!(hello["protocolVersion"], 1);
        assert_eq!(hello["agentCapabilities"]["loadSession"], true);
        assert!(server.request("session/new", &json!({"cwd": "relative", "mcpServers": []})).is_err());

        let made = server.request("session/new", &json!({"cwd": cwd(), "mcpServers": []})).unwrap();
        let id = made["sessionId"].as_str().unwrap().to_string();
        assert_eq!(made["modes"]["currentModeId"], "acceptEdits");
        let model = made["configOptions"].as_array().unwrap().iter().find(|o| o["id"] == "model").unwrap();
        let values: Vec<&Value> = model["options"].as_array().unwrap().iter().flat_map(|g| g["options"].as_array().unwrap()).map(|o| &o["value"]).collect();
        assert!(values.contains(&&model["currentValue"]), "the chosen model is one of the options");

        sink.take();
        server.request("session/set_mode", &json!({"sessionId": id, "modeId": "plan"})).unwrap();
        assert_eq!(server.chats.lock().unwrap()[&id].shared.mode(), "plan");
        let told = sink.take();
        assert!(told.iter().any(|m| m["params"]["update"]["sessionUpdate"] == "current_mode_update" && m["params"]["update"]["currentModeId"] == "plan"), "{told:?}");
        assert!(server.request("session/set_mode", &json!({"sessionId": id, "modeId": "nope"})).is_err());

        let set = server.request("session/set_config_option", &json!({"sessionId": id, "configId": "model", "value": "kilo/some-model"})).unwrap();
        assert_eq!(set["configOptions"][0]["currentValue"], "kilo/some-model");
        assert_eq!(*server.chats.lock().unwrap()[&id].shared.provider.lock().unwrap(), "kilo");
        assert!(server.request("session/set_config_option", &json!({"sessionId": id, "configId": "model", "value": "nowhere/x"})).is_err());
    }

    #[test]
    fn a_prompt_becomes_text_files_and_images() {
        let dir = std::env::temp_dir().join(format!("scout-acp-{}", session::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let uri = url::Url::from_file_path(dir.join("a.rs")).unwrap().to_string();
        let (text, files, images) = prompt_parts(
            &json!([
                {"type": "text", "text": "look at "},
                {"type": "resource_link", "uri": uri, "name": "a.rs"},
                {"type": "text", "text": " and "},
                {"type": "resource", "resource": {"uri": "untitled:1", "text": "let x = 1;"}},
                {"type": "image", "mimeType": "image/png", "data": "AAAA"},
            ]),
            &cwd,
        );
        assert_eq!(files, vec!["a.rs".to_string()]);
        assert_eq!(text, "look at a.rs and untitled:1\n\n<file path=\"untitled:1\">\nlet x = 1;\n</file>");
        assert_eq!(crate::attach::split(&text), ("look at a.rs and untitled:1".to_string(), vec!["untitled:1".to_string()]));
        assert_eq!(images[0]["image_url"]["url"], "data:image/png;base64,AAAA");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_edit_is_shown_as_the_files_two_versions() {
        let lines = crate::diff::diff_lines("one\ntwo\nthree", "one\n2\nthree");
        let shown = blocks(&Display::Diff { path: "a.txt".into(), lines: lines.clone(), created: false }, &cwd());
        assert_eq!(shown[0]["type"], "diff");
        assert_eq!(shown[0]["oldText"], "one\ntwo\nthree");
        assert_eq!(shown[0]["newText"], "one\n2\nthree");
        assert!(std::path::Path::new(shown[0]["path"].as_str().unwrap()).is_absolute());
        let made = blocks(&Display::Diff { path: "a.txt".into(), lines, created: true }, &cwd());
        assert!(made[0]["oldText"].is_null());
    }

    #[test]
    fn a_permission_is_asked_of_the_client_and_a_cancel_refuses_it() {
        let (server, sink) = server();
        let req = || PermissionRequest { tool: "bash".into(), label: "npm test".into(), preview: None, prefix: Some("npm test".into()), reason: None };
        let cancel = Arc::new(AtomicBool::new(false));

        let (asking, flag) = (server.clone(), cancel.clone());
        let asked = std::thread::spawn(move || asking.ask_permission("c1", "t1", &req(), &cwd(), &flag));
        let sent = loop {
            if let Some(m) = sink.take().into_iter().find(|m| m["method"] == "session/request_permission") {
                break m;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(sent["params"]["toolCall"]["toolCallId"], "t1");
        let names: Vec<&str> = sent["params"]["options"].as_array().unwrap().iter().filter_map(|o| o["name"].as_str()).collect();
        assert_eq!(names, ["Allow", "Always allow npm test", "Deny"]);
        server.receive(&json!({"jsonrpc": "2.0", "id": sent["id"], "result": {"outcome": {"outcome": "selected", "optionId": "always"}}}));
        assert!(matches!(asked.join().unwrap(), PermissionAnswer::Always));

        let (asking, flag) = (server.clone(), cancel.clone());
        let asked = std::thread::spawn(move || asking.ask_permission("c1", "t2", &req(), &cwd(), &flag));
        while server.wire.waiting.lock().unwrap().is_empty() {
            std::thread::sleep(Duration::from_millis(5));
        }
        cancel.store(true, Ordering::Relaxed);
        server.cancel("c1");
        assert!(matches!(asked.join().unwrap(), PermissionAnswer::Deny(_)));
        assert!(matches!(server.ask_permission("c1", "t3", &req(), &cwd(), &cancel), PermissionAnswer::Deny(_)), "nothing is asked once the turn is cancelled");
    }
}
