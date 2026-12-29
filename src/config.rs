use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{OnceLock, RwLock};

/// The permission modes, from the most caution to the most freedom. "default" (ask before every edit) was dropped: a
/// saved "default" now opens as Code ("acceptEdits").
pub const MODES: [&str; 4] = ["plan", "acceptEdits", "auto", "yolo"];
/// The mode a new install, or a config holding a mode that's gone, starts in.
pub const DEFAULT_MODE: &str = "acceptEdits";
pub const OPENROUTER_URL: &str = "https://openrouter.ai/api/v1";
pub const NVIDIA_URL: &str = "https://integrate.api.nvidia.com/v1";
pub const HERMES_URL: &str = "https://inference-api.nousresearch.com/v1";
pub const KILO_URL: &str = "https://ai-gateway.kilo.ai/api/v1";
pub const KILO_DEFAULT_MODEL: &str = "kilo-auto/free";
pub const KILO_WARNING: &str = "Kilo's free models may log your prompts and train on them, so don't send them anything private. They allow 200 requests an hour per network, and every tool call is a request.";

/// A smaller provider, listed together under Additional Providers in the model menu. All of them speak OpenAI's API.
pub struct AdditionalProvider {
    /// What `Config::provider` says when a model runs here.
    pub id: &'static str,
    pub name: &'static str,
    pub url: &'static str,
    /// Without a key it can't be used at all. Otherwise a key is only for higher limits.
    pub needs_key: bool,
    pub note: &'static str,
    pub key_url: &'static str,
    pub key_link: &'static str,
    pub key_hint: &'static str,
    /// What it needs besides the key, as that field's hint: the account the key belongs to, which stands for
    /// "{account}" in `url`. Empty for a provider that needs only a key.
    pub account_hint: &'static str,
    /// What a key adds, for a provider that works without one. Shown once, until the user closes it. Empty for the rest.
    pub key_note: &'static str,
    /// What to start on when there's nothing else to run on, if it's still listed.
    pub default_model: &'static str,
    /// The API it speaks.
    pub kind: ApiKind,
    /// The user added it themselves (see `CustomProvider`).
    pub custom: bool,
}

/// The API a provider speaks. Anthropic's goes through its OpenAI-compatible endpoint (`/v1/chat/completions`), with
/// Anthropic's own headers as well, and its model list is Anthropic's own.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ApiKind {
    #[default]
    Openai,
    Anthropic,
}

/// A provider the user added themselves: any server that speaks OpenAI's or Anthropic's API. Its key, if it has one,
/// is kept with the other linked providers' (`Config::additional`), so it's a secret; this part isn't.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct CustomProvider {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub kind: ApiKind,
    pub url: String,
    /// A data: URL, from the site's favicon or a picture the user chose. None shows the name's first letter.
    #[serde(default)]
    pub icon: Option<String>,
}

/// The custom providers, as `AdditionalProvider`s so the rest of the app treats them like the built-in ones. Each one
/// lives for the rest of the run: a model listed on it may still name it after it's changed or removed.
fn custom_registry() -> &'static RwLock<Vec<&'static AdditionalProvider>> {
    static R: OnceLock<RwLock<Vec<&'static AdditionalProvider>>> = OnceLock::new();
    R.get_or_init(|| RwLock::new(vec![]))
}

/// Makes these the custom providers. One that hasn't changed keeps its entry, so nothing new is made for it.
pub fn set_custom(list: &[CustomProvider]) {
    let leak = |s: &str| -> &'static str { Box::leak(s.to_string().into_boxed_str()) };
    let mut r = custom_registry().write().unwrap();
    let next = list
        .iter()
        .map(|c| {
            let url = c.url.trim().trim_end_matches('/');
            r.iter().copied().find(|a| a.id == c.id && a.name == c.name && a.url == url && a.kind == c.kind).unwrap_or_else(|| {
                &*Box::leak(Box::new(AdditionalProvider {
                    id: leak(&c.id),
                    name: leak(&c.name),
                    url: leak(url),
                    // Without a key, no key is sent: a server on this PC or the network may not take one.
                    needs_key: false,
                    note: "",
                    key_url: "",
                    key_link: "",
                    key_hint: "",
                    account_hint: "",
                    key_note: "",
                    default_model: "",
                    kind: c.kind,
                    custom: true,
                }))
            })
        })
        .collect();
    *r = next;
}

/// Every additional provider, the built-in ones first, then the user's own.
pub fn all_additional() -> Vec<&'static AdditionalProvider> {
    ADDITIONAL.iter().chain(custom_registry().read().unwrap().iter().copied()).collect()
}

/// Whether requests to `base_url` go to a provider that speaks Anthropic's API.
pub fn is_anthropic(base_url: &str) -> bool {
    all_additional().iter().any(|a| a.kind == ApiKind::Anthropic && a.url == base_url)
}

