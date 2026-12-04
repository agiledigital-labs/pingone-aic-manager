/**
 * The demo traffic driver: runs a traffic mix against a `JourneyEmulator`
 * (journeys executed for real, the engine's HttpMock answering as the mix says)
 * into a `LogSink`, on the shared clock.
 *
 * Scheduling is by virtual time. Each journey tree and each non-journey
 * request has its own Poisson arrival stream, with the rate of the virtual hour
 * it is in. An event runs when the clock reaches its time, up to `concurrency`
 * at once. When the clock is already past an event's time the driver is behind:
 * it runs the event at once, stamps it with its scheduled time (so the records
 * are what an on-time run would have written), and reports how far behind it
 * was and for which journeys.
 *
 * Determinism: every random draw comes from a stream keyed by the seed and the
 * thing it is for (a tree and journey number, a request kind and number, a
 * break), never from a shared sequence, and every record's timestamp comes from
 * the schedule, never from the wall clock. Same seed, same records, however
 * the real-time execution interleaves.
 *
 * Seeded users: before the first event, every person a mix journey gives a
 * `users.records` entry is written to the IDM emulator (`options.idm`) with
 * `PUT managed/<object>/<userId>`, once per person however many journeys name
 * them. A failed write stops the start.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { JourneyConfig } from "../journey/config.ts";
import type { WireCallback } from "../journey/callbacks.ts";
import type { JourneyEmulator, JourneyOptions } from "../journey/engine.ts";
import type { AuthenticateRequest, HttpMock } from "../journey/types.ts";
import type { RestRequest, RestResult } from "../idm/types.ts";
import type { Clock } from "../logs/clock.ts";
import type { LogRecord, LogSink } from "../logs/record.ts";
import { address } from "./cidr.ts";
import { deployRecords, type Change } from "./deploy-records.ts";
import { promotionPlan, type PromotionStep } from "./promotion-records.ts";
import { type Issues, type IssueView, type IssueWindow } from "./issues.ts";
import { DeployError, type Deployed, type Deployments } from "./projects.ts";
import { endpointEffect, fill, inWindow, nodeFails, templateVoice, type Break } from "./breaks.ts";
import type { EngineSettings } from "./load.ts";
import { ratePerHour, type RequestExtras, type JourneySpec, type Mix, type Network, type RequestSpec, type RetryPolicy } from "./mix.ts";
import { person, personalise, seedPlan, type Person, type SeedEntry } from "./seed.ts";
import { keyedUnit, Rng } from "./rng.ts";
import { amAccessAttempt, amAccessOutcome, coreRecords, IdmCallClock, idmAccess, type Where } from "./records.ts";

const HOUR_NS = 3_600_000_000_000n;
const SECOND_NS = 1_000_000_000n;

/** Waits on the clock. */
export type Pacer = {
  nowNs(): bigint;
  /** Resolves once virtual time reaches `t`, or as soon as `wake` settles. */
  waitUntil(t: bigint, wake: Promise<unknown>): Promise<void>;
};

/** Real-time pacing against a (virtual) clock, polling at most every `maxSleepMs`. */
export function clockPacer(clock: Clock, maxSleepMs = 40): Pacer {
  let anchor: { virtual: bigint; real: number } | undefined;
  let rate = 1;
  return {
    nowNs: () => clock.nowNs(),
    waitUntil(t, wake) {
      // One subscription to `wake` for the whole wait, and a timer chain rather than a
      // `Promise.race` per poll: each race subscribed to `wake` again, and every losing reaction
      // stayed pending until the wait ended (about two million in a one-day gap).
      return new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        let settled = false;
        const settle = (error?: { readonly cause: unknown }): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error === undefined) resolve();
          else reject(error.cause);
        };
        wake.then(
          () => settle(),
          (cause: unknown) => settle({ cause }),
        );
        const poll = (): void => {
          if (settled) return;
          try {
            const now = clock.nowNs();
            if (now >= t) return settle();
            const real = performance.now();
            if (anchor === undefined) anchor = { virtual: now, real };
            else if (real - anchor.real > 200) rate = Math.max(1e-6, Number(now - anchor.virtual) / 1e6 / (real - anchor.real));
            const ms = Math.min(maxSleepMs, Math.max(1, Number(t - now) / 1e6 / rate));
            timer = setTimeout(poll, ms);
          } catch (cause) {
            settle({ cause });
          }
        };
        poll();
      });
    },
  };
}

/** A manual clock that jumps to whatever it is asked to wait for. For tests and flat-out runs. */
export function manualPacer(start: bigint): Pacer & { set(t: bigint): void } {
  let now = start;
  return {
    nowNs: () => now,
    set(t) {
      now = t;
    },
    waitUntil(t) {
      if (t > now) now = t;
      return Promise.resolve();
    },
  };
}

