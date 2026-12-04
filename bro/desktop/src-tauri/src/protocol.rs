//! Parser for the agent's stdout protocol. No Tauri types here, so the tests run
//! without the desktop toolchain (see the scratch check in the README).
//!
//! Each protocol line is `LAZYBRO_DESKTOP ` followed by single-line JSON that carries
//! the per-spawn nonce the shell passed in `LAZYBRO_DESKTOP_NONCE`:
//!   ready           the agent serves; it keeps running (we own it)
//!   already-running a working LazyBro serves on the port; it exits 0 (we attach)
//!   port-in-use     the port belongs to something else; it exits 0 (we show an error)
//!   locked          another LazyBro holds the data dir but does not respond; we show an error
//!
//! The agent prints user-controlled text (folder paths) to stdout, so a line can carry
//! the prefix without coming from the agent. Only a line with the right nonce counts.
//! The shell accepts one event per agent process; see `sidecar.rs`.

use serde::Deserialize;

pub const PROTOCOL_PREFIX: &str = "LAZYBRO_DESKTOP ";
/// Environment variable that carries the per-spawn nonce to the agent.
pub const NONCE_ENV: &str = "LAZYBRO_DESKTOP_NONCE";
/// Random bytes behind each nonce (hex-encoded, so twice this many characters).
const NONCE_BYTES: usize = 32;
/// The only shape of agent URL the shell accepts: loopback, plain HTTP, explicit port.
const AGENT_URL_PREFIX: &str = "http://127.0.0.1:";
const MAX_TOKEN_LEN: usize = 512;

#[derive(Debug, PartialEq, Eq)]
pub enum Protocol {
    Ready { url: String, token: String },
    AlreadyRunning { url: String, token: String },
    PortInUse { port: u16 },
    Locked { pid: u32 },
}

