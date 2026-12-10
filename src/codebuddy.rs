//! Tencent CodeBuddy Code, on the user's own CodeBuddy account. Its CLI (`@tencent-ai/codebuddy-code`, as the official ACP
//! registry lists it) runs here with `--acp` as an Agent Client Protocol server (see `acp.rs`). It comes from npm, pinned
//! by `src/npm/codebuddy/package-lock.json`, and runs on Scout's own Node: see `node.rs`. It signs in through the browser
//! by itself (Google or GitHub) and keeps the login, shared with any other CodeBuddy on this PC; Scout never sees it.
//!
//! It runs its own tools: Scout shows them and answers its permission requests.

use crate::acp::{Run, Server, browser_sign_in};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;

pub use crate::kiro::Update;

pub const PLAN_URL: &str = "https://www.codebuddy.ai/";
const NAME: &str = "CodeBuddy";

static AGENT: crate::node::Agent = crate::node::Agent {
    name: NAME,
    folder: "codebuddy",
    // The CLI's version, from the ACP registry. It only changes with a Scout release.
    version: "2.189.0",
    package_json: include_str!("npm/codebuddy/package.json"),
    lock: include_str!("npm/codebuddy/package-lock.json"),
    entry: "node_modules/@tencent-ai/codebuddy-code/bin/codebuddy",
};

pub fn installed() -> bool {
    AGENT.installed()
}

pub fn ensure_runtime(progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    AGENT.ensure(progress)
}

pub fn remove_runtime() {
    AGENT.remove();
}

/// A folder for sessions that aren't about a project, such as listing models.
fn data_dir() -> Result<PathBuf, String> {
    crate::node::folder("codebuddy-home")
}

fn open(cwd: &Path, tx: Sender<crate::acp::Msg>) -> Result<Server, String> {
    let mut c = AGENT.command();
    c.arg("--acp").current_dir(cwd);
    Server::open(c, NAME, tx)
}

/// Whether the server can start a session, which it only does once signed in.
fn can_start(server: &Server, cwd: &Path) -> bool {
    match server.new_session(&cwd.to_string_lossy()) {
        Ok(s) => {
            server.delete_session(&s);
            true
        }
        Err(_) => false,
    }
}

/// The way to sign in through the browser among the ones it offers: "external" is CodeBuddy's own, through Google or
/// GitHub. Tencent's internal and self-hosted ones are for their staff and enterprise installs.
fn sign_in_method(hello: &Value) -> Option<String> {
    let offered = crate::acp::auth_methods(hello);
    if offered.iter().any(|m| m.0 == "external") {
        return Some("external".into());
    }
    browser_sign_in(hello).filter(|m| !["internal", "iOA", "selfhosted"].contains(&m.as_str()))
}

/// Signs out here and for any other CodeBuddy on this PC: they share the login.
pub fn sign_out() {
    if installed() {
        let mut c = AGENT.command();
        c.arg("logout");
        crate::node::quietly(c);
    }
}

/// Installs the CLI, then has it sign in through the browser, unless it's signed in already.
pub fn sign_in(cancel: Arc<AtomicBool>, send: impl Fn(Update) + Send + 'static) {
    std::thread::spawn(move || {
        let run = || -> Result<(), String> {
            ensure_runtime(&mut |done, total| send(Update::Progress { done, total }))?;
            if cancel.load(Ordering::Relaxed) {
                return Err(String::new());
            }
            send(Update::Waiting);
            let cwd = data_dir()?;
            let (tx, _rx) = crate::acp::messages();
            let mut server = open(&cwd, tx)?;
            let result = (|| {
                if can_start(&server, &cwd) {
                    return Ok(());
                }
                let method = sign_in_method(&server.hello).ok_or("CodeBuddy didn't offer a sign-in through the browser.")?;
                server.authenticate(&method, &cancel, &|url| send(Update::Page(url)))?;
                if can_start(&server, &cwd) { Ok(()) } else { Err("CodeBuddy didn't accept the sign-in. Try again.".to_string()) }
            })();
            server.stop();
            result
        };
        match run() {
            Ok(()) => send(Update::Done),
            Err(e) => send(Update::Failed(e)),
        }
    });
}

/// The models this account may pick, or why they can't be told.
pub fn list_models() -> Result<Vec<(String, String)>, String> {
    if !installed() {
        return Ok(vec![]);
    }
    let cwd = data_dir()?;
    let (tx, _rx) = crate::acp::messages();
    crate::acp::list_models_on(open(&cwd, tx)?, NAME, &cwd.to_string_lossy())
}

/// Starts a session and sends `prompt`. `quiet` is a one-off answer, which runs in its plan mode.
pub fn start(model: &str, cwd: &str, mode: &str, effort: &str, prompt: String, images: Vec<(String, String)>, quiet: bool) -> Result<Run, String> {
    let (tx, rx) = crate::acp::messages();
    let server = open(Path::new(cwd), tx.clone())?;
    crate::acp::start_with(server, tx, rx, "codebuddy", NAME, model, cwd, mode, effort, prompt, images, quiet)
}

/// What CodeBuddy's error means for the user.
pub fn explain(message: &str) -> String {
    let m = message.to_lowercase();
    if ["authentication required", "not logged in", "not authenticated", "unauthorized", "401", "login"].iter().any(|w| m.contains(w)) {
        return "CodeBuddy isn't signed in, or its sign-in has expired. Sign in under Settings > Providers.".into();
    }
    if ["rate limit", "quota", "429", "credit", "insufficient", "usage limit", "billing"].iter().any(|w| m.contains(w)) {
        return format!("Your CodeBuddy credits may have run out ({message}). Plans are at {PLAN_URL}. This chat is saved, so you can carry on by picking another provider in the model menu.");
    }
    format!("CodeBuddy: {message}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn signs_in_through_its_own_browser_login() {
        let hello = json!({"authMethods": [{"id": "internal", "name": "internal"}, {"id": "external", "name": "Login with Google/Github"}]});
        assert_eq!(sign_in_method(&hello).as_deref(), Some("external"));
        let staff_only = json!({"authMethods": [{"id": "iOA", "name": "iOA"}]});
        assert_eq!(sign_in_method(&staff_only), None);
    }

    #[test]
    fn errors_say_what_to_do() {
        assert!(explain("Authentication required").contains("Settings > Providers"));
        assert!(explain("429 rate limit exceeded").contains(PLAN_URL));
        assert_eq!(explain("boom"), "CodeBuddy: boom");
    }
}
