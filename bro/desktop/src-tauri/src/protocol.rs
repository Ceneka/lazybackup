//! Parser for the agent's stdout protocol. No Tauri types here, so the tests run
//! without the desktop toolchain (see the scratch check in the README).
//!
//! Each line is `LAZYBRO_DESKTOP ` followed by single-line JSON:
//!   ready           the agent serves; it keeps running (we own it)
//!   already-running a working LazyBro serves on the port; it exits 0 (we attach)
//!   port-in-use     the port belongs to something else; it exits 0 (we show an error)
//!   locked          another LazyBro holds the data dir but does not respond; we show an error

use serde::Deserialize;

pub const PROTOCOL_PREFIX: &str = "LAZYBRO_DESKTOP ";

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "event", rename_all = "kebab-case")]
pub enum Protocol {
    Ready { url: String, token: String },
    AlreadyRunning { url: String, token: String },
    PortInUse { port: u16 },
    Locked { pid: u32 },
}

/// None for lines without the prefix, unknown events and malformed JSON. Those are
/// ordinary agent log output on stdout, so they are not errors.
pub fn parse_protocol_line(line: &str) -> Option<Protocol> {
    let json = line.trim().strip_prefix(PROTOCOL_PREFIX)?;
    serde_json::from_str(json).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ready() {
        assert_eq!(
            parse_protocol_line(
                r#"LAZYBRO_DESKTOP {"event":"ready","url":"http://127.0.0.1:3789","token":"t0k"}"#
            ),
            Some(Protocol::Ready {
                url: "http://127.0.0.1:3789".into(),
                token: "t0k".into(),
            })
        );
    }

    #[test]
    fn parses_already_running() {
        assert_eq!(
            parse_protocol_line(
                r#"LAZYBRO_DESKTOP {"event":"already-running","url":"http://127.0.0.1:4000","token":"abc"}"#
            ),
            Some(Protocol::AlreadyRunning {
                url: "http://127.0.0.1:4000".into(),
                token: "abc".into(),
            })
        );
    }

    #[test]
    fn parses_port_in_use() {
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOP {"event":"port-in-use","port":3789}"#),
            Some(Protocol::PortInUse { port: 3789 })
        );
    }

    #[test]
    fn parses_locked() {
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOP {"event":"locked","pid":12345}"#),
            Some(Protocol::Locked { pid: 12345 })
        );
    }

    #[test]
    fn tolerates_surrounding_whitespace_and_newline() {
        assert_eq!(
            parse_protocol_line("  LAZYBRO_DESKTOP {\"event\":\"locked\",\"pid\":7}\r\n"),
            Some(Protocol::Locked { pid: 7 })
        );
    }

    #[test]
    fn ignores_plain_log_lines() {
        assert_eq!(parse_protocol_line("2026-12-04 agent started"), None);
        assert_eq!(parse_protocol_line(""), None);
        // The prefix must match exactly, including the space after it.
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOPX {"event":"locked","pid":1}"#),
            None
        );
    }

    #[test]
    fn ignores_unknown_events_and_bad_json() {
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOP {"event":"sleeping"}"#),
            None
        );
        assert_eq!(parse_protocol_line("LAZYBRO_DESKTOP {not json"), None);
        assert_eq!(parse_protocol_line("LAZYBRO_DESKTOP "), None);
    }

    #[test]
    fn rejects_events_missing_their_fields() {
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOP {"event":"locked"}"#),
            None
        );
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOP {"event":"ready","url":"http://127.0.0.1:1"}"#),
            None
        );
        assert_eq!(
            parse_protocol_line(r#"LAZYBRO_DESKTOP {"event":"port-in-use","port":70000}"#),
            None
        );
    }
}
