//! Stream relays for ScoutCode's chats (epsilon/RELAY.md, the site's src/lib/relay.ts).
//!
//! scoutcode.dev is on shared hosting that lets only a few requests through at once, and a chat answer can stream for
//! minutes. So chats for ScoutCode go to a relay on an Epsilon server, which streams the answer from Gentra and asks the
//! site only short questions (who is asking, what it cost). The relay answers in the same OpenAI shape, so nothing else
//! in the app changes.
//!
//! When a relay can't take a request (it answers 503 with `x-scout-relay-fallback: 1`, it isn't reachable, or
//! Cloudflare answers for it because the tunnel is down), the same request goes to scoutcode.dev itself, and that relay
//! is skipped for a couple of minutes. A relay only refuses before anything was charged, so sending it again is safe.
//!
//! `SCOUT_RELAY` overrides the list for testing: `off`, or comma-separated base URLs (`http://127.0.0.1:3000/relay/v1`).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The relays, tried in order. More Epsilon nodes go here (RELAY.md, "More than one node").
const RELAYS: &[&str] = &["https://epsilon.scoutcode.dev/relay/v1"];
/// Only ScoutCode's own API goes through a relay; teams' routes (/v1/team/…) and other providers don't.
const SCOUTCODE: &str = "https://scoutcode.dev/v1";
/// How long a relay that couldn't take a request is skipped.
const DOWN_FOR: Duration = Duration::from_secs(120);

fn relays() -> &'static [&'static str] {
    static LIST: OnceLock<Vec<&'static str>> = OnceLock::new();
    LIST.get_or_init(|| match std::env::var("SCOUT_RELAY").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        Some(v) if v.eq_ignore_ascii_case("off") => Vec::new(),
        Some(v) => v.split(',').map(|s| &*Box::leak(s.trim().trim_end_matches('/').to_string().into_boxed_str())).filter(|s| !s.is_empty()).collect(),
        None => RELAYS.to_vec(),
    })
}

fn down() -> &'static Mutex<HashMap<&'static str, Instant>> {
    static DOWN: OnceLock<Mutex<HashMap<&'static str, Instant>>> = OnceLock::new();
    DOWN.get_or_init(Default::default)
}

/// Whether `base_url` is ScoutCode's own API on the site (not a relay, a team's route or another provider).
pub fn is_scoutcode(base_url: &str) -> bool {
    base_url.trim_end_matches('/') == SCOUTCODE
}

/// The relay to send a chat for `base_url` to, or None to send it to `base_url` itself.
pub fn pick(base_url: &str) -> Option<&'static str> {
    if !is_scoutcode(base_url) {
        return None;
    }
    let down = down().lock().unwrap();
    relays().iter().copied().find(|r| down.get(r).is_none_or(|t| t.elapsed() >= DOWN_FOR))
}

/// Skip `relay` for a while: it couldn't take a request.
pub fn mark_down(relay: &str) {
    if let Some(r) = relays().iter().copied().find(|r| *r == relay) {
        down().lock().unwrap().insert(r, Instant::now());
    }
}

/// Whether a relay's answer means "send it to the site instead". Only answers from before anything was charged: the
/// relay's own refusal, or an error from in front of it (no relay header: Cloudflare with the tunnel down, or a server
/// without the relay yet).
pub fn refused(res: &ureq::http::Response<ureq::Body>) -> bool {
    if res.headers().contains_key("x-scout-relay-fallback") {
        return true;
    }
    let status = res.status().as_u16();
    !res.headers().contains_key("x-scout-relay") && matches!(status, 404 | 405 | 502 | 503 | 504 | 520..=530)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_scoutcodes_own_api_goes_through_a_relay() {
        assert_eq!(pick("https://scoutcode.dev/v1/team/openrouter"), None);
        assert_eq!(pick("https://openrouter.ai/api/v1"), None);
        if std::env::var("SCOUT_RELAY").is_err() {
            assert_eq!(pick("https://scoutcode.dev/v1"), Some(RELAYS[0]));
            mark_down(RELAYS[0]);
            assert_eq!(pick("https://scoutcode.dev/v1"), None);
        }
    }

    #[test]
    fn a_relay_refuses_only_before_it_answers() {
        let res = |status: u16, headers: &[(&str, &str)]| {
            let mut b = ureq::http::Response::builder().status(status);
            for (k, v) in headers {
                b = b.header(*k, *v);
            }
            b.body(ureq::Body::builder().data("")).unwrap()
        };
        assert!(refused(&res(503, &[("x-scout-relay", "epsilon-1"), ("x-scout-relay-fallback", "1")])));
        assert!(refused(&res(530, &[])));
        assert!(refused(&res(404, &[])));
        assert!(!refused(&res(200, &[("x-scout-relay", "epsilon-1")])));
        // The site's own answers through the relay (out of money, a model it can't use) go to the user as they are.
        assert!(!refused(&res(402, &[("x-scout-relay", "epsilon-1")])));
        assert!(!refused(&res(503, &[("x-scout-relay", "epsilon-1")])));
    }
}
