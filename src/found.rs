//! Logins the user already has on this PC for the providers Scout runs, offered instead of a second sign-in. Only each
//! tool's usual folder is read: no searching the disk, no other program started, no keychain, Credential Manager or
//! browser touched, nothing sent anywhere, so antivirus software has nothing that looks like a password stealer.
//!
//! Only the provider's own sign-in counts: of OpenCode's keys, only OpenCode's (console account, Zen, Go). Nothing is
//! copied until the user asks, and then only into Scout's own folder for that provider.

use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

/// Providers whose CLI in Scout uses the PC's login where it already is: turning them on is all it takes.
const SHARED: [&str; 3] = ["kiro", "muse", "vibe"];
/// OpenCode's own providers in its `auth.json`, among the others it can hold keys for.
const OPENCODE_KEYS: [&str; 2] = ["opencode", "opencode-go"];
/// The issuer of Grok Build's own sign-ins, the first part of each key in its `auth.json`.
const XAI: &str = "https://auth.x.ai";
/// MiniMax Code's global login (Scout doesn't offer the mainland China service, `prod/cn`).
const MINIMAX_LOGIN: &str = "auth/prod/en/mcode-public";

/// Where each tool keeps its login when nothing moves it.
pub struct Spots {
    codex: PathBuf,
    claude: PathBuf,
    claude_account: PathBuf,
    grok: PathBuf,
    opencode: PathBuf,
    minimax: PathBuf,
    freebuff: PathBuf,
    kiro: PathBuf,
    muse: PathBuf,
    vibe: PathBuf,
}

impl Spots {
    /// This PC's, from the user's folder and the variables each tool reads.
    pub fn here() -> Spots {
        let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
        let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default();
        let kiro = if cfg!(windows) {
            var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local"))
        } else if cfg!(target_os = "macos") {
            home.join("Library").join("Application Support")
        } else {
            var("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local").join("share"))
        };
        let claude = var("CLAUDE_CONFIG_DIR");
        Spots {
            codex: var("CODEX_HOME").unwrap_or_else(|| home.join(".codex")),
            claude_account: claude.as_ref().map(|d| d.join(".claude.json")).unwrap_or_else(|| home.join(".claude.json")),
            claude: claude.unwrap_or_else(|| home.join(".claude")),
            grok: var("GROK_HOME").unwrap_or_else(|| home.join(".grok")),
            // OpenCode uses these folders on Windows too.
            opencode: var("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local").join("share")).join("opencode"),
            minimax: var("MINIMAX_DATA_DIR").unwrap_or_else(|| home.join(".minimax")),
            freebuff: var("FREEBUFF_CONFIG_DIR").unwrap_or_else(|| home.join(".config").join("manicode")),
            kiro: kiro.join("kiro-cli"),
            muse: home.join(".config").join("muse"),
            vibe: home.join(".vibe"),
        }
    }
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn has_text(v: &Value, pointer: &str) -> bool {
    v.pointer(pointer).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
}

/// Codex signed in with ChatGPT, without the OpenAI API key a file can also hold.
fn codex(s: &Spots) -> Option<Value> {
    let mut v = read_json(&s.codex.join("auth.json"))?;
    let chatgpt = v.get("auth_mode").and_then(Value::as_str).is_none_or(|m| m.eq_ignore_ascii_case("chatgpt"));
    (chatgpt && has_text(&v, "/tokens/refresh_token")).then(|| {
        v["OPENAI_API_KEY"] = Value::Null;
        v
    })
}

/// Claude Code's Claude.ai sign-in, without the MCP servers' sign-ins the same file keeps. On macOS it's in the
/// keychain instead, which is left alone.
fn claude(s: &Spots) -> Option<Value> {
    let v = read_json(&s.claude.join(".credentials.json"))?;
    let oauth = v.get("claudeAiOauth").filter(|o| has_text(o, "/refreshToken") || has_text(o, "/accessToken"))?;
    Some(json!({ "claudeAiOauth": oauth }))
}

