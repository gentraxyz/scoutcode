//! Freebuff, Codebuff's free coding agent (paid for by ads), on the user's own Freebuff account. Its CLI only has a
//! terminal UI, so Scout runs it through `Scout.exe freebuff-acp` (`freebuff_acp.rs`), which drives that UI and speaks
//! the Agent Client Protocol to the rest of Scout. Freebuff gave Scout written permission for this.
//!
//! The CLI is downloaded at sign-in and checked against the hashes its npm package lists. Its login, settings and chats
//! are in ~/.scoutcode/runtime/freebuff-home (`FREEBUFF_CONFIG_DIR`), apart from any other Freebuff on this PC. It runs
//! its own tools without asking: Scout shows them. Freebuff checks for scripted use, so only messages the user sends
//! go to it: never a one-off answer of Scout's own (titles, compaction, reviews), and never Plan mode, which it can't
//! keep to.

use crate::acp::{Run, Server};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub use crate::kiro::Update;

/// The CLI's version, from npm's `freebuff` package. It only changes with a Scout release.
const VERSION: &str = "0.2.38";
/// Each platform's archive at that version and its SHA-256, from `binaryChecksums` in that package's package.json.
/// Windows on Arm runs the x64 build through emulation.
const PACKAGES: [(&str, &str); 5] = [
    ("freebuff-win32-x64.tar.gz", "7a122a37dd18342e21de7d3b9d1566ea5bc7f7f71ae35e8ecd184972eab548e8"),
    ("freebuff-darwin-arm64.tar.gz", "e546fab25f8459f2d7dd3f96616dfcb5eab8a878314fd477a3fc01a2c7d6d23e"),
    ("freebuff-darwin-x64.tar.gz", "ea15a5aba574b44495bb9f9e04c48a47abd445d45b55cb7ece26c15c15e8c379"),
    ("freebuff-linux-arm64.tar.gz", "cd68e2e41295578a545cd020437fb913cfb6e9aac247319156759985939b270f"),
    ("freebuff-linux-x64.tar.gz", "0712b3653a0c06bb0bd1aa9b78dee51982a29b2edd5cff2f1c1007ce7a355e13"),
];
pub const PLAN_URL: &str = "https://freebuff.com/plans";
const NAME: &str = "Freebuff";

fn package() -> Result<(&'static str, &'static str), String> {
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let name = if cfg!(windows) {
        "freebuff-win32-x64.tar.gz".to_string()
    } else if cfg!(target_os = "macos") {
        format!("freebuff-darwin-{arch}.tar.gz")
    } else {
        format!("freebuff-linux-{arch}.tar.gz")
    };
    PACKAGES.iter().find(|p| p.0 == name).copied().ok_or_else(|| format!("Freebuff isn't available as {name}."))
}

fn root() -> PathBuf {
    crate::config::home().join("runtime").join("freebuff")
}

/// A folder only gets this name once it's complete, so one that exists can be used.
fn exe() -> PathBuf {
    root().join(VERSION).join(if cfg!(windows) { "freebuff.exe" } else { "freebuff" })
}

pub fn installed() -> bool {
    exe().is_file()
}

pub fn remove_runtime() {
    let _ = std::fs::remove_dir_all(root());
}

/// Downloads the CLI (about 50 MB, 125 MB unpacked) unless it's there. The download must match its hash.
pub fn ensure_runtime(progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    static INSTALLING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    if installed() {
        return Ok(());
    }
    let (name, want) = package()?;
    let url = format!("https://codebuff.com/api/releases/download/{VERSION}/{name}");
    crate::acp::install(NAME, &url, want, &root(), VERSION, &|file, to| crate::devin::unpack(file, name, to), progress)
}

/// Freebuff's own folder: its login, settings and chats.
pub fn home() -> PathBuf {
    crate::config::home().join("runtime").join("freebuff-home")
}

pub fn signed_in() -> bool {
    crate::freebuff_acp::signed_in(&home())
}

fn command(exe: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(exe);
    c.env("FREEBUFF_CONFIG_DIR", home());
    c
}

/// Forgets the login. It's Scout's own, so no other Freebuff on this PC is signed out.
pub fn sign_out() {
    let _ = std::fs::remove_file(home().join("credentials.json"));
}

/// The sign-in page `freebuff login` prints.
fn login_url(line: &str) -> Option<String> {
    let line = line.trim();
    (line.starts_with("https://freebuff.com/login?") || line.starts_with("https://www.freebuff.com/login?")).then(|| line.to_string())
}

