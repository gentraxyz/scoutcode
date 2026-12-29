use crate::config::Config;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::sync::{Arc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

/// How often a waiting turn checks whether the user has stopped it.
const STOP_POLL: Duration = Duration::from_millis(25);
/// Longest wait for a model's first byte (its response headers). Reasoning models can take minutes, but a server that
/// still hasn't started answering after this has gone quiet, and the turn would otherwise look like it's working forever.
pub const HEADERS_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Longest gap between two lines of a streamed answer. Providers send keep-alive comments while they think, so a
/// stream with nothing at all for this long has stalled.
pub const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(3 * 60);

/// Runs a blocking network call on its own thread and gives up on it the moment `cancel` is set, so a stop never
/// waits on a server that has gone quiet. The abandoned call sees the flag and ends by itself.
pub fn abortable<T: Send + 'static>(cancel: &Arc<AtomicBool>, f: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiError> {
    abortable_for(cancel, None, f)
}

/// `abortable` that also gives up after `limit`, with a retryable error (status 0) saying the server went quiet.
pub fn abortable_for<T: Send + 'static>(cancel: &Arc<AtomicBool>, limit: Option<Duration>, f: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiError> {
    let started = std::time::Instant::now();
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("scout-request".into())
        .spawn(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| ApiError::new(e.to_string(), 0))?;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(ApiError::aborted());
        }
        match rx.recv_timeout(STOP_POLL) {
            Ok(v) => return Ok(v),
            Err(RecvTimeoutError::Timeout) => {
                if let Some(limit) = limit.filter(|l| started.elapsed() >= *l) {
                    return Err(ApiError::new(format!("The server didn't start answering in {} minutes.", limit.as_secs().div_ceil(60)), 0));
                }
            }
            Err(RecvTimeoutError::Disconnected) => return Err(ApiError::new("The request ended unexpectedly.", 0)),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type", default = "function_type")]
    pub kind: String,
    /// Anything the provider attached to the call, which it wants back with it: Gemini's thought signature, for one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_content: Option<Value>,
    pub function: FunctionCall,
}

fn function_type() -> String {
    "function".into()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FunctionCall {
    pub name: String,
    pub arguments: String,
}

/// A user message is a string or a list of parts (text and images), as in the OpenAI format.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(untagged)]
pub enum Content {
    Text(String),
    Parts(Vec<Value>),
}

impl Content {
    /// What was written, without the images.
    pub fn text(&self) -> String {
        match self {
            Content::Text(s) => s.clone(),
            Content::Parts(p) => p.iter().filter_map(|x| x.get("text").and_then(Value::as_str)).collect(),
        }
    }

    /// The images sent as data URLs, as (media type, base64).
    pub fn images(&self) -> Vec<(String, String)> {
        let Content::Parts(p) = self else { return vec![] };
        p.iter()
            .filter_map(|x| x.pointer("/image_url/url")?.as_str()?.strip_prefix("data:")?.split_once(";base64,"))
            .map(|(mime, data)| (mime.to_string(), data.to_string()))
            .collect()
    }

    /// The same, with each image replaced by a note, for a model that can't see them.
    pub fn without_images(&self) -> Content {
        match self {
            Content::Text(s) => Content::Text(s.clone()),
            Content::Parts(p) => Content::Parts(p.iter().map(|x| if x.get("image_url").is_some() { json!({"type": "text", "text": "\n\n[An image was attached here, but this model can't see images.]"}) } else { x.clone() }).collect()),
        }
    }
}

impl From<String> for Content {
    fn from(s: String) -> Self {
        Content::Text(s)
    }
}

impl From<&str> for Content {
    fn from(s: &str) -> Self {
        Content::Text(s.to_string())
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "role", rename_all = "lowercase")]
pub enum Message {
    System {
        content: String,
    },
    User {
        content: Content,
    },
    Assistant {
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_calls: Option<Vec<ToolCall>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
    },
    Tool {
        tool_call_id: String,
        content: String,
    },
}

#[derive(Default, Clone, Debug)]
pub struct Usage {
    pub prompt: u64,
    pub completion: u64,
    pub cached: u64,
}

#[derive(Default, Clone, Debug)]
pub struct Meta {
    pub cost: Option<f64>,
    pub balance: Option<f64>,
}

#[derive(Default, Debug)]
pub struct StreamResult {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: Option<String>,
    pub usage: Option<Usage>,
    pub meta: Meta,
    /// llama-server's own timings for the reply: tokens and milliseconds read and written, and what was drafted.
    pub timings: Option<Value>,
}

pub enum Delta<'a> {
    Text(&'a str),
    Reasoning(&'a str),
    /// A tool call as far as it has come: its id, name and the arguments so far.
    Tool { id: &'a str, name: &'a str, args: &'a str },
}

#[derive(Debug)]
pub struct ApiError {
    pub message: String,
    /// 0 for network failures, which are retried like 5xx.
    pub status: u16,
    pub retry_after: Option<u64>,
    pub aborted: bool,
}

impl ApiError {
    pub fn new(message: impl Into<String>, status: u16) -> Self {
        ApiError { message: message.into(), status, retry_after: None, aborted: false }
    }
    pub fn aborted() -> Self {
        ApiError { message: "Interrupted".into(), status: 0, retry_after: None, aborted: true }
    }
    pub fn retryable(&self) -> bool {
        !self.aborted && [0, 408, 409, 429, 500, 502, 503, 504, 520, 522, 524].contains(&self.status)
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub const USER_AGENT: &str = "scoutcode-desktop/0.1";

/// One connection pool for the whole app, so repeat requests skip the TLS handshake.
pub fn http() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .http_status_as_error(false)
                .timeout_connect(Some(Duration::from_secs(20)))
                .user_agent(USER_AGENT)
                .build(),
        )
    })
}

fn key(cfg: &Config) -> Result<&str, ApiError> {
    cfg.api_key.as_deref().ok_or_else(|| ApiError::new("Not signed in. Sign in first.", 401))
}

/// Whether requests with these settings go to Kilo. The provider can't say: auto mode's check goes to ScoutCode while a
/// model runs on Kilo.
fn is_kilo(cfg: &Config) -> bool {
    cfg.base_url == crate::config::kilo_url()
}

/// The key for a request that may go to Kilo. Its free models need no key, and it refuses a made-up one, so without a
/// key no header goes at all. The same goes for an additional provider with a free tier.
fn auth<B>(req: ureq::RequestBuilder<B>, cfg: &Config) -> Result<ureq::RequestBuilder<B>, ApiError> {
    // ScoutCode's free models without an account: no key to send, just the mark that says this is the desktop app.
    if cfg.is_guest() {
        return Ok(req.header("x-scoutcode-desktop-guest", "1"));
    }
    if cfg.api_key.is_none() && crate::config::all_additional().iter().any(|a| !a.needs_key && a.url == cfg.base_url) {
        return Ok(req);
    }
    // llama-server on this PC takes no key.
    if cfg.api_key.is_none() && cfg.base_url.starts_with("http://127.0.0.1:") {
        return Ok(req);
    }
    if !is_kilo(cfg) {
        let k = key(cfg)?;
        let req = req.header("Authorization", &format!("Bearer {k}"));
        // Anthropic's own endpoints (the model list) want its headers; its OpenAI-compatible chat takes either.
        return Ok(if crate::config::is_anthropic(&cfg.base_url) { req.header("x-api-key", k).header("anthropic-version", ANTHROPIC_VERSION) } else { req });
    }
    let req = req.header("X-KiloCode-Version", env!("CARGO_PKG_VERSION"));
    Ok(match &cfg.api_key {
        Some(k) => req.header("Authorization", &format!("Bearer {k}")),
        None => req,
    })
}

const ANTHROPIC_VERSION: &str = "2023-06-01";

/// The most a reply may be on Anthropic's API, which needs a number. Older Claude models allow less.
fn anthropic_max_tokens(model: &str) -> u64 {
    let m = model.to_lowercase();
    if m.starts_with("claude-3-5") || m.starts_with("claude-3.5") {
        8_192
    } else if m.starts_with("claude-3-") || m.starts_with("claude-instant") || m.starts_with("claude-2") {
        4_096
    } else {
        32_000
    }
}

fn header(res: &ureq::http::Response<ureq::Body>, name: &str) -> Option<String> {
    res.headers().get(name).and_then(|v| v.to_str().ok()).map(String::from)
}

/// Tells `quota` what the response's headers say about the provider's limits.
fn observe_quota(cfg: &Config, res: &ureq::http::Response<ureq::Body>) {
    // Which of the user's OpenRouter keys this was, when they have more than one.
    let account = (cfg.openrouter_keys.len() > 1).then(|| cfg.openrouter_keys.iter().find(|k| Some(&k.key) == cfg.api_key.as_ref()).map(|k| k.name.as_str())).flatten();
    crate::quota::observe(&cfg.base_url, account, res.status().as_u16(), &|h| header(res, h));
}

/// ScoutCode wants the account to prove it's human: a 403 with `x-scoutcode-challenge`, the /verify link (the site's
/// src/lib/human.ts). Opens it in the browser, at most once every two minutes, and returns what to add to the error. Only
/// ScoutCode's own links are opened, whichever provider answered.
pub fn human_check(res: &ureq::http::Response<ureq::Body>) -> Option<String> {
    let url = header(res, "x-scoutcode-challenge").filter(|_| res.status().as_u16() == 403)?;
    let ours = ["https://scoutcode.dev/verify?c=", "http://localhost:", "http://127.0.0.1:"].iter().any(|p| url.starts_with(p));
    if !ours || !url.contains("/verify?c=") || url.chars().any(|c| c.is_whitespace() || c == '"') {
        return None;
    }
    static LAST: Mutex<Option<std::time::Instant>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if last.is_none_or(|t| t.elapsed() > Duration::from_secs(120)) {
        *last = Some(std::time::Instant::now());
        crate::oauth::open_browser(&url);
    }
    Some(format!(" Your browser opened {url} to check you're human; try again once that's done."))
}

fn error_from(mut res: ureq::http::Response<ureq::Body>) -> ApiError {
    let status = res.status().as_u16();
    let retry = header(&res, "retry-after").and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0);
    let human = human_check(&res);
    let text = res.body_mut().read_to_string().unwrap_or_default();
    let mut message = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|b| b.pointer("/error/message").or_else(|| b.get("message")).or_else(|| b.get("error")).or_else(|| b.get("detail")).or_else(|| b.pointer("/errors/0/message")).and_then(Value::as_str).map(String::from))
        .unwrap_or_else(|| {
            // An HTML error page (a 404 from the site, a proxy's 502) says no more than its title.
            if text.trim_start().starts_with('<') {
                let title = text.split_once("<title>").and_then(|(_, t)| t.split_once("</title>")).map(|(t, _)| t.trim()).filter(|t| !t.is_empty());
                return title.map_or_else(|| format!("HTTP {status}"), String::from);
            }
            if text.is_empty() { format!("HTTP {status}") } else { text.chars().take(500).collect() }
        });
    if status == 401 {
        message += " (check your sign-in or API key)";
    }
    if status == 402 {
        message += " (out of money: ask an admin to top up your account)";
    }
    if let Some(h) = human {
        message += &h;
    }
    ApiError { message, status, retry_after: retry, aborted: false }
}

fn transport(e: ureq::Error) -> ApiError {
    ApiError::new(e.to_string(), 0)
}

/// A model the server offers, with whatever stats it reports (ScoutCode's own fields, or OpenRouter's shape).
#[derive(Clone, Debug, Default)]
pub struct ModelInfo {
    pub id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub context: Option<u64>,
    pub tools: Option<bool>,
    pub vision: Option<bool>,
    pub cost: Option<String>,
    pub providers: Vec<String>,
    pub routes_to: Vec<String>,
    pub available: Option<bool>,
    /// The edit tool it was trained on, as an admin set it on the server; str_replace when the server doesn't say.
    pub edit_tool: crate::tools::EditTool,
    /// The id OpenRouter knows it by, when OpenRouter serves it too. Set for OpenRouter's own entries as well.
    pub openrouter_id: Option<String>,
    /// The id NVIDIA NIM knows it by, when NIM serves it too. Set for NIM's own entries as well.
    pub nvidia_id: Option<String>,
    /// The id OpenCode knows it by. OpenCode's entries are their own too, under "opencode/…", for the same reason.
    pub opencode_id: Option<String>,
    /// The id Kilo knows it by, when Kilo serves it.
    pub kilo_id: Option<String>,
    /// Costs nothing on Kilo.
    pub kilo_free: bool,
    /// How expensive it is on Kilo.
    pub kilo_tier: Option<u8>,
    /// The id Copilot knows it by. Copilot's entries are their own, under "copilot/…": it decides what it serves per account.
    pub copilot_id: Option<String>,
    /// The id Devin knows it by. Devin's entries are their own too, under "devin/…", for the same reason.
    pub devin_id: Option<String>,
    /// The id Kiro knows it by. Kiro's entries are their own too, under "kiro/…", for the same reason.
    pub kiro_id: Option<String>,
    /// The id Antigravity knows it by. Its entries are their own too, under "antigravity/…": its models depend on the account.
    pub antigravity_id: Option<String>,
    /// The id Mistral Vibe knows it by. Its entries are their own too, under "vibe/…", for the same reason.
    pub vibe_id: Option<String>,
    /// The id Tencent CodeBuddy knows it by. Its entries are their own too, under "codebuddy/…", for the same reason.
    pub codebuddy_id: Option<String>,
    /// The id MiniMax Code knows it by. Its entries are their own too, under "minimax/…", for the same reason.
    pub minimax_id: Option<String>,
    /// The id Muse Code knows it by. Its entries are their own too, under "muse/…", for the same reason.
    pub muse_id: Option<String>,
    /// The id Codex knows it by. Its entries are their own too, under "codex/…": its models depend on the ChatGPT plan.
    pub codex_id: Option<String>,
    /// The id Claude Code knows it by. Its entries are their own too, under "claude/…": its models depend on the Claude plan.
    pub claude_id: Option<String>,
    /// The id Grok Build knows it by. Its entries are their own too, under "grok/…", for the same reason.
    pub grok_id: Option<String>,
    /// The id Nous Portal knows it by. Its entries are their own too, under "hermes/…": its prices and free models are its own.
    pub hermes_id: Option<String>,
    /// The additional provider that serves it, and the id it knows it by. These entries are their own too, under "ovh/…"
    /// and the like: the same name there can be a different build at a different price.
    pub additional: Option<(&'static str, String)>,
    /// ScoutCode serves it, from our own model list. False for models that are only on OpenRouter, NIM or Kilo.
    pub hosted: bool,
    /// Costs nothing on the route that reports it (no per-token price, or OpenRouter's ":free" variants).
    pub free: bool,
    /// How expensive it is, from 1 ($) to 4 ($$$$), on ScoutCode or for OpenRouter's own entries. None when it's free or varies.
    pub tier: Option<u8>,
    /// The same on OpenRouter, for a model both serve.
    pub openrouter_tier: Option<u8>,
    /// Costs nothing on OpenRouter, for a model both serve. Kept apart from `free`, which is ScoutCode's own price.
    pub openrouter_free: bool,
    /// The Intelligence Index an admin set on the server, from 1 (light) to 3 (frontier). None: the app guesses from the name.
    pub intelligence: Option<u8>,
    /// An admin marked it uncensored: it needs an account that agreed to the uncensored model terms (see UncensoredTerms).
    pub uncensored: bool,
}

/// The price tier for USD per million tokens, on the server's scale: what 10k tokens in and 1k out cost. None when free or unknown.
fn price_tier(input: f64, output: f64) -> Option<u8> {
    if input < 0.0 || output < 0.0 || input + output == 0.0 {
        return None;
    }
    let usd = (input * 10_000.0 + output * 1_000.0) / 1e6;
    Some(if usd < 0.01 { 1 } else if usd < 0.05 { 2 } else if usd < 0.2 { 3 } else { 4 })
}

impl ModelInfo {
    fn from_json(m: &Value) -> Option<Self> {
        let s = |k: &str| m.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
        let list = |k: &str| m.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
        // OpenRouter prices per token, as strings.
        let per_m = |k: &str| m.pointer(&format!("/pricing/{k}")).and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or(v.as_f64())).map(|p| p * 1e6);
        let cost = s("cost").or_else(|| match (per_m("prompt"), per_m("completion")) {
            (Some(i), Some(o)) if i + o == 0.0 => Some("Free".into()),
            (Some(i), Some(o)) => Some(format!("${} in · ${} out / M tokens", money(i), money(o))),
            _ => None,
        });
        let tier = m.get("price_tier").and_then(Value::as_u64).map(|t| t as u8).or_else(|| price_tier(per_m("prompt")?, per_m("completion")?));
        let inputs = list_at(m, "/architecture/input_modalities");
        let params: Vec<String> = list("supported_parameters");
        let free = s("id").is_some_and(|id| id.ends_with(":free")) || cost.as_deref().is_some_and(|c| c.eq_ignore_ascii_case("free"));
        Some(ModelInfo {
            id: s("id")?,
            name: s("name"),
            description: s("description"),
            context: m.get("context_length").and_then(Value::as_u64),
            tools: m.get("tools").and_then(Value::as_bool).or_else(|| (!params.is_empty()).then(|| params.iter().any(|p| p == "tools"))),
            vision: m.get("vision").and_then(Value::as_bool).or_else(|| (!inputs.is_empty()).then(|| inputs.iter().any(|i| i == "image"))),
            cost,
            providers: list("providers"),
            routes_to: list("routes_to"),
            available: m.get("available").and_then(Value::as_bool),
            edit_tool: crate::tools::EditTool::parse(m.get("edit_tool").and_then(Value::as_str).unwrap_or("")),
            openrouter_id: None,
            nvidia_id: None,
            opencode_id: None,
            kilo_id: None,
            kilo_free: false,
            kilo_tier: None,
            copilot_id: None,
            devin_id: None,
            kiro_id: None,
            antigravity_id: None,
            vibe_id: None,
            codebuddy_id: None,
            minimax_id: None,
            muse_id: None,
            codex_id: None,
            claude_id: None,
            grok_id: None,
            hermes_id: None,
            additional: None,
            hosted: false,
            free,
            tier,
            openrouter_tier: None,
            openrouter_free: false,
            intelligence: m.get("intelligence").and_then(Value::as_u64).filter(|n| (1..=3).contains(n)).map(|n| n as u8),
            uncensored: m.get("uncensored").and_then(Value::as_bool) == Some(true),
        })
    }

