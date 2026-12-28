//! `aic script` parser and command implementation.

use clap::Subcommand;

use crate::cli::diff::show_diff;
use crate::cli::force::{
    OperationAndBackupForce, OperationAndSyntaxCheckForce, OperationForce, SyntaxCheckForce,
};
use crate::cli::{
    confirm_destructive, print_json, print_table, prod_hint, prompt_available,
    protected_pull_prompt, tenant_for,
};
use crate::config::{self, ProjectConfig, TenantTheme};
use crate::scripts::{self as script, Namespace};
use crate::{Error, Result};

/// Whether a per-script failure should abandon the rest of a batch.
///
/// A batch reports and carries on by default. `sync` and `push all` used to
/// put a bare `?` on the per-script call, so one stale snapshot entry whose
/// remote had been deleted — a 404 on fetch — abandoned every script queued
/// behind it, having already written the ones before it. The operator saw a
/// transport error and no summary, which is the same shape as discarding an
/// outcome: a per-script result escaping as a whole-run verdict.
///
/// The exceptions are failures about the *caller* rather than the script.
/// Without authority, or past a rate limit, the remaining scripts cannot
/// succeed either, and retrying each one is pointless work — for 429 it
/// actively makes things worse, and AIC's write limits are tighter than its
/// read limits (`.ai/core.md` §8). A missing prod confirmation is the same:
/// the answer will not change per script.
fn batch_fatal(e: &Error) -> bool {
    matches!(
        e,
        Error::Api {
            status: 401 | 403 | 429,
            ..
        } | Error::Auth(_)
            | Error::AgentLocked
            | Error::AuthRequired
            | Error::AgentProtocolMismatch
            | Error::ProdConfirmRequired
    )
}

/// Map the CLI's scoped permission onto the engine's gate.
fn gate_for(skip_syntax_check: bool) -> script::sync::SyntaxGate {
    if skip_syntax_check {
        script::sync::SyntaxGate::Skip
    } else {
        script::sync::SyntaxGate::Check
    }
}

/// Report a refused write. Shared by every CLI verb so the remedy is worded
/// once — and it names the syntax-check scope rather than bare `--force`,
/// which does not (and must not) get past this. `create` and `copy` reach it too: they
/// used to print whatever `Error::Config` the engine had folded the refusal
/// into, which named neither the missing coordinates nor the remedy.
fn report_refusal(full: &str, refusal: &script::syntax::Refusal) {
    use script::syntax::Refusal;
    eprintln!("{full}: {} — nothing was written", refusal.summary());
    for line in refusal.detail() {
        eprintln!("  {line}");
    }
    eprintln!(
        "  {}",
        match refusal {
            Refusal::Rejected(_) => {
                "fix the source, or pass --force=syntax-check to write it anyway"
            }
            // A no-verdict refusal may be a tenant having a bad minute, so
            // retrying is the first thing to try — unlike a rejection, where
            // retrying the same bytes gets the same answer, or an unsupported
            // engine, where no retry can ever help.
            Refusal::NoVerdict(_) => {
                "retry, or pass --force=syntax-check to write it unchecked"
            }
            Refusal::Unsupported(_) =>
                "pass --force=syntax-check to write it unchecked (retrying cannot help)",
            // No flag: a bundle built for another script is wrong whether or
            // not it parses. Deleting the banner is the deliberate way past.
            Refusal::WrongTarget { .. } => {
                "rebuild with `npm run build`, or push the script the banner names; \
                 delete the banner to push it as hand-written source"
            }
            Refusal::MarkedForOther { .. } => {
                "push it to the script the marker names, or rebuild it for this one; \
                 delete the marker to push it unmarked"
            }
            // No flag gets past this one either: the bytes are not a script
            // aic can read, so re-pull or repair the local file.
            Refusal::Undecodable(_) => "repair the local file, or re-pull it from the tenant",
            Refusal::AbsentMembers(_) => {
                "use the replacement named, or pass --force=syntax-check to write it anyway"
            }
        }
    );
}

/// One clause for a push outcome that is neither a plain write nor a refusal.
/// Enough for a batch line: a forced retry that stopped short has to say so,
/// and a catch-all that says nothing is how a refusal came to be reported as a
/// successful push.
fn push_outcome_note(outcome: &script::sync::PushOutcome) -> String {
    use script::sync::PushOutcome;
    match outcome {
        PushOutcome::Pushed => "pushed".into(),
        PushOutcome::NotConfirmed(reason) => reason.message(),
        PushOutcome::Unchanged => "no local changes to push".into(),
        PushOutcome::AlreadyInSync => "remote already matched local; snapshot refreshed".into(),
        PushOutcome::Conflict(_) => "remote changed again — re-run to resolve".into(),
        PushOutcome::Refused { refusal, .. } => refusal.headline(),
    }
}

fn pull_backup_note(status: &script::sync::PullStatus) -> String {
    match status {
        script::sync::PullStatus::LocalBackedUp(path) => {
            format!(
                "; local source backed up to {}",
                crate::config::display_path(path)
            )
        }
        _ => String::new(),
    }
}

fn sync_failure(refused: u32, failed: u32, conflicts: usize, remote_missing: usize) -> Result<()> {
    if refused == 0 && failed == 0 && conflicts == 0 && remote_missing == 0 {
        return Ok(());
    }
    Err(Error::Config(format!(
        "sync left {conflicts} conflict(s) and {remote_missing} missing remote script(s) unresolved, {refused} write(s) refused, and {failed} operation(s) failed"
    )))
}

#[derive(Subcommand, Debug)]
pub enum ScriptCommand {
    /// List scripts on the tenant. Optional <ref> narrows the listing:
    /// a namespace (`bravo`, `endpoint`) or one script (`bravo/Foo`).
    List {
        /// Namespace or full-name to filter by (default: everything).
        reference: Option<String>,
        #[arg(
            long,
            value_name = "TEXT",
            help = "Only AM scripts whose context or workspace slug contains TEXT"
        )]
        context: Option<String>,
        /// Only the scripts AM ships (`default: true`), which is what the
        /// DEFAULT column reports. This is NOT the realm's configured default
        /// for a context — that lives in `aic oauth provider get`.
        #[arg(
            long,
            conflicts_with = "no_default",
            help = "Only product-shipped scripts (the DEFAULT column, not the realm's configured default)"
        )]
        default: bool,
        /// The complement: everything someone added to this tenant.
        #[arg(
            long = "no-default",
            help = "Exclude product-shipped scripts — everything added to this tenant"
        )]
        no_default: bool,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(long, help = "Print scripts as JSON")]
        json: bool,
    },
    /// Create a new standalone script and pull its canonical server form.
    Create {
        #[arg(help = "<namespace>/<name>")]
        reference: String,
        #[arg(long, help = "AM scripting context or workspace folder slug")]
        context: Option<String>,
        #[arg(long, value_name = "FILE", help = "Read the source from FILE")]
        from: Option<crate::config::UserPath>,
        #[arg(long)]
        language: Option<String>,
        #[arg(long = "evaluator-version")]
        evaluator_version: Option<String>,
        #[arg(long)]
        description: Option<String>,
        /// AM only: create the script with this UUID instead of a fresh one,
        /// so it matches a repository that names scripts by id. Refused when
        /// the tenant already has a script with that id.
        #[arg(long, value_name = "UUID")]
        id: Option<String>,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
        #[command(flatten)]
        force: SyntaxCheckForce,
    },
    /// Rename an AM script, keeping its id. The script must be in sync;
    /// callers that `require` a library by name are not updated.
    Rename {
        #[arg(help = "<realm>/<name>")]
        reference: String,
        #[arg(help = "The new name (same realm)")]
        new_name: String,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
        #[command(flatten)]
        force: SyntaxCheckForce,
    },
    /// Compare the AM script ids a configuration directory declares with the
    /// tenant's, by name. Read-only; exits non-zero on any disagreement.
    Ids {
        /// A directory of exported config, e.g. an fr-config-manager tree.
        dir: crate::config::UserPath,
        /// Realm for files whose path has no `realms/<realm>/` component.
        #[arg(long, default_value = "alpha")]
        realm: String,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Write one AM script the way `fr-config-pull scripts` writes it.
    Export {
        #[arg(help = "<realm>/<name>, for example alpha/custom_widget")]
        reference: String,
        /// Root of the fr-config-manager tree (`realms/` is created under it).
        #[arg(long, value_name = "DIR")]
        config_dir: crate::config::UserPath,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(long, help = "Print the result as JSON")]
        json: bool,
        #[arg(long, help = "List the paths and write nothing")]
        dry_run: bool,
        /// Overwrite a file that differs, after backing the old bytes up.
        #[command(flatten)]
        force: OperationForce,
    },
    /// Copy a standalone script, including its complete raw config.
    Copy {
        source: String,
        destination: String,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
        #[command(flatten)]
        force: SyntaxCheckForce,
    },
    /// Delete a standalone script from the tenant. Keeps the local file and forgets its sync record.
    Delete {
        #[arg(help = "<namespace>/<name>")]
        reference: String,
        #[command(flatten)]
        force: OperationForce,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
    },
    /// Pull script(s) into the workspace.
    ///
    /// With no <ref>, opens a fuzzy picker (alphabetical; `!` = local changes,
    /// `-` = not pulled). Otherwise <ref> is `<namespace>/<name>` for one (e.g.
    /// `bravo/Foo`, `endpoint/validateQueryFilter`), a bare namespace
    /// (`bravo`, `endpoint`) for all of it, or `all` for everything. A bare
    /// name uses the namespace of your current directory.
    Pull {
        #[arg(help = "<namespace>/<name>, a namespace, `all`, or empty to pick interactively")]
        reference: Option<String>,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Refresh only tracked scripts whose local file is untouched since
        /// the last sync (or already matches the tenant). Skips local edits
        /// and untracked scripts, so it never needs --force. Clears stale
        /// "modified on remote" status rows.
        #[arg(long)]
        unmodified_only: bool,
        #[command(flatten)]
        force: OperationAndBackupForce,
    },
    /// Push a local edit back to the tenant (requires a prior pull). With no
    /// <ref>, opens a fuzzy picker (changed scripts marked `!`, listed first).
    /// `all` pushes every synced script. <ref> is `<namespace>/<name>`.
    Push {
        #[arg(help = "<namespace>/<name>, `all`, or empty to pick interactively")]
        reference: Option<String>,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Make every selected tracked tenant script match its local source.
        ///
        /// Includes scripts whose local source equals the snapshot, and
        /// overwrites remote drift. Does **not** create or adopt untracked
        /// scripts or override the syntax pre-flight.
        #[command(flatten)]
        force: OperationAndSyntaxCheckForce,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
    },
    /// Show the sync state of synced scripts. A full `<namespace>/<name>`
    /// selects exactly that script (case-sensitive) and, if it is not tracked,
    /// asks the tenant whether it exists; anything else filters by group,
    /// namespace or fragment.
    Status {
        #[arg(
            help = "Exact ref (endpoint/foo), or a filter: group (am/idm), namespace (alpha/endpoint/…), or any fragment (default: all)"
        )]
        reference: Option<String>,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Compare the tenant's copy of an exact ref against this file — a
        /// build artefact, say — by SHA-256. Records nothing.
        #[arg(long, value_name = "FILE")]
        against: Option<crate::config::UserPath>,
        /// Exit non-zero unless every selected script matches the tenant (in
        /// sync, or converged) and at least one was selected — or, with
        /// --against, unless the file matches the tenant's copy (the workspace
        /// copy is then reported, not judged). For deployment gates.
        #[arg(long)]
        check: bool,
        #[arg(long, help = "Print the status rows as JSON")]
        json: bool,
    },
    /// Show who created and last modified a script, and when.
    ///
    /// Resolves AM's principal DNs to names. Only AM scripts record this —
    /// every IDM config object (`endpoint/`, `schedule/`, `managed/`, `sync/`)
    /// carries no authorship at all, and `who` says so rather than guessing.
    /// The fields only ever name the *latest* writer; `--history` lists earlier
    /// ones from the log API.
    Who {
        #[arg(
            help = "<namespace>/<name> (e.g. alpha/Email OTP), or a bare name in a workspace subdir"
        )]
        reference: String,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(
            long,
            help = "Also list recent successful updates from the log API (30-day server retention)"
        )]
        history: bool,
        #[arg(
            long,
            default_value_t = 60,
            help = "History lookback in minutes (max 1440)"
        )]
        minutes: u32,
        #[arg(long, help = "Print as JSON")]
        json: bool,
    },
    /// Bidirectionally sync the workspace with the tenant: push local-only
    /// changes, pull remote-only changes, and resolve conflicts or deleted scripts.
    /// Scope with an optional <ref>; default reconciles everything synced.
    ///
    /// A script deleted on the tenant prompts (skip, re-create, forget); with no
    /// terminal it is left unresolved and the command exits non-zero. To resolve
    /// it without a prompt: `--resolve remote --force` forgets the sync record
    /// and keeps the local file; add `--remove-local` to also remove the local
    /// file when it is unedited (`--remove-local` alone resolves nothing).
    /// `--resolve local --force` re-creates it. `--resolve` applies to every
    /// selected entry, so name the script with <ref>.
    Sync {
        #[arg(help = "namespace, <namespace>/<name>, `all`, or empty for everything synced")]
        reference: Option<String>,
        /// Make this side win for every selected entry, including non-conflicts.
        /// Needs bare --force beside it.
        #[arg(long, value_enum)]
        resolve: Option<Resolution>,
        /// When a script deleted on the tenant is forgotten, also remove its
        /// local file — only if it still holds the last-synced bytes. An
        /// edited file, or a symlink, is kept and named. It only takes effect
        /// where the script is forgotten: at the prompt, or non-interactively
        /// as `--resolve remote --force --remove-local`.
        #[arg(long)]
        remove_local: bool,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
        #[command(flatten)]
        force: OperationAndSyntaxCheckForce,
    },
    /// Watch the workspace and push each `.cjs` you save back to the tenant
    /// (runs until Ctrl-C). Reacts to local saves only — run `sync`/`pull` to
    /// take in remote changes. A save whose remote drifted is reported + skipped.
    Watch {
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        /// Confirm a write to a production-themed tenant.
        #[arg(long)]
        yes: bool,
        #[command(flatten)]
        force: SyntaxCheckForce,
    },
    /// Diff a script (colored, via `git diff`). Default compares your local
    /// copy against the tenant. With no <ref>, opens a fuzzy picker over synced
    /// scripts.
    Diff {
        #[arg(help = "<namespace>/<name>, or empty to pick interactively")]
        reference: Option<String>,
        /// Diff your local file against the last-synced snapshot (your edits only).
        #[arg(long, conflicts_with = "snapshot_vs_remote")]
        local_vs_snapshot: bool,
        /// Diff the last-synced snapshot against the tenant (remote drift).
        #[arg(long)]
        snapshot_vs_remote: bool,
        /// Instead of a diff, list the branch heads in this git repository
        /// whose tree holds the tenant's bytes exactly. Local refs only;
        /// nothing is fetched.
        #[arg(
            long,
            value_name = "REPO",
            conflicts_with_all = ["local_vs_snapshot", "snapshot_vs_remote"]
        )]
        find_in_git: Option<crate::config::UserPath>,
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
    },
}

/// Which side every selected `sync` entry converges to when `--resolve` is set.
/// On a remote 404, local re-creates a standalone resource and remote forgets
/// the sync record while keeping the local file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum Resolution {
    /// Overwrite the tenant with your local copy, or re-create a missing id.
    Local,
    /// Overwrite your local copy with the tenant's, or forget a missing id.
    Remote,
}

/// POSIX single-quote `word` so a shell reads it back as exactly one argument.
fn shell_quote(word: &str) -> String {
    format!("'{}'", word.replace('\'', "'\\''"))
}

fn validate_resolution_force(
    resolve: Option<Resolution>,
    force: OperationAndSyntaxCheckForce,
    remove_local: bool,
) -> Result<()> {
    // Checked first: no refusal below may suggest a combination this rejects.
    if remove_local && resolve == Some(Resolution::Local) {
        return Err(Error::Config(
            "--remove-local applies to forgetting a deleted script, which --resolve local never does"
                .into(),
        ));
    }
    if resolve.is_some() == force.operation() {
        return Ok(());
    }
    let extra = if remove_local { " --remove-local" } else { "" };
    Err(Error::Config(match resolve {
        Some(side) => {
            let side = match side {
                Resolution::Local => "local",
                Resolution::Remote => "remote",
            };
            format!(
                "--resolve {side} overwrites without prompting, so it also needs bare --force: \
                 `aic script sync <ref> --resolve {side} --force{extra}`. \
                 To forget a script deleted on the tenant and remove its unedited local file, \
                 use `--resolve remote --force --remove-local`"
            )
        }
        None => "bare --force on `script sync` needs --resolve local|remote beside it: \
                 `aic script sync <ref> --resolve remote --force [--remove-local]` forgets \
                 scripts deleted on the tenant (--remove-local also removes their unedited \
                 local file); `--resolve local --force` re-creates them"
            .into(),
    }))
}

/// What a non-interactive run can do about scripts the tenant no longer has.
/// `--resolve` applies to every selected entry, so the hint scopes to one
/// script by ref instead of inviting a bare `--resolve remote --force`. The
/// ref is a script name, which may hold spaces or shell metacharacters, so it
/// is quoted: the command must run as printed.
fn remote_missing_hint(first: &str, remove_local: bool) -> String {
    let extra = if remove_local { " --remove-local" } else { "" };
    let first = shell_quote(first);
    format!(
        "to proceed without a prompt, name the script and say which side wins — \
         forget the record: `aic script sync {first} --resolve remote --force{extra}` \
         (add --remove-local to also remove the local file if it is unedited); \
         re-create from the local copy: `aic script sync {first} --resolve local --force`. \
         Without a ref, --resolve applies to every synced script"
    )
}

#[derive(Subcommand, Debug)]
pub enum WorkspaceCommand {
    /// Create the per-tenant workspace tree (both realms + IDM) + type defs.
    Init {
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
    },
    /// Refresh managed type/config files to the latest bundled version.
    Update {
        #[arg(long, help = "Tenant to target")]
        tenant: Option<String>,
        #[arg(long, help = "Preview changes without writing any files")]
        dry_run: bool,
    },
}

/// Runtime boundary for the push/sync CLI dispatch paths.
///
/// Production delegates to the normal workspace and network implementations.
/// Tests substitute the sync engine's transport seam, so a command parsed from
/// real argv can exercise the same dispatch without contacting a tenant.
pub(crate) trait PushSyncRuntime {
    fn writable_tenant_for(&self, tenant: Option<String>) -> Result<String>;

    fn guard_legacy_workspace(&self, tenant: &str) -> Result<()>;

    fn push_candidates(&self, tenant: &str) -> Result<Vec<script::sync::Candidate>>;

