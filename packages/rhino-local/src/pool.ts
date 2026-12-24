/**
 * Runner JVMs that outlive one test file.
 *
 * Vitest's default `isolate: true` runs every test file in a new worker
 * process, so a JVM a file spawns dies with it: a suite of a hundred files
 * started a hundred JVMs, each paying 0.3–0.7 s to start and running every
 * case cold. The pool lives in the Vitest main process instead (the package
 * reporter starts it) and lends each worker slot a JVM over a local socket:
 * the worker's {@link RhinoRunner} speaks the same line protocol it speaks
 * to a child's stdio, and when the file ends the JVM goes back to that slot
 * rather than exiting. Overlapping shuttered useLease calls in the same worker
 * share a connection. Other borrows stay exclusive, because they can run
 * unshuttered jobs or depend on holding both runners at once.
 *
 * What reuse guarantees. Every job builds a fresh JavaScript scope
 * (`initStandardObjects()` and the whole preamble run again), and what the
 * JVM keeps between jobs — the compiled-script cache — is content-addressed
 * code, never state. So a script's JavaScript state never reaches another
 * job. Java-level state is a different matter: a script that can reach
 * `java.lang.System`, `java.util.TimeZone` or `java.lang.Thread` can change
 * the JVM itself. Behind the class shutter (a next-gen decision-node case,
 * the default) none of those classes is visible. Without it (`classShutter: false`, the IDM engine, or a raw `runner.eval` with
 * no `classAllowList`) they are, so:
 *
 * - a JVM that has run any job without a shutter is never lent to another
 *   client: it is discarded when its lease ends, and the next file starts a
 *   new one, as it would with no pool;
 * - within one lease (one file), cases share the JVM as they always have, so
 *   an unshuttered case can still leave JVM-global state for the next case in
 *   the same file.
 *
 * A JVM is also not lent again once it has exited or retired itself (a
 * spawned thread outlived its job), or while any job is still running in it.
 * Before a returned JVM goes idle the pool asks it (`op: "pool-status"`) and
 * discards it unless it is idle, not retired and has run only shuttered jobs.
 * A client that closes with a job pending kills its JVM outright. A JVM is
 * only reused by a client whose runner classes are the ones it was started
 * with (path and manifest), so rebuilding `java/*.java` in watch mode starts
 * fresh JVMs rather than testing the old build.
 * Opt out with `AIC_SCRIPT_TESTER_JVM_POOL=0`: each `useLease` then spawns and
 * closes its own JVM, as before.
 */
import { recordTiming, since, timingFile } from "./timing.ts";
import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { cacheDir, containerLaunch, ensureRhinoJar, ensureRunnerClasses, hostLaunch, type Launch } from "./jvm.ts";

/** Vitest provided-context key carrying the {@link PoolAddress} to workers. */
export const JVM_POOL_CONTEXT = "rhinoLocalJvmPool";
/** `0` turns the pool off. */
export const JVM_POOL_ENV = "AIC_SCRIPT_TESTER_JVM_POOL";

export interface PoolAddress {
  path: string;
  token: string;
}

/** The environment a worker's launch would have read; part of the pool key. */
export const LAUNCH_ENV = [
  "PATH",
  "JAVA_HOME",
  "AIC_SCRIPT_TESTER_JAVA_HOME",
  "AIC_SCRIPT_TESTER_IMAGE",
  "AIC_SCRIPT_TESTER_RHINO_JAR",
] as const;

interface Hello {
  type: "hello";
  token: string;
  kind: "host" | "container";
  cache: string;
  slot: string;
  env: Partial<Record<(typeof LAUNCH_ENV)[number], string>>;
  /** The test file borrowing, for timing rows only. */
  file?: string;
}

interface DiscardRequest {
  type: "discard";
  token: string;
  borrowId: string;
  reason: string;
}

interface Status {
  type: typeof STATUS_OP;
  id: string;
  active: number;
  retired: boolean;
  /** The JVM has run a job with no class shutter; see the module comment. */
  unshuttered: boolean;
}