/// A new custom provider's id. It's part of each model's key ("<id>/<model>"), so it has no slash.
pub fn new_custom_id() -> String {
    let mut b = [0u8; 4];
    let _ = getrandom::fill(&mut b);
    format!("custom-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

pub static ADDITIONAL: [AdditionalProvider; 12] = [
    AdditionalProvider {
        id: "ovh",
        name: "OVH Cloud",
        url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
        needs_key: false,
        note: "Free, with no account or key. It allows 2 requests a minute per model, and every tool call is a request, so Scout often pauses to wait for the limit.",
        key_url: "https://www.ovhcloud.com/en/public-cloud/ai-endpoints/",
        key_link: "Get a key from OVH Cloud",
        key_hint: "OVH AI Endpoints key",
        account_hint: "",
        key_note: "OVH Cloud works with no login. If you log in to OVH Cloud and add an AI Endpoints key in Settings > Providers, it allows 400 requests a minute per model instead of 2. The key needs a Public Cloud project with a payment method, and OVH bills what it uses.",
        default_model: "Qwen3.8-27B",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "google",
        name: "Google AI Studio",
        url: "https://generativelanguage.googleapis.com/v1beta/openai",
        needs_key: true,
        note: "Gemini models, with your own key. Saved on this PC. On Google's free tier, your prompts may be used to improve its products.",
        key_url: "https://aistudio.google.com/apikey",
        key_link: "Make a key in Google AI Studio",
        key_hint: "AIza…",
        account_hint: "",
        key_note: "",
        default_model: "gemini-flash-latest",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "deepseek",
        name: "DeepSeek API",
        url: "https://api.deepseek.com/v1",
        needs_key: true,
        note: "DeepSeek's official API, with your own key and credit. Saved on this PC.",
        key_url: "https://platform.deepseek.com/api_keys",
        key_link: "Make a key on DeepSeek's platform",
        key_hint: "sk-…",
        account_hint: "",
        key_note: "",
        default_model: "deepseek-chat",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "cohere",
        name: "Cohere",
        url: COHERE_URL,
        needs_key: true,
        note: "Cohere's Command models, with your own key. A free trial key works, with lower rate limits and a monthly cap, and isn't for production use. Saved on this PC.",
        key_url: "https://dashboard.cohere.com/api-keys",
        key_link: "Make a key in Cohere's dashboard",
        key_hint: "Cohere API key",
        account_hint: "",
        key_note: "",
        default_model: "command-a-03-2025",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "experiential",
        name: "Experiential Labs",
        url: EXPERIENTIAL_URL,
        needs_key: true,
        note: "One gateway for Claude, GPT, Gemini, GLM, DeepSeek, Kimi and more, with your own key. Models are billed from your Experiential credit at list price, except those in a free promotion, which are listed with \":free\" and stop at the allowance instead of billing. GPT-6 Luna is free up to a daily limit once your account has a saved card. Saved on this PC.",
        key_url: "https://platform.experientiallabs.ai/settings/api-keys",
        key_link: "Make a key on Experiential Labs",
        key_hint: "xpl_…",
        account_hint: "",
        key_note: "",
        default_model: "gpt-6-luna",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "cloudflare",
        name: "Cloudflare Workers AI",
        url: CLOUDFLARE_URL,
        needs_key: true,
        note: "Open models on Cloudflare's network, with your own API token and account ID. Every account gets 10,000 Neurons a day for free. Past that, requests fail unless the account is on the Workers Paid plan, which bills them, and a few models only run on a paid plan. Saved on this PC.",
        key_url: "https://dash.cloudflare.com/?to=/:account/ai/workers-ai",
        key_link: "Get a token and your account ID in Cloudflare's dashboard (Workers AI > Use REST API)",
        key_hint: "Workers AI API token",
        account_hint: "Account ID (32 letters and digits)",
        key_note: "",
        default_model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "zai",
        name: "Z.ai API",
        url: ZAI_URL,
        needs_key: true,
        note: "Z.ai's GLM models, with your own key. A few Flash models are free, such as GLM-4.7-Flash, and the rest are billed from your Z.ai balance. The GLM Coding Plan isn't used here: it has its own endpoint. Saved on this PC.",
        key_url: "https://z.ai/manage-apikey/apikey-list",
        key_link: "Make a key on Z.ai",
        key_hint: "Z.ai API key",
        account_hint: "",
        key_note: "",
        default_model: "glm-4.7-flash",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "agnes",
        name: "Agnes AI",
        url: AGNES_URL,
        needs_key: true,
        note: "Agnes AI's models, with your own key. The Flash models are free on the default plan, with a limit on requests a minute, and the Pro models are billed from your Agnes AI balance. Saved on this PC.",
        key_url: "https://www.agnes-ai.com",
        key_link: "Get a key from Agnes AI",
        key_hint: "Agnes AI API key",
        account_hint: "",
        key_note: "",
        default_model: "agnes-3.0-flash",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "vercel",
        name: "Vercel AI Gateway",
        url: VERCEL_URL,
        needs_key: true,
        note: "One gateway for Claude, GPT, Gemini, Grok, DeepSeek, Qwen and more, with your own key. Models are billed at list price from your AI Gateway Credits; every Vercel team gets a monthly free allowance for some models, at lower rate limits. Saved on this PC.",
        key_url: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys",
        key_link: "Make a key in Vercel's AI Gateway",
        key_hint: "AI Gateway API key",
        account_hint: "",
        key_note: "",
        default_model: "anthropic/claude-sonnet-5.5",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "commandcode",
        name: "Command Code",
        url: crate::commandcode::URL,
        needs_key: true,
        note: "Command Code's Provider API, with your own API key (the same key its CLI uses). The GOAT plan ($10 a month) and higher plans pay for requests from the plan's allowance; on the Go plan or without a plan, they're paid from your credits. Claude models aren't listed: Command Code serves them only on Anthropic's API. Saved on this PC.",
        key_url: "https://commandcode.ai/settings/keys",
        key_link: "Make a key in Command Code's settings",
        key_hint: "Command Code API key",
        account_hint: "",
        key_note: "",
        default_model: "deepseek/deepseek-v4.1-flash",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "groq",
        name: "Groq",
        url: GROQ_URL,
        needs_key: true,
        note: "Open models at very high speed on Groq's own chips, with your own key. The free plan has limits on requests and tokens per minute and per day for each model; the Developer plan bills per token. Saved on this PC.",
        key_url: "https://console.groq.com/keys",
        key_link: "Make a key in Groq's console",
        key_hint: "gsk_…",
        account_hint: "",
        key_note: "",
        default_model: "openai/gpt-oss-120b",
        kind: ApiKind::Openai,
        custom: false,
    },
    AdditionalProvider {
        id: "inferenceport",
        name: "InferencePort AI",
        url: INFERENCEPORT_URL,
        needs_key: true,
        note: "One gateway for Claude, GPT, Gemini, Grok, DeepSeek, Qwen, GLM and more, and InferencePort's own Lightning router, with your own key. Every model is billed per token from your prepaid InferencePort credits; none are free. Saved on this PC.",
        key_url: "https://console.inferenceport.ai",
        key_link: "Make a key in InferencePort's console",
        key_hint: "ipa_live_…",
        account_hint: "",
        key_note: "",
        default_model: "deepseek-v4.1-flash",
        kind: ApiKind::Openai,
        custom: false,
    },
];

/// Groq's OpenAI-compatible API. Its model list needs the key, and has ids and context sizes but no prices.
pub const GROQ_URL: &str = "https://api.groq.com/openai/v1";

/// InferencePort AI's OpenAI-compatible API. Its model list is public, so `/me` is what checks a key.
pub const INFERENCEPORT_URL: &str = "https://api.inferenceport.ai/v1";

/// Vercel AI Gateway's OpenAI-compatible API. Its model list is public, so `/credits` is what checks a key.
pub const VERCEL_URL: &str = "https://ai-gateway.vercel.sh/v1";

/// Cloudflare Workers AI's OpenAI-compatible API, which names the account in its address. Its model list is the
/// account's catalog, beside it at `.../ai/models/search`.
pub const CLOUDFLARE_URL: &str = "https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1";

/// Z.ai's general API. The GLM Coding Plan has another (`/api/coding/paas/v4`), which Scout doesn't use.
pub const ZAI_URL: &str = "https://api.z.ai/api/paas/v4";

/// Agnes AI's OpenAI-compatible API. Its model list needs the key and has only ids.
pub const AGNES_URL: &str = "https://apihub.agnes-ai.com/v1";

/// The account to save with a provider's key: None for a provider that needs only a key. Cloudflare's goes into the
/// address of every request, so it's only ever its 32 hex digits.
pub fn account_for(a: &AdditionalProvider, account: Option<&str>) -> Result<Option<String>, String> {
    if a.account_hint.is_empty() {
        return Ok(None);
    }
    let id = account.unwrap_or_default().trim().to_lowercase();
    if id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(Some(id))
    } else {
        Err(format!("That isn't an account ID for {}. It's 32 letters and digits, such as 023e105f4ecef8ad9ca31a8372d0c353.", a.name))
    }
}

/// Experiential Labs' OpenAI-compatible API. Its `/v1/models` has only ids, so names, prices and capabilities come from
/// its public catalog at `EXPERIENTIAL_CATALOG_URL`.
pub const EXPERIENTIAL_URL: &str = "https://api.experientiallabs.ai/v1";
pub const EXPERIENTIAL_CATALOG_URL: &str = "https://api.experientiallabs.ai/api/models";

/// Cohere's OpenAI-compatible API. Its model list comes from Cohere's own API, at `COHERE_MODELS_URL`.
pub const COHERE_URL: &str = "https://api.cohere.ai/compatibility/v1";
pub const COHERE_MODELS_URL: &str = "https://api.cohere.com/v1/models?endpoint=chat&page_size=1000";

pub fn additional_provider(id: &str) -> Option<&'static AdditionalProvider> {
    ADDITIONAL.iter().find(|a| a.id == id).or_else(|| custom_registry().read().unwrap().iter().copied().find(|a| a.id == id))
}

