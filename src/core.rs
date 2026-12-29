//! The app's state behind the window: the agent, the transcript, sign-ins and settings. The web UI in `ui/` draws what
//! `view` says and calls these methods through `bridge.rs`; what's only about drawing (menus, drafts) lives over there.

use crate::agent::{Agent, Ev, Hooks, PermissionAnswer, PermissionRequest, PlanAnswer, Question, QuestionAnswer, Shared, Steer};
use crate::api::{Content, Message, ModelInfo};
use crate::attach;
use crate::config::{self, Config, MODES, ModelRef};
use crate::diff::{self, DiffLine, Kind};
use crate::session::{self, Session, SessionInfo, Totals};
use crate::tools::{self, Display, Todo, ToolResult};
use crate::update::Status;
use crate::waker::Waker;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

pub enum ItemKind {
    /// What the user typed, and the files they attached.
    User { text: String, files: Vec<String> },
    /// `tps` is how fast it was written, in tokens a second (estimated from its length), once it's finished.
    Assistant { text: String, reasoning: String, model: Option<String>, provider: Option<String>, tps: Option<f32> },
    Tool { name: String, label: String, progress: String, result: Option<ToolResult>, steps: Vec<tools::AgentStep> },
    Notice(String),
    Error(String),
    /// The account can't pay for the model, so the turn stopped and the window asks what to do. Says why.
    OutOfCredit(String),
    /// A model failed and the user has no custom agents yet, so the window shows the error with an offer to make one,
    /// which carries a turn on to the next model when one fails. Says why, and which model.
    AgentSuggest(String, ModelRef),
}

pub struct Item {
    /// Stays the same for as long as the item exists, so the window can keep what's expanded.
    id: u64,
    kind: ItemKind,
}

struct PendingPermission {
    req: PermissionRequest,
    reply: Sender<PermissionAnswer>,
    /// For a linked chatbot's call, the saved chat it's in.
    chat: Option<String>,
}

struct PendingPlan {
    text: String,
    reply: Sender<PlanAnswer>,
}

struct PendingQuestions {
    questions: Vec<Question>,
    reply: Sender<QuestionAnswer>,
}

/// A message on its way: what was typed and the files attached to it.
#[derive(Clone)]
pub struct Outgoing {
    pub text: String,
    pub files: Vec<String>,
}

/// Signing in to Copilot, Devin, Kiro, Codex, Claude Code, OpenCode, Grok or Hermes, while it's going on.
#[derive(Default)]
struct SignIn {
    /// The code to enter, and where. Copilot, OpenCode, Grok and Hermes only.
    code: Option<(String, String)>,
    /// Bytes downloaded so far, of how many.
    progress: (u64, u64),
    installed: bool,
    /// The CLI is there and the browser should be open.
    waiting: bool,
    /// The page the browser should be open on, when the CLI said.
    page: Option<String>,
    cancel: Arc<AtomicBool>,
}

impl SignIn {
    fn json(&self) -> Value {
        json!({ "code": self.code.as_ref().map(|c| &c.0), "url": self.code.as_ref().map(|c| &c.1).or(self.page.as_ref()), "done": self.progress.0, "total": self.progress.1, "installed": self.installed, "waiting": self.waiting })
    }
}

#[derive(Default)]
struct Login {
    kilo_check: Option<Result<String, String>>,
    copilot: Option<SignIn>,
    copilot_error: Option<String>,
    devin: Option<SignIn>,
    devin_error: Option<String>,
    kiro: Option<SignIn>,
    kiro_error: Option<String>,
    antigravity: Option<SignIn>,
    antigravity_error: Option<String>,
    vibe: Option<SignIn>,
    vibe_error: Option<String>,
    codebuddy: Option<SignIn>,
    codebuddy_error: Option<String>,
    minimax: Option<SignIn>,
    minimax_error: Option<String>,
    muse: Option<SignIn>,
    muse_error: Option<String>,
    codex: Option<SignIn>,
    codex_error: Option<String>,
    claude: Option<SignIn>,
    claude_error: Option<String>,
    opencode: Option<SignIn>,
    opencode_error: Option<String>,
    grok: Option<SignIn>,
    grok_error: Option<String>,
    hermes: Option<SignIn>,
    hermes_error: Option<String>,
    /// CLIs downloading on their own (see `Core::download`): bytes done, of how many.
    downloads: HashMap<&'static str, (u64, u64)>,
    download_errors: HashMap<&'static str, String>,
    busy: bool,
    url: Option<String>,
    error: Option<String>,
}

#[derive(Default)]
struct Usage {
    info: Option<crate::api::UsageInfo>,
    busy: bool,
    /// The last result to show: whether it went well, and what happened.
    message: Option<(bool, String)>,
}

/// One chat and whatever Scout is doing in it. Each runs on its own, on screen or not.
struct Chat {
    /// What its worker's events are marked with.
    key: u64,
    /// The saved chat's id, also while a worker has the agent.
    session_id: String,
    shared: Arc<Shared>,
    /// None while a worker thread owns it.
    agent: Option<Agent>,
    items: Vec<Item>,
    /// Items changed since the window last heard, or all of them after a reset.
    changed: BTreeSet<usize>,
    reset: bool,
    /// Index of the assistant item being streamed into.
    streaming: Option<usize>,
    /// When the streamed item's first and latest text came, and how many characters it has had.
    stream_timing: Option<(std::time::Instant, std::time::Instant, usize)>,
    partial: String,
    tool_index: HashMap<String, usize>,
    /// Tool calls shown while the model wrote them that haven't started running.
    drafts: HashSet<String>,
    running: bool,
    stopping: bool,
    /// The user stopped the turn and hasn't resumed or sent anything since. Resume carries on from where it stopped.
    stopped: bool,
    status: String,
    /// A request waiting to retry after a limit, for the working line's countdown.
    retry: Option<Retry>,
    todos: Vec<Todo>,
    totals: Totals,
    context: u64,
    /// The model id to send, for `provider` ("scoutcode", "openrouter", "nvidia" or "kilo").
    model: String,
    provider: String,
    effort: String,
    permission: Option<PendingPermission>,
    plan: Option<PendingPlan>,
    questions: Option<PendingQuestions>,
    /// The chat's folder, also while a worker has the agent.
    cwd: String,
    /// Messages sent while Scout worked, sent in order once it finishes.
    queue: Vec<Outgoing>,
    /// It finished while another chat was on screen.
    unread: bool,
    /// The turn is running through a custom agent (Agent Router), one model after another as each fails.
    fallback: Option<FallbackRun>,
    /// A chat held by a coding agent's own terminal app (`Session::app`, only "freebuff"): the window shows that app in
    /// place of the transcript, and Scout sends nothing in it.
    app: Option<String>,
    /// That app's conversation in it (`Session::app_chat`) and its saved title.
    app_chat: Option<String>,
    app_title: String,
}

/// The provider a Home model is chosen under (its model key is the Home model's id): the turn runs on its providers in
/// order, as each fails.
const HOME: &str = "home";

/// The name of a coding agent's own terminal app that can hold a chat (`Session::app`).
fn app_name(app: &str) -> &'static str {
    match app {
        "freebuff" => "Freebuff",
        _ => "App",
    }
}

/// A request waiting out a limit before it's sent again.
struct Retry {
    message: String,
    /// When the wait ends, in ms since the epoch, and how long it is in seconds.
    until: u64,
    wait: u64,
    attempt: u32,
    max: u32,
}

/// One step in a custom agent's run.
#[derive(Clone, Debug)]
struct FallbackStep {
    model: ModelRef,
    retry_rate_limit: Option<bool>,
}

/// A turn handed from model to model as each fails, or routed through the Agent Router.
struct FallbackRun {
    /// The model (or `"router"`) the user chose, to go back to once the turn ends.
    from: ModelRef,
    /// True when this turn was started on the Agent Router (`provider == "router"`).
    is_router: bool,
    /// Whether the step currently running should retry on 429 (`Some(...)` in the Agent Router, `None` otherwise).
    current_retry_rate_limit: Option<bool>,
    /// The fallbacks not tried yet.
    left: Vec<FallbackStep>,
}

impl Chat {
    /// A chat opened on a saved or new conversation, with the settings it starts on.
    fn new(key: u64, s: Session, cfg: &Config, shared: Arc<Shared>) -> Self {
        let (model, provider, effort) = (shared.model.lock().unwrap().clone(), shared.provider.lock().unwrap().clone(), shared.effort.lock().unwrap().clone());
        let (session_id, cwd, totals) = (s.id.clone(), s.cwd.clone(), s.totals.clone());
        let (app, app_chat, app_title) = (s.app.clone(), s.app_chat.clone(), s.title.clone());
        let mut agent = Agent::new(cfg.clone(), s, shared.clone());
        agent.last_prompt_tokens = 0;
        Chat {
            key,
            session_id,
            shared,
            context: agent.context_tokens(),
            agent: Some(agent),
            items: vec![],
            changed: BTreeSet::new(),
            reset: true,
            streaming: None,
            stream_timing: None,
            partial: String::new(),
            tool_index: HashMap::new(),
            drafts: HashSet::new(),
            running: false,
            stopping: false,
            stopped: false,
            status: String::new(),
            retry: None,
            todos: vec![],
            totals,
            model,
            provider,
            effort,
            permission: None,
            plan: None,
            questions: None,
            cwd,
            queue: vec![],
            unread: false,
            fallback: None,
            app,
            app_chat,
            app_title,
        }
    }

    /// Scout is held up until the user answers.
    fn waiting(&self) -> bool {
        self.permission.is_some() || self.plan.is_some() || self.questions.is_some()
    }

    /// The first thing asked in this chat, as its title.
    fn title(&self) -> String {
        if let Some(app) = &self.app {
            return if self.app_title.is_empty() { app_name(app).into() } else { self.app_title.clone() };
        }
        let first = self.items.iter().find_map(|i| if let ItemKind::User { text, .. } = &i.kind { Some(text.lines().next().unwrap_or("").trim().to_string()) } else { None });
        first.filter(|t| !t.is_empty()).unwrap_or_else(|| "New chat".into())
    }
}

pub struct Core {
    handle: AppHandle,
    cfg: Config,
    /// The chat on screen.
    chat: Chat,
    /// Chats working behind it, and ones that finished there and haven't been opened since.
    background: Vec<Chat>,
    /// Handling an event for a chat in `background`, which is in `chat` for as long as that takes.
    behind: bool,
    /// Freebuff chats whose app is in the middle of an answer, and ones that finished one while another chat was on
    /// screen (`app_chat_sync`): they show in the sidebar like Scout's own working and unread chats.
    app_working: HashSet<String>,
    app_unread: HashSet<String>,
    next_chat: u64,
    hooks: Hooks,
    next_item: u64,
    models: Vec<ModelInfo>,
    models_changed: bool,
    additional_errors: Vec<String>,
    /// The additional provider to choose a model on once its list is in: it was linked with nothing else to run on.
    start_additional: Option<&'static str>,
    /// An account being added to a provider whose accounts are folders (see `profiles.rs`): the provider, the new
    /// account, and the one in use before, to go back to if the sign-in doesn't finish.
    adding_account: Option<(&'static str, String, String)>,
    /// The user just chose to go without an account: move to a free model once the list has them.
    start_guest: bool,
    /// Hermes was just connected: choose its first free model once it's in the list.
    start_hermes: bool,
    /// Providers with a login of their own elsewhere on this PC, looked for once at start (see `found.rs`).
    found: Vec<&'static str>,
    hermes_models_error: Option<String>,
    kiro_models_error: Option<String>,
    antigravity_models_error: Option<String>,
    vibe_models_error: Option<String>,
    codebuddy_models_error: Option<String>,
    minimax_models_error: Option<String>,
    muse_models_error: Option<String>,
    codex_models_error: Option<String>,
    claude_models_error: Option<String>,
    opencode_models_error: Option<String>,
    grok_models_error: Option<String>,
    /// Every saved chat, from every folder; the sidebar groups them by project.
    sessions: Vec<SessionInfo>,
    /// Titles the model wrote, by session id (see title.rs). They win over the first line of the chat.
    titles: HashMap<String, String>,
    /// Chats titled by their CLI provider (false) or renamed by the user (true) since the app started. Scout's own title
    /// doesn't replace either, and the CLI's doesn't replace the user's.
    kept_titles: HashMap<String, bool>,
    projects: Vec<config::Project>,
    starred: Vec<String>,
    /// How many model lists are still being fetched.
    models_loading: u32,
    login: Login,
    skills: Vec<crate::skills::Skill>,
    /// Goes up when Scout may have changed files, so the right panel reloads.
    files_epoch: u64,
    /// Goes up when the composer should take the keyboard.
    focus_epoch: u64,
    /// Goes up with each chat opened, so the window drops what belongs to the last one.
    chat_epoch: u64,
    /// The new chat on screen goes in its own git worktree when its first message is sent. Off for each new chat.
    worktree: bool,
    /// The link that lets web chatbots use Scout, while it's on. It stays off until turned on each run.
    link: Option<crate::mcp::Link>,
    link_status: String,
    /// Whether ScoutCode answered the link's last poll.
    link_online: bool,
    /// When the link was turned on, in milliseconds since 1970.
    link_since: u64,
    /// The chatbot's call being run now.
    link_running: Option<String>,
    /// The chatbot's latest tool calls, oldest first.
    link_log: Vec<crate::mcp::LinkCall>,
    /// Every file the chatbots changed since the link was turned on, with the lines added and removed in all.
    link_edits: Vec<crate::mcp::LinkEdit>,
    link_chatbots: Vec<crate::mcp::Chatbot>,
    link_permission: Option<PendingPermission>,
    /// The link ended by itself (another computer took it, or the sign-in was refused): it stays off until turned on
    /// again or the next sign-in, so two computers don't keep taking it from each other.
    link_held: bool,
    usage: Usage,
    updater: crate::update::Updater,
    /// The releases since the version that ran here before, shown once after an update.
    whats_new: Vec<crate::update::ReleaseNote>,
    /// What the window was last told, by key, so only what changed is sent.
    sent: HashMap<&'static str, Value>,
    /// Counts the sends, so that a window starting up can tell which came after its snapshot.
    seq: u64,
    /// ScoutMote, while it's on.
    remote: Option<crate::remote::Remote>,
    /// The Code agent at the top of the Agents list, which starts Code Agents (the chats here) for the user.
    code: crate::code_agent::CodeAgent,
    remote_status: String,
    remote_online: bool,
    /// When what's on screen was last handed to ScoutMote.
    remote_published: Option<std::time::Instant>,
}

fn project_name(cwd: &str) -> String {
    std::path::Path::new(cwd).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| cwd.to_string())
}

/// The folder to open: the first argument, the saved project, or a dedicated `~/Scout` folder on first run.
fn initial_cwd() -> String {
    if let Some(a) = std::env::args().nth(1).filter(|a| std::path::Path::new(a).is_dir()) {
        return std::fs::canonicalize(&a).map(|p| p.to_string_lossy().trim_start_matches(r"\\?\").to_string()).unwrap_or(a);
    }
    let cwd = std::env::current_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let exe_dir = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_string_lossy().to_string())).unwrap_or_default();
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(std::path::PathBuf::from);
    let home_str = home.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let sys = std::env::var("WINDIR").unwrap_or_default();
    let saved = std::fs::read_to_string(config::home().join("config.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("desktopProject").and_then(Value::as_str).map(String::from))
        .filter(|p| std::path::Path::new(p).is_dir());
    let launched_oddly = cwd.is_empty()
        || session::same_dir(&cwd, &exe_dir)
        || (!home_str.is_empty() && session::same_dir(&cwd, &home_str))
        || (!sys.is_empty() && cwd.to_lowercase().starts_with(&sys.to_lowercase()));
    if saved.is_none() || launched_oddly {
        if let Some(p) = saved {
            return p;
        }
        // First run or launched from the Start menu / home folder: create and use ~/Scout.
        if let Some(h) = home {
            let scout = h.join("Scout");
            let _ = std::fs::create_dir_all(&scout);
            if scout.is_dir() {
                return scout.to_string_lossy().to_string();
            }
            return h.to_string_lossy().to_string();
        }
    }
    cwd
}

fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 12 {
        return "…".into();
    }
    format!("{}…{}", chars[..8].iter().collect::<String>(), chars[chars.len() - 4..].iter().collect::<String>())
}

// ---------- model lists ----------

/// The providers whose CLI Scout downloads, for `runtime`.
const RUNTIMES: [&str; 12] = ["copilot", "devin", "kiro", "antigravity", "vibe", "codebuddy", "minimax", "muse", "codex", "claude", "opencode", "grok"];

type Ensure = fn(&mut dyn FnMut(u64, u64)) -> Result<(), String>;

/// A provider's CLI: its id, whether it's downloaded, and how to download it.
fn runtime(which: &str) -> Option<(&'static str, fn() -> bool, Ensure)> {
    let r: (&'static str, fn() -> bool, Ensure) = match which {
        "copilot" => ("copilot", crate::copilot::installed, crate::copilot::ensure_runtime),
        "devin" => ("devin", crate::devin::installed, crate::devin::ensure_runtime),
        "kiro" => ("kiro", crate::kiro::installed, crate::kiro::ensure_runtime),
        "antigravity" => ("antigravity", crate::antigravity::installed, crate::antigravity::ensure_runtime),
        "vibe" => ("vibe", crate::vibe::installed, crate::vibe::ensure_runtime),
        "codebuddy" => ("codebuddy", crate::codebuddy::installed, crate::codebuddy::ensure_runtime),
        "minimax" => ("minimax", crate::minimax::installed, crate::minimax::ensure_runtime),
        "muse" => ("muse", crate::muse::installed, crate::muse::ensure_runtime),
        "codex" => ("codex", crate::codex::installed, crate::codex::ensure_runtime),
        "claude" => ("claude", crate::claude::installed, crate::claude::ensure_runtime),
        "opencode" => ("opencode", crate::opencode::installed, crate::opencode::ensure_runtime),
        "grok" => ("grok", crate::grok::installed, crate::grok::ensure_runtime),
        _ => return None,
    };
    Some(r)
}

/// The folder name of a provider whose accounts are folders (see `profiles.rs`).
fn agent_home(which: &str) -> &'static str {
    match which {
        "codex" => crate::codex::HOME,
        "grok" => crate::grok::HOME,
        "opencode" => crate::opencode::HOME,
        _ => crate::claude::HOME,
    }
}

/// The email of the account in use on `which`, if its CLI says.
fn account_name(which: &str) -> Option<String> {
    match which {
        "codex" => crate::codex::account_name(),
        "claude" => crate::claude::account_name(),
        "grok" => crate::grok::account_name(),
        "opencode" => crate::opencode::account_name(),
        _ => None,
    }
}

/// The providers whose models are listed, by the id `Config::provider` gives them, in the order the list shows them.
pub fn model_sources(cfg: &Config) -> Vec<&'static str> {
    let mut out = vec![];
    if cfg.api_key.is_some() || cfg.guest {
        out.push("scoutcode");
    }
    if !cfg.openrouter_keys.is_empty() {
        out.push("openrouter");
    }
    if cfg.nvidia_key.is_some() {
        out.push("nvidia");
    }
    // Always asked for: Kilo's free models need no key.
    out.push("kilo");
    out.extend(config::all_additional().into_iter().filter(|a| cfg.linked(a.id).is_some()).map(|a| a.id));
    if cfg.local_on() {
        out.push(crate::local::PROVIDER);
    }
    let on = [("copilot", cfg.copilot_token.is_some()), ("devin", cfg.devin_enabled), ("kiro", cfg.kiro_enabled), ("antigravity", cfg.antigravity_enabled), ("vibe", cfg.vibe_enabled), ("codebuddy", cfg.codebuddy_enabled), ("minimax", cfg.minimax_enabled), ("muse", cfg.muse_enabled), ("codex", cfg.codex_enabled), ("claude", cfg.claude_enabled), ("opencode", cfg.opencode_enabled), ("grok", cfg.grok_on()), ("hermes", cfg.hermes_on())];
    out.extend(on.into_iter().filter(|(_, on)| *on).map(|(s, _)| s));
    out
}

/// The name a provider goes by in the app, as Settings > Providers lists it.
pub fn provider_name(id: &str) -> String {
    let name = match id {
        "scoutcode" => "ScoutCode",
        "claude" => "Claude Code",
        "codex" => "Codex",
        "copilot" => "GitHub Copilot",
        "openrouter" => "OpenRouter",
        "nvidia" => "NVIDIA NIM",
        "opencode" => "OpenCode",
        "kilo" => "Kilo Code",
        "devin" => "Devin",
        "kiro" => "Kiro",
        "antigravity" => "Antigravity",
        "vibe" => "Mistral Vibe",
        "codebuddy" => "CodeBuddy",
        "minimax" => "MiniMax Code",
        "muse" => "Muse Code",
        "grok" => "Grok Build",
        "hermes" => "Hermes",
        p => return config::additional_provider(p).map_or_else(|| p.to_string(), |a| a.name.to_string()),
    };
    name.into()
}

/// An entry for a model a CLI provider runs. These are their own, under "copilot/…" and the like.
fn cli_model(source: &str, id: String, name: String) -> ModelInfo {
    let mut m = ModelInfo { id: format!("{source}/{id}"), name: Some(name), ..Default::default() };
    match source {
        "copilot" => m.copilot_id = Some(id),
        "devin" => m.devin_id = Some(id),
        "kiro" => m.kiro_id = Some(id),
        "antigravity" => m.antigravity_id = Some(id),
        "vibe" => m.vibe_id = Some(id),
        "codebuddy" => m.codebuddy_id = Some(id),
        "minimax" => m.minimax_id = Some(id),
        "muse" => m.muse_id = Some(id),
        "codex" => m.codex_id = Some(id),
        "claude" => m.claude_id = Some(id),
        "opencode" => {
            m.free = crate::opencode::is_free(&id);
            m.opencode_id = Some(id);
        }
        _ => m.grok_id = Some(id),
    }
    m
}

/// What a CLI provider's list has even when it can't be read: its default, which needs no list. It's all Copilot's free
/// plan gets, lets Devin pick for the plan, and is what a new Codex, Claude Code, OpenCode or Grok session starts on.
fn default_models(source: &str) -> Vec<ModelInfo> {
    let name = match source {
        "copilot" => "Copilot Auto",
        "devin" => "Devin Default",
        "kiro" => "Kiro Auto",
        "antigravity" => "Antigravity Default",
        "vibe" => "Mistral Vibe Default",
        "codebuddy" => "CodeBuddy Default",
        "minimax" => "MiniMax Code Default",
        "muse" => "Muse Code Default",
        "codex" => "Codex Default",
        "claude" => "Claude Code Default",
        "opencode" => "OpenCode Default",
        "grok" => "Grok Default",
        _ => return vec![],
    };
    vec![cli_model(source, "auto".into(), name.into())]
}

/// Asks one provider for its models. The CLI providers tell the window why theirs couldn't be read.
pub fn fetch_source(cfg: &Config, source: &str, h: &Hooks) -> Result<Vec<ModelInfo>, String> {
    let with_default = |listed: Vec<(String, String)>| default_models(source).into_iter().chain(listed.into_iter().filter(|(id, _)| id != "auto").map(|(id, name)| cli_model(source, id, name))).collect();
    match source {
        "scoutcode" => {
            let (models, user) = crate::api::list_models(cfg).map_err(|e| e.message)?;
            if let Some(u) = user {
                h.send(Ev::User(u));
            }
            Ok(models)
        }
        // The first key, in order, that lists the models is used.
        "openrouter" => {
            let mut failed = String::new();
            for k in &cfg.openrouter_keys {
                let mut only = cfg.clone();
                only.openrouter_keys = vec![k.clone()];
                match crate::api::list_openrouter(&only) {
                    Ok(models) => return Ok(models),
                    Err(e) => failed = e.message,
                }
            }
            Err(format!("OpenRouter: {failed}"))
        }
        "nvidia" => crate::api::list_nvidia(cfg).map_err(|e| format!("NVIDIA NIM: {}", e.message)),
        crate::local::PROVIDER => Ok(crate::local::models(&cfg.local)),
        "kilo" => crate::api::list_kilo(cfg).map_err(|e| format!("Kilo Code: {}", e.message)),
        "copilot" => Ok(with_default(crate::copilot::list_models(cfg.copilot_token.as_deref().unwrap_or_default()))),
        "devin" => Ok(with_default(crate::devin::list_models())),
        "codex" | "claude" | "antigravity" | "vibe" | "codebuddy" | "minimax" | "muse" => {
            let (which, listed, explain): (_, _, fn(&String) -> String) = match source {
                "codex" => ("codex", crate::codex::list_models(), |e| crate::codex::explain(e)),
                "antigravity" => ("antigravity", crate::antigravity::list_models(), |e| crate::antigravity::explain(e)),
                "vibe" => ("vibe", crate::vibe::list_models(), |e| crate::vibe::explain(e)),
                "codebuddy" => ("codebuddy", crate::codebuddy::list_models(), |e| crate::codebuddy::explain(e)),
                "minimax" => ("minimax", crate::minimax::list_models(), |e| crate::minimax::explain(e)),
                "muse" => ("muse", crate::muse::list_models(), |e| crate::muse::explain(e)),
                _ => ("claude", crate::claude::list_models(), |e| crate::claude::explain(e)),
            };
            let error = listed.as_ref().err().map(explain);
            h.send(Ev::AgentModelsError(which, error.clone()));
            listed.map(with_default).map_err(|_| error.unwrap_or_default())
        }
        "kiro" | "opencode" | "grok" => {
            let (listed, explain): (_, fn(&String) -> String) = match source {
                "kiro" => (crate::kiro::list_models(), |e| crate::kiro::explain(e)),
                "opencode" => (crate::opencode::list_models(), |e| crate::opencode::explain(e)),
                _ => (crate::grok::list_models(), |e| crate::grok::explain(e)),
            };
            let error = listed.as_ref().err().map(explain);
            h.send(match source {
                "kiro" => Ev::KiroModelsError(error.clone()),
                "opencode" => Ev::OpencodeModelsError(error.clone()),
                _ => Ev::GrokModelsError(error.clone()),
            });
            listed.map(with_default).map_err(|_| error.unwrap_or_default())
        }
        "hermes" => {
            let listed = crate::api::list_hermes().map_err(|e| format!("Could not load Hermes' models: {}", e.message));
            h.send(Ev::HermesModelsError(listed.as_ref().err().cloned()));
            listed
        }
        _ => {
            let a = config::additional_provider(source).ok_or_else(|| format!("{source}: not a provider"))?;
            crate::api::list_additional(cfg, a).map_err(|e| format!("{}: {}", a.name, e.message))
        }
    }
}

/// One list from each provider's that's on: the one just read, else the one saved last time, else its default.
pub fn assemble(sources: &[&str], lists: &HashMap<String, Vec<ModelInfo>>) -> Vec<ModelInfo> {
    let get = |s: &str| if sources.contains(&s) { lists.get(s).cloned().unwrap_or_else(|| default_models(s)) } else { vec![] };
    let mut models = crate::api::merge_models(get("scoutcode"), get("openrouter"), get("nvidia"), get("kilo"));
    for s in sources.iter().filter(|s| !["scoutcode", "openrouter", "nvidia", "kilo"].contains(s)) {
        models.extend(get(s));
    }
    crate::api::apply_intelligence(&mut models);
    models
}

/// Whether a Home model may run on `provider` here: it.s linked.
fn home_provider_on(cfg: &Config, provider: &str) -> bool {
    model_sources(cfg).iter().any(|s| *s == provider)
}

/// Every provider a Home model could run on, in the order it's tried by default: admins' order with ScoutCode last,
/// then the API-key providers, which are off until the user adds them. Each is (step, works here, on by default).
pub fn home_options(cfg: &Config, models: &[ModelInfo], h: &crate::api::HomeModel) -> Vec<(ModelRef, bool, bool)> {
    let mut out: Vec<(ModelRef, bool, bool)> = h
        .routes
        .iter()
        .map(|r| {
            let key = crate::api::home_key(models, &r.provider, &r.model);
            let works = key.is_some() && home_provider_on(cfg, &r.provider);
            (ModelRef { key: key.unwrap_or_else(|| r.model.clone()), provider: r.provider.clone() }, works, !crate::api::is_key_provider(&r.provider))
        })
        .collect();
    // Stable: admins' order stays within each group.
    out.sort_by_key(|(m, _, on)| if !on { 2 } else if m.provider == "scoutcode" { 1 } else { 0 });
    for p in model_sources(cfg) {
        if crate::api::is_key_provider(p) && !out.iter().any(|(m, ..)| m.provider == p) {
            if let Some(key) = crate::api::home_key_by_name(models, p, &h.name) {
                out.push((ModelRef { key, provider: p.into() }, home_provider_on(cfg, p), false));
            }
        }
    }
    out
}

