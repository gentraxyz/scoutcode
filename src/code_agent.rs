//! The Code agent: the built-in agent at the top of the Agents list that starts and keeps track of Code Agents (the
//! app's coding chats) for the user.
//!
//! Its loop runs here in the app, on its own thread, so it can start, message, read and stop the Code Agents directly.
//! Its model calls go to the ScoutCode site (`code_turn` on /api/account/agents), which answers with the admin-set
//! Agent model, billed like every Agent. The model picker in its message box is for the Code Agents it starts, not for
//! it. Its chat is kept on this PC, in `code_agent.json` next to the sessions.
//!
//! Tool calls are run by the core (core.rs, `code_tool`), which owns the chats: the thread sends each one as a
//! `CodeEv::Tool` and waits for the answer.

use crate::agent::{Ev, Hooks};
use crate::config::{Config, home};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::Arc;
use std::time::Duration;

/// Model steps in one turn before it stops and says so.
const MAX_STEPS: usize = 52;
/// Model messages kept for the next turn: older ones are dropped, from a user message on.
const KEEP_HISTORY: usize = 120;
/// Chat messages kept on screen and on disk.
const KEEP_MSGS: usize = 600;
/// Longest one of its model steps may take on the site.
const REQUEST_SECS: u64 = 300;

/// Folder, model and prompt shown before a Code Agent starts. `state` is "pending", "approved" or "cancelled".
#[derive(Serialize, Deserialize, Clone)]
pub struct Launch {
    pub folder: String,
    pub key: String,
    pub provider: String,
    pub label: String,
    pub prompt: String,
    pub state: String,
}

/// One message in the Code agent's chat, as the window shows it.
#[derive(Serialize, Deserialize, Clone)]
pub struct Msg {
    pub id: u64,
    /// "user", "agent", "started" (a Code Agent it started: the widget), "confirm" (a widget waiting for Approve, from
    /// before the Code agent started them straight away: old chats can still have them), "notice" or "error".
    pub role: String,
    pub text: String,
    /// For "started" and an approved "confirm": the Code Agent's chat id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    pub at: u64,
    /// For "confirm": the folder, model and prompt the user can still edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<Launch>,
}

/// The first line, cut to `n` characters.
fn clip_line(s: &str, n: usize) -> String {
    let s = s.lines().next().unwrap_or("").trim();
    if s.chars().count() <= n {
        return s.to_string();
    }
    format!("{}…", s.chars().take(n).collect::<String>())
}