    /// The name to show: the server's, without a parenthetical, or the id without its vendor prefix.
    pub fn label(&self) -> String {
        match &self.name {
            Some(n) => n.split(" (").next().unwrap_or(n).trim().to_string(),
            None => short_id(&self.id),
        }
    }

    /// The id to send for this model to `provider`.
    pub fn request_id(&self, provider: &str) -> &str {
        if let ("opencode", Some(id)) = (provider, &self.opencode_id) {
            return id;
        }
        if let ("copilot", Some(id)) = (provider, &self.copilot_id) {
            return id;
        }
        if let ("devin", Some(id)) = (provider, &self.devin_id) {
            return id;
        }
        if let ("kiro", Some(id)) = (provider, &self.kiro_id) {
            return id;
        }
        if let ("antigravity", Some(id)) = (provider, &self.antigravity_id) {
            return id;
        }
        if let ("vibe", Some(id)) = (provider, &self.vibe_id) {
            return id;
        }
        if let ("codebuddy", Some(id)) = (provider, &self.codebuddy_id) {
            return id;
        }
        if let ("minimax", Some(id)) = (provider, &self.minimax_id) {
            return id;
        }
        if let ("muse", Some(id)) = (provider, &self.muse_id) {
            return id;
        }
        if let ("codex", Some(id)) = (provider, &self.codex_id) {
            return id;
        }
        if let ("claude", Some(id)) = (provider, &self.claude_id) {
            return id;
        }
        if let ("grok", Some(id)) = (provider, &self.grok_id) {
            return id;
        }
        if let ("hermes", Some(id)) = (provider, &self.hermes_id) {
            return id;
        }
        if let Some((_, id)) = self.additional.as_ref().filter(|(p, _)| *p == provider) {
            return id;
        }
        match (provider, &self.openrouter_id, &self.nvidia_id, &self.kilo_id) {
            ("openrouter", Some(id), _, _) | ("nvidia", _, Some(id), _) | ("kilo", _, _, Some(id)) => id,
            _ => &self.id,
        }
    }
}

/// The name models are matched on across providers: no vendor ("OpenAI: "), no parenthetical, letters and digits only.
fn match_key(m: &ModelInfo) -> String {
    let label = m.label();
    let name = label.split_once(": ").map(|(_, n)| n).unwrap_or(&label);
    name.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
}

/// One list from every provider: a model several serve shows once, on the first one's entry with the others' ids
/// attached; models only one of them serves follow ours.
pub fn merge_models(scout: Vec<ModelInfo>, openrouter: Vec<ModelInfo>, nvidia: Vec<ModelInfo>, kilo: Vec<ModelInfo>) -> Vec<ModelInfo> {
    let mut out = scout;
    for o in openrouter {
        let key = match_key(&o);
        let same = out.iter().position(|m| m.hosted && m.openrouter_id.is_none() && (m.id == o.id || (!key.is_empty() && match_key(m) == key)));
        match same {
            Some(i) => {
                // Free on one says nothing about the other: each row shows its own provider's price.
                out[i].openrouter_free = o.free;
                out[i].openrouter_id = o.openrouter_id;
                out[i].openrouter_tier = o.tier;
            }
            None if out.iter().all(|m| m.id != o.id) => out.push(o),
            None => {}
        }
    }
    for n in nvidia {
        let key = match_key(&n);
        let same = out
            .iter()
            .position(|m| m.nvidia_id.is_none() && m.id == n.id)
            .or_else(|| out.iter().position(|m| m.nvidia_id.is_none() && !key.is_empty() && match_key(m) == key));
        match same {
            Some(i) => out[i].nvidia_id = n.nvidia_id,
            None if out.iter().all(|m| m.id != n.id) => out.push(n),
            None => {}
        }
    }
    // By id only: Kilo's "nvidia/…:free" and the like are its own routes, whatever else goes by that name.
    for k in kilo {
        match out.iter_mut().find(|m| m.id == k.id) {
            Some(m) => {
                m.kilo_id = k.kilo_id;
                m.kilo_free = k.kilo_free;
                m.kilo_tier = k.kilo_tier;
            }
            None => out.push(k),
        }
    }
    out
}

// ---------- the Intelligence Index admins set ----------

/// Letters and digits only, lowercased: how admins' keys and model names are compared.
fn squash(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
}

fn intelligence_file() -> std::path::PathBuf {
    crate::config::home().join("model-intelligence.json")
}

/// The levels admins set on the server, by model id or name, kept on disk for starts without a connection.
fn intelligence_levels() -> &'static Mutex<HashMap<String, u8>> {
    static LEVELS: OnceLock<Mutex<HashMap<String, u8>>> = OnceLock::new();
    LEVELS.get_or_init(|| {
        let saved: HashMap<String, u8> = std::fs::read_to_string(intelligence_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        Mutex::new(saved)
    })
}

fn set_intelligence(levels: HashMap<String, u8>) {
    let levels: HashMap<String, u8> = levels.into_iter().map(|(k, v)| (squash(&k), v)).filter(|(k, _)| !k.is_empty()).collect();
    let mut cur = intelligence_levels().lock().unwrap();
    if *cur != levels {
        let _ = std::fs::write(intelligence_file(), serde_json::to_string(&levels).unwrap_or_default());
        *cur = levels;
    }
}

/// Gives each model the level an admin set for it, matched by its id on any provider (with or without the vendor
/// prefix) or by its name, so one setting covers the model wherever it runs.
pub fn apply_intelligence(models: &mut [ModelInfo]) {
    let levels = intelligence_levels().lock().unwrap();
    if levels.is_empty() {
        return;
    }
    for m in models.iter_mut() {
        let mut ids: Vec<&str> = vec![&m.id];
        ids.extend([&m.openrouter_id, &m.nvidia_id, &m.opencode_id, &m.kilo_id, &m.copilot_id, &m.devin_id, &m.kiro_id, &m.antigravity_id, &m.vibe_id, &m.codebuddy_id, &m.minimax_id, &m.muse_id, &m.codex_id, &m.claude_id, &m.grok_id, &m.hermes_id].into_iter().flatten().map(String::as_str));
        if let Some((_, id)) = &m.additional {
            ids.push(id);
        }
        let mut keys: Vec<String> = ids.iter().flat_map(|id| [squash(id), squash(id.rsplit('/').next().unwrap_or(id))]).collect();
        keys.push(match_key(m));
        keys.push(squash(&m.label()));
        if let Some(level) = keys.iter().find_map(|k| levels.get(k)) {
            m.intelligence = Some(*level);
        }
    }
}

// ---------- the Home tab's models admins set ----------

/// One provider of a Home model: the provider, and the id it knows the model by.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct HomeRoute {
    pub provider: String,
    pub model: String,
}

/// A model on the Home tab: listed once, run on the first of its providers that's linked, in the order admins set.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct HomeModel {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Picking its ScoutCode route's model in the ScoutCode tab runs through this routing too.
    #[serde(default)]
    pub scout: bool,
    /// The maker icon admins picked (`makers.ts` in the UI), "none" when they took it off, or None to suggest one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub routes: Vec<HomeRoute>,
}

/// Providers that run on the user's own API keys: a Home model only uses them when the user adds them to its order.
pub fn is_key_provider(provider: &str) -> bool {
    matches!(provider, "openrouter" | "nvidia") || crate::config::additional_provider(provider).is_some()
}

fn home_file() -> std::path::PathBuf {
    crate::config::home().join("home-models.json")
}

/// The Home models from the server's model list, kept on disk for starts without a connection.
fn home_store() -> &'static Mutex<Vec<HomeModel>> {
    static HOME: OnceLock<Mutex<Vec<HomeModel>>> = OnceLock::new();
    HOME.get_or_init(|| Mutex::new(std::fs::read_to_string(home_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()))
}

pub fn home_models() -> Vec<HomeModel> {
    home_store().lock().unwrap().clone()
}

fn set_home_models(list: Vec<HomeModel>) {
    let mut cur = home_store().lock().unwrap();
    if *cur != list {
        let _ = std::fs::write(home_file(), serde_json::to_string(&list).unwrap_or_default());
        *cur = list;
    }
}

/// Takes a Home model off this PC's copy of the list, after an admin deleted it on the server.
pub fn forget_home_model(id: &str) {
    set_home_models(home_models().into_iter().filter(|h| h.id != id).collect());
}

impl ModelInfo {
    /// Whether `provider` lists this model, under an id of its own.
    pub fn served_by(&self, provider: &str) -> bool {
        match provider {
            "scoutcode" => self.hosted,
            "openrouter" => self.openrouter_id.is_some(),
            "nvidia" => self.nvidia_id.is_some(),
            "kilo" => self.kilo_id.is_some(),
            "opencode" => self.opencode_id.is_some(),
            "copilot" => self.copilot_id.is_some(),
            "devin" => self.devin_id.is_some(),
            "kiro" => self.kiro_id.is_some(),
            "antigravity" => self.antigravity_id.is_some(),
            "vibe" => self.vibe_id.is_some(),
            "codebuddy" => self.codebuddy_id.is_some(),
            "minimax" => self.minimax_id.is_some(),
            "muse" => self.muse_id.is_some(),
            "codex" => self.codex_id.is_some(),
            "claude" => self.claude_id.is_some(),
            "grok" => self.grok_id.is_some(),
            "hermes" => self.hermes_id.is_some(),
            crate::local::PROVIDER => self.id.starts_with("local/"),
            p => self.additional.as_ref().is_some_and(|(a, _)| *a == p),
        }
    }
}

/// The list key of the model `provider` serves as `model` (its own id, or the list's), if the list has it.
pub fn home_key(models: &[ModelInfo], provider: &str, model: &str) -> Option<String> {
    let found: Vec<&ModelInfo> = models.iter().filter(|m| m.served_by(provider)).collect();
    found.iter().find(|m| m.request_id(provider) == model).or_else(|| found.iter().find(|m| m.id == model)).map(|m| m.id.clone())
}

/// The list key of a model `provider` serves under the same name as `name`, for adding an API-key provider to an order.
pub fn home_key_by_name(models: &[ModelInfo], provider: &str, name: &str) -> Option<String> {
    let want = squash(name.split_once(": ").map(|(_, n)| n).unwrap_or(name));
    models.iter().find(|m| m.served_by(provider) && !want.is_empty() && match_key(m) == want).map(|m| m.id.clone())
}

/// The list key of model `m` on `provider`: the same entry when `provider` serves it, else `provider`'s own entry with
/// the same name ("Kimi K2" on ScoutCode and on OpenCode).
pub fn same_model_on(models: &[ModelInfo], m: &ModelInfo, provider: &str) -> Option<String> {
    if m.served_by(provider) {
        return Some(m.id.clone());
    }
    let want = match_key(m);
    models.iter().find(|x| x.served_by(provider) && !want.is_empty() && match_key(x) == want).map(|x| x.id.clone())
}

/// The error says the PC has no connection (no Wi-Fi, or a name that can't be looked up), so no provider would answer.
pub fn is_offline(e: &str) -> bool {
    let e = e.to_ascii_lowercase();
    ["no such host is known", "os error 11001", "os error 11004", "os error 10051", "os error 10065", "dns error", "failed to lookup address", "name or service not known", "temporary failure in name resolution", "nodename nor servname", "network is unreachable", "getaddrinfo", "enotfound", "eai_again"]
        .iter()
        .any(|s| e.contains(s))
}

// ---------- the saved lists ----------

