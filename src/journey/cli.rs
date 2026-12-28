//! `aic journey` parser and command implementation.

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf, is_separator};

use clap::Subcommand;
use futures::{StreamExt, stream};
use serde_json::Value;

use crate::cli::force::{OperationAndBackupForce, OperationAndReuseForce};
use crate::cli::{
    confirm_destructive, ensure_prod_confirmed, print_json, print_table, protected_pull_prompt,
    realm_arg, tenant_for,
};
use crate::config::{ProjectConfig, ProjectPaths, project_paths};
use crate::journey::{api, drift};
use crate::pullguard::PullDecision;
use crate::{Error, Result};

#[derive(Subcommand, Debug)]
pub enum JourneyCommand {
    /// List journey (auth tree) names in a realm.
    List {
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        #[arg(long, help = "Print journey names as JSON")]
        json: bool,
    },
    /// Pull a journey (tree + all its nodes) into the workspace as JSON.
    Pull {
        /// Journey (authentication tree) name.
        name: String,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        #[command(flatten)]
        force: OperationAndBackupForce,
    },
    /// Push a workspace journey export back to AIC.
    Push {
        /// Journey (authentication tree) name.
        name: String,
        #[command(flatten)]
        force: OperationAndReuseForce,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
    },
    /// Compare workspace exports, snapshots and the tenant. Read-only: the
    /// snapshot is never refreshed. No names → every journey in the workspace.
    Status {
        names: Vec<String>,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        /// Exit non-zero unless every journey matches the tenant.
        #[arg(long)]
        check: bool,
        #[arg(long)]
        json: bool,
    },
    /// Show where one journey's copies differ, by JSON pointer. Values of
    /// secret-named fields are hidden. Exits non-zero when they differ.
    Diff {
        name: String,
        /// Your edits only: workspace export against the last-synced snapshot.
        #[arg(long, conflicts_with = "snapshot_vs_remote")]
        local_vs_snapshot: bool,
        /// Remote drift only: snapshot against the tenant.
        #[arg(long)]
        snapshot_vs_remote: bool,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Delete a journey from AIC. Requires --force.
    Delete {
        /// Journey (authentication tree) name.
        name: String,
        #[arg(long)]
        force: bool,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
    },
    /// List journeys that reference a script UUID.
    UsingScript {
        script_id: String,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
        #[arg(long, help = "Print matching journey names as JSON")]
        json: bool,
    },
    /// List available journey node types.
    Nodes {
        #[arg(long)]
        tag: Option<String>,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
    },
    /// Print a journey node type schema as JSON.
    NodeSchema {
        node_type: String,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
    },
    /// Print a journey node type starter template as JSON.
    NodeTemplate {
        node_type: String,
        #[arg(long)]
        realm: Option<String>,
        #[arg(long)]
        tenant: Option<String>,
    },
}

fn validate_journey_name(name: &str) -> Result<()> {
    if name.chars().any(is_separator) {
        return Err(Error::Config(format!(
            "journey name {name:?} contains a path separator"
        )));
    }
    Ok(())
}

fn export_path(tenant: &str, realm: &str, name: &str) -> Result<PathBuf> {
    validate_journey_name(name)?;
    Ok(export_path_with(project_paths(), tenant, realm, name))
}

fn export_path_with(paths: &ProjectPaths, tenant: &str, realm: &str, name: &str) -> PathBuf {
    paths
        .workspace_tree(tenant)
        .join("journeys")
        .join(realm)
        .join(format!("{name}.json"))
}

fn snapshot_path(tenant: &str, realm: &str, name: &str) -> Result<PathBuf> {
    validate_journey_name(name)?;
    Ok(snapshot_path_with(project_paths(), tenant, realm, name))
}

fn snapshot_path_with(paths: &ProjectPaths, tenant: &str, realm: &str, name: &str) -> PathBuf {
    paths
        .workspace_tree(tenant)
        .join("journeys")
        .join(realm)
        .join(".snapshots")
        .join(format!("{name}.json"))
}

fn node_type_matches_tag(node_type: &api::NodeType, tag: &str) -> bool {
    let needle = tag.to_lowercase();
    node_type
        .tags
        .iter()
        .any(|candidate| candidate.to_lowercase().contains(&needle))
}

fn print_node_types(node_types: &[api::NodeType]) {
    let rows = node_types
        .iter()
        .map(|node_type| {
            vec![
                node_type.id.clone(),
                node_type.name.clone(),
                node_type.tags.join(","),
                node_type.collection.to_string(),
            ]
        })
        .collect::<Vec<_>>();
    print_table(&["TYPE", "NAME", "TAGS", "COLLECTION"], &rows);
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PushBlockReason {
    MissingSnapshot,
    RemoteDrift {
        tree_changed: bool,
        nodes_changed: usize,
    },
    /// Existing nodes the push would newly attach, whose content differs
    /// (`api::PushPreflight::reused`), as `type/id` labels.
    Reuse(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PushDecision {
    Push,
    Blocked(PushBlockReason),
    NothingToDo,
}

/// `force` overrides the snapshot checks (bare `--force`); `reuse`
/// (`--force=reuse`) is the only override for `reused`, and is independent.
fn push_decision(
    local: &Value,
    remote: &Value,
    snapshot: Option<&Value>,
    force: bool,
    reuse: bool,
    reused: &[String],
) -> PushDecision {
    if api::content_equal(local, remote) {
        return PushDecision::NothingToDo;
    }
    if !force {
        match snapshot {
            None => return PushDecision::Blocked(PushBlockReason::MissingSnapshot),
            Some(snapshot) if !api::content_equal(remote, snapshot) => {
                return PushDecision::Blocked(remote_drift_reason(remote, snapshot));
            }
            Some(_) => {}
        }
    }
    if reused.is_empty() || reuse {
        PushDecision::Push
    } else {
        PushDecision::Blocked(PushBlockReason::Reuse(reused.to_vec()))
    }
}

fn remote_drift_reason(remote: &Value, snapshot: &Value) -> PushBlockReason {
    PushBlockReason::RemoteDrift {
        tree_changed: !optional_content_equal(remote.get("tree"), snapshot.get("tree")),
        nodes_changed: changed_nodes(remote, snapshot),
    }
}

fn optional_content_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => api::content_equal(a, b),
        (None, None) => true,
        _ => false,
    }
}

fn changed_nodes(remote: &Value, snapshot: &Value) -> usize {
    let remote_nodes = remote.get("nodes").and_then(Value::as_object);
    let snapshot_nodes = snapshot.get("nodes").and_then(Value::as_object);
    let mut ids = BTreeSet::new();
    if let Some(nodes) = remote_nodes {
        ids.extend(nodes.keys().map(String::as_str));
    }
    if let Some(nodes) = snapshot_nodes {
        ids.extend(nodes.keys().map(String::as_str));
    }

    ids.into_iter()
        .filter(|id| {
            !optional_content_equal(
                remote_nodes.and_then(|nodes| nodes.get(*id)),
                snapshot_nodes.and_then(|nodes| nodes.get(*id)),
            )
        })
        .count()
}

fn push_block_message(name: &str, reason: &PushBlockReason) -> String {
    match reason {
        PushBlockReason::MissingSnapshot => format!(
            "no snapshot for journey {name:?}; run `aic journey pull {name}` first or pass --force"
        ),
        PushBlockReason::RemoteDrift {
            tree_changed,
            nodes_changed,
        } => {
            let mut changed = Vec::new();
            if *tree_changed {
                changed.push("tree".to_string());
            }
            if *nodes_changed > 0 {
                changed.push(format!("{nodes_changed} nodes"));
            }
            let changed = if changed.is_empty() {
                "tree and/or nodes differ".to_string()
            } else {
                changed.join(" and ")
            };
            format!(
                "remote journey {name} changed since you last pulled ({changed}); re-pull or pass --force"
            )
        }
        PushBlockReason::Reuse(nodes) => format!(
            "journey {name} would overwrite existing node(s) {} — not referenced by this \
             journey on the tenant, so its drift check cannot vouch for them, and different \
             from the export. Another journey may use them. Pass --force=reuse to overwrite \
             them",
            nodes.join(", ")
        ),
    }
}

fn write_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes)?;
    Ok(())
}