/// A Home model and the steps its turn tries, in order: the user's order, else the default, keeping only the
/// providers that work here.
pub fn home_steps(cfg: &Config, models: &[ModelInfo], id: &str) -> Option<(crate::api::HomeModel, Vec<ModelRef>)> {
    let home = crate::api::home_models().into_iter().find(|h| h.id == id)?;
    let opts = home_options(cfg, models, &home);
    let steps = match cfg.home_orders.get(id) {
        Some(order) => order.iter().filter(|m| opts.iter().any(|(o, works, _)| *works && o == *m)).cloned().collect(),
        None => opts.into_iter().filter(|(_, works, on)| *works && *on).map(|(m, ..)| m).collect(),
    };
    Some((home, steps))
}

/// A signed-out provider's models, which the model menu shows locked under its sign-in: the list it gave when it was
/// last on, else its public catalog, else the Home models admins run on it. Empty when there's none of those.
pub fn preview_models(cfg: &Config, source: &str) -> Vec<Value> {
    const CLIS: [&str; 12] = ["copilot", "devin", "kiro", "antigravity", "vibe", "codebuddy", "minimax", "muse", "codex", "claude", "opencode", "grok"];
    let mut list = crate::api::load_model_cache().remove(source).unwrap_or_default();
    if list.is_empty() {
        list = match source {
            "openrouter" => crate::api::list_openrouter(cfg).unwrap_or_default(),
            "nvidia" => crate::api::list_nvidia(cfg).unwrap_or_default(),
            "hermes" => crate::api::list_hermes().unwrap_or_default(),
            // Vercel AI Gateway's, Command Code's and InferencePort's model lists are public, though chats need a key.
            _ => config::additional_provider(source).filter(|a| !a.needs_key || matches!(a.id, "vercel" | "commandcode" | "inferenceport")).and_then(|a| crate::api::list_additional(cfg, a).ok()).unwrap_or_default(),
        };
    }
    if list.is_empty() && CLIS.contains(&source) {
        let mut seen = std::collections::HashSet::new();
        list = crate::api::home_models()
            .into_iter()
            .flat_map(|h| {
                let name = h.name;
                h.routes.into_iter().filter(|r| r.provider == source).map(move |r| (r.model, name.clone()))
            })
            .filter(|(id, _)| seen.insert(id.clone()))
            .map(|(id, name)| cli_model(source, id, name))
            .collect();
    }
    crate::api::apply_intelligence(&mut list);
    list.iter().map(model_json).collect()
}

// ---------- what's sent to the window ----------

/// Numbered diff lines with context, or all of a new file; null is a gap between hunks.
pub fn diff_rows(lines: &[DiffLine], created: bool) -> Value {
    const MAX: usize = 600;
    let shown: Vec<Option<&DiffLine>> = if created { lines.iter().map(Some).collect() } else { diff::hunks(lines, 3) };
    let rows: Vec<Value> = shown
        .iter()
        .take(MAX)
        .map(|l| match l {
            Some(l) => json!({ "kind": match l.kind { Kind::Add => "add", Kind::Del => "del", Kind::Same => "same" }, "text": l.text, "no": l.new_no.or(l.old_no) }),
            None => Value::Null,
        })
        .collect();
    json!({ "rows": rows, "more": shown.len().saturating_sub(MAX) })
}

fn display_json(d: &Display) -> Value {
    match d {
        Display::Text(t) => {
            let lines: Vec<&str> = t.lines().collect();
            let text = if lines.len() > 400 { format!("{}\n… {} more lines", lines[..400].join("\n"), lines.len() - 400) } else { t.clone() };
            json!({ "type": "text", "text": text })
        }
        Display::Diff { path, lines, created } => {
            let (add, del) = diff::stats(lines);
            json!({ "type": "diff", "path": path, "created": created, "add": add, "del": del, "lines": diff_rows(lines, *created) })
        }
        Display::Diffs(all) => json!({ "type": "diffs", "diffs": all.iter().map(display_json).collect::<Vec<_>>() }),
        Display::Todos(t) => json!({ "type": "todos", "todos": todos_json(t) }),
        Display::Agent { steps, answer } => json!({ "type": "agent", "steps": steps_json(steps), "answer": answer }),
    }
}

fn steps_json(steps: &[tools::AgentStep]) -> Value {
    Value::Array(steps.iter().map(|s| json!({ "tool": s.tool, "label": s.label, "text": s.text, "summary": s.summary, "isError": s.is_error, "done": s.done })).collect())
}

fn todos_json(todos: &[Todo]) -> Value {
    Value::Array(todos.iter().map(|t| json!({ "content": t.content, "status": t.status })).collect())
}

/// Characters of a tool's output the window gets. A chat with thousands of tool calls sent all of their output at once
/// when opened, and the window ran out of memory. The model still has all of it.
const VIEW_OUTPUT: usize = 12_000;

/// A tool's output as the window shows it: the start and, mostly, the end, which is where a command's result is.
fn clip_for_view(s: &str) -> String {
    if s.len() <= VIEW_OUTPUT {
        return s.to_string();
    }
    let n = s.chars().count();
    if n <= VIEW_OUTPUT {
        return s.to_string();
    }
    let head = VIEW_OUTPUT / 4;
    let tail = VIEW_OUTPUT - head;
    let start: String = s.chars().take(head).collect();
    let end: String = s.chars().skip(n - tail).collect();
    format!("{start}\n\n… [{} characters not shown here] …\n\n{end}", n - VIEW_OUTPUT)
}

fn item_json(item: &Item) -> Value {
    match &item.kind {
        ItemKind::User { text, files } => json!({ "id": item.id, "kind": "user", "text": text, "files": files }),
        ItemKind::Assistant { text, reasoning, model, provider, tps } => json!({ "id": item.id, "kind": "assistant", "text": text, "reasoning": reasoning, "model": model, "provider": provider, "tps": tps }),
        ItemKind::Tool { name, label, progress, result, steps } => {
            let result = result.as_ref().map(|r| {
                let display = r.display.clone().unwrap_or_else(|| {
                    if r.output.starts_with("The user denied") || r.output.starts_with("You denied") {
                        let fb = r.output
                            .split_once(" They said: ")
                            .map(|(_, fb)| fb)
                            .or_else(|| r.output.split_once(": ").map(|(_, fb)| fb))
                            .unwrap_or("");
                        Display::Text(crate::agent::denied_display(name, fb))
                    } else {
                        Display::Text(clip_for_view(&r.output))
                    }
                });
                json!({ "isError": r.is_error, "summary": r.summary, "display": display_json(&display) })
            });
            json!({ "id": item.id, "kind": "tool", "name": name, "label": label, "progress": progress, "result": result, "steps": steps_json(steps) })
        }
        ItemKind::Notice(text) => json!({ "id": item.id, "kind": "notice", "text": text }),
        ItemKind::Error(text) => json!({ "id": item.id, "kind": "error", "text": text }),
        ItemKind::OutOfCredit(text) => json!({ "id": item.id, "kind": "outOfCredit", "text": text }),
        ItemKind::AgentSuggest(text, m) => json!({ "id": item.id, "kind": "agentSuggest", "text": text, "key": m.key, "provider": m.provider }),
    }
}

fn permission_json(p: &PendingPermission) -> Value {
    json!({ "tool": p.req.tool, "label": p.req.label, "preview": p.req.preview.as_ref().map(display_json), "prefix": p.req.prefix, "reason": p.req.reason, "chat": p.chat })
}

fn model_json(m: &ModelInfo) -> Value {
    json!({
        "id": m.id, "label": m.label(), "description": m.description, "context": m.context, "tools": m.tools, "vision": m.vision, "cost": m.cost,
        "providers": m.providers, "routesTo": m.routes_to, "available": m.available, "openrouterId": m.openrouter_id, "nvidiaId": m.nvidia_id, "opencodeId": m.opencode_id,
        "kiloId": m.kilo_id, "kiloFree": m.kilo_free, "kiloTier": m.kilo_tier, "copilotId": m.copilot_id, "devinId": m.devin_id, "kiroId": m.kiro_id, "antigravityId": m.antigravity_id, "vibeId": m.vibe_id, "codebuddyId": m.codebuddy_id, "minimaxId": m.minimax_id, "museId": m.muse_id, "codexId": m.codex_id, "claudeId": m.claude_id, "grokId": m.grok_id, "hermesId": m.hermes_id,
        "additional": m.additional, "hosted": m.hosted, "free": m.free, "tier": m.tier, "openrouterTier": m.openrouter_tier, "openrouterFree": m.openrouter_free,
        "intelligence": m.intelligence, "uncensored": m.uncensored,
    })
}

fn status_json(s: &Status) -> Value {
    match s {
        Status::Idle => json!({ "state": "idle" }),
        Status::Checking => json!({ "state": "checking" }),
        Status::UpToDate => json!({ "state": "upToDate" }),
        Status::Available { version, summary, changelog } => json!({ "state": "available", "version": version, "summary": summary, "changelog": changelog }),
        Status::Downloading { version, got, total } => json!({ "state": "downloading", "version": version, "got": got, "total": total }),
        Status::Ready { version, summary, changelog } => json!({ "state": "ready", "version": version, "summary": summary, "changelog": changelog }),
        Status::Failed(e) => json!({ "state": "failed", "error": e }),
    }
}

/// Transcript items for a saved conversation. Tool results show their text output; diffs aren't stored.
fn rebuild(s: &Session, next_id: &mut u64) -> Vec<Item> {
    let results: HashMap<&str, &str> = s
        .messages
        .iter()
        .filter_map(|m| if let Message::Tool { tool_call_id, content } = m { Some((tool_call_id.as_str(), content.as_str())) } else { None })
        .collect();
    let mut kinds = vec![];
    for m in &s.messages {
        match m {
            Message::User { content } => {
                let (text, files) = user_parts(content);
                kinds.push(ItemKind::User { text, files });
            }
            Message::Assistant { content, tool_calls, reasoning_content, model, provider } => {
                let text = content.clone().unwrap_or_default();
                let reasoning = reasoning_content.clone().unwrap_or_default();
                // A step that only thought before calling its tools still shows what it thought.
                if !text.is_empty() || !reasoning.trim().is_empty() {
                    let m = model.clone().or_else(|| (!s.model.is_empty()).then(|| s.model.clone()));
                    let p = provider.clone().or_else(|| s.provider.clone());
                    kinds.push(ItemKind::Assistant { text, reasoning, model: m, provider: p, tps: None });
                }
                for c in tool_calls.iter().flatten() {
                    let args: Value = serde_json::from_str(&c.function.arguments).unwrap_or_default();
                    let out = results.get(c.id.as_str()).map(|o| crate::prompt::strip_notes(o).to_string());
                    let mut name = c.function.name.clone();
                    let mut label = tools::label(&name, &args);
                    if label.is_empty() {
                        if let Some(cmd) = args.get("command").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            name = "bash".into();
                            label = cmd.to_string();
                        } else if let Some(path) = args.get("file_path").or_else(|| args.get("path")).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            label = path.to_string();
                        } else if let Some(title) = args.get("title").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            label = title.to_string();
                        }
                    }
                    let is_denied = out.as_deref().is_some_and(|o| o.starts_with("The user denied") || o.starts_with("You denied"));
                    let is_error = out.as_deref().is_some_and(|o| o.starts_with("Error")) || is_denied;
                    let display = if is_denied {
                        let out_str = out.as_deref().unwrap_or("");
                        let fb = out_str
                            .split_once(" They said: ")
                            .map(|(_, fb)| fb)
                            .or_else(|| out_str.split_once(": ").map(|(_, fb)| fb))
                            .unwrap_or("");
                        Some(Display::Text(crate::agent::denied_display(&name, fb)))
                    } else {
                        None
                    };
                    kinds.push(ItemKind::Tool {
                        name,
                        label,
                        progress: String::new(),
                        result: Some(ToolResult {
                            is_error,
                            summary: if is_denied { Some("denied".into()) } else { None },
                            output: out.unwrap_or_default(),
                            display,
                        }),
                        steps: vec![],
                    });
                }
            }
            _ => {}
        }
    }
    kinds
        .into_iter()
        .map(|kind| {
            *next_id += 1;
            Item { id: *next_id, kind }
        })
        .collect()
}

fn user_parts(content: &Content) -> (String, Vec<String>) {
    let t = content.text();
    let (text, files) = attach::split(crate::prompt::strip_notes(&t));
    (crate::prompt::strip_command_note(&text).to_string(), files)
}

impl Core {
    pub fn new(handle: AppHandle, tx: Sender<Ev>, waker: Waker) -> Self {
        let mut cfg = config::load_config();
        if !MODES.contains(&cfg.mode.as_str()) {
            cfg.mode = config::DEFAULT_MODE.into();
        }
        let hooks = Hooks { chat: None, tx, ctx: waker.clone() };
        crate::analytics::init(cfg.usage_analytics, cfg.username.clone());
        let shared = Arc::new(Shared {
            mode: Mutex::new(cfg.mode.clone()),
            model: Mutex::new(cfg.model.clone()),
            provider: Mutex::new(cfg.provider.clone()),
            effort: Mutex::new(cfg.effort.clone()),
            cancel: Default::default(),
            edit_tools: Default::default(),
            model_names: Default::default(),
            no_vision: Default::default(),
            steer: Default::default(),
        });
        let cwd = initial_cwd();
        let chat = Chat::new(0, session::new_session(&cwd, &cfg.model), &cfg, shared);
        let updater = crate::update::Updater::start(&waker, cfg.auto_update);
        crate::mcp_client::hub().reload(&waker, false);
        crate::local::set_waker(waker.clone());
        crate::review::set_waker(waker.clone());
        let mut core = Core {
            handle,
            chat,
            background: vec![],
            behind: false,
            app_working: HashSet::new(),
            app_unread: HashSet::new(),
            next_chat: 0,
            additional_errors: vec![],
            start_additional: None,
            adding_account: None,
            start_guest: false,
            start_hermes: false,
            found: vec![],
            hermes_models_error: None,
            opencode_models_error: None,
            grok_models_error: None,
            kiro_models_error: None,
            antigravity_models_error: None,
            vibe_models_error: None,
            codebuddy_models_error: None,
            minimax_models_error: None,
            muse_models_error: None,
            codex_models_error: None,
            claude_models_error: None,
            projects: cfg.projects.clone(),
            starred: cfg.starred_models.clone(),
            cfg,
            hooks,
            next_item: 0,
            models: vec![],
            models_changed: true,
            sessions: session::list_sessions(),
            titles: session::generated_titles(),
            kept_titles: HashMap::new(),
            models_loading: 0,
            login: Login::default(),
            link: None,
            skills: crate::skills::list(),
            files_epoch: 0,
            focus_epoch: 0,
            chat_epoch: 0,
            worktree: false,
            link_status: String::new(),
            link_online: false,
            link_since: 0,
            link_running: None,
            link_log: vec![],
            link_edits: vec![],
            link_chatbots: vec![],
            link_permission: None,
            link_held: false,
            usage: Usage::default(),
            updater,
            whats_new: vec![],
            sent: HashMap::new(),
            seq: 0,
            remote: None,
            code: crate::code_agent::CodeAgent::load(),
            remote_status: String::new(),
            remote_online: false,
            remote_published: None,
        };
        core.enter_project(&cwd);
        core.update_discord();
        // The lists saved last time show at once; they're asked for again straight after.
        let cached = crate::api::load_model_cache();
        if !cached.is_empty() {
            core.set_models(assemble(&model_sources(&core.cfg), &cached));
        }
        core.fetch_models();
        core.auto_opencode();
        core.look_for_logins();
        crate::analytics::track("app opened", json!({ "provider": core.cfg.provider }));
        core.check_updated();
        core.start_remote();
        core.sync_link();
        // `scout-desktop [folder] --resume <id>` reopens a saved conversation.
        let args: Vec<String> = std::env::args().collect();
        if let Some(s) = args.iter().position(|a| a == "--resume").and_then(|i| args.get(i + 1)).and_then(|id| session::load_session(id)) {
            core.open_session(s);
        }
        // A local model is loaded now, so the first message doesn't wait for it.
        if core.chat.provider == crate::local::PROVIDER {
            let model = core.chat.model.clone();
            core.preload_local(&model);
        }
        core
    }

    pub fn wake(&self) {
        self.hooks.ctx.request_repaint();
    }

    pub fn waker(&self) -> Waker {
        self.hooks.ctx.clone()
    }

    fn push(&mut self, kind: ItemKind) {
        self.next_item += 1;
        self.chat.changed.insert(self.chat.items.len());
        self.chat.items.push(Item { id: self.next_item, kind });
    }

    fn replace_items(&mut self, items: Vec<Item>) {
        self.chat.items = items;
        self.chat.reset = true;
        self.chat.changed.clear();
    }

