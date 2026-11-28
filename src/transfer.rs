//! Files going in and out of the agent chat: saving a file an agent sent where the user picks, reading files and
//! folders dropped on the window (a folder goes as one zip), and reading the clipboard natively, which Linux's
//! webview doesn't reliably do on its own.

use base64::Engine;
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// An attachment can be up to this big (the site's limit).
const MAX_FILE: u64 = 10 << 20;
/// A folder is read up to this much before zipping, so a huge one fails quickly instead of filling memory.
const MAX_FOLDER_READ: u64 = 256 << 20;
const MAX_FOLDER_ENTRIES: usize = 20_000;
/// Never worth sending: they're rebuilt from the rest, and usually most of the size.
const SKIPPED_DIRS: &[&str] = &[".git", "node_modules", "target", "__pycache__", ".venv", ".next", "dist"];
/// What a zipped folder is marked as, so the agent unpacks it back into a folder.
pub const FOLDER_TYPE: &str = "application/x-scout-folder";

/// Where the last download went, so the next one starts there.
static LAST_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

fn downloads_dir() -> Option<PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    let dir = PathBuf::from(home).join("Downloads");
    dir.is_dir().then_some(dir)
}

/// Asks where to save a file the agent sent (`data` is base64), and writes it there. False when the dialog was closed.
#[tauri::command(async)]
pub fn save_download(name: String, data: String) -> Result<bool, String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| format!("That file is damaged: {e}"))?;
    let name: String = name.chars().map(|c| if matches!(c, '/' | '\\' | '\0') { '_' } else { c }).collect();
    let start = LAST_DIR.lock().unwrap().clone().or_else(downloads_dir);
    let mut dialog = rfd::FileDialog::new().set_title("Save file").set_file_name(&name);
    if let Some(dir) = start {
        dialog = dialog.set_directory(dir);
    }
    let Some(path) = dialog.save_file() else { return Ok(false) };
    std::fs::write(&path, bytes).map_err(|e| format!("Couldn't save {name}: {e}"))?;
    if let Some(dir) = path.parent() {
        *LAST_DIR.lock().unwrap() = Some(dir.to_path_buf());
    }
    crate::logs::info("download", format!("Saved a file the agent sent to {}", path.display()));
    Ok(true)
}

#[derive(Serialize)]
pub struct Dropped {
    name: String,
    r#type: String,
    size: u64,
    /// Base64.
    data: String,
}

/// The files and folders dropped on the window, ready to attach to an agent message. A folder is zipped (without
/// .git, node_modules and build output) and marked so the agent unpacks it.
#[tauri::command(async)]
pub fn read_dropped(paths: Vec<String>) -> Result<Vec<Dropped>, String> {
    paths.iter().map(|p| read_one(Path::new(p))).collect()
}

