//! ESV tab input modes, background events, and key handling.
//!
//! The state struct lives on `App` as `app.esv`; handlers remain free
//! functions so global dispatch keeps one arm for the whole feature.

use crossterm::event::KeyEvent;

use crate::app::event::ToastKind;
use crate::app::prod_confirm::PendingProdAction;
use crate::app::{App, InputMode};
#[derive(Debug)]
pub enum ProdAction {
    Save(crate::esv::state::SavePlan),
    Delete(crate::esv::state::DeletePlan),
    Undo(crate::undo::UndoId),
    Restart { tenant_name: String },
}
pub fn execute_prod_action(app: &mut App, action: ProdAction) {
    match action {
        ProdAction::Save(plan) => crate::esv::ops::execute_save_plan(app, plan, true),
        ProdAction::Delete(plan) => crate::esv::ops::execute_delete_plan(app, plan, true),
        ProdAction::Undo(undo_id) => crate::esv::ops::execute_undo(app, undo_id, true),
        ProdAction::Restart { tenant_name } => {
            crate::esv::ops::trigger_restart_confirmed(app, tenant_name, true)
        }
    }
}

pub fn resume_mode(app: &App, action: &ProdAction) -> InputMode {
    match action {
        ProdAction::Save(_) if app.esv.editing.is_some() => InputMode::Esv(Mode::Edit),
        _ => InputMode::Normal,
    }
}

pub fn describe_prod_action(_action: &ProdAction) -> Option<String> {
    None
}

use crate::config::tenant::TenantTheme;
use crate::esv::ops;
use crate::esv::state::{
    DeleteOutcome, EditField, EditState, EsvView, ExpressionType, LoadState, RefreshOutcome,
    SaveOutcome, UndoFailure, UndoOutcome,
};
use crate::tui::widgets::{TextField, TypedValueField};
use crate::undo::UndoId;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Search,
    Edit,
    RestartConfirm,
    DeleteConfirm,
}

#[derive(Debug)]
pub enum Event {
    Listed {
        tenant: String,
        outcome: RefreshOutcome,
    },
    /// The secret half of a poll, sent before [`Event::Listed`].
    SecretsListed {
        tenant: String,
        secrets: std::result::Result<Vec<serde_json::Value>, String>,
        pending: std::result::Result<Vec<serde_json::Value>, String>,
    },
    SaveResult {
        tenant: String,
        id: String,
        result: std::result::Result<SaveOutcome, String>,
    },
    DeleteResult {
        tenant: String,
        id: String,
        result: std::result::Result<DeleteOutcome, String>,
    },
    UndoResult {
        undo_id: UndoId,
        tenant: String,
        result: std::result::Result<UndoOutcome, UndoFailure>,
    },
    RestartResult {
        tenant: String,
        result: std::result::Result<serde_json::Value, String>,
    },
}

pub fn apply_event(app: &mut App, event: Event) {
    match event {
        Event::Listed { tenant, outcome } => ops::apply_refresh(app, tenant, outcome),
        Event::SecretsListed {
            tenant,
            secrets,
            pending,
        } => crate::secrets::ops::apply_refresh(app, &tenant, &secrets, &pending),
        Event::SaveResult { tenant, id, result } => ops::apply_save_result(app, tenant, id, result),
        Event::DeleteResult { tenant, id, result } => {
            ops::apply_delete_result(app, tenant, id, result)
        }
        Event::UndoResult {
            undo_id,
            tenant,
            result,
        } => ops::apply_undo_result(app, undo_id, tenant, result),
        Event::RestartResult { tenant, result } => ops::apply_restart_result(app, tenant, result),
    }
}

pub fn handle_key(app: &mut App, key: KeyEvent, mode: Mode) -> crate::Result<()> {
    crate::esv::keys::handle_key(app, key, mode)
}

