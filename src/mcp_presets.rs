//! The MCP servers Scout sets up itself in Settings > MCP servers: Roblox Studio, Blender, Obsidian, Meshy, Figma,
//! SFXMint and Supabase. They end up as ordinary entries in mcp.json, which mcp_client.rs connects like any other. What's
//! special is the setup, and that the read-only tools of a server set up here are trusted to be read-only (see `trusts_hints`).
//!
//! - Roblox Studio has its own MCP server, which Studio installs next to itself. Scout only adds it to mcp.json; the
//!   user turns it on inside Studio (Assistant > … > Manage MCP Servers), which Scout can't do for them.
//! - Blender's is Blender Lab's (projects.blender.org/lab/blender_mcp): a Python server Scout installs into its own
//!   venv with uv, and an add-on Scout installs and turns on in Blender through Blender's own command line.
//! - Obsidian has no MCP server of its own, so Scout runs MCPVault (github.com/bitbonsai/mcpvault), which works on the
//!   vault's files, from a lockfile with Scout's own Node, on the vault Obsidian opened last.
//! - Meshy and SFXMint are their makers' remote servers. Meshy signs in through the browser; SFXMint searches without
//!   an account, and downloads with an API key the user adds under Headers.
//! - Figma's remote server only lets in the clients on Figma's list, so Scout adds the Figma desktop app's server,
//!   which the user turns on in Dev Mode.
//! - Supabase is its maker's remote server, which signs in through the browser. The user can add `?project_ref=` and
//!   `read_only=true` to its URL; setting it up again keeps them.

use crate::mcp_client::{self, ServerConfig};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const ROBLOX: &str = "Roblox_Studio";
pub const BLENDER: &str = "Blender";
pub const OBSIDIAN: &str = "Obsidian";
pub const MESHY: &str = "Meshy";
pub const FIGMA: &str = "Figma";
pub const SFXMINT: &str = "SFXMint";
pub const SUPABASE: &str = "Supabase";

const MESHY_URL: &str = "https://mcp.meshy.ai/mcp";
const SFXMINT_URL: &str = "https://sfxmint.com/mcp";
const SUPABASE_URL: &str = "https://mcp.supabase.com/mcp";
/// Where the Figma desktop app serves MCP once it's turned on in Dev Mode.
const FIGMA_URL: &str = "http://127.0.0.1:3845/mcp";

/// MCPVault, Obsidian's server. It only changes with a Scout release.
static MCPVAULT: crate::node::Agent = crate::node::Agent {
    name: "MCPVault",
    folder: "mcpvault",
    version: "0.18.5",
    package_json: include_str!("npm/obsidian/package.json"),
    lock: include_str!("npm/obsidian/package-lock.json"),
    entry: "node_modules/@bitbonsai/mcpvault/dist/server.js",
};

/// MCPVault's tools that only look. It marks none of them itself.
const OBSIDIAN_READ_ONLY: [&str; 10] = [
    "read_note",
    "read_multiple_notes",
    "read_note_lines",
    "list_directory",
    "search_notes",
    "get_notes_info",
    "get_frontmatter",
    "get_note_outline",
    "get_vault_stats",
    "list_all_tags",
];

/// Blender Lab's release Scout installs, so a new one can't change under the user without a Scout update.
const BLENDER_MCP_REPO: &str = "https://projects.blender.org/lab/blender_mcp.git";
const BLENDER_MCP_TAG: &str = "v1.0.3";
/// What the add-on needs.
const BLENDER_MIN: (u32, u32) = (5, 1);

/// Roblox Studio's tools that only look, for if Studio doesn't mark them read-only itself.
const ROBLOX_READ_ONLY: [&str; 12] = [
    "list_roblox_studios",
    "get_studio_state",
    "get_console_output",
    "screen_capture",
    "script_read",
    "script_search",
    "script_grep",
    "search_game_tree",
    "inspect_instance",
    "search_asset",
    "wait_job_finished",
    "skill",
];

/// Blender tools its server calls read-only that still write somewhere the model chooses, so they ask.
const BLENDER_WRITES: [&str; 2] = ["render_viewport_to_path", "render_thumbnail_to_path"];

// ---------- Roblox Studio ----------