fn read_one(path: &Path) -> Result<Dropped, String> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "file".into());
    let meta = std::fs::metadata(path).map_err(|e| format!("Couldn't read {name}: {e}"))?;
    let (name, r#type, bytes) = if meta.is_dir() {
        (format!("{name}.zip"), FOLDER_TYPE.to_string(), zip_folder(path, &name)?)
    } else {
        if meta.len() > MAX_FILE {
            return Err(format!("{name} is {}; attachments can be up to 10 MB.", mb(meta.len())));
        }
        let bytes = std::fs::read(path).map_err(|e| format!("Couldn't read {name}: {e}"))?;
        (name.clone(), mime(&name).to_string(), bytes)
    };
    if bytes.len() as u64 > MAX_FILE {
        return Err(format!("{name} is {} zipped; attachments can be up to 10 MB.", mb(bytes.len() as u64)));
    }
    Ok(Dropped { size: bytes.len() as u64, data: base64::engine::general_purpose::STANDARD.encode(&bytes), name, r#type })
}

fn zip_folder(root: &Path, top: &str) -> Result<Vec<u8>, String> {
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let (mut read, mut entries) = (0u64, 0usize);
    let mut stack = vec![(root.to_path_buf(), top.to_string())];
    let fail = |e: &dyn std::fmt::Display| format!("Couldn't zip {top}: {e}");
    while let Some((dir, prefix)) = stack.pop() {
        zip.add_directory(format!("{prefix}/"), opts).map_err(|e| fail(&e))?;
        let mut list: Vec<_> = std::fs::read_dir(&dir).map_err(|e| fail(&e))?.flatten().collect();
        list.sort_by_key(|e| e.file_name());
        for entry in list {
            entries += 1;
            if entries > MAX_FOLDER_ENTRIES {
                return Err(format!("{top} has too many files to send (over {MAX_FOLDER_ENTRIES})."));
            }
            let file_name = entry.file_name().to_string_lossy().to_string();
            let inner = format!("{prefix}/{file_name}");
            // Links are left out: they can point anywhere, even back up the tree.
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if !SKIPPED_DIRS.contains(&file_name.as_str()) {
                    stack.push((entry.path(), inner));
                }
            } else if kind.is_file() {
                let Ok(bytes) = std::fs::read(entry.path()) else { continue };
                read += bytes.len() as u64;
                if read > MAX_FOLDER_READ {
                    return Err(format!("{top} is too big to send (over {}).", mb(MAX_FOLDER_READ)));
                }
                zip.start_file(inner, opts).map_err(|e| fail(&e))?;
                zip.write_all(&bytes).map_err(|e| fail(&e))?;
            }
        }
    }
    Ok(zip.finish().map_err(|e| fail(&e))?.into_inner())
}

fn mb(n: u64) -> String {
    format!("{:.1} MB", n as f64 / (1u64 << 20) as f64)
}

fn mime(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "exe" | "msi" | "dll" => "application/x-msdownload",
        _ => "application/octet-stream",
    }
}

#[derive(Serialize, Default)]
pub struct Clip {
    text: Option<String>,
    /// A PNG, base64.
    image: Option<String>,
}

/// What's on the clipboard: its text, or else an image as a PNG.
#[tauri::command(async)]
pub fn clipboard_read() -> Result<Clip, String> {
    let mut clip = arboard::Clipboard::new().map_err(|e| format!("Couldn't open the clipboard: {e}"))?;
    if let Ok(text) = clip.get_text() {
        if !text.is_empty() {
            return Ok(Clip { text: Some(text), image: None });
        }
    }
    if let Ok(img) = clip.get_image() {
        if let Some(rgba) = image::RgbaImage::from_raw(img.width as u32, img.height as u32, img.bytes.into_owned()) {
            let mut png = std::io::Cursor::new(Vec::new());
            if rgba.write_to(&mut png, image::ImageFormat::Png).is_ok() {
                return Ok(Clip { text: None, image: Some(base64::engine::general_purpose::STANDARD.encode(png.into_inner())) });
            }
        }
    }
    Ok(Clip::default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zips_a_folder_without_build_output() {
        let root = std::env::temp_dir().join(format!("scout-drop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("proj/src")).unwrap();
        std::fs::create_dir_all(root.join("proj/node_modules/x")).unwrap();
        std::fs::write(root.join("proj/src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(root.join("proj/node_modules/x/i.js"), "x").unwrap();
        let d = read_one(&root.join("proj")).unwrap();
        assert_eq!((d.name.as_str(), d.r#type.as_str()), ("proj.zip", FOLDER_TYPE));
        let bytes = base64::engine::general_purpose::STANDARD.decode(d.data).unwrap();
        let mut z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let names: Vec<String> = (0..z.len()).map(|i| z.by_index(i).unwrap().name().unwrap().to_string()).collect();
        assert!(names.iter().any(|n| n == "proj/src/main.rs"));
        assert!(!names.iter().any(|n| n.contains("node_modules/x")));
        let _ = std::fs::remove_dir_all(root);
    }
}