/** Frames the pool adds to the runner's stdout stream; the runner never prints this prefix. */
const CONTROL = '{"type":"rhino-local-pool"';
const SOURCE_HASH = /^[0-9a-f]{64}$/;
const READY = "rhino-local-runner ready";
const RETIRED = "rhino-local-runner retired";
const STATUS_OP = "pool-status";
const STATUS = '{"type":"pool-status"';
const STATUS_TIMEOUT_MS = 2_000;

interface PoolExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  reason?: string;
}

/**
 * Whether a JVM's stderr has carried the retirement marker, read line by line
 * so a marker split across two `data` chunks is still seen. The status check
 * on return is the authority; this only stops lending sooner.
 */
/**
 * The lend decision, from a JVM's status answer and its process-side state.
 * Fail-closed: no answer, or an answer missing a field, is not lendable — so
 * each check compares with `=== false` / `=== 0` rather than testing falsiness.
 * @internal Exported for its unit test.
 */
export function lendable(status: Partial<Status> | undefined, usable: boolean): boolean {
  return (
    status !== undefined &&
    status.active === 0 &&
    status.retired === false &&
    status.unshuttered === false &&
    usable
  );
}

export class RetirementWatch {
  #partial = "";
  retired = false;

  feed(chunk: string): void {
    const text = this.#partial + chunk;
    const lines = text.split("\n");
    // The last element is an unterminated line; keep only enough of it to finish a marker.
    this.#partial = (lines.pop() ?? "").slice(-RETIRED.length * 2);
    if (lines.some((line) => line.includes(RETIRED))) this.retired = true;
  }
}

export function poolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[JVM_POOL_ENV] !== "0";
}

/** One pooled runner JVM, owned by the main process. */
class PooledJvm {
  readonly key: string;
  /** The runner classes it was started with: see {@link buildIdentity}. */
  readonly build: string;
  readonly #watch = new RetirementWatch();
  #status: { id: string; resolve: (status: Status | undefined) => void } | undefined;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #containerName: string | undefined;
  #stdout = "";
  #readyLine: string | undefined;
  #stderr = "";
  #client: Socket | undefined;
  retired = false;
  exit: PoolExit | undefined;
  #discardReason: string | undefined;
  #exitWaiters: Array<() => void> = [];
  readonly #kind: string;
  readonly #startedAt = performance.now();
  /** The test file that last held this JVM; timing rows only. */
  file: string | undefined;
  /** Names this JVM process to its clients (timing rows carry it). */
  readonly id = randomUUID();
  /**
   * Source hashes earlier clients reported having shipped to this process,
   * handed to the next client so it names them rather than sending them
   * again. The JVM keeps every registered source for its life. A hash a
   * client claims wrongly costs one unknown-source reply and a resend.
   */
  readonly known = new Set<string>();