/// Studio's MCP server, which comes with Studio: a .bat on Windows, a program in the app on macOS.
fn roblox_server() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Roblox").join("mcp.bat"))
    } else if cfg!(target_os = "macos") {
        Some(PathBuf::from("/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP"))
    } else {
        None
    }
}

/// The mcp.json entry Roblox's docs give, with the path spelled out.
fn roblox_config(server: &Path) -> ServerConfig {
    if cfg!(windows) {
        ServerConfig { command: "cmd.exe".into(), args: vec!["/c".into(), server.to_string_lossy().to_string()], ..Default::default() }
    } else {
        ServerConfig { command: server.to_string_lossy().to_string(), ..Default::default() }
    }
}

fn install_roblox() -> Result<String, String> {
    let Some(server) = roblox_server() else { return Err("Roblox Studio runs on Windows and macOS only.".into()) };
    if !server.is_file() {
        return Err("Scout couldn't find Roblox Studio's MCP server. Install or update Roblox Studio, open it once, then try again.".into());
    }
    save(ROBLOX, roblox_config(&server))?;
    Ok("Added. Now turn it on in Studio: open Assistant, click … > Manage MCP Servers, and turn on Enable Studio as MCP server.".into())
}

// ---------- Blender ----------

/// Where Scout keeps Blender Lab's server: its source and the venv it runs from.
fn blender_dir() -> PathBuf {
    crate::config::home().join("integrations").join(format!("blender-mcp-{BLENDER_MCP_TAG}"))
}

/// The venv's Python, which runs the server straight from its source (`python -m blmcp`). Building it into a package
/// instead copies Blender's manual into folders deep enough to pass Windows' 260-character path limit.
fn blender_python() -> PathBuf {
    let venv = blender_dir().join("venv");
    if cfg!(windows) { venv.join("Scripts").join("python.exe") } else { venv.join("bin").join("python") }
}

fn blender_server_src() -> PathBuf {
    blender_dir().join("src").join("mcp")
}

/// Blender's program, newest first where there are several.
fn find_blender() -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = vec![];
    if cfg!(windows) {
        for base in [std::env::var_os("ProgramFiles"), std::env::var_os("ProgramFiles(x86)")].into_iter().flatten() {
            let root = PathBuf::from(&base).join("Blender Foundation");
            let mut dirs: Vec<PathBuf> = std::fs::read_dir(&root).into_iter().flatten().flatten().map(|e| e.path()).collect();
            // "Blender 5.2" sorts after "Blender 5.1"; "Blender 5.10" would need more, but that's a way off.
            dirs.sort_by_key(|d| std::cmp::Reverse(version_in(&d.to_string_lossy())));
            found.extend(dirs.into_iter().map(|d| d.join("blender.exe")));
            found.push(PathBuf::from(&base).join("Steam").join("steamapps").join("common").join("Blender").join("blender.exe"));
        }
        // What opens .blend files, for a portable or other install.
        if let Ok(out) = output(Path::new("reg"), &["query", r"HKCR\blendfile\shell\open\command", "/ve"]) {
            if let Some(p) = out.split('"').nth(1) {
                let p = PathBuf::from(p);
                // That's often blender-launcher.exe, which has blender.exe next to it.
                found.push(p.with_file_name("blender.exe"));
            }
        }
    } else if cfg!(target_os = "macos") {
        found.push(PathBuf::from("/Applications/Blender.app/Contents/MacOS/Blender"));
        if let Some(h) = std::env::var_os("HOME") {
            found.push(PathBuf::from(h).join("Applications/Blender.app/Contents/MacOS/Blender"));
        }
    } else {
        found.push(PathBuf::from("/snap/bin/blender"));
    }
    found.extend(which("blender"));
    let mut out: Vec<PathBuf> = vec![];
    for p in found {
        if p.is_file() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// The first `major.minor` in text, like a folder called "Blender 5.1" or `blender --version`'s "Blender 5.1.0".
fn version_in(text: &str) -> Option<(u32, u32)> {
    let bytes = text.as_bytes();
    for (i, c) in bytes.iter().enumerate() {
        if !c.is_ascii_digit() || (i > 0 && bytes[i - 1].is_ascii_digit()) {
            continue;
        }
        let rest = &text[i..];
        let mut parts = rest.split(|c: char| !c.is_ascii_digit());
        let (Some(a), Some(b)) = (parts.next(), parts.next()) else { continue };
        if rest.as_bytes().get(a.len()) != Some(&b'.') || b.is_empty() {
            continue;
        }
        if let (Ok(a), Ok(b)) = (a.parse(), b.parse()) {
            return Some((a, b));
        }
    }
    None
}

fn blender_version(exe: &Path) -> Option<(u32, u32)> {
    let out = output(exe, &["--version"]).ok()?;
    out.lines().find(|l| l.trim_start().starts_with("Blender")).and_then(version_in)
}

/// The newest Blender that's new enough, or why there's none.
fn usable_blender() -> Result<(PathBuf, (u32, u32)), String> {
    let mut too_old = None;
    for exe in find_blender() {
        match blender_version(&exe) {
            Some(v) if v >= BLENDER_MIN => return Ok((exe, v)),
            Some(v) => too_old = too_old.or(Some(v)),
            None => {}
        }
    }
    Err(match too_old {
        Some((a, b)) => format!("Blender {a}.{b} is too old: Blender's MCP add-on needs {}.{} or newer. Update Blender from blender.org, then try again.", BLENDER_MIN.0, BLENDER_MIN.1),
        None => format!("Scout couldn't find Blender {}.{} or newer. Install it from blender.org, then try again, or use the guided steps.", BLENDER_MIN.0, BLENDER_MIN.1),
    })
}

fn find_uv() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "uv.exe" } else { "uv" };
    // Where uv's installer puts it, which a window started before the install may not have on its PATH.
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    which("uv").into_iter().chain(home.iter().flat_map(|h| [h.join(".local").join("bin").join(exe), h.join(".cargo").join("bin").join(exe)])).find(|p| p.is_file())
}

