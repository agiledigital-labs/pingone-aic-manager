//! `--trace-http`: each request to a tenant and its status, on stderr.
//!
//! There are two places to watch from. Most calls go through the daemon, so
//! the CLI sees the envelope it hands over and what comes back
//! ([`crate::aic::api::ApiCall::send`]). The rest it sends itself, and those
//! are watched on the wire ([`crate::http::RequestBuilderExt::send_traced`]).
//!
//! A trace is made to be pasted into a ticket, so it names no host, never
//! shows a body, and shows a header's value only when the header is on
//! [`SHOWN`]. Query values are the point of it (`_countOnly=true`), so those
//! are shown except where the name or the shape says credential.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

use reqwest::header::HeaderMap;

use crate::Result;
use crate::agent::ApiCallRequest;

const REDACTED: &str = "[redacted]";

/// Headers whose value says something about the call and nothing about the caller.
const SHOWN: [&str; 5] = [
    "accept-api-version",
    "content-type",
    "if-match",
    "if-none-match",
    crate::http::TRANSACTION_ID_HEADER,
];
/// Headers that carry a credential: named, so a reader can tell one was sent.
const CREDENTIALS: [&str; 4] = ["authorization", "cookie", "x-api-key", "x-api-secret"];

static ENABLED: AtomicBool = AtomicBool::new(false);
static NEXT: AtomicU64 = AtomicU64::new(1);

pub(crate) fn enable() {
    ENABLED.store(true, Ordering::Relaxed);
}

/// One request, from the line that says it left to the line that says what
/// came back. The number pairs the two when calls overlap.
pub(crate) struct Exchange {
    number: u64,
    started: Instant,
}

impl Exchange {
    /// A call the daemon will send. `None` when tracing is off.
    pub(crate) fn by_agent(call: &ApiCallRequest) -> Option<Self> {
        Self::start(|| agent_line(call))
    }

    /// A request this process sends.
    pub(crate) fn direct(request: &reqwest::Request) -> Option<Self> {
        Self::start(|| direct_line(request))
    }

    fn start(line: impl FnOnce() -> String) -> Option<Self> {
        if !ENABLED.load(Ordering::Relaxed) {
            return None;
        }
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        eprintln!("http #{number} > {}", line());
        Some(Self {
            number,
            started: Instant::now(),
        })
    }

    pub(crate) fn finish(self, outcome: &str) {
        eprintln!(
            "http #{} < {outcome} in {} ms",
            self.number,
            self.started.elapsed().as_millis()
        );
    }
}

/// What the daemon's reply says about the call. It reports a status only for
/// a refusal, so a success is `2xx`.
pub(crate) fn agent_outcome(reply: &Result<crate::agent::Response>) -> String {
    use crate::agent::Response;
    match reply {
        Ok(Response::Json { .. }) => "2xx".into(),
        Ok(Response::ApiError { status, .. }) => status.to_string(),
        Ok(Response::Transport { .. }) => "no response".into(),
        Ok(Response::Locked) => "not sent: the agent is locked".into(),
        Ok(Response::ProdConfirmRequired) => "not sent: production needs confirmation".into(),
        Ok(_) | Err(_) => "no status from the agent".into(),
    }
}

fn agent_line(call: &ApiCallRequest) -> String {
    let form = call.content_type.as_deref() == Some(crate::aic::api::FORM_CONTENT_TYPE);
    let mut notes = Vec::new();
    // The daemon's own defaults, from `AicClient::call`.
    if !form {
        notes.push(format!(
            "accept-api-version: {}",
            call.api_version
                .as_deref()
                .unwrap_or(crate::aic::DEFAULT_API_VERSION)
        ));
        notes.push(format!("authorization: {REDACTED}"));
    }
    if let Some(revision) = &call.if_match {
        notes.push(format!("if-match: {revision}"));
    }
    if let Some(id) = &call.transaction_id {
        notes.push(format!("{}: {id}", crate::http::TRANSACTION_ID_HEADER));
    }
    if let Some(body) = &call.body {
        let size = body
            .as_str()
            .filter(|_| form)
            .map_or_else(|| body.to_string().len(), str::len);
        notes.push(body_note(size));
    }
    format!(
        "{} {} [{}] via agent, tenant {}",
        call.method,
        redact_path(&call.path),
        notes.join("; "),
        call.tenant
    )
}

fn direct_line(request: &reqwest::Request) -> String {
    let url = request.url();
    let path = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_owned(),
    };
    let mut notes = header_notes(request.headers());
    if let Some(body) = request.body() {
        notes.push(
            body.as_bytes()
                .map_or_else(|| "body not shown".into(), |bytes| body_note(bytes.len())),
        );
    }
    format!(
        "{} {} [{}]",
        request.method(),
        redact_path(&path),
        notes.join("; ")
    )
}

fn body_note(bytes: usize) -> String {
    format!("{bytes}-byte body not shown")
}

fn header_notes(headers: &HeaderMap) -> Vec<String> {
    headers
        .iter()
        .filter_map(|(name, value)| {
            let name = name.as_str();
            if CREDENTIALS.contains(&name) {
                return Some(format!("{name}: {REDACTED}"));
            }
            SHOWN
                .contains(&name)
                .then(|| format!("{name}: {}", String::from_utf8_lossy(value.as_bytes())))
        })
        .collect()
}

