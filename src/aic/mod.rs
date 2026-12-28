pub mod api;
pub mod auth;
pub(crate) mod external;
use std::sync::{Arc, Mutex};

use auth::TokenCache;
use external::ExternalToken;

use crate::agent::ApiCallRequest;
use crate::config::tenant::{Tenant, TenantTheme};
use crate::http::RequestBuilderExt;
use crate::{Error, Result};

/// The `Accept-API-Version` a call goes out with when it names none.
pub(crate) const DEFAULT_API_VERSION: &str = "resource=1.0";

/// How long a request waits for another's mint. A mint normally answers well
/// inside a second.
const MINT_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Internal-only: the in-process AIC HTTP client used by the agent daemon.
/// Frontends (TUI + CLI) normally go through `aic::api` / feature API modules so
/// tenant administration calls normally land on the daemon's token cache and
/// connection pool. `external` owns the direct CLI transport with a supplied
/// bearer. The user-token exchange and unauthenticated metadata export also
/// build their direct clients here.
#[derive(Clone)]
pub(crate) struct AicClient {
    pub tenant: Tenant,
    http: reqwest::Client,
    /// The same transport with redirects switched off, for the one endpoint
    /// that sends no credential — see [`Self::get_text_unauthenticated`].
    http_no_redirect: reqwest::Client,
    pub token_cache: Arc<Mutex<TokenCache>>,
    /// Held while minting, so requests that find the cache empty together share
    /// one token instead of each asking for its own. A request waits at most
    /// [`MINT_WAIT`] for it, then mints for itself.
    minting: Arc<tokio::sync::Mutex<()>>,
    mint_wait: std::time::Duration,
    /// The private JWK used to mint tokens.
    jwk: serde_json::Value,
    external_token: Option<ExternalToken>,
}

/// Optional headers on a JSON write. Journaled calls choose their id before
/// dispatch; ordinary calls still receive a fresh id in this transport.
#[derive(Default)]
pub(crate) struct WriteHeaders<'a> {
    pub api_version: Option<&'a str>,
    pub if_match: Option<&'a str>,
    pub transaction_id: Option<&'a str>,
}

impl<'a> WriteHeaders<'a> {
    pub(crate) fn new(
        api_version: Option<&'a str>,
        if_match: Option<&'a str>,
        transaction_id: Option<&'a str>,
    ) -> Self {
        Self {
            api_version,
            if_match,
            transaction_id,
        }
    }
}

impl AicClient {
    pub fn new(tenant: Tenant, jwk: serde_json::Value) -> Self {
        Self::build(tenant, jwk, None)
    }

    fn with_external_token(tenant: Tenant, token: ExternalToken) -> Self {
        Self::build(tenant, serde_json::Value::Null, Some(token))
    }

    fn build(
        tenant: Tenant,
        jwk: serde_json::Value,
        external_token: Option<ExternalToken>,
    ) -> Self {
        // A connect timeout, because callers are not free to cancel: `script
        // watch` treats a tenant write plus its snapshot update as one
        // uncancellable step — dropping the future cannot retract a PUT the
        // server already accepted — so the transport is the only thing that can
        // bound a hang, and reqwest defaults to waiting forever.
        //
        // NOT a response timeout. This client is shared with calls whose
        // legitimate duration the caller chooses: `aic sync recon --wait
        // --timeout 10m` is one synchronous POST holding the connection open
        // for `waitForCompletion=true`, and any global cap would abort it. The
        // fix is a per-request timeout, which needs `ApiCallRequest` to carry
        // one and every `AicClient` verb to forward it; until then a hung
        // *response* is still unbounded, and the connect timeout only catches
        // the common case of a host that never answers.
        let builder =
            || crate::http::client_builder().connect_timeout(std::time::Duration::from_secs(10));
        // Confinement to the tenant is the point of the unauthenticated
        // transport, and `url()` only confines the request we *send*. reqwest
        // follows up to ten redirects by default, so a 302 could hand the
        // SAML metadata classifier a valid-looking descriptor fetched from
        // somewhere else entirely, which it would then write to --out. A
        // redirect off this path is a tenant misconfiguration or an
        // interception; either way the answer is to stop, not to follow.
        let http_no_redirect = builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build reqwest client");
        let http = if external_token.is_some() {
            http_no_redirect.clone()
        } else {
            builder().build().expect("failed to build reqwest client")
        };
        Self {
            tenant,
            http,
            http_no_redirect,
            token_cache: Arc::new(Mutex::new(TokenCache::new())),
            minting: Arc::new(tokio::sync::Mutex::new(())),
            mint_wait: MINT_WAIT,
            jwk,
            external_token,
        }
    }

    pub async fn bearer(&self) -> Result<String> {
        if let Some(token) = &self.external_token {
            return token.value().map(str::to_owned);
        }
        self.bearer_with_min_ttl(auth::MIN_TTL_FOR_OUR_OWN_REQUEST)
            .await
            .map(|(token, _)| token)
    }

