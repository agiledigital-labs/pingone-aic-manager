//! Kind-agnostic sync engine: snapshot store, pull, push, status, diff.
//!
//! This module never matches on [`Kind`] — every per-kind concern (including
//! whether it's realm-scoped) is reached through the `Kind` methods. Conflict
//! detection is **content-based** (scripts and IDM endpoints both lack `_rev`):
//! we keep the last-synced raw config as a snapshot and compare *decoded source
//! bytes* (CLAUDE.md §5, `docs/api/04-scripts.md`).
//!
//! The workspace is **per-tenant**. AM scripts are realm-scoped (stored under
//! `am/<realm>/…`); IDM endpoints are tenant-global. The snapshot/manifest key
//! each entry on `realm: Option<String>` (Some for AM, None for IDM) so a
//! same-named script in alpha and bravo never collide.

pub use super::gate::SyntaxGate;
use super::gate::{Gated, write_checked};
use super::syntax::Refusal;
use super::{Kind, RemoteRef, RemoteScript, Wanted};
use crate::cli::force::ForceFlags;
use crate::config::ProjectConfig;
use crate::{Error, Result};
use futures::{StreamExt, TryStreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};

/// Which scripts an operation targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Selector {
    All,
    Name(String),
    Prefix(String),
}

impl Selector {
    fn matches(&self, r: &RemoteRef) -> bool {
        match self {
            Selector::All => true,
            Selector::Name(n) => r.name == *n,
            Selector::Prefix(prefix) => r.name.starts_with(prefix),
        }
    }
}

/// Per-script outcome of a pull.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PullStatus {
    Created,
    Updated,
    Unchanged,
    /// Existing local source differed from the fetched remote; we backed it up
    /// to the given path before overwriting, independent of snapshot state.
    LocalBackedUp(PathBuf),
}

#[derive(Debug, Clone)]
pub struct PullOutcome {
    pub name: String,
    pub kind: Kind,
    pub realm: Option<String>,
    pub status: PullStatus,
}

/// A pull batch stopped after some earlier entries were fully installed.
///
/// `installed` is authoritative: each listed entry has its workspace source
/// and snapshot advanced together. The failing entry is named separately and
/// is never included in that list.
#[derive(Debug)]
pub struct PullInstallError {
    installed: Vec<PullOutcome>,
    failed: String,
    total: usize,
    source: Box<Error>,
}

impl PullInstallError {
    /// Entries fully installed before the failure.
    pub fn installed(&self) -> &[PullOutcome] {
        &self.installed
    }
}

impl fmt::Display for PullInstallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.installed.is_empty() {
            write!(
                f,
                "0 of {} scripts installed; failed on {}: {}",
                self.total, self.failed, self.source
            )
        } else {
            write!(
                f,
                "{} of {} scripts installed, then failed on {}: {}",
                self.installed.len(),
                self.total,
                self.failed,
                self.source
            )
        }
    }
}

impl std::error::Error for PullInstallError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.source.as_ref())
    }
}

/// One namespace/selector pair included in a protected pull preflight.
#[derive(Debug, Clone)]
pub struct PullTarget {
    pub realm: String,
    pub kind: Kind,
    pub selector: Selector,
}

#[derive(Debug)]
struct PreparedPull {
    /// The id this name was tracked under before the listing.
    tracked_id: Option<String>,
    realm: String,
    script: RemoteScript,
    remote_source: Vec<u8>,
    local: Option<Vec<u8>>,
    /// The last-synced source, or `None` when untracked or unreadable.
    snapshot: Option<Vec<u8>>,
    protected: bool,
}

/// Why `pull --unmodified-only` left a script out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnmodifiedSkip {
    /// No local file or no usable snapshot: a pull would adopt it, not
    /// refresh it.
    Untracked,
    /// The local file differs from both the snapshot and the tenant.
    LocallyModified,
}

impl UnmodifiedSkip {
    pub fn label(self) -> &'static str {
        match self {
            Self::Untracked => "skipped: no synced baseline here",
            Self::LocallyModified => "skipped: local edits",
        }
    }
}

/// The `--unmodified-only` rule: a tracked script whose local file is the
/// snapshot (untouched since the last sync) or already the tenant's copy.
/// Either way installing the remote changes no one's work — it only moves the
/// snapshot, which is the stale-snapshot noise this exists to clear.
fn unmodified_skip(
    local: Option<&[u8]>,
    snapshot: Option<&[u8]>,
    remote: &[u8],
) -> Option<UnmodifiedSkip> {
    match (local, snapshot) {
        (Some(local), Some(snapshot)) if local == snapshot || local == remote => None,
        (Some(_), Some(_)) => Some(UnmodifiedSkip::LocallyModified),
        _ => Some(UnmodifiedSkip::Untracked),
    }
}

/// Fetched remote content and local decisions for one atomic authorization
/// boundary. No workspace file or snapshot changes until [`Self::install`].
#[derive(Debug)]
pub struct PullPlan {
    store: SnapshotStore,
    workspace_tree: PathBuf,
    entries: Vec<PreparedPull>,
}

impl PullPlan {
    #[cfg(test)]
    pub(crate) fn protected_for_test(names: &[&str]) -> Self {
        Self {
            store: SnapshotStore {
                dir: PathBuf::new(),
            },
            workspace_tree: PathBuf::new(),
            entries: names
                .iter()
                .map(|name| PreparedPull {
                    tracked_id: None,
                    realm: String::new(),
                    script: RemoteScript {
                        reference: RemoteRef {
                            kind: Kind::IdmSyncMapping,
                            id: format!("sync/{name}"),
                            name: (*name).to_string(),
                            context: None,
                            is_default: false,
                            evaluator_version: None,
                        },
                        raw_config: Value::Null,
                    },
                    remote_source: b"remote".to_vec(),
                    local: Some(b"local".to_vec()),
                    snapshot: None,
                    protected: true,
                })
                .collect(),
        }
    }

    /// Narrow the plan to [`unmodified_skip`]'s scripts, returning the rest
    /// by name. What remains is never protected, so it installs without
    /// consent; backups follow the plain pull's rule.
    pub fn retain_unmodified(&mut self) -> Vec<(String, UnmodifiedSkip)> {
        let mut skipped = Vec::new();
        self.entries.retain(|entry| {
            match unmodified_skip(
                entry.local.as_deref(),
                entry.snapshot.as_deref(),
                &entry.remote_source,
            ) {
                None => true,
                Some(reason) => {
                    skipped.push((pull_entry_name(entry), reason));
                    false
                }
            }
        });
        skipped
    }

    pub fn protected_refs(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|entry| entry.protected)
            .map(pull_entry_name)
            .collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Install the already-fetched content after the surface has authorized
    /// every protected entry. Recheck all local bytes first so an edit made
    /// while a confirmation modal was open cannot be overwritten unseen.
    pub fn install(
        self,
        skip_backup: bool,
    ) -> std::result::Result<Vec<PullOutcome>, PullInstallError> {
        self.install_with(skip_backup, |_, _| {})
    }

    /// Refuse when the local source, its snapshot or its id is no longer what the plan
    /// was judged against. A push of an edit that was already there moves only
    /// the snapshot.
    fn recheck(&self, entry: &PreparedPull, outcome: &str) -> Result<()> {
        let reference = &entry.script.reference;
        let local = read_local(&workspace_file_in(
            &self.workspace_tree,
            &entry.realm,
            reference,
        ))?;
        let snapshot = self.store.pull_snapshot_source(reference, &entry.realm)?;
        let tracked_id = self
            .store
            .lookup(reference.kind, &reference.name, &entry.realm)?
            .map(|tracked| tracked.reference.id);
        if local != entry.local || snapshot != entry.snapshot || tracked_id != entry.tracked_id {
            return Err(Error::Config(format!(
                "local source changed after pull preflight; {outcome}"
            )));
        }
        Ok(())
    }

    fn install_with(
        self,
        skip_backup: bool,
        mut before_entry: impl FnMut(usize, &PreparedPull),
    ) -> std::result::Result<Vec<PullOutcome>, PullInstallError> {
        let total = self.entries.len();
        for entry in &self.entries {
            self.recheck(entry, "nothing was installed")
                .map_err(|source| PullInstallError {
                    installed: Vec::new(),
                    failed: pull_entry_name(entry),
                    total,
                    source: Box::new(source),
                })?;
        }

        let mut installed = Vec::with_capacity(total);
        for (index, entry) in self.entries.iter().enumerate() {
            before_entry(index, entry);
            let status = self
                .recheck(entry, "this entry was not installed")
                .and_then(|()| {
                    install_remote(
                        &self.store,
                        &self.workspace_tree,
                        &entry.realm,
                        &entry.script,
                        &entry.remote_source,
                        LocalExpectation::Exact(entry.local.as_deref()),
                        skip_backup,
                    )
                });
            match status {
                Ok(status) => installed.push(PullOutcome {
                    name: entry.script.reference.name.clone(),
                    kind: entry.script.reference.kind,
                    realm: SnapshotStore::realm_key(entry.script.reference.kind, &entry.realm),
                    status,
                }),
                Err(source) => {
                    return Err(PullInstallError {
                        installed,
                        failed: pull_entry_name(entry),
                        total,
                        source: Box::new(source),
                    });
                }
            }
        }
        Ok(installed)
    }
}

fn pull_entry_name(entry: &PreparedPull) -> String {
    super::full_name(
        entry.script.reference.kind,
        entry
            .script
            .reference
            .kind
            .realm_scoped()
            .then_some(entry.realm.as_str()),
        &entry.script.reference.name,
    )
}

/// Identifies the exact source bytes an operation acted on, so a surface
/// holding a stale result can tell that the file has moved on. A digest rather
/// than the bytes: this is only ever compared for equality, and a refusal may
/// outlive the push that produced it by minutes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SourceId(u64);

/// The [`SourceId`] of some source bytes.
pub fn source_id(bytes: &[u8]) -> SourceId {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    SourceId(hasher.finish())
}

/// The [`SourceId`] of what is in the workspace for `c` right now, or `None`
/// when there is no local file. Deliberately *not* the snapshot fallback that
/// [`preview_source`] uses: this answers "has the operator edited it since",
/// and the snapshot is not the operator's copy.
pub fn local_source_id(tenant: &str, c: &Candidate) -> Option<SourceId> {
    let realm = c.realm.as_deref().unwrap_or_default();
    let r = ref_of(c);
    read_local(&workspace_file(tenant, realm, &r))
        .ok()
        .flatten()
        .map(|bytes| source_id(&bytes))
}

/// Per-script outcome of a push.
#[must_use = "a discarded push outcome reports a refusal as a successful push"]
#[derive(Debug, Clone)]
pub enum PushOutcome {
    Pushed,
    /// The tenant accepted the write, but a fresh read could not prove that it
    /// holds the submitted source. The snapshot remains unchanged.
    NotConfirmed(ConfirmationFailure),
    /// Local matches the last-synced snapshot — nothing to push.
    Unchanged,
    /// Remote already equals local — snapshot refreshed, no write needed.
    AlreadyInSync,
    /// Remote drifted from the snapshot and doesn't match local. Blocked
    /// unless `--force`. Carries the 3-way texts for display.
    Conflict(ThreeWay),
    /// The gate refused the write, so nothing was written. Distinct from
    /// `Conflict`: `--force` must not override this, because the script would
    /// be stored broken (AM) or become un-routable (IDM).
    ///
    /// `source` identifies the bytes that were checked — **not** whatever is
    /// on disk when this is read. A surface that holds the refusal has to know
    /// which source it was about: the operator can save a fix while the push
    /// is still in flight, and a refusal re-identified by re-reading the file
    /// afterwards would be pinned to the corrected source it says nothing
    /// about.
    Refused {
        refusal: Refusal,
        source: SourceId,
    },
}

impl PushOutcome {
    /// Whether the requested local-to-tenant convergence did not complete.
    ///
    /// For callers that classify from a **non-exhaustive** position — a
    /// catch-all arm, a counter fed by several variants — so that a new
    /// variant is classified here rather than silently counted as a success.
    /// An exhaustive `match` arm already knows its own verdict and should say
    /// so directly.
    pub fn is_failure(&self) -> bool {
        match self {
            Self::Pushed | Self::Unchanged | Self::AlreadyInSync => false,
            Self::NotConfirmed(_) | Self::Conflict(_) | Self::Refused { .. } => true,
        }
    }
}

/// Why a tenant-accepted write could not be confirmed by an immediate read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfirmationFailure {
    /// The fresh remote source differed from the exact bytes submitted.
    Mismatch,
    /// The fresh resource could not be fetched or its source could not be
    /// decoded.
    Failed(String),
}

impl ConfirmationFailure {
    /// Conservative wording shared by every surface that displays a failed
    /// confirmation. A mismatch does not prove whether the write never landed
    /// or was replaced immediately afterwards.
    pub fn message(&self) -> String {
        match self {
            Self::Mismatch => "write accepted, but read-back did not match the submitted source — snapshot unchanged; tenant state uncertain".into(),
            Self::Failed(error) => format!(
                "write accepted, but confirmation failed: {error} — snapshot unchanged; tenant state uncertain"
            ),
        }
    }
}

/// The three sides of a content conflict, as decoded UTF-8 (lossy) text.
#[derive(Debug, Clone)]
pub struct ThreeWay {
    pub last_synced: String,
    pub remote: String,
    pub local: String,
}

/// State of one synced script relative to its snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScriptState {
    InSync,
    LocallyModified,
    RemotelyModified,
    BothModified,
    /// Local and remote both differ from the snapshot but match each other:
    /// the same change landed on both sides. Not a conflict — `sync` adopts
    /// it — only a stale snapshot.
    Converged,
    LocalMissing,
    /// The manifest tracks this script but its snapshot file is gone, so there
    /// is no baseline to classify against. Re-pull to track it again.
    SnapshotMissing,
    /// The tenant no longer has this script, and the local source still
    /// matches the last-synced snapshot.
    RemoteMissing,
    /// The tenant no longer has this script, and the local source has edits.
    RemoteMissingLocallyModified,
}

#[derive(Debug, Clone)]
pub struct StatusEntry {
    pub name: String,
    pub kind: Kind,
    pub realm: Option<String>,
    pub state: ScriptState,
    /// SHA-256 of the local workspace file, when it was read.
    pub local_sha256: Option<String>,
    /// SHA-256 of the tenant's decoded source, when it was fetched.
    pub remote_sha256: Option<String>,
    /// Who last wrote the tenant's copy and when, as AM stamps it. `None` for
    /// IDM kinds, which record no author, and whenever the remote was not read.
    pub modified: Option<super::authorship::Change>,
}

/// Which synced scripts `status` reports on.
#[derive(Debug, Clone, Copy)]
pub enum StatusFilter<'a> {
    All,
    /// Free text; see [`super::matches_term`].
    Term(&'a str),
    /// One script by exact, case-sensitive identity. When nothing tracked has
    /// it, the tenant is asked instead (see [`Untracked`]).
    Exact {
        kind: Kind,
        realm: Option<&'a str>,
        name: &'a str,
    },
}

/// An exactly-named script with no tracked baseline. Reported, never adopted:
/// no snapshot is written, so a later push still has to start from a pull.
#[derive(Debug, Clone)]
pub struct Untracked {
    pub name: String,
    pub kind: Kind,
    pub realm: Option<String>,
    /// `None` when the tenant has no script of that name.
    pub remote_sha256: Option<String>,
    /// The canonical workspace file for the remote script, if it exists.
    pub local_sha256: Option<String>,
}

/// Hex SHA-256 — the digest `sha256sum` prints, so an operator can compare a
/// build artefact by hand.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Filtered status entries plus the number of manifest entries in the selected
/// kind scope before applying the text filter.
#[derive(Debug, Clone)]
pub struct StatusResult {
    pub total: usize,
    pub entries: Vec<StatusEntry>,
    /// Set only for [`StatusFilter::Exact`] when no tracked entry matched.
    pub untracked: Option<Untracked>,
}

// ---------------------------------------------------------------------------
// Snapshot store: .aic-sync/{manifest.json, configs/<kind>/<realm?>/<file>, backups/}
// ---------------------------------------------------------------------------

/// A synced script's identity plus the realm it belongs to (Some for AM, None
/// for tenant-global IDM). Serialized into the per-tenant manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncedScript {
    #[serde(flatten)]
    pub reference: RemoteRef,
    #[serde(default)]
    pub realm: Option<String>,
}

impl SyncedScript {
    fn new(reference: &RemoteRef, realm: &str) -> Self {
        Self {
            reference: reference.clone(),
            realm: SnapshotStore::realm_key(reference.kind, realm),
        }
    }
}

const MANIFEST: crate::statefile::Describe = crate::statefile::Describe {
    what: "the script manifest",
    unreadable: |path, error| {
        crate::Error::Config(format!(
            "the script manifest {} does not parse ({error}); every script it tracked is \
             untracked until it is repaired or removed",
            path.display()
        ))
    },
};

/// The source a stored snapshot holds, or `None` when it cannot be read as one:
/// a pull then treats the script as never synced.
fn snapshot_source(kind: Kind, bytes: &[u8]) -> Option<Vec<u8>> {
    let raw: Value = serde_json::from_slice(bytes).ok()?;
    kind.decode_source(&raw).ok()
}

/// On-disk record of the last-synced state for one tenant (both realms + IDM).
#[derive(Debug)]
pub struct SnapshotStore {
    dir: PathBuf,
}

impl SnapshotStore {
    pub fn open(tenant: &str) -> Self {
        SnapshotStore {
            dir: ProjectConfig::aic_sync_dir(tenant),
        }
    }

    fn manifest_path(&self) -> PathBuf {
        self.dir.join("manifest.json")
    }

    fn config_path(&self, r: &RemoteRef, realm: &str) -> PathBuf {
        // `config_subpath` already namespaces by kind (and realm for AM).
        self.dir
            .join("configs")
            .join(r.kind.config_subpath(r, realm))
    }

    fn pull_snapshot_source(&self, r: &RemoteRef, realm: &str) -> Result<Option<Vec<u8>>> {
        let bytes = match std::fs::read(self.config_path(r, realm)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        Ok(snapshot_source(r.kind, &bytes))
    }

    /// Every readable snapshot, by path. One that cannot be read is left out:
    /// the installer reads the selected ones again and reports the failure.
    fn snapshots(&self) -> HashMap<PathBuf, Vec<u8>> {
        let mut found = HashMap::new();
        // Links are followed, as reading one snapshot by its path does. Each
        // folder carries the real folders above it, so a link back up ends.
        let mut folders = vec![(self.dir.join("configs"), Vec::new())];
        while let Some((folder, mut above)) = folders.pop() {
            let Ok(real) = folder.canonicalize() else {
                continue;
            };
            if above.contains(&real) {
                continue;
            }
            above.push(real);
            for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                let path = entry.path();
                match std::fs::metadata(&path) {
                    Ok(kind) if kind.is_dir() => folders.push((path, above.clone())),
                    Ok(kind) if kind.is_file() => {
                        if let Ok(bytes) = std::fs::read(&path) {
                            found.insert(path, bytes);
                        }
                    }
                    _ => {}
                }
            }
        }
        found
    }

    pub fn backups_dir(&self) -> PathBuf {
        self.dir.join("backups")
    }

    /// The manifest of every script we've synced for this tenant.
    pub fn load_manifest(&self) -> Result<Vec<SyncedScript>> {
        let path = self.manifest_path();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let bytes = std::fs::read(&path)?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// Change the manifest through [`crate::statefile::update`]: under its
    /// sidecar lock, so two `aic` commands recording different scripts cannot
    /// erase each other's entry (or share one `.new`), and installed by
    /// rename, so a crash loses the change rather than leaving a truncated
    /// manifest that tracks nothing. The on-disk format is unchanged.
    fn update_manifest<R>(&self, change: impl FnOnce(&mut Vec<SyncedScript>) -> R) -> Result<R> {
        crate::statefile::update(&self.manifest_path(), &MANIFEST, change)
    }

    /// The realm key under which a (kind, realm) entry is stored: Some for
    /// realm-scoped kinds, None otherwise.
    fn realm_key(kind: Kind, realm: &str) -> Option<String> {
        kind.realm_scoped().then(|| realm.to_string())
    }

    /// Insert or replace a manifest entry, keyed by (kind, name, realm). An
    /// entry already there is not written again: each write is flushed to disk,
    /// which over a whole workspace cost more than the pull itself.
    fn upsert(&self, entry: SyncedScript) -> Result<()> {
        if self.load_manifest()?.contains(&entry) {
            return Ok(());
        }
        self.update_manifest(|entries| {
            if let Some(slot) = entries.iter_mut().find(|e| {
                e.reference.kind == entry.reference.kind
                    && e.reference.name == entry.reference.name
                    && e.realm == entry.realm
            }) {
                *slot = entry;
            } else {
                entries.push(entry);
            }
        })
    }

    fn remove(&self, kind: Kind, name: &str, realm: &str) -> Result<()> {
        self.remove_with(kind, name, realm, true)
    }

    /// [`Self::remove`], optionally leaving the snapshot file in place — for
    /// a caller that has found it is the same file as one it must keep.
    fn remove_with(
        &self,
        kind: Kind,
        name: &str,
        realm: &str,
        delete_snapshot: bool,
    ) -> Result<()> {
        let key = Self::realm_key(kind, realm);
        let matches = |e: &SyncedScript| {
            e.reference.kind == kind && e.reference.name == name && e.realm == key
        };
        // Snapshot first, manifest second, both under the manifest's lock:
        // stopping between them leaves an entry with no snapshot, which every
        // reader treats as untrustworthy (§5), rather than a snapshot no entry
        // owns. A failed snapshot removal keeps the entry.
        self.update_manifest(|entries| {
            if let Some(entry) = entries.iter().find(|e| matches(e))
                && delete_snapshot
            {
                match std::fs::remove_file(self.config_path(&entry.reference, realm)) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e),
                }
            }
            entries.retain(|e| !matches(e));
            Ok(())
        })?
        .map_err(Into::into)
    }

    /// Last-synced raw config (the snapshot we forked from), if present.
    pub fn load_config(&self, r: &RemoteRef, realm: &str) -> Result<Option<Value>> {
        let path = self.config_path(r, realm);
        if !path.exists() {
            return Ok(None);
        }
        let bytes = std::fs::read(&path)?;
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    fn save_config(&self, r: &RemoteRef, realm: &str, raw: &Value) -> Result<()> {
        let path = self.config_path(r, realm);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, serde_json::to_vec_pretty(raw)?)?;
        Ok(())
    }

    /// Record a script as synced: store its raw config + manifest entry.
    fn record(&self, script: &RemoteScript, realm: &str) -> Result<()> {
        self.save_config(&script.reference, realm, &script.raw_config)?;
        self.upsert(SyncedScript::new(&script.reference, realm))
    }

    fn lookup(&self, kind: Kind, name: &str, realm: &str) -> Result<Option<SyncedScript>> {
        let key = Self::realm_key(kind, realm);
        Ok(self
            .load_manifest()?
            .into_iter()
            .find(|e| e.reference.kind == kind && e.reference.name == name && e.realm == key))
    }
}

fn workspace_file(tenant: &str, realm: &str, r: &RemoteRef) -> PathBuf {
    workspace_file_in(&ProjectConfig::workspace_tree(tenant), realm, r)
}

fn workspace_file_in(workspace_tree: &Path, realm: &str, r: &RemoteRef) -> PathBuf {
    workspace_tree.join(r.kind.workspace_subpath(r, realm))
}

/// Workspace path for a selected sync candidate, using the same identity
/// reconstruction as the sync engine's reads and writes.
pub(crate) fn candidate_workspace_path(workspace_tree: &Path, candidate: &Candidate) -> PathBuf {
    let realm = candidate.realm.as_deref().unwrap_or_default();
    workspace_file_in(workspace_tree, realm, &ref_of(candidate))
}

/// Read a local workspace file without collapsing permission / transient I/O
/// errors into "missing". Only a genuine `NotFound` means there is no local
/// copy.
fn read_local(path: &Path) -> Result<Option<Vec<u8>>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// The only remote operations push/reconcile need. Keeping this seam here
/// lets tests drive the production decision logic without teaching [`Kind`]
/// about fake variants or bypassing the syntax/write gate in production.
trait SyncIo {
    async fn list(&self, kind: Kind, tenant: &str, realm: &str) -> Result<Vec<RemoteRef>>;

