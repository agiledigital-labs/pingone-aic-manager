import { withHostEvidence, reportResponseEvidence } from "./host-evidence.ts";
import { recordTiming, since, timingPath } from "./timing.ts";
import { decodeProtocol, stringifyProtocol } from "./protocol-values.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { EmulationFailure, EmulationFailureJournal, bindEmulationOwner, emulationFailure, failedResponse, responseFailure } from "./emulation.ts";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  cacheDir,
  checkEnvironment,
  containerLaunch,
  ensureRhinoJar,
  ensureRunnerClasses,
  hostLaunch,
  laneFromEnv,
  parseEnvironment,
  type JvmLane,
  type Launch,
  type RunnerEnvironment,
} from "./jvm.ts";
import { LAUNCH_ENV, PooledChild, type PoolAddress } from "./pool.ts";
import type { Readable } from "node:stream";
import {
  parseHostCall,
  parseJobResponse,
  type BehaviorEvidence,
  type HostCall,
  type HostError,
  type HostReply,
  type JobRequest,
  type JobResponse,
  type JsonValue,
} from "./protocol.ts";
export type { HostCall, HostError, JobRequest, JobResponse, JsonValue } from "./protocol.ts";

export interface EvalOptions {
  onCall?: (call: HostCall) => JsonValue | Promise<JsonValue>;
}

/** Throw from onCall to expose a CREST-shaped failure to the IDM script. */
export class HostCallError extends Error {
  readonly class: string;
  readonly code: number;
  readonly reason: string | undefined;
  readonly detail: JsonValue;
  readonly emulation: HostError["emulation"];
  readonly missing: string[] | undefined;
  constructor(error: HostError) {
    super(error.message);
    this.name = "HostCallError";
    this.class = error.class;
    this.code = error.code;
    this.reason = error.reason;
    this.detail = error.detail;
    this.missing = error.missing;
    this.emulation = error.emulation;
  }
}

function hostError(error: unknown): HostError {
  const record =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const tenant = error instanceof HostCallError || (typeof record.class === "string" && typeof record.code === "number");
  const fatal = emulationFailure(error) ?? (tenant ? undefined : {
    kind: "internal" as const, message: typeof record.message === "string" ? record.message : String(error),
  });
  const normalized: HostError = {
    class: typeof record.class === "string" ? record.class : "rhino.local.HostCallException",
    message: typeof record.message === "string" ? record.message : String(error),
    code: typeof record.code === "number" ? record.code : 500,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    // A null detail stays null: a script reads it as a Java null (measured for a 404).
    detail: (record.detail === undefined ? {} : record.detail) as JsonValue,
    ...(error instanceof HostCallError && error.missing ? { missing: error.missing } : {}),
    ...(fatal ? { emulation: fatal } : {}),
  };
  try {
    return decodeProtocol(JSON.parse(stringifyProtocol(normalized))) as HostError;
  } catch {
    return {
      class: "rhino.local.HostCallException",
      message: "rhino-local: host error is not JSON serializable",
      code: 500,
      detail: {},
      emulation: { kind: "protocol", message: "rhino-local: host error is not JSON serializable" },
    };
  }
}

const execFileAsync = promisify(execFile);

const READY = "rhino-local-runner ready";
export const DEFAULT_SPAWN_TIMEOUT_MS = 60_000;
const CANCELLATION_ACK_TIMEOUT_MS = 2_000;
const KILL_EXIT_TIMEOUT_MS = 2_000;

export class RhinoRunnerExitError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(exitCode: number | null, signal: NodeJS.Signals | null, stderr: string, reason?: string) {
    super(
      `rhino-local: JVM runner exited (code=${exitCode}, signal=${signal})` +
        (reason === undefined ? "" : `: ${reason}`) +
        (stderr.trim() ? `: ${stderr.trim()}` : "")
    );
    this.name = "RhinoRunnerExitError";
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderr = stderr;
  }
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

