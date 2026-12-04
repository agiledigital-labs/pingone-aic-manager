/**
 * What a deploy by promotion writes, and when. This is the ONE place the shape and the timing
 * live; change it here when a capture says otherwise.
 *
 * MEASURED (docs/api/08-logs.md "Promotions: what a deploy between environments logs", and
 * docs/api/23-promotion.md "The write cycle"): a promotion writes no per-object record. It writes
 *  - `environment-access`: one `PROMOTION-ACCESS-OUTCOME` per call of the promotion API: lock
 *    (`POST …/environment/promotion/lock`), promote (`POST …/promote`, the body is not logged),
 *    unlock (`DELETE …/lock/<promotionId>`), each 202 / SUCCESS, and many status `GET`s of
 *    `…/promote` and `…/lock/state` while a step runs. `userId` is a bare uuid, `transactionId`
 *    `<uuid>/0`, `request.detail.auth_type` `bearer_token`, the user agent a browser's.
 *  - the "Restart workloads" step: rolling restarts a few minutes apart over about a quarter of an
 *    hour. Per AM pod a burst of raw Tomcat startup lines on `am-core` (logger
 *    `org.apache.catalina.startup.VersionLoggerListener`) and `AM-BOOT-JSON-UPDATED` on `am-config`
 *    (component "Boot Json", objectId "boot.json", empty `runAs`, no `userId`); per IDM pod a burst
 *    of `org.forgerock.openidm.config.installer.JSONConfigInstaller` `setConfig` lines on `idm-core`.
 *
 * The sequence modelled is the console's usual run, as 08-logs gives it: lock, dry-run promote,
 * unlock, lock, promote, and then the unlock that releases the second lock (the closing unlock is
 * not verified on a real tenant, but a lock has to be released). Step durations are 23-promotion's
 * table: a lock about 3¼ min, a dry run about 8½, an unlock about 3¼; a real promotion was "not
 * timed; well inside 45 min", so its stages before "Restart workloads" are an invented six minutes
 * and its restarts the measured quarter of an hour.
 *
 * NOT measured, invented here: the number of pods (3 AM and 3 IDM, restarted alternately, which
 * is only one way to roll them), the gaps between a person's clicks, the poll interval's exact
 * spread (10-20 s), the text of each Tomcat and `setConfig` line (their shape, not their content,
 * is what the docs give), how many `AM-BOOT-JSON-UPDATED` records make "a group", the `_id` and
 * `trackingIds` of every record, whether `statusCode` is a string here as it is on `am-access`,
 * and the client address.
 */
import type { LogRecord } from "../logs/record.ts";
import { coreRecords, IdmCallClock, envelope, httpRequest, isoMillis, type Payload } from "./records.ts";
import { Rng } from "./rng.ts";

/** The stages a control panel sees while a promotion runs (`deploying.stage`). */
export type PromotionStage = "locking" | "dry-run" | "unlocking" | "promoting" | "restarting-workloads";

/** A group of records written at one virtual time, with what the deploy is doing from then on. */
export type PromotionStep = {
  readonly ns: bigint;
  readonly stage: PromotionStage;
  readonly records: readonly LogRecord[];
  /**
   * `switch`: the new definitions go live now. `done`: the promotion has ended (it is the last
   * step). Absent for the rest.
   */
  readonly effect?: "switch" | "done";
};

export type PromotionPlan = {
  /** In time order. */
  readonly steps: readonly PromotionStep[];
  /** When the new definitions start serving: the last AM pod's restart finishing. */
  readonly switchNs: bigint;
  /** When the closing unlock has settled. */
  readonly endNs: bigint;
};

export type PromotionAt = {
  /** The click that starts the deploy. */
  readonly ns: bigint;
  readonly seed: string | number;
  readonly deployNo: number;
  /** `https://host` or empty, as the tenant records the URL. */
  readonly origin: string;
  /** Default 3 each. */
  readonly amPods?: number;
  readonly idmPods?: number;
};