    async fn push_authorized(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::PushOutcome>;

    async fn push_forced(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::PushOutcome>;

    async fn push_batch_authorized(
        &self,
        tenant: &str,
        candidates: Vec<script::sync::Candidate>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Vec<(script::sync::Candidate, Result<script::sync::PushOutcome>)>;

    async fn reconcile(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::ReconcileOutcome>;

    async fn reconcile_resolved(
        &self,
        request: script::sync::PushContext<'_>,
        resolution: script::sync::Resolution,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::ReconcileOutcome>;

    async fn recreate_missing(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::ReconcileOutcome>;

    fn workspace_update_hint(&self, tenant: &str) -> Result<()>;
}

pub(crate) struct LivePushSyncRuntime;

impl PushSyncRuntime for LivePushSyncRuntime {
    fn writable_tenant_for(&self, tenant: Option<String>) -> Result<String> {
        writable_tenant_for(tenant)
    }

    fn guard_legacy_workspace(&self, tenant: &str) -> Result<()> {
        guard_legacy_workspace(tenant)
    }

    fn push_candidates(&self, tenant: &str) -> Result<Vec<script::sync::Candidate>> {
        script::sync::push_candidates(tenant)
    }

    async fn push_authorized(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::PushOutcome> {
        script::sync::push(request, force, confirmed_prod).await
    }

    async fn push_forced(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::PushOutcome> {
        script::sync::push_forced(request, force, confirmed_prod).await
    }

    async fn push_batch_authorized(
        &self,
        tenant: &str,
        candidates: Vec<script::sync::Candidate>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Vec<(script::sync::Candidate, Result<script::sync::PushOutcome>)> {
        script::sync::push_batch(tenant, candidates, force, confirmed_prod).await
    }

    async fn reconcile(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::ReconcileOutcome> {
        script::sync::reconcile(request, force, confirmed_prod).await
    }

    async fn reconcile_resolved(
        &self,
        request: script::sync::PushContext<'_>,
        resolution: script::sync::Resolution,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::ReconcileOutcome> {
        script::sync::reconcile_resolved(request, resolution, force, confirmed_prod).await
    }

    async fn recreate_missing(
        &self,
        request: script::sync::PushContext<'_>,
        force: OperationAndSyntaxCheckForce,
        confirmed_prod: bool,
    ) -> Result<script::sync::ReconcileOutcome> {
        script::sync::recreate_missing(request, confirmed_prod, force).await
    }

    fn workspace_update_hint(&self, tenant: &str) -> Result<()> {
        workspace_update_hint(tenant)
    }
}

pub async fn run(cmd: ScriptCommand) -> Result<()> {
    run_with_runtime(cmd, &LivePushSyncRuntime).await
}

pub(crate) async fn run_with_runtime(
    cmd: ScriptCommand,
    runtime: &impl PushSyncRuntime,
) -> Result<()> {
    use crate::scripts::{sync, workspace};

    match cmd {
        ScriptCommand::List {
            reference,
            context,
            default,
            no_default,
            tenant,
            json,
        } => {
            let t = tenant_for(tenant)?;
            let mut listing = Vec::new();
            let jobs = parse_ref(reference)?;
            let namespaces = jobs.iter().map(|job| job.ns.clone()).collect();
            let listed_refs = script::list_namespaces(&t, namespaces).await?;
            for (job, (_, refs)) in jobs.into_iter().zip(listed_refs) {
                for sref in refs {
                    // A specific-name ref filters the listing to that script.
                    if let script::sync::Selector::Name(ref n) = job.selector
                        && sref.name != *n
                    {
                        continue;
                    }
                    listing.push((sref, job.ns.clone()));
                }
            }
            let filter = ListFilter {
                context: context.as_deref(),
                default,
                no_default,
            };
            let kept: Vec<_> = listing.iter().filter(|(r, _)| filter.keeps(r)).collect();
            if kept.is_empty() && !listing.is_empty() {
                // Silence here reads as "the tenant has none", which is the
                // wrong conclusion when the needle was simply misspelled.
                eprintln!("{}", no_match_hint(&filter, &listing));
            }
            if json {
                let out: Vec<_> = kept.iter().map(|(r, ns)| listed(r, ns)).collect();
                print_json(&out)
            } else {
                let rows: Vec<_> = kept.iter().map(|(r, ns)| listed_row(r, ns)).collect();
                print_table(
                    &["REF", "KIND", "CONTEXT", "ENGINE", "DEFAULT", "ID"],
                    &rows,
                );
                Ok(())
            }
        }
        ScriptCommand::Create {
            reference,
            context,
            from,
            language,
            evaluator_version,
            description,
            id,
            tenant,
            yes,
            force,
        } => {
            let gate = gate_for(force.syntax_check());
            let tenant = writable_tenant_for(tenant)?;
            guard_legacy_workspace(&tenant)?;
            require_workspace(&tenant)?;
            let (ns, name) = parse_one(&reference)?;
            require_standalone(ns.kind, &name)?;
            if ns.kind != script::Kind::Am && context.is_some() {
                return Err(Error::Config(
                    "--context is only valid for AM scripts".into(),
                ));
            }
            if let Some(id) = &id {
                if ns.kind != script::Kind::Am {
                    return Err(Error::Config(
                        "--id is only valid for AM scripts; IDM ids derive from the name".into(),
                    ));
                }
                script::am::chosen_id(id)?;
            }
            let source = match from {
                Some(path) => std::fs::read(&path).map_err(|e| {
                    Error::Config(format!("read source file {}: {e}", path.display()))
                })?,
                None => format!("// {name}\n").into_bytes(),
            };
            let mut opts = script::NewScriptOpts {
                context,
                language,
                evaluator_version,
                description,
                id,
            };
            if ns.kind == script::Kind::Am {
                let input = opts
                    .context
                    .as_deref()
                    .ok_or_else(|| Error::Config("AM script create requires --context".into()))?;
                let contexts = script::am::list_contexts(&tenant).await?;
                let (resolved, forced_version) = script::am::resolve_context(input, &contexts)?;
                if opts.evaluator_version.is_none() {
                    opts.evaluator_version = forced_version;
                }
                // `new_script` defaults to 2.0 and refuses 1.0, but that guard
                // was never reached for the contexts it exists for: the
                // scripts endpoint accepts a legacy-only context with
                // `"evaluatorVersion": "2.0"` and stores 1.0 anyway, 201, no
                // warning. Ask the contexts endpoint first, which answers
                // before anything is written.
                let wanted = opts.evaluator_version.as_deref().unwrap_or("2.0");
                // The language the create will actually send, not JavaScript:
                // a Groovy body preflighted as JavaScript gets told a
                // JavaScript-only next-gen context is fine, and then sends
                // GROOVY with evaluatorVersion 2.0 to a context that has no
                // such combination.
                let language = opts.language.as_deref().unwrap_or("JAVASCRIPT");
                opts.context = Some(
                    resolve_engine(
                        &tenant,
                        ns.realm_arg(),
                        &resolved,
                        wanted,
                        language,
                        &contexts,
                    )
                    .await?,
                );
            }
            let new_script = ns.kind.new_script(&name, &source, &opts)?;
            let full = script::full_name(ns.kind, ns.realm.as_deref(), &name);
            let created = match prod_hint(
                sync::create_new(&tenant, ns.realm_arg(), &new_script, yes, gate).await,
            )? {
                sync::Creation::Created(script) => script,
                sync::Creation::Refused(refusal) => {
                    report_refusal(&full, &refusal);
                    return Err(Error::Config(format!("{full} was not created")));
                }
            };
            let path = ProjectConfig::workspace_tree(&tenant).join(
                created
                    .reference
                    .kind
                    .workspace_subpath(&created.reference, ns.realm_arg()),
            );
            if ns.kind == script::Kind::Am {
                println!(
                    "created {full} ({}, {}) -> {}",
                    created.reference.context.as_deref().unwrap_or("unknown"),
                    created
                        .reference
                        .evaluator_version
                        .as_deref()
                        .unwrap_or("2.0"),
                    crate::config::display_path(&path)
                );
            } else {
                println!("created {full} -> {}", crate::config::display_path(&path));
            }
            Ok(())
        }
        ScriptCommand::Copy {
            source,
            destination,
            tenant,
            yes,
            force,
        } => {
            let gate = gate_for(force.syntax_check());
            let tenant = writable_tenant_for(tenant)?;
            guard_legacy_workspace(&tenant)?;
            require_workspace(&tenant)?;
            let (source_ns, source_name) = parse_one(&source)?;
            let (destination_ns, destination_name) = parse_one(&destination)?;
            require_standalone(source_ns.kind, &source_name)?;
            require_standalone(destination_ns.kind, &destination_name)?;
            validate_copy(&source_ns, &source_name, &destination_ns, &destination_name)?;
            let source_ref = source_ns
                .kind
                .list(&tenant, source_ns.realm_arg())
                .await?
                .into_iter()
                .find(|r| r.name == source_name)
                .ok_or_else(|| Error::Config(format!("no script named {source_name:?}")))?;
            let fetched = source_ns
                .kind
                .fetch(&tenant, source_ns.realm_arg(), &source_ref.id)
                .await?;
            let destination_full = script::full_name(
                destination_ns.kind,
                destination_ns.realm.as_deref(),
                &destination_name,
            );
            match prod_hint(
                sync::copy(
                    &tenant,
                    destination_ns.realm_arg(),
                    &fetched,
                    &destination_name,
                    yes,
                    gate,
                )
                .await,
            )? {
                sync::Creation::Created(_) => {}
                sync::Creation::Refused(refusal) => {
                    report_refusal(&destination_full, &refusal);
                    return Err(Error::Config(format!("{destination_full} was not created")));
                }
            }
            println!(
                "copied {} -> {destination_full}",
                script::full_name(source_ns.kind, source_ns.realm.as_deref(), &source_name),
            );
            Ok(())
        }
        ScriptCommand::Rename {
            reference,
            new_name,
            tenant,
            yes,
            force,
        } => {
            let gate = gate_for(force.syntax_check());
            let tenant = writable_tenant_for(tenant)?;
            guard_legacy_workspace(&tenant)?;
            require_workspace(&tenant)?;
            let (ns, name) = parse_one(&reference)?;
            if ns.kind != script::Kind::Am {
                return Err(Error::Config(
                    "script rename is for AM scripts; an IDM script's id is its name".into(),
                ));
            }
            if new_name.is_empty() || new_name.contains('/') {
                return Err(Error::Config(
                    "the new name is a bare name; the script stays in its realm".into(),
                ));
            }
            let full = script::full_name(ns.kind, ns.realm.as_deref(), &name);
            let new_full = script::full_name(ns.kind, ns.realm.as_deref(), &new_name);
            match prod_hint(
                sync::rename(&tenant, ns.realm_arg(), &name, &new_name, yes, gate).await,
            )? {
                sync::Renamed::Refused(refusal) => {
                    report_refusal(&full, &refusal);
                    Err(Error::Config(format!("{full} was not renamed")))
                }
                sync::Renamed::Done {
                    script,
                    old_file,
                    old_file_outcome,
                } => {
                    println!("renamed {full} -> {new_full} (id {})", script.reference.id);
                    let kept = |why: &str| {
                        eprintln!("kept {}: {why}", crate::config::display_path(&old_file));
                    };
                    match old_file_outcome {
                        sync::OldFile::Removed | sync::OldFile::Absent => {}
                        sync::OldFile::Edited => kept("it changed during the rename"),
                        sync::OldFile::Aliased => kept(
                            "it is the same file as the new name (a case-insensitive \
                             filesystem), so it now holds the renamed script",
                        ),
                        sync::OldFile::RemoveFailed(error) => {
                            kept(&format!("removing it failed ({error})"))
                        }
                    }
                    if script.reference.context.as_deref() == Some("LIBRARY") {
                        eprintln!(
                            "note: scripts that load this library by name \
                             (require('{name}')) still use the old name"
                        );
                    }
                    Ok(())
                }
            }
        }
        ScriptCommand::Ids {
            dir,
            realm,
            tenant,
            json,
        } => {
            use std::collections::BTreeMap;
            let tenant = tenant_for(tenant)?;
            let mut declared = Vec::new();
            for file in script::ids::json_files(&dir)
                .map_err(|e| Error::Config(format!("read {}: {e}", dir.display())))?
            {
                let Ok(bytes) = std::fs::read(&file) else {
                    continue;
                };
                // Not every .json in a config tree parses (templates, partial
                // files); a script export always does.
                if let Ok(value) = serde_json::from_slice(&bytes) {
                    declared.extend(script::ids::declared_in(&file, &value));
                }
            }
            if declared.is_empty() {
                return Err(Error::Config(format!(
                    "no AM script exports (objects with _id, name and context) under {}",
                    dir.display()
                )));
            }
            let mut listings = BTreeMap::new();
            for script in &declared {
                let realm = script.realm.clone().unwrap_or_else(|| realm.clone());
                if let std::collections::btree_map::Entry::Vacant(slot) = listings.entry(realm) {
                    let listed = script::Kind::Am.list(&tenant, slot.key()).await?;
                    slot.insert(listed);
                }
            }
            let judged = script::ids::judge(&declared, &realm, &listings);
            let problems = judged.iter().filter(|(_, _, v)| v.is_problem()).count();
            if json {
                let rows: Vec<_> = judged
                    .iter()
                    .map(|(script, realm, verdict)| {
                        serde_json::json!({
                            "realm": realm,
                            "name": script.name,
                            "id": script.id,
                            "file": script.file,
                            "verdict": verdict,
                        })
                    })
                    .collect();
                print_json(&rows)?;
            } else {
                let rows: Vec<Vec<String>> = judged
                    .iter()
                    .map(|(script, realm, verdict)| {
                        use script::ids::Verdict as V;
                        let state = match verdict {
                            V::Match => "match".to_string(),
                            V::Absent => "absent (a push creates it)".to_string(),
                            V::NotUuid => "repo id is not a UUID".to_string(),
                            V::IdDiffers { tenant_id } => format!("tenant id {tenant_id}"),
                            V::NameDiffers { tenant_name } => {
                                format!("tenant name {tenant_name}")
                            }
                        };
                        vec![
                            format!("{realm}/{}", script.name),
                            script.id.clone(),
                            state,
                            crate::config::display_path(&script.file),
                        ]
                    })
                    .collect();
                print_table(&["REF", "REPO ID", "TENANT", "FILE"], &rows);
            }
            if problems > 0 {
                return Err(Error::Config(format!(
                    "{problems} of {} script(s) disagree with the tenant",
                    judged.len()
                )));
            }
            Ok(())
        }
        ScriptCommand::Export {
            reference,
            config_dir,
            tenant,
            json,
            dry_run,
            force,
        } => export_script(reference, config_dir, tenant, json, dry_run, force).await,
        ScriptCommand::Delete {
            reference,
            force,
            tenant,
            yes,
        } => {
            let tenant = writable_tenant_for(tenant)?;
            guard_legacy_workspace(&tenant)?;
            require_workspace(&tenant)?;
            let (ns, name) = parse_one(&reference)?;
            require_standalone(ns.kind, &name)?;
            let full = script::full_name(ns.kind, ns.realm.as_deref(), &name);
            if !force.operation() {
                eprintln!("would delete {full} from {tenant}; pass --force to delete it");
                return Err(Error::Config("script delete requires --force".into()));
            }
            let reference = ns
                .kind
                .list(&tenant, ns.realm_arg())
                .await?
                .into_iter()
                .find(|r| r.name == name)
                .ok_or_else(|| Error::Config(format!("no script named {name:?}")))?;
            if ns.kind == script::Kind::Am && reference.is_default {
                return Err(Error::Config(format!(
                    "default script {name:?} cannot be deleted"
                )));
            }
            let path = ProjectConfig::workspace_tree(&tenant)
                .join(ns.kind.workspace_subpath(&reference, ns.realm_arg()));
            prod_hint(sync::delete(&tenant, ns.realm_arg(), ns.kind, &reference, yes).await)?;
            println!(
                "deleted {full}; local file kept at {}",
                crate::config::display_path(&path)
            );
            Ok(())
        }
        ScriptCommand::Pull {
            reference,
            tenant,
            unmodified_only,
            force,
        } => {
            let t = tenant_for(tenant)?;
            guard_legacy_workspace(&t)?;
            // Be friendly: scaffold the workspace on first use so the pulled
            // sources land next to their type definitions.
            if workspace::applied_version(&t)? == 0 {
                let r = workspace::init(&t)?;
                println!(
                    "initialised workspace at {}",
                    crate::config::display_path(&r.tree)
                );
                println!(
                    "next: cd {} && npm install   (installs the lint/type-check toolchain)",
                    crate::config::display_path(&r.tree)
                );
            }
            // No ref → fuzzy-pick one script; otherwise expand the ref to jobs.
            let jobs = match reference {
                None => match pick(
                    "Pull which script?",
                    sync::pull_candidates(&t).await?,
                    false,
                )? {
                    Some((ns, name)) => vec![Job {
                        ns,
                        selector: sync::Selector::Name(name),
                    }],
                    None => return Ok(()),
                },
                some => parse_ref(some)?,
            };
            let single = jobs.len() == 1 && matches!(jobs[0].selector, sync::Selector::Name(_));
            let targets = jobs
                .into_iter()
                .map(|job| sync::PullTarget {
                    realm: job.ns.realm_arg().to_string(),
                    kind: job.ns.kind,
                    selector: job.selector,
                })
                .collect();
            let mut plan = sync::prepare_pull(&t, targets).await?;
            let skipped = if unmodified_only {
                plan.retain_unmodified()
            } else {
                Vec::new()
            };
            let protected = plan.protected_refs();
            if !protected.is_empty() && !force.operation() {
                if !single {
                    return Err(Error::Config(format!(
                        "pull would overwrite protected local edits; nothing was changed:\n  {}\nre-run with --force to authorize every listed overwrite",
                        protected.join("\n  ")
                    )));
                }
                let full = &protected[0];
                if confirm_overwrite(&protected_pull_prompt(full, force.backup()))? != Some(true) {
                    return Err(Error::Config(format!(
                        "{full} was not pulled; local changes kept"
                    )));
                }
            }
            let outcomes = plan
                .install(force.backup())
                .map_err(|error| Error::Config(error.to_string()))?;
            // Local edits by name: those are the operator's to resolve.
            // Untracked scripts by count: a namespace can hold hundreds.
            let mut untracked = 0;
            for (name, reason) in &skipped {
                match reason {
                    sync::UnmodifiedSkip::Untracked => untracked += 1,
                    sync::UnmodifiedSkip::LocallyModified => {
                        println!("  {name}: {}", reason.label());
                    }
                }
            }
            if untracked > 0 {
                println!(
                    "  {untracked} script(s) skipped with no synced baseline — untracked, \
                     missing locally, or an unreadable snapshot (pull one by name to adopt it)"
                );
            }
            if outcomes.is_empty() {
                println!("nothing to pull");
            } else {
                for o in outcomes {
                    let what = match &o.status {
                        sync::PullStatus::Created => "pulled (new)".to_string(),
                        sync::PullStatus::Updated => "pulled (updated)".to_string(),
                        sync::PullStatus::Unchanged => "unchanged".to_string(),
                        sync::PullStatus::LocalBackedUp(p) => {
                            format!(
                                "pulled; local source backed up to {}",
                                crate::config::display_path(p)
                            )
                        }
                    };
                    println!(
                        "  {}: {what}",
                        script::full_name(o.kind, o.realm.as_deref(), &o.name)
                    );
                }
            }
            workspace_update_hint(&t)?;
            Ok(())
        }
        ScriptCommand::Push {
            reference,
            tenant,
            force,
            yes,
        } => {
            let t = runtime.writable_tenant_for(tenant)?;
            runtime.guard_legacy_workspace(&t)?;
            if reference.as_deref() == Some("all") {
                return push_all(runtime, &t, force, yes).await;
            }
            // No ref → fuzzy-pick one (changed scripts marked `!`, first).
            let (ns, name) = match reference {
                Some(s) => parse_one(&s)?,
                None => match pick("Push which script?", runtime.push_candidates(&t)?, true)? {
                    Some(x) => x,
                    None => return Ok(()),
                },
            };
            push_one(runtime, &t, &ns, &name, force, yes).await?;
            runtime.workspace_update_hint(&t)?;
            Ok(())
        }
        ScriptCommand::Status {
            reference,
            tenant,
            against,
            check,
            json,
        } => {
            let t = tenant_for(tenant)?;
            guard_legacy_workspace(&t)?;
            let reference = reference.filter(|s| !s.trim().is_empty());
            let exact = reference.as_deref().and_then(exact_status_ref);
            if against.is_some() && exact.is_none() {
                return Err(Error::Config(
                    "--against compares one script: name it as <namespace>/<name>".into(),
                ));
            }
            let filter = match (&exact, reference.as_deref()) {
                (Some((ns, name)), _) => sync::StatusFilter::Exact {
                    kind: ns.kind,
                    realm: ns.realm.as_deref(),
                    name,
                },
                (None, Some(term)) => sync::StatusFilter::Term(term),
                (None, None) => sync::StatusFilter::All,
            };
            let status = sync::status(&t, None, filter).await?;
            let mut rows: Vec<StatusRow> = status.entries.iter().map(StatusRow::tracked).collect();
            attribute_rows(&t, &status.entries, &mut rows).await;
            rows.extend(status.untracked.as_ref().map(StatusRow::untracked));
            let against = match &against {
                Some(path) => Some(AgainstRow::compare(path, &rows)?),
                None => None,
            };
            let ok = status_ok(&rows, against.as_ref());
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "tenant": t,
                        "scripts": rows,
                        "against": against,
                        "ok": ok,
                    }))?
                );
            } else {
                for row in &rows {
                    println!("  {:<48} {}", row.reference, row.label);
                    if let Some(line) = &row.last_modified_line {
                        println!("    {line}");
                    }
                    if exact.is_some() {
                        for (side, digest) in [
                            ("local ", &row.local_sha256),
                            ("remote", &row.remote_sha256),
                        ] {
                            if let Some(digest) = digest {
                                println!("    {side} sha256 {digest}");
                            }
                        }
                    }
                }
                if let (Some((_, name)), Some(row)) = (&exact, rows.first())
                    && row.state == "not_on_tenant"
                {
                    println!(
                        "  (a ref with a namespace matches exactly; to search, give a fragment such as {name:?})"
                    );
                }
                if let Some(against) = &against {
                    println!(
                        "  {} {} the tenant's copy (sha256 {})",
                        against.file,
                        if against.matches {
                            "matches"
                        } else {
                            "DIFFERS from"
                        },
                        against.sha256
                    );
                }
                if rows.is_empty() {
                    match &reference {
                        Some(term) if status.total > 0 => println!(
                            "no synced script matches {term:?} ({} synced)",
                            status.total
                        ),
                        _ => println!("nothing synced yet — `aic script pull …` first"),
                    }
                }
            }
            if !json {
                workspace_update_hint(&t)?;
            }
            check_managed_types_stale(&t, false).await;
            if check && !ok {
                return Err(Error::Config(match &against {
                    Some(against) => format!(
                        "status check failed: {} does not match the tenant's copy",
                        against.file
                    ),
                    None => {
                        "status check failed: not every selected script matches the tenant".into()
                    }
                }));
            }
            Ok(())
        }
        ScriptCommand::Who {
            reference,
            tenant,
            history,
            minutes,
            json,
        } => {
            let t = tenant_for(tenant)?;
            let (ns, name) = parse_one(&reference)?;
            who(&t, &ns, &name, history, minutes, json).await
        }
        ScriptCommand::Sync {
            reference,
            resolve,
            remove_local,
            tenant,
            yes,
            force,
        } => {
            validate_resolution_force(resolve, force, remove_local)?;
            let t = runtime.writable_tenant_for(tenant)?;
            runtime.guard_legacy_workspace(&t)?;
            let cands = select_synced(runtime.push_candidates(&t)?, reference)?;
            if cands.is_empty() {
                println!("nothing synced to reconcile — `aic script pull …` first");
                return Ok(());
            }
            let (mut pushed, mut pulled, mut in_sync, mut invalid) = (0u32, 0u32, 0u32, 0u32);
            let mut failed = 0u32;
            let mut forgotten = 0u32;
            let mut conflicts: Vec<String> = Vec::new();
            let mut remote_missing: Vec<(String, Option<String>)> = Vec::new();
            let mut stopped = false;
            for c in cands {
                if stopped {
                    break;
                }
                let full = full_of(&c);
                let ns = Namespace {
                    kind: c.kind,
                    realm: c.realm.clone(),
                };
                // An explicit resolution chooses the operation before
                // anything mutates. It applies to every selected entry, not
                // only to entries three-way reconcile would call conflicts.
                let operation = match resolve {
                    Some(Resolution::Local) => {
                        runtime
                            .reconcile_resolved(
                                sync::PushContext::new(&t, ns.realm_arg(), c.kind, &c.name),
                                sync::Resolution::Local,
                                force,
                                yes,
                            )
                            .await
                    }
                    Some(Resolution::Remote) => {
                        runtime
                            .reconcile_resolved(
                                sync::PushContext::new(&t, ns.realm_arg(), c.kind, &c.name),
                                sync::Resolution::Remote,
                                force,
                                yes,
                            )
                            .await
                    }
                    None => {
                        runtime
                            .reconcile(
                                sync::PushContext::new(&t, ns.realm_arg(), c.kind, &c.name),
                                force,
                                yes,
                            )
                            .await
                    }
                };
                let outcome = match prod_hint(operation) {
                    Ok(o) => o,
                    Err(e) if batch_fatal(&e) => return Err(e),
                    Err(e) => {
                        eprintln!("! {full}: {e}");
                        failed += 1;
                        continue;
                    }
                };
                match outcome {
                    sync::ReconcileOutcome::InSync => in_sync += 1,
                    sync::ReconcileOutcome::RemoteMissing => {
                        let unavailable =
                            recreate_unavailable_reason(&ProjectConfig::workspace_tree(&t), &c);
                        let choice = match resolve {
                            Some(Resolution::Local) => RemoteMissingChoice::Recreate,
                            Some(Resolution::Remote) => RemoteMissingChoice::Forget,
                            None => {
                                prompt_remote_missing(&full, unavailable.as_deref(), remove_local)?
                            }
                        };
                        match choice {
                            RemoteMissingChoice::Recreate if unavailable.is_some() => {
                                eprintln!(
                                    "! {full}: cannot re-create: {}",
                                    unavailable.as_deref().unwrap_or_default()
                                );
                                failed += 1;
                            }
                            RemoteMissingChoice::Recreate => {
                                let result = prod_hint(
                                    runtime
                                        .recreate_missing(
                                            sync::PushContext::new(
                                                &t,
                                                ns.realm_arg(),
                                                c.kind,
                                                &c.name,
                                            ),
                                            force,
                                            yes,
                                        )
                                        .await,
                                );
                                match result {
                                    Ok(sync::ReconcileOutcome::Pushed) => {
                                        pushed += 1;
                                        println!("→ re-created {full}");
                                    }
                                    Ok(sync::ReconcileOutcome::Refused(refusal)) => {
                                        invalid += 1;
                                        report_refusal(&full, &refusal);
                                    }
                                    Ok(sync::ReconcileOutcome::NotConfirmed(reason)) => {
                                        eprintln!("! {full}: {}", reason.message());
                                        failed += 1;
                                    }
                                    Ok(other) => {
                                        eprintln!(
                                            "! {full}: unexpected re-create outcome: {other:?}"
                                        );
                                        failed += 1;
                                    }
                                    Err(error) if batch_fatal(&error) => return Err(error),
                                    Err(error) => {
                                        eprintln!("! {full}: {error}");
                                        failed += 1;
                                    }
                                }
                            }
                            RemoteMissingChoice::Forget if remove_local => {
                                match sync::forget_removing_local(
                                    &t,
                                    ns.realm_arg(),
                                    c.kind,
                                    &c.name,
                                ) {
                                    Ok(sync::LocalDisposition::Removed) => {
                                        forgotten += 1;
                                        println!("forgot {full} from sync (local file removed)")
                                    }
                                    Ok(sync::LocalDisposition::Absent) => {
                                        forgotten += 1;
                                        println!("forgot {full} from sync (no local file)")
                                    }
                                    Ok(sync::LocalDisposition::Kept(why)) => {
                                        forgotten += 1;
                                        println!("forgot {full} from sync (local file kept: {why})")
                                    }
                                    Err(error) => {
                                        eprintln!("! {full}: {error}");
                                        failed += 1;
                                    }
                                }
                            }
                            RemoteMissingChoice::Forget => {
                                match sync::forget(&t, ns.realm_arg(), c.kind, &c.name) {
                                    Ok(()) => {
                                        forgotten += 1;
                                        println!("forgot {full} from sync (local file kept)")
                                    }
                                    Err(error) => {
                                        eprintln!("! {full}: {error}");
                                        failed += 1;
                                    }
                                }
                            }
                            RemoteMissingChoice::Skip => remote_missing.push((full, unavailable)),
                            RemoteMissingChoice::Stop => {
                                remote_missing.push((full, unavailable));
                                stopped = true;
                            }
                        }
                    }
                    sync::ReconcileOutcome::Refused(refusal) => {
                        invalid += 1;
                        report_refusal(&full, &refusal);
                    }
                    sync::ReconcileOutcome::Pushed => {
                        pushed += 1;
                        println!(
                            "→ pushed {full}{}",
                            if resolve == Some(Resolution::Local) {
                                " (resolved: local)"
                            } else {
                                ""
                            }
                        );
                    }
                    sync::ReconcileOutcome::NotConfirmed(reason) => {
                        eprintln!("! {full}: {}", reason.message());
                        failed += 1;
                    }
                    sync::ReconcileOutcome::Pulled(status) => {
                        pulled += 1;
                        println!(
                            "← pulled {full}{}{}",
                            if resolve == Some(Resolution::Remote) {
                                " (resolved: remote)"
                            } else {
                                ""
                            },
                            pull_backup_note(&status)
                        );
                    }
                    sync::ReconcileOutcome::Converged => {
                        in_sync += 1;
                        println!("= {full}: converged");
                    }
                    sync::ReconcileOutcome::Conflict(_) => {
                        // Explicit resolution was dispatched above; prompting
                        // remains only for genuine three-way reconcile.
                        let choice = if resolve.is_none() {
                            prompt_conflict(&full, true)?
                        } else {
                            conflicts.push(full);
                            continue;
                        };
                        match choice {
                            ConflictChoice::Local => {
                                // The first attempt returned `Conflict`
                                // *before* the syntax check ran, so this
                                // forced retry is the first place a refusal
                                // can appear — and dropping the outcome here
                                // reported a push that never happened.
                                let retry = match prod_hint(
                                    runtime
                                        .push_forced(
                                            sync::PushContext::new(
                                                &t,
                                                ns.realm_arg(),
                                                c.kind,
                                                &c.name,
                                            ),
                                            force,
                                            yes,
                                        )
                                        .await,
                                ) {
                                    Ok(outcome) => outcome,
                                    Err(e) if batch_fatal(&e) => return Err(e),
                                    Err(e) => {
                                        eprintln!("! {full}: {e}");
                                        failed += 1;
                                        continue;
                                    }
                                };
                                match &retry {
                                    sync::PushOutcome::Refused { refusal, .. } => {
                                        invalid += 1;
                                        report_refusal(&full, refusal);
                                    }
                                    sync::PushOutcome::Pushed => {
                                        pushed += 1;
                                        println!("→ pushed {full} (resolved: local)");
                                    }
                                    sync::PushOutcome::NotConfirmed(reason) => {
                                        eprintln!("! {full}: {}", reason.message());
                                        failed += 1;
                                    }
                                    // Nothing to write after all (the local
                                    // edit matched, or someone landed the same
                                    // content), or the remote moved again
                                    // between the two calls.
                                    other => {
                                        println!("= {full}: {}", push_outcome_note(other));
                                        failed += u32::from(other.is_failure());
                                    }
                                }
                            }
                            ConflictChoice::Remote => {
                                match runtime
                                    .reconcile_resolved(
                                        sync::PushContext::new(&t, ns.realm_arg(), c.kind, &c.name),
                                        sync::Resolution::Remote,
                                        force,
                                        yes,
                                    )
                                    .await?
                                {
                                    sync::ReconcileOutcome::Pulled(status) => {
                                        pulled += 1;
                                        println!(
                                            "← pulled {full} (resolved: remote){}",
                                            pull_backup_note(&status)
                                        );
                                    }
                                    sync::ReconcileOutcome::InSync => in_sync += 1,
                                    other => {
                                        eprintln!(
                                            "! {full}: unexpected remote resolution outcome: {other:?}"
                                        );
                                        failed += 1;
                                    }
                                }
                            }
                            ConflictChoice::Skip => conflicts.push(full),
                            // Fall out to the summary rather than returning:
                            // a stop can land after a tenant write, and the
                            // count of what already happened is the one thing
                            // the operator needs before deciding what to do.
                            ConflictChoice::Stop => {
                                conflicts.push(full);
                                stopped = true;
                            }
                        }
                    }
                }
            }
            println!(
                "\n{}",
                SyncSummary {
                    stopped,
                    pushed,
                    pulled,
                    in_sync,
                    conflicts: conflicts.len(),
                    remote_missing: remote_missing.len(),
                    forgotten,
                    refused: invalid,
                    failed,
                }
                .line()
            );
            if !conflicts.is_empty() {
                println!("unresolved (try `aic script diff <ref>`, then push/pull --force):");
                for c in &conflicts {
                    println!("  {c}");
                }
            }
            if !remote_missing.is_empty() {
                println!("remote scripts left unresolved (choose re-create or forget):");
                if !prompt_available() {
                    println!(
                        "  {}",
                        remote_missing_hint(&remote_missing[0].0, remove_local)
                    );
                }
                for (name, reason) in &remote_missing {
                    if let Some(reason) = reason {
                        println!("  {name} — re-create unavailable: {reason}");
                    } else {
                        println!("  {name}");
                    }
                }
            }
            runtime.workspace_update_hint(&t)?;
            // The summary is printed first, then the failure: a batch that
            // left something unpushed must not exit 0, or a caller reads the
            // refusal as a success (`docs/CLI.md`). `push all` has always done
            // this; `sync` counted refusals and exited 0.
            sync_failure(invalid, failed, conflicts.len(), remote_missing.len())
        }
        ScriptCommand::Watch { tenant, yes, force } => {
            let t = writable_tenant_for(tenant)?;
            guard_legacy_workspace(&t)?;
            watch(&t, yes, force).await
        }
        ScriptCommand::Diff {
            reference,
            local_vs_snapshot,
            snapshot_vs_remote,
            find_in_git,
            tenant,
        } => {
            let t = tenant_for(tenant)?;
            guard_legacy_workspace(&t)?;
            // No ref → pick from synced scripts (diff needs a snapshot).
            let (ns, name) = match reference {
                Some(s) => parse_one(&s)?,
                None => match pick("Diff which script?", sync::push_candidates(&t)?, true)? {
                    Some(x) => x,
                    None => return Ok(()),
                },
            };
            let full = script::full_name(ns.kind, ns.realm.as_deref(), &name);
            if let Some(repo) = find_in_git {
                let bytes = sync::remote_source(&t, ns.realm_arg(), ns.kind, &name).await?;
                let found = script::gitfind::find(&repo, &bytes)?;
                print_git_search(&full, &repo, &found);
                return Ok(());
            }
            // `-` is the left/older side, `+` is the right/newer side.
            let (mode, ll, rl) = if local_vs_snapshot {
                (sync::DiffMode::LocalVsSnapshot, "snapshot", "local")
            } else if snapshot_vs_remote {
                (sync::DiffMode::SnapshotVsRemote, "snapshot", "tenant")
            } else {
                (sync::DiffMode::RemoteVsLocal, "tenant", "local")
            };
            let pair = sync::diff(&t, ns.realm_arg(), ns.kind, &name, mode).await?;
            show_diff(&full, ll, &pair.left, rl, &pair.right)?;
            Ok(())
        }
    }
}

fn print_git_search(full: &str, repo: &std::path::Path, found: &script::gitfind::Search) {
    if found.hits.is_empty() {
        println!(
            "{full}: no branch head in {} holds the tenant's bytes (blob {}; {} heads searched, \
             whole tree of each, local refs only — fetch first for the latest)",
            repo.display(),
            found.blob,
            found.searched
        );
        return;
    }
    println!(
        "{full}: the tenant's bytes (blob {}) are on {} of {} branch heads in {}:",
        found.blob,
        found
            .hits
            .iter()
            .map(|hit| &hit.reference)
            .collect::<std::collections::BTreeSet<_>>()
            .len(),
        found.searched,
        repo.display()
    );
    for hit in &found.hits {
        let short = hit.commit.get(..12).unwrap_or(&hit.commit);
        let link = if hit.symlink {
            "  (symlink target text)"
        } else {
            ""
        };
        println!("  {}  {short}  {}{link}", hit.reference, hit.path);
    }
}

async fn export_script(
    reference: String,
    config_dir: crate::config::UserPath,
    tenant: Option<String>,
    json: bool,
    dry_run: bool,
    force: OperationForce,
) -> Result<()> {
    // An IDM ref is not this layout. Say so before asking the tenant.
    let (ns, name) = parse_one(&reference)?;
    let realm = crate::fcm::am_export_realm(&ns)?;
    let tenant = tenant_for(tenant)?;
    let mut ids = Vec::new();
    for (id, found) in script::am::id_to_name(&tenant, realm).await? {
        if found == name {
            ids.push(id);
        }
    }
    let id = match ids.as_slice() {
        [] => {
            return Err(Error::Config(format!(
                "no AM script named {name:?} in realm {realm}"
            )));
        }
        [id] => id.clone(),
        many => {
            return Err(Error::Config(format!(
                "{} AM scripts in realm {realm} are named {name:?}",
                many.len()
            )));
        }
    };
    let fetched = script::Kind::Am.fetch(&tenant, realm, &id).await?;
    let files = crate::fcm::script_files(realm, &fetched.raw_config)?;
    let report = crate::fcm::install(&crate::fcm::Install {
        config_dir: config_dir.as_ref(),
        files: &files,
        dry_run,
        force: force.operation(),
        backup_kind: "script",
        backup_realm: realm,
    })?;
    crate::fcm::present(&report, json)
}

/// Pick the context that actually gives you the engine you asked for.
///
/// Costs one `GET` per create, and a second only when the first says the
/// requested context cannot serve the version — cheap against the alternative,
/// which is a script that looks created and fails at runtime, then costs a
/// `delete --force` and a recreate to undo.
async fn resolve_engine(
    tenant: &str,
    realm: &str,
    context: &str,
    wanted: &str,
    language: &str,
    contexts: &[String],
) -> Result<String> {
    use script::am::{EnginePlan, evaluator_versions, next_gen_sibling, plan_engine};

    let supported = evaluator_versions(tenant, realm, context, language).await?;
    if supported.iter().any(|version| version == wanted) {
        return Ok(context.to_string());
    }

    // Only now is the second call worth making — and it is a real call, not an
    // assumption from the name: a context spelled `…_NEXT_GEN` is next-gen in
    // every case measured, but so was `SAML2_SP_ADAPTER` JavaScript-only while
    // still being 1.0-only, which is how this whole class of bug looks.
    let sibling = match next_gen_sibling(context, contexts) {
        Some(name) => {
            let versions = evaluator_versions(tenant, realm, &name, language).await?;
            Some((name, versions))
        }
        None => None,
    };
    let sibling_ref = sibling
        .as_ref()
        .map(|(name, versions)| (name.as_str(), versions.as_slice()));

    match plan_engine(context, wanted, &supported, sibling_ref) {
        EnginePlan::Keep => Ok(context.to_string()),
        EnginePlan::Redirect(name) => {
            eprintln!(
                "note: {context} runs the legacy engine on this tenant; creating under {name} for evaluatorVersion {wanted}"
            );
            Ok(name)
        }
        EnginePlan::Refuse(message) => Err(Error::Config(message)),
    }
}

pub async fn run_workspace(command: WorkspaceCommand) -> Result<()> {
    use crate::scripts::workspace;

    match command {
        WorkspaceCommand::Init { tenant } => {
            let t = tenant_for(tenant)?;
            guard_legacy_workspace(&t)?;
            let r = workspace::init(&t)?;
            let managed_types = generate_managed_types(&t).await;
            let sync_types = generate_sync_mapping_types(&t).await;
            println!(
                "workspace ready at {} ({} files written, {} managed type files, {} sync type files, templates v{})",
                crate::config::display_path(&r.tree),
                r.written.len(),
                managed_types,
                sync_types,
                workspace::TEMPLATES_VERSION
            );
            print_seed_notes(&r, false);
            println!(
                "next: cd {} && npm install   (installs the lint/type-check toolchain)",
                crate::config::display_path(&r.tree)
            );
            Ok(())
        }
        WorkspaceCommand::Update { tenant, dry_run } => {
            let t = tenant_for(tenant)?;
            if dry_run {
                if let Err(error) = guard_legacy_workspace(&t) {
                    println!(
                        "{}",
                        templates_preview_note(workspace::applied_version(&t)?)
                    );
                    eprintln!("warning: {error}");
                    return Ok(());
                }
                let preview = workspace::preview_update(&t)?;
                print_workspace_preview(&preview);
                if preview.report.applied_version != 0 {
                    if let Some(schema) = check_managed_types_stale(&t, true).await {
                        check_sync_types_stale(&t, &schema).await;
                    } else {
                        eprintln!(
                            "warning: sync-mapping type staleness unknown (managed schema unavailable)"
                        );
                    }
                }
                return Ok(());
            }
            guard_legacy_workspace(&t)?;
            let r = workspace::update(&t)?;
            let managed_types = generate_managed_types(&t).await;
            let sync_types = generate_sync_mapping_types(&t).await;
            println!(
                "templates refreshed to v{} ({} files written, {} managed type files, {} sync type files) at {}",
                workspace::TEMPLATES_VERSION,
                r.written.len(),
                managed_types,
                sync_types,
                crate::config::display_path(&r.tree)
            );
            print_seed_notes(&r, false);
            Ok(())
        }
    }
}

fn print_workspace_preview(preview: &crate::scripts::workspace::WorkspacePreview) {
    use crate::scripts::workspace::{FileChange, TEMPLATES_VERSION};
    let applied = preview.report.applied_version;
    println!("{}", templates_preview_note(applied));
    for (path, change) in &preview.changes {
        let action = match change {
            FileChange::Create => "create",
            FileChange::Change => "change",
            FileChange::Remove => "remove",
        };
        println!("{action} {}", path.display());
    }
    if preview.changes.is_empty() {
        println!("no scaffold file changes (bundled v{TEMPLATES_VERSION})");
    }
    print_seed_notes(&preview.report, true);
}

fn templates_preview_note(applied: u32) -> String {
    use crate::scripts::workspace::TEMPLATES_VERSION;
    if applied == 0 {
        format!(
            "templates: workspace never initialised (v0) → bundled v{TEMPLATES_VERSION}; run `aic workspace init`"
        )
    } else if applied == TEMPLATES_VERSION {
        format!("templates: workspace v{applied} → bundled v{TEMPLATES_VERSION} (up to date)")
    } else {
        format!("templates: workspace v{applied} → bundled v{TEMPLATES_VERSION}")
    }
}

fn print_seed_notes(report: &crate::scripts::workspace::WorkspaceReport, dry_run: bool) {
    for path in &report.pruned {
        let rel = path.strip_prefix(&report.tree).unwrap_or(path);
        let action = if dry_run { "remove" } else { "pruned" };
        let suffix = if dry_run { "/" } else { "" };
        println!(
            "{action} {rel}{suffix} (generated files only; no script source)",
            rel = rel.display()
        );
    }
    for path in &report.drifted {
        let rel = path.strip_prefix(&report.tree).unwrap_or(path);
        println!(
            "{rel}: skipped (you edited it; it may no longer compile against the framework)",
            rel = rel.display()
        );
    }
    for path in &report.unverifiable {
        let rel = path.strip_prefix(&report.tree).unwrap_or(path);
        println!(
            "{rel}: skipped (no recorded seed hash; not overwritten)",
            rel = rel.display()
        );
    }
}

/// Say what a workspace without tenant types can and cannot do, and leave the
/// same note in `src/generated/managed.ts` so it is findable from the editor.
///
/// Without this the failure is a one-line warning and the consequence lands much
/// later: `npm run type-check` fails in a freshly scaffolded workspace, because
/// the seeded `example-managed-users.ts` is written against the tenant's types
/// and `ManagedName` is `never` until they exist.
fn explain_missing_managed_types(tenant: &str) {
    const NOTE: &str = "\
// NOT GENERATED. `aic workspace init`/`update` could not reach the tenant, so
// this file holds no managed-object types and `ManagedObjects` stays empty.
//
// What that costs, until `aic login && aic workspace update` replaces this file:
//   * `openidm` calls still compile, but hand back the generic CREST resource,
//     so members are index-only -- `record[\"userName\"]`, not `record.userName`;
//   * a `fields` argument on a `managed/...` path is rejected outright;
//   * `ManagedName` is `never`, so `src/endpoints/example-managed-users.ts`
//     (seeded against this tenant's schema) does NOT type-check yet. Delete it
//     if you would rather not wait.
//
// Gitignored either way. See docs/typescript-endpoints.md.
export {};
";
    eprintln!(
        "         `typescript/src/endpoints/example-managed-users.ts` needs them, so\n         \
         `npm run type-check` will fail until you run `aic login && aic workspace update`."
    );
    let path = ProjectConfig::workspace_tree(tenant)
        .join("typescript")
        .join("src")
        .join("generated")
        .join("managed.ts");
    // Never clobber a good module with the note: a transient fetch failure on a
    // workspace that already has types must leave them alone.
    if path.exists() || path.parent().is_none_or(|p| !p.is_dir()) {
        return;
    }
    if let Err(error) = std::fs::write(&path, NOTE) {
        eprintln!(
            "warning: could not write {}: {error}",
            crate::config::display_path(&path)
        );
    }
}

/// Fetch the tenant's managed schema and write its generated per-object types.
/// This is best-effort because the embedded workspace scaffold is still useful
/// when the agent is locked or unavailable.
async fn generate_managed_types(tenant: &str) -> usize {
    let schema = match crate::aic::api::get(tenant, "/openidm/config/managed").await {
        Ok(schema) => schema,
        Err(error) => {
            eprintln!("warning: could not fetch managed schema (types not generated): {error}");
            explain_missing_managed_types(tenant);
            return 0;
        }
    };
    let files = match crate::scripts::managed_types::generate(&schema) {
        Ok(files) => files,
        Err(error) => {
            eprintln!("warning: could not generate managed types: {error}");
            explain_missing_managed_types(tenant);
            return 0;
        }
    };

    let tree = ProjectConfig::workspace_tree(tenant);
    let mut written = 0;
    for (relative, contents) in files {
        let path = tree.join(relative);
        if let Some(parent) = path.parent()
            && let Err(error) = std::fs::create_dir_all(parent)
        {
            eprintln!(
                "warning: could not create managed type directory {}: {error}",
                crate::config::display_path(parent)
            );
            continue;
        }
        match std::fs::write(&path, contents) {
            Ok(()) => written += 1,
            Err(error) => eprintln!(
                "warning: could not write managed type {}: {error}",
                path.display()
            ),
        }
    }
    warn_dangling_reverses(&schema);
    written
}

/// Name the relationships whose declared reverse property was never created on
/// the target object, so a missing member in the generated types reads as a
/// tenant defect rather than a generation bug. The reverse side is absent from
/// the runtime as well — see `managed::ops::dangling_reverses`.
fn warn_dangling_reverses(schema: &serde_json::Value) {
    let dangling = crate::managed::ops::dangling_reverses(schema);
    if dangling.is_empty() {
        return;
    }
    let subject = match dangling.len() {
        1 => "1 relationship names".to_string(),
        n => format!("{n} relationships name"),
    };
    eprintln!(
        "warning: {subject} a reverse property that does not exist on the\n         \
         target object. It is missing from the runtime too, so the generated types\n         \
         leave it out — the tenant's schema is half-declared, not the generator:"
    );
    for entry in dangling {
        eprintln!(
            "           {}.{} -> {}.{}",
            entry.source_object, entry.key, entry.target_object, entry.reverse_key
        );
    }
}

/// Fetch the tenant's sync mappings and managed schema, then write generated
/// per-mapping binding files. Best-effort for the same reason as managed
/// types: the static workspace scaffold should still succeed while locked.
async fn generate_sync_mapping_types(tenant: &str) -> usize {
    let sync_doc = match crate::aic::api::get(tenant, "/openidm/config/sync").await {
        Ok(sync_doc) => sync_doc,
        Err(error) => {
            eprintln!("warning: could not fetch sync mappings (types not generated): {error}");
            return 0;
        }
    };
    let managed_schema = match crate::aic::api::get(tenant, "/openidm/config/managed").await {
        Ok(managed_schema) => managed_schema,
        Err(error) => {
            eprintln!("warning: could not fetch managed schema for sync types: {error}");
            return 0;
        }
    };
    let files = match crate::scripts::sync_types::generate(&sync_doc, &managed_schema) {
        Ok(files) => files,
        Err(error) => {
            eprintln!("warning: could not generate sync mapping types: {error}");
            return 0;
        }
    };

    let tree = ProjectConfig::workspace_tree(tenant);
    let mut written = 0;
    for (relative, contents) in files {
        let path = tree.join(relative);
        if let Some(parent) = path.parent()
            && let Err(error) = std::fs::create_dir_all(parent)
        {
            eprintln!(
                "warning: could not create sync type directory {}: {error}",
                crate::config::display_path(parent)
            );
            continue;
        }
        match std::fs::write(&path, contents) {
            Ok(()) => written += 1,
            Err(error) => eprintln!(
                "warning: could not write sync type {}: {error}",
                path.display()
            ),
        }
    }
    written
}

/// `aic script who` — who created and last modified a script.
///
/// Two calls for the fields (list to find the wire id, then a read), plus at
/// most one principal lookup per distinct author. `--history` adds the log
/// query, which is a different API with its own credentials.
async fn who(
    tenant: &str,
    ns: &Namespace,
    name: &str,
    history: bool,
    minutes: u32,
    json: bool,
) -> Result<()> {
    use script::authorship::{self as auth, Authorship, PrincipalCache};

    let full = script::full_name(ns.kind, ns.realm.as_deref(), name);

    // Only AM records this. Saying so beats inventing a fallback — verified
    // 2026-08-10 that IDM config objects carry no authorship and no `_rev`.
    if !ns.kind.has_authorship() {
        if json {
            return print_json(&serde_json::json!({
                "script": full,
                "kind": ns.kind.as_str(),
                "hasAuthorship": false,
            }));
        }
        println!("{full}");
        println!("  no authorship recorded — IDM config objects store neither an author");
        println!("  nor a revision, so there is nothing to attribute this write to.");
        println!("  The logs are the only route:");
        println!("      aic logs range --source idm-access …");
        return Ok(());
    }

    let refs = ns.kind.list(tenant, ns.realm_arg()).await?;
    let sref = refs
        .iter()
        .find(|r| r.name == name)
        .ok_or_else(|| Error::Config(format!("no script named {name:?} in {}", ns.realm_arg())))?;
    let remote = ns.kind.fetch(tenant, ns.realm_arg(), &sref.id).await?;
    let a = Authorship::from_config(&remote.raw_config);

    // One lookup per distinct principal: created and modified are usually the
    // same account, and the cache makes that one request rather than two.
    let mut cache = PrincipalCache::default();
    let created = cache.resolve(tenant, &a.created.by).await;
    let modified = cache.resolve(tenant, &a.modified.by).await;

    let events = if history {
        Some(update_history(tenant, &sref.id, minutes, &mut cache).await?)
    } else {
        None
    };

    if json {
        let mut out = serde_json::json!({
            "script": full,
            "kind": ns.kind.as_str(),
            "id": sref.id,
            "hasAuthorship": true,
            "created": author_json(&a.created, created.as_ref()),
            "modified": author_json(&a.modified, modified.as_ref()),
        });
        if let Some(events) = &events {
            out["history"] = serde_json::json!(
                events
                    .iter()
                    .map(|e| serde_json::json!({ "at": e.at, "by": e.by }))
                    .collect::<Vec<_>>()
            );
        }
        return print_json(&out);
    }

    println!("{full}");
    println!(
        "  last modified  {}  by {}",
        auth::format_local(a.modified.at),
        auth::describe_author(&a.modified.by, modified.as_ref())
    );
    println!(
        "  created        {}  by {}",
        auth::format_local(a.created.at),
        auth::describe_author(&a.created.by, created.as_ref())
    );
    // Said once, not per line: `aic`'s own pushes all land on the shared SA, so
    // without this the output reads as though a person made the change.
    if auth::is_service_account(modified.as_ref()) || auth::is_service_account(created.as_ref()) {
        println!(
            "  note: a service account is a shared credential — it does not identify\n        \
             which operator ran the write."
        );
    }

    if let Some(events) = events {
        println!();
        println!("  successful updates in the last {minutes} min (log retention is 30 days):");
        if events.is_empty() {
            println!("    none");
        }
        for e in events {
            println!("    {}  {}", e.at, e.by);
        }
    }
    Ok(())
}

/// The log API's own per-query span limit.
///
/// 1440 is the **server's** number, not a client-side courtesy: a wider span is
/// rejected with `400 … "Cannot request more than one days worth of logs"`
/// (verified 2026-08-10 with a 13.89-day window; also `docs/api/08-logs.md`).
/// Retention is much longer — about 30 days — so the cap is on the *window*, not
/// on how far back events live. Checked locally so the operator gets that
/// distinction rather than the server's phrasing.
const MAX_HISTORY_MINUTES: u32 = 24 * 60;

fn validate_minutes(minutes: u32) -> Result<()> {
    if (1..=MAX_HISTORY_MINUTES).contains(&minutes) {
        return Ok(());
    }
    Err(Error::Config(format!(
        "--minutes must be between 1 and {MAX_HISTORY_MINUTES}: the log API refuses a \
         query spanning more than one day. Older events are retained (about 30 days) \
         but need a narrower window placed further back."
    )))
}

/// One `am-access` update event, already resolved to a name.
struct UpdateEvent {
    at: String,
    by: String,
}

/// Recent **successful** script updates from `am-access`.
///
/// Two filters are load-bearing, both verified 2026-08-10:
/// `AM-ACCESS-OUTCOME` (attempt and outcome are logged as a pair), and
/// `status eq "SUCCESSFUL"` — because every `PUT` update *also* logs a phantom
/// `CREATE`/`FAILED`/412 "already exist" event sharing one `transactionId` with
/// the real `UPDATE`. Without both, the history shows failures that never
/// happened. `userId` here is the full DN, identical to `lastModifiedBy`, so it
/// feeds the same resolver and the same cache.
async fn update_history(
    tenant: &str,
    script_id: &str,
    minutes: u32,
    cache: &mut script::authorship::PrincipalCache,
) -> Result<Vec<UpdateEvent>> {
    use script::authorship::{self as auth, Author};

    validate_minutes(minutes)?;
    let end = chrono::Utc::now();
    let begin = end - chrono::Duration::minutes(minutes as i64);
    let stamp = |t: chrono::DateTime<chrono::Utc>| t.format("%Y-%m-%dT%H:%M:%SZ").to_string();

    // Matches on the resource id, never a path prefix: `am-access` records the
    // URL exactly as the client sent it, and the realm segment has three
    // interchangeable spellings (CLAUDE.md §4).
    let filter = format!(
        "/payload/component eq \"Script\" \
         and /payload/eventName eq \"AM-ACCESS-OUTCOME\" \
         and /payload/response/status eq \"SUCCESSFUL\" \
         and /payload/request/operation eq \"UPDATE\" \
         and /payload/http/request/path co \"{script_id}\""
    );
    let params = vec![
        ("source".to_string(), "am-access".to_string()),
        ("beginTime".to_string(), stamp(begin)),
        ("endTime".to_string(), stamp(end)),
        ("_queryFilter".to_string(), filter),
    ];

    let context = crate::logs::ops::fetch_context(Some(tenant.to_string())).await?;
    let rows =
        crate::logs::api::fetch_all(&context.client, &context.base_url, &context.key, &params)
            .await?;

    let mut events = Vec::new();
    for row in rows {
        let payload = row.get("payload").unwrap_or(&row);
        let at = payload
            .get("timestamp")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let author = Author::parse(payload.get("userId"));
        let identity = cache.resolve(tenant, &author).await;
        events.push(UpdateEvent {
            at,
            by: auth::describe_author(&author, identity.as_ref()),
        });
    }
    Ok(events)
}

/// A `Change` as JSON, with the machine-readable author kind alongside the
/// display string so a consumer never has to parse prose.
fn author_json(
    change: &script::authorship::Change,
    resolved: Option<&script::authorship::Identity>,
) -> serde_json::Value {
    use script::authorship as auth;
    serde_json::json!({
        "by": auth::describe_author(&change.by, resolved),
        "kind": auth::author_kind(&change.by, resolved),
        "principalId": change.by.principal_id(),
        "at": auth::format_iso(change.at),
    })
}

/// One unit of script-sync work: a namespace and which scripts within it.
struct Job {
    ns: Namespace,
    selector: script::sync::Selector,
}

/// Expand a positional `<ref>` into jobs. `None` → every namespace (bulk);
/// `<prefix>` → that whole namespace; `<prefix>/<name>` → one script; a bare
/// `<name>` → one script in the current directory's namespace.
fn parse_ref(arg: Option<String>) -> Result<Vec<Job>> {
    // `None` and the explicit keyword `all` both mean every namespace.
    let Some(s) = arg.filter(|s| s != "all") else {
        return Ok(Namespace::all()
            .into_iter()
            .map(|ns| Job {
                ns,
                selector: script::sync::Selector::All,
            })
            .collect());
    };
    if let Some((prefix, name)) = s.split_once('/') {
        let ns = Namespace::parse(prefix).ok_or_else(|| unknown_ns(prefix))?;
        let name = ns.canonical_name(name);
        return Ok(vec![Job {
            ns,
            selector: script::sync::Selector::Name(name),
        }]);
    }
    if let Some(ns) = Namespace::parse(&s) {
        return Ok(vec![Job {
            ns,
            selector: script::sync::Selector::All,
        }]);
    }
    let (ns, name) = resolve_bare(&s)?;
    Ok(vec![Job {
        ns,
        selector: script::sync::Selector::Name(name),
    }])
}

/// Parse a `<ref>` that must identify exactly one script (push / diff).
fn parse_one(arg: &str) -> Result<(Namespace, String)> {
    if let Some((prefix, name)) = arg.split_once('/') {
        let ns = Namespace::parse(prefix).ok_or_else(|| unknown_ns(prefix))?;
        let name = ns.canonical_name(name);
        return Ok((ns, name));
    }
    if Namespace::parse(arg).is_some() {
        return Err(Error::Config(format!(
            "{arg:?} is a whole namespace — name a specific script, e.g. {arg}/<name>"
        )));
    }
    resolve_bare(arg)
}

/// A bare name (no prefix): take the namespace from the current directory.
fn resolve_bare(name: &str) -> Result<(Namespace, String)> {
    let prefix = config::workspace_context().namespace.ok_or_else(|| {
        Error::Config(format!(
            "ambiguous {name:?} — prefix with a namespace (e.g. bravo/{name}) or run from inside a workspace subdir"
        ))
    })?;
    let ns = Namespace::parse(&prefix)
        .ok_or_else(|| Error::Config("unexpected workspace namespace".into()))?;
    Ok((ns, name.to_string()))
}

fn unknown_ns(prefix: &str) -> Error {
    Error::Config(format!(
        "unknown namespace {prefix:?} (use alpha | bravo | endpoint | schedule | managed | sync)"
    ))
}

fn require_standalone(kind: script::Kind, name: &str) -> Result<()> {
    if kind.standalone() {
        Ok(())
    } else {
        Err(script::embedded_kind_error(kind, name))
    }
}

fn validate_copy(
    source_ns: &Namespace,
    source_name: &str,
    destination_ns: &Namespace,
    destination_name: &str,
) -> Result<()> {
    if source_ns.kind != destination_ns.kind {
        return Err(Error::Config(
            "copy source and destination must have the same script kind".into(),
        ));
    }
    if source_ns == destination_ns && source_name == destination_name {
        return Err(Error::Config(
            "copy source and destination are identical".into(),
        ));
    }
    Ok(())
}

/// Whether a tenant theme permits direct script writes.
fn scripts_are_writable(theme: TenantTheme) -> bool {
    theme.allows_static_content()
}

/// Resolve the tenant for a script **write**, refusing the environments where
/// scripts are immutable.
///
/// Scripts are static content: AIC promotes them up from sandbox/development,
/// and staging/production hold them read-only. Failing here — before a token is
/// even spent — beats surfacing whatever the tenant returns. Reads (`list`,
/// `pull`, `status`, `diff`) are deliberately unrestricted: comparing a higher
/// environment against your workspace is exactly how you check a promotion.
/// A `status` argument naming exactly one script: `<namespace>/<name>` with a
/// known namespace and a non-empty name. Anything else stays a free-text
/// filter, which keeps `endpoint/` (a namespace) and fragments working.
fn exact_status_ref(reference: &str) -> Option<(Namespace, String)> {
    let (prefix, name) = reference.split_once('/')?;
    if name.is_empty() {
        return None;
    }
    let ns = Namespace::parse(prefix)?;
    let name = ns.canonical_name(name);
    Some((ns, name))
}

/// One line of `script status`, tracked or not, in the shape `--json` prints.
#[derive(Debug, serde::Serialize)]
struct StatusRow {
    reference: String,
    state: &'static str,
    #[serde(skip)]
    label: &'static str,
    tracked: bool,
    local_sha256: Option<String>,
    remote_sha256: Option<String>,
    /// Whether the local copy and the tenant's agree, which is what a
    /// deployment gate asks. A stale snapshot does not count against it.
    matches_tenant: bool,
    /// Who last wrote the tenant's copy, for rows where the tenant changed
    /// since the last sync — `script who`'s `modified` object. AM only.
    #[serde(skip_serializing_if = "Option::is_none")]
    last_modified: Option<serde_json::Value>,
    #[serde(skip)]
    last_modified_line: Option<String>,
}

impl StatusRow {
    fn tracked(entry: &script::sync::StatusEntry) -> Self {
        use script::sync::ScriptState as S;
        let (state, label) = match entry.state {
            S::InSync => ("in_sync", "in sync"),
            S::LocallyModified => ("modified_locally", "modified locally"),
            S::RemotelyModified => ("modified_on_remote", "modified on remote"),
            S::BothModified => ("conflict", "CONFLICT (both changed)"),
            S::Converged => (
                "converged",
                "matches remote; snapshot stale (`aic script sync` records it)",
            ),
            S::LocalMissing => ("local_missing", "local file missing"),
            S::SnapshotMissing => ("snapshot_missing", "no snapshot — re-pull to track"),
            S::RemoteMissing => ("deleted_on_remote", "deleted on remote"),
            S::RemoteMissingLocallyModified => (
                "deleted_on_remote_local_edits",
                "deleted on remote (local edits)",
            ),
        };
        Self {
            reference: script::full_name(entry.kind, entry.realm.as_deref(), &entry.name),
            state,
            label,
            tracked: true,
            local_sha256: entry.local_sha256.clone(),
            remote_sha256: entry.remote_sha256.clone(),
            matches_tenant: matches!(entry.state, S::InSync | S::Converged),
            last_modified: None,
            last_modified_line: None,
        }
    }

    fn untracked(entry: &script::sync::Untracked) -> Self {
        let (state, label) = match (&entry.remote_sha256, &entry.local_sha256) {
            (None, _) => ("not_on_tenant", "not on the tenant, and not tracked"),
            (Some(_), None) => (
                "untracked",
                "exists remotely; no tracked baseline, no local file",
            ),
            (Some(remote), Some(local)) if remote == local => (
                "untracked",
                "exists remotely; no tracked baseline; local file matches",
            ),
            (Some(_), Some(_)) => (
                "untracked",
                "exists remotely; no tracked baseline; local file DIFFERS",
            ),
        };
        Self {
            reference: script::full_name(entry.kind, entry.realm.as_deref(), &entry.name),
            state,
            label,
            tracked: false,
            matches_tenant: entry.remote_sha256.is_some()
                && entry.remote_sha256 == entry.local_sha256,
            local_sha256: entry.local_sha256.clone(),
            remote_sha256: entry.remote_sha256.clone(),
            last_modified: None,
            last_modified_line: None,
        }
    }
}

/// Rows whose tenant copy changed since the last sync, so "who changed it?"
/// is the next question. An unchanged remote's author is old news, and a
/// local-only edit is the operator's own.
fn attributable(state: &script::sync::ScriptState) -> bool {
    use script::sync::ScriptState as S;
    matches!(state, S::RemotelyModified | S::BothModified | S::Converged)
}

/// Fill `last_modified` on the rows [`attributable`] picks, resolving each
/// distinct principal once — the same lookup `script who` makes.
async fn attribute_rows(
    tenant: &str,
    entries: &[script::sync::StatusEntry],
    rows: &mut [StatusRow],
) {
    use script::authorship::{self as auth, PrincipalCache};
    let mut cache = PrincipalCache::default();
    for (entry, row) in entries.iter().zip(rows.iter_mut()) {
        let Some(change) = entry
            .modified
            .as_ref()
            .filter(|_| attributable(&entry.state))
        else {
            continue;
        };
        let resolved = cache.resolve(tenant, &change.by).await;
        row.last_modified = Some(author_json(change, resolved.as_ref()));
        row.last_modified_line = Some(format!(
            "last modified {} by {}",
            auth::format_local(change.at),
            auth::describe_author(&change.by, resolved.as_ref())
        ));
    }
}

/// What `status --check` passes on.
///
/// With `--against`, the file alone: the question is "is the artefact I built
/// what the tenant runs?", and a CI checkout that never pulled the workspace
/// has no local copy to agree with — requiring one made the gate red exactly
/// where it is meant to run. Without it, every selected script, and at least
/// one of them.
fn status_ok(rows: &[StatusRow], against: Option<&AgainstRow>) -> bool {
    match against {
        Some(against) => against.matches,
        None => !rows.is_empty() && rows.iter().all(|row| row.matches_tenant),
    }
}

/// `status --against FILE`: the file's digest against the tenant's copy.
#[derive(Debug, serde::Serialize)]
struct AgainstRow {
    file: String,
    sha256: String,
    remote_sha256: Option<String>,
    matches: bool,
}

impl AgainstRow {
    fn compare(path: &std::path::Path, rows: &[StatusRow]) -> Result<Self> {
        let bytes = std::fs::read(path).map_err(|error| {
            Error::Config(format!("could not read {}: {error}", path.display()))
        })?;
        let sha256 = script::sync::sha256_hex(&bytes);
        let remote_sha256 = rows.first().and_then(|row| row.remote_sha256.clone());
        Ok(Self {
            file: path.display().to_string(),
            matches: remote_sha256.as_deref() == Some(sha256.as_str()),
            sha256,
            remote_sha256,
        })
    }
}

fn writable_tenant_for(tenant: Option<String>) -> Result<String> {
    let tenant = crate::cli::tenant_config_for(tenant)?;
    if !scripts_are_writable(tenant.theme) {
        return Err(Error::Config(format!(
            "scripts are immutable on '{}' tenants like '{}' — they are static content promoted up from sandbox/development, so change the script there and promote it",
            tenant.theme.label(),
            tenant.name
        )));
    }
    Ok(tenant.name)
}

/// Lifecycle commands must be able to update a real workspace + snapshot,
/// rather than creating a remote-only resource that later commands cannot see.
fn require_workspace(tenant: &str) -> Result<()> {
    if crate::scripts::workspace::applied_version(tenant)? == 0 {
        return Err(Error::Config(format!(
            "workspace for {tenant} is not initialised — run `aic workspace init` first"
        )));
    }
    Ok(())
}

/// Render a listed script as JSON, tagged with its copy-pasteable `ref`.
/// The `script list` row filters. Held together so the "nothing matched"
/// message can name whichever ones were actually in play.
#[derive(Debug, Clone, Copy)]
struct ListFilter<'a> {
    context: Option<&'a str>,
    default: bool,
    no_default: bool,
}

impl ListFilter<'_> {
    fn active(&self) -> bool {
        self.context.is_some() || self.default || self.no_default
    }

    fn keeps(&self, r: &script::RemoteRef) -> bool {
        if let Some(needle) = self.context
            && !script::am::context_matches(r, needle)
        {
            return false;
        }
        if self.default && !r.is_default {
            return false;
        }
        if self.no_default && r.is_default {
            return false;
        }
        true
    }
}

/// What to say when the tenant has scripts but the filter kept none. The
/// context slugs come from the listing we already fetched, so the suggestion
/// is what this tenant actually has rather than what AM ships.
fn no_match_hint(filter: &ListFilter, listing: &[(script::RemoteRef, Namespace)]) -> String {
    if !filter.active() {
        return "no scripts matched".to_string();
    }
    let Some(needle) = filter.context else {
        return "no scripts matched the filter".to_string();
    };
    let mut contexts: Vec<_> = listing
        .iter()
        .filter_map(|(r, _)| r.context.clone())
        .collect();
    contexts.sort();
    contexts.dedup();
    if contexts.is_empty() {
        // `endpoint`/`schedule`/`managed`/`sync` carry no context at all, so
        // the honest answer is that the flag cannot narrow this listing —
        // naming an empty set of alternatives would read as a tenant with no
        // scripts in it.
        return format!(
            "--context {needle:?} matched nothing: only AM scripts have a context, and this listing has none"
        );
    }
    format!(
        "no scripts matched --context {needle:?}; contexts on this tenant: {}",
        contexts.join(", ")
    )
}

fn listed(r: &script::RemoteRef, ns: &Namespace) -> serde_json::Value {
    let mut v = serde_json::to_value(r).unwrap_or(serde_json::Value::Null);
    if let Some(obj) = v.as_object_mut() {
        obj.insert(
            "ref".to_string(),
            serde_json::Value::String(script::full_name(r.kind, ns.realm.as_deref(), &r.name)),
        );
    }
    v
}

fn listed_row(r: &script::RemoteRef, ns: &Namespace) -> Vec<String> {
    vec![
        script::full_name(r.kind, ns.realm.as_deref(), &r.name),
        r.kind.as_str().to_string(),
        r.context.as_deref().unwrap_or("-").to_string(),
        r.evaluator_version.as_deref().unwrap_or("-").to_string(),
        r.is_default.to_string(),
        r.id.clone(),
    ]
}

fn full_of(c: &script::sync::Candidate) -> String {
    script::full_name(c.kind, c.realm.as_deref(), &c.name)
}

/// Picker line prefix for a local state: `!` changed on disk, `-` no local
/// file yet, blank = in sync with the snapshot.
fn mark(s: script::sync::LocalState) -> &'static str {
    use script::sync::LocalState::*;
    match s {
        Modified => "! ",
        Missing => "- ",
        Clean => "  ",
    }
}

/// Interactive single-select over candidates; type to filter. `!`/`-`/blank
/// prefixes show local state. When `prioritise`, locally-changed scripts sort
/// to the top (for push); otherwise alphabetical (for pull). Returns the chosen
/// (namespace, name), or `None` if the user cancels / there's nothing to pick.
fn pick(
    prompt: &str,
    mut candidates: Vec<script::sync::Candidate>,
    prioritise: bool,
) -> Result<Option<(Namespace, String)>> {
    use inquire::{Select, error::InquireError};
    use script::sync::LocalState;
    if candidates.is_empty() {
        println!("nothing to choose from");
        return Ok(None);
    }
    if crate::cli::prompting_disabled() {
        return Err(Error::Config(
            "script picker disabled by --no-prompt; pass a script ref or `all`".into(),
        ));
    }
    let rank = |s: LocalState| match s {
        LocalState::Modified => 0,
        LocalState::Missing => 1,
        LocalState::Clean => 2,
    };
    candidates.sort_by(|a, b| {
        if prioritise {
            rank(a.local)
                .cmp(&rank(b.local))
                .then_with(|| full_of(a).cmp(&full_of(b)))
        } else {
            full_of(a).cmp(&full_of(b))
        }
    });
    let labels: Vec<String> = candidates
        .iter()
        .map(|c| format!("{}{}", mark(c.local), full_of(c)))
        .collect();
    match Select::new(prompt, labels).with_page_size(15).raw_prompt() {
        Ok(opt) => {
            let c = &candidates[opt.index];
            Ok(Some((
                Namespace {
                    kind: c.kind,
                    realm: c.realm.clone(),
                },
                c.name.clone(),
            )))
        }
        Err(InquireError::OperationCanceled | InquireError::OperationInterrupted) => Ok(None),
        Err(InquireError::NotTTY) => Err(Error::Config(
            "no terminal for the picker — pass a script ref (e.g. bravo/Foo) or `all`".into(),
        )),
        Err(e) => Err(Error::Config(format!("picker: {e}"))),
    }
}

enum ConflictChoice {
    /// Ctrl-C at the prompt. `inquire` is in raw mode, so the terminal never
    /// raises SIGINT and no signal handler sees it — it arrives only as this,
    /// and reading it as "skip" is what made Ctrl-C unable to stop a watch.
    Stop,
    Local,
    Remote,
    Skip,
}

enum RemoteMissingChoice {
    Stop,
    Recreate,
    Forget,
    Skip,
}

/// Prompt what to do when a synced id has disappeared from the tenant. A
/// non-TTY, cancellation, or disabled prompting leaves it unresolved.
fn recreate_unavailable_reason(
    workspace_tree: &std::path::Path,
    candidate: &script::sync::Candidate,
) -> Option<String> {
    if !candidate.kind.standalone() {
        return Some(script::embedded_kind_message(
            candidate.kind,
            &candidate.name,
        ));
    }
    if candidate.local == script::sync::LocalState::Missing {
        let path = script::sync::candidate_workspace_path(workspace_tree, candidate);
        return Some(format!("local file {} is missing", path.display()));
    }
    None
}

fn prompt_remote_missing(
    full: &str,
    unavailable_reason: Option<&str>,
    remove_local: bool,
) -> Result<RemoteMissingChoice> {
    let forget = if remove_local {
        "forget — remove sync record and the local file, if unedited"
    } else {
        "forget — remove sync record, keep local file"
    };
    use inquire::{Select, error::InquireError};
    if crate::cli::prompting_disabled() {
        return Ok(RemoteMissingChoice::Skip);
    }
    let allow_recreate = unavailable_reason.is_none();
    let prompt = match unavailable_reason {
        Some(reason) => {
            format!("{full} was deleted on the tenant — re-create unavailable ({reason}); resolve:")
        }
        None => format!("{full} was deleted on the tenant — resolve:"),
    };
    let opts = if allow_recreate {
        vec![
            "skip — leave local copy and sync record",
            "re-create — write the local copy to the tenant",
            forget,
        ]
    } else {
        vec!["skip — leave local copy and sync record", forget]
    };
    match Select::new(&prompt, opts).raw_prompt() {
        Ok(answer) if allow_recreate => Ok(match answer.index {
            1 => RemoteMissingChoice::Recreate,
            2 => RemoteMissingChoice::Forget,
            _ => RemoteMissingChoice::Skip,
        }),
        Ok(answer) => Ok(if answer.index == 1 {
            RemoteMissingChoice::Forget
        } else {
            RemoteMissingChoice::Skip
        }),
        Err(InquireError::OperationInterrupted) => Ok(RemoteMissingChoice::Stop),
        Err(InquireError::OperationCanceled | InquireError::NotTTY) => {
            Ok(RemoteMissingChoice::Skip)
        }
        Err(error) => Err(Error::Config(format!("remote-missing prompt: {error}"))),
    }
}

/// Prompt how to resolve a both-changed conflict during `sync`. No TTY (or
/// cancel) → `Skip` (reported at the end), never a silent clobber.
fn prompt_conflict(full: &str, allow_local: bool) -> Result<ConflictChoice> {
    use inquire::{Select, error::InquireError};
    if crate::cli::prompting_disabled() {
        return Ok(ConflictChoice::Skip);
    }
    let opts = if allow_local {
        vec![
            "skip — leave both, resolve later",
            "local — overwrite the tenant with your copy",
            "remote — overwrite your copy with the tenant's (local backed up)",
        ]
    } else {
        vec![
            "skip — leave both, resolve later",
            "remote — overwrite your copy with the tenant's (local backed up)",
        ]
    };
    match Select::new(
        &format!("Conflict on {full} (both changed) — resolve:"),
        opts,
    )
    .raw_prompt()
    {
        Ok(o) if allow_local => Ok(match o.index {
            1 => ConflictChoice::Local,
            2 => ConflictChoice::Remote,
            _ => ConflictChoice::Skip,
        }),
        Ok(o) => Ok(if o.index == 1 {
            ConflictChoice::Remote
        } else {
            ConflictChoice::Skip
        }),
        Err(InquireError::OperationInterrupted) => Ok(ConflictChoice::Stop),
        Err(InquireError::OperationCanceled | InquireError::NotTTY) => Ok(ConflictChoice::Skip),
        Err(e) => Err(Error::Config(format!("conflict prompt: {e}"))),
    }
}

/// Map a workspace file path back to its script ref, or `None` if it isn't a
/// syncable source file. Inverse of the per-kind `workspace_subpath`:
/// `am/<realm>/<type>/<Name>.cjs`, `idm/endpoint/<name>.cjs`,
/// `idm/schedule/<name>.cjs`.
fn workspace_path_ref(
    tree: &std::path::Path,
    path: &std::path::Path,
) -> Option<(Namespace, String)> {
    let rel = path.strip_prefix(tree).ok()?;
    if rel.extension().and_then(|e| e.to_str()) != Some("cjs") {
        return None;
    }
    let name = rel.file_stem()?.to_str()?.to_string();
    let parent: Vec<String> = rel
        .parent()?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    match parent.as_slice() {
        [a, realm, _type] if a == "am" && (realm == "alpha" || realm == "bravo") => Some((
            Namespace {
                kind: script::Kind::Am,
                realm: Some(realm.clone()),
            },
            name,
        )),
        [i, k] if i == "idm" && k == "endpoint" => Some((
            Namespace {
                kind: script::Kind::IdmEndpoint,
                realm: None,
            },
            name,
        )),
        [i, k] if i == "idm" && k == "schedule" => Some((
            Namespace {
                kind: script::Kind::IdmSchedule,
                realm: None,
            },
            name,
        )),
        _ => None,
    }
}

/// Collect the `.cjs` paths that still exist from a notify event.
fn collect_cjs(
    set: &mut std::collections::BTreeSet<std::path::PathBuf>,
    res: notify::Result<notify::Event>,
) {
    if let Ok(ev) = res {
        for p in ev.paths {
            if p.extension().is_some_and(|e| e == "cjs") && p.is_file() {
                // Canonicalise so paths match the canonical workspace root
                // regardless of whether notify reports relative or absolute.
                set.insert(std::fs::canonicalize(&p).unwrap_or(p));
            }
        }
    }
}

/// Watch the tenant workspace and push each saved `.cjs` (debounced). Pushes a
/// file only if it's a tracked (synced) script; remote drift is resolved with
/// the same choices as `sync`. Runs until Ctrl-C.
async fn watch(tenant: &str, yes: bool, force: SyntaxCheckForce) -> Result<()> {
    use notify::{RecursiveMode, Watcher};
    use script::sync::{LocalState, PushOutcome};
    let gate = gate_for(force.syntax_check());

    let tree = ProjectConfig::workspace_tree(tenant);
    if !tree.exists() {
        return Err(Error::Config(format!(
            "no workspace at {} — `aic script pull …` first",
            crate::config::display_path(&tree)
        )));
    }
    // Absolute, so it matches the (canonicalised) event paths from notify.
    let tree = std::fs::canonicalize(&tree).map_err(|e| Error::Config(format!("watch: {e}")))?;

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<notify::Result<notify::Event>>();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    })
    .map_err(|e| Error::Config(format!("watch: {e}")))?;
    watcher
        .watch(&tree, RecursiveMode::Recursive)
        .map_err(|e| Error::Config(format!("watch {}: {e}", crate::config::display_path(&tree))))?;
    println!(
        "watching {} — save a script to push it; Ctrl-C to stop",
        crate::config::display_path(&tree)
    );

    // One handler for the whole run. A fresh `tokio::signal::ctrl_c()` per
    // `select!` only remembers signals delivered while that particular future
    // is alive, so every Ctrl-C landing in a gap — mid-debounce, or while
    // `inquire` owns the terminal and swallows the interrupt — was dropped.
    // Latching it once means a Ctrl-C is never missed, only acted on late.
    let stop = Stop::latch_ctrl_c();

    'watching: loop {
        let first = tokio::select! {
            _ = stop.wait() => break,
            ev = rx.recv() => match ev { Some(e) => e, None => break },
        };
        // Debounce: coalesce the burst of events an editor emits per save,
        // under a ceiling — a tree something else is writing to continuously
        // must not hold the loop open past the next Ctrl-C.
        let mut changed = std::collections::BTreeSet::new();
        collect_cjs(&mut changed, first);
        let ceiling = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            tokio::select! {
                _ = stop.wait() => break,
                _ = tokio::time::sleep_until(ceiling) => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(300)) => break,
                ev = rx.recv() => match ev {
                    Some(e) => collect_cjs(&mut changed, e),
                    None => break,
                },
            }
        }
        if stop.stopped() {
            break;
        }
        // Re-read each round: the save that woke us may have been the
        // TypeScript build emitting a brand-new endpoint plus its manifest.
        let declared = script::ts_project::declared_endpoints(tenant);
        for path in changed {
            if stop.stopped() {
                break 'watching;
            }
            let Some((ns, name)) = workspace_path_ref(&tree, &path) else {
                continue;
            };
            let full = script::full_name(ns.kind, ns.realm.as_deref(), &name);
            // Only push tracked scripts (`Missing` = not synced) — except a
            // generated endpoint the TypeScript project declares it owns, which
            // has no snapshot precisely because it has never existed remotely.
            match script::sync::local_state(tenant, ns.kind, ns.realm_arg(), &name) {
                Ok(LocalState::Missing) => {
                    if ns.kind != script::Kind::IdmEndpoint || !declared.contains(&name) {
                        continue;
                    }
                    match adopt_generated(tenant, &ns, &name, &path, yes, &stop, gate).await {
                        Ok(Adoption::Created) => {
                            println!("{}", watch_green(&format!("+ created {full}")));
                            continue;
                        }
                        // Left untracked deliberately: the next save retries,
                        // which is what the operator will do after fixing it.
                        Ok(Adoption::Invalid) => continue,
                        // Now tracked, so fall through and let the ordinary
                        // push decide what to do with the local build.
                        Ok(Adoption::Adopted(backup)) => {
                            println!(
                                "{}",
                                watch_green(&format!("+ adopted {full} from the tenant"))
                            );
                            println!(
                                "  its copy saved to {}",
                                crate::config::display_path(&backup)
                            );
                        }
                        Ok(Adoption::Stop) => {
                            println!("\nstopped watching.");
                            return Ok(());
                        }
                        Ok(Adoption::Declined) => {
                            eprintln!(
                                "{}",
                                watch_red(&format!("! {full}: left alone — still untracked"))
                            );
                            continue;
                        }
                        Ok(Adoption::TakeRemote(existing)) => {
                            let selector = script::sync::Selector::Name(existing.name.clone());
                            match script::sync::pull(
                                tenant,
                                ns.realm_arg(),
                                ns.kind,
                                &selector,
                                false,
                            )
                            .await
                            {
                                Ok(outcomes) => println!(
                                    "← pulled {full} (resolved: remote){}",
                                    outcomes
                                        .first()
                                        .map(|outcome| pull_backup_note(&outcome.status))
                                        .unwrap_or_default()
                                ),
                                Err(e) if is_fatal_watch_error(&e) => {
                                    eprintln!("! watch stopped: {e}");
                                    return Err(e);
                                }
                                Err(e) => eprintln!("{}", watch_red(&format!("! {full}: {e}"))),
                            }
                            continue;
                        }
                        Err(e) if is_fatal_watch_error(&e) => {
                            eprintln!("! watch stopped: {e}");
                            return Err(e);
                        }
                        Err(e) => {
                            eprintln!("{}", watch_red(&format!("! {full}: {e}")));
                            continue;
                        }
                    }
                }
                Err(_) => continue,
                Ok(_) => {}
            }
            // Not cancellable, deliberately. Dropping the future cannot
            // retract a PUT the tenant already accepted, and `push` records the
            // snapshot only after the write returns — so a stop landing in
            // between left the tenant ahead of the snapshot, which is the exact
            // drift the whole content-comparison design exists to avoid. The
            // stop is honoured at the top of the next iteration instead; the
            // transport's own timeout is what bounds the wait.
            let result = prod_hint(
                script::sync::push(
                    script::sync::PushContext::new(tenant, ns.realm_arg(), ns.kind, &name),
                    force,
                    yes,
                )
                .await,
            );
            match result {
                Ok(PushOutcome::Pushed) => println!("{}", watch_green(&format!("→ pushed {full}"))),
                Ok(PushOutcome::NotConfirmed(reason)) => {
                    eprintln!("{}", watch_red(&format!("! {full}: {}", reason.message())))
                }
                Ok(PushOutcome::Unchanged | PushOutcome::AlreadyInSync) => {}
                // Keep watching: the operator's next save is the retry, and
                // this is the case the whole gate exists for — a build that
                // compiles locally can still be source the tenant refuses.
                Ok(PushOutcome::Refused { refusal, .. }) => report_refusal(&full, &refusal),
                // The push was uncancellable, so a stop may have landed while
                // it ran. Do not open a prompt on the way out.
                Ok(PushOutcome::Conflict(_)) if stop.stopped() => {
                    println!("\nstopped watching.");
                    return Ok(());
                }
                Ok(PushOutcome::Conflict(_)) => {
                    eprintln!(
                        "{}",
                        watch_red(&format!("! {full}: remote changed — choose a resolution"))
                    );
                    match prompt_conflict(&full, true)? {
                        ConflictChoice::Local => {
                            let result = prod_hint(
                                script::sync::push_forced(
                                    script::sync::PushContext::new(
                                        tenant,
                                        ns.realm_arg(),
                                        ns.kind,
                                        &name,
                                    ),
                                    force,
                                    yes,
                                )
                                .await,
                            );
                            match result {
                                Ok(PushOutcome::Pushed) => println!(
                                    "{}",
                                    watch_green(&format!("→ pushed {full} (resolved: local)"))
                                ),
                                // The first attempt conflicted *before* the
                                // syntax check ran, so this is the first place
                                // a refusal can surface. A catch-all here
                                // swallowed it and left the row looking clean.
                                Ok(PushOutcome::Refused { refusal, .. }) => {
                                    report_refusal(&full, &refusal)
                                }
                                Ok(PushOutcome::NotConfirmed(reason)) => eprintln!(
                                    "{}",
                                    watch_red(&format!("! {full}: {}", reason.message()))
                                ),
                                Ok(other) => eprintln!(
                                    "{}",
                                    watch_red(&format!("! {full}: {}", push_outcome_note(&other)))
                                ),
                                Err(e) if is_fatal_watch_error(&e) => {
                                    eprintln!("! watch stopped: {e}");
                                    return Err(e);
                                }
                                Err(e) => eprintln!("! {full}: {e}"),
                            }
                        }
                        ConflictChoice::Remote => {
                            let selector = script::sync::Selector::Name(name.clone());
                            // Same reasoning: a pull writes the workspace file
                            // and only then records the snapshot.
                            let result = script::sync::pull(
                                tenant,
                                ns.realm_arg(),
                                ns.kind,
                                &selector,
                                false,
                            )
                            .await;
                            match result {
                                Ok(outcomes) => println!(
                                    "← pulled {full} (resolved: remote){}",
                                    outcomes
                                        .first()
                                        .map(|outcome| pull_backup_note(&outcome.status))
                                        .unwrap_or_default()
                                ),
                                Err(e) if is_fatal_watch_error(&e) => {
                                    eprintln!("! watch stopped: {e}");
                                    return Err(e);
                                }
                                Err(e) => eprintln!("! {full}: {e}"),
                            }
                        }
                        ConflictChoice::Skip => eprintln!(
                            "{}",
                            watch_red(&format!("! {full}: remote changed — skipped"))
                        ),
                        ConflictChoice::Stop => {
                            println!("\nstopped watching.");
                            return Ok(());
                        }
                    }
                }
                Err(e) if is_fatal_watch_error(&e) => {
                    eprintln!("! watch stopped: {e}");
                    return Err(e);
                }
                Err(e) => eprintln!("! {full}: {e}"),
            }
        }
    }
    if stop.stopped() {
        println!("\nstopped watching.");
    }
    Ok(())
}