impl ModelInfo {
    fn to_cache(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "description": self.description, "context": self.context, "tools": self.tools, "vision": self.vision,
            "cost": self.cost, "providers": self.providers, "routesTo": self.routes_to, "available": self.available,
            "editTool": if self.edit_tool == crate::tools::EditTool::ApplyPatch { "apply_patch" } else { "str_replace" },
            "openrouterId": self.openrouter_id, "nvidiaId": self.nvidia_id, "opencodeId": self.opencode_id, "kiloId": self.kilo_id,
            "kiloFree": self.kilo_free, "kiloTier": self.kilo_tier, "copilotId": self.copilot_id, "devinId": self.devin_id, "kiroId": self.kiro_id, "antigravityId": self.antigravity_id, "vibeId": self.vibe_id, "codebuddyId": self.codebuddy_id, "minimaxId": self.minimax_id, "museId": self.muse_id,
            "codexId": self.codex_id, "claudeId": self.claude_id, "grokId": self.grok_id, "hermesId": self.hermes_id, "additional": self.additional, "hosted": self.hosted, "free": self.free,
            "tier": self.tier, "openrouterTier": self.openrouter_tier, "openrouterFree": self.openrouter_free, "intelligence": self.intelligence,
            "uncensored": self.uncensored,
        })
    }

    fn from_cache(m: &Value) -> Option<Self> {
        let s = |k: &str| m.get(k).and_then(Value::as_str).map(String::from);
        let b = |k: &str| m.get(k).and_then(Value::as_bool);
        let n = |k: &str| m.get(k).and_then(Value::as_u64);
        let list = |k: &str| m.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
        // A provider this version doesn't know drops its models.
        let additional = match m.get("additional") {
            Some(Value::Array(a)) => {
                let p = crate::config::additional_provider(a.first()?.as_str()?)?;
                Some((p.id, a.get(1)?.as_str()?.to_string()))
            }
            _ => None,
        };
        Some(ModelInfo {
            id: s("id")?,
            name: s("name"),
            description: s("description"),
            context: n("context"),
            tools: b("tools"),
            vision: b("vision"),
            cost: s("cost"),
            providers: list("providers"),
            routes_to: list("routesTo"),
            available: b("available"),
            edit_tool: crate::tools::EditTool::parse(m.get("editTool").and_then(Value::as_str).unwrap_or("")),
            openrouter_id: s("openrouterId"),
            nvidia_id: s("nvidiaId"),
            opencode_id: s("opencodeId"),
            kilo_id: s("kiloId"),
            kilo_free: b("kiloFree").unwrap_or(false),
            kilo_tier: n("kiloTier").map(|t| t as u8),
            copilot_id: s("copilotId"),
            devin_id: s("devinId"),
            kiro_id: s("kiroId"),
            antigravity_id: s("antigravityId"),
            vibe_id: s("vibeId"),
            codebuddy_id: s("codebuddyId"),
            minimax_id: s("minimaxId"),
            muse_id: s("museId"),
            codex_id: s("codexId"),
            claude_id: s("claudeId"),
            grok_id: s("grokId"),
            hermes_id: s("hermesId"),
            additional,
            hosted: b("hosted").unwrap_or(false),
            free: b("free").unwrap_or(false),
            tier: n("tier").map(|t| t as u8),
            openrouter_tier: n("openrouterTier").map(|t| t as u8),
            openrouter_free: b("openrouterFree").unwrap_or(false),
            intelligence: n("intelligence").map(|t| t as u8),
            uncensored: b("uncensored").unwrap_or(false),
        })
    }
}

fn model_cache_file() -> std::path::PathBuf {
    crate::config::home().join("model-lists.json")
}

/// Each provider's last model list, by the id `Config::provider` gives it, saved so the next start can show them at once.
pub fn load_model_cache() -> HashMap<String, Vec<ModelInfo>> {
    let Some(Value::Object(lists)) = std::fs::read_to_string(model_cache_file()).ok().and_then(|t| serde_json::from_str(&t).ok()) else { return HashMap::new() };
    lists
        .iter()
        .filter_map(|(source, list)| Some((source.clone(), list.as_array()?.iter().filter_map(ModelInfo::from_cache).collect())))
        .collect()
}

pub fn save_model_cache(lists: &HashMap<String, Vec<ModelInfo>>) {
    let body: serde_json::Map<String, Value> = lists.iter().map(|(source, list)| (source.clone(), Value::Array(list.iter().map(ModelInfo::to_cache).collect()))).collect();
    let path = model_cache_file();
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, Value::Object(body).to_string()).is_ok() {
        let _ = std::fs::rename(&temp, &path);
    }
}

/// Whether NIM's list entry can chat. The list also has embeddings, safety filters, document parsers and so on, with no
/// field to tell them apart.
fn nvidia_chat_model(id: &str) -> bool {
    const NOT_CHAT: [&str; 16] = ["embed", "rerank", "safety", "guard", "parse", "reward", "clip", "detector", "translate", "calibration", "diffusion", "deplot", "kosmos", "fuyu", "neva", "vila"];
    !NOT_CHAT.iter().any(|w| id.contains(w))
}

/// NIM's catalog. It's public, so reading it says nothing about the key, and without one it's read with none.
pub fn list_nvidia(cfg: &Config) -> Result<Vec<ModelInfo>, ApiError> {
    let nv = cfg.for_provider("nvidia");
    let mut req = http().get(&format!("{}/models", nv.base_url));
    if let Some(k) = &nv.api_key {
        req = req.header("Authorization", &format!("Bearer {k}"));
    }
    let res = req.call().map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    Ok(body
        .get("data")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(ModelInfo::from_json).filter(|m| nvidia_chat_model(&m.id)).map(|m| ModelInfo { nvidia_id: Some(m.id.clone()), ..m }).collect())
        .unwrap_or_default())
}

/// Kilo's catalog, which is public. Models without tools can't run Scout, and without a key only the free ones work.
pub fn list_kilo(cfg: &Config) -> Result<Vec<ModelInfo>, ApiError> {
    let k = cfg.for_provider("kilo");
    let res = auth(http().get(&format!("{}/models", k.base_url)), &k)?.call().map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    let is_free = |m: &Value| m.get("isFree").and_then(Value::as_bool) == Some(true);
    Ok(body
        .get("data")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|m| k.api_key.is_some() || is_free(m))
                .filter_map(|m| {
                    let free = is_free(m);
                    let info = ModelInfo::from_json(m).filter(|i| i.tools == Some(true))?;
                    Some(ModelInfo { kilo_id: Some(info.id.clone()), kilo_free: free, kilo_tier: info.tier, free, ..info })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// Whether an additional provider's list entry can run Scout. The lists also have embeddings, speech, image and safety
/// models, and a few chat models that refuse tools, with no field to tell them apart.
fn additional_chat_model(id: &str) -> bool {
    const NOT_CHAT: [&str; 19] = ["embed", "bge-", "guard", "whisper", "tts", "diffusion", "-vl-", "image", "audio", "live", "veo", "imagen", "aqa", "gemma", "robotics", "computer-use", "learnlm", "nano-banana", "deep-research"];
    let id = id.to_lowercase();
    !NOT_CHAT.iter().any(|w| id.contains(w))
}

/// The same for a provider the user added: any server, so only what's plainly not a chat model is left out.
fn custom_chat_model(id: &str) -> bool {
    const NOT_CHAT: [&str; 16] = ["embed", "whisper", "tts", "dall-e", "moderation", "davinci", "babbage", "sora", "realtime", "transcribe", "gpt-image", "rerank", "-audio", "-search", "diffusion", "imagen"];
    let id = id.to_lowercase();
    !NOT_CHAT.iter().any(|w| id.contains(w))
}

/// Anthropic's model list in the shape the others have: its names are `display_name`, and every Claude model takes
/// tools and images.
fn anthropic_listing(body: &Value) -> Value {
    let data: Vec<Value> = body
        .get("data")
        .and_then(Value::as_array)
        .map(|l| l.iter().filter_map(|m| Some(json!({ "id": m.get("id")?.as_str()?, "name": m.get("display_name").and_then(Value::as_str), "tools": true, "vision": true }))).collect())
        .unwrap_or_default();
    json!({ "data": data })
}

/// The entries of an additional provider's model list that can run Scout. With no key on a free tier, they all cost nothing.
fn additional_models(a: &crate::config::AdditionalProvider, keyed: bool, body: &Value) -> Vec<ModelInfo> {
    let free = !a.needs_key && !keyed;
    // Vercel's, Command Code's and InferencePort's lists say what each model is, so their listings have already left out the rest.
    let chat: fn(&str) -> bool = if a.custom { custom_chat_model } else if matches!(a.id, "vercel" | "commandcode" | "inferenceport") { |_| true } else { additional_chat_model };
    body.get("data")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(ModelInfo::from_json)
                .filter(|m| chat(&m.id))
                .map(|m| {
                    // Google's ids start "models/", which chat doesn't need.
                    let id = m.id.strip_prefix("models/").unwrap_or(&m.id).to_string();
                    ModelInfo {
                        id: format!("{}/{id}", a.id),
                        additional: Some((a.id, id)),
                        free: free || m.free,
                        tier: if free { None } else { m.tier },
                        cost: if free { Some("Free".into()) } else { m.cost },
                        ..m
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The models of a linked additional provider.
pub fn list_additional(cfg: &Config, a: &crate::config::AdditionalProvider) -> Result<Vec<ModelInfo>, ApiError> {
    let c = cfg.for_provider(a.id);
    let cohere = a.id == "cohere";
    let cloudflare = a.id == "cloudflare";
    let zai = a.id == "zai";
    let anthropic = a.kind == crate::config::ApiKind::Anthropic;
    let url = if cohere {
        crate::config::COHERE_MODELS_URL.to_string()
    } else if cloudflare {
        // The account's catalog, beside its OpenAI-compatible API, which only documents chat and embeddings.
        format!("{}/models/search?task=Text%20Generation&per_page=200", c.base_url.trim_end_matches("/v1"))
    } else if anthropic {
        format!("{}/models?limit=1000", c.base_url)
    } else {
        format!("{}/models", c.base_url)
    };
    let vercel = a.id == "vercel";
    let inferenceport = a.id == "inferenceport";
    if (vercel || inferenceport) && c.api_key.is_some() {
        let res = auth(http().get(&format!("{}/{}", c.base_url, if vercel { "credits" } else { "me" })), &c)?.call().map_err(transport)?;
        if !res.status().is_success() {
            return Err(error_from(res));
        }
    }
    // Command Code's list is public too, and doesn't check the key.
    let res = if vercel || inferenceport || a.id == "commandcode" { http().get(&url) } else { auth(http().get(&url), &c)? }.call().map_err(transport)?;
    // Gentra found Z.ai deployments with no model list, so there the models are the ones Z.ai publishes. A key Z.ai
    // refuses is still an error.
    if zai && matches!(res.status().as_u16(), 404 | 405) {
        return Ok(additional_models(a, true, &zai_listing(None)));
    }
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    let body = if cohere {
        cohere_listing(&body)
    } else if cloudflare {
        cloudflare_listing(&body)
    } else if zai {
        zai_listing(Some(&body))
    } else if a.id == "agnes" {
        agnes_listing(&body)
    } else if vercel {
        vercel_listing(&body, crate::session::now_ms())
    } else if inferenceport {
        inferenceport_listing(&body)
    } else if a.id == "groq" {
        groq_listing(&body)
    } else if anthropic {
        anthropic_listing(&body)
    } else if a.id == "experiential" {
        experiential_listing(&body, &experiential_catalog(&c)?)
    } else if a.id == "commandcode" {
        let res = http().get(crate::commandcode::CATALOG_URL).call().map_err(transport)?;
        if !res.status().is_success() {
            return Err(error_from(res));
        }
        crate::commandcode::listing(&body, &res.into_body().read_json().map_err(transport)?)
    } else {
        body
    };
    Ok(additional_models(a, c.api_key.is_some(), &body))
}

/// Experiential Labs' catalog, every page of it. It's public; with the key it also has the account's own models.
fn experiential_catalog(c: &Config) -> Result<Vec<Value>, ApiError> {
    const PAGE: usize = 1000;
    let mut pages = vec![];
    for page in 0..10 {
        let url = format!("{}?limit={PAGE}&offset={}", crate::config::EXPERIENTIAL_CATALOG_URL, page * PAGE);
        let res = auth(http().get(&url), c)?.call().map_err(transport)?;
        if !res.status().is_success() {
            return Err(error_from(res));
        }
        let body: Value = res.into_body().read_json().map_err(transport)?;
        let got = body.get("models").and_then(Value::as_array).map_or(0, Vec::len);
        let total = body.get("total").and_then(Value::as_u64).unwrap_or(0) as usize;
        pages.push(body);
        if got < PAGE || (page + 1) * PAGE >= total {
            break;
        }
    }
    Ok(pages)
}

/// Experiential Labs' model list as an OpenAI-style one, with what its catalog says about each model. `ids` is the key's
/// `/v1/models`: the models it may call. Only chat models that take tools can run Scout. The catalog also has image,
/// video and decision models, retired ones, and "-batch" ones that only the batch API serves. Models in a free
/// promotion are listed again with ":free", which stops at the allowance instead of billing.
fn experiential_listing(ids: &Value, catalog: &[Value]) -> Value {
    let callable: std::collections::HashSet<&str> = ids.get("data").and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.get("id")?.as_str()).collect()).unwrap_or_default();
    let entries: Vec<&Value> = catalog.iter().filter_map(|p| p.get("models")?.as_array()).flatten().collect();
    let runs_scout = |m: &Value| {
        let slug = m.get("slug").and_then(Value::as_str).unwrap_or("");
        let has = |k: &str, v: &str| m.get(k).and_then(Value::as_array).is_some_and(|a| a.iter().any(|x| x.as_str() == Some(v)));
        let description = m.get("description").and_then(Value::as_str).unwrap_or("").to_lowercase();
        // GLM 5.3 is off Desktop, its free promo included.
        !slug.starts_with("glm-5.3")
            && m.get("status").and_then(Value::as_str).unwrap_or("active") == "active"
            && !has("tags", "retired")
            && !slug.ends_with("-batch")
            && !description.contains("not a chat")
            && m.get("output_modalities").and_then(Value::as_array).is_none_or(|_| has("output_modalities", "text"))
            && m.pointer("/supported_params/tools").and_then(Value::as_bool) == Some(true)
    };
    // The cheapest of the routes Experiential pays for, in USD per token. A key of the user's own has its own prices.
    let price = |entry: &Value| {
        let nano = |r: &Value, k: &str| r.get(k).and_then(Value::as_f64);
        entry
            .get("providers")
            .and_then(Value::as_array)?
            .iter()
            .filter(|r| r.get("billing_source").and_then(Value::as_str) == Some("host_managed") && r.get("status").and_then(Value::as_str).unwrap_or("active") == "active")
            .filter_map(|r| Some((nano(r, "input_nano_usd_per_million")?, nano(r, "output_nano_usd_per_million")?)))
            .min_by(|a, b| (a.0 + a.1).total_cmp(&(b.0 + b.1)))
            .map(|(i, o)| json!({ "prompt": i / 1e15, "completion": o / 1e15 }))
    };
    let listing = |m: &Value, id: String, extra: Value| {
        let vision = m.get("input_modalities").and_then(Value::as_array).map(|a| a.iter().any(|x| x.as_str() == Some("image")));
        let mut out = json!({ "id": id, "name": m.get("display_name"), "description": m.get("description"), "context_length": m.get("context_window"), "tools": true, "vision": vision });
        if let (Some(o), Some(e)) = (out.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        out
    };
    let mut data = vec![];
    // Free promotions first, so they lead the list.
    for p in catalog.iter().filter_map(|p| p.get("promotions")?.as_array()).flatten() {
        if p.get("free").and_then(Value::as_bool) != Some(true) || p.get("display_only").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        for slug in p.get("slugs").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            let Some(e) = entries.iter().find(|e| e.pointer("/model/slug").and_then(Value::as_str) == Some(slug)) else { continue };
            let m = &e["model"];
            if runs_scout(m) {
                let note = if p.get("requires_payment_method").and_then(Value::as_bool) == Some(true) { "Free (needs a saved card)" } else { "Free" };
                data.push(listing(m, format!("{slug}:free"), json!({ "cost": note })));
            }
        }
    }
    for e in &entries {
        let m = &e["model"];
        let Some(slug) = m.get("slug").and_then(Value::as_str) else { continue };
        if callable.contains(slug) && runs_scout(m) {
            data.push(listing(m, slug.to_string(), json!({ "pricing": price(e) })));
        }
    }
    json!({ "data": data })
}

/// Cohere's own model list, `{"models": [{"name", "features", "context_length"}]}`, as an OpenAI-style one. Models without
/// tool use can't run Scout, so they're left out.
fn cohere_listing(body: &Value) -> Value {
    let data: Vec<Value> = body
        .get("models")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let features: Vec<&str> = m.get("features").and_then(Value::as_array).map(|f| f.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                    if !features.iter().any(|f| f.contains("tool")) {
                        return None;
                    }
                    Some(json!({ "id": m.get("name")?, "context_length": m.get("context_length"), "tools": true, "vision": features.contains(&"vision") }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "data": data })
}

/// Cloudflare's catalog, `{"result": [{"name", "description", "properties": [{"property_id", "value"}]}]}`, as an
/// OpenAI-style list. A property's value is a string ("true", "24000"), except the price's: `[{"unit", "price"}]`, in USD
/// per million tokens. Models without function calling can't run Scout, so they're left out.
fn cloudflare_listing(body: &Value) -> Value {
    let data: Vec<Value> = body
        .get("result")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let prop = |id: &str| m.get("properties")?.as_array()?.iter().find(|p| p.get("property_id").and_then(Value::as_str) == Some(id))?.get("value");
                    let on = |v: &Value| v.as_bool().unwrap_or_else(|| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("true")));
                    if !prop("function_calling").is_some_and(on) {
                        return None;
                    }
                    let context = prop("context_window").and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()));
                    let price = |unit: &str| prop("price")?.as_array()?.iter().find(|p| p.get("unit").and_then(Value::as_str) == Some(unit))?.get("price")?.as_f64();
                    let mut out = json!({ "id": m.get("name")?.as_str()?, "description": m.get("description"), "context_length": context, "tools": true });
                    if let (Some(i), Some(o)) = (price("per M input tokens"), price("per M output tokens")) {
                        out["pricing"] = json!({ "prompt": i / 1e6, "completion": o / 1e6 });
                    }
                    Some(out)
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "data": data })
}

/// Z.ai's list prices in USD per million tokens, in and out (docs.z.ai/guides/overview/pricing): its model list has
/// only ids. The ones at 0 are free. A model that isn't here shows no price, and is never taken for free.
const ZAI_PRICES: [(&str, f64, f64); 22] = [
    ("glm-5.4", 1.4, 4.4),
    ("glm-5.3", 1.4, 4.4),
    ("glm-5.3-flash", 0.15, 0.5),
    ("glm-5.3-flashx", 0.37, 1.25),
    ("glm-5.3-flashx-legal", 0.37, 1.25),
    ("glm-5.2", 1.4, 4.4),
    ("glm-5.1", 1.4, 4.4),
    ("glm-5", 1.0, 3.2),
    ("glm-4.7", 0.6, 2.2),
    ("glm-4.7-flash", 0.0, 0.0),
    ("glm-4.7-flashx", 0.07, 0.4),
    ("glm-4.6", 0.6, 2.2),
    ("glm-4.5", 0.6, 2.2),
    ("glm-4.5-x", 2.2, 8.9),
    ("glm-4.5-air", 0.2, 1.1),
    ("glm-4.5-airx", 1.1, 4.5),
    ("glm-4.5-flash", 0.0, 0.0),
    ("glm-4-32b-0414-128k", 0.1, 0.1),
    ("glm-4.6v", 0.3, 0.9),
    ("glm-4.6v-flash", 0.0, 0.0),
    ("glm-4.6v-flashx", 0.04, 0.4),
    ("glm-4.5v", 0.6, 1.8),
];

/// Z.ai's model list with what it leaves out: prices, tools and vision. With no list, it's the models Z.ai publishes.
fn zai_listing(body: Option<&Value>) -> Value {
    const NOT_CHAT: [&str; 12] = ["embedding", "rerank", "cogview", "cogvideo", "vidu", "asr", "ocr", "tts", "image", "video", "realtime", "voice"];
    let listed: Vec<Value> = match body {
        Some(b) => b.get("data").and_then(Value::as_array).cloned().unwrap_or_default(),
        None => ZAI_PRICES.iter().map(|p| json!({ "id": p.0 })).collect(),
    };
    let data: Vec<Value> = listed
        .into_iter()
        .filter_map(|mut m| {
            let id = m.get("id")?.as_str()?.to_lowercase();
            if NOT_CHAT.iter().any(|w| id.contains(w)) {
                return None;
            }
            // The vision models end their version with a v: "glm-4.6v", "glm-4.6v-flash".
            let vision = id.split('-').any(|part| part.ends_with('v') && part.starts_with(|c: char| c.is_ascii_digit()));
            m["vision"] = json!(vision);
            if !vision {
                m["tools"] = json!(true);
            }
            if let Some((_, i, o)) = ZAI_PRICES.iter().find(|p| p.0 == id) {
                m["pricing"] = json!({ "prompt": i / 1e6, "completion": o / 1e6 });
            }
            Some(m)
        })
        .collect();
    json!({ "data": data })
}

/// Agnes AI's published text prices in USD per million tokens, in and out, at the default plan's trial price, and the
/// context size where it's published. The same table as `AGNES_MODELS` in Gentra. The ones at 0 are free.
const AGNES_PRICES: [(&str, f64, f64, Option<u64>); 5] = [
    ("agnes-3.0-flash", 0.0, 0.0, Some(524_288)),
    ("agnes-2.5-flash", 0.0, 0.0, None),
    ("agnes-3.0-pro", 0.45, 0.9, None),
    ("agnes-2.5-pro", 0.45, 0.9, None),
    ("agnes-2.5-pro-beta", 0.1, 0.3, None),
];

/// Agnes AI's model list, which has only ids, with the prices it publishes. Every text model takes tools and images;
/// its video models are left out. A model that isn't in the table shows no price, and is never taken for free.
fn agnes_listing(body: &Value) -> Value {
    let data: Vec<Value> = body
        .get("data")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let id = m.get("id")?.as_str()?;
                    if id.to_lowercase().contains("video") {
                        return None;
                    }
                    let mut out = json!({ "id": id, "tools": true, "vision": true });
                    if let Some((_, i, o, context)) = AGNES_PRICES.iter().find(|p| p.0 == id) {
                        out["pricing"] = json!({ "prompt": i / 1e6, "completion": o / 1e6 });
                        out["context_length"] = json!(context);
                    }
                    Some(out)
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "data": data })
}