/// Open the edit form for the currently-selected list row. Snapshots the
/// variable so we have something to diff against on save, decodes the
/// base64 value, and switches input mode.
pub fn start_edit(app: &mut App) {
    let Some(tenant) = app.active_tenant() else {
        return;
    };
    let tenant_name = tenant.name.clone();
    let matches = app.esv.matches(Some(&tenant_name));
    let Some(m) = matches.get(app.esv.list.selected) else {
        return;
    };
    if m.deleted {
        app.push_toast(ToastKind::Info, "Deleted variable; press ^Z to restore it");
        return;
    }
    if app
        .esv
        .in_flight_writes
        .contains(&(tenant_name.clone(), m.id.clone()))
    {
        app.push_toast(
            ToastKind::Info,
            format!("Save already in progress: {}", m.id),
        );
        return;
    }
    let Some(LoadState::Loaded(items)) = app.esv.list.data.get(&tenant_name) else {
        return;
    };
    let Some(idx) = m.idx else { return };
    let Some(v) = items.get(idx).cloned() else {
        return;
    };

    let description = v
        .get("description")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let expr_type = ExpressionType::parse(
        v.get("expressionType")
            .and_then(|x| x.as_str())
            .unwrap_or(""),
    );
    let value_b64 = v.get("valueBase64").and_then(|x| x.as_str()).unwrap_or("");
    // Try to render the value as UTF-8 text. Binary values fall back to
    // the base64 string itself — they can still be edited (the save path
    // re-encodes whatever we display), they just won't look pretty.
    let value_str =
        super::api::decode_variable_text(value_b64).unwrap_or_else(|_| value_b64.to_owned());

    app.esv.editing = Some(EditState {
        id: m.id.clone(),
        original: v,
        creating: false,
        id_input: TextField::single_line("_id"),
        description: TextField::single_line("Description").with_initial(description),
        expr_type,
        value: TypedValueField::new("Value", expr_type.shape(), true).with_initial(value_str),
        focused: EditField::Description,
        error: None,
    });
    app.input_mode = InputMode::Esv(Mode::Edit);
}

/// Open the create-new-variable form. Same fields as edit, except `_id`
/// is now an editable field at the top and the save path is a plain PUT
/// (no DELETE step, no conflict refetch — server creates if absent).
pub fn start_create(app: &mut App) {
    if !app.is_unlocked() {
        return;
    }
    if app.active_tenant().is_none() {
        return;
    }
    app.esv.editing = Some(EditState {
        id: String::new(),
        original: serde_json::Value::Null,
        creating: true,
        // The `esv-` prefix is required by AIC, so lock it in: the user
        // types only the suffix and can't delete the prefix.
        id_input: TextField::single_line("_id").with_locked_prefix("esv-"),
        description: TextField::single_line("Description"),
        expr_type: ExpressionType::String,
        value: TypedValueField::new("Value", ExpressionType::String.shape(), true),
        focused: EditField::Id,
        error: None,
    });
    app.input_mode = InputMode::Esv(Mode::Edit);
}

pub fn row_count(app: &App) -> usize {
    app.esv_matches().len()
}

pub fn current_selection(app: &App) -> usize {
    app.esv.list.selected
}

pub fn set_selection(app: &mut App, idx: usize) {
    app.esv.list.selected = idx;
}

pub fn filter_active(app: &App) -> bool {
    !app.esv.list.query.is_empty()
}

pub fn clear_filter(app: &mut App) {
    app.esv.reset_view();
}

pub fn primary(app: &mut App) {
    start_edit(app);
}

pub fn delete(app: &mut App) {
    ops::request_delete(app);
}

pub fn new_item(app: &mut App) {
    start_create(app);
}

pub fn help_lines(mode: Mode, app: &App) -> Option<Vec<(&'static str, &'static str)>> {
    crate::esv::keys::help_lines(mode, app)
}

pub fn footer_hints(app: &App) -> Vec<(&'static str, &'static str)> {
    crate::esv::keys::footer_hints(app)
}