  constructor(key: string, build: string, launch: Launch, file?: string) {
    this.key = key;
    this.file = file;
    this.#kind = launch.containerName === undefined ? "host" : "container";
    this.build = build;
    this.#containerName = launch.containerName;
    this.#child = spawn(launch.command, launch.args, { env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stderr.setEncoding("utf8");
    this.#child.stdin.on("error", () => {
      // EPIPE after the JVM died; reported through exit.
    });
    this.#child.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    this.#child.stderr.on("data", (chunk: string) => this.#onStderr(chunk));
    this.#child.on("error", (error) => this.#onExit(null, null, `could not start JVM: ${error.message}`));
    this.#child.on("exit", (code, signal) => this.#onExit(code, signal, this.#discardReason));
    this.#unref();
  }

  get usable(): boolean {
    return this.exit === undefined && !this.retired && !this.#watch.retired;
  }

  /**
   * Ask the JVM whether it may be lent again: no job running, not retired,
   * and never ran a job without a class shutter. No answer within the bound,
   * or an answer missing a field, counts as no.
   */
  async reuseRefusal(): Promise<string | undefined> {
    if (!this.usable) return this.unavailableReason();
    const id = `${STATUS_OP}-${randomUUID()}`;
    const status = await new Promise<Status | undefined>((resolve) => {
      const timer = setTimeout(() => finish(undefined), STATUS_TIMEOUT_MS);
      const finish = (value: Status | undefined): void => {
        clearTimeout(timer);
        if (this.#status?.id === id) this.#status = undefined;
        resolve(value);
      };
      this.#status = { id, resolve: finish };
      this.write(JSON.stringify({ id, op: STATUS_OP }));
    });
    if (status?.retired === true) this.retired = true;
    if (lendable(status, this.usable)) return undefined;
    if (!this.usable) return this.unavailableReason();
    if (status === undefined) return `JVM pool status check timed out after ${STATUS_TIMEOUT_MS}ms`;
    if (status.active > 0) return `JVM returned with ${status.active} active job(s)`;
    if (status.unshuttered === true) return "JVM ran unshuttered work";
    return "JVM returned an invalid pool status";
  }

  unavailableReason(): string {
    if (this.exit !== undefined) {
      const { code, signal, reason } = this.exit;
      return reason ?? `JVM runner exited (code=${code}, signal=${signal})`;
    }
    return this.#discardReason ?? "JVM retired after a spawned thread survived cleanup";
  }

  attach(client: Socket): void {
    this.#client = client;
    this.#ref();
    if (this.exit !== undefined) this.#sendExit(client, this.exit);
    else this.#announceReady();
  }

  #announceReady(): void {
    const client = this.#client;
    if (client === undefined || this.#readyLine === undefined) return;
    // A later client gets only the ready line, not an earlier one's diagnostics.
    this.#send(client, { jvm: this.id, known: [...this.known], stderr: `${this.#readyLine}\n` });
  }

  detach(client: Socket): void {
    if (this.#client !== client) return;
    this.#client = undefined;
    this.#unref();
  }

  write(line: string): boolean {
    return this.exit === undefined ? this.#child.stdin.write(`${line}\n`) : true;
  }

  onDrain(fn: () => void): void {
    this.#child.stdin.once("drain", fn);
  }

  async stop(): Promise<void> {
    if (this.exit === undefined) {
      try {
        this.#child.stdin.write(`${JSON.stringify({ id: randomUUID(), op: "shutdown" })}\n`);
      } catch {
        // already closed
      }
      if (!(await this.#exited(7_000))) {
        this.#child.kill("SIGKILL");
        await this.#exited(2_000);
      }
    }
    await this.#removeContainer();
  }

  /** Also the synchronous last resort at process exit. */
  kill(reason = "JVM pool stopped"): void {
    this.#discardReason ??= reason;
    this.retired = true;
    if (this.exit === undefined) this.#child.kill("SIGKILL");
  }

  #exited(ms: number): Promise<boolean> {
    if (this.exit !== undefined) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      this.#exitWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  #onStdout(chunk: string): void {
    this.#stdout += chunk;
    let nl = this.#stdout.indexOf("\n");
    while (nl !== -1) {
      const line = this.#stdout.slice(0, nl + 1);
      this.#stdout = this.#stdout.slice(nl + 1);
      nl = this.#stdout.indexOf("\n");
      if (line.startsWith(STATUS)) {
        this.#onStatus(line);
        continue;
      }
      // A response for a client that has gone is dropped: its job ids mean nothing to the next.
      this.#client?.write(line);
    }
  }

  #onStatus(line: string): void {
    let status: Status | undefined;
    try {
      status = JSON.parse(line) as Status;
    } catch {
      status = undefined;
    }
    if (status !== undefined && this.#status?.id === status.id) this.#status.resolve(status);
  }

  #onStderr(chunk: string): void {
    if (this.#readyLine === undefined) {
      this.#stderr += chunk;
      const at = this.#stderr.indexOf(READY);
      const end = at === -1 ? -1 : this.#stderr.indexOf("\n", at);
      if (end !== -1) {
        this.#readyLine = this.#stderr.slice(at, end);
        this.#stderr = this.#stderr.slice(end + 1);
        recordTiming({ type: "spawn", lane: this.#kind, jvmId: this.id, pooled: true, spawnToReadyMs: since(this.#startedAt), ...(this.file === undefined ? {} : { file: this.file }) });
        if (this.exit === undefined) this.#announceReady();
      }
      return;
    }
    this.#watch.feed(chunk);
    // Kept short: it only feeds the exit message of whoever holds the JVM when it dies.
    this.#stderr = (this.#stderr + chunk).slice(-64_000);
    if (this.exit === undefined && this.#client !== undefined) this.#send(this.#client, { stderr: chunk });
  }

  #onExit(code: number | null, signal: NodeJS.Signals | null, reason?: string): void {
    if (this.exit !== undefined) return;
    this.exit = { code, signal, ...(reason === undefined ? {} : { reason }) };
    this.#status?.resolve(undefined);
    for (const waiter of this.#exitWaiters.splice(0)) waiter();
    if (this.#client !== undefined) this.#sendExit(this.#client, this.exit);
  }

  #sendExit(client: Socket, exit: PoolExit): void {
    this.#send(client, { stderr: this.#stderr, exit });
    // stdin can die without a drain. Read the client's FIN even if we had
    // paused its requests to apply backpressure.
    client.resume();
    client.end();
  }

  #send(client: Socket, frame: Record<string, unknown>): void {
    client.write(`${JSON.stringify({ type: "rhino-local-pool", ...frame })}\n`);
  }

  // An idle pooled JVM must not keep the Vitest main process alive.
  #ref(): void {
    this.#child.ref();
    for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) (stream as unknown as { ref?: () => void }).ref?.();
  }

  #unref(): void {
    this.#child.unref();
    for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
  }

  async #removeContainer(): Promise<void> {
    if (this.#containerName === undefined) return;
    await new Promise<void>((resolve) => {
      execFile("docker", ["rm", "-f", this.#containerName as string], { timeout: 10_000 }, () => resolve());
    });
  }
}

export interface PoolOptions {
  /**
   * The runner classes directory for a lend. Defaults to `ensureRunnerClasses`;
   * tests substitute a second build to prove a JVM is not reused across builds.
   * @internal
   */
  classes?: (jar: string, cache: string) => Promise<string>;
}

/** The main-process side: a socket server lending JVMs to worker slots. */
export class JvmPool {
  readonly address: PoolAddress;
  readonly #server: Server;
  readonly #dir: string;
  readonly #idle = new Map<string, PooledJvm[]>();
  readonly #all = new Set<PooledJvm>();
  /** Only the live loan can discard the JVM it holds. */
  readonly #loans = new Map<string, (reason: string) => void>();
  #stopped = false;
  #started = 0;
  /** Concurrent worker slots must launch the same cold build, not competing copies. */
  readonly #preparing = new Map<string, Promise<{ jar: string; classes: string }>>();
  /** Status checks in progress, per key: a lend waits for them rather than spawning beside them. */
  readonly #returning = new Map<string, Set<Promise<void>>>();
  readonly #onExit = (): void => {
    for (const jvm of this.#all) jvm.kill();
    rmSync(this.#dir, { recursive: true, force: true });
  };

  readonly #classes: (jar: string, cache: string) => Promise<string>;

  private constructor(server: Server, dir: string, address: PoolAddress, options: PoolOptions) {
    this.#server = server;
    this.#dir = dir;
    this.address = address;
    this.#classes = options.classes ?? ((jar, cache) => ensureRunnerClasses(jar, { cache }));
  }

  static async start(options: PoolOptions = {}): Promise<JvmPool> {
    // A private directory: the socket admits whoever can open it, and it runs scripts.
    const dir = mkdtempSync(join(process.platform === "win32" ? tmpdir() : shortTmp(), "rhino-pool-"));
    const path =
      process.platform === "win32" ? `\\\\.\\pipe\\rhino-local-${randomUUID()}` : join(dir, "pool.sock");
    const token = randomBytes(24).toString("hex");
    const server = createServer();
    const pool = new JvmPool(server, dir, { path, token }, options);
    server.on("connection", (socket) => pool.#serve(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    process.once("exit", pool.#onExit);
    return pool;
  }

  /** How many JVMs this pool has started; for tests and the benchmark. */
  get started(): number {
    return this.#started;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    process.off("exit", this.#onExit);
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await Promise.all([...this.#all].map((jvm) => jvm.stop()));
    this.#all.clear();
    this.#idle.clear();
    rmSync(this.#dir, { recursive: true, force: true });
  }

  #serve(socket: Socket): void {
    socket.setEncoding("utf8");
    socket.setNoDelay(true);
    let buffer = "";
    let state: "hello" | "lending" | "attached" | "closed" = "hello";
    let jvm: PooledJvm | undefined;
    let borrowId: string | undefined;
    const queued: string[] = [];
    const fail = (reason: string): void => {
      if (state === "closed") return;
      state = "closed";
      const frame = { type: "rhino-local-pool", exit: { code: null, signal: null, reason } };
      socket.end(`${JSON.stringify(frame)}\n`);
    };
    const forward = (held: PooledJvm, line: string): void => {
      if (line.startsWith(CONTROL)) {
        // The only data-socket control is the client's source hashes on release.
        let frame: { known?: unknown } | null = null;
        try { frame = JSON.parse(line) as { known?: unknown } | null; } catch { /* refused below */ }
        if (Array.isArray(frame?.known)) {
          for (const hash of frame.known) if (typeof hash === "string" && SOURCE_HASH.test(hash)) held.known.add(hash);
          return;
        }
        held.kill("invalid JVM pool release frame");
        return;
      }
      if (!held.write(line)) {
        socket.pause();
        held.onDrain(() => socket.resume());
      }
    };
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (state === "attached" && jvm !== undefined) {
          forward(jvm, line);
        } else if (state === "lending") {
          queued.push(line);
        } else if (state === "hello") {
          const request = parseRequest(line, this.address.token);
          if (request === undefined) {
            fail("JVM pool handshake refused");
            return;
          }
          if (request.type === "discard") {
            state = "closed";
            this.#loans.get(request.borrowId)?.(request.reason);
            socket.end();
            return;
          }
          state = "lending";
          borrowId = randomUUID();
          this.#loans.set(borrowId, (reason) => {
            if (state === "closed") return;
            jvm?.kill(reason);
            // End the loan at the pool, which owns both the JVM and its
            // possibly paused socket. This also works if SIGKILL takes time.
            release();
            socket.destroy();
          });
          socket.write(`${JSON.stringify({ type: "rhino-local-pool", borrowId })}\n`);
          this.#lend(request, () => state === "closed").then(
            (lent) => {
              if (lent === undefined) return;
              if (state === "closed") {
                this.#return(lent);
                return;
              }
              jvm = lent;
              state = "attached";
              lent.attach(socket);
              for (const line of queued.splice(0)) forward(lent, line);
            },
            (error: unknown) => fail(error instanceof Error ? error.message : String(error))
          );
        }
      }
    });
    const release = (): void => {
      state = "closed";
      if (borrowId !== undefined) this.#loans.delete(borrowId);
      // A partial line from a client that went away is dropped, never forwarded.
      buffer = "";
      if (jvm !== undefined) {
        jvm.detach(socket);
        this.#return(jvm);
        jvm = undefined;
      }
    };
    socket.on("end", release);
    socket.on("close", release);
    socket.on("error", () => {
      // close follows
    });
  }

  async #lend(hello: Hello, cancelled: () => boolean): Promise<PooledJvm | undefined> {
    const key = JSON.stringify([hello.kind, hello.cache, hello.slot, hello.env]);
    if (this.#stopped) throw new Error("JVM pool is stopped");
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of LAUNCH_ENV) {
      if (hello.env[name] === undefined) delete env[name];
      else env[name] = hello.env[name];
    }
    // Content-addressed and cheap once built; asked on every lend so an edited
    // runner is never served by a JVM started from the previous build.
    const preparingKey = JSON.stringify([hello.cache, hello.env]);
    let preparing = this.#preparing.get(preparingKey);
    if (preparing === undefined) {
      preparing = (async () => {
        const jar = await ensureRhinoJar(hello.cache, undefined, env);
        return { jar, classes: await this.#classes(jar, hello.cache) };
      })();
      this.#preparing.set(preparingKey, preparing);
    }
    const prepared = await preparing.finally(() => {
      if (this.#preparing.get(preparingKey) === preparing) this.#preparing.delete(preparingKey);
    });
    const { jar, classes } = prepared;
    // A return can start during build preparation. Check immediately before
    // the lending decision, including new returns that arrived while waiting.
    let returning = this.#returning.get(key);
    while (returning !== undefined) {
      await Promise.all(returning);
      returning = this.#returning.get(key);
    }
    if (cancelled()) return undefined;
    if (this.#stopped) throw new Error("JVM pool is stopped");
    const build = buildIdentity(classes);
    const idle = this.#idle.get(key) ?? [];
    while (idle.length > 0) {
      const jvm = idle.pop() as PooledJvm;
      if (jvm.usable && jvm.build === build) {
        jvm.file = hello.file;
        return jvm;
      }
      this.#discard(jvm, jvm.usable ? "runner build changed" : jvm.unavailableReason());
    }
    const launch = hello.kind === "host" ? hostLaunch(classes, jar, env) : containerLaunch(classes, jar, env);
    const jvm = new PooledJvm(key, build, launch, hello.file);
    this.#all.add(jvm);
    this.#started += 1;
    return jvm;
  }

  #return(jvm: PooledJvm): void {
    if (this.#stopped || !jvm.usable) {
      this.#discard(jvm, this.#stopped ? "JVM pool stopped" : jvm.unavailableReason());
      return;
    }
    const checks = this.#returning.get(jvm.key) ?? new Set<Promise<void>>();
    this.#returning.set(jvm.key, checks);
    const check = jvm.reuseRefusal().then((reason) => {
      checks.delete(check);
      if (checks.size === 0) this.#returning.delete(jvm.key);
      if (this.#stopped || reason !== undefined) {
        if (reason !== undefined) jvm.kill(reason);
        this.#discard(jvm, reason ?? "JVM pool stopped");
        return;
      }
      const idle = this.#idle.get(jvm.key) ?? [];
      idle.push(jvm);
      this.#idle.set(jvm.key, idle);
    });
    checks.add(check);
  }

  #discard(jvm: PooledJvm, reason: string): void {
    this.#all.delete(jvm);
    recordTiming({ type: "pool-discard", jvmId: jvm.id, reason, ...(jvm.file === undefined ? {} : { file: jvm.file }) });
    void jvm.stop();
  }
}

