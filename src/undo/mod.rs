//! Undo feature: best-effort undo log + the undo-history overlay.
//!
//! Screens record reversible writes through the [`UndoLog`] trait in this
//! module; the write path does not need to know whether entries live only in
//! memory or are also persisted to disk. [`screen`] owns the history
//! overlay's key handling (`InputMode::UndoHistory` — a single app-level
//! mode, so it is not nested like the bigger features); [`view`] renders it.
//! Undo *executors* live with their features (e.g. `esv::ops`,
//! `secrets::ops`) — this module only stores and dispatches entries.

pub mod screen;
pub mod view;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::config::ProjectConfig;
use crate::{Error, Result};

/// How long a recorded undo entry stays actionable. Past this age the entry
/// is marked `EntryStatus::Expired` (on the next `expire_stale` sweep, which
/// runs at startup) and is no longer offered by `^Z` / the history modal.
/// Entries persist across sessions, so without this an undo from days ago
/// could silently fire against a tenant that has long since moved on.
pub const UNDO_TTL_SECS: i64 = 24 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UndoId(pub uuid::Uuid);

impl UndoId {
    pub fn new() -> Self {
        Self(uuid::Uuid::new_v4())
    }
}

impl Default for UndoId {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Display for UndoId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Sensitivity {
    PublicMetadata,
    TenantConfig,
    SensitiveValue,
    SecretValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Capability {
    Undoable,
    BestEffort,
    Irreversible,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EntryStatus {
    Pending,
    AppliedSuccess,
    AppliedConflict,
    AppliedFailure,
    Expired,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ConflictCheck {
    ContentEqualsAfter { body: serde_json::Value },
    ResourceAbsent,
    ContentEqualsBefore { body: serde_json::Value },
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UndoExecutor {
    Esv,
    Managed,
    SecretMapping,
    Access,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum UndoOp {
    EsvVariableRestore {
        tenant: String,
        body: serde_json::Value,
    },
    EsvVariableDelete {
        tenant: String,
        id: String,
        recorded_body: serde_json::Value,
    },
    EsvVariableUpdateTo {
        tenant: String,
        id: String,
        body: serde_json::Value,
    },
    /// Undo of a secret *create* — delete the secret we just made. (Secret
    /// value deletes are irreversible, so this is the only reversible secret
    /// op; the recorded entry holds the id only, never a value.)
    /// `active_version` is what the create returned (`"1"`); the undo refuses
    /// to fire unless the secret still exists with that same active version,
    /// so we never delete a secret that has since gained new versions or been
    /// replaced. (`lastChangeDate` is unusable here — create returns ns+`Z`
    /// precision, GET returns truncated µs without `Z`, so it never matches.)
    SecretDelete {
        tenant: String,
        id: String,
        active_version: String,
    },
    /// Undo of a secret *description* change — set it back to `previous`, but
    /// only if the live description still equals `expected` (the value we just
    /// set), so a later edit by someone else isn't clobbered. The conflict
    /// check lives in `secret::undo_set_description`, so the entry itself uses
    /// `ConflictCheck::None`.
    SecretSetDescription {
        tenant: String,
        id: String,
        previous: String,
        expected: String,
    },
    /// Undo of a managed-object schema edit. `body` is the complete previous
    /// object definition from `objects[]`; the write path restores it through
    /// a whole-document managed-config replace after checking that the live
    /// object still equals the optimistic post-edit snapshot.
    ManagedObjectReplace {
        tenant: String,
        object_name: String,
        body: serde_json::Value,
    },
    /// Undo of a managed-config identity rename, restoring the complete prior
    /// document so relationship targets are restored atomically too.
    ManagedConfigReplace {
        tenant: String,
        body: serde_json::Value,
    },
    /// Undo of a `config/access` rule change, restoring the complete prior
    /// document after checking the live document still equals the write result.
    AccessConfigReplace {
        tenant: String,
        body: serde_json::Value,
    },
    /// Undo of an AM secret-label mapping edit. The executor lives in
    /// `secretmap::ops` because restoring a prior alias needs the same
    /// mapping-family conflict check as the write path.
    SecretMappingReplace {
        tenant: String,
        realm: String,
        secret_id: String,
        prior_alias: Option<String>,
    },
}

impl UndoOp {
    pub fn executor(&self) -> UndoExecutor {
        match self {
            UndoOp::EsvVariableRestore { .. }
            | UndoOp::EsvVariableDelete { .. }
            | UndoOp::EsvVariableUpdateTo { .. }
            | UndoOp::SecretDelete { .. }
            | UndoOp::SecretSetDescription { .. } => UndoExecutor::Esv,
            UndoOp::ManagedObjectReplace { .. } | UndoOp::ManagedConfigReplace { .. } => {
                UndoExecutor::Managed
            }
            UndoOp::SecretMappingReplace { .. } => UndoExecutor::SecretMapping,
            UndoOp::AccessConfigReplace { .. } => UndoExecutor::Access,
        }
    }

    pub fn tenant(&self) -> &str {
        match self {
            UndoOp::EsvVariableRestore { tenant, .. }
            | UndoOp::EsvVariableDelete { tenant, .. }
            | UndoOp::EsvVariableUpdateTo { tenant, .. }
            | UndoOp::SecretDelete { tenant, .. }
            | UndoOp::SecretSetDescription { tenant, .. }
            | UndoOp::ManagedObjectReplace { tenant, .. }
            | UndoOp::ManagedConfigReplace { tenant, .. }
            | UndoOp::AccessConfigReplace { tenant, .. }
            | UndoOp::SecretMappingReplace { tenant, .. } => tenant,
        }
    }

    pub fn resource_id(&self) -> Option<&str> {
        match self {
            UndoOp::EsvVariableRestore { body, .. } => body.get("_id").and_then(|v| v.as_str()),
            UndoOp::EsvVariableDelete { id, .. }
            | UndoOp::EsvVariableUpdateTo { id, .. }
            | UndoOp::SecretDelete { id, .. }
            | UndoOp::SecretSetDescription { id, .. } => Some(id),
            UndoOp::ManagedObjectReplace { object_name, .. } => Some(object_name),
            UndoOp::ManagedConfigReplace { .. } => None,
            UndoOp::AccessConfigReplace { .. } => None,
            UndoOp::SecretMappingReplace { secret_id, .. } => Some(secret_id),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoEntry {
    pub id: UndoId,
    pub created_at: DateTime<Utc>,
    pub tenant: String,
    pub actor: String,
    pub description: String,
    pub sensitivity: Sensitivity,
    pub capability: Capability,
    pub op: Option<UndoOp>,
    pub conflict_check: ConflictCheck,
    pub status: EntryStatus,
}

impl UndoEntry {
    pub fn pending(
        tenant: String,
        actor: impl Into<String>,
        description: impl Into<String>,
        sensitivity: Sensitivity,
        capability: Capability,
        op: Option<UndoOp>,
        conflict_check: ConflictCheck,
    ) -> Self {
        Self {
            id: UndoId::new(),
            created_at: Utc::now(),
            tenant,
            actor: actor.into(),
            description: description.into(),
            sensitivity,
            capability,
            op,
            conflict_check,
            status: EntryStatus::Pending,
        }
    }

    /// True once the entry is older than `UNDO_TTL_SECS`. `now` is injected so
    /// the sweep is deterministic in tests.
    pub fn is_expired(&self, now: DateTime<Utc>) -> bool {
        (now - self.created_at).num_seconds() >= UNDO_TTL_SECS
    }

    fn unconfirmed(mut self) -> Self {
        // Reuse the existing non-executable status so older readers can see
        // the crash trace without offering it as an undo.
        self.status = EntryStatus::Expired;
        self.conflict_check = ConflictCheck::None;
        self
    }

    fn confirm(&mut self, body: serde_json::Value) -> Result<()> {
        if self.status != EntryStatus::Expired
            || !matches!(self.conflict_check, ConflictCheck::None)
        {
            return Err(Error::Config(format!(
                "undo entry {} is not awaiting confirmation",
                self.id
            )));
        }
        self.conflict_check = ConflictCheck::ContentEqualsAfter { body };
        self.status = EntryStatus::Pending;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct UndoSummary {
    pub id: UndoId,
    pub created_at: DateTime<Utc>,
    pub tenant: String,
    pub actor: String,
    pub description: String,
    pub sensitivity: Sensitivity,
    pub capability: Capability,
    pub status: EntryStatus,
}

impl From<&UndoEntry> for UndoSummary {
    fn from(entry: &UndoEntry) -> Self {
        Self {
            id: entry.id,
            created_at: entry.created_at,
            tenant: entry.tenant.clone(),
            actor: entry.actor.clone(),
            description: entry.description.clone(),
            sensitivity: entry.sensitivity,
            capability: entry.capability,
            status: entry.status,
        }
    }
}

pub trait UndoLog: Send {
    fn record(&mut self, entry: UndoEntry) -> Result<UndoId>;
    /// Keep a crash trace before dispatch. History can execute it only after confirmation.
    fn record_unconfirmed(&mut self, entry: UndoEntry) -> Result<UndoId> {
        self.record(entry.unconfirmed())
    }
    /// Publish the confirmed conflict snapshot and make the staged entry pending.
    fn confirm(&mut self, _id: UndoId, _body: serde_json::Value) -> Result<()> {
        Err(Error::Config(
            "this undo log does not support confirmation".into(),
        ))
    }
    fn list(&self, limit: usize) -> Vec<UndoSummary>;
    fn load(&self, id: UndoId) -> Result<UndoEntry>;
    fn mark_applied(&mut self, id: UndoId, status: EntryStatus) -> Result<()>;
    fn latest_pending(&self, tenant: &str, executor: UndoExecutor) -> Option<UndoSummary>;
    /// Mark every still-`Pending` entry older than `UNDO_TTL_SECS` as
    /// `Expired`, persisting the change. Returns how many were expired.
    fn expire_stale(&mut self, now: DateTime<Utc>) -> Result<usize>;
    /// Drop every entry that names `tenant`. Tenant deletion is not itself
    /// undoable; this is a purge, not a recorded undo. Returns how many
    /// entries were removed.
    fn forget_tenant(&mut self, tenant: &str) -> Result<usize>;
}

fn forget_in_place(entries: &mut Vec<UndoEntry>, tenant: &str) -> usize {
    let before = entries.len();
    entries.retain(|entry| entry.tenant != tenant);
    before - entries.len()
}

fn expire_in_place(entries: &mut [UndoEntry], now: DateTime<Utc>) -> usize {
    let mut count = 0;
    for entry in entries.iter_mut() {
        if entry.status == EntryStatus::Pending && entry.is_expired(now) {
            entry.status = EntryStatus::Expired;
            count += 1;
        }
    }
    count
}

#[derive(Debug, Default)]
pub struct MemoryLog {
    entries: Vec<UndoEntry>,
}

impl MemoryLog {
    pub fn new() -> Self {
        Self::default()
    }
}

impl UndoLog for MemoryLog {
    fn record(&mut self, entry: UndoEntry) -> Result<UndoId> {
        let id = entry.id;
        self.entries.push(entry);
        Ok(id)
    }

    fn confirm(&mut self, id: UndoId, body: serde_json::Value) -> Result<()> {
        self.entries
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or_else(|| Error::Config(format!("undo entry not found: {id}")))?
            .confirm(body)
    }

    fn list(&self, limit: usize) -> Vec<UndoSummary> {
        summaries(&self.entries, limit)
    }

    fn load(&self, id: UndoId) -> Result<UndoEntry> {
        self.entries
            .iter()
            .find(|entry| entry.id == id)
            .cloned()
            .ok_or_else(|| Error::Config(format!("undo entry not found: {id}")))
    }

    fn mark_applied(&mut self, id: UndoId, status: EntryStatus) -> Result<()> {
        if let Some(entry) = self.entries.iter_mut().find(|entry| entry.id == id) {
            entry.status = status;
            return Ok(());
        }
        Err(Error::Config(format!("undo entry not found: {id}")))
    }

    fn latest_pending(&self, tenant: &str, executor: UndoExecutor) -> Option<UndoSummary> {
        latest_pending_summary(&self.entries, tenant, executor, Utc::now())
    }

    fn expire_stale(&mut self, now: DateTime<Utc>) -> Result<usize> {
        Ok(expire_in_place(&mut self.entries, now))
    }

    fn forget_tenant(&mut self, tenant: &str) -> Result<usize> {
        Ok(forget_in_place(&mut self.entries, tenant))
    }
}

#[derive(Debug)]
pub struct DiskLog {
    path: PathBuf,
    entries: Vec<UndoEntry>,
    #[cfg(test)]
    rewrite_pause: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
    #[cfg(test)]
    append_pause: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
}

enum LockWait {
    Blocking,
    NoWait,
}

pub(crate) struct DiskLogGuard<'a> {
    log: &'a mut DiskLog,
    _lock: fs::File,
}

impl DiskLogGuard<'_> {
    pub(crate) fn append_unconfirmed(&mut self, entry: UndoEntry) -> Result<UndoId> {
        let entry = entry.unconfirmed();
        let id = entry.id;
        if persistable(entry.sensitivity) {
            self.log.append_locked(&entry)?;
        }
        self.log.entries.push(entry);
        Ok(id)
    }
}

impl DiskLog {
    pub fn load_default() -> Result<Self> {
        Self::load(crate::config::project_paths().undo_log_path())
    }

    pub fn load(path: PathBuf) -> Result<Self> {
        let path = if path.is_absolute() {
            path
        } else {
            std::env::current_dir()?.join(path)
        };
        let entries = load_entries(&path)?;
        Ok(Self {
            path,
            entries,
            #[cfg(test)]
            rewrite_pause: None,
            #[cfg(test)]
            append_pause: None,
        })
    }

    /// A rename replaces the log's inode, so every writer locks the same
    /// sidecar. Hold the guard from before loading a rewrite snapshot until
    /// after installing it, or through the entire append.
    fn lock_mutations(&self, wait: LockWait) -> Result<fs::File> {
        let parent = self.path.parent().expect("absolute undo log path");
        fs::create_dir_all(parent)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(crate::statefile::lock_path(&self.path))?;
        match wait {
            LockWait::Blocking => lock.lock()?,
            LockWait::NoWait => match lock.try_lock() {
                Ok(()) => {}
                Err(fs::TryLockError::WouldBlock) => {
                    return Err(Error::Config(format!(
                        "undo log is busy ({}); retry after the other operation finishes",
                        self.path.display()
                    )));
                }
                Err(fs::TryLockError::Error(error)) => return Err(error.into()),
            },
        }
        if parent.file_name() == Some(std::ffi::OsStr::new(".aic")) {
            ProjectConfig::write_gitignore_to(parent)?;
        }
        Ok(lock)
    }

    /// Record immediately or refuse if another writer owns the mutation lock.
    pub(crate) fn try_record(&mut self, entry: UndoEntry) -> Result<UndoId> {
        self.record_with(entry, LockWait::NoWait)
    }

    /// Reserve the mutation lock before checking a write's final precondition.
    pub(crate) fn try_lock(&mut self) -> Result<DiskLogGuard<'_>> {
        let lock = self.lock_mutations(LockWait::NoWait)?;
        Ok(DiskLogGuard {
            log: self,
            _lock: lock,
        })
    }

    fn record_with(&mut self, entry: UndoEntry, wait: LockWait) -> Result<UndoId> {
        let id = entry.id;
        if persistable(entry.sensitivity) {
            self.append_entry(&entry, wait)?;
        }
        self.entries.push(entry);
        Ok(id)
    }

    fn append_entry(&self, entry: &UndoEntry, wait: LockWait) -> Result<()> {
        let _lock = self.lock_mutations(wait)?;
        self.append_locked(entry)
    }

    fn append_locked(&self, entry: &UndoEntry) -> Result<()> {
        #[cfg(test)]
        if let Some((paused, resume)) = &self.append_pause {
            paused.send(()).unwrap();
            resume.recv().unwrap();
        }
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.path)?;
        writeln!(file, "{}", serde_json::to_string(entry)?)?;
        fs::set_permissions(&self.path, fs::Permissions::from_mode(0o600))?;
        Ok(())
    }

    fn update_entries<R>(
        &mut self,
        change: impl FnOnce(&mut Vec<UndoEntry>) -> Result<(R, bool)>,
    ) -> Result<R> {
        let _lock = self.lock_mutations(LockWait::Blocking)?;
        // History views can outlive other writers. Use the current file under
        // the lock, preserving entries this instance never persisted.
        let mut entries = load_entries(&self.path)?;
        entries.extend(
            self.entries
                .iter()
                .filter(|entry| !persistable(entry.sensitivity))
                .cloned(),
        );
        let (result, changed) = change(&mut entries)?;
        if changed {
            self.rewrite(&entries)?;
        }
        self.entries = entries;
        Ok(result)
    }

    /// Only called by `update_entries`, with the mutation lock held.
    fn rewrite(&self, entries: &[UndoEntry]) -> Result<()> {
        #[cfg(test)]
        if let Some((paused, resume)) = &self.rewrite_pause {
            paused.send(()).unwrap();
            resume.recv().unwrap();
        }
        let tmp = self.path.with_extension("log.tmp");
        {
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)?;
            for entry in entries
                .iter()
                .filter(|entry| persistable(entry.sensitivity))
            {
                writeln!(file, "{}", serde_json::to_string(entry)?)?;
            }
        }
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
        fs::rename(tmp, &self.path)?;
        Ok(())
    }
}

impl UndoLog for DiskLog {
    fn record(&mut self, entry: UndoEntry) -> Result<UndoId> {
        self.record_with(entry, LockWait::Blocking)
    }

    fn record_unconfirmed(&mut self, entry: UndoEntry) -> Result<UndoId> {
        self.try_record(entry.unconfirmed())
    }

    fn confirm(&mut self, id: UndoId, body: serde_json::Value) -> Result<()> {
        self.update_entries(|entries| {
            entries
                .iter_mut()
                .find(|entry| entry.id == id)
                .ok_or_else(|| Error::Config(format!("undo entry not found: {id}")))?
                .confirm(body)?;
            Ok(((), true))
        })
    }

    fn list(&self, limit: usize) -> Vec<UndoSummary> {
        summaries(&self.entries, limit)
    }

    fn load(&self, id: UndoId) -> Result<UndoEntry> {
        self.entries
            .iter()
            .find(|entry| entry.id == id)
            .cloned()
            .ok_or_else(|| Error::Config(format!("undo entry not found: {id}")))
    }

    fn mark_applied(&mut self, id: UndoId, status: EntryStatus) -> Result<()> {
        self.update_entries(|entries| {
            let entry = entries
                .iter_mut()
                .find(|entry| entry.id == id)
                .ok_or_else(|| Error::Config(format!("undo entry not found: {id}")))?;
            let changed = entry.status != status;
            entry.status = status;
            Ok(((), changed))
        })
    }

    fn latest_pending(&self, tenant: &str, executor: UndoExecutor) -> Option<UndoSummary> {
        latest_pending_summary(&self.entries, tenant, executor, Utc::now())
    }

    fn expire_stale(&mut self, now: DateTime<Utc>) -> Result<usize> {
        // The startup sweep can skip an absent log without creating project
        // files. Explicit mutations still lock before reading the log.
        if !self.path.try_exists()? {
            self.entries.retain(|entry| !persistable(entry.sensitivity));
            return Ok(expire_in_place(&mut self.entries, now));
        }
        self.update_entries(|entries| {
            let count = expire_in_place(entries, now);
            Ok((count, count > 0))
        })
    }

    fn forget_tenant(&mut self, tenant: &str) -> Result<usize> {
        self.update_entries(|entries| {
            let count = forget_in_place(entries, tenant);
            Ok((count, count > 0))
        })
    }
}

fn load_entries(path: &Path) -> Result<Vec<UndoEntry>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let body = fs::read_to_string(path)?;
    let mut entries = Vec::new();
    for line in body.lines().filter(|line| !line.trim().is_empty()) {
        match serde_json::from_str::<UndoEntry>(line) {
            Ok(entry) => entries.push(entry),
            Err(err) => tracing::warn!(error = %err, "skipping corrupt undo log entry"),
        }
    }
    Ok(entries)
}

fn persistable(sensitivity: Sensitivity) -> bool {
    matches!(
        sensitivity,
        Sensitivity::PublicMetadata | Sensitivity::TenantConfig
    )
}

fn summaries(entries: &[UndoEntry], limit: usize) -> Vec<UndoSummary> {
    let mut out: Vec<_> = entries.iter().map(UndoSummary::from).collect();
    out.sort_by_key(|summary| std::cmp::Reverse(summary.created_at));
    out.truncate(limit);
    out
}

fn latest_pending_summary(
    entries: &[UndoEntry],
    tenant: &str,
    executor: UndoExecutor,
    now: DateTime<Utc>,
) -> Option<UndoSummary> {
    entries
        .iter()
        .filter(|entry| {
            entry.tenant == tenant
                && entry.status == EntryStatus::Pending
                && !entry.is_expired(now)
                && matches!(
                    entry.capability,
                    Capability::Undoable | Capability::BestEffort
                )
                && entry
                    .op
                    .as_ref()
                    .is_some_and(|op| op.executor() == executor)
        })
        .max_by_key(|entry| entry.created_at)
        .map(UndoSummary::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(description: &str) -> UndoEntry {
        entry_for("sandbox", description)
    }

    fn entry_for(tenant: &str, description: &str) -> UndoEntry {
        UndoEntry::pending(
            tenant.to_string(),
            "esv",
            description,
            Sensitivity::PublicMetadata,
            Capability::Undoable,
            Some(UndoOp::EsvVariableDelete {
                tenant: tenant.to_string(),
                id: "esv-test".to_string(),
                recorded_body: serde_json::json!({ "_id": "esv-test" }),
            }),
            ConflictCheck::ContentEqualsAfter {
                body: serde_json::json!({ "_id": "esv-test" }),
            },
        )
    }

    #[test]
    fn memory_log_lists_newest_first_and_marks_status() {
        let mut log = MemoryLog::new();
        let first = log.record(entry("first")).unwrap();
        let second = log.record(entry("second")).unwrap();

        let listed = log.list(10);
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, second);
        assert_eq!(listed[1].id, first);

        log.mark_applied(second, EntryStatus::AppliedSuccess)
            .unwrap();
        assert_eq!(
            log.load(second).unwrap().status,
            EntryStatus::AppliedSuccess
        );
        assert_eq!(
            log.latest_pending("sandbox", UndoExecutor::Esv).unwrap().id,
            first
        );
    }

    #[test]
    fn expire_stale_retires_old_pending_entries() {
        let mut log = MemoryLog::new();
        let old = log.record(entry("old")).unwrap();
        let fresh = log.record(entry("fresh")).unwrap();
        // Backdate the first entry past the TTL.
        log.entries
            .iter_mut()
            .find(|e| e.id == old)
            .unwrap()
            .created_at = Utc::now() - chrono::Duration::seconds(UNDO_TTL_SECS + 1);

        let now = Utc::now();
        assert_eq!(log.expire_stale(now).unwrap(), 1);
        assert_eq!(log.load(old).unwrap().status, EntryStatus::Expired);
        assert_eq!(log.load(fresh).unwrap().status, EntryStatus::Pending);
        // The expired entry must not be offered as the latest undo.
        assert_eq!(
            log.latest_pending("sandbox", UndoExecutor::Esv).unwrap().id,
            fresh
        );
        // Idempotent: a second sweep retires nothing new.
        assert_eq!(log.expire_stale(now).unwrap(), 0);
    }

    #[test]
    fn latest_pending_skips_aged_entries_before_sweep() {
        let mut log = MemoryLog::new();
        let aged = log.record(entry("aged")).unwrap();
        log.entries
            .iter_mut()
            .find(|e| e.id == aged)
            .unwrap()
            .created_at = Utc::now() - chrono::Duration::seconds(UNDO_TTL_SECS + 1);
        // Even though the status is still Pending (no sweep yet), an aged
        // entry is not offered for undo.
        assert!(log.latest_pending("sandbox", UndoExecutor::Esv).is_none());
    }

    #[test]
    fn latest_pending_is_scoped_to_the_requested_executor() {
        // Removing the executor predicate from latest_pending_summary makes
        // the newer Access entry hide the ESV entry and recreates the ^Z trap.
        let mut log = MemoryLog::new();
        let esv_id = log.record(entry("esv")).unwrap();
        let access_id = log
            .record(UndoEntry::pending(
                "sandbox".into(),
                "access",
                "access",
                Sensitivity::TenantConfig,
                Capability::Undoable,
                Some(UndoOp::AccessConfigReplace {
                    tenant: "sandbox".into(),
                    body: serde_json::json!({"_id": "access", "configs": []}),
                }),
                ConflictCheck::ContentEqualsAfter {
                    body: serde_json::json!({"_id": "access", "configs": []}),
                },
            ))
            .unwrap();

        assert_eq!(
            log.latest_pending("sandbox", UndoExecutor::Esv).unwrap().id,
            esv_id
        );
        assert_eq!(
            log.latest_pending("sandbox", UndoExecutor::Access)
                .unwrap()
                .id,
            access_id
        );
    }

    #[test]
    fn secret_entries_are_memory_only_for_disk_log() {
        let path = std::env::temp_dir().join(format!("aic-undo-{}.log", uuid::Uuid::new_v4()));
        let mut log = DiskLog::load(path.clone()).unwrap();
        let mut secret = entry("secret");
        secret.sensitivity = Sensitivity::SecretValue;

        let id = log.record(secret).unwrap();
        assert!(!path.exists() || fs::read_to_string(&path).unwrap().is_empty());
        assert_eq!(log.load(id).unwrap().sensitivity, Sensitivity::SecretValue);

        let _ = fs::remove_file(path);
    }

    #[test]
    fn forget_tenant_removes_only_the_named_tenant_on_memory_log() {
        let mut log = MemoryLog::new();
        let keep = log.record(entry_for("uat", "keep")).unwrap();
        log.record(entry_for("UAT", "drop")).unwrap();
        log.record(entry_for("UAT", "drop-too")).unwrap();

        assert_eq!(log.forget_tenant("UAT").unwrap(), 2);
        assert_eq!(log.list(10).len(), 1);
        assert_eq!(log.load(keep).unwrap().tenant, "uat");
        assert_eq!(log.forget_tenant("UAT").unwrap(), 0);
    }

    #[test]
    fn forget_tenant_removes_only_the_named_tenant_on_disk_log() {
        let dir = crate::config::TestDir::new();
        let path = dir.path("undo.log");
        let mut log = DiskLog::load(path.clone()).unwrap();
        log.record(entry_for("uat", "keep")).unwrap();
        log.record(entry_for("UAT", "drop")).unwrap();

        assert_eq!(log.forget_tenant("UAT").unwrap(), 1);
        let reloaded = DiskLog::load(path).unwrap();
        let listed = reloaded.list(10);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].tenant, "uat");
    }

    #[test]
    fn disk_log_guard_excludes_a_second_handle_before_append() {
        let dir = crate::config::TestDir::new();
        let path = dir.path("undo.log");
        let mut first = DiskLog::load(path.clone()).unwrap();
        let mut second = DiskLog::load(path.clone()).unwrap();
        let mut guard = first.try_lock().unwrap();
        assert!(!path.exists());
        assert!(
            second
                .try_lock()
                .err()
                .unwrap()
                .to_string()
                .contains("undo log is busy")
        );
        assert!(second.try_record(entry("competing write")).is_err());
        let id = guard
            .append_unconfirmed(entry("write about to dispatch"))
            .unwrap();
        let stored = DiskLog::load(path.clone()).unwrap();
        assert_eq!(stored.load(id).unwrap().status, EntryStatus::Expired);
        assert!(matches!(
            stored.load(id).unwrap().conflict_check,
            ConflictCheck::None
        ));
        assert!(
            stored
                .latest_pending("sandbox", UndoExecutor::Esv)
                .is_none()
        );
        assert!(second.try_lock().is_err());
        drop(guard);
        assert!(second.try_lock().is_ok());
    }

    #[test]
    fn disk_log_confirmation_publishes_only_the_confirming_snapshot() {
        let dir = crate::config::TestDir::new();
        let path = dir.path("undo.log");
        let mut writer = DiskLog::load(path.clone()).unwrap();
        let mut second = DiskLog::load(path.clone()).unwrap();
        let id = writer
            .record_unconfirmed(entry("write about to dispatch"))
            .unwrap();
        // Simulate a concurrent append from a different open log.
        let other = second
            .record(entry_for("other", "unrelated write"))
            .unwrap();
        let body = serde_json::json!({"enum": [1, 2]});
        writer.confirm(id, body.clone()).unwrap();
        let stored = DiskLog::load(path).unwrap();
        assert_eq!(
            stored
                .latest_pending("sandbox", UndoExecutor::Esv)
                .unwrap()
                .id,
            id
        );
        assert_eq!(stored.load(other).unwrap().status, EntryStatus::Pending);
        assert!(matches!(
            stored.load(id).unwrap().conflict_check,
            ConflictCheck::ContentEqualsAfter { body: snapshot } if snapshot == body
        ));
        assert!(writer.confirm(id, serde_json::Value::Null).is_err());
    }

    #[test]
    fn disk_log_purge_waits_for_first_append() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = crate::config::TestDir::new();
        let path = dir.path("undo.log");
        let mut writer = DiskLog::load(path.clone()).unwrap();
        let mut purging = DiskLog::load(path.clone()).unwrap();

        let (paused_tx, paused_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        writer.append_pause = Some((paused_tx, resume_rx));
        let appender =
            std::thread::spawn(move || writer.record(entry_for("UAT", "first")).unwrap());
        paused_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(!path.exists(), "the paused append already created the log");

        let (started_tx, started_rx) = mpsc::channel();
        let (purged_tx, purged_rx) = mpsc::channel();
        let purger = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let count = purging.forget_tenant("UAT").unwrap();
            purged_tx.send(()).unwrap();
            count
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let purged_while_paused = purged_rx.recv_timeout(Duration::from_millis(300)).is_ok();
        resume_tx.send(()).unwrap();
        appender.join().unwrap();
        let count = purger.join().unwrap();

        assert_eq!(count, 1, "purge skipped the first append");
        assert!(!purged_while_paused, "purge bypassed the append lock");
        assert!(DiskLog::load(path).unwrap().list(10).is_empty());
    }

    #[test]
    fn disk_log_retirement_preserves_appends_around_rewrite() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = crate::config::TestDir::new();
        let path = dir.path("undo.log");
        let mut retiring = DiskLog::load(path.clone()).unwrap();
        let rejected = retiring.record(entry("rejected write")).unwrap();
        let mut writer = DiskLog::load(path.clone()).unwrap();
        // A long-lived history view must reload under lock before rewriting.
        let before_rewrite = writer.record(entry("before rewrite")).unwrap();

        let (paused_tx, paused_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        retiring.rewrite_pause = Some((paused_tx, resume_rx));
        let rewriter = std::thread::spawn(move || {
            retiring
                .mark_applied(rejected, EntryStatus::Expired)
                .unwrap();
        });
        // The rewriter has loaded the snapshot it is about to install.
        paused_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (appended_tx, appended_rx) = mpsc::channel();
        let appender = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let id = writer.record(entry("during rewrite")).unwrap();
            appended_tx.send(()).unwrap();
            id
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let appended_while_paused = appended_rx.recv_timeout(Duration::from_millis(300)).is_ok();
        resume_tx.send(()).unwrap();
        rewriter.join().unwrap();
        let during_rewrite = appender.join().unwrap();

        let finished = DiskLog::load(path).unwrap();
        assert_eq!(
            finished.load(rejected).unwrap().status,
            EntryStatus::Expired
        );
        assert_eq!(
            finished
                .load(during_rewrite)
                .expect("concurrent append was erased")
                .status,
            EntryStatus::Pending
        );
        assert_eq!(
            finished
                .load(before_rewrite)
                .expect("earlier append was erased")
                .status,
            EntryStatus::Pending
        );
        assert!(!appended_while_paused, "append bypassed the rewrite lock");
    }

    #[test]
    fn disk_log_writes_gitignore_beside_an_aic_parent() {
        // Persist used to call ProjectConfig::write_gitignore(), which resolves
        // `.aic` against the process cwd and raced daemon tests that used to
        // change it (AlreadyExists on create_dir_all). Gitignore belongs next
        // to the log when the log lives in `.aic/`, not at an implicit cwd.
        let dir = crate::config::TestDir::new();
        let aic = dir.path(".aic");
        fs::create_dir_all(&aic).unwrap();
        let path = aic.join("undo.log");
        let mut log = DiskLog::load(path.clone()).unwrap();
        log.record(entry_for("uat", "keep")).unwrap();
        log.record(entry_for("UAT", "drop")).unwrap();
        assert_eq!(log.forget_tenant("UAT").unwrap(), 1);

        assert_eq!(
            fs::read_to_string(aic.join(".gitignore")).unwrap(),
            ProjectConfig::gitignore_content()
        );
        let reloaded = DiskLog::load(path).unwrap();
        let listed = reloaded.list(10);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].tenant, "uat");
    }

    #[test]
    fn disk_log_on_a_temp_path_does_not_write_parent_gitignore() {
        let dir = crate::config::TestDir::new();
        let path = dir.path("undo.log");
        let mut log = DiskLog::load(path).unwrap();
        log.record(entry_for("uat", "keep")).unwrap();
        assert!(!dir.path(".gitignore").exists());
    }
}
