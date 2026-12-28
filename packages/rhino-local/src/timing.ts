/**
 * Opt-in phase timing. Set `AIC_SCRIPT_TESTER_TIMING` to a file path to write
 * JSON lines and run `aic-script-tester-timing <file>` to summarise them.
 * Off by default: when the variable is unset no job asks the JVM for timing.
 *
 * Pooled spawn, borrow and discard rows share a JVM's `jvmId`. Under the
 * package's Vitest setup every row names its test file in `file`, relative to the project: a pooled `spawn` names the file it
 * was started for, a `pool-discard` the last file to hold the JVM.
 * Rows (`type`):
 * - `spawn`: a JVM process from start to its ready line (`spawnToReadyMs`);
 *   `pooled` says whether the shared pool started it.
 * - `pool-discard`: why the pool removed a JVM from circulation.
 * - `borrow`: a transport connecting to a pooled JVM until it is usable
 *   (`readyMs`). Overlapping leases sharing an open transport add no borrow.
 * - `job`: one eval on one lane. Node fields: `lineBytes` (the job line as
 *   written), `sourceBytes` and `sourcesShipped` (prelude and library texts
 *   carried on that line rather than named by hash), `stringifyMs`,
 *   `roundTripMs` (write until response), `transportMs` (round trip less the
 *   JVM's own total). JVM fields are under `jvm`: `totalMs`, `readerDecodeMs`,
 *   `setupMs`, `preludeCompileMs`/`preludeExecMs`,
 *   `preambleCompileMs`/`preambleExecMs` (the seed is parsed here),
 *   `libraryCompileMs`/`libraryLoaderExecMs`/`libraryLoads`,
 *   `subjectCompileMs`/`subjectExecMs`, `harvestMs`, `hostWaitMs`/`hostCalls`,
 *   `cacheHits`/`cacheMisses` (compiled-script cache; `subjectCacheHits`/
 *   `subjectCacheMisses` for the subject alone, `preamble…` for the preamble). Exec phases include any
 *   library module bodies and host-call waits that ran inside them. A phase
 *   that started is recorded even when it threw or timed out; one that did
 *   not happen is absent. Module bodies and the harvest are bracketed by the
 *   runtime itself: `moduleBodyMs` (outermost bodies; a body that requires
 *   another contains it) with `moduleBodyRuns`, `moduleBodies` (each library
 *   id's self time, which sum to `moduleBodyMs`), `harvestMs`/`harvestRuns`,
 *   and `subjectOwnMs`: subject execution less the module bodies and harvest
 *   inside it. An ordinary case's harvest runs inside `subjectExecMs`; a
 *   journey-bridge job's runs after it.
 *   `emulationFault` is true when the response carried an emulation failure
 *   (a harness fault, missing behaviour, a protocol error or a timeout) —
 *   `outcome` alone says "ok" for a run whose script caught the refusal —
 *   and `faultIds` lists the harness-fault ids it named. A `validateCase`
 *   refusal, including one from `defineCase`, is a job row too
 *   (`outcome: "protocol_error"`, no `jvm` block). `runCase` validates
 *   through that same call and does not write a second row.
 * - `publish`: the emulation runner sending a worker's failure-audit delta
 *   to the main process (on every job start and end, and at file
 *   boundaries): `publishMs`, and the send's size as `failures` (entries new
 *   or changed since the last acknowledged send, plus those not yet
 *   acknowledged; the whole audit under AIC_SCRIPT_TESTER_AUDIT_SNAPSHOTS=1),
 *   `outstanding` and `packs` (task results re-sent with it). Only under the
 *   package's Vitest runner.
 *
 * A job row's `sourceName` is the case, test, or step name when the harness
 * set one, and the script's compile name for a direct eval. The compile name
 * stays on the JVM job either way, so the cache key and stack traces still
 * name the script file.
 *
 * Every worker appends to the same file; each line is one `appendFileSync`,
 * which Linux and macOS keep whole for lines this size. Rows carry source
 * names and library ids; `aic-script-tester-timing --share` summarises with
 * those replaced by salted hashes.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { buildIdentity } from "./paths.ts";
import { projectRoot } from "./project.ts";

export const TIMING_ENV = "AIC_SCRIPT_TESTER_TIMING";

let warned = false;

// On globalThis, because the setup file and the tests may load this module twice.
const TEST_FILE = Symbol.for("rhino-local.timing.test-file");

/** Name the test file this worker is running, for the rows it writes. */
export function setTimingFile(path: string | undefined): void {
  if (path !== undefined) (globalThis as Record<symbol, unknown>)[TEST_FILE] = timingName(path);
}

/** A test file as the rows name it. */
export const timingName = (path: string): string => relative(projectRoot(), path);

export function timingFile(): string | undefined {
  return (globalThis as Record<symbol, unknown>)[TEST_FILE] as string | undefined;
}