/// Downloads the CLI, then has `freebuff login` sign in through the browser, unless it's signed in already.
pub fn sign_in(cancel: Arc<AtomicBool>, send: impl Fn(Update) + Send + 'static) {
    std::thread::spawn(move || {
        let run = || -> Result<(), String> {
            ensure_runtime(&mut |done, total| send(Update::Progress { done, total }))?;
            if signed_in() {
                return Ok(());
            }
            send(Update::Waiting);
            std::fs::create_dir_all(home()).map_err(|e| e.to_string())?;
            let mut c = command(exe());
            c.arg("login").current_dir(home()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
            crate::tools::no_window(&mut c);
            let mut child = c.spawn().map_err(|e| format!("Couldn't start Freebuff: {e}"))?;
            crate::tools::contain(child.id());
            let out = child.stdout.take().ok_or("Freebuff has no output.")?;
            let (pages, page) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                for url in std::io::BufReader::new(out).lines().map_while(Result::ok).filter_map(|l| login_url(&l)) {
                    let _ = pages.send(url);
                }
            });
            let deadline = Instant::now() + Duration::from_secs(600);
            let result = loop {
                if let Ok(url) = page.try_recv() {
                    crate::oauth::open_browser(&url);
                    send(Update::Code { code: String::new(), url });
                }
                if let Ok(Some(_)) = child.try_wait() {
                    break if signed_in() { Ok(()) } else { Err("Freebuff didn't finish signing in. Try again.".to_string()) };
                }
                if cancel.load(Ordering::Relaxed) {
                    break Err(String::new());
                }
                if Instant::now() > deadline {
                    break Err("The sign-in timed out. Try again.".to_string());
                }
                std::thread::sleep(Duration::from_millis(300));
            };
            crate::tools::kill_tree(&mut child);
            let _ = child.wait();
            result
        };
        match run() {
            Ok(()) => send(Update::Done),
            Err(e) => send(Update::Failed(e)),
        }
    });
}

/// The model list last read from Freebuff's picker, as {"at": ms, "models": [[name, row]]}.
fn models_file() -> PathBuf {
    home().join("scout-models.json")
}

fn cached_models() -> Option<(u64, Vec<(String, String)>)> {
    let v: serde_json::Value = serde_json::from_slice(&std::fs::read(models_file()).ok()?).ok()?;
    let rows = serde_json::from_value(v.get("models")?.clone()).ok()?;
    Some((v.get("at")?.as_u64()?, rows))
}

/// Freebuff's models, by the names its picker shows, which is how a turn picks one. Its catalog comes from its server
/// behind a device key, so Scout reads the picker itself (`freebuff_acp::list_models`, which sends nothing), at most
/// once a day; in between, and when Freebuff is busy, the list from last time.
pub fn list_models() -> Result<Vec<(String, String)>, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let cached = cached_models();
    if let Some((at, rows)) = &cached {
        if now.saturating_sub(*at) < 24 * 3600 * 1000 && !rows.is_empty() {
            return Ok(rows.iter().map(|(n, _)| (n.clone(), n.clone())).collect());
        }
    }
    if !installed() || !signed_in() {
        return Ok(vec![]);
    }
    match crate::freebuff_acp::list_models(&exe(), &home()) {
        Ok(rows) => {
            let _ = std::fs::write(models_file(), serde_json::json!({"at": now, "models": rows}).to_string());
            Ok(rows.into_iter().map(|(n, _)| (n.clone(), n)).collect())
        }
        Err(e) => cached.map(|(_, rows)| rows.into_iter().map(|(n, _)| (n.clone(), n)).collect()).ok_or(e),
    }
}

/// Whether a model spends no Freebucks, by what its row in the picker says: rows that cost something name a price, a
/// daily cap or a plan.
pub fn is_free(name: &str) -> bool {
    let row = cached_models().and_then(|(_, rows)| rows.into_iter().find(|r| r.0 == name).map(|r| r.1.to_lowercase())).unwrap_or_default();
    !row.is_empty() && !["freebucks", "paid plan", "per day", "a day", "session", "plan only"].iter().any(|w| row.contains(w))
}

fn open(cwd: &Path, tx: std::sync::mpsc::Sender<crate::acp::Msg>) -> Result<Server, String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut c = command(me);
    c.arg("freebuff-acp").arg(exe()).current_dir(cwd);
    Server::open(c, NAME, tx)
}

/// Why a message can't go to Freebuff: only what the user sent does, and it can't keep to Plan mode's read-only.
fn refused(mode: &str, quiet: bool) -> Option<&'static str> {
    if quiet {
        return Some("Freebuff only answers the messages you send, so Scout doesn't use it for its own requests. Pick another provider for this.");
    }
    (mode == "plan").then_some("Freebuff can't work read-only, so Plan mode doesn't run on it. Switch to another mode, or pick another provider.")
}

/// Where the adapter writes which Freebuff chat a Scout chat's turn used.
fn report_file(scout_chat: &str) -> PathBuf {
    home().join("scout-chats").join(scout_chat.replace(['/', '\\', '.'], "_"))
}