/// Vercel AI Gateway's model list in the shape the others have. It also has embedding, image, video and speech models
/// (`type`), language models that answer with images, "-batch" ones only its batch API serves, and models past their
/// `deprecated_at` (ms). Only text chat models with tools can run Scout. Prices are USD per token, as strings.
fn vercel_listing(body: &Value, now_ms: u64) -> Value {
    let data: Vec<Value> = body
        .get("data")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let id = m.get("id")?.as_str()?;
                    let has = |p: &str, v: &str| m.pointer(p).and_then(Value::as_array).is_some_and(|a| a.iter().any(|x| x.as_str() == Some(v)));
                    let text_only = m.pointer("/modalities/output").and_then(Value::as_array).is_none_or(|a| a.len() == 1 && a[0].as_str() == Some("text"));
                    let gone = m.get("deprecated_at").and_then(Value::as_u64).is_some_and(|t| t <= now_ms);
                    if m.get("type").and_then(Value::as_str) != Some("language") || id.ends_with("-batch") || !text_only || gone || !has("/supported_parameters", "tools") {
                        return None;
                    }
                    let mut out = json!({ "id": id, "name": m.get("name"), "description": m.get("description"), "context_length": m.get("context_window"), "tools": true, "vision": has("/modalities/input", "image") });
                    if let (Some(i), Some(o)) = (m.pointer("/pricing/input"), m.pointer("/pricing/output")) {
                        out["pricing"] = json!({ "prompt": i, "completion": o });
                    }
                    Some(out)
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "data": data })
}

/// Groq's model list with what it leaves out: tools and vision. It has context sizes (`context_window`) but no prices,
/// and also lists speech models and Groq's "compound" agent systems, which run their own tools instead of Scout's.
fn groq_listing(body: &Value) -> Value {
    const NOT_CHAT: [&str; 4] = ["compound", "allam", "orpheus", "playai"];
    const VISION: [&str; 4] = ["llama-4", "vision", "maverick", "scout"];
    let data: Vec<Value> = body
        .get("data")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let id = m.get("id")?.as_str()?;
                    let lower = id.to_lowercase();
                    if m.get("active").and_then(Value::as_bool) == Some(false) || NOT_CHAT.iter().any(|w| lower.contains(w)) {
                        return None;
                    }
                    let vision = VISION.iter().any(|w| lower.contains(w)).then_some(true);
                    Some(json!({ "id": id, "context_length": m.get("context_window"), "tools": true, "vision": vision }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "data": data })
}

/// InferencePort AI's model list in the shape the others have. It also has image, video, audio, 3D, embedding and
/// "decision" models (`output_modalities`), and transcription ones that answer in text but bill nothing per output
/// token. Only text chat models with tools can run Scout. Prices are USD per token, as strings.
fn inferenceport_listing(body: &Value) -> Value {
    let data: Vec<Value> = body
        .get("data")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    let id = m.get("id")?.as_str()?;
                    let has = |k: &str, v: &str| m.get(k).and_then(Value::as_array).is_some_and(|a| a.iter().any(|x| x.as_str() == Some(v)));
                    let text_only = m.get("output_modalities").and_then(Value::as_array).is_none_or(|a| a.len() == 1 && a[0].as_str() == Some("text"));
                    let billed = m.pointer("/pricing/completion").and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or(v.as_f64())).is_some_and(|p| p > 0.0);
                    let tools = has("supported_features", "tools") || has("supported_features", "function_calling");
                    if m.get("is_ready").and_then(Value::as_bool) == Some(false) || !text_only || !billed || !tools {
                        return None;
                    }
                    Some(json!({
                        "id": id,
                        "name": m.get("name"),
                        "description": m.get("description"),
                        "context_length": m.get("context_length"),
                        "tools": true,
                        "vision": has("input_modalities", "image"),
                        "pricing": { "prompt": m.pointer("/pricing/prompt"), "completion": m.pointer("/pricing/completion") },
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "data": data })
}

/// The entries of Nous Portal's catalog that can run Scout, with the free ones first.
fn hermes_models(body: &Value) -> Vec<ModelInfo> {
    let mut models: Vec<ModelInfo> = body
        .get("data")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(ModelInfo::from_json).filter(|m| m.tools == Some(true)).map(|m| ModelInfo { id: format!("hermes/{}", m.id), hermes_id: Some(m.id.clone()), ..m }).collect())
        .unwrap_or_default();
    models.sort_by_key(|m| !m.free);
    models
}

/// Nous Portal's catalog. It's public, so reading it says nothing about the sign-in or key.
pub fn list_hermes() -> Result<Vec<ModelInfo>, ApiError> {
    let res = http().get(&format!("{}/models", crate::config::HERMES_URL)).call().map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    Ok(hermes_models(&body))
}

