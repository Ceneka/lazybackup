//! Where the main window may navigate. Pure logic, no Tauri types, so it is tested
//! with the protocol parser.

use url::Url;

#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    /// The LazyBro agent's own origin: load it in the window.
    Allow,
    /// Any other http(s) page: open it in the system browser, keep the window as is.
    OpenExternally,
    /// Everything else (file:, javascript:, data:, about:blank, custom schemes).
    Block,
}

/// `agent_origin` is the serialized origin of the serving agent (see `origin_of`).
/// None means no agent is known yet, so nothing is same-origin.
pub fn decide(target: &Url, agent_origin: Option<&str>) -> Navigation {
    if agent_origin.is_some_and(|origin| target.origin().ascii_serialization() == origin) {
        return Navigation::Allow;
    }
    match target.scheme() {
        "http" | "https" => Navigation::OpenExternally,
        _ => Navigation::Block,
    }
}

/// Serialized origin of an agent URL, e.g. `http://127.0.0.1:3789`.
pub fn origin_of(agent_url: &str) -> Option<String> {
    Url::parse(agent_url)
        .ok()
        .map(|url| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("test URL parses")
    }

    const AGENT: &str = "http://127.0.0.1:3789";

    #[test]
    fn agent_origin_is_allowed() {
        assert_eq!(
            decide(&url("http://127.0.0.1:3789/backups/7?tab=1"), Some(AGENT)),
            Navigation::Allow
        );
        assert_eq!(
            decide(&url("http://127.0.0.1:3789/"), Some(AGENT)),
            Navigation::Allow
        );
    }

    #[test]
    fn other_port_or_scheme_on_the_same_host_is_external() {
        assert_eq!(
            decide(&url("http://127.0.0.1:4000/"), Some(AGENT)),
            Navigation::OpenExternally
        );
        assert_eq!(
            decide(&url("https://127.0.0.1:3789/"), Some(AGENT)),
            Navigation::OpenExternally
        );
        assert_eq!(
            decide(&url("http://localhost:3789/"), Some(AGENT)),
            Navigation::OpenExternally
        );
    }

    #[test]
    fn userinfo_cannot_spoof_the_agent_origin() {
        assert_eq!(
            decide(&url("http://127.0.0.1:3789@evil.example/"), Some(AGENT)),
            Navigation::OpenExternally
        );
    }

    #[test]
    fn external_web_links_open_in_the_browser() {
        assert_eq!(
            decide(&url("https://github.com/Ceneka/lazybackup"), Some(AGENT)),
            Navigation::OpenExternally
        );
        assert_eq!(
            decide(&url("https://example.com/"), None),
            Navigation::OpenExternally
        );
    }

    #[test]
    fn non_web_schemes_are_blocked() {
        for text in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:blank",
            "blob:http://evil.example/abc",
            "ms-settings:network",
        ] {
            assert_eq!(decide(&url(text), Some(AGENT)), Navigation::Block, "{text}");
            assert_eq!(decide(&url(text), None), Navigation::Block, "{text}");
        }
    }

    #[test]
    fn blob_urls_follow_their_origin() {
        // A blob the agent page created shares the agent's origin, so it may load.
        assert_eq!(
            decide(&url("blob:http://127.0.0.1:3789/abc"), Some(AGENT)),
            Navigation::Allow
        );
    }

    #[test]
    fn nothing_is_same_origin_without_an_agent() {
        assert_eq!(
            decide(&url("http://127.0.0.1:3789/"), None),
            Navigation::OpenExternally
        );
    }

    #[test]
    fn origin_of_drops_path_and_keeps_port() {
        assert_eq!(
            origin_of("http://127.0.0.1:3789/some/path").as_deref(),
            Some("http://127.0.0.1:3789")
        );
        assert_eq!(origin_of("not a url"), None);
    }
}
