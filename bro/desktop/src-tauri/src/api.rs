//! Calls into the local LazyBro API. Plain HTTP to 127.0.0.1 only; no TLS.
//! Every call here blocks, so run them off the UI thread (`spawn_blocking`).

use std::time::Duration;

use ureq::Agent;

const TOKEN_HEADER: &str = "X-LazyBro-Token";
const CSRF_HEADER: &str = "X-LazyBro-Csrf";

/// Sync can take a while on a large backlog; the other calls answer quickly.
const SYNC_TIMEOUT: Duration = Duration::from_secs(600);
const SHORT_TIMEOUT: Duration = Duration::from_secs(5);

fn agent(timeout: Duration) -> Agent {
    Agent::config_builder()
        .timeout_global(Some(timeout))
        .build()
        .into()
}

/// True when `GET /api/health` answers with a 2xx status.
pub fn is_healthy(base: &str, token: &str) -> bool {
    agent(SHORT_TIMEOUT)
        .get(format!("{base}/api/health"))
        .header(TOKEN_HEADER, token)
        .call()
        .is_ok()
}

pub fn sync_now(base: &str, token: &str) -> Result<(), String> {
    post(base, token, "/api/sync", SYNC_TIMEOUT)
}

pub fn request_quit(base: &str, token: &str) -> Result<(), String> {
    post(base, token, "/api/quit", SHORT_TIMEOUT)
}

/// Non-GET requests need the CSRF header and a JSON body (`{}` is enough).
fn post(base: &str, token: &str, path: &str, timeout: Duration) -> Result<(), String> {
    agent(timeout)
        .post(format!("{base}{path}"))
        .header(TOKEN_HEADER, token)
        .header(CSRF_HEADER, "1")
        .header("Content-Type", "application/json")
        .send("{}")
        .map(|_| ())
        .map_err(|error| error.to_string())
}
