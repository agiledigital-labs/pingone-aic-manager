import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { EmulationFailure, EmulationFailureJournal, bindEmulationOwner, emulationFailure, failedResponse, responseFailure } from "./emulation.ts";
import { withHostEvidence, reportResponseEvidence } from "./host-evidence.ts";
import { hostError } from "./host-error.ts";
import {
  cacheDir,
  containerLaunch,
  ensureRhinoJar,
  ensureRunnerClasses,
  hostLaunch,
  laneFromEnv,
  type JvmLane,
  type Launch,
  type RunnerEnvironment,
} from "./jvm.ts";
import { DEFAULT_SPAWN_TIMEOUT_MS, JvmProcess } from "./jvm-process.ts";
import { LAUNCH_ENV, PooledChild, type PoolAddress } from "./pool.ts";
import { decodeProtocol, stringifyProtocol } from "./protocol-values.ts";
import type { BehaviorEvidence, HostCall, HostError, HostReply, JobRequest, JobResponse, JsonValue } from "./protocol.ts";
export { HostCallError } from "./host-error.ts";
export { DEFAULT_SPAWN_TIMEOUT_MS, RhinoRunnerExitError } from "./jvm-process.ts";
export type { HostCall, HostError, JobRequest, JobResponse, JsonValue } from "./protocol.ts";

export interface EvalOptions {
  onCall?: (call: HostCall) => JsonValue | Promise<JsonValue>;
}

/**
 * The host JVM and the reference JVM image's JVM answered one job differently. This is
 * the whole reason the `both` lane exists, so it fails the test rather than
 * picking a winner.
 */
export class LaneDivergenceError extends Error {
  readonly job: string;
  readonly host: JobResponse;
  readonly container: JobResponse;

  constructor(job: string, host: JobResponse, container: JobResponse, detail?: string) {
    super(
      `rhino-local: host and container JVMs disagree on ${job}\n` +
        `  host:      ${JSON.stringify(withoutId(host))}\n` +
        `  container: ${JSON.stringify(withoutId(container))}` +
        (detail === undefined ? "" : `\n  host calls: ${detail}`)
    );
    this.name = "LaneDivergenceError";
    this.job = job;
    this.host = host;
    this.container = container;
  }
}

function withoutId(response: JobResponse): Omit<JobResponse, "id"> {
  const { id: _id, ...rest } = response;
  return rest;
}

export interface SpawnRunnerOptions {
  /** Default: `AIC_SCRIPT_TESTER_JVM`, else `host`. */
  lane?: JvmLane;
  /** Jar and compiled-class cache. Default: `AIC_SCRIPT_TESTER_CACHE`, else `~/.cache/aic-script-tester`. */
  cache?: string;
  spawnTimeoutMs?: number;
  /** Immediate protocol_error when all workers are occupied. Default 128; no queued jobs. */
  maxConcurrentJobs?: number;
  /** Accepted jobs finish or receive a refusal before exit. Default 5000ms. */
  shutdownWaitMs?: number;
}

/** Active shared transports in this worker, including across Vitest module graphs. */
interface SharedBorrow {
  process: JvmProcess;
  users: number;
  spawnTimeoutMs: number;
}
const sharedKey = Symbol.for("@agiledigital/pingone-aic-script-tester/shared-jvms-v2");
const sharedGlobal = process as typeof process & { [sharedKey]?: Map<string, Set<SharedBorrow>> };
const sharedBorrows = sharedGlobal[sharedKey] ??= new Map<string, Set<SharedBorrow>>();

export interface BorrowRunnerOptions extends Pick<SpawnRunnerOptions, "lane" | "cache" | "spawnTimeoutMs" | "shutdownWaitMs"> {
  /**
   * Share this worker's active transport with other shuttered leases. Raw
   * borrows default to exclusive: unshuttered work can change JVM-wide state.
   * @internal Used by useLease, whose requests always install a class shutter.
   */
  shared?: boolean;
}

// The logical host-call chain can cross runner instances; independent async
// chains still have separate stores. A nested runner must mark its caller's scope.
interface CallbackScope {
  runner: RhinoRunner;
  active: boolean;
  failure?: NonNullable<HostError["emulation"]>;
}
const callScope = new AsyncLocalStorage<CallbackScope>();