type Pending = {
  resolve: (response: JobResponse) => void;
  reject: (error: Error) => void;
  onCall: ((call: HostCall) => Promise<HostReply>) | undefined;
  owner: AbortSignal | undefined;
  cancelled?: true;
};

/** What {@link JvmProcess} needs of a child: a spawned JVM, or a pooled one ({@link PooledChild}). */
type RunnerChild = Pick<ChildProcessWithoutNullStreams, "stdin" | "kill"> & {
  readonly stdout: Readable;
  readonly stderr: Readable;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

/** One JVM speaking the line protocol. {@link RhinoRunner} holds one or two. */
/**
 * A timing row's fault flag: `outcome` is the script's own, so a run whose
 * script caught a harness refusal says "ok" though the run failed.
 */
function faultFlag(response: JobResponse): { emulationFault: boolean; faultIds?: string[] } {
  const failure = responseFailure(response);
  const ids = [...new Set((failure?.faults ?? []).map((fault) => fault.id))].sort();
  return { emulationFault: failure !== undefined, ...(ids.length > 0 ? { faultIds: ids } : {}) };
}

class JvmProcess {
  readonly lane: "host" | "container";
  readonly containerName: string | undefined;
  #child: RunnerChild;
  /** Borrowed from the pool: closing returns it there instead of shutting it down. */
  readonly #pooled: PooledChild | undefined;
  #pending = new Map<string, Pending>();
  #cancellationAcks: { done: Promise<boolean>; finish: (acknowledged: boolean) => void } | undefined;
  #stdoutBuf = "";
  #stderrBuf = "";
  #closed = false;
  readonly #shutdownWaitMs: number;
  #spawnError: Error | undefined;
  #readinessError: Error | undefined;
  /**
   * What this JVM has been sent; a separate set per process, so each lane gets
   * every text once. A pooled JVM's set outlives the lease: the pool hands the
   * next lease the hashes earlier ones shipped, so a file that borrows a warm
   * JVM does not send the prelude and libraries again.
   */
  #sources = new ShippedSources();
  #exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  readonly #exitWaiters = new Set<() => void>();
  /** JVM phase timing by job id, taken off the response line before it is parsed. */
  readonly #timings = new Map<string, unknown>();
  readonly #startedAt = performance.now();
  environment: RunnerEnvironment | undefined;

  constructor(lane: "host" | "container", launch: Launch | PooledChild, shutdownWaitMs = 5000) {
    this.#shutdownWaitMs = shutdownWaitMs;
    this.lane = lane;
    let child: RunnerChild;
    if (launch instanceof PooledChild) {
      this.#pooled = launch;
      this.containerName = undefined;
      child = launch as unknown as RunnerChild;
    } else {
      this.containerName = launch.containerName;
      child = spawn(launch.command, launch.args, {
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.#stderrBuf += chunk;
      this.#wake();
    });
    child.stdin.on("error", () => {
      // EPIPE after a crash is reported via the exit handler.
    });
    child.on("error", (error) => {
      this.#spawnError = error;
      this.#stderrBuf += `\n${error.message}`;
      this.#wake();
    });
    child.on("exit", (code, signal) => {
      this.#exit = { code, signal };
      this.#rejectPending(this.#exitError(code, signal));
      this.#cancellationAcks?.finish(true);
      for (const waiter of this.#exitWaiters) waiter();
      this.#wake();
    });
  }

  /** Readiness waiters, woken by anything that can change its answer: stderr, a spawn error, exit. */
  readonly #wakers = new Set<() => void>();
  #wake(): void {
    for (const waker of [...this.#wakers]) waker();
  }

  get stderr(): string {
    return this.#stderrBuf;
  }

  get available(): boolean {
    return !this.#closed && this.#exit === null && this.#spawnError === undefined;
  }

  addOwnedJobIds(owner: AbortSignal, ids: Set<string>): void {
    for (const [id, pending] of this.#pending) {
      if (pending.owner === owner) ids.add(id);
    }
  }

  cancelOwned(owner: AbortSignal): void {
    for (const [id, pending] of this.#pending) {
      if (pending.owner !== owner || pending.cancelled) continue;
      // Keep the wire ID occupied until the JVM acknowledges that work ended.
      pending.cancelled = true;
      pending.onCall = undefined;
      this.#child.stdin.write(`${JSON.stringify({ id, op: "cancel" })}\n`);
      pending.reject(owner.reason as Error);
    }
  }

  waitForCancellationAcks(): Promise<boolean> | undefined {
    if (this.#pending.size === 0 || [...this.#pending.values()].some((job) => !job.cancelled)) return undefined;
    if (this.#cancellationAcks !== undefined) return this.#cancellationAcks.done;

    let finish!: (acknowledged: boolean) => void;
    const done = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), CANCELLATION_ACK_TIMEOUT_MS);
      finish = (acknowledged) => {
        clearTimeout(timer);
        this.#cancellationAcks = undefined;
        resolve(acknowledged);
      };
    });
    this.#cancellationAcks = { done, finish };
    return done;
  }

  async waitUntilReady(timeoutMs: number, owner = true): Promise<void> {
    const started = Date.now();
    for (;;) {
      if (this.#readinessError !== undefined) throw this.#readinessError;
      if (this.#exit !== null) throw this.#exitError(this.#exit.code, this.#exit.signal);
      if (this.environment !== undefined) return;
      const at = this.#stderrBuf.indexOf(READY);
      const end = at === -1 ? -1 : this.#stderrBuf.indexOf("\n", at);
      if (end !== -1) {
        try {
          const env = parseEnvironment(this.#stderrBuf.slice(at, end));
          checkEnvironment(env, this.lane);
          this.environment = env;
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          return this.#failReadiness(failure, `invalid ${this.lane} runner readiness: ${failure.message}`);
        }
        if (this.#pooled !== undefined) this.#sources = new ShippedSources(this.#pooled.knownSources);
        recordTiming(this.#pooled === undefined
          ? { type: "spawn", lane: this.lane, pooled: false, spawnToReadyMs: since(this.#startedAt) }
          : { type: "borrow", lane: this.lane, readyMs: since(this.#startedAt), knownSources: this.#pooled.knownSources.length,
            ...(this.#pooled.jvmId === undefined ? {} : { jvmId: this.#pooled.jvmId }) });
        return;
      }
      if (this.#spawnError) {
        const remedy =
          this.lane === "host"
            ? " Set AIC_SCRIPT_TESTER_JAVA_HOME or JAVA_HOME to a Java 25 installation, or put java on PATH."
            : "";
        throw new Error(
          `rhino-local: could not start ${this.lane} runner: ${this.#spawnError.message}.${remedy}`,
          { cause: this.#spawnError }
        );
      }
      if (Date.now() - started >= timeoutMs) {
        const reason = `${this.lane} runner did not become ready within ${timeoutMs}ms`;
        const error = new Error(`rhino-local: ${reason}` +
          (this.#stderrBuf.trim() ? `: ${this.#stderrBuf.trim()}` : ""));
        if (owner) return this.#failReadiness(error, reason);
        throw error;
      }
      // Event-driven: a warm pooled JVM's ready line arrives within a
      // millisecond, and a fixed poll made every lease wait for the tick.
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.#wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(1, timeoutMs - (Date.now() - started) + 1));
        this.#wakers.add(done);
      });
    }
  }

  async #failReadiness(error: Error, reason: string): Promise<never> {
    this.#readinessError = error;
    this.#wake();
    await this.kill(reason);
    throw error;
  }

  #exitError(code: number | null, signal: NodeJS.Signals | null): RhinoRunnerExitError {
    return new RhinoRunnerExitError(code, signal, this.#stderrBuf, this.#pooled?.exitReason);
  }

  send(
    id: string,
    payload: Record<string, unknown>,
    onCall?: Pending["onCall"],
    owner?: AbortSignal
  ): Promise<JobResponse> {
    if (owner?.aborted) return Promise.reject(owner.reason);
    if (this.#closed || this.#exit) {
      return Promise.reject(
        this.#exit
          ? this.#exitError(this.#exit.code, this.#exit.signal)
          : new Error("rhino-local: runner is closed")
      );
    }
    if (this.#pending.has(id)) {
      return Promise.reject(new Error(`rhino-local: duplicate active job id: ${id}`));
    }
    const timed = timingPath() !== undefined;
    // `attributionName` is the timing row's name. The JVM compiles under
    // `sourceName`, which stays in the cache key.
    const job: Record<string, unknown> = { ...payload };
    delete job.attributionName;
    if (timed) job.timing = true;
    let measure: { lineBytes: number; sourceBytes: number; sourcesShipped: number; stringifyMs: number; sentAt: number } | undefined;
    return new Promise<JobResponse>((resolve, reject) => {
      const write = (): void => {
        const startedAt = timed ? performance.now() : 0;
        const addressed = this.#sources.address(job);
        const line = `${stringifyProtocol(addressed)}\n`;
        if (timed) {
          const shipped = Object.values((addressed.sources ?? {}) as Record<string, string>);
          measure = {
            lineBytes: Buffer.byteLength(line),
            sourceBytes: shipped.reduce((n, text) => n + Buffer.byteLength(text), 0),
            sourcesShipped: shipped.length,
            stringifyMs: since(startedAt),
            sentAt: performance.now(),
          };
        }
        // The stream buffers writes. A broken pipe can arrive before the exit
        // frame with the JVM's code or signal, so let the exit settle this job.
        this.#child.stdin.write(line);
      };
      let resent = false;
      const settle = (response: JobResponse): void => {
        // The JVM lost a source this side counted as shipped (a line it could
        // not decode is skipped before its sources are registered). Ship
        // everything again, once, rather than failing every later job.
        if (!resent && unknownSource(response)) {
          resent = true;
          this.#sources.forget();
          this.#pending.set(id, { resolve: settle, reject, onCall, owner });
          write();
          return;
        }
        if (timed) this.#recordJob(id, payload, response, measure, resent);
        resolve(response);
      };
      this.#pending.set(id, { resolve: settle, reject, onCall, owner });
      write();
    });
  }

  #recordJob(
    id: string,
    payload: Record<string, unknown>,
    response: JobResponse,
    measure: { lineBytes: number; sourceBytes: number; sourcesShipped: number; stringifyMs: number; sentAt: number } | undefined,
    resent: boolean
  ): void {
    const jvm = this.#timings.get(id) as { totalMs?: number } | undefined;
    this.#timings.delete(id);
    if (measure === undefined) return;
    const roundTripMs = since(measure.sentAt);
    const { sentAt: _sentAt, ...sizes } = measure;
    const attributed =
      typeof payload.attributionName === "string"
        ? payload.attributionName
        : typeof payload.sourceName === "string"
          ? payload.sourceName
          : undefined;
    recordTiming({
      type: "job",
      lane: this.lane,
      id,
      ...(attributed === undefined ? {} : { sourceName: attributed }),
      engine: typeof payload.engine === "string" ? payload.engine : "am",
      outcome: response.outcome,
      ...faultFlag(response),
      ...sizes,
      roundTripMs,
      ...(typeof jvm?.totalMs === "number" ? { transportMs: Math.round((roundTripMs - jvm.totalMs) * 1000) / 1000 } : {}),
      ...(resent ? { resent: true } : {}),
      ...(jvm === undefined ? {} : { jvm }),
    });
  }

  async close(cancellationTimedOut = false): Promise<void> {
    try {
      if (this.#exit) return;
      if (this.#closed) {
        if (!(await this.#waitForExit(KILL_EXIT_TIMEOUT_MS))) await this.#forceExit();
        return;
      }
      this.#closed = true;
      if (this.#pooled !== undefined) {
        if (this.#pending.size > 0) {
          // An unfinished job must never reach the next worker. Ask the
          // pool to kill this JVM on its separate control connection.
          const error = new Error(
            cancellationTimedOut
              ? `rhino-local: JVM did not acknowledge cancellation within ${CANCELLATION_ACK_TIMEOUT_MS}ms; JVM discarded`
              : `rhino-local: lease closed with ${this.#pending.size} job(s) still pending; JVM discarded`
          );
          this.#rejectPending(error);
          this.#pooled.discard(error.message);
        } else {
          this.#pooled.release(this.#sources.hashes());
        }
      } else {
        try {
          this.#child.stdin.write(`${JSON.stringify({ id: randomUUID(), op: "shutdown" })}\n`);
        } catch {
          // already closed
        }
      }
      if (!(await this.#waitForExit(this.#shutdownWaitMs + 1_000))) {
        this.#child.kill("SIGTERM");
        if (!(await this.#waitForExit(2_000))) await this.#forceExit();
      }
      this.#rejectPending(new Error("rhino-local: runner closed with job still pending"));
    } finally {
      await this.#removeContainer();
    }
  }

  async kill(reason?: string): Promise<void> {
    this.#closed = true;
    try {
      if (!this.#spawnError && this.#exit === null) await this.#forceExit(reason);
    } finally {
      await this.#removeContainer();
    }
  }

  async #forceExit(reason?: string): Promise<void> {
    if (this.#pooled !== undefined) this.#pooled.discard(reason ?? "JVM discarded by its borrower");
    else this.#child.kill("SIGKILL");
    if (await this.#waitForExit(KILL_EXIT_TIMEOUT_MS)) return;
    const detail = this.#pooled?.exitReason ?? reason;
    const error = new Error(
      `rhino-local: ${this.lane} JVM runner did not exit within ${KILL_EXIT_TIMEOUT_MS}ms after SIGKILL` +
        (detail === undefined ? "" : `; ${detail}`)
    );
    this.#rejectPending(error);
    this.#pooled?.disconnect();
    throw error;
  }

  #rejectPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.reject(error);
    }
  }

  #onStdout(chunk: string): void {
    this.#stdoutBuf += chunk;
    let nl = this.#stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = this.#stdoutBuf.slice(0, nl);
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      if (line.length > 0) {
        this.#dispatch(line);
      }
      nl = this.#stdoutBuf.indexOf("\n");
    }
  }

  #dispatch(line: string): void {
    let parsed: unknown;
    try {
      parsed = decodeProtocol(JSON.parse(line) as unknown);
    } catch (error) {
      const first = this.#pending.entries().next().value;
      if (first) {
        this.#pending.delete(first[0]);
        first[1].reject(
          new Error(`rhino-local: unparseable runner stdout: ${line} (${String(error)})`)
        );
      }
      return;
    }
    let response: JobResponse;
    try {
      const call = parseHostCall(parsed);
      if (call !== undefined) {
        void this.#answerCall(call);
        return;
      }
      const timing = typeof parsed === "object" && parsed !== null ? (parsed as { id?: unknown; timing?: unknown }) : undefined;
      if (timing?.timing !== undefined && typeof timing.id === "string" && this.#pending.has(timing.id)) {
        this.#timings.set(timing.id, timing.timing);
      }
      response = parseJobResponse(parsed, line);
    } catch (error) {
      const first = this.#pending.entries().next().value;
      if (first) {
        this.#pending.delete(first[0]);
        first[1].reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    const pending = this.#pending.get(response.id);
    if (!pending) {
      return;
    }
    this.#pending.delete(response.id);
    if (pending.cancelled) {
      this.#timings.delete(response.id);
      if (this.#cancellationAcks !== undefined && ![...this.#pending.values()].some((job) => job.cancelled)) {
        this.#cancellationAcks.finish(true);
      }
    } else {
      pending.resolve(response);
    }
  }

  async #answerCall(call: HostCall): Promise<void> {
    const pending = this.#pending.get(call.id);
    if (pending === undefined || pending.cancelled || pending.owner?.aborted) return;
    let reply: HostReply;
    try {
      if (pending.onCall === undefined)
        throw new EmulationFailure({ kind: "protocol", message: "rhino-local: no onCall handler for IDM job" });
      reply = await pending.onCall(call);
      // Validate serializability before writing, so a bad handler cannot strand a worker.
      const line = stringifyProtocol(reply);
      if (this.#pending.get(call.id) === pending && !pending.owner?.aborted && !this.#exit)
        this.#child.stdin.write(`${line}\n`);
      return;
    } catch (error) {
      reply = {
        type: "reply",
        id: call.id,
        seq: call.seq,
        error: hostError(error),
      };
    }
    if (this.#pending.get(call.id) === pending && !pending.owner?.aborted && !this.#exit) {
      this.#child.stdin.write(`${stringifyProtocol(reply)}\n`);
    }
  }

  #waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.#exit) return Promise.resolve(true);
    return new Promise((resolve) => {
      const exited = (): void => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      const finish = (didExit: boolean): void => {
        clearTimeout(timer);
        this.#exitWaiters.delete(exited);
        resolve(didExit);
      };
      this.#exitWaiters.add(exited);
    });
  }

  async #removeContainer(): Promise<void> {
    if (this.containerName === undefined) {
      return;
    }
    try {
      await execFileAsync("docker", ["rm", "-f", this.containerName], {
        timeout: 10_000,
      });
    } catch {
      // already removed via --rm, or never created
    }
  }
}

/**
 * Replaces a job's `prelude` and `libraries` texts by their hashes, attaching
 * under `sources` each text this JVM has not been sent yet. The JVM registers
 * a line's sources on its reader thread, in line order, before it admits or
 * refuses the job, so a text counts as shipped as soon as its line is written.
 */
class ShippedSources {
  readonly #sent: Set<string>;

  constructor(known: Iterable<string> = []) {
    this.#sent = new Set(known);
  }

  hashes(): Iterable<string> {
    return this.#sent;
  }

  forget(): void {
    this.#sent.clear();
  }

  address(payload: Record<string, unknown>): Record<string, unknown> {
    const { prelude, libraries, ...rest } = payload as {
      prelude?: string;
      libraries?: Record<string, string>;
    } & Record<string, unknown>;
    if (prelude === undefined && libraries === undefined) return payload;
    const sources: Record<string, string> = {};
    const ref = (text: string): string => {
      const hash = sourceHash(text);
      if (!this.#sent.has(hash)) {
        this.#sent.add(hash);
        sources[hash] = text;
      }
      return hash;
    };
    const out: Record<string, unknown> = { ...rest };
    if (prelude !== undefined) out.prelude = ref(prelude);
    if (libraries !== undefined) {
      const refs: Record<string, string> = {};
      for (const [id, text] of Object.entries(libraries)) refs[id] = ref(String(text));
      out.libraryRefs = refs;
    }
    if (Object.keys(sources).length > 0) out.sources = sources;
    return out;
  }
}

function unknownSource(response: JobResponse): boolean {
  return (
    response.outcome === "protocol_error" &&
    typeof response.error?.message === "string" &&
    /(?:^|: )unknown source [0-9a-f]{64}$/.test(response.error.message)
  );
}

const HASH_MEMO_LIMIT = 4096;
const hashMemo = new Map<string, string>();

/**
 * SHA-256 over UTF-16LE code units, as java/ScriptCache.java#sha256 computes
 * it. Memoized by text: the same prelude and library strings come back every
 * case, and a Map lookup is cheaper than rehashing 300 KB.
 */
function sourceHash(text: string): string {
  const known = hashMemo.get(text);
  if (known !== undefined) return known;
  const hash = createHash("sha256").update(Buffer.from(text, "utf16le")).digest("hex");
  if (hashMemo.size >= HASH_MEMO_LIMIT) hashMemo.delete(hashMemo.keys().next().value as string);
  hashMemo.set(text, hash);
  return hash;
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