class Heap<T> {
  readonly #items: T[] = [];
  readonly #before: (a: T, b: T) => boolean;
  constructor(before: (a: T, b: T) => boolean) {
    this.#before = before;
  }
  get size(): number {
    return this.#items.length;
  }
  peek(): T | undefined {
    return this.#items[0];
  }
  push(item: T): void {
    const a = this.#items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.#before(a[i] as T, a[p] as T)) break;
      [a[i], a[p]] = [a[p] as T, a[i] as T];
      i = p;
    }
  }
  pop(): T | undefined {
    const a = this.#items;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0 && last !== undefined) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.#before(a[l] as T, a[m] as T)) m = l;
        if (r < a.length && this.#before(a[r] as T, a[m] as T)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m] as T, a[i] as T];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Poisson arrivals from a rate that is constant within each virtual hour. A gap is at least one
 * nanosecond, so no arrival lands on the instant a stream starts (the handoff instant). A stream
 * with no end never retires while some hour ahead has a positive rate, however sparse; it ends
 * only after `IDLE_HORIZON_NS` of consecutive zero-rate hours, which is what stops a rate that is
 * zero for ever from spinning. Once a call has searched `LOOKAHEAD_HOURS` hours it returns
 * `{ resumeAt }` at the next positive-rate hour instead of drawing there (a zero-rate run past
 * that point is bounded by the idle horizon, so a call searches at most twice the lookahead).
 * So a positive rate too sparse to arrive soon (1e-12 an hour) neither blocks the caller nor
 * retires; the driver schedules the resume as an event. Exported for its test only.
 */
/** How long a run of zero-rate hours lasts before a stream with no end is retired. */
const IDLE_HORIZON_NS = 400n * 24n * HOUR_NS;
/** How many hours one `next` call searches before handing back where to resume. */
const LOOKAHEAD_HOURS = 400 * 24;

export class Arrivals {
  #cursor: bigint;
  readonly #end: bigint | undefined;
  readonly #rng: Rng;
  readonly #rate: (t: bigint) => number;
  /** Where the current run of zero-rate hours began; undefined while the rate is positive. */
  #idleFrom: bigint | undefined;

  constructor(rng: Rng, rate: (t: bigint) => number, start: bigint, end?: bigint) {
    this.#rng = rng;
    this.#rate = rate;
    this.#cursor = start;
    this.#end = end;
  }

  next(): bigint | { readonly resumeAt: bigint } | undefined {
    for (let hours = 0; ; hours++) {
      if (this.#end !== undefined && this.#cursor >= this.#end) return undefined;
      const perHour = this.#rate(this.#cursor);
      const hourEnd = (this.#cursor / HOUR_NS + 1n) * HOUR_NS;
      // Zero-rate hours are not cut off by the lookahead: the idle horizon bounds them, and a
      // stream idle at the boundary must retire now rather than come back in 400 days to do so.
      if (!(perHour > 0)) {
        this.#idleFrom ??= this.#cursor;
        if (this.#cursor - this.#idleFrom >= IDLE_HORIZON_NS) return undefined;
        this.#cursor = hourEnd;
        continue;
      }
      if (hours >= LOOKAHEAD_HOURS) return { resumeAt: this.#cursor };
      this.#idleFrom = undefined;
      const gap = BigInt(Math.max(1, Math.round(this.#rng.exponential(perHour / Number(HOUR_NS)))));
      const at = this.#cursor + gap;
      if (at < hourEnd) {
        this.#cursor = at;
        return this.#end !== undefined && at >= this.#end ? undefined : at;
      }
      this.#cursor = hourEnd;
    }
  }
}

/**
 * One wait's wakeup: settles on abort or when any task in flight settles. The abort listener is
 * removed by `dispose` once the wait is over, so a run that waits many times does not accumulate
 * listeners or reactions on a promise that only settles at the end of the run; the reactions on the
 * tasks go when the tasks settle.
 */
function wakeup(
  signal: AbortSignal | undefined,
  inflight: ReadonlySet<Promise<unknown>>,
  pokes: Set<() => void>,
): { promise: Promise<void>; dispose: () => void } {
  let wake!: () => void;
  const promise = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const onAbort = (): void => wake();
  pokes.add(wake);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted === true) wake();
  for (const task of inflight) task.then(onAbort, onAbort);
  return {
    promise,
    dispose: () => {
      pokes.delete(wake);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

type Ev = {
  readonly t: bigint;
  /** Tie-break keys: stream, item, step. Unique, so order never depends on insertion order. */
  readonly k1: number;
  readonly k2: number;
  readonly k3: number;
  /** What the lag report calls it. */
  readonly tag: string;
  /** A stream's lookahead resume: not traffic, so it is left out of the lag report. */
  readonly resume?: true;
  readonly run: () => void | Promise<void>;
};

const before = (a: Ev, b: Ev): boolean =>
  a.t !== b.t ? a.t < b.t : a.k1 !== b.k1 ? a.k1 < b.k1 : a.k2 !== b.k2 ? a.k2 < b.k2 : a.k3 < b.k3;

export type DriverOptions = {
  readonly mix: Mix;
  readonly config: JourneyConfig;
  /**
   * Builds an engine with the options given, on `config`: the journey definitions live when the
   * journey starts (`options.config`, unless `deployments` has changed them). One per journey.
   */
  readonly makeEngine: (options: JourneyOptions, config: JourneyConfig) => JourneyEmulator;
  /** Tenant settings every engine is given (the journeys file's `engine`). */
  readonly engine?: EngineSettings;
  /**
   * Where seeded users are written: the IDM the engines read. Required when the mix seeds any.
   * Seeding runs inside `withIds` with a source derived from the run seed, so whatever IDM draws
   * while writing them (a seeded password's encoded body) is the same on every run.
   */
  readonly idm?: { request(request: RestRequest): Promise<RestResult>; withIds<T>(ids: () => string, fn: () => T): T };
  readonly sink: LogSink;
  readonly pacer: Pacer;
  readonly seed: string | number;
  readonly breaks?: readonly Break[];
  /** Faults a presenter toggles live; see `issues.ts`. */
  readonly issues?: Issues;
  /** Journey definitions that change while running; see `projects.ts`. Without it `config`, `engine` and `mix` are fixed. */
  readonly deployments?: Deployments;
  /** Multiplies every base rate (journeys and requests, not breaks). Default 1. */
  readonly scale?: number;
  /** Journeys in flight at once. Default 8. */
  readonly concurrency?: number;
  /** A journey that is still asking for callbacks after this many round trips stops. Default 12. */
  readonly maxRoundTrips?: number;
  /** Virtual lag past which the driver counts itself behind. Default 30 s. */
  readonly lagWarnNs?: bigint;
  readonly onBehind?: (info: { lagNs: bigint; tag: string }) => void;
  readonly onError?: (error: unknown, tag: string) => void;
};

export type LagReport = { maxNs: bigint; over: number; events: number };

/** One tree's finished journeys and what its answers did. */
export type TreeReport = {
  started: number;
  retries: number;
  succeeded: number;
  failed: number;
  abandoned: number;
  brokenByEndpoint: number;
  errored: number;
  erroredByStatus: Record<string, number>;
  /** Answers drawn, by label. */
  answers: Record<string, number>;
  /**
   * Rounds where a positional fill's length differed from the number of callbacks, by round (0
   * is the first callback response, as `steps[0]`). Not an error: a page can change shape.
   */
  fillMismatch: Record<string, number>;
  /** Finished retry attempts that never received a NameCallback matching the login prompt. */
  retryLoginPromptMisses: number;
};

export type Report = {
  fromNs: bigint;
  /** Virtual time the run reached. */
  toNs: bigint;
  realMs: number;
  journeys: {
    started: number;
    /** Retry attempts started, included in `started`. */
    retries: number;
    retryLoginPromptMisses: number;
    succeeded: number;
    failed: number;
    abandoned: number;
    /** Ended by an endpoint break's HTTP 500. */
    brokenByEndpoint: number;
    /** The engine answered 400, 500 or 501 (see `engineErrors`). */
    errored: number;
    /** `errored` by HTTP status: a 501 is behaviour the emulator does not model. */
    erroredByStatus: Record<string, number>;
  };
  journeysByTree: Record<string, number>;
  /** Started and finished journeys, answers and callback diagnostics, by tree. */
  byTree: Record<string, TreeReport>;
  /** Users written to IDM before the run, and how long it took (real time). */
  seeded: { users: number; ms: number };
  requests: number;
  answers: Record<string, number>;
  records: { total: number; bySource: Record<string, number> };
  unmockedHttp: Record<string, number>;
  engineErrors: Record<string, number>;
  /** Overall and per journey tree or request name. */
  lag: { overall: LagReport; byTag: Record<string, LagReport> };
  /** True when any event ran later than `lagWarnNs` after its scheduled time. */
  behind: boolean;
  journeysPerRealSecond: number;
  recordsPerRealSecond: number;
};

class CountingSink implements LogSink {
  total = 0;
  readonly bySource: Record<string, number> = {};
  readonly #inner: LogSink;
  constructor(inner: LogSink) {
    this.#inner = inner;
  }
  emit(record: LogRecord): void {
    this.total += 1;
    this.bySource[record.source] = (this.bySource[record.source] ?? 0) + 1;
    this.#inner.emit(record);
  }
}

const ENGINE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(\d+)$/;

/**
 * The engine numbers its record ids from a random instance uuid. Swap that
 * prefix for the journey's own, derived from the seed, so a seed fixes the
 * records. `_id`, `trackingIds` and a session record's `objectId` (which is
 * the tracking id) carry it.
 */
function stableIds(inner: LogSink, uuid: string): LogSink {
  const swap = (v: unknown): unknown => {
    const m = typeof v === "string" ? ENGINE_ID.exec(v) : null;
    return m === null ? v : `${uuid}-${m[1]}`;
  };
  return {
    emit(record) {
      const p = record.payload;
      if (typeof p === "string") return inner.emit(record);
      const out: Record<string, unknown> = { ...p };
      if ("_id" in out) out["_id"] = swap(out["_id"]);
      if ("objectId" in out) out["objectId"] = swap(out["objectId"]);
      if (Array.isArray(out["trackingIds"])) out["trackingIds"] = out["trackingIds"].map(swap);
      inner.emit({ ...record, payload: out });
    },
  };
}

function networkPick(networks: readonly Network[], rng: Rng): string {
  const n = networks[rng.weighted(networks.map((x) => x.share))] as Network;
  return address(n.cidr, rng);
}

type Visitor = {
  readonly user: Person;
  readonly ip: string;
  readonly userAgent: string;
  /** The handle supplied to the configured login prompt, including literal fills. */
  submittedName?: string;
};

type Retry = {
  readonly visitor: Visitor;
  readonly attempt: number;
  readonly remaining: number;
  readonly policy: RetryPolicy;
};

type Journey = {
  readonly treeIdx: number;
  readonly idx: number;
  readonly spec: JourneySpec;
  readonly key: string;
  readonly visitor: Visitor;
  readonly policy: RetryPolicy;
  readonly retry: Retry | undefined;
  readonly rng: Rng;
  readonly engine: JourneyEmulator;
  /** What the engine's `now`, `latencyMs` and `failAt` read: the request being run. */
  readonly run: { t0: bigint; k: number; elapsedMs: number; extraMs: number };
  readonly uuid: string;
  /** Counter for the ids of records the driver itself writes (an endpoint-failed request). */
  failId: number;
  /** The mix's request extras with the user's placeholders filled: the same on every round. */
  readonly extras: RequestExtras;
  /** Index of the callback response the journey stops at, or -1. */
  readonly abandonAt: number;
  authId: string | undefined;
  sawLoginPrompt: boolean;
  callbacks: unknown;
  round: number;
  /** Callback responses received so far. */
  received: number;
};

export class Driver {
  readonly #o: DriverOptions;
  readonly #sink: CountingSink;
  readonly #idmCalls = new IdmCallClock();
  readonly #breaks: readonly Break[];
  readonly #scale: number;
  readonly #queue: Heap<Ev> = new Heap<Ev>(before);
  readonly #seed: string | number;
  readonly #realm: string;
  readonly #origin: string;
  readonly #trees: string[];
  readonly #inflight = new Set<Promise<void>>();
  /** Wakes the run loop's wait, for an event pushed while it waits (an issue switched on). */
  readonly #pokes = new Set<() => void>();
  #merged: { readonly issues: readonly Break[]; readonly all: readonly Break[] } | undefined;
  #nextStream = 2_000_000;
  /** Windows whose arrival stream is still arming. */
  readonly #streams = new Set<number>();
  #deploys = 0;
  #lastLagNs = 0n;
  #report: Report;
  #lag: { overall: LagReport; byTag: Map<string, LagReport> };
  #lastBehindCall = 0;
  readonly #concurrency: number;
  readonly #seeds: readonly SeedEntry[];
  #seeded: { users: number; ms: number } | undefined;

  constructor(options: DriverOptions) {
    this.#o = options;
    this.#seed = options.seed;
    this.#sink = new CountingSink(options.sink);
    this.#breaks = options.breaks ?? [];
    this.#scale = options.scale ?? 1;
    this.#realm = options.mix.tenant.realm ?? options.config.realm;
    this.#origin = options.mix.tenant.host === undefined ? "" : `https://${options.mix.tenant.host}`;
    this.#trees = Object.keys(options.mix.journeys);
    const initial = this.#deployed();
    options.issues?.baselines(initial.mix);
    const missing = this.#trees.filter((t) => initial.config.tree(t) === undefined);
    if (missing.length > 0) {
      throw new Error(`the mix names journeys the journeys file does not define: ${missing.map((m) => JSON.stringify(m)).join(", ")}`);
    }
    if (this.#realm !== options.config.realm) {
      throw new Error(`mix realm ${JSON.stringify(this.#realm)} differs from the journeys' realm ${JSON.stringify(options.config.realm)}`);
    }
    if (!(this.#scale > 0) || !Number.isFinite(this.#scale)) throw new Error("scale must be a positive number");
    this.#concurrency = options.concurrency ?? 8;
    if (!Number.isSafeInteger(this.#concurrency) || this.#concurrency < 1)
      throw new Error(`concurrency must be a positive integer, not ${String(options.concurrency)}`);
    this.#seeds = seedPlan(
      this.#trees.map((tree) => options.mix.journeys[tree] as JourneySpec),
      this.#realm,
    ).entries;
    if (this.#seeds.length > 0 && options.idm === undefined) throw new Error("the mix seeds users, so the driver needs the IDM to write them to");
    // One engine with the settings alone, so a setting the engine refuses stops the start here
    // instead of failing every journey of the run as an engine error.
    options.makeEngine({ ...initial.engine }, initial.config);
    this.#report = this.#blank(0n);
    this.#lag = { overall: { maxNs: 0n, over: 0, events: 0 }, byTag: new Map() };
  }

  /** What is live: the deployed definitions, or the fixed ones. */
  #deployed(): Deployed {
    return this.#o.deployments?.current() ?? { config: this.#o.config, engine: this.#o.engine ?? {}, mix: this.#o.mix };
  }

  /** The static breaks and every window of every break-kind issue. */
  #allBreaks(): readonly Break[] {
    const dynamic = this.#o.issues?.breaks();
    if (dynamic === undefined || dynamic.length === 0) return this.#breaks;
    if (this.#merged?.issues !== dynamic) this.#merged = { issues: dynamic, all: [...this.#breaks, ...dynamic] };
    return this.#merged.all;
  }

  #poke(): void {
    for (const wake of [...this.#pokes]) wake();
  }

  /** The issues and deployments this driver carries, for the control server. */
  get issues(): Issues | undefined {
    return this.#o.issues;
  }

  issueView(now: bigint): IssueView[] {
    return this.#o.issues?.view(now, this.#deployed().mix) ?? [];
  }
  get deployments(): Deployments | undefined {
    return this.#o.deployments;
  }

  /** Records written so far (cheap; `report()` copies the whole report). */
  get recordCount(): number {
    return this.#sink.total;
  }

  /** How late the last event ran, in virtual nanoseconds (0 when on time). Unlike the report's max, it falls back. */
  get currentLagNs(): bigint {
    return this.#lastLagNs;
  }

  /** The pacer's virtual now. */
  nowNs(): bigint {
    return this.#o.pacer.nowNs();
  }

  /**
   * Turns issue `name` on or off at the virtual now (`forNs`: on for that long). A surge or template
   * issue starts its arrival stream now. Throws on an unknown name or when the driver has no issues.
   */
  setIssue(name: string, on: boolean, forNs?: bigint, rate?: number): void {
    const issues = this.#o.issues;
    if (issues === undefined || issues.def(name) === undefined) throw new Error(`no issue named ${JSON.stringify(name)}`);
    const now = this.#o.pacer.nowNs();
    const window = issues.set(name, on, now, forNs, rate);
    if (window !== undefined) this.#startIssueStream(window, now);
    this.#poke();
  }

  /**
   * Deploys `state` of `project` at the virtual now. In `rest` mode it is live at once and the
   * config-change records the tenant would write are stamped from now (`deploy-records.ts`). In
   * `promotion` mode (unless the state is already current) it starts a promotion
   * (`promotion-records.ts`): its records are scheduled over the next virtual minutes, the new
   * state goes live at `promotion.switchNs`, and until `promotion.endNs` any other deploy is
   * refused. Journeys that start after the state is live use the new definitions; those in flight
   * finish on the ones they began with. Throws `DeployError` ("busy" while a promotion runs).
   */
  deploy(project: string, state: unknown): { from: number; to: number; changes: Change[]; promotion?: { switchNs: bigint; endNs: bigint } } {
    const deployments = this.#o.deployments;
    if (deployments === undefined) throw new DeployError("unknown", "no projects are loaded");
    const now = this.#o.pacer.nowNs();
    const validateMix = (mix: Mix): void => { this.#o.issues?.baselines(mix); };
    if (deployments.modeOf(project) === "promotion") {
      const plan = promotionPlan({ ns: now, seed: this.#seed, deployNo: this.#deploys, origin: this.#origin });
      const first = plan.steps[0] as PromotionStep;
      const result = deployments.beginPromotion(project, state, now, first.stage, validateMix);
      if (!deployments.promoting) return result;
      this.#deploys++;
      const stream = this.#nextStream++;
      for (const [i, step] of plan.steps.entries()) {
        this.#push({
          t: step.ns,
          k1: stream,
          k2: i,
          k3: 0,
          tag: "promotion",
          run: () => {
            deployments.setStage(step.stage);
            for (const r of step.records) this.#sink.emit(r);
            if (step.effect === "switch") deployments.switchLive(step.ns);
            if (step.effect === "done") deployments.finishPromotion();
          },
        });
      }
      this.#poke();
      return { ...result, promotion: { switchNs: plan.switchNs, endNs: plan.endNs } };
    }
    const result = deployments.deploy(project, state, now, validateMix);
    if (result.changes.length > 0) {
      const records = deployRecords(result.changes, {
        ns: now,
        seed: this.#seed,
        deployNo: this.#deploys++,
        realm: this.#realm,
        origin: this.#origin,
      });
      for (const r of records) this.#sink.emit(r);
    }
    this.#poke();
    return result;
  }

  #blank(from: bigint): Report {
    return {
      fromNs: from,
      toNs: from,
      realMs: 0,
      journeys: { started: 0, retries: 0, retryLoginPromptMisses: 0, succeeded: 0, failed: 0, abandoned: 0, brokenByEndpoint: 0, errored: 0, erroredByStatus: {} },
      journeysByTree: {},
      byTree: {},
      seeded: this.#seeded ?? { users: 0, ms: 0 },
      requests: 0,
      answers: {},
      records: { total: 0, bySource: {} },
      unmockedHttp: {},
      engineErrors: {},
      lag: { overall: { maxNs: 0n, over: 0, events: 0 }, byTag: {} },
      behind: false,
      journeysPerRealSecond: 0,
      recordsPerRealSecond: 0,
    };
  }

  /** A snapshot of the counters so far. */
  report(): Report {
    const r = this.#report;
    return {
      ...r,
      journeys: { ...r.journeys, erroredByStatus: { ...r.journeys.erroredByStatus } },
      byTree: structuredClone(r.byTree),
      records: { total: this.#sink.total, bySource: { ...this.#sink.bySource } },
      lag: { overall: { ...this.#lag.overall }, byTag: Object.fromEntries([...this.#lag.byTag].map(([k, v]) => [k, { ...v }])) },
      behind: this.#lag.overall.over > 0,
    };
  }

  /**
   * Seeds users, then runs from the pacer's now until virtual time `until` (forever when absent,
   * until `signal` aborts), then waits for events in flight.
   */
  async run(options: { until?: bigint; signal?: AbortSignal } = {}): Promise<Report> {
    // After seeding, which takes real time: a start taken before it stamps the first events late.
    await this.#seedUsers();
    const start = this.#o.pacer.nowNs();
    this.#report = this.#blank(start);
    this.#schedule(start, options.until);
    const real0 = performance.now();
    const concurrency = this.#concurrency;
    const signal = options.signal;
    // A journey can add async-local keys before its first await. Restore the
    // driver's frame after dispatch so later events never inherit those keys.
    const dispatch = AsyncLocalStorage.snapshot();
    while (options.signal?.aborted !== true) {
      const head = this.#queue.peek();
      if (head === undefined || (options.until !== undefined && head.t >= options.until)) {
        if (this.#inflight.size === 0) break;
        await Promise.race(this.#inflight);
        continue;
      }
      const now = this.#o.pacer.nowNs();
      if (head.t > now) {
        const wake = wakeup(signal, this.#inflight, this.#pokes);
        try {
          await this.#o.pacer.waitUntil(head.t, wake.promise);
        } finally {
          wake.dispose();
        }
        continue;
      }
      if (this.#inflight.size >= concurrency) {
        const wake = wakeup(signal, this.#inflight, this.#pokes);
        try {
          await wake.promise;
        } finally {
          wake.dispose();
        }
        continue;
      }
      this.#queue.pop();
      // Runtime JUL calls reserve synchronously at or after the scheduled event time.
      this.#idmCalls.discardBefore(head.t);
      if (head.resume !== true) this.#noteLag(now - head.t, head.tag);
      // An arrival arms the next arrival before yielding. Do that before the pacer can
      // advance to a later event (such as a retry already in the queue).
      const task = dispatch(async () => head.run())
        .catch((error: unknown) => {
          this.#o.onError?.(error, head.tag);
          this.#report.engineErrors[`task ${head.tag}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200)] =
            (this.#report.engineErrors[`task ${head.tag}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200)] ?? 0) + 1;
        })
        .finally(() => this.#inflight.delete(task));
      this.#inflight.add(task);
    }
    await Promise.all(this.#inflight);
    const out = this.report();
    out.toNs = options.until ?? this.#o.pacer.nowNs();
    out.realMs = performance.now() - real0;
    const seconds = Math.max(1e-9, out.realMs / 1000);
    out.journeysPerRealSecond = out.journeys.started / seconds;
    out.recordsPerRealSecond = out.records.total / seconds;
    return out;
  }

  /** Writes every seeded person to IDM, once per driver. A failed write throws, naming the person. */
  async #seedUsers(): Promise<void> {
    if (this.#seeded !== undefined) return;
    if (this.#seeds.length === 0) {
      this.#seeded = { users: 0, ms: 0 };
      return;
    }
    const idm = this.#o.idm as NonNullable<DriverOptions["idm"]>;
    const real0 = performance.now();
    const ids = Rng.derive(this.#seed, "idm-seed");
    await idm.withIds(() => ids.uuid(), () => this.#writeSeeds(idm));
    this.#seeded = { users: this.#seeds.length, ms: performance.now() - real0 };
  }

  async #writeSeeds(idm: NonNullable<DriverOptions["idm"]>): Promise<void> {
    for (const { object, person: p, record, tree } of this.#seeds) {
      const path = `managed/${object}/${p.userId}`;
      const result = await idm.request({ method: "PUT", path, body: record });
      if (result.status < 200 || result.status > 299) {
        const message = (result.body as { message?: unknown } | null)?.message;
        throw new Error(
          `seeding ${p.username} (${path}, from journey ${JSON.stringify(tree)}): IDM answered ${result.status}` +
            `${typeof message === "string" ? `: ${message}` : ""}`,
        );
      }
    }
  }

  #tree(tree: string): TreeReport {
    let entry = this.#report.byTree[tree];
    if (entry === undefined) {
      entry = { started: 0, retries: 0, succeeded: 0, failed: 0, abandoned: 0, brokenByEndpoint: 0, errored: 0, erroredByStatus: {}, answers: {}, fillMismatch: {}, retryLoginPromptMisses: 0 };
      this.#report.byTree[tree] = entry;
    }
    return entry;
  }

  #noteLag(lagNs: bigint, tag: string): void {
    const lag = lagNs > 0n ? lagNs : 0n;
    this.#lastLagNs = lag;
    const warn = this.#o.lagWarnNs ?? 30n * SECOND_NS;
    for (const entry of [this.#lag.overall, this.#tagLag(tag)]) {
      entry.events += 1;
      if (lag > entry.maxNs) entry.maxNs = lag;
      if (lag > warn) entry.over += 1;
    }
    if (lag > warn && this.#o.onBehind !== undefined && performance.now() - this.#lastBehindCall > 10_000) {
      this.#lastBehindCall = performance.now();
      this.#o.onBehind({ lagNs: lag, tag });
    }
  }

  #tagLag(tag: string): LagReport {
    let entry = this.#lag.byTag.get(tag);
    if (entry === undefined) {
      entry = { maxNs: 0n, over: 0, events: 0 };
      this.#lag.byTag.set(tag, entry);
    }
    return entry;
  }

  #push(ev: Ev): void {
    this.#queue.push(ev);
  }

  /** Seeds every arrival stream. */
  #schedule(start: bigint, until: bigint | undefined): void {
    const mix = this.#o.mix;
    let stream = 0;
    for (const [treeIdx, tree] of this.#trees.entries()) {
      const arrivals = new Arrivals(
        Rng.derive(this.#seed, "arrivals", "journey", tree),
        (t) => ratePerHour((this.#deployed().mix.journeys[tree] as JourneySpec).rate, t) * this.#scale,
        start,
        until,
      );
      this.#stream(arrivals, stream++, tree, (idx, t) => this.#startJourney(treeIdx, tree, idx, t));
    }
    for (const [reqIdx, spec] of mix.requests.entries()) {
      const arrivals = new Arrivals(Rng.derive(this.#seed, "arrivals", "request", spec.name), (t) => ratePerHour(spec.rate, t) * this.#scale, start, until);
      this.#stream(arrivals, stream++, spec.name, (idx, t) => this.#request(reqIdx, spec, idx, t));
    }
    for (const b of this.#breaks) {
      if (b.kind !== "surge" && b.kind !== "template") continue;
      const k1 = stream++;
      const from = b.from > start ? b.from : start;
      const to = until !== undefined && until < b.to ? until : b.to;
      if (from >= to) continue;
      const arrivals = new Arrivals(Rng.derive(this.#seed, "arrivals", "break", b.index), () => b.perHour, from, to);
      this.#stream(arrivals, k1, `break ${b.index} (${b.kind})`, (idx, t) => {
        if (b.kind === "surge") this.#surge(b, idx, t, b.network);
        else this.#template(b, idx, t);
      });
    }
  }

  /**
   * Arms one arrival stream: each arrival's event arms the next before it fires. A lookahead resume
   * is an event that only arms again, keyed `k3: -1` so it can never tie with an arrival.
   */
  #stream(arrivals: Arrivals, k1: number, tag: string, fire: (idx: number, t: bigint) => void | Promise<void>, end?: { at: () => bigint; done: () => void }): void {
    let n = 0;
    const arm = (): void => {
      const next = arrivals.next();
      // A stream for an issue window ends when the window does (read now: it may have closed since).
      if (next === undefined || (end !== undefined && (typeof next === "bigint" ? next : next.resumeAt) >= end.at())) {
        end?.done();
        return;
      }
      if (typeof next !== "bigint") {
        this.#push({ t: next.resumeAt, k1, k2: n, k3: -1, tag, resume: true, run: arm });
        return;
      }
      const idx = n++;
      this.#push({
        t: next,
        k1,
        k2: idx,
        k3: 0,
        tag,
        run: () => {
          arm();
          return fire(idx, next);
        },
      });
    };
    arm();
  }

  /**
   * The arrival stream of a surge or template issue switched on at `now`: from `now` until its
   * window closes (which may be later than now by the time an arrival is due).
   */
  #startIssueStream(window: IssueWindow, now: bigint): void {
    const issues = this.#o.issues as Issues;
    const b = issues.breakOf(window);
    if (b === undefined || (b.kind !== "surge" && b.kind !== "template")) return;
    if (this.#streams.has(window.seq)) return; // still arming: a longer window needs no second stream
    this.#streams.add(window.seq);
    const perHour = b.perHour;
    const arrivals = new Arrivals(Rng.derive(this.#seed, "arrivals", "issue", window.seq), () => perHour, now);
    this.#stream(
      arrivals,
      this.#nextStream++,
      `issue ${window.seq} (${b.kind})`,
      (idx, t) => {
        // Only inside the window as it stands: it may have been closed early since this was queued.
        if (t >= window.to) return;
        if (b.kind === "surge") this.#surge(b, idx, t, b.network);
        else this.#template(b, idx, t);
      },
      { at: () => window.to, done: () => this.#streams.delete(window.seq) },
    );
  }

  // ---- journeys ----------------------------------------------------------

  #startJourney(treeIdx: number, tree: string, idx: number, t: bigint, retry?: Retry): Promise<void> {
    // The definitions live now: a deploy later does not reach this journey, which keeps these.
    const live = this.#deployed();
    const spec = live.mix.journeys[tree] as JourneySpec;
    const labels = retry === undefined ? [spec.tree, idx] : [spec.tree, idx, "retry", retry.attempt];
    const rng = Rng.derive(this.#seed, "journey", ...labels);
    const httpRng = Rng.derive(this.#seed, "http", ...labels);
    const uuid = rng.uuid();
    const visitor = retry?.visitor ?? {
      ip: networkPick(spec.networks, rng),
      userAgent: rng.pick(spec.userAgents),
      user: person(spec.users, rng.below(spec.users.count)),
    };
    const abandonAt = rng.unit() < spec.abandon && spec.steps.length > 0 ? rng.below(spec.steps.length) : -1;
    const key = retry === undefined ? `${spec.tree}.${idx}` : JSON.stringify(labels);
    const run = { t0: 0n, k: 0, elapsedMs: 0, extraMs: 0 };
    let httpCalls = 0;
    const http: HttpMock = (url) => {
      // An issue on this URL wins over the mix's rule while its window covers the request's time.
      const rule = spec.http.find((r) => r.match.test(url));
      const issue = this.#o.issues?.httpEffect(url, run.t0, rule);
      if (issue !== undefined) {
        const draw = keyedUnit(this.#seed, "issue-http", issue.seq, key, httpCalls++);
        run.extraMs += issue.addLatencyMs;
        if (issue.rate === undefined) {
          const target = draw * issue.responses.reduce((a, x) => a + x.share, 0);
          let acc = 0;
          const r = issue.responses.find((x) => (acc += x.share) > target) ?? issue.responses.at(-1);
          return r === undefined ? { status: 404, body: null } : { status: r.status, ...(r.body === undefined ? {} : { body: r.body as never }) };
        }
        if (draw < issue.rate) {
          const { status, body } = issue.failure;
          return { status, ...(body === undefined ? {} : { body: body as never }) };
        }
      }
      const mixed = rule?.responses;
      const responses = issue?.rate === undefined ? mixed : mixed?.filter((r) => r.status < 400 && r.share > 0);
      if (responses === undefined || responses.length === 0) {
        this.#report.unmockedHttp[url] = (this.#report.unmockedHttp[url] ?? 0) + 1;
        return { status: 404, body: null };
      }
      const r = responses[httpRng.weighted(responses.map((x) => x.share))];
      return r === undefined ? { status: 404, body: null } : { status: r.status, ...(r.body === undefined ? {} : { body: r.body as never }) };
    };
    const engine = this.#o.makeEngine({
      ...live.engine,
      http,
      logSink: stableIds(this.#sink, uuid),
      // Records are stamped from the schedule: the request's time, a hundred microseconds apart.
      now: () => run.t0 + BigInt(run.k++) * 100_000n,
      ...(this.#origin === "" ? {} : { origin: this.#origin }),
      latencyMs: () => run.elapsedMs + run.extraMs,
      failAt: ({ nodeId }) => nodeFails(this.#allBreaks(), this.#seed, run.t0, nodeId, key),
      // Created users get ids from the journey's own stream, so they do not depend on concurrency.
      idmIds: ((ids) => () => ids.uuid())(Rng.derive(this.#seed, "idm-id", ...labels)),
    }, live.config);
    const own = (m: Readonly<Record<string, string>>): Record<string, string> =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k, personalise(v, visitor.user)]));
    const extras: RequestExtras = { headers: own(spec.request.headers), query: own(spec.request.query), cookies: own(spec.request.cookies) };
    const j: Journey = { treeIdx, idx, spec, key, visitor, policy: retry?.policy ?? live.mix.retries, retry, rng, engine, run, uuid, failId: 5_000_000, extras, abandonAt, authId: undefined, sawLoginPrompt: false, callbacks: undefined, round: 0, received: 0 };
    this.#report.journeys.started += 1;
    this.#report.journeysByTree[spec.tree] = (this.#report.journeysByTree[spec.tree] ?? 0) + 1;
    const tally = this.#tree(spec.tree);
    tally.started += 1;
    if (retry !== undefined) {
      this.#report.journeys.retries += 1;
      tally.retries += 1;
    }
    return this.#journeyStep(j, t);
  }

  #retry(j: Journey, completedAt: bigint): void {
    const attempt = (j.retry?.attempt ?? 0) + 1;
    const rng = Rng.derive(this.#seed, "retry", j.spec.tree, j.idx, attempt);
    const remaining = j.retry?.remaining ?? rng.weighted(j.policy.weights);
    if (remaining === 0) return;
    const delayNs = BigInt(Math.round(rng.between(...j.policy.delaySeconds) * 1e9));
    const next = completedAt + delayNs;
    const retry: Retry = { visitor: j.visitor, attempt, remaining: remaining - 1, policy: j.policy };
    this.#push({
      t: next, k1: 1_000_000 + j.treeIdx, k2: j.idx, k3: 0, tag: j.spec.tree,
      run: () => this.#startJourney(j.treeIdx, j.spec.tree, j.idx, next, retry),
    });
  }

  #noteRetryLoginPrompt(j: Journey, tally: TreeReport): void {
    if (j.retry !== undefined && !j.sawLoginPrompt) {
      tally.retryLoginPromptMisses += 1;
      this.#report.journeys.retryLoginPromptMisses += 1;
    }
  }

  async #journeyStep(j: Journey, t: bigint): Promise<void> {
    const { spec, rng } = j;
    const key = `${j.key}.${j.round}`;
    const path = `${this.#origin}/am/json/realms/root/realms/${this.#realm}/authenticate`;
    const baseMs = rng.lognormal(spec.latency.medianMs, spec.latency.p95Ms);
    const fault = endpointEffect(this.#allBreaks(), this.#seed, t, path, key);
    const elapsedNs = BigInt(Math.max(1_000_000, Math.round(baseMs * (fault?.slower ?? 1) * 1e6)));
    const transactionId = rng.uuid();
    j.round += 1;
    const tally = this.#tree(spec.tree);
    if (fault !== undefined) {
      this.#failAuthenticate(j, t, elapsedNs, transactionId);
      this.#report.journeys.brokenByEndpoint += 1;
      tally.brokenByEndpoint += 1;
      this.#noteRetryLoginPrompt(j, tally);
      this.#retry(j, t + elapsedNs);
      return;
    }
    const extras = j.extras;
    j.run.t0 = t;
    j.run.k = 0;
    j.run.elapsedMs = Number(elapsedNs) / 1e6;
    j.run.extraMs = 0;
    const request: AuthenticateRequest = {
      method: "POST",
      path: `/am/json/realms/root/realms/${this.#realm}/authenticate`,
      query: { ...extras.query, authIndexType: "service", authIndexValue: spec.tree },
      ...(j.authId === undefined ? {} : { body: { authId: j.authId, callbacks: j.callbacks } as never }),
      ...(Object.keys(extras.headers).length === 0
        ? {}
        : { headers: Object.fromEntries(Object.entries(extras.headers).map(([k, v]) => [k, [v]])) }),
      ...(Object.keys(extras.cookies).length === 0 ? {} : { cookies: extras.cookies }),
      url: path,
      clientIp: j.visitor.ip,
      userAgent: j.visitor.userAgent,
      transactionId,
    };
    const result = await j.engine.request(request);
    // Latency an issue added to the calls this request made: the access record said so, so the
    // journey's next step comes that much later too.
    const settledNs = elapsedNs + BigInt(Math.round(j.run.extraMs * 1e6));
    const reply = (result.body ?? {}) as { authId?: unknown; callbacks?: unknown; tokenId?: unknown };
    if (result.status === 200 && typeof reply.authId === "string" && Array.isArray(reply.callbacks)) {
      const callbacks = reply.callbacks as WireCallback[];
      const loginPrompt = spec.loginPrompt.trim().toLowerCase();
      const loginIndex = j.sawLoginPrompt ? -1 : callbacks.findIndex((cb) =>
        cb.type === "NameCallback" && cb.output.some(({ name, value }) =>
          name === "prompt" && typeof value === "string" && value.trim().toLowerCase() === loginPrompt));
      j.sawLoginPrompt ||= loginIndex !== -1;
      const at = j.received++;
      const step = spec.steps[Math.min(at, spec.steps.length - 1)];
      // Draw before deciding anything, so the draws do not depend on the decision.
      const answer = step === undefined ? undefined : step.answers[rng.weighted(step.answers.map((a) => a.share))];
      const think = step === undefined ? 0 : rng.between(step.thinkSeconds[0], step.thinkSeconds[1]);
      if (step === undefined || answer === undefined || j.abandonAt === at || j.round >= (this.#o.maxRoundTrips ?? 12)) {
        this.#report.journeys.abandoned += 1;
        tally.abandoned += 1;
        this.#noteRetryLoginPrompt(j, tally);
        return;
      }
      this.#report.answers[`${spec.tree}: ${answer.label} (${answer.outcome})`] =
        (this.#report.answers[`${spec.tree}: ${answer.label} (${answer.outcome})`] ?? 0) + 1;
      tally.answers[answer.label] = (tally.answers[answer.label] ?? 0) + 1;
      j.authId = reply.authId;
      const fill = answer.fill;
      const positional = Array.isArray(fill);
      if (positional && fill.length !== callbacks.length) tally.fillMismatch[String(at)] = (tally.fillMismatch[String(at)] ?? 0) + 1;
      j.callbacks = callbacks.map((cb, n) => {
        const copy = structuredClone(cb);
        const byType = fill as Readonly<Record<string, string | number | boolean>>;
        const value = positional ? fill[n] : cb.type !== undefined && Object.hasOwn(byType, cb.type) ? byType[cb.type] : undefined;
        const first = copy.input?.[0];
        if (value !== undefined && value !== null && first !== undefined) {
          first.value = typeof value === "string" ? personalise(value, j.visitor.user) : value;
        }
        if (n === loginIndex && first !== undefined) {
          const submitted = j.visitor.submittedName;
          if (submitted !== undefined) first.value = submitted;
          else if (typeof first.value === "string") j.visitor.submittedName = first.value;
        }
        return copy;
      });
      const next = t + settledNs + BigInt(Math.round(think * 1e9));
      this.#push({ t: next, k1: 1_000_000 + j.treeIdx, k2: j.idx, k3: j.round, tag: spec.tree, run: () => this.#journeyStep(j, next) });
      return;
    }
    this.#noteRetryLoginPrompt(j, tally);
    if (result.status === 200) {
      this.#report.journeys.succeeded += 1;
      tally.succeeded += 1;
      return;
    }
    if (result.status === 401) {
      this.#report.journeys.failed += 1;
      tally.failed += 1;
    } else {
      this.#report.journeys.errored += 1;
      tally.errored += 1;
      for (const byStatus of [this.#report.journeys.erroredByStatus, tally.erroredByStatus])
        byStatus[String(result.status)] = (byStatus[String(result.status)] ?? 0) + 1;
      const message = String((result.body as { message?: unknown } | null)?.message ?? result.status).slice(0, 160);
      this.#report.engineErrors[message] = (this.#report.engineErrors[message] ?? 0) + 1;
    }
    this.#retry(j, t + settledNs);
  }

  /** A request an endpoint break fails before the engine sees it: an access pair, FAILED, HTTP 500. */
  #failAuthenticate(j: Journey, t: bigint, elapsedNs: bigint, transactionId: string): void {
    const where: Where = {
      origin: this.#origin,
      path: `/am/json/realms/root/realms/${this.#realm}/authenticate`,
      method: "POST",
      query: { ...j.extras.query, authIndexType: "service", authIndexValue: j.spec.tree },
      ip: j.visitor.ip,
      userAgent: j.visitor.userAgent,
    };
    const a = (ns: bigint) => ({
      ns,
      id: `${j.uuid}-${j.failId++}`,
      tracking: `${j.uuid}-${j.failId}`,
      transactionId: `${transactionId}/0`,
      component: "Authentication",
      realm: `/${this.#realm}`,
      where,
    });
    this.#sink.emit(amAccessAttempt(a(t)));
    this.#sink.emit(
      amAccessOutcome(a(t + elapsedNs), { status: "FAILED", statusCode: 500, elapsedMs: Number(elapsedNs) / 1e6, reason: "Internal Server Error" }),
    );
  }

  // ---- non-journey requests ---------------------------------------------

  #request(reqIdx: number, spec: RequestSpec, k: number, t: bigint): void {
    const rng = Rng.derive(this.#seed, "request", spec.name, k);
    this.#report.requests += 1;
    this.#access(spec, `${reqIdx}.${k}`, rng, t, networkPick(spec.networks, rng));
  }

  /** The records of one non-journey request; `ip` is the caller's. */
  #access(spec: RequestSpec, key: string, rng: Rng, t: bigint, ip: string): void {
    const p = person(spec.users, rng.below(spec.users.count));
    const uuid = rng.uuid();
    let counter = 1_000_000 + rng.below(1_000_000);
    const nextId = (): string => `${uuid}-${counter++}`;
    const tracking = nextId();
    const transactionId = `${tracking}/0`;
    const status = spec.status[rng.weighted(spec.status.map((s) => s.share))] as RequestSpec["status"][number];
    const path = spec.path.replaceAll("{userId}", p.userId);
    const where: Where = { origin: this.#origin, path, method: spec.method, query: spec.query, ip, userAgent: rng.pick(spec.userAgents) };
    const baseMs = rng.lognormal(spec.latency.medianMs, spec.latency.p95Ms);
    const fault = endpointEffect(this.#allBreaks(), this.#seed, t, `${this.#origin}${path}`, key);
    const elapsedMs = baseMs * (fault?.slower ?? 1);
    const elapsedNs = BigInt(Math.max(1_000_000, Math.round(elapsedMs * 1e6)));
    const response = {
      status: fault === undefined ? status.status : ("FAILED" as const),
      statusCode: fault === undefined ? status.statusCode : 500,
      elapsedMs,
    };
    if (spec.stream === "am-access") {
      const a = (ns: bigint) => ({
        ns,
        id: nextId(),
        tracking,
        transactionId,
        component: spec.component,
        realm: `/${this.#realm}`,
        where,
        userId: `id=${p.userId},ou=user,ou=am-config`,
      });
      this.#sink.emit(amAccessAttempt(a(t)));
      this.#sink.emit(amAccessOutcome(a(t + elapsedNs), response));
    } else {
      this.#sink.emit(
        idmAccess(
          { ns: t + elapsedNs, id: nextId(), tracking, transactionId, where, userId: p.userId, roles: ["internal/role/openidm-authorized"] },
          response,
        ),
      );
    }
    for (const line of spec.core) {
      if (rng.unit() >= line.chance) continue;
      for (const record of coreRecords({
        source: line.stream,
        ns: t + BigInt(rng.below(Number(elapsedNs))),
        level: line.level,
        logger: line.logger,
        message: line.message,
        ...(line.stream === "am-core" ? { transactionId } : {}),
        thread: line.stream === "am-core" ? `http-8080-${1 + rng.below(40)}` : `http-nio-${1 + rng.below(40)}`,
      }, this.#idmCalls)) {
        this.#sink.emit(record);
      }
    }
  }

  // ---- breaks that make records -------------------------------------------

  /** One surge request: a request of a kind the hour already has, from the surge's network. */
  #surge(b: Break & { kind: "surge" }, k: number, t: bigint, network: { base: number; size: number; text: string }): void {
    const rng = Rng.derive(this.#seed, "surge", b.index, k);
    const mix = this.#deployed().mix;
    const kinds: { weight: number; spec: RequestSpec | JourneySpec }[] = [
      ...mix.requests.map((spec) => ({ weight: ratePerHour(spec.rate, t) * this.#scale, spec })),
      ...Object.values(mix.journeys).map((spec) => ({ weight: ratePerHour(spec.rate, t) * this.#scale, spec })),
    ];
    if (!kinds.some((x) => x.weight > 0)) return;
    const chosen = kinds[rng.weighted(kinds.map((x) => x.weight))]?.spec;
    if (chosen === undefined) return;
    const ip = address(network, rng);
    if ("name" in chosen) {
      this.#access(chosen, `surge.${b.index}.${k}`, rng, t, ip);
      return;
    }
    // A journey's request: the first authenticate POST, a 200 (a callback round trip).
    const uuid = rng.uuid();
    const tracking = `${uuid}-${1_000_000 + rng.below(1_000_000)}`;
    const elapsedMs = rng.lognormal(chosen.latency.medianMs, chosen.latency.p95Ms);
    const fault = endpointEffect(this.#allBreaks(), this.#seed, t, `${this.#origin}/am/json/realms/root/realms/${this.#realm}/authenticate`, `surge.${b.index}.${k}`);
    const ms = elapsedMs * (fault?.slower ?? 1);
    const where: Where = {
      origin: this.#origin,
      path: `/am/json/realms/root/realms/${this.#realm}/authenticate`,
      method: "POST",
      query: { authIndexType: "service", authIndexValue: chosen.tree },
      ip,
      userAgent: rng.pick(chosen.userAgents),
    };
    let n = 0;
    const a = (ns: bigint) => ({
      ns,
      id: `${uuid}-${n++}`,
      tracking,
      transactionId: `${tracking}/0`,
      component: "Authentication",
      realm: `/${this.#realm}`,
      where,
    });
    this.#sink.emit(amAccessAttempt(a(t)));
    this.#sink.emit(
      amAccessOutcome(a(t + BigInt(Math.max(1_000_000, Math.round(ms * 1e6)))), {
        status: fault === undefined ? "SUCCESSFUL" : "FAILED",
        statusCode: fault === undefined ? 200 : 500,
        elapsedMs: ms,
      }),
    );
  }

  /** One record of a template break: a new message from a plausible logger. */
  #template(b: Break & { kind: "template" }, k: number, t: bigint): void {
    if (!inWindow(b, t)) return;
    const rng = Rng.derive(this.#seed, "template", b.index, k);
    const voice = templateVoice(b);
    const message = fill(b.text, rng);
    if (b.stream === "am-core" || b.stream === "idm-core") {
      for (const record of coreRecords({
        source: b.stream,
        ns: t,
        level: voice.level,
        logger: voice.logger,
        message,
        ...(b.stream === "am-core" ? { transactionId: `${rng.uuid()}-${1_000_000 + rng.below(1_000_000)}/0` } : {}),
        thread: b.stream === "am-core" ? `http-8080-${1 + rng.below(40)}` : `http-nio-${1 + rng.below(40)}`,
      }, this.#idmCalls)) {
        this.#sink.emit(record);
      }
    } else {
      this.#sink.emit({ source: b.stream, timestamp: new Date(Number(t / 1_000_000n)).toISOString(), type: "application/json", payload: { message } });
    }
  }
}