/// Installs uv with Astral's own installer.
fn install_uv() -> Result<PathBuf, String> {
    let result = if cfg!(windows) {
        output(Path::new("powershell"), &["-NoProfile", "-ExecutionPolicy", "ByPass", "-Command", "irm https://astral.sh/uv/install.ps1 | iex"])
    } else {
        output(Path::new("sh"), &["-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"])
    };
    result.map_err(|e| format!("Couldn't install uv, which runs Blender's server: {e}"))?;
    find_uv().ok_or_else(|| "uv installed, but Scout can't find it. Restart Scout and try again.".into())
}

/// Gets Blender Lab's server into Scout's folder and its own venv, once per release.
fn install_blender_server(uv: &Path) -> Result<(), String> {
    let dir = blender_dir();
    let src = dir.join("src");
    if !src.join("mcp").join("pyproject.toml").is_file() {
        let git = which("git").into_iter().next().ok_or("Setting up Blender's server needs Git. Install it from git-scm.com, then try again.")?;
        let _ = std::fs::remove_dir_all(&src);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        output(&git, &["clone", "--depth", "1", "--branch", BLENDER_MCP_TAG, BLENDER_MCP_REPO, &src.to_string_lossy()]).map_err(|e| format!("Couldn't download Blender's MCP server: {e}"))?;
    }
    let done = dir.join("venv").join(".scout-ready");
    if !done.is_file() {
        let venv = dir.join("venv");
        let _ = std::fs::remove_dir_all(&venv);
        // uv fetches a Python of its own if there's no suitable one.
        output(uv, &["venv", "--python", "3.12", &venv.to_string_lossy()]).map_err(|e| format!("Couldn't make a Python environment for Blender's server: {e}"))?;
        let requirements = blender_server_src().join("requirements.txt");
        output(uv, &["pip", "install", "--python", &venv.to_string_lossy(), "-r", &requirements.to_string_lossy()]).map_err(|e| format!("Couldn't install what Blender's MCP server needs: {e}"))?;
        std::fs::write(&done, BLENDER_MCP_TAG).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Builds the add-on from the source Scout has, installs it into Blender and turns it on, and allows Blender online
/// access, without which the add-on won't open its local socket.
fn install_blender_addon(blender: &Path) -> Result<(), String> {
    let dir = blender_dir();
    let built = dir.join("addon");
    let _ = std::fs::remove_dir_all(&built);
    std::fs::create_dir_all(&built).map_err(|e| e.to_string())?;
    let source = dir.join("src").join("addon").join("blender_mcp_addon");
    output(blender, &["--factory-startup", "--command", "extension", "build", "--source-dir", &source.to_string_lossy(), "--output-dir", &built.to_string_lossy()])
        .map_err(|e| format!("Couldn't build Blender's MCP add-on: {e}"))?;
    let zip = std::fs::read_dir(&built).into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "zip")).ok_or("Blender didn't build the add-on.")?;
    output(blender, &["--command", "extension", "install-file", "--repo", "user_default", "--enable", &zip.to_string_lossy()]).map_err(|e| format!("Couldn't install the add-on in Blender: {e}"))?;
    let prefs = "import bpy\nbpy.context.preferences.system.use_online_access = True\nbpy.ops.wm.save_userpref()\n";
    output(blender, &["--background", "--python-expr", prefs]).map_err(|e| format!("Couldn't turn on Blender's online access: {e}"))?;
    Ok(())
}

