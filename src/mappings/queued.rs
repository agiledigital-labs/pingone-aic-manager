//! Shared CLI and TUI projection of literals and ESV-controlled queue settings.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Display;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::esv::api::decode_variable_text;
use crate::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QueuedSync {
    pub enabled: Setting<bool>,
    pub page_size: Setting<u64>,
    pub polling_interval_ms: Setting<u64>,
    pub max_queue_size: Setting<u64>,
    pub max_retries: Setting<u64>,
    pub retry_delay_ms: Setting<u64>,
    pub post_retry_action: Setting<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Setting<T> {
    pub resolved_value: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved: Option<String>,
}

impl<T> Setting<T> {
    pub fn effective(&self) -> Option<&T> {
        if self.reference.is_some() && self.loaded != Some(true) {
            None
        } else {
            self.resolved_value.as_ref()
        }
    }

    fn describe(&self, format_value: impl FnOnce(&T) -> String) -> String {
        let Some(value) = &self.resolved_value else {
            let reason = self.unresolved.as_deref().unwrap_or("unknown value");
            return match &self.reference {
                Some(reference) => {
                    let pending = if self.loaded == Some(false) {
                        "; pending restart"
                    } else {
                        ""
                    };
                    format!("esv-controlled (unresolved: {reference}: {reason}{pending})")
                }
                None => format!("unknown ({reason})"),
            };
        };
        let label = format_value(value);
        match (&self.reference, self.loaded) {
            (None, _) => label,
            (Some(reference), Some(true)) => format!("{label} ({reference})"),
            (Some(reference), Some(false)) => {
                format!("configured {label} ({reference}; pending restart)")
            }
            (Some(reference), None) => {
                format!("configured {label} ({reference}; load status unknown)")
            }
        }
    }
}

impl QueuedSync {
    pub(super) fn from_wire(value: &Value, variables: &Variables) -> Option<Self> {
        let fields = value.as_object()?;
        let int = |key| {
            setting(fields.get(key), "int", variables, |text| {
                text.trim().parse().ok()
            })
        };
        Some(Self {
            enabled: setting(fields.get("enabled"), "bool", variables, |text| {
                text.trim().parse().ok()
            }),
            page_size: int("pageSize"),
            polling_interval_ms: int("pollingInterval"),
            max_queue_size: int("maxQueueSize"),
            max_retries: int("maxRetries"),
            retry_delay_ms: int("retryDelay"),
            post_retry_action: setting(
                fields.get("postRetryAction"),
                "string",
                variables,
                |text| Some(text.to_owned()),
            ),
        })
    }

    pub(super) fn summary(&self) -> String {
        let mut summary = vec![self.enabled.describe(|enabled| {
            if *enabled {
                "enabled".into()
            } else {
                "disabled".into()
            }
        })];
        for (name, field) in [
            ("pageSize", &self.page_size),
            ("pollingInterval", &self.polling_interval_ms),
            ("maxQueueSize", &self.max_queue_size),
            ("maxRetries", &self.max_retries),
            ("retryDelay", &self.retry_delay_ms),
        ] {
            append_setting(&mut summary, name, field);
        }
        append_setting(&mut summary, "postRetryAction", &self.post_retry_action);
        summary.join("; ")
    }
}

fn append_setting<T: Display>(summary: &mut Vec<String>, name: &str, field: &Setting<T>) {
    if field.reference.is_some() || field.unresolved.is_some() {
        summary.push(format!("{name}={}", field.describe(ToString::to_string)));
    }
}

pub(super) type Variables = BTreeMap<String, std::result::Result<Value, String>>;

pub(super) async fn fetch_variables_with<Fut: Future<Output = Result<Value>>>(
    mappings: &[Value],
    mut read: impl FnMut(String) -> Fut,
) -> Variables {
    let names: BTreeSet<_> = mappings
        .iter()
        .filter_map(|mapping| mapping["queuedSync"].as_object())
        .flat_map(|fields| fields.values())
        .filter_map(|wire| reference(wire).map(|(name, _)| name))
        .filter_map(variable_id)
        .collect();

    let mut variables = BTreeMap::new();
    for id in names {
        let variable = read(id.clone()).await.map_err(|error| match error {
            Error::Api { status: 404, .. } => "variable not found".into(),
            Error::Api { status, .. } => format!("variable read failed (HTTP {status})"),
            _ => "variable could not be read".into(),
        });
        variables.insert(id, variable);
    }
    variables
}

fn reference(wire: &Value) -> Option<(&str, Option<&str>)> {
    // Keep unknown wrapper types visible so they cannot quietly turn into defaults.
    if let Some(text) = wire.as_str() {
        return placeholder(text).map(|name| (name, None));
    }
    wire.as_object()?.iter().find_map(|(wrapper, value)| {
        placeholder(value.as_str()?).map(|name| (name, Some(wrapper.as_str())))
    })
}

fn placeholder(text: &str) -> Option<&str> {
    text.strip_prefix("&{")
        .and_then(|s| s.strip_suffix('}'))
        .filter(|name| name.starts_with("esv."))
}

fn variable_id(reference: &str) -> Option<String> {
    let name = reference.strip_prefix("esv.")?;
    if name.split('.').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
    }) {
        Some(format!("esv-{}", name.replace('.', "-")))
    } else {
        None
    }
}