    /// The wanted scripts of [`Self::list`], with their configs.
    async fn list_whole(
        &self,
        kind: Kind,
        tenant: &str,
        realm: &str,
        wanted: &Wanted<'_>,
    ) -> Result<Vec<RemoteScript>>;

    async fn fetch(&self, kind: Kind, tenant: &str, realm: &str, id: &str) -> Result<RemoteScript>;

    async fn write_checked(
        &self,
        kind: Kind,
        tenant: &str,
        realm: &str,
        script: &RemoteScript,
        confirmed_prod: bool,
        gate: SyntaxGate,
    ) -> Result<Gated>;
}

/// Resources shared by one engine call. These always travel together and are
/// injected as a unit in tests.
struct SyncContext<'a, I> {
    store: &'a SnapshotStore,
    workspace_tree: &'a Path,
    io: &'a I,
    tenant: &'a str,
}

struct LiveSyncIo;

impl SyncIo for LiveSyncIo {
    async fn list(&self, kind: Kind, tenant: &str, realm: &str) -> Result<Vec<RemoteRef>> {
        kind.list(tenant, realm).await
    }

    async fn list_whole(
        &self,
        kind: Kind,
        tenant: &str,
        realm: &str,
        wanted: &Wanted<'_>,
    ) -> Result<Vec<RemoteScript>> {
        kind.list_whole(tenant, realm, wanted).await
    }

    async fn fetch(&self, kind: Kind, tenant: &str, realm: &str, id: &str) -> Result<RemoteScript> {
        kind.fetch(tenant, realm, id).await
    }

    async fn write_checked(
        &self,
        kind: Kind,
        tenant: &str,
        realm: &str,
        script: &RemoteScript,
        confirmed_prod: bool,
        gate: SyntaxGate,
    ) -> Result<Gated> {
        write_checked(kind, tenant, realm, script, confirmed_prod, gate).await
    }
}

/// How many scripts one command reads from the tenant at once.
const FETCH_CONCURRENCY: usize = 8;

async fn confirm_write(
    io: &impl SyncIo,
    kind: Kind,
    tenant: &str,
    realm: &str,
    id: &str,
    submitted_source: &[u8],
) -> std::result::Result<RemoteScript, ConfirmationFailure> {
    let fetched = io
        .fetch(kind, tenant, realm, id)
        .await
        .map_err(|error| ConfirmationFailure::Failed(error.to_string()))?;
    let fetched_source = kind
        .decode_source(&fetched.raw_config)
        .map_err(|error| ConfirmationFailure::Failed(error.to_string()))?;
    if fetched_source != submitted_source {
        return Err(ConfirmationFailure::Mismatch);
    }
    Ok(fetched)
}

// ---------------------------------------------------------------------------
// Picker candidates
// ---------------------------------------------------------------------------

/// The local file's state relative to the last-synced snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalState {
    /// No local file (not pulled yet, or deleted). Shown as `-`.
    Missing,
    /// Local file matches the snapshot.
    Clean,
    /// Local file differs from the snapshot — un-synced changes on disk. `!`.
    Modified,
}

/// A script offered in the interactive pull/push picker.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub kind: Kind,
    pub realm: Option<String>,
    pub name: String,
    pub local: LocalState,
    /// Product-shipped default (AM `default:true`) — `push all` skips these.
    pub is_default: bool,
    /// AM script `context` (routes the workspace folder); `None` for IDM.
    /// Carried so callers can reconstruct the local file path.
    pub context: Option<String>,
    /// AM engine version — needed alongside `context` to resolve the
    /// decision-node folder (legacy vs next-gen). `None` for IDM.
    pub evaluator_version: Option<String>,
}

/// The local state of one (already-known) reference — snapshot vs the file on
/// disk. Cheap (no network).
fn local_state_for(
    store: &SnapshotStore,
    tenant: &str,
    r: &RemoteRef,
    realm: &str,
) -> Result<LocalState> {
    let Some(cfg) = store.load_config(r, realm)? else {
        return Ok(LocalState::Missing);
    };
    let snapshot = r.kind.decode_source(&cfg)?;
    let dest = workspace_file(tenant, realm, r);
    Ok(match read_local(&dest)? {
        Some(local) if local == snapshot => LocalState::Clean,
        Some(_) => LocalState::Modified,
        None => LocalState::Missing,
    })
}

/// Local state of a script by (kind, realm, name) — `Missing` if never synced.
/// Cheap (no network); used to decide whether a pull would clobber local edits.
pub fn local_state(tenant: &str, kind: Kind, realm: &str, name: &str) -> Result<LocalState> {
    let store = SnapshotStore::open(tenant);
    match store.lookup(kind, name, realm)? {
        Some(e) => local_state_for(&store, tenant, &e.reference, realm),
        None => Ok(LocalState::Missing),
    }
}

/// Candidates for `pull`: every remote script across all namespaces, tagged
/// with its local state. Lists the tenant (a few HTTP calls) + a local file
/// check per synced script; no per-script body fetch.
pub async fn pull_candidates(tenant: &str) -> Result<Vec<Candidate>> {
    use std::collections::HashMap;
    let store = SnapshotStore::open(tenant);
    let manifest = store.load_manifest()?;
    let by_key: HashMap<(Kind, Option<String>, String), &SyncedScript> = manifest
        .iter()
        .map(|e| {
            (
                (e.reference.kind, e.realm.clone(), e.reference.name.clone()),
                e,
            )
        })
        .collect();
    let mut out = Vec::new();
    for (ns, refs) in super::list_namespaces(tenant, super::Namespace::all()).await? {
        for r in refs {
            let key = (ns.kind, ns.realm.clone(), r.name.clone());
            let local = match by_key.get(&key) {
                Some(e) => local_state_for(&store, tenant, &e.reference, ns.realm_arg())?,
                None => LocalState::Missing,
            };
            out.push(Candidate {
                kind: ns.kind,
                realm: ns.realm.clone(),
                is_default: r.is_default,
                context: r.context,
                evaluator_version: r.evaluator_version,
                name: r.name,
                local,
            });
        }
    }
    Ok(out)
}

/// Candidates for `push`: every synced script, tagged with its local state.
/// Purely local — no network.
pub fn push_candidates(tenant: &str) -> Result<Vec<Candidate>> {
    let store = SnapshotStore::open(tenant);
    let mut out = Vec::new();
    for e in store.load_manifest()? {
        let realm = e.realm.as_deref().unwrap_or_default();
        let local = local_state_for(&store, tenant, &e.reference, realm)?;
        out.push(Candidate {
            kind: e.reference.kind,
            realm: e.realm,
            is_default: e.reference.is_default,
            context: e.reference.context,
            evaluator_version: e.reference.evaluator_version,
            name: e.reference.name,
            local,
        });
    }
    Ok(out)
}

/// Candidates a batch push must inspect. A forced batch includes every tracked
/// entry because local-vs-snapshot cleanliness cannot prove the live tenant is
/// equal to either one.
pub fn push_batch_candidates(candidates: Vec<Candidate>, force: bool) -> Vec<Candidate> {
    candidates
        .into_iter()
        .filter(|candidate| force || candidate.local == LocalState::Modified)
        .collect()
}

/// The [`RemoteRef`] a candidate addresses locally. `id` is empty because
/// nothing local keys on it — the workspace path and the snapshot path are
/// both derived from kind/name/context.
fn ref_of(c: &Candidate) -> RemoteRef {
    RemoteRef {
        kind: c.kind,
        id: String::new(),
        name: c.name.clone(),
        context: c.context.clone(),
        is_default: c.is_default,
        evaluator_version: c.evaluator_version.clone(),
    }
}

/// A candidate's source for preview: the local workspace file if present
/// (what a push would send), else the last-synced snapshot, else `None`
/// (never pulled — nothing local to show). Cheap; no network.
pub fn preview_source(tenant: &str, c: &Candidate) -> Option<String> {
    let realm = c.realm.as_deref().unwrap_or_default();
    let r = ref_of(c);
    if let Ok(Some(bytes)) = read_local(&workspace_file(tenant, realm, &r)) {
        return Some(lossy(&bytes));
    }
    let store = SnapshotStore::open(tenant);
    if let Ok(Some(cfg)) = store.load_config(&r, realm)
        && let Ok(bytes) = c.kind.decode_source(&cfg)
    {
        return Some(lossy(&bytes));
    }
    None
}

// ---------------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------------

/// Read and classify every selected script before any workspace mutation, with
/// one listing per target.
pub async fn prepare_pull(tenant: &str, targets: Vec<PullTarget>) -> Result<PullPlan> {
    let store = SnapshotStore::open(tenant);
    let workspace_tree = ProjectConfig::workspace_tree(tenant);
    prepare_pull_with(&store, &workspace_tree, &LiveSyncIo, tenant, targets).await
}

async fn prepare_pull_with(
    store: &SnapshotStore,
    workspace_tree: &Path,
    io: &impl SyncIo,
    tenant: &str,
    targets: Vec<PullTarget>,
) -> Result<PullPlan> {
    let snapshots = store.snapshots();
    let tracked: HashMap<_, _> = store
        .load_manifest()?
        .into_iter()
        .map(|entry| {
            let r = entry.reference;
            ((r.kind, r.name, entry.realm), r.id)
        })
        .collect();
    let mut entries = Vec::new();
    for target in targets {
        let scripts = io
            .list_whole(target.kind, tenant, &target.realm, &|r| {
                target.selector.matches(r)
            })
            .await?;
        if let Selector::Name(name) = &target.selector
            && scripts.is_empty()
        {
            return Err(Error::Config(format!(
                "no {} script named {name:?}",
                target.kind.as_str()
            )));
        }
        for script in scripts {
            entries.push(prepare_entry(
                store,
                &snapshots,
                &tracked,
                workspace_tree,
                &target.realm,
                script,
            )?);
        }
    }
    Ok(PullPlan {
        store: SnapshotStore {
            dir: store.dir.clone(),
        },
        workspace_tree: workspace_tree.to_path_buf(),
        entries,
    })
}

/// Classify one listed script against the local copy.
///
/// `snapshots` were read **before** the listing. A push from another terminal
/// while the listing is on its way makes it the older version; that push moves
/// the snapshot, so the local copy it leaves matches no snapshot read earlier
/// and counts as protected, and the installer's recheck refuses as well.
fn prepare_entry(
    store: &SnapshotStore,
    snapshots: &HashMap<PathBuf, Vec<u8>>,
    tracked: &HashMap<(Kind, String, Option<String>), String>,
    workspace_tree: &Path,
    realm: &str,
    script: RemoteScript,
) -> Result<PreparedPull> {
    let reference = &script.reference;
    let kind = reference.kind;
    let local = read_local(&workspace_file_in(workspace_tree, realm, reference))?;
    let snapshot = snapshots
        .get(&store.config_path(reference, realm))
        .and_then(|bytes| snapshot_source(kind, bytes));
    let remote_source = kind.decode_source(&script.raw_config)?;
    let protected = local
        .as_ref()
        .is_some_and(|local| local != &remote_source && snapshot.as_ref() != Some(local));
    let key = (
        kind,
        reference.name.clone(),
        SnapshotStore::realm_key(kind, realm),
    );
    Ok(PreparedPull {
        tracked_id: tracked.get(&key).cloned(),
        realm: realm.to_string(),
        script,
        remote_source,
        local,
        snapshot,
        protected,
    })
}

/// Pull scripts of `kind` matching `selector` into the workspace, updating the
/// snapshot store. Backs up every differing local source unless `skip_backup`.
/// `realm` selects the AM realm (ignored for IDM).
pub async fn pull(
    tenant: &str,
    realm: &str,
    kind: Kind,
    selector: &Selector,
    skip_backup: bool,
) -> Result<Vec<PullOutcome>> {
    let store = SnapshotStore::open(tenant);
    let workspace_tree = ProjectConfig::workspace_tree(tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant,
    };
    pull_with(&context, realm, kind, selector, skip_backup).await
}

async fn pull_with(
    context: &SyncContext<'_, impl SyncIo>,
    realm: &str,
    kind: Kind,
    selector: &Selector,
    skip_backup: bool,
) -> Result<Vec<PullOutcome>> {
    let refs: Vec<RemoteRef> = context
        .io
        .list(kind, context.tenant, realm)
        .await?
        .into_iter()
        .filter(|r| selector.matches(r))
        .collect();

    if let Selector::Name(n) = selector
        && refs.is_empty()
    {
        return Err(Error::Config(format!(
            "no {} script named {n:?}",
            kind.as_str()
        )));
    }

    let mut outcomes = Vec::new();
    for r in &refs {
        let script = context.io.fetch(kind, context.tenant, realm, &r.id).await?;
        let remote_src = kind.decode_source(&script.raw_config)?;
        let status = install_remote(
            context.store,
            context.workspace_tree,
            realm,
            &script,
            &remote_src,
            LocalExpectation::Any,
            skip_backup,
        )?;

        outcomes.push(PullOutcome {
            name: script.reference.name.clone(),
            kind,
            realm: kind.realm_scoped().then(|| realm.to_string()),
            status,
        });
    }
    Ok(outcomes)
}

/// What [`create`] found when it went to make the script.
#[must_use = "a discarded create outcome reports a refusal as a successful create"]
#[derive(Debug, Clone)]
pub enum CreateOutcome {
    Created(RemoteScript),
    /// The tenant already had a script by that name. Carries its reference so
    /// the caller can [`adopt`] it rather than only report the refusal.
    NameTaken(RemoteRef),
    /// The gate refused the write; nothing was created.
    Refused(Refusal),
}

/// The outcome of a create that will not take an existing name — what
/// `aic script new` and `aic script copy` want. A taken name is an `Err`
/// there, so only two cases are left.
#[must_use = "a discarded create outcome reports a refusal as a successful create"]
#[derive(Debug)]
pub enum Creation {
    Created(RemoteScript),
    /// The gate refused the write; nothing was created.
    Refused(Refusal),
}

/// What to tell someone whose chosen name is already on the tenant. Not "use
/// `aic script push`": push needs a snapshot, so on an untracked name it fails
/// with `not synced yet` and leaves the caller exactly where they started.
///
/// The remedy names the **full ref**, not the bare name: a bare name resolves
/// its namespace from the current directory, so `aic script pull foo` run from
/// anywhere but a workspace subdir fails with `ambiguous "foo"` — advice that
/// works only where the caller already was.
pub fn name_taken_message(kind: Kind, realm: &str, name: &str) -> String {
    let reference = super::full_name(kind, kind.realm_scoped().then_some(realm), name);
    format!(
        "{name} already exists on the tenant — `aic script pull {reference}` to bring it under sync first"
    )
}

/// Create a standalone script, then pull the server's canonical representation
/// into the workspace and snapshot store. Returns [`CreateOutcome::NameTaken`]
/// rather than writing over a script that is already there.
pub async fn create(
    tenant: &str,
    realm: &str,
    script: &RemoteScript,
    confirmed_prod: bool,
    gate: SyntaxGate,
) -> Result<CreateOutcome> {
    let kind = script.reference.kind;
    let listed = kind.list(tenant, realm).await?;
    if let Some(existing) = listed
        .iter()
        .find(|existing| existing.name == script.reference.name)
    {
        return Ok(CreateOutcome::NameTaken(existing.clone()));
    }
    // A create is a `PUT` to the id, and a `PUT` to an id the tenant already
    // has replaces that script. A generated id never collides; a chosen one
    // (`create --id`) can, and the script it names is a *different* one, so
    // this is a refusal, never an adoption.
    if let Some(existing) = listed
        .iter()
        .find(|existing| existing.id == script.reference.id)
    {
        return Err(Error::Config(format!(
            "id {} is already {} on the tenant; a create with it would replace that script",
            existing.id, existing.name
        )));
    }
    match write_checked(kind, tenant, realm, script, confirmed_prod, gate).await? {
        Gated::Written => {}
        Gated::Refused(refusal) => return Ok(CreateOutcome::Refused(refusal)),
    }
    // Pull it straight back so the workspace file, generated extras, and the
    // snapshot are exactly what a plain `pull` would have produced — the server
    // normalises fields we sent (AM rewrites `context`), so its copy is the
    // canonical one.
    pull(
        tenant,
        realm,
        kind,
        &Selector::Name(script.reference.name.clone()),
        false,
    )
    .await?;
    // Every kind honours the id we wrote to (AM: the URL uuid; IDM: the
    // name-derived config id — both verified), so re-read it directly rather
    // than listing the namespace again to rediscover it.
    Ok(CreateOutcome::Created(
        kind.fetch(tenant, realm, &script.reference.id).await?,
    ))
}

/// [`create`], refusing a name the tenant already has. What `aic script new` and
/// `aic script copy` want — both are asking for a script that does not exist.
/// A refusal is returned, **not** flattened into an `Error`: the wording of a
/// refusal — what the tenant said, that nothing was written, and the
/// `--force=syntax-check` remedy — belongs to the surface and is worded once
/// there. Converting it here is what left `create` and `copy` reporting a bare
/// `Error::Config` while every other verb explained itself.
pub async fn create_new(
    tenant: &str,
    realm: &str,
    script: &RemoteScript,
    confirmed_prod: bool,
    gate: SyntaxGate,
) -> Result<Creation> {
    match create(tenant, realm, script, confirmed_prod, gate).await? {
        CreateOutcome::Created(created) => Ok(Creation::Created(created)),
        CreateOutcome::Refused(refusal) => Ok(Creation::Refused(refusal)),
        CreateOutcome::NameTaken(existing) => Err(Error::Config(name_taken_message(
            existing.kind,
            realm,
            &existing.name,
        ))),
    }
}

/// Bring a script that is already on the tenant under sync **without writing to
/// the tenant and without touching the local file**: fetch it and snapshot it
/// as the baseline.
///
/// This is what an untracked name needs. `create` refuses it (rightly — it will
/// not silently overwrite), and `push` refuses it too (no snapshot), so a caller
/// that only has those two verbs is stuck repeating one refusal forever. After
/// adopting, the local file is an ordinary local edit against a known baseline
/// and the next push takes the conflict-aware path like any other script.
///
/// The tenant's own source is backed up when it differs from what is on disk,
/// because adopting makes the next push overwrite it.
/// Snapshot **this** copy, which must be the one the caller inspected. Taking a
/// fresh fetch here instead would reopen the window it just closed: the copy
/// that was compared and the copy that becomes the baseline have to be the same
/// bytes, or a write landing between them is adopted unseen and the next push
/// overwrites it without a conflict.
pub fn adopt(tenant: &str, realm: &str, remote: &RemoteScript) -> Result<PathBuf> {
    let store = SnapshotStore::open(tenant);
    let r = &remote.reference;
    let backup = back_up(&store, r, realm, &r.kind.decode_source(&remote.raw_config)?)?;
    store.record(remote, realm)?;
    Ok(backup)
}

/// The tenant's copy, and whether it already matches what is on disk.
///
/// The two cases are not the same decision. Matching content raises no ownership
/// question — adopting writes nothing to the tenant, the push that follows is
/// `Unchanged`, and an overwrite needs a later local edit like any tracked
/// script. **Differing** content means the local file never forked from that
/// snapshot, so the ordinary conflict check cannot help: manufacture a snapshot
/// from the remote and the next push has drift-free permission to overwrite work
/// this workspace has never seen. That one needs the operator.
pub async fn fetch_for_adoption(
    tenant: &str,
    realm: &str,
    r: &RemoteRef,
) -> Result<(RemoteScript, bool)> {
    let remote = r.kind.fetch(tenant, realm, &r.id).await?;
    let remote_src = r.kind.decode_source(&remote.raw_config)?;
    let matches =
        read_local(&workspace_file(tenant, realm, r))?.as_deref() == Some(remote_src.as_slice());
    Ok((remote, matches))
}

/// Rewrite only the identity fields required to copy a raw config verbatim.
///
/// `_id` **must** be rewritten, not just `name`: AM rejects a body whose `_id`
/// disagrees with the URL id (`400 "Script resource id and script JSON body id
/// do not match"`). Every other field rides along untouched, which is the point
/// of `copy` — `context`, `evaluatorVersion`, a schedule's cron and `globals`,
/// and any field this tool doesn't model all survive. Server-owned fields
/// (`_rev`, `createdBy`, `creationDate`, `lastModified*`) are left in place
/// because AIC ignores them on a write and stamps its own (verified 2026-07-30).
///
/// The one exception is `default`: a copy of a product-shipped script is not
/// itself a product default, so we send `false`. AM ignores the field on write
/// and computes it itself (verified 2026-07-31 — a client-sent `true` reads back
/// as `false` on both create routes and on update), so this is belt-and-braces
/// against a future AM that honours it: a script AM considered default would be
/// undeletable (403).
pub fn copy_body(raw: &Value, id: &str, name: &str) -> Result<Value> {
    let mut copied = raw.clone();
    let object = copied
        .as_object_mut()
        .ok_or_else(|| Error::Config("script config is not an object".into()))?;
    object.insert("_id".into(), Value::String(id.into()));
    object.insert("name".into(), Value::String(name.into()));
    if object.contains_key("default") {
        object.insert("default".into(), Value::Bool(false));
    }
    Ok(copied)
}

/// Copy a fetched script to a new identity, retaining every other raw field.
pub async fn copy(
    tenant: &str,
    realm: &str,
    source: &RemoteScript,
    destination_name: &str,
    confirmed_prod: bool,
    gate: SyntaxGate,
) -> Result<Creation> {
    let kind = source.reference.kind;
    let raw_config = copy_body(
        &source.raw_config,
        &kind.id_for_new(destination_name),
        destination_name,
    )?;
    let script = RemoteScript {
        reference: RemoteRef {
            kind,
            id: raw_config
                .get("_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            name: destination_name.to_string(),
            context: source.reference.context.clone(),
            is_default: false,
            evaluator_version: source.reference.evaluator_version.clone(),
        },
        raw_config,
    };
    create_new(tenant, realm, &script, confirmed_prod, gate).await
}

/// Why a rename will not start from the bytes it found. Renaming writes the
/// tenant's own config back under a new name, so it must be the copy the
/// workspace forked from — otherwise the write either discards a remote edit
/// the operator has never seen or leaves a local edit stranded under a name
/// that no longer exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenameBlock {
    LocalMissing,
    LocallyModified,
    SnapshotMissing,
    RemotelyModified,
}

impl RenameBlock {
    pub fn message(self, reference: &str) -> String {
        match self {
            RenameBlock::LocalMissing => {
                format!("{reference} has no local file; `aic script pull {reference}` first")
            }
            RenameBlock::LocallyModified => format!(
                "{reference} has local edits; `aic script push {reference}` (or revert them) first"
            ),
            RenameBlock::SnapshotMissing => {
                format!("{reference} has no sync baseline; `aic script pull {reference}` first")
            }
            RenameBlock::RemotelyModified => format!(
                "{reference} changed on the tenant since the last sync; \
                 `aic script pull {reference}` first"
            ),
        }
    }
}

/// A rename starts only when local, snapshot and tenant all hold the same
/// source. The local file is judged before the snapshot so the remedy named is
/// the one the operator can act on first.
pub fn rename_ok(
    local: Option<&[u8]>,
    snapshot: Option<&[u8]>,
    remote: &[u8],
) -> std::result::Result<(), RenameBlock> {
    match (local, snapshot) {
        (None, _) => Err(RenameBlock::LocalMissing),
        (Some(_), None) => Err(RenameBlock::SnapshotMissing),
        (Some(local), Some(snapshot)) if local != snapshot => Err(RenameBlock::LocallyModified),
        (Some(_), Some(snapshot)) if snapshot != remote => Err(RenameBlock::RemotelyModified),
        _ => Ok(()),
    }
}

/// Whether the tenant already holds the tracked script under the new name and
/// nothing under the old one — a rename whose tenant write landed.
fn rename_resumes(listed: &[RemoteRef], old_name: &str, new_name: &str, id: &str) -> bool {
    !listed.iter().any(|r| r.name == old_name)
        && listed.iter().any(|r| r.name == new_name && r.id == id)
}

