//! `aic managed relationship verify` — the tenant-free half.
//!
//! A relationship's two ends are declared in `config/managed`, and may also be
//! mapped in `config/repo.ds` (`resourceMapping.genericMapping."managed/<obj>"
//! .properties.<key>`). Both modes were measured to work; what was measured to
//! break is a pair whose ends disagree — one end mapped, the other not, after a
//! rename through `config/managed` (`docs/api/10-managed-objects.md`,
//! "Relationship storage"). So this module reports disagreement, never mode
//! alone, and judges sampled links by the one property both modes share: the
//! forward and reverse reads of a link carry the same `_refProperties._id`.
//!
//! Nothing here performs I/O; `cli.rs` reads the two documents and the sampled
//! records and hands them in.

use std::collections::BTreeSet;

use serde::Serialize;
use serde_json::Value;

use crate::managed::ops::declared_reverse_key;

/// One end of a relationship as `config/managed` and `repo.ds` describe it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct End {
    pub object: String,
    pub key: String,
    /// `managed/<obj>` paths from `resourceCollection` (through `items`).
    pub targets: Vec<String>,
    pub array: bool,
    /// The reverse key this end itself declares — not the partner a caller
    /// expects while visiting it from the other end (Sol/Astra round 12).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reverse_key: Option<String>,
    pub mapping: Option<Mapping>,
    /// The `resourceMapping` sections that map this key with **different**
    /// entries; empty when there is at most one distinct entry.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conflicting: Vec<String>,
}

/// A `repo.ds` relationship mapping entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mapping {
    /// `reference` or `reverseReference`.
    pub kind: String,
    pub resource_path: Option<String>,
    /// Set on a `reverseReference`: the partner key it reads through.
    pub property_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "problem", rename_all = "snake_case")]
pub enum Problem {
    /// The forward end names a reverse that its target does not declare.
    ReverseMissing { object: String, key: String },
    /// The named reverse exists but is not a relationship back to the forward.
    ReverseNotReciprocal { object: String, key: String },
    /// Exactly one end is mapped: the measured broken state.
    Mixed { mapped: String, unmapped: String },
    /// Both ends mapped with the same kind; one must hold the reference and
    /// the other read it back.
    MappingKinds { ends: String, kind: String },
    /// A mapping's `resourcePath` is not among the end's declared targets.
    MappingTarget {
        end: String,
        mapped: String,
        declared: Vec<String>,
    },
    /// A `reverseReference` reads through a key other than its partner's.
    MappingPartner {
        end: String,
        names: String,
        expected: String,
        /// The forward end whose pair expected `expected`, when this end
        /// was reached from it: two forwards with the same key on different
        /// objects are different pairs, and one's mismatch must not excuse
        /// the other's (Sol round 13). `None` when the expectation is this
        /// end's own declaration.
        #[serde(skip_serializing_if = "Option::is_none")]
        via: Option<String>,
    },
    /// A `repo.ds` entry for a property `config/managed` does not declare.
    StaleMapping { object: String, key: String },
    /// Two `resourceMapping` sections map the end differently. Which one
    /// IDM uses is unmeasured, so every other check here, which reads one
    /// merged value, may be judging the wrong one. The end's declared shape
    /// rides along so a write that changes the relationship is not excused
    /// by the same sections having conflicted before (Astra round 11): the
    /// candidate the merge discarded is never checked against the new shape.
    MappingConflict {
        end: String,
        sections: Vec<String>,
        /// Sorted, deduplicated `managed/<obj>` targets.
        declared: Vec<String>,
        array: bool,
        /// The reverse key the end declares.
        partner: Option<String>,
    },
    /// A `repo.ds` relationship mapping on a property declared as something
    /// other than a relationship — a key reused after a delete.
    MappingOnScalar { object: String, key: String },
}

impl Problem {
    pub fn message(&self) -> String {
        match self {
            Self::ReverseMissing { object, key } => {
                format!("reverse {object}.{key} is not declared")
            }
            Self::ReverseNotReciprocal { object, key } => {
                format!("reverse {object}.{key} is not a relationship back to this end")
            }
            Self::Mixed { mapped, unmapped } => format!(
                "{mapped} is mapped in repo.ds but {unmapped} is not; reads and writes on the \
                 two ends can go to different stores"
            ),
            Self::MappingKinds { ends, kind } => {
                format!("{ends} are both mapped as `{kind}`; one should hold the reference")
            }
            Self::MappingTarget {
                end,
                mapped,
                declared,
            } => format!(
                "{end}'s repo.ds mapping points at {mapped}, but it is declared to target {}",
                declared.join(", ")
            ),
            Self::MappingPartner {
                end,
                names,
                expected,
                via,
            } => format!(
                "{end}'s repo.ds mapping reads through {names}, expected {expected}{}",
                via.as_ref()
                    .map(|via| format!(" (as {via}'s reverse)"))
                    .unwrap_or_default()
            ),
            Self::MappingConflict { end, sections, .. } => format!(
                "{end} is mapped differently in config/repo.ds's {}; which one IDM uses is \
                 unmeasured",
                sections.join(" and ")
            ),
            Self::StaleMapping { object, key } => {
                format!("repo.ds maps {object}.{key}, which config/managed does not declare")
            }
            Self::MappingOnScalar { object, key } => format!(
                "repo.ds maps {object}.{key} as a relationship, but config/managed declares it \
                 as something else"
            ),
        }
    }
}

/// A relationship pair, or a lone forward end, and what disagrees about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PairReport {
    pub forward: End,
    pub reverse: Option<End>,
    pub problems: Vec<Problem>,
    /// Targets outside `config/managed` (`internal/role`, say), whose schema
    /// this check does not read: neither passed nor failed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unchecked: Vec<String>,
}

impl PairReport {
    /// Both ends exist, point at each other, and are worth sampling.
    pub fn sampleable(&self) -> bool {
        self.reverse.is_some()
            && !self.problems.iter().any(|problem| {
                matches!(
                    problem,
                    Problem::ReverseMissing { .. } | Problem::ReverseNotReciprocal { .. }
                )
            })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Report {
    pub pairs: Vec<PairReport>,
    pub stale: Vec<Problem>,
}

fn mapping_for(repo_ds: &Value, object: &str, key: &str) -> Option<Mapping> {
    relationship_mapping(mappings_of(repo_ds, object)?.get(key)?)
}

/// `entry` as a relationship mapping, if it is one.
pub(crate) fn relationship_mapping(entry: &Value) -> Option<Mapping> {
    let kind = entry.get("type").and_then(Value::as_str)?;
    if kind != "reference" && kind != "reverseReference" {
        return None;
    }
    Some(Mapping {
        kind: kind.to_string(),
        resource_path: entry
            .get("resourcePath")
            .and_then(Value::as_str)
            .map(str::to_string),
        property_name: entry
            .get("propertyName")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// A relationship mapping wherever `repo.ds` holds it: any section of
/// `resourceMapping` (`genericMapping`, `explicitMapping`, …) and any
/// resource, not only `managed/` ones. The sandbox has both kinds of outlier —
/// `explicitMapping."internal/role".authzMembers` and
/// `genericMapping."internal/notification".target` are `reverseReference`s
/// reading through `managed/alpha_user` — so a check of what reads through a
/// mapping that looks only at `genericMapping."managed/…"` misses them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Located {
    pub section: String,
    pub resource: String,
    pub key: String,
    pub mapping: Mapping,
}

impl Located {
    /// `managed/<obj>` in `genericMapping` is the object's own property.
    pub fn generic_object(&self) -> Option<&str> {
        (self.section == "genericMapping")
            .then(|| self.resource.strip_prefix("managed/"))
            .flatten()
    }

    pub fn label(&self) -> String {
        match self.generic_object() {
            Some(object) => format!("{object}.{}", self.key),
            None => format!("{}.{} (in {})", self.resource, self.key, self.section),
        }
    }
}

pub(crate) fn all_relationship_mappings(repo_ds: &Value) -> Vec<Located> {
    let mut out = Vec::new();
    let Some(sections) = repo_ds.get("resourceMapping").and_then(Value::as_object) else {
        return out;
    };
    for (section, resources) in sections {
        for (resource, entry) in resources.as_object().into_iter().flatten() {
            for (key, property) in entry
                .get("properties")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
            {
                if let Some(mapping) = relationship_mapping(property) {
                    out.push(Located {
                        section: section.clone(),
                        resource: resource.clone(),
                        key: key.clone(),
                        mapping,
                    });
                }
            }
        }
    }
    out
}

/// `object`'s own mapping entries, from **every** section of
/// `resourceMapping` that has a `managed/<object>` entry — not only
/// `genericMapping`. The sandbox maps four managed objects under
/// `explicitMapping`, and a guard that read only `genericMapping` took
/// "mapped there" for "not mapped" and let a retarget or a config write
/// through (Astra round 8).
///
/// Where two sections name the same key, which one IDM honours is unknown
/// (no such document has been seen), so the merge is **conservative for the
/// guards**: a relationship mapping in any section wins over a
/// non-relationship one, so a conflict never reads as "not mapped" (Sol/Astra
/// round 9). Otherwise the first section in iteration order — sorted by name,
/// as `serde_json` here does not preserve document order — is kept. This is
/// for guards and reports only: `relationship repair`, which deletes one
/// specific entry, refuses a key mapped in more than one section
/// ([`sections_mapping`]).
pub(crate) fn mappings_of(repo_ds: &Value, object: &str) -> Option<serde_json::Map<String, Value>> {
    let resource = format!("managed/{object}");
    let mut out: Option<serde_json::Map<String, Value>> = None;
    for section in repo_ds.get("resourceMapping")?.as_object()?.values() {
        if let Some(entries) = section
            .get(&resource)
            .and_then(|entry| entry.get("properties"))
            .and_then(Value::as_object)
        {
            let merged = out.get_or_insert_with(serde_json::Map::new);
            for (key, value) in entries {
                match merged.get(key) {
                    None => {
                        merged.insert(key.clone(), value.clone());
                    }
                    Some(kept)
                        if relationship_mapping(kept).is_none()
                            && relationship_mapping(value).is_some() =>
                    {
                        merged.insert(key.clone(), value.clone());
                    }
                    Some(_) => {}
                }
            }
        }
    }
    out
}

/// The `resourceMapping` sections holding an entry for `object.key`, of any
/// type.
pub(crate) fn sections_mapping(repo_ds: &Value, object: &str, key: &str) -> Vec<String> {
    let resource = format!("managed/{object}");
    repo_ds
        .get("resourceMapping")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, section)| {
            section
                .get(&resource)
                .and_then(|entry| entry.get("properties"))
                .and_then(|properties| properties.get(key))
                .is_some()
        })
        .map(|(name, _)| name.clone())
        .collect()
}

/// `object`'s entries in `genericMapping` alone — the one section
/// `relationship repair` edits.
pub(crate) fn generic_mappings_of<'a>(
    repo_ds: &'a Value,
    object: &str,
) -> Option<&'a serde_json::Map<String, Value>> {
    repo_ds
        .get("resourceMapping")?
        .get("genericMapping")?
        .get(format!("managed/{object}"))?
        .get("properties")?
        .as_object()
}

