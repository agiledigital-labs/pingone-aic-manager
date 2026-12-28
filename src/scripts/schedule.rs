//! IDM scheduled-job specifics for the script-sync core. Like endpoints these
//! are `/openidm/config/…` objects (tenant-global, no realm, no `_rev`), but
//! the script lives nested at `invokeContext.script.source` and only
//! script-invoking schedules carry one (taskscanner/sync jobs don't). See
//! `docs/api/11-idm-endpoints.md`.

use super::syntax::SyntaxCheck;
use super::{Kind, NewScriptOpts, RemoteRef, RemoteScript, Wanted, idm_config};
use crate::{Error, Result};
use serde_json::Value;
use std::path::PathBuf;

const ID_PREFIX: &str = "schedule/";

pub fn id_for_new(name: &str) -> String {
    format!("{ID_PREFIX}{name}")
}

pub fn new_script(name: &str, source: &[u8], opts: &NewScriptOpts) -> Result<RemoteScript> {
    super::refuse_chosen_id(opts)?;
    let source = String::from_utf8(source.to_vec())
        .map_err(|e| Error::Config(format!("schedule source is not UTF-8: {e}")))?;
    let id = id_for_new(name);
    let raw_config = serde_json::json!({
        "_id": id,
        "type": "cron",
        "enabled": false,
        "persisted": true,
        "misfirePolicy": "doNothing",
        "schedule": "0 0 0 1 1 ? 2099",
        "invokeService": "script",
        "invokeContext": {"script": {"type": "text/javascript", "source": source}},
    });
    Ok(RemoteScript {
        reference: ref_from_id(&id),
        raw_config,
    })
}

fn ref_from_id(id: &str) -> RemoteRef {
    let name = id.strip_prefix(ID_PREFIX).unwrap_or(id).to_string();
    RemoteRef {
        kind: Kind::IdmSchedule,
        id: id.to_string(),
        name,
        context: None,
        is_default: false,
        evaluator_version: None,
    }
}

/// A schedule we can sync: one carrying an inline `invokeContext.script.source`
/// string. Non-script schedules (taskscanner, sync, …) are skipped.
fn has_inline_script(cfg: &Value) -> bool {
    cfg.pointer("/invokeContext/script/source")
        .and_then(|v| v.as_str())
        .is_some()
}

pub async fn list_whole(tenant: &str, wanted: &Wanted<'_>) -> Result<Vec<RemoteScript>> {
    let configs = idm_config::list_whole(tenant, ID_PREFIX, has_inline_script).await?;
    Ok(configs
        .into_iter()
        .map(|(id, raw_config)| RemoteScript {
            reference: ref_from_id(&id),
            raw_config,
        })
        .filter(|script| wanted(&script.reference))
        .collect())
}

pub async fn fetch(tenant: &str, _realm: &str, id: &str) -> Result<RemoteScript> {
    idm_config::fetch(tenant, ref_from_id(id)).await
}

/// Schedule scripts are plaintext at `invokeContext.script.source`.
pub fn decode_source(raw: &Value) -> Result<Vec<u8>> {
    let s = raw
        .pointer("/invokeContext/script/source")
        .and_then(|v| v.as_str())
        .ok_or_else(|| Error::Config("schedule has no invokeContext.script.source".into()))?;
    Ok(s.as_bytes().to_vec())
}

/// Write the edited source back into `invokeContext.script.source`, preserving
/// every other field (schedule, globals, enabled, …).
pub fn encode_source(raw: &mut Value, source: &[u8]) -> Result<()> {
    let s = String::from_utf8(source.to_vec())
        .map_err(|e| Error::Config(format!("schedule source is not UTF-8: {e}")))?;
    let script = raw
        .pointer_mut("/invokeContext/script")
        .and_then(|v| v.as_object_mut())
        .ok_or_else(|| Error::Config("schedule has no invokeContext.script object".into()))?;
    script.insert("source".into(), Value::String(s));
    Ok(())
}

/// Syntax-check the schedule's script before writing. The source lives one
/// level down at `invokeContext.script`, not at the config root.
pub async fn check_syntax(tenant: &str, script: &RemoteScript) -> Result<SyntaxCheck> {
    super::syntax::idm_check_slot(tenant, script.raw_config.pointer("/invokeContext/script")).await
}

pub fn workspace_subpath(r: &RemoteRef) -> PathBuf {
    PathBuf::from("idm")
        .join("schedule")
        .join(format!("{}.cjs", r.name))
}

/// Snapshot config path — kept distinct from endpoints so a schedule and an
/// endpoint of the same name can't collide.
pub fn config_subpath(r: &RemoteRef) -> PathBuf {
    PathBuf::from("idm-schedule").join(format!("{}.schedule.json", r.name))
}

pub fn extra_files(_r: &RemoteRef) -> Vec<(PathBuf, String)> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn name_and_paths() {
        let r = ref_from_id("schedule/UpdateReviewList");
        assert_eq!(r.name, "UpdateReviewList");
        assert_eq!(
            workspace_subpath(&r),
            PathBuf::from("idm/schedule/UpdateReviewList.cjs")
        );
        assert_eq!(
            config_subpath(&r),
            PathBuf::from("idm-schedule/UpdateReviewList.schedule.json")
        );
    }

    #[test]
    fn only_script_schedules_are_listed() {
        assert!(has_inline_script(
            &json!({"invokeService":"script","invokeContext":{"script":{"source":"x"}}})
        ));
        assert!(!has_inline_script(
            &json!({"invokeService":"taskscanner","invokeContext":{"scriptProperty":"y"}})
        ));
    }

    #[test]
    fn nested_source_round_trips_preserving_siblings() {
        let body = b"logger.info('hi');";
        let mut raw = json!({
            "enabled": false,
            "schedule": "0 0 * * * ?",
            "invokeContext": {"script": {"type": "text/javascript", "source": "old", "globals": {}}}
        });
        encode_source(&mut raw, body).unwrap();
        assert_eq!(decode_source(&raw).unwrap(), body);
        // siblings preserved
        assert_eq!(raw["schedule"], json!("0 0 * * * ?"));
        assert_eq!(
            raw["invokeContext"]["script"]["type"],
            json!("text/javascript")
        );
        assert!(raw["invokeContext"]["script"].get("globals").is_some());
    }

    #[test]
    fn new_schedule_is_disabled_and_never_fires() {
        let script = new_script("hello", b"logger.info('hi');", &NewScriptOpts::default()).unwrap();
        assert_eq!(script.reference.id, "schedule/hello");
        assert_eq!(script.raw_config["enabled"], false);
        assert_eq!(script.raw_config["persisted"], true);
        assert_eq!(script.raw_config["schedule"], "0 0 0 1 1 ? 2099");
        assert_eq!(
            script.raw_config["invokeContext"]["script"]["source"],
            "logger.info('hi');"
        );
    }
}
