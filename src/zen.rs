//! "OpenCode first" for ScoutCode's models (the site's `harness_opencode_first`, set in the admin Desktop models card).
//!
//! OpenCode's models sit behind OpenCode Zen, an ordinary OpenAI-compatible endpoint, so nothing has to be installed:
//! its free models answer to the key `public`, the way OpenCode itself calls them without an account. For a ScoutCode
//! model an admin pointed at a Zen model, each chat request goes from this PC straight to Zen first. The free allowance
//! is per network, so it's the user's own, not shared by everyone behind the site. When Zen can't take a request (its
//! free limit, an error, no connection) the same request goes on to ScoutCode as before, and that Zen model is skipped
//! for a while. A request Zen answers never reaches ScoutCode, so it costs nobody anything.
//!
//! `SCOUT_ZEN` overrides the endpoint for testing: `off`, or a base URL (`http://127.0.0.1:3000/v1`).

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const ZEN: &str = "https://opencode.ai/zen/v1";
/// What OpenCode sends for its free models when nobody is signed in.
pub const PUBLIC_KEY: &str = "public";
/// Longest wait for Zen's first byte before ScoutCode gets the request instead.
pub const HEADERS_TIMEOUT: Duration = Duration::from_secs(90);

/// Where Zen is, or None when it's turned off for testing.
pub fn base() -> Option<String> {
    match std::env::var("SCOUT_ZEN").ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| !v.is_empty()) {
        Some(v) if v.eq_ignore_ascii_case("off") => None,
        Some(v) => Some(v),
        None => Some(ZEN.to_string()),
    }
}

/// ScoutCode model id → the Zen model to try first, from ScoutCode's model list (`opencode_first`).
fn models() -> &'static Mutex<HashMap<String, String>> {
    static MAP: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Zen models skipped until the time given.
fn down() -> &'static Mutex<HashMap<String, Instant>> {
    static DOWN: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    DOWN.get_or_init(Default::default)
}

pub fn set_models(map: HashMap<String, String>) {
    *models().lock().unwrap() = map;
}

/// The Zen model to try first for ScoutCode's `model`, unless it has none or is being skipped.
pub fn model_for(model: &str) -> Option<String> {
    base()?;
    let zen = models().lock().unwrap().get(model).cloned()?;
    let until = down().lock().unwrap().get(&zen).copied();
    until.is_none_or(|t| Instant::now() >= t).then_some(zen)
}

/// Skip `zen` for a while after it couldn't take a request: half an hour once its free allowance is used up (429),
/// ten minutes after another error, two after no answer at all.
pub fn mark_down(zen: &str, status: u16) {
    let mins = match status {
        429 => 30,
        0 => 2,
        _ => 10,
    };
    crate::logs::warn("zen", format!("{zen} couldn't take a request ({}), so ScoutCode answers for {mins} minutes", if status == 0 { "no answer".to_string() } else { format!("HTTP {status}") }));
    down().lock().unwrap().insert(zen.to_string(), Instant::now() + Duration::from_secs(mins * 60));
}

/// ScoutCode's request body as Zen takes it: Zen's model id, and the effort only where its models agree on one.
pub fn body_for(body: &Value, zen: &str) -> Value {
    let mut out = body.clone();
    out["model"] = Value::String(zen.to_string());
    if let Some(o) = out.as_object_mut() {
        // Zen's models take different effort levels ("low"/"high"/"max", or none), and refuse ones they don't know.
        if !o.get("reasoning_effort").and_then(Value::as_str).is_some_and(|e| e == "low" || e == "high") {
            o.remove("reasoning_effort");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_marked_models_go_to_zen_and_a_failure_skips_them() {
        set_models(HashMap::from([("deepseek-flash".to_string(), "deepseek-v4.1-flash-free".to_string())]));
        assert_eq!(model_for("deepseek-flash").as_deref(), Some("deepseek-v4.1-flash-free"));
        assert_eq!(model_for("glm-5.3"), None);
        mark_down("deepseek-v4.1-flash-free", 429);
        assert_eq!(model_for("deepseek-flash"), None);
        down().lock().unwrap().clear();
    }

    #[test]
    fn the_body_gets_zens_model_and_only_an_effort_it_takes() {
        let body = json!({ "model": "deepseek-flash", "messages": [], "reasoning_effort": "medium" });
        let out = body_for(&body, "deepseek-v4.1-flash-free");
        assert_eq!(out["model"], "deepseek-v4.1-flash-free");
        assert!(out.get("reasoning_effort").is_none());
        assert_eq!(body_for(&json!({ "reasoning_effort": "high" }), "x")["reasoning_effort"], "high");
    }
}