pub(crate) fn properties<'a>(
    managed: &'a Value,
    object: &str,
) -> Option<&'a serde_json::Map<String, Value>> {
    let def = crate::managed::api::object_named(managed, object).ok()?;
    crate::managed::state::properties(def)
}

fn end(managed: &Value, repo_ds: &Value, object: &str, key: &str) -> Option<End> {
    let property = properties(managed, object)?.get(key)?;
    if !crate::managed::state::is_relationship_property(property) {
        return None;
    }
    let node = property.get("items").unwrap_or(property);
    let targets = node
        .get("resourceCollection")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.get("path").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Some(End {
        object: object.to_string(),
        key: key.to_string(),
        targets,
        array: property.get("type").and_then(Value::as_str) == Some("array"),
        reverse_key: declared_reverse_key(property).map(str::to_string),
        mapping: mapping_for(repo_ds, object, key),
        conflicting: conflicting_sections(repo_ds, object, key),
    })
}

/// The sections holding `object.key` when they do not all hold the same
/// entry — the state [`mappings_of`]'s merge cannot represent faithfully,
/// because it keeps one value (Astra round 10).
fn conflicting_sections(repo_ds: &Value, object: &str, key: &str) -> Vec<String> {
    let sections = sections_mapping(repo_ds, object, key);
    let resource = format!("managed/{object}");
    let entries: Vec<&Value> = sections
        .iter()
        .filter_map(|section| {
            repo_ds
                .pointer("/resourceMapping")?
                .get(section)?
                .get(&resource)?
                .get("properties")?
                .get(key)
        })
        .collect();
    if entries.windows(2).all(|pair| pair[0] == pair[1]) {
        Vec::new()
    } else {
        sections
    }
}

fn label(end: &End) -> String {
    format!("{}.{}", end.object, end.key)
}

fn mapping_problems(
    end: &End,
    partner_key: Option<&str>,
    via: Option<&str>,
    out: &mut Vec<Problem>,
) {
    if !end.conflicting.is_empty() {
        let mut declared = end.targets.clone();
        declared.sort();
        declared.dedup();
        out.push(Problem::MappingConflict {
            end: label(end),
            sections: end.conflicting.clone(),
            declared,
            array: end.array,
            // The end's own declaration: `partner_key` is the visiting
            // pair's expectation, and from the other end it can name a
            // reverse this end does not declare yet.
            partner: end.reverse_key.clone(),
        });
    }
    let Some(mapping) = &end.mapping else {
        return;
    };
    if let Some(path) = &mapping.resource_path
        && !end.targets.iter().any(|target| target == path)
    {
        out.push(Problem::MappingTarget {
            end: label(end),
            mapped: path.clone(),
            declared: end.targets.clone(),
        });
    }
    if mapping.kind == "reverseReference" {
        let names = mapping.property_name.clone().unwrap_or_default();
        if partner_key != Some(names.as_str()) {
            out.push(Problem::MappingPartner {
                end: label(end),
                names,
                expected: partner_key.unwrap_or("a declared reverse").to_string(),
                via: via.map(str::to_string),
            });
        }
    }
}

/// The reports for one relationship end: one per `managed/` target, each
/// with that target's reverse. A multi-target forward names one reverse key
/// that every managed target must hold, so each is checked — checking only
/// one let a second target missing its reverse pass (Astra round 4).
///
/// Problems that belong to the forward end alone — its own mapping — are
/// carried on the first report only, so they count once.
pub fn pairs(managed: &Value, repo_ds: &Value, object: &str, key: &str) -> Vec<PairReport> {
    let Some(forward) = end(managed, repo_ds, object, key) else {
        return Vec::new();
    };
    let Some(property) = properties(managed, object).and_then(|props| props.get(key)) else {
        return Vec::new();
    };
    let reverse_key = declared_reverse_key(property).map(str::to_string);
    let mut forward_problems = Vec::new();
    mapping_problems(
        &forward,
        reverse_key.as_deref(),
        None,
        &mut forward_problems,
    );
    let (managed_targets, unchecked): (Vec<&String>, Vec<&String>) = forward
        .targets
        .iter()
        .partition(|path| path.starts_with("managed/"));
    let unchecked: Vec<String> = unchecked.into_iter().cloned().collect();
    let mut reports = Vec::new();
    if let Some(reverse_key) = &reverse_key {
        for path in &managed_targets {
            let target = &path["managed/".len()..];
            let mut problems = Vec::new();
            let reverse = reverse_end(managed, repo_ds, object, key, target, reverse_key);
            match &reverse {
                Err(problem) => problems.push(problem.clone()),
                Ok(reverse) => {
                    mapping_problems(reverse, Some(key), Some(&label(&forward)), &mut problems);
                    match (&forward.mapping, &reverse.mapping) {
                        (Some(_), None) => problems.push(Problem::Mixed {
                            mapped: label(&forward),
                            unmapped: label(reverse),
                        }),
                        (None, Some(_)) => problems.push(Problem::Mixed {
                            mapped: label(reverse),
                            unmapped: label(&forward),
                        }),
                        (Some(a), Some(b)) if a.kind == b.kind => {
                            let mut ends = [label(&forward), label(reverse)];
                            ends.sort();
                            problems.push(Problem::MappingKinds {
                                ends: ends.join(" and "),
                                kind: a.kind.clone(),
                            })
                        }
                        _ => {}
                    }
                }
            }
            reports.push(PairReport {
                forward: forward.clone(),
                reverse: reverse.ok(),
                problems,
                unchecked: Vec::new(),
            });
        }
    }
    if reports.is_empty() {
        reports.push(PairReport {
            forward,
            reverse: None,
            problems: Vec::new(),
            unchecked: Vec::new(),
        });
    }
    let first = &mut reports[0];
    forward_problems.append(&mut first.problems);
    first.problems = forward_problems;
    first.unchecked = unchecked;
    reports
}

/// `target.reverse_key` as the reverse of `object.key`, or why it is not one.
fn reverse_end(
    managed: &Value,
    repo_ds: &Value,
    object: &str,
    key: &str,
    target: &str,
    reverse_key: &str,
) -> Result<End, Problem> {
    let missing = || Problem::ReverseMissing {
        object: target.to_string(),
        key: reverse_key.to_string(),
    };
    let property = properties(managed, target)
        .and_then(|props| props.get(reverse_key))
        .ok_or_else(missing)?;
    let back = format!("managed/{object}");
    match end(managed, repo_ds, target, reverse_key) {
        Some(reverse)
            if declared_reverse_key(property).is_none_or(|k| k == key)
                && reverse.targets.contains(&back) =>
        {
            Ok(reverse)
        }
        _ => Err(Problem::ReverseNotReciprocal {
            object: target.to_string(),
            key: reverse_key.to_string(),
        }),
    }
}

/// IDM's own relationships, mapped on every user object and never declared
/// in `config/managed` (sandbox, 2026-10-26): absent from the schema is their
/// normal state, not a leftover. Only these two, and only when absent — the
/// observation covers nothing else underscore-prefixed, and a schema that
/// declares one as a scalar is still a contradiction (Sol/Astra round 7).
pub(crate) const SYSTEM_RELATIONSHIPS: [&str; 2] = ["_meta", "_notifications"];

/// Every relationship on `object` (or just `key`), each pair once, plus
/// `repo.ds` entries on `object` that name no declared property.
pub fn report(
    managed: &Value,
    repo_ds: &Value,
    object: &str,
    key: Option<&str>,
) -> Result<Report, String> {
    let props = properties(managed, object)
        .ok_or_else(|| format!("managed object '{object}' not found"))?;
    let mut stale = Vec::new();
    if let Some(mapped) = mappings_of(repo_ds, object) {
        for mapped_key in mapped.keys() {
            if key.is_some_and(|key| key != mapped_key)
                || mapping_for(repo_ds, object, mapped_key).is_none()
            {
                continue;
            }
            match props.get(mapped_key) {
                None if SYSTEM_RELATIONSHIPS.contains(&mapped_key.as_str()) => {}
                None => stale.push(Problem::StaleMapping {
                    object: object.to_string(),
                    key: mapped_key.clone(),
                }),
                Some(property) if !crate::managed::state::is_relationship_property(property) => {
                    stale.push(Problem::MappingOnScalar {
                        object: object.to_string(),
                        key: mapped_key.clone(),
                    })
                }
                Some(_) => {}
            }
        }
    }
    let keys: Vec<&str> = match key {
        Some(key) => {
            let Some(property) = props.get(key) else {
                if stale.is_empty() {
                    return Err(format!("'{object}.{key}' is not declared"));
                }
                return Ok(Report {
                    pairs: Vec::new(),
                    stale,
                });
            };
            if !crate::managed::state::is_relationship_property(property) {
                if stale.is_empty() {
                    return Err(format!("'{object}.{key}' is not a relationship"));
                }
                return Ok(Report {
                    pairs: Vec::new(),
                    stale,
                });
            }
            vec![key]
        }
        None => props
            .iter()
            .filter(|(_, property)| crate::managed::state::is_relationship_property(property))
            .map(|(key, _)| key.as_str())
            .collect(),
    };
    let mut seen = BTreeSet::new();
    let mut pairs = Vec::new();
    for key in keys {
        for pair in self::pairs(managed, repo_ds, object, key) {
            let mut identity = vec![label(&pair.forward)];
            match &pair.reverse {
                Some(reverse) => identity.push(label(reverse)),
                // An unresolved reverse still names its target: two targets
                // both missing the reverse are two findings (round 7).
                None => identity.extend(pair.problems.iter().filter_map(|problem| match problem {
                    Problem::ReverseMissing { object, key }
                    | Problem::ReverseNotReciprocal { object, key } => {
                        Some(format!("unresolved {object}.{key}"))
                    }
                    _ => None,
                })),
            }
            identity.sort();
            if seen.insert(identity) {
                pairs.push(pair);
            }
        }
    }
    Ok(Report { pairs, stale })
}

/// One line per pair saying where its links are stored — the summary
/// `managed get` prints so the mode is visible without running `verify`.
/// Disagreement outranks mode: a mixed or otherwise inconsistent pair says so
/// and names `verify`, because "mapped" on one end of a broken pair would read
/// as healthy.
pub fn storage_lines(report: &Report) -> Vec<String> {
    let mut lines = Vec::new();
    for pair in &report.pairs {
        let ends = match &pair.reverse {
            Some(reverse) => format!("{} <-> {}", label(&pair.forward), label(reverse)),
            None => format!("{} (no reverse)", label(&pair.forward)),
        };
        let state = if pair
            .problems
            .iter()
            .any(|problem| matches!(problem, Problem::Mixed { .. }))
        {
            "MIXED — one end mapped, the other generic".to_string()
        } else if !pair.problems.is_empty() {
            format!("INCONSISTENT — {}", pair.problems[0].message())
        } else {
            match (&pair.forward.mapping, &pair.reverse) {
                (None, None) => "generic".to_string(),
                (None, Some(reverse)) if reverse.mapping.is_none() => "generic".to_string(),
                (_, Some(reverse)) => {
                    format!(
                        "stored mapping ({} / {}), runtime unconfirmed",
                        mapped_kind(&pair.forward),
                        mapped_kind(reverse)
                    )
                }
                (Some(_), None) => format!(
                    "stored mapping ({}), runtime unconfirmed",
                    mapped_kind(&pair.forward)
                ),
            }
        };
        let hint = if pair.problems.is_empty() {
            String::new()
        } else {
            format!(
                "; run `aic managed relationship verify {}`",
                label(&pair.forward)
            )
        };
        lines.push(format!("{ends}: {state}{hint}"));
    }
    for problem in &report.stale {
        lines.push(format!("STALE — {}", problem.message()));
    }
    lines
}

