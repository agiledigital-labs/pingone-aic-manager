//! Single-record reconciliation and its transaction-scoped log projection.
//! Uses the same monitoring API query as `aic logs tx`.

use std::collections::BTreeMap;
use std::time::Duration;

use clap::Args;
use serde::Serialize;
use serde_json::Value;
use tokio::time::{Instant, sleep_until, timeout_at};

use super::api::{self, MappingSummary};
use crate::cli::{print_json, tenant_config_for};
use crate::logs;
use crate::{Error, Result};

const POLL_DELAY: Duration = Duration::from_secs(2);

#[derive(Debug, Args)]
pub struct TraceArgs {
    /// Source record in managed/<object>/<id> form.
    managed_path: String,
    /// Required when multiple mappings share the source collection.
    #[arg(long)]
    mapping: Option<String>,
    /// Maximum time to wait for the recon summary in the logs, in seconds.
    #[arg(long, default_value_t = 60, value_parser = clap::value_parser!(u32).range(1..))]
    wait: u32,
    #[arg(long)]
    tenant: Option<String>,
    /// Confirm the reconciliation on a production tenant.
    #[arg(long)]
    yes: bool,
    #[arg(long)]
    json: bool,
}

#[derive(Serialize)]
struct TraceReport {
    transaction_id: String,
    mapping: String,
    recon: Option<Value>,
    recon_error: Option<String>,
    recon_summary_seen: bool,
    log_error: Option<String>,
    sources: BTreeMap<String, Vec<Event>>,
}

#[derive(Serialize)]
struct Event {
    kind: &'static str,
    #[serde(flatten)]
    fields: BTreeMap<&'static str, Value>,
}

pub(super) async fn run(args: TraceArgs) -> Result<()> {
    let (source, id) = managed_record(&args.managed_path)?;
    let tenant = tenant_config_for(args.tenant)?;
    let write = crate::cli::prod_write_ok(tenant.theme, &tenant.name, args.yes)?;
    let mappings = api::list_mappings(write.tenant).await?;
    let mapping = select_mapping(&mappings, source, args.mapping.as_deref())?;
    // Resolve log credentials before writing target data.
    let context = logs::ops::fetch_context(Some(tenant.name.clone())).await?;
    let transaction_id = format!("aic-trace-{}", uuid::Uuid::new_v4());
    eprintln!("Transaction ID: {transaction_id}");
    let recon = crate::cli::prod_hint(
        api::trace_recon(
            write.tenant,
            mapping,
            id,
            write.confirmed_prod,
            &transaction_id,
        )
        .await,
    );
    let (recon, recon_error) = match recon {
        Ok(body) => {
            let error = match body.get("state").and_then(Value::as_str) {
                Some("SUCCESS") => None,
                Some(state) => Some(format!("reconciliation returned {state}")),
                None => Some("reconciliation returned no state".into()),
            };
            (Some(body), error)
        }
        Err(error) => (None, Some(error.to_string())),
    };

    let sources = vec!["idm-everything".into()];
    let (events, recon_summary_seen, log_error) = poll_with(
        mapping,
        Duration::from_secs(u64::from(args.wait)),
        async || {
            logs::api::fetch_transaction(
                &context.client,
                &context.base_url,
                &context.key,
                &transaction_id,
                &sources,
            )
            .await
        },
    )
    .await;
    let report = TraceReport {
        sources: summarize(&events),
        mapping: mapping.into(),
        transaction_id,
        recon,
        recon_error,
        recon_summary_seen,
        log_error,
    };
    if args.json {
        print_json(&report)?;
    } else {
        print_report(&report);
    }
    if report.recon_error.is_some() || !report.recon_summary_seen {
        return Err(Error::Config(format!(
            "trace incomplete; inspect the report or run aic logs tx {}",
            report.transaction_id
        )));
    }
    Ok(())
}

fn managed_record(path: &str) -> Result<(&str, &str)> {
    if let Some((collection, id)) = path.rsplit_once('/')
        && let Some(object) = collection.strip_prefix("managed/")
        && !object.is_empty()
        && !object.contains('/')
        && !id.is_empty()
    {
        return Ok((collection, id));
    }
    Err(Error::Config("trace expects managed/<object>/<id>".into()))
}

