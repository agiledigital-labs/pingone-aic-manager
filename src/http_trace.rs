//! `--trace-http`: each request to a tenant and its status, on stderr.
//!
//! There are two places to watch from. Most calls go through the daemon, so
//! the CLI sees the envelope it hands over and what comes back
//! ([`crate::aic::api::ApiCall::send`]). The rest it sends itself, and those
//! are watched on the wire ([`crate::http::RequestBuilderExt::send_traced`]).
//!
//! A trace is made to be pasted into a ticket, so it names no host, never
//! shows a body, and shows a header's value only when the header is on
//! [`SHOWN`]. Paths and query values are the point of it (`_countOnly=true`),
//! so those are shown except where the name or the shape says credential or
//! URL. What an operator types into a filter has neither, and is shown.

use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

use base64::Engine;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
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

/// Base64url that forgives what a hand-cut value gets wrong.
const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
);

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
    open: bool,
}

/// One line, whatever a path holds, and never a panic: a closed stderr must
/// not stop a command whose write the tenant has already accepted.
fn print(line: &str) {
    let _ = writeln!(std::io::stderr(), "{}", one_line(line));
}

fn one_line(text: &str) -> String {
    let mut line = String::with_capacity(text.len());
    for character in text.chars() {
        if character.is_control() {
            line.extend(character.escape_default());
        } else {
            line.push(character);
        }
    }
    line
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
        print(&format!("http #{number} > {}", line()));
        Some(Self {
            number,
            started: Instant::now(),
            open: true,
        })
    }

    pub(crate) fn finish(mut self, outcome: &str) {
        self.close(outcome);
    }

    fn close(&mut self, outcome: &str) {
        self.open = false;
        print(&self.closing_line(outcome));
    }

    fn closing_line(&self, outcome: &str) -> String {
        format!(
            "http #{} < {outcome} in {} ms",
            self.number,
            self.started.elapsed().as_millis()
        )
    }
}

/// A call abandoned by its caller, such as a query past its time limit.
impl Drop for Exchange {
    fn drop(&mut self) {
        if self.open {
            self.close("given up waiting");
        }
    }
}

/// What the daemon's reply says about the call. It reports a status only for
/// a refusal, so a success is `2xx`, and not whether the refusal was of this
/// call or of the token request it made first, so the line says who reported it.
pub(crate) fn agent_outcome(reply: &Result<crate::agent::Response>) -> String {
    use crate::agent::Response;
    match reply {
        Ok(Response::Json { .. }) => "2xx".into(),
        Ok(Response::ApiError { status, .. }) => format!("{status} reported by the agent"),
        // The daemon also says this when a status arrived and the body then failed.
        Ok(Response::Transport { .. }) => "no complete response".into(),
        Ok(Response::Locked) => "not sent: the agent is locked".into(),
        Ok(Response::ProdConfirmRequired) => "not sent: production needs confirmation".into(),
        Ok(_) | Err(_) => "no status from the agent".into(),
    }
}

/// What came back for a request to `sent`. The client follows redirects
/// itself, so the status may belong to another URL, and the hops between are
/// not seen here.
pub(crate) fn direct_outcome(
    sent: &reqwest::Url,
    reply: &reqwest::Result<reqwest::Response>,
) -> String {
    let reply = match reply {
        Ok(reply) => reply,
        Err(error) if error.is_redirect() => return "a redirect that was not followed".into(),
        // A redirect may have been answered before the request that failed.
        Err(_) => return "no final response".into(),
    };
    let status = reply.status().as_u16();
    let answered = reply.url();
    if answered == sent {
        return status.to_string();
    }
    let host = if answered.origin() == sent.origin() {
        ""
    } else {
        "another origin, "
    };
    format!(
        "{status} after a redirect to {host}{}",
        redact_path(&path_of(answered))
    )
}

fn agent_line(call: &ApiCallRequest) -> String {
    let form = call.method == "POST"
        && call.content_type.as_deref() == Some(crate::aic::api::FORM_CONTENT_TYPE);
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
        // It is a record's `_rev`, which is whatever the tenant returned.
        notes.push(format!("if-match: {}", shown(revision, revision)));
    }
    if let Some(id) = &call.transaction_id {
        notes.push(format!(
            "{}: {}",
            crate::http::TRANSACTION_ID_HEADER,
            shown(id, id)
        ));
    }
    if call.method != "GET" {
        // `AicClient::call` sends a write that has no body as JSON `null`.
        let body = call.body.as_ref().unwrap_or(&serde_json::Value::Null);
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
        // A tenant may be configured under its hostname.
        if call.tenant.contains('.') {
            REDACTED
        } else {
            &call.tenant
        }
    )
}

