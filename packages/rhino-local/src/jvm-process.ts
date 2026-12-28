/** One JVM speaking the line protocol: starting it, sending jobs, answering host calls, and stopping it. */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { EmulationFailure, responseFailure } from "./emulation.ts";
import { hostError } from "./host-error.ts";
import { checkEnvironment, parseEnvironment, type Launch, type RunnerEnvironment } from "./jvm.ts";
import { PooledChild } from "./pool.ts";
import { decodeProtocol, stringifyProtocol } from "./protocol-values.ts";
import { parseHostCall, parseJobResponse, type HostCall, type HostReply, type JobResponse } from "./protocol.ts";
import { recordTiming, since, timingPath } from "./timing.ts";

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

/**
 * A timing row's fault flag: `outcome` is the script's own, so a run whose
 * script caught a harness refusal says "ok" though the run failed.
 */
function faultFlag(response: JobResponse): { emulationFault: boolean; faultIds?: string[] } {
  const failure = responseFailure(response);
  const ids = [...new Set((failure?.faults ?? []).map((fault) => fault.id))].sort();
  return { emulationFault: failure !== undefined, ...(ids.length > 0 ? { faultIds: ids } : {}) };
}

/** One JVM. A runner holds one or two. */
export class JvmProcess {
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