/// How a generated endpoint came under sync.
enum Adoption {
    /// It did not exist on the tenant; we made it.
    Created,
    /// It was already there and is now the baseline; nothing was written to the
    /// tenant. Either the two copies already matched, or they differed and the
    /// operator chose ours — the push that follows is `Unchanged` in the first
    /// case and an overwrite in the second. Carries where its copy was saved.
    Adopted(std::path::PathBuf),
    /// It was already there with different content and the operator did not
    /// claim it. Still untracked; the next save asks again.
    Declined,
    /// The operator asked for the tenant's copy instead of ours.
    TakeRemote(script::RemoteRef),
    /// The tenant refused to parse the local source, so there was nothing
    /// valid to create. Still untracked; fixing the file and saving retries.
    Invalid,
    /// Ctrl-C at the prompt. A variant rather than an error, because an error
    /// here is non-fatal and would print "stopped watching." and then carry on
    /// watching — which is the shape this whole commit is about.
    Stop,
}

/// Bring an endpoint that exists only as a build artefact under sync.
///
/// `aic script watch` otherwise skips any untracked file, which made a
/// generated endpoint impossible to deploy: it has no snapshot until it exists
/// remotely, and it cannot exist remotely until something pushes it. The
/// TypeScript project's manifest breaks the cycle by declaring the file as
/// intentionally owned rather than stray. `sync::create` carries the same prod
/// guard as a push and pulls the server's copy straight back, so the next save
/// takes the ordinary tracked path.
///
/// A name already on the tenant used to end here, permanently: `create` refuses
/// it and `push` refuses it too (no snapshot), so every save repeated the same
/// refusal and nothing the message suggested could clear it. Adopting the
/// tenant's copy as the baseline is the missing step — after it, the file is an
/// ordinary local edit and the next push is conflict-aware like any other.
///
/// Adopting is only silent where the two copies **already agree**. Where they
/// differ it is an ownership question the conflict check cannot answer for us —
/// the local file never forked from that snapshot, so manufacturing one would
/// hand the next push drift-free permission to overwrite work this workspace
/// has never seen. `--no-prompt` and a non-TTY both decline, so automation
/// never takes a name it did not create.
async fn adopt_generated(
    tenant: &str,
    ns: &Namespace,
    name: &str,
    path: &std::path::Path,
    yes: bool,
    stop: &Stop,
    gate: script::sync::SyntaxGate,
) -> Result<Adoption> {
    // Derived rather than passed alongside `name`: the caller had both, and
    // two parameters that must agree are one parameter too many.
    let full = &script::full_name(ns.kind, ns.realm.as_deref(), name);
    let source =
        std::fs::read(path).map_err(|e| Error::Config(format!("read {}: {e}", path.display())))?;
    let new_script = ns
        .kind
        .new_script(name, &source, &script::NewScriptOpts::default())?;
    let outcome =
        prod_hint(script::sync::create(tenant, ns.realm_arg(), &new_script, yes, gate).await)?;
    let existing = match outcome {
        script::sync::CreateOutcome::Created(_) => return Ok(Adoption::Created),
        script::sync::CreateOutcome::NameTaken(existing) => existing,
        script::sync::CreateOutcome::Refused(refusal) => {
            report_refusal(full, &refusal);
            return Ok(Adoption::Invalid);
        }
    };
    // One fetch: the copy that is compared is the copy that becomes the
    // baseline, so a write landing between the two cannot be adopted unseen.
    let (remote, matches) =
        script::sync::fetch_for_adoption(tenant, ns.realm_arg(), &existing).await?;
    if !matches {
        // The fetch above was uncancellable; a stop that landed during it must
        // not walk into a prompt.
        if stop.stopped() {
            return Ok(Adoption::Stop);
        }
        eprintln!(
            "{}",
            watch_red(&format!(
                "! {full}: the tenant already has this name, with different content"
            ))
        );
        match prompt_conflict(full, true)? {
            ConflictChoice::Local => {}
            ConflictChoice::Remote => return Ok(Adoption::TakeRemote(existing)),
            ConflictChoice::Skip => return Ok(Adoption::Declined),
            ConflictChoice::Stop => return Ok(Adoption::Stop),
        }
    }
    Ok(Adoption::Adopted(script::sync::adopt(
        tenant,
        ns.realm_arg(),
        &remote,
    )?))
}