fn direct_line(request: &reqwest::Request) -> String {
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
        redact_path(&path_of(request.url())),
        notes.join("; ")
    )
}

fn path_of(url: &reqwest::Url) -> String {
    match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_owned(),
    }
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
            SHOWN.contains(&name).then(|| {
                let value = String::from_utf8_lossy(value.as_bytes());
                format!("{name}: {}", shown(&value, &value))
            })
        })
        .collect()
}

/// `path` without the segments and query values that are, by name or shape, a
/// credential or a URL. The rest is left as sent, encoding included, because
/// that is what a reader compares with a log or a doc.
fn redact_path(path: &str) -> String {
    let (route, query) = path
        .split_once('?')
        .map_or((path, None), |(route, query)| (route, Some(query)));
    let mut segments: Vec<&str> = route.split('/').collect();
    // A URL written into the path runs across segments, some of it encoded or
    // none. The first prefix that holds one ends just past its scheme, so the
    // shortest tail of that prefix to hold it starts where the URL does.
    let holds_url = |part: &[&str]| decode(&part.join("/").replace('+', "%2B")).contains("://");
    if let Some(end) = (1..=segments.len()).find(|&end| holds_url(&segments[..end])) {
        let start = (0..end)
            .rfind(|&start| holds_url(&segments[start..end]))
            .unwrap_or(0);
        segments.truncate(start);
        segments.push(REDACTED);
    }
    let route = segments
        .into_iter()
        // A plus is a space in a query only.
        .map(|segment| shown(segment, &segment.replace('+', "%2B")))
        .collect::<Vec<_>>()
        .join("/");
    let Some(query) = query else {
        return route;
    };
    let fields = query
        .split('&')
        .map(|field| match field.split_once('=') {
            _ if is_token_or_url(field.split('=').next().unwrap_or_default()) => REDACTED.into(),
            Some((name, value)) if is_credential(name) || is_token_or_url(value) => {
                format!("{name}={REDACTED}")
            }
            _ => field.to_owned(),
        })
        .collect::<Vec<_>>();
    format!("{route}?{}", fields.join("&"))
}

fn is_credential(name: &str) -> bool {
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
        .map_or_else(String::new, |(name, _)| {
            name.to_ascii_lowercase().replace('-', "_")
        });
    NAMES.iter().any(|one| name.contains(one)) || EXACT.contains(&name.as_str())
}

/// `text`, unless what it encodes is a credential or a URL.
fn shown<'a>(text: &'a str, encoded: &str) -> &'a str {
    if is_token_or_url(encoded) {
        REDACTED
    } else {
        text
    }
}

/// `text` with its percent-encoding undone, however many times it was applied.
fn decode(text: &str) -> String {
    let mut text = text.to_owned();
    loop {
        let decoded = url::form_urlencoded::parse(text.as_bytes())
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<String>();
        if !decoded.contains('%') || decoded.len() >= text.len() {
            return decoded;
        }
        // A plus that was encoded is one, not the space a second pass would read.
        text = decoded.replace('+', "%2B");
    }
}