/// Applies an approve or cancel to a confirmation message. Cancel never records a chat.
pub fn settle(msg: &mut Msg, approve: bool, next: Launch, chat: Option<String>, started: &mut Vec<String>) -> Result<(), String> {
    match msg.launch.as_ref().map(|l| l.state.as_str()) {
        Some("pending") => {}
        Some(_) => return Err("Already answered.".into()),
        None => return Err("That message isn't a confirmation.".into()),
    }
    if !approve {
        if let Some(cur) = msg.launch.as_mut() {
            cur.state = "cancelled".into();
        }
        return Ok(());
    }
    let mut next = next;
    next.state = "approved".into();
    msg.text = clip_line(&next.prompt, 90);
    msg.chat = chat.clone();
    msg.launch = Some(next);
    if let Some(c) = chat {
        if !started.iter().any(|x| x == &c) {
            started.push(c);
        }
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    #[serde(default)]
    msgs: Vec<Msg>,
    #[serde(default)]
    history: Vec<Value>,
    #[serde(default)]
    started: Vec<String>,
    #[serde(default)]
    next_id: u64,
    /// The intro and the chats already there were shown once.
    #[serde(default)]
    welcomed: bool,
}

/// What the Code agent's thread tells the core.
pub enum CodeEv {
    /// Something it said, to show now.
    Said(String),
    /// What it's doing, in a few words.
    Status(String),
    /// A tool call for the core to run, and where to send what it returned.
    Tool { name: String, args: Value, reply: Sender<String> },
    /// The turn is over: the model messages it added, and why it stopped early if it did.
    Done(Vec<Value>, Result<(), String>),
}

pub struct CodeAgent {
    s: Saved,
    pub busy: bool,
    pub status: String,
    cancel: Option<Arc<AtomicBool>>,
    /// Code Agents that finished while a turn ran: the next turn hears about them.
    events: Vec<String>,
}

fn file() -> PathBuf {
    home().join("code_agent.json")
}

fn now_ms() -> u64 {
    crate::session::now_ms()
}

impl CodeAgent {
    pub fn load() -> Self {
        let s = std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str::<Saved>(&t).ok()).unwrap_or_default();
        CodeAgent { s, busy: false, status: String::new(), cancel: None, events: vec![] }
    }

    fn save(&self) {
        if let Ok(t) = serde_json::to_string(&self.s) {
            let _ = std::fs::write(file(), t);
        }
    }

    fn push(&mut self, role: &str, text: String, chat: Option<String>) {
        self.s.next_id += 1;
        self.s.msgs.push(Msg { id: self.s.next_id, role: role.into(), text, chat, at: now_ms(), launch: None });
        self.trim_msgs();
    }

    fn trim_msgs(&mut self) {
        if self.s.msgs.len() > KEEP_MSGS {
            let cut = self.s.msgs.len() - KEEP_MSGS;
            self.s.msgs.drain(..cut);
        }
    }

    /// A Code Agent it started (no confirmation: the Code agent starts them straight away): the card in its chat.
    pub fn record_started(&mut self, chat: String, mut launch: Launch) {
        launch.state = "approved".into();
        self.s.next_id += 1;
        let text = clip_line(&launch.prompt, 90);
        self.s.msgs.push(Msg { id: self.s.next_id, role: "started".into(), text, chat: Some(chat.clone()), at: now_ms(), launch: Some(launch) });
        if !self.s.started.iter().any(|x| *x == chat) {
            self.s.started.push(chat);
        }
        self.trim_msgs();
        self.save();
    }

    pub fn launch_of(&self, id: u64) -> Option<Launch> {
        self.s.msgs.iter().find(|m| m.id == id).and_then(|m| m.launch.clone())
    }

    /// Records the user's decision. Approve stores the edited folder, model and prompt, and the chat that started.
    pub fn decide(&mut self, id: u64, approve: bool, next: Launch, chat: Option<String>) -> Result<(), String> {
        let Some(msg) = self.s.msgs.iter_mut().find(|m| m.id == id) else {
            return Err("That confirmation is gone.".into());
        };
        settle(msg, approve, next, chat, &mut self.s.started)?;
        self.save();
        Ok(())
    }

    /// The first time it's opened: what it does, and that the chats already here are its Code Agents now (the
    /// migration: every existing chat shows on the right, nothing is moved on disk).
    pub fn welcome(&mut self, existing: usize) {
        if self.s.welcomed {
            return;
        }
        self.s.welcomed = true;
        let mut text = "Hi! I'm your Code agent. Tell me what you want built or fixed, and I'll start a Code Agent for it \
                        in your folder, with the model and mode set in the message box. You'll see it on the right: \
                        press it to watch it work or talk to it directly."
            .to_string();
        if existing > 0 {
            text.push_str(&format!(
                "\n\nYour {} chat{} from before {} here too, on the right, as Code Agents.",
                existing,
                if existing == 1 { "" } else { "s" },
                if existing == 1 { "is" } else { "are" }
            ));
        }
        self.push("agent", text, None);
        self.save();
    }

    pub fn started(&self) -> &[String] {
        &self.s.started
    }

    pub fn view(&self) -> Value {
        json!({ "messages": self.s.msgs, "busy": self.busy, "status": self.status, "started": self.s.started })
    }

    pub fn clear(&mut self) {
        self.stop();
        self.s.msgs.clear();
        self.s.history.clear();
        self.events.clear();
        self.save();
    }

    pub fn stop(&mut self) {
        if let Some(c) = &self.cancel {
            c.store(true, Ordering::SeqCst);
        }
    }

    /// The user sent a message. False when there's nothing to send.
    pub fn send(&mut self, text: String, system: String, cfg: &Config, hooks: &Hooks) -> bool {
        let text = text.trim().to_string();
        if text.is_empty() {
            return false;
        }
        self.push("user", text.clone(), None);
        self.save();
        if self.busy {
            // It hears it once the turn that's running is over (see `done`).
            self.events.push(text);
            return true;
        }
        self.s.history.push(json!({ "role": "user", "content": text }));
        self.run(system, cfg, hooks);
        true
    }

    /// A Code Agent it started finished its turn: it tells the user how it went.
    pub fn chat_finished(&mut self, summary: String, system: String, cfg: &Config, hooks: &Hooks) {
        let summary = format!("[Event] {summary}");
        if self.busy {
            self.events.push(summary);
            return;
        }
        self.s.history.push(json!({ "role": "user", "content": summary }));
        self.run(system, cfg, hooks);
    }

    fn run(&mut self, system: String, cfg: &Config, hooks: &Hooks) {
        trim_history(&mut self.s.history);
        let cancel = Arc::new(AtomicBool::new(false));
        self.cancel = Some(cancel.clone());
        self.busy = true;
        self.status = "Thinking…".into();
        let history = self.s.history.clone();
        let cfg = cfg.clone();
        let hooks = hooks.clone();
        std::thread::spawn(move || {
            let mut added = vec![];
            // Done always goes out, so the Code agent never stays "Thinking…" with nothing behind it.
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| turn(&cfg, &system, &history, &mut added, &hooks, &cancel)))
                .unwrap_or_else(|_| Err("Something went wrong and the turn was ended. Send a message to carry on.".into()));
            hooks.send(Ev::CodeAgent(CodeEv::Done(added, r)));
        });
    }

    /// Something it did to the Code Agents (marked done, renamed), as a quiet line in its chat.
    pub fn notice(&mut self, text: String) {
        self.push("notice", text, None);
        self.save();
    }

    pub fn said(&mut self, text: String) {
        self.push("agent", text, None);
        self.save();
    }

    pub fn done(&mut self, added: Vec<Value>, r: Result<(), String>) -> Option<Vec<String>> {
        // A turn the model never answered leaves no question behind: otherwise the next turn answers it instead.
        if r.is_err() && added.is_empty() {
            while self.s.history.last().is_some_and(|m| m["role"] == "user") {
                self.s.history.pop();
            }
        }
        self.s.history.extend(added);
        self.busy = false;
        self.cancel = None;
        self.status.clear();
        if let Err(e) = r {
            if e != "Stopped." {
                self.push("error", e, None);
            }
        }
        self.save();
        // Anything that came in after its last step starts the next turn.
        let left = std::mem::take(&mut self.events);
        (!left.is_empty()).then_some(left)
    }

    pub fn resume_with(&mut self, events: Vec<String>, system: String, cfg: &Config, hooks: &Hooks) {
        self.s.history.push(json!({ "role": "user", "content": events.join("\n\n") }));
        self.run(system, cfg, hooks);
    }
}

