// ── File Loading & Zip Handling ────────────────────────────────────────
//
// Provides file-picker dialog options, file reading, and zip extraction
// used by the GUI application and CLI diagnostic modes.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Options for the "open combat log" dialog, starting in `start_dir` if known.
pub fn pick_file_options(start_dir: Option<PathBuf>) -> rune::FileDialogOptions {
    rune::FileDialogOptions {
        title: "Select WoW Combat Log".into(),
        directory: start_dir,
        ..Default::default()
    }
    .filter("Combat Log", &["txt", "zip"])
    .filter("All Files", &["*"])
}

/// Read a log (plain text or the first `.txt` in a zip) into lines. Blocking; run off the UI thread.
pub fn load_file(path: &Path) -> Result<Arc<Vec<String>>, String> {
    let content = if is_zip_file(path) {
        let bytes = std::fs::read(path).map_err(|e| format!("Failed to read zip file: {e}"))?;
        read_text_from_zip_bytes(&bytes)?
    } else {
        std::fs::read_to_string(path).map_err(|e| format!("Failed to read file: {e}"))?
    };

    let lines: Vec<String> = content.lines().map(str::to_string).collect();
    Ok(Arc::new(lines))
}

/// Check if a path looks like a zip file (by extension).
pub fn is_zip_file(path: &std::path::Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
}

/// Extract the first `.txt` file from a zip archive's raw bytes.
pub fn read_text_from_zip_bytes(bytes: &[u8]) -> Result<String, String> {
    let cursor = std::io::Cursor::new(bytes);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|e| format!("Failed to open zip archive: {e}"))?;

    // Find the first .txt entry
    let txt_index = (0..archive.len())
        .find(|&i| {
            archive
                .by_index(i)
                .is_ok_and(|f| f.name().to_lowercase().ends_with(".txt"))
        })
        .ok_or_else(|| "No .txt file found inside zip archive".to_string())?;

    let mut file = archive
        .by_index(txt_index)
        .map_err(|e| format!("Failed to read file from zip: {e}"))?;

    let mut content = String::new();
    file.read_to_string(&mut content)
        .map_err(|e| format!("Failed to read text from zip entry '{}': {e}", file.name()))?;

    Ok(content)
}