/// An additional provider the user has linked, with their key if it has one.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LinkedProvider {
    pub id: String,
    pub key: Option<String>,
    /// The account the key belongs to, for a provider whose address names it (`AdditionalProvider::account_hint`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// Where Kilo is: KILO_BASE_URL overrides it for testing.
pub fn kilo_url() -> String {
    std::env::var("KILO_BASE_URL").map(|u| u.trim_end_matches('/').to_string()).unwrap_or_else(|_| KILO_URL.to_string())
}

pub fn mode_label(mode: &str) -> &'static str {
    match mode {
        "plan" => "Chat",
        "auto" => "Auto",
        "yolo" => "Accept All",
        _ => "Code",
    }
}

/// A few words on what a mode lets Scout do without asking, shown under its label on one line. It follows `Agent::permit`.
pub fn mode_about(mode: &str) -> &'static str {
    match mode {
        "plan" => "Talks and reads, never changes anything",
        "auto" => "Asks only about risky actions",
        "yolo" => "Never asks",
        _ => "Edits freely, asks before commands",
    }
}

/// ~/.scoutcode/config.json, the file the old CLI used too, so its login and allow list carry over.
#[derive(Clone, Debug)]
pub struct Config {
    pub api_key: Option<String>,
    /// The user has chosen to use ScoutCode's free models without an account. A key wins over this. Only set on the
    /// settings for ScoutCode itself: see `for_provider`.
    pub guest: bool,
    /// The user's own OpenRouter keys, in the order they're tried. For models on OpenRouter.
    pub openrouter_keys: Vec<OpenRouterKey>,
    /// The user's own NVIDIA key, for models on NVIDIA NIM.
    pub nvidia_key: Option<String>,
    /// The user has chosen Kilo Code. Its models are listed either way, since they need no key.
    pub kilo_enabled: bool,
    /// The user's own Kilo key. Only paid models need it.
    pub kilo_key: Option<String>,
    /// The user's own GitHub token for Copilot, from signing in or COPILOT_GITHUB_TOKEN.
    pub copilot_token: Option<String>,
    /// The GitHub account that token belongs to, for Settings.
    pub copilot_user: Option<String>,
    /// Every Copilot sign-in saved on this PC, the one in use (`copilot_token`) among them.
    pub copilot_accounts: Vec<CopilotAccount>,
    /// The user has signed in to Devin here. Its CLI keeps the token; Scout never sees it.
    pub devin_enabled: bool,
    /// The user has signed in to Kiro here. Its CLI keeps the token; Scout never sees it.
    pub kiro_enabled: bool,
    /// The user has signed in to Antigravity here. Google's CLI keeps the login; Scout never sees it.
    pub antigravity_enabled: bool,
    /// The user has signed in to Mistral Vibe here. Its CLI keeps the key; Scout never sees it.
    pub vibe_enabled: bool,
    /// The user has signed in to Tencent CodeBuddy here. Its CLI keeps the login; Scout never sees it.
    pub codebuddy_enabled: bool,
    /// The user has signed in to MiniMax Code here. Its CLI keeps the login; Scout never sees it.
    pub minimax_enabled: bool,
    /// The user has signed in to Muse Code here. Its CLI keeps the login; Scout never sees it.
    pub muse_enabled: bool,
    /// The user has signed in to Codex here. Its CLI keeps the token; Scout never sees it.
    pub codex_enabled: bool,
    /// The user has signed in to Claude Code here. Its CLI keeps the token; Scout never sees it.
    pub claude_enabled: bool,
    /// The user has turned on OpenCode here. Its free models need no account.
    pub opencode_enabled: bool,
    /// The user has never turned OpenCode on or off here, so the app sets it up by itself (Core::auto_opencode).
    pub opencode_unchosen: bool,
    /// The user has signed in to an OpenCode account here. Its CLI keeps the token; Scout never sees it.
    pub opencode_signed_in: bool,
    /// The user has signed in to Grok here. Its CLI keeps the token; Scout never sees it.
    pub grok_signed_in: bool,
    /// The user's own xAI key, for Grok Build without a sign-in.
    pub grok_key: Option<String>,
    /// The user has signed in to Nous Portal here. The tokens are in their own file: see `hermes.rs`.
    pub hermes_signed_in: bool,
    /// The user's own Nous Portal key, used when not signed in.
    pub hermes_key: Option<String>,
    /// The additional providers the user has linked, in the order they linked them.
    pub additional: Vec<LinkedProvider>,
    /// The providers the user added themselves. Each is also in `additional`, with its key.
    pub custom_providers: Vec<CustomProvider>,
    /// Where the chosen model runs: "scoutcode", "openrouter", "nvidia", "kilo", "copilot", "devin", "kiro", "antigravity", "vibe", "codebuddy", "minimax", "muse", "codex", "claude", "opencode", "grok", "hermes" or an additional provider's id. The model is that provider's id for it.
    pub provider: String,
    /// Who the key belongs to, for the sidebar. Saved at sign-in and refreshed from the model list.
    pub username: Option<String>,
    pub base_url: String,
    pub model: String,
    pub mode: String,
    pub effort: String,
    /// Shell command prefixes allowed without asking, per project directory.
    pub allow: HashMap<String, Vec<String>>,
    pub auto_compact_tokens: u64,
    pub prune_tokens: u64,
    pub subagent_model: String,
    pub temperature: Option<f64>,
    /// Desktop app only: models pinned to the top of the picker.
    pub starred_models: Vec<String>,
    /// Desktop app only: named folders that chats are grouped under.
    pub projects: Vec<Project>,
    /// Desktop app only: folders opened as temporary projects, which chats run in without becoming projects.
    pub temp_folders: Vec<String>,
    /// Desktop app only: chats in the order the user dragged them into, by id. Chats not in it stay above these, newest first.
    pub chat_order: Vec<String>,
    /// Desktop app only: how to get the user's attention when a turn ends or needs them while the window is in the
    /// background. None until they choose, which the first run asks.
    pub notify_flash: Option<bool>,
    pub notify_toast: Option<bool>,
    /// Desktop app only: a Windows notification when an agent sends a message while the window is in the background. On
    /// unless they turn it off.
    pub notify_agents: Option<bool>,
    /// Desktop app only: show "Using Scout" on the user's Discord profile. On unless they turn it off.
    pub discord_presence: bool,
    /// Desktop app only: include the open folder's name in that presence. Off until they turn it on.
    pub discord_project: bool,
    /// Desktop app only: download new versions in the background, ready for the next restart.
    pub auto_update: bool,
    /// Desktop app only: the version that last ran here, to tell when the app has been updated.
    pub last_version: Option<String>,
    /// Desktop app only: the user's Agent Routers, each an ordered route across providers with optional Jev
    /// difficulty routing. One is chosen like a model: provider "router", model its id.
    pub agent_routers: Vec<AgentRouter>,
    /// Desktop app only: the order the user gave a Home model's providers, by Home model id: the steps to try, in order.
    /// A model with none uses the order admins set (see `api::HomeModel`).
    pub home_orders: HashMap<String, Vec<ModelRef>>,
    /// Explore: read-only research on a free model, for Scout's sub-agents and as a tool in Claude Code and Codex. Off
    /// until turned on.
    pub explore: crate::explore::Settings,
    /// Desktop app only, experimental: a game to play while Scout works.
    pub games: Games,
    /// Desktop app only, experimental: music player for uploaded MP3s and SoundCloud.
    pub music: Music,
    /// Desktop app only: ScoutMote, so the account's website can drive this Scout. Off until turned on.
    pub scout_mote: bool,
    /// Desktop app only: what ScoutMote calls this computer on the site, kept so it stays the same PC.
    pub scout_mote_id: Option<String>,
    /// Desktop app only: the link that lets web chatbots (claude.ai and others) use Scout here. On unless turned off,
    /// and started again at every launch, so a restart or an update doesn't cut chatbots off.
    pub chatbot_link: bool,
    /// The permission mode the link runs under.
    pub chatbot_link_mode: String,
    /// Desktop app only: send anonymous usage analytics (see analytics.rs). On unless turned off.
    pub usage_analytics: bool,
    /// Desktop app only: models run on this PC with llama.cpp (see local.rs), and what small models are given.
    pub local: Local,
}

