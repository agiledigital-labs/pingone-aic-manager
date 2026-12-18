//! A process-wide credential and tenant for a single direct CLI command.
//! `cli` selects the tenant once, and `aic::api` reuses the same HTTP client.

use std::fmt;
use std::sync::OnceLock;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;

use super::AicClient;
use crate::config::{Tenant, TenantTheme};
use crate::{Error, Result};

#[derive(Clone)]
pub(super) struct ExternalToken {
    value: String,
    variable: String,
    expires: Option<DateTime<Utc>>,
}

impl fmt::Debug for ExternalToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ExternalToken([redacted])")
    }
}

impl ExternalToken {
    fn parse(
        variable: &str,
        token: String,
        host: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<(Self, String)> {
        if token.is_empty()
            || !token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-._~+/=".contains(&byte))
        {
            return Err(Error::Auth(format!("invalid bearer token in ${variable}")));
        }
        let claims = jwt_claims(&token);
        let expires = claims
            .as_ref()
            .and_then(|claims| claims.get("exp"))
            .map(|exp| {
                // JWT NumericDate allows fractions. Round down to the second
                // so that a fractional expiry can never extend the lifetime.
                exp.as_i64()
                    .or_else(|| exp.as_f64().map(|value| value.floor() as i64))
                    .and_then(|seconds| DateTime::from_timestamp(seconds, 0))
                    .ok_or_else(|| {
                        Error::Auth(format!("token in ${variable} has an invalid exp claim"))
                    })
            })
            .transpose()?;
        let issuer = claims
            .as_ref()
            .and_then(|claims| claims.get("iss"))
            .and_then(Value::as_str)
            .and_then(origin);
        let supplied = host
            .map(|host| {
                origin(host).ok_or_else(|| Error::Config("--host must be an HTTPS URL".into()))
            })
            .transpose()?;
        let external = Self {
            value: token,
            variable: variable.into(),
            expires,
        };
        external.check_expiry(now)?;
        let target = match (issuer, supplied) {
            (Some(issuer), Some(host)) if issuer != host => {
                return Err(Error::Auth(format!(
                    "--host and the iss claim of the token in ${variable} have different origins"
                )));
            }
            (Some(target), _) | (None, Some(target)) => target,
            (None, None) if is_compact_jwe(&external.value) => {
                return Err(Error::Config(format!(
                    "the token in ${variable} is encrypted (JWE), so its issuer and expiry can't be read. Supply --host <url>"
                )));
            }
            (None, None) => {
                return Err(Error::Config(format!(
                    "token in ${variable} has no usable iss origin. Supply --host <url>"
                )));
            }
        };
        if !target.starts_with("https://") {
            return Err(Error::Config(
                "--bearer-env requires an HTTPS tenant origin".into(),
            ));
        }
        Ok((external, target))
    }

    fn check_expiry(&self, now: DateTime<Utc>) -> Result<()> {
        if let Some(expires) = self.expires
            && expires <= now
        {
            let age = (now - expires).num_minutes();
            return Err(Error::Auth(format!(
                "token in ${} expired at {} ({age} min ago)",
                self.variable,
                expires.format("%Y-%m-%d %H:%M:%S UTC")
            )));
        }
        Ok(())
    }

    pub(super) fn value(&self) -> Result<&str> {
        self.check_expiry(Utc::now())?;
        Ok(&self.value)
    }

    pub(super) fn rejected(&self) -> Error {
        let expiry = self.expires.map_or_else(
            || "unavailable".into(),
            |at| at.format("%Y-%m-%d %H:%M:%S UTC").to_string(),
        );
        Error::Api {
            status: 401,
            body: format!(
                "tenant rejected the token in ${} (exp: {expiry})",
                self.variable
            ),
        }
    }

    /// A diagnostic endpoint may echo the credential in its result.
    pub(super) fn scrub_json(&self, value: &mut Value) -> bool {
        match value {
            Value::String(text) if text.contains(&self.value) => {
                *text = text.replace(&self.value, "[redacted]");
                true
            }
            Value::Array(items) => {
                let mut changed = false;
                for item in items {
                    changed |= self.scrub_json(item);
                }
                changed
            }
            Value::Object(fields) => {
                let size = fields.len();
                fields.retain(|key, _| !key.contains(&self.value));
                let mut changed = size != fields.len();
                for item in fields.values_mut() {
                    changed |= self.scrub_json(item);
                }
                changed
            }
            _ => false,
        }
    }

    pub(super) fn scrub_text(&self, text: String) -> String {
        if let Ok(mut json) = serde_json::from_str::<Value>(&text)
            && self.scrub_json(&mut json)
        {
            return json.to_string();
        }
        text.replace(&self.value, "[redacted]")
    }
}

fn jwt_claims(token: &str) -> Option<Value> {
    let (_, rest) = token.split_once('.')?;
    let (payload, signature) = rest.split_once('.')?;
    if signature.contains('.') {
        return None;
    }
    decode_jose_json(payload)
}

fn is_compact_jwe(token: &str) -> bool {
    let Some((header, rest)) = token.split_once('.') else {
        return false;
    };
    rest.split('.').count() == 4
        && decode_jose_json(header).is_some_and(|header| {
            ["alg", "enc"].into_iter().all(|key| {
                header
                    .get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|algorithm| !algorithm.is_empty())
            })
        })
}