/// Whether a rename the tenant already took may finish its local move, given
/// what the old and new workspace paths hold now and the confirmed remote
/// source. An earlier attempt may have stopped anywhere in its install, so
/// either path may already hold the remote bytes — that is its own work, and
/// is accepted. Anything else at either path is an edit the move would lose
/// (the old file is deleted last), so it refuses.
///
/// The old snapshot is not consulted: the tenant has been confirmed to hold
/// the new name, and the earlier attempt may already have removed it.
fn rename_resume_ok(
    old_local: Option<&[u8]>,
    new_local: Option<&[u8]>,
    remote: &[u8],
) -> std::result::Result<(), &'static str> {
    if old_local.is_some_and(|bytes| bytes != remote) {
        return Err("the old file differs from the renamed script on the tenant");
    }
    if new_local.is_some_and(|bytes| bytes != remote) {
        return Err("the new file differs from the renamed script on the tenant");
    }
    Ok(())
}

/// The bytes of a regular file at `path`, `None` when nothing is there. A
/// symlink or other non-file is refused: a resumed rename deletes the old
/// file, and only two distinct files make that safe.
fn regular_file(path: &Path) -> Result<Option<Vec<u8>>> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_file() => Ok(Some(std::fs::read(path)?)),
        Ok(_) => Err(Error::Config(format!(
            "{} is not a regular file; a rename does not replace it. Move it aside and retry",
            path.display()
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// The local checks a resumed rename makes before touching anything: the new
/// paths are distinct files from the old ones, and neither workspace file
/// holds anything but the renamed bytes. Returns what the new workspace path
/// holds, which the install then requires it still to hold.
fn resume_preflight(
    store: &SnapshotStore,
    tree: &Path,
    realm: &str,
    (old_ref, new_ref): (&RemoteRef, &RemoteRef),
    remote_src: &[u8],
) -> Result<Option<Vec<u8>>> {
    let old_file = workspace_file_in(tree, realm, old_ref);
    let new_file = workspace_file_in(tree, realm, new_ref);
    resume_paths_independent(
        [&old_file, &store.config_path(old_ref, realm)],
        [&new_file, &store.config_path(new_ref, realm)],
    )?;
    let old_local = regular_file(&old_file)?;
    let new_local = regular_file(&new_file)?;
    rename_resume_ok(old_local.as_deref(), new_local.as_deref(), remote_src)
        .map_err(|why| Error::Config(why.to_string()))?;
    Ok(new_local)
}

/// Install the new name from the confirmed read, forget the old one, then
/// remove the old file if it still holds the renamed bytes — in that order,
/// so a failure part-way leaves a state the same `rename` resumes from.
/// Returns what became of the old file.
#[allow(clippy::too_many_arguments)]
fn finish_rename_locally(
    store: &SnapshotStore,
    tree: &Path,
    realm: &str,
    old_ref: &RemoteRef,
    confirmed: &RemoteScript,
    remote_src: &[u8],
    new_expected: Option<&[u8]>,
    unfinished: impl Fn(Error) -> Error,
) -> Result<OldFile> {
    install_remote(
        store,
        tree,
        realm,
        confirmed,
        remote_src,
        LocalExpectation::Exact(new_expected),
        false,
    )
    .map_err(&unfinished)?;
    // Identity again, now that the new files exist: two names that were both
    // absent at the preflight can resolve to one entry once created — a
    // case-only rename on a case-insensitive filesystem, or a
    // normalisation-insensitive one. Deleting through the old name would
    // then delete what was just installed.
    let new_ref = &confirmed.reference;
    let old_file = workspace_file_in(tree, realm, old_ref);
    let file_aliased = same_file(&old_file, &workspace_file_in(tree, realm, new_ref))?;
    let snapshot_aliased = same_file(
        &store.config_path(old_ref, realm),
        &store.config_path(new_ref, realm),
    )?;
    store
        .remove_with(old_ref.kind, &old_ref.name, realm, !snapshot_aliased)
        .map_err(&unfinished)?;
    // Re-read the old file now: an edit made while the write was in flight is
    // kept rather than deleted with the name.
    if file_aliased {
        return Ok(OldFile::Aliased);
    }
    match read_local(&old_file)? {
        None => Ok(OldFile::Absent),
        Some(bytes) if bytes != remote_src => Ok(OldFile::Edited),
        Some(_) => Ok(match std::fs::remove_file(&old_file) {
            Ok(()) => OldFile::Removed,
            Err(error) => OldFile::RemoveFailed(error.to_string()),
        }),
    }
}

/// What became of the old workspace file at the end of a rename.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OldFile {
    Removed,
    /// There was none to remove.
    Absent,
    /// Its bytes changed after the preflight; kept so nothing typed is lost.
    Edited,
    /// It is the same file as the new one (a case-only rename on a
    /// case-insensitive filesystem); deleting it would delete the new source.
    Aliased,
    RemoveFailed(String),
}

/// Whether `a` and `b` are one file — a hard link, or two spellings a
/// case-insensitive filesystem resolves to the same entry. Symlinks are not
/// followed (callers refuse them separately). Absent paths are not the same
/// file as anything.
fn same_file(a: &Path, b: &Path) -> Result<bool> {
    let meta = |path: &Path| match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Error::from(error)),
    };
    let (Some(first), Some(second)) = (meta(a)?, meta(b)?) else {
        return Ok(false);
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(first.dev() == second.dev() && first.ino() == second.ino())
    }
    #[cfg(not(unix))]
    {
        let _ = (first, second);
        Ok(std::fs::canonicalize(a)? == std::fs::canonicalize(b)?)
    }
}

/// A resumed rename skips [`destination_free`], so it establishes the one
/// thing that check guaranteed: the new paths are distinct files from the old
/// ones, because the move ends by deleting the old ones. A case-only rename on
/// a case-insensitive filesystem, a hard link or a symlinked snapshot would
/// otherwise have it delete the source and snapshot it just installed.
fn resume_paths_independent(old: [&Path; 2], new: [&Path; 2]) -> Result<()> {
    for (old, new) in old.into_iter().zip(new) {
        if std::fs::symlink_metadata(new).is_ok_and(|meta| !meta.file_type().is_file()) {
            return Err(Error::Config(format!(
                "{} is not a regular file; a rename does not replace it. Move it aside and retry",
                new.display()
            )));
        }
        if same_file(old, new)? {
            return Err(Error::Config(format!(
                "{} and {} are the same file — a case-only rename on a case-insensitive \
                 filesystem, or a link — so finishing the move would delete it; rename \
                 through an intermediate name instead",
                old.display(),
                new.display()
            )));
        }
    }
    Ok(())
}