    /// A bearer and its expiry with at least `min_ttl` seconds left, minting a fresh one if
    /// the cached token is shorter-lived than that. If a fresh token cannot
    /// meet the floor, report the lifetime issued by the tenant.
    pub async fn bearer_with_min_ttl(&self, min_ttl: i64) -> Result<(String, i64)> {
        if let Some(cached) = self.cached_bearer(min_ttl) {
            return Ok(cached);
        }
        let _minting = tokio::time::timeout(self.mint_wait, self.minting.lock()).await;
        // Another request may have minted while this one waited. If its mint
        // stalled instead, this one makes its own attempt.
        if let Some(cached) = self.cached_bearer(min_ttl) {
            return Ok(cached);
        }
        let minted = auth::mint_token(&self.http, &self.tenant, &self.jwk).await?;
        auth::check_minted_min_ttl(minted.expires_in, min_ttl)?;
        {
            let mut cache = self.token_cache.lock().unwrap();
            cache.store(minted.access_token.clone(), minted.expires_at);
        }
        Ok((minted.access_token, minted.expires_at))
    }

    fn cached_bearer(&self, min_ttl: i64) -> Option<(String, i64)> {
        let cache = self.token_cache.lock().unwrap();
        cache
            .get_with_min_ttl(min_ttl)
            .map(|(token, expires_at)| (token.to_string(), expires_at))
    }

    /// Mint a token that carries only `scopes`, and do not store it.
    ///
    /// The normal cache is the full scope list this install requests. A
    /// down-scoped token must not replace it: the next ordinary call would
    /// then go out with less access than it asked for.
    pub async fn mint_downscoped(&self, scopes: &[String]) -> Result<auth::MintedToken> {
        let tenant = auth::downscoped_tenant(&self.tenant, scopes)?;
        auth::mint_token(&self.http, &tenant, &self.jwk).await
    }

    /// `GET` a JSON document. On a [`retry_safe`] path a `502`/`503`/`504`
    /// is retried, twice, with a short backoff: operators saw intermittent
    /// gateway errors on plain config reads that an immediate manual retry
    /// cleared. A gateway error does not say the request did not run, so
    /// only a path known to have no side effects is retried — a `GET` of a
    /// custom endpoint runs its script — and writes never are.
    pub async fn get(&self, path: &str, api_version: Option<&str>) -> Result<serde_json::Value> {
        let url = self.url(path);
        let retryable = retry_safe(path);
        let mut attempt = 0;
        let mut sent = Vec::new();
        loop {
            let token = self.bearer().await?;
            let (resp, transaction) = self
                .send(
                    self.http
                        .get(&url)
                        .bearer_auth(&token)
                        .header(
                            "Accept-API-Version",
                            api_version.unwrap_or(DEFAULT_API_VERSION),
                        )
                        .header("Accept", "application/json")
                        .aic_transaction_id(),
                )
                .await?;
            sent.extend(transaction);
            if retryable && let Some(delay) = gateway_retry_delay(resp.status(), attempt) {
                tracing::warn!(status = %resp.status(), path, attempt, "retrying GET after a gateway error");
                attempt += 1;
                tokio::time::sleep(delay).await;
                continue;
            }
            return self.check_response(resp, &sent).await;
        }
    }

    /// `GET` a non-JSON body with **no** `Authorization` header.
    ///
    /// The one endpoint this exists for is AM's SAML metadata-export JSP,
    /// which is unauthenticated (verified: the body is byte-identical with and
    /// without a bearer, `docs/api/06-saml.md`) and answers `text/xml`. Both
    /// halves are the reason it is not `get`: that path attaches the
    /// service-account bearer and decodes the body as JSON.
    ///
    /// Sending no credential is the point, not a shortcut. An endpoint that
    /// does not need the service-account bearer must not receive it, and this
    /// method has no way to attach one.
    ///
    /// Confinement takes two things, and used to have one. [`Self::url`]
    /// prefixes the tenant base URL unconditionally, so the request we
    /// *send* cannot leave the tenant host whatever `path` says — and then
    /// reqwest's default policy would have followed up to ten redirects off
    /// it. The response body here is classified and written to a file, so a
    /// 302 was enough to save another host's document under the entity's
    /// name. This transport does not follow redirects at all: a 3xx arrives
    /// as the non-success status it is.
    ///
    /// A non-2xx status is still an error — but note that for the JSP a
    /// *failed* export is a 200, so the caller must classify the body too.
    pub async fn get_text_unauthenticated(&self, path: &str) -> Result<String> {
        let resp = self
            .unauthenticated_request(reqwest::Method::GET, path)
            .send_traced()
            .await?;
        let status = resp.status();
        let body = resp.text().await?;
        if status.is_success() {
            Ok(body)
        } else {
            Err(Error::Api {
                status: status.as_u16(),
                body,
            })
        }
    }

