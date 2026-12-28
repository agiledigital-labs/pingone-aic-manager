//! What an endpoint and a schedule share: each is one `/openidm/config/{id}`
//! object of its own, tenant-global and with no `_rev`. Where the script sits
//! inside the object is the kind's business. See `docs/api/11-idm-endpoints.md`.

use super::{RemoteRef, RemoteScript};
use crate::{Error, Result};
use serde_json::Value;

/// The ids under `prefix` whose object `has_script`.
pub(super) async fn list_ids(
    tenant: &str,
    prefix: &str,
    has_script: impl Fn(&Value) -> bool,
) -> Result<Vec<String>> {
    // The list returns full objects and cannot be filtered by prefix.
    let body = crate::aic::api::get(tenant, "/openidm/config?_queryFilter=true").await?;
    let configs = body
        .get("result")
        .and_then(Value::as_array)
        .ok_or_else(|| Error::Api {
            status: 0,
            body: format!("unexpected /openidm/config list shape: {body}"),
        })?;
    Ok(ids_in(configs, prefix, has_script))
}

fn ids_in(configs: &[Value], prefix: &str, has_script: impl Fn(&Value) -> bool) -> Vec<String> {
    configs
        .iter()
        .filter(|config| has_script(config))
        .filter_map(|config| config.get("_id").and_then(Value::as_str))
        .filter(|id| id.starts_with(prefix))
        .map(str::to_owned)
        .collect()
}

pub(super) async fn fetch(tenant: &str, reference: RemoteRef) -> Result<RemoteScript> {
    let path = format!("/openidm/config/{}", reference.id);
    let raw_config = crate::aic::api::get(tenant, &path).await?;
    Ok(RemoteScript {
        reference,
        raw_config,
    })
}

/// Only reachable from [`super::gate::write_checked`]: the `permit` is
/// unconstructable elsewhere, and this endpoint does not parse what it
/// stores.
pub(super) async fn write(
    tenant: &str,
    script: &RemoteScript,
    confirmed_prod: bool,
    _permit: &super::gate::WritePermit,
) -> Result<Value> {
    let path = format!("/openidm/config/{}", script.reference.id);
    crate::aic::api::put(tenant, &path, script.raw_config.clone(), confirmed_prod).await
}

pub(super) async fn delete(tenant: &str, id: &str, confirmed_prod: bool) -> Result<Value> {
    crate::aic::api::delete(tenant, &format!("/openidm/config/{id}"), confirmed_prod).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_scripted_objects_under_the_prefix_are_listed() {
        let configs = [
            json!({"_id": "endpoint/a", "source": "1"}),
            json!({"_id": "endpoint/fileBacked", "file": "x.js"}),
            json!({"_id": "schedule/a", "source": "1"}),
            json!({"source": "1"}),
        ];
        let ids = ids_in(&configs, "endpoint/", |config| {
            config.get("source").is_some()
        });
        assert_eq!(ids, ["endpoint/a"]);
    }
}