/// A JWT, a session token or a URL, wherever it sits in the text, encoded or
/// not. Base64url of `{"` begins every JWT. A SAML entity's id in a path is
/// base64url of a URL, whose scheme may be in any case, so runs are decoded. A
/// session token has no mark but its length, which no id here comes near.
fn is_token_or_url(text: &str) -> bool {
    let decoded = decode(text);
    let long = decoded
        .split(|c: char| !(c.is_ascii_alphanumeric() || "-_.*+/".contains(c)))
        .any(|run| run.len() >= 80);
    let encoded_url = decoded
        .split(|c: char| !(c.is_ascii_alphanumeric() || "-_".contains(c)))
        .any(|run| {
            // A length no base64 has is a cut-off one: drop the odd character.
            let whole = run.len() - usize::from(run.len() % 4 == 1);
            LENIENT
                .decode(&run[..whole])
                .is_ok_and(|bytes| bytes.windows(3).any(|three| three == b"://"))
        });
    long || encoded_url || decoded.contains("eyJ") || decoded.contains("://")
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
    fn a_call_that_names_no_version_shows_the_default_and_a_hostname_tenant_is_hidden() {
        let mut call = call("/p");
        call.tenant = "tenant.example.com".into();
        assert_eq!(
            agent_line(&call),
            format!(
                "GET /p [accept-api-version: {}; authorization: [redacted]] \
                 via agent, tenant [redacted]",
                crate::aic::DEFAULT_API_VERSION
            )
        );
    }

    #[test]
    fn only_a_post_is_sent_as_a_form() {
        // The daemon sends any other method as JSON, whatever its content type says.
        let mut put = call("/p");
        put.method = "PUT".into();
        put.content_type = Some(crate::aic::api::FORM_CONTENT_TYPE.into());
        put.body = Some("a=b".into());
        let line = agent_line(&put);
        assert!(line.contains("authorization: [redacted]"), "{line}");
        assert!(line.contains("5-byte body not shown"), "{line}");
    }

    #[test]
    fn overlapping_requests_close_under_their_own_numbers() {
        let exchange = |number| Exchange {
            number,
            started: Instant::now(),
            open: false,
        };
        let (first, second) = (exchange(7), exchange(8));
        NEXT.fetch_add(2, Ordering::Relaxed);
        assert!(second.closing_line("200").starts_with("http #8 < 200 in "));
        assert!(first.closing_line("404").starts_with("http #7 < 404 in "));
    }

    #[test]
    fn a_header_that_holds_a_url_is_hidden() {
        let mut patch = call("/p");
        patch.if_match = Some("https://tenant.example.com/rev-1".into());
        assert!(agent_line(&patch).contains("if-match: [redacted]"));
        patch.if_match = Some("00000000a1b2c3d4".into());
        assert!(agent_line(&patch).contains("if-match: 00000000a1b2c3d4"));
        let direct = crate::http::client_builder()
            .build()
            .unwrap()
            .put("https://tenant.example.com/p")
            .header("if-match", "https://tenant.example.com/rev-1")
            .build()
            .unwrap();
        assert!(direct_line(&direct).contains("if-match: [redacted]"));
    }

    #[test]
    fn a_url_is_found_however_much_of_it_is_encoded() {
        for url in [
            "https://tenant.example.com/login",
            "https%3A//tenant.example.com/login",
            "https:%2F%2Ftenant.example.com/login",
            "https:/%2Ftenant.example.com/login",
            "https%3a%2f%2ftenant.example.com%2flogin",
            "https%253A%252F%252Ftenant.example.com",
        ] {
            assert_eq!(
                redact_path(&format!("/continue/{url}")),
                "/continue/[redacted]",
                "{url}"
            );
            assert_eq!(redact_path(&format!("/p?go={url}")), "/p?go=[redacted]");
        }
        assert_eq!(redact_path("/a//b/c:d/100%25"), "/a//b/c:d/100%25");
    }

    #[test]
    fn a_long_token_is_found_in_either_base64_alphabet() {
        for joiner in ["%2B", "%2F", "_", "-"] {
            let token = format!("abcde{joiner}").repeat(16);
            let filter = format!("/payload+eq+%22Bearer+{token}%22");
            assert_eq!(
                redact_path(&format!("/monitoring/logs?_queryFilter={filter}")),
                "/monitoring/logs?_queryFilter=[redacted]"
            );
        }
        let words = "/payload+co+%22word%22+and+".repeat(8);
        let path = format!("/monitoring/logs?_queryFilter={words}");
        assert_eq!(redact_path(&path), path);
    }

    #[test]
    fn a_call_never_sent_says_why() {
        use crate::agent::Response;
        assert_eq!(
            agent_outcome(&Ok(Response::ProdConfirmRequired)),
            "not sent: production needs confirmation"
        );
    }

    #[test]
    fn a_body_is_counted_and_never_shown() {
        let mut json = call("/openidm/managed/alpha_user/x");
        json.method = "PUT".into();
        json.body = Some(serde_json::json!({"password": "hunter2"}));
        assert!(agent_line(&json).contains("22-byte body not shown"));
        assert!(!agent_line(&json).contains("hunter2"));

        let mut form = call("/am/oauth2/access_token");
        form.method = "POST".into();
        form.content_type = Some(crate::aic::api::FORM_CONTENT_TYPE.into());
        form.body = Some("client_secret=hunter2".into());
        let line = agent_line(&form);
        assert!(line.contains("[21-byte body not shown]"), "{line}");

        let mut empty = call("/environment/promotion/lock");
        assert!(!agent_line(&empty).contains("body"));
        empty.method = "DELETE".into();
        assert!(agent_line(&empty).contains("4-byte body not shown"));
    }

    #[test]
    fn a_control_character_does_not_break_the_line() {
        assert_eq!(one_line("a\nb\u{1b}[2Jé"), "a\\nb\\u{1b}[2Jé");
    }

    #[tokio::test]
    async fn a_redirected_status_names_the_path_that_answered() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut head = [0; 4096];
                let size = stream.read(&mut head).await.unwrap();
                let head = String::from_utf8_lossy(&head[..size]).into_owned();
                let location = if head.starts_with("GET /same") {
                    "/end?token=abc".to_owned()
                } else if head.starts_with("GET /loop") {
                    "/loop".to_owned()
                } else if head.starts_with("GET /other") {
                    format!("http://localhost:{port}/end")
                } else {
                    String::new()
                };
                let status = if location.is_empty() {
                    "200 OK"
                } else {
                    "302 Found"
                };
                let reply = format!(
                    "HTTP/1.1 {status}\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        for (path, expected) in [
            ("/end", "200"),
            ("/same", "200 after a redirect to /end?token=[redacted]"),
            ("/other", "200 after a redirect to another origin, /end"),
            ("/loop", "a redirect that was not followed"),
        ] {
            let sent: reqwest::Url = format!("http://127.0.0.1:{port}{path}").parse().unwrap();
            let reply = reqwest::get(sent.clone()).await;
            assert_eq!(direct_outcome(&sent, &reply), expected);
        }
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
    fn credentials_and_urls_are_removed_and_the_rest_is_left_as_sent() {
        for (query, expected) in [
            ("access_token=abc&x=1", "access_token=[redacted]&x=1"),
            ("client%5Fsecret=abc", "client%5Fsecret=[redacted]"),
            ("code=abc&error_code=7", "code=[redacted]&error_code=7"),
            ("api-key=abc", "api-key=[redacted]"),
            ("q=a%20eyJhbGciOi", "q=[redacted]"),
            ("https://tenant.example.com/x", "[redacted]"),
            (
                "redirect_uri=https%3A%2F%2Ftenant.example.com%2Fx",
                "redirect_uri=[redacted]",
            ),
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
        assert_eq!(
            redact_path("/saml2/remote/aHR0cHM6Ly9zcC1hLmV4YW1wbGUuY29t?a=1"),
            "/saml2/remote/[redacted]?a=1"
        );
        // base64url of `HTTPS://sp-a.example.com`.
        assert_eq!(
            redact_path("/saml2/remote/SFRUUFM6Ly9zcC1hLmV4YW1wbGUuY29t"),
            "/saml2/remote/[redacted]"
        );
        assert_eq!(
            redact_path("/continue/https://tenant.example.com/login?a=1"),
            "/continue/[redacted]?a=1"
        );
        let id = "/managed/alpha_user/0f7a5c1e-3b52-4a55-9d0e-6a1c2b3d4e5f";
        assert_eq!(redact_path(id), id);
        assert_eq!(redact_path("/x/%65yJhbGciOi/y"), "/x/[redacted]/y");
        assert_eq!(redact_path("/x/eyJhbGciOi/y"), "/x/[redacted]/y");
        let token = "aB3-_.*".repeat(12);
        assert_eq!(redact_path(&format!("/x/{token}")), "/x/[redacted]");
        assert_eq!(
            redact_path(&format!("/x?_queryFilter=t+eq+%22{token}%22")),
            "/x?_queryFilter=[redacted]"
        );
    }

    #[test]
    fn nothing_is_traced_unless_asked() {
        // `enable` is process-wide, so no test calls it.
        assert!(Exchange::by_agent(&call("/p")).is_none());
    }
}