    fn unauthenticated_request(
        &self,
        method: reqwest::Method,
        path: &str,
    ) -> reqwest::RequestBuilder {
        self.http_no_redirect
            .request(method, self.url(path))
            .aic_transaction_id()
    }

    /// Write method — checks prod confirmation for prod-themed tenants.
    /// `api_version` overrides the `Accept-API-Version` header (default
    /// `resource=1.0`); AM scripts pass `protocol=2.0,resource=1.0`.
    pub async fn write(
        &self,
        method: reqwest::Method,
        path: &str,
        body: serde_json::Value,
        confirmed_prod: bool,
        headers: WriteHeaders<'_>,
    ) -> Result<serde_json::Value> {
        self.ensure_write_allowed(confirmed_prod)?;
        let token = self.bearer().await?;
        let (resp, transaction) = self
            .send(self.json_request(method, path, body, &token, headers))
            .await?;
        self.check_response(resp, transaction.as_slice()).await
    }

    fn json_request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: serde_json::Value,
        token: &str,
        headers: WriteHeaders<'_>,
    ) -> reqwest::RequestBuilder {
        let request = self
            .http
            .request(method, self.url(path))
            .bearer_auth(token)
            .header(
                "Accept-API-Version",
                headers.api_version.unwrap_or(DEFAULT_API_VERSION),
            )
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .header(
                crate::http::TRANSACTION_ID_HEADER,
                headers
                    .transaction_id
                    .map(str::to_owned)
                    .unwrap_or_else(crate::http::transaction_id),
            )
            .json(&body);
        match headers.if_match {
            Some(revision) => request.header("If-Match", revision),
            None => request,
        }
    }

    pub async fn write_form(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &str,
        confirmed_prod: bool,
    ) -> Result<serde_json::Value> {
        self.write_form_with_authorization(method, path, body, confirmed_prod, None)
            .await
    }

    /// Send a form body with an optional caller-owned Authorization value.
    ///
    /// This never consults the service-account token cache. The only accepted
    /// credential is the value explicitly supplied by the token-exchange
    /// caller, such as an OAuth2 client's Basic credential.
    pub async fn write_form_with_authorization(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &str,
        confirmed_prod: bool,
        authorization: Option<&str>,
    ) -> Result<serde_json::Value> {
        self.ensure_write_allowed(confirmed_prod)?;
        let (resp, transaction) = self
            .send(self.form_request(method, path, body, authorization))
            .await?;
        self.check_response(resp, transaction.as_slice()).await
    }

    fn form_request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &str,
        authorization: Option<&str>,
    ) -> reqwest::RequestBuilder {
        // OAuth2 token exchanges may authenticate with a client-owned
        // credential passed explicitly here. Sending the service-account
        // bearer would expose a more powerful tenant credential to an endpoint
        // that neither needs nor accepts it.
        let url = self.url(path);
        let request = self
            .http
            .request(method, &url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .aic_transaction_id()
            .body(body.to_string());
        match authorization {
            Some(authorization) => request.header("Authorization", authorization),
            None => request,
        }
    }

    fn ensure_write_allowed(&self, confirmed_prod: bool) -> Result<()> {
        if self.tenant.theme == TenantTheme::Production && !confirmed_prod {
            Err(Error::ProdConfirmRequired)
        } else {
            Ok(())
        }
    }

    /// Execute the same HTTP call for both the daemon and direct CLI.
    pub(crate) async fn call(&self, call: ApiCallRequest) -> Result<serde_json::Value> {
        if self.external_token.is_some() && !call.path.starts_with('/') {
            return Err(Error::Config(
                "relative AIC API path must start with /".into(),
            ));
        }
        let av = call.api_version.as_deref();
        let method = match call.method.as_str() {
            "GET" => return self.get(&call.path, av).await,
            "POST" if call.content_type.as_deref() == Some(api::FORM_CONTENT_TYPE) => {
                if self.external_token.is_some() {
                    return Err(Error::Config(
                        "--bearer-env does not authenticate OAuth2 form requests".into(),
                    ));
                }
                let body = call
                    .body
                    .as_ref()
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| {
                        Error::Config("form request body must be a JSON string".into())
                    })?;
                return self
                    .write_form(reqwest::Method::POST, &call.path, body, call.confirmed_prod)
                    .await;
            }
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            "PATCH" => reqwest::Method::PATCH,
            "DELETE" => reqwest::Method::DELETE,
            other => return Err(Error::Config(format!("unsupported method: {other}"))),
        };
        self.write(
            method,
            &call.path,
            call.body.unwrap_or(serde_json::Value::Null),
            call.confirmed_prod,
            WriteHeaders::new(av, call.if_match.as_deref(), call.transaction_id.as_deref()),
        )
        .await
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.tenant.base_url)
    }

    /// Send `request` and return the response with the transaction id it
    /// carried, so an error can name the id an operator looks up in the logs.
    async fn send(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<(reqwest::Response, Option<String>)> {
        let request = request.build()?;
        let transaction = request
            .headers()
            .get(crate::http::TRANSACTION_ID_HEADER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        Ok((
            crate::http::execute_traced(&self.http, request).await?,
            transaction,
        ))
    }

    /// `transactions` are the ids sent for this call, oldest first — more
    /// than one when a read was retried.
    async fn check_response(
        &self,
        resp: reqwest::Response,
        transactions: &[String],
    ) -> Result<serde_json::Value> {
        let status = resp.status();
        if let Some(token) = &self.external_token
            && status == reqwest::StatusCode::UNAUTHORIZED
        {
            return Err(token.rejected());
        }
        if status.is_success() {
            // Some AIC write actions return `200` with an **empty body** —
            // verified for secret `setDescription` (2026-05-31), which the docs
            // wrongly claimed echoes the object. Treat an empty success body as
            // JSON null instead of failing to decode.
            let bytes = resp.bytes().await?;
            if bytes.is_empty() {
                return Ok(serde_json::Value::Null);
            }
            let mut value = serde_json::from_slice(&bytes)?;
            if let Some(token) = &self.external_token {
                token.scrub_json(&mut value);
            }
            Ok(value)
        } else {
            let server = resp
                .headers()
                .get(reqwest::header::SERVER)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let mut body = resp.text().await.unwrap_or_default();
            let mut server = server;
            if let Some(token) = &self.external_token {
                body = token.scrub_text(body);
                server = server.map(|value| token.scrub_text(value));
            }
            Err(Error::Api {
                status: status.as_u16(),
                body: trace_gateway_body(status, body, server.as_deref(), transactions),
            })
        }
    }
}

/// Name the transaction ids on a `5xx` whose body is not JSON.
///
/// AM and IDM answer errors with a JSON body; a gateway in front of them
/// answers with a page or a bare line, and that is the failure operators
/// see recur with no diagnostic (`docs/api/02-headers-and-versioning.md`). Whether the
/// request reached AM or IDM at all is answered by the tenant's own logs,
/// keyed by the id `aic` chose (`docs/api/08-logs.md`), so the error says
/// which ids to look up. A JSON body is left byte-for-byte alone, because
/// callers parse it.
fn trace_gateway_body(
    status: reqwest::StatusCode,
    body: String,
    server: Option<&str>,
    transactions: &[String],
) -> String {
    if !status.is_server_error()
        || transactions.is_empty()
        || serde_json::from_str::<serde_json::Value>(&body).is_ok()
    {
        return body;
    }
    let server = server.map_or(String::new(), |server| format!(" (server: {server})"));
    let lookups = transactions
        .iter()
        .map(|id| format!("`aic logs tx {id}`"))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "{body}\n\na non-JSON {status} answer{server}, the shape a gateway gives rather than AM \
         or IDM. {lookups} shows whether AM or IDM recorded the request."
    )
}

