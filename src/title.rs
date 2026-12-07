//! Chat titles written by the model. It runs as its own one-shot request on the first message of a chat: the chat's
//! history is not sent and the answer is not added to it, so the chat itself never sees this step. A CLI provider that
//! titles its own session (Claude Code, Codex, OpenCode, Copilot…) wins over it: see `from_agent`.

use crate::api::{ChatRequest, Content, Message};
use crate::config::Config;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

const SYSTEM: &str = "Write a short title for a chat that starts with the message you are given. Use 2 to 6 words, plain text, \
no quotes, no trailing punctuation, in the same language as the message. Reply with the title only.";

/// The model's title for a chat that starts with `first`, or None when the request fails or gives nothing usable.
pub fn generate(cfg: &Config, first: &str) -> Option<String> {
    let text: String = first.chars().take(2000).collect();
    let messages = [Message::System { content: SYSTEM.into() }, Message::User { content: Content::Text(text) }];
    let req = ChatRequest { model: &cfg.model, messages: &messages, tools: None, tool_choice_none: false, temperature: Some(0.2), effort: None, parallel_tool_calls: None };
    let cancel = Arc::new(AtomicBool::new(false));
    let reply = crate::api::stream_chat(cfg, req, &mut |_| {}, &cancel).ok()?;
    clean(&reply.content)
}

/// A title a CLI gave its session (ACP's `session_info_update`, Copilot's `session.title_changed`), or None when it's
/// only the start of the prompt Scout sent, which Codex and Claude Code send until their model has written one.
pub fn from_agent(title: &str, prompt: &str) -> Option<String> {
    let squash = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let stem = squash(title.trim().trim_end_matches(['…', '.']));
    if ["new session", "new chat", "new conversation", "untitled"].contains(&stem.as_str()) || squash(prompt).starts_with(&stem) {
        return None;
    }
    clean(title)
}

/// One line, no wrapping quotes, at most 80 characters.
fn clean(raw: &str) -> Option<String> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let t = line.trim_matches(|c: char| c == '"' || c == '\'' || c == '`' || c == '*' || c == '#').trim().trim_end_matches(['.', ':', ';']).trim();
    let t: String = t.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    (!t.is_empty()).then_some(t)
}

#[cfg(test)]
mod tests {
    use super::{clean, from_agent};

    #[test]
    fn cleans_the_reply() {
        assert_eq!(clean("\"Fix the login bug.\"\n").as_deref(), Some("Fix the login bug"));
        assert_eq!(clean("  \n  **Build a snake game**  ").as_deref(), Some("Build a snake game"));
        assert_eq!(clean(" \n ").as_deref(), None);
    }

    #[test]
    fn skips_titles_that_echo_the_prompt() {
        let prompt = "<response_language>\nEnglish</response_language>\n\nUser: why does   the login page crash on submit?";
        assert_eq!(from_agent("Login page crash on submit", prompt).as_deref(), Some("Login page crash on submit"));
        assert_eq!(from_agent("<response_language> English</response_language> User: why does the…", prompt), None);
        assert_eq!(from_agent("New session", prompt), None);
        assert_eq!(from_agent("  ", prompt), None);
    }
}
