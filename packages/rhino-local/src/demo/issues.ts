/**
 * Issues: named faults a presenter turns on and off while the demo runs, read from `--issues`.
 *
 *   {"sms-provider": {"label": "SMS provider failing", "description": "...", "kind": "http",
 *                     "match": "^https://sms\\.example\\.com/", "responses": [{"share": 1, "status": 503}],
 *                     "addLatencyMs": 800},
 *    "login-slow":   {"label": "Login slow", "kind": "endpoint", "path": "https://tenant.example.com/am/json/...",
 *                     "share": 0.5, "slower": 4}}
 *
 * The kinds are those of `breaks.ts` (`node-fails`, `endpoint`, `template`, `surge`, with the same
 * parameters minus the time window) and `http`: a journey's outbound call whose URL matches (the
 * mix's `http` matching) gets the given responses instead of the mix's, plus optional added latency.
 *
 * An issue is a list of windows `[from, to)` in virtual time, which is all a break is. Turning an
 * issue on opens a window at the virtual now; turning it off closes it at the virtual now;
 * `forMinutes` opens it with its end already known. So the faults are the same code as the
 * scheduled breaks, an event is judged by its own scheduled time (a driver running late applies
 * the issue as it stood at the event's time), and a closed window stays in the history.
 */
import { BREAK_KINDS, BreakError, parseBreakKind, type Break, type BreakKind } from "./breaks.ts";
import { Check } from "./check.ts";
import { httpRule, type HttpRule } from "./mix.ts";

export type IssueKind =
  | BreakKind
  | { readonly kind: "http"; readonly rule: HttpRule; readonly addLatencyMs: number };

export type IssueDef = {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly spec: IssueKind;
};

export class IssuesError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid issues file:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "IssuesError";
    this.problems = problems;
  }
}

/** A window's end while it has none. */
export const FOREVER = 1n << 62n;

/** Break indexes of issue windows start here, clear of any `--breaks` file's positions. */
const WINDOW_INDEX_BASE = 1_000_000;

export type IssueWindow = { readonly seq: number; readonly from: bigint; to: bigint };

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function parseIssues(text: string): IssueDef[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new IssuesError([`not JSON: ${error instanceof Error ? error.message : String(error)}`]);
  }
  const c = new Check();
  const top = c.object(value, "issues", Object.keys((value ?? {}) as object));
  if (top === undefined) throw new IssuesError(c.problems);
  const out: IssueDef[] = [];
  for (const [name, raw] of Object.entries(top)) {
    const at = `issues[${JSON.stringify(name)}]`;
    if (!NAME.test(name)) c.bad(at, "the name must be letters, digits, '.', '_' or '-' (it is a URL path segment)");
    const rec = c.object(raw, at, Object.keys((raw ?? {}) as object));
    if (rec === undefined) continue;
    const label = c.string(rec["label"], `${at}.label`);
    if (rec["description"] !== undefined && typeof rec["description"] !== "string") c.bad(`${at}.description`, "must be a string");
    const kind = rec["kind"];
    const kinds = [...BREAK_KINDS, "http"];
    if (typeof kind !== "string" || !kinds.includes(kind)) {
      c.bad(`${at}.kind`, `must be one of ${kinds.join(", ")}`);
      continue;
    }
    let spec: IssueKind | undefined;
    if (kind === "http") {
      const parsed = httpRule(c, rec, at, ["kind", "label", "description", "addLatencyMs"]);
      const added = rec["addLatencyMs"] === undefined ? 0 : c.number(rec["addLatencyMs"], `${at}.addLatencyMs`, 0, 3_600_000);
      if (parsed !== undefined && added !== undefined) spec = { kind: "http", rule: parsed.rule, addLatencyMs: added };
    } else {
      try {
        spec = parseBreakKind(at, rec, kind, ["label", "description"]);
      } catch (error) {
        if (!(error instanceof BreakError)) throw error;
        c.bad(at, error.message.replace(`${at}: `, ""));
      }
    }
    if (label !== undefined && spec !== undefined) {
      out.push({ name, label, ...(typeof rec["description"] === "string" ? { description: rec["description"] } : {}), spec });
    }
  }
  if (c.problems.length > 0) throw new IssuesError(c.problems);
  return out;
}