/// Local models with llama.cpp: how llama-server runs them, and what they're offered, which suits small models.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Local {
    /// The llama.cpp build to run ("vulkan", "cuda", "cpu"…). None for the first installed, else the best for this PC.
    pub backend: Option<String>,
    /// How many of the model's layers go on the GPU. None lets llama.cpp fit as many as there's memory for.
    pub gpu_layers: Option<u32>,
    /// The context size in tokens. Compaction and pruning stay inside it.
    pub context: u32,
    /// Which tools the model is offered: "none", "essential", "standard" or "full" (see `local::tool_names`).
    pub tools: String,
    /// One tool call per reply: the rest of a reply's calls are dropped.
    pub single_call: bool,
    /// A short system prompt, with the project's files and memory cut down to fit a small context.
    pub short_prompt: bool,
    /// The most tokens a model thinks for before it must answer: 0 for no thinking, -1 for no limit.
    pub reasoning_budget: i32,
    pub models: Vec<LocalModel>,
}

impl Default for Local {
    fn default() -> Self {
        Local { backend: None, gpu_layers: None, context: 8192, tools: "essential".into(), single_call: true, short_prompt: true, reasoning_budget: 1024, models: vec![] }
    }
}

/// A GGUF model on this PC: one Scout downloaded, or a file the user picked.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LocalModel {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub size: u64,
}

/// A model in the picker: its list key and where it runs.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ModelRef {
    pub key: String,
    pub provider: String,
}

fn default_intelligence() -> u8 {
    2
}

/// One step in the Agent Router: where it runs, its model list key, the intelligence tier the user gave it (1..=3),
/// and whether hitting a rate limit (429) waits and retries this step before moving on to the next.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRouteStep {
    pub key: String,
    pub provider: String,
    #[serde(default = "default_intelligence")]
    pub intelligence: u8,
    #[serde(default)]
    pub retry_rate_limit: bool,
}

impl AgentRouteStep {
    pub fn model_ref(&self) -> ModelRef {
        ModelRef { key: self.key.clone(), provider: self.provider.clone() }
    }
}

/// The Agent Router: an ordered list of models across providers tried one by one or picked by Jev for the prompt's difficulty.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRouter {
    /// Stable id, used as the model key when the router is chosen.
    #[serde(default)]
    pub id: String,
    /// The name the user gave it.
    #[serde(default)]
    pub name: String,
    /// Whether Jev rates each prompt's difficulty and starts on the matching intelligence tier.
    #[serde(default)]
    pub use_jev: bool,
    /// The steps in the route.
    #[serde(default)]
    pub steps: Vec<AgentRouteStep>,
    /// The provider last chosen when adding a step, so the next '+' defaults to it.
    #[serde(default)]
    pub last_provider: Option<String>,
    /// The maker icon the user picked (`makers.ts` in the UI), "none" when they took it off, or None to suggest one
    /// from its name and models.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

impl AgentRouter {
    /// The steps in the order a turn should try them: as listed, or starting at the tier Jev picked and falling back
    /// through the other tiers.
    pub fn ordered_steps(&self, target_tier: Option<u8>) -> Vec<AgentRouteStep> {
        let Some(target) = target_tier.filter(|_| self.use_jev).map(|t| t.clamp(1, 3)) else {
            return self.steps.clone();
        };
        let tiers = match target {
            1 => [1, 2, 3],
            2 => [2, 3, 1],
            _ => [3, 2, 1],
        };
        let mut out = Vec::with_capacity(self.steps.len());
        for t in tiers {
            out.extend(self.steps.iter().filter(|s| s.intelligence.clamp(1, 3) == t).cloned());
        }
        out
    }
}

/// Experimental games: where they show and when they open and close by themselves. On by default.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Games {
    pub on: bool,
    /// "float", a card the user drags anywhere over the window, or "panel", a tab in the right-hand panel.
    pub place: String,
    /// Opens when Scout starts working.
    pub open_on_run: bool,
    /// Where the floating card was left: its top left, in window pixels. None for the corner above the message box.
    pub pos: Option<(f64, f64)>,
}

impl Default for Games {
    fn default() -> Self {
        Games { on: true, place: "float".into(), open_on_run: true, pos: None }
    }
}

/// Experimental music player: where its floating card sits and its volume. On by default.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Music {
    pub on: bool,
    /// Where the floating card was left: its top left, in window pixels. None for the default corner.
    pub pos: Option<(f64, f64)>,
    /// Saved playback volume (0.0..=1.0).
    pub volume: f64,
}