/**
 * Which build a classes directory holds: its path and its manifest
 * (`.complete`, a hash of every class file). The path alone is not enough:
 * the package's prebuilt `dist/classes` keeps its path when `npm run build`
 * rewrites it, so a JVM started from the old classes would be reused.
 */
function buildIdentity(classes: string): string {
  let manifest: string;
  try {
    manifest = createHash("sha256").update(readFileSync(join(classes, ".complete"))).digest("hex");
  } catch {
    // No manifest to read: a fresh identity, so nothing is reused on a guess.
    manifest = `unread-${randomUUID()}`;
  }
  return `${classes}\0${manifest}`;
}

function parseRequest(line: string, token: string): Hello | DiscardRequest | undefined {
  try {
    const request = JSON.parse(line) as Partial<Hello> | Partial<DiscardRequest>;
    if (request.token !== token) return undefined;
    if (request.type === "discard") {
      return typeof request.borrowId === "string" && typeof request.reason === "string"
        ? request as DiscardRequest
        : undefined;
    }
    if (
      request.type !== "hello" ||
      (request.kind !== "host" && request.kind !== "container") ||
      typeof request.cache !== "string" ||
      typeof request.slot !== "string" ||
      typeof request.env !== "object" ||
      request.env === null ||
      (request.file !== undefined && typeof request.file !== "string")
    ) {
      return undefined;
    }
    return request as Hello;
  } catch {
    return undefined;
  }
}