/// A Ctrl-C that is remembered rather than raced for.
///
/// `tokio::signal::ctrl_c()` builds a fresh listener each call and only sees
/// signals that arrive while its future is being polled. A loop that awaits a
/// new one per `select!` therefore drops every interrupt landing in between —
/// and `inquire` maps the one arriving at a prompt to "skip", so during a busy
/// watch there may be no window at all in which Ctrl-C reaches this process.
/// Latching it once makes the signal sticky: whenever the loop next looks, it
/// is still set.
#[derive(Clone)]
struct Stop {
    stopped: std::sync::Arc<std::sync::atomic::AtomicBool>,
    notify: std::sync::Arc<tokio::sync::Notify>,
}

impl Stop {
    fn new() -> Self {
        Self {
            stopped: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            notify: std::sync::Arc::new(tokio::sync::Notify::new()),
        }
    }

    /// Latch the stop. Waking waiters is a courtesy — the flag is the record,
    /// so a caller that was not waiting at the time still sees it later.
    fn trip(&self) {
        self.stopped
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn latch_ctrl_c() -> Self {
        let stop = Self::new();
        let handle = stop.clone();
        tokio::spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                handle.trip();
            }
        });
        stop
    }

    fn stopped(&self) -> bool {
        self.stopped.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Resolves once Ctrl-C has been seen — including before this was called.
    /// The `notified()` future is created before the flag is read, so a signal
    /// arriving between the two still wakes it.
    async fn wait(&self) {
        let notified = self.notify.notified();
        if self.stopped() {
            return;
        }
        notified.await;
    }
}