/// Grok Build's sign-ins with xAI.
fn grok(s: &Spots) -> Option<Value> {
    let v = read_json(&s.grok.join("auth.json"))?;
    let own: Map<String, Value> = v.as_object()?.iter().filter(|(k, e)| k.split("::").next() == Some(XAI) && (has_text(e, "/refresh_token") || has_text(e, "/key"))).map(|(k, e)| (k.clone(), e.clone())).collect();
    (!own.is_empty()).then_some(Value::Object(own))
}

/// OpenCode's own keys in its `auth.json`.
fn opencode_keys(dir: &Path) -> Map<String, Value> {
    let v = read_json(&dir.join("auth.json")).unwrap_or_default();
    OPENCODE_KEYS.iter().filter_map(|k| v.get(*k).filter(|e| has_text(e, "/key") || has_text(e, "/refresh")).map(|e| (k.to_string(), e.clone()))).collect()
}

fn is_opencode_site(address: &str) -> bool {
    url::Url::parse(address).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase)).is_some_and(|h| h == "opencode.ai" || h.ends_with(".opencode.ai"))
}

/// A row as column names and values.
type Row = Vec<(String, rusqlite::types::Value)>;
/// The account in use, and its organization.
type Active = Option<(String, Option<String>)>;

/// OpenCode's console accounts (`opencode console login`) in its database, and which one is in use. Opened read-only.
fn opencode_accounts(dir: &Path) -> (Vec<Row>, Active) {
    let read = || -> rusqlite::Result<(Vec<Row>, Active)> {
        let db = Connection::open_with_flags(dir.join("opencode.db"), OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        let mut q = db.prepare("SELECT * FROM account")?;
        let names: Vec<String> = q.column_names().map(String::from).collect();
        let rows = q.query_map([], |r| (0..names.len()).map(|i| Ok((names[i].clone(), r.get::<_, rusqlite::types::Value>(i)?))).collect::<rusqlite::Result<Row>>())?;
        let rows: Vec<Row> = rows.flatten().filter(|row| row.iter().any(|(k, v)| k == "url" && matches!(v, rusqlite::types::Value::Text(u) if is_opencode_site(u)))).collect();
        let active = db.query_row("SELECT active_account_id, active_org_id FROM account_state LIMIT 1", [], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))).ok().and_then(|(a, o)| a.map(|a| (a, o)));
        Ok((rows, active))
    };
    read().unwrap_or_default()
}

fn text_of(row: &Row, column: &str) -> Option<String> {
    row.iter().find(|(k, _)| k == column).and_then(|(_, v)| if let rusqlite::types::Value::Text(t) = v { Some(t.clone()) } else { None })
}

/// MiniMax Code's global login: its OAuth records, without any other.
fn minimax(s: &Spots) -> Option<Value> {
    let mut v = read_json(&s.minimax.join(MINIMAX_LOGIN).join("auth.json"))?;
    let own: Map<String, Value> = v.get("records")?.as_object()?.iter().filter(|(k, r)| k.starts_with("com.minimax.mcode.") && has_text(r, "/refreshToken")).map(|(k, r)| (k.clone(), r.clone())).collect();
    if own.is_empty() {
        return None;
    }
    v["records"] = Value::Object(own);
    Some(v)
}

fn freebuff(s: &Spots) -> Option<Value> {
    crate::freebuff_acp::signed_in(&s.freebuff).then(|| read_json(&s.freebuff.join("credentials.json"))).flatten()
}

/// Kiro CLI's sign-in token in its database. Opened read-only.
fn kiro(s: &Spots) -> bool {
    let Ok(db) = Connection::open_with_flags(s.kiro.join("data.sqlite3"), OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX) else { return false };
    db.query_row("SELECT count(*) FROM auth_kv WHERE key LIKE 'kirocli:%token%'", [], |r| r.get::<_, i64>(0)).is_ok_and(|n| n > 0)
}

/// Muse Code's login with Meta.
fn muse(s: &Spots) -> bool {
    read_json(&s.muse.join("auth.json")).is_some_and(|v| has_text(&v, "/providers/meta/access_token") || has_text(&v, "/providers/meta/api_key"))
}

/// Mistral Vibe's key in its own `.env`. One in the system keyring isn't looked for.
fn vibe(s: &Spots) -> bool {
    std::fs::read_to_string(s.vibe.join(".env")).is_ok_and(|t| t.lines().any(|l| l.trim().strip_prefix("MISTRAL_API_KEY=").is_some_and(|v| !v.trim().trim_matches(['"', '\'']).is_empty())))
}

