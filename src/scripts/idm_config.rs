//! What an endpoint and a schedule share: each is one `/openidm/config/{id}`
//! object of its own, tenant-global and with no `_rev`. Where the script sits
//! inside the object is the kind's business. See `docs/api/11-idm-endpoints.md`.

use super::{RemoteRef, RemoteScript};
use crate::{Error, Result};
use serde_json::Value;

/// The ids under `prefix` whose object `has_script`.
/// Every config under `prefix` that carries a script, as `(id, config)`. A
/// listed config is the whole object, the same as [`fetch`] returns.
pub(super) async fn list_whole(
    tenant: &str,
    prefix: &str,
    has_script: impl Fn(&Value) -> bool,
) -> Result<Vec<(String, Value)>> {
    // The list cannot be filtered by prefix.
    let mut body = crate::aic::api::get(tenant, "/openidm/config?_queryFilter=true").await?;
    let Some(Value::Array(configs)) = body.get_mut("result").map(Value::take) else {
        return Err(Error::Api {
            status: 0,
            body: format!("unexpected /openidm/config list shape: {body}"),
        });
    };
    Ok(scripts_in(configs, prefix, has_script))
}

fn scripts_in(
    configs: Vec<Value>,
    prefix: &str,
    has_script: impl Fn(&Value) -> bool,
) -> Vec<(String, Value)> {
    configs
        .into_iter()
        .filter(|config| has_script(config))
        .filter_map(|config| {
            let id = config.get("_id")?.as_str()?;
            id.starts_with(prefix)
                .then(|| (id.to_owned(), config.clone()))
        })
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
        let configs = vec![
            json!({"_id": "endpoint/a", "source": "1"}),
            json!({"_id": "endpoint/fileBacked", "file": "x.js"}),
            json!({"_id": "schedule/a", "source": "1"}),
            json!({"source": "1"}),
        ];
        let scripts = scripts_in(configs, "endpoint/", |config| {
            config.get("source").is_some()
        });
        assert_eq!(
            scripts,
            [(
                "endpoint/a".to_owned(),
                json!({"_id": "endpoint/a", "source": "1"})
            )]
        );
    }
}
