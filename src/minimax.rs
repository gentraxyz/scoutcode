//! MiniMax Code, on the user's own MiniMax account. Its CLI (`@minimax-ai/code`) runs here as `mcode acp`, an Agent
//! Client Protocol server (see `acp.rs`). The official ACP registry lists a launcher for it, `@minimax-ai/code-acp`,
//! which installs whichever CLI it's told to when it first runs; Scout installs the CLI itself instead, from npm,
//! pinned by `src/npm/minimax/package-lock.json`, to run on Scout's own Node: see `node.rs`. The one thing the CLI
//! needs that npm only gets by running an install script is better-sqlite3's compiled binding, so Scout downloads that
//! from better-sqlite3's own release, checked against the hashes below.
//!
//! It signs in with its own `mcode login`, which opens the browser, and keeps the login; Scout never sees it. Its
//! sign-in, settings and sessions are in a folder only Scout's copy uses (`MINIMAX_DATA_DIR`), apart from any other
//! MiniMax Code on this PC. It runs its own tools: Scout shows them and answers its permission requests.

use crate::acp::{Run, Server, modes_of, options_of};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::Sender;
use std::time::Duration;

pub use crate::kiro::Update;

pub const PLAN_URL: &str = "https://agent.minimax.io/docs/code/account/usage";
const NAME: &str = "MiniMax Code";
/// The accounts `mcode login` signs in to. Mainland China's ("cn") are a separate service.
const REGION: &str = "global";
/// Its sign-in, settings and sessions, under `~/.scoutcode/runtime`: Scout's alone.
const HOME: &str = "minimax-home";

static AGENT: crate::node::Agent = crate::node::Agent {
    name: NAME,
    folder: "minimax",
    // The CLI's version. It only changes with a Scout release.
    version: "0.8.0",
    package_json: include_str!("npm/minimax/package.json"),
    lock: include_str!("npm/minimax/package-lock.json"),
    entry: "node_modules/@minimax-ai/code/cli.js",
};

/// better-sqlite3's version in the lockfile, and the ABI (`process.versions.modules`) of `node.rs`'s Node 24.
const SQLITE: &str = "12.11.1";
const ABI: &str = "137";
/// Each platform's binding for that version and ABI on better-sqlite3's GitHub release, and its SHA-256 (the
/// release's `digest`).
const BINDINGS: [(&str, &str); 6] = [
    ("win32-x64", "4ee5e653174d6ddd301605d351798cdae2613da06c4f37ecdce263021fcf1255"),
    ("win32-arm64", "a6d712a918ece580882f83aee8c02d37c8841036eef68d208d71eb255d041e80"),
    ("darwin-arm64", "6eaefc8a9c088fea873365f7db2c0f89be6ea021ede62f6a71832f5130826a93"),
    ("darwin-x64", "f9fe570a2ef7d6069196dd595f49bc8592574963dd1f249dcaa8878626773fc9"),
    ("linux-x64", "99c43785639d5d3690c396ba245ee680ac8b469a46b19233a3546f0eb7f8e312"),
    ("linux-arm64", "60da4cbe1b1714c8db62f2ee71a9928cde5303dab57bde14c02debd12a784439"),
];

/// What a new copy starts with: it asks first, and its data contribution is off.
const SETTINGS: &str = "permissionMode: default\ndataContribution:\n  enabled: false\n";