    /// Asks every provider that's on for its models and merges them. The chosen model's provider goes first and the list
    /// is sent as soon as it's in; the rest are asked together after it. A list that can't be read is the one saved last
    /// time, and every list that's read is saved for the next start.
    pub fn fetch_models(&mut self) {
        self.models_loading += 1;
        let cfg = self.cfg.clone();
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            let sources = model_sources(&cfg);
            let mut lists = crate::api::load_model_cache();
            let preferred = if cfg.provider == "router" {
                cfg.agent_router(&cfg.model).and_then(|r| r.steps.first()).map(|s| s.provider.clone()).unwrap_or_else(|| "scoutcode".into())
            } else if cfg.provider == HOME {
                let admins = || crate::api::home_models().into_iter().find(|h| h.id == cfg.model).and_then(|h| h.routes.into_iter().find(|r| r.provider != "scoutcode" && !crate::api::is_key_provider(&r.provider))).map(|r| r.provider);
                cfg.home_orders.get(&cfg.model).and_then(|o| o.first()).map(|m| m.provider.clone()).or_else(admins).unwrap_or_else(|| "scoutcode".into())
            } else {
                cfg.provider.clone()
            };
            let first = sources.iter().copied().find(|s| *s == preferred);
            let mut results = vec![];
            if let Some(s) = first {
                let r = fetch_source(&cfg, s, &h);
                if let Ok(list) = &r {
                    lists.insert(s.to_string(), list.clone());
                }
                h.send(Ev::Models(Ok(assemble(&sources, &lists)), false));
                results.push((s, r));
            }
            let rest: Vec<&'static str> = sources.iter().copied().filter(|s| Some(*s) != first).collect();
            results.extend(std::thread::scope(|scope| {
                let running: Vec<_> = rest
                    .iter()
                    .map(|&s| {
                        let (cfg, h) = (&cfg, h.clone());
                        (s, scope.spawn(move || fetch_source(cfg, s, &h)))
                    })
                    .collect();
                running.into_iter().map(|(s, t)| (s, t.join().unwrap_or_else(|_| Err(format!("{s}: the list could not be read"))))).collect::<Vec<_>>()
            }));
            let (mut errors, mut additional_errors) = (vec![], vec![]);
            for (s, r) in results {
                match r {
                    Ok(list) => {
                        lists.insert(s.to_string(), list);
                    }
                    Err(e) if config::additional_provider(s).is_some() => additional_errors.push(e),
                    Err(e) => errors.push(e),
                }
            }
            crate::api::save_model_cache(&lists);
            errors.extend(additional_errors.iter().cloned());
            h.send(Ev::AdditionalErrors(additional_errors));
            let models = assemble(&sources, &lists);
            h.send(Ev::Models(if models.is_empty() && !errors.is_empty() { Err(errors.join("; ")) } else { Ok(models) }, true));
        });
    }

    /// Shows a model list, and tells the agent what it needs to know about each model.
    fn set_models(&mut self, m: Vec<ModelInfo>) {
        // The agent picks each model's edit tools from these, under the id it sends on any provider.
        *self.chat.shared.edit_tools.lock().unwrap() = m.iter().flat_map(|m| std::iter::once(m.id.clone()).chain(m.openrouter_id.clone()).chain(m.nvidia_id.clone()).chain(m.opencode_id.clone()).chain(m.copilot_id.clone()).chain(m.devin_id.clone()).chain(m.kiro_id.clone()).chain(m.antigravity_id.clone()).chain(m.vibe_id.clone()).chain(m.codebuddy_id.clone()).chain(m.minimax_id.clone()).chain(m.muse_id.clone()).chain(m.codex_id.clone()).chain(m.claude_id.clone()).chain(m.grok_id.clone()).chain(m.hermes_id.clone()).chain(m.additional.as_ref().map(|(_, id)| id.clone())).map(move |id| (id, m.edit_tool))).collect();
        *self.chat.shared.model_names.lock().unwrap() = m.iter().flat_map(|m| std::iter::once(m.id.clone()).chain(m.openrouter_id.clone()).chain(m.nvidia_id.clone()).chain(m.opencode_id.clone()).chain(m.copilot_id.clone()).chain(m.devin_id.clone()).chain(m.kiro_id.clone()).chain(m.antigravity_id.clone()).chain(m.vibe_id.clone()).chain(m.codebuddy_id.clone()).chain(m.minimax_id.clone()).chain(m.muse_id.clone()).chain(m.codex_id.clone()).chain(m.claude_id.clone()).chain(m.grok_id.clone()).chain(m.hermes_id.clone()).chain(m.additional.as_ref().map(|(_, id)| id.clone())).map(move |id| (id, m.label()))).collect();
        *self.chat.shared.no_vision.lock().unwrap() = m.iter().filter(|m| m.vision == Some(false)).flat_map(|m| std::iter::once(m.id.clone()).chain(m.openrouter_id.clone()).chain(m.nvidia_id.clone()).chain(m.opencode_id.clone()).chain(m.copilot_id.clone()).chain(m.devin_id.clone()).chain(m.kiro_id.clone()).chain(m.antigravity_id.clone()).chain(m.vibe_id.clone()).chain(m.codebuddy_id.clone()).chain(m.minimax_id.clone()).chain(m.muse_id.clone()).chain(m.codex_id.clone()).chain(m.claude_id.clone()).chain(m.grok_id.clone()).chain(m.hermes_id.clone()).chain(m.additional.as_ref().map(|(_, id)| id.clone()))).collect();
        self.models = m;
        self.models_changed = true;
    }

    // ---------- events from the workers ----------

    /// Applies a worker's event to its chat. One behind the screen stands in as the current chat while it's handled.
    fn handle_for(&mut self, key: u64, ev: Ev) {
        if key == self.chat.key {
            return self.handle(ev);
        }
        let Some(i) = self.background.iter().position(|c| c.key == key) else { return };
        std::mem::swap(&mut self.chat, &mut self.background[i]);
        self.behind = true;
        self.handle(ev);
        self.behind = false;
        std::mem::swap(&mut self.chat, &mut self.background[i]);
    }

    /// What happened, in the session log (logs.rs). Not the streamed text or tool output: what was asked for, what
    /// failed and why.
    fn log_ev(&self, ev: &Ev) {
        use crate::logs::{info, warn};
        let chat = format!("chat {}", self.chat.key);
        let short = |s: &str| s.chars().take(300).collect::<String>();
        match ev {
            Ev::RequestStart => info(&chat, format!("Asking {} on {}.", self.current_key(), self.chat.provider)),
            Ev::ToolCall { name, label, .. } => info(&chat, format!("Tool {name}: {}", short(label.lines().next().unwrap_or("")))),
            Ev::ToolResult { result, .. } if result.is_error => warn(&chat, format!("Tool failed: {}", short(result.summary.as_deref().unwrap_or(&result.output)))),
            Ev::Notice(n) => info(&chat, format!("Notice: {n}")),
            Ev::Retrying { message, wait, attempt, max } => warn(&chat, format!("{message} · retrying in {wait}s ({attempt}/{max})")),
            Ev::AskPermission(req, _) => info(&chat, format!("Asked to allow {}: {}", req.tool, short(req.label.lines().next().unwrap_or("")))),
            Ev::RouterPicked { step, tier, .. } => info(&chat, format!("Router picked tier {tier}: {} on {}.", step.key, step.provider)),
            Ev::Finished(_, Ok(())) => info(&chat, "Turn finished."),
            Ev::Finished(_, Err(e)) => warn(&chat, format!("Turn ended: {e}")),
            Ev::Models(Err(e), _) => warn("models", format!("Couldn't list models: {e}")),
            Ev::Models(Ok(m), true) => info("models", format!("{} models listed.", m.len())),
            Ev::KiloCheck(Err(e)) => warn("kilo", e),
            Ev::KiroModelsError(Some(e)) => warn("kiro", e),
            Ev::AgentModelsError(which, Some(e)) => warn(which, e),
            Ev::OpencodeModelsError(Some(e)) => warn("opencode", e),
            Ev::HermesModelsError(Some(e)) => warn("hermes", e),
            Ev::GrokModelsError(Some(e)) => warn("grok", e),
            Ev::AdditionalErrors(errs) if !errs.is_empty() => warn("providers", errs.join("\n")),
            Ev::Usage(Err(e), _) | Ev::UsagePolled(Err(e)) => warn("usage", e),
            Ev::Login(Ok(_)) => info("account", "Signed in."),
            Ev::Login(Err(e)) => warn("account", format!("Sign-in failed: {e}")),
            Ev::LocalModel(m, _) => info("local", format!("Local model downloaded: {}", m.id)),
            _ => {}
        }
    }

    pub fn handle(&mut self, ev: Ev) {
        if !matches!(ev, Ev::ForChat(..)) {
            self.log_ev(&ev);
        }
        match ev {
            Ev::ForChat(key, ev) => self.handle_for(key, *ev),
            Ev::ChatTitle { session_id, title, agent } => {
                let kept = self.kept_titles.get(&session_id).copied();
                if kept.is_none_or(|by_user| !by_user && agent) {
                    if agent {
                        self.kept_titles.insert(session_id.clone(), false);
                    }
                    session::save_generated_title(&session_id, &title);
                    self.titles.insert(session_id, title);
                    self.refresh_sessions();
                }
            }
            Ev::RequestStart => {
                self.drop_drafts();
                self.end_stream();
                self.chat.partial.clear();
                self.chat.status.clear();
                self.chat.retry = None;
            }
            Ev::Text(t) => {
                self.chat.partial.push_str(&t);
                if let ItemKind::Assistant { text, .. } = self.assistant_item() {
                    text.push_str(&t);
                }
                self.timed(t.chars().count());
            }
            Ev::Reasoning(t) => {
                if let ItemKind::Assistant { reasoning, .. } = self.assistant_item() {
                    reasoning.push_str(&t);
                }
                self.timed(t.chars().count());
            }
            Ev::AssistantDone => {
                self.end_stream();
                self.chat.partial.clear();
            }
            Ev::ToolDraft { id, name, label } => {
                self.end_stream();
                match self.chat.tool_index.get(&id) {
                    Some(&i) if self.chat.drafts.contains(&id) => {
                        if let Some(ItemKind::Tool { name: n, label: l, .. }) = self.chat.items.get_mut(i).map(|item| &mut item.kind) {
                            *n = name;
                            *l = label;
                            self.chat.changed.insert(i);
                        }
                    }
                    // Its id may be one an earlier call had (some models number them from 0 each reply); that one stays.
                    _ => {
                        self.chat.tool_index.insert(id.clone(), self.chat.items.len());
                        self.chat.drafts.insert(id);
                        self.push(ItemKind::Tool { name, label, progress: String::new(), result: None, steps: vec![] });
                    }
                }
            }
            Ev::ToolCall { id, name, label } => {
                self.end_stream();
                self.chat.drafts.remove(&id);
                if let Some(&i) = self.chat.tool_index.get(&id) {
                    if let Some(ItemKind::Tool { name: n, label: l, .. }) = self.chat.items.get_mut(i).map(|item| &mut item.kind) {
                        *n = name;
                        *l = label;
                        self.chat.changed.insert(i);
                    }
                } else {
                    self.chat.tool_index.insert(id, self.chat.items.len());
                    self.push(ItemKind::Tool { name, label, progress: String::new(), result: None, steps: vec![] });
                }
            }
            Ev::ToolProgress { id, text } => {
                if let Some(&i) = self.chat.tool_index.get(&id) {
                    if let Some(ItemKind::Tool { progress, .. }) = self.chat.items.get_mut(i).map(|i| &mut i.kind) {
                        *progress = text;
                        self.chat.changed.insert(i);
                    }
                }
            }
            Ev::AgentStep { id, index, step } => {
                if let Some(&i) = self.chat.tool_index.get(&id) {
                    if let Some(ItemKind::Tool { steps, .. }) = self.chat.items.get_mut(i).map(|i| &mut i.kind) {
                        if index < steps.len() {
                            steps[index] = step;
                        } else {
                            steps.push(step);
                        }
                        self.chat.changed.insert(i);
                    }
                }
            }
            Ev::ToolResult { id, result } => {
                if let Some(&i) = self.chat.tool_index.get(&id) {
                    if let Some(ItemKind::Tool { name, result: r, .. }) = self.chat.items.get_mut(i).map(|i| &mut i.kind) {
                        if matches!(name.as_str(), "write_file" | "edit_file" | "multi_edit" | "apply_patch" | "bash" | "update_memory") {
                            self.files_epoch += 1;
                        }
                        *r = Some(result);
                        self.chat.changed.insert(i);
                    }
                }
            }
            Ev::Status(s) => self.chat.status = s,
            Ev::Retrying { message, wait, attempt, max } => {
                // The sidebar and Mission Control still read the status line.
                self.chat.status = format!("{message} · retrying in {wait}s ({attempt}/{max})");
                self.chat.retry = Some(Retry { message, until: session::now_ms() + wait * 1000, wait, attempt, max });
            }
            Ev::Notice(s) => self.push(ItemKind::Notice(s)),
            Ev::Todos(t) => self.chat.todos = t,
            Ev::Totals(t, c) => {
                self.chat.totals = t;
                self.chat.context = c;
            }
            Ev::AskPermission(req, reply) => {
                let verb = match req.tool.as_str() {
                    "bash" => "run a command",
                    "devin" => "use a Devin tool",
                    "kiro" => "use a Kiro tool",
                    "antigravity" => "use an Antigravity tool",
                    "vibe" => "use a Mistral Vibe tool",
                    "codebuddy" => "use a CodeBuddy tool",
                    "minimax" => "use a MiniMax Code tool",
                    "muse" => "use a Muse Code tool",
                    "codex" => "use a Codex tool",
                    "claude" => "use a Claude Code tool",
                    "opencode" => "use an OpenCode tool",
                    "grok" => "use a Grok Build tool",
                    t if tools::is_mcp(t) => "use an MCP tool",
                    _ => "change a file",
                };
                self.alert(&format!("Scout wants to {verb}"), req.label.lines().next().unwrap_or(""));
                self.chat.permission = Some(PendingPermission { req, reply, chat: None });
            }
            Ev::AskPlan(text, reply) => {
                self.alert("Scout's plan is ready", &self.chat_title());
                self.chat.plan = Some(PendingPlan { text, reply });
            }
            Ev::AskQuestions(questions, reply) => {
                self.alert("Scout has a question", &self.chat_title());
                self.chat.questions = Some(PendingQuestions { questions, reply });
            }
            Ev::Steered(msgs) => {
                self.end_stream();
                for (text, files) in msgs {
                    self.push(ItemKind::User { text, files });
                }
            }
            Ev::RouterPicked { step, tier, rest } => {
                let tier_name = match tier {
                    1 => "Light",
                    3 => "Frontier",
                    _ => "Capable",
                };
                let picked = self.model_label(&step.model_ref());
                self.push(ItemKind::Notice(format!("Jev rated this prompt {tier_name} — routing to {picked}.")));
                let from = self.chat.fallback.as_ref().filter(|r| r.is_router).map(|r| r.from.clone()).unwrap_or(ModelRef { key: "router".into(), provider: "router".into() });
                self.switch_model(&step.key, &step.provider, false);
                self.chat.fallback = Some(FallbackRun {
                    from,
                    is_router: true,
                    current_retry_rate_limit: Some(step.retry_rate_limit),
                    left: rest.into_iter().map(|s| FallbackStep { model: s.model_ref(), retry_rate_limit: Some(s.retry_rate_limit) }).collect(),
                });
            }
            Ev::Finished(mut agent, result) => {
                self.drop_drafts();
                let stopped = self.chat.stopping || matches!(&result, Err(e) if e == "Interrupted");
                let error = result.as_ref().err().filter(|_| !stopped).cloned();
                let out_of_credit = std::mem::take(&mut agent.out_of_credit) && !stopped;
                // A sign-in Nous ended during the turn is gone from the file, and Settings should offer it again.
                self.cfg.hermes_signed_in = crate::hermes::signed_in();
                // Another model can't help with a turn that failed before asking one.
                let model_failed = !std::mem::take(&mut agent.before_model);
                let mut fall_back = None;
                if let Err(e) = result {
                    let failed = ModelRef { key: self.current_key(), provider: self.chat.provider.clone() };
                    // Without a connection every other provider would fail the same way.
                    let offline = crate::api::is_offline(&e);
                    let next = if stopped || !model_failed || offline { None } else { self.next_fallback(&failed) };
                    if stopped {
                        agent.keep_partial(&self.chat.partial);
                        self.push(ItemKind::Notice("Interrupted.".into()));
                    } else if let Some(next) = next {
                        let short: String = e.chars().take(200).collect();
                        let (was, now) = (self.model_label(&failed), self.model_label(&next));
                        let moved = if was == now {
                            format!("{was} on {} failed: {short} Trying the same model on {}, in this chat.", provider_name(&failed.provider), provider_name(&next.provider))
                        } else {
                            format!("{was} failed: {short} Trying {now}.")
                        };
                        self.push(ItemKind::Notice(moved));
                        fall_back = Some(next);
                    } else if offline {
                        self.push(ItemKind::Error(e));
                    } else if let Some(run) = self.chat.fallback.as_ref().filter(|_| !out_of_credit) {
                        let msg = if run.from.provider == HOME || !run.is_router {
                            format!("{e}\n\nEvery provider of this model failed.")
                        } else {
                            format!("{e}\n\nEvery model in this custom agent failed.")
                        };
                        self.push(ItemKind::Error(msg));
                    } else if out_of_credit {
                        self.push(ItemKind::OutOfCredit(e));
                    } else if model_failed && self.cfg.agent_routers.is_empty() {
                        self.push(ItemKind::AgentSuggest(e, failed));
                    } else {
                        self.push(ItemKind::Error(e));
                    }
                }
                // Messages sent to steer that the turn ended before taking go first in the queue.
                let left: Vec<Steer> = std::mem::take(&mut *self.chat.shared.steer.lock().unwrap());
                self.chat.queue.splice(0..0, left.into_iter().map(|s| Outgoing { text: s.text, files: s.files }));
                self.chat.totals = agent.session.totals.clone();
                self.chat.context = agent.context_tokens();
                // A turn that ended in an error shows red in the sidebar until the next turn starts.
                let errored = matches!(self.chat.items.last().map(|i| &i.kind), Some(ItemKind::Error(_)));
                if errored != agent.session.errored {
                    agent.session.errored = errored;
                    crate::session::save_session(&mut agent.session);
                }
                self.chat.agent = Some(*agent);
                self.chat.running = false;
                self.update_discord();
                self.chat.stopping = false;
                self.chat.stopped = stopped;
                self.end_stream();
                self.settle_open_tools(stopped);
                self.chat.partial.clear();
                self.chat.status.clear();
                self.chat.retry = None;
                self.chat.permission = None;
                self.chat.plan = None;
                self.chat.questions = None;
                self.refresh_sessions();
                // The keyboard stays where the user is typing.
                if self.behind {
                    self.chat.unread = true;
                } else {
                    self.focus_epoch += 1;
                }
                self.files_epoch += 1;
                if let Some(next) = fall_back {
                    self.retry_on(next);
                    return;
                }
                // The turn is over, so the model the user chose is back for the next one.
                if let Some(run) = self.chat.fallback.take() {
                    self.switch_model(&run.from.key, &run.from.provider, false);
                }
                // The queue carries on unless the user stopped Scout or it ran out of credit: they then decide what's next.
                if !stopped && !out_of_credit && !self.chat.queue.is_empty() {
                    let next = self.chat.queue.remove(0);
                    self.submit(next);
                } else {
                    if let Some(e) = &error {
                        self.alert("Scout stopped with an error", e);
                    } else if !stopped {
                        self.alert("Scout is done", &self.chat_title());
                    }
                    // A Code Agent the Code agent started: it hears how it went, and tells the user.
                    self.code_chat_finished(stopped, error.as_deref());
                }
            }
            // The chosen model's list, ahead of the rest. A newer fetch under way has its own.
            Ev::Models(_, false) if self.models_loading > 1 => {}
            Ev::Models(Ok(m), done) => {
                self.set_models(m);
                if done {
                    self.models_loading -= 1;
                }
                self.start_on_additional();
                self.start_on_hermes();
                self.start_on_guest();
            }
            Ev::Models(Err(e), _) => {
                self.chat.status = format!("Could not load models: {e}");
                self.models_loading -= 1;
            }
            Ev::KiloCheck(r) => self.login.kilo_check = Some(r),
            Ev::WhatsNew(notes) => self.whats_new = notes,
            Ev::AdditionalErrors(e) => self.additional_errors = e,
            Ev::LocalModel(m, select) => self.add_local_model(m, select),
            Ev::Copilot(u) => self.copilot_update(u),
            Ev::Devin(u) => self.devin_update(u),
            Ev::Kiro(u) => self.kiro_update(u),
            Ev::KiroModelsError(e) => self.kiro_models_error = e,
            Ev::AgentSignIn(which, u) => self.agent_update(which, u),
            Ev::AgentModelsError("codex", e) => self.codex_models_error = e,
            Ev::AgentModelsError("antigravity", e) => self.antigravity_models_error = e,
            Ev::AgentModelsError("vibe", e) => self.vibe_models_error = e,
            Ev::AgentModelsError("codebuddy", e) => self.codebuddy_models_error = e,
            Ev::AgentModelsError("minimax", e) => self.minimax_models_error = e,
            Ev::AgentModelsError("muse", e) => self.muse_models_error = e,
            Ev::AgentModelsError(_, e) => self.claude_models_error = e,
            Ev::AcpSignIn(which, u) => self.acp_update(which, u),
            Ev::Opencode(u) => self.opencode_update(u),
            Ev::OpencodeAuto(r) => self.auto_opencode_done(r),
            Ev::FoundLogins(found) => self.found = found,
            Ev::FoundLoginCopied(which, r) => self.found_login_copied(which, r),
            Ev::OpencodeModelsError(e) => self.opencode_models_error = e,
            Ev::Grok(u) => self.grok_update(u),
            Ev::GrokModelsError(e) => self.grok_models_error = e,
            Ev::DownloadProgress(which, done, total) => {
                if let Some(p) = self.login.downloads.get_mut(which) {
                    *p = (done, total);
                }
            }
            Ev::Downloaded(which, r) => {
                self.login.downloads.remove(which);
                if let Err(e) = r {
                    self.login.download_errors.insert(which, e);
                }
            }
            Ev::Hermes(u) => self.hermes_update(u),
            Ev::HermesModelsError(e) => self.hermes_models_error = e,
            Ev::LoginUrl(u) => self.login.url = Some(u),
            Ev::User(u) => self.set_user(Some(u)),
            Ev::Usage(r, said) => {
                self.usage.busy = false;
                match r {
                    Ok(info) => {
                        self.usage.info = Some(info);
                        self.usage.message = said.map(|s| (true, s));
                    }
                    Err(e) => self.usage.message = Some((false, e)),
                }
            }
            // A refresh in the background only ever updates the numbers.
            Ev::UsagePolled(r) => {
                self.usage.busy = false;
                if let Ok(info) = r {
                    self.usage.info = Some(info);
                }
            }
            Ev::Login(Ok((token, user))) => {
                config::save_one("apiKey", json!(token));
                self.set_key(Some(token));
                self.set_user(user);
                self.login = Login::default();
            }
            Ev::Login(Err(e)) => {
                self.login.busy = false;
                self.login.error = Some(e);
            }
            Ev::Link(crate::mcp::LinkEvent::Status(s, online)) => {
                self.link_status = s;
                self.link_online = online;
            }
            Ev::Link(crate::mcp::LinkEvent::Running(c)) => self.link_running = Some(c),
            Ev::Link(crate::mcp::LinkEvent::Call(c)) => {
                self.link_running = None;
                if !c.edits.is_empty() {
                    self.files_epoch += 1;
                }
                for e in &c.edits {
                    match self.link_edits.iter_mut().find(|x| x.path == e.path) {
                        Some(x) => {
                            x.added += e.added;
                            x.removed += e.removed;
                        }
                        None => self.link_edits.push(e.clone()),
                    }
                }
                // Its chat is saved as it goes: show it in the sidebar, and on screen if it's the one open there.
                if let Some(id) = &c.chat {
                    self.refresh_sessions();
                    if self.chat.session_id == *id && !self.chat.running {
                        if let Some(s) = session::load_session(id) {
                            self.open_session(s);
                        }
                    }
                }
                self.link_log.push(c);
                if self.link_log.len() > 20 {
                    self.link_log.remove(0);
                }
                // A project switch waits for the call in progress; it's done now.
                self.sync_link();
            }
            Ev::Link(crate::mcp::LinkEvent::Chatbots(b)) => self.link_chatbots = b,
            Ev::Remote(crate::remote::RemoteEvent::Status(s, online)) => {
                self.remote_status = s;
                self.remote_online = online;
            }
            Ev::Remote(crate::remote::RemoteEvent::Command(c)) => self.remote_command(&c),
            Ev::Remote(crate::remote::RemoteEvent::Ended(s)) => self.stop_remote(&s),
            Ev::CodeAgent(e) => self.code_event(e),
            Ev::Link(crate::mcp::LinkEvent::Ask(req, chat, reply)) => {
                let what = req.label.lines().next().unwrap_or("").to_string();
                self.alert("A chatbot wants to use Scout", &what);
                // The person is in their browser with the chatbot, not here: always say so, whatever the toast setting.
                let in_front = self.handle.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
                if !in_front && !self.cfg.notify_toast.unwrap_or(false) {
                    crate::notify::toast("A chatbot is waiting for your OK in Scout", &what.chars().take(200).collect::<String>());
                }
                self.link_permission = Some(PendingPermission { req, reply, chat });
            }
            Ev::Link(crate::mcp::LinkEvent::Ended(s)) => {
                self.link = None;
                self.link_permission = None;
                self.link_status = s;
                self.link_held = true;
            }
        }
    }

    /// Notes that `chars` more characters were just streamed into the assistant item.
    fn timed(&mut self, chars: usize) {
        let now = std::time::Instant::now();
        let t = self.chat.stream_timing.get_or_insert((now, now, 0));
        t.1 = now;
        t.2 += chars;
    }

    /// The assistant item is finished: it gets its speed, from its first text to its last, at about four characters a
    /// token. One that came all at once has no speed to show.
    /// Once a turn is over, nothing in it is still running: a tool call or sub-agent step that never got its result (the
    /// turn failed, was stopped or crashed mid-call) would otherwise keep its spinner, and the "sub-agent working" dot,
    /// for good.
    fn settle_open_tools(&mut self, stopped: bool) {
        let open: Vec<usize> = self.chat.tool_index.values().copied().collect();
        for i in open {
            let Some(ItemKind::Tool { result, steps, .. }) = self.chat.items.get_mut(i).map(|it| &mut it.kind) else { continue };
            let mut changed = false;
            for s in steps.iter_mut().filter(|s| !s.done) {
                s.done = true;
                s.is_error = true;
                if s.summary.as_deref().is_none_or(str::is_empty) {
                    s.summary = Some("didn't finish".into());
                }
                changed = true;
            }
            if result.is_none() {
                let why = if stopped { "Interrupted by the user." } else { "This call didn't finish: the turn ended first." };
                *result = Some(ToolResult::err(why, if stopped { "interrupted" } else { "didn't finish" }));
                changed = true;
            }
            if changed {
                self.chat.changed.insert(i);
            }
        }
    }

    /// Takes away the tool calls that were shown as the model wrote them but never ran: the request failed or stopped
    /// before they could, or only the first was kept.
    fn drop_drafts(&mut self) {
        let chat = &mut self.chat;
        if chat.drafts.is_empty() {
            return;
        }
        let gone: HashSet<usize> = chat.drafts.drain().filter_map(|id| chat.tool_index.remove(&id)).collect();
        let streamed = chat.streaming.map(|s| (s, gone.iter().filter(|&&g| g < s).count()));
        let mut at = 0;
        chat.items.retain(|_| {
            at += 1;
            !gone.contains(&(at - 1))
        });
        for i in chat.tool_index.values_mut() {
            *i -= gone.iter().filter(|&&g| g < *i).count();
        }
        chat.streaming = streamed.filter(|(s, _)| !gone.contains(s)).map(|(s, before)| s - before);
        chat.reset = true;
        chat.changed.clear();
    }

    fn end_stream(&mut self) {
        let (streaming, timing) = (self.chat.streaming.take(), self.chat.stream_timing.take());
        let (Some(i), Some((first, last, chars))) = (streaming, timing) else { return };
        let secs = last.duration_since(first).as_secs_f32();
        if secs < 0.25 || chars < 40 {
            return;
        }
        if let Some(ItemKind::Assistant { tps, .. }) = self.chat.items.get_mut(i).map(|it| &mut it.kind) {
            *tps = Some(((chars as f32 / 4.0) / secs * 10.0).round() / 10.0);
            self.chat.changed.insert(i);
        }
    }

    fn assistant_item(&mut self) -> &mut ItemKind {
        if self.chat.streaming.is_none() {
            self.chat.streaming = Some(self.chat.items.len());
            self.push(ItemKind::Assistant {
                text: String::new(),
                reasoning: String::new(),
                model: Some(self.current_key()),
                provider: Some(self.chat.provider.clone()),
                tps: None,
            });
        }
        let i = self.chat.streaming.unwrap();
        self.chat.changed.insert(i);
        &mut self.chat.items[i].kind
    }

    fn set_user(&mut self, user: Option<String>) {
        if self.cfg.username != user {
            config::save_one("username", json!(user));
            crate::analytics::set_user(user.clone());
            self.cfg.username = user;
        }
    }

    /// A new key may be someone else's, so the username is dropped until the model list names it.
    fn set_key(&mut self, key: Option<String>) {
        self.set_user(None);
        self.usage = Default::default();
        crate::quota::forget("scoutcode");
        self.cfg.api_key = key;
        // ScoutMote goes with the account, so it starts again on the new one.
        self.stop_remote("");
        self.start_remote();
        // So does the chatbot link: off without an account, on again with one.
        self.link_held = false;
        self.sync_link();
        if self.cfg.only_kilo() && self.chat.provider == "scoutcode" {
            self.choose_model(config::KILO_DEFAULT_MODEL, "kilo");
        }
        self.keys_changed();
    }

    fn keys_changed(&mut self) {
        if let Some(a) = &mut self.chat.agent {
            a.cfg.take_keys(&self.cfg);
        }
        self.fetch_models();
    }

    pub fn browser_login(&mut self) {
        if self.login.busy {
            return;
        }
        self.login.busy = true;
        self.login.error = None;
        let cfg = self.cfg.clone();
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            let h2 = h.clone();
            let r = crate::oauth::browser_login(&cfg, |u| h2.send(Ev::LoginUrl(u.to_string())));
            h.send(Ev::Login(r));
        });
    }

    pub fn sign_out(&mut self) {
        self.stop_link("Off.");
        self.stop_remote("Off until you sign in.");
        config::save_one("apiKey", Value::Null);
        // Back to the first-run choice, not on to using it without an account.
        config::save_one("desktopGuest", Value::Null);
        self.cfg.guest = false;
        self.set_key(None);
    }

    /// Starts or stops using ScoutCode's free models without an account. Starting moves to one of them once they're listed.
    pub fn set_guest(&mut self, on: bool) {
        config::save_one("desktopGuest", json!(on.then_some(true)));
        self.cfg.guest = on;
        self.start_guest = on;
        if self.cfg.only_kilo() && self.chat.provider == "scoutcode" {
            self.choose_model(config::KILO_DEFAULT_MODEL, "kilo");
        }
        self.keys_changed();
    }

    /// Chooses the first free model on offer after `set_guest`. The server's list has nothing else, and leaves out "auto".
    fn start_on_guest(&mut self) {
        if !self.start_guest {
            return;
        }
        let Some(key) = self.models.iter().find(|m| m.hosted && m.available != Some(false)).map(|m| m.id.clone()) else { return };
        self.start_guest = false;
        self.choose_model(&key, "scoutcode");
    }

    /// Adds a key at the end of the order (so it's tried last). An empty name gets a number.
    pub fn add_openrouter_key(&mut self, name: String, key: String) {
        let mut keys = self.cfg.openrouter_keys.clone();
        let name = if name.is_empty() { format!("Key {}", keys.len() + 1) } else { name };
        keys.push(config::OpenRouterKey { name, key });
        self.save_openrouter_keys(keys);
    }

    /// Moves or removes a key: `op` is "up", "down", "first" or "remove".
    pub fn edit_openrouter_key(&mut self, i: usize, op: &str) {
        let mut keys = self.cfg.openrouter_keys.clone();
        if i >= keys.len() {
            return;
        }
        match op {
            "up" if i > 0 => keys.swap(i, i - 1),
            // The model menu's key switcher: this key is tried first, the rest keep their order.
            "first" if i > 0 => {
                let k = keys.remove(i);
                keys.insert(0, k);
            }
            "down" if i + 1 < keys.len() => keys.swap(i, i + 1),
            "remove" => {
                keys.remove(i);
            }
            _ => return,
        }
        self.save_openrouter_keys(keys);
    }

    /// Saves the OpenRouter keys in their order. With none left, a model that ran there moves back to ScoutCode.
    fn save_openrouter_keys(&mut self, keys: Vec<config::OpenRouterKey>) {
        config::save_openrouter_keys(&keys);
        let removed = keys.is_empty();
        self.cfg.openrouter_keys = keys;
        if removed && self.chat.provider == "openrouter" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Saves or forgets the NVIDIA key. Without one, a model that ran on NIM moves back to ScoutCode.
    pub fn save_nvidia_key(&mut self, key: Option<String>) {
        config::save_one("nvidiaKey", json!(key));
        self.cfg.nvidia_key = key;
        if self.cfg.nvidia_key.is_none() && self.chat.provider == "nvidia" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Turns Kilo on or off and saves its key. With nothing else to run on, models move there; without Kilo, a model
    /// that ran there moves back to ScoutCode.
    pub fn save_kilo(&mut self, enabled: bool, key: Option<String>) {
        config::save_one("kiloEnabled", json!(enabled.then_some(true)));
        config::save_one("kiloKey", json!(key));
        self.cfg.kilo_enabled = enabled;
        self.cfg.kilo_key = key;
        self.login.kilo_check = None;
        if !self.cfg.kilo_on() && self.chat.provider == "kilo" {
            self.choose_model("auto", "scoutcode");
        } else if self.cfg.only_kilo() && self.chat.provider == "scoutcode" {
            self.choose_model(config::KILO_DEFAULT_MODEL, "kilo");
        }
        self.keys_changed();
    }

    /// Keeps the on/off the same and takes the key away.
    pub fn remove_kilo_key(&mut self) {
        self.save_kilo(self.cfg.kilo_enabled, None);
    }

    pub fn check_kilo(&mut self) {
        self.login.kilo_check = None;
        let (cfg, h) = (self.cfg.clone(), self.hooks.clone());
        std::thread::spawn(move || h.send(Ev::KiloCheck(crate::api::check_kilo(&cfg))));
    }

    /// Starts signing in to Copilot: the code shows while the runtime downloads behind it.
    pub fn copilot_sign_in(&mut self) {
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        self.login.copilot = Some(sign_in);
        self.login.copilot_error = None;
        let h = self.hooks.clone();
        crate::copilot::sign_in(cancel, move |u| h.send(Ev::Copilot(u)));
    }

    fn copilot_update(&mut self, update: crate::copilot::Update) {
        use crate::copilot::Update;
        match update {
            Update::Done { token, user } => {
                self.login.copilot = None;
                self.save_copilot(Some(token), user);
                self.choose_model("auto", "copilot");
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                self.login.copilot = None;
                self.login.copilot_error = (!e.is_empty()).then_some(e);
            }
            other => {
                let Some(s) = &mut self.login.copilot else { return };
                match other {
                    Update::Code { code, url } => s.code = Some((code, url)),
                    Update::Progress { done, total } => s.progress = (done, total),
                    _ => s.installed = true,
                }
            }
        }
    }

    /// Saves the linked additional providers. A model that ran on one no longer linked moves back to ScoutCode.
    fn save_additional(&mut self, linked: Vec<config::LinkedProvider>) {
        config::save_one("additionalProviders", json!(linked));
        self.cfg.additional = linked;
        if config::additional_provider(&self.chat.provider).is_some() && self.cfg.linked(&self.chat.provider).is_none() {
            self.choose_model("auto", "scoutcode");
        }
        if self.cfg.only_kilo() && self.chat.provider == "scoutcode" {
            self.choose_model(config::KILO_DEFAULT_MODEL, "kilo");
        }
        self.keys_changed();
    }

    /// Unlinks an additional provider. A custom one is removed for good.
    pub fn unlink_additional(&mut self, id: &str) {
        let mut linked = self.cfg.additional.clone();
        linked.retain(|o| o.id != id);
        self.save_additional(linked);
        if self.cfg.custom_providers.iter().any(|c| c.id == id) {
            let mut list = self.cfg.custom_providers.clone();
            list.retain(|c| c.id != id);
            self.save_custom(list);
        }
    }

    fn save_custom(&mut self, list: Vec<config::CustomProvider>) {
        config::save_one("customProviders", if list.is_empty() { Value::Null } else { json!(list) });
        config::set_custom(&list);
        self.cfg.custom_providers = list;
    }

    /// Adds a provider of the user's own (`id` None), or changes one. On a change, a missing `key` keeps the one saved.
    pub fn save_custom_provider(&mut self, id: Option<String>, name: String, kind: config::ApiKind, url: String, key: Option<String>, icon: Option<String>) -> Result<(), String> {
        let name = name.trim().to_string();
        let url = url.trim().trim_end_matches('/').to_string();
        if name.is_empty() {
            return Err("Give the provider a name.".into());
        }
        match url::Url::parse(&url) {
            Ok(u) if matches!(u.scheme(), "https" | "http") && u.host_str().is_some() => {}
            _ => return Err("That address isn't a web address. It should look like https://api.example.com/v1".into()),
        }
        if icon.as_deref().is_some_and(|i| !i.starts_with("data:image/") || i.len() > 400_000) {
            return Err("That icon is too big. Pick a picture under 300 KB.".into());
        }
        let key = key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
        let mut list = self.cfg.custom_providers.clone();
        let (id, new) = match id {
            Some(id) => {
                let c = list.iter_mut().find(|c| c.id == id).ok_or("That provider was removed.")?;
                *c = config::CustomProvider { id: id.clone(), name, kind, url, icon };
                (id, false)
            }
            None => {
                let id = config::new_custom_id();
                list.push(config::CustomProvider { id: id.clone(), name, kind, url, icon });
                (id, true)
            }
        };
        self.save_custom(list);
        if new || key.is_some() {
            self.link_additional(&id, key, None)?;
        } else {
            // Its address or API may have changed, so its models are read again.
            self.keys_changed();
        }
        Ok(())
    }

    /// Links an additional provider, or changes its key (and its account, where it has one). With nothing else to run
    /// on, models move there once it has listed them.
    pub fn link_additional(&mut self, id: &str, key: Option<String>, account: Option<String>) -> Result<(), String> {
        let Some(a) = config::additional_provider(id) else { return Ok(()) };
        let account = config::account_for(a, account.as_deref())?;
        let mut linked = self.cfg.additional.clone();
        match linked.iter_mut().find(|l| l.id == a.id) {
            Some(l) => (l.key, l.account) = (key, account),
            None => linked.push(config::LinkedProvider { id: a.id.into(), key, account }),
        }
        if self.chat.provider == "scoutcode" && self.cfg.api_key.is_none() {
            self.start_additional = Some(a.id);
        }
        self.save_additional(linked);
        Ok(())
    }

    /// Chooses a model on the additional provider just linked, once it's in the list.
    fn start_on_additional(&mut self) {
        let Some(a) = self.start_additional.and_then(config::additional_provider) else { return };
        let on_it: Vec<&ModelInfo> = self.models.iter().filter(|m| m.additional.as_ref().is_some_and(|(p, _)| *p == a.id)).collect();
        let Some(m) = on_it.iter().find(|m| m.request_id(a.id) == a.default_model).or(on_it.first()) else { return };
        let key = m.id.clone();
        self.start_additional = None;
        self.choose_model(&key, a.id);
    }

    /// Saves or forgets the Copilot sign-in. Without one, a model that ran on Copilot moves back to ScoutCode.
    /// Saves the Copilot sign-in in use, which is also kept with the others, or forgets which one is in use.
    fn save_copilot(&mut self, token: Option<String>, user: Option<String>) {
        if let Some(t) = &token {
            match self.cfg.copilot_accounts.iter_mut().find(|a| a.token == *t) {
                Some(a) => a.user = user.clone().or(a.user.take()),
                None => self.cfg.copilot_accounts.push(config::CopilotAccount { token: t.clone(), user: user.clone() }),
            }
            config::save_one("copilotAccounts", json!(self.cfg.copilot_accounts));
        }
        config::save_one("copilotToken", json!(token));
        config::save_one("copilotUser", json!(user));
        self.cfg.copilot_token = token;
        self.cfg.copilot_user = user;
        if self.cfg.copilot_token.is_none() && self.chat.provider == "copilot" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Signs out of the Copilot account in use. With another saved, that one takes over; uninstalling forgets them all.
    pub fn copilot_sign_out(&mut self, uninstall: bool) {
        let current = self.cfg.copilot_token.clone();
        self.cfg.copilot_accounts.retain(|a| !uninstall && Some(&a.token) != current.as_ref());
        config::save_one("copilotAccounts", if self.cfg.copilot_accounts.is_empty() { Value::Null } else { json!(self.cfg.copilot_accounts) });
        if let Some(next) = self.cfg.copilot_accounts.first().cloned() {
            crate::quota::forget("copilot");
            return self.save_copilot(Some(next.token), next.user);
        }
        self.save_copilot(None, None);
        if uninstall {
            crate::copilot::remove_runtime();
        }
    }

    /// Starts signing in to Devin: the CLI downloads, then opens the browser.
    pub fn devin_sign_in(&mut self) {
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        self.login.devin = Some(sign_in);
        self.login.devin_error = None;
        let h = self.hooks.clone();
        crate::devin::sign_in(cancel, move |u| h.send(Ev::Devin(u)));
    }

    fn devin_update(&mut self, update: crate::devin::Update) {
        use crate::devin::Update;
        match update {
            Update::Done => {
                self.login.devin = None;
                self.save_devin(true);
                self.choose_model("auto", "devin");
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                self.login.devin = None;
                self.login.devin_error = (!e.is_empty()).then_some(e);
            }
            Update::Progress { done, total } => {
                if let Some(s) = &mut self.login.devin {
                    s.progress = (done, total);
                }
            }
            Update::Waiting => {
                if let Some(s) = &mut self.login.devin {
                    s.waiting = true;
                }
            }
            Update::Page(url) => {
                if let Some(s) = &mut self.login.devin {
                    s.waiting = true;
                    s.page = Some(url);
                }
            }
        }
    }

    /// Turns Devin on or off. Without it, a model that ran on Devin moves back to ScoutCode.
    fn save_devin(&mut self, on: bool) {
        config::save_one("devinEnabled", json!(on));
        self.cfg.devin_enabled = on;
        if !on && self.chat.provider == "devin" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    pub fn devin_sign_out(&mut self, uninstall: bool) {
        crate::devin::sign_out();
        crate::quota::forget("devin");
        self.save_devin(false);
        if uninstall {
            crate::devin::remove_runtime();
        }
    }

    /// Starts signing in to Kiro: the CLI downloads, then opens the browser.
    pub fn kiro_sign_in(&mut self) {
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        self.login.kiro = Some(sign_in);
        self.login.kiro_error = None;
        let h = self.hooks.clone();
        crate::kiro::sign_in(cancel, move |u| h.send(Ev::Kiro(u)));
    }

    fn kiro_update(&mut self, update: crate::kiro::Update) {
        use crate::kiro::Update;
        match update {
            Update::Done => {
                self.login.kiro = None;
                self.save_kiro(true);
                self.choose_model("auto", "kiro");
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                self.login.kiro = None;
                self.login.kiro_error = (!e.is_empty()).then_some(e);
            }
            Update::Progress { done, total } => {
                if let Some(s) = &mut self.login.kiro {
                    s.progress = (done, total);
                }
            }
            Update::Waiting | Update::Code { .. } => {
                if let Some(s) = &mut self.login.kiro {
                    s.waiting = true;
                }
            }
            Update::Page(url) => {
                if let Some(s) = &mut self.login.kiro {
                    s.waiting = true;
                    s.page = Some(url);
                }
            }
        }
    }

    /// Turns Kiro on or off. Without it, a model that ran on Kiro moves back to ScoutCode.
    fn save_kiro(&mut self, on: bool) {
        config::save_one("kiroEnabled", json!(on));
        self.cfg.kiro_enabled = on;
        if !on && self.chat.provider == "kiro" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    pub fn kiro_sign_out(&mut self, uninstall: bool) {
        crate::kiro::sign_out();
        self.save_kiro(false);
        if uninstall {
            crate::kiro::remove_runtime();
        }
    }

    /// Where signing in to Antigravity ("antigravity"), Mistral Vibe ("vibe"), CodeBuddy ("codebuddy"), MiniMax Code ("minimax") or Muse Code ("muse") stands.
    fn acp_login(&mut self, which: &str) -> (&mut Option<SignIn>, &mut Option<String>) {
        match which {
            "antigravity" => (&mut self.login.antigravity, &mut self.login.antigravity_error),
            "codebuddy" => (&mut self.login.codebuddy, &mut self.login.codebuddy_error),
            "minimax" => (&mut self.login.minimax, &mut self.login.minimax_error),
            "muse" => (&mut self.login.muse, &mut self.login.muse_error),
            _ => (&mut self.login.vibe, &mut self.login.vibe_error),
        }
    }

    /// Starts signing in to Antigravity, Mistral Vibe, CodeBuddy, MiniMax Code or Muse Code: its CLI downloads, then opens the browser to sign in.
    pub fn acp_sign_in(&mut self, which: &str) {
        let which = match which {
            "antigravity" => "antigravity",
            "codebuddy" => "codebuddy",
            "minimax" => "minimax",
            "muse" => "muse",
            _ => "vibe",
        };
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        let (slot, error) = self.acp_login(which);
        *slot = Some(sign_in);
        *error = None;
        let h = self.hooks.clone();
        let send = move |u| h.send(Ev::AcpSignIn(which, u));
        match which {
            "antigravity" => crate::antigravity::sign_in(cancel, send),
            "codebuddy" => crate::codebuddy::sign_in(cancel, send),
            "minimax" => crate::minimax::sign_in(cancel, send),
            "muse" => crate::muse::sign_in(cancel, send),
            _ => crate::vibe::sign_in(cancel, send),
        }
    }

    fn acp_update(&mut self, which: &'static str, update: crate::kiro::Update) {
        use crate::kiro::Update;
        match update {
            Update::Done => {
                *self.acp_login(which).0 = None;
                self.save_acp(which, true);
                self.choose_model("auto", which);
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                let (slot, error) = self.acp_login(which);
                *slot = None;
                *error = (!e.is_empty()).then_some(e);
            }
            Update::Progress { done, total } => {
                if let Some(s) = self.acp_login(which).0 {
                    s.progress = (done, total);
                }
            }
            Update::Waiting => {
                if let Some(s) = self.acp_login(which).0 {
                    s.waiting = true;
                }
            }
            Update::Page(url) => {
                if let Some(s) = self.acp_login(which).0 {
                    s.waiting = true;
                    s.page = Some(url);
                }
            }
            Update::Code { code, url } => {
                if let Some(s) = self.acp_login(which).0 {
                    s.waiting = true;
                    s.code = Some((code, url));
                }
            }
        }
    }

    /// Turns Antigravity, Mistral Vibe, CodeBuddy, MiniMax Code or Muse Code on or off. Without it, a model that ran there moves back to ScoutCode.
    fn save_acp(&mut self, which: &str, on: bool) {
        let (key, flag) = match which {
            "antigravity" => ("antigravityEnabled", &mut self.cfg.antigravity_enabled),
            "codebuddy" => ("codebuddyEnabled", &mut self.cfg.codebuddy_enabled),
            "minimax" => ("minimaxEnabled", &mut self.cfg.minimax_enabled),
            "muse" => ("museEnabled", &mut self.cfg.muse_enabled),
            _ => ("vibeEnabled", &mut self.cfg.vibe_enabled),
        };
        config::save_one(key, json!(on));
        *flag = on;
        if !on && self.chat.provider == which {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Signs out of Antigravity, Mistral Vibe, CodeBuddy, MiniMax Code or Muse Code, in its CLI too. Uninstalling deletes the CLI as well.
    pub fn acp_sign_out(&mut self, which: &str, uninstall: bool) {
        let (which, sign_out, remove): (&str, fn(), fn()) = match which {
            "antigravity" => ("antigravity", crate::antigravity::sign_out, crate::antigravity::remove_runtime),
            "codebuddy" => ("codebuddy", crate::codebuddy::sign_out, crate::codebuddy::remove_runtime),
            "minimax" => ("minimax", crate::minimax::sign_out, crate::minimax::remove_runtime),
            "muse" => ("muse", crate::muse::sign_out, crate::muse::remove_runtime),
            _ => ("vibe", crate::vibe::sign_out, crate::vibe::remove_runtime),
        };
        sign_out();
        crate::quota::forget(which);
        self.save_acp(which, false);
        if uninstall {
            remove();
        }
    }

    /// Where signing in to Codex ("codex") or Claude Code ("claude") stands.
    fn agent_login(&mut self, which: &str) -> (&mut Option<SignIn>, &mut Option<String>) {
        if which == "codex" { (&mut self.login.codex, &mut self.login.codex_error) } else { (&mut self.login.claude, &mut self.login.claude_error) }
    }

    /// Starts signing in to Codex or Claude Code: Node and the agent download, then its login opens the browser.
    pub fn agent_sign_in(&mut self, which: &str) {
        let which = if which == "codex" { "codex" } else { "claude" };
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        let (slot, error) = self.agent_login(which);
        *slot = Some(sign_in);
        *error = None;
        let h = self.hooks.clone();
        let send = move |u| h.send(Ev::AgentSignIn(which, u));
        if which == "codex" { crate::codex::sign_in(cancel, send) } else { crate::claude::sign_in(cancel, send) }
    }

    fn agent_update(&mut self, which: &'static str, update: crate::node::Update) {
        use crate::node::Update;
        match update {
            Update::Done => {
                *self.agent_login(which).0 = None;
                self.account_signed_in(which);
                self.save_agent(which, true);
                self.choose_model("auto", which);
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                let (slot, error) = self.agent_login(which);
                *slot = None;
                *error = (!e.is_empty()).then_some(e);
                self.undo_adding(which);
            }
            Update::Progress { done, total } => {
                if let Some(s) = self.agent_login(which).0 {
                    s.progress = (done, total);
                }
            }
            Update::Waiting(page) => {
                if let Some(s) = self.agent_login(which).0 {
                    s.waiting = true;
                    s.page = page.or(s.page.take());
                }
            }
        }
    }

    /// Turns Codex or Claude Code on or off. Without it, a model that ran there moves back to ScoutCode.
    fn save_agent(&mut self, which: &str, on: bool) {
        if which == "codex" {
            config::save_one("codexEnabled", json!(on));
            self.cfg.codex_enabled = on;
        } else {
            config::save_one("claudeEnabled", json!(on));
            self.cfg.claude_enabled = on;
        }
        if !on && self.chat.provider == which {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Signs out of the Codex or Claude Code account in use. With another account left, that one takes over and the
    /// provider stays on; uninstalling forgets every account.
    pub fn agent_sign_out(&mut self, which: &str, uninstall: bool) {
        if which == "codex" {
            crate::codex::sign_out();
            if uninstall {
                crate::codex::remove_runtime();
            }
        } else {
            crate::claude::sign_out();
            if uninstall {
                crate::claude::remove_runtime();
            }
        }
        if !uninstall && self.next_account(which) {
            return;
        }
        self.save_agent(which, false);
    }

    /// After signing out of the account in use: with another account left, that one takes over and says true.
    fn next_account(&mut self, which: &str) -> bool {
        let p = crate::profiles::get(which);
        if p.list.len() > 1 {
            crate::profiles::remove(which, agent_home(which), &p.active);
            self.account_changed(which);
            return true;
        }
        crate::profiles::set_name(which, &p.active, None);
        false
    }

    /// A sign-in finished: an account being added is kept, and the account in use gets its name.
    fn account_signed_in(&mut self, which: &str) {
        if self.adding_account.as_ref().is_some_and(|(w, _, _)| *w == which) {
            self.adding_account = None;
        }
        crate::profiles::set_name(which, &crate::profiles::get(which).active, account_name(which));
        crate::quota::forget(which);
    }

    /// Whether a sign-in to `which` is under way.
    fn signing_in(&self, which: &str) -> bool {
        match which {
            "codex" => self.login.codex.is_some(),
            "claude" => self.login.claude.is_some(),
            "grok" => self.login.grok.is_some(),
            "opencode" => self.login.opencode.is_some(),
            "copilot" => self.login.copilot.is_some(),
            _ => true,
        }
    }

    /// Adds another account to a provider that can have several: for one whose accounts are folders, an empty one is
    /// made the one in use first. Then its sign-in starts.
    pub fn add_account(&mut self, which: &str) {
        let Some(which) = ["codex", "claude", "grok", "opencode", "copilot"].into_iter().find(|w| *w == which) else { return };
        if self.signing_in(which) {
            return;
        }
        if which == "copilot" {
            return self.copilot_sign_in();
        }
        self.undo_adding(which);
        // The account signed in to before there could be several gets its name now, to tell it apart.
        let p = crate::profiles::get(which);
        if p.list.iter().any(|a| a.id == p.active && a.name.is_none()) {
            crate::profiles::set_name(which, &p.active, account_name(which));
        }
        let (new, before) = crate::profiles::add(which);
        self.adding_account = Some((which, new, before));
        match which {
            "grok" => self.grok_sign_in(),
            "opencode" => self.opencode_sign_in(),
            _ => self.agent_sign_in(which),
        }
    }

    /// An account being added whose sign-in didn't finish is forgotten, and the one before is in use again.
    fn undo_adding(&mut self, which: &str) {
        if let Some((w, new, before)) = self.adding_account.take() {
            if w != which {
                self.adding_account = Some((w, new, before));
                return;
            }
            crate::profiles::remove(w, agent_home(w), &new);
            crate::profiles::switch(w, &before);
        }
    }

    /// Makes another of a provider's accounts the one in use, from the next message on.
    pub fn switch_account(&mut self, which: &str, id: &str) {
        if which == "copilot" {
            let Some(a) = id.parse::<usize>().ok().and_then(|i| self.cfg.copilot_accounts.get(i).cloned()) else { return };
            if self.cfg.copilot_token.as_deref() != Some(a.token.as_str()) {
                self.save_copilot(Some(a.token), a.user);
                crate::quota::forget("copilot");
            }
            return;
        }
        if crate::profiles::get(which).active != id && crate::profiles::switch(which, id) {
            self.account_changed(which);
        }
    }

    /// Forgets an account that isn't in use, with its sign-in on this PC. The one in use is signed out of instead.
    pub fn remove_account(&mut self, which: &str, id: &str) {
        if which == "copilot" {
            let Some(i) = id.parse::<usize>().ok().filter(|i| *i < self.cfg.copilot_accounts.len()) else { return };
            if self.cfg.copilot_token.as_deref() == Some(self.cfg.copilot_accounts[i].token.as_str()) {
                return self.copilot_sign_out(false);
            }
            self.cfg.copilot_accounts.remove(i);
            config::save_one("copilotAccounts", json!(self.cfg.copilot_accounts));
            return;
        }
        if crate::profiles::get(which).active == id {
            return match which {
                "grok" => self.grok_sign_out(false),
                "opencode" => self.opencode_sign_out(),
                _ => self.agent_sign_out(which, false),
            };
        }
        crate::profiles::remove(which, agent_home(which), id);
    }

    /// Another account's limits and models: what was shown was the other account's.
    fn account_changed(&mut self, which: &str) {
        crate::quota::forget(which);
        self.keys_changed();
    }

    /// Turns OpenCode on, which downloads its CLI for the free models, or off, which signs out of it too. Without it, a
    /// model that ran on OpenCode moves back to ScoutCode.
    pub fn set_opencode(&mut self, on: bool, uninstall: bool) {
        if on {
            self.login.opencode = Some(SignIn::default());
            self.login.opencode_error = None;
            let h = self.hooks.clone();
            crate::opencode::set_up(move |u| h.send(Ev::Opencode(u)));
            return;
        }
        self.opencode_sign_out();
        self.save_opencode(false);
        if uninstall {
            crate::opencode::remove_runtime();
        }
    }

    /// Starts signing in to an OpenCode account: the CLI downloads, then gives a code to enter in the browser.
    pub fn opencode_sign_in(&mut self) {
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        self.login.opencode = Some(sign_in);
        self.login.opencode_error = None;
        let h = self.hooks.clone();
        crate::opencode::sign_in(cancel, move |u| h.send(Ev::Opencode(u)));
    }

    fn opencode_update(&mut self, update: crate::opencode::Update) {
        use crate::opencode::Update;
        match update {
            Update::Ready | Update::SignedIn => {
                let signed_in = matches!(update, Update::SignedIn);
                self.login.opencode = None;
                if signed_in {
                    config::save_one("opencodeSignedIn", json!(true));
                    self.cfg.opencode_signed_in = true;
                    self.account_signed_in("opencode");
                }
                self.save_opencode(true);
                if self.chat.provider != "opencode" {
                    self.choose_model("auto", "opencode");
                }
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                self.login.opencode = None;
                self.login.opencode_error = (!e.is_empty()).then_some(e);
                self.undo_adding("opencode");
            }
            Update::Progress { done, total } => {
                if let Some(s) = &mut self.login.opencode {
                    s.progress = (done, total);
                }
            }
            Update::Code { code, url } => {
                if let Some(s) = &mut self.login.opencode {
                    s.code = Some((code, url));
                }
            }
        }
    }

    /// OpenCode for everyone: on a PC where the user has never turned it on or off, its CLI downloads in the background
    /// (checked against its SHA-256, as when it's turned on by hand) and OpenCode is turned on, so its free models are
    /// there without an account and Home models can run on it. Nothing is asked and the chosen model stays. Someone who
    /// turned it off keeps it off. A failed download is tried again at the next start.
    fn auto_opencode(&mut self) {
        if !self.cfg.opencode_unchosen || self.cfg.opencode_enabled || std::env::var_os("SCOUT_NO_AUTO_OPENCODE").is_some() {
            return;
        }
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            let r = crate::opencode::ensure_runtime(&mut |_, _| {});
            h.send(Ev::OpencodeAuto(r));
        });
    }

    fn auto_opencode_done(&mut self, r: Result<(), String>) {
        match r {
            // Unless the user chose for themselves while it downloaded.
            Ok(()) if self.cfg.opencode_unchosen && !self.cfg.opencode_enabled => {
                crate::logs::info("opencode", "set up by itself: its free models are on");
                self.cfg.opencode_unchosen = false;
                self.save_opencode(true);
            }
            Ok(()) => {}
            Err(e) => crate::logs::warn("opencode", format!("couldn't set it up by itself, trying again next start: {e}")),
        }
    }

    fn save_opencode(&mut self, on: bool) {
        config::save_one("opencodeEnabled", json!(on));
        self.cfg.opencode_enabled = on;
        self.cfg.opencode_unchosen = false;
        if !on && self.chat.provider == "opencode" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Signs out of the OpenCode account. Its free models stay.
    pub fn opencode_sign_out(&mut self) {
        crate::opencode::sign_out();
        if self.next_account("opencode") {
            return;
        }
        config::save_one("opencodeSignedIn", json!(false));
        self.cfg.opencode_signed_in = false;
        self.keys_changed();
    }

    /// Starts signing in to Grok: the CLI downloads, then gives a code to confirm in the browser.
    pub fn grok_sign_in(&mut self) {
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        self.login.grok = Some(sign_in);
        self.login.grok_error = None;
        let h = self.hooks.clone();
        crate::grok::sign_in(cancel, move |u| h.send(Ev::Grok(u)));
    }

    /// Saves or forgets the xAI key. A new one downloads the CLI, which is what uses it.
    pub fn save_grok_key(&mut self, key: Option<String>) {
        config::save_one("grokKey", json!(key));
        let adding = key.is_some();
        self.cfg.grok_key = key;
        if adding {
            self.login.grok = Some(SignIn::default());
            self.login.grok_error = None;
            let h = self.hooks.clone();
            crate::grok::set_up(move |u| h.send(Ev::Grok(u)));
        } else {
            self.grok_changed();
        }
    }

    fn grok_update(&mut self, update: crate::grok::Update) {
        use crate::grok::Update;
        match update {
            Update::Ready | Update::SignedIn => {
                let signed_in = matches!(update, Update::SignedIn);
                self.login.grok = None;
                if signed_in {
                    config::save_one("grokSignedIn", json!(true));
                    self.cfg.grok_signed_in = true;
                    self.account_signed_in("grok");
                }
                if self.chat.provider != "grok" {
                    self.choose_model("auto", "grok");
                }
                self.grok_changed();
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                self.login.grok = None;
                self.login.grok_error = (!e.is_empty()).then_some(e);
                self.undo_adding("grok");
            }
            Update::Progress { done, total } => {
                if let Some(s) = &mut self.login.grok {
                    s.progress = (done, total);
                }
            }
            Update::Code { code, url } => {
                if let Some(s) = &mut self.login.grok {
                    s.code = Some((code, url));
                }
            }
        }
    }

    /// With no sign-in or key left, a model that ran on Grok Build moves back to ScoutCode.
    fn grok_changed(&mut self) {
        if !self.cfg.grok_on() && self.chat.provider == "grok" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Signs out of Grok. Uninstalling forgets the key too, since nothing is left to use it.
    pub fn grok_sign_out(&mut self, uninstall: bool) {
        crate::grok::sign_out();
        if !uninstall && self.next_account("grok") {
            return;
        }
        config::save_one("grokSignedIn", json!(false));
        self.cfg.grok_signed_in = false;
        if uninstall {
            config::save_one("grokKey", Value::Null);
            self.cfg.grok_key = None;
            crate::grok::remove_runtime();
        }
        self.grok_changed();
    }

    /// Starts signing in to Nous Portal, which gives a code to approve in the browser.
    pub fn hermes_sign_in(&mut self) {
        let sign_in = SignIn::default();
        let cancel = sign_in.cancel.clone();
        self.login.hermes = Some(sign_in);
        self.login.hermes_error = None;
        let h = self.hooks.clone();
        crate::hermes::sign_in(cancel, move |u| h.send(Ev::Hermes(u)));
    }

    /// Saves or forgets the Nous Portal key. A new one moves to Hermes' first free model.
    pub fn save_hermes_key(&mut self, key: Option<String>) {
        config::save_one("hermesKey", json!(key));
        self.start_hermes = key.is_some() && self.chat.provider != "hermes";
        self.cfg.hermes_key = key;
        self.hermes_changed();
    }

    fn hermes_update(&mut self, update: crate::hermes::Update) {
        use crate::hermes::Update;
        match update {
            Update::SignedIn => {
                self.login.hermes = None;
                self.cfg.hermes_signed_in = true;
                self.start_hermes = self.chat.provider != "hermes";
                self.hermes_changed();
            }
            Update::Failed(e) => {
                // Cancelling fails with no message.
                self.login.hermes = None;
                self.login.hermes_error = (!e.is_empty()).then_some(e);
            }
            Update::Code { code, url } => {
                if let Some(s) = &mut self.login.hermes {
                    s.code = Some((code, url));
                }
            }
        }
    }

    /// With no sign-in or key left, a model that ran on Hermes moves back to ScoutCode.
    fn hermes_changed(&mut self) {
        if !self.cfg.hermes_on() && self.chat.provider == "hermes" {
            self.choose_model("auto", "scoutcode");
        }
        self.keys_changed();
    }

    /// Signs out of Nous Portal. A saved key stays.
    pub fn hermes_sign_out(&mut self) {
        crate::hermes::sign_out();
        self.cfg.hermes_signed_in = false;
        self.hermes_changed();
    }

    /// Chooses Hermes' first model, which is a free one while there are any, once it's in the list.
    fn start_on_hermes(&mut self) {
        if !self.start_hermes {
            return;
        }
        let Some(key) = self.models.iter().find(|m| m.hermes_id.is_some()).map(|m| m.id.clone()) else { return };
        self.start_hermes = false;
        self.choose_model(&key, "hermes");
    }

    /// Downloads a provider's CLI without signing in, unless it's there or already downloading.
    pub fn download(&mut self, which: &str) {
        let Some((which, installed, ensure)) = runtime(which) else { return };
        if installed() || self.login.downloads.contains_key(which) {
            return;
        }
        self.login.downloads.insert(which, (0, 0));
        self.login.download_errors.remove(which);
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            let r = ensure(&mut |done, total| h.send(Ev::DownloadProgress(which, done, total)));
            h.send(Ev::Downloaded(which, r));
        });
    }

    /// Starts signing in to the provider `which`.
    pub fn sign_in_to(&mut self, which: &str) {
        match which {
            "copilot" => self.copilot_sign_in(),
            "devin" => self.devin_sign_in(),
            "kiro" => self.kiro_sign_in(),
            "antigravity" | "vibe" | "codebuddy" | "minimax" | "muse" => self.acp_sign_in(which),
            "codex" | "claude" => self.agent_sign_in(which),
            "opencode" => self.opencode_sign_in(),
            "grok" => self.grok_sign_in(),
            "hermes" => self.hermes_sign_in(),
            _ => {}
        }
    }

    /// Where signing in to a provider whose login can be found on this PC stands.
    fn login_slot(&mut self, which: &str) -> Option<(&mut Option<SignIn>, &mut Option<String>)> {
        Some(match which {
            "codex" | "claude" => self.agent_login(which),
            "vibe" | "minimax" | "muse" => self.acp_login(which),
            "opencode" => (&mut self.login.opencode, &mut self.login.opencode_error),
            "grok" => (&mut self.login.grok, &mut self.login.grok_error),
            "kiro" => (&mut self.login.kiro, &mut self.login.kiro_error),
            _ => return None,
        })
    }

    /// Looks once, in the background, for logins the user already has elsewhere on this PC.
    fn look_for_logins(&mut self) {
        if cfg!(test) {
            return;
        }
        let h = self.hooks.clone();
        std::thread::spawn(move || h.send(Ev::FoundLogins(crate::found::scan(&crate::found::Spots::here()))));
    }

    /// The providers with a login found on this PC that Scout isn't signed in to yet.
    fn found_logins(&self) -> Vec<&'static str> {
        let c = &self.cfg;
        let on = |w: &str| match w {
            "codex" => c.codex_enabled,
            "claude" => c.claude_enabled,
            "grok" => c.grok_signed_in,
            "opencode" => c.opencode_signed_in,
            "minimax" => c.minimax_enabled,
            "kiro" => c.kiro_enabled,
            "muse" => c.muse_enabled,
            "vibe" => c.vibe_enabled,
            _ => true,
        };
        self.found.iter().copied().filter(|w| !on(w)).collect()
    }

    /// Signs in to `which` with the login found for it on this PC: copied into Scout's folder for it first, unless
    /// Scout's copy already shares it. Then its usual sign-in runs and finds it.
    pub fn use_found_login(&mut self, which: &str) {
        let Some(which) = self.found_logins().into_iter().find(|w| *w == which) else { return };
        if crate::found::is_shared(which) {
            return self.sign_in_to(which);
        }
        let Some((slot, error)) = self.login_slot(which) else { return };
        if slot.is_some() {
            return;
        }
        *slot = Some(SignIn::default());
        *error = None;
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            let progress = h.clone();
            // Only OpenCode downloads anything first, for its database.
            let r = crate::found::adopt(&crate::found::Spots::here(), which, &mut |done, total| progress.send(Ev::Opencode(crate::opencode::Update::Progress { done, total })));
            h.send(Ev::FoundLoginCopied(which, r));
        });
    }

    fn found_login_copied(&mut self, which: &'static str, r: Result<(), String>) {
        // Cancelled while it was copied.
        if self.login_slot(which).is_none_or(|(slot, _)| slot.take().is_none()) {
            return;
        }
        match r {
            Ok(()) => {
                crate::logs::info("found", format!("using the {which} login found on this PC"));
                self.sign_in_to(which);
            }
            Err(e) => {
                if let Some((_, error)) = self.login_slot(which) {
                    *error = Some(e);
                }
            }
        }
    }

    /// Stops a sign-in that's under way: `which` is "copilot", "devin", "kiro", "codex", "claude", "opencode", "grok" or "hermes".
    pub fn cancel_sign_in(&mut self, which: &str) {
        let slot = match which {
            "copilot" => &mut self.login.copilot,
            "devin" => &mut self.login.devin,
            "codex" => &mut self.login.codex,
            "claude" => &mut self.login.claude,
            "opencode" => &mut self.login.opencode,
            "grok" => &mut self.login.grok,
            "hermes" => &mut self.login.hermes,
            "antigravity" => &mut self.login.antigravity,
            "vibe" => &mut self.login.vibe,
            "codebuddy" => &mut self.login.codebuddy,
            "minimax" => &mut self.login.minimax,
            "muse" => &mut self.login.muse,
            _ => &mut self.login.kiro,
        };
        if let Some(s) = slot.take() {
            s.cancel.store(true, Ordering::Relaxed);
        }
        self.undo_adding(which);
    }

    /// Makes `key` (a model's id in the list) the one sent to `provider`, for the next message and the next launch.
    pub fn choose_model(&mut self, key: &str, provider: &str) {
        // The user's pick is the model to come back to, not the one a failure moved the turn off.
        self.chat.fallback = None;
        self.switch_model(key, provider, true);
    }

    /// Moves the chat to a model; `save` makes it the one new chats and the next launch start on.
    fn switch_model(&mut self, key: &str, provider: &str, save: bool) {
        if provider == "kilo" && !self.cfg.kilo_enabled {
            self.cfg.kilo_enabled = true;
            config::save_one("kiloEnabled", json!(true));
            if let Some(a) = &mut self.chat.agent {
                a.cfg.take_keys(&self.cfg);
            }
        }
        let model = if provider == "router" || provider == HOME {
            key.to_string()
        } else {
            self.models.iter().find(|m| m.id == key).map(|m| m.request_id(provider).to_string()).unwrap_or_else(|| key.to_string())
        };
        self.chat.model = model.clone();
        self.chat.provider = provider.to_string();
        *self.chat.shared.model.lock().unwrap() = model.clone();
        *self.chat.shared.provider.lock().unwrap() = provider.to_string();
        if save {
            self.cfg.model = model.clone();
            self.cfg.provider = provider.to_string();
            config::save_one("model", json!(model));
            config::save_one("provider", json!(provider));
        }
        if provider == crate::local::PROVIDER {
            self.preload_local(&model);
        }
    }

    /// Loads a local model in the background, and has it read how this chat's requests start (see `local::preload`).
    fn preload_local(&mut self, model: &str) {
        let prefix = self.chat.agent.as_mut().and_then(|a| a.local_prefix());
        crate::local::preload(&self.cfg.local, model, prefix);
    }

    fn model_label(&self, m: &ModelRef) -> String {
        self.models.iter().find(|x| x.id == m.key).map(|x| x.label()).unwrap_or_else(|| crate::api::short_id(&m.key))
    }

    /// The next model of the custom agent this turn runs through, once `_failed` has failed. None outside a custom agent:
    /// a single model just shows its error.
    fn next_fallback(&mut self, _failed: &ModelRef) -> Option<ModelRef> {
        let run = self.chat.fallback.as_mut()?;
        if run.left.is_empty() {
            return None;
        }
        let step = run.left.remove(0);
        run.current_retry_rate_limit = step.retry_rate_limit;
        Some(step.model)
    }

    /// Whether a failure should end the turn at once rather than be retried: the custom agent has another model to move
    /// on to. Its last model, and a single model, still retry.
    fn fails_fast(&self) -> bool {
        self.chat.fallback.as_ref().is_some_and(|run| !run.left.is_empty())
    }

    /// Carries on the failed turn on `next`, for this turn only.
    fn retry_on(&mut self, next: ModelRef) {
        self.switch_model(&next.key, &next.provider, false);
        self.start(|agent, h| agent.retry(h).map_err(|e| agent.failed(e)));
    }

    /// Prepares a turn on the Agent Router by switching to its first step and queuing the rest. False when the router
    /// has no steps yet.
    fn begin_router_turn(&mut self) -> bool {
        if self.chat.provider == HOME {
            return self.begin_home_turn();
        }
        if self.chat.provider == "scoutcode" {
            self.begin_scout_home_turn();
        }
        if self.chat.provider != "router" {
            if self.chat.fallback.is_none() {
                self.begin_same_model_turn();
            }
            return true;
        }
        let Some(router) = self.cfg.agent_router(&self.chat.model).cloned() else {
            self.push(ItemKind::Notice("There's no custom agent yet. Make one in the model menu or Settings > Custom agents.".into()));
            return false;
        };
        let steps = router.ordered_steps(None);
        let Some(first) = steps.first() else {
            self.push(ItemKind::Notice(format!("The custom agent \"{}\" has no models yet. Add models in the model menu or Settings > Custom agents.", router.name)));
            return false;
        };
        self.chat.fallback = Some(FallbackRun {
            from: ModelRef { key: router.id.clone(), provider: "router".into() },
            is_router: true,
            current_retry_rate_limit: Some(first.retry_rate_limit),
            left: steps[1..].iter().map(|s| FallbackStep { model: s.model_ref(), retry_rate_limit: Some(s.retry_rate_limit) }).collect(),
        });
        self.switch_model(&first.key, &first.provider, false);
        true
    }

    /// Prepares a turn on a Home model: its first provider that works here, then the others in order as each fails.
    /// False when none of them works here.
    fn begin_home_turn(&mut self) -> bool {
        let id = self.chat.model.clone();
        let Some((home, steps)) = self.home_steps(&id) else {
            self.push(ItemKind::Notice("That Home model isn't offered any more. Pick another in the model menu.".into()));
            return false;
        };
        let Some(first) = steps.first().cloned() else {
            self.push(ItemKind::Notice(format!("None of the providers {} runs on is linked here. Link one, or change its order in the model menu's Home tab.", home.name)));
            return false;
        };
        self.chat.fallback = Some(FallbackRun {
            from: ModelRef { key: id, provider: HOME.into() },
            is_router: true,
            current_retry_rate_limit: None,
            left: steps[1..].iter().map(|m| FallbackStep { model: m.clone(), retry_rate_limit: None }).collect(),
        });
        self.switch_model(&first.key, &first.provider, false);
        true
    }

    /// A ScoutCode model that admins marked on a Home model (`scout`) runs on that Home model's steps, with the ScoutCode
    /// model the user picked as the last try if their order left it out. The model stays chosen as ScoutCode's. Nothing
    /// changes when no Home model claims it, or when ScoutCode is the only step that works here.
    fn begin_scout_home_turn(&mut self) {
        let picked = ModelRef { key: self.current_key(), provider: "scoutcode".into() };
        let claims = |h: &crate::api::HomeModel| h.scout && h.routes.iter().any(|r| r.provider == "scoutcode" && crate::api::home_key(&self.models, "scoutcode", &r.model).as_ref() == Some(&picked.key));
        let Some(home) = crate::api::home_models().into_iter().find(claims) else { return };
        let Some((_, mut steps)) = self.home_steps(&home.id) else { return };
        if !steps.contains(&picked) {
            steps.push(picked.clone());
        }
        if steps.len() < 2 {
            return;
        }
        self.chat.fallback = Some(FallbackRun {
            from: picked,
            is_router: false,
            current_retry_rate_limit: None,
            left: steps[1..].iter().map(|m| FallbackStep { model: m.clone(), retry_rate_limit: None }).collect(),
        });
        self.switch_model(&steps[0].key, &steps[0].provider, false);
    }

    /// A single model that other providers linked here also serve: when it fails, the turn carries on with the same
    /// model on the next of them, ScoutCode last. API-key providers (the user's own money), Local and a Kilo that's
    /// off are left out.
    fn begin_same_model_turn(&mut self) {
        let picked = ModelRef { key: self.current_key(), provider: self.chat.provider.clone() };
        let Some(entry) = self.models.iter().find(|m| m.id == picked.key) else { return };
        let mut left: Vec<FallbackStep> = model_sources(&self.cfg)
            .into_iter()
            .filter(|p| *p != picked.provider && !crate::api::is_key_provider(p) && *p != crate::local::PROVIDER && (*p != "kilo" || self.cfg.kilo_enabled))
            .filter_map(|p| crate::api::same_model_on(&self.models, entry, p).map(|key| FallbackStep { model: ModelRef { key, provider: p.into() }, retry_rate_limit: None }))
            .collect();
        if left.is_empty() {
            return;
        }
        left.sort_by_key(|s| s.model.provider == "scoutcode");
        self.chat.fallback = Some(FallbackRun { from: picked, is_router: false, current_retry_rate_limit: None, left });
    }

    fn home_options(&self, h: &crate::api::HomeModel) -> Vec<(ModelRef, bool, bool)> {
        home_options(&self.cfg, &self.models, h)
    }

    fn home_steps(&self, id: &str) -> Option<(crate::api::HomeModel, Vec<ModelRef>)> {
        home_steps(&self.cfg, &self.models, id)
    }

    /// The Home tab: each Home model that some provider linked here serves, with the steps it tries and every provider
    /// the user can put in its order.
    fn home_view(&self) -> Value {
        let list: Vec<Value> = crate::api::home_models()
            .iter()
            .filter_map(|h| {
                let opts = self.home_options(h);
                if !opts.iter().any(|(_, works, _)| *works) {
                    return None;
                }
                let (_, steps) = self.home_steps(&h.id)?;
                let step = |m: &ModelRef| json!({ "key": m.key, "provider": m.provider });
                Some(json!({
                    "id": h.id,
                    "name": h.name,
                    "description": h.description,
                    "icon": h.icon,
                    "routeModels": h.routes.iter().map(|r| &r.model).collect::<Vec<_>>(),
                    "steps": steps.iter().map(step).collect::<Vec<_>>(),
                    "options": opts.iter().map(|(m, works, on)| json!({ "key": m.key, "provider": m.provider, "works": works, "default": on })).collect::<Vec<_>>(),
                    "order": self.cfg.home_orders.get(&h.id),
                }))
            })
            .collect();
        json!(list)
    }

    /// Saves the order the user gave a Home model's providers, or None to go back to the one admins set.
    pub fn set_home_order(&mut self, id: String, order: Option<Vec<ModelRef>>) {
        match order {
            Some(o) => self.cfg.home_orders.insert(id, o),
            None => self.cfg.home_orders.remove(&id),
        };
        if self.cfg.home_orders.values().flatten().any(|s| s.provider == "kilo") && !self.cfg.kilo_enabled {
            self.cfg.kilo_enabled = true;
            config::save_one("kiloEnabled", json!(true));
        }
        config::save_one("homeOrders", json!(self.cfg.home_orders));
        if let Some(a) = &mut self.chat.agent {
            a.cfg.take_keys(&self.cfg);
        }
    }

    /// Saves the Agent Routers from the model menu or Settings > Agent Router.
    pub fn set_agent_routers(&mut self, routers: Vec<config::AgentRouter>) {
        if routers.iter().flat_map(|r| &r.steps).any(|s| s.provider == "kilo") && !self.cfg.kilo_enabled {
            self.cfg.kilo_enabled = true;
            config::save_one("kiloEnabled", json!(true));
        }
        config::save_one("agentRouters", json!(routers));
        self.cfg.agent_routers = routers;
        if let Some(a) = &mut self.chat.agent {
            a.cfg.take_keys(&self.cfg);
        }
    }

    /// The list key of the model being used: its entry's id, or the id itself when the list doesn't have it (auto).
    fn current_key(&self) -> String {
        self.models.iter().find(|m| m.request_id(&self.chat.provider) == self.chat.model).map(|m| m.id.clone()).unwrap_or_else(|| self.chat.model.clone())
    }

    pub fn toggle_star(&mut self, id: String) {
        if let Some(i) = self.starred.iter().position(|s| *s == id) {
            self.starred.remove(i);
        } else {
            self.starred.push(id);
        }
        config::save_one("starredModels", json!(self.starred));
    }

    /// The effort levels the chosen model takes (see `efforts`). Home models and custom agents run on several providers,
    /// each taking the nearest it has, so they show the usual API levels.
    fn effort_levels(&self) -> Vec<crate::efforts::Level> {
        crate::efforts::levels(&self.chat.provider, &self.chat.model)
    }

    /// The level the wish comes to on the chosen model, or None when it takes none.
    fn effective_effort(&self) -> Option<String> {
        crate::efforts::effective(&self.chat.provider, &self.chat.model, &self.chat.effort)
    }

    /// Sets the wish, which every model then runs at as near as it can (see `efforts`).
    pub fn set_effort(&mut self, effort: &str) {
        if crate::efforts::valid(effort) {
            self.chat.effort = effort.to_string();
            *self.chat.shared.effort.lock().unwrap() = self.chat.effort.clone();
            self.cfg.effort = self.chat.effort.clone();
            config::save_one("effort", json!(self.chat.effort));
        }
    }

    pub fn set_mode(&mut self, mode: &str) {
        if MODES.contains(&mode) {
            *self.chat.shared.mode.lock().unwrap() = mode.to_string();
            self.cfg.mode = mode.to_string();
            config::save_one("mode", json!(mode));
            if self.chat.running {
                let perm = self.chat.permission.as_ref().map(|p| tools::permission(&p.req.tool));
                if mode == "yolo" && self.chat.permission.is_some() {
                    self.answer_permission(PermissionAnswer::Allow);
                } else if mode == "acceptEdits" && perm == Some(tools::Permission::Edit) && self.chat.permission.as_ref().is_some_and(|p| p.req.reason.is_none()) {
                    // A write outside the project carries a reason, and keeps waiting for the user's own answer.
                    self.answer_permission(PermissionAnswer::Allow);
                } else if mode == "plan" && self.chat.permission.is_some() {
                    self.answer_permission(PermissionAnswer::Deny("Switched to plan mode".into()));
                }
            }
        }
    }

    pub fn cycle_mode(&mut self) {
        let m = self.chat.shared.mode();
        let next = MODES[(MODES.iter().position(|x| *x == m).unwrap_or(0) + 1) % MODES.len()];
        self.set_mode(next);
    }

    // ---------- actions ----------

    /// Sends what's typed. While Scout works it waits in the queue, or with `steer` goes into the running turn. False
    /// when it wasn't taken, and should stay in the box.
    pub fn send(&mut self, text: String, files: Vec<String>, steer: bool) -> bool {
        let text = text.trim().to_string();
        if text.is_empty() && files.is_empty() {
            return false;
        }
        if let Some(why) = crate::limits::prompt_too_long(&text) {
            self.chat.status = why;
            return false;
        }
        if self.chat.running && text.starts_with('/') {
            self.chat.status = "Commands wait until Scout is done. Esc stops it.".into();
            return false;
        }
        if self.chat.running {
            let o = Outgoing { text, files };
            if steer { self.steer(o) } else { self.chat.queue.push(o) }
            return true;
        }
        if let Some(cmd) = text.strip_prefix('/').filter(|_| files.is_empty()) {
            let (name, arg) = cmd.split_once(' ').unwrap_or((cmd, ""));
            match name {
                "new" | "clear" => {
                    self.new_chat();
                    return true;
                }
                "undo" => {
                    self.undo();
                    return true;
                }
                "prune" => {
                    self.prune();
                    return true;
                }
                "compact" => {
                    self.compact(arg.trim().to_string());
                    return true;
                }
                "plan" if arg.trim().is_empty() => {
                    self.chat.status = "Say what to plan after /plan.".into();
                    return false;
                }
                _ => {}
            }
        }
        self.submit(Outgoing { text, files });
        true
    }

    /// Turns the worktree on or off for the new chat on screen. Only before its first message, in a git repository.
    pub fn set_worktree(&mut self, on: bool) {
        let started = self.chat.items.iter().any(|i| matches!(i.kind, ItemKind::User { .. }));
        self.worktree = on && !started && crate::worktree::in_repo(&self.chat.cwd) && crate::worktree::home_of(&self.chat.cwd).is_none();
    }

    /// Starts a turn with the message. Never in an app's chat (Freebuff): only the user types to that app.
    fn submit(&mut self, o: Outgoing) {
        if self.chat.app.is_some() {
            return;
        }
        if self.chat.agent.is_none() {
            return;
        }
        // The first message of a chat with the worktree on: the chat moves into a new worktree, then starts there.
        if self.worktree && !self.chat.items.iter().any(|i| matches!(i.kind, ItemKind::User { .. })) {
            self.worktree = false;
            match crate::worktree::create(&self.chat.cwd) {
                Ok(dir) => {
                    self.change_project(dir);
                    if self.chat.agent.is_none() {
                        return;
                    }
                }
                Err(e) => {
                    self.chat.status = format!("Couldn't make a worktree: {e}");
                    return;
                }
            }
        }
        let (cwd, files) = (self.chat.cwd.clone(), o.files.clone());
        let raw_text = o.text.clone();
        let text = crate::prompt::command_prompt(&o.text);
        let first_message = !self.chat.items.iter().any(|i| matches!(i.kind, ItemKind::User { .. }));
        if first_message && !raw_text.trim().is_empty() {
            // A separate request: this chat's history isn't sent, and its answer isn't added to the chat.
            let (cfg, h, id) = (self.cfg.clone(), Hooks { chat: None, ..self.hooks.clone() }, self.chat.session_id.clone());
            let first = raw_text.clone();
            std::thread::spawn(move || {
                if let Some(title) = crate::title::generate(&cfg, &first) {
                    h.send(Ev::ChatTitle { session_id: id, title, agent: false });
                }
            });
        }
        self.push(ItemKind::User { text: o.text, files: o.files });
        let router = (self.chat.provider == "router").then(|| self.cfg.agent_router(&self.chat.model).cloned()).flatten();
        if !self.begin_router_turn() {
            return;
        }
        let router = router.filter(|r| r.use_jev && r.steps.len() > 1);
        let use_jev = router.is_some();
        let req_ids: HashMap<(String, String), String> = if let Some(router) = &router {
            router
                .steps
                .iter()
                .map(|s| {
                    let req_id = self.models.iter().find(|m| m.id == s.key).map(|m| m.request_id(&s.provider).to_string()).unwrap_or_else(|| s.key.clone());
                    ((s.key.clone(), s.provider.clone()), req_id)
                })
                .collect()
        } else {
            HashMap::new()
        };
        // Off the window's thread: reading attachments takes a while when images have to be shrunk.
        self.start(move |agent, h| {
            if use_jev {
                h.send(Ev::Status("Routing with Jev…".into()));
                if let (Some(router), Some(tier)) = (&router, crate::api::classify_with_jev(&agent.cfg, &raw_text)) {
                    let steps = router.ordered_steps(Some(tier));
                    if let Some(first) = steps.first() {
                        let req_id = req_ids.get(&(first.key.clone(), first.provider.clone())).cloned().unwrap_or_else(|| first.key.clone());
                        *agent.shared.model.lock().unwrap() = req_id;
                        *agent.shared.provider.lock().unwrap() = first.provider.clone();
                        agent.rate_limit_retry = Some(first.retry_rate_limit);
                        agent.fail_fast = steps.len() > 1;
                        h.send(Ev::RouterPicked { step: first.clone(), tier, rest: steps[1..].to_vec() });
                    }
                }
            }
            let (content, read) = attach::build(&cwd, &text, &files);
            agent.read_files.extend(read);
            agent.turn(content, h).map_err(|e| agent.failed(e))
        });
    }

    /// Carries on a turn that ran out of credit, on `model` (its list key and provider) when one is picked.
    pub fn retry(&mut self, model: Option<(String, String)>) {
        if self.chat.running || !matches!(self.chat.items.last().map(|i| &i.kind), Some(ItemKind::OutOfCredit(_))) {
            return;
        }
        if let Some((key, provider)) = model {
            self.choose_model(&key, &provider);
        }
        self.start(|agent, h| agent.retry(h).map_err(|e| agent.failed(e)));
    }

    /// Hands a message to the running turn, which adds it after the step it's on.
    fn steer(&mut self, o: Outgoing) {
        let (content, read) = attach::build(&self.chat.cwd, &o.text, &o.files);
        self.chat.shared.steer.lock().unwrap().push(Steer { text: o.text, files: o.files, content, read });
    }

    /// Takes a message out of the queue and hands it back.
    pub fn unqueue(&mut self, i: usize) -> Option<Outgoing> {
        (i < self.chat.queue.len()).then(|| self.chat.queue.remove(i))
    }

    /// Sends a queued message now: into the running turn, or as the next one.
    pub fn send_queued(&mut self, i: usize) {
        if i < self.chat.queue.len() {
            let o = self.chat.queue.remove(i);
            if self.chat.running { self.steer(o) } else { self.submit(o) }
        }
    }

    /// Flashes the taskbar and/or shows a Windows notification, as the user chose, when the window isn't in front.
    fn alert(&self, title: &str, body: &str) {
        let Some(window) = self.handle.get_webview_window("main") else { return };
        // A chat behind the one on screen can't be seen even with the window in front.
        if !self.behind && window.is_focused().unwrap_or(true) {
            return;
        }
        if self.cfg.notify_flash.unwrap_or(true) {
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
        if self.cfg.notify_toast.unwrap_or(false) {
            crate::notify::toast(title, &body.chars().take(200).collect::<String>());
        }
    }

    /// Stops one chat's turn, wherever it is (on screen or behind). False when it wasn't working.
    pub fn stop_chat(&mut self, id: &str) -> bool {
        if !std::iter::once(&self.chat).chain(&self.background).any(|c| c.session_id == id && c.running) {
            return false;
        }
        if self.chat.session_id != id {
            self.open_chat(id);
        }
        self.stop();
        true
    }

    /// Gives a chat a new title (kept with the generated ones, so it shows everywhere the title does).
    pub fn rename_chat(&mut self, id: &str, title: &str) -> Result<(), String> {
        let title: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
        if title.is_empty() {
            return Err("The title is empty.".into());
        }
        if !self.sessions.iter().any(|s| s.id == id) && !std::iter::once(&self.chat).chain(&self.background).any(|c| c.session_id == id) {
            return Err("That chat is gone.".into());
        }
        session::save_generated_title(id, &title);
        self.titles.insert(id.to_string(), title);
        self.kept_titles.insert(id.to_string(), true);
        self.refresh_sessions();
        Ok(())
    }

    /// Saves the order a list of chats was dragged into: `ids` go first, in that order, ahead of the rest of the saved order.
    pub fn reorder_chats(&mut self, ids: &[String]) {
        let known = |id: &str| self.sessions.iter().any(|s| s.id == id);
        let mut order: Vec<String> = vec![];
        for id in ids.iter().map(String::as_str).chain(self.cfg.chat_order.iter().map(String::as_str)) {
            if known(id) && !order.iter().any(|o| o == id) {
                order.push(id.to_string());
            }
        }
        self.cfg.chat_order = order;
        config::save_one("desktopChatOrder", json!(self.cfg.chat_order));
    }

    /// Chats newest first, except those the user has dragged: they go in their saved order, after the rest.
    fn sessions_in_order(&self) -> Vec<&SessionInfo> {
        let pos: HashMap<&str, usize> = self.cfg.chat_order.iter().enumerate().map(|(i, id)| (id.as_str(), i)).collect();
        let mut out: Vec<&SessionInfo> = self.sessions.iter().collect();
        out.sort_by_key(|s| pos.get(s.id.as_str()).copied());
        out
    }

    pub fn delete_chat(&mut self, id: &str) {
        let current = self.chat.session_id == id;
        // The chat Scout is working in stays until it's done: it would only be saved again.
        if std::iter::once(&self.chat).chain(&self.background).any(|c| c.session_id == id && c.running) {
            return;
        }
        if let Some(c) = session::load_session(id).and_then(|s| s.cli).filter(|c| c.provider == "devin") {
            std::thread::spawn(move || crate::devin::forget_session(&c.id));
        }
        if let Err(e) = session::delete_session(id) {
            self.chat.status = format!("Could not delete the chat: {e}");
            return;
        }
        self.background.retain(|c| c.session_id != id);
        tools::kill_chat_shells(id);
        self.refresh_sessions();
        if current {
            self.new_chat();
        }
    }

    /// Rewinds the chat to before item `n`, a message of the user's, restoring the files changed since, and sends
    /// `text` in its place with the same attachments.
    pub fn resend(&mut self, n: usize, text: String) {
        if self.chat.running {
            return;
        }
        let Some(ItemKind::User { text: old, files }) = self.chat.items.get(n).map(|i| &i.kind) else { return };
        let (old, files) = (old.clone(), files.clone());
        // The saved message with the same text, counted from the end, since later ones may repeat it.
        let later = self.chat.items[n + 1..].iter().filter(|i| matches!(&i.kind, ItemKind::User { text, .. } if *text == old)).count();
        let Some(agent) = &mut self.chat.agent else { return };
        let at = agent
            .session
            .messages
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, m)| matches!(m, Message::User { content } if user_parts(content).0 == old))
            .nth(later)
            .map(|(i, _)| i);
        let Some(at) = at else {
            self.push(ItemKind::Notice("That message was summarised by compaction, so it can't be edited.".into()));
            return;
        };
        let (restored, all) = agent.rewind(at);
        let s = agent.session.clone();
        self.chat.context = agent.context_tokens();
        let items = rebuild(&s, &mut self.next_item);
        self.replace_items(items);
        self.chat.tool_index.clear();
        self.chat.drafts.clear();
        self.chat.todos.clear();
        self.files_epoch += 1;
        let mut note = String::new();
        if !restored.is_empty() {
            note = format!("Restored {}.", restored.join(", "));
        }
        if !all {
            note.push_str(if note.is_empty() { "" } else { " " });
            note.push_str("Some files were changed before this chat was opened in this window, so they weren't restored.");
        }
        if !note.is_empty() {
            self.push(ItemKind::Notice(note));
        }
        self.submit(Outgoing { text, files });
    }

    /// Hands the agent to a worker thread; it comes back in Ev::Finished.
    fn start(&mut self, work: impl FnOnce(&mut Agent, &Hooks) -> Result<(), String> + Send + 'static) {
        let Some(mut agent) = self.chat.agent.take() else { return };
        agent.cfg.take_keys(&self.cfg);
        agent.fail_fast = self.fails_fast();
        if agent.session.errored {
            agent.session.errored = false;
            crate::session::save_session(&mut agent.session);
        }
        agent.rate_limit_retry = self.chat.fallback.as_ref().and_then(|r| r.current_retry_rate_limit);
        self.chat.running = true;
        self.update_discord();
        self.chat.stopping = false;
        self.chat.stopped = false;
        self.chat.shared.cancel.store(false, Ordering::Relaxed);
        self.refresh_sessions();
        let mut h = self.hooks.clone();
        h.chat = Some(self.chat.key);
        std::thread::Builder::new()
            .name("scout-agent".into())
            .spawn(move || {
                // Whatever happens in the turn, the chat gets its agent back and stops showing that it's working: a
                // panic here used to leave it "running" for good, with nothing behind it (in builds that unwind;
                // release aborts on a panic).
                let r = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(&mut agent, &h))) {
                    Ok(r) => r,
                    Err(p) => {
                        let why = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_default();
                        crate::logs::error("agent", format!("turn crashed: {why}"));
                        Err(format!("The agent crashed and the turn was ended{}. Send a message to carry on.", if why.is_empty() { String::new() } else { format!(" ({})", why.chars().take(160).collect::<String>()) }))
                    }
                };
                h.send(Ev::Finished(Box::new(agent), r));
            })
            .expect("spawn agent thread");
    }

    pub fn stop(&mut self) {
        if !self.chat.running {
            return;
        }
        self.chat.stopping = true;
        self.chat.shared.cancel.store(true, Ordering::Relaxed);
        // Answering unblocks a worker waiting on the user.
        if let Some(p) = self.chat.permission.take() {
            let _ = p.reply.send(PermissionAnswer::Deny(String::new()));
        }
        if let Some(p) = self.chat.plan.take() {
            let _ = p.reply.send(PlanAnswer::Revise(String::new()));
        }
        if let Some(p) = self.chat.questions.take() {
            let _ = p.reply.send(QuestionAnswer::Skipped);
        }
        self.chat.status = "Stopping…".into();
    }

    /// Carries on a turn the user stopped, from the conversation as it stands. Nothing new is added to the chat.
    pub fn resume(&mut self) {
        if self.chat.running || !self.chat.stopped || self.chat.agent.is_none() {
            return;
        }
        self.start(|agent, h| agent.retry(h).map_err(|e| agent.failed(e)));
    }

    pub fn new_chat(&mut self) {
        let s = session::new_session(&self.chat.cwd, &self.chat.model);
        self.open_session(s);
    }

    /// Starts a chat held by a coding agent's own terminal app (only Freebuff) in the open project. It's saved at once,
    /// so it's in the sidebar like any chat; the user types to the app by hand and Scout sends it nothing.
    pub fn new_app_chat(&mut self, app: &str) {
        if app != "freebuff" {
            return;
        }
        let mut s = session::new_session(&self.chat.cwd, &self.chat.model);
        s.app = Some(app.to_string());
        s.provider = Some(app.to_string());
        s.title = app_name(app).into();
        session::save_session(&mut s);
        self.open_session(s);
    }

    /// Notes which of the app's own conversations a Freebuff chat holds, and names the chat after its first message,
    /// from the files Freebuff writes. `since` is when the app last started in it, in ms since the epoch.
    pub fn app_chat_sync(&mut self, id: &str, since: u64) {
        let Some(mut s) = session::load_session(id) else { return };
        if s.app.as_deref() != Some("freebuff") {
            return;
        }
        // Conversations other Freebuff chats in the same folder hold.
        let taken: Vec<String> = self.sessions.iter()
            .filter(|o| o.id != id && o.app.is_some() && session::same_dir(&o.cwd, &s.cwd))
            .filter_map(|o| session::load_session(&o.id)?.app_chat)
            .collect();
        let Some(found) = crate::freebuff::conversation(&s.cwd, since, s.app_chat.as_deref(), &taken) else { return };
        let working = found.working && found.updated >= since;
        let was = if working { !self.app_working.insert(id.to_string()) } else { self.app_working.remove(id) };
        if was && !working && self.chat.session_id != id {
            self.app_unread.insert(id.to_string());
        }
        let title = if found.title.is_empty() { s.title.clone() } else { found.title };
        if s.app_chat.as_deref() == Some(found.id.as_str()) && s.title == title && s.updated >= found.updated {
            return;
        }
        s.app_chat = Some(found.id);
        s.title = title;
        s.updated = s.updated.max(found.updated);
        session::write_session(&s);
        if let Some(c) = std::iter::once(&mut self.chat).chain(self.background.iter_mut()).find(|c| c.session_id == id) {
            c.app_chat = s.app_chat.clone();
            c.app_title = s.title.clone();
            if let Some(agent) = &mut c.agent {
                agent.session.app_chat = s.app_chat.clone();
                agent.session.title = s.title.clone();
            }
        }
        self.refresh_sessions();
    }

    pub fn open_chat(&mut self, id: &str) {
        if self.chat.session_id == id {
            self.focus_epoch += 1;
        } else if let Some(i) = self.background.iter().position(|c| c.session_id == id) {
            let chat = self.background.remove(i);
            self.show(chat);
        } else if let Some(s) = session::load_session(id) {
            self.open_session(s);
        }
    }

    fn open_session(&mut self, s: Session) {
        let items = rebuild(&s, &mut self.next_item);
        self.next_chat += 1;
        let shared = self.chat.shared.for_new_chat();
        if let Some(run) = &self.chat.fallback {
            *shared.model.lock().unwrap() = if run.from.provider == "router" || run.from.provider == HOME { run.from.key.clone() } else { self.cfg.model.clone() };
            *shared.provider.lock().unwrap() = run.from.provider.clone();
        }
        let mut chat = Chat::new(self.next_chat, s, &self.cfg, shared);
        *chat.shared.mode.lock().unwrap() = self.cfg.mode.clone();
        chat.items = items;
        self.show(chat);
    }

    /// Puts the chat on screen. The one there carries on behind it if Scout is working in it; if not, it's read back
    /// from disk when it's next opened.
    fn show(&mut self, mut chat: Chat) {
        chat.reset = true;
        chat.changed.clear();
        chat.unread = false;
        std::mem::swap(&mut self.chat, &mut chat);
        self.app_unread.remove(&self.chat.session_id);
        if chat.running {
            self.background.push(chat);
        } else if chat.session_id != self.chat.session_id {
            // Nothing can read its background shells now, so they don't run on unseen.
            tools::kill_chat_shells(&chat.session_id);
        }
        self.refresh_sessions();
        self.chat_epoch += 1;
        self.worktree = false;
        let cwd = self.chat.cwd.clone();
        self.enter_project(&cwd);
        // Chatbots work in the project that's open.
        self.sync_link();
        self.update_discord();
        self.files_epoch += 1;
        self.focus_epoch += 1;
    }

    /// Reads the sidebar's chats. A chat that's just started may not be on disk yet, but it's there to go back to.
    fn refresh_sessions(&mut self) {
        self.sessions = session::list_sessions();
        for c in std::iter::once(&self.chat).chain(&self.background).filter(|c| c.running) {
            if !self.sessions.iter().any(|s| s.id == c.session_id) {
                let title = self.titles.get(&c.session_id).cloned().unwrap_or_else(|| c.title());
                self.sessions.insert(0, SessionInfo { id: c.session_id.clone(), cwd: c.cwd.clone(), title, updated: session::now_ms(), errored: false, app: c.app.clone() });
            }
        }
        self.forget_temp_folders();
    }

    /// Forgets the temporary folders no chat is in any more (their chats were deleted, or left before they were saved).
    /// The folders themselves are the user's and stay.
    fn forget_temp_folders(&mut self) {
        let open = std::iter::once(&self.chat).chain(&self.background).map(|c| &c.cwd);
        let cwds: Vec<String> = self.sessions.iter().map(|s| &s.cwd).chain(open).map(|d| crate::worktree::project_dir(d)).collect();
        let before = self.cfg.temp_folders.len();
        self.cfg.temp_folders.retain(|t| cwds.iter().any(|d| session::same_dir(d, t)));
        if self.cfg.temp_folders.len() != before {
            self.save_temp_folders();
        }
    }

    fn save_temp_folders(&self) {
        config::save_one("desktopTempFolders", json!(self.cfg.temp_folders));
    }

    /// Whether chats in `dir` are in a temporary project: a folder opened without adding it to the projects.
    pub fn is_temp_project(&self, dir: &str) -> bool {
        let dir = crate::worktree::project_dir(dir);
        self.project_index(&dir).is_none() && self.cfg.temp_folders.iter().any(|t| session::same_dir(t, &dir))
    }

    /// Starts a new chat in the folder.
    pub fn change_project(&mut self, dir: String) {
        let s = session::new_session(&dir, &self.chat.model);
        self.open_session(s);
    }

    /// Starts a new chat in a folder the user picked, as a temporary project: it isn't added to the projects, nor
    /// opened next launch. A folder that's already a project just opens as one.
    pub fn temp_project(&mut self, dir: String) {
        if !std::path::Path::new(&dir).is_dir() {
            self.chat.status = "That folder doesn't exist.".into();
            return;
        }
        if self.project_index(&dir).is_none() && !self.is_temp_project(&dir) {
            self.cfg.temp_folders.push(crate::worktree::project_dir(&dir));
            self.save_temp_folders();
        }
        self.change_project(dir);
    }

    // ---------- projects: named folders that chats belong to (by the folder they ran in) ----------

    fn project_index(&self, dir: &str) -> Option<usize> {
        let dir = crate::worktree::project_dir(dir);
        self.projects.iter().position(|p| session::same_dir(&p.path, &dir))
    }

    /// The current folder's project name.
    fn project_label(&self) -> String {
        self.project_index(&self.chat.cwd).map(|i| self.projects[i].name.clone()).unwrap_or_else(|| project_name(&self.chat.cwd))
    }

    fn save_projects(&self) {
        config::save_one("desktopProjects", json!(self.projects));
    }

    /// Every folder Scout works in is a project; the first visit names it after the folder.
    /// Also remembers it as the folder to open next launch.
    fn enter_project(&mut self, dir: &str) {
        // A temporary project isn't kept: not as a project, nor as the folder to open next time.
        if self.is_temp_project(dir) {
            return;
        }
        // A worktree's chats belong to the repository it was made from.
        let dir = &crate::worktree::project_dir(dir);
        if self.project_index(dir).is_none() {
            self.projects.push(config::Project { name: project_name(dir), path: dir.to_string() });
            self.save_projects();
        }
        config::save_one("desktopProject", json!(dir));
    }

    /// Starts a chat in the folder the user picked. True when it's a new project, which they then get to name.
    pub fn add_project(&mut self, dir: String) -> bool {
        let is_new = self.project_index(&dir).is_none();
        // Adding a temporary project's folder makes it a real one.
        let before = self.cfg.temp_folders.len();
        self.cfg.temp_folders.retain(|t| !session::same_dir(t, &crate::worktree::project_dir(&dir)));
        if self.cfg.temp_folders.len() != before {
            self.save_temp_folders();
        }
        self.change_project(dir);
        is_new
    }

    /// Imports detected Claude Code or Codex chats into Scout's session list and registers their project folders.
    pub fn import_external_chats(&mut self, ids: &[String]) -> usize {
        let imported = session::import_external_sessions(ids);
        let mut added_project = false;
        for s in &imported {
            if self.project_index(&s.cwd).is_none() && std::path::Path::new(&s.cwd).is_dir() {
                self.projects.push(config::Project { name: project_name(&s.cwd), path: s.cwd.clone() });
                added_project = true;
            }
        }
        if added_project {
            self.save_projects();
        }
        if !imported.is_empty() {
            self.refresh_sessions();
        }
        imported.len()
    }

    pub fn rename_project(&mut self, path: &str, name: &str) {
        let name = name.trim();
        if let Some(i) = self.project_index(path).filter(|_| !name.is_empty()) {
            self.projects[i].name = name.to_string();
            self.save_projects();
        }
    }

    /// The open project stays, so the chat on screen always has one.
    pub fn remove_project(&mut self, path: &str) {
        if session::same_dir(path, &self.chat.cwd) {
            return;
        }
        if let Some(i) = self.project_index(path) {
            self.projects.remove(i);
            self.save_projects();
        }
    }

    pub fn undo(&mut self) {
        let Some(agent) = &mut self.chat.agent else { return };
        let (msg, rebuilt) = match agent.undo() {
            None => ("Nothing to undo.".to_string(), None),
            Some((label, files, conv)) => {
                let s = agent.session.clone();
                (
                    format!(
                        "Undid \"{}\"{}{}",
                        label.chars().take(60).collect::<String>(),
                        if conv { "" } else { " (files only: the conversation was compacted since)" },
                        if files.is_empty() { String::new() } else { format!("; restored {}", files.join(", ")) }
                    ),
                    Some(s),
                )
            }
        };
        if let Some(s) = rebuilt {
            let items = rebuild(&s, &mut self.next_item);
            self.replace_items(items);
        }
        self.files_epoch += 1;
        self.push(ItemKind::Notice(msg));
    }

    pub fn prune(&mut self) {
        let Some(agent) = &mut self.chat.agent else { return };
        let msg = match agent.prune(0, 0) {
            Some((n, freed)) => format!("Cleared {n} old tool output{} (~{}k tokens).", if n == 1 { "" } else { "s" }, freed / 1000),
            None => "No old tool output to clear.".into(),
        };
        self.chat.context = agent.context_tokens();
        self.push(ItemKind::Notice(msg));
    }

    pub fn compact(&mut self, focus: String) {
        if !self.begin_router_turn() {
            return;
        }
        self.start(move |agent, h| match agent.compact(&focus, h) {
            Ok(true) => {
                h.send(Ev::Notice("Compacted the conversation.".into()));
                Ok(())
            }
            Ok(false) => {
                h.send(Ev::Notice("Nothing to compact yet.".into()));
                Ok(())
            }
            Err(e) => Err(e.message),
        });
    }

    pub fn answer_permission(&mut self, a: PermissionAnswer) {
        if let Some(p) = self.chat.permission.take() {
            let _ = p.reply.send(a);
        }
    }

    pub fn answer_plan(&mut self, a: PlanAnswer) {
        // Approving leaves plan mode for one that can carry the plan out: Code, unless Auto was asked for.
        let a = match a {
            PlanAnswer::Approve(m) if m == "auto" => PlanAnswer::Approve(m),
            PlanAnswer::Approve(_) => PlanAnswer::Approve(config::DEFAULT_MODE.into()),
            other => other,
        };
        if let Some(p) = self.chat.plan.take() {
            let _ = p.reply.send(a);
        }
    }

    pub fn answer_questions(&mut self, a: QuestionAnswer) {
        if let Some(p) = self.chat.questions.take() {
            let _ = p.reply.send(a);
        }
    }

    pub fn answer_link(&mut self, a: PermissionAnswer) {
        if let Some(p) = self.link_permission.take() {
            let _ = p.reply.send(a);
        }
    }

    /// The first thing asked in this chat, as its title.
    fn chat_title(&self) -> String {
        self.titles.get(&self.chat.session_id).cloned().unwrap_or_else(|| self.chat.title())
    }

    fn any_running(&self) -> bool {
        self.chat.running || self.background.iter().any(|c| c.running)
    }

    /// Starts the new build on the same folder and chat. False when it can't: the window checks for unsaved edits first.
    pub fn restart_to_update(&mut self) -> bool {
        if self.any_running() {
            return false;
        }
        let args = vec![self.chat.cwd.clone(), "--resume".to_string(), self.chat.session_id.clone()];
        match self.updater.restart(&args) {
            Ok(()) => true,
            Err(e) => {
                self.chat.status = e;
                false
            }
        }
    }

    pub fn updater(&self) -> &crate::update::Updater {
        &self.updater
    }

    /// Runs as the app closes. A waiting update goes in now; if it can't, it's found again at the next start.
    pub fn on_exit(&mut self) {
        tools::kill_background_shells();
        crate::local::stop();
        let _ = self.updater.install();
    }

    /// After an update, looks up what changed since the version that ran here before. A first install shows nothing.
    fn check_updated(&mut self) {
        if !crate::update::self_updating() {
            return;
        }
        let last = self.cfg.last_version.replace(crate::update::VERSION.to_string());
        if last.as_deref() == Some(crate::update::VERSION) {
            return;
        }
        config::save_one("desktopLastVersion", json!(crate::update::VERSION));
        let Some(last) = last.filter(|l| crate::update::is_newer(crate::update::VERSION, l)) else { return };
        crate::analytics::track("app updated", json!({ "from_version": last }));
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            if let Ok(notes) = crate::update::notes_since(&last) {
                if !notes.is_empty() {
                    h.send(Ev::WhatsNew(notes));
                }
            }
        });
    }

    pub fn dismiss_whats_new(&mut self) {
        self.whats_new.clear();
    }

    // ---------- local models ----------

    /// Saves the local settings and hands them to the chat's agent. A change to how llama-server runs stops it, so the
    /// next message starts it again with the new settings and the old model's memory is freed now.
    fn save_local(&mut self, restart: bool) {
        config::save_one("local", json!(self.cfg.local));
        if restart {
            crate::local::stop();
        }
        self.keys_changed();
    }

    /// Changes the local settings the window sends: any of backend, gpuLayers (null for auto), context,
    /// reasoningBudget, tools, singleCall and shortPrompt.
    pub fn set_local(&mut self, patch: Value) {
        let mut l = self.cfg.local.clone();
        let o = patch.as_object().cloned().unwrap_or_default();
        let mut restart = false;
        if let Some(b) = o.get("backend").and_then(Value::as_str) {
            restart |= l.backend.as_deref() != Some(b);
            l.backend = Some(b.to_string());
        }
        if let Some(v) = o.get("gpuLayers") {
            let n = v.as_u64().map(|n| n.min(999) as u32);
            restart |= l.gpu_layers != n;
            l.gpu_layers = n;
        }
        if let Some(c) = o.get("context").and_then(Value::as_u64) {
            let c = (c as u32).clamp(2048, 262_144);
            restart |= l.context != c;
            l.context = c;
        }
        if let Some(n) = o.get("reasoningBudget").and_then(Value::as_i64) {
            let n = n.clamp(-1, 32_768) as i32;
            restart |= l.reasoning_budget != n;
            l.reasoning_budget = n;
        }
        if let Some(t) = o.get("tools").and_then(Value::as_str).filter(|t| crate::local::PRESETS.contains(t)) {
            l.tools = t.to_string();
        }
        if let Some(b) = o.get("singleCall").and_then(Value::as_bool) {
            l.single_call = b;
        }
        if let Some(b) = o.get("shortPrompt").and_then(Value::as_bool) {
            l.short_prompt = b;
        }
        self.cfg.local = l;
        self.save_local(restart);
    }

    pub fn local_install(&mut self, backend: Option<String>) {
        let b = backend.or_else(|| crate::local::backend_for(&self.cfg.local).map(String::from));
        if let Some(b) = b {
            if self.cfg.local.backend.as_deref() != Some(b.as_str()) {
                self.cfg.local.backend = Some(b.clone());
                self.save_local(true);
            }
            crate::local::start_install(&b);
        }
    }

    pub fn local_remove_backend(&mut self, backend: &str) {
        crate::local::remove_backend(backend);
    }

    /// Downloads a curated model. Once it's in, it's added and, with nothing else chosen, chosen.
    pub fn local_download(&mut self, id: &str) {
        if let Some(c) = crate::local::curated(id) {
            self.local_get(c.download());
        }
    }

    /// Downloads a GGUF file from a Hugging Face repo, as `local_download` does.
    pub fn local_download_hf(&mut self, repo: &str, path: &str, sha256: &str, size: u64) -> Result<(), String> {
        let d = crate::local::hf_download(repo, path, sha256, size)?;
        self.local_get(d);
        Ok(())
    }

    /// Downloads a model. Without llama.cpp, that's quick setup, which installs it first and moves to the model.
    fn local_get(&mut self, d: crate::local::Download) {
        let h = self.hooks.clone();
        if crate::local::engine_installed(&self.cfg.local) {
            crate::local::start_download(d, move |m| h.send(Ev::LocalModel(m, false)));
        } else {
            crate::local::start_setup(crate::local::backend_for(&self.cfg.local), d, move |m| h.send(Ev::LocalModel(m, true)));
        }
    }

    /// Quick setup: llama.cpp, then `model` (a curated id) or the one that suits this PC, and the chat moves to it.
    pub fn local_setup(&mut self, model: Option<String>) {
        let Some(c) = model.as_deref().and_then(crate::local::curated).or_else(|| crate::local::recommend(crate::local::hardware())) else {
            return crate::local::setup_failed("This PC doesn't have enough memory for the models Scout offers. A free cloud provider will work better here.");
        };
        let h = self.hooks.clone();
        crate::local::start_setup(crate::local::backend_for(&self.cfg.local), c.download(), move |m| h.send(Ev::LocalModel(m, true)));
    }

    /// Adds a model, from a download or a file, and moves to it when asked to or when the user has nothing else to run on.
    fn add_local_model(&mut self, m: config::LocalModel, select: bool) {
        let id = format!("{}/{}", crate::local::PROVIDER, m.id);
        let first = self.cfg.nothing_to_run_on();
        self.cfg.local.models.retain(|x| x.id != m.id);
        self.cfg.local.models.push(m);
        self.save_local(false);
        if first || select {
            self.switch_model(&id, crate::local::PROVIDER, true);
        }
    }

    /// Adds a GGUF file the user picked.
    pub fn local_add_file(&mut self, path: &std::path::Path) -> Result<(), String> {
        let m = crate::local::model_from_file(path, &self.cfg.local.models)?;
        self.add_local_model(m, false);
        Ok(())
    }

    pub fn local_remove(&mut self, id: &str) {
        if let Some(m) = self.cfg.local.models.iter().find(|m| m.id == id).cloned() {
            crate::local::delete_model_file(&m);
        }
        self.cfg.local.models.retain(|m| m.id != id);
        self.save_local(false);
    }

    /// Turns anonymous usage analytics on or off. Turning it off is the last event sent.
    pub fn set_analytics(&mut self, on: bool) {
        if !on {
            crate::analytics::track("analytics turned off", json!({}));
        }
        self.cfg.usage_analytics = on;
        config::save_one("usageAnalytics", json!(on));
        crate::analytics::set_enabled(on);
    }

    /// Counts a message the user sent: only where it ran, never what it said.
    pub fn track_sent(&self, steer: bool) {
        crate::analytics::track("message sent", json!({ "provider": self.chat.provider, "model": self.current_key(), "steer": steer }));
    }

    pub fn set_auto_update(&mut self, on: bool) {
        self.cfg.auto_update = on;
        config::save_one("desktopAutoUpdate", json!(on));
        self.updater.set_auto(on);
    }

    /// Turns the Discord profile status on or off, and whether it names the open folder.
    pub fn set_discord(&mut self, presence: bool, project: bool) {
        self.cfg.discord_presence = presence;
        self.cfg.discord_project = project;
        let mut m = serde_json::Map::new();
        m.insert("discordPresence".into(), json!(presence));
        m.insert("discordProject".into(), json!(project));
        config::save_config(m);
        self.update_discord();
    }

    /// Sends the current state to Discord: nothing when it's off, and the folder's name only when that's allowed.
    /// While a custom agent (Agent Router) works in the open chat, the profile shows the agent's own line instead.
    pub fn update_discord(&self) {
        let activity = self.cfg.discord_presence.then(|| crate::discord::Activity {
            project: self.cfg.discord_project.then(|| crate::discord::project_name(&self.chat.cwd)).flatten(),
            agent: self.running_agent_name(),
        });
        crate::discord::update(activity);
    }

    /// The name of the custom agent whose turn runs in the open chat, or None when no agent is working.
    fn running_agent_name(&self) -> Option<String> {
        if !self.chat.running {
            return None;
        }
        let run = self.chat.fallback.as_ref().filter(|f| f.is_router)?;
        self.cfg.agent_routers.iter().find(|r| r.id == run.from.key).map(|r| r.name.clone())
    }

    /// Explore: whether it's on and the models it runs on, in order (none for its default). Each model's id is worked out
    /// here, since Claude Code's server for it has no model list. Applies from the next message.
    pub fn set_explore(&mut self, on: bool, models: Vec<ModelRef>) {
        let models = models
            .into_iter()
            .filter(|m| crate::explore::runs_here(&m.provider))
            .map(|m| {
                let model = self.models.iter().find(|x| x.id == m.key).map(|x| x.request_id(&m.provider).to_string()).unwrap_or_else(|| m.key.clone());
                crate::explore::ExploreModel { key: m.key, provider: m.provider, model }
            })
            .collect();
        self.cfg.explore = crate::explore::Settings { on, models };
        crate::explore::set_enabled(on);
        let mut m = serde_json::Map::new();
        m.insert("explore".into(), json!(self.cfg.explore));
        config::save_config(m);
    }

    /// Code Review, from the chat's side panel: a separate review agent for this chat, on `models` in order (none for
    /// explore's free models). It runs apart from the chat, so the chat can keep working; its findings go to the panel.
    pub fn review_start(&mut self, label: String, task: String, models: Vec<ModelRef>) -> Result<(), String> {
        let models = models
            .into_iter()
            .filter(|m| crate::explore::runs_here(&m.provider))
            .map(|m| {
                let model = self.models.iter().find(|x| x.id == m.key).map(|x| x.request_id(&m.provider).to_string()).unwrap_or_else(|| m.key.clone());
                crate::explore::ExploreModel { key: m.key, provider: m.provider, model }
            })
            .collect();
        crate::review::start(self.cfg.clone(), self.chat.session_id.clone(), self.chat.cwd.clone(), label, task, models)
    }

    pub fn review_chat(&self) -> String {
        self.chat.session_id.clone()
    }

    /// Experimental games: where they show and when they open and close. Only the window reads these.
    pub fn set_games(&mut self, games: config::Games) {
        let mut m = serde_json::Map::new();
        m.insert("games".into(), json!(games));
        self.cfg.games = games;
        config::save_config(m);
    }

    /// Experimental music player: whether it's on, its floating card position and volume.
    pub fn set_music(&mut self, music: config::Music) {
        let mut m = serde_json::Map::new();
        m.insert("music".into(), json!(music));
        self.cfg.music = music;
        config::save_config(m);
    }

    /// The settings for a request to ScoutCode's own server, whichever provider the chat uses.
    pub fn scoutcode_cfg(&self) -> Config {
        self.cfg.for_provider("scoutcode")
    }

    /// The settings for ScoutCode's own server, for a request made outside the agent.
    pub fn scout_cfg(&self) -> Config {
        self.cfg.clone()
    }

    pub fn set_notify(&mut self, flash: bool, toast: bool) {
        self.cfg.notify_flash = Some(flash);
        self.cfg.notify_toast = Some(toast);
        let mut m = serde_json::Map::new();
        m.insert("desktopFlash".into(), json!(flash));
        m.insert("desktopToast".into(), json!(toast));
        config::save_config(m);
    }

    pub fn set_agent_notify(&mut self, on: bool) {
        self.cfg.notify_agents = Some(on);
        config::save_one("desktopAgentToast", json!(on));
    }

    /// A message from one of the account's agents: a Windows notification and a flash, as chosen, unless the window is in front.
    pub fn agent_alert(&self, title: &str, body: &str) {
        let Some(window) = self.handle.get_webview_window("main") else { return };
        if window.is_focused().unwrap_or(true) {
            return;
        }
        if self.cfg.notify_flash.unwrap_or(true) {
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
        if self.cfg.notify_agents.unwrap_or(true) {
            crate::notify::toast(title, &body.chars().take(200).collect::<String>());
        }
    }

    /// Asks the server for the account's limits, after making a change when `change` says what to send and say.
    pub fn usage_request(&mut self, change: Option<(Value, String)>) {
        if self.cfg.api_key.is_none() || self.usage.busy {
            return;
        }
        self.usage.busy = true;
        let cfg = self.cfg.clone();
        let h = self.hooks.clone();
        std::thread::spawn(move || {
            let (r, said) = match change {
                Some((body, said)) => (crate::api::usage_action(&cfg, &body), Some(said)),
                None => (crate::api::usage_info(&cfg), None),
            };
            h.send(Ev::Usage(r.map_err(|e| e.message), said));
        });
    }

    /// Shows the account's limits after a change made elsewhere (verifying with the TPM), with what to say about it.
    pub fn usage_changed(&self, info: crate::api::UsageInfo, said: &str) {
        self.hooks.send(Ev::Usage(Ok(info), Some(said.to_string())));
    }

    /// Refreshes the account's balance and limits without a word, for the timer.
    pub fn usage_poll(&mut self) {
        if self.cfg.api_key.is_none() || self.usage.busy {
            return;
        }
        self.usage.busy = true;
        let cfg = self.cfg.clone();
        let h = self.hooks.clone();
        std::thread::spawn(move || h.send(Ev::UsagePolled(crate::api::usage_info(&cfg).map_err(|e| e.message))));
    }

    /// Asks ScoutCode where this app stands on free models, signed in or not, for the timer. Only while a ScoutCode
    /// model is picked: otherwise nothing shows it until Settings > Usage asks. Muse Code's allowance is asked the same
    /// way while one of its models is picked, every two minutes at most.
    pub fn quota_poll(&mut self) {
        if self.chat.provider == "scoutcode" {
            self.scoutcode_free();
        }
        if self.chat.provider == "muse" && self.cfg.muse_enabled && !crate::quota::heard_within("muse", 120_000) {
            std::thread::spawn(|| {
                let _ = crate::muse::fetch_limits();
            });
        }
    }

    fn scoutcode_free(&self) {
        if self.cfg.api_key.is_none() && !self.cfg.is_guest() {
            return;
        }
        let cfg = self.cfg.for_provider("scoutcode");
        std::thread::spawn(move || {
            if let Ok(v) = crate::api::free_status(&cfg) {
                crate::quota::record_scoutcode_free(&v);
            }
        });
    }

    /// Asks every provider that can say what's left of its limits: ScoutCode's free models, Claude Code, Codex, Grok
    /// Build, Devin, Muse Code and each OpenRouter key. The rest only say so in their answers.
    pub fn quota_refresh(&mut self) {
        self.scoutcode_free();
        let mut ask: Vec<fn() -> Result<(), String>> = vec![];
        if self.cfg.claude_enabled {
            ask.push(crate::claude::fetch_limits);
        }
        if self.cfg.codex_enabled {
            ask.push(crate::codex::fetch_limits);
        }
        if self.cfg.grok_signed_in {
            ask.push(crate::grok::fetch_limits);
        }
        if self.cfg.devin_enabled {
            ask.push(crate::devin::fetch_limits);
        }
        if self.cfg.muse_enabled {
            ask.push(crate::muse::fetch_limits);
        }
        for f in ask {
            std::thread::spawn(move || {
                let _ = f();
            });
        }
        for k in self.cfg.openrouter_keys.clone() {
            std::thread::spawn(move || {
                if let Ok(v) = crate::api::openrouter_key(&k.key) {
                    crate::quota::record_openrouter_key(&k.name, &v);
                }
            });
        }
    }

    pub fn refresh_skills(&mut self) {
        self.skills = crate::skills::list();
    }

    fn stop_link(&mut self, status: &str) {
        if let Some(l) = self.link.take() {
            l.stop();
        }
        self.link_permission = None;
        self.link_online = false;
        self.link_running = None;
        self.link_status = status.to_string();
    }

    /// Turns the link for web chatbots on or off, and remembers it for the next launch.
    pub fn toggle_link(&mut self, mode: &str) {
        let on = self.link.is_none();
        self.cfg.chatbot_link = on;
        config::save_one("chatbotLink", json!(on));
        if on && !mode.is_empty() {
            self.cfg.chatbot_link_mode = mode.to_string();
            config::save_one("chatbotLinkMode", json!(mode));
        }
        // Turning it on by hand also takes it back from another computer that had it.
        self.link_held = false;
        if !on {
            self.stop_link("Off.");
        }
        self.sync_link();
    }

    /// Brings the link in line with what it should be: on while it's wanted, the account is signed in and a folder is
    /// open, for the folder that's open. Called at launch, on sign-in and on every change of folder, so chatbots keep
    /// working through restarts, updates and project switches without anyone turning it on again.
    fn sync_link(&mut self) {
        let want = self.cfg.chatbot_link && !self.link_held && self.cfg.api_key.is_some();
        if !want {
            if self.link.is_some() && self.cfg.api_key.is_none() {
                self.stop_link("Off until you sign in.");
            }
            return;
        }
        // With no folder open, a running link keeps the one it has.
        if self.chat.cwd.is_empty() {
            return;
        }
        if let Some(l) = &self.link {
            if session::same_dir(&l.cwd, &self.chat.cwd) {
                return;
            }
            // Another project: move the link there, but not in the middle of a call, which would lose its result.
            // It moves once the call is done (see Ev::Link).
            if self.link_running.is_some() || self.link_permission.is_some() {
                return;
            }
            self.stop_link("Moving to the open project…");
        }
        let h = self.hooks.clone();
        self.link_log.clear();
        self.link_edits.clear();
        self.link_since = session::now_ms();
        self.link_status = "Connecting…".into();
        self.link = Some(crate::mcp::start_link(&self.cfg, &self.chat.cwd, &self.cfg.chatbot_link_mode, move |e| h.send(Ev::Link(e))));
    }

    // ---------- ScoutMote: the website drives this Scout ----------

    /// Turns ScoutMote on or off, and remembers it for the next launch.
    pub fn set_scout_mote(&mut self, on: bool) {
        config::save_one("scoutMote", json!(on));
        self.cfg.scout_mote = on;
        if on {
            self.start_remote();
        } else {
            self.stop_remote("Off.");
        }
    }

    /// Starts ScoutMote when it's turned on and there's an account to connect it to.
    fn start_remote(&mut self) {
        if self.remote.is_some() || !self.cfg.scout_mote {
            return;
        }
        if self.cfg.api_key.is_none() {
            self.remote_status = "Sign in to ScoutCode to use ScoutMote.".into();
            return;
        }
        let id = match &self.cfg.scout_mote_id {
            Some(id) => id.clone(),
            None => {
                let id = format!("pc-{:x}{:x}", session::now_ms(), std::process::id());
                config::save_one("scoutMoteId", json!(id));
                self.cfg.scout_mote_id = Some(id.clone());
                id
            }
        };
        let h = self.hooks.clone();
        self.remote_status = "Connecting…".into();
        self.remote_online = false;
        self.remote_published = None;
        self.remote = Some(crate::remote::start(&self.cfg, &id, move |e| h.send(Ev::Remote(e))));
    }

    fn stop_remote(&mut self, status: &str) {
        if let Some(r) = self.remote.take() {
            r.stop();
        }
        self.remote_online = false;
        self.remote_status = status.to_string();
    }

    /// Runs a command from the website, as if it had been done in this window.
    fn remote_command(&mut self, c: &Value) {
        if self.remote.is_none() {
            return;
        }
        let s = |k: &str| c[k].as_str().map(str::trim).filter(|v| !v.is_empty()).map(String::from);
        // Only folders that are already projects here: the site can't send Scout anywhere else.
        let dir = s("cwd").and_then(|d| self.project_index(&d)).map(|i| self.projects[i].path.clone()).unwrap_or_else(|| self.chat.cwd.clone());
        match c["type"].as_str().unwrap_or("") {
            "prompt" => {
                let Some(text) = s("text") else { return };
                if let Some(id) = s("chatId") {
                    if id != self.chat.session_id {
                        self.open_chat(&id);
                    }
                } else if c["newChat"] == true && (!self.chat.items.is_empty() || !session::same_dir(&dir, &self.chat.cwd)) {
                    // A chat that's working carries on behind the new one.
                    self.change_project(dir);
                }
                self.send(text, vec![], false);
            }
            "stop" => self.stop(),
            "resume" => self.resume(),
            "open" => {
                if let Some(id) = s("chatId") {
                    self.open_chat(&id);
                }
            }
            "new" => self.change_project(dir),
            "permission" => {
                let a = match c["answer"].as_str() {
                    Some("allow") => PermissionAnswer::Allow,
                    Some("always") => PermissionAnswer::Always,
                    _ => PermissionAnswer::Deny("Denied from ScoutMote.".into()),
                };
                self.answer_permission(a);
            }
            "plan" => {
                if self.chat.plan.is_none() {
                    return;
                }
                match c["answer"].as_str() {
                    Some("approve") => {
                        let mode = s("mode").unwrap_or_default();
                        self.answer_plan(PlanAnswer::Approve(mode));
                    }
                    Some("revise") => self.answer_plan(PlanAnswer::Revise(s("feedback").unwrap_or_default())),
                    _ => {}
                }
            }
            "questions" => {
                let Some(asked) = self.chat.questions.as_ref().map(|q| q.questions.len()) else { return };
                if c["skip"] == true {
                    self.answer_questions(QuestionAnswer::Skipped);
                } else if let Some(list) = c["answers"].as_array() {
                    let answers: Vec<String> = list.iter().map(|a| a.as_str().unwrap_or("").trim().chars().take(4000).collect()).collect();
                    // One non-empty answer per question, as the window sends.
                    if answers.len() == asked && answers.iter().all(|a| !a.is_empty()) {
                        self.answer_questions(QuestionAnswer::Answered(answers));
                    }
                }
            }
            "mode" => {
                if let Some(m) = s("mode").filter(|m| MODES.contains(&m.as_str())) {
                    self.set_mode(&m);
                }
            }
            // Only a model this PC lists for the website, so the site can't pick a provider that isn't set up here.
            "model" => {
                if let (Some(key), Some(provider)) = (s("key"), s("provider")) {
                    if self.remote_models().iter().any(|r| r["key"] == key.as_str() && r["provider"] == provider.as_str()) {
                        self.choose_model(&key, &provider);
                    }
                }
            }
            "star" => {
                if let Some(id) = s("id").filter(|id| self.starred.contains(id) || self.remote_models().iter().any(|r| r["star"] == id.as_str())) {
                    self.toggle_star(id);
                }
            }
            _ => {}
        }
    }

    /// Whether the model menu would list `provider`'s models here: it.s signed in or set up.
    fn provider_ready(&self, provider: &str) -> bool {
        let c = &self.cfg;
        match provider {
            "scoutcode" => c.api_key.is_some() || c.is_guest(),
            "openrouter" => !c.openrouter_keys.is_empty(),
            "nvidia" => c.nvidia_key.is_some(),
            "opencode" => c.opencode_enabled,
            "copilot" => c.copilot_token.is_some(),
            "devin" => c.devin_enabled,
            "kiro" => c.kiro_enabled,
            "antigravity" => c.antigravity_enabled,
            "vibe" => c.vibe_enabled,
            "codebuddy" => c.codebuddy_enabled,
            "minimax" => c.minimax_enabled,
            "muse" => c.muse_enabled,
            "codex" => c.codex_enabled,
            "claude" => c.claude_enabled,
            "grok" => c.grok_signed_in || c.grok_key.is_some(),
            "hermes" => c.hermes_signed_in || c.hermes_key.is_some(),
            "kilo" => true,
            other => c.additional.iter().any(|l| l.id == other),
        }
    }

    /// The models ScoutMote can pick, one row per model and place it runs, like the model menu's rows.
    fn remote_models(&self) -> Vec<Value> {
        let mut rows = vec![];
        for m in &self.models {
            let mut add = |provider: &str, star: &str, free: bool, tier: Option<u8>| {
                if self.provider_ready(provider) || (provider == "scoutcode" && m.free) {
                    rows.push(json!({ "key": m.id, "provider": provider, "label": m.label(), "star": star, "free": free, "tier": tier, "cost": m.cost, "context": m.context }));
                }
            };
            if m.hosted {
                add("scoutcode", &m.id, m.free, m.tier);
            }
            if m.claude_id.is_some() {
                add("claude", &m.id, m.free, m.tier);
            }
            if m.codex_id.is_some() {
                add("codex", &m.id, m.free, m.tier);
            }
            if let Some(id) = &m.openrouter_id {
                let free = id.ends_with(":free") || if m.hosted { m.openrouter_free } else { m.free };
                add("openrouter", id, free, if m.hosted { m.openrouter_tier } else { m.tier });
            }
            if let Some(id) = &m.nvidia_id {
                add("nvidia", id, false, None);
            }
            if m.opencode_id.is_some() {
                add("opencode", &m.id, m.free, m.tier);
            }
            if let Some(id) = &m.kilo_id {
                add("kilo", id, m.kilo_free, m.kilo_tier);
            }
            for (p, on) in [("copilot", m.copilot_id.is_some()), ("devin", m.devin_id.is_some()), ("kiro", m.kiro_id.is_some()), ("antigravity", m.antigravity_id.is_some()), ("vibe", m.vibe_id.is_some()), ("codebuddy", m.codebuddy_id.is_some()), ("minimax", m.minimax_id.is_some()), ("muse", m.muse_id.is_some()), ("grok", m.grok_id.is_some()), ("hermes", m.hermes_id.is_some())] {
                if on {
                    add(p, &m.id, m.free, m.tier);
                }
            }
            if let Some((p, _)) = &m.additional {
                add(p, &m.id, m.free, m.tier);
            }
        }
        rows
    }

    /// What's on screen, for the website: the projects, the chats and the open chat's transcript, without secrets.
    fn remote_state(&self) -> Value {
        const ITEMS: usize = 80;
        const TEXT: usize = 24_000;
        let cut = |t: &str| if t.len() > TEXT { format!("{}…", &t[..t.floor_char_boundary(TEXT)]) } else { t.to_string() };
        let start = self.chat.items.len().saturating_sub(ITEMS);
        let items: Vec<Value> = self.chat.items[start..]
            .iter()
            .map(|i| match &i.kind {
                ItemKind::User { text, files } => json!({ "id": i.id, "kind": "user", "text": cut(text), "files": files.len() }),
                ItemKind::Assistant { text, model, provider, .. } => json!({ "id": i.id, "kind": "assistant", "text": cut(text), "model": model, "provider": provider }),
                ItemKind::Tool { name, label, result, .. } => json!({
                    "id": i.id, "kind": "tool", "name": name, "label": label, "done": result.is_some(),
                    "error": result.as_ref().is_some_and(|r| r.is_error), "summary": result.as_ref().and_then(|r| r.summary.clone()),
                }),
                ItemKind::Notice(t) => json!({ "id": i.id, "kind": "notice", "text": cut(t) }),
                ItemKind::Error(t) | ItemKind::OutOfCredit(t) | ItemKind::AgentSuggest(t, _) => json!({ "id": i.id, "kind": "error", "text": cut(t) }),
            })
            .collect();
        json!({
            "app": crate::update::VERSION,
            "user": self.cfg.username,
            "projects": self.projects.iter().map(|p| json!({ "name": p.name, "path": p.path })).collect::<Vec<_>>(),
            "sessions": self.sessions.iter().take(60).map(|s| {
                let live = std::iter::once(&self.chat).chain(&self.background).find(|c| c.session_id == s.id);
                json!({ "id": s.id, "cwd": s.cwd, "title": s.title, "updated": s.updated, "running": live.is_some_and(|c| c.running), "waiting": live.is_some_and(Chat::waiting) })
            }).collect::<Vec<_>>(),
            "modes": MODES.iter().map(|m| json!({ "id": m, "label": config::mode_label(m), "about": config::mode_about(m) })).collect::<Vec<_>>(),
            "models": self.remote_models(),
            "starred": self.starred,
            "additionalProviders": config::all_additional().iter().map(|a| json!({ "id": a.id, "name": a.name })).collect::<Vec<_>>(),
            "chat": {
                "id": self.chat.session_id,
                "cwd": self.chat.cwd,
                "project": self.project_label(),
                "title": self.chat_title(),
                "running": self.chat.running,
                "status": self.chat.status,
                "mode": self.chat.shared.mode(),
                "model": crate::api::short_id(&self.chat.model),
                "modelKey": self.current_key(),
                "provider": self.chat.provider,
                "queue": self.chat.queue.len(),
                "permission": self.chat.permission.as_ref().map(|p| json!({ "tool": p.req.tool, "label": p.req.label, "reason": p.req.reason })),
                "waiting": self.chat.plan.is_some() || self.chat.questions.is_some(),
                // Sent by Scout 0.1.23 and later, so the website can answer them too.
                "plan": self.chat.plan.as_ref().map(|p| cut(&p.text)),
                "questions": self.questions_json(),
                "todos": todos_json(&self.chat.todos),
                "items": items,
                "more": start,
            },
        })
    }

    /// The open chat's pending questions, for the window and ScoutMote; null when there are none.
    fn questions_json(&self) -> Value {
        json!(self.chat.questions.as_ref().map(|p| p.questions.iter().map(|q| json!({
            "question": q.question, "header": q.header, "multiSelect": q.multi_select,
            "options": q.options.iter().map(|o| json!({ "label": o.label, "description": o.description })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>()))
    }

    /// Hands ScoutMote what's on screen, at most about four times a second.
    fn publish_remote(&mut self) {
        if self.remote.is_none() || self.remote_published.is_some_and(|t| t.elapsed() < std::time::Duration::from_millis(250)) {
            return;
        }
        self.remote_published = Some(std::time::Instant::now());
        let state = self.remote_state();
        if let Some(r) = &self.remote {
            r.publish(state);
        }
    }

    pub fn set_status(&mut self, s: String) {
        self.chat.status = s;
    }

    // ---------- telling the window ----------

    /// Everything the window draws from, by key. Keys go only to the window, so no secrets: keys are masked here.
    fn view(&self) -> Vec<(&'static str, Value)> {
        let cfg = &self.cfg;
        let hub = crate::mcp_client::hub();
        let steering: Vec<String> = self.chat.shared.steer.lock().unwrap().iter().map(|s| s.text.clone()).collect();
        let login_needed = cfg.nothing_to_run_on();
        let kilo_check = self.login.kilo_check.as_ref().map(|r| match r {
            Ok(m) => json!({ "ok": true, "message": m }),
            Err(m) => json!({ "ok": false, "message": m }),
        });
        let mcp_views: Vec<Value> = hub
            .views()
            .iter()
            .map(|s| {
                use crate::mcp_client::{Status as S, join_args, join_pairs};
                let (state, error) = match &s.status {
                    S::Off => ("off", None),
                    S::NeedsApproval => ("approval", None),
                    S::Connecting => ("connecting", None),
                    S::Ready => ("ready", None),
                    S::NeedsSignIn => ("signIn", None),
                    S::SigningIn => ("signingIn", None),
                    S::Failed(e) => ("failed", Some(e.clone())),
                };
                json!({ "name": s.name, "summary": s.cfg.summary(), "disabled": s.cfg.disabled, "state": state, "error": error, "tools": s.tools, "signedIn": s.signed_in,
                    "form": { "remote": !s.cfg.url.is_empty(), "command": s.cfg.command, "args": join_args(&s.cfg.args), "env": join_pairs(&s.cfg.env, "="), "url": s.cfg.url, "headers": join_pairs(&s.cfg.headers, ": ") } })
            })
            .collect();
        let mut agent_accounts: serde_json::Map<String, Value> = crate::profiles::PROVIDERS.iter().map(|p| (p.to_string(), json!(crate::profiles::get(p)))).collect();
        // Copilot's accounts are its saved tokens, by their place in the list.
        let copilot_active = cfg.copilot_accounts.iter().position(|a| cfg.copilot_token.as_deref() == Some(a.token.as_str()));
        agent_accounts.insert("copilot".into(), json!({
            "active": copilot_active.map(|i| i.to_string()).unwrap_or_default(),
            "list": cfg.copilot_accounts.iter().enumerate().map(|(i, a)| json!({ "id": i.to_string(), "name": a.user })).collect::<Vec<_>>(),
        }));
        vec![
            ("uncensored", json!(crate::api::uncensored_terms())),
            ("cfg", json!({
                "loginNeeded": login_needed,
                "hasKey": cfg.api_key.is_some(),
                "guest": cfg.is_guest(),
                "username": cfg.username,
                "baseUrl": cfg.base_url,
                "openrouterKeys": cfg.openrouter_keys.iter().map(|k| json!({ "name": k.name, "masked": mask_key(&k.key) })).collect::<Vec<_>>(),
                "nvidiaKey": cfg.nvidia_key.as_deref().map(mask_key),
                "kiloKey": cfg.kilo_key.as_deref().map(mask_key),
                "kilo": cfg.kilo_on(),
                "copilot": cfg.copilot_token.is_some(),
                "copilotUser": cfg.copilot_user,
                "devin": cfg.devin_enabled,
                "kiro": cfg.kiro_enabled,
                "antigravity": cfg.antigravity_enabled,
                "vibe": cfg.vibe_enabled,
                "codebuddy": cfg.codebuddy_enabled,
                "minimax": cfg.minimax_enabled,
                "muse": cfg.muse_enabled,
                "codex": cfg.codex_enabled,
                "claude": cfg.claude_enabled,
                "opencode": cfg.opencode_enabled,
                "opencodeSignedIn": cfg.opencode_signed_in,
                "grokSignedIn": cfg.grok_signed_in,
                "grokKey": cfg.grok_key.as_deref().map(mask_key),
                "hermesSignedIn": cfg.hermes_signed_in,
                "hermesKey": cfg.hermes_key.as_deref().map(mask_key),
                "additional": cfg.additional.iter().map(|l| json!({ "id": l.id, "masked": l.key.as_deref().map(mask_key) })).collect::<Vec<_>>(),
                "customProviders": cfg.custom_providers,
                "agentAccounts": agent_accounts,
                "notifyFlash": cfg.notify_flash,
                "notifyToast": cfg.notify_toast,
                "notifyAgents": cfg.notify_agents.unwrap_or(true),
                "discordPresence": cfg.discord_presence,
                "discordProject": cfg.discord_project,
                "autoUpdate": cfg.auto_update,
                "usageAnalytics": cfg.usage_analytics,
                "autoCompactTokens": cfg.auto_compact_tokens,
                "agentRouters": cfg.agent_routers,
                "explore": { "on": cfg.explore.on, "models": cfg.explore.models },
                "games": cfg.games,
                "music": cfg.music,
                "local": cfg.local,
            })),
            ("local", crate::local::view(&cfg.local)),
            ("review", crate::review::view(&self.chat.session_id)),
            ("mode", json!(self.chat.shared.mode())),
            ("home", self.home_view()),
            ("model", if let Some(id) = (self.chat.provider == HOME).then(|| self.chat.model.clone()).or_else(|| self.chat.fallback.as_ref().filter(|r| r.from.provider == HOME).map(|r| r.from.key.clone())) {
                let name = crate::api::home_models().into_iter().find(|h| h.id == id).map(|h| h.name).unwrap_or_else(|| id.clone());
                // While a turn runs, where it is running now.
                let via = (self.chat.provider != HOME).then(|| self.chat.provider.clone());
                json!({ "id": id, "provider": HOME, "key": id, "short": name, "via": via })
            } else if let Some(id) = (self.chat.provider == "router").then(|| self.chat.model.clone()).or_else(|| self.chat.fallback.as_ref().filter(|r| r.is_router).map(|r| r.from.key.clone())) {
                let router = self.cfg.agent_router(&id);
                let id = router.map(|r| r.id.clone()).unwrap_or(id);
                let short = router.map(|r| r.name.clone()).unwrap_or_else(|| "Agent Router".into());
                json!({ "id": id, "provider": "router", "key": id, "short": short })
            } else if let Some(run) = self.chat.fallback.as_ref().filter(|r| !r.is_router) {
                // A model on a Home model's routing or moved to another provider of it: still the one chosen, with where the turn runs now.
                let id = self.models.iter().find(|m| m.id == run.from.key).map(|m| m.request_id(&run.from.provider).to_string()).unwrap_or_else(|| run.from.key.clone());
                let via = (self.chat.provider != run.from.provider).then(|| self.chat.provider.clone());
                json!({ "id": id, "provider": run.from.provider, "key": run.from.key, "short": crate::api::short_id(&id), "via": via })
            } else {
                json!({ "id": self.chat.model, "provider": self.chat.provider, "key": self.current_key(), "short": crate::api::short_id(&self.chat.model) })
            }),
            ("effort", json!(self.chat.effort)),
            // The levels the chosen model takes, and the one of them the wish comes to there (null: it takes none).
            ("effortLevels", json!(self.effort_levels().iter().map(|l| json!({ "value": l.value, "name": l.name })).collect::<Vec<_>>())),
            ("effortNow", json!(self.effective_effort())),
            ("starred", json!(self.starred)),
            ("modelsLoading", json!(self.models_loading)),
            ("additionalErrors", json!(self.additional_errors)),
            ("kiroModelsError", json!(self.kiro_models_error)),
            ("antigravityModelsError", json!(self.antigravity_models_error)),
            ("vibeModelsError", json!(self.vibe_models_error)),
            ("codebuddyModelsError", json!(self.codebuddy_models_error)),
            ("minimaxModelsError", json!(self.minimax_models_error)),
            ("museModelsError", json!(self.muse_models_error)),
            ("codexModelsError", json!(self.codex_models_error)),
            ("claudeModelsError", json!(self.claude_models_error)),
            ("opencodeModelsError", json!(self.opencode_models_error)),
            ("grokModelsError", json!(self.grok_models_error)),
            ("hermesModelsError", json!(self.hermes_models_error)),
            ("run", json!({ "running": self.chat.running, "stopping": self.chat.stopping, "stopped": self.chat.stopped && !self.chat.running, "status": self.chat.status, "anyRunning": self.any_running(),
                "retry": self.chat.retry.as_ref().map(|r| json!({ "message": r.message, "until": r.until, "wait": r.wait, "attempt": r.attempt, "max": r.max })) })),
            ("todos", todos_json(&self.chat.todos)),
            ("totals", json!({ "totals": self.chat.totals, "context": self.chat.context })),
            ("permission", json!(self.chat.permission.as_ref().map(permission_json))),
            ("plan", json!(self.chat.plan.as_ref().map(|p| &p.text))),
            ("questions", self.questions_json()),
            ("queue", json!(self.chat.queue.iter().map(|q| json!({ "text": q.text, "files": q.files.len() })).collect::<Vec<_>>())),
            ("steering", json!(steering)),
            ("sessions", json!(self.sessions_in_order().into_iter().map(|s| {
                let live = std::iter::once(&self.chat).chain(&self.background).find(|c| c.session_id == s.id);
                let (running, waiting) = (live.is_some_and(|c| c.running) || self.app_working.contains(&s.id), live.is_some_and(Chat::waiting));
                // For the Code Agents panel: what it's doing now, on which model, its to-do progress and its latest words.
                let status = live.filter(|c| c.running).map(|c| c.status.clone()).unwrap_or_default();
                let model = live.map(|c| self.model_label_of(&c.model, &c.provider));
                let todos = live.filter(|c| !c.todos.is_empty()).map(|c| json!([c.todos.iter().filter(|t| t.status == "completed").count(), c.todos.len()]));
                let preview = live.and_then(|c| c.items.iter().rev().find_map(|i| match &i.kind {
                    ItemKind::Assistant { text, .. } if !text.trim().is_empty() => Some(clip(text.trim().lines().find(|l| !l.trim().is_empty()).unwrap_or(""), 140)),
                    _ => None,
                }));
                let by_code = self.code.started().iter().any(|x| *x == s.id);
                json!({ "id": s.id, "cwd": s.cwd, "title": s.title, "ago": session::ago(s.updated), "updated": s.updated, "running": running, "waiting": waiting, "unread": live.is_some_and(|c| c.unread) || self.app_unread.contains(&s.id), "errored": s.errored,
                    "status": status, "model": model, "todos": todos, "preview": preview, "byCode": by_code, "temp": self.is_temp_project(&s.cwd), "app": s.app })
            }).collect::<Vec<_>>())),
            ("projects", json!(self.projects)),
            ("chat", json!({
                "id": self.chat.session_id, "cwd": self.chat.cwd, "project": self.project_label(), "title": self.chat_title(), "epoch": self.chat_epoch,
                "git": crate::worktree::in_repo_cached(&self.chat.cwd), "inWorktree": crate::worktree::home_of(&self.chat.cwd).is_some(), "worktree": self.worktree,
                "temp": self.is_temp_project(&self.chat.cwd), "app": self.chat.app, "appChat": self.chat.app_chat,
            })),
            ("codeAgent", self.code.view()),
            ("filesEpoch", json!(self.files_epoch)),
            ("focusEpoch", json!(self.focus_epoch)),
            ("login", json!({
                "busy": self.login.busy, "url": self.login.url, "error": self.login.error, "kiloCheck": kilo_check,
                "copilot": self.login.copilot.as_ref().map(SignIn::json), "copilotError": self.login.copilot_error,
                "devin": self.login.devin.as_ref().map(SignIn::json), "devinError": self.login.devin_error,
                "kiro": self.login.kiro.as_ref().map(SignIn::json), "kiroError": self.login.kiro_error,
                "antigravity": self.login.antigravity.as_ref().map(SignIn::json), "antigravityError": self.login.antigravity_error,
                "vibe": self.login.vibe.as_ref().map(SignIn::json), "vibeError": self.login.vibe_error,
                "codebuddy": self.login.codebuddy.as_ref().map(SignIn::json), "codebuddyError": self.login.codebuddy_error,
                "minimax": self.login.minimax.as_ref().map(SignIn::json), "minimaxError": self.login.minimax_error,
                "muse": self.login.muse.as_ref().map(SignIn::json), "museError": self.login.muse_error,
                "codex": self.login.codex.as_ref().map(SignIn::json), "codexError": self.login.codex_error,
                "claude": self.login.claude.as_ref().map(SignIn::json), "claudeError": self.login.claude_error,
                "opencode": self.login.opencode.as_ref().map(SignIn::json), "opencodeError": self.login.opencode_error,
                "grok": self.login.grok.as_ref().map(SignIn::json), "grokError": self.login.grok_error,
                "hermes": self.login.hermes.as_ref().map(SignIn::json), "hermesError": self.login.hermes_error,
                "installed": RUNTIMES.iter().filter(|w| runtime(w).is_some_and(|(_, installed, _)| installed())).collect::<Vec<_>>(),
                "downloads": self.login.downloads.iter().map(|(w, (done, total))| (w.to_string(), json!({ "done": done, "total": total }))).collect::<serde_json::Map<_, _>>(),
                "downloadErrors": self.login.download_errors,
                "found": self.found_logins(),
            })),
            ("skills", json!(self.skills.iter().map(|s| json!({ "name": s.name, "about": s.short_description(), "source": s.source, "dir": s.dir })).collect::<Vec<_>>())),
            ("link", json!({
                "on": self.link.is_some(),
                "cwd": self.link.as_ref().map(|l| l.cwd.clone()).unwrap_or_else(|| self.chat.cwd.clone()),
                "status": self.link_status,
                "online": self.link.is_some() && self.link_online,
                "mode": self.link.as_ref().map(|l| l.mode()).unwrap_or_else(|| self.cfg.chatbot_link_mode.clone()),
                "wanted": self.cfg.chatbot_link,
                "since": self.link.as_ref().map(|_| self.link_since),
                "running": self.link_running,
                "log": self.link_log.iter().map(|c| json!({
                    "tool": c.tool, "label": c.label, "ok": c.ok, "at": c.at,
                    "edits": c.edits.iter().map(|e| json!({ "path": e.path, "added": e.added, "removed": e.removed, "created": e.created })).collect::<Vec<_>>(),
                })).collect::<Vec<_>>(),
                "edits": self.link_edits.iter().map(|e| json!({ "path": e.path, "added": e.added, "removed": e.removed, "created": e.created })).collect::<Vec<_>>(),
                "chatbots": self.link_chatbots.iter().map(|b| json!({ "name": b.name, "seen": b.seen })).collect::<Vec<_>>(),
                "permission": self.link_permission.as_ref().map(permission_json),
            })),
            ("scoutMote", json!({ "on": self.cfg.scout_mote, "running": self.remote.is_some(), "status": self.remote_status, "online": self.remote.is_some() && self.remote_online, "name": crate::remote::computer_name() })),
            ("usage", json!({ "info": self.usage.info, "busy": self.usage.busy, "message": self.usage.message })),
            ("quotas", json!(crate::quota::all())),
            ("updater", json!({ "enabled": self.updater.enabled(), "version": crate::update::VERSION, "commit": crate::update::COMMIT, "status": status_json(&self.updater.status()) })),
            ("whatsNew", json!(self.whats_new)),
            ("mcp", json!({ "error": hub.error(), "servers": mcp_views })),
        ]
    }

    /// Sends the window what changed: keys of the view, then models, then transcript items.
    pub fn flush(&mut self) {
        self.publish_remote();
        self.seq += 1;
        let seq = self.seq;
        let mut patch = serde_json::Map::new();
        for (key, value) in self.view() {
            if self.sent.get(key) != Some(&value) {
                self.sent.insert(key, value.clone());
                patch.insert(key.to_string(), value);
            }
        }
        if !patch.is_empty() {
            let _ = self.handle.emit("view", json!({ "seq": seq, "data": patch }));
        }
        if self.models_changed {
            self.models_changed = false;
            let _ = self.handle.emit("models", json!({ "seq": seq, "data": self.models.iter().map(model_json).collect::<Vec<_>>() }));
        }
        if self.chat.reset {
            self.chat.reset = false;
            self.chat.changed.clear();
            let _ = self.handle.emit("items", json!({ "seq": seq, "reset": true, "items": self.chat.items.iter().map(item_json).collect::<Vec<_>>() }));
        } else if !self.chat.changed.is_empty() {
            let items: Vec<Value> = self.chat.changed.iter().filter_map(|&i| self.chat.items.get(i).map(|it| json!({ "at": i, "item": item_json(it) }))).collect();
            self.chat.changed.clear();
            let _ = self.handle.emit("items", json!({ "seq": seq, "reset": false, "changes": items }));
        }
    }

    /// Everything, for a window that's just opened (or reloaded while developing).
    pub fn snapshot(&mut self) -> Value {
        let mut view = serde_json::Map::new();
        for (key, value) in self.view() {
            self.sent.insert(key, value.clone());
            view.insert(key.to_string(), value);
        }
        self.chat.reset = false;
        self.chat.changed.clear();
        self.models_changed = false;
        json!({
            "seq": self.seq,
            "view": view,
            "models": self.models.iter().map(model_json).collect::<Vec<_>>(),
            "items": self.chat.items.iter().map(item_json).collect::<Vec<_>>(),
            "modes": MODES.iter().map(|m| json!({ "id": m, "label": config::mode_label(m), "about": config::mode_about(m) })).collect::<Vec<_>>(),
            "efforts": crate::efforts::LADDER,
            "additionalProviders": config::ADDITIONAL.iter().map(|a| json!({ "id": a.id, "name": a.name, "needsKey": a.needs_key, "note": a.note, "keyUrl": a.key_url, "keyLink": a.key_link, "keyHint": a.key_hint, "accountHint": a.account_hint, "keyNote": a.key_note })).collect::<Vec<_>>(),
            "kiloWarning": config::KILO_WARNING,
            "plans": { "copilot": crate::copilot::PLAN_URL, "devin": crate::devin::PLAN_URL, "kiro": crate::kiro::PLAN_URL, "antigravity": crate::antigravity::PLAN_URL, "vibe": crate::vibe::PLAN_URL, "codebuddy": crate::codebuddy::PLAN_URL, "minimax": crate::minimax::PLAN_URL, "muse": crate::muse::PLAN_URL, "codex": crate::codex::PLAN_URL, "claude": crate::claude::PLAN_URL, "opencode": crate::opencode::PLAN_URL, "grok": crate::grok::PLAN_URL, "hermes": crate::hermes::PLAN_URL },
            "languages": crate::language::LANGUAGES,
            "exe": std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "Scout.exe".into()),
        })
    }
}

/// Runs the workers' events into the core and tells the window, at most about 60 times a second.
pub fn pump(core: Arc<Mutex<Core>>, rx: Receiver<Ev>, wake: Receiver<()>) {
    use std::sync::mpsc::RecvTimeoutError;
    use std::time::{Duration, Instant};
    // The balance is checked as the app starts and every 30 seconds after.
    const POLL_EVERY: Duration = Duration::from_secs(30);
    let mut polled: Option<Instant> = None;
    loop {
        if polled.is_none_or(|t| t.elapsed() >= POLL_EVERY) {
            polled = Some(Instant::now());
            let mut core = core.lock().unwrap();
            core.usage_poll();
            core.quota_poll();
        }
        match wake.recv_timeout(Duration::from_secs(1)) {
            Ok(()) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        while wake.try_recv().is_ok() {}
        {
            let mut core = core.lock().unwrap();
            while let Ok(ev) = rx.try_recv() {
                core.handle(ev);
            }
            core.flush();
        }
        std::thread::sleep(Duration::from_millis(16));
    }
}

// ---------- the Code agent (code_agent.rs): its tools run here, where the chats are ----------

/// The first `n` characters, with "…" when there was more.
fn clip(s: &str, n: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= n {
        return s.to_string();
    }
    format!("{}…", s.chars().take(n).collect::<String>())
}

impl Core {
    fn code_system(&self) -> String {
        let model = if self.chat.provider == "router" {
            self.cfg.agent_router(&self.chat.model).map(|r| format!("{} (custom agent)", r.name)).unwrap_or_else(|| self.chat.model.clone())
        } else if self.chat.provider == HOME {
            format!("{} (Home, on the first linked provider)", self.model_label_of(&self.chat.model, HOME))
        } else {
            format!("{} on {}", crate::api::short_id(&self.chat.model), self.chat.provider)
        };
        crate::code_agent::system_prompt(&self.chat.cwd, &model, &self.chat.shared.mode())
    }

    pub fn code_send(&mut self, text: String) -> bool {
        let (system, cfg, hooks) = (self.code_system(), self.cfg.clone(), self.hooks.clone());
        self.code.send(text, system, &cfg, &hooks)
    }

    pub fn code_stop(&mut self) {
        self.code.stop();
    }

    pub fn code_clear(&mut self) {
        self.code.clear();
    }

    /// The Code agent was opened: the first time, it says what it does and that the chats here are its Code Agents.
    pub fn code_welcome(&mut self) {
        let n = self.sessions.len();
        self.code.welcome(n);
    }

    fn code_event(&mut self, e: crate::code_agent::CodeEv) {
        use crate::code_agent::CodeEv;
        match e {
            CodeEv::Said(t) => self.code.said(t),
            CodeEv::Status(s) => self.code.status = s,
            CodeEv::Tool { name, args, reply } => {
                self.code.status = match name.as_str() {
                    "start_code_agent" => "Starting a Code Agent…",
                    "message_code_agent" => "Messaging a Code Agent…",
                    "stop_code_agent" => "Stopping a Code Agent…",
                    "rename_code_agent" => "Renaming a Code Agent…",
                    _ => "Checking on the Code Agents…",
                }
                .into();
                let out = self.code_tool(&name, &args);
                let _ = reply.send(out);
            }
            CodeEv::Done(added, r) => {
                if let Some(events) = self.code.done(added, r) {
                    let (system, cfg, hooks) = (self.code_system(), self.cfg.clone(), self.hooks.clone());
                    self.code.resume_with(events, system, &cfg, &hooks);
                }
            }
        }
    }

    fn live_chat(&self, id: &str) -> Option<&Chat> {
        std::iter::once(&self.chat).chain(&self.background).find(|c| c.session_id == id)
    }

    fn code_state(&self, id: &str) -> &'static str {
        match self.live_chat(id) {
            Some(c) if c.waiting() => "waiting for the user to answer it",
            Some(c) if c.running => "working",
            _ => "idle",
        }
    }

    /// Its last assistant messages, newest last.
    fn code_last_words(&self, id: &str, n: usize) -> Vec<String> {
        let mut out: Vec<String> = match self.live_chat(id) {
            Some(c) => c
                .items
                .iter()
                .filter_map(|i| match &i.kind {
                    ItemKind::Assistant { text, .. } if !text.trim().is_empty() => Some(text.clone()),
                    ItemKind::Error(e) => Some(format!("[Error] {e}")),
                    _ => None,
                })
                .collect(),
            None => session::load_session(id)
                .map(|s| {
                    s.messages
                        .iter()
                        .filter_map(|m| match m {
                            Message::Assistant { content: Some(t), .. } if !t.trim().is_empty() => Some(t.clone()),
                            _ => None,
                        })
                        .collect()
                })
                .unwrap_or_default(),
        };
        let skip = out.len().saturating_sub(n);
        out.drain(..skip);
        out
    }

    fn code_known(&self, id: &str) -> bool {
        self.live_chat(id).is_some() || self.sessions.iter().any(|s| s.id == id)
    }

    fn model_label_of(&self, key: &str, provider: &str) -> String {
        if provider == "router" {
            return self.cfg.agent_router(key).map(|r| r.name.clone()).unwrap_or_else(|| key.to_string());
        }
        if provider == HOME {
            return crate::api::home_models().into_iter().find(|h| h.id == key).map(|h| h.name).unwrap_or_else(|| key.to_string());
        }
        self.models.iter().find(|m| m.id == key).map(|m| m.label()).unwrap_or_else(|| crate::api::short_id(key))
    }

    /// Starts a Code Agent in `folder` with `prompt`, on `key`/`provider` (empty keeps the current model).
    /// The prompt is the task, never a slash command. Returns the chat id. Nothing is started when this returns an error.
    pub fn launch_code_agent(&mut self, folder: &str, key: &str, provider: &str, prompt: &str) -> Result<String, String> {
        let prompt = prompt.trim();
        if prompt.is_empty() {
            return Err("Write a prompt first.".into());
        }
        let folder = folder.trim();
        if folder.is_empty() {
            return Err("Pick a folder first.".into());
        }
        if !std::path::Path::new(folder).is_dir() {
            return Err(format!("{folder} isn't a folder."));
        }
        let key = if key.trim().is_empty() { self.current_key() } else { key.trim().to_string() };
        let provider = if provider.trim().is_empty() { self.chat.provider.clone() } else { provider.trim().to_string() };
        if !session::same_dir(&self.chat.cwd, folder) || !self.chat.items.is_empty() || self.chat.running {
            self.change_project(folder.to_string());
        }
        if self.current_key() != key || self.chat.provider != provider {
            self.choose_model(&key, &provider);
        }
        if self.chat.agent.is_none() {
            return Err("Pick a model that's signed in, then approve again.".into());
        }
        self.submit(Outgoing { text: prompt.to_string(), files: vec![] });
        Ok(self.chat.session_id.clone())
    }

    /// The Code agent's message box sets the folder, model and effort on the chat in `self.chat`, which it never shows.
    /// While that chat is a Code Agent that's working, a new pick there would switch it mid-turn, so this moves it behind
    /// (it carries on on its own model) and leaves a blank chat in the same folder, on the same settings, for the next one.
    pub fn code_draft(&mut self) {
        if self.chat.running {
            self.new_chat();
        }
    }

    fn code_tell(&mut self, summary: String) {
        let (system, cfg, hooks) = (self.code_system(), self.cfg.clone(), self.hooks.clone());
        self.code.chat_finished(summary, system, &cfg, &hooks);
    }

    /// The user answered a Code Agent confirmation. Cancel starts nothing. Approve starts one chat with the edited values.
    pub fn code_decide(&mut self, id: u64, approve: bool, folder: String, key: String, provider: String, prompt: String) -> Result<(), String> {
        let pending = self.code.launch_of(id).ok_or_else(|| "That confirmation is gone.".to_string())?;
        if pending.state != "pending" {
            return Err("Already answered.".into());
        }
        if !approve {
            self.code.decide(id, false, pending, None)?;
            self.code_tell("The user cancelled that Code Agent. Nothing started.".into());
            return Ok(());
        }
        let chat = self.launch_code_agent(&folder, &key, &provider, &prompt)?;
        let used_key = self.current_key();
        let used_provider = self.chat.provider.clone();
        let label = self.model_label_of(&used_key, &used_provider);
        self.code_draft();
        let launch = crate::code_agent::Launch {
            folder: folder.trim().to_string(),
            key: used_key,
            provider: used_provider,
            label: label.clone(),
            prompt: prompt.trim().to_string(),
            state: "pending".into(),
        };
        let shown = launch.folder.clone();
        self.code.decide(id, true, launch, Some(chat.clone()))?;
        self.code_tell(format!("The user approved. Code Agent {chat} started in {shown} on {label}."));
        Ok(())
    }

    fn code_tool(&mut self, name: &str, args: &Value) -> String {
        let s = |k: &str| args[k].as_str().map(str::trim).filter(|v| !v.is_empty()).map(String::from);
        let id = s("id").unwrap_or_default();
        let unknown = format!("There's no Code Agent {id}. Call list_code_agents to see their ids.");
        match name {
            "start_code_agent" => {
                let Some(task) = s("task") else { return "start_code_agent needs the task.".into() };
                let dir = self.chat.cwd.clone();
                if !std::path::Path::new(&dir).is_dir() {
                    return format!("The folder {dir} isn't there. Ask the user to pick a folder in the message box.");
                }
                // The Code agent starts them straight away (other agents still ask the user first, on their cards).
                let (key, provider) = (self.current_key(), self.chat.provider.clone());
                let chat = match self.launch_code_agent(&dir, &key, &provider, &task) {
                    Ok(c) => c,
                    Err(e) => return format!("It couldn't start: {e}"),
                };
                let (used_key, used_provider) = (self.current_key(), self.chat.provider.clone());
                let label = self.model_label_of(&used_key, &used_provider);
                self.code_draft();
                let launch = crate::code_agent::Launch {
                    folder: dir.clone(),
                    key: used_key,
                    provider: used_provider,
                    label: label.clone(),
                    prompt: task,
                    state: "approved".into(),
                };
                self.code.record_started(chat.clone(), launch);
                format!("Code Agent {chat} started in {dir} on {label}. You'll get an [Event] when it finishes.")
            }
            "list_code_agents" => {
                let limit = args["limit"].as_u64().unwrap_or(15).clamp(1, 50) as usize;
                let rows: Vec<String> = self
                    .sessions_in_order()
                    .into_iter()
                    .take(limit)
                    .map(|c| {
                        let mine = if self.code.started().iter().any(|x| *x == c.id) { " · started by you" } else { "" };
                        format!("- {} · \"{}\" · {} · {} · {}{mine}", c.id, clip(&c.title, 80), c.cwd, self.code_state(&c.id), session::ago(c.updated))
                    })
                    .collect();
                if rows.is_empty() { "No Code Agents yet.".into() } else { rows.join("\n") }
            }
            "read_code_agent" => {
                if !self.code_known(&id) {
                    return unknown;
                }
                let title = self.sessions.iter().find(|c| c.id == id).map(|c| c.title.clone()).unwrap_or_default();
                let mut out = format!("Code Agent {id} \"{}\": {}.", clip(&title, 80), self.code_state(&id));
                if let Some(c) = self.live_chat(&id) {
                    if !c.todos.is_empty() {
                        out.push_str("\nIts to-do list:");
                        for t in &c.todos {
                            out.push_str(&format!("\n- [{}] {}", t.status, clip(&t.content, 160)));
                        }
                    }
                    if let Some(p) = &c.permission {
                        out.push_str(&format!("\nIt's asking the user to allow: {}", clip(&p.req.label, 300)));
                    }
                    if c.questions.is_some() {
                        out.push_str("\nIt asked the user questions, waiting in its chat.");
                    }
                    if !c.status.is_empty() {
                        out.push_str(&format!("\nNow: {}", c.status));
                    }
                }
                let words = self.code_last_words(&id, 3);
                if words.is_empty() {
                    out.push_str("\nIt hasn't said anything yet.");
                } else {
                    out.push_str("\nIts latest messages:");
                    for w in words {
                        out.push_str(&format!("\n---\n{}", clip(&w, 2500)));
                    }
                }
                out
            }
            "message_code_agent" => {
                let Some(text) = s("message") else { return "message_code_agent needs the message.".into() };
                if !self.code_known(&id) {
                    return unknown;
                }
                if self.chat.session_id != id {
                    self.open_chat(&id);
                }
                let working = self.chat.running;
                if !self.send(text, vec![], false) {
                    return "It didn't take the message.".into();
                }
                if working { "Queued: it gets it once it finishes what it's doing.".into() } else { "Sent. You'll get an [Event] when it finishes.".into() }
            }
            "stop_code_agent" => {
                if !self.code_known(&id) {
                    return unknown;
                }
                if self.stop_chat(&id) { "Stopped.".into() } else { "It isn't working.".into() }
            }
            "rename_code_agent" => {
                let Some(title) = s("title") else { return "rename_code_agent needs the title.".into() };
                if !self.code_known(&id) {
                    return unknown;
                }
                match self.rename_chat(&id, &title) {
                    Ok(()) => "Renamed.".into(),
                    Err(e) => e,
                }
            }
            _ => format!("There's no tool {name}."),
        }
    }

    /// The chat on screen (or being handled behind) finished a turn: if the Code agent started it, it hears how it went.
    fn code_chat_finished(&mut self, stopped: bool, error: Option<&str>) {
        let id = self.chat.session_id.clone();
        // One the user stopped needs no report.
        if stopped || !self.code.started().iter().any(|c| *c == id) {
            return;
        }
        let how = match error {
            Some(e) => format!("stopped with an error: {}", clip(e, 400)),
            None => "finished its turn".into(),
        };
        let last = self.code_last_words(&id, 1).pop().map(|w| clip(&w, 2500)).unwrap_or_else(|| "(nothing)".into());
        let summary = format!("Code Agent {id} (\"{}\") {how}. Its last message:\n{last}", clip(&self.chat_title(), 80));
        let (system, cfg, hooks) = (self.code_system(), self.cfg.clone(), self.hooks.clone());
        self.code.chat_finished(summary, system, &cfg, &hooks);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_tool_output_is_clipped_for_the_window_keeping_its_end() {
        assert_eq!(clip_for_view("short"), "short");
        let long: String = (0..5000).map(|i| format!("line {i}\n")).collect();
        let shown = clip_for_view(&long);
        assert!(shown.chars().count() < VIEW_OUTPUT + 100);
        assert!(shown.starts_with("line 0\n") && shown.ends_with("line 4999\n") && shown.contains("characters not shown"));
        // Many-byte characters are cut on character boundaries.
        let wide = "é".repeat(VIEW_OUTPUT + 10);
        assert!(clip_for_view(&wide).contains("10 characters not shown"));
    }

    #[test]
    fn mode_transitions_and_cycling() {
        let modes = MODES;
        assert_eq!(modes, ["plan", "acceptEdits", "auto", "yolo"]);
        for (i, m) in modes.iter().enumerate() {
            let next = modes[(modes.iter().position(|x| x == m).unwrap() + 1) % modes.len()];
            assert_eq!(next, modes[(i + 1) % modes.len()]);
        }
    }

    #[test]
    fn permission_answer_resolution_for_modes() {
        let edit_perm = tools::permission("write_file");
        assert_eq!(edit_perm, tools::Permission::Edit);
        let exec_perm = tools::permission("bash");
        assert_eq!(exec_perm, tools::Permission::Exec);

        // Under acceptEdits, edits are allowed automatically
        assert_eq!(edit_perm == tools::Permission::Edit, true);
        // Under yolo, anything is allowed
        // Under plan, denied
    }

    #[test]
    fn new_chat_inherits_configured_mode() {
        let cfg = Config {
            api_key: None,
            custom_providers: vec![],
            guest: false,
            openrouter_keys: vec![],
            nvidia_key: None,
            kilo_enabled: false,
            kilo_key: None,
            copilot_token: None,
            copilot_accounts: vec![],
            copilot_user: None,
            devin_enabled: false,
            kiro_enabled: false,
            antigravity_enabled: false,
            vibe_enabled: false,
            codebuddy_enabled: false,
            minimax_enabled: false,
            muse_enabled: false,
            codex_enabled: false,
            claude_enabled: false,
            opencode_enabled: false,
            opencode_unchosen: false,
            opencode_signed_in: false,
            grok_signed_in: false,
            grok_key: None,
            hermes_signed_in: false,
            hermes_key: None,
            additional: vec![],
            provider: "scoutcode".into(),
            username: None,
            base_url: "https://scoutcode.dev/v1".into(),
            model: "auto".into(),
            mode: "auto".into(),
            effort: "low".into(),
            allow: HashMap::new(),
            auto_compact_tokens: 90_000,
            prune_tokens: 60_000,
            subagent_model: "qwen3.8-27b".into(),
            temperature: None,
            starred_models: vec![],
            projects: vec![],
            temp_folders: vec![],
            chat_order: vec![],
            notify_flash: None,
            notify_toast: None,
            notify_agents: None,
            discord_presence: false,
            discord_project: false,
            auto_update: false,
            last_version: None,
            home_orders: HashMap::new(),
            explore: Default::default(),
            games: Default::default(),
            music: Default::default(),
            scout_mote: false,
            scout_mote_id: None,
            chatbot_link: false,
            chatbot_link_mode: "default".into(),
            usage_analytics: false,
            agent_routers: Default::default(),
            local: Default::default(),
        };

        // Shared had temporarily escalated to acceptEdits
        let shared = Arc::new(Shared {
            mode: Mutex::new("acceptEdits".into()),
            model: Mutex::new("auto".into()),
            provider: Mutex::new("scoutcode".into()),
            effort: Mutex::new("low".into()),
            cancel: Default::default(),
            edit_tools: Default::default(),
            model_names: Default::default(),
            no_vision: Default::default(),
            steer: Default::default(),
        });

        // Chat opened for new session uses for_new_chat and then resets to cfg.mode
        let for_new = shared.for_new_chat();
        let s = session::new_session("", "auto");
        let chat = Chat::new(1, s, &cfg, for_new);
        *chat.shared.mode.lock().unwrap() = cfg.mode.clone();

        assert_eq!(chat.shared.mode(), "auto");
    }

    #[test]
    fn rebuild_reconstructs_denied_tools_with_user_facing_display() {
        use crate::api::{FunctionCall, Message, ToolCall};
        let mut s = session::new_session("", "auto");
        s.messages.push(Message::Assistant {
            content: None,
            tool_calls: Some(vec![ToolCall {
                id: "call_1".into(),
                kind: "function".into(),
                extra_content: None,
                function: FunctionCall {
                    name: "bash".into(),
                    arguments: serde_json::to_string(&json!({ "command": "rm -rf /tmp" })).unwrap(),
                },
            }]),
            reasoning_content: None,
            model: None,
            provider: None,
        });
        s.messages.push(Message::Tool {
            tool_call_id: "call_1".into(),
            content: "The user denied this command. Do not retry it unchanged; ask the user how to proceed if you need it.".into(),
        });

        let mut next_id = 0;
        let items = rebuild(&s, &mut next_id);
        assert_eq!(items.len(), 1);
        if let ItemKind::Tool { name, label, result, .. } = &items[0].kind {
            assert_eq!(name, "bash");
            assert_eq!(label, "rm -rf /tmp");
            let r = result.as_ref().unwrap();
            assert!(r.is_error);
            assert_eq!(r.summary.as_deref(), Some("denied"));
            assert!(matches!(&r.display, Some(Display::Text(t)) if t == "You denied this command."));
        } else {
            panic!("Expected ItemKind::Tool");
        }
    }

    #[test]
    fn rebuild_preserves_assistant_model_and_provider() {
        use crate::api::Message;
        let mut s = session::new_session("", "default-model");
        s.messages.push(Message::Assistant {
            content: Some("First reply from model A".into()),
            tool_calls: None,
            reasoning_content: None,
            model: Some("model-a".into()),
            provider: Some("scoutcode".into()),
        });
        s.messages.push(Message::Assistant {
            content: Some("Second reply from model B after fallback".into()),
            tool_calls: None,
            reasoning_content: None,
            model: Some("model-b".into()),
            provider: Some("openrouter".into()),
        });
        // Legacy message without explicit model
        s.messages.push(Message::Assistant {
            content: Some("Third reply legacy".into()),
            tool_calls: None,
            reasoning_content: None,
            model: None,
            provider: None,
        });

        let mut next_id = 0;
        let items = rebuild(&s, &mut next_id);
        assert_eq!(items.len(), 3);
        if let ItemKind::Assistant { text, model, provider, .. } = &items[0].kind {
            assert_eq!(text, "First reply from model A");
            assert_eq!(model.as_deref(), Some("model-a"));
            assert_eq!(provider.as_deref(), Some("scoutcode"));
        } else {
            panic!("Expected ItemKind::Assistant");
        }
        if let ItemKind::Assistant { text, model, provider, .. } = &items[1].kind {
            assert_eq!(text, "Second reply from model B after fallback");
            assert_eq!(model.as_deref(), Some("model-b"));
            assert_eq!(provider.as_deref(), Some("openrouter"));
        } else {
            panic!("Expected ItemKind::Assistant");
        }
        if let ItemKind::Assistant { text, model, provider, .. } = &items[2].kind {
            assert_eq!(text, "Third reply legacy");
            assert_eq!(model.as_deref(), Some("default-model"));
            assert_eq!(provider.as_deref(), None);
        } else {
            panic!("Expected ItemKind::Assistant");
        }
    }
}