impl Default for Music {
    fn default() -> Self {
        Music { on: true, pos: None, volume: 0.8 }
    }
}

/// The saved Agent Routers. A file from before the list has one `agentRouter`, which becomes a router with the id
/// "router", the model key that file chose it by.
fn saved_agent_routers(s: &Map<String, Value>) -> Vec<AgentRouter> {
    let mut list: Vec<AgentRouter> = match s.get("agentRouters").and_then(|v| serde_json::from_value(v.clone()).ok()) {
        Some(l) => l,
        None => s
            .get("agentRouter")
            .and_then(|v| serde_json::from_value::<AgentRouter>(v.clone()).ok())
            .filter(|r| !r.steps.is_empty())
            .map(|r| vec![AgentRouter { id: "router".into(), name: "Agent Router".into(), ..r }])
            .unwrap_or_default(),
    };
    for (i, r) in list.iter_mut().enumerate() {
        if r.id.is_empty() {
            r.id = format!("router-{i}");
        }
        if r.name.trim().is_empty() {
            r.name = format!("Router {}", i + 1);
        }
    }
    list
}

impl Config {
    /// The Agent Router chosen by `id`, or the first one when no router has it (as from an older build).
    pub fn agent_router(&self, id: &str) -> Option<&AgentRouter> {
        self.agent_routers.iter().find(|r| r.id == id).or_else(|| self.agent_routers.first())
    }
}


/// A GitHub sign-in for Copilot saved on this PC. The one in use is `Config::copilot_token`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct CopilotAccount {
    pub token: String,
    #[serde(default)]
    pub user: Option<String>,
}

/// The saved Copilot sign-ins. A file from before the list has only `copilotToken`, which becomes the first.
fn saved_copilot_accounts(s: &Map<String, Value>, token: Option<&str>, user: Option<&str>) -> Vec<CopilotAccount> {
    let mut list: Vec<CopilotAccount> = s.get("copilotAccounts").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
    list.retain(|a| !a.token.is_empty());
    if let Some(t) = token.filter(|t| !list.iter().any(|a| a.token == *t)) {
        list.insert(0, CopilotAccount { token: t.into(), user: user.map(String::from) });
    }
    list
}

/// One of the user's OpenRouter keys, under the name they gave it.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OpenRouterKey {
    pub name: String,
    pub key: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Project {
    pub name: String,
    pub path: String,
}

pub fn home() -> PathBuf {
    if let Ok(h) = std::env::var("SCOUT_HOME") {
        return PathBuf::from(h);
    }
    let base = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).unwrap_or_default();
    PathBuf::from(base).join(".scoutcode")
}

/// Held by tests that change what's in the Scout home, or need it to stay the same while they run. It tolerates
/// poisoning so one failing test can't cascade into the rest.
#[cfg(test)]
pub fn lock_home_for_test() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Points SCOUT_HOME at a test's own folder, and back when dropped. Take `lock_home_for_test` first.
#[cfg(test)]
pub struct TestHome(Option<std::ffi::OsString>);

#[cfg(test)]
impl TestHome {
    pub fn set(dir: &std::path::Path) -> Self {
        let before = std::env::var_os("SCOUT_HOME");
        unsafe { std::env::set_var("SCOUT_HOME", dir) };
        TestHome(before)
    }
}

#[cfg(test)]
impl Drop for TestHome {
    fn drop(&mut self) {
        match self.0.take() {
            Some(v) => unsafe { std::env::set_var("SCOUT_HOME", v) },
            None => unsafe { std::env::remove_var("SCOUT_HOME") },
        }
    }
}

fn file() -> PathBuf {
    home().join("config.json")
}

