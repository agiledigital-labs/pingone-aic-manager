/**
 * The shared clock. Mirrors Kikori's `kikori-event/src/clock.rs`: when
 * `KIKORI_CLOCK` names a JSON file `{real_origin, virtual_origin, rate}`, now is
 * `virtual_origin + (real now - real_origin) * rate`; with no variable it is
 * real time. Arithmetic is exact integer nanoseconds (the rate is decomposed
 * into its binary mantissa and exponent), truncating toward zero as Kikori's
 * does.
 *
 * The file is live. A rate of 0 is a paused clock. A writer replaces the file
 * atomically and keeps time continuous (`changeClockFile`); a reader re-reads it
 * at most once per real second, keeps the last good clock when the file turns
 * unreadable (warning once per distinct problem), and never returns a time
 * earlier than one it returned before.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { formatRfc3339Ns, parseRfc3339Ns } from "./time.ts";

/** The environment variable naming the clock file. */
export const CLOCK_ENV = "KIKORI_CLOCK";

export interface Clock {
  /** Now, in nanoseconds since the epoch, on this clock. */
  nowNs(): bigint;
}

/** The source of real time, in nanoseconds since the epoch. Injectable for tests. */
export type RealNowNs = () => bigint;

export const systemNowNs: RealNowNs = () => BigInt(Date.now()) * 1_000_000n;

export type ClockSpec = {
  readonly realOriginNs: bigint;
  readonly virtualOriginNs: bigint;
  readonly rate: number;
};

/** Parses the clock file's text. Throws a `clock file: …` error naming what is wrong. */
export function parseClock(text: string): ClockSpec {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`clock file: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("clock file: must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const time = (key: string): bigint => {
    const raw = record[key];
    if (typeof raw !== "string") {
      throw new Error(`clock file: ${key} must be an RFC 3339 string`);
    }
    try {
      return parseRfc3339Ns(raw);
    } catch (error) {
      throw new Error(`clock file: ${key}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  };
  const rate = record["rate"];
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
    throw new Error("clock file: rate must be a non-negative number (0 is paused)");
  }
  return { realOriginNs: time("real_origin"), virtualOriginNs: time("virtual_origin"), rate };
}

/** `m * 2^e` exactly equal to the positive finite double `rate`. */
function decompose(rate: number): { m: bigint; e: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, rate);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const mantissa = bits & ((1n << 52n) - 1n);
  return exponent === 0
    ? { m: mantissa, e: -1074 }
    : { m: mantissa | (1n << 52n), e: exponent - 1075 };
}

/** The virtual time at real time `realNs`. */
export function virtualAt(spec: ClockSpec, realNs: bigint): bigint {
  const { m, e } = decompose(spec.rate);
  const product = (realNs - spec.realOriginNs) * m;
  const scaled = e >= 0 ? product << BigInt(e) : product / (1n << BigInt(-e));
  return spec.virtualOriginNs + scaled;
}

export function realClock(realNowNs: RealNowNs = systemNowNs): Clock {
  return { nowNs: realNowNs };
}

export function virtualClock(spec: ClockSpec, realNowNs: RealNowNs = systemNowNs): Clock {
  return { nowNs: () => virtualAt(spec, realNowNs()) };
}

/** How often a reader looks at the clock file again, in real milliseconds. */
export const RECHECK_MS = 1000;

/** A clock that follows a file. */
export interface FileClock extends Clock {
  readonly path: string;
  /** Re-reads the file now, whatever the recheck interval says. For a process that has just written it. */
  refresh(): void;
  /** The spec in force: the last good one. */
  spec(): ClockSpec;
}

/**
 * A clock that follows the file at `path`. Read at once (a missing or bad file throws, so a bad
 * start fails); after that, at most once per `RECHECK_MS` of real time, and a file that cannot be
 * read or parsed keeps the last good spec. `warn` hears each distinct problem once and is told
 * again when the file recovers.
 */
export function fileClock(
  path: string,
  realNowNs: RealNowNs = systemNowNs,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
  warn: (message: string) => void = (m) => console.error(m),
): FileClock {
  let text: string;
  try {
    text = readFile(path);
  } catch (error) {
    throw new Error(`${CLOCK_ENV}=${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  let spec = parseClock(text);
  let lastText = text;
  let checkedAt = realNowNs();
  let floor: bigint | undefined;
  let lastProblem: string | undefined;
  const reread = (realNs: bigint): void => {
    checkedAt = realNs;
    try {
      const next = readFile(path);
      if (next !== lastText) {
        spec = parseClock(next);
        lastText = next;
      }
      if (lastProblem !== undefined) {
        warn(`${CLOCK_ENV}=${path}: readable again; following it`);
        lastProblem = undefined;
      }
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== lastProblem) {
        lastProblem = problem;
        warn(`${CLOCK_ENV}=${path}: ${problem}; keeping the last good clock`);
      }
    }
  };
  return {
    path,
    spec: () => spec,
    refresh: () => reread(realNowNs()),
    nowNs() {
      const real = realNowNs();
      const since = real - checkedAt;
      if (since >= BigInt(RECHECK_MS) * 1_000_000n || since < 0n) reread(real);
      let t = virtualAt(spec, real);
      if (floor !== undefined && t < floor) t = floor;
      floor = t;
      return t;
    },
  };
}

/** What a writer asks of the clock. */
export type ClockChange = { readonly rate: number };

/**
 * Rewrites the clock file at `path` with a new rate, atomically (a temp file in the same
 * directory, renamed over it) and continuously: the new `real_origin` is the real instant of the
 * change and the new `virtual_origin` is what the old file said the virtual time was then. Returns
 * the new spec. A missing or bad file throws, and nothing is written.
 */
export function changeClockFile(path: string, change: ClockChange, realNowNs: RealNowNs = systemNowNs): ClockSpec {
  if (typeof change.rate !== "number" || !Number.isFinite(change.rate) || change.rate < 0) {
    throw new Error("clock rate must be a non-negative number (0 is paused)");
  }
  const old = parseClock(readFileSync(path, "utf8"));
  const real = realNowNs();
  const next: ClockSpec = { realOriginNs: real, virtualOriginNs: virtualAt(old, real), rate: change.rate };
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${real}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify({ real_origin: formatRfc3339Ns(next.realOriginNs), virtual_origin: formatRfc3339Ns(next.virtualOriginNs), rate: next.rate })}\n`);
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // never created
    }
    throw error;
  }
  return next;
}

/**
 * The process's clock: following the file when `KIKORI_CLOCK` names one, real otherwise. The
 * file is read here; a missing or bad file throws.
 */
export function clockFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  realNowNs: RealNowNs = systemNowNs,
  readFile?: (path: string) => string,
  warn?: (message: string) => void,
): Clock | FileClock {
  const path = env[CLOCK_ENV];
  if (path === undefined || path === "") {
    return realClock(realNowNs);
  }
  return fileClock(path, realNowNs, readFile, warn);
}
