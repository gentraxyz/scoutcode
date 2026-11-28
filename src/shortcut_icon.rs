//! The icon on Scout's shortcuts (Start menu, desktop, pinned to the taskbar): the user's primary bot, drawn by the UI,
//! or Scout's own icon in the exe. The bot is saved as an .ico in ~/.scoutcode named by its contents, because Explorer
//! caches icons by path, and every Scout.lnk that starts this exe is pointed at it.
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Mutex;

/// One apply at a time: their PowerShell scans must not interleave, or an older one can finish last and point the
/// shortcuts at an icon another run already cleaned up.
static APPLY: Mutex<()> = Mutex::new(());

const PREFIX: &str = "app-icon-";
const SIZES: [u32; 4] = [256, 48, 32, 16];

/// Changes the shortcuts that start this exe. `png`: a square picture, or None for the exe's own icon.
pub fn apply(png: Option<&[u8]>) -> Result<(), String> {
    let _one = APPLY.lock().map_err(|e| e.to_string())?;
    let icon = match png {
        Some(png) => {
            let img = image::load_from_memory_with_format(png, image::ImageFormat::Png).map_err(|e| e.to_string())?.to_rgba8();
            if img.width() != img.height() || img.width() == 0 || img.width() > 1024 {
                return Err("The icon must be square.".into());
            }
            let size = img.width();
            Some(write_ico(img.into_raw(), size)?)
        }
        None => None,
    };
    let old: Vec<PathBuf> = std::fs::read_dir(crate::config::home())
        .map(|dir| {
            dir.flatten()
                .map(|e| e.path())
                .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(PREFIX) && n.to_string_lossy().ends_with(".ico")))
                .filter(|p| Some(p) != icon.as_ref())
                .collect()
        })
        .unwrap_or_default();
    // The shortcuts only ever point at one of these, so without any there's nothing to put back.
    if icon.is_none() && old.is_empty() {
        return Ok(());
    }
    #[cfg(windows)]
    repoint(icon.as_deref())?;
    // Older pictures go once the shortcuts can't point at them any more — but not on a revert, where a failed or
    // out-of-date scan may have left one of them linked: a stale icon beats a broken one.
    if icon.is_some() {
        for p in old {
            let _ = std::fs::remove_file(p);
        }
    }
    Ok(())
}

/// An .ico of PNG images (Windows Vista and later read them), in the sizes Explorer asks for.
fn ico(rgba: Vec<u8>, size: u32) -> Result<Vec<u8>, String> {
    let img = image::RgbaImage::from_raw(size, size, rgba).ok_or("The icon must be square RGBA.")?;
    let mut pngs = Vec::new();
    for s in SIZES {
        let scaled = if s == size { img.clone() } else { image::imageops::resize(&img, s, s, image::imageops::FilterType::Lanczos3) };
        let mut png = std::io::Cursor::new(Vec::new());
        scaled.write_to(&mut png, image::ImageFormat::Png).map_err(|e| e.to_string())?;
        pngs.push((s, png.into_inner()));
    }
    let mut out = vec![0, 0, 1, 0];
    out.extend((pngs.len() as u16).to_le_bytes());
    let mut offset = 6 + 16 * pngs.len() as u32;
    for (s, png) in &pngs {
        // 0 means 256 in an .ico's directory.
        let edge = if *s >= 256 { 0 } else { *s as u8 };
        out.extend([edge, edge, 0, 0]);
        out.extend(1u16.to_le_bytes());
        out.extend(32u16.to_le_bytes());
        out.extend((png.len() as u32).to_le_bytes());
        out.extend(offset.to_le_bytes());
        offset += png.len() as u32;
    }
    for (_, png) in pngs {
        out.extend(png);
    }
    Ok(out)
}

fn write_ico(rgba: Vec<u8>, size: u32) -> Result<PathBuf, String> {
    let data = ico(rgba, size)?;
    let hash: String = Sha256::digest(&data).iter().take(6).map(|b| format!("{b:02x}")).collect();
    let path = crate::config::home().join(format!("{PREFIX}{hash}.ico"));
    if !path.exists() {
        std::fs::create_dir_all(crate::config::home()).map_err(|e| e.to_string())?;
        std::fs::write(&path, data).map_err(|e| e.to_string())?;
    }
    Ok(path)
}

/// Paths come in through the environment so nothing in them can be read as PowerShell. Says "changed" when it saved one.
#[cfg(windows)]
const REPOINT_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$exe = $env:SCOUT_EXE
$loc = if ($env:SCOUT_ICON) { "$($env:SCOUT_ICON),0" } else { "$exe,0" }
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
fn repoint(icon: Option<&std::path::Path>) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut c = std::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", REPOINT_SCRIPT]);
    c.env("SCOUT_EXE", &exe).env("SCOUT_ICON", icon.map(|p| p.as_os_str()).unwrap_or_default());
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_an_ico_of_pngs() {
        let data = ico(vec![200; 64 * 64 * 4], 64).unwrap();
        assert_eq!(&data[..6], &[0, 0, 1, 0, SIZES.len() as u8, 0]);
        // The first image is the 256 one, and it starts right after the directory, as a PNG.
        assert_eq!(data[6], 0);
        let at = u32::from_le_bytes(data[18..22].try_into().unwrap()) as usize;
        assert_eq!(at, 6 + 16 * SIZES.len());
        assert_eq!(&data[at..at + 4], b"\x89PNG");
    }
}