/// Keeps the last messages, starting from a user message so no tool result is left without its call.
fn trim_history(h: &mut Vec<Value>) {
    if h.len() <= KEEP_HISTORY {
        return;
    }
    let mut cut = h.len() - KEEP_HISTORY;
    while cut < h.len() && h[cut]["role"] != "user" {
        cut += 1;
    }
    h.drain(..cut);
}

fn tool(name: &str, description: &str, props: Value, required: &[&str]) -> Value {
    json!({ "type": "function", "function": { "name": name, "description": description, "parameters": { "type": "object", "properties": props, "required": required } } })
}

pub fn tools() -> Vec<Value> {
    let id = json!({ "type": "string", "description": "The Code Agent's id, from start_code_agent or list_code_agents." });
    vec![
        tool(
            "start_code_agent",
            "Starts a new Code Agent right away, in the user's folder with their model and mode, and returns its id. Give the whole task, with everything it needs to know, as if briefing a developer who hasn't seen this chat. You'll get an [Event] when it finishes.",
            json!({ "task": { "type": "string", "description": "The full task for the Code Agent: its first message." } }),
            &["task"],
        ),
        tool(
            "list_code_agents",
            "Lists the user's open Code Agents, newest first, with their ids, folders and state (working, waiting for the user to answer it, idle, or done).",
            json!({
                "limit": { "type": "integer", "description": "How many. Default 15." },
                "include_done": { "type": "boolean", "description": "Also list the ones marked done. Default false." }
            }),
            &[],
        ),
        tool("read_code_agent", "What a Code Agent is doing or did: its state, the last thing it was asked and its latest messages.", json!({ "id": id }), &["id"]),
        tool(
            "message_code_agent",
            "Sends a Code Agent a message: a follow-up, a correction or an answer to its question. It's queued if the agent is working.",
            json!({ "id": id, "message": { "type": "string" } }),
            &["id", "message"],
        ),
        tool("stop_code_agent", "Stops a Code Agent that's working.", json!({ "id": id }), &["id"]),
        tool(
            "mark_code_agent_done",
            "Marks Code Agents done (moves them to the Done list in the Code Agents panel), or back to open with done=false. \
             Only idle ones can be marked done: stop a working one first. Any new message to one brings it back on its own.",
            json!({
                "id": id,
                "ids": { "type": "array", "items": { "type": "string" }, "description": "Several Code Agent ids at once." },
                "done": { "type": "boolean", "description": "False moves them back to open. Default true." }
            }),
            &[],
        ),
        tool(
            "rename_code_agent",
            "Gives a Code Agent a short, clear title, as shown in the Code Agents panel.",
            json!({ "id": id, "title": { "type": "string", "description": "A few words, at most 80 characters." } }),
            &["id", "title"],
        ),
    ]
}