fn is_fatal_watch_error(error: &Error) -> bool {
    match error {
        Error::Config(message) => message.contains("no JWK on file"),
        Error::Auth(_) | Error::AgentLocked | Error::Api { status: 401, .. } => true,
        _ => false,
    }
}

fn watch_green(line: &str) -> String {
    use crossterm::style::Stylize;
    use std::io::IsTerminal;

    if std::io::stdout().is_terminal() {
        line.green().to_string()
    } else {
        line.to_string()
    }
}

fn watch_red(line: &str) -> String {
    use crossterm::style::Stylize;
    use std::io::IsTerminal;

    if std::io::stderr().is_terminal() {
        line.red().to_string()
    } else {
        line.to_string()
    }
}

/// Does a candidate belong to namespace `ns`? (Realm matters only for AM.)
fn same_ns(c: &script::sync::Candidate, ns: &Namespace) -> bool {
    c.kind == ns.kind && (c.kind != script::Kind::Am || c.realm.as_deref() == ns.realm.as_deref())
}

/// Narrow the synced candidates by an optional `sync` ref: `None`/`all` →
/// everything; a namespace → that namespace; a full-name/bare name → that one
/// script (errors if it isn't synced).
fn select_synced(
    cands: Vec<script::sync::Candidate>,
    reference: Option<String>,
) -> Result<Vec<script::sync::Candidate>> {
    let Some(s) = reference.filter(|s| s != "all") else {
        return Ok(cands);
    };
    if !s.contains('/')
        && let Some(ns) = Namespace::parse(&s)
    {
        return Ok(cands.into_iter().filter(|c| same_ns(c, &ns)).collect());
    }
    let (ns, name) = parse_one(&s)?;
    let found: Vec<_> = cands
        .into_iter()
        .filter(|c| same_ns(c, &ns) && c.name == name)
        .collect();
    if found.is_empty() {
        return Err(Error::Config(format!(
            "{s:?} isn't synced — `aic script pull {s}` first"
        )));
    }
    Ok(found)
}

