//! Muse Code, Meta's coding agent, on the user's own Meta account (pay as you go or a subscription). Its `muse` binary,
//! from the official ACP registry, runs here as `muse acp`, an Agent Client Protocol server (see `acp.rs`). It signs in
//! with a device code on Meta's page and keeps the login in ~/.config/muse, shared with any other Muse Code on this PC;
//! Scout never sees it. A META_API_KEY in the environment wins over the login, as in the CLI.
//!
//! The binary is downloaded at sign-in and checked against the registry's hashes below. It runs its own tools: Scout
//! shows them and answers its permission requests. Sessions are kept in memory only (`--no-session-log`), since ACP
//! can't delete them and each turn is a new one.

use crate::acp::{Run, Server, browser_sign_in};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

pub use crate::kiro::Update;

/// The binary's version, from the ACP registry, and the build it's published under. It only changes with a Scout release.
const VERSION: &str = "1.4.25";
const BUILD: &str = "1.4.25-R9361.1";
/// Each platform's binary at that version and its SHA-256 from the registry. The download is the binary itself.
const PACKAGES: [(&str, &str); 6] = [
    ("muse-x86-windows.exe", "eb03512b06982dd02481fcf5f090442824d92ff6070607afe5c7228596f3b089"),
    ("muse-aarch64-windows.exe", "8d325fc949a7e8c525e52526f2b84d5885b5c6c5b9cffea726cd4b8d0ae695ba"),
    ("muse-aarch64-macos", "d8faeec8b3a2507125d97f1a79ae18781d254e8cd376f26531587fb6e043c27d"),
    ("muse-x86-macos", "fb02e24b14958ead92325550f4dfef914bb4c496b6c504588e90c1e56fb166b0"),
    ("muse-aarch64-linux", "8fe089115ef137879fca46986d55edf18d5d3ab9cfdb6441c67e9d1807b4108a"),
    ("muse-x86-linux", "c1b728fb9732503c5e1869e3ad2f2c9bdb5b2638fb4cf398d6e2c46aa6d8f94a"),
];
pub const PLAN_URL: &str = "https://dev.meta.ai/products/muse-code";
const NAME: &str = "Muse Code";

fn package() -> Result<(&'static str, &'static str), String> {
    let arch = if cfg!(target_arch = "aarch64") { "aarch64" } else { "x86" };
    let name = if cfg!(windows) {
        format!("muse-{arch}-windows.exe")
    } else if cfg!(target_os = "macos") {
        format!("muse-{arch}-macos")
    } else {
        format!("muse-{arch}-linux")
    };
    PACKAGES.iter().find(|p| p.0 == name).copied().ok_or_else(|| format!("Muse Code isn't available as {name}."))
}

fn root() -> PathBuf {
    crate::config::home().join("runtime").join("muse")
}

const EXE: &str = if cfg!(windows) { "muse.exe" } else { "muse" };

/// A folder only gets this name once it's complete, so one that exists can be used.
fn exe() -> PathBuf {
    root().join(VERSION).join(EXE)
}

pub fn installed() -> bool {
    exe().is_file()
}

pub fn remove_runtime() {
    let _ = std::fs::remove_dir_all(root());
}