fn mapped_kind(end: &End) -> &str {
    end.mapping
        .as_ref()
        .map_or("generic", |mapping| mapping.kind.as_str())
}

/// What a `/_ref eq` filter on a relationship collection said about a link
/// the collection lists. A generic end is measured not to answer it, so a miss
/// there is the documented limit, not a defect; a mapped end is measured to
/// answer it, so a miss there is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefFilter {
    Finds,
    GenericLimit,
    MappedMiss,
}

impl RefFilter {
    pub fn judge(end: &End, found: bool) -> Self {
        match (found, end.mapping.is_some()) {
            (true, _) => Self::Finds,
            (false, false) => Self::GenericLimit,
            (false, true) => Self::MappedMiss,
        }
    }

    pub fn is_failure(self) -> bool {
        self == Self::MappedMiss
    }

    pub fn message(self, end: &End) -> String {
        let end = label(end);
        match self {
            Self::Finds => format!("query: `/_ref eq` on {end} finds a sampled link"),
            Self::GenericLimit => format!(
                "query: `/_ref eq` on {end} returns nothing for a link it lists — the generic \
                 storage limit; filter on `/_refResourceId` instead"
            ),
            Self::MappedMiss => format!(
                "query: `/_ref eq` on {end} returns nothing for a link it lists, although the \
                 end is mapped"
            ),
        }
    }
}

/// Whether the running IDM stores an end the way `repo.ds` says, judged from
/// `managed/<obj>?_queryFilter=_id eq "<id>" and <key> pr` on a record known
/// to hold a link through it. Measured 2026-11-01 on the sandbox: with one
/// link each, a mapped `reference` end, a mapped `reverseReference` end and an
/// end mapped as a has-one each found the record; a generic end found nothing.
/// So the query separates the stores, and a stored mapping the runtime does
/// not use is visible — the gap between `repo.ds` and what IDM has loaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Runtime {
    /// Stored mapped, and `pr` found the link: the mapping is live.
    MappedConfirmed,
    /// Stored generic, and `pr` found nothing — the generic store's answer.
    GenericConfirmed,
    /// Stored mapped, but `pr` found nothing: IDM is not reading this end
    /// through the stored mapping (not loaded yet, or not honoured).
    MappedNotLive,
    /// No stored mapping, but `pr` found the link: never observed; reported
    /// rather than explained.
    LiveNotStored,
}

impl Runtime {
    pub fn judge(end: &End, found: bool) -> Self {
        match (end.mapping.is_some(), found) {
            (true, true) => Self::MappedConfirmed,
            (false, false) => Self::GenericConfirmed,
            (true, false) => Self::MappedNotLive,
            (false, true) => Self::LiveNotStored,
        }
    }

    pub fn is_failure(self) -> bool {
        matches!(self, Self::MappedNotLive | Self::LiveNotStored)
    }

    pub fn message(self, end: &End) -> String {
        let end = label(end);
        match self {
            Self::MappedConfirmed => {
                format!("runtime: {end} is mapped, confirmed (a `pr` query found a linked record)")
            }
            Self::GenericConfirmed => format!("runtime: {end} is generic, as stored"),
            Self::MappedNotLive => format!(
                "runtime: {end} has a stored mapping, but a `pr` query does not find a record \
                 that holds a link through it — the running IDM is not using the mapping"
            ),
            Self::LiveNotStored => format!(
                "runtime: {end} has no stored mapping, but a `pr` query finds a linked record \
                 — the running IDM stores it mapped (never observed before)"
            ),
        }
    }
}

/// `object.key`'s `repo.ds` mapping, if it has one.
pub fn mapped(repo_ds: &Value, object: &str, key: &str) -> Option<Mapping> {
    mapping_for(repo_ds, object, key)
}

/// Refuses moving a mapped relationship end to another target.
///
/// Measured 2026-10-26: after repointing a mapped end through
/// `config/managed`, a link to a record of the new target was `400 … does not
/// exist` — it resolved against the mapping's old `resourcePath` — and that
/// failed write still removed the end's existing link. `repo.ds` is not
/// something `aic` writes, so there is no way to move the mapping with it.
pub fn repoint_refusal(
    repo_ds: &Value,
    source_object: &str,
    key: &str,
    old_target: &str,
    old_reverse_key: Option<&str>,
    new_target: &str,
) -> Result<(), String> {
    if old_target == new_target {
        return Ok(());
    }
    let mut ends = Vec::new();
    if mapped(repo_ds, source_object, key).is_some() {
        ends.push(format!("{source_object}.{key}"));
    }
    if let Some(reverse_key) = old_reverse_key
        && mapped(repo_ds, old_target, reverse_key).is_some()
    {
        ends.push(format!("{old_target}.{reverse_key}"));
    }
    if ends.is_empty() {
        return Ok(());
    }
    Err(format!(
        "refusing to retarget {source_object}.{key} from {old_target} to {new_target}: {} \
         mapped in config/repo.ds, which still names managed/{old_target}. A mapped end that \
         was retargeted rejected links to the new target and lost its existing link \
         (docs/api/10-managed-objects.md, \"Relationship storage\"). Create a new relationship \
         instead",
        describe_ends(&ends)
    ))
}

/// Sections holding an exact per-type entry, including an empty or unfamiliar
/// layout. The wildcard `managed/*` entry is separate.
pub(super) fn per_type_sections<'a>(repo_ds: &'a Value, object: &str) -> Vec<&'a str> {
    let path = format!("managed/{object}");
    repo_ds
        .get("resourceMapping")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, entries)| entries.get(&path).is_some())
        .map(|(section, _)| section.as_str())
        .collect()
}

/// Refuses renaming a type with its own storage entry or a relationship
/// mapping naming it. The mappings stay keyed on the old name.
pub fn rename_refusal(repo_ds: &Value, object: &str) -> Result<(), String> {
    let path = format!("managed/{object}");
    let sections = per_type_sections(repo_ds, object);
    let ends: Vec<String> = all_relationship_mappings(repo_ds)
        .into_iter()
        .filter(|located| {
            located.resource == path || located.mapping.resource_path.as_deref() == Some(&path)
        })
        .map(|located| located.label())
        .collect();
    if sections.is_empty() && ends.is_empty() {
        return Ok(());
    }
    let mut reasons = Vec::new();
    if !sections.is_empty() {
        reasons.push(format!(
            "config/repo.ds has a per-type entry for {path} (in {}). Records created with the \
             generated entry use the per-type store (ou={object}). The wildcard managed/* \
             mapping applies to a new name without its own entry, and the effect on those \
             records is unmeasured.",
            sections.join(", ")
        ));
    }
    if !ends.is_empty() {
        reasons.push(format!(
            "Renaming would leave relationship mappings ({}) naming {path}.",
            ends.join(", ")
        ));
    }
    Err(format!(
        "refusing to rename {object}: {}",
        reasons.join(" ")
    ))
}

/// What a relationship delete leaves behind in `repo.ds`: measured
/// 2026-10-26, the mapping of a deleted mapped end stays, and recreating the
/// same key with the same target picked it up again.
pub fn delete_leftovers(repo_ds: &Value, ends: &[(&str, &str)]) -> Vec<String> {
    ends.iter()
        .filter(|(object, key)| mapped(repo_ds, object, key).is_some())
        .map(|(object, key)| format!("{object}.{key}"))
        .collect()
}

fn describe_ends(ends: &[String]) -> String {
    match ends {
        [one] => format!("{one} is"),
        many => format!("{} are", many.join(" and ")),
    }
}

/// The facts about a property that its `repo.ds` mapping depends on.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub(super) struct Shape {
    pub relationship: bool,
    pub targets: Vec<String>,
    pub reverse: Option<String>,
    pub array: bool,
}

fn shape(property: &Value) -> Shape {
    Shape {
        relationship: crate::managed::state::is_relationship_property(property),
        targets: crate::managed::ops::relationship_targets(property)
            .into_iter()
            .map(str::to_string)
            .collect(),
        reverse: declared_reverse_key(property).map(str::to_string),
        array: property.get("type").and_then(Value::as_str) == Some("array"),
    }
}

/// Permissive shape/presence for promotion comparison, including multi-target
/// and internal targets. Undeclared platform ends have no managed footprint.
/// Target order has no meaning for this comparison.
pub(super) fn declaration_shape(doc: &Value, resource: &str, key: &str) -> Option<Shape> {
    let property = properties(doc, resource.strip_prefix("managed/")?)?.get(key)?;
    let mut shape = shape(property);
    shape.targets.sort();
    shape.targets.dedup();
    Some(shape)
}

fn shapes(doc: &Value) -> Vec<((String, String), Shape)> {
    let mut out = Vec::new();
    let Ok(objects) = crate::managed::api::objects(doc) else {
        return out;
    };
    for object in objects {
        let Some(name) = object.get("name").and_then(Value::as_str) else {
            continue;
        };
        for (key, property) in crate::managed::state::properties(object)
            .into_iter()
            .flatten()
        {
            out.push(((name.to_string(), key.clone()), shape(property)));
        }
    }
    out
}

/// The properties `after` adds, or changes in a way a mapping depends on.
fn changed(before: &Value, after: &Value) -> Vec<(String, String)> {
    let before = shapes(before);
    shapes(after)
        .into_iter()
        .filter(|(id, shape)| !before.iter().any(|(b, old)| b == id && old == shape))
        .map(|(id, _)| id)
        .collect()
}

pub(super) fn object_names(doc: &Value) -> BTreeSet<String> {
    crate::managed::api::objects(doc)
        .into_iter()
        .flatten()
        .filter_map(|object| object.get("name").and_then(Value::as_str))
        .map(str::to_string)
        .collect()
}

/// The objects a write renames away: present before and gone after, in a
/// write that also adds an object. That is the shape of `object rename` and
/// of its undo; a delete only removes, and its undo only adds. Checked at the
/// boundary because an undo replays a whole document and never passes through
/// the verb's own `rename_refusal` (Sol/Astra round 7).
fn renamed_away(before: &Value, after: &Value) -> Vec<String> {
    let (before, after) = (object_names(before), object_names(after));
    if after.is_subset(&before) {
        return Vec::new();
    }
    before.difference(&after).cloned().collect()
}

