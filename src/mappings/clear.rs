//! Queue clear planning, authorization and sweep accounting. The HTTP adapter
//! is in `api`; the CLI owns the confirmation prompt and report rendering.

use std::collections::HashSet;
use std::time::Duration;

use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::{Instant, timeout};

use crate::config::Tenant;
use crate::{Error, Result};

const SAMPLE_SIZE: usize = 10;
pub(super) const MAX_PAGE_SIZE: usize = 1000;
const CALL_BUDGET: Duration = Duration::from_secs(20);

pub(super) const RACE_WARNING: &str = "A node can claim an item between the check and the delete. The tenant provides no conditional queue delete. Deleted items cannot be restored.";

#[derive(Serialize)]
pub(super) struct PlanEntry {
    pub mapping: String,
    pub pending: u64,
    pub sample: Vec<String>,
}

pub(super) fn validate_mappings(requested: &[String], existing: &[String]) -> Result<Vec<String>> {
    if requested.is_empty() {
        return Err(Error::Config("queue clear requires --mapping".into()));
    }
    let mut validated = Vec::new();
    for name in requested {
        if !existing.contains(name) {
            return Err(Error::Config(format!("unknown sync mapping {name:?}")));
        }
        if !validated.contains(name) {
            validated.push(name.clone());
        }
    }
    Ok(validated)
}

pub(super) async fn plan_with(
    mappings: &[String],
    count: impl AsyncFn(&str) -> Result<u64>,
    read: impl AsyncFn(&str, usize) -> Result<Vec<String>>,
) -> Result<Vec<PlanEntry>> {
    let mut plan = Vec::new();
    for mapping in mappings {
        plan.push(PlanEntry {
            mapping: mapping.clone(),
            pending: count(mapping).await?,
            sample: read(mapping, SAMPLE_SIZE).await?,
        });
    }
    Ok(plan)
}

/// Proof of production clearance and destructive consent. A preview cannot
/// reach the eval wrapper, which requires this type.
pub(super) struct ClearPermit<'a>(crate::cli::WriteOk<'a>);

impl ClearPermit<'_> {
    pub fn tenant(&self) -> &str {
        self.0.tenant
    }

    pub fn confirmed_prod(&self) -> bool {
        self.0.confirmed_prod
    }
}

pub(super) enum Decision<'a> {
    Preview,
    Cancelled,
    Apply(ClearPermit<'a>),
}

pub(super) fn authorize(
    tenant: &Tenant,
    dry_run: bool,
    yes: bool,
    consent: impl FnOnce() -> Result<bool>,
) -> Result<Decision<'_>> {
    if dry_run {
        return Ok(Decision::Preview);
    }
    let production = crate::cli::prod_write_ok(tenant.theme, &tenant.name, yes)?;
    if !consent()? {
        return Ok(Decision::Cancelled);
    }
    Ok(Decision::Apply(ClearPermit(production)))
}

pub(super) struct Limits {
    pub batch: usize,
    pub workers: usize,
    pub time_budget: Option<Duration>,
}

#[derive(Default, Serialize)]
pub(super) struct Report {
    pub mappings: Vec<MappingReport>,
    pub abort: Option<String>,
}

impl Report {
    pub fn failed(&self) -> bool {
        self.abort.is_some()
            || self
                .mappings
                .iter()
                .any(|mapping| !mapping.failed.is_empty() || mapping.count_after_error.is_some())
    }
}

#[derive(Default, Serialize)]
pub(super) struct MappingReport {
    pub mapping: String,
    pub count_before: Option<u64>,
    pub count_after: Option<u64>,
    pub count_after_error: Option<String>,
    pub deleted: usize,
    pub already_gone: usize,
    pub skipped: Vec<String>,
    pub failed: Vec<ItemFailure>,
    pub not_reached: Vec<String>,
    pub unconfirmed: Vec<String>,
}

#[derive(Serialize)]
pub(super) struct ItemFailure {
    pub id: String,
    pub error: String,
}

