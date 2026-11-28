//! Requests to the ScoutCode site as the signed-in account, for the window's cloud features (Agent, Epsilon).

use crate::api::http;
use crate::config::Config;
use serde_json::Value;
use std::time::Duration;

/// A JSON request to the ScoutCode site as the signed-in account (its key as a bearer token), for the window's cloud
/// features. `signed_out` is the error when there's no account key.
pub fn site_request(cfg: &Config, method: &str, path: &str, body: Option<Value>, secs: u64, signed_out: &str) -> Result<Value, String> {
    let Some(key) = cfg.api_key.as_deref().filter(|k| !k.is_empty()) else {
        return Err(signed_out.into());
    };
    let site = cfg.base_url.trim_end_matches('/').trim_end_matches("/v1");
    let url = format!("{site}{path}");
    let agent = http();
    let res = match method {
        "GET" => agent
            .get(&url)
            .config()
            .timeout_global(Some(Duration::from_secs(secs)))
            .http_status_as_error(false)
            .build()
            .header("Authorization", &format!("Bearer {key}"))
            .call(),
        "POST" => agent
            .post(&url)
            .config()
            .timeout_global(Some(Duration::from_secs(secs)))
            .http_status_as_error(false)
            .build()
            .header("Authorization", &format!("Bearer {key}"))
            .header("x-scoutcode", "1")
            .send_json(body.unwrap_or(Value::Null)),
        _ => return Err("GET or POST only".into()),
    }
    .map_err(|e| format!("Could not reach ScoutCode: {e}"))?;
    let status = res.status().as_u16();
    let human = crate::api::human_check(&res);
    let data: Value = res.into_body().read_json().unwrap_or(Value::Null);
    if status >= 400 {
        let msg = data["error"].as_str().map(String::from).unwrap_or_else(|| format!("HTTP {status}"));
        return Err(msg + human.as_deref().unwrap_or(""));
    }
    Ok(data)
}
