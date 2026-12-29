//! Reasoning effort levels: each provider, and often each model, has its own. The user picks a level once (`Config::effort`,
//! their wish); each model then runs on the level it has that's nearest to it, so picking "max" on Claude Code and moving
//! to a model that stops at "high" runs that on high, and moving back gives max again.
//!
//! What a CLI offers is only known from its sessions (`session/new` and the answer to setting the model list it under one
//! of their config options), so each session's levels are learned here and kept in `efforts.json` for the model menu.
//! Before a model's first session, `levels` guesses from the provider.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};

/// Every level Scout knows, from the least thinking to the most. Levels a CLI names otherwise are kept as it names them,
/// but only these can be matched across models.
pub const LADDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// The levels an OpenAI-style `reasoning_effort` takes on OpenRouter and the like.
const API: [&str; 4] = ["none", "low", "medium", "high"];
/// ScoutCode can't turn reasoning off and stops at medium; Gentra holds its requests to these too (`x-gentra-efforts`).
const SCOUTCODE: [&str; 2] = ["low", "medium"];
/// A CLI's guess before its first session: its own default when it's left alone, so none of these needs "none".
const CLI: [&str; 3] = ["low", "medium", "high"];

/// One level: the value sent, and what to call it.
#[derive(Clone, Debug, PartialEq)]
pub struct Level {
    pub value: String,
    pub name: String,
}

type Learned = HashMap<String, Vec<Level>>;

fn learned() -> &'static RwLock<Learned> {
    static LEARNED: OnceLock<RwLock<Learned>> = OnceLock::new();
    LEARNED.get_or_init(|| RwLock::new(load()))
}

fn file() -> std::path::PathBuf {
    crate::config::home().join("efforts.json")
}

fn key(provider: &str, model: &str) -> String {
    format!("{provider}\n{model}")
}

fn load() -> Learned {
    let Some(Value::Object(map)) = std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str(&t).ok()) else { return Learned::new() };
    map.into_iter()
        .filter_map(|(k, v)| {
            let list = v.as_array()?.iter().filter_map(|l| Some(Level { value: l.get(0)?.as_str()?.into(), name: l.get(1)?.as_str()?.into() })).collect();
            Some((k, list))
        })
        .collect()
}

/// The rank of a level on `LADDER`, for ones Scout knows.
fn rank(level: &str) -> Option<usize> {
    LADDER.iter().position(|l| l.eq_ignore_ascii_case(level))
}

fn plain(values: &[&str]) -> Vec<Level> {
    values.iter().map(|v| Level { value: v.to_string(), name: String::new() }).collect()
}

/// Keeps what `provider` offers `model` under its effort option, once a session has shown it. An empty list is a model
/// without one. Only written when it changed.
pub fn learn(provider: &str, model: &str, offered: &[(String, String)]) {
    let list: Vec<Level> = offered.iter().map(|(v, n)| Level { value: v.clone(), name: n.clone() }).collect();
    let mut map = learned().write().unwrap();
    if map.get(&key(provider, model)) == Some(&list) {
        return;
    }
    map.insert(key(provider, model), list);
    let out: serde_json::Map<String, Value> = map.iter().map(|(k, l)| (k.clone(), json!(l.iter().map(|l| [&l.value, &l.name]).collect::<Vec<_>>()))).collect();
    let _ = crate::config::write_safely(&file(), Value::Object(out).to_string().as_bytes());
}

/// The levels `model` on `provider` takes, for the slider: the ones a session showed, else a guess from the provider.
/// Empty when it takes none, or Scout doesn't send one there. `name` is empty where the UI names it.
pub fn levels(provider: &str, model: &str) -> Vec<Level> {
    if let Some(list) = learned().read().unwrap().get(&key(provider, model)) {
        return list.clone();
    }
    match provider {
        // Scout doesn't send one to these (see `Agent::request` and `opencode::start`), and Devin and Copilot have no setting.
        "nvidia" | "opencode" | "devin" | "copilot" => vec![],
        p if p == crate::local::PROVIDER || crate::config::additional_provider(p).is_some() => vec![],
        "scoutcode" => plain(&SCOUTCODE),
        "kiro" | "antigravity" | "vibe" | "codebuddy" | "minimax" | "muse" | "codex" | "claude" | "grok" => plain(&CLI),
        _ => plain(&API),
    }
}