fn unpack(file: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    std::fs::copy(file, to.join(EXE))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(to.join(EXE), std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// Downloads the binary (about 400 MB) unless it's there. The download must match the registry's hash.
pub fn ensure_runtime(progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    static INSTALLING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    if installed() {
        return Ok(());
    }
    let (name, want) = package()?;
    let url = format!("https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version={BUILD}&file={name}");
    crate::acp::install(NAME, &url, want, &root(), VERSION, &unpack, progress)
}

/// A folder for sessions that aren't about a project, such as listing models.
fn data_dir() -> Result<PathBuf, String> {
    crate::node::folder("muse-home")
}

/// `MUSE_EXPERIMENTAL_SDK_ENABLED=off` or another copy's gate would stop `muse acp`, so outside `MUSE_*` settings stay out.
fn is_outside_setting(name: &str) -> bool {
    name.to_uppercase().starts_with("MUSE_")
}

fn command() -> Command {
    let mut c = Command::new(exe());
    for (k, _) in std::env::vars_os() {
        if is_outside_setting(&k.to_string_lossy()) {
            c.env_remove(k);
        }
    }
    c.env("MUSE_EXPERIMENTAL_ACP", "on");
    c
}

fn open(cwd: &Path, tx: Sender<crate::acp::Msg>) -> Result<Server, String> {
    let mut c = command();
    c.args(["acp", "--no-session-log"]).current_dir(cwd);
    Server::open(c, NAME, tx)
}

/// Whether it can start a session, which it only does once signed in ("log in to Muse before opening a session").
fn can_start(server: &Server, cwd: &Path) -> bool {
    server.new_session(&cwd.to_string_lossy()).is_ok()
}

#[cfg(test)]
fn signed_in() -> bool {
    let Ok(cwd) = data_dir() else { return false };
    let (tx, _rx) = crate::acp::messages();
    let Ok(mut server) = open(&cwd, tx) else { return false };
    let on = can_start(&server, &cwd);
    server.stop();
    on
}

/// The page and code in the error `authenticate` gives a client that can't show a link: "This editor cannot show the
/// Muse login link: open <url> and enter the code <code> there." The login keeps running in the server after it.
fn device_code(error: &str) -> Option<(String, String)> {
    let start = error.find("https://")?;
    let url: String = error[start..].chars().take_while(|c| !c.is_whitespace()).collect();
    let code = error.split("enter the code ").nth(1)?.split_whitespace().next()?;
    Some((url, code.to_string()))
}

/// Signs out with the CLI's own `logout`, here and for any other Muse Code on this PC: they share the login.
pub fn sign_out() {
    if installed() {
        let mut c = command();
        c.arg("logout");
        crate::node::quietly(c);
    }
}

/// Downloads the binary, then has it sign in with a device code on Meta's page, unless it's signed in already. The server
/// that started the login has to stay up until it's done, so it's asked for a session until one opens.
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
                let method = browser_sign_in(&server.hello).ok_or("Muse Code didn't offer a way to sign in.")?;
                if let Err(e) = server.authenticate(&method, &cancel, &|url| send(Update::Page(url))) {
                    let (url, code) = device_code(&e).ok_or(e)?;
                    crate::oauth::open_browser(&url);
                    send(Update::Code { code, url });
                }
                let deadline = Instant::now() + Duration::from_secs(600);
                loop {
                    if can_start(&server, &cwd) {
                        return Ok(());
                    }
                    if cancel.load(Ordering::Relaxed) {
                        return Err(String::new());
                    }
                    if Instant::now() > deadline {
                        return Err("The sign-in timed out. Try again.".to_string());
                    }
                    std::thread::sleep(Duration::from_secs(3));
                }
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

/// What's left of the plan's five-hour and weekly allowances: the CLI's own `muse usage --json`, which starts no model
/// turn. The answer goes to `quota`.
pub fn fetch_limits() -> Result<(), String> {
    if !installed() {
        return Ok(());
    }
    let mut c = command();
    c.args(["usage", "--json"]).current_dir(data_dir()?).stdin(std::process::Stdio::null());
    crate::tools::no_window(&mut c);
    let out = c.output().map_err(|e| format!("Couldn't ask Muse Code for its limits: {e}"))?;
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|_| "Muse Code didn't say its limits.".to_string())?;
    crate::quota::record_muse(&v);
    Ok(())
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

/// Starts a session and sends `prompt`. Its modes are approval modes (see `acp::mode_for`); it has no plan mode, so Plan
/// and one-off answers refuse whatever its permission rules don't allow.
pub fn start(model: &str, cwd: &str, mode: &str, effort: &str, prompt: String, images: Vec<(String, String)>, quiet: bool) -> Result<Run, String> {
    let (tx, rx) = crate::acp::messages();
    let server = open(Path::new(cwd), tx.clone())?;
    crate::acp::start_with(server, tx, rx, "muse", NAME, model, cwd, mode, effort, prompt, images, quiet)
}

/// What Muse Code's error means for the user.
pub fn explain(message: &str) -> String {
    let m = message.to_lowercase();
    if ["log in to muse", "not logged in", "authentication required", "unauthorized", "401"].iter().any(|w| m.contains(w)) {
        return "Muse Code isn't signed in, or its sign-in has expired. Sign in under Settings > Providers.".into();
    }
    if ["rate limit", "quota", "429", "payment", "billing", "credit", "subscription", "usage limit", "paid plan", "insufficient"].iter().any(|w| m.contains(w)) {
        return format!("Your Muse Code plan or credit may have run out ({message}). Plans are at {PLAN_URL}. This chat is saved, so you can carry on by picking another provider in the model menu.");
    }
    format!("Muse Code: {message}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_platform_has_a_full_sha256() {
        assert!(BUILD.starts_with(VERSION));
        for (_, hash) in PACKAGES {
            assert_eq!(hash.len(), 64);
            assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert!(package().is_ok());
    }

    #[test]
    fn reads_the_device_code_from_the_sign_in_error() {
        let e = "This editor cannot show the Muse login link: open https://auth.meta.com/oauth/device/?code=CZGP-MTZS and enter the code CZGP-MTZS there.";
        assert_eq!(device_code(e), Some(("https://auth.meta.com/oauth/device/?code=CZGP-MTZS".into(), "CZGP-MTZS".into())));
        assert_eq!(device_code("a Muse login is already in progress"), None);
    }

    #[test]
    fn nothing_from_outside_turns_it_off() {
        assert!(is_outside_setting("MUSE_EXPERIMENTAL_SDK_ENABLED") && is_outside_setting("muse_experimental_acp"));
        assert!(!is_outside_setting("META_API_KEY") && !is_outside_setting("PATH"));
    }

    #[test]
    fn errors_say_what_to_do() {
        assert!(explain("log in to Muse before opening a session").contains("Settings > Providers"));
        assert!(explain("This premium model requires an active paid plan").contains(PLAN_URL));
        assert_eq!(explain("boom"), "Muse Code: boom");
    }

    /// Downloads the real binary into SCOUT_HOME and shows what it offers:
    /// `SCOUT_HOME=<temp> cargo test -- --ignored live_muse --nocapture`. Downloads about 400 MB. It uses the PC's own
    /// Muse login, if there is one.
    #[test]
    #[ignore]
    fn live_muse() {
        assert!(std::env::var("SCOUT_HOME").is_ok(), "set SCOUT_HOME so this doesn't touch the real install");
        ensure_runtime(&mut |_, _| {}).unwrap();
        assert!(installed());
        let cwd = data_dir().unwrap();
        let (tx, _rx) = crate::acp::messages();
        let mut server = open(&cwd, tx).unwrap();
        println!("initialize: {}", server.hello);
        assert_eq!(browser_sign_in(&server.hello).as_deref(), Some("muse-login"));
        server.stop();
        if signed_in() {
            println!("models: {:?}", list_models());
        }
    }
}