export class RhinoRunner {
  readonly lane: JvmLane;
  readonly #failures = new EmulationFailureJournal();
  #primary: JvmProcess;
  #shadow: JvmProcess | undefined;
  #state: "open" | "draining" | "closed" = "open";
  #closePromise: Promise<void> | undefined;
  #jobs = new Set<Promise<void>>();
  readonly #shutdownWaitMs: number;
  #activeIds = new Set<string>();
  #releaseBorrow: ((owner?: AbortSignal) => Promise<void>) | undefined;
  readonly #cancel = new AbortController();
  #shared = false;

  private constructor(lane: JvmLane, primary: JvmProcess, shadow: JvmProcess | undefined, shutdownWaitMs: number) {
    this.#shutdownWaitMs = shutdownWaitMs;
    this.lane = lane;
    this.#primary = primary;
    this.#shadow = shadow;
  }

  static async spawn(options: SpawnRunnerOptions = {}): Promise<RhinoRunner> {
    const lane = options.lane ?? laneFromEnv();
    const cache = options.cache ?? cacheDir();
    const jar = await ensureRhinoJar(cache);
    const classes = await ensureRunnerClasses(jar, { cache });
    const spawnTimeoutMs = options.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
    const limits: string[] = [];
    for (const [flag, value] of [["max-concurrent-jobs", options.maxConcurrentJobs], ["shutdown-wait-ms", options.shutdownWaitMs]] as const) {
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`rhino-local: ${flag} must be a positive integer`);
      limits.push(`--${flag}=${value}`);
    }
    const withLimits = (launch: Launch): Launch => ({ ...launch, args: [...launch.args, ...limits] });
    const processes: JvmProcess[] = [];
    try {
      if (lane === "host" || lane === "both") {
        processes.push(new JvmProcess("host", withLimits(hostLaunch(classes, jar)), options.shutdownWaitMs));
      }
      if (lane === "container" || lane === "both") {
        processes.push(new JvmProcess("container", withLimits(containerLaunch(classes, jar)), options.shutdownWaitMs));
      }
      await Promise.all(processes.map((p) => p.waitUntilReady(spawnTimeoutMs)));
    } catch (error) {
      await Promise.all(processes.map((p) => p.kill()));
      throw error;
    }
    const [primary, shadow] = processes;
    if (primary === undefined) {
      throw new Error("rhino-local: no runner lane selected");
    }
    return new RhinoRunner(lane, primary, shadow, options.shutdownWaitMs ?? 5000);
  }

  /**
   * A runner on JVMs borrowed from a {@link JvmPool}; `close()` returns them.
   * @internal Used by `useLease`; the pool's address comes from the package reporter.
   */
  static async borrow(address: PoolAddress, options: BorrowRunnerOptions = {}): Promise<RhinoRunner> {
    const lane = options.lane ?? laneFromEnv();
    const cache = options.cache ?? cacheDir();
    const slot = process.env.VITEST_POOL_ID ?? `pid-${process.pid}`;
    const kinds = lane === "both" ? (["host", "container"] as const) : ([lane] as const);
    const spawnTimeoutMs = options.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
    const held = kinds.map((kind) => {
      const key = JSON.stringify([address.path, address.token, slot, kind, cache,
        ...LAUNCH_ENV.map((name) => process.env[name])]);
      const shared = options.shared ? sharedBorrows.get(key) ?? new Set<SharedBorrow>() : undefined;
      let active: SharedBorrow | undefined;
      for (const candidate of shared ?? []) {
        if (!candidate.process.available) continue;
        // The startup budget only matters before validation. Prefer a ready
        // transport even if a matching launch is still in progress.
        if (candidate.process.environment !== undefined) {
          active = candidate;
          break;
        }
        if (candidate.spawnTimeoutMs === spawnTimeoutMs) active = candidate;
      }
      const borrow = active ?? {
        process: new JvmProcess(kind, new PooledChild(address, kind, slot, cache)),
        users: 0,
        spawnTimeoutMs,
      };
      if (shared !== undefined) {
        shared.add(borrow);
        sharedBorrows.set(key, shared);
      }
      borrow.users += 1;
      return { key, shared, borrow, reused: active !== undefined };
    });
    const release = async (owner?: AbortSignal): Promise<void> => {
      await Promise.all(held.map(async ({ key, shared, borrow }) => {
        if (owner?.aborted) borrow.process.cancelOwned(owner);
        borrow.users -= 1;
        if (borrow.users > 0) return;
        // The last holder is returning this transport. A new lease can only
        // get this JVM through the pool after it has acknowledged cancellation.
        if (shared !== undefined) {
          shared.delete(borrow);
          if (shared.size === 0) sharedBorrows.delete(key);
        }
        const acks = borrow.process.waitForCancellationAcks();
        const cancellationTimedOut = acks !== undefined && !(await acks);
        await borrow.process.close(cancellationTimedOut);
      }));
    };
    try {
      await Promise.all(held.map(({ borrow, reused }) => borrow.process.waitUntilReady(spawnTimeoutMs, !reused)));
    } catch (error) {
      await release();
      throw error;
    }
    const [primary, shadow] = held.map(({ borrow }) => borrow.process);
    if (primary === undefined) throw new Error("rhino-local: no runner lane selected");
    const runner = new RhinoRunner(lane, primary, shadow, options.shutdownWaitMs ?? 5000);
    if (options.shared) runner.#releaseBorrow = release;
    runner.#shared = options.shared === true;
    return runner;
  }

  /** What the (primary) JVM reported at startup. */
  get environment(): RunnerEnvironment {
    const env = this.#primary.environment;
    if (env === undefined) {
      throw new Error("rhino-local: runner environment read before ready");
    }
    return env;
  }

  /** Detached, append-only diagnostic snapshots; independent of caller assertions. */
  get emulationFailures() { return this.#failures.entries; }

  eval(job: JobRequest, options: EvalOptions = {}): Promise<JobResponse> {
    const id = job.id ?? randomUUID();
    const owned = options.onCall ? { ...options, onCall: bindEmulationOwner(options.onCall) } : options;
    return this.#failures.run(`eval ${id}`, () => this.#evaluate({ ...job, id }, owned));
  }

  async #evaluate(job: JobRequest, options: EvalOptions): Promise<JobResponse> {
    const id = job.id ?? randomUUID();
    const callback = this.#state === "draining" ? callScope.getStore() : undefined;
    if (this.#state !== "open" && (callback?.runner !== this || !callback.active)) {
      const failure = { kind: "protocol" as const, message: "rhino-local: runner is closing" };
      this.#failures.record(failure, `job ${id}`);
      throw new EmulationFailure(failure);
    }
    if (this.#shared && ((job.engine !== undefined && job.engine !== "am") || !Array.isArray(job.classAllowList))) {
      const failure = { kind: "protocol" as const, message: "rhino-local: shared JVM borrows require a class shutter; use an exclusive borrow for unshuttered work" };
      this.#failures.record(failure, `job ${id}`);
      throw new EmulationFailure(failure);
    }
    if (this.#activeIds.has(id)) {
      const failure = { kind: "protocol" as const, message: `rhino-local: duplicate active job id: ${id}` };
      this.#failures.record(failure, `job ${id}`);
      const parent = callScope.getStore();
      if (parent) parent.failure ??= failure;
      throw new EmulationFailure(failure);
    }
    this.#activeIds.add(id);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    this.#jobs.add(done);
    try {
      const response = await this.#evalJob({ ...job, id }, options);
      reportResponseEvidence(response);
      const fatal = responseFailure(response);
      if (fatal) this.#failures.record(fatal, `job ${id}`);
      const parent = callScope.getStore();
      if (fatal && parent) parent.failure ??= fatal;
      return fatal ? { ...response, ...(response.outcome === "ok" ? { ...failedResponse(id, fatal), faultedValue: response.value } : { emulation: fatal }) } : response;
    } catch (error) {
      if (error instanceof LaneDivergenceError) {
        reportResponseEvidence(error.host);
        reportResponseEvidence(error.container);
      }
      const failure = emulationFailure(error) ?? { kind: "internal" as const, message: String(error) };
      this.#failures.record(failure, `job ${id}`);
      const parent = callScope.getStore();
      if (parent) parent.failure ??= failure;
      throw error;
    } finally {
      this.#activeIds.delete(id);
      this.#jobs.delete(done);
      finish();
    }
  }

  async #evalJob(job: JobRequest & { id: string }, options: EvalOptions): Promise<JobResponse> {
    const id = job.id;
    const owner = this.#shared ? this.#cancel.signal : undefined;
    const payload: Record<string, unknown> = { id, source: job.source };
    if (job.engine !== undefined) payload.engine = job.engine;
    if (job.hostCalls !== undefined) payload.hostCalls = job.hostCalls;
    if (job.bindings !== undefined) payload.bindings = job.bindings;
    if (job.properties !== undefined) payload.properties = job.properties;
    if (job.bindingAliases !== undefined) payload.bindingAliases = job.bindingAliases;
    if (job.resourceNameBindings !== undefined)
      payload.resourceNameBindings = job.resourceNameBindings;
    if (job.reportMissing !== undefined) payload.reportMissing = job.reportMissing;
    if (job.internalValues !== undefined) payload.internalValues = job.internalValues;
    if (job.crestBindings !== undefined) payload.crestBindings = job.crestBindings;
    if (job.idmRequire !== undefined) payload.idmRequire = job.idmRequire;
    if (job.tenantScript !== undefined) payload.tenantScript = job.tenantScript;
    if (job.sourceName !== undefined) {
      payload.sourceName = job.sourceName;
    }
    if (job.attributionName !== undefined) {
      payload.attributionName = job.attributionName;
    }
    if (job.languageVersion !== undefined) {
      payload.languageVersion = job.languageVersion;
    }
    if (job.timeoutMs !== undefined) {
      payload.timeoutMs = job.timeoutMs;
    }
    if (job.globals !== undefined) {
      payload.globals = job.globals;
    }
    if (job.preamble !== undefined) {
      payload.preamble = job.preamble;
    }
    if (job.preambleName !== undefined) {
      payload.preambleName = job.preambleName;
    }
    if (job.prelude !== undefined) payload.prelude = job.prelude;
    if (job.engine !== "idm" && (job.preamble !== undefined || job.prelude !== undefined)) {
      // One nonce per evaluation, shared by the primary and shadow JVMs.
      payload.queryCookieNonce = randomBytes(12).toString("base64");
    }
    if (job.preambleData !== undefined) payload.preambleData = job.preambleData;
    if (job.libraries !== undefined) payload.libraries = job.libraries;
    if (job.classAllowList !== undefined) {
      payload.classAllowList = job.classAllowList;
    }
    if (job.resultGlobal !== undefined) {
      payload.resultGlobal = job.resultGlobal;
    }
    if (job.completionHarvest !== undefined) payload.completionHarvest = job.completionHarvest;
    if (job.customProperties !== undefined) payload.customProperties = job.customProperties;
    if (job.customBlocked !== undefined) payload.customBlocked = job.customBlocked;
    if (job.customOutcomes !== undefined) payload.customOutcomes = job.customOutcomes;
    if (job.customErrorRoute !== undefined) payload.customErrorRoute = job.customErrorRoute;
    if (job.configHarvest !== undefined) payload.configHarvest = job.configHarvest;
    const transcript: Array<{ call: HostCall; reply: HostReply | undefined }> = [];
    let transcriptFrozen = false;
    const primaryCall = bindEmulationOwner((call: HostCall): Promise<HostReply> => this.#failures.run(
      `host callback ${id}#${call.seq}`, async () => {
      const entry = {
        call: structuredClone(call),
        reply: undefined as HostReply | undefined,
      };
      transcript.push(entry);
      let reply: HostReply;
      const provenance: BehaviorEvidence[] = [];
      const scope: CallbackScope = { runner: this, active: true };
      try {
        if (options.onCall === undefined)
          throw new EmulationFailure({ kind: "protocol", message: "rhino-local: no onCall handler for IDM job" });
        const result = await hostResult(
          callScope.run(scope, () => withHostEvidence(provenance, () => options.onCall!(call))), owner
        );
        if (scope.failure) throw new EmulationFailure(scope.failure);
        if (result === undefined)
          throw new EmulationFailure({ kind: "protocol", message: "rhino-local: onCall must return a JSON value (use null)" });
        // Freeze the reply before handing control back to user code or the shadow.
        try {
          reply = decodeProtocol(JSON.parse(stringifyProtocol({ type: "reply", id, seq: entry.call.seq, result }))) as HostReply;
        } catch {
          throw new EmulationFailure({ kind: "protocol", message: "rhino-local: host result is not JSON serializable" });
        }
      } catch (error) {
        reply = {
          type: "reply",
          id,
          seq: entry.call.seq,
          error: hostError(scope.failure ? new EmulationFailure(scope.failure) : error),
        };
      } finally {
        scope.active = false;
      }
      if (provenance.length > 0) reply = { ...reply, provenance: structuredClone(provenance) };
      const fatal = !owner?.aborted && "error" in reply ? emulationFailure(reply.error) : undefined;
      if (fatal) this.#failures.record(fatal, `host callback ${id}#${call.seq}`);
      if (!transcriptFrozen) entry.reply = reply;
      return reply;
    }));
    if (this.#shadow === undefined) return this.#primary.send(id, payload, primaryCall, owner);
    if (job.engine !== "idm" && !job.hostCalls) {
      const [host, container] = await Promise.all([
        this.#primary.send(id, payload, undefined, owner),
        this.#shadow.send(id, payload, undefined, owner),
      ]);
      if (host.outcome === "protocol_error") return host;
      if (container.outcome === "protocol_error") return container;
      if (!isDeepStrictEqual(withoutId(host), withoutId(container))) {
        throw new LaneDivergenceError(job.sourceName ?? id, host, container);
      }
      return host;
    }
    // Sequential shadow replay avoids duplicate effects and naturally supports nested evals.
    const host = await this.#primary.send(id, payload, primaryCall, owner);
    transcriptFrozen = true;
    // A harness admission refusal ran no script. Shadow replay must not admit work
    // that the primary refused while its ancestors occupied all workers.
    if (host.outcome === "protocol_error") return host;
    const replay = structuredClone(transcript);
    let at = 0;
    let divergence: string | undefined;
    const container = await this.#shadow.send(id, payload, async (call) => {
      const recorded = replay[at++];
      if (recorded === undefined || !isDeepStrictEqual(recorded.call, call)) {
        divergence ??= `expected ${JSON.stringify(recorded?.call)}, received ${JSON.stringify(call)}`;
        return {
          type: "reply",
          id,
          seq: call.seq,
          error: {
            class: "rhino.local.LaneDivergenceException",
            message: "rhino-local: shadow host call sequence differs",
            code: 500,
            detail: {},
          },
        };
      }
      // Primary finished without a reply only when its worker timed out waiting.
      // Leave the shadow waiting too, so its own deadline produces the same outcome.
      return !host.unanswered?.includes(call.seq) && recorded.reply ? recorded.reply : new Promise<HostReply>(() => {});
    }, owner);
    if (container.outcome === "protocol_error") return container;
    if (divergence !== undefined || at !== replay.length) {
      throw new LaneDivergenceError(
        job.sourceName ?? id,
        host,
        container,
        divergence ?? `expected ${replay.length} calls, received ${at}`
      );
    }
    if (!isDeepStrictEqual(withoutId(host), withoutId(container))) {
      throw new LaneDivergenceError(job.sourceName ?? id, host, container);
    }
    return host;
  }

  async close(): Promise<void> {
    this.#closePromise ??= (async () => {
      this.#state = "draining";
      // Only this borrower's live callbacks can submit nested work during the drain.
      await Promise.race([Promise.all([...this.#jobs]), sleep(this.#shutdownWaitMs)]);
      this.#state = "closed";
      if (this.#releaseBorrow !== undefined) {
        const owner = this.#cancel.signal;
        // A failed lane can settle the logical eval before its other lane
        // sends a response. Collect wire jobs by owner as well as live evals.
        const pending = new Set(this.#activeIds);
        for (const process of this.#processes()) process.addOwnedJobIds(owner, pending);
        if (pending.size > 0) {
          this.#cancel.abort(new Error(
            `rhino-local: lease closed with ${pending.size} job(s) still pending; its jobs cancelled`
          ));
        }
        await this.#releaseBorrow(owner);
      } else {
        await Promise.all(this.#processes().map((p) => p.close()));
      }
    })();
    await this.#closePromise;
  }

  /** Forcibly stop every JVM. Every pending eval rejects. Used by crash tests. */
  async kill(): Promise<void> {
    await Promise.all(this.#processes().map((p) => p.kill()));
  }

  get stderr(): string {
    return this.#processes()
      .map((p) => p.stderr)
      .join("");
  }

  #processes(): JvmProcess[] {
    return this.#shadow === undefined ? [this.#primary] : [this.#primary, this.#shadow];
  }
}

/** Stop tracking a shared lease's host callback when that lease is cancelled.
 * The callback's own promise may still finish, but cannot reply to the JVM.
 */
async function hostResult<T>(result: T | Promise<T>, owner?: AbortSignal): Promise<T> {
  if (owner === undefined) return result;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(owner.reason);
    owner.addEventListener("abort", abort, { once: true });
    if (owner.aborted) abort();
    void Promise.resolve(result).then(resolve, reject).finally(() => owner.removeEventListener("abort", abort));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