fn blender_config(blender: Option<&Path>) -> ServerConfig {
    let mut env = BTreeMap::from([("PYTHONPATH".to_string(), blender_server_src().to_string_lossy().to_string())]);
    // For the tools that open a .blend in a Blender of their own.
    if let Some(b) = blender {
        env.insert("BLENDER_PATH".to_string(), b.to_string_lossy().to_string());
    }
    ServerConfig { command: blender_python().to_string_lossy().to_string(), args: vec!["-m".into(), "blmcp".into()], env, ..Default::default() }
}

/// `addon`: also install the add-on in Blender. Without it (the guided steps), the user installs it from Blender Lab's
/// extensions repository themselves.
fn install_blender(addon: bool) -> Result<String, String> {
    let blender = usable_blender();
    if addon {
        blender.as_ref().map_err(Clone::clone)?;
    }
    let uv = match find_uv() {
        Some(uv) => uv,
        None => install_uv()?,
    };
    install_blender_server(&uv)?;
    if let Ok((exe, _)) = &blender {
        if addon {
            install_blender_addon(exe)?;
        }
    }
    save(BLENDER, blender_config(blender.as_ref().ok().map(|(p, _)| p.as_path())))?;
    Ok(if addon {
        "Set up. If Blender is open, restart it so the add-on starts its server.".into()
    } else {
        "Scout's side is set up. Finish the steps in Blender, then restart it.".into()
    })
}

// ---------- Obsidian ----------

/// Obsidian's list of the vaults it knows.
fn obsidian_list() -> Option<PathBuf> {
    let dir = if cfg!(windows) {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else if cfg!(target_os = "macos") {
        PathBuf::from(std::env::var_os("HOME")?).join("Library").join("Application Support")
    } else {
        std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?
    };
    Some(dir.join("obsidian").join("obsidian.json"))
}

/// The vault Obsidian has open, or opened last.
fn obsidian_vault() -> Option<PathBuf> {
    let list: Value = serde_json::from_slice(&std::fs::read(obsidian_list()?).ok()?).ok()?;
    let mut vaults: Vec<(bool, u64, PathBuf)> = list["vaults"]
        .as_object()?
        .values()
        .filter_map(|v| Some((v["open"].as_bool().unwrap_or(false), v["ts"].as_u64().unwrap_or(0), PathBuf::from(v["path"].as_str()?))))
        .filter(|(_, _, p)| p.is_dir())
        .collect();
    vaults.sort_by(|a, b| (b.0, b.1).cmp(&(a.0, a.1)));
    vaults.into_iter().next().map(|v| v.2)
}

fn obsidian_config(vault: &Path) -> ServerConfig {
    let args = vec![MCPVAULT.entry().to_string_lossy().to_string(), vault.to_string_lossy().to_string()];
    ServerConfig { command: crate::node::node_exe().to_string_lossy().to_string(), args, ..Default::default() }
}

fn install_obsidian() -> Result<String, String> {
    let vault = obsidian_vault().ok_or("Scout couldn't find an Obsidian vault. Open or create one in Obsidian, then try again.")?;
    MCPVAULT.ensure(&mut |_, _| {})?;
    save(OBSIDIAN, obsidian_config(&vault))?;
    Ok(format!("Set up on your vault {}. Obsidian doesn't need to be open.", vault.file_name().unwrap_or_default().to_string_lossy()))
}

// ---------- Meshy, SFXMint, Supabase and Figma ----------

fn remote(url: &str) -> ServerConfig {
    ServerConfig { url: url.into(), ..Default::default() }
}

fn install_meshy() -> Result<String, String> {
    save(MESHY, remote(MESHY_URL))?;
    mcp_client::hub().sign_in_when_needed(MESHY);
    Ok("Added. Sign in to Meshy in your browser and allow access.".into())
}

/// Keeps the API key the user put under Headers, if they set it up before.
fn install_sfxmint() -> Result<String, String> {
    let headers = mcp_client::hub().views().into_iter().find(|s| s.name == SFXMINT).map(|s| s.cfg.headers).unwrap_or_default();
    save(SFXMINT, ServerConfig { headers, ..remote(SFXMINT_URL) })?;
    Ok("Added. Searching works now; downloads need your free API key under Headers.".into())
}

/// Supabase's server, or the same with the options the user added to its URL (`?project_ref=…&read_only=true`).
fn is_supabase(url: &str) -> bool {
    url == SUPABASE_URL || url.strip_prefix(SUPABASE_URL).is_some_and(|rest| rest.starts_with('?'))
}

/// Keeps the project and read-only options the user added to the URL, if they set it up before.
fn install_supabase() -> Result<String, String> {
    let url = mcp_client::hub().views().into_iter().find(|s| s.name == SUPABASE).map(|s| s.cfg.url).filter(|u| is_supabase(u)).unwrap_or_else(|| SUPABASE_URL.into());
    save(SUPABASE, remote(&url))?;
    mcp_client::hub().sign_in_when_needed(SUPABASE);
    Ok("Added. Sign in to Supabase in your browser and pick the organization Scout may use.".into())
}

/// The Figma desktop app, which runs on Windows and macOS.
fn figma_app() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Figma"))
    } else if cfg!(target_os = "macos") {
        Some(PathBuf::from("/Applications/Figma.app"))
    } else {
        None
    }
}

