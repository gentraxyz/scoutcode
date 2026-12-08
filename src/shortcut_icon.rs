//! Older builds pointed Scout's shortcuts (Start menu, desktop, pinned to the taskbar) at the primary agent's face, an
//! `app-icon-*.ico` in ~/.scoutcode. That's gone: this puts the exe's own icon back on them and removes those files.
use std::path::PathBuf;

const PREFIX: &str = "app-icon-";

/// Runs once at startup; does nothing when no old icon is left.
pub fn restore() {
    let old: Vec<PathBuf> = std::fs::read_dir(crate::config::home())
        .map(|dir| {
            dir.flatten()
                .map(|e| e.path())
                .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(PREFIX) && n.to_string_lossy().ends_with(".ico")))
                .collect()
        })
        .unwrap_or_default();
    if old.is_empty() {
        return;
    }
    #[cfg(windows)]
    if let Err(e) = repoint() {
        // Kept for the next start: a shortcut still linked to a deleted icon would show a blank one.
        crate::logs::info("shortcut_icon", &format!("Could not restore the shortcuts' icon: {e}"));
        return;
    }
    for p in old {
        let _ = std::fs::remove_file(p);
    }
}

/// The exe's path comes in through the environment so nothing in it can be read as PowerShell. Says "changed" when it saved one.
#[cfg(windows)]
const REPOINT_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$exe = $env:SCOUT_EXE
$loc = "$exe,0"
$shell = New-Object -ComObject WScript.Shell
$dirs = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'), (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'))
foreach ($d in $dirs) {
    if (-not (Test-Path $d)) { continue }
    foreach ($f in Get-ChildItem $d -Filter *.lnk) {
        $lnk = $shell.CreateShortcut($f.FullName)
        if ($lnk.TargetPath -eq $exe -and $lnk.IconLocation -ne $loc) { $lnk.IconLocation = $loc; $lnk.Save(); 'changed' }
    }
}
"#;

#[cfg(windows)]
fn repoint() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut c = std::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", REPOINT_SCRIPT]);
    c.env("SCOUT_EXE", &exe);
    crate::tools::no_window(&mut c);
    let out = c.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    if String::from_utf8_lossy(&out.stdout).contains("changed") {
        // Has Explorer draw the shortcuts again instead of showing the icons it cached.
        use windows::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }
    Ok(())
}