fn sqlite_package() -> Result<(&'static str, &'static str), String> {
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let name = format!("{}-{arch}", if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" });
    BINDINGS.iter().find(|p| p.0 == name).copied().ok_or_else(|| format!("MiniMax Code isn't available for {name}."))
}

/// Where better-sqlite3 looks for its binding.
fn binding() -> PathBuf {
    AGENT.dir().join("node_modules/better-sqlite3/build/Release/better_sqlite3.node")
}

pub fn installed() -> bool {
    AGENT.installed() && binding().is_file()
}

/// Installs the CLI, then the binding it can't start a session without. The binding must match the hash above.
pub fn ensure_runtime(progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    static INSTALLING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    AGENT.ensure(progress)?;
    let _one_at_a_time = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    if binding().is_file() {
        return Ok(());
    }
    let (platform, want) = sqlite_package()?;
    let name = format!("better-sqlite3-v{SQLITE}-node-v{ABI}-{platform}.tar.gz");
    let url = format!("https://github.com/WiseLibs/better-sqlite3/releases/download/v{SQLITE}/{name}");
    let root = crate::config::home().join("runtime").join("minimax-sqlite");
    crate::acp::install(NAME, &url, want, &root, SQLITE, &|file, to| crate::devin::unpack(file, &name, to), progress)?;
    // It only gets its name once it's whole, since the name is what says it's installed.
    let (to, part) = (binding(), binding().with_extension("part"));
    let placed = (|| {
        std::fs::create_dir_all(to.parent().unwrap_or(&to))?;
        std::fs::copy(root.join(SQLITE).join("build/Release/better_sqlite3.node"), &part)?;
        std::fs::rename(&part, &to)
    })();
    let _ = std::fs::remove_dir_all(&root);
    placed.map_err(|e| format!("Couldn't install {NAME}: {e}"))
}

pub fn home() -> PathBuf {
    crate::config::home().join("runtime").join(HOME)
}

/// Deletes the CLI, with the sign-in and sessions of Scout's copy.
pub fn remove_runtime() {
    AGENT.remove();
    let _ = std::fs::remove_dir_all(home());
}

/// A folder for sessions that aren't about a project, such as listing models.
fn data_dir() -> Result<PathBuf, String> {
    crate::node::folder("minimax-work")
}

/// Another copy's settings and keys stay with it: a key in `MCODE_PROVIDER_API_KEY` would bill per token instead of
/// the sign-in, and `MINIMAX_DATA_DIR` or its older names would run this copy on another one's settings.
fn is_outside_setting(name: &str) -> bool {
    let name = name.to_uppercase();
    ["MCODE_", "MINIMAX_", "MAVIS_", "__MAVIS_", "AGENTARCHON_"].iter().any(|p| name.starts_with(p))
}

/// The CLI with its own folder, and nothing from another copy. A new folder gets `SETTINGS`.
fn command() -> Command {
    let mut c = AGENT.command();
    let home = home();
    let settings = home.join("config.yaml");
    if !settings.exists() {
        let _ = std::fs::create_dir_all(&home).and_then(|_| std::fs::write(&settings, SETTINGS));
    }
    for (k, _) in std::env::vars_os() {
        if is_outside_setting(&k.to_string_lossy()) {
            c.env_remove(k);
        }
    }
    c.env("MINIMAX_DATA_DIR", &home);
    c
}

fn open(cwd: &Path, tx: Sender<crate::acp::Msg>) -> Result<Server, String> {
    let mut c = command();
    c.arg("acp").current_dir(cwd);
    Server::open(c, NAME, tx)
}

/// Whether it can start a session, which it only does once signed in. It has no call to delete a session, so the one
/// this makes stays in its history, empty.
pub fn signed_in() -> bool {
    let Ok(cwd) = data_dir() else { return false };
    let (tx, _rx) = crate::acp::messages();
    let Ok(mut server) = open(&cwd, tx) else { return false };
    let on = server.new_session(&cwd.to_string_lossy()).is_ok();
    server.stop();
    on
}

/// Signs Scout's copy out with the CLI's own `logout`, which also opens MiniMax's sign-out page in the browser.
pub fn sign_out() {
    if installed() {
        let mut c = command();
        c.args(["logout", "--region", REGION]);
        crate::node::quietly(c);
    }
    let _ = std::fs::remove_dir_all(home().join("auth"));
}

/// Installs the CLI, then runs its `login`, which opens MiniMax's sign-in page, unless it's signed in already.
pub fn sign_in(cancel: Arc<AtomicBool>, send: impl Fn(Update) + Clone + Send + 'static) {
    use crate::node::Update as Login;
    crate::node::sign_in(
        NAME,
        ensure_runtime,
        signed_in,
        || {
            let mut c = command();
            c.args(["login", "--region", REGION]);
            c
        },
        cancel,
        move |u| {
            send(match u {
                Login::Progress { done, total } => Update::Progress { done, total },
                Login::Waiting(None) => Update::Waiting,
                Login::Waiting(Some(url)) => Update::Page(url),
                Login::Done => Update::Done,
                Login::Failed(e) => Update::Failed(e),
            })
        },
    );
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

/// How much MiniMax Code asks, for Scout's mode. It keeps that apart from its modes, as a setting: "default" asks about
/// every tool, "auto" about what it finds risky, and "bypassPermissions" about nothing. A one-off answer always asks.
fn permission_for(mode: &str, quiet: bool) -> &'static str {
    match mode {
        "yolo" if !quiet => "bypassPermissions",
        "auto" if !quiet => "auto",
        _ => "default",
    }
}

/// Starts a session and sends `prompt`. `quiet` is a one-off answer, which runs in its plan mode where it has one.
pub fn start(model: &str, cwd: &str, mode: &str, effort: &str, prompt: String, images: Vec<(String, String)>, quiet: bool) -> Result<Run, String> {
    let (tx, rx) = crate::acp::messages();
    let mut server = open(Path::new(cwd), tx.clone())?;
    let started = (|| -> Result<Value, String> {
        let wait = Duration::from_secs(60);
        let new = server.new_session(cwd)?;
        let session = new.get("sessionId").cloned().ok_or("MiniMax Code didn't start a session.")?;
        let set = |option: &str, value: &str| server.conn.call("session/set_config_option", json!({"sessionId": session, "configId": option, "value": value}), wait);
        let modes = modes_of(&new);
        let mut settings = new;
        if model != "auto" {
            if !options_of(&settings, "model").iter().any(|o| o.0 == model) {
                return Err(format!("MiniMax Code isn't offering {model} right now, so nothing was sent. Try again, or pick another model."));
            }
            // The answer has the settings as they are now: the thinking levels are the chosen model's.
            let changed = set("model", model)?;
            if changed.get("configOptions").is_some() {
                settings = changed;
            }
        }
        // Without the setting there's no telling what it would do unasked, so only Yolo runs without it.
        let permission = permission_for(mode, quiet);
        if options_of(&settings, "permissionMode").iter().any(|o| o.0 == permission) {
            set("permissionMode", permission)?;
        } else if permission != "bypassPermissions" {
            return Err("MiniMax Code didn't offer its permission setting, so nothing was sent. Yolo mode runs without it.".into());
        }
        if let Some((option, level)) = crate::efforts::choose("minimax", model, &settings, &["thinkingEffort"], effort) {
            set(option, &level)?;
        }
        if (quiet || mode == "plan") && modes.iter().any(|m| m == "plan") {
            server.conn.call("session/set_mode", json!({"sessionId": session, "modeId": "plan"}), wait)?;
        }
        Ok(session)
    })();
    match started {
        Ok(session) => Ok(Run::begin(server, session, tx, rx, prompt, images)),
        Err(e) => {
            server.stop();
            Err(e)
        }
    }
}

/// What MiniMax Code's error means for the user.
pub fn explain(message: &str) -> String {
    let m = message.to_lowercase();
    if ["authentication required", "mcode login", "not logged in", "not authenticated", "unauthorized", "401"].iter().any(|w| m.contains(w)) {
        return "MiniMax Code isn't signed in, or its sign-in has expired. Sign in under Settings > Providers.".into();
    }
    if ["rate limit", "quota", "429", "credit", "insufficient", "balance", "usage limit", "billing"].iter().any(|w| m.contains(w)) {
        return format!("Your MiniMax credits may have run out ({message}). Plans and credits are at {PLAN_URL}. This chat is saved, so you can carry on by picking another provider in the model menu.");
    }
    format!("MiniMax Code: {message}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_platform_has_a_full_sha256() {
        for (_, hash) in BINDINGS {
            assert_eq!(hash.len(), 64);
            assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert!(sqlite_package().is_ok());
        // The bindings are for Node 24's ABI: another Node needs `ABI` and `BINDINGS` changed with it.
        assert!(crate::node::VERSION.starts_with("24."));
    }

    /// Every package is pinned and from npm. The two with install scripts never get to run them: the CLI's only checks
    /// the binding, and better-sqlite3's would download it, which `ensure_runtime` does instead.
    #[test]
    fn the_lockfile_matches_what_is_installed() {
        let package: Value = serde_json::from_str(AGENT.package_json).unwrap();
        let lock: Value = serde_json::from_str(AGENT.lock).unwrap();
        assert_eq!(package["dependencies"], lock["packages"][""]["dependencies"]);
        assert_eq!(package["dependencies"]["@minimax-ai/code"], AGENT.version);
        assert_eq!(lock["packages"]["node_modules/better-sqlite3"]["version"], SQLITE);
        for (path, p) in lock["packages"].as_object().unwrap().iter().filter(|(k, _)| !k.is_empty()) {
            assert!(p["integrity"].as_str().is_some_and(|i| i.starts_with("sha512-")), "{path} has no SHA-512");
            assert!(p["resolved"].as_str().is_some_and(|r| r.starts_with("https://registry.npmjs.org/")), "{path} comes from elsewhere");
            let known = ["node_modules/@minimax-ai/code", "node_modules/better-sqlite3"].contains(&path.as_str());
            assert!(p.get("hasInstallScript").is_none() || known, "{path} has an install script");
        }
    }

    #[test]
    fn nothing_from_outside_changes_it() {
        assert!(is_outside_setting("MCODE_PROVIDER_API_KEY") && is_outside_setting("minimax_data_dir") && is_outside_setting("MAVIS_DATA_DIR"));
        assert!(!is_outside_setting("PATH") && !is_outside_setting("HTTPS_PROXY"));
    }

    #[test]
    fn it_asks_unless_scouts_mode_says_otherwise() {
        assert_eq!(permission_for("yolo", false), "bypassPermissions");
        assert_eq!(permission_for("auto", false), "auto");
        for mode in ["default", "acceptEdits", "plan", "anything"] {
            assert_eq!(permission_for(mode, false), "default");
        }
        assert_eq!(permission_for("yolo", true), "default");
        assert_eq!(permission_for("auto", true), "default");
    }

    #[test]
    fn errors_say_what_to_do() {
        assert!(explain("Authentication required: Run `mcode login` and try again.").contains("Settings > Providers"));
        assert!(explain("429 rate limit exceeded").contains(PLAN_URL));
        assert_eq!(explain("boom"), "MiniMax Code: boom");
    }

    /// Installs the real CLI into SCOUT_HOME and shows what it offers:
    /// `SCOUT_HOME=<temp> cargo test -- --ignored live_minimax --nocapture`. Downloads about 100 MB. Signing in needs an
    /// account, so it isn't covered.
    #[test]
    #[ignore]
    fn live_minimax() {
        assert!(std::env::var("SCOUT_HOME").is_ok(), "set SCOUT_HOME so this doesn't touch the real install");
        ensure_runtime(&mut |_, _| {}).unwrap();
        assert!(installed());
        ensure_runtime(&mut |_, _| panic!("MiniMax Code installed twice")).unwrap();
        let cwd = data_dir().unwrap();
        let (tx, _rx) = crate::acp::messages();
        let mut server = open(&cwd, tx).unwrap();
        println!("initialize: {}", server.hello);
        assert_eq!(server.hello.pointer("/agentInfo/version").and_then(Value::as_str), Some(AGENT.version));
        server.stop();
        assert_eq!(std::fs::read_to_string(home().join("config.yaml")).unwrap(), SETTINGS);
        if signed_in() {
            println!("models: {:?}", list_models());
        } else {
            // A binding that didn't load says "Internal error" here instead.
            let refused = start("auto", &cwd.to_string_lossy(), "plan", "none", "hi".into(), vec![], true).err().expect("a new home has no account");
            assert!(refused.contains("Authentication required"), "{refused}");
            assert!(explain(&refused).contains("Settings > Providers"));
        }
    }
}