/// Backoff before retry `attempt + 1` of a read that answered `status`, or
/// `None` to stop: only a gateway error, and at most two retries.
/// Whether a `GET` of `path` may be sent again after a gateway error.
///
/// An allowlist, because the HTTP verb is no guarantee here: a `GET` of
/// `/openidm/endpoint/<name>` runs that endpoint's script, a managed record
/// read runs `onRead`/`onRetrieve` hooks, a connector read runs connector
/// scripts, and any of them may write or send. What is listed only reads
/// stored configuration or schema. `_action` is a command whatever the path.
///
/// The decision is made on the path as it will be **sent**: a path the URL
/// parser rewrites (`/openidm/config/../endpoint/x`, encoded dot segments)
/// is not retried, because its prefix says nothing about where it goes.
fn retry_safe(path: &str) -> bool {
    const READS: [&str; 6] = [
        "/openidm/config/",
        "/openidm/schema/",
        "/am/json/",
        "/environment/",
        "/monitoring/",
        "/openidm/info/",
    ];
    let route = path.split_once('?').map_or(path, |(route, _)| route);
    let Ok(sent) = url::Url::parse(&format!("https://tenant.invalid{path}")) else {
        return false;
    };
    if route.contains('%') || sent.path() != route {
        return false;
    }
    let action = sent.query_pairs().any(|(key, _)| key == "_action");
    !action
        && READS
            .iter()
            .any(|prefix| route == prefix.trim_end_matches('/') || route.starts_with(prefix))
}