/// Interactive yes/no (default no). `Some(answer)` if asked; `None` if there's
/// no terminal to prompt on (caller falls back to non-interactive behaviour).
fn confirm_overwrite(prompt: &str) -> Result<Option<bool>> {
    if !prompt_available() {
        return Ok(None);
    }
    confirm_destructive("script overwrite", prompt, "--force").map(Some)
}

async fn push_one(
    runtime: &impl PushSyncRuntime,
    tenant: &str,
    ns: &Namespace,
    name: &str,
    force: OperationAndSyntaxCheckForce,
    yes: bool,
) -> Result<()> {
    use script::sync::PushOutcome;
    let full = script::full_name(ns.kind, ns.realm.as_deref(), name);
    match prod_hint(
        runtime
            .push_authorized(
                script::sync::PushContext::new(tenant, ns.realm_arg(), ns.kind, name),
                force,
                yes,
            )
            .await,
    )? {
        PushOutcome::Pushed => println!("pushed {full}"),
        PushOutcome::NotConfirmed(reason) => {
            return Err(Error::Config(format!("{full}: {}", reason.message())));
        }
        PushOutcome::Refused { refusal, .. } => {
            report_refusal(&full, &refusal);
            return Err(Error::Config(format!("{full} was not pushed")));
        }
        PushOutcome::Unchanged => println!("{full}: no local changes to push"),
        PushOutcome::AlreadyInSync => {
            println!("{full}: remote already matched local; snapshot refreshed")
        }
        // Remote drifted since our last sync — offer to overwrite it.
        PushOutcome::Conflict(tw) => {
            match confirm_overwrite(&format!(
                "{full} changed on the tenant since you last synced — overwrite the remote?"
            ))? {
                Some(true) => {
                    // The conflict came back before the syntax check ran, so
                    // the forced retry is the first attempt that can be
                    // refused — and it was the one place the outcome was
                    // thrown away and a push reported regardless.
                    match prod_hint(
                        runtime
                            .push_forced(
                                script::sync::PushContext::new(
                                    tenant,
                                    ns.realm_arg(),
                                    ns.kind,
                                    name,
                                ),
                                force,
                                yes,
                            )
                            .await,
                    )? {
                        PushOutcome::Pushed => {
                            println!("pushed {full} (overwrote remote changes)");
                        }
                        PushOutcome::Refused { refusal, .. } => {
                            report_refusal(&full, &refusal);
                            return Err(Error::Config(format!("{full} was not pushed")));
                        }
                        PushOutcome::NotConfirmed(reason) => {
                            return Err(Error::Config(format!("{full}: {}", reason.message())));
                        }
                        other => println!("{full}: {}", push_outcome_note(&other)),
                    }
                }
                Some(false) => return declined_push(&full),
                None => {
                    // no TTY to prompt on
                    print_conflict(&full, &tw);
                    return Err(Error::Config(
                        "remote changed since last sync — resolve, or re-run with --force".into(),
                    ));
                }
            }
        }
    }
    Ok(())
}