fn figma_running() -> bool {
    std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], 3845).into(), std::time::Duration::from_millis(300)).is_ok()
}

fn install_figma() -> Result<String, String> {
    if figma_app().is_none() {
        return Err("The Figma desktop app runs on Windows and macOS only.".into());
    }
    save(FIGMA, remote(FIGMA_URL))?;
    Ok(if figma_running() {
        "Added. Keep Figma open while you work.".into()
    } else {
        "Added. Now turn it on in Figma: open a Design file, switch to Dev Mode (Shift D) and click Enable desktop MCP server. That button needs a Dev or Full seat on a paid Figma plan.".into()
    })
}

// ---------- shared ----------

/// Adds the server to mcp.json as the user's OK to run it, replacing one of the same name.
fn save(name: &str, cfg: ServerConfig) -> Result<(), String> {
    mcp_client::approve(name, &cfg)?;
    mcp_client::set(None, name, Some(cfg))
}

/// Sets one up. `full`: everything Scout can do; otherwise only Scout's own part, for the guided steps.
pub fn install(id: &str, full: bool) -> Result<String, String> {
    match id {
        "roblox" => install_roblox(),
        "blender" => install_blender(full),
        "obsidian" => install_obsidian(),
        "meshy" => install_meshy(),
        "figma" => install_figma(),
        "sfxmint" => install_sfxmint(),
        "supabase" => install_supabase(),
        _ => Err(format!("There's no integration called {id}.")),
    }
}

/// Whether a server's own `readOnlyHint`s can decide that its tools don't need asking about: only for the servers set
/// up here, run from where Scout put them, since any other server could say whatever it likes.
pub fn trusts_hints(name: &str, cfg: &ServerConfig) -> bool {
    match name {
        ROBLOX => roblox_server().is_some_and(|s| *cfg == ServerConfig { disabled: cfg.disabled, ..roblox_config(&s) }),
        BLENDER => {
            let mine = blender_config(None);
            cfg.command == mine.command && cfg.args == mine.args && cfg.url.is_empty() && cfg.env.get("PYTHONPATH") == mine.env.get("PYTHONPATH")
        }
        OBSIDIAN => {
            let mine = obsidian_config(Path::new(""));
            cfg.command == mine.command && cfg.args.len() == 2 && cfg.args[0] == mine.args[0] && cfg.url.is_empty()
        }
        MESHY => cfg.url == MESHY_URL && cfg.command.is_empty(),
        FIGMA => cfg.url == FIGMA_URL && cfg.command.is_empty(),
        SFXMINT => cfg.url == SFXMINT_URL && cfg.command.is_empty(),
        SUPABASE => is_supabase(&cfg.url) && cfg.command.is_empty(),
        _ => false,
    }
}

