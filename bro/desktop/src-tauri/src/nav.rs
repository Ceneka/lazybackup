//! Where the main window may navigate. Pure logic, no Tauri types, so it is tested
//! with the protocol parser.

use url::Url;

#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    /// The LazyBro agent's own origin: load it in the window.
    Allow,
    /// Any other http(s) page: open it in the system browser, keep the window as is.
    OpenExternally,
    /// Everything else (file:, javascript:, data:, about:blank, custom schemes), and
    /// everything while no agent is answering.
    Block,
}

/// `agent_origin` is the serialized origin of the serving agent (see `origin_of`).
/// None means no agent is answering (not started yet, or it crashed and has not been
/// restarted), so nothing may navigate: not to the agent, not to the browser.
pub fn decide(target: &Url, agent_origin: Option<&str>) -> Navigation {
    let Some(origin) = agent_origin else {
        return Navigation::Block;
    };
    if target.origin().ascii_serialization() == origin {
        return Navigation::Allow;
    }
    match target.scheme() {
        "http" | "https" => Navigation::OpenExternally,
        _ => Navigation::Block,
    }
}

/// Whether the desktop commands may run for a call from a webview. Only the `main`
/// window, and only while its page is on the agent's origin. `is_main` is the window
/// label check made by the caller (the label constant lives in `window.rs`).
pub fn may_use_commands(is_main: bool, page: &Url, agent_origin: Option<&str>) -> bool {
    is_main && agent_origin.is_some_and(|origin| page.origin().ascii_serialization() == origin)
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
            decide(&url("https://example.com/"), Some(AGENT)),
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
    fn nothing_navigates_without_an_agent() {
        // Before the first ready, and after a crash until the next ready: even the
        // old agent's own URL and the browser are off limits.
        for text in [
            "http://127.0.0.1:3789/",
            "https://example.com/",
            "http://localhost:3789/",
        ] {
            assert_eq!(decide(&url(text), None), Navigation::Block, "{text}");
        }
    }

    #[test]
    fn commands_need_the_main_window_on_the_agent_origin() {
        let page = url("http://127.0.0.1:3789/backups/7");
        assert!(may_use_commands(true, &page, Some(AGENT)));
        // Another window, another origin, or no agent answering: refused.
        assert!(!may_use_commands(false, &page, Some(AGENT)));
        assert!(!may_use_commands(
            true,
            &url("http://127.0.0.1:4000/"),
            Some(AGENT)
        ));
        assert!(!may_use_commands(
            true,
            &url("https://example.com/"),
            Some(AGENT)
        ));
        assert!(!may_use_commands(
            true,
            &url("http://127.0.0.1:3789@evil.example/"),
            Some(AGENT)
        ));
        assert!(!may_use_commands(true, &page, None));
        // A blob created by the agent page shares its origin.
        assert!(may_use_commands(
            true,
            &url("blob:http://127.0.0.1:3789/abc"),
            Some(AGENT)
        ));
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