fn declined_push(full: &str) -> Result<()> {
    Err(Error::Config(format!(
        "{full}: not pushed — remote overwrite declined"
    )))
}

/// Push every synced script with local changes. Under `--force`, consider every
/// tracked script because a clean local-vs-snapshot state says nothing about
/// whether a poisoned snapshot matches the tenant. Remote-drift conflicts,
/// refusals and per-script failures are reported rather than aborting the batch.
async fn push_all(
    runtime: &impl PushSyncRuntime,
    tenant: &str,
    force: OperationAndSyntaxCheckForce,
    yes: bool,
) -> Result<()> {
    use script::sync::PushOutcome;
    let changed =
        script::sync::push_batch_candidates(runtime.push_candidates(tenant)?, force.operation());
    if changed.is_empty() {
        println!("nothing changed to push");
        return Ok(());
    }
    let mut refused = 0u32;
    let mut conflicts = 0u32;
    let mut failed = 0u32;
    for (c, result) in runtime
        .push_batch_authorized(tenant, changed, force, yes)
        .await
    {
        let full = full_of(&c);
        // Same reason as `sync`: one script's transport failure is that
        // script's result, not the batch's.
        let outcome = match prod_hint(result) {
            Ok(o) => o,
            Err(e) if batch_fatal(&e) => return Err(e),
            Err(e) => {
                eprintln!("! {full}: {e}");
                failed += 1;
                continue;
            }
        };
        match &outcome {
            PushOutcome::Pushed => println!("pushed {full}"),
            PushOutcome::NotConfirmed(reason) => {
                eprintln!("! {full}: {}", reason.message());
                failed += 1;
            }
            PushOutcome::Unchanged | PushOutcome::AlreadyInSync => {}
            PushOutcome::Refused { refusal, .. } => {
                report_refusal(&full, refusal);
                refused += 1;
            }
            PushOutcome::Conflict(_) => {
                println!("{full}: CONFLICT — skipped (`diff {full}`, or `push {full} --force`)");
                conflicts += 1;
            }
        }
    }
    runtime.workspace_update_hint(tenant)?;
    push_all_failure(refused, conflicts, failed)
}

fn push_all_failure(refused: u32, conflicts: u32, failed: u32) -> Result<()> {
    if refused == 0 && conflicts == 0 && failed == 0 {
        return Ok(());
    }
    Err(Error::Config(format!(
        "batch left {conflicts} conflict(s), {refused} refused write(s), and {failed} failed operation(s) unpushed"
    )))
}

/// Refuse to operate when a pre-redesign per-realm workspace is present, so we
/// don't auto-init a fresh per-tenant tree over it and strand local edits.
fn guard_legacy_workspace(tenant: &str) -> Result<()> {
    if let Some(old) = crate::scripts::workspace::legacy_layout(tenant) {
        return Err(Error::Config(format!(
            "old per-realm workspace at {} — the layout is now per-tenant (am/<realm>/…). \
             Rescue any unpushed edits from the old <realm>/ dirs, delete them, then re-run \
             (`aic workspace init` + pull rebuilds the new tree).",
            crate::config::display_path(&old)
        )));
    }
    Ok(())
}

/// Print a "templates out of date" nudge if the workspace predates the bundled
/// template version (mirrors p1-sync's update prompt). Stderr, like every
/// advisory: stdout may be a `--json` document a consumer pipes to `jq`.
fn workspace_update_hint(tenant: &str) -> Result<()> {
    use crate::scripts::workspace;
    let applied = workspace::applied_version(tenant)?;
    if applied != 0 && applied < workspace::TEMPLATES_VERSION {
        eprintln!(
            "note: workspace templates v{applied} → v{} available — run `aic workspace update`",
            workspace::TEMPLATES_VERSION
        );
    }
    Ok(())
}

/// Compare on-disk managed type files to a fresh in-memory generation from the
/// live schema. Prints one summary line to stderr when any file is missing or differs;
/// stays silent when current unless `report_current` is set. Returns the schema
/// for the preview's sync-type check. Never writes or fails the caller: a
/// fetch or generate error warns once and returns, matching
/// [`generate_managed_types`]'s best-effort discipline.
///
/// Skips when no workspace has been initialised (`applied_version == 0`):
/// every expected file would be "missing", and the remedy would be
/// `workspace init`, not `update`.
async fn check_managed_types_stale(
    tenant: &str,
    report_current: bool,
) -> Option<serde_json::Value> {
    let Ok(applied) = crate::scripts::workspace::applied_version(tenant) else {
        return None;
    };
    if applied == 0 {
        return None;
    }
    let schema = match crate::aic::api::get(tenant, "/openidm/config/managed").await {
        Ok(schema) => schema,
        Err(error) => {
            eprintln!(
                "warning: could not fetch managed schema (stale-types check skipped): {error}"
            );
            return None;
        }
    };
    let files = match crate::scripts::managed_types::generate(&schema) {
        Ok(files) => files,
        Err(error) => {
            eprintln!(
                "warning: could not generate managed types (stale-types check skipped): {error}"
            );
            return None;
        }
    };
    let stale =
        crate::scripts::managed_types::stale_files(&ProjectConfig::workspace_tree(tenant), &files);
    if report_current {
        print_type_staleness("managed", &stale);
    } else if let Some(note) = managed_types_stale_note(stale.len()) {
        eprintln!("{note}");
    }
    Some(schema)
}

/// Same pure generation and byte comparison as managed types; no type writes.
async fn check_sync_types_stale(tenant: &str, schema: &serde_json::Value) {
    let sync_doc = match crate::aic::api::get(tenant, "/openidm/config/sync").await {
        Ok(doc) => doc,
        Err(error) => {
            eprintln!(
                "warning: could not fetch sync mappings (stale-types check skipped): {error}"
            );
            return;
        }
    };
    let files = match crate::scripts::sync_types::generate(&sync_doc, schema) {
        Ok(files) => files,
        Err(error) => {
            eprintln!(
                "warning: could not generate sync mapping types (stale-types check skipped): {error}"
            );
            return;
        }
    };
    let stale =
        crate::scripts::managed_types::stale_files(&ProjectConfig::workspace_tree(tenant), &files);
    print_type_staleness("sync-mapping", &stale);
}

fn print_type_staleness(kind: &str, stale: &[std::path::PathBuf]) {
    if stale.is_empty() {
        println!("{kind} type files: up to date");
    } else {
        println!("{kind} type files: {} stale", stale.len());
        for relative in stale {
            println!("  {}", relative.display());
        }
    }
}

/// One-line summary for [`check_managed_types_stale`]. `None` when current,
/// so the command stays silent the same way [`workspace_update_hint`] does.
fn managed_types_stale_note(stale: usize) -> Option<String> {
    match stale {
        0 => None,
        1 => Some(
            "note: 1 managed type file is stale — run `aic workspace update` to refresh"
                .to_string(),
        ),
        n => Some(format!(
            "note: {n} managed type files are stale — run `aic workspace update` to refresh"
        )),
    }
}

fn print_conflict(name: &str, tw: &crate::scripts::sync::ThreeWay) {
    println!("=== {name}: last-synced ===\n{}", tw.last_synced);
    println!("=== {name}: remote ===\n{}", tw.remote);
    println!("=== {name}: local ===\n{}", tw.local);
}

/// The closing line of `aic script sync`.
struct SyncSummary {
    stopped: bool,
    pushed: u32,
    pulled: u32,
    in_sync: u32,
    conflicts: usize,
    remote_missing: usize,
    forgotten: u32,
    refused: u32,
    failed: u32,
}