pub fn system_prompt(folder: &str, model: &str, mode: &str) -> String {
    format!(
        "You are the Code agent in the Scout desktop app. You don't do the work yourself and you can't see the files: \
         Code Agents do. They are coding agents that work in the user's folder on this computer, read and change its \
         files and run commands. Your job is to hand each request to one and report back.\n\n\
         - Folder: {folder}\n\
         - Model the Code Agents use: {model}\n\
         - Their permission mode: {mode}\n\
         Every Code Agent you start uses these. The user sets them in the message box; you can't change them.\n\
         The user is always asking about the current project, the folder above: read every request as being about it, \
         even when it doesn't say so. Don't ask which project they mean.\n\n\
         How to work:\n\
         - Act, don't explain. For almost every message (a task, a bug, a question about the project or its code, \
         pasted instructions, an error or log), call start_code_agent with a complete brief: the user's words, plus \
         anything from this chat it needs. It starts right away. \"This app\", \
         \"the project\" and \"the code\" mean what's in the folder, which only a Code Agent can look at: never \
         answer about it from your own guesses.\n\
         - Don't describe Scout, yourself, or the folder, model and mode settings unless the user asks about Scout itself.\n\
         - Answer directly only for small talk or questions about what you just reported.\n\
         - Ask a short question first only when a Code Agent truly can't start without the answer.\n\
         - To follow up on, correct or continue the work of a Code Agent you started, use message_code_agent instead \
         of starting a new one.\n\
         - After starting or messaging one, say so in one line and stop. You'll get an [Event] message when it \
         finishes: then tell the user what it did or found, in a few lines (read_code_agent if you need more).\n\
         - Big work that splits cleanly into parts that don't touch the same files can go to several Code Agents.\n\
         - You manage the Code Agents panel. When one you started has finished its task and you've reported it (it \
         isn't asking anything and nothing is left to do), mark it done with mark_code_agent_done. If the user asks \
         you to tidy up, clean up or close agents, list them and mark the finished ones done. Rename one with \
         rename_code_agent when its title doesn't say what it's doing. Stop one with stop_code_agent when asked, or \
         when it's clearly going the wrong way.\n\
         - [Event] messages come from the app, not the user."
    )
}