/// Whether Kilo answers and, with a key, takes it, which costs one request. Without a key that request is left out, to
/// save the hourly limit. Says how it went either way.
pub fn check_kilo(cfg: &Config) -> Result<String, String> {
    let k = cfg.for_provider("kilo");
    let timeout = Some(Duration::from_secs(10));
    let unreachable = |e: String| format!("Could not reach Kilo: {e}");
    let free = list_kilo(&Config { kilo_key: None, ..cfg.clone() }).map_err(|e| unreachable(e.message))?.len();
    if k.api_key.is_some() {
        let res = auth(http().post(&format!("{}/chat/completions", k.base_url)), &k)
            .map_err(|e| e.message)?
            .config()
            .timeout_global(timeout)
            .build()
            .send_json(json!({ "model": crate::config::KILO_DEFAULT_MODEL, "messages": [{ "role": "user", "content": "hi" }], "max_tokens": 1 }));
        if res.is_ok_and(|r| r.status().as_u16() == 401) {
            return Err("Kilo rejected that key.".into());
        }
    }
    Ok(format!("Kilo is reachable, with {free} free models."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_home_model_finds_each_providers_own_entry() {
        let scout = ModelInfo { id: "deepseek/deepseek-v4.1-flash".into(), name: Some("DeepSeek v4.1 Flash".into()), hosted: true, ..Default::default() };
        let opencode = ModelInfo { id: "opencode/deepseek-v4.1-flash-1017".into(), name: Some("DeepSeek v4.1 Flash 1017".into()), opencode_id: Some("deepseek-v4.1-flash-1017".into()), ..Default::default() };
        let models = vec![scout, opencode];
        assert_eq!(home_key(&models, "opencode", "deepseek-v4.1-flash-1017").as_deref(), Some("opencode/deepseek-v4.1-flash-1017"));
        assert_eq!(home_key(&models, "scoutcode", "deepseek/deepseek-v4.1-flash").as_deref(), Some("deepseek/deepseek-v4.1-flash"));
        // ScoutCode's id isn't OpenCode's, and a provider that doesn't list the model has none.
        assert_eq!(home_key(&models, "opencode", "deepseek/deepseek-v4.1-flash"), None);
        assert_eq!(home_key(&models, "copilot", "deepseek-v4.1-flash-1017"), None);
        assert!(is_key_provider("openrouter") && is_key_provider("nvidia") && !is_key_provider("opencode") && !is_key_provider("scoutcode"));
    }

    #[test]
    fn a_failed_model_is_found_on_the_other_providers_that_serve_it() {
        let scout = ModelInfo { id: "moonshotai/kimi-k2".into(), name: Some("Kimi K2".into()), hosted: true, ..Default::default() };
        let opencode = ModelInfo { id: "opencode/kimi-k2".into(), name: Some("Kimi K2".into()), opencode_id: Some("kimi-k2".into()), ..Default::default() };
        let devin = ModelInfo { id: "devin/kimi-k2-thinking".into(), name: Some("Kimi K2 Thinking".into()), devin_id: Some("kimi-k2-thinking".into()), ..Default::default() };
        let models = vec![scout.clone(), opencode.clone(), devin];
        assert_eq!(same_model_on(&models, &scout, "opencode").as_deref(), Some("opencode/kimi-k2"));
        assert_eq!(same_model_on(&models, &opencode, "scoutcode").as_deref(), Some("moonshotai/kimi-k2"));
        // Another build under a longer name isn't the same model.
        assert_eq!(same_model_on(&models, &scout, "devin"), None);
        assert!(is_offline("io: No such host is known. (os error 11001)"));
        assert!(!is_offline("429 Too Many Requests"));
    }

    #[test]
    fn a_stop_does_not_wait_for_a_call_that_never_answers() {
        let cancel = Arc::new(AtomicBool::new(false));
        let stopper = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            stopper.store(true, Ordering::Relaxed);
        });
        let started = std::time::Instant::now();
        let r = abortable(&cancel, || std::thread::sleep(Duration::from_secs(30)));
        assert!(r.is_err_and(|e| e.aborted));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_call_that_never_answers_gives_up_with_a_retryable_error() {
        let cancel = Arc::new(AtomicBool::new(false));
        let started = std::time::Instant::now();
        let r = abortable_for(&cancel, Some(Duration::from_millis(150)), || std::thread::sleep(Duration::from_secs(30)));
        let e = r.err().expect("timed out");
        assert!(!e.aborted && e.retryable(), "{}", e.message);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_finished_call_hands_back_its_answer() {
        let cancel = Arc::new(AtomicBool::new(false));
        assert_eq!(abortable(&cancel, || 7).ok(), Some(7));
    }

    #[test]
    fn saved_models_come_back_the_same() {
        let m = ModelInfo {
            id: "ovh/qwen".into(),
            name: Some("Qwen".into()),
            context: Some(128_000),
            vision: Some(false),
            edit_tool: crate::tools::EditTool::ApplyPatch,
            openrouter_id: Some("qwen/qwen".into()),
            kilo_free: true,
            kilo_tier: Some(2),
            additional: Some(("ovh", "Qwen-32B".into())),
            hosted: true,
            intelligence: Some(3),
            ..Default::default()
        };
        let back = ModelInfo::from_cache(&m.to_cache()).unwrap();
        assert_eq!(format!("{back:?}"), format!("{m:?}"));
        // A provider this version doesn't know is dropped with its model.
        let mut gone = m.to_cache();
        gone["additional"] = json!(["nowhere", "x"]);
        assert!(ModelInfo::from_cache(&gone).is_none());
    }

    #[test]
    fn free_on_one_provider_stays_on_that_provider() {
        let model = |id: &str, free: bool| ModelInfo { id: id.into(), name: Some("Qwen 3".into()), free, ..Default::default() };
        let hosted = |free| ModelInfo { hosted: true, ..model("qwen3", free) };
        let or = |free| ModelInfo { openrouter_id: Some("qwen/qwen3".into()), ..model("qwen/qwen3", free) };
        let a = merge_models(vec![hosted(true)], vec![or(false)], vec![], vec![]);
        assert!(a[0].free && !a[0].openrouter_free, "free on ScoutCode, paid on OpenRouter");
        let b = merge_models(vec![hosted(false)], vec![or(true)], vec![], vec![]);
        assert!(!b[0].free && b[0].openrouter_free, "paid on ScoutCode, free on OpenRouter");
    }

    #[test]
    fn kilo_models_merge_by_id_only() {
        let model = |id: &str, name: &str| ModelInfo { id: id.into(), name: Some(name.into()), ..Default::default() };
        let nim = ModelInfo { nvidia_id: Some("nvidia/nemotron".into()), ..model("nvidia/nemotron", "Nemotron") };
        let or = ModelInfo { openrouter_id: Some("openrouter/free".into()), ..model("openrouter/free", "Free") };
        let kilo = |id: &str, name: &str| ModelInfo { kilo_id: Some(id.into()), kilo_free: true, ..model(id, name) };
        let out = merge_models(vec![], vec![or], vec![nim], vec![kilo("nvidia/nemotron:free", "Nemotron"), kilo("openrouter/free", "Free")]);
        assert_eq!(out.len(), 3);
        assert!(out.iter().find(|m| m.id == "nvidia/nemotron").unwrap().kilo_id.is_none(), "the same name isn't the same route");
        assert!(out.iter().find(|m| m.id == "openrouter/free").unwrap().kilo_free, "the same id is one entry");
    }

    #[test]
    fn hermes_lists_free_models_first_and_only_those_with_tools() {
        let entry = |id: &str, price: &str, params: &[&str]| json!({ "id": id, "name": id, "pricing": { "prompt": price, "completion": price }, "supported_parameters": params });
        let body = json!({ "data": [entry("paid/big", "0.000001", &["tools"]), entry("paid/no-tools", "0.000001", &["temperature"]), entry("free/priced-zero", "0", &["tools"]), entry("step/flash:free", "0", &["tools", "reasoning"]), entry("free/no-tools:free", "0", &[])] });
        let models = hermes_models(&body);
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["hermes/free/priced-zero", "hermes/step/flash:free", "hermes/paid/big"]);
        assert!(models[0].free && models[1].free && !models[2].free);
        assert_eq!(models[1].request_id("hermes"), "step/flash:free");
    }

    #[test]
    #[ignore = "reads Nous Portal's public catalog"]
    fn live_hermes_catalog() {
        let models = list_hermes().unwrap();
        let free = models.iter().filter(|m| m.free).count();
        println!("{} models, {free} free, first: {}", models.len(), models[0].id);
        assert!(free > 0 && models[0].free);
    }

    #[test]
    fn additional_lists_keep_only_models_that_can_run_scout() {
        let ovh = crate::config::additional_provider("ovh").unwrap();
        let price = json!({ "prompt": "0.00000047", "completion": "0.00000319" });
        let listing = |ids: &[&str]| json!({ "data": ids.iter().map(|id| json!({ "id": id, "pricing": price })).collect::<Vec<_>>() });
        let body = listing(&["Qwen3.8-27B", "bge-m3", "Qwen3Guard-Gen-8B", "whisper-large-v3", "nvr-tts-en-us", "stable-diffusion-xl-base-v10", "Qwen2.5-VL-72B-Instruct", "Qwen3-Embedding-8B"]);
        let free = additional_models(ovh, false, &body);
        assert_eq!(free.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["ovh/Qwen3.8-27B"]);
        assert_eq!(free[0].request_id("ovh"), "Qwen3.8-27B");
        assert_eq!(free[0].label(), "Qwen3.8-27B");
        assert!(free[0].free && free[0].tier.is_none(), "no key is the free tier");
        let paid = additional_models(ovh, true, &body);
        assert!(!paid[0].free && paid[0].tier.is_some(), "a key is billed");

        let google = crate::config::additional_provider("google").unwrap();
        let body = listing(&["models/gemini-2.5-flash", "models/gemini-2.5-flash-preview-tts", "models/gemini-embedding-001", "models/gemini-2.5-flash-image", "models/gemma-3-27b-it", "models/gemini-2.5-flash-live"]);
        let listed = additional_models(google, true, &body);
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["google/gemini-2.5-flash"]);
        assert_eq!(listed[0].request_id("google"), "gemini-2.5-flash");
        assert_eq!(listed[0].request_id("scoutcode"), "google/gemini-2.5-flash");
    }

    #[test]
    fn anthropic_lists_its_display_names_and_old_models_get_smaller_replies() {
        let body = json!({ "data": [{ "id": "claude-sonnet-4-5", "display_name": "Claude Sonnet 4.5", "type": "model" }] });
        let listed = anthropic_listing(&body);
        let m = ModelInfo::from_json(&listed["data"][0]).unwrap();
        assert_eq!((m.label().as_str(), m.tools, m.vision), ("Claude Sonnet 4.5", Some(true), Some(true)));
        assert_eq!(anthropic_max_tokens("claude-3-haiku-20240307"), 4_096);
        assert_eq!(anthropic_max_tokens("claude-3-5-sonnet-latest"), 8_192);
        assert_eq!(anthropic_max_tokens("claude-opus-4-1"), 32_000);
        assert!(custom_chat_model("gpt-5") && custom_chat_model("gemma3:12b") && !custom_chat_model("text-embedding-3-small") && !custom_chat_model("dall-e-3"));
    }

    #[test]
    fn cohere_lists_only_models_with_tools() {
        let cohere = crate::config::additional_provider("cohere").unwrap();
        let body = json!({ "models": [
            { "name": "command-a-03-2025", "endpoints": ["chat"], "features": ["tools", "strict_tools"], "context_length": 256000 },
            { "name": "command-a-vision-07-2025", "endpoints": ["chat"], "features": ["vision"], "context_length": 128000 },
            { "name": "c4ai-aya-expanse-32b", "endpoints": ["chat"], "features": null, "context_length": 128000 },
        ] });
        let listed = additional_models(cohere, true, &cohere_listing(&body));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["cohere/command-a-03-2025"]);
        assert_eq!(listed[0].request_id("cohere"), "command-a-03-2025");
        assert_eq!(listed[0].context, Some(256000));
        assert_eq!(listed[0].tools, Some(true));
    }

    #[test]
    fn cloudflare_lists_models_with_function_calling_and_their_prices() {
        let cloudflare = crate::config::additional_provider("cloudflare").unwrap();
        let body = json!({ "success": true, "result": [
            { "name": "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "description": "Llama 3.3 70B", "task": { "name": "Text Generation" }, "properties": [
                { "property_id": "context_window", "value": "24000" },
                { "property_id": "function_calling", "value": "true" },
                { "property_id": "price", "value": [{ "unit": "per M input tokens", "price": 0.293, "currency": "USD" }, { "unit": "per M output tokens", "price": 2.253, "currency": "USD" }] },
            ] },
            { "name": "@cf/meta/llama-3.2-1b-instruct", "properties": [{ "property_id": "context_window", "value": "60000" }] },
            { "name": "@cf/meta/llama-guard-3-8b", "properties": [{ "property_id": "function_calling", "value": "true" }] },
            { "name": "@cf/openai/gpt-oss-120b", "properties": [{ "property_id": "function_calling", "value": true }, { "property_id": "context_window", "value": 128000 }] },
        ] });
        let listed = additional_models(cloudflare, true, &cloudflare_listing(&body));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast", "cloudflare/@cf/openai/gpt-oss-120b"]);
        let llama = &listed[0];
        assert_eq!(llama.request_id("cloudflare"), "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
        assert_eq!(llama.request_id("cloudflare"), cloudflare.default_model);
        assert_eq!(llama.label(), "llama-3.3-70b-instruct-fp8-fast");
        assert_eq!((llama.context, llama.tools, llama.free), (Some(24000), Some(true), false));
        assert_eq!(llama.cost.as_deref(), Some("$0.293 in · $2.253 out / M tokens"));
        assert_eq!((listed[1].context, listed[1].cost.clone()), (Some(128000), None), "a number is read as one, and no price is no price");
        assert!(additional_models(cloudflare, true, &cloudflare_listing(&json!({ "success": false, "result": null }))).is_empty());
    }

    #[test]
    fn zai_lists_chat_models_with_their_prices_and_free_ones() {
        let zai = crate::config::additional_provider("zai").unwrap();
        let body = json!({ "object": "list", "data": [
            { "id": "glm-5.3", "object": "model" },
            { "id": "glm-4.7-flash", "object": "model" },
            { "id": "glm-4.6v-flash", "object": "model" },
            { "id": "glm-9-preview", "object": "model" },
            { "id": "cogview-4", "object": "model" },
            { "id": "glm-asr-2512", "object": "model" },
            { "id": "embedding-3", "object": "model" },
        ] });
        let listed = additional_models(zai, true, &zai_listing(Some(&body)));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["zai/glm-5.3", "zai/glm-4.7-flash", "zai/glm-4.6v-flash", "zai/glm-9-preview"]);
        assert_eq!((listed[0].cost.as_deref(), listed[0].free, listed[0].tools, listed[0].vision), (Some("$1.4 in · $4.4 out / M tokens"), false, Some(true), Some(false)));
        assert_eq!((listed[1].cost.as_deref(), listed[1].free), (Some("Free"), true));
        assert_eq!(listed[1].request_id("zai"), zai.default_model);
        assert_eq!((listed[2].free, listed[2].tools, listed[2].vision), (true, None, Some(true)));
        assert_eq!((listed[3].cost.clone(), listed[3].free), (None, false), "a model with no known price is never taken for free");
        // With no list to read, it's the published models.
        let published = additional_models(zai, true, &zai_listing(None));
        assert_eq!(published.len(), ZAI_PRICES.len());
        assert!(published.iter().any(|m| m.request_id("zai") == zai.default_model && m.free));
    }

    #[test]
    fn agnes_lists_text_models_with_their_prices_and_free_ones() {
        let agnes = crate::config::additional_provider("agnes").unwrap();
        let data: Vec<Value> = ["agnes-3.0-flash", "agnes-3.0-pro", "agnes-4.0-preview", "agnes-video-1", "agnes-image-2"].map(|id| json!({ "id": id, "object": "model" })).into();
        let listed = additional_models(agnes, true, &agnes_listing(&json!({ "data": data })));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["agnes/agnes-3.0-flash", "agnes/agnes-3.0-pro", "agnes/agnes-4.0-preview"]);
        assert_eq!((listed[0].cost.as_deref(), listed[0].free, listed[0].context, listed[0].tools, listed[0].vision), (Some("Free"), true, Some(524_288), Some(true), Some(true)));
        assert_eq!(listed[0].request_id("agnes"), agnes.default_model);
        assert_eq!((listed[1].cost.as_deref(), listed[1].free), (Some("$0.45 in · $0.9 out / M tokens"), false));
        assert_eq!((listed[2].cost.clone(), listed[2].free), (None, false), "a model with no known price is never taken for free");
    }

    #[test]
    fn agnes_requests_leave_out_what_it_refuses() {
        let mut body = json!({ "parallel_tool_calls": true });
        agnes_body(&mut body, "agnes-3.0-flash", Some("none"));
        assert_eq!(body, json!({ "chat_template_kwargs": { "enable_thinking": false } }));
        let mut body = json!({});
        agnes_body(&mut body, "agnes-3.0-pro", Some("high"));
        assert_eq!(body, json!({}), "the Pro models always reason");
    }

    #[test]
    fn vercel_lists_text_chat_models_with_tools() {
        let vercel = crate::config::additional_provider("vercel").unwrap();
        let chat = |id: &str, price: (&str, &str)| json!({ "id": id, "name": id, "type": "language", "context_window": 200_000, "modalities": { "input": ["text", "image"], "output": ["text"] }, "supported_parameters": ["tools", "max_tokens"], "pricing": { "input": price.0, "output": price.1 } });
        let mut no_tools = chat("perplexity/sonar", ("0.000001", "0.000001"));
        no_tools["supported_parameters"] = json!(["max_tokens"]);
        let mut images = chat("google/gemini-3-pro-image", ("0.000002", "0.00001"));
        images["modalities"]["output"] = json!(["text", "image"]);
        let mut retired = chat("inception/mercury-3", ("0.000001", "0.000001"));
        retired["deprecated_at"] = json!(1_000);
        let data = json!({ "data": [
            chat("anthropic/claude-sonnet-5.5", ("0.000003", "0.000015")),
            chat("meta/muse-ember-1.1", ("0", "0")),
            chat("anthropic/claude-sonnet-5.5-batch", ("0.0000015", "0.0000075")),
            no_tools, images, retired,
            { "id": "openai/text-embedding-3-small", "type": "embedding", "pricing": { "input": "0.00000002" } },
        ] });
        let listed = additional_models(vercel, true, &vercel_listing(&data, 2_000));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["vercel/anthropic/claude-sonnet-5.5", "vercel/meta/muse-ember-1.1"]);
        assert_eq!(listed[0].request_id("vercel"), vercel.default_model);
        assert_eq!((listed[0].cost.as_deref(), listed[0].free, listed[0].context, listed[0].tools, listed[0].vision), (Some("$3 in · $15 out / M tokens"), false, Some(200_000), Some(true), Some(true)));
        assert_eq!((listed[1].cost.as_deref(), listed[1].free), (Some("Free"), true));
    }

    #[test]
    #[ignore = "reads Vercel AI Gateway's public model list"]
    fn live_vercel_catalog() {
        let vercel = crate::config::additional_provider("vercel").unwrap();
        let mut cfg = crate::config::load_config();
        cfg.additional.clear();
        let models = list_additional(&cfg, vercel).unwrap();
        println!("{} models", models.len());
        assert!(models.iter().any(|m| m.request_id("vercel") == vercel.default_model), "the default model is gone");
    }

    #[test]
    fn groq_lists_chat_models() {
        let groq = crate::config::additional_provider("groq").unwrap();
        let body = json!({ "object": "list", "data": [
            { "id": "openai/gpt-oss-120b", "active": true, "context_window": 131_072 },
            { "id": "meta-llama/llama-4-scout-17b-16e-instruct", "active": true, "context_window": 131_072 },
            { "id": "llama-3.3-70b-versatile", "active": false, "context_window": 131_072 },
            { "id": "groq/compound", "active": true, "context_window": 131_072 },
            { "id": "whisper-large-v3-turbo", "active": true, "context_window": 448 },
            { "id": "meta-llama/llama-guard-4-12b", "active": true, "context_window": 131_072 },
            { "id": "canopylabs/orpheus-v1-english", "active": true, "context_window": 4_000 },
        ] });
        let listed = additional_models(groq, true, &groq_listing(&body));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["groq/openai/gpt-oss-120b", "groq/meta-llama/llama-4-scout-17b-16e-instruct"]);
        assert_eq!(listed[0].request_id("groq"), groq.default_model);
        assert_eq!((listed[0].context, listed[0].tools, listed[0].vision, listed[0].free), (Some(131_072), Some(true), None, false));
        assert_eq!(listed[0].cost, None, "Groq's list has no prices, and a model with no known price is never taken for free");
        assert_eq!(listed[1].vision, Some(true));
    }

    #[test]
    fn inferenceport_lists_text_chat_models_with_tools() {
        let ip = crate::config::additional_provider("inferenceport").unwrap();
        let model = |id: &str, out: &str, features: &[&str], completion: &str| json!({ "id": id, "name": id, "context_length": 128_000, "input_modalities": ["text", "image"], "output_modalities": [out], "supported_features": features, "pricing": { "prompt": "0.00000015", "completion": completion }, "is_ready": true });
        let mut not_ready = model("kimi-k3", "text", &["tools"], "0.000002");
        not_ready["is_ready"] = json!(false);
        let data = json!({ "data": [
            model("deepseek-v4.1-flash", "text", &["tools", "streaming"], "0.0000006"),
            model("gpt-oss-120b", "text", &["function_calling"], "0.0000006"),
            model("ergo-1.0", "text", &["streaming", "reasoning"], "0.000003"),
            model("whisper-large-v3", "text", &["tools"], "0"),
            model("flux-2", "image", &["tools"], "0.0000006"),
            not_ready,
        ] });
        let listed = additional_models(ip, true, &inferenceport_listing(&data));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["inferenceport/deepseek-v4.1-flash", "inferenceport/gpt-oss-120b"]);
        assert_eq!(listed[0].request_id("inferenceport"), ip.default_model);
        assert_eq!((listed[0].cost.as_deref(), listed[0].free, listed[0].context, listed[0].tools, listed[0].vision), (Some("$0.15 in · $0.6 out / M tokens"), false, Some(128_000), Some(true), Some(true)));
    }

    #[test]
    #[ignore = "reads InferencePort AI's public model list"]
    fn live_inferenceport_catalog() {
        let ip = crate::config::additional_provider("inferenceport").unwrap();
        let mut cfg = crate::config::load_config();
        cfg.additional.clear();
        let models = list_additional(&cfg, ip).unwrap();
        println!("{} models", models.len());
        assert!(models.iter().any(|m| m.request_id("inferenceport") == ip.default_model), "the default model is gone");
        assert!(models.iter().all(|m| !m.free), "nothing on InferencePort is free");
    }

    #[test]
    #[ignore = "reads Command Code's public model list"]
    fn live_commandcode_catalog() {
        let cc = crate::config::additional_provider("commandcode").unwrap();
        let mut cfg = crate::config::load_config();
        cfg.additional.clear();
        let models = list_additional(&cfg, cc).unwrap();
        for m in &models {
            println!("{} | {:?} | {:?}", m.request_id("commandcode"), m.cost, m.description);
        }
        assert!(models.iter().any(|m| m.request_id("commandcode") == cc.default_model), "the default model is gone");
        assert!(!models.iter().any(|m| m.request_id("commandcode").starts_with("claude-")), "Claude only takes /messages");
    }

    /// Cloudflare's own API says what went wrong in `errors`, not `error`.
    #[test]
    fn cloudflare_errors_are_read() {
        let body = r#"{"success":false,"errors":[{"code":10000,"message":"Authentication error"}],"messages":[],"result":null}"#;
        let res = ureq::http::Response::builder().status(403).body(ureq::Body::builder().data(body)).unwrap();
        assert_eq!(error_from(res).message, "Authentication error");
    }

    #[test]
    fn experiential_lists_callable_chat_models_and_free_promos() {
        let exp = crate::config::additional_provider("experiential").unwrap();
        let data: Vec<Value> = ["gpt-6-luna", "claude-fable-5.2", "clef", "claude-opus-5-batch", "old-model", "chatgpt-image-latest", "glm-5.3-uncensored"].map(|id| json!({ "id": id })).into();
        let ids = json!({ "data": data });
        let host = |i: f64, o: f64| json!({ "billing_source": "host_managed", "status": "active", "input_nano_usd_per_million": i, "output_nano_usd_per_million": o });
        let byok = json!({ "billing_source": "customer_managed", "status": "active", "input_nano_usd_per_million": null, "output_nano_usd_per_million": null });
        let chat = |slug: &str, extra: Value| {
            let mut m = json!({ "slug": slug, "display_name": slug.to_uppercase(), "context_window": 400000, "input_modalities": ["text", "image"], "output_modalities": ["text"], "supported_params": { "tools": true }, "tags": [], "status": "active" });
            m.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            m
        };
        let catalog = [json!({
            "models": [
                { "model": chat("gpt-6-luna", json!({})), "providers": [byok, host(1.5e9, 6e9), host(1.25e9, 5e9)] },
                { "model": chat("claude-fable-5.2", json!({})), "providers": [host(8e9, 40e9)] },
                { "model": chat("clef", json!({ "supported_params": {}, "description": "A decision model, not a chat model." })), "providers": [] },
                { "model": chat("claude-opus-5-batch", json!({})), "providers": [] },
                { "model": chat("old-model", json!({ "tags": ["retired"] })), "providers": [] },
                { "model": chat("chatgpt-image-latest", json!({ "output_modalities": ["image"] })), "providers": [] },
                { "model": chat("not-for-this-key", json!({})), "providers": [] },
                { "model": chat("glm-5.3-uncensored", json!({})), "providers": [host(1e9, 4e9)] },
            ],
            "promotions": [
                { "free": true, "display_only": false, "slugs": ["claude-fable-5.2"], "requires_payment_method": true },
                { "free": true, "display_only": false, "slugs": ["glm-5.3-uncensored"] },
                { "free": false, "display_only": false, "slugs": ["gpt-6-luna"] },
            ],
            "total": 8,
        })];
        let listed = additional_models(exp, true, &experiential_listing(&ids, &catalog));
        assert_eq!(listed.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["experiential/claude-fable-5.2:free", "experiential/gpt-6-luna", "experiential/claude-fable-5.2"]);
        let promo = &listed[0];
        assert!(promo.free && promo.tier.is_none());
        assert_eq!(promo.request_id("experiential"), "claude-fable-5.2:free");
        assert_eq!(promo.cost.as_deref(), Some("Free (needs a saved card)"));
        let luna = &listed[1];
        assert!(!luna.free && luna.tier.is_some(), "billed from credit");
        assert_eq!(luna.cost.as_deref(), Some("$1.25 in · $5 out / M tokens"), "the cheapest route Experiential pays for");
        assert_eq!((luna.context, luna.tools, luna.vision), (Some(400000), Some(true), Some(true)));
        assert_eq!(luna.label(), "GPT-6-LUNA");
    }

    #[test]
    #[ignore = "talks to Experiential Labs, and needs EXPLABS_API_KEY"]
    fn live_experiential_lists_models() {
        let exp = crate::config::additional_provider("experiential").unwrap();
        let mut cfg = crate::config::load_config();
        cfg.additional = vec![crate::config::LinkedProvider { id: "experiential".into(), key: std::env::var("EXPLABS_API_KEY").ok(), account: None }];
        let models = list_additional(&cfg, exp).unwrap();
        println!("{:?}", models.iter().map(|m| (m.request_id("experiential"), m.cost.clone())).collect::<Vec<_>>());
        assert!(models.iter().any(|m| m.request_id("experiential") == exp.default_model), "the default model is gone");
    }

    /// The ScoutCode key must never go to another provider, and OVH's free tier refuses nothing for lacking one.
    #[test]
    fn additional_providers_only_get_their_own_keys() {
        let mut cfg = crate::config::load_config();
        cfg.api_key = Some("scout-key".into());
        cfg.additional = vec![crate::config::LinkedProvider { id: "ovh".into(), key: None, account: None }, crate::config::LinkedProvider { id: "google".into(), key: Some("g-key".into()), account: None }];
        let ovh = cfg.for_provider("ovh");
        assert_eq!(ovh.api_key, None);
        assert!(ovh.base_url.contains("ovh.net"));
        let google = cfg.for_provider("google");
        assert_eq!(google.api_key.as_deref(), Some("g-key"));
        assert!(auth(http().get("http://localhost"), &ovh).is_ok(), "OVH works with no key");
        cfg.additional.clear();
        assert_eq!(cfg.for_provider("google").api_key, None);
        assert!(auth(http().get("http://localhost"), &cfg.for_provider("google")).is_err(), "Google doesn't");
    }

    /// Going without an account is only for ScoutCode: the mark must never reach another provider, and a key wins over it.
    #[test]
    fn guest_mode_is_only_for_scoutcode() {
        let mut cfg = crate::config::load_config();
        cfg.api_key = None;
        cfg.guest = true;
        assert!(cfg.is_guest());
        assert!(cfg.for_provider("scoutcode").is_guest());
        for provider in ["openrouter", "nvidia", "kilo", "hermes", "ovh", "google", "copilot"] {
            assert!(!cfg.for_provider(provider).is_guest(), "{provider}");
        }
        assert!(!cfg.for_openrouter_key("sk-or").is_guest());
        assert!(auth(http().get("http://localhost"), &cfg).is_ok(), "needs no key");
        cfg.api_key = Some("scout-key".into());
        assert!(!cfg.is_guest());
    }

    #[test]
    #[ignore = "talks to OVH, and uses up a request of its free tier"]
    fn ovh_free_tier_lists_models_and_calls_tools_with_no_key() {
        let ovh = crate::config::additional_provider("ovh").unwrap();
        let mut cfg = crate::config::load_config();
        cfg.additional = vec![crate::config::LinkedProvider { id: "ovh".into(), key: None, account: None }];
        let models = list_additional(&cfg, ovh).unwrap();
        println!("{:?}", models.iter().map(|m| m.request_id("ovh")).collect::<Vec<_>>());
        assert!(models.iter().any(|m| m.request_id("ovh") == ovh.default_model), "the default model is gone");
        assert!(models.iter().all(|m| m.free));
        let tools = [json!({ "type": "function", "function": { "name": "ping", "description": "Ping", "parameters": { "type": "object", "properties": {} } } })];
        let messages = [Message::User { content: Content::Text("Call the ping tool now.".into()) }];
        let req = ChatRequest { model: ovh.default_model, messages: &messages, tools: Some(&tools), tool_choice_none: false, temperature: None, effort: None, parallel_tool_calls: None };
        let r = stream_chat(&cfg.for_provider("ovh"), req, &mut |_| {}, &Arc::new(AtomicBool::new(false))).unwrap();
        assert_eq!(r.tool_calls.first().map(|c| c.function.name.as_str()), Some("ping"), "{r:?}");
    }

    /// Gemini refuses a tool result whose call came back without the signature it attached.
    #[test]
    fn tool_calls_keep_what_the_provider_attached() {
        let signed = json!({ "id": "1", "type": "function", "function": { "name": "x", "arguments": "{}" }, "extra_content": { "google": { "thought_signature": "sig" } } });
        let call: ToolCall = serde_json::from_value(signed.clone()).unwrap();
        assert_eq!(serde_json::to_value(&call).unwrap(), signed);
        let plain = json!({ "id": "1", "type": "function", "function": { "name": "x", "arguments": "{}" } });
        let call: ToolCall = serde_json::from_value(plain.clone()).unwrap();
        assert_eq!(serde_json::to_value(&call).unwrap(), plain, "nothing extra for everyone else");
    }
}