/// Replaces `path` with `bytes` so a killed process or a power cut leaves the old file or the new one, never a cut-off
/// one. The data is flushed to disk before the rename, or NTFS can keep the rename and lose the data.
pub fn write_safely(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let mut f = std::fs::File::create(&tmp)?;
    std::io::Write::write_all(&mut f, bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

/// The settings file alone, without the keys kept in Credential Manager.
fn read_file() -> Map<String, Value> {
    std::fs::read_to_string(file())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn write_file(saved: Map<String, Value>) {
    if let Ok(text) = serde_json::to_string_pretty(&Value::Object(saved)) {
        let _ = write_safely(&file(), text.as_bytes());
    }
}

/// Saves are read-modify-write on one file, so they take this lock: two at once would each keep half the other's
/// fields. `read_saved`'s key migration holds it too.
fn config_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    &LOCK
}

/// Every saved setting, keys included. A key still in the file, as an older build saved it, moves to Credential
/// Manager here and leaves the file.
pub fn read_saved() -> Map<String, Value> {
    let _guard = config_lock().lock().unwrap();
    let mut saved = read_file();
    let in_file: Vec<String> = saved.keys().filter(|k| crate::secrets::is_secret(k)).cloned().collect();
    if !in_file.is_empty() {
        let mut file_only = saved.clone();
        let mut moved = false;
        for k in &in_file {
            if crate::secrets::set(k, &saved[k]) {
                file_only.remove(k);
                moved = true;
            }
        }
        if moved {
            write_file(file_only);
        }
    }
    for f in crate::secrets::FIELDS {
        if !saved.contains_key(f) {
            if let Some(v) = crate::secrets::get(f) {
                saved.insert(f.to_string(), v);
            }
        }
    }
    saved
}

/// The saved OpenRouter keys in the order they're tried. A file from before the list has one `openrouterKey`, which
/// becomes the only key.
fn saved_openrouter_keys(s: &Map<String, Value>) -> Vec<OpenRouterKey> {
    if let Some(list) = s
        .get("openrouterKeys")
        .and_then(|v| serde_json::from_value::<Vec<OpenRouterKey>>(v.clone()).ok())
    {
        return list.into_iter().filter(|k| !k.key.is_empty()).collect();
    }
    s.get("openrouterKey")
        .and_then(Value::as_str)
        .filter(|k| !k.is_empty())
        .map(|k| {
            vec![OpenRouterKey {
                name: "OpenRouter".into(),
                key: k.into(),
            }]
        })
        .unwrap_or_default()
}

pub fn load_config() -> Config {
    let s = read_saved();
    let str_ = |k: &str, d: &str| s.get(k).and_then(Value::as_str).unwrap_or(d).to_string();
    let num = |k: &str, d: u64| s.get(k).and_then(Value::as_f64).map(|n| n as u64).unwrap_or(d);
    let allow = s
        .get("allow")
        .and_then(Value::as_object)
        .map(|o| {
            o.iter()
                .map(|(k, v)| (k.clone(), v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()))
                .collect()
        })
        .unwrap_or_default();
    // Before the linked providers are read, so the custom ones among them are known.
    let custom_providers: Vec<CustomProvider> = s.get("customProviders").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default();
    set_custom(&custom_providers);
    // Freebuff no longer runs models here, and Command Code moved from its CLI to its API, which needs a key first.
    let linked = |id: &str| s.get("additionalProviders").and_then(Value::as_array).is_some_and(|a| a.iter().any(|l| l["id"] == id));
    let moved = match str_("provider", "").as_str() {
        "freebuff" => true,
        "commandcode" => !linked("commandcode"),
        _ => false,
    };
    let mut cfg = Config {
        custom_providers,
        // Only a browser sign-in: pasted ScoutCode API keys aren't taken any more, so one saved before signs out.
        api_key: s.get("apiKey").and_then(Value::as_str).filter(|k| is_sign_in(Some(k))).map(String::from),
        guest: s.get("desktopGuest").and_then(Value::as_bool).unwrap_or(false),
        openrouter_keys: saved_openrouter_keys(&s),
        nvidia_key: s.get("nvidiaKey").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from),
        kilo_enabled: s.get("kiloEnabled").and_then(Value::as_bool).unwrap_or(false),
        kilo_key: s.get("kiloKey").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from),
        copilot_token: s.get("copilotToken").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from),
        copilot_user: s.get("copilotUser").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from),
        copilot_accounts: vec![],
        devin_enabled: s.get("devinEnabled").and_then(Value::as_bool).unwrap_or(false),
        kiro_enabled: s.get("kiroEnabled").and_then(Value::as_bool).unwrap_or(false),
        antigravity_enabled: s.get("antigravityEnabled").and_then(Value::as_bool).unwrap_or(false),
        vibe_enabled: s.get("vibeEnabled").and_then(Value::as_bool).unwrap_or(false),
        codebuddy_enabled: s.get("codebuddyEnabled").and_then(Value::as_bool).unwrap_or(false),
        minimax_enabled: s.get("minimaxEnabled").and_then(Value::as_bool).unwrap_or(false),
        muse_enabled: s.get("museEnabled").and_then(Value::as_bool).unwrap_or(false),
        codex_enabled: s.get("codexEnabled").and_then(Value::as_bool).unwrap_or(false),
        claude_enabled: s.get("claudeEnabled").and_then(Value::as_bool).unwrap_or(false),
        opencode_enabled: s.get("opencodeEnabled").and_then(Value::as_bool).unwrap_or(false),
        opencode_unchosen: s.get("opencodeEnabled").and_then(Value::as_bool).is_none(),
        opencode_signed_in: s.get("opencodeSignedIn").and_then(Value::as_bool).unwrap_or(false),
        grok_signed_in: s.get("grokSignedIn").and_then(Value::as_bool).unwrap_or(false),
        grok_key: s.get("grokKey").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from),
        hermes_signed_in: crate::hermes::signed_in(),
        hermes_key: s.get("hermesKey").and_then(Value::as_str).filter(|k| !k.is_empty()).map(String::from),
        additional: s
            .get("additionalProviders")
            .and_then(|v| serde_json::from_value::<Vec<LinkedProvider>>(v.clone()).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|l| additional_provider(&l.id).is_some())
            .collect(),
        provider: if moved { "scoutcode".into() } else { str_("provider", "scoutcode") },
        username: s.get("username").and_then(Value::as_str).filter(|u| !u.is_empty()).map(String::from),
        base_url: str_("baseUrl", "https://scoutcode.dev/v1"),
        model: if moved { "auto".into() } else { str_("model", "auto") },
        mode: str_("mode", DEFAULT_MODE),
        // A file from before "default" was removed falls back to low.
        effort: Some(str_("effort", "low")).filter(|e| crate::efforts::valid(e)).unwrap_or_else(|| "low".into()),
        allow,
        auto_compact_tokens: num("autoCompactTokens", 90_000),
        prune_tokens: num("pruneTokens", 60_000),
        subagent_model: str_("subagentModel", "qwen3.8-27b"),
        temperature: s.get("temperature").and_then(Value::as_f64),
        starred_models: s.get("starredModels").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        projects: s.get("desktopProjects").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        temp_folders: s.get("desktopTempFolders").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        chat_order: s.get("desktopChatOrder").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        notify_flash: s.get("desktopFlash").and_then(Value::as_bool),
        notify_toast: s.get("desktopToast").and_then(Value::as_bool),
        notify_agents: s.get("desktopAgentToast").and_then(Value::as_bool),
        discord_presence: s.get("discordPresence").and_then(Value::as_bool).unwrap_or(true),
        discord_project: s.get("discordProject").and_then(Value::as_bool).unwrap_or(false),
        auto_update: s.get("desktopAutoUpdate").and_then(Value::as_bool).unwrap_or(true),
        last_version: s.get("desktopLastVersion").and_then(Value::as_str).map(str::to_string),
        agent_routers: saved_agent_routers(&s),
        home_orders: s.get("homeOrders").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        explore: s.get("explore").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        games: s.get("games").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        music: s.get("music").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
        scout_mote: s.get("scoutMote").and_then(Value::as_bool).unwrap_or(false),
        scout_mote_id: s.get("scoutMoteId").and_then(Value::as_str).filter(|v| !v.is_empty()).map(String::from),
        chatbot_link: s.get("chatbotLink").and_then(Value::as_bool).unwrap_or(true),
        chatbot_link_mode: s.get("chatbotLinkMode").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or("default").to_string(),
        usage_analytics: s.get("usageAnalytics").and_then(Value::as_bool).unwrap_or(true),
        local: s.get("local").and_then(|v| serde_json::from_value(v.clone()).ok()).unwrap_or_default(),
    };
    crate::explore::set_enabled(cfg.explore.on);
    cfg.copilot_accounts = saved_copilot_accounts(&s, cfg.copilot_token.as_deref(), cfg.copilot_user.as_deref());
    // Environment variables win over the file, so one-off runs need no login.
    if let Ok(k) = std::env::var("SCOUTCODE_API_KEY") {
        cfg.api_key = Some(k);
    }
    if let Ok(u) = std::env::var("SCOUTCODE_BASE_URL") {
        cfg.base_url = u;
    }
    if let Ok(k) = std::env::var("OPENROUTER_API_KEY") {
        cfg.openrouter_keys = vec![OpenRouterKey {
            name: "Environment".into(),
            key: k,
        }];
    }
    if let Ok(k) = std::env::var("NVIDIA_API_KEY") {
        cfg.nvidia_key = Some(k);
    }
    if let Ok(k) = std::env::var("KILO_API_KEY") {
        cfg.kilo_key = Some(k);
        cfg.kilo_enabled = true;
    }
    if let Ok(k) = std::env::var("COPILOT_GITHUB_TOKEN") {
        cfg.copilot_token = Some(k);
    }
    cfg.base_url = cfg.base_url.trim_end_matches('/').to_string();
    // With nothing else to run on, models run on Kilo.
    if cfg.provider == "scoutcode" && cfg.only_kilo() {
        cfg.provider = "kilo".into();
        cfg.model = KILO_DEFAULT_MODEL.into();
    }
    cfg
}