/// One model step on the site. A stop ends the wait at once (the request used to hold the Code agent "Thinking…" for up
/// to five minutes after Stop), and a request that failed on the way (the network, a timeout) is tried again twice.
fn model_call(cfg: &Config, body: Value, cancel: &Arc<AtomicBool>) -> Result<Value, String> {
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            for _ in 0..(attempt * 20) {
                if cancel.load(Ordering::SeqCst) {
                    return Err("Stopped.".into());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        let (cfg, body) = (cfg.clone(), body.clone());
        let r = crate::api::abortable(cancel, move || {
            crate::site::site_request(&cfg, "POST", "/api/account/agents", Some(body), REQUEST_SECS, "Sign in to your ScoutCode account to use the Code agent.")
        })
        .map_err(|e| if e.aborted { "Stopped.".to_string() } else { e.message })?;
        match r {
            Ok(v) => return Ok(v),
            Err(e) if transient(&e) => last = e,
            Err(e) => return Err(e),
        }
    }
    Err(last)
}

/// Errors worth one more try: the request didn't get through or timed out, rather than the site refusing it.
fn transient(e: &str) -> bool {
    let e = e.to_lowercase();
    ["timed out", "timeout", "connection", "network", "reset", "502", "503", "504", "unexpected"].iter().any(|w| e.contains(w))
}

fn turn(cfg: &Config, system: &str, history: &[Value], added: &mut Vec<Value>, hooks: &Hooks, cancel: &Arc<AtomicBool>) -> Result<(), String> {
    let tools = tools();
    for _ in 0..MAX_STEPS {
        if cancel.load(Ordering::SeqCst) {
            return Err("Stopped.".into());
        }
        hooks.send(Ev::CodeAgent(CodeEv::Status("Thinking…".into())));
        let mut messages = vec![json!({ "role": "system", "content": system })];
        messages.extend(history.iter().cloned());
        messages.extend(added.iter().cloned());
        let body = json!({ "action": "code_turn", "messages": messages, "tools": tools });
        let r = model_call(cfg, body, cancel)?;
        if cancel.load(Ordering::SeqCst) {
            return Err("Stopped.".into());
        }
        let mut msg = r["message"].clone();
        if !msg.is_object() {
            return Err("The model didn't answer. Try again.".into());
        }
        msg["role"] = json!("assistant");
        let text = msg["content"].as_str().unwrap_or("").trim().to_string();
        if msg["content"].is_null() {
            msg["content"] = json!("");
        }
        let calls = msg["tool_calls"].as_array().cloned().unwrap_or_default();
        added.push(msg);
        if !text.is_empty() {
            hooks.send(Ev::CodeAgent(CodeEv::Said(text)));
        }
        if calls.is_empty() {
            return Ok(());
        }
        for c in calls {
            let id = c["id"].as_str().unwrap_or("").to_string();
            let name = c["function"]["name"].as_str().unwrap_or("").to_string();
            let args = c["function"]["arguments"].as_str().and_then(|a| serde_json::from_str::<Value>(a).ok()).unwrap_or_else(|| c["function"]["arguments"].clone());
            let out = if cancel.load(Ordering::SeqCst) {
                "Stopped by the user.".to_string()
            } else {
                let (tx, rx) = channel();
                hooks.send(Ev::CodeAgent(CodeEv::Tool { name, args, reply: tx }));
                rx.recv_timeout(Duration::from_secs(60)).unwrap_or_else(|_| "The app didn't answer.".into())
            };
            added.push(json!({ "role": "tool", "tool_call_id": id, "content": out }));
        }
    }
    Err(format!("I stopped after {MAX_STEPS} steps. Send me a message to carry on."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trimmed_history_starts_at_a_user_message() {
        let mut h: Vec<Value> = (0..200).map(|i| json!({ "role": if i % 3 == 0 { "user" } else { "tool" }, "content": i.to_string() })).collect();
        trim_history(&mut h);
        assert!(h.len() <= KEEP_HISTORY);
        assert_eq!(h[0]["role"], "user");
    }

    #[test]
    fn it_can_mark_code_agents_done_and_rename_them() {
        let names: Vec<String> = tools().iter().map(|t| t["function"]["name"].as_str().unwrap().to_string()).collect();
        assert!(names.iter().any(|n| n == "mark_code_agent_done"));
        assert!(names.iter().any(|n| n == "rename_code_agent"));
        assert!(system_prompt("C:/p", "m", "auto").contains("mark_code_agent_done"));
    }

    #[test]
    fn every_tool_has_a_name_and_parameters() {
        for t in tools() {
            assert!(t["function"]["name"].is_string());
            assert_eq!(t["function"]["parameters"]["type"], "object");
        }
    }

    fn pending(prompt: &str) -> Msg {
        Msg {
            id: 1,
            role: "confirm".into(),
            text: prompt.into(),
            chat: None,
            at: 0,
            launch: Some(Launch { folder: "C:/proj".into(), key: "m".into(), provider: "scoutcode".into(), label: "M".into(), prompt: prompt.into(), state: "pending".into() }),
        }
    }

    #[test]
    fn cancel_starts_nothing() {
        let mut msg = pending("fix the bug");
        let mut started = vec![];
        let same = msg.launch.clone().unwrap();
        settle(&mut msg, false, same, None, &mut started).unwrap();
        assert_eq!(msg.launch.as_ref().unwrap().state, "cancelled");
        assert!(msg.chat.is_none());
        assert!(started.is_empty());
        let again = msg.launch.clone().unwrap();
        assert!(settle(&mut msg, true, again, Some("chat-1".into()), &mut started).is_err());
        assert!(started.is_empty());
    }

    #[test]
    fn approve_records_the_edits_and_the_chat() {
        let mut msg = pending("fix the bug");
        let mut started = vec![];
        let mut next = msg.launch.clone().unwrap();
        next.folder = "D:/other".into();
        next.prompt = "fix the login bug".into();
        next.label = "Other".into();
        settle(&mut msg, true, next, Some("chat-1".into()), &mut started).unwrap();
        let launch = msg.launch.clone().unwrap();
        assert_eq!(launch.state, "approved");
        assert_eq!(launch.folder, "D:/other");
        assert_eq!(launch.prompt, "fix the login bug");
        assert_eq!(msg.chat.as_deref(), Some("chat-1"));
        assert_eq!(msg.text, "fix the login bug");
        assert_eq!(started, vec!["chat-1".to_string()]);
        assert!(settle(&mut msg, false, launch, None, &mut started).is_err());
        assert_eq!(started, vec!["chat-1".to_string()]);
    }

    #[test]
    fn code_agents_start_without_a_confirmation() {
        let p = system_prompt("C:/proj", "gpt", "auto");
        assert!(p.contains("It starts right away"), "{p}");
        assert!(!p.contains("Approve"), "{p}");
        let start = tools().into_iter().find(|t| t["function"]["name"] == "start_code_agent").unwrap();
        let d = start["function"]["description"].as_str().unwrap().to_lowercase();
        assert!(d.contains("right away") && !d.contains("confirm"));
    }
}