/** Unix socket paths are limited to ~104 bytes; a long TMPDIR would exceed it. */
function shortTmp(): string {
  const dir = tmpdir();
  return dir.length > 60 ? "/tmp" : dir;
}

/**
 * The worker side: a child-process lookalike whose stdio is a pooled JVM.
 * {@link JvmProcess} drives it exactly as it drives a spawned JVM, except that
 * closing it returns the JVM to the pool instead of shutting it down.
 */
export class PooledChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly #address: PoolAddress;
  readonly #socket: Socket;
  #borrowId: string | undefined;
  #buffer = "";
  #exited = false;
  #connectionError: string | undefined;
  #discardReason: string | undefined;
  exitReason: string | undefined;

  constructor(address: PoolAddress, kind: "host" | "container", slot: string, cache: string = cacheDir()) {
    super();
    this.#address = address;
    const env: Hello["env"] = {};
    for (const name of LAUNCH_ENV) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const file = timingFile();
    const hello: Hello = { type: "hello", token: address.token, kind, cache, slot, env, ...(file === undefined ? {} : { file }) };
    const socket = createConnection(address.path);
    this.#socket = socket;
    socket.setEncoding("utf8");
    socket.setNoDelay(true);
    socket.write(`${JSON.stringify(hello)}\n`);
    this.stdin = new Writable({
      decodeStrings: false,
      write: (chunk: string, _encoding, callback): void => {
        if (this.#released || socket.destroyed) {
          callback(new Error("rhino-local: JVM pool connection is closed"));
          return;
        }
        socket.write(chunk, () => callback());
      },
    });
    socket.on("data", (chunk: string) => this.#onData(chunk));
    socket.on("error", (error) => {
      this.#connectionError = `JVM pool connection failed: ${error.message}`;
    });
    socket.on("close", () => this.#exit({
      code: null,
      signal: null,
      ...(this.#released ? {} : { reason: this.#connectionError ?? "JVM pool connection closed before reporting the JVM exit" }),
    }));
  }

  #released = false;
  /** The pool's name for the JVM this connection holds; set before its ready line arrives. */
  jvmId: string | undefined;
  /** Source hashes the pool says this JVM already holds; set before its ready line arrives. */
  knownSources: readonly string[] = [];

  /** Return the JVM to the pool, telling it which source hashes this lease shipped. */
  release(shipped: Iterable<string> = []): void {
    if (this.#released) return;
    this.#released = true;
    const known = [...shipped];
    if (known.length === 0) this.#socket.end();
    else this.#socket.end(`${JSON.stringify({ type: "rhino-local-pool", known })}\n`);
  }

  /** Destroy the JVM rather than return it: the pool will start a fresh one for the slot. */
  kill(_signal?: NodeJS.Signals): boolean {
    this.discard("JVM discarded by its borrower");
    return true;
  }

  discard(reason: string): void {
    if (this.#exited) return;
    this.#discardReason ??= reason;
    this.exitReason = this.#discardReason;
    this.#released = true;
    this.#requestDiscard();
  }

  /** The worker's last resort if even the pool control request times out. */
  disconnect(): void {
    this.#socket.destroy();
  }

  #requestDiscard(): void {
    if (this.#borrowId === undefined || this.#discardReason === undefined) return;
    const request: DiscardRequest = {
      type: "discard",
      token: this.#address.token,
      borrowId: this.#borrowId,
      reason: this.#discardReason,
    };
    // The pool may have paused the data socket behind JVM stdin. Use a
    // separate connection that can still reach the pool in that state.
    const control = createConnection(this.#address.path);
    control.on("error", () => { /* the data connection's exit deadline bounds this */ });
    control.unref();
    control.resume();
    control.end(`${JSON.stringify(request)}\n`);
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let nl = this.#buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.#buffer.slice(0, nl + 1);
      this.#buffer = this.#buffer.slice(nl + 1);
      nl = this.#buffer.indexOf("\n");
      if (!line.startsWith(CONTROL)) {
        this.stdout.write(line);
        continue;
      }
      const frame = JSON.parse(line) as { borrowId?: unknown; jvm?: unknown; known?: unknown; stderr?: string; exit?: PoolExit };
      if (typeof frame.borrowId === "string" && this.#borrowId === undefined) {
        this.#borrowId = frame.borrowId;
        this.#requestDiscard();
      }
      if (typeof frame.jvm === "string") this.jvmId = frame.jvm;
      if (Array.isArray(frame.known)) this.knownSources = frame.known.filter((h): h is string => typeof h === "string");
      if (frame.stderr !== undefined) this.stderr.write(frame.stderr);
      if (frame.exit !== undefined) this.#exit(frame.exit);
    }
  }

  #exit({ code, signal, reason }: PoolExit): void {
    if (this.#exited) return;
    this.#exited = true;
    this.exitReason = this.#discardReason ?? reason;
    // Do not let a file boundary overtake the exit frame. The stderr data
    // listeners run synchronously because JvmProcess consumes a flowing stream.
    this.emit("exit", code, signal);
  }
}