/** The principal: a bare uuid (the docs' placeholder admin; `deploy-records.ts` uses the same). */
const PRINCIPAL = "a0000001-0000-4000-8000-000000000001";
const CLIENT = { ip: "192.0.2.10", userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" };
const API = "/environment/promotion";

/** Virtual durations in seconds (23-promotion's table; see the header for what is invented). */
export const TIMING = {
  lock: 195,
  dryRun: 510,
  unlock: 195,
  /** A real promotion's stages before "Restart workloads" (invented). */
  beforeRestart: 360,
  /** Between one pod's restart and the next, alternating AM and IDM. */
  podGap: 150,
  /** After the last restart, the promotion-gate reset (invented). */
  afterRestart: 90,
} as const;

const sec = (n: number): bigint => BigInt(Math.round(n * 1000)) * 1_000_000n;

const TOMCAT_LINES: readonly string[] = [
  "Server version name:   Apache Tomcat/10.1.0",
  "Server built:          Jan 1 2026 00:00:00 UTC",
  "Server version number: 10.1.0.0",
  "OS Name:               Linux",
  "OS Version:            6.1.0",
  "Architecture:          amd64",
  "Java Home:             /opt/java/openjdk",
  "JVM Version:           21.0.0+0",
  "JVM Vendor:            Example Vendor",
  "CATALINA_BASE:         /usr/local/tomcat",
  "CATALINA_HOME:         /usr/local/tomcat",
  "Command line argument: -Xmx2g",
];

const IDM_CONFIGS: readonly string[] = [
  "managed",
  "sync",
  "router",
  "authentication",
  "policy",
  "audit",
  "endpoint/example",
  "ui/themerealm",
  "script",
  "schedule/example",
  "notification",
  "repo.ds",
];

type Pod = { readonly kind: "am" | "idm"; readonly index: number };

/** AM and IDM pods alternately, AM first, until both run out. */
function rollOrder(am: number, idm: number): Pod[] {
  const out: Pod[] = [];
  for (let i = 0; i < Math.max(am, idm); i++) {
    if (i < am) out.push({ kind: "am", index: i });
    if (i < idm) out.push({ kind: "idm", index: i });
  }
  return out;
}

/** `dd-MMM-yyyy HH:mm:ss.SSS` in UTC, as Tomcat's own log formatter writes it. */
function tomcatTime(ns: bigint): string {
  const d = new Date(Number(ns / 1_000_000n));
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()] as string;
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${p(d.getUTCDate())}-${mon}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}

/**
 * The records and timeline of one deploy by promotion started at `at.ns`. Deterministic in `seed`
 * and `deployNo`. Every record is stamped after `at.ns`, and the steps are in time order.
 */