/// What one stdout line means to the shell.
#[derive(Debug, PartialEq, Eq)]
pub enum Line {
    /// Ordinary agent log output: no protocol prefix.
    Log,
    /// Has the prefix but cannot be trusted or read (no or wrong nonce, malformed or
    /// unknown event). Ignored, and it does not use up the one event this process gets.
    Untrusted(&'static str),
    /// Authenticated by the nonce, but the agent sent a URL or port we refuse. The agent
    /// is broken, so this is fatal.
    Invalid(&'static str),
    /// Authenticated and valid.
    Event(Protocol),
}

/// The event fields as the agent sends them, after the nonce check.
#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "kebab-case")]
enum Wire {
    Ready { url: String, token: String },
    AlreadyRunning { url: String, token: String },
    PortInUse { port: u16 },
    Locked { pid: u32 },
}

/// A fresh nonce for one spawn: 32 random bytes, hex-encoded.
pub fn new_nonce() -> Result<String, String> {
    let mut bytes = [0u8; NONCE_BYTES];
    getrandom::fill(&mut bytes)
        .map_err(|error| format!("no random bytes for the agent: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Classifies one stdout line of the agent process started with `nonce`.
pub fn parse_protocol_line(line: &str, nonce: &str) -> Line {
    let Some(json) = line.trim().strip_prefix(PROTOCOL_PREFIX) else {
        return Line::Log;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return Line::Untrusted("malformed JSON");
    };
    let presented = value.get("nonce").and_then(serde_json::Value::as_str);
    let nonce_ok = !nonce.is_empty()
        && presented.is_some_and(|presented| same_secret(presented.as_bytes(), nonce.as_bytes()));
    if !nonce_ok {
        return Line::Untrusted("missing or wrong nonce");
    }
    let Ok(wire) = serde_json::from_value::<Wire>(value) else {
        return Line::Untrusted("unknown or malformed event");
    };
    match validate(wire) {
        Ok(event) => Line::Event(event),
        Err(reason) => Line::Invalid(reason),
    }
}

fn validate(wire: Wire) -> Result<Protocol, &'static str> {
    Ok(match wire {
        Wire::Ready { url, token } => Protocol::Ready {
            url: agent_url(&url)?,
            token: agent_token(token)?,
        },
        Wire::AlreadyRunning { url, token } => Protocol::AlreadyRunning {
            url: agent_url(&url)?,
            token: agent_token(token)?,
        },
        Wire::PortInUse { port } => {
            if port == 0 {
                return Err("port 0 is not a port");
            }
            Protocol::PortInUse { port }
        }
        Wire::Locked { pid } => Protocol::Locked { pid },
    })
}

/// Accepts only `http://127.0.0.1:<port>`, optionally followed by a single `/`, with
/// port 1..=65535. No other host, scheme, userinfo, path, query or fragment. Returns
/// the canonical form (no trailing slash).
pub fn agent_url(text: &str) -> Result<String, &'static str> {
    let rest = text
        .strip_prefix(AGENT_URL_PREFIX)
        .ok_or("the agent URL is not http://127.0.0.1:<port>")?;
    let digits_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    let (digits, tail) = rest.split_at(digits_len);
    if !(tail.is_empty() || tail == "/") {
        return Err("the agent URL has a path, query, fragment or userinfo");
    }
    let port: u16 = digits
        .parse()
        .ok()
        .filter(|port| *port != 0)
        .ok_or("the agent URL port is not 1-65535")?;
    Ok(format!("{AGENT_URL_PREFIX}{port}"))
}

/// The token goes into an HTTP header, so it must be visible ASCII and not empty.
fn agent_token(token: String) -> Result<String, &'static str> {
    let valid = !token.is_empty()
        && token.len() <= MAX_TOKEN_LEN
        && token.bytes().all(|byte| byte.is_ascii_graphic());
    if valid {
        Ok(token)
    } else {
        Err("the agent token is empty or not plain ASCII")
    }
}

/// Equality that does not stop at the first differing byte.
fn same_secret(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: &str = "00112233445566778899aabbccddeeff";

    fn line(json: &str) -> String {
        format!("{PROTOCOL_PREFIX}{json}")
    }

    fn parse(json: &str) -> Line {
        parse_protocol_line(&line(json), NONCE)
    }

    fn ready(url: &str) -> String {
        format!(r#"{{"event":"ready","nonce":"{NONCE}","url":"{url}","token":"t0k"}}"#)
    }

    #[test]
    fn parses_ready_with_the_right_nonce() {
        assert_eq!(
            parse(&ready("http://127.0.0.1:3789")),
            Line::Event(Protocol::Ready {
                url: "http://127.0.0.1:3789".into(),
                token: "t0k".into(),
            })
        );
    }

    #[test]
    fn parses_already_running() {
        assert_eq!(
            parse(&format!(
                r#"{{"event":"already-running","nonce":"{NONCE}","url":"http://127.0.0.1:4000","token":"abc"}}"#
            )),
            Line::Event(Protocol::AlreadyRunning {
                url: "http://127.0.0.1:4000".into(),
                token: "abc".into(),
            })
        );
    }

    #[test]
    fn parses_port_in_use_and_locked() {
        assert_eq!(
            parse(&format!(
                r#"{{"event":"port-in-use","nonce":"{NONCE}","port":3789}}"#
            )),
            Line::Event(Protocol::PortInUse { port: 3789 })
        );
        assert_eq!(
            parse(&format!(
                r#"{{"event":"locked","nonce":"{NONCE}","pid":12345}}"#
            )),
            Line::Event(Protocol::Locked { pid: 12345 })
        );
    }

    #[test]
    fn tolerates_surrounding_whitespace_and_newline() {
        assert_eq!(
            parse_protocol_line(
                &format!("  {PROTOCOL_PREFIX}{{\"event\":\"locked\",\"nonce\":\"{NONCE}\",\"pid\":7}}\r\n"),
                NONCE
            ),
            Line::Event(Protocol::Locked { pid: 7 })
        );
    }

    #[test]
    fn ordinary_log_lines_are_not_protocol() {
        assert_eq!(
            parse_protocol_line("2026-12-04 agent started", NONCE),
            Line::Log
        );
        assert_eq!(parse_protocol_line("", NONCE), Line::Log);
        // The prefix must match exactly, including the space after it.
        assert_eq!(parse_protocol_line("LAZYBRO_DESKTOPX {}", NONCE), Line::Log);
    }

    #[test]
    fn rejects_a_wrong_nonce() {
        assert_eq!(
            parse(r#"{"event":"locked","nonce":"ffffffffffffffffffffffffffffffff","pid":1}"#),
            Line::Untrusted("missing or wrong nonce")
        );
        // A prefix of the right nonce is not the right nonce.
        assert_eq!(
            parse(r#"{"event":"locked","nonce":"00112233","pid":1}"#),
            Line::Untrusted("missing or wrong nonce")
        );
    }

    #[test]
    fn rejects_a_missing_nonce() {
        assert_eq!(
            parse(&ready("http://127.0.0.1:3789").replace(&format!(r#""nonce":"{NONCE}","#), "")),
            Line::Untrusted("missing or wrong nonce")
        );
        assert_eq!(
            parse(r#"{"event":"locked","pid":1}"#),
            Line::Untrusted("missing or wrong nonce")
        );
    }

    #[test]
    fn an_empty_expected_nonce_accepts_nothing() {
        assert_eq!(
            parse_protocol_line(&line(r#"{"event":"locked","nonce":"","pid":1}"#), ""),
            Line::Untrusted("missing or wrong nonce")
        );
    }

    #[test]
    fn untrusted_lines_are_reported_not_accepted() {
        // A forged event in a folder name: no nonce, so it is ignored.
        assert_eq!(
            parse_protocol_line(
                &line(r#"{"event":"ready","url":"http://127.0.0.1:9","token":"x"}"#),
                NONCE
            ),
            Line::Untrusted("missing or wrong nonce")
        );
        assert_eq!(
            parse(r#"{"event":"sleeping""#),
            Line::Untrusted("malformed JSON")
        );
        assert_eq!(
            parse(&format!(r#"{{"event":"sleeping","nonce":"{NONCE}"}}"#)),
            Line::Untrusted("unknown or malformed event")
        );
    }

    #[test]
    fn events_missing_their_fields_are_untrusted() {
        assert_eq!(
            parse(&format!(r#"{{"event":"locked","nonce":"{NONCE}"}}"#)),
            Line::Untrusted("unknown or malformed event")
        );
        assert_eq!(
            parse(&format!(
                r#"{{"event":"ready","nonce":"{NONCE}","url":"http://127.0.0.1:1"}}"#
            )),
            Line::Untrusted("unknown or malformed event")
        );
        assert_eq!(
            parse(&format!(
                r#"{{"event":"port-in-use","nonce":"{NONCE}","port":70000}}"#
            )),
            Line::Untrusted("unknown or malformed event")
        );
    }

    #[test]
    fn bad_agent_urls_are_fatal_when_authenticated() {
        for url in [
            "http://127.0.0.1.evil.com:1/",
            "http://localhost:3789",
            "https://127.0.0.1:3789",
            "http://127.0.0.1:3789/x?y",
            "http://127.0.0.1:3789?y",
            "http://127.0.0.1:3789#frag",
            "http://127.0.0.1:3789/x",
            "http://user@127.0.0.1:3789",
            "http://user:pw@127.0.0.1:3789/",
            "http://127.0.0.1/",
            "http://127.0.0.1:0/",
            "http://127.0.0.1:65536",
            "http://127.1:3789",
            "HTTP://127.0.0.1:3789",
            "http://127.0.0.1:3789\\\\evil",
            "",
        ] {
            assert!(
                matches!(parse(&ready(url)), Line::Invalid(_)),
                "{url} should be refused"
            );
        }
    }

    #[test]
    fn agent_urls_are_canonicalised() {
        assert_eq!(
            agent_url("http://127.0.0.1:3789").as_deref(),
            Ok("http://127.0.0.1:3789")
        );
        assert_eq!(
            agent_url("http://127.0.0.1:3789/").as_deref(),
            Ok("http://127.0.0.1:3789")
        );
        assert_eq!(
            agent_url("http://127.0.0.1:65535").as_deref(),
            Ok("http://127.0.0.1:65535")
        );
        assert_eq!(
            agent_url("http://127.0.0.1:1").as_deref(),
            Ok("http://127.0.0.1:1")
        );
    }

    #[test]
    fn a_token_must_be_plain_ascii() {
        assert!(matches!(
            parse(&format!(
                r#"{{"event":"ready","nonce":"{NONCE}","url":"http://127.0.0.1:3789","token":""}}"#
            )),
            Line::Invalid(_)
        ));
        assert!(matches!(
            parse(&format!(
                r#"{{"event":"ready","nonce":"{NONCE}","url":"http://127.0.0.1:3789","token":"a b"}}"#
            )),
            Line::Invalid(_)
        ));
    }

    #[test]
    fn port_zero_is_refused() {
        assert!(matches!(
            parse(&format!(
                r#"{{"event":"port-in-use","nonce":"{NONCE}","port":0}}"#
            )),
            Line::Invalid(_)
        ));
    }

    #[test]
    fn a_second_event_in_one_line_is_not_parsed() {
        // The line holds one JSON object; trailing text makes it malformed.
        assert_eq!(
            parse(&format!(
                r#"{{"event":"locked","nonce":"{NONCE}","pid":1}} {{"event":"ready","nonce":"{NONCE}","url":"http://127.0.0.1:9","token":"x"}}"#
            )),
            Line::Untrusted("malformed JSON")
        );
    }

    #[test]
    fn nonces_are_hex_and_differ_per_spawn() {
        let first = new_nonce().expect("nonce");
        let second = new_nonce().expect("nonce");
        assert_eq!(first.len(), NONCE_BYTES * 2);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first, second);
    }
}
