//! The most one Code chat message may carry before it's sent. The server (src/lib/prompt-limits.ts) holds every request
//! to its own, larger limits; the composer shows the same number (gui/ui/src/limits.ts).

/// Typed text in one message.
pub const MAX_PROMPT_CHARS: usize = 100_000;
/// Attached file contents put into one message, in all. Files past it go in by name only, for the view tool.
pub const MAX_ATTACHED_BYTES: u64 = 250_000;
/// Images attached to one message.
pub const MAX_IMAGES: usize = 10;

/// Why this text is too long to send, or None.
pub fn prompt_too_long(text: &str) -> Option<String> {
    let n = text.chars().count();
    (n > MAX_PROMPT_CHARS).then(|| format!("That message is too long ({n} characters; the most is {MAX_PROMPT_CHARS}). Shorten it, or attach the text as a file."))
}