impl Config {
    pub fn kilo_on(&self) -> bool {
        self.kilo_enabled || self.kilo_key.is_some()
    }

    pub fn grok_on(&self) -> bool {
        self.grok_signed_in || self.grok_key.is_some()
    }

    pub fn hermes_on(&self) -> bool {
        self.hermes_signed_in || self.hermes_key.is_some()
    }

    /// Whether Kilo is the only provider there's a way to use.
    pub fn only_kilo(&self) -> bool {
        self.kilo_on() && self.api_key.is_none() && !self.guest && self.openrouter_keys.is_empty() && self.nvidia_key.is_none() && self.copilot_token.is_none() && !self.devin_enabled && !self.kiro_enabled && !self.antigravity_enabled && !self.vibe_enabled && !self.codebuddy_enabled && !self.minimax_enabled && !self.muse_enabled && !self.codex_enabled && !self.claude_enabled && !self.opencode_enabled && !self.grok_on() && !self.hermes_on() && self.additional.is_empty() && self.local.models.is_empty()
    }

    /// Whether requests to ScoutCode go without an account.
    pub fn is_guest(&self) -> bool {
        self.guest && self.api_key.is_none()
    }

    /// The additional provider `id`, if the user has linked it.
    pub fn linked(&self, id: &str) -> Option<&LinkedProvider> {
        self.additional.iter().find(|l| l.id == id)
    }

    /// The same settings pointed at the provider a request goes to: ScoutCode's server, OpenRouter with its first key,
    /// or NVIDIA NIM, Kilo or an additional provider with its key.
    pub fn for_provider(&self, provider: &str) -> Config {
        let mut c = self.clone();
        c.guest = self.guest && provider == "scoutcode";
        if provider == "openrouter" {
            c.base_url = OPENROUTER_URL.to_string();
            c.api_key = self.openrouter_keys.first().map(|k| k.key.clone());
        } else if provider == "nvidia" {
            c.base_url = NVIDIA_URL.to_string();
            c.api_key = self.nvidia_key.clone();
        } else if provider == "kilo" {
            c.base_url = kilo_url();
            c.api_key = self.kilo_key.clone();
        } else if provider == "hermes" {
            // A sign-in's token goes in just before each request: see `hermes::bearer`.
            c.base_url = HERMES_URL.to_string();
            c.api_key = self.hermes_key.clone();
        } else if let Some(a) = additional_provider(provider) {
            let linked = self.linked(a.id);
            c.base_url = a.url.replace("{account}", linked.and_then(|l| l.account.as_deref()).unwrap_or_default());
            c.api_key = linked.and_then(|l| l.key.clone());
        } else if provider == crate::local::PROVIDER {
            // llama-server's port is only known once it runs: see `Agent::request`. It takes no key.
            c.base_url = String::new();
            c.api_key = None;
        }
        c
    }

    /// The same settings pointed at OpenRouter with one of the user's keys.
    pub fn for_openrouter_key(&self, key: &str) -> Config {
        let mut c = self.clone();
        c.guest = false;
        c.base_url = OPENROUTER_URL.to_string();
        c.api_key = Some(key.to_string());
        c
    }

    /// Copies the keys from `other`, leaving the rest (such as the allow list, which the agent saves) alone.
    pub fn take_keys(&mut self, other: &Config) {
        self.api_key = other.api_key.clone();
        self.guest = other.guest;
        self.openrouter_keys = other.openrouter_keys.clone();
        self.nvidia_key = other.nvidia_key.clone();
        self.kilo_enabled = other.kilo_enabled;
        self.kilo_key = other.kilo_key.clone();
        self.copilot_token = other.copilot_token.clone();
        self.copilot_user = other.copilot_user.clone();
        self.copilot_accounts = other.copilot_accounts.clone();
        self.devin_enabled = other.devin_enabled;
        self.kiro_enabled = other.kiro_enabled;
        self.antigravity_enabled = other.antigravity_enabled;
        self.vibe_enabled = other.vibe_enabled;
        self.codebuddy_enabled = other.codebuddy_enabled;
        self.minimax_enabled = other.minimax_enabled;
        self.muse_enabled = other.muse_enabled;
        self.codex_enabled = other.codex_enabled;
        self.claude_enabled = other.claude_enabled;
        self.opencode_enabled = other.opencode_enabled;
        self.opencode_signed_in = other.opencode_signed_in;
        self.grok_signed_in = other.grok_signed_in;
        self.grok_key = other.grok_key.clone();
        self.hermes_signed_in = other.hermes_signed_in;
        self.hermes_key = other.hermes_key.clone();
        self.additional = other.additional.clone();
        self.custom_providers = other.custom_providers.clone();
        self.agent_routers = other.agent_routers.clone();
        self.explore = other.explore.clone();
        self.games = other.games.clone();
        self.music = other.music.clone();
        self.local = other.local.clone();
    }

    /// Whether there's no provider at all to run models on, so the window asks the user to set one up.
    pub fn nothing_to_run_on(&self) -> bool {
        self.api_key.is_none() && !self.guest && self.openrouter_keys.is_empty() && self.nvidia_key.is_none() && !self.kilo_on() && self.copilot_token.is_none() && !self.devin_enabled && !self.kiro_enabled && !self.antigravity_enabled && !self.vibe_enabled && !self.codebuddy_enabled && !self.minimax_enabled && !self.muse_enabled && !self.codex_enabled && !self.claude_enabled && !self.opencode_enabled && !self.grok_on() && !self.hermes_on() && self.additional.is_empty() && !self.local_on()
    }

    /// Whether the user has local models to run.
    pub fn local_on(&self) -> bool {
        !self.local.models.is_empty()
    }
}

/// Saves the OpenRouter keys in order. The first is also kept as `openrouterKey`, for older builds.
pub fn save_openrouter_keys(keys: &[OpenRouterKey]) {
    let mut m = Map::new();
    m.insert("openrouterKeys".into(), json!(keys));
    m.insert(
        "openrouterKey".into(),
        json!(keys.first().map(|k| k.key.clone())),
    );
    save_config(m);
}

/// Saves the given fields, keeping anything else already in the file. Null removes a field. Keys go to Credential
/// Manager, and only stay in the file when it can't hold them.
pub fn save_config(patch: Map<String, Value>) {
    let _guard = config_lock().lock().unwrap();
    // A file that exists but can't be read or parsed (a sync client holding it, a half-written one) must not be
    // silently overwritten with only this patch: it's kept aside as .bad first, so nothing is lost for good.
    let f = file();
    let unreadable = f.is_file()
        && std::fs::metadata(&f).is_ok_and(|m| m.len() > 0)
        && std::fs::read_to_string(&f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.as_object().cloned()).is_none();
    if unreadable {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let _ = std::fs::rename(&f, f.with_file_name(format!("config.json.bad-{stamp}")));
    }
    let mut saved = read_file();
    for (k, v) in patch {
        let secret = crate::secrets::is_secret(&k);
        if v.is_null() {
            if secret {
                crate::secrets::delete(&k);
            }
            saved.remove(&k);
        } else if secret && crate::secrets::set(&k, &v) {
            saved.remove(&k);
        } else {
            saved.insert(k, v);
        }
    }
    write_file(saved);
}