/// Refuse a rename whose destination already has anything at it.
///
/// `symlink_metadata`, not `exists`: a dangling or aliasing symlink counts. A
/// destination that resolves to the source file — a symlink to it, or a
/// case-only rename on a case-insensitive filesystem — is caught by the same
/// check, which matters because the rename later deletes the old file: two
/// paths holding the same bytes is not evidence that they are two files.
fn destination_free(paths: &[PathBuf]) -> Result<()> {
    for path in paths {
        match std::fs::symlink_metadata(path) {
            Ok(_) => {
                return Err(Error::Config(format!(
                    "{} already exists; a rename does not overwrite it. Move it aside \
                     and retry",
                    path.display()
                )));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// What a rename did.
#[must_use = "a discarded rename outcome reports a refusal as a success"]
#[derive(Debug)]
pub enum Renamed {
    Done {
        script: RemoteScript,
        /// The old workspace file, and what became of it.
        old_file: PathBuf,
        old_file_outcome: OldFile,
    },
    /// The gate refused the write; nothing changed on the tenant.
    Refused(Refusal),
}

/// Rename an AM script in place: same id, new `name`.
///
/// A `PUT` of the script's own config with `name` changed is a rename — AM
/// keeps the id and the old name stops resolving (measured 2026-10-31). Every
/// other field rides along, so this is the one way to rename without minting a
/// new id, which a repository that names scripts by id (a journey's
/// `script` field, an OAuth2 provider's `*Script` setting) needs.
///
/// Callers that load a library **by name** (`require('Old')`) are not found or
/// rewritten; the CLI warns about that for `LIBRARY` scripts.
pub async fn rename(
    tenant: &str,
    realm: &str,
    old_name: &str,
    new_name: &str,
    confirmed_prod: bool,
    gate: SyntaxGate,
) -> Result<Renamed> {
    let kind = Kind::Am;
    let reference = super::full_name(kind, Some(realm), old_name);
    if old_name == new_name {
        return Err(Error::Config(format!("{reference} already has that name")));
    }
    let store = SnapshotStore::open(tenant);
    let not_tracked = || {
        Error::Config(format!(
            "{reference} is not tracked; `aic script pull {reference}` first"
        ))
    };
    let tracked_old = store.lookup(kind, old_name, realm)?;
    let tracked_new = store.lookup(kind, new_name, realm)?;
    // An earlier attempt that stopped after recording the new name and
    // forgetting the old one leaves only the new name tracked; its id is the
    // one to resume with.
    let tracked = tracked_old
        .clone()
        .or_else(|| tracked_new.clone())
        .ok_or_else(not_tracked)?;
    let listed = kind.list(tenant, realm).await?;
    // A rename the tenant took and the workspace did not — the install after
    // the write failed — shows as the tracked id under the new name. The
    // same command finishes it, without writing again.
    let resuming = rename_resumes(&listed, old_name, new_name, &tracked.reference.id);
    if tracked_old.is_none() && !resuming {
        return Err(not_tracked());
    }
    if let Some(new) = &tracked_new
        && (!resuming || new.reference.id != tracked.reference.id)
    {
        return Err(Error::Config(format!(
            "{} is already tracked, as id {}; a rename does not replace it",
            super::full_name(kind, Some(realm), new_name),
            new.reference.id
        )));
    }
    let current = listed
        .iter()
        .find(|r| {
            if resuming {
                r.name == new_name
            } else {
                r.name == old_name
            }
        })
        .ok_or_else(|| Error::Config(format!("{reference} is not on the tenant")))?;
    if current.id != tracked.reference.id {
        return Err(Error::Config(format!(
            "{reference} on the tenant is id {}, but the workspace tracks id {}; \
             `aic script pull {reference}` first",
            current.id, tracked.reference.id
        )));
    }
    if current.is_default {
        return Err(Error::Config(format!(
            "{reference} is a product default script; AM's own configuration refers to it"
        )));
    }
    if !resuming && listed.iter().any(|r| r.name == new_name) {
        return Err(Error::Config(name_taken_message(kind, realm, new_name)));
    }
    let new_ref = RemoteRef {
        name: new_name.to_string(),
        ..tracked.reference.clone()
    };
    let old_ref = RemoteRef {
        name: old_name.to_string(),
        ..tracked.reference.clone()
    };
    let new_file = workspace_file(tenant, realm, &new_ref);
    let destinations = [new_file.clone(), store.config_path(&new_ref, realm)];
    if !resuming {
        destination_free(&destinations)?;
    }
    let remote = kind.fetch(tenant, realm, &current.id).await?;
    let remote_src = kind.decode_source(&remote.raw_config)?;
    let old_file = workspace_file(tenant, realm, &old_ref);
    // What the new path is allowed to hold when the install runs: nothing on
    // a first attempt, the remote bytes when an earlier one already wrote it.
    let tree = ProjectConfig::workspace_tree(tenant);
    let new_expected = if resuming {
        resume_preflight(&store, &tree, realm, (&old_ref, &new_ref), &remote_src).map_err(
            |why| {
                Error::Config(format!(
                    "{reference} was already renamed on the tenant, but {why}; nothing was \
                     moved. Keep what you need, then make the file match the tenant or \
                     remove it, and run the same `aic script rename` again"
                ))
            },
        )?
    } else {
        let local = read_local(&old_file)?;
        let snapshot = store.pull_snapshot_source(&tracked.reference, realm)?;
        rename_ok(local.as_deref(), snapshot.as_deref(), &remote_src)
            .map_err(|block| Error::Config(block.message(&reference)))?;
        None
    };

    if !resuming {
        let body = copy_body(&remote.raw_config, &current.id, new_name)?;
        let renamed = RemoteScript {
            reference: RemoteRef {
                name: new_name.to_string(),
                ..remote.reference.clone()
            },
            raw_config: body,
        };
        match write_checked(kind, tenant, realm, &renamed, confirmed_prod, gate).await? {
            Gated::Written => {}
            Gated::Refused(refusal) => return Ok(Renamed::Refused(refusal)),
        }
    }
    // Confirm from a read, never from the body sent (§5).
    let confirmed = kind.fetch(tenant, realm, &current.id).await?;
    if confirmed.reference.name != new_name
        || kind.decode_source(&confirmed.raw_config)? != remote_src
    {
        return Err(Error::Config(format!(
            "the write to {reference} returned success, but the tenant now holds name {:?} \
             with {} source; the workspace was left as it was",
            confirmed.reference.name,
            if kind.decode_source(&confirmed.raw_config)? == remote_src {
                "the same"
            } else {
                "different"
            }
        )));
    }
    // Install the new name from the confirmed read, then forget the old one:
    // in that order, a failure in between leaves the old name tracked and its
    // file in place rather than neither name tracked. The destination is
    // checked again because the write took time; `Exact(None)` makes the
    // install itself refuse anything that appeared there since.
    let unfinished = |error: Error| {
        Error::Config(format!(
            "the tenant renamed {reference} to {new_name}, but the workspace was not moved \
             ({error}); the old name is still tracked. Fix that, then run the same \
             `aic script rename` again: it finishes the move without writing to the tenant"
        ))
    };
    if !resuming {
        destination_free(&destinations).map_err(unfinished)?;
    }
    let old_file_outcome = finish_rename_locally(
        &store,
        &tree,
        realm,
        &old_ref,
        &confirmed,
        &remote_src,
        new_expected.as_deref(),
        unfinished,
    )?;
    Ok(Renamed::Done {
        script: confirmed,
        old_file,
        old_file_outcome,
    })
}

/// Delete a remote standalone script and remove only its local sync metadata.
pub async fn delete(
    tenant: &str,
    realm: &str,
    kind: Kind,
    reference: &RemoteRef,
    confirmed_prod: bool,
) -> Result<()> {
    kind.delete(tenant, realm, &reference.id, confirmed_prod)
        .await?;
    forget(tenant, realm, kind, &reference.name)
}

/// Replace the tracked source with a fetched remote copy. Any existing,
/// differing source is backed up first unless backup bypass was requested.
/// The snapshot advances only after the protected workspace operation.
#[derive(Debug, Clone, Copy)]
enum LocalExpectation<'a> {
    Any,
    Exact(Option<&'a [u8]>),
}

fn install_remote(
    store: &SnapshotStore,
    workspace_tree: &Path,
    realm: &str,
    script: &RemoteScript,
    remote_source: &[u8],
    expected_local: LocalExpectation<'_>,
    skip_backup: bool,
) -> Result<PullStatus> {
    let dest = workspace_file_in(workspace_tree, realm, &script.reference);
    let local = read_local(&dest)?;
    if let LocalExpectation::Exact(expected) = expected_local
        && local.as_deref() != expected
    {
        return Err(Error::Config(
            "local source changed after pull preflight; this entry was not installed".into(),
        ));
    }
    let differs = local.as_deref() != Some(remote_source);
    let status = match &local {
        Some(bytes) if differs && !skip_backup => {
            PullStatus::LocalBackedUp(back_up(store, &script.reference, realm, bytes)?)
        }
        None => PullStatus::Created,
        Some(_) if !differs => PullStatus::Unchanged,
        Some(_) => PullStatus::Updated,
    };

    // Supporting files are managed output, not user source. Every pull repairs
    // them even when the source itself is already current. They go between the
    // backup and the source, so a failure there replaces nothing, and the source
    // is read again because writing them left time for an edit.
    write_workspace_supporting_files_in(workspace_tree, realm, script)?;
    if differs {
        if read_local(&dest)? != local {
            return Err(Error::Config(
                "local source changed during the pull; this entry was not installed".into(),
            ));
        }
        write_workspace_source_in(workspace_tree, realm, script, remote_source)?;
    }
    if let Err(error) = store.record(script, realm) {
        if !differs {
            return Err(error);
        }
        let kept = match &status {
            PullStatus::LocalBackedUp(backup) => {
                format!(" (previous file kept at {})", backup.display())
            }
            _ => String::new(),
        };
        return Err(Error::Config(format!(
            "{} was replaced{kept}, but the pull was not recorded: {error}",
            dest.display()
        )));
    }
    Ok(status)
}

fn write_workspace_source_in(
    workspace_tree: &Path,
    realm: &str,
    script: &RemoteScript,
    source: &[u8],
) -> Result<()> {
    let r = &script.reference;
    let dest = workspace_file_in(workspace_tree, realm, r);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&dest, source)?;
    Ok(())
}

fn write_workspace_supporting_files_in(
    workspace_tree: &Path,
    realm: &str,
    script: &RemoteScript,
) -> Result<()> {
    let r = &script.reference;
    for (rel, contents) in r.kind.extra_files(r, realm) {
        let p = workspace_tree.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Writing through a link would replace whatever it points to, which
        // may be a script with unsynced edits.
        if std::fs::symlink_metadata(&p).is_ok_and(|found| found.is_symlink()) {
            if std::fs::read(&p).is_ok_and(|found| found == contents.as_bytes()) {
                continue;
            }
            return Err(Error::Config(format!(
                "{} is a link, and this pull would write through it; replace it with a file",
                p.display()
            )));
        }
        std::fs::write(p, contents)?;
    }
    Ok(())
}

fn back_up(store: &SnapshotStore, r: &RemoteRef, realm: &str, local: &[u8]) -> Result<PathBuf> {
    crate::backup::create_in(
        &store.backups_dir(),
        r.kind.as_str(),
        if r.kind.realm_scoped() {
            realm
        } else {
            "global"
        },
        &r.name,
        "cjs",
        local,
    )
}

#[cfg(test)]
fn back_up_at(
    store: &SnapshotStore,
    r: &RemoteRef,
    realm: &str,
    local: &[u8],
    stamp: &str,
) -> Result<PathBuf> {
    crate::backup::create_at(
        &store.backups_dir(),
        r.kind.as_str(),
        if r.kind.realm_scoped() {
            realm
        } else {
            "global"
        },
        &r.name,
        "cjs",
        local,
        stamp,
    )
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

/// Coordinates for one script write or reconciliation.
#[derive(Debug, Clone, Copy)]
pub struct PushContext<'a> {
    tenant: &'a str,
    realm: &'a str,
    kind: Kind,
    name: &'a str,
}

impl<'a> PushContext<'a> {
    /// Build coordinates for one script operation.
    pub fn new(tenant: &'a str, realm: &'a str, kind: Kind, name: &'a str) -> Self {
        Self {
            tenant,
            realm,
            kind,
            name,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct PushOptions {
    force_operation: bool,
    confirmed_prod: bool,
    gate: SyntaxGate,
}

impl PushOptions {
    fn from_force<const ALLOWED: u8>(force: ForceFlags<ALLOWED>, confirmed_prod: bool) -> Self {
        Self {
            force_operation: force.operation(),
            confirmed_prod,
            gate: if force.syntax_check() {
                SyntaxGate::Skip
            } else {
                SyntaxGate::Check
            },
        }
    }

    fn forced<const ALLOWED: u8>(force: ForceFlags<ALLOWED>, confirmed_prod: bool) -> Self {
        Self {
            force_operation: true,
            ..Self::from_force(force, confirmed_prod)
        }
    }
}

/// Push a local edit back to the tenant. Requires a prior pull (snapshot must
/// exist). Content-based conflict checking is bypassed only by the parsed
/// operation permission; the syntax gate is derived from the same flags.
pub async fn push<const ALLOWED: u8>(
    request: PushContext<'_>,
    force: ForceFlags<ALLOWED>,
    confirmed_prod: bool,
) -> Result<PushOutcome> {
    let store = SnapshotStore::open(request.tenant);
    let workspace_tree = ProjectConfig::workspace_tree(request.tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant: request.tenant,
    };
    push_with(
        &context,
        request,
        PushOptions::from_force(force, confirmed_prod),
    )
    .await
}

/// Force a retry after an interactive conflict resolution while retaining the
/// parsed syntax-check permission.
pub async fn push_forced<const ALLOWED: u8>(
    request: PushContext<'_>,
    force: ForceFlags<ALLOWED>,
    confirmed_prod: bool,
) -> Result<PushOutcome> {
    let store = SnapshotStore::open(request.tenant);
    let workspace_tree = ProjectConfig::workspace_tree(request.tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant: request.tenant,
    };
    push_with(
        &context,
        request,
        PushOptions::forced(force, confirmed_prod),
    )
    .await
}

/// Push a selected batch through the same per-entry engine as a single push.
/// Results stay per-entry so the CLI can continue past non-fatal failures.
pub async fn push_batch<const ALLOWED: u8>(
    tenant: &str,
    candidates: Vec<Candidate>,
    force: ForceFlags<ALLOWED>,
    confirmed_prod: bool,
) -> Vec<(Candidate, Result<PushOutcome>)> {
    let store = SnapshotStore::open(tenant);
    let workspace_tree = ProjectConfig::workspace_tree(tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant,
    };
    push_batch_with(
        &context,
        candidates,
        PushOptions::from_force(force, confirmed_prod),
    )
    .await
}

async fn push_batch_with(
    context: &SyncContext<'_, impl SyncIo>,
    candidates: Vec<Candidate>,
    options: PushOptions,
) -> Vec<(Candidate, Result<PushOutcome>)> {
    let mut outcomes = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let realm = candidate.realm.as_deref().unwrap_or_default();
        let result = push_with(
            context,
            PushContext::new(context.tenant, realm, candidate.kind, &candidate.name),
            options,
        )
        .await;
        outcomes.push((candidate, result));
    }
    outcomes
}

/// A script renamed on the tenant is no longer the one this name tracks, and
/// another may have taken the name since. `--force` does not override this: it
/// accepts the tenant's content, not a different target.
fn same_name(tracked: &RemoteRef, remote: &RemoteRef, realm: &str) -> Result<()> {
    if tracked.name == remote.name {
        return Ok(());
    }
    let full =
        |r: &RemoteRef| super::full_name(r.kind, r.kind.realm_scoped().then_some(realm), &r.name);
    let (old, new) = (full(tracked), full(remote));
    let quote = crate::cli::shell_quote;
    Err(Error::Config(format!(
        "{old} was renamed to {new} on the tenant, so nothing was written. \
         `aic script pull {pull_new}` and move your edits to it; if another script now has the \
         old name, `aic script pull {pull_old}` tracks that one",
        pull_new = quote(&new),
        pull_old = quote(&old),
    )))
}

async fn push_with(
    context: &SyncContext<'_, impl SyncIo>,
    request: PushContext<'_>,
    options: PushOptions,
) -> Result<PushOutcome> {
    let PushContext {
        tenant,
        realm,
        kind,
        name,
    } = request;
    let entry = context.store.lookup(kind, name, realm)?.ok_or_else(|| {
        // Name the namespace, so the hint works from any directory.
        let ns = super::Namespace {
            kind,
            realm: (!realm.is_empty()).then(|| realm.to_string()),
        };
        Error::Config(format!(
            "{name:?} not synced yet — `aic script pull {}/{name}` first",
            ns.label()
        ))
    })?;
    let r = &entry.reference;

    let snapshot_cfg = context
        .store
        .load_config(r, realm)?
        .ok_or_else(|| Error::Config(format!("snapshot for {name:?} missing — pull again")))?;
    let snapshot_src = kind.decode_source(&snapshot_cfg)?;

    let dest = workspace_file_in(context.workspace_tree, realm, r);
    let local_src = read_local(&dest)?.ok_or_else(|| {
        Error::Config(format!(
            "local file {} not found — pull first",
            dest.display()
        ))
    })?;

    // A normal push needs a local change. A forced push instead means "make
    // the live tenant match this file", including when a poisoned snapshot
    // happens to equal the local bytes.
    if local_src == snapshot_src && !options.force_operation {
        return Ok(PushOutcome::Unchanged);
    }

    // Product-shipped defaults are editable too — no special guard. The only
    // thing that blocks a push is remote drift (handled below).

    // Conflict check: refetch remote, compare decoded bytes to the snapshot.
    let remote = context.io.fetch(kind, tenant, realm, &r.id).await?;
    same_name(r, &remote.reference, realm)?;
    let remote_src = kind.decode_source(&remote.raw_config)?;

    if remote_src == local_src {
        // Someone already pushed identical content; just refresh the snapshot.
        context.store.record(&remote, realm)?;
        return Ok(PushOutcome::AlreadyInSync);
    }

    let remote_drifted = remote_src != snapshot_src;
    if remote_drifted && !options.force_operation {
        return Ok(PushOutcome::Conflict(ThreeWay {
            last_synced: lossy(&snapshot_src),
            remote: lossy(&remote_src),
            local: lossy(&local_src),
        }));
    }

    // Safe to push (remote matches snapshot) or forced. Start from the *current
    // remote* config and merge only our edited source, so concurrent metadata
    // changes (description/context/language/exports) aren't reverted by a
    // source-only push.
    let mut raw = remote.raw_config.clone();
    kind.encode_source(&mut raw, &local_src)?;
    let to_push = RemoteScript {
        reference: r.clone(),
        raw_config: raw,
    };
    match context
        .io
        .write_checked(
            kind,
            tenant,
            realm,
            &to_push,
            options.confirmed_prod,
            options.gate,
        )
        .await?
    {
        Gated::Written => {}
        // Nothing was written and the snapshot is untouched, so the local edit
        // survives for the operator to fix and push again. The refusal is
        // stamped with the source it was about, taken from the bytes read at
        // the top of this function rather than re-read afterwards.
        Gated::Refused(refusal) => {
            return Ok(PushOutcome::Refused {
                refusal,
                source: source_id(&local_src),
            });
        }
    }

    let confirmed = match confirm_write(context.io, kind, tenant, realm, &r.id, &local_src).await {
        Ok(confirmed) => confirmed,
        Err(reason) => return Ok(PushOutcome::NotConfirmed(reason)),
    };
    // The fresh tenant copy is authoritative for server-normalised metadata.
    context.store.record(&confirmed, realm)?;
    Ok(PushOutcome::Pushed)
}

// ---------------------------------------------------------------------------
// Status / diff
// ---------------------------------------------------------------------------

/// Compute the state of selected synced scripts. Both filters are applied to
/// manifest identities before reading snapshots or making tenant requests.
pub async fn status(
    tenant: &str,
    only: Option<Kind>,
    filter: StatusFilter<'_>,
) -> Result<StatusResult> {
    let store = SnapshotStore::open(tenant);
    let workspace_tree = ProjectConfig::workspace_tree(tenant);
    status_with(&store, &workspace_tree, &LiveSyncIo, tenant, only, filter).await
}

async fn status_with(
    store: &SnapshotStore,
    workspace_tree: &Path,
    io: &impl SyncIo,
    tenant: &str,
    only: Option<Kind>,
    filter: StatusFilter<'_>,
) -> Result<StatusResult> {
    let manifest = store.load_manifest()?;
    let selected_kind =
        |entry: &&SyncedScript| only.is_none_or(|kind| entry.reference.kind == kind);
    let total = manifest.iter().filter(selected_kind).count();
    let selected = |entry: &SyncedScript| {
        let r = &entry.reference;
        match filter {
            StatusFilter::All => true,
            StatusFilter::Term(term) => {
                super::matches_term(term, r.kind, entry.realm.as_deref(), &r.name)
            }
            StatusFilter::Exact { kind, realm, name } => {
                r.kind == kind && entry.realm.as_deref() == realm && r.name == name
            }
        }
    };
    // An exact ref is a question about one script, often "is my build
    // deployed?", so its remote digest is worth one GET even when there is
    // nothing local to classify against. A broad listing skips it.
    let always_digest = matches!(filter, StatusFilter::Exact { .. });
    let chosen: Vec<_> = manifest
        .iter()
        .filter(selected_kind)
        .filter(|entry| selected(entry))
        .collect();
    // Everything local is read before the tenant is asked, so an edit made
    // meanwhile cannot be matched with an older copy of the remote.
    let local = chosen
        .into_iter()
        .map(|entry| LocalSide::read(store, workspace_tree, entry, always_digest))
        .collect::<Result<Vec<_>>>()?;
    let remote = RemoteReads::prepare(io, tenant, &local).await?;
    let rows: Vec<_> = local
        .into_iter()
        .map(|local| status_entry(&remote, local))
        .collect();
    let out: Vec<StatusEntry> = stream::iter(rows)
        .buffered(FETCH_CONCURRENCY)
        .try_collect()
        .await?;
    let untracked = match filter {
        StatusFilter::Exact { kind, realm, name } if out.is_empty() => {
            Some(untracked_status(workspace_tree, io, tenant, kind, realm, name).await?)
        }
        _ => None,
    };
    Ok(StatusResult {
        total,
        entries: out,
        untracked,
    })
}

/// What this workspace holds for one tracked script.
struct LocalSide<'a> {
    entry: &'a SyncedScript,
    snapshot: Option<Vec<u8>>,
    source: Option<Vec<u8>>,
    /// Whether the row needs the tenant's copy: to classify against, or for its
    /// digest alone when the caller always wants one.
    needs_remote: bool,
}

impl<'a> LocalSide<'a> {
    fn read(
        store: &SnapshotStore,
        workspace_tree: &Path,
        entry: &'a SyncedScript,
        always_digest: bool,
    ) -> Result<Self> {
        let r = &entry.reference;
        let realm = entry.realm.as_deref().unwrap_or_default();
        let snapshot = store
            .load_config(r, realm)?
            .map(|config| r.kind.decode_source(&config))
            .transpose()?;
        let source = read_local(&workspace_file_in(workspace_tree, realm, r))?;
        Ok(Self {
            needs_remote: always_digest || (snapshot.is_some() && source.is_some()),
            entry,
            snapshot,
            source,
        })
    }
}

/// The tenant's copies of the scripts a status covers. A listing carries every
/// script of its kind whole, so it stands in for reading many one at a time.
struct RemoteReads<'a, Io> {
    io: &'a Io,
    tenant: &'a str,
    listed: HashMap<(Kind, String, String), RemoteScript>,
}

impl<'a, Io: SyncIo> RemoteReads<'a, Io> {
    async fn prepare(io: &'a Io, tenant: &'a str, local: &[LocalSide<'_>]) -> Result<Self> {
        let mut wanted: Vec<((Kind, &str), HashSet<&str>)> = Vec::new();
        for entry in local.iter().filter(|l| l.needs_remote).map(|l| l.entry) {
            let realm = entry.realm.as_deref().unwrap_or_default();
            let key = (entry.reference.kind, realm);
            let id = entry.reference.id.as_str();
            match wanted.iter_mut().find(|(group, _)| *group == key) {
                Some((_, ids)) => {
                    ids.insert(id);
                }
                None => wanted.push((key, HashSet::from([id]))),
            }
        }
        // Up to this many are read at once, which a listing does not beat.
        let listings = wanted
            .into_iter()
            .filter(|(_, ids)| ids.len() > FETCH_CONCURRENCY)
            .map(|((kind, realm), ids)| async move {
                let scripts = io
                    .list_whole(kind, tenant, realm, &|r| ids.contains(r.id.as_str()))
                    .await?;
                Ok::<_, Error>(scripts.into_iter().map(move |script| {
                    let id = script.reference.id.clone();
                    ((kind, realm.to_owned(), id), script)
                }))
            });
        // Not `try_join_all`, so that when two fail the first in manifest order
        // is the one reported.
        let mut listed = HashMap::new();
        for scripts in futures::future::join_all(listings).await {
            listed.extend(scripts?);
        }
        Ok(Self { io, tenant, listed })
    }

    /// A script the listing left out is read by itself, so a deleted one still
    /// answers with the tenant's own 404.
    async fn read(&self, r: &RemoteRef, realm: &str) -> Result<RemoteScript> {
        let key = (r.kind, realm.to_owned(), r.id.clone());
        match self.listed.get(&key) {
            Some(script) => Ok(script.clone()),
            None => self.io.fetch(r.kind, self.tenant, realm, &r.id).await,
        }
    }
}

/// One synced script's row.
async fn status_entry(
    remote: &RemoteReads<'_, impl SyncIo>,
    local: LocalSide<'_>,
) -> Result<StatusEntry> {
    let entry = local.entry;
    let r = &entry.reference;
    let realm = entry.realm.as_deref().unwrap_or_default();
    let row = |state, remote: Option<&[u8]>, modified| StatusEntry {
        name: r.name.clone(),
        kind: r.kind,
        realm: entry.realm.clone(),
        state,
        local_sha256: local.source.as_deref().map(sha256_hex),
        remote_sha256: remote.map(sha256_hex),
        modified,
    };
    let mut modified = None;
    let read = if local.needs_remote {
        let answer = remote.read(r, realm).await.and_then(|remote| {
            if r.kind.has_authorship() {
                modified =
                    Some(super::authorship::Authorship::from_config(&remote.raw_config).modified);
            }
            r.kind.decode_source(&remote.raw_config)
        });
        Some(answer)
    } else {
        None
    };
    let (snapshot, source) = match (&local.snapshot, &local.source) {
        (Some(snapshot), Some(source)) => (snapshot, source),
        (snapshot, _) => {
            let state = if snapshot.is_none() {
                ScriptState::SnapshotMissing
            } else {
                ScriptState::LocalMissing
            };
            // A 404 is an answer (no digest); any other failure is the
            // command's error, not an absent digest that reads as "not deployed".
            let remote = match read.transpose() {
                Ok(source) => source,
                Err(error) if is_remote_missing(&error) => None,
                Err(error) => return Err(error),
            };
            return Ok(row(state, remote.as_deref(), None));
        }
    };
    let read = read.expect("both local sides exist, so the remote was read");
    let remote_bytes = read.as_ref().ok().cloned();
    let state = classify_status(snapshot, source, read)?;
    Ok(row(state, remote_bytes.as_deref(), modified))
}

/// Look an untracked script up on the tenant by exact name and hash both
/// sides. Read-only: nothing is installed and no snapshot is recorded.
async fn untracked_status(
    workspace_tree: &Path,
    io: &impl SyncIo,
    tenant: &str,
    kind: Kind,
    realm: Option<&str>,
    name: &str,
) -> Result<Untracked> {
    let realm_arg = realm.unwrap_or_default();
    let found = io
        .list(kind, tenant, realm_arg)
        .await?
        .into_iter()
        .find(|r| r.name == name);
    let (remote_sha256, local_sha256) = match found {
        Some(r) => {
            let remote = io.fetch(kind, tenant, realm_arg, &r.id).await?;
            let source = kind.decode_source(&remote.raw_config)?;
            let local = read_local(&workspace_file_in(workspace_tree, realm_arg, &r))?;
            (Some(sha256_hex(&source)), local.as_deref().map(sha256_hex))
        }
        None => (None, None),
    };
    Ok(Untracked {
        name: name.to_string(),
        kind,
        realm: realm.map(str::to_string),
        remote_sha256,
        local_sha256,
    })
}

/// Classify the snapshot/local/remote content. A remote 404 is a state of this
/// synced entry; all other API and decode errors remain operation failures.
fn classify_status(snapshot: &[u8], local: &[u8], remote: Result<Vec<u8>>) -> Result<ScriptState> {
    let local_modified = local != snapshot;
    let remote = match remote {
        Ok(source) => source,
        Err(error) if is_remote_missing(&error) => {
            return Ok(if local_modified {
                ScriptState::RemoteMissingLocallyModified
            } else {
                ScriptState::RemoteMissing
            });
        }
        Err(error) => return Err(error),
    };
    let remote_modified = remote != snapshot;
    Ok(match (local_modified, remote_modified) {
        (false, false) => ScriptState::InSync,
        (true, false) => ScriptState::LocallyModified,
        (false, true) => ScriptState::RemotelyModified,
        (true, true) if local == remote => ScriptState::Converged,
        (true, true) => ScriptState::BothModified,
    })
}

/// A standalone script's 404, or an embedded script whose containing object,
/// mapping or hook slot is gone from a document that did read.
fn is_remote_missing(error: &Error) -> bool {
    matches!(
        error,
        Error::Api { status: 404, .. } | Error::SlotMissing(_)
    )
}

/// Which two script versions to load for `aic script diff`.
#[derive(Debug, Clone, Copy)]
pub enum DiffMode {
    /// Local edits only. Does not require a tenant request.
    LocalVsSnapshot,
    /// Tenant drift only. Does not read the local workspace file.
    SnapshotVsRemote,
    /// Current tenant content against the local workspace file.
    RemoteVsLocal,
}

#[derive(Debug, Clone)]
pub struct DiffPair {
    pub left: String,
    pub right: String,
}

/// The tenant's current source for a synced script, as raw bytes — what
/// `script diff --find-in-git` hashes, so nothing lossy may touch it.
pub async fn remote_source(tenant: &str, realm: &str, kind: Kind, name: &str) -> Result<Vec<u8>> {
    // A synced script is fetched by its recorded id; one never pulled is
    // looked up by exact name, as `status` does — the question needs the
    // tenant's bytes, not a snapshot (Sol round 8).
    let id = match SnapshotStore::open(tenant).lookup(kind, name, realm)? {
        Some(entry) => entry.reference.id,
        None => {
            kind.list(tenant, realm)
                .await?
                .into_iter()
                .find(|remote| remote.name == name)
                .ok_or_else(|| Error::Config(format!("{name:?} is not on the tenant")))?
                .id
        }
    };
    let remote = kind.fetch(tenant, realm, &id).await?;
    kind.decode_source(&remote.raw_config)
}

/// Load exactly the two sides requested by the CLI. A missing local file is
/// represented as empty content so the rendered diff shows its deletion.
pub async fn diff(
    tenant: &str,
    realm: &str,
    kind: Kind,
    name: &str,
    mode: DiffMode,
) -> Result<DiffPair> {
    let store = SnapshotStore::open(tenant);
    let entry = store
        .lookup(kind, name, realm)?
        .ok_or_else(|| Error::Config(format!("{name:?} not synced yet")))?;
    let r = &entry.reference;
    let snapshot_cfg = store
        .load_config(r, realm)?
        .ok_or_else(|| Error::Config(format!("snapshot for {name:?} missing")))?;
    let snapshot_src = kind.decode_source(&snapshot_cfg)?;

    let load_local = || -> Result<Vec<u8>> {
        Ok(read_local(&workspace_file(tenant, realm, r))?.unwrap_or_default())
    };
    let load_remote = async {
        let remote = kind.fetch(tenant, realm, &r.id).await?;
        kind.decode_source(&remote.raw_config)
    };

    let (left, right) = match mode {
        DiffMode::LocalVsSnapshot => (snapshot_src, load_local()?),
        DiffMode::SnapshotVsRemote => (snapshot_src, load_remote.await?),
        DiffMode::RemoteVsLocal => (load_remote.await?, load_local()?),
    };
    Ok(DiffPair {
        left: lossy(&left),
        right: lossy(&right),
    })
}

// ---------------------------------------------------------------------------
// Sync (bidirectional reconcile)
// ---------------------------------------------------------------------------

/// Outcome of reconciling one synced script.
#[derive(Debug, Clone)]
#[must_use = "a discarded reconcile outcome reports a refusal as a successful push"]
pub enum ReconcileOutcome {
    InSync,
    Pushed,
    /// The manifest entry and local source remain, but the remote id returned
    /// a genuine not-found response. The caller must choose re-create/forget.
    RemoteMissing,
    /// A write was accepted, but its read-back could not be confirmed. The
    /// local file and snapshot remain unchanged.
    NotConfirmed(ConfirmationFailure),
    Pulled(PullStatus),
    /// Both sides changed to the same content; snapshot refreshed.
    Converged,
    /// Both sides changed differently — the caller resolves.
    Conflict(ThreeWay),
    /// Only local changed, and the gate refused the write. Nothing was written
    /// and the snapshot is unchanged, so the next reconcile retries.
    Refused(Refusal),
}

/// Reconcile one synced script (one remote fetch): push if only local changed,
/// pull if only remote changed (or the local file is missing), refresh if both
/// converged to the same content, else return `Conflict` for the caller to
/// resolve. Pushing obeys the prod-write guard via `confirmed_prod`.
pub async fn reconcile<const ALLOWED: u8>(
    request: PushContext<'_>,
    force: ForceFlags<ALLOWED>,
    confirmed_prod: bool,
) -> Result<ReconcileOutcome> {
    let store = SnapshotStore::open(request.tenant);
    let workspace_tree = ProjectConfig::workspace_tree(request.tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant: request.tenant,
    };
    reconcile_with(
        &context,
        request,
        PushOptions::from_force(force, confirmed_prod),
    )
    .await
}

async fn reconcile_with(
    context: &SyncContext<'_, impl SyncIo>,
    request: PushContext<'_>,
    options: PushOptions,
) -> Result<ReconcileOutcome> {
    let PushContext {
        tenant,
        realm,
        kind,
        name,
    } = request;
    let entry = context
        .store
        .lookup(kind, name, realm)?
        .ok_or_else(|| Error::Config(format!("{name:?} not synced")))?;
    let r = &entry.reference;
    let snap_cfg = context
        .store
        .load_config(r, realm)?
        .ok_or_else(|| Error::Config(format!("snapshot for {name:?} missing — pull again")))?;
    let snapshot = kind.decode_source(&snap_cfg)?;

    let remote_script = match context.io.fetch(kind, tenant, realm, &r.id).await {
        Ok(remote) => remote,
        Err(error) if is_remote_missing(&error) => return Ok(ReconcileOutcome::RemoteMissing),
        Err(error) => return Err(error),
    };
    let remote = kind.decode_source(&remote_script.raw_config)?;
    let remote_changed = remote != snapshot;

    let dest = workspace_file_in(context.workspace_tree, realm, r);
    let local = match read_local(&dest)? {
        Some(bytes) => bytes,
        None => {
            // Local file gone — restore it from the remote.
            let status = install_remote(
                context.store,
                context.workspace_tree,
                realm,
                &remote_script,
                &remote,
                LocalExpectation::Any,
                false,
            )?;
            return Ok(ReconcileOutcome::Pulled(status));
        }
    };
    let local_changed = local != snapshot;
    if local_changed {
        same_name(r, &remote_script.reference, realm)?;
    }

    match (local_changed, remote_changed) {
        (false, false) => Ok(ReconcileOutcome::InSync),
        (false, true) => {
            let status = install_remote(
                context.store,
                context.workspace_tree,
                realm,
                &remote_script,
                &remote,
                LocalExpectation::Any,
                false,
            )?;
            Ok(ReconcileOutcome::Pulled(status))
        }
        (true, false) => {
            // Remote == snapshot, so pushing the local edit is safe. Start from
            // the current remote config and merge only the edited source.
            let mut raw = remote_script.raw_config.clone();
            kind.encode_source(&mut raw, &local)?;
            let to_push = RemoteScript {
                reference: r.clone(),
                raw_config: raw,
            };
            match context
                .io
                .write_checked(
                    kind,
                    tenant,
                    realm,
                    &to_push,
                    options.confirmed_prod,
                    options.gate,
                )
                .await?
            {
                Gated::Written => {}
                Gated::Refused(refusal) => return Ok(ReconcileOutcome::Refused(refusal)),
            }
            let confirmed =
                match confirm_write(context.io, kind, tenant, realm, &r.id, &local).await {
                    Ok(confirmed) => confirmed,
                    Err(reason) => return Ok(ReconcileOutcome::NotConfirmed(reason)),
                };
            context.store.record(&confirmed, realm)?;
            Ok(ReconcileOutcome::Pushed)
        }
        (true, true) if local == remote => {
            context.store.record(&remote_script, realm)?;
            Ok(ReconcileOutcome::Converged)
        }
        (true, true) => Ok(ReconcileOutcome::Conflict(ThreeWay {
            last_synced: lossy(&snapshot),
            remote: lossy(&remote),
            local: lossy(&local),
        })),
    }
}

/// An explicit `sync --resolve` direction. Unlike three-way reconcile, this
/// applies to every selected entry before any mutating operation is chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    Local,
    Remote,
}

/// Resolve one tracked entry in an explicit direction. Local means a confirmed
/// forced push; remote means a protected pull. A missing local source therefore
/// fails in local mode instead of being silently restored from the tenant.
pub async fn reconcile_resolved<const ALLOWED: u8>(
    request: PushContext<'_>,
    resolution: Resolution,
    force: ForceFlags<ALLOWED>,
    confirmed_prod: bool,
) -> Result<ReconcileOutcome> {
    let store = SnapshotStore::open(request.tenant);
    let workspace_tree = ProjectConfig::workspace_tree(request.tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant: request.tenant,
    };
    reconcile_resolved_with(
        &context,
        request,
        resolution,
        PushOptions::from_force(force, confirmed_prod),
    )
    .await
}

async fn reconcile_resolved_with(
    context: &SyncContext<'_, impl SyncIo>,
    request: PushContext<'_>,
    resolution: Resolution,
    options: PushOptions,
) -> Result<ReconcileOutcome> {
    let PushContext {
        tenant,
        realm,
        kind,
        name,
    } = request;
    match resolution {
        Resolution::Local => {
            let pushed = push_with(
                context,
                request,
                PushOptions {
                    force_operation: true,
                    ..options
                },
            )
            .await;
            let pushed = match pushed {
                Ok(pushed) => pushed,
                Err(error) if is_remote_missing(&error) => {
                    return Ok(ReconcileOutcome::RemoteMissing);
                }
                Err(error) => return Err(error),
            };
            match pushed {
                PushOutcome::Pushed => Ok(ReconcileOutcome::Pushed),
                PushOutcome::NotConfirmed(reason) => Ok(ReconcileOutcome::NotConfirmed(reason)),
                PushOutcome::Unchanged | PushOutcome::AlreadyInSync => Ok(ReconcileOutcome::InSync),
                PushOutcome::Conflict(conflict) => Ok(ReconcileOutcome::Conflict(conflict)),
                PushOutcome::Refused { refusal, .. } => Ok(ReconcileOutcome::Refused(refusal)),
            }
        }
        Resolution::Remote => {
            let entry = context
                .store
                .lookup(kind, name, realm)?
                .ok_or_else(|| Error::Config(format!("{name:?} not synced")))?;
            let remote_script = match context
                .io
                .fetch(kind, tenant, realm, &entry.reference.id)
                .await
            {
                Ok(remote) => remote,
                Err(error) if is_remote_missing(&error) => {
                    return Ok(ReconcileOutcome::RemoteMissing);
                }
                Err(error) => return Err(error),
            };
            let remote = kind.decode_source(&remote_script.raw_config)?;
            let status = install_remote(
                context.store,
                context.workspace_tree,
                realm,
                &remote_script,
                &remote,
                LocalExpectation::Any,
                false,
            )?;
            if status == PullStatus::Unchanged {
                Ok(ReconcileOutcome::InSync)
            } else {
                Ok(ReconcileOutcome::Pulled(status))
            }
        }
    }
}

/// Re-create a standalone synced script after the caller resolved a genuine
/// remote 404 in favour of the local copy. The tenant write and snapshot
/// confirmation use the same gated path as an ordinary push.
pub async fn recreate_missing<const ALLOWED: u8>(
    request: PushContext<'_>,
    confirmed_prod: bool,
    force: ForceFlags<ALLOWED>,
) -> Result<ReconcileOutcome> {
    let store = SnapshotStore::open(request.tenant);
    let workspace_tree = ProjectConfig::workspace_tree(request.tenant);
    let context = SyncContext {
        store: &store,
        workspace_tree: &workspace_tree,
        io: &LiveSyncIo,
        tenant: request.tenant,
    };
    recreate_missing_with(
        &context,
        request,
        PushOptions::from_force(force, confirmed_prod),
    )
    .await
}

async fn recreate_missing_with(
    context: &SyncContext<'_, impl SyncIo>,
    request: PushContext<'_>,
    options: PushOptions,
) -> Result<ReconcileOutcome> {
    let PushContext {
        tenant,
        realm,
        kind,
        name,
    } = request;
    if !kind.standalone() {
        return Err(crate::scripts::embedded_kind_error(kind, name));
    }
    let entry = context
        .store
        .lookup(kind, name, realm)?
        .ok_or_else(|| Error::Config(format!("{name:?} not synced")))?;
    let reference = &entry.reference;
    let snapshot = context
        .store
        .load_config(reference, realm)?
        .ok_or_else(|| Error::Config(format!("snapshot for {name:?} missing — pull first")))?;
    let local_path = workspace_file_in(context.workspace_tree, realm, reference);
    let local = read_local(&local_path)?.ok_or_else(|| {
        Error::Config(format!(
            "local file {} not found — cannot re-create",
            local_path.display()
        ))
    })?;

    // The prompt can sit open while another operator restores this id. Do not
    // turn that race into an unconditional overwrite.
    match context.io.fetch(kind, tenant, realm, &reference.id).await {
        Err(error) if is_remote_missing(&error) => {}
        Ok(_) => {
            return Err(Error::Config(format!(
                "{name:?} exists on the tenant again — re-run sync"
            )));
        }
        Err(error) => return Err(error),
    }

    let mut raw_config = snapshot;
    kind.encode_source(&mut raw_config, &local)?;
    let script = RemoteScript {
        reference: reference.clone(),
        raw_config,
    };
    match context
        .io
        .write_checked(
            kind,
            tenant,
            realm,
            &script,
            options.confirmed_prod,
            options.gate,
        )
        .await?
    {
        Gated::Written => {}
        Gated::Refused(refusal) => return Ok(ReconcileOutcome::Refused(refusal)),
    }
    let confirmed =
        match confirm_write(context.io, kind, tenant, realm, &reference.id, &local).await {
            Ok(confirmed) => confirmed,
            Err(reason) => return Ok(ReconcileOutcome::NotConfirmed(reason)),
        };
    context.store.record(&confirmed, realm)?;
    Ok(ReconcileOutcome::Pushed)
}

/// Remove a script's snapshot + manifest entry after a remote delete. Does not
/// touch the user's local `.cjs` (they may still want it).
pub fn forget(tenant: &str, realm: &str, kind: Kind, name: &str) -> Result<()> {
    let store = SnapshotStore::open(tenant);
    store.remove(kind, name, realm)
}

/// What happened to the local file when [`forget_removing_local`] forgot a
/// script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalDisposition {
    /// It held exactly the last-synced bytes, so it was removed.
    Removed,
    /// Nothing was there to remove.
    Absent,
    /// Kept: it differs from the last sync — unsynced work, §5 — or it is not
    /// a plain file (a symlink is never removed through).
    Kept(&'static str),
}

/// [`forget`], then remove the local file — but only one that still holds the
/// last-synced bytes. The record goes first: a removal that then fails leaves
/// an untracked file, which is harmless, where the other order would leave a
/// tracked script with no file.
pub fn forget_removing_local(
    tenant: &str,
    realm: &str,
    kind: Kind,
    name: &str,
) -> Result<LocalDisposition> {
    forget_removing_local_in(
        &SnapshotStore::open(tenant),
        &ProjectConfig::workspace_tree(tenant),
        realm,
        kind,
        name,
    )
}

fn forget_removing_local_in(
    store: &SnapshotStore,
    workspace_tree: &Path,
    realm: &str,
    kind: Kind,
    name: &str,
) -> Result<LocalDisposition> {
    let entry = store.lookup(kind, name, realm)?;
    let snapshot = match &entry {
        Some(e) => match store.load_config(&e.reference, realm)? {
            Some(cfg) => Some(kind.decode_source(&cfg)?),
            None => None,
        },
        None => None,
    };
    store.remove(kind, name, realm)?;
    let Some(entry) = entry else {
        return Ok(LocalDisposition::Kept("it was not tracked"));
    };
    let Some(snapshot) = snapshot else {
        return Ok(LocalDisposition::Kept(
            "there is no last-synced copy to compare it with",
        ));
    };
    let path = workspace_file_in(workspace_tree, realm, &entry.reference);
    // `symlink_metadata` refuses a link at the last component only; a
    // linked folder above it would put the file outside the workspace.
    if !confined(workspace_tree, &path)? {
        return Ok(LocalDisposition::Kept(
            "its path leaves the workspace or passes through a symlink",
        ));
    }
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(LocalDisposition::Absent),
        Err(e) => return Err(e.into()),
        Ok(meta) if !meta.file_type().is_file() => {
            return Ok(LocalDisposition::Kept("it is not a plain file"));
        }
        Ok(_) => {}
    }
    if read_local(&path)?.as_deref() != Some(snapshot.as_slice()) {
        return Ok(LocalDisposition::Kept("it differs from the last sync"));
    }
    std::fs::remove_file(&path)?;
    // A LIBRARY script's generated ES-module wrapper would import a file that
    // is gone. Only the exact bytes `extra_files` writes are ours to remove.
    // `extra_files` writes one for LIBRARY only, and never as a link, so
    // anything else at that path is the operator's whatever it holds.
    let wrapper = path.with_extension("js");
    if kind == Kind::Am
        && entry.reference.context.as_deref() == Some("LIBRARY")
        && std::fs::symlink_metadata(&wrapper).is_ok_and(|meta| meta.file_type().is_file())
        && super::am::is_library_wrapper_file(&wrapper)
    {
        std::fs::remove_file(&wrapper)?;
    }
    Ok(LocalDisposition::Removed)
}

/// Whether `path` is inside `tree` by what it resolves to, not by its
/// spelling: every component below `tree` is a plain name (a script name is
/// joined verbatim, so `../` in one would otherwise walk out), and neither
/// `tree` itself nor any folder between it and the file is a symlink.
fn confined(tree: &Path, path: &Path) -> Result<bool> {
    let Ok(below) = path.strip_prefix(tree) else {
        return Ok(false);
    };
    if below
        .components()
        .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Ok(false);
    }
    let mut current = tree.to_path_buf();
    let folders = below.parent().into_iter().flat_map(Path::components);
    for component in std::iter::once(None).chain(folders.map(Some)) {
        if let Some(component) = component {
            current.push(component);
        }
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return Ok(false),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(true)
}

/// Stop tracking every hook of a managed object that was just deleted, and
/// return their names. Their slots went with the object, so each would
/// otherwise sit in `status` as missing until forgotten one by one. Local
/// files are kept, as [`forget`] keeps them.
pub fn forget_object_hooks(tenant: &str, object: &str) -> Result<Vec<String>> {
    forget_object_hooks_in(&SnapshotStore::open(tenant), object)
}

fn forget_object_hooks_in(store: &SnapshotStore, object: &str) -> Result<Vec<String>> {
    let mut forgotten = Vec::new();
    for entry in store.load_manifest()? {
        let r = &entry.reference;
        if r.kind == Kind::IdmManagedHook
            && r.name.rsplit_once('.').map(|(owner, _)| owner) == Some(object)
        {
            store.remove(r.kind, &r.name, "")?;
            forgotten.push(r.name.clone());
        }
    }
    Ok(forgotten)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::force::OperationAndSyntaxCheckForce;

    /// Each of the three copies differing is its own block, and the local one
    /// wins when several differ, because its remedy comes first.
    #[test]
    fn a_rename_destination_is_free_only_when_nothing_is_there() {
        let dir = std::env::temp_dir().join(format!("aic-rename-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("Old.js");
        std::fs::write(&old, b"same").unwrap();
        let new = dir.join("New.js");
        assert!(destination_free(std::slice::from_ref(&new)).is_ok());
        // The discriminating cases: a symlink to the source holds the same
        // bytes, and a dangling one reads as absent to `exists`.
        std::os::unix::fs::symlink(&old, &new).unwrap();
        assert!(destination_free(std::slice::from_ref(&new)).is_err());
        std::fs::remove_file(&new).unwrap();
        std::os::unix::fs::symlink(dir.join("gone.js"), &new).unwrap();
        assert!(!new.exists());
        assert!(destination_free(std::slice::from_ref(&new)).is_err());
        std::fs::remove_file(&new).unwrap();
        std::fs::write(&new, b"edited").unwrap();
        assert!(destination_free(&[dir.join("other.js"), new.clone()]).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_rename_resumes_only_when_the_tenant_moved_this_id() {
        let listed = |pairs: &[(&str, &str)]| -> Vec<RemoteRef> {
            pairs
                .iter()
                .map(|(name, id)| RemoteRef {
                    kind: Kind::Am,
                    id: (*id).into(),
                    name: (*name).into(),
                    context: None,
                    is_default: false,
                    evaluator_version: None,
                })
                .collect()
        };
        assert!(rename_resumes(
            &listed(&[("New", "id1")]),
            "Old",
            "New",
            "id1"
        ));
        // The discriminating cases: a fresh rename, and a new name some other
        // script already holds.
        assert!(!rename_resumes(
            &listed(&[("Old", "id1")]),
            "Old",
            "New",
            "id1"
        ));
        assert!(!rename_resumes(
            &listed(&[("New", "id2")]),
            "Old",
            "New",
            "id1"
        ));
        assert!(!rename_resumes(
            &listed(&[("Old", "id1"), ("New", "id1")]),
            "Old",
            "New",
            "id1"
        ));
    }

    /// An earlier attempt that stopped partway leaves the remote bytes at the
    /// new path; a resume accepts its own work and refuses an edit at either
    /// path, and never follows a symlink.
    #[test]
    fn a_resumed_rename_accepts_its_own_partial_install_and_nothing_else() {
        let remote: &[u8] = b"remote";
        let edited: &[u8] = b"edited";
        assert_eq!(rename_resume_ok(None, None, remote), Ok(()));
        assert_eq!(rename_resume_ok(Some(remote), Some(remote), remote), Ok(()));
        assert!(rename_resume_ok(Some(edited), None, remote).is_err());
        assert!(rename_resume_ok(Some(remote), Some(edited), remote).is_err());

        let dir = tmp();
        let file = dir.join("New.js");
        assert_eq!(regular_file(&file).unwrap(), None);
        std::fs::write(&file, remote).unwrap();
        assert_eq!(regular_file(&file).unwrap().as_deref(), Some(remote));
        let link = dir.join("Link.js");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(regular_file(&link).is_err());

        // Independence: a hard link (what a case-insensitive filesystem's
        // two spellings amount to) and a symlinked snapshot both refuse;
        // two distinct files, or an absent one, pass.
        let alias = dir.join("Alias.js");
        std::fs::hard_link(&file, &alias).unwrap();
        let distinct = dir.join("Other.js");
        std::fs::write(&distinct, remote).unwrap();
        let absent = dir.join("Absent.js");
        assert!(same_file(&file, &alias).unwrap());
        assert!(!same_file(&file, &distinct).unwrap());
        assert!(!same_file(&file, &absent).unwrap());
        assert!(resume_paths_independent([&file, &absent], [&alias, &absent]).is_err());
        assert!(resume_paths_independent([&absent, &file], [&absent, &link]).is_err());
        assert!(resume_paths_independent([&file, &absent], [&distinct, &absent]).is_ok());

        // The orchestration's local half, driven through the functions
        // `rename` calls. Partial state: the old snapshot is already gone and
        // the new file already written by the stopped attempt.
        let store = store_at(&dir.join(".aic-sync"));
        let tree = dir.join("workspace");
        let old = endpoint_ref("old");
        let new = endpoint_ref("new");
        let script = endpoint_script(&new, "remote", "m");
        let setup = |new_file: &dyn Fn(&Path, &Path)| {
            let _ = std::fs::remove_dir_all(&tree);
            let _ = std::fs::remove_dir_all(dir.join(".aic-sync"));
            store
                .record(&endpoint_script(&old, "remote", "m"), "alpha")
                .unwrap();
            write_workspace_source_in(&tree, "alpha", &endpoint_script(&old, "", "m"), remote)
                .unwrap();
            new_file(
                &workspace_file_in(&tree, "alpha", &old),
                &workspace_file_in(&tree, "alpha", &new),
            );
        };
        let unfinished = |error: Error| error;

        setup(&|_, new_path| {
            std::fs::write(new_path, remote).unwrap();
        });
        std::fs::remove_file(store.config_path(&old, "alpha")).unwrap();
        let expected = resume_preflight(&store, &tree, "alpha", (&old, &new), remote).unwrap();
        assert_eq!(expected.as_deref(), Some(remote));
        assert_eq!(
            finish_rename_locally(
                &store,
                &tree,
                "alpha",
                &old,
                &script,
                remote,
                expected.as_deref(),
                unfinished
            )
            .unwrap(),
            OldFile::Removed
        );
        let names: Vec<_> = store
            .load_manifest()
            .unwrap()
            .into_iter()
            .map(|entry| entry.reference.name)
            .collect();
        assert_eq!(names, vec!["new".to_string()]);
        assert!(!workspace_file_in(&tree, "alpha", &old).exists());
        assert_eq!(
            std::fs::read(workspace_file_in(&tree, "alpha", &new)).unwrap(),
            remote
        );
        assert!(store.config_path(&new, "alpha").exists());

        // The same partial state, but the two names are one file (what a
        // case-only rename is on a case-insensitive filesystem): refused
        // before anything is touched.
        setup(&|old_path, new_path| std::fs::hard_link(old_path, new_path).unwrap());
        assert!(resume_preflight(&store, &tree, "alpha", (&old, &new), remote).is_err());
        assert!(workspace_file_in(&tree, "alpha", &old).exists());
        // A new snapshot that is a symlink to the old one: refused too.
        setup(&|_, _| {});
        std::fs::create_dir_all(store.config_path(&new, "alpha").parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(
            store.config_path(&old, "alpha"),
            store.config_path(&new, "alpha"),
        )
        .unwrap();
        assert!(resume_preflight(&store, &tree, "alpha", (&old, &new), remote).is_err());
        // Names absent at the preflight that the install makes one file —
        // the case-insensitive case, modelled by linking the old names to
        // the new files the install writes in place. The finish must not
        // delete through them.
        setup(&|_, _| {});
        std::fs::remove_file(workspace_file_in(&tree, "alpha", &old)).unwrap();
        let expected = resume_preflight(&store, &tree, "alpha", (&old, &new), remote).unwrap();
        assert_eq!(expected, None);
        let new_file = workspace_file_in(&tree, "alpha", &new);
        std::fs::write(&new_file, remote).unwrap();
        std::fs::hard_link(&new_file, workspace_file_in(&tree, "alpha", &old)).unwrap();
        std::fs::create_dir_all(store.config_path(&new, "alpha").parent().unwrap()).unwrap();
        std::fs::remove_file(store.config_path(&old, "alpha")).unwrap();
        std::fs::write(store.config_path(&new, "alpha"), b"{}").unwrap();
        std::fs::hard_link(
            store.config_path(&new, "alpha"),
            store.config_path(&old, "alpha"),
        )
        .unwrap();
        assert_eq!(
            finish_rename_locally(
                &store,
                &tree,
                "alpha",
                &old,
                &script,
                remote,
                Some(remote),
                unfinished
            )
            .unwrap(),
            OldFile::Aliased
        );
        assert_eq!(std::fs::read(&new_file).unwrap(), remote);
        assert!(store.load_config(&new, "alpha").unwrap().is_some());
        // A hard link is two entries where a case-insensitive alias is one,
        // so the observable here is that nothing was unlinked through an old
        // name: on the real filesystem that unlink is the deletion.
        assert!(workspace_file_in(&tree, "alpha", &old).exists());
        assert!(store.config_path(&old, "alpha").exists());
        assert_eq!(
            store
                .load_manifest()
                .unwrap()
                .into_iter()
                .map(|entry| entry.reference.name)
                .collect::<Vec<_>>(),
            vec!["new".to_string()]
        );
        // An edit at the new path: refused.
        setup(&|_, new_path| std::fs::write(new_path, edited).unwrap());
        assert!(resume_preflight(&store, &tree, "alpha", (&old, &new), remote).is_err());
    }

    #[test]
    fn rename_needs_local_snapshot_and_remote_to_agree() {
        let same: &[u8] = b"a";
        assert_eq!(rename_ok(Some(same), Some(same), same), Ok(()));
        assert_eq!(
            rename_ok(None, Some(same), same),
            Err(RenameBlock::LocalMissing)
        );
        assert_eq!(
            rename_ok(Some(same), None, same),
            Err(RenameBlock::SnapshotMissing)
        );
        assert_eq!(
            rename_ok(Some(b"b"), Some(same), same),
            Err(RenameBlock::LocallyModified)
        );
        assert_eq!(
            rename_ok(Some(same), Some(same), b"b"),
            Err(RenameBlock::RemotelyModified)
        );
        // Converged (local == remote, both off the snapshot) is not in sync:
        // the snapshot is stale, and the next push would misjudge drift.
        assert_eq!(
            rename_ok(Some(b"b"), Some(same), b"b"),
            Err(RenameBlock::LocallyModified)
        );
        assert_eq!(
            rename_ok(Some(b"b"), Some(same), b"c"),
            Err(RenameBlock::LocallyModified)
        );
    }
    use clap::Parser;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    #[test]
    fn status_classifies_remote_404_without_swallowing_other_errors() {
        let missing = || {
            Err(Error::Api {
                status: 404,
                body: "missing".into(),
            })
        };
        assert_eq!(
            classify_status(b"snapshot", b"snapshot", missing()).unwrap(),
            ScriptState::RemoteMissing
        );
        assert_eq!(
            classify_status(b"snapshot", b"local edit", missing()).unwrap(),
            ScriptState::RemoteMissingLocallyModified
        );
        assert!(matches!(
            classify_status(
                b"snapshot",
                b"snapshot",
                Err(Error::Api {
                    status: 503,
                    body: "unavailable".into(),
                }),
            ),
            Err(Error::Api { status: 503, .. })
        ));
    }

    #[tokio::test]
    async fn filtered_status_never_fetches_a_nonmatching_manifest_entry() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let matching = endpoint_ref("OIDC profile");
        let excluded = endpoint_ref("healthcheck");
        for reference in [&matching, &excluded] {
            store
                .record(&endpoint_script(reference, "source", "snapshot"), "")
                .unwrap();
            let path = workspace_file_in(&workspace, "", reference);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"source").unwrap();
        }
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&matching, "source", "remote")),
            Err(Error::Api {
                status: 503,
                body: "excluded entry must not be fetched".into(),
            }),
        ]);

        let status = status_with(
            &store,
            &workspace,
            &io,
            "tenant",
            None,
            StatusFilter::Term("OIDC"),
        )
        .await
        .unwrap();

        assert_eq!(status.total, 2);
        assert_eq!(status.entries.len(), 1);
        assert_eq!(status.entries[0].name, matching.name);
        assert_eq!(io.pending_fetch_count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn status_calls_local_equal_to_remote_converged_not_a_conflict() {
        assert_eq!(
            classify_status(b"snapshot", b"same edit", Ok(b"same edit".to_vec())).unwrap(),
            ScriptState::Converged
        );
        assert_eq!(
            classify_status(b"snapshot", b"mine", Ok(b"theirs".to_vec())).unwrap(),
            ScriptState::BothModified
        );
    }

    #[tokio::test]
    async fn exact_status_selects_one_name_where_a_fragment_selects_both() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let exact = endpoint_ref("foo");
        let longer = endpoint_ref("foo-bar");
        for reference in [&exact, &longer] {
            store
                .record(&endpoint_script(reference, "source", "snapshot"), "")
                .unwrap();
            let path = workspace_file_in(&workspace, "", reference);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"source").unwrap();
        }
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(&exact, "source", "remote"))]);
        let filter = StatusFilter::Exact {
            kind: Kind::IdmEndpoint,
            realm: None,
            name: "foo",
        };
        let status = status_with(&store, &workspace, &io, "tenant", None, filter)
            .await
            .unwrap();
        assert_eq!(status.entries.len(), 1);
        assert_eq!(status.entries[0].name, "foo");
        assert_eq!(status.entries[0].state, ScriptState::InSync);
        assert_eq!(
            status.entries[0].remote_sha256.as_deref(),
            Some(sha256_hex(b"source").as_str())
        );
        assert!(status.untracked.is_none());

        // Control: the same text as a fragment still matches both.
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&exact, "source", "remote")),
            Ok(endpoint_script(&longer, "source", "remote")),
        ]);
        let status = status_with(
            &store,
            &workspace,
            &io,
            "tenant",
            None,
            StatusFilter::Term("endpoint/foo"),
        )
        .await
        .unwrap();
        assert_eq!(status.entries.len(), 2);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn exact_status_surfaces_a_remote_error_but_not_a_404() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let reference = endpoint_ref("gone-local");
        store
            .record(&endpoint_script(&reference, "source", "snapshot"), "")
            .unwrap();
        let filter = StatusFilter::Exact {
            kind: Kind::IdmEndpoint,
            realm: None,
            name: "gone-local",
        };
        let api = |status| Error::Api {
            status,
            body: "x".into(),
        };
        let io = FakeSyncIo::new(vec![Err(api(403))]);
        let error = status_with(&store, &workspace, &io, "tenant", None, filter)
            .await
            .unwrap_err();
        assert!(matches!(error, Error::Api { status: 403, .. }), "{error}");

        let io = FakeSyncIo::new(vec![Err(api(404))]);
        let status = status_with(&store, &workspace, &io, "tenant", None, filter)
            .await
            .unwrap();
        assert_eq!(status.entries[0].state, ScriptState::LocalMissing);
        assert_eq!(status.entries[0].remote_sha256, None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn exact_status_of_an_untracked_script_reports_hashes_and_records_nothing() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let reference = endpoint_ref("built");
        let path = workspace_file_in(&workspace, "", &reference);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"bundle").unwrap();
        let io = FakeSyncIo::for_pull(
            reference.clone(),
            Ok(endpoint_script(&reference, "bundle", "remote")),
        );
        let filter = StatusFilter::Exact {
            kind: Kind::IdmEndpoint,
            realm: None,
            name: "built",
        };

        let status = status_with(&store, &workspace, &io, "tenant", None, filter)
            .await
            .unwrap();

        assert!(status.entries.is_empty());
        let untracked = status.untracked.unwrap();
        assert_eq!(
            untracked.remote_sha256.as_deref(),
            Some(sha256_hex(b"bundle").as_str())
        );
        assert_eq!(untracked.local_sha256, untracked.remote_sha256);
        assert!(store.load_manifest().unwrap().is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), b"bundle");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn exact_status_of_a_name_the_tenant_lacks_says_so_without_fetching() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let other = endpoint_ref("other");
        let io = FakeSyncIo::for_pull(other.clone(), Ok(endpoint_script(&other, "x", "remote")));
        let filter = StatusFilter::Exact {
            kind: Kind::IdmEndpoint,
            realm: None,
            name: "absent",
        };
        let status = status_with(&store, &dir.join("workspace"), &io, "tenant", None, filter)
            .await
            .unwrap();
        let untracked = status.untracked.unwrap();
        assert_eq!(untracked.remote_sha256, None);
        assert_eq!(io.pending_fetch_count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn local_reads_only_treat_not_found_as_missing() {
        let dir = std::env::temp_dir().join(format!("aic-sync-read-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("script.cjs");
        std::fs::write(&file, b"contents").unwrap();

        assert_eq!(read_local(&file).unwrap(), Some(b"contents".to_vec()));
        assert_eq!(read_local(&dir.join("missing.cjs")).unwrap(), None);
        assert!(read_local(&dir).is_err());

        std::fs::remove_dir_all(dir).unwrap();
    }

    // ----- snapshot-store manifest keying ---------------------------------
    // These exercise the engine's identity rule: every entry is keyed on
    // (kind, name, realm), where realm is Some only for realm-scoped kinds.
    // The store is built with an explicit temp `dir` so the tests don't depend
    // on the cwd-relative workspace root.

    use serde_json::json;

    #[test]
    fn push_outcome_failure_classification_covers_every_variant() {
        let conflict = ThreeWay {
            last_synced: "old".into(),
            remote: "remote".into(),
            local: "local".into(),
        };
        let cases = [
            ("pushed", PushOutcome::Pushed, false),
            (
                "not confirmed",
                PushOutcome::NotConfirmed(ConfirmationFailure::Mismatch),
                true,
            ),
            ("unchanged", PushOutcome::Unchanged, false),
            ("already in sync", PushOutcome::AlreadyInSync, false),
            ("conflict", PushOutcome::Conflict(conflict), true),
            (
                "refused",
                PushOutcome::Refused {
                    refusal: Refusal::Unsupported("unknown engine".into()),
                    source: source_id(b"source"),
                },
                true,
            ),
        ];

        for (label, outcome, expected) in cases {
            assert_eq!(outcome.is_failure(), expected, "{label}");
        }
    }

    #[test]
    fn copy_body_rewrites_only_identity_fields() {
        let raw = json!({
            "_id": "old-id", "name": "Old", "context": "LIBRARY",
            "evaluatorVersion": "2.0", "description": "keep", "unknown": {"x": 1}
        });
        let copied = copy_body(&raw, "new-id", "New").unwrap();
        assert_eq!(copied["_id"], "new-id");
        assert_eq!(copied["name"], "New");
        assert_eq!(copied["context"], "LIBRARY");
        assert_eq!(copied["evaluatorVersion"], "2.0");
        assert_eq!(copied["description"], "keep");
        assert_eq!(copied["unknown"], json!({"x": 1}));
    }

    #[test]
    fn copying_a_default_script_does_not_produce_another_default() {
        // An AM script AM considers default is undeletable (403), so a copy must
        // never inherit the flag.
        let copied = copy_body(&json!({"_id": "a", "name": "N", "default": true}), "b", "M");
        assert_eq!(copied.unwrap()["default"], false);
        // Kinds with no `default` field (IDM configs) gain nothing.
        let idm = copy_body(
            &json!({"_id": "endpoint/a", "source": "x"}),
            "endpoint/b",
            "b",
        );
        assert!(idm.unwrap().get("default").is_none());
    }

    /// Deleting a managed object untracks exactly its hooks: not another
    /// object whose name shares the prefix, and not a non-hook script that
    /// happens to share the name.
    #[test]
    fn forgetting_an_objects_hooks_leaves_every_other_entry() {
        let dir = tmp();
        let store = store_at(&dir);
        let hook = |name: &str| RemoteScript {
            reference: RemoteRef {
                kind: Kind::IdmManagedHook,
                id: format!("managed/{name}"),
                name: name.into(),
                context: None,
                is_default: false,
                evaluator_version: None,
            },
            raw_config: json!({"type": "text/javascript", "source": "x"}),
        };
        for name in [
            "zz.onCreate",
            "zz.onUpdate",
            "zzz.onCreate",
            "alpha_user.onCreate",
        ] {
            store.record(&hook(name), "").unwrap();
        }
        let endpoint = RemoteScript {
            reference: endpoint_ref("zz.onCreate"),
            raw_config: json!({"source": "x"}),
        };
        store.record(&endpoint, "").unwrap();

        let forgotten = forget_object_hooks_in(&store, "zz").unwrap();
        assert_eq!(forgotten, ["zz.onCreate", "zz.onUpdate"]);
        let left: Vec<_> = store
            .load_manifest()
            .unwrap()
            .into_iter()
            .map(|e| (e.reference.kind, e.reference.name))
            .collect();
        assert_eq!(
            left,
            [
                (Kind::IdmManagedHook, "zzz.onCreate".to_string()),
                (Kind::IdmManagedHook, "alpha_user.onCreate".to_string()),
                (Kind::IdmEndpoint, "zz.onCreate".to_string()),
            ]
        );
        assert_eq!(
            store
                .load_config(&hook("zz.onCreate").reference, "")
                .unwrap(),
            None
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// `--remove-local` removes only a file still holding the last-synced
    /// bytes, and forgets the record whatever it decides about the file.
    #[test]
    fn forget_removing_local_removes_only_an_unmodified_plain_file() {
        let dir = tmp();
        let store = store_at(&dir.join("store"));
        let tree = dir.join("tree");
        let synced = |name: &str| RemoteScript {
            reference: endpoint_ref(name),
            raw_config: json!({"type": "text/javascript", "source": "synced"}),
        };
        let file = |name: &str| workspace_file_in(&tree, "", &endpoint_ref(name));
        let cases: [(&str, Option<&[u8]>, LocalDisposition); 3] = [
            ("clean", Some(b"synced"), LocalDisposition::Removed),
            (
                "edited",
                Some(b"edited"),
                LocalDisposition::Kept("it differs from the last sync"),
            ),
            ("gone", None, LocalDisposition::Absent),
        ];
        for (name, bytes, expected) in cases {
            store.record(&synced(name), "").unwrap();
            if let Some(bytes) = bytes {
                std::fs::create_dir_all(file(name).parent().unwrap()).unwrap();
                std::fs::write(file(name), bytes).unwrap();
            }
            let got = forget_removing_local_in(&store, &tree, "", Kind::IdmEndpoint, name).unwrap();
            assert_eq!(got, expected, "{name}");
            assert_eq!(file(name).exists(), name == "edited", "{name}");
            assert!(
                store.lookup(Kind::IdmEndpoint, name, "").unwrap().is_none(),
                "{name}"
            );
        }
        // The discriminating case: a symlink to a file holding the synced bytes
        // reads as unmodified, and must still not be removed through.
        store.record(&synced("linked"), "").unwrap();
        let target = dir.join("elsewhere.js");
        std::fs::write(&target, b"synced").unwrap();
        std::os::unix::fs::symlink(&target, file("linked")).unwrap();
        assert_eq!(
            forget_removing_local_in(&store, &tree, "", Kind::IdmEndpoint, "linked").unwrap(),
            LocalDisposition::Kept("it is not a plain file")
        );
        assert!(target.exists() && file("linked").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn forget_removing_local_never_deletes_through_a_linked_folder() {
        let dir = tmp();
        let store = store_at(&dir.join("store"));
        let tree = dir.join("tree");
        let reference = endpoint_ref("clean");
        store
            .record(
                &RemoteScript {
                    reference: reference.clone(),
                    raw_config: json!({"type": "text/javascript", "source": "synced"}),
                },
                "",
            )
            .unwrap();
        let file = workspace_file_in(&tree, "", &reference);
        let folder = file.parent().unwrap();
        let elsewhere = dir.join("other-checkout");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join(file.file_name().unwrap()), b"synced").unwrap();
        std::fs::create_dir_all(folder.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&elsewhere, folder).unwrap();
        assert_eq!(
            forget_removing_local_in(&store, &tree, "", Kind::IdmEndpoint, "clean").unwrap(),
            LocalDisposition::Kept("its path leaves the workspace or passes through a symlink")
        );
        assert!(elsewhere.join(file.file_name().unwrap()).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn forget_removing_local_keeps_a_file_outside_the_tree_by_any_route() {
        let synced = |reference: &RemoteRef| RemoteScript {
            reference: reference.clone(),
            raw_config: json!({"type": "text/javascript", "source": "synced"}),
        };
        // A name that walks out through ordinary folders.
        let dir = tmp();
        let store = store_at(&dir.join("store"));
        let tree = dir.join("tree");
        let name = "../../../victim";
        let reference = endpoint_ref(name);
        store.record(&synced(&reference), "").unwrap();
        let file = workspace_file_in(&tree, "", &reference);
        std::fs::create_dir_all(tree.join("idm/endpoint")).unwrap();
        let resolved = dir.join("victim.cjs");
        std::fs::write(&resolved, b"synced").unwrap();
        assert_eq!(
            std::fs::canonicalize(&file).unwrap(),
            std::fs::canonicalize(&resolved).unwrap(),
            "the name must resolve outside the tree for this case to mean anything"
        );
        assert_eq!(
            forget_removing_local_in(&store, &tree, "", Kind::IdmEndpoint, name).unwrap(),
            LocalDisposition::Kept("its path leaves the workspace or passes through a symlink")
        );
        assert!(resolved.exists());
        std::fs::remove_dir_all(dir).unwrap();

        // The tenant tree itself is a link to another checkout.
        let dir = tmp();
        let store = store_at(&dir.join("store"));
        let other = dir.join("other-checkout");
        let tree = dir.join("tree");
        let reference = endpoint_ref("clean");
        store.record(&synced(&reference), "").unwrap();
        let file = workspace_file_in(&other, "", &reference);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"synced").unwrap();
        std::os::unix::fs::symlink(&other, &tree).unwrap();
        assert_eq!(
            forget_removing_local_in(&store, &tree, "", Kind::IdmEndpoint, "clean").unwrap(),
            LocalDisposition::Kept("its path leaves the workspace or passes through a symlink")
        );
        assert!(file.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn forget_removing_local_removes_only_a_library_scripts_own_wrapper() {
        let dir = tmp();
        let store = store_at(&dir.join("store"));
        let tree = dir.join("tree");
        let am = |name: &str, context: &str| RemoteRef {
            context: Some(context.into()),
            ..am_ref(name)
        };
        // (name, context, wrapper is a link, wrapper survives)
        let cases = [
            ("Lib", "LIBRARY", false, false),
            ("Claims", "OIDC_CLAIMS", false, true),
            ("Linked", "LIBRARY", true, true),
        ];
        for (name, context, linked, survives) in cases {
            let reference = am(name, context);
            store
                .record(
                    &RemoteScript {
                        reference: reference.clone(),
                        raw_config: json!({"script": base64::Engine::encode(
                            &base64::engine::general_purpose::STANDARD,
                            "synced"
                        )}),
                    },
                    "alpha",
                )
                .unwrap();
            let file = workspace_file_in(&tree, "alpha", &reference);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, b"synced").unwrap();
            let wrapper = file.with_extension("js");
            let bytes = super::super::am::library_wrapper_contents(name);
            if linked {
                let target = dir.join(format!("{name}-target.js"));
                std::fs::write(&target, &bytes).unwrap();
                std::os::unix::fs::symlink(&target, &wrapper).unwrap();
            } else {
                std::fs::write(&wrapper, &bytes).unwrap();
            }
            assert_eq!(
                forget_removing_local_in(&store, &tree, "alpha", Kind::Am, name).unwrap(),
                LocalDisposition::Removed,
                "{name}"
            );
            assert!(!file.exists(), "{name}");
            assert_eq!(
                std::fs::symlink_metadata(&wrapper).is_ok(),
                survives,
                "{name}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn store_at(dir: &Path) -> SnapshotStore {
        SnapshotStore {
            dir: dir.to_path_buf(),
        }
    }

    fn tmp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aic-sync-store-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn parsed_push_force(flags: &[&str]) -> OperationAndSyntaxCheckForce {
        let cli = crate::cli::Cli::try_parse_from(
            ["aic", "script", "push", "endpoint/confirm-me"]
                .into_iter()
                .chain(flags.iter().copied()),
        )
        .unwrap();
        let Some(crate::cli::Command::Script {
            command: crate::scripts::cli::ScriptCommand::Push { force, .. },
        }) = cli.command
        else {
            panic!("expected script push")
        };
        force
    }

    fn parsed_pull_force(flags: &[&str]) -> crate::cli::force::OperationAndBackupForce {
        let cli = crate::cli::Cli::try_parse_from(
            ["aic", "script", "pull", "endpoint/protected"]
                .into_iter()
                .chain(flags.iter().copied()),
        )
        .unwrap();
        let Some(crate::cli::Command::Script {
            command: crate::scripts::cli::ScriptCommand::Pull { force, .. },
        }) = cli.command
        else {
            panic!("expected script pull")
        };
        force
    }

    fn am_ref(name: &str) -> RemoteRef {
        RemoteRef {
            kind: Kind::Am,
            id: format!("uuid-{name}"),
            name: name.into(),
            context: None,
            is_default: false,
            evaluator_version: None,
        }
    }

    fn endpoint_ref(name: &str) -> RemoteRef {
        RemoteRef {
            kind: Kind::IdmEndpoint,
            id: format!("endpoint/{name}"),
            name: name.into(),
            context: None,
            is_default: false,
            evaluator_version: None,
        }
    }

    fn mapping_ref(name: &str) -> RemoteRef {
        RemoteRef {
            kind: Kind::IdmSyncMapping,
            id: format!("sync/{name}"),
            name: name.into(),
            context: None,
            is_default: false,
            evaluator_version: None,
        }
    }

    fn script(reference: RemoteRef, raw: Value) -> RemoteScript {
        RemoteScript {
            reference,
            raw_config: raw,
        }
    }

    struct FakeSyncIo {
        lists: Mutex<VecDeque<Result<Vec<RemoteRef>>>>,
        fetches: Mutex<VecDeque<Result<RemoteScript>>>,
        writes: Mutex<Vec<RemoteScript>>,
        refusal: Mutex<Option<Refusal>>,
    }

    impl FakeSyncIo {
        fn new(fetches: Vec<Result<RemoteScript>>) -> Self {
            Self {
                lists: Mutex::new(VecDeque::new()),
                fetches: Mutex::new(fetches.into()),
                writes: Mutex::new(Vec::new()),
                refusal: Mutex::new(None),
            }
        }

        fn refusing(fetches: Vec<Result<RemoteScript>>, refusal: Refusal) -> Self {
            Self {
                lists: Mutex::new(VecDeque::new()),
                fetches: Mutex::new(fetches.into()),
                writes: Mutex::new(Vec::new()),
                refusal: Mutex::new(Some(refusal)),
            }
        }

        fn for_pull(reference: RemoteRef, fetched: Result<RemoteScript>) -> Self {
            Self {
                lists: Mutex::new(vec![Ok(vec![reference])].into()),
                fetches: Mutex::new(vec![fetched].into()),
                writes: Mutex::new(Vec::new()),
                refusal: Mutex::new(None),
            }
        }

        fn write_count(&self) -> usize {
            self.writes.lock().unwrap().len()
        }

        fn pending_fetch_count(&self) -> usize {
            self.fetches.lock().unwrap().len()
        }
    }

    /// A whole listing out of a fake's `list` and `fetch`.
    async fn whole_from_fetches(
        io: &impl SyncIo,
        kind: Kind,
        tenant: &str,
        realm: &str,
        wanted: &Wanted<'_>,
    ) -> Result<Vec<RemoteScript>> {
        let mut scripts = Vec::new();
        let listed = io.list(kind, tenant, realm).await?;
        for reference in listed.into_iter().filter(|r| wanted(r)) {
            scripts.push(io.fetch(kind, tenant, realm, &reference.id).await?);
        }
        Ok(scripts)
    }

    impl SyncIo for FakeSyncIo {
        async fn list(&self, _kind: Kind, _tenant: &str, _realm: &str) -> Result<Vec<RemoteRef>> {
            self.lists
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected list")
        }

        async fn list_whole(
            &self,
            kind: Kind,
            tenant: &str,
            realm: &str,
            wanted: &Wanted<'_>,
        ) -> Result<Vec<RemoteScript>> {
            whole_from_fetches(self, kind, tenant, realm, wanted).await
        }

        async fn fetch(
            &self,
            _kind: Kind,
            _tenant: &str,
            _realm: &str,
            _id: &str,
        ) -> Result<RemoteScript> {
            self.fetches
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected fetch")
        }

        async fn write_checked(
            &self,
            _kind: Kind,
            _tenant: &str,
            _realm: &str,
            script: &RemoteScript,
            _confirmed_prod: bool,
            _gate: SyntaxGate,
        ) -> Result<Gated> {
            if let Some(refusal) = self.refusal.lock().unwrap().take() {
                return Ok(Gated::Refused(refusal));
            }
            self.writes.lock().unwrap().push(script.clone());
            Ok(Gated::Written)
        }
    }

    struct FakeCliRuntime {
        store: SnapshotStore,
        workspace: PathBuf,
        io: FakeSyncIo,
        candidates: Vec<Candidate>,
    }

    impl crate::scripts::cli::PushSyncRuntime for FakeCliRuntime {
        fn writable_tenant_for(&self, tenant: Option<String>) -> Result<String> {
            Ok(tenant.unwrap_or_else(|| "tenant".into()))
        }

        fn guard_legacy_workspace(&self, _tenant: &str) -> Result<()> {
            Ok(())
        }

        fn push_candidates(&self, _tenant: &str) -> Result<Vec<Candidate>> {
            Ok(self.candidates.clone())
        }

        async fn push_authorized(
            &self,
            request: PushContext<'_>,
            force: OperationAndSyntaxCheckForce,
            confirmed_prod: bool,
        ) -> Result<PushOutcome> {
            let context = test_context(&self.store, &self.workspace, &self.io, request.tenant);
            push_with(
                &context,
                request,
                PushOptions::from_force(force, confirmed_prod),
            )
            .await
        }

        async fn push_forced(
            &self,
            request: PushContext<'_>,
            force: OperationAndSyntaxCheckForce,
            confirmed_prod: bool,
        ) -> Result<PushOutcome> {
            let context = test_context(&self.store, &self.workspace, &self.io, request.tenant);
            push_with(
                &context,
                request,
                PushOptions::forced(force, confirmed_prod),
            )
            .await
        }

        async fn push_batch_authorized(
            &self,
            tenant: &str,
            candidates: Vec<Candidate>,
            force: OperationAndSyntaxCheckForce,
            confirmed_prod: bool,
        ) -> Vec<(Candidate, Result<PushOutcome>)> {
            let context = test_context(&self.store, &self.workspace, &self.io, tenant);
            push_batch_with(
                &context,
                candidates,
                PushOptions::from_force(force, confirmed_prod),
            )
            .await
        }

        async fn reconcile(
            &self,
            request: PushContext<'_>,
            force: OperationAndSyntaxCheckForce,
            confirmed_prod: bool,
        ) -> Result<ReconcileOutcome> {
            let context = test_context(&self.store, &self.workspace, &self.io, request.tenant);
            reconcile_with(
                &context,
                request,
                PushOptions::from_force(force, confirmed_prod),
            )
            .await
        }

        async fn reconcile_resolved(
            &self,
            request: PushContext<'_>,
            resolution: Resolution,
            force: OperationAndSyntaxCheckForce,
            confirmed_prod: bool,
        ) -> Result<ReconcileOutcome> {
            let context = test_context(&self.store, &self.workspace, &self.io, request.tenant);
            reconcile_resolved_with(
                &context,
                request,
                resolution,
                PushOptions::from_force(force, confirmed_prod),
            )
            .await
        }

        async fn recreate_missing(
            &self,
            request: PushContext<'_>,
            force: OperationAndSyntaxCheckForce,
            confirmed_prod: bool,
        ) -> Result<ReconcileOutcome> {
            let context = test_context(&self.store, &self.workspace, &self.io, request.tenant);
            recreate_missing_with(
                &context,
                request,
                PushOptions::from_force(force, confirmed_prod),
            )
            .await
        }

        fn workspace_update_hint(&self, _tenant: &str) -> Result<()> {
            Ok(())
        }
    }

    fn test_context<'a, I>(
        store: &'a SnapshotStore,
        workspace_tree: &'a Path,
        io: &'a I,
        tenant: &'a str,
    ) -> SyncContext<'a, I> {
        SyncContext {
            store,
            workspace_tree,
            io,
            tenant,
        }
    }

    fn push_options(force_operation: bool, gate: SyntaxGate) -> PushOptions {
        PushOptions {
            force_operation,
            confirmed_prod: false,
            gate,
        }
    }

    fn test_request(reference: &RemoteRef) -> PushContext<'_> {
        PushContext::new("tenant", "alpha", reference.kind, &reference.name)
    }

    fn endpoint_script(reference: &RemoteRef, source: &str, marker: &str) -> RemoteScript {
        script(
            reference.clone(),
            json!({
                "_id": reference.id,
                "type": "text/javascript",
                "source": source,
                "serverMarker": marker,
            }),
        )
    }

    fn mapping_script(reference: &RemoteRef, source: &str) -> RemoteScript {
        script(
            reference.clone(),
            json!({"_id": reference.id, "type": "text/javascript", "source": source}),
        )
    }

    fn push_fixture(snapshot: &str, local: &str) -> (PathBuf, SnapshotStore, PathBuf, RemoteRef) {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let reference = endpoint_ref("confirm-me");
        store
            .record(&endpoint_script(&reference, snapshot, "snapshot"), "alpha")
            .unwrap();
        let local_path = workspace_file_in(&workspace, "alpha", &reference);
        std::fs::create_dir_all(local_path.parent().unwrap()).unwrap();
        std::fs::write(&local_path, local).unwrap();
        (dir, store, workspace, reference)
    }

    fn snapshot_bytes(store: &SnapshotStore, reference: &RemoteRef) -> (Vec<u8>, Vec<u8>) {
        (
            std::fs::read(store.manifest_path()).unwrap(),
            std::fs::read(store.config_path(reference, "alpha")).unwrap(),
        )
    }

    async fn prepared_fixture(
        snapshot: Option<&str>,
        local: Option<&str>,
        remote: &str,
        malformed_snapshot: bool,
    ) -> (PathBuf, PullPlan) {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let reference = endpoint_ref("protected");
        if let Some(snapshot) = snapshot {
            store
                .record(&endpoint_script(&reference, snapshot, "snapshot"), "alpha")
                .unwrap();
        }
        if malformed_snapshot {
            let path = store.config_path(&reference, "alpha");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"not json").unwrap();
        }
        if let Some(local) = local {
            let path = workspace_file_in(&workspace, "alpha", &reference);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, local).unwrap();
        }
        let io = FakeSyncIo::for_pull(
            reference.clone(),
            Ok(endpoint_script(&reference, remote, "remote")),
        );
        let plan = prepare_pull_with(
            &store,
            &workspace,
            &io,
            "tenant",
            vec![PullTarget {
                realm: "alpha".into(),
                kind: Kind::IdmEndpoint,
                selector: Selector::Name(reference.name),
            }],
        )
        .await
        .unwrap();
        (dir, plan)
    }

    #[tokio::test]
    async fn protected_pull_preflight_follows_the_content_matrix() {
        for (snapshot, local, remote, malformed, protected) in [
            (None, None, "remote", false, false),
            (None, Some("remote"), "remote", false, false),
            (Some("old"), Some("old"), "remote", false, false),
            (Some("old"), Some("edited"), "remote", false, true),
            (None, Some("edited"), "remote", false, true),
            (None, Some("edited"), "remote", true, true),
        ] {
            let (dir, plan) = prepared_fixture(snapshot, local, remote, malformed).await;
            assert_eq!(!plan.protected_refs().is_empty(), protected);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn unmodified_only_keeps_tracked_untouched_scripts_and_installs_them() {
        use UnmodifiedSkip::*;
        for (snapshot, local, malformed, skip) in [
            // Untouched since the last sync: the case this exists for.
            (Some("old"), Some("old"), false, None),
            // Already the tenant's copy; only the snapshot moves.
            (Some("old"), Some("remote"), false, None),
            (Some("old"), Some("edited"), false, Some(LocallyModified)),
            (Some("old"), None, false, Some(Untracked)),
            // Equal to the tenant but never synced: pulling would adopt it.
            (None, Some("remote"), false, Some(Untracked)),
            (None, Some("old"), true, Some(Untracked)),
        ] {
            let (dir, mut plan) = prepared_fixture(snapshot, local, "remote", malformed).await;
            let skipped = plan.retain_unmodified();
            assert_eq!(
                skipped.first().map(|(_, reason)| *reason),
                skip,
                "{snapshot:?} {local:?}"
            );
            assert!(plan.protected_refs().is_empty());
            let outcomes = plan.install(false).unwrap();
            assert_eq!(outcomes.len(), usize::from(skip.is_none()));
            let path = workspace_file_in(&dir.join("workspace"), "", &endpoint_ref("protected"));
            let expected = if skip.is_none() {
                Some("remote")
            } else {
                local
            };
            assert_eq!(
                std::fs::read(&path).ok().as_deref(),
                expected.map(str::as_bytes)
            );
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn protected_pull_plan_backs_up_and_rechecks_before_any_install() {
        let (dir, plan) = prepared_fixture(Some("old"), Some("edited"), "remote", false).await;
        let outcomes = plan.install(false).unwrap();
        let PullStatus::LocalBackedUp(path) = &outcomes[0].status else {
            panic!("expected backup")
        };
        assert_eq!(std::fs::read(path).unwrap(), b"edited");
        std::fs::remove_dir_all(dir).unwrap();

        let (dir, plan) = prepared_fixture(Some("old"), Some("edited"), "remote", false).await;
        let entry = &plan.entries[0];
        let local_path =
            workspace_file_in(&plan.workspace_tree, &entry.realm, &entry.script.reference);
        std::fs::write(&local_path, b"newer edit").unwrap();
        let error = plan.install(false).unwrap_err();
        assert!(error.installed().is_empty());
        assert!(error.to_string().contains("0 of 1 scripts installed"));
        assert_eq!(std::fs::read(local_path).unwrap(), b"newer edit");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn parsed_backup_permission_controls_the_real_pull_installer() {
        // Regression: `--force=backup` parsed correctly but no test reached
        // the condition that suppresses backup creation.
        for (flags, expect_backup) in [(&[][..], true), (&["--force=backup"][..], false)] {
            let force = parsed_pull_force(flags);
            let (dir, plan) = prepared_fixture(Some("old"), Some("edited"), "remote", false).await;
            let source_path =
                workspace_file_in(&dir.join("workspace"), "", &endpoint_ref("protected"));
            let outcomes = plan.install(force.backup()).unwrap();

            assert_eq!(std::fs::read(source_path).unwrap(), b"remote");
            assert_eq!(
                matches!(outcomes[0].status, PullStatus::LocalBackedUp(_)),
                expect_backup
            );
            assert_eq!(dir.join(".aic-sync/backups").exists(), expect_backup);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn pull_batch_reports_completed_entries_when_a_later_local_recheck_fails() {
        // Regression: `collect()` returned only the second entry's error after
        // the first entry and its snapshot had already been replaced.
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let one = endpoint_ref("One");
        let two = endpoint_ref("Two");
        for (reference, source) in [(&one, "local one"), (&two, "local two")] {
            store
                .record(&endpoint_script(reference, "old", "snapshot"), "")
                .unwrap();
            let path = workspace_file_in(&workspace, "", reference);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, source).unwrap();
        }
        let plan = PullPlan {
            store,
            workspace_tree: workspace.clone(),
            entries: vec![
                PreparedPull {
                    tracked_id: Some(one.id.clone()),
                    realm: String::new(),
                    script: endpoint_script(&one, "remote one", "remote"),
                    remote_source: b"remote one".to_vec(),
                    local: Some(b"local one".to_vec()),
                    snapshot: Some(b"old".to_vec()),
                    protected: true,
                },
                PreparedPull {
                    tracked_id: Some(two.id.clone()),
                    realm: String::new(),
                    script: endpoint_script(&two, "remote two", "remote"),
                    remote_source: b"remote two".to_vec(),
                    local: Some(b"local two".to_vec()),
                    snapshot: Some(b"old".to_vec()),
                    protected: true,
                },
            ],
        };
        let second_path = workspace_file_in(&workspace, "", &two);
        let error = plan
            .install_with(true, |index, _| {
                if index == 1 {
                    std::fs::write(&second_path, b"newer edit").unwrap();
                }
            })
            .unwrap_err();

        assert_eq!(
            error
                .installed()
                .iter()
                .map(|outcome| outcome.name.as_str())
                .collect::<Vec<_>>(),
            ["One"]
        );
        assert!(
            error
                .to_string()
                .contains("1 of 2 scripts installed, then failed on endpoint/Two"),
            "{error}"
        );
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "", &one)).unwrap(),
            b"remote one"
        );
        let reopened = store_at(&dir.join(".aic-sync"));
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&reopened.load_config(&one, "").unwrap().unwrap())
                .unwrap(),
            b"remote one"
        );
        assert_eq!(std::fs::read(&second_path).unwrap(), b"newer edit");
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&reopened.load_config(&two, "").unwrap().unwrap())
                .unwrap(),
            b"old"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A tenant whose replies arrive out of order: script `n` of `count` answers
    /// after `count - n` ticks. `failing` answers with a 500 instead.
    struct StaggeredIo<'a> {
        names: Vec<String>,
        failing: Option<&'static str>,
        unscripted: Option<&'static str>,
        after_reply: Option<&'a dyn Fn(&str)>,
        in_flight: Mutex<(usize, usize)>,
        /// Ids read singly rather than from the listing.
        fetched: Mutex<Vec<String>>,
    }

    impl StaggeredIo<'_> {
        fn new(count: usize, failing: Option<&'static str>) -> Self {
            Self {
                names: (0..count).map(|n| format!("s{n:02}")).collect(),
                failing,
                unscripted: None,
                after_reply: None,
                in_flight: Mutex::new((0, 0)),
                fetched: Mutex::default(),
            }
        }

        async fn answer(&self, id: &str) -> Result<RemoteScript> {
            let index = self
                .names
                .iter()
                .position(|name| endpoint_ref(name).id == id)
                .ok_or_else(|| Error::Api {
                    status: 404,
                    body: id.to_owned(),
                })?;
            {
                let mut counts = self.in_flight.lock().unwrap();
                counts.0 += 1;
                counts.1 = counts.1.max(counts.0);
            }
            let ticks = (self.names.len() - index) as u64;
            tokio::time::sleep(std::time::Duration::from_millis(ticks)).await;
            self.in_flight.lock().unwrap().0 -= 1;
            let name = &self.names[index];
            if self.failing == Some(name.as_str()) {
                return Err(Error::Api {
                    status: 500,
                    body: name.clone(),
                });
            }
            let mut script = endpoint_script(&endpoint_ref(name), name, "remote");
            if self.unscripted == Some(name.as_str()) {
                script.raw_config = serde_json::json!({ "_id": script.reference.id });
            }
            if let Some(after_reply) = self.after_reply {
                after_reply(name);
            }
            Ok(script)
        }

        fn peak(&self) -> usize {
            self.in_flight.lock().unwrap().1
        }
    }

    impl SyncIo for StaggeredIo<'_> {
        async fn list(&self, _: Kind, _: &str, _: &str) -> Result<Vec<RemoteRef>> {
            Ok(self.names.iter().map(|name| endpoint_ref(name)).collect())
        }

        async fn list_whole(
            &self,
            kind: Kind,
            tenant: &str,
            realm: &str,
            wanted: &Wanted<'_>,
        ) -> Result<Vec<RemoteScript>> {
            let mut scripts = Vec::new();
            for reference in self.list(kind, tenant, realm).await? {
                if wanted(&reference) {
                    scripts.push(self.answer(&reference.id).await?);
                }
            }
            Ok(scripts)
        }

        async fn fetch(&self, _: Kind, _: &str, _: &str, id: &str) -> Result<RemoteScript> {
            self.fetched.lock().unwrap().push(id.to_owned());
            self.answer(id).await
        }

        async fn write_checked(
            &self,
            _: Kind,
            _: &str,
            _: &str,
            _: &RemoteScript,
            _: bool,
            _: SyntaxGate,
        ) -> Result<Gated> {
            unreachable!("a read-only test")
        }
    }

    fn every_endpoint() -> PullTarget {
        PullTarget {
            realm: String::new(),
            kind: Kind::IdmEndpoint,
            selector: Selector::All,
        }
    }

    #[tokio::test]
    async fn status_of_many_scripts_uses_the_listing_and_reads_a_missing_one_itself() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let count = FETCH_CONCURRENCY + 2;

        let io = StaggeredIo::new(count, None);
        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        let planned: Vec<_> = plan
            .entries
            .iter()
            .map(|entry| entry.script.reference.name.clone())
            .collect();
        assert_eq!(planned, io.names);
        plan.install(false).unwrap();

        // The last one has been deleted from the tenant since.
        let io = StaggeredIo::new(count - 1, None);
        let result = status_with(&store, &workspace, &io, "sandbox", None, StatusFilter::All)
            .await
            .unwrap();
        let states: Vec<_> = result
            .entries
            .iter()
            .map(|entry| (entry.name.clone(), entry.state.clone()))
            .collect();
        let expected: Vec<_> = planned
            .iter()
            .map(|name| {
                let state = if io.names.contains(name) {
                    ScriptState::InSync
                } else {
                    ScriptState::RemoteMissing
                };
                (name.clone(), state)
            })
            .collect();
        assert_eq!(states, expected);
        let missing = endpoint_ref(planned.last().unwrap()).id;
        assert_eq!(*io.fetched.lock().unwrap(), [missing]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn status_of_a_few_scripts_reads_them_together() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let io = StaggeredIo::new(FETCH_CONCURRENCY, None);
        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        plan.install(false).unwrap();

        let io = StaggeredIo::new(FETCH_CONCURRENCY, None);
        status_with(&store, &workspace, &io, "sandbox", None, StatusFilter::All)
            .await
            .unwrap();
        assert_eq!(io.peak(), FETCH_CONCURRENCY);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_script_pushed_while_a_bulk_pull_reads_keeps_the_pushed_version() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let pushed = endpoint_ref("s01");
        let path = workspace_file_in(&workspace, "", &pushed);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "s01").unwrap();
        store
            .record(&endpoint_script(&pushed, "s01", "snapshot"), "")
            .unwrap();
        // The push lands after the tenant answered with the old version.
        let push = |name: &str| {
            if name == "s01" {
                std::fs::write(&path, "pushed").unwrap();
                store
                    .record(&endpoint_script(&pushed, "pushed", "snapshot"), "")
                    .unwrap();
            }
        };
        let io = StaggeredIo {
            after_reply: Some(&push),
            ..StaggeredIo::new(3, None)
        };

        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        let error = plan.install(false).unwrap_err();

        assert!(error.installed.is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), b"pushed");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_listed_script_without_a_source_fails_the_pull() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let io = StaggeredIo {
            unscripted: Some("s01"),
            ..StaggeredIo::new(3, None)
        };

        let error = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .map(|_| ())
            .unwrap_err();

        assert!(matches!(error, Error::Config(_)), "{error}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_first_pull_that_stops_partway_tracks_what_it_installed() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let io = StaggeredIo::new(3, None);
        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        let blocked = workspace_file_in(&workspace, "", &endpoint_ref("s02"));

        plan.install_with(false, |index, _| {
            if index == 2 {
                std::fs::write(&blocked, "a new file").unwrap();
            }
        })
        .unwrap_err();

        let tracked: Vec<_> = store
            .load_manifest()
            .unwrap()
            .into_iter()
            .map(|entry| entry.reference.name)
            .collect();
        assert_eq!(tracked, ["s00", "s01"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// `count` endpoints pulled into a new workspace.
    async fn pulled_endpoints(count: usize) -> (PathBuf, SnapshotStore, PathBuf) {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let io = StaggeredIo::new(count, None);
        prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap()
            .install(false)
            .unwrap();
        (dir, store, workspace)
    }

    #[tokio::test]
    async fn status_reads_the_workspace_before_it_asks_for_the_listing() {
        let count = FETCH_CONCURRENCY + 1;
        let (dir, store, workspace) = pulled_endpoints(count).await;
        let path = workspace_file_in(&workspace, "", &endpoint_ref("s00"));
        std::fs::write(&path, "edit").unwrap();
        // The edit is reverted once the tenant has answered.
        let revert = |_: &str| std::fs::write(&path, "s00").unwrap();
        let io = StaggeredIo {
            after_reply: Some(&revert),
            ..StaggeredIo::new(count, None)
        };
        let status = status_with(&store, &workspace, &io, "sandbox", None, StatusFilter::All)
            .await
            .unwrap();
        assert_eq!(status.entries[0].state, ScriptState::LocallyModified);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn status_needs_no_tenant_when_no_local_file_is_left() {
        let count = FETCH_CONCURRENCY + 1;
        let (dir, store, workspace) = pulled_endpoints(count).await;
        std::fs::remove_dir_all(&workspace).unwrap();
        let io = StaggeredIo::new(count, Some("s00"));
        let status = status_with(&store, &workspace, &io, "sandbox", None, StatusFilter::All)
            .await
            .unwrap();
        assert_eq!(status.entries.len(), count);
        assert!(
            status
                .entries
                .iter()
                .all(|entry| entry.state == ScriptState::LocalMissing)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn snapshots_behind_a_linked_folder_are_still_read() {
        let (dir, store, workspace) = pulled_endpoints(1).await;
        let configs = dir.join(".aic-sync/configs");
        std::fs::rename(&configs, dir.join("moved")).unwrap();
        std::os::unix::fs::symlink(dir.join("moved"), &configs).unwrap();
        let folder = dir.join("moved/idm");
        std::fs::rename(&folder, dir.join("moved-idm")).unwrap();
        std::os::unix::fs::symlink(dir.join("moved-idm"), &folder).unwrap();
        // Links back up do not multiply the walk.
        for name in ["up", "up-too"] {
            std::os::unix::fs::symlink(dir.join("moved-idm"), dir.join("moved-idm").join(name))
                .unwrap();
        }
        assert_eq!(store.snapshots().len(), 1);

        let io = StaggeredIo::new(1, None);
        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        // The pull itself needs only the listing.
        assert!(io.fetched.lock().unwrap().is_empty());
        assert_eq!(plan.entries[0].snapshot.as_deref(), Some(&b"s00"[..]));
        plan.install(false).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_pull_does_not_restore_an_id_another_pull_replaced() {
        let (dir, store, workspace) = pulled_endpoints(1).await;
        let io = StaggeredIo::new(1, None);
        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        // Another pull finds the same name and source under a new id meanwhile.
        let mut recreated = endpoint_script(&endpoint_ref("s00"), "s00", "remote");
        recreated.reference.id = "endpoint/recreated".to_owned();
        store.record(&recreated, "").unwrap();

        plan.install(false).unwrap_err();

        let manifest = store.load_manifest().unwrap();
        assert_eq!(manifest[0].reference.id, "endpoint/recreated");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_pull_that_cannot_be_recorded_names_what_it_replaced() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let remote = endpoint_script(&endpoint_ref("s00"), "new", "remote");
        let source = workspace_file_in(&workspace, "", &remote.reference);
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "old").unwrap();
        std::fs::create_dir_all(dir.join(".aic-sync/manifest.json.lock")).unwrap();

        let error = install_remote(
            &store,
            &workspace,
            "",
            &remote,
            b"new",
            LocalExpectation::Any,
            false,
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("was replaced"), "{error}");
        assert!(error.contains("previous file kept at"), "{error}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_pull_does_not_write_a_supporting_file_through_a_link() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let remote = script(am_ref("A"), serde_json::json!({"script": "bmV3"}));
        let (rel, _) = remote
            .reference
            .kind
            .extra_files(&remote.reference, "alpha")
            .into_iter()
            .next()
            .unwrap();
        let link = workspace.join(rel);
        let other = dir.join("edited.cjs");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::fs::write(&other, "edited").unwrap();
        std::os::unix::fs::symlink(&other, &link).unwrap();

        let error = install_remote(
            &store,
            &workspace,
            "alpha",
            &remote,
            b"new",
            LocalExpectation::Any,
            false,
        )
        .unwrap_err();

        assert!(error.to_string().contains("is a link"), "{error}");
        assert_eq!(std::fs::read(&other).unwrap(), b"edited");
        assert!(!workspace_file_in(&workspace, "alpha", &remote.reference).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_pull_that_cannot_write_its_supporting_files_leaves_the_source() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let remote = script(am_ref("A"), serde_json::json!({"script": "Yg=="}));
        let source = workspace_file_in(&workspace, "alpha", &remote.reference);
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "a").unwrap();
        let (supporting, _) = remote
            .reference
            .kind
            .extra_files(&remote.reference, "alpha")[0]
            .clone();
        std::fs::create_dir_all(workspace.join(supporting)).unwrap();

        install_remote(
            &store,
            &workspace,
            "alpha",
            &remote,
            b"b",
            LocalExpectation::Any,
            true,
        )
        .unwrap_err();

        assert_eq!(std::fs::read(&source).unwrap(), b"a");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn an_edit_pushed_during_the_listing_stops_even_a_forced_install() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let pushed = endpoint_ref("s00");
        let path = workspace_file_in(&workspace, "", &pushed);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "edit").unwrap();
        store
            .record(&endpoint_script(&pushed, "s00", "snapshot"), "")
            .unwrap();
        // The push leaves the file as it was and moves only the snapshot.
        let push = |_: &str| {
            store
                .record(&endpoint_script(&pushed, "edit", "snapshot"), "")
                .unwrap();
        };
        let io = StaggeredIo {
            after_reply: Some(&push),
            ..StaggeredIo::new(1, None)
        };

        let plan = prepare_pull_with(&store, &workspace, &io, "sandbox", vec![every_endpoint()])
            .await
            .unwrap();
        assert_eq!(plan.protected_refs(), ["endpoint/s00"]);
        plan.install(false).unwrap_err();

        assert_eq!(std::fs::read(&path).unwrap(), b"edit");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn bulk_pull_preflight_names_every_protected_script() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let one = endpoint_ref("One");
        let two = endpoint_ref("Two");
        for reference in [&one, &two] {
            let path = workspace_file_in(&workspace, "alpha", reference);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"local edit").unwrap();
        }
        let io = FakeSyncIo {
            lists: Mutex::new(vec![Ok(vec![one.clone(), two.clone()])].into()),
            fetches: Mutex::new(
                vec![
                    Ok(endpoint_script(&one, "remote one", "remote")),
                    Ok(endpoint_script(&two, "remote two", "remote")),
                ]
                .into(),
            ),
            writes: Mutex::new(Vec::new()),
            refusal: Mutex::new(None),
        };
        let plan = prepare_pull_with(
            &store,
            &workspace,
            &io,
            "tenant",
            vec![PullTarget {
                realm: "alpha".into(),
                kind: Kind::IdmEndpoint,
                selector: Selector::All,
            }],
        )
        .await
        .unwrap();

        assert_eq!(plan.protected_refs(), ["endpoint/One", "endpoint/Two"]);
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &one)).unwrap(),
            b"local edit"
        );
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &two)).unwrap(),
            b"local edit"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn mapping_prefix_pull_preflights_the_whole_mapping_without_installing() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let one = mapping_ref("map.onCreate");
        let two = mapping_ref("map.transform.name");
        let other = mapping_ref("other.onCreate");
        for reference in [&one, &two] {
            let path = workspace_file_in(&workspace, "", reference);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"local edit").unwrap();
        }
        let io = FakeSyncIo {
            lists: Mutex::new(vec![Ok(vec![one.clone(), other.clone(), two.clone()])].into()),
            fetches: Mutex::new(
                vec![
                    Ok(mapping_script(&one, "remote one")),
                    Ok(mapping_script(&two, "remote two")),
                ]
                .into(),
            ),
            writes: Mutex::new(Vec::new()),
            refusal: Mutex::new(None),
        };

        let plan = prepare_pull_with(
            &store,
            &workspace,
            &io,
            "tenant",
            vec![PullTarget {
                realm: String::new(),
                kind: Kind::IdmSyncMapping,
                selector: Selector::Prefix("map.".into()),
            }],
        )
        .await
        .unwrap();

        assert_eq!(
            plan.protected_refs(),
            ["sync/map.onCreate", "sync/map.transform.name"]
        );
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "", &one)).unwrap(),
            b"local edit"
        );
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "", &two)).unwrap(),
            b"local edit"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn push_does_not_advance_snapshot_when_accepted_write_reads_back_different() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let before = snapshot_bytes(&store, &reference);
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "before-write")),
            Ok(endpoint_script(&reference, "still old", "after-write")),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(
            outcome,
            PushOutcome::NotConfirmed(ConfirmationFailure::Mismatch)
        ));
        assert_eq!(io.write_count(), 1);
        assert_eq!(snapshot_bytes(&store, &reference), before);
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"local edit"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reconcile_does_not_advance_snapshot_when_accepted_write_reads_back_different() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let before = snapshot_bytes(&store, &reference);
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "before-write")),
            Ok(endpoint_script(&reference, "still old", "after-write")),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = reconcile_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(
            outcome,
            ReconcileOutcome::NotConfirmed(ConfirmationFailure::Mismatch)
        ));
        assert_eq!(io.write_count(), 1);
        assert_eq!(snapshot_bytes(&store, &reference), before);
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"local edit"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn confirmed_push_records_the_fetched_config_not_the_submitted_config() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let confirmed = endpoint_script(&reference, "local edit", "canonical-from-server");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "before-write")),
            Ok(confirmed.clone()),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, PushOutcome::Pushed));
        assert_eq!(
            store.load_config(&reference, "alpha").unwrap(),
            Some(confirmed.raw_config)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn confirmed_reconcile_records_the_fetched_config_not_the_submitted_config() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let confirmed = endpoint_script(&reference, "local edit", "canonical-from-server");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "before-write")),
            Ok(confirmed.clone()),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = reconcile_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, ReconcileOutcome::Pushed));
        assert_eq!(
            store.load_config(&reference, "alpha").unwrap(),
            Some(confirmed.raw_config)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn push_confirmation_fetch_failure_leaves_snapshot_and_local_untouched() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let before = snapshot_bytes(&store, &reference);
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "before-write")),
            Err(Error::Api {
                status: 503,
                body: "confirmation unavailable".into(),
            }),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        let PushOutcome::NotConfirmed(reason) = outcome else {
            panic!("expected failed confirmation")
        };
        assert!(matches!(reason, ConfirmationFailure::Failed(_)));
        assert!(reason.message().contains("confirmation failed"));
        assert_eq!(snapshot_bytes(&store, &reference), before);
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"local edit"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reconcile_confirmation_decode_failure_leaves_snapshot_and_local_untouched() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let before = snapshot_bytes(&store, &reference);
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "before-write")),
            Ok(script(reference.clone(), json!({"_id": reference.id}))),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = reconcile_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        let ReconcileOutcome::NotConfirmed(reason) = outcome else {
            panic!("expected failed confirmation")
        };
        assert!(matches!(reason, ConfirmationFailure::Failed(_)));
        assert!(reason.message().contains("confirmation failed"));
        assert_eq!(snapshot_bytes(&store, &reference), before);
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"local edit"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn content_conflict_still_blocks_without_writing() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let before = snapshot_bytes(&store, &reference);
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(
            &reference,
            "remote edit",
            "metadata",
        ))]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, PushOutcome::Conflict(_)));
        assert_eq!(io.write_count(), 0);
        assert_eq!(snapshot_bytes(&store, &reference), before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn metadata_only_remote_drift_does_not_create_a_content_conflict() {
        let (dir, store, workspace, reference) = push_fixture("old", "local edit");
        let confirmed = endpoint_script(&reference, "local edit", "server-normalised");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "old", "metadata-drifted")),
            Ok(confirmed),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, PushOutcome::Pushed));
        assert_eq!(io.write_count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn force_pushes_when_local_equals_a_poisoned_snapshot() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "remote", "before-write")),
            Ok(endpoint_script(&reference, "local", "confirmed")),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            PushOptions::from_force(parsed_push_force(&["--force"]), false),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, PushOutcome::Pushed));
        assert_eq!(io.write_count(), 1);
        let written = io.writes.lock().unwrap();
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&written[0].raw_config)
                .unwrap(),
            b"local"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn parsed_script_push_force_reaches_poisoned_snapshot_convergence() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "remote", "before-write")),
            Ok(endpoint_script(&reference, "local", "confirmed")),
        ]);
        let runtime = FakeCliRuntime {
            store,
            workspace,
            io,
            candidates: Vec::new(),
        };
        let cli = crate::cli::Cli::try_parse_from([
            "aic",
            "script",
            "push",
            "endpoint/confirm-me",
            "--tenant",
            "tenant",
            "--force",
            "--force=syntax-check",
        ])
        .unwrap();

        crate::cli::dispatch(cli.command, &runtime).await.unwrap();

        assert_eq!(runtime.io.write_count(), 1);
        let written = runtime.io.writes.lock().unwrap();
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&written[0].raw_config)
                .unwrap(),
            b"local"
        );
        drop(written);
        assert_eq!(
            runtime.store.pull_snapshot_source(&reference, "").unwrap(),
            Some(b"local".to_vec())
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn parsed_script_sync_force_reaches_resolved_local_convergence() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "remote", "before-write")),
            Ok(endpoint_script(&reference, "local", "confirmed")),
        ]);
        let runtime = FakeCliRuntime {
            store,
            workspace,
            io,
            candidates: vec![Candidate {
                kind: Kind::IdmEndpoint,
                realm: None,
                name: reference.name.clone(),
                local: LocalState::Clean,
                is_default: false,
                context: None,
                evaluator_version: None,
            }],
        };
        let cli = crate::cli::Cli::try_parse_from([
            "aic",
            "script",
            "sync",
            "endpoint/confirm-me",
            "--tenant",
            "tenant",
            "--resolve",
            "local",
            "--force",
            "--force=syntax-check",
        ])
        .unwrap();

        crate::cli::dispatch(cli.command, &runtime).await.unwrap();

        assert_eq!(runtime.io.write_count(), 1);
        let written = runtime.io.writes.lock().unwrap();
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&written[0].raw_config)
                .unwrap(),
            b"local"
        );
        drop(written);
        assert_eq!(
            runtime.store.pull_snapshot_source(&reference, "").unwrap(),
            Some(b"local".to_vec())
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn forced_batch_pushes_and_confirms_a_clean_poisoned_snapshot_entry() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "remote", "before-write")),
            Ok(endpoint_script(&reference, "local", "confirmed")),
        ]);
        let force = parsed_push_force(&["--force"]);
        let selected = push_batch_candidates(
            vec![Candidate {
                kind: reference.kind,
                realm: None,
                name: reference.name.clone(),
                local: LocalState::Clean,
                is_default: false,
                context: None,
                evaluator_version: None,
            }],
            force.operation(),
        );

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcomes =
            push_batch_with(&context, selected, PushOptions::from_force(force, false)).await;

        assert_eq!(outcomes.len(), 1);
        assert!(matches!(&outcomes[0].1, Ok(PushOutcome::Pushed)));
        assert_eq!(io.write_count(), 1);
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&store.load_config(&reference, "alpha").unwrap().unwrap())
                .unwrap(),
            b"local"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn force_avoids_put_and_refreshes_snapshot_when_remote_matches_local() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let remote = endpoint_script(&reference, "local", "fresh-remote-metadata");
        let io = FakeSyncIo::new(vec![Ok(remote.clone())]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(true, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, PushOutcome::AlreadyInSync));
        assert_eq!(io.write_count(), 0);
        assert_eq!(
            store.load_config(&reference, "alpha").unwrap(),
            Some(remote.raw_config)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn force_still_honours_syntax_refusal_without_advancing_snapshot() {
        use crate::scripts::syntax::SyntaxError;

        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let before = snapshot_bytes(&store, &reference);
        let refusal = Refusal::Rejected(vec![SyntaxError {
            line: Some(1),
            column: Some(2),
            message: "broken".into(),
        }]);
        let io = FakeSyncIo::refusing(
            vec![Ok(endpoint_script(&reference, "remote", "before-write"))],
            refusal,
        );

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = push_with(
            &context,
            test_request(&reference),
            push_options(true, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, PushOutcome::Refused { .. }));
        assert_eq!(io.write_count(), 0);
        assert_eq!(snapshot_bytes(&store, &reference), before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn ordinary_pull_backs_up_poisoned_snapshot_source_before_replacing_it() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::for_pull(
            reference.clone(),
            Ok(endpoint_script(&reference, "remote", "fresh")),
        );

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcomes = pull_with(
            &context,
            "alpha",
            Kind::IdmEndpoint,
            &Selector::Name(reference.name.clone()),
            false,
        )
        .await
        .unwrap();

        let PullStatus::LocalBackedUp(path) = &outcomes[0].status else {
            panic!("expected protected replacement")
        };
        assert_eq!(std::fs::read(path).unwrap(), b"local");
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"remote"
        );
        assert_eq!(
            Kind::IdmEndpoint
                .decode_source(&store.load_config(&reference, "alpha").unwrap().unwrap())
                .unwrap(),
            b"remote"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn unchanged_pull_repairs_missing_and_stale_supporting_files() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let mut reference = am_ref("SupportFiles");
        reference.context = Some("LIBRARY".into());
        reference.evaluator_version = Some("2.0".into());
        let mut raw = json!({
            "_id": reference.id,
            "name": reference.name,
            "context": "LIBRARY",
            "evaluatorVersion": "2.0",
            "language": "JAVASCRIPT"
        });
        Kind::Am.encode_source(&mut raw, b"same source").unwrap();
        let remote = script(reference.clone(), raw);
        store.record(&remote, "alpha").unwrap();

        let source_path = workspace_file_in(&workspace, "alpha", &reference);
        std::fs::create_dir_all(source_path.parent().unwrap()).unwrap();
        std::fs::write(&source_path, b"same source").unwrap();
        let supporting = Kind::Am.extra_files(&reference, "alpha");
        assert_eq!(supporting.len(), 2);
        let stale_path = workspace.join(&supporting[0].0);
        std::fs::write(&stale_path, b"stale").unwrap();
        let missing_path = workspace.join(&supporting[1].0);
        assert!(!missing_path.exists());

        let io = FakeSyncIo::for_pull(reference.clone(), Ok(remote));
        let context = test_context(&store, &workspace, &io, "tenant");
        let outcomes = pull_with(
            &context,
            "alpha",
            Kind::Am,
            &Selector::Name(reference.name.clone()),
            false,
        )
        .await
        .unwrap();

        assert_eq!(outcomes[0].status, PullStatus::Unchanged);
        assert_eq!(std::fs::read(&source_path).unwrap(), b"same source");
        assert_eq!(
            std::fs::read_to_string(stale_path).unwrap(),
            supporting[0].1
        );
        assert_eq!(
            std::fs::read_to_string(missing_path).unwrap(),
            supporting[1].1
        );
        assert!(!store.backups_dir().exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn direct_pull_backup_bypass_remains_explicit() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::for_pull(
            reference.clone(),
            Ok(endpoint_script(&reference, "remote", "fresh")),
        );

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcomes = pull_with(
            &context,
            "alpha",
            Kind::IdmEndpoint,
            &Selector::Name(reference.name.clone()),
            true,
        )
        .await
        .unwrap();

        assert_eq!(outcomes[0].status, PullStatus::Updated);
        assert!(!store.backups_dir().exists());
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"remote"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn ordinary_reconcile_backs_up_poisoned_snapshot_source_before_pull() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(&reference, "remote", "fresh"))]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = reconcile_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        let ReconcileOutcome::Pulled(PullStatus::LocalBackedUp(path)) = outcome else {
            panic!("expected protected reconcile pull")
        };
        assert_eq!(std::fs::read(path).unwrap(), b"local");
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"remote"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn resolve_local_pushes_a_poisoned_snapshot_and_never_replaces_local() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![
            Ok(endpoint_script(&reference, "remote", "before")),
            Ok(endpoint_script(&reference, "local", "confirmed")),
        ]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = reconcile_resolved_with(
            &context,
            test_request(&reference),
            Resolution::Local,
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, ReconcileOutcome::Pushed));
        assert_eq!(io.write_count(), 1);
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"local"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_script_renamed_on_the_tenant_is_never_pushed_to() {
        #[derive(Debug, Clone, Copy)]
        enum Verb {
            Push,
            Reconcile,
            ResolveLocal,
        }
        use base64::Engine as _;
        let am_script = |reference: &RemoteRef, source: &str| {
            let encoded = base64::engine::general_purpose::STANDARD.encode(source);
            script(
                reference.clone(),
                json!({ "_id": reference.id, "name": reference.name, "script": encoded }),
            )
        };
        let edited = [
            (Verb::Push, false),
            (Verb::Push, true),
            (Verb::Reconcile, false),
            (Verb::ResolveLocal, true),
        ];
        // Only a forced verb asks the tenant about a file with no local edits.
        let clean = [(Verb::Push, true), (Verb::ResolveLocal, true)];
        // The name decides, whether the tenant's source is the snapshot's, a
        // third version, or already the local one.
        let cases = [
            ("edit", "old", &edited[..]),
            ("edit", "drifted", &edited[..]),
            ("edit", "edit", &edited[..]),
            ("old", "drifted", &clean[..]),
        ];
        for (local, remote, verbs) in cases {
            for &(verb, force) in verbs {
                let case = format!("{verb:?} force={force} local={local} remote={remote}");
                let dir = tmp();
                let store = store_at(&dir.join(".aic-sync"));
                let workspace = dir.join("workspace");
                let reference = am_ref("Old");
                store
                    .record(&am_script(&reference, "old"), "alpha")
                    .unwrap();
                let path = workspace_file_in(&workspace, "alpha", &reference);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(&path, local).unwrap();
                let before = snapshot_bytes(&store, &reference);
                let renamed = RemoteRef {
                    name: "Email OTP".into(),
                    ..reference.clone()
                };
                let io = FakeSyncIo::new(vec![Ok(am_script(&renamed, remote))]);
                let context = test_context(&store, &workspace, &io, "tenant");
                let request = test_request(&reference);
                let options = push_options(force, SyntaxGate::Check);
                let error = match verb {
                    Verb::Push => push_with(&context, request, options).await.err(),
                    Verb::Reconcile => reconcile_with(&context, request, options).await.err(),
                    Verb::ResolveLocal => {
                        reconcile_resolved_with(&context, request, Resolution::Local, options)
                            .await
                            .err()
                    }
                }
                .unwrap_or_else(|| panic!("{case}: expected a refusal"))
                .to_string();

                for expected in [
                    "alpha/Old was renamed to alpha/Email OTP on the tenant",
                    "`aic script pull 'alpha/Email OTP'`",
                    "`aic script pull alpha/Old`",
                ] {
                    assert!(error.contains(expected), "{case}: {error}");
                }
                assert_eq!(io.write_count(), 0, "{case}");
                assert_eq!(snapshot_bytes(&store, &reference), before, "{case}");
                assert_eq!(std::fs::read(&path).unwrap(), local.as_bytes(), "{case}");
                std::fs::remove_dir_all(dir).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn resolve_remote_backs_up_a_poisoned_snapshot_before_replacing_local() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(&reference, "remote", "fresh"))]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = reconcile_resolved_with(
            &context,
            test_request(&reference),
            Resolution::Remote,
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        let ReconcileOutcome::Pulled(PullStatus::LocalBackedUp(path)) = outcome else {
            panic!("expected protected remote resolution")
        };
        assert_eq!(std::fs::read(path).unwrap(), b"local");
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"remote"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn missing_local_direction_matrix_restores_except_when_local_must_win() {
        // Ordinary reconcile restores the missing source.
        let (dir, store, workspace, reference) = push_fixture("old", "discard");
        std::fs::remove_file(workspace_file_in(&workspace, "alpha", &reference)).unwrap();
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(&reference, "remote", "fresh"))]);
        let context = test_context(&store, &workspace, &io, "tenant");
        let ordinary = reconcile_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();
        assert!(matches!(
            ordinary,
            ReconcileOutcome::Pulled(PullStatus::Created)
        ));
        std::fs::remove_dir_all(dir).unwrap();

        // Explicit local refuses to invent a local source or pull remote.
        let (dir, store, workspace, reference) = push_fixture("old", "discard");
        let local_path = workspace_file_in(&workspace, "alpha", &reference);
        std::fs::remove_file(&local_path).unwrap();
        let io = FakeSyncIo::new(Vec::new());
        let context = test_context(&store, &workspace, &io, "tenant");
        let error = reconcile_resolved_with(
            &context,
            test_request(&reference),
            Resolution::Local,
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("local file"));
        assert!(!local_path.exists());
        assert_eq!(io.write_count(), 0);
        std::fs::remove_dir_all(dir).unwrap();

        // Explicit remote restores it.
        let (dir, store, workspace, reference) = push_fixture("old", "discard");
        let local_path = workspace_file_in(&workspace, "alpha", &reference);
        std::fs::remove_file(&local_path).unwrap();
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(&reference, "remote", "fresh"))]);
        let context = test_context(&store, &workspace, &io, "tenant");
        let remote = reconcile_resolved_with(
            &context,
            test_request(&reference),
            Resolution::Remote,
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();
        assert!(matches!(
            remote,
            ReconcileOutcome::Pulled(PullStatus::Created)
        ));
        assert_eq!(std::fs::read(local_path).unwrap(), b"remote");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn equal_source_resolution_refreshes_baseline_without_write_or_replacement() {
        for resolution in [Resolution::Local, Resolution::Remote] {
            let (dir, store, workspace, reference) = push_fixture("old snapshot", "same");
            let local_path = workspace_file_in(&workspace, "alpha", &reference);
            let before_modified = std::fs::metadata(&local_path).unwrap().modified().unwrap();
            let remote = endpoint_script(&reference, "same", "fresh-metadata");
            let io = FakeSyncIo::new(vec![Ok(remote.clone())]);

            let context = test_context(&store, &workspace, &io, "tenant");
            let outcome = reconcile_resolved_with(
                &context,
                test_request(&reference),
                resolution,
                push_options(false, SyntaxGate::Check),
            )
            .await
            .unwrap();

            assert!(matches!(outcome, ReconcileOutcome::InSync));
            assert_eq!(io.write_count(), 0);
            assert_eq!(std::fs::read(&local_path).unwrap(), b"same");
            assert_eq!(
                std::fs::metadata(&local_path).unwrap().modified().unwrap(),
                before_modified
            );
            assert_eq!(
                store.load_config(&reference, "alpha").unwrap(),
                Some(remote.raw_config)
            );
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn missing_remote_is_a_resolution_outcome_but_other_errors_stay_failures() {
        // A standalone 404, and an embedded slot whose object is gone from a
        // document that did read: both are the remote-missing outcome, which
        // is what lets `sync --resolve remote` forget a deleted object's hook.
        let missing = || {
            [
                Error::Api {
                    status: 404,
                    body: "missing".into(),
                },
                Error::SlotMissing("managed object 'zz' no longer exists on the tenant".into()),
            ]
        };
        for (resolution, error) in [None, Some(Resolution::Local), Some(Resolution::Remote)]
            .into_iter()
            .flat_map(|resolution| missing().map(|error| (resolution, error)))
        {
            let (dir, store, workspace, reference) = push_fixture("old", "local edit");
            let io = FakeSyncIo::new(vec![Err(error)]);
            let context = test_context(&store, &workspace, &io, "tenant");
            let result = match resolution {
                Some(direction) => {
                    reconcile_resolved_with(
                        &context,
                        test_request(&reference),
                        direction,
                        push_options(false, SyntaxGate::Check),
                    )
                    .await
                }
                None => {
                    reconcile_with(
                        &context,
                        test_request(&reference),
                        push_options(false, SyntaxGate::Check),
                    )
                    .await
                }
            };
            assert!(matches!(result, Ok(ReconcileOutcome::RemoteMissing)));
            assert_eq!(io.write_count(), 0);
            std::fs::remove_dir_all(dir).unwrap();
        }

        for resolution in [None, Some(Resolution::Local), Some(Resolution::Remote)] {
            let (dir, store, workspace, reference) = push_fixture("old", "local edit");
            let io = FakeSyncIo::new(vec![Err(Error::Api {
                status: 503,
                body: "unavailable".into(),
            })]);
            let context = test_context(&store, &workspace, &io, "tenant");
            let result = match resolution {
                Some(direction) => {
                    reconcile_resolved_with(
                        &context,
                        test_request(&reference),
                        direction,
                        push_options(false, SyntaxGate::Check),
                    )
                    .await
                }
                None => {
                    reconcile_with(
                        &context,
                        test_request(&reference),
                        push_options(false, SyntaxGate::Check),
                    )
                    .await
                }
            };
            assert!(matches!(result, Err(Error::Api { status: 503, .. })));
            assert_eq!(io.write_count(), 0);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn recreate_missing_reuses_the_synced_id_and_confirms_the_read_back() {
        let (dir, store, workspace, reference) = push_fixture("snapshot", "local edit");
        let confirmed = endpoint_script(&reference, "local edit", "confirmed");
        let io = FakeSyncIo::new(vec![
            Err(Error::Api {
                status: 404,
                body: "missing".into(),
            }),
            Ok(confirmed.clone()),
        ]);
        let context = test_context(&store, &workspace, &io, "tenant");
        let outcome = recreate_missing_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await
        .unwrap();

        assert!(matches!(outcome, ReconcileOutcome::Pushed));
        assert_eq!(io.write_count(), 1);
        let written = io.writes.lock().unwrap()[0].clone();
        assert_eq!(written.reference.id, reference.id);
        assert_eq!(
            reference.kind.decode_source(&written.raw_config).unwrap(),
            b"local edit"
        );
        assert_eq!(
            store.load_config(&reference, "alpha").unwrap(),
            Some(confirmed.raw_config)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn embedded_remote_missing_recreate_is_refused_before_fetch_or_write() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let workspace = dir.join("workspace");
        let reference = RemoteRef {
            kind: Kind::IdmSyncMapping,
            id: "sync/mapping.onCreate".into(),
            name: "mapping.onCreate".into(),
            context: None,
            is_default: false,
            evaluator_version: None,
        };
        let remote = mapping_script(&reference, "snapshot");
        store.record(&remote, "").unwrap();
        let local_path = workspace_file_in(&workspace, "", &reference);
        std::fs::create_dir_all(local_path.parent().unwrap()).unwrap();
        std::fs::write(&local_path, b"local").unwrap();
        let io = FakeSyncIo::new(Vec::new());
        let context = test_context(&store, &workspace, &io, "tenant");

        let result = recreate_missing_with(
            &context,
            PushContext::new("tenant", "", reference.kind, &reference.name),
            push_options(false, SyntaxGate::Check),
        )
        .await;

        assert!(result.is_err());
        assert_eq!(io.write_count(), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn backup_failure_prevents_local_replacement_and_snapshot_advance() {
        let (dir, store, workspace, reference) = push_fixture("local", "local");
        let before = snapshot_bytes(&store, &reference);
        std::fs::write(store.backups_dir(), b"not a directory").unwrap();
        let io = FakeSyncIo::new(vec![Ok(endpoint_script(&reference, "remote", "fresh"))]);

        let context = test_context(&store, &workspace, &io, "tenant");
        let result = reconcile_with(
            &context,
            test_request(&reference),
            push_options(false, SyntaxGate::Check),
        )
        .await;

        assert!(result.is_err());
        assert_eq!(
            std::fs::read(workspace_file_in(&workspace, "alpha", &reference)).unwrap(),
            b"local"
        );
        assert_eq!(snapshot_bytes(&store, &reference), before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn same_second_backups_are_exclusive_and_keep_kind_realm_name_identity() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let reference = am_ref("Same/Name");
        let stamp = "20260910T165833Z";
        let first = back_up_at(&store, &reference, "alpha", b"first", stamp).unwrap();
        let second = back_up_at(&store, &reference, "alpha", b"second", stamp).unwrap();

        assert_ne!(first, second);
        assert_eq!(std::fs::read(&first).unwrap(), b"first");
        assert_eq!(std::fs::read(&second).unwrap(), b"second");
        for path in [first, second] {
            let name = path.file_name().unwrap().to_string_lossy();
            assert!(name.starts_with("am.alpha.Same_Name."), "{name}");
            assert!(name.contains(stamp), "{name}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn same_named_backups_in_other_realms_and_kinds_have_distinct_identities() {
        let dir = tmp();
        let store = store_at(&dir.join(".aic-sync"));
        let am = am_ref("Shared");
        let endpoint = endpoint_ref("Shared");
        let alpha = back_up(&store, &am, "alpha", b"alpha").unwrap();
        let bravo = back_up(&store, &am, "bravo", b"bravo").unwrap();
        let idm = back_up(&store, &endpoint, "ignored", b"idm").unwrap();

        assert!(
            alpha
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("am.alpha.Shared.")
        );
        assert!(
            bravo
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("am.bravo.Shared.")
        );
        assert!(
            idm.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("idm.global.Shared.")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn realm_key_is_set_only_for_realm_scoped_kinds() {
        assert_eq!(
            SnapshotStore::realm_key(Kind::Am, "alpha"),
            Some("alpha".into())
        );
        assert_eq!(
            SnapshotStore::realm_key(Kind::Am, "bravo"),
            Some("bravo".into())
        );
        assert_eq!(SnapshotStore::realm_key(Kind::IdmEndpoint, "alpha"), None);
        assert_eq!(SnapshotStore::realm_key(Kind::IdmSchedule, "bravo"), None);
    }

    #[test]
    fn am_same_name_in_two_realms_stays_distinct() {
        let dir = tmp();
        let store = store_at(&dir);
        store
            .record(
                &script(am_ref("Shared"), json!({"script": "YQ=="})),
                "alpha",
            )
            .unwrap();
        store
            .record(
                &script(am_ref("Shared"), json!({"script": "Yg=="})),
                "bravo",
            )
            .unwrap();

        // Two manifest entries, one per realm — not one clobbering the other.
        assert_eq!(store.load_manifest().unwrap().len(), 2);
        assert_eq!(
            store
                .lookup(Kind::Am, "Shared", "alpha")
                .unwrap()
                .unwrap()
                .realm,
            Some("alpha".into())
        );
        assert_eq!(
            store
                .lookup(Kind::Am, "Shared", "bravo")
                .unwrap()
                .unwrap()
                .realm,
            Some("bravo".into())
        );
        // Configs are namespaced per realm too — no cross-realm clobber.
        assert_eq!(
            store.load_config(&am_ref("Shared"), "alpha").unwrap(),
            Some(json!({"script": "YQ=="}))
        );
        assert_eq!(
            store.load_config(&am_ref("Shared"), "bravo").unwrap(),
            Some(json!({"script": "Yg=="}))
        );

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn idm_endpoint_normalizes_realm_to_none() {
        let dir = tmp();
        let store = store_at(&dir);
        store
            .record(
                &script(endpoint_ref("myEp"), json!({"source": "x"})),
                "alpha",
            )
            .unwrap();
        // "Re-syncing" the same endpoint under a different realm arg must not
        // create a second entry — IDM is tenant-global (realm key is None).
        store
            .record(
                &script(endpoint_ref("myEp"), json!({"source": "y"})),
                "bravo",
            )
            .unwrap();

        assert_eq!(store.load_manifest().unwrap().len(), 1);
        let found = store
            .lookup(Kind::IdmEndpoint, "myEp", "alpha")
            .unwrap()
            .unwrap();
        assert_eq!(found.realm, None);
        // Lookup resolves regardless of the realm argument passed.
        assert!(
            store
                .lookup(Kind::IdmEndpoint, "myEp", "bravo")
                .unwrap()
                .is_some()
        );

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn re_recording_same_key_replaces_in_place() {
        let dir = tmp();
        let store = store_at(&dir);
        store
            .record(&script(am_ref("A"), json!({"script": "YQ=="})), "alpha")
            .unwrap();
        store
            .record(&script(am_ref("A"), json!({"script": "Yg=="})), "alpha")
            .unwrap();

        assert_eq!(store.load_manifest().unwrap().len(), 1);
        assert_eq!(
            store.load_config(&am_ref("A"), "alpha").unwrap(),
            Some(json!({"script": "Yg=="}))
        );

        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Concurrent writers recording different scripts: without the lock
    /// around the read-modify-write, one's entry is erased by the other's
    /// install, or they collide on the shared `.new`.
    #[test]
    fn concurrent_records_keep_every_entry() {
        let dir = tmp();
        let threads: Vec<_> = (0..8)
            .map(|t| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    let store = store_at(&dir);
                    for i in 0..10 {
                        let reference = endpoint_ref(&format!("s{t}-{i}"));
                        store
                            .record(&endpoint_script(&reference, "x", "m"), "alpha")
                            .unwrap();
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        assert_eq!(store_at(&dir).load_manifest().unwrap().len(), 80);
    }

    #[test]
    fn remove_drops_only_the_targeted_realm() {
        let dir = tmp();
        let store = store_at(&dir);
        store
            .record(
                &script(am_ref("Shared"), json!({"script": "YQ=="})),
                "alpha",
            )
            .unwrap();
        store
            .record(
                &script(am_ref("Shared"), json!({"script": "Yg=="})),
                "bravo",
            )
            .unwrap();

        store.remove(Kind::Am, "Shared", "alpha").unwrap();

        assert!(store.lookup(Kind::Am, "Shared", "alpha").unwrap().is_none());
        assert!(store.lookup(Kind::Am, "Shared", "bravo").unwrap().is_some());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn selector_matches_all_or_exact_name() {
        let r = am_ref("Widget");
        assert!(Selector::All.matches(&r));
        assert!(Selector::Name("Widget".into()).matches(&r));
        assert!(!Selector::Name("Other".into()).matches(&r));
    }
}