/** The file rows go to, or `undefined` when timing is off. Read per call, so a test can set it. */
export function timingPath(): string | undefined {
  const path = process.env[TIMING_ENV];
  return path === undefined || path === "" ? undefined : path;
}

export function recordTiming(row: { type: "spawn" | "borrow" | "job" | "publish" | "pool-discard" } & Record<string, unknown>): void {
  const path = timingPath();
  if (path === undefined) return;
  const file = timingFile();
  try {
    appendFileSync(path, `${JSON.stringify({ ...(file === undefined ? {} : { file }), ...row, at: Date.now(), pid: process.pid })}\n`);
  } catch (error) {
    if (!warned) {
      warned = true;
      process.stderr.write(`rhino-local: cannot write ${TIMING_ENV} file ${path}: ${String(error)}\n`);
    }
  }
}

/** Milliseconds since a `performance.now()` reading, to three places. */
export function since(start: number): number {
  return Math.round((performance.now() - start) * 1000) / 1000;
}

export interface TimingSummaryRow {
  field: string;
  n: number;
  sum: number;
  p50: number;
  p90: number;
  max: number;
}

export interface TimingSummary {
  /** `<version> (<commit>[-dirty])`, or `<version> (commit unknown)` from a checkout. */
  harness: string;
  jobs: number;
  /** Jobs whose response carried an emulation failure (`emulationFault` rows). */
  faultedJobs: number;
  spawns: number;
  /** Spawns no pool made: a test's own `RhinoRunner.spawn()`, or a lease with the pool off. */
  unpooledSpawns: number;
  borrows: number;
  /** JVMs the pool removed from circulation, by reason, most first. */
  discards: { reason: string; jvms: number }[];
  /** Test files that a JVM was started for or that last held a discarded one. Hashed by `--share`. */
  files: { file: string; spawns: number; unpooledSpawns: number; discards: number }[];
  /** Audit publishes by the emulation runner (`publish` rows). */
  publishes: number;
  /** Jobs whose line carried at least one source text. */
  jobsShippingSources: number;
  /** Per numeric field, over the rows that have it (`jvm.*` for JVM phases). */
  fields: TimingSummaryRow[];
  /** Module-body self time per library id (`jvm.moduleBodies`), largest sum first. */
  libraries: TimingSummaryRow[];
  /** Per job `sourceName`: `jvm.totalMs` over that source's jobs, largest sum first. */
  sources: TimingSummaryRow[];
  /** Fault ids named by job rows (`faultIds`), including case-validation refusals. Not hashed by `--share`. */
  faults: { id: string; jobs: number }[];
}

export interface TimingSummaryOptions {
  /**
   * Replace every library id, source name and test file with a salted hash, for a
   * summary that can leave the project. The salt is random unless given, so
   * one summary is consistent within itself but a short or guessable name
   * cannot be looked up by hashing candidates.
   */
  share?: { salt?: string };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}

function rows(values: Map<string, number[]>): TimingSummaryRow[] {
  return [...values.entries()].map(([field, list]) => {
    const sorted = [...list].sort((a, b) => a - b);
    const sum = Math.round(list.reduce((a, b) => a + b, 0) * 1000) / 1000;
    return { field, n: list.length, sum, p50: percentile(sorted, 50), p90: percentile(sorted, 90), max: sorted[sorted.length - 1] as number };
  });
}

function collector(): { values: Map<string, number[]>; add: (field: string, value: unknown) => void } {
  const values = new Map<string, number[]>();
  const add = (field: string, value: unknown): void => {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    const list = values.get(field) ?? [];
    list.push(value);
    values.set(field, list);
  };
  return { values, add };
}