fn gateway_retry_delay(status: reqwest::StatusCode, attempt: u32) -> Option<std::time::Duration> {
    const DELAYS_MS: [u64; 2] = [250, 750];
    let gateway = matches!(status.as_u16(), 502..=504);
    let delay = DELAYS_MS.get(usize::try_from(attempt).ok()?)?;
    gateway.then(|| std::time::Duration::from_millis(*delay))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn tenant(base_url: String) -> Tenant {
        Tenant {
            name: "sandbox".into(),
            base_url,
            theme: TenantTheme::Sandbox,
            sa_id: None,
            scopes: Vec::new(),
            provenance: crate::config::Provenance::default(),
        }
    }

    #[test]
    fn production_transport_requires_the_request_confirmation_bit() {
        let mut production = tenant("https://tenant.example".into());
        production.theme = TenantTheme::Production;
        let client = AicClient::new(production, serde_json::Value::Null);

        assert!(matches!(
            client.ensure_write_allowed(false),
            Err(Error::ProdConfirmRequired)
        ));
        assert!(client.ensure_write_allowed(true).is_ok());
    }

    pub(crate) fn synthetic_signing_key() -> serde_json::Value {
        serde_json::json!({
            "kty":"RSA",
            "n":"AKpuDplQxCLK-rAKU07dO7TzfBy7kEzc_dfqET0uBLRifyWGGIX4IphLDLoY4-BcNWAP6hLRRRIP_FkYu1m2MPPuO7pOaua8ZaCzfyjXWt77G0OZP493fXndGKam3sy-UTKgMIN5DfJ557CCPFFN3IEX5I8QzUye8CRCnuyXBP-h",
            "e":"AQAB",
            "d":"HBCThtut8KzMK0EIBuyXcGzH-1NHp-CcTHnW7OQvEiVGGr_COg1qZPm21s5SeBe3EmKMgRzE6vyG6YURFOzTkpLEMsjPTMUDXFIuKatyEu0xs6pSIiRRaQkauVheDbezVdd0w2FiZbcYhcfH4ShJZOLpH8u0H7sCkKtQehc0uyE",
            "p":"ANpSI07iIr2jcZdzXDX5ul13A-x4Add0A07RGa-1VtPaXKEMHSvzEyXwSn0p-EH-LKUi9eB1puqd_Ii_1WV1OuM",
            "q":"AMfX_9KCXu9iUYQrx3frtsGWkJyC8LjQBogeH2UNnBzrCJldEtijhz08W_Rtak--5SQMflEUYx2Ww8R4rR6czqs"
        })
    }

    async fn token_endpoint(scope: &'static str) -> String {
        token_endpoint_body(format!(
            r#"{{"access_token":"narrow-token","expires_in":898,"scope":"{scope}"}}"#
        ))
        .await
    }

    pub(crate) async fn token_endpoint_body(body: String) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 8192];
            let _ = stream.read(&mut request).await.unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        format!("http://{address}")
    }

    #[tokio::test]
    async fn bearer_min_ttl_uses_endpoint_lifetime_and_fails_closed_without_it() {
        let response =
            || r#"{"access_token":"narrow-token","expires_in":899,"scope":"fr:am:*"}"#.to_string();
        let mut configured = tenant(token_endpoint_body(response()).await);
        configured.sa_id = Some("sa".into());
        configured.scopes = vec!["fr:am:*".into()];
        let accepted = AicClient::new(configured, synthetic_signing_key());
        assert_eq!(
            accepted.bearer_with_min_ttl(899).await.unwrap().0,
            "narrow-token"
        );

        let mut configured = tenant(token_endpoint_body(response()).await);
        configured.sa_id = Some("sa".into());
        configured.scopes = vec!["fr:am:*".into()];
        let refused = AicClient::new(configured, synthetic_signing_key());
        let error = refused.bearer_with_min_ttl(900).await.unwrap_err();
        assert!(error.to_string().contains("lifetime is 899s"));
        {
            let cache = refused.token_cache.lock().unwrap();
            assert_eq!(cache.expires_at(), 0);
            assert_eq!(cache.get_with_min_ttl(0), None);
        }

        let missing = r#"{"access_token":"narrow-token","scope":"fr:am:*"}"#.to_string();
        let mut configured = tenant(token_endpoint_body(missing).await);
        configured.sa_id = Some("sa".into());
        configured.scopes = vec!["fr:am:*".into()];
        let no_lifetime = AicClient::new(configured, synthetic_signing_key());
        let error = no_lifetime.bearer_with_min_ttl(899).await.unwrap_err();
        assert!(error.to_string().contains("no expires_in"));
        assert_eq!(no_lifetime.token_cache.lock().unwrap().expires_at(), 0);
    }

    #[tokio::test]
    async fn requests_that_need_a_token_together_mint_one() {
        // The endpoint answers a single connection, so a second mint fails.
        let mut configured = tenant(token_endpoint("fr:am:*").await);
        configured.sa_id = Some("sa".into());
        configured.scopes = vec!["fr:am:*".into()];
        let client = AicClient::new(configured, synthetic_signing_key());

        let bearers = futures::future::join_all((0..8).map(|_| client.bearer())).await;

        for bearer in bearers {
            assert_eq!(bearer.unwrap(), "narrow-token");
        }
    }

    #[tokio::test]
    async fn a_stalled_mint_does_not_hold_up_the_next_request() {
        let mut configured = tenant(token_endpoint("fr:am:*").await);
        configured.sa_id = Some("sa".into());
        configured.scopes = vec!["fr:am:*".into()];
        let mut client = AicClient::new(configured, synthetic_signing_key());
        client.mint_wait = std::time::Duration::from_millis(1);
        let _stalled = client.minting.lock().await;

        assert_eq!(client.bearer().await.unwrap(), "narrow-token");
    }

    #[tokio::test]
    async fn downscoped_mint_preserves_seeded_cache_and_succeeds_with_empty_cache() {
        let mut configured = tenant(token_endpoint("fr:am:*").await);
        configured.sa_id = Some("sa".into());
        configured.scopes = vec!["fr:am:*".into(), "fr:idm:*".into()];
        let client = AicClient::new(configured.clone(), synthetic_signing_key());
        let normal_expiry = chrono::Utc::now().timestamp() + 700;
        client
            .token_cache
            .lock()
            .unwrap()
            .store("normal-token".into(), normal_expiry);
        let narrowed = client.mint_downscoped(&["fr:am:*".into()]).await.unwrap();
        assert_eq!(narrowed.access_token, "narrow-token");
        assert_eq!(narrowed.scopes, vec!["fr:am:*"]);
        assert_eq!(
            client.token_cache.lock().unwrap().expires_at(),
            normal_expiry
        );
        assert_eq!(client.bearer().await.unwrap(), "normal-token");

        configured.base_url = token_endpoint("fr:am:*").await;
        let empty = AicClient::new(configured, synthetic_signing_key());
        let narrowed = empty.mint_downscoped(&["fr:am:*".into()]).await.unwrap();
        assert_eq!(narrowed.access_token, "narrow-token");
        assert_eq!(empty.token_cache.lock().unwrap().expires_at(), 0);
    }

    #[test]
    fn url_always_prefixes_the_tenant_base_url() {
        let client = AicClient::new(
            tenant("https://tenant.example".into()),
            serde_json::Value::Null,
        );

        // The property that matters is confinement, not the exact string an
        // absolute path degrades into: whatever a caller passes, the request
        // must still be addressed at this tenant. The daemon holds decrypted
        // keys, so a path that could name its own host would let a tenant
        // credential be sent anywhere.
        let mangled = client.url("https://attacker.example/token");
        assert!(mangled.starts_with("https://tenant.example"));
        assert_eq!(
            url::Url::parse(&mangled).unwrap().host_str(),
            Some("tenant.examplehttps")
        );

        assert_eq!(client.url("/am/json/x"), "https://tenant.example/am/json/x");
    }

    #[test]
    fn form_request_sends_no_bearer_or_api_version_header() {
        let client = AicClient::new(
            tenant("https://tenant.example".into()),
            serde_json::Value::Null,
        );
        let request = client
            .form_request(reqwest::Method::POST, "/token", "grant_type=example", None)
            .build()
            .unwrap();

        assert!(request.headers().get("authorization").is_none());
        assert!(request.headers().get("accept-api-version").is_none());
    }

    #[test]
    fn form_request_carries_explicit_basic_without_a_bearer() {
        let client = AicClient::new(
            tenant("https://tenant.example".into()),
            serde_json::Value::Null,
        );
        let request = client
            .form_request(
                reqwest::Method::POST,
                "/token",
                "grant_type=example",
                Some("Basic Y2xpZW50OnNlY3JldA=="),
            )
            .build()
            .unwrap();

        assert_eq!(
            request
                .headers()
                .get("authorization")
                .unwrap()
                .to_str()
                .unwrap(),
            "Basic Y2xpZW50OnNlY3JldA=="
        );
        assert!(
            !request.headers()["authorization"]
                .to_str()
                .unwrap()
                .starts_with("Bearer ")
        );
        assert!(request.headers().get("accept-api-version").is_none());
    }

    #[test]
    fn unauthenticated_request_sends_no_credential_and_is_addressed_at_the_tenant() {
        let client = AicClient::new(
            tenant("https://tenant.example".into()),
            serde_json::Value::Null,
        );
        let request = client
            .unauthenticated_request(reqwest::Method::GET, "/am/saml2/jsp/exportmetadata.jsp?x=1")
            .build()
            .unwrap();

        // The point of the method: the metadata JSP needs no bearer, so it
        // must not be handed one.
        assert!(request.headers().get("authorization").is_none());
        // Addressed at, not confined to. This is a property of the request we
        // build; where the *response* can come from is the redirect policy,
        // and the test below is the one that proves it.
        assert_eq!(
            request.url().as_str(),
            "https://tenant.example/am/saml2/jsp/exportmetadata.jsp?x=1"
        );
    }

    /// Following a redirect is the one way an unauthenticated GET can leave
    /// the tenant, and the SAML metadata classifier writes what comes back to
    /// a file under the entity's name. No credential is exposed either way —
    /// the hazard is the *body*, not the request.
    #[tokio::test]
    async fn an_unauthenticated_get_does_not_follow_a_redirect_off_the_tenant() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::sync::mpsc;

        // The host the redirect points at. It serves a perfectly valid
        // descriptor, which is exactly the hazard: followed, that document
        // would be classified as a successful export and saved.
        let elsewhere = TcpListener::bind("127.0.0.1:0").expect("bind the other host");
        let elsewhere_port = elsewhere.local_addr().expect("its port").port();
        let (contacted, was_contacted) = mpsc::channel();
        std::thread::spawn(move || {
            while let Ok((mut stream, _)) = elsewhere.accept() {
                let _ = contacted.send(());
                let body = "<EntityDescriptor xmlns=\"urn:oasis:names:tc:SAML:2.0:metadata\"/>";
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\
                         Connection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });

        let redirector = TcpListener::bind("127.0.0.1:0").expect("bind the tenant");
        let base = format!(
            "http://127.0.0.1:{}",
            redirector.local_addr().expect("its port").port()
        );
        std::thread::spawn(move || {
            let Ok((mut stream, _)) = redirector.accept() else {
                return;
            };
            let mut reader = BufReader::new(stream.try_clone().expect("clone the stream"));
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
            }
            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{elsewhere_port}/moved\r\n\
                     Content-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            );
        });

        let client = AicClient::new(tenant(base), serde_json::Value::Null);
        let result = client
            .get_text_unauthenticated("/am/saml2/jsp/exportmetadata.jsp?x=1")
            .await;

        // The redirect is reported as the failure it is, rather than followed
        // and then indistinguishable from a real export.
        assert!(
            matches!(result, Err(Error::Api { status: 302, .. })),
            "{result:?}"
        );
        assert!(
            was_contacted.try_recv().is_err(),
            "the redirect target was contacted; its document could have been saved"
        );
    }

    #[test]
    fn json_request_only_sends_if_match_when_supplied() {
        let client = AicClient::new(
            tenant("https://tenant.example".into()),
            serde_json::Value::Null,
        );
        let plain = client
            .json_request(
                reqwest::Method::PUT,
                "/resource",
                serde_json::json!({}),
                "token",
                WriteHeaders {
                    api_version: Some("resource=1.0"),
                    ..Default::default()
                },
            )
            .build()
            .unwrap();
        let conditional = client
            .json_request(
                reqwest::Method::PUT,
                "/resource",
                serde_json::json!({}),
                "token",
                WriteHeaders {
                    api_version: Some("resource=1.0"),
                    if_match: Some("revision-1"),
                    ..Default::default()
                },
            )
            .build()
            .unwrap();

        assert!(plain.headers().get("if-match").is_none());
        assert_eq!(conditional.headers()["if-match"], "revision-1");
    }

    // Regression: do not regenerate the id after the intent was saved. This
    // drives the request builder actually used by the agent, without sending.
    #[test]
    fn journaled_transaction_id_reaches_the_single_outbound_idm_header() {
        use crate::agent::{ApiCallRequest, Request};
        let id = crate::http::transaction_id();
        let envelope = api::ApiCall::new(
            "sandbox",
            "POST",
            "/openidm/managed/a/a1/link?_action=create",
        )
        .transaction_id(&id)
        .if_match("revision-1")
        .body(serde_json::json!({"_ref":"managed/b/b1"}))
        .envelope();
        let wire = serde_json::to_value(envelope).unwrap();
        let Request::ApiCall(call): Request = serde_json::from_value(wire).unwrap() else {
            panic!("API call")
        };
        let ApiCallRequest {
            transaction_id,
            api_version,
            if_match,
            body,
            ..
        } = call;
        let client = AicClient::new(
            tenant("https://tenant.example".into()),
            serde_json::Value::Null,
        );
        for method in [
            reqwest::Method::POST,
            reqwest::Method::PATCH,
            reqwest::Method::DELETE,
        ] {
            let request = client
                .json_request(
                    method,
                    "/openidm/managed/a/a1/link",
                    body.clone().unwrap(),
                    "token",
                    WriteHeaders::new(
                        api_version.as_deref(),
                        if_match.as_deref(),
                        transaction_id.as_deref(),
                    ),
                )
                .build()
                .unwrap();
            let values = request
                .headers()
                .get_all(crate::http::TRANSACTION_ID_HEADER)
                .iter()
                .collect::<Vec<_>>();
            assert_eq!(values.len(), 1);
            assert_eq!(values[0].to_str().unwrap(), id);
            assert_eq!(request.headers()["if-match"], "revision-1");
        }
    }

    #[test]
    fn only_gateway_errors_are_retried_and_only_twice() {
        use reqwest::StatusCode;
        for status in [502, 503, 504] {
            let status = StatusCode::from_u16(status).unwrap();
            assert!(gateway_retry_delay(status, 0).is_some());
            assert!(gateway_retry_delay(status, 1).is_some());
            assert!(gateway_retry_delay(status, 2).is_none());
        }
        for status in [200, 400, 401, 404, 412, 500, 501, 505] {
            let status = StatusCode::from_u16(status).unwrap();
            assert!(gateway_retry_delay(status, 0).is_none(), "{status}");
        }
    }

    /// Drives the real `get` against a server that answers each status in
    /// `script` in turn, and returns the result and how many requests arrived.
    async fn get_against(path: &str, script: &'static [u16]) -> (Result<serde_json::Value>, usize) {
        get_serving(path, script, "{\"ok\":true}").await
    }

    async fn get_serving(
        path: &str,
        script: &'static [u16],
        body: &'static str,
    ) -> (Result<serde_json::Value>, usize) {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("port").port();
        let served = Arc::new(AtomicUsize::new(0));
        let count = served.clone();
        std::thread::spawn(move || {
            while let Ok((mut stream, _)) = listener.accept() {
                let n = count.fetch_add(1, Ordering::SeqCst);
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                while reader.read_line(&mut line).is_ok_and(|read| read > 2) {
                    line.clear();
                }
                let status = script.get(n).copied().unwrap_or(500);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        let client = AicClient::new(
            tenant(format!("http://127.0.0.1:{port}")),
            serde_json::Value::Null,
        );
        client
            .token_cache
            .lock()
            .unwrap()
            .store("test-token".into(), chrono::Utc::now().timestamp() + 3600);
        let result = client.get(path, None).await;
        (result, served.load(Ordering::SeqCst))
    }

    const CONFIG: &str = "/openidm/config/managed";

    #[tokio::test]
    async fn a_get_that_may_run_a_script_is_never_retried() {
        for path in [
            "/openidm/endpoint/example",
            "/openidm/managed/alpha_user/abc",
            "/openidm/system/ldap/account?_queryFilter=true",
            "/openidm/config/managed?_action=reload",
            "/openidm/config/../endpoint/example",
            "/openidm/config/%2e%2e/endpoint/example",
            "/openidm/config/managed?%5Faction=reload",
        ] {
            let (result, requests) = get_against(path, &[503, 200]).await;
            assert!(
                matches!(result, Err(Error::Api { status: 503, .. })),
                "{path}"
            );
            assert_eq!(requests, 1, "{path}");
        }
    }

    #[test]
    fn only_listed_reads_are_retry_safe() {
        for path in [
            "/openidm/config/managed",
            "/openidm/config",
            "/openidm/schema/managed/alpha_user",
            "/am/json/realms/root/realms/alpha/scripts?_queryFilter=true",
            "/environment/variables",
        ] {
            assert!(retry_safe(path), "{path}");
        }
        for path in [
            "/openidm/configuration",
            "/openidm/endpoint/x",
            "/am/json/realms/root/realms/alpha/scripts?_action=validate",
            "/openidm/managed/alpha_user",
            "/openidm/config/./../endpoint/x",
            "/am/json/realms/root/realms/alpha/scripts?_queryFilter=true&_action=x",
        ] {
            assert!(!retry_safe(path), "{path}");
        }
    }

    #[tokio::test]
    async fn a_get_retries_a_gateway_error_until_it_clears() {
        let (result, requests) = get_against(CONFIG, &[503, 502, 200]).await;
        assert_eq!(result.unwrap(), serde_json::json!({"ok": true}));
        assert_eq!(requests, 3);
    }

    #[tokio::test]
    async fn a_get_gives_up_after_two_retries_and_never_retries_other_errors() {
        let (result, requests) = get_against(CONFIG, &[503, 503, 503, 200]).await;
        assert!(matches!(result, Err(Error::Api { status: 503, .. })));
        assert_eq!(requests, 3);
        let (result, requests) = get_against(CONFIG, &[500, 200]).await;
        assert!(matches!(result, Err(Error::Api { status: 500, .. })));
        assert_eq!(requests, 1);
    }

    #[tokio::test]
    async fn a_gateway_page_names_every_transaction_id_and_a_json_error_is_untouched() {
        let (result, requests) = get_serving(CONFIG, &[502, 502, 503], "no healthy upstream").await;
        assert_eq!(requests, 3);
        let Err(Error::Api { status: 503, body }) = result else {
            panic!("503")
        };
        assert!(body.starts_with("no healthy upstream\n\n"), "{body}");
        assert_eq!(body.matches("`aic logs tx aic-").count(), 3, "{body}");

        let (result, _) = get_serving(CONFIG, &[500], "{\"code\":500}").await;
        let Err(Error::Api { status: 500, body }) = result else {
            panic!("500")
        };
        assert_eq!(body, "{\"code\":500}");

        let (result, _) = get_serving(CONFIG, &[404], "not found").await;
        let Err(Error::Api { status: 404, body }) = result else {
            panic!("404")
        };
        assert_eq!(body, "not found");
    }
}
