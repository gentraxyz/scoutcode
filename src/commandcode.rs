//! Command Code (commandcode.ai) through its Provider API, an OpenAI-compatible API, with the user's own API key (the
//! same key its CLI uses). It's one of the API-key providers in `config::ADDITIONAL`; Scout doesn't run its CLI.
//! GOAT ($10 a month) and higher plans pay requests from the plan's allowance, per model; Go and accounts without a
//! plan pay from credits.

use serde_json::{Value, json};

pub const URL: &str = "https://api.commandcode.ai/provider/v1";
/// Its public catalog, beside the plain model list: each model's category, the cheapest plan that includes it, its
/// prices and what it takes in. The plain list (`/models`) says which endpoints serve each model.
pub const CATALOG_URL: &str = "https://api.commandcode.ai/provider/v1/models?view=client";

/// A plan's name, from its id ("individual-pro-v1" is Pro).
fn plan_name(id: &str) -> String {
    let base = id.trim_start_matches("individual-").trim_start_matches("teams-");
    let base = base.split("-v").next().unwrap_or(base);
    match base {
        "go" => "Go".into(),
        "goat" => "GOAT".into(),
        b => b.split('-').filter(|w| !w.is_empty()).map(|w| w[..1].to_uppercase() + &w[1..]).collect::<Vec<_>>().join(" "),
    }
}

/// Whether the GOAT plan's allowance pays for a model: those Go includes, and those that start at GOAT.
fn on_goat(minimum_plan: Option<&str>, category: &str) -> bool {
    match minimum_plan {
        Some(p) => p.starts_with("individual-go"),
        None => category != "premium",
    }
}

/// The Provider API's models that can run Scout, from its model list and its catalog, in the shape the other
/// providers' lists have. Only models `/chat/completions` serves are kept: Claude's only take Anthropic's `/messages`.
/// Free ones lead, then those the GOAT plan pays for, then the rest, each in the catalog's order.
pub fn listing(models: &Value, catalog: &Value) -> Value {
    let rows = |v: &Value| v.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
    let chat: std::collections::HashSet<String> = rows(models)
        .iter()
        .filter(|m| m.get("supported_endpoints").and_then(Value::as_array).is_some_and(|e| e.iter().any(|e| e == "/chat/completions")))
        .filter_map(|m| m.get("id")?.as_str().map(String::from))
        .collect();
    let mut data: Vec<(u8, u64, Value)> = rows(catalog)
        .iter()
        .filter_map(|m| {
            let s = |p: &str| m.pointer(p).and_then(Value::as_str);
            let id = s("/id")?;
            if !chat.contains(id) || m.get("hidden").and_then(Value::as_bool) == Some(true) {
                return None;
            }
            let price = |k: &str| m.pointer(&format!("/pricing/{k}")).and_then(Value::as_f64);
            let free = id.ends_with(":free") || s("/display/badge") == Some("free") || (price("inputCost"), price("outputCost")) == (Some(0.0), Some(0.0));
            let goat = on_goat(s("/minimumPlan"), s("/category").unwrap_or_default());
            let description = if free {
                "Free, with a daily limit on requests.".to_string()
            } else if goat {
                "In the GOAT plan's allowance and up. On Go or without a plan, it's paid from credits.".to_string()
            } else {
                format!("In the {} plan's allowance and up. Otherwise it's paid from credits.", s("/minimumPlan").map_or("Pro".into(), plan_name))
            };
            let mut out = json!({
                "id": id,
                "name": s("/display/label").or(s("/name")),
                "description": description,
                "context_length": m.get("context_length"),
                "tools": true,
                "vision": m.get("inputModalities").and_then(Value::as_array).is_some_and(|a| a.iter().any(|i| i == "image")),
            });
            if free {
                out["cost"] = json!("Free");
            } else if let (Some(i), Some(o)) = (price("inputCost"), price("outputCost")) {
                out["pricing"] = json!({ "prompt": i / 1e6, "completion": o / 1e6 });
            }
            let rank = if free { 0 } else if goat { 1 } else { 2 };
            Some((rank, m.pointer("/display/order").and_then(Value::as_u64).unwrap_or(u64::MAX), out))
        })
        .collect();
    data.sort_by_key(|(rank, order, _)| (*rank, *order));
    json!({ "data": data.into_iter().map(|(_, _, m)| m).collect::<Vec<_>>() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_are_named() {
        assert_eq!(plan_name("individual-pro-v1"), "Pro");
        assert_eq!(plan_name("individual-goat"), "GOAT");
        assert_eq!(plan_name("individual-provider"), "Provider");
        assert!(on_goat(Some("individual-go"), "opensource") && on_goat(Some("individual-goat"), "opensource"));
        assert!(!on_goat(Some("individual-pro"), "opensource") && !on_goat(None, "premium"));
    }

    #[test]
    fn only_chat_completions_models_are_listed_free_ones_first() {
        let models = json!({ "data": [
            { "id": "claude-sonnet-5-5", "supported_endpoints": ["/messages"] },
            { "id": "gpt-6.2-sol", "supported_endpoints": ["/chat/completions", "/responses"] },
            { "id": "deepseek/deepseek-v4.1-flash", "supported_endpoints": ["/chat/completions", "/messages"] },
            { "id": "stealth/glyph-cluster:free", "supported_endpoints": ["/chat/completions"] },
            { "id": "tencent/Hy3", "supported_endpoints": ["/chat/completions"] },
        ] });
        let catalog = json!({ "data": [
            { "id": "claude-sonnet-5-5", "category": "opensource", "minimumPlan": "individual-goat", "pricing": { "inputCost": 2, "outputCost": 10 } },
            { "id": "gpt-6.2-sol", "category": "premium", "minimumPlan": "individual-pro", "display": { "label": "GPT-6.2 Sol", "order": 3 }, "pricing": { "inputCost": 2, "outputCost": 10 }, "context_length": 1_050_000 },
            { "id": "deepseek/deepseek-v4.1-flash", "category": "opensource", "minimumPlan": "individual-go", "display": { "order": 9 }, "inputModalities": ["text", "image"], "pricing": { "inputCost": 0.15, "outputCost": 0.6 } },
            { "id": "stealth/glyph-cluster:free", "category": "opensource", "display": { "badge": "free", "order": 50 }, "pricing": { "inputCost": 0, "outputCost": 0 } },
            { "id": "tencent/Hy3", "hidden": true, "pricing": { "inputCost": 0, "outputCost": 0 } },
        ] });
        let data = listing(&models, &catalog)["data"].as_array().unwrap().clone();
        let ids: Vec<&str> = data.iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["stealth/glyph-cluster:free", "deepseek/deepseek-v4.1-flash", "gpt-6.2-sol"]);
        assert_eq!(data[0]["cost"], "Free");
        assert_eq!((data[1]["vision"].as_bool(), data[1]["pricing"]["prompt"].as_f64()), (Some(true), Some(0.15 / 1e6)));
        assert!(data[1]["description"].as_str().unwrap().starts_with("In the GOAT plan's"));
        assert!(data[2]["description"].as_str().unwrap().starts_with("In the Pro plan's"));
        assert_eq!(data[2]["name"], "GPT-6.2 Sol");
    }
}