fn setting<T: Default + DeserializeOwned>(
    wire: Option<&Value>,
    expected: &str,
    variables: &Variables,
    parse_text: impl FnOnce(&str) -> Option<T>,
) -> Setting<T> {
    if let Some((name, wrapper)) = wire.and_then(reference) {
        let variable = variable_id(name)
            .ok_or_else(|| "invalid ESV name".to_owned())
            .and_then(|id| match variables.get(&id) {
                Some(Ok(variable)) => Ok(variable),
                Some(Err(reason)) => Err(reason.clone()),
                None => Err("variable not read".into()),
            });
        let loaded = variable
            .as_ref()
            .ok()
            .and_then(|variable| variable["loaded"].as_bool());
        let resolved = variable.and_then(|variable| {
            if wrapper.is_some_and(|key| key.strip_prefix('$') != Some(expected)) {
                return Err(format!("expected a ${expected} placeholder"));
            }
            if variable["expressionType"].as_str() != Some(expected) {
                return Err(format!("expected expressionType {expected}"));
            }
            let base64 = variable["valueBase64"]
                .as_str()
                .ok_or("missing valueBase64")?;
            let text = decode_variable_text(base64)?;
            parse_text(&text).ok_or_else(|| format!("value is not a valid {expected}"))
        });
        let (resolved_value, unresolved) = match resolved {
            Ok(value) => (Some(value), None),
            Err(reason) => (None, Some(reason)),
        };
        return Setting {
            resolved_value,
            reference: Some(name.to_owned()),
            loaded,
            unresolved,
        };
    }

    let resolved_value = match wire {
        None => Some(T::default()),
        Some(value) => T::deserialize(value).ok(),
    };
    Setting {
        unresolved: resolved_value
            .is_none()
            .then(|| format!("expected a literal {expected}")),
        resolved_value,
        reference: None,
        loaded: None,
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use serde_json::json;

    use super::*;

    #[tokio::test]
    async fn typed_and_bare_placeholders_resolve_once_per_variable_and_flag_pending_restart() {
        let wire = json!({
            "enabled": {"$bool": "&{esv.debug.mode}"},
            "pageSize": {"$int": "&{esv.queue.size}"},
            "maxQueueSize": "&{esv.queue.size}",
            "pollingInterval": 1000
        });
        let reads = RefCell::new(Vec::new());
        let vars = fetch_variables_with(&[json!({"queuedSync": wire})], |id| {
            reads.borrow_mut().push(id.clone());
            async move {
                match id.as_str() {
                    "esv-debug-mode" => Ok(json!({
                        "expressionType":"bool", "loaded":true, "valueBase64":"dHJ1ZQ=="
                    })),
                    "esv-queue-size" => Ok(json!({
                        "expressionType":"int", "loaded":false, "valueBase64":"MjUw"
                    })),
                    _ => panic!("unexpected ESV {id}"),
                }
            }
        })
        .await;

        let queued = QueuedSync::from_wire(&wire, &vars).unwrap();
        assert_eq!(*reads.borrow(), ["esv-debug-mode", "esv-queue-size"]);
        assert_eq!(queued.enabled.effective(), Some(&true));
        assert_eq!(queued.polling_interval_ms.effective(), Some(&1000));
        assert_eq!(queued.page_size.effective(), None);
        assert_eq!(queued.max_queue_size.resolved_value, Some(250));
        assert!(queued.summary().starts_with("enabled (esv.debug.mode)"));
        assert!(
            queued
                .summary()
                .contains("pageSize=configured 250 (esv.queue.size; pending restart)")
        );
        assert_eq!(
            json!(queued)["max_queue_size"],
            json!({
                "reference": "esv.queue.size", "resolved_value": 250, "loaded": false
            })
        );
    }

    #[tokio::test]
    async fn refused_missing_or_wrong_type_enabled_is_unresolved_instead_of_disabled() {
        let wire = json!({"enabled": {"$bool":"&{esv.debug.mode}"}});
        let mappings = [json!({"queuedSync": wire})];
        for (response, reason) in [
            (
                Err(Error::Api {
                    status: 403,
                    body: "details".into(),
                }),
                "HTTP 403",
            ),
            (
                Err(Error::Api {
                    status: 404,
                    body: "details".into(),
                }),
                "variable not found",
            ),
            (
                Ok(json!({"expressionType":"string","loaded":true,"valueBase64":"dHJ1ZQ=="})),
                "expected expressionType bool",
            ),
            (
                Ok(json!({"expressionType":"bool","loaded":true,"valueBase64":"?"})),
                "invalid valueBase64",
            ),
        ] {
            let response = RefCell::new(Some(response));
            let vars = fetch_variables_with(&mappings, |_| {
                std::future::ready(response.borrow_mut().take().unwrap())
            })
            .await;
            let queued = QueuedSync::from_wire(&wire, &vars).unwrap();
            assert_eq!(queued.enabled.effective(), None);
            assert_eq!(json!(queued)["enabled"]["resolved_value"], Value::Null);
            assert!(queued.summary().starts_with("esv-controlled (unresolved: "));
            assert!(queued.summary().contains(reason));
        }
    }
}
