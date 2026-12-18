//! CLI arguments, consent and reports for `aic sync queue clear`.

use std::time::Duration;

use clap::{Args, Subcommand};

use super::{api, clear};
use crate::cli::force::OperationForce;
use crate::cli::{confirm_destructive, print_json, print_table, tenant_config_for};
use crate::{Error, Result};

#[derive(Debug, Subcommand)]
pub enum QueueCommand {
    /// Permanently clear pending items for explicitly named mappings.
    #[command(after_help = clear::RACE_WARNING)]
    Clear(ClearArgs),
}

#[derive(Debug, Args)]
pub struct ClearArgs {
    /// Comma-separated mapping names from config/sync.
    #[arg(long, required = true, value_delimiter = ',')]
    mapping: Vec<String>,
    /// Show PENDING counts and sample IDs without deleting.
    #[arg(long)]
    dry_run: bool,
    /// Maximum IDs sent in one eval call (20-second script deadline).
    #[arg(long, default_value_t = 500, value_parser = clap::value_parser!(u32).range(1..=clear::MAX_PAGE_SIZE as i64))]
    batch: u32,
    /// Concurrent eval calls per round.
    #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u8).range(1..=8))]
    workers: u8,
    /// Stop processing after this many seconds, then report fresh counts.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    time_budget: Option<u32>,
    #[arg(long)]
    tenant: Option<String>,
    /// Confirm the write to a production tenant.
    #[arg(long)]
    yes: bool,
    #[command(flatten)]
    force: OperationForce,
    #[arg(long)]
    json: bool,
}

pub(super) async fn run(args: ClearArgs) -> Result<()> {
    let tenant = tenant_config_for(args.tenant)?;
    let existing = api::mapping_names(&tenant.name).await?;
    let mappings = clear::validate_mappings(&args.mapping, &existing)?;
    let count = async |mapping: &str| api::pending_count(&tenant.name, mapping).await;
    let read = async |mapping: &str, limit| api::pending_ids(&tenant.name, mapping, limit).await;
    let plan = clear::plan_with(&mappings, count, read).await?;
    if !args.json {
        print_plan(&plan);
    }
    let permit = match clear::authorize(&tenant, args.dry_run, args.yes, || {
        let summary = plan
            .iter()
            .map(|entry| format!("{} ({} PENDING)", entry.mapping, entry.pending))
            .collect::<Vec<_>>()
            .join(", ");
        Ok(args.force.operation()
            || confirm_destructive(
                "sync queue clear",
                &format!(
                    "Permanently delete pending queue items on {} for {summary}? {}",
                    tenant.name,
                    clear::RACE_WARNING
                ),
                "--force",
            )?)
    })? {
        clear::Decision::Preview => {
            return if args.json { print_json(&plan) } else { Ok(()) };
        }
        clear::Decision::Cancelled => {
            eprintln!("Queue clear cancelled.");
            return Ok(());
        }
        clear::Decision::Apply(permit) => permit,
    };
    let report = clear::apply_with(
        &plan,
        clear::Limits {
            batch: args.batch as usize,
            workers: args.workers as usize,
            time_budget: args
                .time_budget
                .map(|secs| Duration::from_secs(u64::from(secs))),
        },
        count,
        read,
        async |mapping, ids, budget| api::delete_queue_batch(&permit, mapping, ids, budget).await,
    )
    .await;
    if args.json {
        print_json(&report)?;
    } else {
        print_report(&report);
    }
    if report.failed() {
        return Err(Error::Config(
            "queue clear finished with errors; see the report".into(),
        ));
    }
    Ok(())
}

fn print_plan(plan: &[clear::PlanEntry]) {
    let rows = plan
        .iter()
        .map(|entry| {
            vec![
                entry.mapping.clone(),
                entry.pending.to_string(),
                entry.sample.join(", "),
            ]
        })
        .collect::<Vec<_>>();
    print_table(&["MAPPING", "PENDING", "SAMPLE IDS"], &rows);
}

fn print_report(report: &clear::Report) {
    let rows = report
        .mappings
        .iter()
        .map(|item| {
            let count =
                |value: Option<u64>| value.map_or_else(|| "unknown".into(), |n| n.to_string());
            vec![
                item.mapping.clone(),
                count(item.count_before),
                item.deleted.to_string(),
                item.already_gone.to_string(),
                item.skipped.len().to_string(),
                item.failed.len().to_string(),
                item.not_reached.len().to_string(),
                item.unconfirmed.len().to_string(),
                count(item.count_after),
            ]
        })
        .collect::<Vec<_>>();
    print_table(
        &[
            "MAPPING",
            "PENDING BEFORE",
            "DELETED",
            "ALREADY GONE",
            "SKIPPED",
            "FAILED",
            "NOT REACHED",
            "UNCONFIRMED",
            "PENDING AFTER",
        ],
        &rows,
    );
    for item in &report.mappings {
        for (label, ids) in [
            ("skipped", &item.skipped),
            ("not reached", &item.not_reached),
            ("unconfirmed", &item.unconfirmed),
        ] {
            if !ids.is_empty() {
                println!("{} {label}: {}", item.mapping, ids.join(", "));
            }
        }
        for failure in &item.failed {
            println!("{} failed {}: {}", item.mapping, failure.id, failure.error);
        }
        if let Some(error) = &item.count_after_error {
            println!("{} final count failed: {error}", item.mapping);
        }
    }
    if let Some(reason) = &report.abort {
        println!("Queue clear stopped: {reason}");
    }
}