/// Whether a tool of a trusted server only looks.
pub fn read_only(server: &str, tool: &str, spec: &Value) -> bool {
    if server == BLENDER && BLENDER_WRITES.contains(&tool) {
        return false;
    }
    spec["annotations"]["readOnlyHint"].as_bool() == Some(true)
        || (server == ROBLOX && ROBLOX_READ_ONLY.contains(&tool))
        || (server == OBSIDIAN && OBSIDIAN_READ_ONLY.contains(&tool))
}

/// What Settings shows about each: whether it can work on this computer, and what's in place.
pub fn status() -> Value {
    let servers = mcp_client::hub().views();
    let set_up = |name: &str| servers.iter().any(|s| s.name == name && trusts_hints(name, &s.cfg));
    let roblox = roblox_server();
    let blender = usable_blender();
    let vault = obsidian_vault();
    let figma = figma_app();
    let plain = |id: &str, name: &str| json!({"id": id, "name": name, "supported": true, "found": true, "detail": Value::Null, "setUp": set_up(name)});
    json!([
        {
            "id": "roblox",
            "name": ROBLOX,
            "supported": roblox.is_some(),
            "found": roblox.as_ref().is_some_and(|p| p.is_file()),
            "detail": Value::Null,
            "setUp": set_up(ROBLOX),
        },
        {
            "id": "blender",
            "name": BLENDER,
            "supported": true,
            "found": blender.is_ok(),
            "detail": match &blender {
                Ok((_, (a, b))) => json!(format!("Blender {a}.{b}")),
                Err(e) => json!(e),
            },
            "setUp": set_up(BLENDER),
        },
        {
            "id": "obsidian",
            "name": OBSIDIAN,
            "supported": true,
            "found": vault.is_some(),
            "detail": vault.as_ref().map(|v| v.file_name().unwrap_or_default().to_string_lossy().to_string()),
            "setUp": set_up(OBSIDIAN),
        },
        plain("meshy", MESHY),
        {
            "id": "figma",
            "name": FIGMA,
            "supported": figma.is_some(),
            "found": figma.as_ref().is_some_and(|p| p.exists()),
            "detail": Value::Null,
            "setUp": set_up(FIGMA),
        },
        plain("sfxmint", SFXMINT),
        plain("supabase", SUPABASE),
    ])
}

/// A program on the PATH.
fn which(name: &str) -> Vec<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let exts: &[&str] = if cfg!(windows) { &["exe", "cmd", "bat"] } else { &[""] };
    std::env::split_paths(&path)
        .flat_map(|d| exts.iter().map(move |e| if e.is_empty() { d.join(name) } else { d.join(format!("{name}.{e}")) }))
        .filter(|p| p.is_file())
        .collect()
}