/// The providers with a login of their own at its usual place on this PC.
pub fn scan(s: &Spots) -> Vec<&'static str> {
    let opencode = !opencode_keys(&s.opencode).is_empty() || !opencode_accounts(&s.opencode).0.is_empty();
    [
        ("codex", codex(s).is_some()),
        ("claude", claude(s).is_some()),
        ("grok", grok(s).is_some()),
        ("opencode", opencode),
        ("minimax", minimax(s).is_some()),
        ("freebuff", freebuff(s).is_some()),
        ("kiro", kiro(s)),
        ("muse", muse(s)),
        ("vibe", vibe(s)),
    ]
    .into_iter()
    .filter_map(|(p, on)| on.then_some(p))
    .collect()
}

/// Whether Scout's copy of `provider` already uses the PC's login, so there's nothing to copy.
pub fn is_shared(provider: &str) -> bool {
    SHARED.contains(&provider)
}

/// Writes a login file only the user can read, unless one is there: Scout's own login is never replaced.
fn write_new(path: &Path, v: &Value) -> Result<(), String> {
    if path.exists() {
        return Ok(());
    }
    let dir = path.parent().ok_or("No folder for the login.")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    use std::io::Write;
    o.open(path).and_then(|mut f| f.write_all(serde_json::to_string_pretty(v).unwrap_or_default().as_bytes())).map_err(|e| format!("Couldn't save the login: {e}"))
}