export function promotionPlan(at: PromotionAt): PromotionPlan {
  const rng = Rng.derive(at.seed, "promotion", at.deployNo);
  const steps: PromotionStep[] = [];
  const idmCalls = new IdmCallClock(true);
  const amPods = at.amPods ?? 3;
  const idmPods = at.idmPods ?? 3;
  if (amPods < 1 || idmPods < 1) throw new Error("a promotion restarts at least one AM and one IDM pod");

  const apiRecord = (ns: bigint, method: "GET" | "POST" | "DELETE", path: string, accepted: boolean): LogRecord => {
    const uuid = rng.uuid();
    const payload: Payload = {
      _id: `${uuid}-${1_000_000 + rng.below(1_000_000)}`,
      client: { ip: CLIENT.ip },
      eventName: "PROMOTION-ACCESS-OUTCOME",
      http: { request: httpRequest({ origin: at.origin, path, method, query: {}, ip: CLIENT.ip, userAgent: CLIENT.userAgent }) },
      level: "INFO",
      request: { detail: { auth_type: "bearer_token" } },
      response: {
        elapsedTime: accepted ? 40 + rng.below(160) : 3 + rng.below(30),
        elapsedTimeUnits: "MILLISECONDS",
        status: "SUCCESS",
        statusCode: accepted ? "202" : "200",
      },
      source: "audit",
      timestamp: isoMillis(ns),
      topic: "access",
      trackingIds: [`${uuid}-${1_000_000 + rng.below(1_000_000)}`],
      transactionId: `${uuid}/0`,
      userId: PRINCIPAL,
    };
    return envelope("environment-access", ns, payload);
  };

  const add = (ns: bigint, stage: PromotionStage, records: LogRecord[], effect?: "switch" | "done"): void => {
    steps.push({ ns, stage, records, ...(effect === undefined ? {} : { effect }) });
  };

  /** The console polls the promotion status and the lock state every 10-20 s while a step runs. */
  const polls = (from: bigint, until: bigint, stage: PromotionStage): void => {
    let t = from + sec(rng.between(10, 20));
    while (t < until) {
      add(t, stage, [apiRecord(t, "GET", `${API}/promote`, false), apiRecord(t + 250_000_000n, "GET", `${API}/lock/state`, false)]);
      t += sec(rng.between(10, 20));
    }
  };

  const jitter = (s: number): bigint => sec(s * rng.between(0.95, 1.05));
  const gap = (): bigint => sec(rng.between(15, 40));
  const review = (): bigint => sec(rng.between(45, 120));

  let t = at.ns + 1_000_000n;
  const lock = (stage: PromotionStage): string => {
    const id = rng.uuid();
    add(t, stage, [apiRecord(t, "POST", `${API}/lock`, true)]);
    const settled = t + jitter(TIMING.lock);
    polls(t, settled, stage);
    t = settled;
    return id;
  };
  const unlock = (id: string): void => {
    add(t, "unlocking", [apiRecord(t, "DELETE", `${API}/lock/${id}`, true)]);
    const end = t + jitter(TIMING.unlock);
    polls(t, end, "unlocking");
    t = end;
  };

  // 1. Lock, then a dry run inside that lock, then unlock.
  const first = lock("locking");
  t += gap();
  add(t, "dry-run", [apiRecord(t, "POST", `${API}/promote`, true)]);
  const dryEnd = t + jitter(TIMING.dryRun);
  polls(t, dryEnd, "dry-run");
  t = dryEnd + gap();
  unlock(first);

  // 2. Someone reads the dry run's report, then locks again and promotes for real.
  t += review();
  const second = lock("locking");
  t += gap();
  add(t, "promoting", [apiRecord(t, "POST", `${API}/promote`, true)]);
  const promoted = t;
  const restartAt = promoted + jitter(TIMING.beforeRestart);
  polls(promoted, restartAt, "promoting");

  // 3. "Restart workloads": the pods one after another, the status polled throughout.
  const order = rollOrder(amPods, idmPods);
  let lastAm = -1;
  let switchNs = restartAt;
  let restartEnd = restartAt;
  let start = restartAt;
  for (const pod of order) {
    if (pod !== order[0]) start += sec(TIMING.podGap * rng.between(0.85, 1.15));
    if (pod.kind === "am") {
      const lines = TOMCAT_LINES.map((text, i): LogRecord => {
        const ns = start + BigInt(i) * 90_000_000n;
        return envelope("am-core", ns, `${tomcatTime(ns)} INFO [main] org.apache.catalina.startup.VersionLoggerListener.log ${text}`);
      });
      add(start, "restarting-workloads", lines);
      // The pod is up, and AM rewrites its boot configuration, some seconds later.
      const up = start + sec(rng.between(25, 40));
      const uuid = rng.uuid();
      const boot = [0, 1].map(
        (i): LogRecord =>
          envelope("am-config", up + BigInt(i) * 600_000_000n, {
            _id: `${uuid}-${i}`,
            component: "Boot Json",
            eventName: "AM-BOOT-JSON-UPDATED",
            level: "INFO",
            objectId: "boot.json",
            runAs: "",
            source: "audit",
            timestamp: isoMillis(up + BigInt(i) * 600_000_000n),
            topic: "config",
            trackingIds: [`${uuid}-${1_000_000 + i}`],
            transactionId: `${uuid}/0`,
          }),
      );
      lastAm = steps.length;
      add(up, "restarting-workloads", boot);
      switchNs = up;
      restartEnd = up > restartEnd ? up : restartEnd;
    } else {
      const n = 10 + rng.below(8);
      const planned = Array.from({ length: n }, (_, i) => ({
        ns: start + sec(i * rng.between(0.3, 0.9)),
        message: `setConfig ${IDM_CONFIGS[i % IDM_CONFIGS.length] as string}`,
      })).sort((a, b) => a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0);
      const lines = planned.flatMap(({ ns, message }) =>
        coreRecords({
          source: "idm-core",
          ns,
          level: "INFO",
          logger: "org.forgerock.openidm.config.installer.JSONConfigInstaller",
          method: "setConfig",
          message,
          thread: "fileinstall-/opt/openidm/conf",
        }, idmCalls),
      );
      add(start, "restarting-workloads", lines);
      const done = start + sec(n);
      restartEnd = done > restartEnd ? done : restartEnd;
    }
  }
  const last = steps[lastAm];
  if (last === undefined) throw new Error("no AM pod restarted");
  steps[lastAm] = { ...last, effect: "switch" };
  polls(restartAt, restartEnd, "restarting-workloads");

  // 4. The promotion-gate reset, then the unlock that releases the second lock.
  const promotionEnd = restartEnd + jitter(TIMING.afterRestart);
  polls(restartEnd, promotionEnd, "promoting");
  t = promotionEnd + gap();
  unlock(second);
  add(t, "unlocking", [], "done");

  // Stable by time: equal times keep the order they were added in.
  const sorted = steps.map((s, i) => ({ s, i })).sort((a, b) => (a.s.ns === b.s.ns ? a.i - b.i : a.s.ns < b.s.ns ? -1 : 1)).map((x) => x.s);
  return { steps: sorted, switchNs, endNs: t };
}