fn write_snapshot(
    tenant: &str,
    realm: &str,
    name: &str,
    export: &api::JourneyExport,
) -> Result<()> {
    let path = snapshot_path(tenant, realm, name)?;
    write_bytes(&path, &serde_json::to_vec_pretty(export)?)
}

fn export_value(export: &api::JourneyExport) -> Result<Value> {
    Ok(serde_json::to_value(export)?)
}

fn parse_export_value(value: Value, label: &str) -> Result<api::JourneyExport> {
    let object = value.as_object().ok_or_else(|| {
        Error::Config(format!(
            "journey export {label} is not valid {{tree:object,nodes:object}}: top-level value is not an object"
        ))
    })?;
    let tree = object.get("tree").ok_or_else(|| {
        Error::Config(format!(
            "journey export {label} is not valid {{tree:object,nodes:object}}: missing `tree`"
        ))
    })?;
    if !tree.is_object() {
        return Err(Error::Config(format!(
            "journey export {label} is not valid {{tree:object,nodes:object}}: `tree` is not an object"
        )));
    }
    let nodes = object
        .get("nodes")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            Error::Config(format!(
                "journey export {label} is not valid {{tree:object,nodes:object}}: `nodes` is not an object"
            ))
        })?;

    Ok(api::JourneyExport {
        tree: tree.clone(),
        nodes: nodes.clone(),
    })
}

fn read_export(path: &Path, name: &str) -> Result<(api::JourneyExport, Value)> {
    let bytes = std::fs::read(path).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            Error::Config(format!(
                "local journey export missing: {}; run `aic journey pull {name}` first",
                path.display()
            ))
        } else {
            Error::Config(format!("read journey export {}: {error}", path.display()))
        }
    })?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
        Error::Config(format!("parse journey export {}: {error}", path.display()))
    })?;
    let export = parse_export_value(value, &path.display().to_string())?;
    let value = export_value(&export)?;
    Ok((export, value))
}

fn read_snapshot(path: &Path) -> Result<Option<Value>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(Error::Config(format!(
                "read journey snapshot {}: {error}",
                path.display()
            )));
        }
    };
    let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
        Error::Config(format!(
            "parse journey snapshot {}: {error}",
            path.display()
        ))
    })?;
    let export = parse_export_value(value, &path.display().to_string())?;
    Ok(Some(export_value(&export)?))
}

fn pull_json(bytes: &[u8]) -> Option<Value> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let export = parse_export_value(value, "pull preflight").ok()?;
    export_value(&export).ok()
}

fn pull_decision(local: Option<&[u8]>, remote: &Value, snapshot: Option<&[u8]>) -> PullDecision {
    crate::pullguard::decide(local, remote, snapshot, pull_json, api::content_equal)
}

fn read_pull_file(path: &Path, label: &str) -> Result<Option<Vec<u8>>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Error::Config(format!(
            "read {label} {}: {error}",
            path.display()
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
fn install_pull(
    tenant: &str,
    realm: &str,
    name: &str,
    export: &api::JourneyExport,
    local: Option<&[u8]>,
    snapshot_bytes: Option<&[u8]>,
    decision: PullDecision,
    skip_backup: bool,
) -> Result<Option<PathBuf>> {
    let path = export_path(tenant, realm, name)?;
    let snapshot = snapshot_path(tenant, realm, name)?;
    let backup_dir = ProjectConfig::aic_sync_dir(tenant).join("backups");
    install_pull_at(
        &path,
        &snapshot,
        &backup_dir,
        realm,
        name,
        export,
        local,
        snapshot_bytes,
        decision,
        skip_backup,
    )
}

#[allow(clippy::too_many_arguments)]
fn install_pull_at(
    path: &Path,
    snapshot: &Path,
    backup_dir: &Path,
    realm: &str,
    name: &str,
    export: &api::JourneyExport,
    preflight_local: Option<&[u8]>,
    preflight_snapshot: Option<&[u8]>,
    decision: PullDecision,
    skip_backup: bool,
) -> Result<Option<PathBuf>> {
    let local = read_pull_file(path, "journey export")?;
    // A push of an export that was already there moves only the snapshot.
    let synced = read_pull_file(snapshot, "journey snapshot")?;
    if local.as_deref() != preflight_local || synced.as_deref() != preflight_snapshot {
        return Err(Error::Config(format!(
            "journey {name:?} export changed during pull preflight; nothing was installed"
        )));
    }
    let bytes = serde_json::to_vec_pretty(export)?;
    let backup = match (local.as_deref(), decision) {
        (Some(original), PullDecision::Install | PullDecision::Protected) if !skip_backup => Some(
            crate::backup::create_in(backup_dir, "journey", realm, name, "json", original)?,
        ),
        _ => None,
    };
    if decision != PullDecision::Unchanged {
        write_bytes(path, &bytes)?;
    }
    write_bytes(snapshot, &bytes)?;
    Ok(backup)
}

fn remove_snapshot_if_present(tenant: &str, realm: &str, name: &str) -> Result<()> {
    let path = snapshot_path(tenant, realm, name)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(Error::Config(format!(
            "remove journey snapshot {}: {error}",
            path.display()
        ))),
    }
}

/// The local export as a comparable value, or `None` when there is none. A
/// file that exists but does not parse is an error, not an absence.
fn read_local_value(path: &Path) -> Result<Option<Value>> {
    match read_pull_file(path, "journey export")? {
        None => Ok(None),
        Some(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
                Error::Config(format!("parse journey export {}: {error}", path.display()))
            })?;
            let export = parse_export_value(value, &path.display().to_string())?;
            Ok(Some(export_value(&export)?))
        }
    }
}