/// Copies `provider`'s login from its usual place into Scout's folder for it. The provider's own sign-in runs after
/// this and finds it, so a login that no longer works still ends in the normal sign-in. OpenCode's accounts need its
/// database, so its CLI is downloaded first (`progress` hears how that goes).
pub fn adopt(s: &Spots, provider: &str, progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    let gone = || "That login isn't on this PC any more.".to_string();
    match provider {
        "codex" => write_new(&crate::profiles::home("codex", crate::codex::HOME).join("auth.json"), &codex(s).ok_or_else(gone)?),
        "claude" => {
            let to = crate::profiles::home("claude", crate::claude::HOME);
            write_new(&to.join(".credentials.json"), &claude(s).ok_or_else(gone)?)?;
            // The account's name and email, which Claude Code keeps apart from the token.
            let account = read_json(&s.claude_account).and_then(|v| v.get("oauthAccount").cloned());
            let file = to.join(".claude.json");
            let mut saved = read_json(&file).unwrap_or_else(|| json!({}));
            if let (Some(a), Some(m)) = (account, saved.as_object_mut())
                && !m.contains_key("oauthAccount")
            {
                m.insert("oauthAccount".into(), a);
                std::fs::write(&file, serde_json::to_string_pretty(&saved).unwrap_or_default()).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        "grok" => write_new(&crate::profiles::home("grok", crate::grok::HOME).join("auth.json"), &grok(s).ok_or_else(gone)?),
        "minimax" => {
            let to = crate::minimax::home().join(MINIMAX_LOGIN);
            write_new(&to.join("auth.json"), &minimax(s).ok_or_else(gone)?)?;
            if let Some(state) = read_json(&s.minimax.join(MINIMAX_LOGIN).join("auth-state.json")) {
                std::fs::write(to.join("auth-state.json"), state.to_string()).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        "freebuff" => write_new(&crate::freebuff::home().join("credentials.json"), &freebuff(s).ok_or_else(gone)?),
        "opencode" => adopt_opencode(&s.opencode, progress),
        p if is_shared(p) => Ok(()),
        _ => Err(gone()),
    }
}

fn adopt_opencode(from: &Path, progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    let to = crate::opencode::data_folder();
    let keys = opencode_keys(from);
    let (accounts, active) = opencode_accounts(from);
    if keys.is_empty() && accounts.is_empty() {
        return Err("That login isn't on this PC any more.".into());
    }
    if !keys.is_empty() {
        let file = to.join("auth.json");
        let mut saved = read_json(&file).filter(Value::is_object).unwrap_or_else(|| json!({}));
        let m = saved.as_object_mut().ok_or("OpenCode's sign-in file isn't readable.")?;
        for (k, v) in keys {
            m.entry(k).or_insert(v);
        }
        std::fs::create_dir_all(&to).map_err(|e| e.to_string())?;
        if file.exists() {
            std::fs::write(&file, serde_json::to_string_pretty(&saved).unwrap_or_default()).map_err(|e| e.to_string())?;
        } else {
            write_new(&file, &saved)?;
        }
    }
    if accounts.is_empty() {
        return Ok(());
    }
    // Scout's database is OpenCode's to make, at its own version.
    crate::opencode::ensure_runtime(progress)?;
    crate::opencode::prepare_db()?;
    copy_accounts(&to.join("opencode.db"), &accounts, active).map_err(|e| format!("Couldn't copy the OpenCode account: {e}"))
}

/// Puts the accounts in Scout's OpenCode database, by the columns both versions have. One already there is kept, and
/// so is the account in use, if there is one.
fn copy_accounts(db: &Path, accounts: &[Row], active: Active) -> rusqlite::Result<()> {
    let mut db = Connection::open(db)?;
    let columns: Vec<String> = db.prepare("SELECT name FROM pragma_table_info('account')")?.query_map([], |r| r.get(0))?.flatten().collect();
    let tx = db.transaction()?;
    let mut ids = vec![];
    for row in accounts {
        let shared: Vec<_> = row.iter().filter(|(k, _)| columns.contains(k)).collect();
        let names = shared.iter().map(|(k, _)| format!("\"{k}\"")).collect::<Vec<_>>().join(", ");
        let marks = vec!["?"; shared.len()].join(", ");
        tx.execute(&format!("INSERT OR IGNORE INTO account ({names}) VALUES ({marks})"), rusqlite::params_from_iter(shared.iter().map(|(_, v)| v)))?;
        ids.extend(text_of(row, "id"));
    }
    let in_use: Option<String> = tx.query_row("SELECT active_account_id FROM account_state LIMIT 1", [], |r| r.get(0)).ok().flatten();
    if let (None, Some(first)) = (in_use, ids.first()) {
        let (id, org) = active.filter(|(a, _)| ids.contains(a)).unwrap_or_else(|| (first.clone(), None));
        tx.execute("DELETE FROM account_state", [])?;
        tx.execute("INSERT INTO account_state (id, active_account_id, active_org_id) VALUES (1, ?1, ?2)", rusqlite::params![id, org])?;
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spots(root: &Path) -> Spots {
        Spots {
            codex: root.join(".codex"),
            claude: root.join(".claude"),
            claude_account: root.join(".claude.json"),
            grok: root.join(".grok"),
            opencode: root.join("share").join("opencode"),
            minimax: root.join(".minimax"),
            freebuff: root.join("manicode"),
            kiro: root.join("kiro-cli"),
            muse: root.join("muse"),
            vibe: root.join(".vibe"),
        }
    }

    fn put(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn only_each_providers_own_login_counts() {
        let root = std::env::temp_dir().join(format!("scout-found-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let s = spots(&root);
        assert!(scan(&s).is_empty(), "nothing there, nothing found");

        put(&s.codex.join("auth.json"), r#"{"auth_mode":"apikey","OPENAI_API_KEY":"sk-1","tokens":null}"#);
        put(&s.opencode.join("auth.json"), r#"{"anthropic":{"type":"api","key":"sk-ant"},"openai":{"type":"oauth","refresh":"r","access":"a","expires":1}}"#);
        put(&s.grok.join("auth.json"), r#"{"https://auth.x.ai.example.com::c":{"key":"k","refresh_token":"r"}}"#);
        put(&s.minimax.join("auth/prod/cn/mcode-public/auth.json"), r#"{"records":{"com.minimax.mcode.oauth.prod.cn x":{"refreshToken":"r"}}}"#);
        put(&s.vibe.join(".env"), "MISTRAL_API_KEY=\n");
        put(&s.claude.join(".credentials.json"), r#"{"mcpOAuth":{"x":{"accessToken":"a"}}}"#);
        assert!(scan(&s).is_empty(), "API keys, other providers, look-alike sites and China logins don't count: {:?}", scan(&s));

        put(&s.codex.join("auth.json"), r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-1","tokens":{"refresh_token":"r","id_token":"i"}}"#);
        put(&s.opencode.join("auth.json"), r#"{"anthropic":{"type":"api","key":"sk-ant"},"opencode":{"type":"api","key":"zen"}}"#);
        put(&s.grok.join("auth.json"), r#"{"https://auth.x.ai::c":{"key":"k","refresh_token":"r","email":"a@b.co"},"https://other::d":{"key":"k2"}}"#);
        put(&s.minimax.join(MINIMAX_LOGIN).join("auth.json"), r#"{"schemaVersion":1,"records":{"com.minimax.mcode.oauth.prod.en x":{"refreshToken":"r"},"other":{"refreshToken":"q"}}}"#);
        put(&s.freebuff.join("credentials.json"), r#"{"default":{"id":"u1","authToken":"t"}}"#);
        put(&s.muse.join("auth.json"), r#"{"providers":{"meta":{"access_token":"a"}}}"#);
        put(&s.vibe.join(".env"), "MISTRAL_API_KEY='abc'\n");
        put(&s.claude.join(".credentials.json"), r#"{"claudeAiOauth":{"refreshToken":"r"},"mcpOAuth":{"x":{"accessToken":"a"}}}"#);
        assert_eq!(scan(&s), ["codex", "claude", "grok", "opencode", "minimax", "freebuff", "muse", "vibe"]);

        assert_eq!(codex(&s).unwrap()["OPENAI_API_KEY"], Value::Null, "Codex's API key stays behind");
        assert!(claude(&s).unwrap().get("mcpOAuth").is_none(), "only the Claude.ai sign-in is taken");
        assert_eq!(grok(&s).unwrap().as_object().unwrap().len(), 1);
        assert_eq!(opencode_keys(&s.opencode).keys().collect::<Vec<_>>(), ["opencode"]);
        assert_eq!(minimax(&s).unwrap()["records"].as_object().unwrap().len(), 1);

        std::fs::create_dir_all(&s.kiro).unwrap();
        let db = Connection::open(s.kiro.join("data.sqlite3")).unwrap();
        db.execute_batch("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO auth_kv VALUES ('kirocli:social:token', 'x');").unwrap();
        drop(db);
        assert!(kiro(&s));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// What this PC has, without copying anything: `cargo test -- --ignored live_found --nocapture`.
    #[test]
    #[ignore]
    fn live_found() {
        println!("found: {:?}", scan(&Spots::here()));
    }

    #[test]
    fn opencode_accounts_are_copied_by_their_columns() {
        let root = std::env::temp_dir().join(format!("scout-found-oc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let schema = "CREATE TABLE account (id TEXT PRIMARY KEY, email TEXT NOT NULL, url TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, token_expiry INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
            CREATE TABLE account_state (id INTEGER PRIMARY KEY, active_account_id TEXT, active_org_id TEXT);";
        let user = Connection::open(root.join("opencode.db")).unwrap();
        user.execute_batch(schema).unwrap();
        user.execute_batch("ALTER TABLE account ADD COLUMN newer TEXT;
            INSERT INTO account VALUES ('a1','a@b.co','https://opencode.ai','t','r',1,2,3,'x');
            INSERT INTO account VALUES ('a2','c@d.co','https://opencode.ai.evil.example','t','r',1,2,3,'x');
            INSERT INTO account_state VALUES (1,'a1','org1');").unwrap();
        drop(user);
        let (rows, active) = opencode_accounts(&root);
        assert_eq!(rows.len(), 1, "only OpenCode's own console");
        assert_eq!(active, Some(("a1".into(), Some("org1".into()))));

        let ours = root.join("ours.db");
        Connection::open(&ours).unwrap().execute_batch(schema).unwrap();
        copy_accounts(&ours, &rows, active.clone()).unwrap();
        copy_accounts(&ours, &rows, active).unwrap();
        let db = Connection::open(&ours).unwrap();
        assert_eq!(db.query_row("SELECT count(*) FROM account", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(db.query_row("SELECT active_org_id FROM account_state", [], |r| r.get::<_, String>(0)).unwrap(), "org1");
        drop(db);
        let _ = std::fs::remove_dir_all(&root);
    }
}
