//! IDM sync mappings, reconciliation and queue operations.
//!
//! File map:
//! - [`api`] = sync-mapping browse/recon HTTP wrappers.
//! - [`ops`] = background reconcile/pull and workspace-guard orchestration.
//! - [`screen`] / [`view`] / [`state`] = the TUI tab surface.
//!
//! - [`cli`] = `aic sync` queue diagnostics and reconciliation control.
//! - [`queued`] = shared ESV-aware projection for queued settings.
//! - [`clear`] = sweep planning, authorization and accounting.
//! - [`trace`] = single-record reconciliation and transaction audit summary.
//!
//! Script pull/push for embedded mapping scripts stays in
//! `crate::scripts::sync_mapping` via `aic script -k sync`; this vertical also
//! evicts the Scripts list cache after a successful pull.
//!
//! Endpoint shapes are documented in `docs/api/16-sync-mappings.md`.

pub mod api;
mod clear;
mod clear_cli;
pub mod cli;
pub mod ops;
mod queued;
pub mod screen;
pub mod state;
mod trace;
pub mod view;