/// `path` with the value of every credential-bearing query parameter removed.
/// The rest is left as sent, encoding included, because that is what a reader
/// compares with a log or a doc.
fn redact_path(path: &str) -> String {
    let Some((route, query)) = path.split_once('?') else {
        return path.to_owned();
    };
    let fields = query
        .split('&')
        .map(|field| match field.split_once('=') {
            Some((name, value)) if is_credential(name, value) => format!("{name}={REDACTED}"),
            _ => field.to_owned(),
        })
        .collect::<Vec<_>>();
    format!("{route}?{}", fields.join("&"))
}

fn is_credential(name: &str, value: &str) -> bool {
    const NAMES: [&str; 9] = [
        "token",
        "secret",
        "password",
        "passwd",
        "assertion",
        "credential",
        "id_token_hint",
        "api_key",
        "apikey",
    ];
    // Exact, because `_code`-like names are ordinary: an authorization code
    // and the PKCE verifier are the two that are not.
    const EXACT: [&str; 4] = ["code", "code_verifier", "state", "nonce"];
    let name = url::form_urlencoded::parse(name.as_bytes())
        .next()
        .map_or_else(String::new, |(name, _)| name.to_ascii_lowercase());
    // Base64url of `{"`, which begins every JWT, wherever it sits in a filter.
    NAMES.iter().any(|one| name.contains(one))
        || EXACT.contains(&name.as_str())
        || value.contains("eyJ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::RequestBuilderExt;

    fn call(path: &str) -> ApiCallRequest {
        ApiCallRequest {
            tenant: "sandbox".into(),
            method: "GET".into(),
            path: path.into(),
            body: None,
            confirmed_prod: false,
            content_type: None,
            api_version: None,
            if_match: None,
            transaction_id: None,
        }
    }

    #[test]
    fn a_call_through_the_agent_shows_its_query_and_version() {
        let mut call = call("/openidm/sync/queue?_queryFilter=true&_countOnly=true");
        call.api_version = Some("protocol=2.2,resource=1.0".into());
        assert_eq!(
            agent_line(&call),
            "GET /openidm/sync/queue?_queryFilter=true&_countOnly=true \
             [accept-api-version: protocol=2.2,resource=1.0; authorization: [redacted]] \
             via agent, tenant sandbox"
        );
    }

    #[test]
    fn a_body_is_counted_and_never_shown() {
        let mut json = call("/openidm/managed/alpha_user/x");
        json.body = Some(serde_json::json!({"password": "hunter2"}));
        assert!(agent_line(&json).contains("22-byte body not shown"));
        assert!(!agent_line(&json).contains("hunter2"));

        let mut form = call("/am/oauth2/access_token");
        form.content_type = Some(crate::aic::api::FORM_CONTENT_TYPE.into());
        form.body = Some("client_secret=hunter2".into());
        let line = agent_line(&form);
        assert!(line.contains("[21-byte body not shown]"), "{line}");
    }

    #[test]
    fn a_direct_request_shows_no_host_and_no_credential() {
        let request = reqwest::Client::new()
            .post("https://tenant.example.com/monitoring/logs?source=am-access")
            .bearer_auth("bearer-value")
            .header("x-api-key", "key-value")
            .header("x-api-secret", "secret-value")
            .header("x-unlisted", "unlisted-value")
            .header("Accept-API-Version", "resource=1.0")
            .aic_transaction_id()
            .body("body-value")
            .build()
            .unwrap();
        let line = direct_line(&request);
        assert!(line.starts_with("POST /monitoring/logs?source=am-access ["));
        assert!(line.contains("accept-api-version: resource=1.0"));
        assert!(line.contains("x-forgerock-transactionid: aic-"));
        assert!(line.contains("x-api-secret: [redacted]"));
        assert!(line.contains("10-byte body not shown"));
        for hidden in ["example.com", "-value"] {
            assert!(!line.contains(hidden), "{hidden} in {line}");
        }
    }

    #[test]
    fn credentials_in_a_query_are_removed_and_the_rest_is_left_as_sent() {
        for (query, expected) in [
            ("access_token=abc&x=1", "access_token=[redacted]&x=1"),
            ("client%5Fsecret=abc", "client%5Fsecret=[redacted]"),
            ("code=abc&error_code=7", "code=[redacted]&error_code=7"),
            ("q=a%20eyJhbGciOi", "q=[redacted]"),
            (
                "_queryFilter=userName+eq+%22a%22&_countOnly=true",
                "_queryFilter=userName+eq+%22a%22&_countOnly=true",
            ),
            ("flag", "flag"),
        ] {
            assert_eq!(
                redact_path(&format!("/p?{query}")),
                format!("/p?{expected}")
            );
        }
        assert_eq!(redact_path("/p"), "/p");
    }

    #[test]
    fn nothing_is_traced_unless_asked() {
        // `enable` is process-wide, so no test calls it.
        assert!(Exchange::by_agent(&call("/p")).is_none());
    }
}