#[derive(Deserialize)]
struct ItemResult {
    id: String,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome {
    Deleted,
    AlreadyGone,
    Skipped,
    Failed { error: String },
    NotReached,
}

/// An incomplete or mismatched eval response cannot prove what was deleted.
fn decode_batch(response: Value, ids: &[String]) -> Result<Vec<ItemResult>> {
    let rows: Vec<ItemResult> = serde_json::from_value(response)?;
    if !rows.iter().map(|row| &row.id).eq(ids) {
        return Err(Error::Config(
            "eval response IDs differ from the sent batch".into(),
        ));
    }
    Ok(rows)
}

/// Refresh every count after consent, sweep each mapping, then read back all
/// counts even after an abort. Await every in-flight worker before reporting.
pub(super) async fn apply_with(
    plan: &[PlanEntry],
    limits: Limits,
    count: impl AsyncFn(&str) -> Result<u64>,
    read: impl AsyncFn(&str, usize) -> Result<Vec<String>>,
    eval: impl AsyncFn(&str, &[String], Duration) -> Result<Value>,
) -> Report {
    let deadline = limits.time_budget.map(|budget| Instant::now() + budget);
    let mut report = Report {
        mappings: plan
            .iter()
            .map(|entry| MappingReport {
                mapping: entry.mapping.clone(),
                ..MappingReport::default()
            })
            .collect(),
        abort: None,
    };
    for item in &mut report.mappings {
        match before_deadline(deadline, count(&item.mapping)).await {
            Ok(total) => item.count_before = Some(total),
            Err(error) => {
                report.abort = Some(format!("{}: fresh count failed: {error}", item.mapping));
                break;
            }
        }
    }
    if report.abort.is_none() {
        for item in &mut report.mappings {
            if let Err(error) = sweep(item, &limits, deadline, &read, &eval).await {
                report.abort = Some(format!("{}: {error}", item.mapping));
                break;
            }
        }
    }
    for item in &mut report.mappings {
        match count(&item.mapping).await {
            Ok(total) => item.count_after = Some(total),
            Err(error) => item.count_after_error = Some(error.to_string()),
        }
    }
    report
}

async fn before_deadline<T>(
    deadline: Option<Instant>,
    work: impl Future<Output = Result<T>>,
) -> Result<T> {
    match deadline {
        Some(deadline) => timeout(deadline.saturating_duration_since(Instant::now()), work)
            .await
            .map_err(|_| Error::Config("run time budget reached".into()))?,
        None => work.await,
    }
}

async fn sweep(
    report: &mut MappingReport,
    limits: &Limits,
    deadline: Option<Instant>,
    read: &impl AsyncFn(&str, usize) -> Result<Vec<String>>,
    eval: &impl AsyncFn(&str, &[String], Duration) -> Result<Value>,
) -> std::result::Result<(), String> {
    let mut blocked = HashSet::new();
    let page_size = (limits.batch * limits.workers).min(MAX_PAGE_SIZE);
    loop {
        let ids = before_deadline(deadline, read(&report.mapping, page_size))
            .await
            .map_err(|error| format!("queue read failed: {error}"))?;
        if ids.is_empty() {
            return Ok(());
        }

        // Stay on page one as successful deletes change every later offset.
        // Remember persistent failures and skips so they never spin the sweep.
        let mut unique = HashSet::new();
        let ids: Vec<_> = ids
            .into_iter()
            .filter(|id| !blocked.contains(id) && unique.insert(id.clone()))
            .collect();
        if ids.is_empty() {
            return Err("first page contains only previously failed or skipped IDs".into());
        }

        let budget = deadline.map_or(CALL_BUDGET, |deadline| {
            deadline
                .saturating_duration_since(Instant::now())
                .min(CALL_BUDGET)
        });
        if budget < Duration::from_millis(1) {
            report.not_reached.extend(ids);
            return Err("run time budget reached".into());
        }

        let mapping = report.mapping.as_str();
        // Divide the bounded page across workers even if it cannot fill
        // every worker's requested batch size.
        let batches = ids.chunks(ids.len().div_ceil(limits.workers).min(limits.batch));
        let results = join_all(batches.clone().map(|batch| eval(mapping, batch, budget))).await;
        let mut abort = None;
        for (batch, result) in batches.zip(results) {
            match result.and_then(|body| decode_batch(body, batch)) {
                Ok(rows) => {
                    if rows
                        .iter()
                        .all(|row| matches!(row.outcome, Outcome::Failed { .. }))
                    {
                        abort.get_or_insert_with(|| "every ID in an eval batch failed".into());
                    }
                    for row in rows {
                        match row.outcome {
                            Outcome::Deleted => report.deleted += 1,
                            Outcome::AlreadyGone => report.already_gone += 1,
                            Outcome::Skipped => {
                                blocked.insert(row.id.clone());
                                report.skipped.push(row.id);
                            }
                            Outcome::Failed { error } => {
                                blocked.insert(row.id.clone());
                                report.failed.push(ItemFailure { id: row.id, error });
                            }
                            Outcome::NotReached => {
                                abort.get_or_insert_with(|| "eval deadline reached".into());
                                report.not_reached.push(row.id);
                            }
                        }
                    }
                }
                Err(error) => {
                    report.unconfirmed.extend_from_slice(batch);
                    abort.get_or_insert_with(|| format!("eval batch outcome unconfirmed: {error}"));
                }
            }
        }
        if let Some(reason) = abort {
            return Err(reason);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::VecDeque;

    use serde_json::json;

    use super::*;

    struct Fake {
        head: RefCell<VecDeque<Vec<String>>>,
        batches: RefCell<Vec<Vec<String>>>,
        counts: RefCell<VecDeque<u64>>,
    }

    impl Fake {
        fn new(pages: &[&[&str]], counts: &[u64]) -> Self {
            Self {
                head: RefCell::new(
                    pages
                        .iter()
                        .map(|page| page.iter().map(ToString::to_string).collect())
                        .collect(),
                ),
                batches: RefCell::new(Vec::new()),
                counts: RefCell::new(counts.iter().copied().collect()),
            }
        }

        async fn run(&self, batch: usize, workers: usize) -> Report {
            let count = async |mapping: &str| {
                assert_eq!(mapping, "m");
                Ok(self.counts.borrow_mut().pop_front().expect("count read"))
            };
            let read = async |mapping: &str, limit| {
                assert_eq!(mapping, "m");
                let page = self.head.borrow_mut().pop_front().expect("head read");
                assert!(page.len() <= limit);
                Ok(page)
            };
            let plan = plan_with(&["m".into()], count, read).await.unwrap();

            apply_with(
                &plan,
                Limits {
                    batch,
                    workers,
                    time_budget: None,
                },
                count,
                read,
                async |mapping: &str, ids: &[String], budget| {
                    assert_eq!(mapping, "m");
                    assert_eq!(budget, CALL_BUDGET);
                    self.batches.borrow_mut().push(ids.to_vec());
                    let rows: Vec<_> = ids
                        .iter()
                        .map(|id| match id.as_str() {
                            "gone" => json!({"id": id, "status": "already_gone"}),
                            "claimed" => json!({"id": id, "status": "skipped"}),
                            "deadline" => json!({"id": id, "status": "not_reached"}),
                            "bad" | "worse" => {
                                json!({"id": id, "status": "failed", "error": "denied"})
                            }
                            "malformed" => json!({"id": "other", "status": "deleted"}),
                            _ => json!({"id": id, "status": "deleted"}),
                        })
                        .collect();
                    Ok(json!(rows))
                },
            )
            .await
        }
    }

    #[test]
    fn mapping_selection_rejects_the_whole_request_if_one_name_is_unknown() {
        let existing = ["valid".into()];
        assert!(validate_mappings(&["valid".into(), "unknown".into()], &existing).is_err());
        assert!(validate_mappings(&[], &existing).is_err());
        assert_eq!(
            validate_mappings(&["valid".into(), "valid".into()], &existing).unwrap(),
            existing
        );
    }

    #[test]
    fn dry_run_never_prompts_and_only_confirmed_production_writes_get_a_permit() {
        let tenant = Tenant {
            name: "prod".into(),
            base_url: "https://tenant.example.com".into(),
            theme: crate::config::TenantTheme::Production,
            sa_id: None,
            scopes: Vec::new(),
            provenance: Default::default(),
        };
        assert!(matches!(
            authorize(&tenant, true, false, || panic!("dry run prompted")).unwrap(),
            Decision::Preview
        ));
        assert!(authorize(&tenant, false, false, || panic!("production prompt bypass")).is_err());
        assert!(matches!(
            authorize(&tenant, false, true, || Ok(false)).unwrap(),
            Decision::Cancelled
        ));
        assert!(matches!(
            authorize(&tenant, false, true, || Ok(true)).unwrap(),
            Decision::Apply(_)
        ));
    }

    #[tokio::test]
    async fn workers_use_disjoint_slices_and_count_again_after_the_queue_empties() {
        let fake = Fake::new(&[&["preview"], &["a", "b", "c", "gone"], &[]], &[1, 4, 0]);
        let report = fake.run(2, 2).await;
        let item = &report.mappings[0];
        assert_eq!(*fake.batches.borrow(), [vec!["a", "b"], vec!["c", "gone"]]);
        assert_eq!(item.count_before, Some(4));
        assert_eq!(item.deleted, 3);
        assert_eq!(item.already_gone, 1);
        assert_eq!(item.count_after, Some(0));
        assert!(!report.failed());
    }

    #[tokio::test]
    async fn one_404_and_one_error_continue_to_a_later_round() {
        let fake = Fake::new(
            &[&[], &["bad", "gone"], &["bad", "later"], &["bad"]],
            &[3, 3, 1],
        );
        let report = fake.run(2, 1).await;
        let item = &report.mappings[0];
        assert_eq!(item.already_gone, 1);
        assert_eq!(item.deleted, 1);
        assert_eq!(item.failed[0].id, "bad");
        assert_eq!(item.failed.len(), 1);
        assert!(report.abort.unwrap().contains("first page"));
    }

    #[tokio::test]
    async fn all_non_404_errors_abort_but_successful_sibling_workers_still_count() {
        let fake = Fake::new(&[&[], &["bad", "worse", "a", "b"]], &[4, 4, 2]);
        let report = fake.run(2, 2).await;
        assert!(report.failed());
        assert!(report.abort.unwrap().contains("every ID"));
        let item = &report.mappings[0];
        assert_eq!(item.failed.len(), 2);
        assert_eq!(item.deleted, 2);
        assert_eq!(item.count_after, Some(2));
    }

    #[tokio::test]
    async fn partial_deadline_keeps_the_delete_and_reports_unreached_ids() {
        let fake = Fake::new(&[&[], &["a", "claimed", "deadline"]], &[3, 3, 2]);
        let report = fake.run(3, 1).await;
        assert!(report.failed());
        assert!(report.abort.unwrap().contains("deadline"));
        let item = &report.mappings[0];
        assert_eq!(item.deleted, 1);
        assert_eq!(item.skipped, ["claimed"]);
        assert_eq!(item.not_reached, ["deadline"]);
        assert_eq!(item.count_after, Some(2));
    }

    #[tokio::test]
    async fn malformed_eval_reply_does_not_claim_a_delete_landed() {
        let fake = Fake::new(&[&[], &["malformed"]], &[1, 1, 0]);
        let report = fake.run(1, 1).await;
        assert!(report.failed());
        let item = &report.mappings[0];
        assert_eq!(item.deleted, 0);
        assert_eq!(item.unconfirmed, ["malformed"]);
        assert_eq!(item.count_after, Some(0));
    }
}