fn select_mapping<'a>(
    mappings: &'a [MappingSummary],
    source: &str,
    requested: Option<&str>,
) -> Result<&'a str> {
    let matches: Vec<_> = mappings
        .iter()
        .filter(|mapping| mapping.source == source)
        .map(|mapping| mapping.name.as_str())
        .collect();
    match (requested, matches.as_slice()) {
        (Some(name), _) => matches
            .into_iter()
            .find(|mapping| *mapping == name)
            .ok_or_else(|| Error::Config(format!("mapping {name:?} does not source {source}"))),
        (None, [name]) => Ok(name),
        (None, []) => Err(Error::Config(format!("no sync mapping sources {source}"))),
        (None, _) => Err(Error::Config(format!(
            "multiple sync mappings source {source}; pass --mapping with one of {}",
            matches.join(", ")
        ))),
    }
}

async fn poll_with(
    mapping: &str,
    wait: Duration,
    mut fetch: impl AsyncFnMut() -> Result<Vec<Value>>,
) -> (Vec<Value>, bool, Option<String>) {
    let deadline = Instant::now() + wait;
    let mut events = Vec::new();
    loop {
        match timeout_at(deadline, fetch()).await {
            Ok(Ok(page)) => events = page,
            Ok(Err(error)) => return (events, false, Some(error.to_string())),
            Err(_) => return (events, false, None),
        }
        if events.iter().any(|event| is_summary(event, mapping)) {
            return (events, true, None);
        }
        let next = Instant::now() + POLL_DELAY;
        sleep_until(next.min(deadline)).await;
        if Instant::now() >= deadline {
            return (events, false, None);
        }
    }
}

fn is_summary(event: &Value, mapping: &str) -> bool {
    let payload = &event["payload"];
    (event["source"] == "idm-recon" || payload["eventName"] == "recon")
        && payload["entryType"] == "summary"
        && payload["mapping"] == mapping
}

fn summarize(events: &[Value]) -> BTreeMap<String, Vec<Event>> {
    let mut sources = BTreeMap::<String, Vec<Event>>::new();
    for event in events {
        let source = event["source"].as_str().unwrap_or("unknown");
        let payload = &event["payload"];
        let topic = payload["eventName"].as_str().unwrap_or_default();
        let logger = payload["logger"].as_str().unwrap_or_default();
        let object = payload["objectId"]
            .as_str()
            .unwrap_or_default()
            .trim_start_matches('/');
        let http = [
            ("method", "/http/request/method"),
            ("path", "/http/request/path"),
            ("status", "/response/status"),
            ("status_code", "/response/statusCode"),
        ];
        let sync = [
            ("mapping", "/mapping"),
            ("situation", "/situation"),
            ("action", "/action"),
            ("status", "/status"),
            ("entry_type", "/entryType"),
        ];
        let activity = [
            ("operation", "/operation"),
            ("object", "/objectId"),
            ("status", "/status"),
        ];
        let outbound = source.contains("outbound")
            || topic.to_ascii_lowercase().contains("outbound")
            || payload["http"]["request"]["direction"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("outbound"));
        let (kind, paths): (_, &[_]) = if outbound {
            ("outbound", &http)
        } else if source == "idm-access" || topic == "access" {
            ("access", &http)
        } else if source == "idm-recon" || topic == "recon" {
            ("recon", &sync)
        } else if source == "idm-sync" || topic == "sync" {
            ("sync", &sync)
        } else if source == "idm-activity" || payload["topic"] == "activity" || topic == "activity"
        {
            (
                if object.starts_with("system/") {
                    "connector activity"
                } else {
                    "activity"
                },
                &activity,
            )
        } else if ["connector", "openicf", "identityconnectors"]
            .iter()
            .any(|name| logger.to_ascii_lowercase().contains(name) || source.contains(name))
        {
            ("connector", &[("logger", "/logger"), ("level", "/level")])
        } else {
            continue;
        };
        let mut fields: BTreeMap<_, _> = paths
            .iter()
            .filter_map(|(key, path)| {
                payload
                    .pointer(path)
                    .filter(|value| value.is_string() || value.is_number())
                    .map(|value| (*key, value.clone()))
            })
            .collect();
        if !topic.is_empty() {
            fields.insert("event", Value::String(topic.into()));
        }
        sources
            .entry(source.into())
            .or_default()
            .push(Event { kind, fields });
    }
    sources
}