fn decode_jose_json(segment: &str) -> Option<Value> {
    let bytes = URL_SAFE_NO_PAD.decode(segment).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.origin().ascii_serialization())
}

pub(crate) struct ExternalSession {
    client: AicClient,
    configured: bool,
}

// One CLI invocation selects one credential. All tasks must see it so a
// spawned task cannot accidentally fall back to the daemon's service account.
static SESSION: OnceLock<ExternalSession> = OnceLock::new();

impl ExternalSession {
    pub(crate) fn from_env(variable: &str, host: Option<&str>) -> Result<Self> {
        // Keep arbitrary argv values out of the diagnostic and accept only
        // portable environment variable names.
        if !valid_variable(variable) {
            return Err(Error::Config(
                "--bearer-env expects an environment variable name".into(),
            ));
        }
        let token = std::env::var(variable)
            .map_err(|_| Error::Auth(format!("no usable bearer token in ${variable}")))?;
        let (token, target) = ExternalToken::parse(variable, token, host, Utc::now())?;
        let config = crate::config::ProjectConfig::load()?;
        let tenants = config
            .as_ref()
            .map_or(&[][..], |config| config.tenants.as_slice());
        Self::new(token, target, tenants)
    }

    fn new(token: ExternalToken, target: String, tenants: &[Tenant]) -> Result<Self> {
        let mut matches = tenants
            .iter()
            .filter(|tenant| origin(&tenant.base_url).as_deref() == Some(target.as_str()));
        let matched = matches.next();
        if matches.next().is_some() {
            return Err(Error::Config(
                "multiple configured tenants match the external token's origin".into(),
            ));
        }
        let mut tenant = matched.cloned().unwrap_or_else(|| Tenant {
            // Some commands use the tenant name to namespace local
            // snapshots. Keep unconfigured origins apart in those stores.
            name: format!(
                "external-{}",
                URL_SAFE_NO_PAD.encode(Sha256::digest(target.as_bytes()))
            ),
            base_url: String::new(),
            theme: TenantTheme::Production,
            sa_id: None,
            scopes: Vec::new(),
            provenance: Default::default(),
        });
        while matched.is_none()
            && tenants
                .iter()
                .any(|configured| configured.name == tenant.name)
        {
            tenant.name.insert(0, '_');
        }
        // Only the origin is trusted as the destination, even for a
        // configured tenant whose base URL has a trailing slash or path.
        tenant.base_url = target;
        Ok(Self {
            client: AicClient::with_external_token(tenant, token),
            configured: matched.is_some(),
        })
    }

    /// Install the selected transport before dispatching the only CLI command.
    pub(crate) fn install(self) -> Result<()> {
        SESSION.set(self).map_err(|_| {
            Error::Config("an external bearer is already active in this process".into())
        })
    }