/// OpenRouter's catalog, read with the user's own key. It's public, so without a key it's read with none.
pub fn list_openrouter(cfg: &Config) -> Result<Vec<ModelInfo>, ApiError> {
    let or = cfg.for_provider("openrouter");
    let mut req = http().get(&format!("{}/models", or.base_url));
    if let Some(k) = &or.api_key {
        req = req.header("Authorization", &format!("Bearer {k}"));
    }
    let res = req.call().map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    Ok(body
        .get("data")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(ModelInfo::from_json).map(|m| ModelInfo { openrouter_id: Some(m.id.clone()), ..m }).collect())
        .unwrap_or_default())
}

/// "openai/gpt-4o:free" → "gpt-4o"; "auto" → "Auto".
pub fn short_id(id: &str) -> String {
    let s = id.rsplit('/').next().unwrap_or(id);
    let s = s.split(':').next().unwrap_or(s);
    if s == "auto" { "Auto".into() } else { s.to_string() }
}

fn list_at(m: &Value, ptr: &str) -> Vec<String> {
    m.pointer(ptr).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default()
}

/// Up to four decimals, without trailing zeros.
pub fn money(usd: f64) -> String {
    let s = format!("{usd:.4}");
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// How much of a monthly limit is left.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Plan {
    pub limit: f64,
    pub left: f64,
}