/// The level of `offered` to use for the wish `want`: itself, else the nearest one below it, else the nearest above.
/// None when nothing is offered, or `want` is "none" and it can't be turned off (it's then left to its own default).
pub fn nearest(want: &str, offered: &[String]) -> Option<String> {
    if let Some(o) = offered.iter().find(|o| o.eq_ignore_ascii_case(want)) {
        return Some(o.clone());
    }
    let w = rank(want)?;
    if w == 0 {
        return None;
    }
    let ranked: Vec<(usize, &String)> = offered.iter().filter_map(|o| Some((rank(o)?, o))).filter(|(r, _)| *r > 0).collect();
    let below = ranked.iter().filter(|(r, _)| *r < w).max_by_key(|(r, _)| *r);
    let above = ranked.iter().filter(|(r, _)| *r > w).min_by_key(|(r, _)| *r);
    below.or(above).map(|(_, o)| (*o).clone())
}

/// The level the slider shows, and a turn on `model` asks for: the wish, or the nearest one it has.
pub fn effective(provider: &str, model: &str, want: &str) -> Option<String> {
    let values: Vec<String> = levels(provider, model).into_iter().map(|l| l.value).collect();
    // A saved "off" wish runs on low there, rather than the model's own default.
    let want = if provider == "scoutcode" && rank(want) == Some(0) { "low" } else { want };
    nearest(want, &values)
}

/// For a CLI's session (or the answer to setting its model): learns the levels under the first of `options` it has, and
/// returns that option and the level to set for `want`, if any. A session with none of them is a model without effort.
pub fn choose<'a>(provider: &str, model: &str, session: &Value, options: &[&'a str], want: &str) -> Option<(&'a str, String)> {
    let found = options.iter().map(|o| (*o, crate::acp::options_of(session, o))).find(|(_, list)| !list.is_empty());
    let Some((option, offered)) = found else {
        // Only a session that lists its settings at all says anything about effort.
        if session.get("configOptions").is_some() {
            learn(provider, model, &[]);
        }
        return None;
    };
    learn(provider, model, &offered);
    let values: Vec<String> = offered.into_iter().map(|o| o.0).collect();
    nearest(want, &values).map(|v| (option, v))
}

/// A level the user may pick: any Scout knows, or one a CLI named (short and plain, since it's saved and sent as is).
pub fn valid(level: &str) -> bool {
    rank(level).is_some() || (!level.is_empty() && level.len() <= 32 && level.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_nearest_level_is_the_same_then_below_then_above() {
        let claude = v(&["low", "medium", "high", "xhigh", "max"]);
        assert_eq!(nearest("max", &claude).as_deref(), Some("max"));
        assert_eq!(nearest("minimal", &claude).as_deref(), Some("low"));
        let api = v(&API);
        assert_eq!(nearest("max", &api).as_deref(), Some("high"));
        assert_eq!(nearest("xhigh", &api).as_deref(), Some("high"));
        assert_eq!(nearest("minimal", &api).as_deref(), Some("low"));
        assert_eq!(nearest("none", &api).as_deref(), Some("none"));
    }

    #[test]
    fn none_on_a_model_that_cant_turn_it_off_leaves_it_alone() {
        assert_eq!(nearest("none", &v(&["low", "high"])), None);
        assert_eq!(nearest("high", &[]), None);
    }

    #[test]
    fn levels_scout_doesnt_know_only_match_themselves() {
        let odd = v(&["on", "off"]);
        assert_eq!(nearest("on", &odd).as_deref(), Some("on"));
        assert_eq!(nearest("high", &odd), None);
        assert!(valid("thinking-hard") && !valid("a b") && !valid(""));
    }

    #[test]
    fn providers_without_effort_have_no_levels() {
        assert!(levels("nvidia", "x").is_empty());
        assert!(levels("opencode", "x").is_empty());
        assert_eq!(levels("openrouter", "never-learned-model").len(), 4);
    }

    #[test]
    fn scoutcode_runs_on_low_or_medium() {
        assert_eq!(levels("scoutcode", "x").len(), 2);
        assert_eq!(effective("scoutcode", "x", "none").as_deref(), Some("low"));
        assert_eq!(effective("scoutcode", "x", "low").as_deref(), Some("low"));
        assert_eq!(effective("scoutcode", "x", "medium").as_deref(), Some("medium"));
        assert_eq!(effective("scoutcode", "x", "high").as_deref(), Some("medium"));
        assert_eq!(effective("scoutcode", "x", "max").as_deref(), Some("medium"));
    }
}
