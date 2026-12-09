//! File-name rules for `save_text_file`. Pure logic, no Tauri types, so the tests run
//! without the desktop toolchain.

use std::path::Path;

/// The default name when the page's suggestion has nothing usable left.
pub const FALLBACK_NAME: &str = "lazybro-key.age";
const MAX_NAME_CHARS: usize = 100;

/// Extensions the shell never writes: a saved file must not be runnable or a script.
const REFUSED_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "ps1", "vbs", "js", "lnk", "sh", "desktop", "app", "scr", "com", "msi",
    // Also executable or script-like on Windows or macOS.
    "hta", "pif", "reg", "wsf", "jar", "dll", "cpl", "msc", "inf",
];

/// Turns the page's suggested name into a safe default for the save dialog: the base
/// name only, no path separators, `..`, control or reserved characters, at most 100
/// characters, and a `.age` or `.txt` extension.
pub fn sanitize_save_name(suggested: &str) -> String {
    let base = suggested.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !"<>:\"|?*".contains(*c))
        .collect();
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "");
    }
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());

    let lower = cleaned.to_ascii_lowercase();
    let (stem, extension) = if lower.ends_with(".txt") {
        (&cleaned[..cleaned.len() - ".txt".len()], ".txt")
    } else if lower.ends_with(".age") {
        (&cleaned[..cleaned.len() - ".age".len()], ".age")
    } else {
        (cleaned, ".age")
    };

    let room = MAX_NAME_CHARS - extension.chars().count();
    let stem: String = stem
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace())
        .chars()
        .take(room)
        .collect();
    let stem = stem.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    if stem.is_empty() {
        return FALLBACK_NAME.to_string();
    }
    format!("{stem}{extension}")
}

/// True when the chosen path must not be written: its name ends in an executable or
/// script extension, or it contains a `:` (on Windows that starts an alternate data
/// stream, so `x.exe:stream` would still create an executable). A name that is not
/// valid text is refused too.
pub fn is_refused_target(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return true;
    };
    if name.contains(':') {
        return true;
    }
    // Windows drops trailing dots and spaces, so `x.exe.` is `x.exe` there.
    let trimmed = name.trim_end_matches(['.', ' ']);
    let Some((_, extension)) = trimmed.rsplit_once('.') else {
        return false;
    };
    REFUSED_EXTENSIONS
        .iter()
        .any(|refused| refused.eq_ignore_ascii_case(extension))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn keeps_a_plain_name_and_adds_the_age_extension() {
        assert_eq!(sanitize_save_name("backup-key"), "backup-key.age");
        assert_eq!(sanitize_save_name("my key.age"), "my key.age");
    }

    #[test]
    fn keeps_a_txt_extension_in_lower_case() {
        assert_eq!(sanitize_save_name("notes.txt"), "notes.txt");
        assert_eq!(sanitize_save_name("NOTES.TXT"), "NOTES.txt");
    }

    #[test]
    fn keeps_only_the_base_name() {
        assert_eq!(sanitize_save_name("../../../etc/passwd"), "passwd.age");
        assert_eq!(sanitize_save_name(r"..\..\Users\me\key.age"), "key.age");
        assert_eq!(sanitize_save_name("/home/me/key.txt"), "key.txt");
        assert_eq!(sanitize_save_name(r"C:\Users\me\key.txt"), "key.txt");
    }

    #[test]
    fn removes_control_and_reserved_characters() {
        assert_eq!(sanitize_save_name("key\nname\t.age"), "keyname.age");
        assert_eq!(sanitize_save_name("a<b>c:d\"e|f?g*h.txt"), "abcdefgh.txt");
        assert_eq!(sanitize_save_name("bell\u{7}.age"), "bell.age");
    }

    #[test]
    fn an_executable_suggestion_gets_the_age_extension() {
        // The page cannot make the shell save something runnable under its own name.
        assert_eq!(sanitize_save_name("evil.exe"), "evil.exe.age");
        assert_eq!(sanitize_save_name("run.sh"), "run.sh.age");
    }

    #[test]
    fn caps_the_length_at_one_hundred_characters() {
        let long = format!("{}.age", "a".repeat(300));
        let name = sanitize_save_name(&long);
        assert_eq!(name.chars().count(), MAX_NAME_CHARS);
        assert!(name.ends_with(".age"));

        let long_txt = format!("{}.txt", "é".repeat(200));
        let name = sanitize_save_name(&long_txt);
        assert_eq!(name.chars().count(), MAX_NAME_CHARS);
        assert!(name.ends_with(".txt"));
    }

    #[test]
    fn falls_back_when_nothing_is_left() {
        assert_eq!(sanitize_save_name(""), FALLBACK_NAME);
        assert_eq!(sanitize_save_name("..."), FALLBACK_NAME);
        assert_eq!(sanitize_save_name(".."), FALLBACK_NAME);
        assert_eq!(sanitize_save_name(".age"), "age.age");
        assert_eq!(sanitize_save_name("/"), FALLBACK_NAME);
        assert_eq!(sanitize_save_name("   "), FALLBACK_NAME);
    }

    #[test]
    fn refuses_executable_and_script_extensions() {
        for name in [
            "a.exe",
            "a.BAT",
            "a.cmd",
            "a.ps1",
            "a.vbs",
            "a.js",
            "a.lnk",
            "a.sh",
            "a.desktop",
            "a.app",
            "a.scr",
            "a.com",
            "a.msi",
        ] {
            assert!(
                is_refused_target(&PathBuf::from("/out").join(name)),
                "{name}"
            );
        }
    }

    #[test]
    fn refuses_names_that_windows_would_treat_as_executables() {
        assert!(is_refused_target(Path::new("/out/a.exe.")));
        assert!(is_refused_target(Path::new("/out/a.exe ")));
        assert!(is_refused_target(Path::new("/out/a.exe::$DATA")));
        assert!(is_refused_target(Path::new("/out/a:stream")));
    }

    #[test]
    fn allows_the_expected_names() {
        assert!(!is_refused_target(Path::new("/out/key.age")));
        assert!(!is_refused_target(Path::new("/out/key.txt")));
        assert!(!is_refused_target(Path::new("/out/key")));
        assert!(!is_refused_target(Path::new("/out/key.exe.age")));
    }
}