/// Runs a program to the end, hidden: its output, or the end of what it said if it failed.
fn output(program: &Path, args: &[&str]) -> Result<String, String> {
    let mut c = Command::new(program);
    c.args(args);
    crate::tools::no_window(&mut c);
    let out = c.output().map_err(|e| format!("couldn't run {}: {e}", program.display()))?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() {
        return Ok(text);
    }
    let tail: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = tail[tail.len().saturating_sub(3)..].join(" ");
    Err(if tail.is_empty() { format!("{} failed", program.display()) } else { tail.chars().take(400).collect() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(version_in("Blender 5.1.0\n\tbuild date"), Some((5, 1)));
        assert_eq!(version_in(r"C:\Program Files\Blender Foundation\Blender 4.2"), Some((4, 2)));
        assert_eq!(version_in("Blender 10.12"), Some((10, 12)));
        assert_eq!(version_in("no version"), None);
        assert!(version_in("Blender 5.1").unwrap() >= BLENDER_MIN);
        assert!(version_in("Blender 4.5").unwrap() < BLENDER_MIN);
    }

    #[test]
    fn only_scouts_setups_are_trusted() {
        let blender = blender_config(None);
        assert!(trusts_hints(BLENDER, &blender));
        assert!(trusts_hints(BLENDER, &ServerConfig { disabled: true, ..blender.clone() }));
        // The same server under another name, or another server under this name, isn't.
        assert!(!trusts_hints("blender2", &blender));
        assert!(!trusts_hints(BLENDER, &ServerConfig { command: "uvx".into(), args: vec!["mcp-for-blender".into()], ..Default::default() }));
        if let Some(s) = roblox_server() {
            assert!(trusts_hints(ROBLOX, &roblox_config(&s)));
            assert!(!trusts_hints(ROBLOX, &ServerConfig { command: "node".into(), ..Default::default() }));
        }
        assert!(trusts_hints(OBSIDIAN, &obsidian_config(Path::new("notes"))));
        assert!(!trusts_hints(OBSIDIAN, &ServerConfig { args: vec!["--inspect".into()], ..obsidian_config(Path::new("notes")) }));
        assert!(trusts_hints(MESHY, &remote(MESHY_URL)));
        assert!(!trusts_hints(MESHY, &remote("https://meshy.example/mcp")));
        assert!(trusts_hints(SFXMINT, &ServerConfig { headers: BTreeMap::from([("Authorization".into(), "Bearer k".into())]), ..remote(SFXMINT_URL) }));
        assert!(!trusts_hints(FIGMA, &remote(MESHY_URL)));
        assert!(trusts_hints(SUPABASE, &remote(SUPABASE_URL)));
        assert!(trusts_hints(SUPABASE, &remote("https://mcp.supabase.com/mcp?project_ref=abc&read_only=true")));
        assert!(!trusts_hints(SUPABASE, &remote("https://mcp.supabase.com/mcpx")));
        assert!(!trusts_hints(SUPABASE, &remote("https://mcp.supabase.com/mcp.evil.example/mcp")));
    }

    /// Downloads and installs Blender Lab's server for real, then asks it for its tools. Needs Git, uv and the network:
    /// `SCOUT_HOME=<some empty folder> cargo test blender_server_installs -- --ignored`.
    #[test]
    #[ignore]
    fn blender_server_installs() {
        use std::io::{BufRead, BufReader, Write};
        let uv = find_uv().expect("uv");
        install_blender_server(&uv).unwrap();
        let cfg = blender_config(None);
        let mut child = Command::new(&cfg.command).args(&cfg.args).envs(&cfg.env).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}});
        writeln!(stdin, "{init}").unwrap();
        assert!(lines.next().unwrap().unwrap().contains("\"id\":1"));
        writeln!(stdin, "{}", json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).unwrap();
        writeln!(stdin, "{}", json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})).unwrap();
        let list: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
        let _ = child.kill();
        let tools = list["result"]["tools"].as_array().unwrap();
        let find = |n: &str| tools.iter().find(|t| t["name"] == n).unwrap_or_else(|| panic!("no {n}"));
        assert!(read_only(BLENDER, "get_objects_summary", find("get_objects_summary")));
        assert!(!read_only(BLENDER, "execute_blender_code", find("execute_blender_code")));
        let ro = tools.iter().filter(|t| read_only(BLENDER, t["name"].as_str().unwrap(), t)).count();
        eprintln!("{} tools, {ro} read-only: {:?}", tools.len(), tools.iter().map(|t| (t["name"].as_str().unwrap(), read_only(BLENDER, t["name"].as_str().unwrap(), t))).collect::<Vec<_>>());
    }

    #[test]
    fn read_only_tools() {
        assert!(read_only(BLENDER, "get_objects_summary", &json!({"annotations": {"readOnlyHint": true}})));
        assert!(!read_only(BLENDER, "execute_blender_code", &json!({"annotations": {"readOnlyHint": false}})));
        assert!(!read_only(BLENDER, "execute_blender_code", &json!({})));
        assert!(!read_only(BLENDER, "render_viewport_to_path", &json!({"annotations": {"readOnlyHint": true}})));
        assert!(read_only(ROBLOX, "script_read", &json!({})));
        assert!(!read_only(ROBLOX, "execute_luau", &json!({})));
        assert!(read_only(OBSIDIAN, "read_note", &json!({})));
        assert!(!read_only(OBSIDIAN, "write_note", &json!({})));
        assert!(!read_only(OBSIDIAN, "delete_note", &json!({})));
    }
}