/** Summarises the rows of a timing file (one JSON object per line). */
export function summarizeTiming(text: string, options: TimingSummaryOptions = {}): TimingSummary {
  const salt = options.share === undefined ? undefined : options.share.salt ?? randomBytes(16).toString("hex");
  const name = (kind: string, raw: string): string =>
    salt === undefined ? raw : `${kind}-${createHash("sha256").update(`${salt}\0${raw}`).digest("hex").slice(0, 12)}`;
  const fields = collector();
  const libraries = collector();
  const sources = collector();
  const discards = new Map<string, number>();
  const files = new Map<string, { spawns: number; unpooledSpawns: number; discards: number }>();
  const count = (row: Record<string, unknown>, ...what: ("spawns" | "unpooledSpawns" | "discards")[]): void => {
    if (typeof row.file !== "string") return;
    const file = files.get(row.file) ?? { spawns: 0, unpooledSpawns: 0, discards: 0 };
    for (const one of what) file[one]++;
    files.set(row.file, file);
  };
  let jobs = 0, faultedJobs = 0, spawns = 0, unpooledSpawns = 0, borrows = 0, publishes = 0, jobsShippingSources = 0;
  const faultJobs = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as Record<string, unknown>;
    const prefix = `${String(row.type)}.`;
    if (row.type === "spawn") {
      spawns++;
      if (row.pooled === false) unpooledSpawns++;
      count(row, "spawns", ...(row.pooled === false ? ["unpooledSpawns" as const] : []));
    }
    if (row.type === "pool-discard") {
      discards.set(String(row.reason), (discards.get(String(row.reason)) ?? 0) + 1);
      count(row, "discards");
    }
    if (row.type === "borrow") borrows++;
    if (row.type === "publish") publishes++;
    if (row.type === "job") {
      jobs++;
      if (typeof row.sourcesShipped === "number" && row.sourcesShipped > 0) jobsShippingSources++;
      if (row.emulationFault === true) faultedJobs++;
      if (Array.isArray(row.faultIds)) {
        for (const id of row.faultIds) {
          if (typeof id === "string") faultJobs.set(id, (faultJobs.get(id) ?? 0) + 1);
        }
      }
    }
    const jvm = row.jvm !== null && typeof row.jvm === "object" ? (row.jvm as Record<string, unknown>) : undefined;
    if (row.type === "job" && typeof row.sourceName === "string") sources.add(name("source", row.sourceName), jvm?.totalMs);
    for (const [key, value] of Object.entries(row)) {
      if (key === "at" || key === "pid") continue;
      if (key === "jvm" && jvm !== undefined) {
        for (const [k, v] of Object.entries(jvm)) {
          if (k === "moduleBodies" && v !== null && typeof v === "object") {
            for (const [id, ms] of Object.entries(v)) libraries.add(name("library", id), ms);
          } else fields.add(`jvm.${k}`, v);
        }
      } else fields.add(prefix + key, value);
    }
  }
  const bySum = (a: TimingSummaryRow, b: TimingSummaryRow): number => b.sum - a.sum || a.field.localeCompare(b.field);
  return {
    harness: buildIdentity,
    jobs, faultedJobs, spawns, unpooledSpawns, borrows, publishes, jobsShippingSources,
    discards: [...discards].map(([reason, jvms]) => ({ reason, jvms })).sort((a, b) => b.jvms - a.jvms || a.reason.localeCompare(b.reason)),
    files: [...files].map(([file, counts]) => ({ file: name("file", file), ...counts }))
      .sort((a, b) => b.spawns + b.discards - a.spawns - a.discards || a.file.localeCompare(b.file)),
    fields: rows(fields.values).sort((a, b) => a.field.localeCompare(b.field)),
    libraries: rows(libraries.values).sort(bySum),
    sources: rows(sources.values).sort(bySum),
    faults: [...faultJobs.entries()].map(([id, count]) => ({ id, jobs: count })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  };
}

export function formatTimingSummary(summary: TimingSummary, top = 20): string {
  const lines = [
    summary.harness,
    `jobs ${summary.jobs} (${summary.jobsShippingSources} shipped source text, ${summary.faultedJobs} with an emulation fault), spawns ${summary.spawns} (${summary.unpooledSpawns} outside the pool), borrows ${summary.borrows}, publishes ${summary.publishes}`,
    ...(summary.discards.length === 0 ? [] : [`pool discards ${summary.discards.map(({ reason, jvms }) => `${jvms} (${reason})`).join(", ")}`]),
    ...(summary.faults.length === 0 ? [] : [`faults ${summary.faults.map((fault) => `${fault.id} ${fault.jobs}`).join(", ")}`]),
  ];
  const num = (v: number, w: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(3)).padStart(w);
  const table = (title: string, list: TimingSummaryRow[]): void => {
    lines.push("", [title.padEnd(32), "n".padStart(7), "sum".padStart(12), "p50".padStart(10), "p90".padStart(10), "max".padStart(10)].join(" "));
    for (const r of list)
      lines.push([r.field.padEnd(32), num(r.n, 7), num(r.sum, 12), num(r.p50, 10), num(r.p90, 10), num(r.max, 10)].join(" "));
  };
  if (summary.files.length > 0) {
    lines.push("", ["JVMs started for or dropped after".padEnd(60), "spawns".padStart(8), "unpooled".padStart(9), "discards".padStart(9)].join(" "));
    for (const f of summary.files.slice(0, top)) lines.push([f.file.padEnd(60), num(f.spawns, 8), num(f.unpooledSpawns, 9), num(f.discards, 9)].join(" "));
  }
  table("field", summary.fields);
  if (summary.libraries.length > 0) table(`library module body (self, top ${top})`, summary.libraries.slice(0, top));
  if (summary.sources.length > 0) table(`source jvm.totalMs (top ${top})`, summary.sources.slice(0, top));
  return `${lines.join("\n")}\n`;
}