export type IssueView = {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly kind: IssueKind["kind"];
  readonly on: boolean;
  readonly since?: bigint;
  readonly until?: bigint;
};

/** What a matching `http` issue does to one outbound call. */
export type HttpEffect = { readonly rule: HttpRule; readonly addLatencyMs: number; readonly seq: number };

export class Issues {
  readonly defs: readonly IssueDef[];
  readonly #windows = new Map<string, IssueWindow[]>();
  #seq = 0;
  #cache: { readonly breaks: readonly Break[] } | undefined;

  constructor(defs: readonly IssueDef[]) {
    this.defs = defs;
    for (const d of defs) this.#windows.set(d.name, []);
  }

  def(name: string): IssueDef | undefined {
    return this.defs.find((d) => d.name === name);
  }

  #open(name: string, now: bigint): IssueWindow | undefined {
    const last = this.#windows.get(name)?.at(-1);
    return last !== undefined && last.from <= now && now < last.to ? last : undefined;
  }

  /**
   * Turns an issue on or off at virtual time `now`. `forNs` (on only) ends it that long after.
   * Returns the window the issue is now on in, or undefined when it is off. Throws on an unknown name.
   */
  set(name: string, on: boolean, now: bigint, forNs?: bigint): IssueWindow | undefined {
    const windows = this.#windows.get(name);
    if (windows === undefined) throw new Error(`no issue named ${JSON.stringify(name)}`);
    this.#cache = undefined;
    const open = this.#open(name, now);
    if (!on) {
      if (open !== undefined) {
        if (open.to > now) open.to = now;
      }
      return undefined;
    }
    const to = forNs === undefined ? FOREVER : now + forNs;
    if (open !== undefined) {
      open.to = to;
      return open;
    }
    const window: IssueWindow = { seq: this.#seq++, from: now, to };
    windows.push(window);
    return window;
  }

  view(now: bigint): IssueView[] {
    return this.defs.map((d) => {
      const w = this.#open(d.name, now);
      return {
        name: d.name,
        label: d.label,
        ...(d.description === undefined ? {} : { description: d.description }),
        kind: d.spec.kind,
        on: w !== undefined,
        ...(w === undefined ? {} : { since: w.from, ...(w.to === FOREVER ? {} : { until: w.to }) }),
      };
    });
  }

  /** Every window of every break-kind issue, as the breaks the driver already applies. */
  breaks(): readonly Break[] {
    if (this.#cache === undefined) {
      const breaks: Break[] = [];
      for (const d of this.defs) {
        if (d.spec.kind === "http") continue;
        for (const w of this.#windows.get(d.name) ?? []) {
          breaks.push({ ...d.spec, index: WINDOW_INDEX_BASE + w.seq, from: w.from, to: w.to });
        }
      }
      this.#cache = { breaks };
    }
    return this.#cache.breaks;
  }

  /** The break `window` stands for, as `breaks()` lists it. */
  breakOf(window: IssueWindow): Break | undefined {
    return this.breaks().find((b) => b.index === WINDOW_INDEX_BASE + window.seq);
  }

  /** What an `http` issue does to a call to `url` made at `t`, or undefined when none covers it. */
  httpEffect(url: string, t: bigint): HttpEffect | undefined {
    for (const d of this.defs) {
      if (d.spec.kind !== "http" || !d.spec.rule.match.test(url)) continue;
      for (const w of this.#windows.get(d.name) ?? []) {
        if (t >= w.from && t < w.to) return { rule: d.spec.rule, addLatencyMs: d.spec.addLatencyMs, seq: w.seq };
      }
    }
    return undefined;
  }
}