impl SyncSummary {
    fn line(&self) -> String {
        // Forgotten, refused and failed stay off the happy-path line when
        // zero: a zero there would invite reading its absence elsewhere as
        // "checked and fine".
        let counted = |label: &str, n: u32| {
            if n > 0 {
                format!(" · {label} {n}")
            } else {
                String::new()
            }
        };
        format!(
            "sync{}: pushed {} · pulled {} · in sync {} · conflicts {} · remote missing {}{}{}{}",
            if self.stopped {
                " (stopped, partial)"
            } else {
                ""
            },
            self.pushed,
            self.pulled,
            self.in_sync,
            self.conflicts,
            self.remote_missing,
            counted("forgotten", self.forgotten),
            counted("refused", self.refused),
            counted("failed", self.failed),
        )
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_sync_summary_names_forgotten_refused_and_failed_only_when_nonzero() {
        let quiet = super::SyncSummary {
            stopped: false,
            pushed: 1,
            pulled: 2,
            in_sync: 3,
            conflicts: 0,
            remote_missing: 1,
            forgotten: 0,
            refused: 0,
            failed: 0,
        };
        assert_eq!(
            quiet.line(),
            "sync: pushed 1 · pulled 2 · in sync 3 · conflicts 0 · remote missing 1"
        );
        let busy = super::SyncSummary {
            stopped: true,
            forgotten: 2,
            refused: 1,
            failed: 4,
            ..quiet
        };
        assert_eq!(
            busy.line(),
            "sync (stopped, partial): pushed 1 · pulled 2 · in sync 3 · conflicts 0 · remote missing 1 · forgotten 2 · refused 1 · failed 4"
        );
    }

    #[test]
    fn preview_version_note_covers_old_current_and_uninitialised_workspaces() {
        use crate::scripts::workspace::TEMPLATES_VERSION;
        assert_eq!(
            templates_preview_note(93),
            format!("templates: workspace v93 → bundled v{TEMPLATES_VERSION}")
        );
        assert!(templates_preview_note(TEMPLATES_VERSION).contains("up to date"));
        let uninitialised = templates_preview_note(0);
        assert!(uninitialised.contains("never initialised"));
        assert!(uninitialised.contains("aic workspace init"));
    }

    #[test]
    fn status_ref_is_exact_only_for_a_known_namespace_and_a_name() {
        let exact = |r: &str| exact_status_ref(r).map(|(ns, name)| (ns.kind, ns.realm, name));
        assert_eq!(
            exact("endpoint/foo"),
            Some((script::Kind::IdmEndpoint, None, "foo".into()))
        );
        assert_eq!(
            exact("alpha/Email OTP"),
            Some((script::Kind::Am, Some("alpha".into()), "Email OTP".into()))
        );
        assert_eq!(exact("endpoint/"), None);
        assert_eq!(exact("Email"), None);
        assert_eq!(exact("bogus/foo"), None);
        assert_eq!(
            exact("managed/custom_widget/onCreate"),
            Some((
                script::Kind::IdmManagedHook,
                None,
                "custom_widget.onCreate".into()
            ))
        );
    }

    /// A managed hook can be named by its workspace path
    /// (`idm/managed/<object>/<hook>.cjs`) as well as its dotted ref, on every
    /// verb that parses one; other kinds keep their slashes.
    #[test]
    fn managed_hook_refs_accept_the_workspace_path_form() {
        for arg in [
            "managed/custom_widget/onCreate",
            "managed/custom_widget.onCreate",
        ] {
            let (ns, name) = parse_one(arg).unwrap();
            assert_eq!(
                (ns.kind, name.as_str()),
                (script::Kind::IdmManagedHook, "custom_widget.onCreate"),
                "{arg}"
            );
            let jobs = parse_ref(Some(arg.into())).unwrap();
            assert!(
                matches!(&jobs[..], [Job { selector: script::sync::Selector::Name(n), .. }] if n == "custom_widget.onCreate"),
                "{arg}"
            );
        }
        // Discriminating: the rewrite is managed-only, and not applied to a
        // name that already has its dot or to an empty side.
        assert_eq!(parse_one("endpoint/a/b").unwrap().1, "a/b");
        assert_eq!(parse_one("sync/Map/x").unwrap().1, "Map/x");
        assert_eq!(parse_one("managed/a.b/c.d").unwrap().1, "a.b/c.d");
        assert_eq!(
            parse_one("managed/custom_widget/").unwrap().1,
            "custom_widget/"
        );
    }

    /// D-S2b: with `--against`, the file is the whole verdict. The
    /// discriminating cases are the two where the file and the workspace
    /// disagree — a CI checkout with no local copy (untracked, file matches)
    /// must pass, and an in-sync workspace must not rescue a stale artefact.
    /// Both verdicts come from real files through `AgainstRow::compare`, so a
    /// rule of "artefact matches **or** workspace matches" fails the second.
    #[test]
    fn status_gate_with_against_judges_the_file_only() {
        use script::sync::{ScriptState, StatusEntry, Untracked};
        let dir = std::env::temp_dir().join(format!("aic-against-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let fresh = dir.join("fresh.cjs");
        let stale = dir.join("stale.cjs");
        std::fs::write(&fresh, "new\n").unwrap();
        std::fs::write(&stale, "old\n").unwrap();
        let remote = Some(script::sync::sha256_hex(b"new\n"));
        let untracked = StatusRow::untracked(&Untracked {
            name: "x".into(),
            kind: script::Kind::IdmEndpoint,
            realm: None,
            local_sha256: None,
            remote_sha256: remote.clone(),
        });
        let in_sync = StatusRow::tracked(&StatusEntry {
            name: "x".into(),
            kind: script::Kind::IdmEndpoint,
            realm: None,
            state: ScriptState::InSync,
            local_sha256: remote.clone(),
            remote_sha256: remote,
            modified: None,
        });
        assert!(
            !untracked.matches_tenant,
            "the precondition: no workspace copy"
        );
        assert!(
            in_sync.matches_tenant,
            "the precondition: workspace in sync"
        );
        let untracked = [untracked];
        let in_sync = [in_sync];
        let against =
            |path: &std::path::Path, rows: &[StatusRow]| AgainstRow::compare(path, rows).unwrap();
        assert!(status_ok(&untracked, Some(&against(&fresh, &untracked))));
        assert!(!status_ok(&in_sync, Some(&against(&stale, &in_sync))));
        assert!(status_ok(&in_sync, Some(&against(&fresh, &in_sync))));
        assert!(
            !status_ok(&untracked, None),
            "without --against the row still counts"
        );
        assert!(!status_ok(&[], None), "nothing selected is not a pass");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_rows_the_tenant_changed_are_attributed() {
        use script::sync::ScriptState as S;
        for state in [S::RemotelyModified, S::BothModified, S::Converged] {
            assert!(attributable(&state), "{state:?}");
        }
        for state in [
            S::InSync,
            S::LocallyModified,
            S::LocalMissing,
            S::SnapshotMissing,
            S::RemoteMissing,
            S::RemoteMissingLocallyModified,
        ] {
            assert!(!attributable(&state), "{state:?}");
        }
    }

    #[test]
    fn status_gate_passes_converged_and_matching_untracked_only() {
        use script::sync::{ScriptState, StatusEntry, Untracked};
        let entry = |state| StatusEntry {
            name: "x".into(),
            kind: script::Kind::IdmEndpoint,
            realm: None,
            state,
            local_sha256: None,
            remote_sha256: None,
            modified: None,
        };
        assert!(StatusRow::tracked(&entry(ScriptState::InSync)).matches_tenant);
        assert!(StatusRow::tracked(&entry(ScriptState::Converged)).matches_tenant);
        for failing in [
            ScriptState::LocallyModified,
            ScriptState::RemotelyModified,
            ScriptState::BothModified,
            ScriptState::LocalMissing,
            ScriptState::SnapshotMissing,
            ScriptState::RemoteMissing,
        ] {
            assert!(!StatusRow::tracked(&entry(failing)).matches_tenant);
        }
        let untracked = |remote: Option<&str>, local: Option<&str>| {
            StatusRow::untracked(&Untracked {
                name: "x".into(),
                kind: script::Kind::IdmEndpoint,
                realm: None,
                remote_sha256: remote.map(str::to_string),
                local_sha256: local.map(str::to_string),
            })
            .matches_tenant
        };
        assert!(untracked(Some("a"), Some("a")));
        assert!(!untracked(Some("a"), Some("b")));
        assert!(!untracked(Some("a"), None));
        assert!(!untracked(None, None));
    }

    use super::*;
    use clap::Parser;

    #[test]
    fn recreate_unavailable_reason_matches_kind_and_local_file_state() {
        let workspace = std::env::temp_dir().join("aic-recreate-reason-workspace");
        let candidate = |kind, name: &str, local| script::sync::Candidate {
            kind,
            realm: None,
            name: name.into(),
            local,
            is_default: false,
            context: None,
            evaluator_version: None,
        };

        let available = candidate(
            script::Kind::IdmEndpoint,
            "java-probe",
            script::sync::LocalState::Clean,
        );
        assert_eq!(recreate_unavailable_reason(&workspace, &available), None);

        let embedded = candidate(
            script::Kind::IdmManagedHook,
            "user.onCreate",
            script::sync::LocalState::Clean,
        );
        assert_eq!(
            recreate_unavailable_reason(&workspace, &embedded),
            Some(
                "managed/user.onCreate is a hook slot inside /openidm/config/managed, not a \
                 standalone script — edit it with `aic script push` (the slot must already \
                 exist), or add/remove the slot in the Managed tab"
                    .to_string()
            )
        );

        let missing = candidate(
            script::Kind::IdmEndpoint,
            "java-probe",
            script::sync::LocalState::Missing,
        );
        assert_eq!(
            recreate_unavailable_reason(&workspace, &missing),
            Some(format!(
                "local file {} is missing",
                workspace.join("idm/endpoint/java-probe.cjs").display()
            ))
        );
    }

    /// The discriminating case is the one that caused the bug: a **404** must
    /// not be fatal. A stale snapshot entry pointing at a script someone
    /// deleted on the tenant 404s on fetch, and that used to abandon every
    /// script queued behind it mid-batch, after writing the ones before it.
    ///
    /// The 401 case is what stops the fix over-correcting into "continue
    /// through anything": with no authority the remaining scripts cannot
    /// succeed, so N more requests is pointless work. An implementation that
    /// answered the same way for both — in either direction — fails here.
    #[test]
    fn only_caller_level_failures_abandon_a_batch() {
        let per_script = [
            Error::Api {
                status: 404,
                body: "{}".into(),
            },
            Error::Api {
                status: 500,
                body: "{}".into(),
            },
            Error::Config("snapshot missing — pull again".into()),
        ];
        for e in &per_script {
            assert!(
                !batch_fatal(e),
                "{e} is one script's problem; the batch must report it and carry on"
            );
        }

        let caller_level = [
            Error::Api {
                status: 401,
                body: "{}".into(),
            },
            Error::Api {
                status: 429,
                body: "{}".into(),
            },
            Error::AuthRequired,
            Error::ProdConfirmRequired,
        ];
        for e in &caller_level {
            assert!(
                batch_fatal(e),
                "{e} will not change per script; continuing is wasted requests"
            );
        }
    }

    #[test]
    fn history_window_is_capped_at_the_servers_one_day_limit() {
        // The boundary itself, from both sides: 1440 is accepted because the
        // server accepts exactly one day, and 1441 is refused *locally* so the
        // operator is told the window moved rather than being handed the log
        // API's own "13.89 days worth of data requested" phrasing.
        assert!(validate_minutes(1).is_ok());
        assert!(validate_minutes(60).is_ok());
        assert!(validate_minutes(MAX_HISTORY_MINUTES).is_ok());

        let err = validate_minutes(MAX_HISTORY_MINUTES + 1)
            .unwrap_err()
            .to_string();
        assert!(err.contains("1440"), "{err}");
        // The retention-vs-window distinction is the actionable part of the
        // message: the events are still there, the query just cannot span to them.
        assert!(err.contains("30 days"), "{err}");
        // Zero is not "no limit".
        assert!(validate_minutes(0).is_err());
    }

    /// The bug this replaced: a fresh `tokio::signal::ctrl_c()` per `select!`
    /// only sees signals delivered while that future is polled, so an interrupt
    /// arriving in a gap was dropped and the watcher ran on.
    #[tokio::test]
    async fn a_stop_that_arrives_with_nobody_waiting_is_still_seen() {
        let stop = Stop::new();
        stop.trip();
        assert!(stop.stopped());
        tokio::time::timeout(std::time::Duration::from_secs(5), stop.wait())
            .await
            .expect("a stop latched before the wait must resolve at once");
    }

    #[tokio::test]
    async fn a_waiter_wakes_on_a_later_stop() {
        let stop = Stop::new();
        let waiting = stop.clone();
        let waiter = tokio::spawn(async move { waiting.wait().await });
        tokio::task::yield_now().await;
        stop.trip();
        tokio::time::timeout(std::time::Duration::from_secs(5), waiter)
            .await
            .expect("a waiter must wake when the stop is tripped")
            .expect("waiter task");
    }

    /// The advice has to be a verb that works, on a ref that resolves. `push`
    /// needs a snapshot, so on a name that was never synced it fails with `not
    /// synced yet`; and a **bare** name takes its namespace from the current
    /// directory, so `pull myEndpoint` is `ambiguous "myEndpoint"` anywhere but
    /// a workspace subdir. Both left the caller exactly where they started.
    #[test]
    fn a_taken_name_points_at_a_verb_and_a_ref_that_work() {
        let idm =
            script::sync::name_taken_message(script::Kind::IdmEndpoint, "alpha", "myEndpoint");
        assert!(idm.contains("aic script pull endpoint/myEndpoint"), "{idm}");
        assert!(!idm.contains("push"), "{idm}");
        // AM is realm-scoped, so the ref that resolves carries the realm.
        let am = script::sync::name_taken_message(script::Kind::Am, "bravo", "MyScript");
        assert!(am.contains("aic script pull bravo/MyScript"), "{am}");
    }

    #[test]
    fn fatal_watch_errors_stop_the_loop() {
        assert!(is_fatal_watch_error(&Error::Config(
            "no JWK on file for tenant sandbox".into()
        )));
        assert!(is_fatal_watch_error(&Error::Auth("session expired".into())));
        assert!(is_fatal_watch_error(&Error::Api {
            status: 401,
            body: "unauthorized".into(),
        }));
    }

    #[test]
    fn nonfatal_watch_errors_keep_the_loop_running() {
        assert!(!is_fatal_watch_error(&Error::Config(
            "script transform failed".into()
        )));
        assert!(!is_fatal_watch_error(&Error::Api {
            status: 409,
            body: "conflict".into(),
        }));
        assert!(!is_fatal_watch_error(&Error::ProdConfirmRequired));
    }

    /// The gate is opt-out, so every write verb must default to checking —
    /// and must actually carry the flag, which the synopsis in `docs/CLI.md`
    /// once disagreed with. Driving `gate_for` through a real parse is what
    /// makes this discriminating: an inverted mapping fails, a missing
    /// `--force=syntax-check` on any of these verbs fails to parse, and a clap
    /// default that skips the check fails.
    #[test]
    fn every_write_verb_checks_by_default_and_opts_out_only_when_asked() {
        fn gate(verb: &[&str], opt_out: bool) -> script::sync::SyntaxGate {
            let mut argv = vec!["aic", "script"];
            argv.extend_from_slice(verb);
            if opt_out {
                argv.push("--force=syntax-check");
            }
            let parsed = crate::cli::Cli::try_parse_from(&argv)
                .unwrap_or_else(|e| panic!("{argv:?} did not parse: {e}"));
            let Some(crate::cli::Command::Script { command }) = parsed.command else {
                panic!("expected a script command");
            };
            // Reading the parsed flag, not restating the rule: `gate_for` is
            // the function under test.
            let flag = match command {
                ScriptCommand::Create { force, .. } => force.syntax_check(),
                ScriptCommand::Copy { force, .. } => force.syntax_check(),
                ScriptCommand::Push { force, .. } => force.syntax_check(),
                ScriptCommand::Sync { force, .. } => force.syntax_check(),
                ScriptCommand::Watch { force, .. } => force.syntax_check(),
                other => panic!("not a write verb: {other:?}"),
            };
            gate_for(flag)
        }

        for verb in [
            vec!["create", "alpha/Foo", "--context", "decision-node"],
            vec!["copy", "alpha/Foo", "bravo/Foo"],
            vec!["push", "alpha/Foo"],
            vec!["sync"],
            vec!["watch"],
        ] {
            assert_eq!(
                gate(&verb, false),
                script::sync::SyntaxGate::Check,
                "{verb:?} must syntax-check by default"
            );
            assert_eq!(
                gate(&verb, true),
                script::sync::SyntaxGate::Skip,
                "{verb:?} --force=syntax-check must skip the check"
            );
        }
    }

    #[test]
    fn script_commands_accept_only_their_scoped_force_guards() {
        let parse = |args: &[&str]| {
            crate::cli::Cli::try_parse_from(
                ["aic", "script"].into_iter().chain(args.iter().copied()),
            )
        };

        for verb in [
            vec!["create", "alpha/Foo", "--context", "decision-node"],
            vec!["copy", "alpha/Foo", "bravo/Foo"],
            vec!["watch"],
        ] {
            let mut syntax = verb.clone();
            syntax.push("--force=syntax-check");
            assert!(parse(&syntax).is_ok(), "{syntax:?}");
            let mut bare = verb.clone();
            bare.push("--force");
            assert!(parse(&bare).is_err(), "{bare:?}");
            let mut backup = verb;
            backup.push("--force=backup");
            assert!(parse(&backup).is_err(), "{backup:?}");
        }

        for verb in [vec!["push", "alpha/Foo"], vec!["sync"]] {
            for flags in [
                vec!["--force"],
                vec!["--force=syntax-check"],
                vec!["--force", "--force=syntax-check"],
            ] {
                let args: Vec<_> = verb.iter().chain(&flags).copied().collect();
                assert!(parse(&args).is_ok(), "{args:?}");
            }
            let mut backup = verb;
            backup.push("--force=backup");
            assert!(parse(&backup).is_err(), "{backup:?}");
        }

        for flags in [
            vec!["--force"],
            vec!["--force=backup"],
            vec!["--force", "--force=backup"],
        ] {
            let args: Vec<_> = ["pull", "alpha/Foo"]
                .iter()
                .chain(&flags)
                .copied()
                .collect();
            assert!(parse(&args).is_ok(), "{args:?}");
        }
        assert!(parse(&["pull", "alpha/Foo", "--force=syntax-check"]).is_err());
        assert!(parse(&["delete", "alpha/Foo", "--force=backup"]).is_err());
        for args in [
            vec!["create", "alpha/Foo", "--no-syntax-check"],
            vec!["copy", "alpha/Foo", "bravo/Foo", "--no-syntax-check"],
            vec!["push", "alpha/Foo", "--no-syntax-check"],
            vec!["sync", "--no-syntax-check"],
            vec!["watch", "--no-syntax-check"],
        ] {
            assert!(parse(&args).is_err(), "obsolete spelling parsed: {args:?}");
        }
    }

    #[test]
    fn sync_resolution_and_operation_force_require_each_other() {
        fn parsed(args: &[&str]) -> (Option<Resolution>, OperationAndSyntaxCheckForce) {
            let cli = crate::cli::Cli::try_parse_from(
                ["aic", "script", "sync"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
            .unwrap();
            let Some(crate::cli::Command::Script {
                command: ScriptCommand::Sync { resolve, force, .. },
            }) = cli.command
            else {
                panic!("expected script sync")
            };
            (resolve, force)
        }

        for args in [
            vec!["--resolve", "local"],
            vec!["--resolve", "remote"],
            vec!["--force"],
        ] {
            let (resolve, force) = parsed(&args);
            assert!(
                validate_resolution_force(resolve, force, false).is_err(),
                "{args:?}"
            );
        }
        // The refusal names the flags that would proceed, not just the rule.
        let (resolve, force) = parsed(&["--resolve", "remote", "--remove-local"]);
        let message = validate_resolution_force(resolve, force, true)
            .unwrap_err()
            .to_string();
        assert!(
            message.contains("--resolve remote --force --remove-local"),
            "{message}"
        );
        let (resolve, force) = parsed(&["--force"]);
        let message = validate_resolution_force(resolve, force, false)
            .unwrap_err()
            .to_string();
        assert!(message.contains("--resolve remote --force"), "{message}");
        // --resolve local with --remove-local is rejected first, so its refusal
        // cannot suggest a command that the next run rejects.
        let (resolve, force) = parsed(&["--resolve", "local", "--remove-local"]);
        let message = validate_resolution_force(resolve, force, true)
            .unwrap_err()
            .to_string();
        assert!(message.contains("--resolve local never does"), "{message}");
        assert!(!message.contains("--resolve local --force --remove-local"));
        assert!(!remote_missing_hint("a/b", false).contains("--force --remove-local`"));
        for args in [
            vec![],
            vec!["--force=syntax-check"],
            vec!["--resolve", "local", "--force"],
            vec!["--resolve", "remote", "--force"],
            vec!["--resolve", "local", "--force", "--force=syntax-check"],
        ] {
            let (resolve, force) = parsed(&args);
            assert!(
                validate_resolution_force(resolve, force, false).is_ok(),
                "{args:?}"
            );
        }
    }

    /// Runs each command the hint suggests under `sh` with `aic` replaced by
    /// a function that prints its arguments, and returns one line per `aic`
    /// invocation. A substring match could not tell one argument from two, or
    /// one command from two.
    fn invocations(hint: &str) -> Vec<Vec<String>> {
        let commands: Vec<&str> = hint.split('`').skip(1).step_by(2).collect();
        assert_eq!(commands.len(), 2, "{hint}");
        commands
            .iter()
            .map(|command| {
                let script = format!("aic() {{ printf '<%s>' \"$@\"; printf '\\n'; }}; {command}");
                let out = std::process::Command::new("sh")
                    .arg("-c")
                    .arg(script)
                    .output()
                    .unwrap();
                String::from_utf8(out.stdout).unwrap()
            })
            .flat_map(|text| {
                text.lines()
                    .map(|line| {
                        line.split('>')
                            .filter(|piece| !piece.is_empty())
                            .map(|piece| piece.trim_start_matches('<').to_string())
                            .collect::<Vec<_>>()
                    })
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    #[test]
    fn the_remote_missing_hint_runs_as_printed_for_awkward_names() {
        for name in [
            "alpha/Example Script",
            "alpha/Example; aic script sync all --resolve remote --force #",
            "alpha/it's $(touch x) \"q\"",
            "managed/thing.onCreate",
        ] {
            let calls = invocations(&remote_missing_hint(name, true));
            // One `aic` per suggested command: nothing ran a second command.
            assert_eq!(calls.len(), 2, "{name}: {calls:?}");
            for call in &calls {
                assert_eq!(&call[..3], ["script", "sync", name], "{name}: {call:?}");
            }
            assert_eq!(
                calls[0][3..],
                ["--resolve", "remote", "--force", "--remove-local"]
            );
            assert_eq!(calls[1][3..], ["--resolve", "local", "--force"]);
        }
    }

    #[test]
    fn lifecycle_commands_parse_and_copy_validation_is_strict() {
        let create = crate::cli::Cli::try_parse_from([
            "aic",
            "script",
            "create",
            "alpha/Foo",
            "--context",
            "decision-node",
        ])
        .unwrap();
        assert!(matches!(
            create.command,
            Some(crate::cli::Command::Script {
                command: ScriptCommand::Create { .. }
            })
        ));
        let copy =
            crate::cli::Cli::try_parse_from(["aic", "script", "copy", "alpha/Foo", "bravo/Foo"])
                .unwrap();
        assert!(matches!(
            copy.command,
            Some(crate::cli::Command::Script {
                command: ScriptCommand::Copy { .. }
            })
        ));
        assert!(
            crate::cli::Cli::try_parse_from([
                "aic",
                "script",
                "copy",
                "alpha/Foo",
                "bravo/Foo",
                "--to-tenant",
                "uat",
            ])
            .is_err()
        );
        let delete =
            crate::cli::Cli::try_parse_from(["aic", "script", "delete", "alpha/Foo", "--force"])
                .unwrap();
        assert!(matches!(
            delete.command,
            Some(crate::cli::Command::Script {
                command: ScriptCommand::Delete { force, .. }
            }) if force.operation()
        ));
        assert!(crate::cli::Cli::try_parse_from(["aic", "script", "delete", "alpha/Foo"]).is_ok());

        let alpha = Namespace::parse("alpha").unwrap();
        let bravo = Namespace::parse("bravo").unwrap();
        let endpoint = Namespace::parse("endpoint").unwrap();
        assert!(validate_copy(&alpha, "Foo", &bravo, "Foo").is_ok());
        assert!(validate_copy(&alpha, "Foo", &endpoint, "Foo").is_err());
        assert!(validate_copy(&alpha, "Foo", &alpha, "Foo").is_err());
        assert!(require_standalone(script::Kind::IdmManagedHook, "user.onCreate").is_err());
        assert!(require_standalone(script::Kind::IdmSyncMapping, "map.onUpdate").is_err());
    }

    fn amref(name: &str, context: Option<&str>, is_default: bool) -> script::RemoteRef {
        script::RemoteRef {
            kind: script::Kind::Am,
            id: format!("id-{name}"),
            name: name.into(),
            context: context.map(|c| c.to_string()),
            is_default,
            evaluator_version: Some("2.0".into()),
        }
    }

    #[test]
    fn list_filters_are_off_unless_asked_for() {
        let none = ListFilter {
            context: None,
            default: false,
            no_default: false,
        };
        assert!(!none.active());
        // An unfiltered listing must keep the rows a filtered one would drop —
        // both an IDM script (no context to judge) and a product default.
        assert!(none.keeps(&amref("Shipped", Some("OIDC_CLAIMS"), true)));
        assert!(none.keeps(&script::RemoteRef {
            kind: script::Kind::IdmEndpoint,
            ..amref("hello", None, false)
        }));
    }

    #[test]
    fn default_and_no_default_are_opposites_over_the_same_rows() {
        let rows = [
            amref("Shipped", Some("OIDC_CLAIMS"), true),
            amref("Mine", Some("OIDC_CLAIMS"), false),
        ];
        let only = ListFilter {
            context: None,
            default: true,
            no_default: false,
        };
        let without = ListFilter {
            context: None,
            default: false,
            no_default: true,
        };
        for r in &rows {
            // Every row lands in exactly one of the two listings; a row kept by
            // both, or by neither, would mean the pair no longer partitions.
            assert_ne!(only.keeps(r), without.keeps(r), "{}", r.name);
        }
        assert!(only.keeps(&rows[0]));
        assert!(without.keeps(&rows[1]));
    }

    #[test]
    fn default_and_no_default_cannot_be_combined() {
        use clap::Parser;
        assert!(
            crate::cli::Cli::try_parse_from(["aic", "script", "list", "--default", "--no-default"])
                .is_err()
        );
    }

    #[test]
    fn context_and_default_filters_compose() {
        // Each filter alone keeps this row, so a conjunction bug would be
        // invisible without a row that satisfies one and fails the other.
        let shipped_claims = amref("Shipped", Some("OIDC_CLAIMS"), true);
        let mine_claims = amref("Mine", Some("OIDC_CLAIMS"), false);
        let f = ListFilter {
            context: Some("oidc-claims"),
            default: false,
            no_default: true,
        };
        assert!(f.keeps(&mine_claims));
        assert!(!f.keeps(&shipped_claims));
    }

    #[test]
    fn empty_result_names_the_contexts_the_tenant_has() {
        let ns = Namespace::parse("alpha").unwrap();
        let listing = vec![
            (amref("A", Some("OIDC_CLAIMS"), false), ns.clone()),
            (
                amref("B", Some("OAUTH2_VALIDATE_SCOPE_NEXT_GEN"), false),
                ns,
            ),
        ];
        let f = ListFilter {
            context: Some("validate-scoped"),
            default: false,
            no_default: false,
        };
        let hint = no_match_hint(&f, &listing);
        assert!(hint.contains("validate-scoped"), "{hint}");
        assert!(hint.contains("OAUTH2_VALIDATE_SCOPE_NEXT_GEN"), "{hint}");
        assert!(hint.contains("OIDC_CLAIMS"), "{hint}");
    }

    #[test]
    fn empty_result_says_so_plainly_when_no_row_has_a_context() {
        // Regression: this printed "contexts on this tenant: " with nothing
        // after the colon, which reads as a tenant holding no scripts.
        let ns = Namespace::parse("endpoint").unwrap();
        let listing = vec![(
            script::RemoteRef {
                kind: script::Kind::IdmEndpoint,
                ..amref("hello", None, false)
            },
            ns,
        )];
        let f = ListFilter {
            context: Some("oauth2"),
            default: false,
            no_default: false,
        };
        let hint = no_match_hint(&f, &listing);
        assert!(hint.contains("only AM scripts have a context"), "{hint}");
        assert!(!hint.ends_with(": "), "{hint}");
    }

    #[test]
    fn script_write_rule_matches_static_content_theme_rule() {
        for theme in TenantTheme::all() {
            assert_eq!(scripts_are_writable(*theme), theme.allows_static_content());
        }
    }

    #[test]
    fn managed_types_stale_note_is_silent_when_current() {
        assert_eq!(managed_types_stale_note(0), None);
    }

    #[test]
    fn managed_types_stale_note_names_the_count() {
        assert_eq!(
            managed_types_stale_note(1).as_deref(),
            Some("note: 1 managed type file is stale — run `aic workspace update` to refresh")
        );
        assert_eq!(
            managed_types_stale_note(3).as_deref(),
            Some("note: 3 managed type files are stale — run `aic workspace update` to refresh")
        );
    }

    #[test]
    fn an_unconfirmed_push_note_never_reads_as_success() {
        let note = push_outcome_note(&script::sync::PushOutcome::NotConfirmed(
            script::sync::ConfirmationFailure::Mismatch,
        ));
        assert!(note.contains("snapshot unchanged"));
        assert!(note.contains("tenant state uncertain"));
        assert!(!note.starts_with("pushed"));
    }

    #[test]
    fn forced_batch_includes_clean_tracked_entries() {
        let candidate = script::sync::Candidate {
            kind: script::Kind::IdmEndpoint,
            realm: None,
            name: "poisoned-snapshot".into(),
            local: script::sync::LocalState::Clean,
            is_default: false,
            context: None,
            evaluator_version: None,
        };

        assert!(script::sync::push_batch_candidates(vec![candidate.clone()], false).is_empty());
        assert_eq!(
            script::sync::push_batch_candidates(vec![candidate], true).len(),
            1
        );
    }

    #[test]
    fn batch_conflicts_and_unconfirmed_sync_operations_exit_nonzero() {
        assert!(push_all_failure(0, 1, 0).is_err());
        assert!(sync_failure(0, 0, 1, 0).is_err());
        assert!(sync_failure(0, 0, 0, 1).is_err());
        assert!(
            sync_failure(0, 1, 0, 0).is_err(),
            "NotConfirmed is counted in the failed-operation total"
        );
        assert!(push_all_failure(0, 0, 0).is_ok());
        assert!(sync_failure(0, 0, 0, 0).is_ok());
    }

    #[test]
    fn declining_the_single_push_overwrite_is_a_failure() {
        let error = declined_push("alpha/example").unwrap_err();
        assert!(error.to_string().contains("overwrite declined"));
    }
}