/// Whether writing `after` needs `config/repo.ds` consulted: against some
/// baseline, a property was added or changed its relationship shape, or an
/// object was renamed away. A write that only removes, or edits nothing a
/// mapping depends on (a hook body, a title), does not — provided both
/// observations agree. When a stale read disagrees with the document the
/// change was built from, even a hook push reads repo.ds, and fails if it
/// cannot: a deliberate availability cost of not trusting either read.
///
/// `baselines` are every observation of the document before this write: the
/// one the caller built `after` from, and the boundary's own read. Under Q14
/// either can be stale, so a difference from **any** of them counts.
pub fn needs_repo_ds(baselines: &[&Value], after: &Value) -> bool {
    baselines
        .iter()
        .any(|before| !changed(before, after).is_empty() || !renamed_away(before, after).is_empty())
}

fn mapping_problem(problem: &Problem) -> bool {
    matches!(
        problem,
        Problem::Mixed { .. }
            | Problem::MappingConflict { .. }
            | Problem::MappingKinds { .. }
            | Problem::MappingTarget { .. }
            | Problem::MappingPartner { .. }
    )
}

/// What makes two findings the same contradiction, for deciding whether a
/// write introduced one. Every variant names its ends; a mapping target
/// mismatch also keeps its declared targets, as a set — reordering them is
/// not a new problem, but replacing them is: an undo that moves an end from
/// one unmapped target to another must not be excused by the old mismatch
/// (Astra round 6).
fn identity(problem: &Problem) -> Problem {
    match problem {
        Problem::MappingTarget {
            end,
            mapped,
            declared,
        } => {
            let mut declared = declared.clone();
            declared.sort();
            declared.dedup();
            Problem::MappingTarget {
                end: end.clone(),
                mapped: mapped.clone(),
                declared,
            }
        }
        other => other.clone(),
    }
}

/// Whether `problem` is one a baseline already had: the same contradiction,
/// or — for a mapping target mismatch — the same end and mapping with the
/// declared targets only narrowed. Removing a target introduces nothing, so
/// an object delete must not have to repair an unrelated mismatch first;
/// adding or replacing one still counts as new (Sol round 9).
fn already_there(problem: &Problem, baseline: &[Problem]) -> bool {
    let problem = identity(problem);
    baseline.iter().any(|seen| match (&problem, seen) {
        (
            Problem::MappingTarget {
                end,
                mapped,
                declared,
            },
            Problem::MappingTarget {
                end: seen_end,
                mapped: seen_mapped,
                declared: seen_declared,
            },
        ) => {
            end == seen_end
                && mapped == seen_mapped
                && declared.iter().all(|target| seen_declared.contains(target))
        }
        _ => *seen == problem,
    })
}

fn mapping_problems_in(doc: &Value, repo_ds: &Value) -> Vec<Problem> {
    let mut out: Vec<Problem> = Vec::new();
    for ((object, key), shape) in shapes(doc) {
        if !shape.relationship {
            continue;
        }
        for problem in pairs(doc, repo_ds, &object, &key)
            .into_iter()
            .flat_map(|pair| pair.problems)
            .filter(mapping_problem)
        {
            if !out.iter().any(|seen| identity(seen) == identity(&problem)) {
                out.push(problem);
            }
        }
    }
    out
}

/// Refuses a `config/managed` write that would make the document contradict
/// `config/repo.ds` where it did not before. Run at the write boundary
/// (`api::replace_managed_confirmed`), so it covers every verb — undo, field
/// add, object rename — and not only the ones that remembered to ask (Astra
/// round 4). Contradictions already present are not this write's doing and
/// do not block it; `relationship verify` reports them.
///
/// Three classes: a relationship whose pair would disagree with its mappings
/// (one end mapped and the other not — the measured broken state —, a mapping
/// naming a target the end no longer declares, a `reverseReference` reading
/// through a key that is not its partner's, both ends holding the reference);
/// a non-relationship property written at a key `repo.ds` maps as one; and an
/// object renamed away while `repo.ds` maps relationships by its name.
///
/// "Already present" means present in **every** baseline (see
/// [`needs_repo_ds`]): a contradiction one observation lacks may be this
/// write's own, and a stale read must not be what excuses it. The guarantee
/// is still relative to what was observed, not an atomic tenant state (Q14).
pub fn transition_refusal(
    baselines: &[&Value],
    after: &Value,
    repo_ds: &Value,
) -> Result<(), String> {
    let mut reasons: Vec<String> = Vec::new();
    let after_shapes = shapes(after);
    let mut changed_keys: Vec<(String, String)> = Vec::new();
    let mut gone: Vec<String> = Vec::new();
    for before in baselines {
        for id in changed(before, after) {
            if !changed_keys.contains(&id) {
                changed_keys.push(id);
            }
        }
        for object in renamed_away(before, after) {
            if !gone.contains(&object) {
                gone.push(object);
            }
        }
    }
    for (object, key) in changed_keys {
        let relationship = after_shapes
            .iter()
            .any(|((o, k), shape)| *o == object && *k == key && shape.relationship);
        if !relationship && let Some(mapping) = mapped(repo_ds, &object, &key) {
            reasons.push(format!(
                "{object}.{key} would not be a relationship, but repo.ds maps it as a `{}`{}",
                mapping.kind,
                mapping
                    .resource_path
                    .map(|path| format!(" to {path}"))
                    .unwrap_or_default()
            ));
        }
    }
    for object in gone {
        if let Err(reason) = rename_refusal(repo_ds, &object) {
            reasons.push(reason);
        }
    }
    let existing: Vec<Vec<Problem>> = baselines
        .iter()
        .map(|before| {
            mapping_problems_in(before, repo_ds)
                .iter()
                .map(identity)
                .collect()
        })
        .collect();
    reasons.extend(
        mapping_problems_in(after, repo_ds)
            .iter()
            .filter(|problem| {
                existing.is_empty()
                    || !existing
                        .iter()
                        .all(|problems| already_there(problem, problems))
            })
            .map(Problem::message),
    );
    if reasons.is_empty() {
        return Ok(());
    }
    Err(format!(
        "refusing to write config/managed: it would contradict config/repo.ds — {}. Use \
         another key; a mapping that names no declared property can be removed with `aic \
         managed relationship repair <object>.<key>` (docs/api/10-managed-objects.md, \
         \"Relationship storage\")",
        reasons.join("; ")
    ))
}

/// One link read from a record's relationship property.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Link {
    pub from_id: String,
    pub to_collection: String,
    pub to_id: String,
    pub edge_id: Option<String>,
}