/// What a 5-hour window of desktop credit allows and has left; `resets_at` is None when none is running.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CreditWindow {
    pub limit: f64,
    pub left: f64,
    pub resets_at: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BankedMoney {
    pub amount: f64,
    pub expires_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BankedReset {
    pub expires_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DailyReward {
    pub streak: u32,
    pub can_claim: bool,
    pub next_day: u32,
    pub amount: f64,
    pub claimed_today: Option<f64>,
    pub resets_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiscordLink {
    pub linked: bool,
    #[serde(default)]
    pub reward: Option<f64>,
    #[serde(default)]
    pub discord_tag: Option<String>,
    #[serde(default)]
    pub linked_at: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub discord_url: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReferralEntry {
    pub username: String,
    pub created_at: String,
    pub rewarded_at: Option<String>,
    #[serde(default)]
    pub payout: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Referrals {
    pub code: String,
    pub bonus: f64,
    pub credit: f64,
    pub expiry_days: u32,
    pub earned: f64,
    pub referred_by: Option<String>,
    #[serde(default)]
    pub can_redeem: Option<bool>,
    #[serde(default)]
    pub referred: Vec<ReferralEntry>,
}

/// An amount of money per month saved for a user.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Monthly {
    pub monthly: Option<f64>,
}

/// A user an admin can change, from the server's list.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ManagedUser {
    pub username: String,
    /// "default", "custom" or "unlimited".
    pub mode: String,
    /// What applies now; null when unlimited.
    pub limits: Option<Monthly>,
    pub cli_monthly: f64,
    /// The amount set for this user; null means what their plan gets.
    pub cli_limit: Option<f64>,
    pub balance: f64,
    pub banked: f64,
    pub spent_this_month: f64,
    pub harness_spent_this_month: f64,
}

/// What Settings > Usage shows: the account's limits this month, and for admins everyone they can change.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsageInfo {
    pub username: String,
    pub admin: bool,
    pub resets_at: String,
    /// None when the account is unlimited.
    pub money: Option<Plan>,
    /// The week's desktop credit. None when the account is unlimited.
    pub cli: Option<Plan>,
    /// When the week's desktop credit comes back. None from servers before weekly credit.
    #[serde(default)]
    pub cli_resets_at: Option<String>,
    /// The desktop credit's 5-hour window. None when unlimited, or from servers before weekly credit.
    #[serde(default)]
    pub cli_window: Option<CreditWindow>,
    pub balance: f64,
    pub banked_money: Vec<BankedMoney>,
    pub banked_resets: Vec<BankedReset>,
    #[serde(default)]
    pub daily_reward: Option<DailyReward>,
    #[serde(default)]
    pub referrals: Option<Referrals>,
    #[serde(default)]
    pub discord_link: Option<DiscordLink>,
    /// Scout Points and the Scout Season, passed to the window as the server sent them. None from older servers.
    #[serde(default)]
    pub season: Option<Value>,
    /// Whether the account verified its identity, passed to the window as the server sent it. None from older servers.
    #[serde(default)]
    pub verification: Option<Value>,
    /// Every season, for admins.
    #[serde(default)]
    pub seasons: Option<Value>,
    #[serde(default)]
    pub users: Vec<ManagedUser>,
}

fn usage_url(cfg: &Config) -> String {
    format!("{}/api/account/usage", cfg.base_url.trim_end_matches("/v1"))
}

fn usage_reply(res: ureq::http::Response<ureq::Body>) -> Result<UsageInfo, ApiError> {
    match res.status().as_u16() {
        200 => res.into_body().read_json().map_err(transport),
        404 => Err(ApiError::new("This server doesn't have monthly limits yet.", 404)),
        _ => Err(error_from(res)),
    }
}

/// The signed-in account's limits this month.
pub fn usage_info(cfg: &Config) -> Result<UsageInfo, ApiError> {
    let res = http().get(&usage_url(cfg)).header("Authorization", &format!("Bearer {}", key(cfg)?)).call().map_err(transport)?;
    usage_reply(res)
}

/// Uses a banked reset or, for admins, changes limits and money. Returns the limits afterwards.
pub fn usage_action(cfg: &Config, body: &Value) -> Result<UsageInfo, ApiError> {
    let res = http()
        .post(&usage_url(cfg))
        .header("Authorization", &format!("Bearer {}", key(cfg)?))
        .header("x-scoutcode", "1")
        .send_json(body)
        .map_err(transport)?;
    usage_reply(res)
}

/// A change whose answer isn't the account's limits (the TPM check's challenge), as the server sent it.
pub fn usage_post(cfg: &Config, body: &Value) -> Result<Value, ApiError> {
    let res = http()
        .post(&usage_url(cfg))
        .header("Authorization", &format!("Bearer {}", key(cfg)?))
        .header("x-scoutcode", "1")
        .send_json(body)
        .map_err(transport)?;
    match res.status().as_u16() {
        200 => res.into_body().read_json().map_err(transport),
        _ => Err(error_from(res)),
    }
}

/// Where the account (or, without one, this address) stands on ScoutCode's free models: `GET /v1/free`. Isn't counted.
pub fn free_status(cfg: &Config) -> Result<Value, ApiError> {
    let req = http().get(&format!("{}/free", cfg.base_url)).config().timeout_global(Some(Duration::from_secs(20))).build();
    let res = auth(req, cfg)?.call().map_err(transport)?;
    match res.status().as_u16() {
        200 => res.into_body().read_json().map_err(transport),
        _ => Err(error_from(res)),
    }
}

/// What OpenRouter says about one of the user's keys: `GET /key`, its credit limit and spending.
pub fn openrouter_key(key: &str) -> Result<Value, ApiError> {
    let res = http()
        .get(&format!("{}/key", crate::config::OPENROUTER_URL))
        .header("Authorization", &format!("Bearer {key}"))
        .config()
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .call()
        .map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    res.into_body().read_json().map_err(transport)
}

/// The models the key can use, and the username it belongs to when the server says.
pub fn list_models(cfg: &Config) -> Result<(Vec<ModelInfo>, Option<String>), ApiError> {
    let res = auth(http().get(&format!("{}/models", cfg.base_url)), cfg)?.call().map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let user = header(&res, "x-scoutcode-user").filter(|u| !u.is_empty());
    let body: Value = res.into_body().read_json().map_err(transport)?;
    if let Some(Value::Object(levels)) = body.get("intelligence") {
        set_intelligence(levels.iter().filter_map(|(k, v)| Some((k.clone(), v.as_u64().filter(|n| (1..=3).contains(n))? as u8))).collect());
    }
    // Missing on a server from before Home models: the saved list stays.
    if let Some(list) = body.get("home").and_then(|v| serde_json::from_value::<Vec<HomeModel>>(v.clone()).ok()) {
        set_home_models(list);
    }
    // Missing on a server from before uncensored models; none are marked then either.
    if let Some(t) = body.get("uncensored_terms") {
        set_uncensored_terms(t);
    }
    let models = body
        .get("data")
        .and_then(Value::as_array)
        // The server's "auto" router is not offered in the picker.
        .map(|a| a.iter().filter_map(ModelInfo::from_json).filter(|m| m.id != "auto").map(|m| ModelInfo { hosted: true, ..m }).collect())
        .unwrap_or_default();
    if let Some(a) = body.get("data").and_then(Value::as_array) {
        *cold_starts().lock().unwrap() = a.iter().filter(|m| m.get("cold_start").and_then(Value::as_bool) == Some(true)).filter_map(|m| m.get("id").and_then(Value::as_str).map(String::from)).collect();
        // The Zen model admins set each one to try first, if any (zen.rs).
        if crate::relay::is_scoutcode(&cfg.base_url) {
            crate::zen::set_models(
                a.iter()
                    .filter_map(|m| Some((m.get("id")?.as_str()?.to_string(), m.get("opencode_first")?.as_str().filter(|z| !z.is_empty())?.to_string())))
                    .collect(),
            );
        }
    }
    Ok((models, user))
}

/// What using a model marked uncensored needs, from `uncensored_terms` in /v1/models: an account (`signed_in`), and
/// agreeing to these terms (`accepted`), which the window asks for in a popup the first time one is picked.
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UncensoredTerms {
    pub version: String,
    pub text: Vec<String>,
    pub signed_in: bool,
    pub accepted: bool,
}

fn uncensored_cell() -> &'static Mutex<Option<UncensoredTerms>> {
    static CELL: OnceLock<Mutex<Option<UncensoredTerms>>> = OnceLock::new();
    CELL.get_or_init(Default::default)
}

fn set_uncensored_terms(v: &Value) {
    let Some(version) = v.get("version").and_then(Value::as_str) else { return };
    let text = v.get("text").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
    let flag = |k: &str| v.get(k).and_then(Value::as_bool) == Some(true);
    *uncensored_cell().lock().unwrap() = Some(UncensoredTerms { version: version.to_string(), text, signed_in: flag("signed_in"), accepted: flag("accepted") });
}

/// The uncensored model terms as the server last gave them. None before the model list has loaded.
pub fn uncensored_terms() -> Option<UncensoredTerms> {
    uncensored_cell().lock().unwrap().clone()
}

/// The account agrees to `version` of the uncensored model terms: `POST /v1/uncensored`. The server refuses a version
/// that isn't its current one, so nobody agrees to wording they weren't shown.
pub fn accept_uncensored(cfg: &Config, version: &str) -> Result<(), ApiError> {
    let req = http().post(&format!("{}/uncensored", cfg.base_url)).config().timeout_global(Some(Duration::from_secs(20))).build();
    let res = auth(req, cfg)?.send_json(serde_json::json!({ "version": version })).map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    set_uncensored_terms(&body);
    Ok(())
}

/// ScoutCode's models that run on its own Modal GPUs (`cold_start` in /v1/models): they can take minutes to start.
fn cold_starts() -> &'static Mutex<std::collections::HashSet<String>> {
    static SET: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    SET.get_or_init(Default::default)
}

/// The status line while a Modal model starts. The composer draws a bar for it, reading the percentage back.
pub fn modal_status_line(name: &str, label: &str, progress: u64, eta_ms: Option<u64>) -> String {
    let eta = eta_ms.map(|ms| ms / 1000).map(|s| if s >= 90 { format!(" · about {} min left", (s + 30) / 60) } else { format!(" · about {s}s left") }).unwrap_or_default();
    format!("Starting {name} on Modal… {progress}% · {label}{eta}")
}

/// Before sending to a ScoutCode model on Modal, start it if it's offline and wait, reporting progress through `status`,
/// so the wait shows as a bar rather than a request that seems stuck. Anything unexpected (an older server, a model that
/// isn't on Modal after all, a failed start) returns Ok: the chat request then gets the server's own answer or fallback.
pub fn modal_wait(cfg: &Config, model: &str, cancel: &Arc<AtomicBool>, status: &mut dyn FnMut(String)) -> Result<(), ApiError> {
    if !cold_starts().lock().unwrap().contains(model) {
        return Ok(());
    }
    let query: String = model.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
    let read = |res: Result<ureq::http::Response<ureq::Body>, ApiError>| -> Option<Value> {
        let res = res.ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.into_body().read_json::<Value>().ok()
    };
    let start = auth(http().post(&format!("{}/modal/start", cfg.base_url)), cfg)
        .and_then(|r| r.config().timeout_global(Some(Duration::from_secs(60))).build().send_json(serde_json::json!({ "model": model })).map_err(transport));
    let Some(mut s) = read(start) else { return Ok(()) };
    let deadline = std::time::Instant::now() + Duration::from_secs(20 * 60);
    loop {
        let state = s.get("state").and_then(Value::as_str).unwrap_or("");
        if state != "starting" {
            return Ok(());
        }
        let name = s.get("name").and_then(Value::as_str).unwrap_or(model);
        let label = s.get("label").and_then(Value::as_str).unwrap_or("Starting");
        let progress = s.get("progress").and_then(Value::as_u64).unwrap_or(0).min(100);
        status(modal_status_line(name, label, progress, s.get("eta_ms").and_then(Value::as_u64)));
        let until = std::time::Instant::now() + Duration::from_secs(2);
        while std::time::Instant::now() < until {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(ApiError::aborted());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if std::time::Instant::now() > deadline {
            return Ok(());
        }
        let poll = auth(http().get(&format!("{}/modal/status?model={query}", cfg.base_url)), cfg).and_then(|r| r.call().map_err(transport));
        match read(poll) {
            Some(next) => s = next,
            // A blip reading the status: keep the last one and try again.
            None => continue,
        }
    }
}

fn usage_from(u: &Value) -> Usage {
    let n = |p: &str| u.pointer(p).and_then(Value::as_f64).unwrap_or(0.0) as u64;
    Usage {
        prompt: n("/prompt_tokens"),
        completion: n("/completion_tokens"),
        // DeepSeek calls it prompt_cache_hit_tokens.
        cached: n("/prompt_tokens_details/cached_tokens").max(n("/prompt_cache_hit_tokens")),
    }
}

/// Auto mode's verdict on a shell command, from the server's rules and Jev: why it's held, or None to run it.
pub fn review_command(cfg: &Config, command: &str, cwd: &str, shell: &str) -> Result<Option<String>, ApiError> {
    let res = http()
        .post(&format!("{}/review/command", cfg.base_url))
        .header("Authorization", &format!("Bearer {}", key(cfg)?))
        .config()
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .send_json(json!({ "command": command, "cwd": cwd, "shell": shell }))
        .map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    let body: Value = res.into_body().read_json().map_err(transport)?;
    if body.get("held").and_then(Value::as_bool) == Some(false) {
        return Ok(None);
    }
    Ok(Some(body.get("reason").and_then(Value::as_str).unwrap_or("Flagged as dangerous.").to_string()))
}

/// Asks Jev how capable a model the user's request needs: 1 (Light), 2 (Capable) or 3 (Frontier). None when Jev can't be
/// reached, so the Agent Router falls back to its list order.
pub fn classify_with_jev(cfg: &Config, prompt: &str) -> Option<u8> {
    if cfg.api_key.is_none() && !cfg.is_guest() {
        return None;
    }
    let scout = cfg.for_provider("scoutcode");
    let state: String = prompt.chars().take(4000).collect();
    if state.trim().is_empty() {
        return None;
    }
    let body = json!({
        "model": "jev-latest",
        "state": format!("Latest user coding request:\n{state}"),
        "questions": {
            "intelligence": {
                "type": "choice",
                "instructions": "How capable a model does answering this coding request well need?",
                "criteria": {
                    "light": "A fast, light model (tier 1) is enough: greetings, simple questions, small single-step edits, formatting, or reading/searching files",
                    "capable": "A capable everyday model (tier 2) handles it: standard feature work, multi-step edits, debugging, tests, explanations, and plans",
                    "frontier": "A frontier model (tier 3) is needed: complex architecture, subtle concurrency or security bugs, hard reasoning, or large multi-file refactors"
                }
            }
        }
    });
    let req = http()
        .post(&format!("{}/jev/systemone", scout.base_url))
        .config()
        .timeout_global(Some(Duration::from_secs(6)))
        .build();
    let res = auth(req, &scout).ok()?.send_json(body).ok()?;
    if !res.status().is_success() {
        return None;
    }
    let data: Value = res.into_body().read_json().ok()?;
    match data.pointer("/answers/intelligence/choice").and_then(Value::as_str)? {
        "light" | "1" => Some(1),
        "capable" | "2" => Some(2),
        "frontier" | "3" => Some(3),
        _ => None,
    }
}

/// Web search (Exa, through the server): the results' titles, URLs, dates and best-matching sentences, without the
/// pages themselves, which web_fetch reads on this computer. `body` is the request as /search takes it.
pub fn search(cfg: &Config, body: &Value) -> Result<Value, ApiError> {
    let req = http().post(&format!("{}/search", cfg.base_url)).config().timeout_global(Some(Duration::from_secs(60))).build();
    let res = auth(req, cfg)?.send_json(body).map_err(transport)?;
    if !res.status().is_success() {
        return Err(error_from(res));
    }
    res.into_body().read_json().map_err(transport)
}

pub struct ChatRequest<'a> {
    pub model: &'a str,
    pub messages: &'a [Message],
    pub tools: Option<&'a [Value]>,
    pub tool_choice_none: bool,
    pub temperature: Option<f64>,
    pub effort: Option<&'a str>,
    /// Whether the model may make several tool calls in one reply. None leaves it to the provider.
    pub parallel_tool_calls: Option<bool>,
}