fn print_report(report: &TraceReport) {
    println!("Mapping: {}", report.mapping);
    if let Some(error) = &report.recon_error {
        println!("Reconciliation: {error}");
    } else if let Some(id) = report
        .recon
        .as_ref()
        .and_then(|recon| recon["_id"].as_str())
    {
        println!("Reconciliation {id}: SUCCESS");
    }
    for (source, events) in &report.sources {
        println!("{source}");
        for event in events {
            let detail = event
                .fields
                .iter()
                .map(|(key, value)| {
                    let value = value
                        .as_str()
                        .map_or_else(|| value.to_string(), str::to_owned);
                    format!("{key}={value}")
                })
                .collect::<Vec<_>>()
                .join(" ");
            println!("  {} {detail}", event.kind);
        }
    }
    if let Some(error) = &report.log_error {
        println!("Log query failed: {error}");
    } else if !report.recon_summary_seen {
        println!("The reconciliation summary did not arrive within the wait budget.");
    }
    println!(
        "Fetch this transaction again with aic logs tx {}",
        report.transaction_id
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn explicit_mapping_must_match_the_source_when_the_source_is_ambiguous() {
        let mapping = |name: &str, source: &str| MappingSummary {
            name: name.into(),
            source: source.into(),
            target: "managed/target".into(),
            inline_script_count: 0,
            queued_sync: None,
        };
        let mappings = [
            mapping("a", "managed/from"),
            mapping("b", "managed/from"),
            mapping("other", "managed/elsewhere"),
        ];
        let (source, id) = managed_record("managed/from/id").unwrap();
        assert_eq!(id, "id");
        assert!(managed_record("managed/from/id/extra").is_err());
        assert!(select_mapping(&mappings, source, None).is_err());
        assert!(select_mapping(&mappings, source, Some("other")).is_err());
        assert_eq!(select_mapping(&mappings, source, Some("b")).unwrap(), "b");
    }

    #[tokio::test]
    async fn polling_waits_past_recon_start_and_preserves_the_summary_wave() {
        let mut queries = 0;
        let start = json!({"source":"idm-recon","payload":{"entryType":"start","mapping":"m"}});
        let summary = json!({"source":"idm-recon","payload":{"entryType":"summary","mapping":"m"}});
        let entry = json!({"source":"idm-recon","payload":{
            "entryType":"entry","mapping":"m","situation":"ABSENT","action":"CREATE"
        }});
        let (events, complete, err) = poll_with("m", POLL_DELAY * 3, async || {
            queries += 1;
            if queries == 1 {
                Ok(vec![start.clone(), entry.clone()])
            } else {
                Ok(vec![start.clone(), entry.clone(), summary.clone()])
            }
        })
        .await;
        assert!(complete);
        assert_eq!(queries, 2);
        assert!(err.is_none());
        let by_source = summarize(&events);
        assert_eq!(by_source["idm-recon"][1].fields["action"], "CREATE");
        assert_eq!(by_source["idm-recon"][2].fields["entry_type"], "summary");
    }

    #[test]
    fn report_uses_the_audit_fields_and_recognizes_connector_activity() {
        let result = summarize(&[
            json!({"source":"idm-access","payload":{
                "http":{"request":{"method":"POST","path":"/openidm/recon"}},
                "response":{"status":"SUCCESSFUL","statusCode":200}
            }}),
            json!({"source":"idm-activity","payload":{
                "operation":"CREATE","objectId":"/system/connector/account/id"
            }}),
            json!({"source":"idm-sync","payload":{"action":"UPDATE","mapping":"m"}}),
            json!({"source":"idm-core","payload":{"logger":"org.identityconnectors.framework","level":"INFO"}}),
        ]);
        assert_eq!(result["idm-access"][0].fields["path"], "/openidm/recon");
        assert_eq!(result["idm-access"][0].fields["status_code"], 200);
        assert_eq!(result["idm-activity"][0].kind, "connector activity");
        assert_eq!(result["idm-activity"][0].fields["operation"], "CREATE");
        assert_eq!(result["idm-sync"][0].fields["mapping"], "m");
        assert_eq!(result["idm-core"][0].kind, "connector");
    }
}