/// The tenant's copy, or `None` on a 404 for the tree.
async fn read_remote_value(tenant: &str, realm: &str, name: &str) -> Result<Option<Value>> {
    match api::pull(tenant, realm, name).await {
        Ok(export) => Ok(Some(export_value(&export)?)),
        Err(error) if api_not_found(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Every journey the workspace knows in a realm: an export or a snapshot.
fn workspace_journeys(tenant: &str, realm: &str) -> Result<Vec<String>> {
    let dir = export_path(tenant, realm, "x")?
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let mut names = BTreeSet::new();
    for dir in [dir.clone(), dir.join(".snapshots")] {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "json")
                && let Some(stem) = path.file_stem().and_then(|stem| stem.to_str())
            {
                names.insert(stem.to_string());
            }
        }
    }
    Ok(names.into_iter().collect())
}

/// Which tenant journeys list each node id — read once, and only when a
/// changed node needs it. A node config is a realm object keyed by id, so a
/// node two trees share changes in both when either is pushed.
/// Which journeys list each node, and the journeys that could not be read —
/// for which "shared with" is therefore unknown, not "nobody".
async fn node_owners(
    tenant: &str,
    realm: &str,
) -> Result<(std::collections::BTreeMap<String, Vec<String>>, Vec<String>)> {
    let mut owners: std::collections::BTreeMap<String, Vec<String>> = Default::default();
    let mut unread = Vec::new();
    let names = api::list_trees(tenant, realm).await?;
    let reads: Vec<_> = names
        .iter()
        .map(|name| async move { (name, api::read_tree(tenant, realm, name).await) })
        .collect();
    let mut trees = stream::iter(reads).buffered(api::READ_CONCURRENCY);
    while let Some((name, tree)) = trees.next().await {
        match tree {
            Ok(tree) => {
                for id in drift::node_ids(&serde_json::json!({ "tree": tree })) {
                    owners.entry(id).or_default().push(name.clone());
                }
            }
            Err(error) => {
                eprintln!("warning: could not read journey {name}: {error}");
                unread.push(name.clone());
            }
        }
    }
    Ok((owners, unread))
}

/// One `journey status` row. `state` is `None` when a copy could not be
/// compared whole; `problems` says why.
struct Row {
    name: String,
    state: Option<drift::State>,
    local: Vec<drift::Part>,
    remote: Vec<drift::Part>,
    /// Why the journey was not compared; non-empty only when `state` is
    /// `None`.
    problems: Vec<String>,
    /// Compared, but worth knowing: a copy whose tree lists a node it lacks.
    notes: Vec<String>,
}

/// The notes for a copy that lists nodes it does not carry. Not a
/// refusal: the tenant's copy is read strictly (only a 404 leaves a node out),
/// so such a node is either deleted on the tenant — a dangling reference every
/// copy then shares — or missing from a file an older `aic` wrote while
/// skipping unread nodes, which the comparison against the tenant shows.
///
/// A copy whose references are malformed is noted too
/// ([`drift::reference_problems`]): it is compared on every reference that
/// can be read, and the note says which could not.
fn copy_notes(side: &str, copy: &Value) -> Vec<String> {
    let missing = drift::missing_nodes(copy);
    let problems = drift::reference_problems(copy);
    let missing = (!missing.is_empty()).then(|| {
        format!(
            "the {side} lists node(s) it does not carry: {} — deleted on the tenant, or left \
             out by an older pull",
            missing.join(", ")
        )
    });
    let problems = (!problems.is_empty()).then(|| {
        format!(
            "the {side}'s node references are not all readable: {}",
            problems.join("; ")
        )
    });
    missing.into_iter().chain(problems).collect()
}

fn api_not_found(error: &Error) -> bool {
    matches!(error, Error::Api { status: 404, .. })
}

/// The tree's nodes worth reading when looking for a script — script-typed
/// ones, and pages, whose children the tree does not list — and a
/// shape-only note for whatever cannot be addressed: a `nodes` that is not
/// an object, or an entry with no string `nodeType`. Either may hide a
/// reference, so the search of that journey is not complete.
fn script_search_refs(tree: &Value) -> (Vec<(String, String)>, Vec<String>) {
    let Some(nodes) = tree.get("nodes").and_then(Value::as_object) else {
        return (
            Vec::new(),
            vec![format!(
                "its tree (`nodes` is {})",
                api::shape(tree.get("nodes"))
            )],
        );
    };
    let mut refs = Vec::new();
    let mut problems = Vec::new();
    for (id, meta) in nodes {
        match meta.get("nodeType").and_then(Value::as_str) {
            Some(node_type) if may_reference_script(node_type) || node_type == "PageNode" => {
                refs.push((id.clone(), node_type.to_string()));
            }
            Some(_) => {}
            None => problems.push(format!(
                "tree entry {id} (`nodeType` is {})",
                api::shape(meta.get("nodeType"))
            )),
        }
    }
    (refs, problems)
}

/// What a script search of one journey established.
#[derive(Debug, Default, PartialEq)]
struct ScriptSearch {
    /// A node references the script.
    found: bool,
    /// What could not be read or listed, when nothing was found: the search
    /// of this journey is incomplete, so "not found" is not an answer.
    unread: Vec<String>,
}

/// [`journey_uses_script_with`] for one of the tenant's journeys.
async fn search_journey(tenant: &str, realm: &str, name: &str, script_id: &str) -> ScriptSearch {
    match api::read_tree(tenant, realm, name).await {
        Ok(tree) => {
            journey_uses_script_with(&tree, script_id, |node_type, node_id| async move {
                api::read_node(tenant, realm, &node_type, &node_id).await
            })
            .await
        }
        Err(error) => {
            eprintln!("warning: could not read journey {name}: {error}");
            ScriptSearch {
                found: false,
                unread: vec!["its tree".to_string()],
            }
        }
    }
}

/// Whether any node of `tree` references `script_id`, reading each node
/// through `read`. A page's scripted children are in no tree, so a page is
/// read too and its script-typed children join the search. A node that cannot
/// be read, or a page entry that cannot be addressed, is warned about and
/// passed over, and recorded in [`ScriptSearch::unread`] unless a match makes
/// it moot.
async fn journey_uses_script_with<F, Fut>(
    tree: &Value,
    script_id: &str,
    mut read: F,
) -> ScriptSearch
where
    F: FnMut(String, String) -> Fut,
    Fut: std::future::Future<Output = Result<Value>>,
{
    let (mut queue, mut unread) = script_search_refs(tree);
    for problem in &unread {
        eprintln!("warning: skipped {problem}");
    }
    // Keyed by endpoint, (type, id), not by id: one id can name two nodes
    // of different types, and each is a separate config to search.
    let mut seen: std::collections::HashSet<(String, String)> = queue.iter().cloned().collect();
    while let Some((node_id, node_type)) = queue.pop() {
        match read(node_type.clone(), node_id.clone()).await {
            // A config this search cannot look inside — `null` (an empty
            // success body decodes to it) or any non-object — says nothing
            // about the script, so it is unread rather than a "no".
            Ok(config) if !config.is_object() => {
                eprintln!(
                    "warning: journey node {node_type}/{node_id} came back as {}, not a config",
                    api::shape(Some(&config))
                );
                unread.push(format!("{node_type}/{node_id}"));
            }
            Ok(config) => {
                if node_config_references_script(&config, script_id) {
                    return ScriptSearch {
                        found: true,
                        unread: Vec::new(),
                    };
                }
                // Lenient: a read-only search warns about each entry it
                // cannot address and keeps searching the page's others.
                match api::page_listing(&node_id, &node_type, &config) {
                    Ok((children, problems)) => {
                        for problem in problems {
                            eprintln!(
                                "warning: skipped a child of {node_type}/{node_id}: {problem}"
                            );
                            unread.push(format!("a child of {node_type}/{node_id}"));
                        }
                        queue.extend(
                            children
                                .into_iter()
                                .filter(|child| {
                                    may_reference_script(&child.node_type)
                                        && seen.insert((child.id.clone(), child.node_type.clone()))
                                })
                                .map(|child| (child.id, child.node_type)),
                        )
                    }
                    Err(error) => {
                        eprintln!(
                            "warning: could not list children of {node_type}/{node_id}: {error}"
                        );
                        unread.push(format!("the children of {node_type}/{node_id}"));
                    }
                }
            }
            Err(error) => {
                eprintln!("warning: could not read journey node {node_type}/{node_id}: {error}");
                unread.push(format!("{node_type}/{node_id}"));
            }
        }
    }
    ScriptSearch {
        found: false,
        unread,
    }
}

/// The node types whose config is documented to hold a script id in
/// `script`, so worth one read each when searching for a script:
/// `ScriptedDecisionNode`, `DeviceMatchNode` (`script`, used when
/// `useScript`; `docs/api/09-journeys.md`) and `ConfigProviderNode`
/// (`docs/api/12-script-bindings-matrix.md`). The list is the filter, because
/// reading every node of every journey to find out costs a read per node.
const SCRIPT_NODE_TYPES: &[&str] = &[
    "ScriptedDecisionNode",
    "DeviceMatchNode",
    "ConfigProviderNode",
];

/// Whether a node of `node_type` is read during a script search: a listed
/// type, or any other type whose name says it is scripted (`*ScriptedNode`,
/// `ClientScriptNode`, …) — a fallback for types the list does not know, kept
/// so the list cannot narrow what the search found before it. Whether the
/// node *uses* the script is decided by its config alone
/// ([`node_config_references_script`]), never by its name.
fn may_reference_script(node_type: &str) -> bool {
    SCRIPT_NODE_TYPES.contains(&node_type) || node_type.contains("Script")
}

/// Whether a node config names `script_id` in a top-level `script` or
/// `scriptId`, whatever the node's type. A `DeviceMatchNode` counts even with
/// `useScript: false`: it still holds the reference, and the search exists to
/// say what deleting the script could break.
fn node_config_references_script(config: &Value, script_id: &str) -> bool {
    ["script", "scriptId"].iter().any(|field| {
        config
            .get(*field)
            .and_then(Value::as_str)
            .is_some_and(|candidate| candidate == script_id)
    })
}

pub async fn run(cmd: JourneyCommand) -> Result<()> {
    match cmd {
        JourneyCommand::List {
            realm,
            tenant,
            json,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let names = api::list_trees(&tenant, &realm).await?;
            if json {
                print_json(&names)?;
            } else {
                let rows = names
                    .iter()
                    .map(|name| vec![name.clone()])
                    .collect::<Vec<_>>();
                print_table(&["JOURNEY"], &rows);
            }
            Ok(())
        }
        JourneyCommand::Pull {
            name,
            realm,
            tenant,
            force,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let path = export_path(&tenant, &realm, &name)?;
            let snapshot = snapshot_path(&tenant, &realm, &name)?;
            // Read before the tenant: a push from another terminal during the
            // read makes a node already fetched the older version, and the
            // installer refuses because the export is no longer these bytes.
            let local = read_pull_file(&path, "journey export")?;
            let snapshot_bytes = read_pull_file(&snapshot, "journey snapshot")?;
            let export = api::pull(&tenant, &realm, &name).await?;
            let node_count = export.nodes.len();
            let remote = export_value(&export)?;
            let decision = pull_decision(local.as_deref(), &remote, snapshot_bytes.as_deref());
            if crate::pullguard::needs_consent(decision, force.operation())
                && !confirm_destructive(
                    "journey pull overwrite",
                    &protected_pull_prompt(&format!("journey {name:?}"), force.backup()),
                    "--force",
                )?
            {
                return Err(Error::Config(format!(
                    "journey {name:?} was not pulled; local edits kept"
                )));
            }
            let backup = install_pull(
                &tenant,
                &realm,
                &name,
                &export,
                local.as_deref(),
                snapshot_bytes.as_deref(),
                decision,
                force.backup(),
            )?;
            println!(
                "pulled journey {name:?} ({node_count} nodes) -> {}{}",
                crate::config::display_path(&path),
                backup
                    .map(|path| format!(
                        "; previous export backed up to {}",
                        crate::config::display_path(&path)
                    ))
                    .unwrap_or_default()
            );
            Ok(())
        }
        JourneyCommand::Push {
            name,
            force,
            realm,
            tenant,
            yes,
        } => {
            let tenant = tenant_for(tenant)?;
            let ok = ensure_prod_confirmed(&tenant, yes)?;
            let realm = realm_arg("journey", realm)?;
            let path = export_path(&tenant, &realm, &name)?;
            let snapshot = snapshot_path(&tenant, &realm, &name)?;
            let (local_export, local_value) = read_export(&path, &name)?;
            let api::PushPreflight {
                remote: remote_export,
                reused,
            } = api::push_preflight(&tenant, &realm, &name, &local_export).await?;
            let reused: Vec<String> = reused.iter().map(api::NodeRef::label).collect();
            let remote_value = remote_export
                .as_ref()
                .map(export_value)
                .transpose()?
                .unwrap_or(Value::Null);
            let snapshot_value = read_snapshot(&snapshot)?;

            match push_decision(
                &local_value,
                &remote_value,
                snapshot_value.as_ref(),
                force.operation(),
                force.reuse(),
                &reused,
            ) {
                PushDecision::NothingToDo => {
                    if let Some(remote_export) = remote_export.as_ref() {
                        write_snapshot(&tenant, &realm, &name, remote_export)?;
                    }
                    println!(
                        "journey {name} already matches remote ({} nodes) -> {tenant}/{realm}",
                        local_export.nodes.len()
                    );
                    Ok(())
                }
                PushDecision::Blocked(reason) => {
                    Err(Error::Config(push_block_message(&name, &reason)))
                }
                PushDecision::Push => {
                    let pushed =
                        api::push(&tenant, &realm, &name, &local_export, ok.confirmed_prod)
                            .await
                            .map_err(|error| {
                                Error::Config(format!(
                                    "push of journey {name} to {tenant}/{realm} stopped: {error}"
                                ))
                            })?;
                    let refreshed = api::pull(&tenant, &realm, &name).await.map_err(|error| {
                        Error::Config(format!(
                            "pushed journey {name} ({pushed} nodes) -> {tenant}/{realm}, but the \
                             confirming read failed, so the snapshot was not updated: {error}"
                        ))
                    })?;
                    write_snapshot(&tenant, &realm, &name, &refreshed)?;
                    println!("pushed journey {name} ({pushed} nodes) -> {tenant}/{realm}");
                    Ok(())
                }
            }
        }
        JourneyCommand::Status {
            names,
            realm,
            tenant,
            check,
            json,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let names = if names.is_empty() {
                workspace_journeys(&tenant, &realm)?
            } else {
                names
            };
            if names.is_empty() {
                return Err(Error::Config(format!(
                    "no journeys in the workspace for {realm}; `aic journey pull <name>` first"
                )));
            }
            let mut rows = Vec::new();
            for name in &names {
                let local = read_local_value(&export_path(&tenant, &realm, name)?)?;
                let snapshot = read_snapshot(&snapshot_path(&tenant, &realm, name)?)?;
                // A tenant copy that could not be read whole is reported,
                // never compared: a node absent for want of a read would
                // otherwise show as a change, or hide one.
                let mut problems = Vec::new();
                let remote = match read_remote_value(&tenant, &realm, name).await {
                    Ok(remote) => remote,
                    Err(error) => {
                        problems.push(format!("the tenant's copy could not be read: {error}"));
                        None
                    }
                };
                let notes: Vec<String> = [
                    ("local export", &local),
                    ("snapshot", &snapshot),
                    ("tenant's copy", &remote),
                ]
                .into_iter()
                .flat_map(|(side, copy)| {
                    copy.as_ref()
                        .map(|copy| copy_notes(side, copy))
                        .unwrap_or_default()
                })
                .collect();
                if !problems.is_empty() {
                    rows.push(Row {
                        name: name.clone(),
                        state: None,
                        local: Vec::new(),
                        remote: Vec::new(),
                        problems,
                        notes,
                    });
                    continue;
                }
                let state = drift::state(local.as_ref(), snapshot.as_ref(), remote.as_ref());
                // The first copy names a changed node's type: the side that
                // changed (local for local changes, the tenant's for remote
                // ones). The tenant's copy places it in a page either way.
                let parts = |changed: Option<&Value>, base: Option<&Value>| match (changed, base) {
                    (Some(a), Some(b)) => drift::changed_parts(a, b, remote.as_ref()),
                    _ => Vec::new(),
                };
                rows.push(Row {
                    name: name.clone(),
                    state: Some(state),
                    local: parts(local.as_ref(), snapshot.as_ref()),
                    remote: parts(remote.as_ref(), snapshot.as_ref()),
                    problems,
                    notes,
                });
            }
            let any_node = rows.iter().any(|row| {
                row.local
                    .iter()
                    .chain(&row.remote)
                    .any(|part| matches!(part, drift::Part::Node { .. }))
            });
            let (owners, unread_journeys) = if any_node {
                node_owners(&tenant, &realm).await?
            } else {
                Default::default()
            };
            let shared_with =
                |name: &str, part: &drift::Part| drift::shared_with(&owners, name, part);
            let ok = rows
                .iter()
                .all(|row| row.state.is_some_and(drift::State::matches_tenant));
            if json {
                let out: Vec<Value> = rows
                    .iter()
                    .map(
                        |Row {
                             name,
                             state,
                             local,
                             remote,
                             problems,
                             notes,
                         }| {
                            let describe = |parts: &Vec<drift::Part>| -> Vec<Value> {
                                parts
                                    .iter()
                                    .map(|part| {
                                        let mut value =
                                            serde_json::to_value(part).unwrap_or_default();
                                        value["shared_with"] =
                                            serde_json::json!(shared_with(name, part));
                                        value
                                    })
                                    .collect()
                            };
                            serde_json::json!({
                                "journey": name,
                                "realm": realm,
                                "state": state,
                                "label": state.map_or("not compared", drift::State::label),
                                "matches_tenant": state.is_some_and(drift::State::matches_tenant),
                                "problems": problems,
                                "notes": notes,
                                "local_changes": describe(local),
                                "remote_changes": describe(remote),
                            })
                        },
                    )
                    .collect();
                print_json(&serde_json::json!({
                    "ok": ok,
                    "journeys": out,
                    "sharing_unknown_for": unread_journeys,
                }))?;
            } else {
                for Row {
                    name,
                    state,
                    local,
                    remote,
                    problems,
                    notes,
                } in &rows
                {
                    println!(
                        "  {:<40} {}",
                        format!("{realm}/{name}"),
                        state.map_or("not compared", drift::State::label)
                    );
                    for line in problems.iter().chain(notes) {
                        println!("    {line}");
                    }
                    for (side, parts) in [("local", local), ("remote", remote)] {
                        for part in parts {
                            let shared = shared_with(name, part);
                            println!(
                                "    {side}: {}{}",
                                part.label(),
                                if shared.is_empty() {
                                    String::new()
                                } else {
                                    format!(" — shared with {}", shared.join(", "))
                                }
                            );
                        }
                    }
                }
                if !unread_journeys.is_empty() {
                    println!(
                        "  (sharing not known for journeys that could not be read: {})",
                        unread_journeys.join(", ")
                    );
                }
            }
            let uncompared = rows.iter().filter(|row| row.state.is_none()).count();
            if uncompared > 0 {
                return Err(Error::Config(format!(
                    "{uncompared} journey(s) could not be compared"
                )));
            }
            if check && !ok {
                return Err(Error::Config("not every journey matches the tenant".into()));
            }
            Ok(())
        }
        JourneyCommand::Diff {
            name,
            local_vs_snapshot,
            snapshot_vs_remote,
            realm,
            tenant,
            json,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let path = export_path(&tenant, &realm, &name)?;
            let snapshot = snapshot_path(&tenant, &realm, &name)?;
            let need = |value: Option<Value>, what: &str| {
                value.ok_or_else(|| Error::Config(format!("journey {name:?} has no {what}")))
            };
            let (left_label, left, right_label, right) = if local_vs_snapshot {
                (
                    "local",
                    need(read_local_value(&path)?, "local export")?,
                    "snapshot",
                    need(read_snapshot(&snapshot)?, "snapshot")?,
                )
            } else if snapshot_vs_remote {
                (
                    "snapshot",
                    need(read_snapshot(&snapshot)?, "snapshot")?,
                    "remote",
                    need(
                        read_remote_value(&tenant, &realm, &name).await?,
                        "copy on the tenant",
                    )?,
                )
            } else {
                (
                    "local",
                    need(read_local_value(&path)?, "local export")?,
                    "remote",
                    need(
                        read_remote_value(&tenant, &realm, &name).await?,
                        "copy on the tenant",
                    )?,
                )
            };
            for (label, copy) in [(left_label, &left), (right_label, &right)] {
                for note in copy_notes(label, copy) {
                    eprintln!("note: journey {name}: {note}");
                }
            }
            // The right side is the tenant's copy unless only local and
            // snapshot are compared.
            let current = (!local_vs_snapshot).then_some(&right);
            // Name a node by the newer side: the tenant's in a
            // snapshot-vs-remote diff, otherwise the left (local) copy.
            let parts = if snapshot_vs_remote {
                drift::changed_parts(&right, &left, current)
            } else {
                drift::changed_parts(&left, &right, current)
            };
            let shown = drift::shown_changes(&left, &right);
            if json {
                print_json(&serde_json::json!({
                    "journey": name,
                    "realm": realm,
                    "left": left_label,
                    "right": right_label,
                    "parts": parts,
                    "differences": shown,
                }))?;
            } else if shown.is_empty() {
                println!("journey {name}: {left_label} and {right_label} match");
            } else {
                for part in &parts {
                    println!("{}", part.label());
                    let prefix = part.pointer();
                    for change in shown
                        .iter()
                        .filter(|c| c.path == prefix || c.path.starts_with(&format!("{prefix}/")))
                    {
                        let render = |value: &Option<Value>| match value {
                            Some(value) => value.to_string(),
                            None => "(absent)".into(),
                        };
                        println!(
                            "  {}\n    {left_label}:  {}\n    {right_label}: {}",
                            change.path[prefix.len()..].trim_start_matches('/'),
                            render(&change.left),
                            render(&change.right)
                        );
                    }
                }
            }
            if shown.is_empty() {
                Ok(())
            } else {
                Err(Error::Config(format!(
                    "journey {name}: {left_label} and {right_label} differ in {} place(s)",
                    shown.len()
                )))
            }
        }
        JourneyCommand::Delete {
            name,
            force,
            realm,
            tenant,
            yes,
        } => {
            let tenant = tenant_for(tenant)?;
            let ok = ensure_prod_confirmed(&tenant, yes)?;
            let realm = realm_arg("journey", realm)?;
            if !force {
                eprintln!(
                    "would delete journey {name} from {tenant}/{realm}; pass --force to delete it"
                );
                return Err(Error::Config("journey delete requires --force".into()));
            }
            api::delete_tree(&tenant, &realm, &name, ok.confirmed_prod).await?;
            remove_snapshot_if_present(&tenant, &realm, &name)?;
            println!("deleted journey {name}");
            Ok(())
        }
        JourneyCommand::UsingScript {
            script_id,
            realm,
            tenant,
            json,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let mut matches = Vec::new();
            let mut unread = Vec::new();
            let (names, skipped) = api::list_trees_checked(&tenant, &realm).await?;
            for row in &skipped {
                eprintln!("warning: skipped {row}");
            }
            unread.extend(skipped);
            let searches: Vec<_> = names
                .iter()
                .map(|name| search_journey(&tenant, &realm, name, &script_id))
                .collect();
            let searches: Vec<ScriptSearch> = stream::iter(searches)
                .buffered(api::READ_CONCURRENCY)
                .collect()
                .await;
            for (name, search) in names.into_iter().zip(searches) {
                if search.found {
                    matches.push(name);
                } else {
                    unread.extend(
                        search
                            .unread
                            .into_iter()
                            .map(|what| format!("{name}: {what}")),
                    );
                }
            }
            if json && unread.is_empty() {
                print_json(&matches)?;
            } else if json {
                print_json(
                    &serde_json::json!({"journeys": matches, "incomplete": true, "unread": unread}),
                )?;
            } else {
                let rows = matches
                    .iter()
                    .map(|name| vec![name.clone()])
                    .collect::<Vec<_>>();
                print_table(&["JOURNEY"], &rows);
            }
            eprintln!("{} journeys reference script {script_id}", matches.len());
            if !unread.is_empty() {
                return Err(Error::Config(format!(
                    "the search is incomplete: {} read(s) failed ({}), so a journey not listed \
                     may still reference script {script_id}",
                    unread.len(),
                    unread.join("; ")
                )));
            }
            Ok(())
        }
        JourneyCommand::Nodes {
            tag,
            json,
            realm,
            tenant,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let mut node_types = api::list_node_types(&tenant, &realm).await?;
            if let Some(tag) = tag.as_deref() {
                node_types.retain(|node_type| node_type_matches_tag(node_type, tag));
            }
            let count = node_types.len();
            if json {
                print_json(&node_types)?;
            } else {
                print_node_types(&node_types);
            }
            eprintln!("{count} node types");
            Ok(())
        }
        JourneyCommand::NodeSchema {
            node_type,
            realm,
            tenant,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let schema = api::node_schema(&tenant, &realm, &node_type).await?;
            println!("{}", serde_json::to_string_pretty(&schema)?);
            Ok(())
        }
        JourneyCommand::NodeTemplate {
            node_type,
            realm,
            tenant,
        } => {
            let tenant = tenant_for(tenant)?;
            let realm = realm_arg("journey", realm)?;
            let template = api::node_template(&tenant, &realm, &node_type).await?;
            println!("{}", serde_json::to_string_pretty(&template)?);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use serde_json::json;

    #[test]
    fn journey_pull_wires_normalized_export_content_into_the_shared_decision() {
        let remote = json!({
            "tree": {"_rev": "remote", "name": "Login"},
            "nodes": {"node-1": {"_rev": "remote", "value": 2}}
        });
        let same = br#"{"nodes":{"node-1":{"value":2,"_rev":"local"}},"tree":{"name":"Login","_rev":"local"}}"#;
        assert_eq!(
            pull_decision(Some(same), &remote, None),
            PullDecision::Unchanged
        );
    }

    #[test]
    fn protected_journey_pull_backs_up_original_bytes_and_installs() {
        let dir = std::env::temp_dir().join(format!("journey-pull-{}", uuid::Uuid::new_v4()));
        let path = dir.join("Login.json");
        let snapshot = dir.join("snapshot.json");
        let backups = dir.join("backups");
        let original = b"{ malformed local bytes";
        let remote_value = json!({"tree": {"name": "Login"}, "nodes": {}});
        let remote = parse_export_value(remote_value.clone(), "test").unwrap();
        write_bytes(&path, original).unwrap();

        let backup = install_pull_at(
            &path,
            &snapshot,
            &backups,
            "alpha",
            "Login",
            &remote,
            Some(original),
            std::fs::read(&snapshot).ok().as_deref(),
            PullDecision::Protected,
            false,
        )
        .unwrap()
        .unwrap();

        assert_eq!(std::fs::read(backup).unwrap(), original);
        assert!(api::content_equal(
            &serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap(),
            &remote_value
        ));
        assert!(api::content_equal(
            &serde_json::from_slice::<Value>(&std::fs::read(&snapshot).unwrap()).unwrap(),
            &remote_value
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push of an export left as it was moves only the snapshot.
    #[test]
    fn journey_pull_refuses_a_push_made_after_preflight() {
        let dir = std::env::temp_dir().join(format!("journey-pull-push-{}", uuid::Uuid::new_v4()));
        let path = dir.join("export.json");
        let snapshot = dir.join("snapshot.json");
        let backups = dir.join("backups");
        write_bytes(&path, b"local").unwrap();
        write_bytes(&snapshot, b"pushed").unwrap();
        let remote =
            parse_export_value(json!({"tree": {"name": "Remote"}, "nodes": {}}), "test").unwrap();

        let error = install_pull_at(
            &path,
            &snapshot,
            &backups,
            "alpha",
            "Login",
            &remote,
            Some(b"local"),
            Some(b"before the push"),
            PullDecision::Protected,
            false,
        )
        .unwrap_err();

        assert!(error.to_string().contains("changed during pull preflight"));
        assert_eq!(std::fs::read(&path).unwrap(), b"local");
        assert_eq!(std::fs::read(&snapshot).unwrap(), b"pushed");
        assert!(!backups.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn journey_pull_refuses_a_local_edit_made_after_preflight() {
        let dir = std::env::temp_dir().join(format!("journey-pull-race-{}", uuid::Uuid::new_v4()));
        let path = dir.join("Login.json");
        let snapshot = dir.join("snapshot.json");
        let backups = dir.join("backups");
        let preflight = br#"{"tree":{"name":"Login"},"nodes":{}}"#;
        let newer = br#"{"tree":{"name":"Newer edit"},"nodes":{}}"#;
        write_bytes(&path, preflight).unwrap();
        write_bytes(&snapshot, b"old snapshot").unwrap();
        write_bytes(&path, newer).unwrap();
        let remote =
            parse_export_value(json!({"tree": {"name": "Remote"}, "nodes": {}}), "test").unwrap();

        let error = install_pull_at(
            &path,
            &snapshot,
            &backups,
            "alpha",
            "Login",
            &remote,
            Some(preflight),
            std::fs::read(&snapshot).ok().as_deref(),
            PullDecision::Install,
            false,
        )
        .unwrap_err();

        assert!(error.to_string().contains("changed during pull preflight"));
        assert_eq!(std::fs::read(&path).unwrap(), newer);
        assert_eq!(std::fs::read(&snapshot).unwrap(), b"old snapshot");
        assert!(!backups.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_journey_install_does_not_advance_snapshot() {
        let dir = std::env::temp_dir().join(format!("journey-pull-{}", uuid::Uuid::new_v4()));
        let path = dir.join("Login.json");
        let snapshot = dir.join("snapshot.json");
        let backups = dir.join("backups");
        std::fs::create_dir_all(&path).unwrap();
        write_bytes(&snapshot, b"old snapshot").unwrap();
        let remote = parse_export_value(json!({"tree": {}, "nodes": {}}), "test").unwrap();

        assert!(
            install_pull_at(
                &path,
                &snapshot,
                &backups,
                "alpha",
                "Login",
                &remote,
                Some(b"old local"),
                std::fs::read(&snapshot).ok().as_deref(),
                PullDecision::Install,
                false,
            )
            .is_err()
        );
        assert_eq!(std::fs::read(&snapshot).unwrap(), b"old snapshot");
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn parsed_journey_pull_force(flags: &[&str]) -> crate::cli::force::OperationAndBackupForce {
        let cli = crate::cli::Cli::try_parse_from(
            ["aic", "journey", "pull", "Login"]
                .into_iter()
                .chain(flags.iter().copied()),
        )
        .unwrap();
        let Some(crate::cli::Command::Journey {
            command: JourneyCommand::Pull { force, .. },
        }) = cli.command
        else {
            panic!("expected journey pull")
        };
        force
    }

    #[test]
    fn parsed_backup_permission_controls_the_journey_pull_installer() {
        // Red if `if !skip_backup` in `install_pull_at` is deleted (always
        // writes a backup) or inverted (writes one only when `--force=backup`).
        for (flags, expect_backup) in [(&[][..], true), (&["--force=backup"][..], false)] {
            let force = parsed_journey_pull_force(flags);
            let dir =
                std::env::temp_dir().join(format!("journey-backup-perm-{}", uuid::Uuid::new_v4()));
            let path = dir.join("workspace/sandbox/journeys/alpha/Login.json");
            let snapshot = dir.join("workspace/sandbox/journeys/alpha/.snapshots/Login.json");
            let backups = dir.join("workspace/sandbox/.aic-sync/backups");
            let original = br#"{"tree":{"name":"Login"},"nodes":{}}"#;
            let remote_value = json!({"tree": {"name": "Remote"}, "nodes": {}});
            let remote = parse_export_value(remote_value.clone(), "test").unwrap();
            write_bytes(&path, original).unwrap();

            let backup = install_pull_at(
                &path,
                &snapshot,
                &backups,
                "alpha",
                "Login",
                &remote,
                Some(original),
                std::fs::read(&snapshot).ok().as_deref(),
                PullDecision::Protected,
                force.backup(),
            )
            .unwrap();

            assert!(api::content_equal(
                &serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap(),
                &remote_value
            ));
            assert_eq!(backup.is_some(), expect_backup);
            assert_eq!(backups.exists(), expect_backup);
            if let Some(backup) = backup {
                assert_eq!(std::fs::read(backup).unwrap(), original);
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn journey_pull_parses_operation_and_backup_permissions_independently() {
        for args in [
            vec!["--force"],
            vec!["--force=backup"],
            vec!["--force", "--force=backup"],
        ] {
            let cli = crate::cli::Cli::try_parse_from(
                ["aic", "journey", "pull", "Login"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
            .unwrap();
            let Some(crate::cli::Command::Journey {
                command: JourneyCommand::Pull { force, .. },
            }) = cli.command
            else {
                panic!("expected journey pull")
            };
            assert_eq!(force.operation(), args.contains(&"--force"));
            assert_eq!(force.backup(), args.contains(&"--force=backup"));
            assert_eq!(
                crate::pullguard::needs_consent(PullDecision::Protected, force.operation()),
                !args.contains(&"--force")
            );
        }
    }

    #[test]
    fn journey_realm_defaults_to_alpha_and_accepts_bravo() {
        assert_eq!(realm_arg("journey", None).unwrap(), "alpha");
        assert_eq!(realm_arg("journey", Some("bravo".into())).unwrap(), "bravo");
    }

    #[test]
    fn journey_realm_rejects_other_realms() {
        let error = realm_arg("journey", Some("root".into())).unwrap_err();
        assert!(error.to_string().contains("alpha or bravo"));
    }

    #[test]
    fn journey_push_and_delete_forward_production_consent() {
        for verb in ["push", "delete"] {
            let cli = crate::cli::Cli::try_parse_from([
                "aic", "journey", verb, "Login", "--force", "--yes",
            ])
            .unwrap();
            let Some(crate::cli::Command::Journey { command }) = cli.command else {
                panic!("expected journey command");
            };
            let yes = match command {
                JourneyCommand::Push { yes, .. } | JourneyCommand::Delete { yes, .. } => yes,
                other => panic!("expected journey mutation, got {other:?}"),
            };
            let ok = crate::cli::prod_write_ok(crate::config::TenantTheme::Production, "prod", yes)
                .unwrap();
            assert!(ok.confirmed_prod);
        }

        assert!(
            crate::cli::prod_write_ok(crate::config::TenantTheme::Production, "prod", false,)
                .is_err()
        );
    }

    #[test]
    fn export_path_rejects_names_with_path_separators() {
        let error = export_path("sandbox", "alpha", "folder/GetIP").unwrap_err();
        assert!(error.to_string().contains("path separator"));
    }

    #[test]
    fn export_path_uses_the_journey_workspace_tree() {
        let paths = ProjectPaths::new(PathBuf::from("/project")).unwrap();
        assert_eq!(
            export_path_with(&paths, "sandbox", "bravo", "GetIP"),
            PathBuf::from("/project/workspace/sandbox/journeys/bravo/GetIP.json")
        );
    }

    #[test]
    fn snapshot_path_rejects_names_with_path_separators() {
        let error = snapshot_path("sandbox", "alpha", "folder/GetIP").unwrap_err();
        assert!(error.to_string().contains("path separator"));
    }

    #[test]
    fn snapshot_path_uses_snapshots_sibling_directory() {
        let paths = ProjectPaths::new(PathBuf::from("/project")).unwrap();
        assert_eq!(
            snapshot_path_with(&paths, "sandbox", "bravo", "GetIP"),
            PathBuf::from("/project/workspace/sandbox/journeys/bravo/.snapshots/GetIP.json")
        );
    }

    #[test]
    fn node_type_tag_filter_matches_case_insensitively() {
        let node_type = api::NodeType {
            id: "ScriptedDecisionNode".into(),
            name: "Scripted Decision".into(),
            tags: vec!["Basic Authn".into(), "Marketplace".into()],
            help: String::new(),
            collection: false,
        };

        assert!(node_type_matches_tag(&node_type, "basic"));
        assert!(node_type_matches_tag(&node_type, "AUTHN"));
        assert!(node_type_matches_tag(&node_type, "market"));
        assert!(!node_type_matches_tag(&node_type, "mfa"));
    }

    fn export_with(tree_label: &str, script_id: &str, rev: &str) -> Value {
        json!({
            "tree": {
                "_rev": rev,
                "nodes": {
                    "node-a": {
                        "displayName": tree_label,
                        "nodeType": "ScriptedDecisionNode"
                    }
                }
            },
            "nodes": {
                "node-a": {
                    "_rev": rev,
                    "script": script_id
                }
            }
        })
    }

    #[test]
    fn push_decision_returns_nothing_to_do_when_local_matches_remote() {
        let local = export_with("same", "script-a", "local-rev");
        let remote = export_with("same", "script-a", "remote-rev");

        assert_eq!(
            push_decision(&local, &remote, None, false, false, &[]),
            PushDecision::NothingToDo
        );
    }

    #[test]
    fn push_decision_pushes_when_remote_matches_snapshot_and_local_differs() {
        let snapshot = export_with("old", "script-a", "snapshot-rev");
        let remote = export_with("old", "script-a", "remote-rev");
        let local = export_with("new", "script-a", "local-rev");

        assert_eq!(
            push_decision(&local, &remote, Some(&snapshot), false, false, &[]),
            PushDecision::Push
        );
    }

    #[test]
    fn push_decision_blocks_when_remote_drifted_without_force() {
        let snapshot = export_with("old", "script-a", "snapshot-rev");
        let remote = export_with("remote-change", "script-b", "remote-rev");
        let local = export_with("local-change", "script-a", "local-rev");

        assert_eq!(
            push_decision(&local, &remote, Some(&snapshot), false, false, &[]),
            PushDecision::Blocked(PushBlockReason::RemoteDrift {
                tree_changed: true,
                nodes_changed: 1,
            })
        );
    }

    #[test]
    fn push_decision_allows_remote_drift_with_force() {
        let snapshot = export_with("old", "script-a", "snapshot-rev");
        let remote = export_with("remote-change", "script-b", "remote-rev");
        let local = export_with("local-change", "script-a", "local-rev");

        assert_eq!(
            push_decision(&local, &remote, Some(&snapshot), true, false, &[]),
            PushDecision::Push
        );
    }

    #[test]
    fn push_decision_blocks_missing_snapshot_without_force() {
        let remote = export_with("old", "script-a", "remote-rev");
        let local = export_with("new", "script-a", "local-rev");

        assert_eq!(
            push_decision(&local, &remote, None, false, false, &[]),
            PushDecision::Blocked(PushBlockReason::MissingSnapshot)
        );
    }

    #[test]
    fn push_decision_allows_missing_snapshot_with_force() {
        let remote = export_with("old", "script-a", "remote-rev");
        let local = export_with("new", "script-a", "local-rev");

        assert_eq!(
            push_decision(&local, &remote, None, true, false, &[]),
            PushDecision::Push
        );
    }

    #[test]
    fn scripted_node_matcher_checks_script_fields() {
        assert!(node_config_references_script(
            &json!({"script": "script-a"}),
            "script-a"
        ));
        assert!(node_config_references_script(
            &json!({"scriptId": "script-a"}),
            "script-a"
        ));
        assert!(!node_config_references_script(
            &json!({"script": "script-b"}),
            "script-a"
        ));
        assert!(!node_config_references_script(&json!({}), "script-a"));
    }

    /// Regression (review round 5 P1-4): the search read only nodes whose
    /// type name contains `Script`, so a `DeviceMatchNode` — documented to
    /// hold its script in `script` — was never read and a journey using the
    /// script through one was not found. The discriminating input is that
    /// node, listed by the tree and, separately, by a page. The control is a
    /// `SetSuccessUrlNode` that is never read.
    #[tokio::test]
    async fn a_device_match_node_using_the_script_is_found() {
        for in_page in [false, true] {
            let tree = if in_page {
                json!({"nodes": {"page": {"nodeType": "PageNode"}, "plain": {"nodeType": "SetSuccessUrlNode"}}})
            } else {
                json!({"nodes": {"device": {"nodeType": "DeviceMatchNode"}, "plain": {"nodeType": "SetSuccessUrlNode"}}})
            };
            let reads = std::cell::RefCell::new(Vec::new());
            let found = journey_uses_script_with(&tree, "used", |node_type, id| {
                reads.borrow_mut().push(format!("{node_type}/{id}"));
                async move {
                    Ok(match id.as_str() {
                        "page" => {
                            json!({"nodes": [{"_id": "device", "nodeType": "DeviceMatchNode"}]})
                        }
                        "device" => json!({"useScript": true, "script": "used"}),
                        _ => json!({}),
                    })
                }
            })
            .await
            .found;
            assert!(found, "in_page={in_page}");
            let reads = reads.into_inner();
            assert!(
                reads.contains(&"DeviceMatchNode/device".to_string()),
                "{reads:?}"
            );
            assert!(
                !reads.iter().any(|read| read.contains("plain")),
                "{reads:?}"
            );
        }
    }

    /// `--force=reuse` alone overrides the reuse refusal; bare `--force`
    /// overrides the snapshot checks and nothing else.
    #[test]
    fn push_decision_refuses_reuse_unless_its_own_guard_is_given() {
        let local = json!({"tree": {"name": "Login"}, "nodes": {"n": {"v": 2}}});
        let remote = json!({"tree": {"name": "Login"}, "nodes": {}});
        let reused = ["UsernameCollectorNode/n".to_string()];
        let decide =
            |force, reuse| push_decision(&local, &remote, Some(&remote), force, reuse, &reused);
        assert_eq!(
            decide(true, false),
            PushDecision::Blocked(PushBlockReason::Reuse(reused.to_vec()))
        );
        assert_eq!(decide(false, true), PushDecision::Push);
        assert_eq!(
            push_decision(&local, &remote, Some(&remote), false, false, &[]),
            PushDecision::Push
        );
        let message = push_block_message("Login", &PushBlockReason::Reuse(reused.to_vec()));
        assert!(message.contains("UsernameCollectorNode/n"), "{message}");
        assert!(message.contains("--force=reuse"), "{message}");
    }

    #[test]
    fn script_search_refs_returns_script_nodes_and_pages_only() {
        let (mut refs, problems) = script_search_refs(&json!({
            "nodes": {
                "script": {"nodeType": "ScriptedDecisionNode"},
                "page": {"nodeType": "PageNode"},
                "plain": {"nodeType": "SetSuccessUrlNode"}
            }
        }));
        refs.sort();

        assert_eq!(
            refs,
            vec![
                ("page".to_string(), "PageNode".to_string()),
                ("script".to_string(), "ScriptedDecisionNode".to_string())
            ]
        );
        assert!(problems.is_empty(), "{problems:?}");
    }

    /// Drives the real search with a stub reader. The discriminating input
    /// is a script used only by a page's child: a search that does not
    /// queue a page's scripted children reads the page and stops.
    #[tokio::test]
    async fn a_script_used_only_inside_a_page_is_found() {
        let tree = json!({"nodes": {
            "page": {"nodeType": "PageNode"},
            "plain": {"nodeType": "SetSuccessUrlNode"}
        }});
        let search = |script_id: &'static str| {
            let tree = tree.clone();
            async move {
                let reads = std::cell::RefCell::new(Vec::new());
                let found = journey_uses_script_with(&tree, script_id, |node_type, id| {
                    reads.borrow_mut().push(format!("{node_type}/{id}"));
                    async move {
                        Ok(match id.as_str() {
                            "page" => json!({"nodes": [
                                {"_id": "user", "nodeType": "UsernameCollectorNode"},
                                {"_id": "script", "nodeType": "ScriptedDecisionNode"}
                            ]}),
                            "script" => json!({"script": "used"}),
                            _ => json!({}),
                        })
                    }
                })
                .await
                .found;
                (found, reads.into_inner())
            }
        };
        let (found, reads) = search("used").await;
        assert!(found);
        // Only script-typed children are read; the plain tree node never is.
        assert_eq!(reads, ["PageNode/page", "ScriptedDecisionNode/script"]);
        let (found, _) = search("other").await;
        assert!(!found, "the control: a script nothing uses");
    }

    /// Regression (review round 4 P1-2): one page entry without a `nodeType`
    /// made the search skip the whole page, so a valid scripted sibling using
    /// the script was never read and `using-script` answered "none". The
    /// discriminating input is that malformed entry beside the scripted child.
    #[tokio::test]
    async fn a_malformed_page_entry_does_not_hide_a_scripted_sibling() {
        let tree = json!({"nodes": {"page": {"nodeType": "PageNode"}}});
        let found = journey_uses_script_with(&tree, "used", |_, id| async move {
            Ok(match id.as_str() {
                "page" => json!({"nodes": [
                    {"_id": "bad"},
                    {"_id": "script", "nodeType": "ScriptedDecisionNode"}
                ]}),
                "script" => json!({"script": "used"}),
                _ => json!({}),
            })
        })
        .await
        .found;
        assert!(found);
    }

    /// Regression (review round 6 P2-4): the candidate decisions the round-5
    /// test left unpinned. Each case is a page whose only script reference is
    /// one child: a `DeviceMatchNode` with `useScript: false` (still a
    /// reference), a `ConfigProviderNode` (listed), and a `ClientScriptNode`
    /// (read only through the `Script` name fallback). Each must be found
    /// with exactly one read of that child after the page's.
    #[tokio::test]
    async fn every_candidate_kind_is_read_once_and_found() {
        let tree = json!({"nodes": {"page": {"nodeType": "PageNode"}}});
        for (node_type, config) in [
            (
                "DeviceMatchNode",
                json!({"useScript": false, "script": "used"}),
            ),
            (
                "ConfigProviderNode",
                json!({"script": "used", "scriptInputs": ["*"]}),
            ),
            ("ClientScriptNode", json!({"script": "used"})),
        ] {
            let reads = std::cell::RefCell::new(Vec::new());
            let search = journey_uses_script_with(&tree, "used", |read_type, id| {
                reads.borrow_mut().push(format!("{read_type}/{id}"));
                let config = config.clone();
                async move {
                    Ok(match id.as_str() {
                        "page" => json!({"nodes": [{"_id": "child", "nodeType": node_type}]}),
                        _ => config,
                    })
                }
            })
            .await;
            assert!(search.found, "{node_type}");
            assert_eq!(
                reads.into_inner(),
                ["PageNode/page".to_string(), format!("{node_type}/child")],
                "{node_type}"
            );
        }
    }
}