    pub(crate) fn active() -> bool {
        SESSION.get().is_some()
    }

    pub(crate) fn records_undo() -> bool {
        SESSION.get().is_none_or(|session| session.configured)
    }

    pub(crate) fn tenant(requested: Option<&str>) -> Option<Result<Tenant>> {
        SESSION.get().map(|session| {
            session.check_tenant(requested)?;
            Ok(session.client.tenant.clone())
        })
    }

    pub(super) fn client(requested: &str) -> Option<Result<&'static AicClient>> {
        SESSION.get().map(|session| {
            session.check_tenant(Some(requested))?;
            Ok(&session.client)
        })
    }

    fn check_tenant(&self, requested: Option<&str>) -> Result<()> {
        if requested.is_some_and(|name| name != self.client.tenant.name) {
            return Err(Error::Config(
                "requested tenant does not match the --bearer-env origin".into(),
            ));
        }
        Ok(())
    }
}

fn valid_variable(variable: &str) -> bool {
    let mut bytes = variable.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use chrono::TimeZone;
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    use super::*;

    const MARKER: &str = "synthetic-bearer-marker";
    const ORIGINAL: &str = "https://tenant.example.com";

    fn jwt(claims: Value) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        format!("{header}.{payload}.{MARKER}")
    }

    fn check_error(error: Error, expected: &str) {
        for text in [error.to_string(), format!("{error:?}")] {
            assert!(!text.contains(MARKER), "credential appeared in an error");
            assert!(text.contains(expected), "{text}");
        }
    }

    // The CLI installs one credential per process. Use a fresh test process
    // for each credential so it cannot affect other tests or their tasks.
    fn isolated(test: &str, case: &str) -> bool {
        const CASE: &str = "AIC_TEST_EXTERNAL_SESSION_CASE";
        if let Some(selected) = std::env::var_os(CASE) {
            if selected == case {
                crate::config::set_project_root(std::env::current_dir().unwrap()).unwrap();
                return true;
            }
            return false;
        }
        let root = std::env::temp_dir().join(format!("aic-external-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &format!("aic::external::tests::{test}")])
            .current_dir(&root)
            .env(CASE, case)
            .env_remove("AIC_PROJECT")
            .output()
            .unwrap();
        std::fs::remove_dir(&root).unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{stderr}"
        );
        false
    }

    #[test]
    fn issuer_origin_and_host_override_must_agree() {
        let token = jwt(json!({"iss": "https://TENANT.example.com:443/am/oauth2/realms/root"}));
        let now = Utc::now();
        let (credential, target) =
            ExternalToken::parse("PIPELINE_TOKEN", token.clone(), None, now).unwrap();
        assert_eq!(target, ORIGINAL);
        assert!(!format!("{credential:?}").contains(MARKER));
        let (_, target) = ExternalToken::parse(
            "PIPELINE_TOKEN",
            token.clone(),
            Some("https://tenant.example.com/another/path"),
            now,
        )
        .unwrap();
        assert_eq!(target, ORIGINAL);
        for other in [
            "https://other.example.com",
            "http://tenant.example.com",
            "https://tenant.example.com:8443",
        ] {
            check_error(
                ExternalToken::parse("PIPELINE_TOKEN", token.clone(), Some(other), now)
                    .unwrap_err(),
                "have different origins",
            );
        }
    }

    #[test]
    fn missing_or_unusable_issuer_requires_explicit_host() {
        for claims in [json!({}), json!({"iss": "not a URL"})] {
            let token = jwt(claims);
            check_error(
                ExternalToken::parse("PIPELINE_TOKEN", token.clone(), None, Utc::now())
                    .unwrap_err(),
                "Supply --host <url>",
            );
            let (_, target) =
                ExternalToken::parse("PIPELINE_TOKEN", token, Some(ORIGINAL), Utc::now()).unwrap();
            assert_eq!(target, ORIGINAL);
        }
        check_error(
            ExternalToken::parse(
                "PIPELINE_TOKEN",
                jwt(json!({})),
                Some("http://tenant.example.com"),
                Utc::now(),
            )
            .unwrap_err(),
            "requires an HTTPS tenant origin",
        );
    }

    #[test]
    fn jwe_requires_a_host_and_leaves_expiry_unavailable() {
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","enc":"A128CBC-HS256","alg":"dir"}"#);
        // Direct encryption leaves the encrypted key segment empty.
        let token = format!("{header}..iv.ciphertext.{MARKER}");
        let now = Utc::now();
        check_error(
            ExternalToken::parse("PIPELINE_TOKEN", token.clone(), None, now).unwrap_err(),
            "the token in $PIPELINE_TOKEN is encrypted (JWE), so its issuer and expiry can't be read. Supply --host <url>",
        );
        let (credential, target) =
            ExternalToken::parse("PIPELINE_TOKEN", token, Some(ORIGINAL), now).unwrap();
        assert_eq!(target, ORIGINAL);
        assert!(credential.expires.is_none());
        check_error(credential.rejected(), "(exp: unavailable)");

        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
        let opaque = format!("{header}..iv.ciphertext.{MARKER}");
        check_error(
            ExternalToken::parse("PIPELINE_TOKEN", opaque, None, now).unwrap_err(),
            "token in $PIPELINE_TOKEN has no usable iss origin",
        );
    }

    #[test]
    fn expired_token_names_variable_utc_expiry_and_age() {
        let expiry = Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5).unwrap();
        let token = jwt(json!({"iss": ORIGINAL, "exp": expiry.timestamp()}));
        check_error(
            ExternalToken::parse(
                "PIPELINE_TOKEN",
                token,
                None,
                expiry + chrono::Duration::minutes(5),
            )
            .unwrap_err(),
            "token in $PIPELINE_TOKEN expired at 2026-01-02 03:04:05 UTC (5 min ago)",
        );
    }

    async fn local_reply(
        credential: &str,
        status: &str,
        body: String,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listen = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listen.local_addr().unwrap());
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let expected_header = format!("authorization: Bearer {credential}");
        let server = tokio::spawn(async move {
            let (socket, _) = listen.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut request_line = String::new();
            socket.read_line(&mut request_line).await.unwrap();
            let mut header_matches = false;
            loop {
                let mut line = String::new();
                let read = socket.read_line(&mut line).await.unwrap();
                if read == 0 || line == "\r\n" {
                    break;
                }
                header_matches |= line.trim_end() == expected_header;
            }
            assert!(header_matches, "direct request missed the bearer header");
            socket.write_all(reply.as_bytes()).await.unwrap();
            request_line
        });
        (base, server)
    }

    fn test_session(
        target: String,
        tenants: &[Tenant],
        expires: Option<DateTime<Utc>>,
    ) -> ExternalSession {
        ExternalSession::new(
            ExternalToken {
                value: jwt(json!({})),
                variable: "PIPELINE_TOKEN".into(),
                expires,
            },
            target,
            tenants,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn spawned_tasks_use_the_external_bearer_and_refuse_the_agent() {
        if !isolated(
            "spawned_tasks_use_the_external_bearer_and_refuse_the_agent",
            "",
        ) {
            return;
        }
        let expected = json!({"transport": "external"});
        let (target, server) = local_reply(&jwt(json!({})), "200 OK", expected.to_string()).await;
        let session = test_session(target, &[], None);
        let tenant = session.client.tenant.name.clone();
        session.install().unwrap();
        let (direct, daemon) = tokio::spawn(async move {
            let direct = super::super::api::get(&tenant, "/openidm/info/login").await;
            let daemon = crate::agent::AgentClient::connect_or_spawn().await;
            (direct, daemon.err().map(|error| error.to_string()))
        })
        .await
        .unwrap();
        assert_eq!(
            (direct.map_err(|error| error.to_string()), daemon.as_deref()),
            (
                Ok(expected),
                Some(
                    "Config error: --bearer-env is incompatible with commands that need the agent or vault"
                ),
            )
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn unconfigured_host_requires_yes_for_writes_and_omits_undo() {
        if !isolated(
            "unconfigured_host_requires_yes_for_writes_and_omits_undo",
            "",
        ) {
            return;
        }
        test_session("http://127.0.0.1:0".into(), &[], None)
            .install()
            .unwrap();
        let tenant = crate::cli::tenant_for(None).unwrap();
        check_error(
            crate::cli::ensure_prod_confirmed(&tenant, false)
                .err()
                .unwrap(),
            "re-run with --yes",
        );
        assert!(
            crate::cli::ensure_prod_confirmed(&tenant, true)
                .unwrap()
                .confirmed_prod
        );
        assert!(matches!(
            super::super::api::put(&tenant, "/openidm/config/managed", Value::Null, false).await,
            Err(Error::ProdConfirmRequired)
        ));
        assert!(!ExternalSession::records_undo());
    }

    #[tokio::test]
    async fn esv_set_without_yes_sends_only_the_preflight_get() {
        for (existing_type, expected_error) in [
            ("string", "re-run with --yes"),
            (
                "int",
                "type change: delete failed: Prod write confirmation required",
            ),
        ] {
            if !isolated(
                "esv_set_without_yes_sends_only_the_preflight_get",
                existing_type,
            ) {
                continue;
            }
            let (target, server) = local_reply(
                &jwt(json!({})),
                "200 OK",
                json!({"expressionType": existing_type}).to_string(),
            )
            .await;
            test_session(target, &[], None).install().unwrap();

            let error = crate::esv::cli::run(crate::esv::cli::EsvCommand::Set {
                id: "esv-test".into(),
                value: "setting".into(),
                expr_type: "string".into(),
                description: String::new(),
                tenant: None,
                yes: false,
            })
            .await
            .unwrap_err();
            // If either write reached transport, the one-shot server would
            // no longer be listening and we would see a connection error.
            check_error(error, expected_error);
            assert_eq!(
                server.await.unwrap(),
                "GET /environment/variables/esv-test HTTP/1.1\r\n"
            );
        }
    }

    #[tokio::test]
    async fn configured_host_uses_the_configured_theme_and_undo() {
        if !isolated("configured_host_uses_the_configured_theme_and_undo", "") {
            return;
        }
        let tenant = Tenant {
            name: "configured".into(),
            base_url: format!("{ORIGINAL}/"),
            theme: TenantTheme::Development,
            sa_id: None,
            scopes: Vec::new(),
            provenance: Default::default(),
        };
        test_session(ORIGINAL.into(), &[tenant], None)
            .install()
            .unwrap();
        assert_eq!(crate::cli::tenant_for(None).unwrap(), "configured");
        assert!(crate::cli::ensure_prod_confirmed("configured", false).is_ok());
        assert!(ExternalSession::records_undo());
        check_error(
            crate::cli::tenant_for(Some("another".into())).unwrap_err(),
            "does not match",
        );
    }

    #[tokio::test]
    async fn a_direct_read_scrubs_echoes_and_401_names_exp() {
        let token = jwt(json!({}));
        let expires = Utc::now() + chrono::Duration::minutes(20);
        for (status, body) in [
            ("200 OK", json!({"access_token": token}).to_string()),
            ("401 Unauthorized", format!("Bearer {token} rejected")),
        ] {
            if !isolated("a_direct_read_scrubs_echoes_and_401_names_exp", status) {
                continue;
            }
            // The real API transport runs against a loopback stub. The
            // production parser independently enforces HTTPS.
            let (target, server) = local_reply(&token, status, body).await;
            test_session(target, &[], Some(expires)).install().unwrap();
            let tenant = crate::cli::tenant_for(None).unwrap();
            let result = super::super::api::get(&tenant, "/openidm/info/login").await;
            if status.starts_with("401") {
                let error = result.unwrap_err();
                assert!(matches!(error, Error::Api { status: 401, .. }));
                check_error(error, "(exp:");
            } else {
                assert_eq!(result.unwrap(), json!({"access_token": "[redacted]"}));
            }
            server.await.unwrap();
        }
    }
}