pub fn mappings_subview_active(app: &App) -> bool {
    app.active_view == crate::app::View::Esvs
        && app.esv.view.clamp(
            app.active_tenant()
                .is_some_and(|tenant| tenant.allows_secret_mappings()),
        ) == EsvView::Mappings
}

pub fn current_view(app: &App) -> EsvView {
    app.esv.view.clamp(
        app.active_tenant()
            .is_some_and(|tenant| tenant.allows_secret_mappings()),
    )
}

/// Discard the in-flight edit and return to preview mode.
pub fn cancel_edit(app: &mut App) {
    app.esv.editing = None;
    app.input_mode = InputMode::Normal;
}

pub(crate) fn commit_save(app: &mut App) {
    let Some(plan) = ops::build_save_plan(app) else {
        return;
    };
    let is_prod = app
        .active_tenant()
        .is_some_and(|t| t.theme == TenantTheme::Production);
    if is_prod {
        app.prod_confirm.pending = Some(PendingProdAction::Esv(ProdAction::Save(plan)));
        app.input_mode = InputMode::ProdConfirm;
        return;
    }
    ops::execute_save_plan(app, plan, false);
}

/// Confirms the pending delete, routing production tenants through the shared
/// production confirmation before executing the plan.
pub(crate) fn confirm_delete(app: &mut App) {
    let Some(plan) = app.esv.pending_delete.take() else {
        app.input_mode = InputMode::Normal;
        return;
    };
    let is_prod = app
        .active_tenant()
        .is_some_and(|t| t.theme == TenantTheme::Production);
    if is_prod {
        app.prod_confirm.pending = Some(PendingProdAction::Esv(ProdAction::Delete(plan)));
        app.input_mode = InputMode::ProdConfirm;
    } else {
        ops::execute_delete_plan(app, plan, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::View;
    use crate::esv::api::StartupStatus;
    use crate::esv::state::{ApplyState, UndoApplied};
    use serde_json::json;
    use std::time::Instant;

    const TENANT: &str = "sandbox";

    fn app() -> App {
        let mut app = App::for_test(Vec::new(), View::Esvs);
        app.esv.list.data.insert(TENANT.into(), LoadState::Loading);
        app
    }

    fn secrets_listed(pending: std::result::Result<Vec<serde_json::Value>, String>) -> Event {
        Event::SecretsListed {
            tenant: TENANT.into(),
            secrets: Ok(vec![json!({ "_id": "esv-secret" })]),
            pending,
        }
    }

    fn listed(pending_secrets_read: bool) -> Event {
        Event::Listed {
            tenant: TENANT.into(),
            outcome: RefreshOutcome {
                variables: Ok(vec![json!({ "_id": "esv-variable" })]),
                pending_variables: Ok(vec![]),
                pending_secrets_read,
                startup: Ok(StartupStatus::Ready),
            },
        }
    }

    #[test]
    fn secrets_show_while_the_variables_are_still_loading() {
        let mut app = app();

        apply_event(&mut app, secrets_listed(Ok(vec![])));

        assert!(matches!(
            app.secret.list.data.get(TENANT),
            Some(LoadState::Loaded(secrets)) if secrets.len() == 1
        ));
        assert!(matches!(
            app.esv.list.data.get(TENANT),
            Some(LoadState::Loading)
        ));
    }

    #[test]
    fn the_apply_state_waits_for_both_halves_of_the_poll() {
        let pending = Ok(vec![json!({ "_id": "esv-secret" })]);
        for (pending, read, expected) in [
            (Ok(vec![]), true, Some(ApplyState::NoChanges)),
            (pending, true, Some(ApplyState::Unapplied(1))),
            (Err("unavailable".to_string()), false, None),
        ] {
            let mut app = app();
            apply_event(&mut app, secrets_listed(pending));
            assert_eq!(app.esv.apply_states.get(TENANT), None);
            apply_event(&mut app, listed(read));
            assert_eq!(app.esv.apply_states.get(TENANT).copied(), expected);
        }
    }

    /// The spawned poll is never awaited, so nothing leaves the test.
    #[tokio::test]
    async fn a_write_during_a_poll_starts_another_poll() {
        let mut app = app();
        app.settings = Some(crate::config::Settings {
            encrypt_keys: false,
            ..Default::default()
        });
        app.esv.refreshing.insert(TENANT.into(), Instant::now());

        ops::refresh_after_write(&mut app, TENANT);
        apply_event(&mut app, secrets_listed(Ok(vec![])));
        apply_event(&mut app, listed(true));

        assert_eq!(app.esv.apply_states.get(TENANT), None);
        assert!(app.esv.refreshing.contains_key(TENANT));

        apply_event(&mut app, listed(true));
        assert_eq!(
            app.esv.apply_states.get(TENANT).copied(),
            Some(ApplyState::NoChanges)
        );
        assert!(!app.esv.refreshing.contains_key(TENANT));
    }

    #[test]
    fn another_tenants_secrets_leave_the_selection_alone() {
        let mut app = App::for_test(vec![], View::Esvs);
        app.secret.list.selected = 12;

        apply_event(&mut app, secrets_listed(Ok(vec![])));

        assert_eq!(app.secret.list.selected, 12);
    }

    #[tokio::test]
    async fn an_undo_during_a_poll_starts_another_poll() {
        for applied in [
            UndoApplied::Upsert {
                id: "esv-variable".into(),
                body: json!({ "_id": "esv-variable", "description": "restored" }),
            },
            UndoApplied::SecretRemoved {
                id: "esv-secret".into(),
            },
        ] {
            let restored = matches!(applied, UndoApplied::Upsert { .. });
            let mut app = app();
            app.settings = Some(crate::config::Settings {
                encrypt_keys: false,
                ..Default::default()
            });
            // Saved before this poll, so what the poll reads is newer.
            app.esv.recent_writes.insert(
                (TENANT.into(), "esv-variable".into()),
                (
                    Instant::now(),
                    json!({ "_id": "esv-variable", "description": "older" }),
                ),
            );
            app.esv.refreshing.insert(TENANT.into(), Instant::now());

            apply_event(
                &mut app,
                Event::UndoResult {
                    undo_id: UndoId::new(),
                    tenant: TENANT.into(),
                    result: Ok(UndoOutcome {
                        description: "a change".into(),
                        applied,
                    }),
                },
            );
            apply_event(&mut app, listed(true));

            assert!(app.esv.refreshing.contains_key(TENANT));
            let Some(LoadState::Loaded(variables)) = app.esv.list.data.get(TENANT) else {
                panic!("the poll was not applied");
            };
            assert_eq!(variables[0].get("description").is_some(), restored);
        }
    }

    #[test]
    fn a_late_versions_reply_leaves_another_secrets_cursor_alone() {
        let mut app = App::for_test(vec![], View::Esvs);
        app.secret.version_target = Some((TENANT.into(), "esv-open".into()));
        app.secret.version_selected = 2;
        for (id, expected) in [("esv-closed", 2), ("esv-open", 0)] {
            crate::secrets::ops::apply_versions_listed(
                &mut app,
                TENANT.into(),
                id.into(),
                Ok(vec![json!({ "version": "1" })]),
            );
            assert_eq!(app.secret.version_selected, expected, "{id}");
        }
    }

    #[tokio::test]
    async fn undoing_a_secret_polls_when_nothing_is_polling() {
        let mut app = app();
        app.settings = Some(crate::config::Settings {
            encrypt_keys: false,
            ..Default::default()
        });

        ops::apply_undo_result(
            &mut app,
            UndoId::new(),
            TENANT.into(),
            Ok(UndoOutcome {
                description: "a secret".into(),
                applied: UndoApplied::SecretRemoved {
                    id: "esv-secret".into(),
                },
            }),
        );

        assert!(app.esv.refreshing.contains_key(TENANT));
    }
}