pub fn save_one(key: &str, value: Value) {
    let mut m = Map::new();
    m.insert(key.to_string(), value);
    save_config(m);
}

pub fn is_sign_in(token: Option<&str>) -> bool {
    token.is_some_and(|t| t.starts_with("scout-oauth-"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_router_orders_steps_sequentially_or_by_jev_intelligence_tier() {
        let step = |key: &str, provider: &str, intelligence: u8, retry_rate_limit: bool| AgentRouteStep {
            key: key.into(),
            provider: provider.into(),
            intelligence,
            retry_rate_limit,
        };
        let router = AgentRouter {
            id: "r".into(),
            name: "R".into(),
            use_jev: false,
            steps: vec![
                step("opus", "claude", 3, true),
                step("haiku", "claude", 1, false),
                step("deepseek", "openrouter", 2, true),
            ],
            last_provider: Some("openrouter".into()),
            icon: None,
        };
        let keys = |steps: Vec<AgentRouteStep>| steps.into_iter().map(|s| s.key).collect::<Vec<_>>();
        assert_eq!(keys(router.ordered_steps(Some(1))), vec!["opus", "haiku", "deepseek"], "jev off: sequential order");

        let jev_router = AgentRouter { use_jev: true, ..router };
        assert_eq!(keys(jev_router.ordered_steps(None)), vec!["opus", "haiku", "deepseek"]);
        assert_eq!(keys(jev_router.ordered_steps(Some(1))), vec!["haiku", "deepseek", "opus"], "tier 1 -> 2 -> 3");
        assert_eq!(keys(jev_router.ordered_steps(Some(2))), vec!["deepseek", "opus", "haiku"], "tier 2 -> 3 -> 1");
        assert_eq!(keys(jev_router.ordered_steps(Some(3))), vec!["opus", "deepseek", "haiku"], "tier 3 -> 2 -> 1");

        let saved: AgentRouter = serde_json::from_value(json!(jev_router)).unwrap();
        assert_eq!(saved, jev_router);
    }

    #[test]
    fn a_lone_copilot_token_becomes_the_first_saved_account() {
        let list = saved_copilot_accounts(json!({}).as_object().unwrap(), Some("gho_a"), Some("ann"));
        assert_eq!(list, vec![CopilotAccount { token: "gho_a".into(), user: Some("ann".into()) }]);
        let saved = json!({ "copilotAccounts": [{ "token": "t1", "user": "one" }, { "token": "t2" }, { "token": "" }] });
        let list = saved_copilot_accounts(saved.as_object().unwrap(), Some("t2"), None);
        assert_eq!(list.iter().map(|a| a.token.as_str()).collect::<Vec<_>>(), vec!["t1", "t2"]);
    }

    #[test]
    fn custom_providers_are_additional_providers() {
        // Reading the settings registers the saved custom providers, so it comes first.
        let mut cfg = load_config();
        set_custom(&[CustomProvider { id: "custom-t1".into(), name: "Mine".into(), kind: ApiKind::Anthropic, url: "https://api.example.test/v1/".into(), icon: None }]);
        let a = additional_provider("custom-t1").expect("registered");
        assert!(a.custom && a.kind == ApiKind::Anthropic && a.url == "https://api.example.test/v1");
        assert!(is_anthropic("https://api.example.test/v1") && !is_anthropic(NVIDIA_URL));
        cfg.additional = vec![LinkedProvider { id: "custom-t1".into(), key: Some("sk-ant".into()), account: None }];
        let c = cfg.for_provider("custom-t1");
        assert_eq!((c.base_url.as_str(), c.api_key.as_deref()), ("https://api.example.test/v1", Some("sk-ant")));
        assert!(!new_custom_id().contains('/'));
        set_custom(&[]);
        assert!(additional_provider("custom-t1").is_none());
    }

    /// Cloudflare's address names the account, so the account is saved with the token and checked before it's used.
    #[test]
    fn cloudflare_requests_go_to_the_linked_account() {
        let cloudflare = additional_provider("cloudflare").unwrap();
        const ACCOUNT: &str = "023e105f4ecef8ad9ca31a8372d0c353";
        assert_eq!(account_for(cloudflare, Some(" 023E105F4ECEF8AD9CA31A8372D0C353 ")).unwrap().as_deref(), Some(ACCOUNT));
        for bad in [None, Some(""), Some("my-account"), Some("023e105f4ecef8ad9ca31a8372d0c353/../x"), Some("023e105f4ecef8ad9ca31a8372d0c35")] {
            assert!(account_for(cloudflare, bad).is_err(), "{bad:?}");
        }
        assert_eq!(account_for(additional_provider("zai").unwrap(), Some("anything")).unwrap(), None, "the rest have no account");
        let mut cfg = load_config();
        cfg.additional = vec![LinkedProvider { id: "cloudflare".into(), key: Some("cf-token".into()), account: Some(ACCOUNT.into()) }, LinkedProvider { id: "zai".into(), key: Some("z-key".into()), account: None }];
        let c = cfg.for_provider("cloudflare");
        assert_eq!((c.base_url.as_str(), c.api_key.as_deref()), ("https://api.cloudflare.com/client/v4/accounts/023e105f4ecef8ad9ca31a8372d0c353/ai/v1", Some("cf-token")));
        let z = cfg.for_provider("zai");
        assert_eq!((z.base_url.as_str(), z.api_key.as_deref()), (ZAI_URL, Some("z-key")));
        // What's saved has the account only where there is one, so older versions read the rest as before.
        assert_eq!(json!(cfg.additional), json!([{ "id": "cloudflare", "key": "cf-token", "account": ACCOUNT }, { "id": "zai", "key": "z-key" }]));
    }

    #[test]
    fn agent_routers_migrate_from_the_single_router() {
        let old = json!({ "agentRouter": { "useJev": true, "steps": [{ "key": "a", "provider": "claude" }] } });
        let list = saved_agent_routers(old.as_object().unwrap());
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].id.as_str(), list[0].name.as_str(), list[0].use_jev), ("router", "Agent Router", true));
        let empty = json!({ "agentRouter": { "steps": [] } });
        assert!(saved_agent_routers(empty.as_object().unwrap()).is_empty());
        let new = json!({ "agentRouters": [{ "id": "x", "name": "Fast", "steps": [] }, { "steps": [] }], "agentRouter": { "steps": [{ "key": "a", "provider": "claude" }] } });
        let list = saved_agent_routers(new.as_object().unwrap());
        assert_eq!(list.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), vec!["x", "router-1"]);
    }
}