/// Starts a turn of Scout chat `scout_chat`: a new Freebuff chat with `prompt`, or with `chat`, the chat it carries on
/// (`--continue`). The effort isn't set: Freebuff's own default for the model stands.
#[allow(clippy::too_many_arguments)]
pub fn start_in(scout_chat: &str, chat: Option<&str>, model: &str, cwd: &str, mode: &str, _effort: &str, prompt: String, images: Vec<(String, String)>, quiet: bool) -> Result<Run, String> {
    if let Some(why) = refused(mode, quiet) {
        return Err(why.into());
    }
    if !installed() {
        ensure_runtime(&mut |_, _| {})?;
    }
    let (tx, rx) = crate::acp::messages();
    let server = open(Path::new(cwd), tx.clone())?;
    let report = report_file(scout_chat);
    let _ = std::fs::remove_file(&report);
    let meta = serde_json::json!({"freebuff": {"chat": chat, "report": report}});
    let wait = Duration::from_secs(30);
    let started = (|| -> Result<serde_json::Value, String> {
        let new = server.new_session_with(cwd, meta)?;
        let session = new.get("sessionId").cloned().ok_or("Freebuff didn't start a session.")?;
        if model != "auto" {
            server.set_model(&new, model, wait)?;
        }
        Ok(session)
    })();
    match started {
        Ok(session) => Ok(Run::begin(server, session, tx, rx, prompt, images)),
        Err(e) => {
            let mut server = server;
            server.stop();
            Err(e)
        }
    }
}

pub fn start(model: &str, cwd: &str, mode: &str, effort: &str, prompt: String, images: Vec<(String, String)>, quiet: bool) -> Result<Run, String> {
    start_in("", None, model, cwd, mode, effort, prompt, images, quiet)
}

/// The Freebuff chat Scout chat `scout_chat`'s last turn used, to carry on next turn.
pub fn last_chat(scout_chat: &str) -> Option<String> {
    std::fs::read_to_string(report_file(scout_chat)).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// What Freebuff's error means for the user.
pub fn explain(message: &str) -> String {
    let m = message.to_lowercase();
    if ["authentication required", "isn't signed in", "not logged in", "unauthorized", "401"].iter().any(|w| m.contains(w)) {
        return "Freebuff isn't signed in, or its sign-in has expired. Sign in under Settings > Providers.".into();
    }
    if message.starts_with("Freebuff") {
        return message.to_string();
    }
    if ["rate limit", "429", "freebucks", "session limit", "sessions a day", "hours", "out of"].iter().any(|w| m.contains(w)) {
        return format!("Freebuff's free limits may have run out ({message}). See {PLAN_URL}. This chat is saved, so you can carry on by picking another provider in the model menu.");
    }
    format!("Freebuff: {message}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_platform_has_a_full_sha256() {
        for (name, hash) in PACKAGES {
            assert!(name.starts_with("freebuff-") && name.ends_with(".tar.gz"));
            assert_eq!(hash.len(), 64);
            assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert!(package().is_ok());
    }

    #[test]
    fn the_login_page_is_found() {
        assert_eq!(login_url("https://freebuff.com/login?auth_code=abc&cli_flow=1").as_deref(), Some("https://freebuff.com/login?auth_code=abc&cli_flow=1"));
        assert!(login_url("Open this URL in your browser to log in:").is_none());
        assert!(login_url("https://evil.example/login?x").is_none());
    }

    #[test]
    fn only_the_users_own_messages_go_to_it() {
        assert!(refused("default", true).is_some());
        assert!(refused("plan", false).is_some());
        assert!(refused("yolo", false).is_none() && refused("default", false).is_none());
    }

    #[test]
    fn errors_say_what_to_do() {
        assert!(explain("Authentication required: Freebuff isn't signed in.").contains("Settings > Providers"));
        assert!(explain("429 rate limit").contains(PLAN_URL));
        assert_eq!(explain("boom"), "Freebuff: boom");
        assert!(explain("Freebuff is already open somewhere else on this account").starts_with("Freebuff is already"));
    }

    /// Downloads the real CLI into SCOUT_HOME: `SCOUT_HOME=<temp> cargo test -- --ignored live_freebuff_install --nocapture`.
    #[test]
    #[ignore]
    fn live_freebuff_install() {
        assert!(std::env::var("SCOUT_HOME").is_ok(), "set SCOUT_HOME so this doesn't touch the real install");
        ensure_runtime(&mut |_, _| {}).unwrap();
        assert!(installed());
        let out = Command::new(exe()).arg("--version").output().unwrap();
        println!("{}", String::from_utf8_lossy(&out.stdout));
        assert!(String::from_utf8_lossy(&out.stdout).contains(VERSION));
    }
}