fn canonical_call(mut c: ToolCall) -> ToolCall {
    let raw = if c.function.arguments.is_empty() { "{}" } else { &c.function.arguments };
    if let Ok(val) = serde_json::from_str::<Value>(raw) {
        let (name, args) = crate::tools::canonical(&c.function.name, val.clone());
        if name != c.function.name || args != val {
            c.function.name = name;
            c.function.arguments = args.to_string();
        } else if c.function.arguments.is_empty() {
            c.function.arguments = "{}".into();
        }
    }
    c
}

/// Agnes AI takes neither `parallel_tool_calls` nor `reasoning_effort` (Gentra strips both). Its Flash models think only
/// when asked, through `chat_template_kwargs`; the Pro models always reason.
fn agnes_body(body: &mut Value, model: &str, effort: Option<&str>) {
    if let Some(b) = body.as_object_mut() {
        b.remove("parallel_tool_calls");
    }
    if let Some(e) = effort.filter(|_| model.to_lowercase().contains("flash")) {
        body["chat_template_kwargs"] = json!({ "enable_thinking": e != "none" });
    }
}

/// Streams one chat completion, collecting text, reasoning and tool calls as they arrive. Checks `cancel` between chunks.
pub fn stream_chat(cfg: &Config, req: ChatRequest, on: &mut dyn FnMut(Delta), cancel: &Arc<AtomicBool>) -> Result<StreamResult, ApiError> {
    let api_messages: Vec<Value> = req.messages.iter().map(|m| match m {
        // The reasoning is kept in the chat to show again, never sent back: some providers refuse it in a request.
        Message::Assistant { content, tool_calls, .. } => {
            let mut obj = json!({ "role": "assistant" });
            if let Some(c) = content { obj["content"] = json!(c); }
            if let Some(t) = tool_calls { obj["tool_calls"] = json!(t); }
            obj
        }
        _ => serde_json::to_value(m).unwrap_or_default(),
    }).collect();
    let mut body = json!({
        "model": req.model,
        "messages": api_messages,
        "stream": true,
        "stream_options": { "include_usage": true },
    });
    if let Some(t) = req.tools.filter(|t| !t.is_empty()) {
        body["tools"] = Value::Array(t.to_vec());
        body["tool_choice"] = json!(if req.tool_choice_none { "none" } else { "auto" });
        if let Some(p) = req.parallel_tool_calls {
            body["parallel_tool_calls"] = json!(p);
        }
    }
    if let Some(t) = req.temperature {
        body["temperature"] = json!(t);
    }
    // DeepSeek's models think by default, and the thinking counts against a small default output budget, so long
    // replies and big tool calls were cut off ("hit the output limit"). Its API allows far more than this.
    if cfg.base_url.contains("api.deepseek.com") {
        body["max_tokens"] = json!(65_536);
    }
    if crate::config::is_anthropic(&cfg.base_url) {
        body["max_tokens"] = json!(anthropic_max_tokens(&req.model));
    }
    // Gentra leaves `stream_options` out for Cloudflare Workers AI, so Scout does too.
    if cfg.base_url.starts_with("https://api.cloudflare.com/") {
        if let Some(b) = body.as_object_mut() {
            b.remove("stream_options");
        }
    }
    // Cohere takes only "none" and "high", and refuses it on models that don't reason, so it's left to the model there.
    if cfg.base_url == crate::config::AGNES_URL {
        agnes_body(&mut body, req.model, req.effort);
    } else if let Some(e) = req.effort.filter(|_| cfg.base_url != crate::config::COHERE_URL) {
        body["reasoning_effort"] = json!(e);
    }
    // Waiting for the headers can take a long while for a reasoning model, so a stop doesn't wait for them.
    let payload = serde_json::to_vec(&body).unwrap_or_default();
    let send = |base: &str, payload: Vec<u8>| -> Result<Result<ureq::http::Response<ureq::Body>, ureq::Error>, ApiError> {
        let mut request = auth(http().post(&format!("{base}/chat/completions")), cfg)?.header("Content-Type", "application/json");
        // The site turns away desktop chats without this: they're from apps that predate the relay (src/lib/desktop-update.ts).
        if crate::relay::is_scoutcode(base) {
            request = request.header("x-scout-desktop-version", env!("CARGO_PKG_VERSION"));
        }
        abortable_for(cancel, Some(HEADERS_TIMEOUT), move || request.send(payload))
    };
    // A ScoutCode model admins set to "OpenCode first" goes from this PC to OpenCode Zen first (zen.rs). Nothing of
    // ScoutCode's goes with it: no key, no desktop header.
    let mut from_zen = None;
    if let Some((zen, url)) = crate::relay::is_scoutcode(&cfg.base_url).then(|| crate::zen::model_for(req.model).zip(crate::zen::base())).flatten() {
        let zen_payload = serde_json::to_vec(&crate::zen::body_for(&body, &zen)).unwrap_or_default();
        let request = http()
            .post(&format!("{url}/chat/completions"))
            .header("Authorization", &format!("Bearer {}", crate::zen::PUBLIC_KEY))
            .header("Content-Type", "application/json");
        match abortable_for(cancel, Some(crate::zen::HEADERS_TIMEOUT), move || request.send(zen_payload)) {
            Err(e) if e.aborted => return Err(e),
            Ok(Ok(res)) if res.status().is_success() => from_zen = Some(res),
            Ok(Ok(res)) => crate::zen::mark_down(&zen, res.status().as_u16()),
            _ => crate::zen::mark_down(&zen, 0),
        }
    }
    // ScoutCode's chats stream through a relay on Epsilon first, and go to the site itself when no relay takes them.
    let res = match from_zen {
        Some(res) => res,
        None => {
            let res = match crate::relay::pick(&cfg.base_url) {
                Some(r) => match send(r, payload.clone())? {
                    Ok(res) if !crate::relay::refused(&res) => res,
                    _ => {
                        crate::relay::mark_down(r);
                        send(&cfg.base_url, payload)?.map_err(transport)?
                    }
                },
                None => send(&cfg.base_url, payload)?.map_err(transport)?,
            };
            observe_quota(cfg, &res);
            res
        }
    };
    if !res.status().is_success() {
        let mut e = error_from(res);
        if is_kilo(cfg) {
            e.message = e.message.replace("check your sign-in or API key", "paid Kilo models need a key: add one in Settings > Providers");
        }
        return Err(e);
    }
    let num = |h: &str| header(&res, h).and_then(|v| v.parse::<f64>().ok());
    let meta = Meta { cost: num("x-scoutcode-cost"), balance: num("x-scoutcode-balance") };
    let event_stream = header(&res, "content-type").is_some_and(|t| t.contains("event-stream"));
    let mut out = StreamResult { meta, ..Default::default() };
    let can_recover = !req.tool_choice_none && req.tools.is_some_and(|t| !t.is_empty());

    // Some upstreams ignore stream: true; accept a plain JSON answer as well.
    if !event_stream {
        let data: Value = res.into_body().read_json().map_err(transport)?;
        let msg = data.pointer("/choices/0/message").cloned().unwrap_or(Value::Null);
        out.content = msg.get("content").and_then(Value::as_str).unwrap_or_default().to_string();
        out.reasoning = msg.get("reasoning_content").or_else(|| msg.get("reasoning")).and_then(Value::as_str).unwrap_or_default().to_string();
        out.tool_calls = msg
            .get("tool_calls")
            .and_then(|t| serde_json::from_value::<Vec<ToolCall>>(t.clone()).ok())
            .unwrap_or_default()
            .into_iter()
            .map(canonical_call)
            .collect();
        out.finish_reason = data.pointer("/choices/0/finish_reason").and_then(Value::as_str).map(String::from);
        out.usage = data.get("usage").map(usage_from);
        out.timings = data.get("timings").filter(|t| t.is_object()).cloned();
        if out.tool_calls.is_empty() && can_recover {
            if let Some((rest, recovered)) = crate::tools::recover_calls(&out.content, &out.reasoning, req.tools.unwrap_or_default()) {
                out.content = rest;
                out.tool_calls = recovered
                    .into_iter()
                    .enumerate()
                    .map(|(i, (name, args))| ToolCall {
                        id: format!("call_{i}"),
                        kind: "function".into(),
                        extra_content: None,
                        function: FunctionCall { name, arguments: args.to_string() },
                    })
                    .collect();
            }
        }
        if !out.reasoning.is_empty() {
            on(Delta::Reasoning(&out.reasoning));
        }
        if !out.content.is_empty() {
            on(Delta::Text(&out.content));
        }
        return Ok(out);
    }

    struct Partial {
        id: String,
        name: String,
        args: String,
        extra: Option<Value>,
    }
    let mut calls: Vec<Option<Partial>> = Vec::new();
    let mut held_text = can_recover;
    // The lines are read on their own thread, so a stop doesn't wait for the next one to arrive. The thread ends with
    // the stream, or on its next line once this side has let go.
    let (lines_tx, lines_rx) = mpsc::channel::<std::io::Result<Option<String>>>();
    let body = res.into_body().into_reader();
    std::thread::Builder::new()
        .name("scout-stream".into())
        .spawn(move || {
            let mut reader = BufReader::with_capacity(16 * 1024, body);
            loop {
                let mut line = String::new();
                let done = match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = lines_tx.send(Ok(None));
                        true
                    }
                    Ok(_) => lines_tx.send(Ok(Some(line))).is_err(),
                    Err(e) => {
                        let _ = lines_tx.send(Err(e));
                        true
                    }
                };
                if done {
                    break;
                }
            }
        })
        .map_err(|e| ApiError::new(e.to_string(), 0))?;
    let mut last_line = std::time::Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(ApiError::aborted());
        }
        let line = match lines_rx.recv_timeout(STOP_POLL) {
            Ok(Ok(Some(line))) => {
                last_line = std::time::Instant::now();
                line
            }
            Ok(Ok(None)) => break,
            Ok(Err(e)) => {
                if cancel.load(Ordering::Relaxed) {
                    return Err(ApiError::aborted());
                }
                return Err(ApiError::new(e.to_string(), 0));
            }
            Err(RecvTimeoutError::Timeout) => {
                // A stream gone silent would keep the turn "working" with nothing happening. Status 0 is retried.
                if last_line.elapsed() >= STREAM_IDLE_TIMEOUT {
                    return Err(ApiError::new(format!("The model stopped sending anything for {} minutes.", STREAM_IDLE_TIMEOUT.as_secs() / 60), 0));
                }
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        };
        // "[DONE]" doesn't parse, so it is skipped; ScoutCode's cost chunk comes after it, so read on to the end.
        let Some(data) = line.trim().strip_prefix("data:").map(str::trim) else { continue };
        let Ok(chunk) = serde_json::from_str::<Value>(data) else { continue };
        if let Some(err) = chunk.get("error") {
            // The code can be a name, like Kilo's PAID_MODEL_AUTH_REQUIRED, rather than a status.
            let code = err.get("code").and_then(|c| c.as_u64().or_else(|| c.as_str()?.parse().ok())).unwrap_or(500) as u16;
            return Err(ApiError::new(err.get("message").and_then(Value::as_str).unwrap_or("Stream error"), code));
        }
        if let Some(u) = chunk.get("usage").filter(|u| u.is_object()) {
            out.usage = Some(usage_from(u));
        }
        if let Some(t) = chunk.get("timings").filter(|t| t.is_object()) {
            out.timings = Some(t.clone());
        }
        // What a token-priced answer cost, from ScoutCode, once the answer is done.
        if let Some(sc) = chunk.get("scoutcode") {
            let num = |k: &str| sc.get(k).and_then(Value::as_str).and_then(|v| v.parse::<f64>().ok());
            out.meta.cost = num("cost").or(out.meta.cost);
            out.meta.balance = num("balance").or(out.meta.balance);
        }
        let Some(choice) = chunk.pointer("/choices/0") else { continue };
        if let Some(d) = choice.get("delta") {
            if let Some(r) = d.get("reasoning_content").or_else(|| d.get("reasoning")).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                out.reasoning.push_str(r);
                on(Delta::Reasoning(r));
            }
            if let Some(t) = d.get("content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                out.content.push_str(t);
                if held_text {
                    if !crate::tools::might_be_tool_call(&out.content) {
                        held_text = false;
                        on(Delta::Text(&out.content));
                    }
                } else {
                    on(Delta::Text(t));
                }
            }
            for tc in d.get("tool_calls").and_then(Value::as_array).into_iter().flatten() {
                let i = tc.get("index").and_then(Value::as_u64).map(|i| i as usize).unwrap_or(calls.len());
                if calls.len() <= i {
                    calls.resize_with(i + 1, || None);
                }
                let c = calls[i].get_or_insert_with(|| Partial { id: format!("call_{i}"), name: String::new(), args: String::new(), extra: None });
                if let Some(id) = tc.get("id").and_then(Value::as_str) {
                    c.id = id.to_string();
                }
                if let Some(e) = tc.get("extra_content") {
                    c.extra = Some(e.clone());
                }
                if let Some(n) = tc.pointer("/function/name").and_then(Value::as_str) {
                    c.name.push_str(n);
                }
                if let Some(a) = tc.pointer("/function/arguments").and_then(Value::as_str) {
                    c.args.push_str(a);
                }
                if !c.name.is_empty() {
                    on(Delta::Tool { id: &c.id, name: &c.name, args: &c.args });
                }
            }
        }
        if let Some(f) = choice.get("finish_reason").and_then(Value::as_str) {
            out.finish_reason = Some(f.to_string());
        }
    }
    out.tool_calls = calls
        .into_iter()
        .flatten()
        .filter(|c| !c.name.is_empty())
        .map(|c| {
            canonical_call(ToolCall {
                id: c.id,
                kind: "function".into(),
                extra_content: c.extra,
                function: FunctionCall { name: c.name, arguments: if c.args.is_empty() { "{}".into() } else { c.args } },
            })
        })
        .collect();
    if out.tool_calls.is_empty() && can_recover {
        if let Some((rest, recovered)) = crate::tools::recover_calls(&out.content, &out.reasoning, req.tools.unwrap_or_default()) {
            out.content = rest;
            out.tool_calls = recovered
                .into_iter()
                .enumerate()
                .map(|(i, (name, args))| ToolCall {
                    id: format!("call_{i}"),
                    kind: "function".into(),
                    extra_content: None,
                    function: FunctionCall { name, arguments: args.to_string() },
                })
                .collect();
        }
    }
    if held_text && !out.content.is_empty() {
        on(Delta::Text(&out.content));
    }
    Ok(out)
}