/// The links a record's `_fields=<key>` read returned, whether the property
/// came back as one object or an array. Absent or `null` is no links; any
/// other shape is an error, not an empty list — dropping what did not decode
/// would turn a response nothing understood into "untested" (Sol round 6).
pub fn links_of(record: &Value, key: &str) -> Result<Vec<Link>, String> {
    let from_id = record
        .get("_id")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("a record read for {key} has no string _id: {record}"))?;
    let entries: Vec<&Value> = match record.get(key) {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.iter().collect(),
        Some(item @ Value::Object(_)) => vec![item],
        Some(other) => {
            return Err(format!(
                "{from_id}.{key} is not a relationship value: {other}"
            ));
        }
    };
    entries
        .into_iter()
        .map(|entry| {
            let field = |name: &str| {
                entry
                    .get(name)
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .ok_or_else(|| format!("{from_id}.{key} has a link without {name}: {entry}"))
            };
            Ok(Link {
                from_id: from_id.to_string(),
                to_collection: field("_refResourceCollection")?,
                to_id: field("_refResourceId")?,
                edge_id: entry
                    .pointer("/_refProperties/_id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum LinkOutcome {
    /// The far end lists the near record with the same edge id.
    Resolved,
    /// The far end lists the near record, but under another edge id. Two
    /// stores each holding a link is one cause; a link removed and re-added
    /// between the two reads is another, so a re-run is worth one look.
    EdgeDiffers { far_edges: Vec<String> },
    /// The far end does not list the near record.
    Missing,
    /// The far record does not exist.
    FarRecordMissing,
}

/// Judges one sampled link, read from a record of `near_collection`, against
/// what the far end's reverse property returned (`None` when the far record
/// is gone). A link back is one naming the near record by collection **and**
/// id: an edge id agreeing is corroboration, not identity, since nothing
/// measured makes edge ids unique across collections.
pub fn judge(link: &Link, near_collection: &str, far_entries: Option<&[Link]>) -> LinkOutcome {
    let Some(far_entries) = far_entries else {
        return LinkOutcome::FarRecordMissing;
    };
    let back: Vec<&Link> = far_entries
        .iter()
        .filter(|far| far.to_id == link.from_id && far.to_collection == near_collection)
        .collect();
    if back.is_empty() {
        return LinkOutcome::Missing;
    }
    if back
        .iter()
        .any(|far| far.edge_id.is_some() && far.edge_id == link.edge_id)
    {
        return LinkOutcome::Resolved;
    }
    LinkOutcome::EdgeDiffers {
        far_edges: back.iter().filter_map(|far| far.edge_id.clone()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn managed() -> Value {
        json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {
                "owner": {"type": "relationship", "reverseRelationship": true,
                    "reversePropertyName": "owned",
                    "resourceCollection": [{"path": "managed/b"}]},
                "plain": {"type": "string"}
            }}},
            {"name": "b", "schema": {"properties": {
                "owned": {"type": "array", "items": {"type": "relationship",
                    "reverseRelationship": true, "reversePropertyName": "owner",
                    "resourceCollection": [{"path": "managed/a"}]}}
            }}}
        ]})
    }

    /// `repo_ds` with every `genericMapping` entry moved to `explicitMapping`
    /// — the sandbox's shape for four managed objects (Astra round 8).
    fn explicit(repo_ds: &Value) -> Value {
        let generic = repo_ds["resourceMapping"]["genericMapping"].clone();
        json!({"resourceMapping": {"genericMapping": {}, "explicitMapping": generic}})
    }

    fn repo(a: Option<Value>, b: Option<Value>) -> Value {
        let mut generic = serde_json::Map::new();
        if let Some(a) = a {
            generic.insert("managed/a".into(), json!({"properties": {"owner": a}}));
        }
        if let Some(b) = b {
            generic.insert("managed/b".into(), json!({"properties": {"owned": b}}));
        }
        json!({"resourceMapping": {"genericMapping": generic}})
    }

    fn reference() -> Value {
        json!({"type": "reference", "ldapAttribute": "fr-idm-reference-1",
            "resourcePath": "managed/b", "primaryKey": "uid"})
    }

    fn reverse_reference() -> Value {
        json!({"type": "reverseReference", "propertyName": "owner",
            "resourcePath": "managed/a", "isMultiValued": true})
    }

    fn problems(repo_ds: &Value) -> Vec<Problem> {
        report(&managed(), repo_ds, "a", Some("owner"))
            .unwrap()
            .pairs
            .remove(0)
            .problems
    }

    fn storage(repo_ds: &Value) -> Vec<String> {
        storage_lines(&report(&managed(), repo_ds, "a", None).unwrap())
    }

    #[test]
    fn storage_names_the_mode_and_puts_disagreement_first() {
        assert_eq!(storage(&repo(None, None)), ["a.owner <-> b.owned: generic"]);
        assert_eq!(
            storage(&repo(Some(reference()), Some(reverse_reference()))),
            [
                "a.owner <-> b.owned: stored mapping (reference / reverseReference), runtime unconfirmed"
            ]
        );
        // The measured broken state: never "mapped" for a half-mapped pair.
        let mixed = storage(&repo(Some(reference()), None));
        assert_eq!(mixed.len(), 1);
        assert!(mixed[0].contains("MIXED"), "{mixed:?}");
        assert!(
            mixed[0].contains("relationship verify a.owner"),
            "{mixed:?}"
        );
        let swapped = storage(&repo(None, Some(reverse_reference())));
        assert!(swapped[0].contains("MIXED"), "{swapped:?}");
    }

    /// Each stored mode against each runtime answer: the two disagreements
    /// are findings, the two agreements are not.
    #[test]
    fn runtime_is_judged_against_the_stored_mapping() {
        let report = report(&managed(), &repo(Some(reference()), None), "a", None).unwrap();
        let mapped = &report.pairs[0].forward;
        let generic = report.pairs[0].reverse.as_ref().unwrap();
        assert_eq!(Runtime::judge(mapped, true), Runtime::MappedConfirmed);
        assert_eq!(Runtime::judge(generic, false), Runtime::GenericConfirmed);
        assert_eq!(Runtime::judge(mapped, false), Runtime::MappedNotLive);
        assert_eq!(Runtime::judge(generic, true), Runtime::LiveNotStored);
        assert!(!Runtime::MappedConfirmed.is_failure());
        assert!(!Runtime::GenericConfirmed.is_failure());
        assert!(Runtime::MappedNotLive.is_failure());
        assert!(Runtime::LiveNotStored.is_failure());
    }

    #[test]
    fn storage_reports_stale_mappings_too() {
        let mut repo_ds = repo(None, None);
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"] =
            json!({"properties": {"gone": reference()}});
        let lines = storage(&repo_ds);
        assert!(
            lines
                .iter()
                .any(|line| line.starts_with("STALE") && line.contains("a.gone")),
            "{lines:?}"
        );
    }

    #[test]
    fn a_conflict_between_sections_never_reads_as_unmapped() {
        // Sol/Astra round 9: a scalar in one section must not hide a
        // reference in the other, whichever section sorts first.
        let scalar = json!({"type": "string", "ldapAttribute": "x"});
        for (generic, explicit) in [(reference(), scalar.clone()), (scalar.clone(), reference())] {
            let mut repo_ds = repo(None, None);
            repo_ds["resourceMapping"]["genericMapping"]["managed/a"] =
                json!({"properties": {"owner": generic}});
            repo_ds["resourceMapping"]["explicitMapping"] =
                json!({"managed/a": {"properties": {"owner": explicit}}});
            assert!(mapped(&repo_ds, "a", "owner").is_some());
            let error =
                repoint_refusal(&repo_ds, "a", "owner", "b", Some("owned"), "c").unwrap_err();
            assert!(error.contains("from b to c"), "{error}");
        }
    }

    /// Astra round 10: two relationship mappings for one key, disagreeing on
    /// the target. The merge keeps one; the write guard must not judge only
    /// that one.
    #[test]
    fn a_relationship_mapped_differently_in_two_sections_is_refused_at_the_boundary() {
        let objects = |link: Option<Value>| {
            let mut a = json!({"plain": {"type": "string"}});
            if let Some(link) = link {
                a["link"] = link;
            }
            json!({"_id": "managed", "objects": [
                {"name": "a", "schema": {"properties": a}},
                {"name": "b", "schema": {"properties": {}}},
                {"name": "c", "schema": {"properties": {}}}
            ]})
        };
        let link_to_b = json!({"type": "relationship",
            "resourceCollection": [{"path": "managed/b"}]});
        let to = |object: &str| json!({"type": "reference", "resourcePath": format!("managed/{object}")});
        let repo_with = |explicit: Value, generic: Value| {
            json!({"resourceMapping": {
                "explicitMapping": {"managed/a": {"properties": {"link": explicit}}},
                "genericMapping": {"managed/a": {"properties": {"link": generic}}}
            }})
        };
        let before = objects(None);
        let after = objects(Some(link_to_b.clone()));
        // Either section holding the matching target: both refused.
        for repo_ds in [repo_with(to("b"), to("c")), repo_with(to("c"), to("b"))] {
            let error = transition_refusal(&[&before], &after, &repo_ds).unwrap_err();
            assert!(error.contains("a.link is mapped differently"), "{error}");
        }
        // Control: the same entry in both sections is not a conflict.
        assert_eq!(
            transition_refusal(&[&before], &after, &repo_with(to("b"), to("b"))),
            Ok(())
        );
        // Control: a conflict already present on an unchanged relationship
        // does not block an unrelated edit.
        let mut unrelated = after.clone();
        unrelated["objects"][0]["schema"]["properties"]["plain"]["title"] = json!("T");
        assert_eq!(
            transition_refusal(&[&after], &unrelated, &repo_with(to("b"), to("c"))),
            Ok(())
        );

        // Sol round 11: retargeting c -> b over the same conflict lands on the
        // merged candidate, and is still a changed binding.
        let to_c = objects(Some(json!({"type": "relationship",
            "resourceCollection": [{"path": "managed/c"}]})));
        let error = transition_refusal(&[&to_c], &after, &repo_with(to("b"), to("c"))).unwrap_err();
        assert!(error.contains("a.link is mapped differently"), "{error}");

        // An already-conflicted relationship that the write changes is not
        // excused by the old conflict (Astra round 11): deleting `c` narrows
        // a.link to [b], which the explicit entry matches and the generic one
        // no longer does.
        let both = json!({"type": "relationship",
            "resourceCollection": [{"path": "managed/b"}, {"path": "managed/c"}]});
        let conflicted = objects(Some(both));
        let repo_ds = repo_with(to("b"), to("c"));
        let (deleted, _) = crate::managed::ops::delete_object_in_doc(&conflicted, "c").unwrap();
        let error = transition_refusal(&[&conflicted], &deleted, &repo_ds).unwrap_err();
        assert!(error.contains("a.link is mapped differently"), "{error}");
        // Unchanged in only one of two baselines is not enough.
        assert!(transition_refusal(&[&deleted, &conflicted], &deleted, &repo_ds).is_err());
        // Control: unchanged in every baseline is still allowed.
        assert_eq!(
            transition_refusal(&[&deleted, &deleted], &deleted, &repo_ds),
            Ok(())
        );
        // Reversing the array flag or the partner is a change too.
        let mut single = conflicted.clone();
        single["objects"][0]["schema"]["properties"]["link"]["type"] = json!("relationship");
        let mut array = conflicted.clone();
        array["objects"][0]["schema"]["properties"]["link"] = json!({"type": "array",
            "items": {"type": "relationship",
                "resourceCollection": [{"path": "managed/b"}, {"path": "managed/c"}]}});
        assert!(transition_refusal(&[&single], &array, &repo_ds).is_err());
        let mut reverse = conflicted.clone();
        reverse["objects"][0]["schema"]["properties"]["link"]["reverseRelationship"] = json!(true);
        let mut renamed = reverse.clone();
        renamed["objects"][0]["schema"]["properties"]["link"]["reversePropertyName"] =
            json!("other");
        let mut back = reverse.clone();
        back["objects"][0]["schema"]["properties"]["link"]["reversePropertyName"] = json!("back");
        assert!(transition_refusal(&[&back], &renamed, &repo_ds).is_err());

        // Round 12: a declared b.back visits a.link as its reverse with
        // expected partner `back`. a.link declaring that reverse is still a
        // change to a.link's own shape.
        let pair = |link_reverse: bool| {
            let mut link = link_to_b.clone();
            if link_reverse {
                link["reverseRelationship"] = json!(true);
                link["reversePropertyName"] = json!("back");
            }
            json!({"_id": "managed", "objects": [
                {"name": "a", "schema": {"properties": {"link": link, "plain": {"type": "string"}}}},
                {"name": "b", "schema": {"properties": {"back": {"type": "relationship",
                    "reverseRelationship": true, "reversePropertyName": "link",
                    "resourceCollection": [{"path": "managed/a"}]}}}},
                {"name": "c", "schema": {"properties": {}}}
            ]})
        };
        let mut paired_repo = repo_with(to("b"), to("c"));
        paired_repo["resourceMapping"]["genericMapping"]["managed/b"] = json!({"properties":
            {"back": {"type": "reverseReference", "resourcePath": "managed/a",
                "propertyName": "link"}}});
        let (lone, reciprocal) = (pair(false), pair(true));
        let error = transition_refusal(&[&lone, &lone], &reciprocal, &paired_repo).unwrap_err();
        assert!(error.contains("a.link is mapped differently"), "{error}");
        // Control: an unrelated edit over the same pair is allowed.
        let mut titled = lone.clone();
        titled["objects"][0]["schema"]["properties"]["plain"]["title"] = json!("T");
        assert_eq!(transition_refusal(&[&lone], &titled, &paired_repo), Ok(()));
    }

    #[test]
    fn a_new_pair_is_not_excused_by_another_objects_partner_mismatch() {
        // Sol round 13: b.foo and c.foo both name a.link as their reverse;
        // a.link reads through `old`. b.foo's existing mismatch must not
        // excuse c.foo's identical-looking one.
        let foo = json!({"type": "relationship", "reverseRelationship": true,
            "reversePropertyName": "link", "resourceCollection": [{"path": "managed/a"}]});
        let managed = |with_c: bool| {
            let mut c = json!({});
            if with_c {
                c["foo"] = foo.clone();
            }
            json!({"_id": "managed", "objects": [
                {"name": "a", "schema": {"properties": {
                    "plain": {"type": "string"},
                    "link": {"type": "array", "items": {"type": "relationship",
                        "resourceCollection": [{"path": "managed/b"}, {"path": "managed/c"}]}}}}},
                {"name": "b", "schema": {"properties": {"foo": foo.clone()}}},
                {"name": "c", "schema": {"properties": c}}
            ]})
        };
        let reference = json!({"type": "reference", "resourcePath": "managed/a"});
        let repo_ds = json!({"resourceMapping": {"genericMapping": {
            "managed/a": {"properties": {"link": {"type": "reverseReference",
                "resourcePath": "managed/b", "propertyName": "old"}}},
            "managed/b": {"properties": {"foo": reference.clone()}},
            "managed/c": {"properties": {"foo": reference}}
        }}});
        let (before, after) = (managed(false), managed(true));
        let error = transition_refusal(&[&before, &before], &after, &repo_ds).unwrap_err();
        assert!(
            error.contains("reads through old, expected foo (as c.foo's reverse)"),
            "{error}"
        );
        // Control: an unrelated edit over the existing mismatch is allowed.
        let mut titled = before.clone();
        titled["objects"][0]["schema"]["properties"]["plain"]["title"] = json!("T");
        assert_eq!(transition_refusal(&[&before], &titled, &repo_ds), Ok(()));
    }

    #[test]
    fn one_objects_keys_split_across_sections_are_all_read() {
        // A union, not "the first section that names the object".
        let mut repo_ds = repo(None, None);
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"] =
            json!({"properties": {"gone2": reference()}});
        repo_ds["resourceMapping"]["explicitMapping"] =
            json!({"managed/a": {"properties": {"gone1": reference()}}});
        let lines = storage(&repo_ds);
        for key in ["a.gone1", "a.gone2"] {
            assert!(
                lines
                    .iter()
                    .any(|line| line.starts_with("STALE") && line.contains(key)),
                "{key}: {lines:?}"
            );
        }
    }

    #[test]
    fn an_explicit_mapping_is_reported_like_a_generic_one() {
        let mut repo_ds = repo(None, None);
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"] =
            json!({"properties": {"gone": reference()}});
        let lines = storage(&explicit(&repo_ds));
        assert!(
            lines
                .iter()
                .any(|line| line.starts_with("STALE") && line.contains("a.gone")),
            "{lines:?}"
        );
        let mixed = problems(&explicit(&repo(Some(reference()), None)));
        assert!(
            mixed
                .iter()
                .any(|problem| matches!(problem, Problem::Mixed { .. })),
            "{mixed:?}"
        );
    }

    #[test]
    fn a_ref_filter_miss_is_a_failure_only_on_a_mapped_end() {
        let ends = |repo_ds: &Value| {
            report(&managed(), repo_ds, "a", Some("owner"))
                .unwrap()
                .pairs
                .remove(0)
                .reverse
                .unwrap()
        };
        let generic = ends(&repo(None, None));
        let mapped = ends(&repo(Some(reference()), Some(reverse_reference())));
        assert_eq!(RefFilter::judge(&generic, true), RefFilter::Finds);
        assert_eq!(RefFilter::judge(&mapped, true), RefFilter::Finds);
        assert_eq!(RefFilter::judge(&generic, false), RefFilter::GenericLimit);
        assert!(!RefFilter::GenericLimit.is_failure());
        assert_eq!(RefFilter::judge(&mapped, false), RefFilter::MappedMiss);
        assert!(RefFilter::MappedMiss.is_failure());
        assert!(
            RefFilter::GenericLimit
                .message(&generic)
                .contains("/_refResourceId")
        );
    }

    #[test]
    fn generic_and_mapped_pairs_both_pass() {
        assert_eq!(problems(&repo(None, None)), vec![]);
        assert_eq!(
            problems(&repo(Some(reference()), Some(reverse_reference()))),
            vec![]
        );
    }

    #[test]
    fn one_mapped_end_is_mixed_whichever_end_it_is() {
        assert_eq!(
            problems(&repo(Some(reference()), None)),
            vec![Problem::Mixed {
                mapped: "a.owner".into(),
                unmapped: "b.owned".into()
            }]
        );
        assert_eq!(
            problems(&repo(None, Some(reverse_reference()))),
            vec![Problem::Mixed {
                mapped: "b.owned".into(),
                unmapped: "a.owner".into()
            }]
        );
    }

    #[test]
    fn a_reverse_reference_through_another_key_is_reported() {
        let mut stale = reverse_reference();
        stale["propertyName"] = json!("ownerOld");
        assert_eq!(
            problems(&repo(Some(reference()), Some(stale))),
            vec![Problem::MappingPartner {
                end: "b.owned".into(),
                names: "ownerOld".into(),
                expected: "owner".into(),
                via: Some("a.owner".into())
            }]
        );
    }

    #[test]
    fn a_mapping_to_an_undeclared_target_is_reported() {
        let mut moved = reference();
        moved["resourcePath"] = json!("managed/c");
        assert_eq!(
            problems(&repo(Some(moved), Some(reverse_reference()))),
            vec![Problem::MappingTarget {
                end: "a.owner".into(),
                mapped: "managed/c".into(),
                declared: vec!["managed/b".into()]
            }]
        );
    }

    #[test]
    fn two_references_are_reported() {
        let mut both = reference();
        both["resourcePath"] = json!("managed/a");
        assert_eq!(
            problems(&repo(Some(reference()), Some(both))),
            vec![Problem::MappingKinds {
                ends: "a.owner and b.owned".into(),
                kind: "reference".into()
            }]
        );
    }

    #[test]
    fn a_mapping_without_a_property_is_stale_and_a_scalar_is_not_a_reverse() {
        let mut doc = managed();
        doc["objects"][1]["schema"]["properties"]["owned"] = json!({"type": "string"});
        let mut repo_ds = repo(Some(reference()), None);
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"]["properties"]["gone"] =
            reference();
        // IDM's system relationships are mapped and never declared.
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"]["properties"]["_meta"] =
            reference();
        let report = report(&doc, &repo_ds, "a", None).unwrap();
        assert_eq!(
            report.stale,
            vec![Problem::StaleMapping {
                object: "a".into(),
                key: "gone".into()
            }]
        );
        assert_eq!(
            report.pairs[0].problems,
            vec![Problem::ReverseNotReciprocal {
                object: "b".into(),
                key: "owned".into()
            }]
        );
        assert!(!report.pairs[0].sampleable());
    }

    #[test]
    fn a_reverse_naming_this_key_but_another_target_is_not_reciprocal() {
        let mut doc = managed();
        doc["objects"][1]["schema"]["properties"]["owned"]["items"]["resourceCollection"] =
            json!([{"path": "managed/c"}]);
        let report = report(&doc, &json!({}), "a", Some("owner")).unwrap();
        assert_eq!(
            report.pairs[0].problems,
            vec![Problem::ReverseNotReciprocal {
                object: "b".into(),
                key: "owned".into()
            }]
        );
    }

    #[test]
    fn a_forward_listing_internal_role_first_still_finds_its_reverse() {
        let mut doc = managed();
        doc["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "internal/role"}, {"path": "managed/b"}]);
        let report = report(&doc, &json!({}), "a", Some("owner")).unwrap();
        assert_eq!(report.pairs[0].reverse.as_ref().unwrap().key, "owned");
        assert_eq!(report.pairs[0].problems, vec![]);
    }

    #[test]
    fn a_self_referential_pair_is_reported_once() {
        let doc = json!({"_id": "managed", "objects": [{"name": "u", "schema": {"properties": {
            "manager": {"type": "relationship", "reverseRelationship": true,
                "reversePropertyName": "reports", "resourceCollection": [{"path": "managed/u"}]},
            "reports": {"type": "array", "items": {"type": "relationship",
                "reverseRelationship": true, "reversePropertyName": "manager",
                "resourceCollection": [{"path": "managed/u"}]}}
        }}}]});
        let report = report(&doc, &json!({}), "u", None).unwrap();
        assert_eq!(report.pairs.len(), 1);
    }

    /// Sol round 6: a scalar reusing a mapped key is reported, by object and
    /// by key; and only relationship mappings count — a plain attribute
    /// mapping on a scalar is ordinary.
    #[test]
    fn a_relationship_mapping_on_a_scalar_is_reported() {
        let mut doc = managed();
        doc["objects"][0]["schema"]["properties"]["owner"] = json!({"type": "string"});
        let mut repo_ds = repo(Some(reference()), None);
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"]["properties"]["plain"] =
            json!({"type": "string", "ldapAttribute": "fr-attr-istr1"});
        let expected = vec![Problem::MappingOnScalar {
            object: "a".into(),
            key: "owner".into(),
        }];
        assert_eq!(report(&doc, &repo_ds, "a", None).unwrap().stale, expected);
        assert_eq!(
            report(&doc, &repo_ds, "a", Some("owner")).unwrap().stale,
            expected
        );
        assert!(report(&doc, &repo_ds, "a", Some("plain")).is_err());
    }

    #[test]
    fn a_retarget_is_refused_when_either_old_end_is_mapped() {
        let both = repo(Some(reference()), Some(reverse_reference()));
        let forward = repo(Some(reference()), None);
        let reverse = repo(None, Some(reverse_reference()));
        for repo_ds in [&both, &forward, &reverse] {
            let error =
                repoint_refusal(repo_ds, "a", "owner", "b", Some("owned"), "c").unwrap_err();
            assert!(error.contains("from b to c"), "{error}");
        }
        assert!(error_names(&reverse).contains("b.owned is mapped"));
        // Not a retarget, or nothing mapped: allowed.
        assert_eq!(
            repoint_refusal(&both, "a", "owner", "b", Some("owned"), "b"),
            Ok(())
        );
        assert_eq!(
            repoint_refusal(&repo(None, None), "a", "owner", "b", Some("owned"), "c"),
            Ok(())
        );
        // A reverse that was never declared is not consulted.
        assert_eq!(
            repoint_refusal(&reverse, "a", "owner", "b", None, "c"),
            Ok(())
        );
        // Mapped under explicitMapping is mapped (Astra round 8).
        for repo_ds in [&both, &forward, &reverse] {
            let error = repoint_refusal(&explicit(repo_ds), "a", "owner", "b", Some("owned"), "c")
                .unwrap_err();
            assert!(error.contains("from b to c"), "{error}");
        }
    }

    fn error_names(repo_ds: &Value) -> String {
        repoint_refusal(repo_ds, "a", "owner", "b", Some("owned"), "c").unwrap_err()
    }

    #[test]
    fn a_rename_is_refused_for_an_object_a_mapping_names_either_way() {
        let both = repo(Some(reference()), Some(reverse_reference()));
        // `a` holds a mapping, and `b.owned` points back at managed/a.
        let error = rename_refusal(&both, "a").unwrap_err();
        assert!(
            error.contains("a.owner") && error.contains("b.owned"),
            "{error}"
        );
        // Only an inbound mapping: `a` holds none of its own.
        let error = rename_refusal(&repo(None, Some(reverse_reference())), "a").unwrap_err();
        assert!(error.contains("b.owned"), "{error}");
        assert_eq!(rename_refusal(&repo(None, None), "a"), Ok(()));
        // A mapping elsewhere that names another object does not block.
        assert_eq!(
            rename_refusal(&repo(None, Some(reverse_reference())), "c"),
            Ok(())
        );
        // Readers outside `genericMapping."managed/…"` name it too (round 7):
        // an `internal/…` reverse, and an `explicitMapping` entry of its own.
        let mut outside = repo(None, None);
        outside["resourceMapping"]["genericMapping"]["internal/notification"] = json!({
            "properties": {"target": {"type": "reverseReference",
                "resourcePath": "managed/a", "propertyName": "_notifications"}}
        });
        let error = rename_refusal(&outside, "a").unwrap_err();
        assert!(
            error.contains("internal/notification.target (in genericMapping)"),
            "{error}"
        );
        let mut explicit = repo(None, None);
        explicit["resourceMapping"]["explicitMapping"] =
            json!({"managed/a": {"properties": {"owner": reference()}}});
        let error = rename_refusal(&explicit, "a").unwrap_err();
        assert!(
            error.contains("managed/a.owner (in explicitMapping)"),
            "{error}"
        );
    }

    #[test]
    fn rename_with_an_empty_per_type_entry_is_refused_in_any_section() {
        for section in ["genericMapping", "explicitMapping"] {
            let mut doc = repo(None, None);
            doc["resourceMapping"][section] =
                json!({"managed/a": super::super::storage::generated_entry("a")});
            let error = rename_refusal(&doc, "a").unwrap_err();
            assert!(error.contains("per-type entry for managed/a"), "{error}");
            assert!(error.contains(section) && error.contains("ou=a"), "{error}");
            assert_eq!(rename_refusal(&doc, "b"), Ok(()));
        }
    }

    #[test]
    fn a_delete_names_the_mappings_it_leaves() {
        let forward = repo(Some(reference()), None);
        assert_eq!(
            delete_leftovers(&forward, &[("a", "owner"), ("b", "owned")]),
            vec!["a.owner".to_string()]
        );
        assert!(delete_leftovers(&repo(None, None), &[("a", "owner")]).is_empty());
    }

    /// Astra round 4, finding 1: leftovers describe `a.old <-> b.owned`, and
    /// the pair is recreated as `a.owner <-> b.owned`. Every resourcePath still
    /// matches, so a target-only check passes; `b.owned` still reads through
    /// `old`. The control is the same recreation over leftovers that agree.
    #[test]
    fn recreating_a_pair_over_a_mapping_naming_the_old_partner_is_refused() {
        let before = json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {}}},
            {"name": "b", "schema": {"properties": {}}}
        ]});
        let mut stale = reverse_reference();
        stale["propertyName"] = json!("old");
        let error = transition_refusal(
            &[&before],
            &managed(),
            &repo(Some(reference()), Some(stale)),
        )
        .unwrap_err();
        assert!(
            error.contains("reads through old, expected owner"),
            "{error}"
        );
        assert_eq!(
            transition_refusal(
                &[&before],
                &managed(),
                &repo(Some(reference()), Some(reverse_reference()))
            ),
            Ok(())
        );
    }

    /// The measured broken state, reached through any verb: a recreated pair
    /// where only one end picks up a leftover mapping.
    #[test]
    fn a_write_that_leaves_one_end_mapped_is_refused() {
        let before = json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {}}},
            {"name": "b", "schema": {"properties": {}}}
        ]});
        let error =
            transition_refusal(&[&before], &managed(), &repo(Some(reference()), None)).unwrap_err();
        assert!(error.contains("a.owner is mapped"), "{error}");
        let error = transition_refusal(
            &[&before],
            &managed(),
            &explicit(&repo(Some(reference()), None)),
        )
        .unwrap_err();
        assert!(error.contains("a.owner is mapped"), "explicit: {error}");
        assert_eq!(
            transition_refusal(&[&before], &managed(), &json!({})),
            Ok(())
        );
    }

    /// Astra round 4, finding 2: an undo (or any whole-document write) that
    /// retargets a mapped end back is caught at the boundary, and a scalar
    /// written over a leftover relationship mapping is too.
    #[test]
    fn a_retarget_or_a_scalar_over_a_mapping_is_refused_whatever_the_verb() {
        let mapped = repo(Some(reference()), Some(reverse_reference()));
        let mut retargeted = managed();
        retargeted["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "managed/c"}]);
        let error = transition_refusal(&[&managed()], &retargeted, &mapped).unwrap_err();
        assert!(error.contains("points at managed/b"), "{error}");

        let mut scalar = managed();
        scalar["objects"][0]["schema"]["properties"]["owner"] = json!({"type": "string"});
        let error = transition_refusal(&[&managed()], &scalar, &mapped).unwrap_err();
        assert!(
            error.contains("a.owner would not be a relationship"),
            "{error}"
        );
        // Unmapped, the same scalar is fine.
        assert_eq!(
            transition_refusal(&[&managed()], &scalar, &json!({})),
            Ok(())
        );
    }

    /// Sol round 6: renaming `c` to `a` moves `c.owner -> managed/d` onto
    /// `a.owner`'s surviving mapping to managed/b. No mapping names `c`, so
    /// only a check of the resulting document sees it.
    #[test]
    fn a_rename_onto_a_name_with_contradicting_mappings_is_refused() {
        let before = json!({"_id": "managed", "objects": [
            {"name": "c", "schema": {"properties": {
                "owner": {"type": "relationship", "resourceCollection": [{"path": "managed/d"}]}
            }}},
            {"name": "d", "schema": {"properties": {}}}
        ]});
        let mut after = before.clone();
        after["objects"][0]["name"] = json!("a");
        let error =
            transition_refusal(&[&before], &after, &repo(Some(reference()), None)).unwrap_err();
        assert!(error.contains("points at managed/b"), "{error}");
        assert_eq!(transition_refusal(&[&before], &after, &json!({})), Ok(()));
    }

    /// What already disagrees is not this write's doing: an unrelated edit to
    /// a document with a pre-existing mixed pair still writes, and needs no
    /// repo.ds at all.
    #[test]
    fn existing_contradictions_and_unrelated_edits_do_not_block() {
        let mixed = repo(Some(reference()), None);
        let mut titled = managed();
        titled["objects"][0]["schema"]["properties"]["owner"]["title"] = json!("Owner");
        titled["objects"][0]["onCreate"] = json!({"type": "text/javascript", "source": "x"});
        assert!(!needs_repo_ds(&[&managed()], &titled));
        assert_eq!(transition_refusal(&[&managed()], &titled, &mixed), Ok(()));
        let mut added = managed();
        added["objects"][0]["schema"]["properties"]["note"] = json!({"type": "string"});
        assert!(needs_repo_ds(&[&managed()], &added));
        assert_eq!(transition_refusal(&[&managed()], &added, &mixed), Ok(()));
    }

    /// A pair `x.owner <-> y.owned`, both mapped as `reference` — the same
    /// diagnostic kind a new bad pair over `a`/`b` would produce.
    fn with_broken_xy(doc: &Value, repo_ds: &Value) -> (Value, Value) {
        let mut doc = doc.clone();
        let objects = doc["objects"].as_array_mut().unwrap();
        objects.push(json!({"name": "x", "schema": {"properties": {
            "owner": {"type": "relationship", "reverseRelationship": true,
                "reversePropertyName": "owned", "resourceCollection": [{"path": "managed/y"}]}}}}));
        objects.push(json!({"name": "y", "schema": {"properties": {
            "owned": {"type": "relationship", "reverseRelationship": true,
                "reversePropertyName": "owner", "resourceCollection": [{"path": "managed/x"}]}}}}));
        let mut repo_ds = repo_ds.clone();
        let generic = repo_ds["resourceMapping"]["genericMapping"]
            .as_object_mut()
            .unwrap();
        generic.insert(
            "managed/x".into(),
            json!({"properties": {"owner":
            {"type": "reference", "resourcePath": "managed/y"}}}),
        );
        generic.insert(
            "managed/y".into(),
            json!({"properties": {"owned":
            {"type": "reference", "resourcePath": "managed/x"}}}),
        );
        (doc, repo_ds)
    }

    /// Sol/Astra round 7, finding 1: an existing broken pair must not excuse
    /// a new one of the same kind. The control: the existing pair alone, with
    /// `a`/`b` already present, is not this write's doing.
    #[test]
    fn an_existing_broken_pair_does_not_excuse_a_new_one() {
        let mut both = reference();
        both["resourcePath"] = json!("managed/a");
        let repo_ds = repo(Some(reference()), Some(both));
        let empty = json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {}}},
            {"name": "b", "schema": {"properties": {}}}
        ]});
        let (before, repo_ds) = with_broken_xy(&empty, &repo_ds);
        let (after, _) = with_broken_xy(
            &managed(),
            &json!({"resourceMapping": {"genericMapping": {}}}),
        );
        let error = transition_refusal(&[&before], &after, &repo_ds).unwrap_err();
        assert!(error.contains("a.owner and b.owned"), "{error}");
        assert!(!error.contains("x.owner"), "{error}");
        let mut titled = after.clone();
        titled["objects"][0]["schema"]["properties"]["plain"]["title"] = json!("Plain");
        titled["objects"][0]["schema"]["properties"]["note"] = json!({"type": "string"});
        assert_eq!(transition_refusal(&[&after], &titled, &repo_ds), Ok(()));
    }

    /// Reordering an already-mismatched target set is not a new problem.
    #[test]
    fn reordering_a_mismatched_target_set_is_not_new() {
        let mut before = managed();
        before["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "managed/b"}, {"path": "managed/c"}]);
        let mut after = before.clone();
        after["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "managed/c"}, {"path": "managed/b"}]);
        let mut elsewhere = reference();
        elsewhere["resourcePath"] = json!("managed/d");
        let repo_ds = repo(Some(elsewhere), Some(reverse_reference()));
        assert!(needs_repo_ds(&[&before], &after));
        assert_eq!(transition_refusal(&[&before], &after, &repo_ds), Ok(()));
    }

    /// Astra round 6: the mismatch against a mapped target is identified by
    /// the declared set too. An undo moving `a.owner` from managed/c to
    /// managed/e, while repo.ds maps it to managed/d, is refused; the
    /// pre-existing c-versus-d mismatch does not excuse e-versus-d.
    #[test]
    fn replacing_a_mismatched_target_set_is_new() {
        let one_way = |target: &str| {
            json!({"_id": "managed", "objects": [
                {"name": "a", "schema": {"properties": {
                    "owner": {"type": "relationship", "resourceCollection": [{"path": target}]}
                }}}
            ]})
        };
        let mapped = json!({"resourceMapping": {"genericMapping": {"managed/a": {"properties": {
            "owner": {"type": "reference", "resourcePath": "managed/d"}}}}}});
        let (before, after) = (one_way("managed/c"), one_way("managed/e"));
        let error = transition_refusal(&[&before], &after, &mapped).unwrap_err();
        assert!(error.contains("points at managed/d"), "{error}");
        assert_eq!(transition_refusal(&[&before], &after, &json!({})), Ok(()));
    }

    /// The narrowing excuse is per end: a new end whose targets are a subset
    /// of another end's, mismatched against the same mapped path, is still
    /// new. The control writes the same document with no mapping on it.
    #[test]
    fn narrowing_is_excused_only_at_the_same_end() {
        let rel = |targets: &[&str]| {
            let collection: Vec<Value> = targets
                .iter()
                .map(|target| json!({"path": format!("managed/{target}")}))
                .collect();
            json!({"type": "relationship", "resourceCollection": collection})
        };
        let before = json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {"owner": rel(&["c", "e"])}}}
        ]});
        let after = json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {
                "owner": rel(&["c", "e"]), "other": rel(&["c"])
            }}}
        ]});
        let mapping = |keys: &[&str]| {
            let properties: serde_json::Map<String, Value> = keys
                .iter()
                .map(|key| {
                    (
                        key.to_string(),
                        json!({"type": "reference", "resourcePath": "managed/d"}),
                    )
                })
                .collect();
            json!({"resourceMapping": {"genericMapping": {"managed/a": {"properties": properties}}}})
        };
        let error =
            transition_refusal(&[&before], &after, &mapping(&["owner", "other"])).unwrap_err();
        assert!(error.contains("other"), "{error}");
        assert_eq!(
            transition_refusal(&[&before], &after, &mapping(&["owner"])),
            Ok(())
        );
    }

    /// The control for the rename rule: restoring a name repo.ds maps, from
    /// one it does not, is the known-good undo and writes.
    #[test]
    fn undoing_a_rename_onto_the_mapped_name_writes() {
        let doc = |name: &str| {
            json!({"_id": "managed", "objects": [
                {"name": name, "schema": {"properties": {
                    "owner": {"type": "relationship", "resourceCollection": [{"path": "managed/c"}]}
                }}},
                {"name": "c", "schema": {"properties": {}}}
            ]})
        };
        let mapped = json!({"resourceMapping": {"genericMapping": {"managed/b": {"properties": {
            "owner": {"type": "reference", "resourcePath": "managed/c"}}}}}});
        assert_eq!(transition_refusal(&[&doc("a")], &doc("b"), &mapped), Ok(()));
    }

    /// Sol/Astra round 7, finding 2: an undo replays a rename backwards as a
    /// whole document, never through `rename_refusal`. The boundary sees an
    /// object renamed away and refuses while repo.ds maps it. Controls: the
    /// same rename unmapped, and a plain delete of the mapped object, write.
    #[test]
    fn renaming_a_mapped_object_away_is_refused_at_the_boundary() {
        let before = json!({"_id": "managed", "objects": [
            {"name": "b", "schema": {"properties": {
                "owner": {"type": "relationship", "resourceCollection": [{"path": "managed/c"}]}
            }}},
            {"name": "c", "schema": {"properties": {}}}
        ]});
        let mut renamed = before.clone();
        renamed["objects"][0]["name"] = json!("a");
        let mapped = json!({"resourceMapping": {"genericMapping": {"managed/b": {"properties": {
            "owner": {"type": "reference", "resourcePath": "managed/c"}}}}}});
        assert!(needs_repo_ds(&[&before], &renamed));
        let error = transition_refusal(&[&before], &renamed, &mapped).unwrap_err();
        assert!(error.contains("refusing to rename b"), "{error}");
        assert_eq!(transition_refusal(&[&before], &renamed, &json!({})), Ok(()));
        let mut deleted = before.clone();
        deleted["objects"].as_array_mut().unwrap().remove(0);
        assert!(!needs_repo_ds(&[&before], &deleted));
        assert_eq!(transition_refusal(&[&before], &deleted, &mapped), Ok(()));
        // A property-less object renamed still needs the read.
        let bare = json!({"_id": "managed", "objects": [{"name": "b"}]});
        let bare_renamed = json!({"_id": "managed", "objects": [{"name": "a"}]});
        assert!(needs_repo_ds(&[&bare], &bare_renamed));
        let empty = json!({"resourceMapping": {"genericMapping": {"managed/b":
            super::super::storage::generated_entry("b")
        }}});
        assert!(transition_refusal(&[&bare], &bare_renamed, &empty).is_err());
        assert!(transition_refusal(&[&bare], &bare_renamed, &json!({})).is_ok());
    }

    /// Astra round 7, finding 3: under Q14 the boundary's own read can be
    /// stale and already hold the proposed pair. The caller's baseline is a
    /// second observation, and a contradiction absent from either is new.
    #[test]
    fn a_stale_baseline_holding_the_proposal_does_not_excuse_it() {
        let before = json!({"_id": "managed", "objects": [
            {"name": "a", "schema": {"properties": {}}},
            {"name": "b", "schema": {"properties": {}}}
        ]});
        let repo_ds = repo(Some(reference()), None);
        let stale = managed();
        assert!(!needs_repo_ds(&[&stale], &managed()));
        assert!(needs_repo_ds(&[&before, &stale], &managed()));
        assert!(needs_repo_ds(&[&stale, &before], &managed()));
        assert!(transition_refusal(&[&stale, &before], &managed(), &repo_ds).is_err());
        assert!(transition_refusal(&[&before, &stale], &managed(), &repo_ds).is_err());
        assert_eq!(
            transition_refusal(&[&stale], &managed(), &repo_ds),
            Ok(()),
            "the control: the stale read alone excuses it"
        );
    }

    /// Two targets both missing the named reverse are two findings.
    #[test]
    fn each_unresolved_target_is_its_own_finding() {
        let mut doc = managed();
        doc["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "managed/c"}, {"path": "managed/d"}]);
        doc["objects"].as_array_mut().unwrap().extend([
            json!({"name": "c", "schema": {"properties": {}}}),
            json!({"name": "d", "schema": {"properties": {}}}),
        ]);
        let found = report(&doc, &json!({}), "a", None).unwrap();
        let missing: Vec<&Problem> = found
            .pairs
            .iter()
            .flat_map(|pair| &pair.problems)
            .filter(|problem| matches!(problem, Problem::ReverseMissing { .. }))
            .collect();
        assert_eq!(missing.len(), 2, "{found:?}");
    }

    /// Only `_meta`/`_notifications`, and only absent, are exempt: an
    /// underscored custom key or a system key declared as a scalar is not.
    #[test]
    fn only_absent_system_relationships_are_exempt() {
        let mut doc = managed();
        let props = &mut doc["objects"][0]["schema"]["properties"];
        props["_owner"] = json!({"type": "string"});
        let mapping = json!({"type": "reference", "resourcePath": "managed/b"});
        let mut repo_ds = repo(None, None);
        repo_ds["resourceMapping"]["genericMapping"]["managed/a"] = json!({"properties": {
            "_meta": mapping, "_notifications": mapping, "_owner": mapping, "_gone": mapping}});
        let stale = report(&doc, &repo_ds, "a", None).unwrap().stale;
        assert_eq!(
            stale,
            vec![
                Problem::StaleMapping {
                    object: "a".into(),
                    key: "_gone".into()
                },
                Problem::MappingOnScalar {
                    object: "a".into(),
                    key: "_owner".into()
                },
            ]
        );
        doc["objects"][0]["schema"]["properties"]["_meta"] = json!({"type": "string"});
        let stale = report(&doc, &repo_ds, "a", None).unwrap().stale;
        assert!(
            stale.contains(&Problem::MappingOnScalar {
                object: "a".into(),
                key: "_meta".into()
            }),
            "{stale:?}"
        );
    }

    #[test]
    fn links_read_from_one_object_or_an_array() {
        let one = json!({"_id": "a1", "owner": {"_refResourceCollection": "managed/b",
            "_refResourceId": "b1", "_refProperties": {"_id": "e1"}}});
        let many = json!({"_id": "b1", "owned": [{"_refResourceCollection": "managed/a",
            "_refResourceId": "a1", "_refProperties": {"_id": "e1"}}]});
        assert_eq!(links_of(&one, "owner").unwrap()[0].to_id, "b1");
        assert_eq!(
            links_of(&many, "owned").unwrap()[0].edge_id.as_deref(),
            Some("e1")
        );
        assert!(
            links_of(&json!({"_id": "a2", "owner": null}), "owner")
                .unwrap()
                .is_empty()
        );
        assert!(links_of(&json!({"_id": "a3"}), "owner").unwrap().is_empty());
    }

    /// Sol round 6: what does not decode is an error, never an empty sample.
    #[test]
    fn a_link_that_does_not_decode_is_an_error() {
        let partial = json!({"_id": "a1", "owner": [{"_refResourceId": "b1"}]});
        assert!(
            links_of(&partial, "owner")
                .unwrap_err()
                .contains("without _refResourceCollection")
        );
        assert!(links_of(&json!({"_id": "a1", "owner": "b1"}), "owner").is_err());
        assert!(links_of(&json!({"owner": []}), "owner").is_err());
    }

    #[test]
    fn a_link_resolves_only_with_the_same_edge_id() {
        let link = |from: &str, to: &str, edge: &str| Link {
            from_id: from.into(),
            to_collection: "managed/x".into(),
            to_id: to.into(),
            edge_id: Some(edge.into()),
        };
        let near = link("a1", "b1", "e1");
        assert_eq!(
            judge(&near, "managed/x", Some(&[link("b1", "a1", "e1")])),
            LinkOutcome::Resolved
        );
        assert_eq!(
            judge(&near, "managed/x", Some(&[link("b1", "a1", "e2")])),
            LinkOutcome::EdgeDiffers {
                far_edges: vec!["e2".into()]
            }
        );
        assert_eq!(
            judge(&near, "managed/x", Some(&[link("b1", "a9", "e1")])),
            LinkOutcome::Missing
        );
        assert_eq!(
            judge(&near, "managed/x", None),
            LinkOutcome::FarRecordMissing
        );
    }

    /// Astra round 4: same record id, same edge id, but the far link names
    /// another collection — it does not point back at this record.
    #[test]
    fn a_link_back_to_another_collection_does_not_resolve() {
        let near = Link {
            from_id: "123".into(),
            to_collection: "managed/b".into(),
            to_id: "456".into(),
            edge_id: Some("e".into()),
        };
        let far = Link {
            from_id: "456".into(),
            to_collection: "managed/c".into(),
            to_id: "123".into(),
            edge_id: Some("e".into()),
        };
        assert_eq!(
            judge(&near, "managed/a", Some(std::slice::from_ref(&far))),
            LinkOutcome::Missing
        );
        let far = Link {
            to_collection: "managed/a".into(),
            ..far
        };
        assert_eq!(
            judge(&near, "managed/a", Some(&[far])),
            LinkOutcome::Resolved
        );
    }

    /// Astra round 4: every managed target is checked, and a target outside
    /// `config/managed` is neither a pass nor a failure.
    #[test]
    fn every_managed_target_is_checked_and_external_ones_are_unchecked() {
        let mut doc = managed();
        doc["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "managed/b"}, {"path": "managed/c"}, {"path": "internal/role"}]);
        doc["objects"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name": "c", "schema": {"properties": {}}}));
        let checked = super::report(&doc, &json!({}), "a", Some("owner")).unwrap();
        assert_eq!(checked.pairs.len(), 2);
        assert_eq!(checked.pairs[0].problems, vec![]);
        assert_eq!(
            checked.pairs[0].unchecked,
            vec!["internal/role".to_string()]
        );
        assert_eq!(
            checked.pairs[1].problems,
            vec![Problem::ReverseMissing {
                object: "c".into(),
                key: "owned".into()
            }]
        );
        // A forward whose only target is external has nothing to fail.
        doc["objects"][0]["schema"]["properties"]["owner"]["resourceCollection"] =
            json!([{"path": "internal/role"}]);
        let checked = super::report(&doc, &json!({}), "a", Some("owner")).unwrap();
        assert_eq!(checked.pairs.len(), 1);
        assert_eq!(checked.pairs[0].problems, vec![]);
        assert_eq!(
            checked.pairs[0].unchecked,
            vec!["internal/role".to_string()]
        );
    }
}
