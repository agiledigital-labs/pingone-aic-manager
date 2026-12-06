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
 * mix's `http` matching) gets replacement responses or a failure-rate override, plus optional added latency.
 *
 * An issue is a list of windows `[from, to)` in virtual time, which is all a break is. Turning an
 * issue on opens a window at the virtual now; turning it off closes it at the virtual now;
 * `forMinutes` opens it with its end already known. So the faults are the same code as the
 * scheduled breaks, an event is judged by its own scheduled time (a driver running late applies
 * the issue as it stood at the event's time), and a closed window stays in the history.
 */
import { BREAK_KINDS, BreakError, parseBreakKind, type Break, type BreakKind } from "./breaks.ts";
import { Check } from "./check.ts";
import { httpMatch, httpRule, type HttpMatch, type HttpRule, type Mix } from "./mix.ts";

type FailureResponse = { readonly status: number; readonly body?: unknown };
type HttpIssue = { readonly kind: "http"; readonly addLatencyMs: number } & (
  | { readonly rule: HttpRule; readonly rate?: never }
  | { readonly rule: HttpMatch; readonly rate: FailureResponse & { readonly default: number; readonly mixMatch: string } }
);

export type IssueKind = BreakKind | HttpIssue;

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

export type IssueWindow = { readonly seq: number; readonly from: bigint; to: bigint; readonly rate?: number };

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseHttpIssue(c: Check, rec: Record<string, unknown>, at: string): HttpIssue | undefined {
  const fields = ["kind", "label", "description", "addLatencyMs"];
  const added = rec["addLatencyMs"] === undefined ? 0 : c.number(rec["addLatencyMs"], `${at}.addLatencyMs`, 0, 3_600_000);
  if (rec["rate"] === undefined) {
    const parsed = httpRule(c, rec, at, fields);
    return parsed === undefined || added === undefined ? undefined : { kind: "http", rule: parsed.rule, addLatencyMs: added };
  }
  c.object(rec, at, [...fields, "match", "rate"]);
  const rule = httpMatch(c, rec["match"], `${at}.match`);
  const rate = c.object(rec["rate"], `${at}.rate`, ["status", "body", "default", "mixMatch"]);
  if (rate === undefined) return undefined;
  const status = c.number(rate["status"], `${at}.rate.status`, 400, 599);
  if (status !== undefined && !Number.isInteger(status)) c.bad(`${at}.rate.status`, "must be an integer");
  const defaultRate = c.number(rate["default"], `${at}.rate.default`, 0, 1);
  const mixMatch = rate["mixMatch"] === undefined ? rule?.source : c.string(rate["mixMatch"], `${at}.rate.mixMatch`);
  return rule === undefined || added === undefined || status === undefined || defaultRate === undefined || mixMatch === undefined
    ? undefined
    : { kind: "http", rule, addLatencyMs: added, rate: { status, body: rate["body"], default: defaultRate, mixMatch } };
}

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
      spec = parseHttpIssue(c, rec, at);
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
  readonly rate?: number;
  readonly defaultRate?: number;
  readonly baselineRate?: number | null;
};

/** What a matching `http` issue does to one outbound call. */
export type HttpEffect = { readonly addLatencyMs: number; readonly seq: number } & (
  | { readonly responses: HttpRule["responses"]; readonly rate?: never }
  | { readonly rate: number; readonly failure: FailureResponse }
);

export class Issues {
  readonly defs: readonly IssueDef[];
  readonly #windows = new Map<string, IssueWindow[]>();
  readonly #baselines = new WeakMap<Mix, ReadonlyMap<string, number | null>>();
  #seq = 0;
  #cache: { readonly breaks: readonly Break[] } | undefined;

  constructor(defs: readonly IssueDef[]) {
    this.defs = defs;
    for (const d of defs) this.#windows.set(d.name, []);
  }

  def(name: string): IssueDef | undefined {
    return this.defs.find((d) => d.name === name);
  }

  /** Preflight each rate issue against its named rule. Null means journeys have different baselines. */
  baselines(mix: Mix): ReadonlyMap<string, number | null> {
    const cached = this.#baselines.get(mix);
    if (cached !== undefined) return cached;
    const rates = new Map<string, number | null>();
    const c = new Check();
    for (const { name, spec } of this.defs) {
      if (spec.kind !== "http" || spec.rate === undefined) continue;
      const at = `issues[${JSON.stringify(name)}].rate`;
      const { mixMatch } = spec.rate;
      for (const [tree, journey] of Object.entries(mix.journeys)) {
        const index = journey.http.findIndex((rule) => rule.source === mixMatch);
        const rule = journey.http[index];
        if (rule === undefined) continue;
        const weight = rule.responses.reduce((sum, response) => sum + response.share, 0);
        const failed = rule.responses.reduce((sum, response) => sum + (response.status >= 400 ? response.share : 0), 0);
        if (!rule.responses.some((response) => response.status < 400 && response.share > 0)) {
          c.bad(at, `mix.journeys[${JSON.stringify(tree)}].http[${index}] (${JSON.stringify(mixMatch)}) needs a positive-weight response below HTTP 400`);
        }
        const rate = failed / weight;
        const previous = rates.get(name);
        rates.set(name, previous === undefined || previous === rate ? rate : null);
      }
      if (!rates.has(name)) c.bad(at, `no mix HTTP rule has match ${JSON.stringify(mixMatch)}; set rate.mixMatch to identify a differently written rule`);
    }
    if (c.problems.length > 0) throw new IssuesError(c.problems);
    this.#baselines.set(mix, rates);
    return rates;
  }

  #open(name: string, now: bigint): IssueWindow | undefined {
    const last = this.#windows.get(name)?.at(-1);
    return last !== undefined && last.from <= now && now < last.to ? last : undefined;
  }

  /**
   * Turns an issue on or off at virtual time `now`. `forNs` (on only) ends it that long after.
   * Returns the window the issue is now on in, or undefined when it is off. Throws on an unknown name.
   */
  set(name: string, on: boolean, now: bigint, forNs?: bigint, rate?: number): IssueWindow | undefined {
    const windows = this.#windows.get(name);
    const spec = this.def(name)?.spec;
    if (windows === undefined || spec === undefined) throw new Error(`no issue named ${JSON.stringify(name)}`);
    this.#cache = undefined;
    const open = this.#open(name, now);
    if (!on) {
      if (open !== undefined) {
        if (open.to > now) open.to = now;
      }
      return undefined;
    }
    const to = forNs === undefined ? FOREVER : now + forNs;
    const currentRate = spec.kind === "http" && spec.rate !== undefined ? (rate ?? open?.rate ?? spec.rate.default) : undefined;
    if (open !== undefined) {
      if (currentRate === open.rate) {
        open.to = to;
        return open;
      }
      open.to = now;
    }
    const window: IssueWindow = { seq: this.#seq++, from: now, to, ...(currentRate === undefined ? {} : { rate: currentRate }) };
    windows.push(window);
    return window;
  }

  view(now: bigint, mix?: Mix): IssueView[] {
    const baselines = mix === undefined ? undefined : this.baselines(mix);
    return this.defs.map((d) => {
      const w = this.#open(d.name, now);
      const defaultRate = d.spec.kind === "http" ? d.spec.rate?.default : undefined;
      const baselineRate = baselines?.get(d.name);
      return {
        name: d.name,
        label: d.label,
        ...(d.description === undefined ? {} : { description: d.description }),
        kind: d.spec.kind,
        on: w !== undefined,
        ...(defaultRate === undefined ? {} : { rate: w?.rate ?? defaultRate, defaultRate }),
        ...(baselineRate === undefined ? {} : { baselineRate }),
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
  httpEffect(url: string, t: bigint, mixRule?: HttpRule): HttpEffect | undefined {
    for (const d of this.defs) {
      if (d.spec.kind !== "http" || !d.spec.rule.match.test(url)) continue;
      if (d.spec.rate !== undefined && d.spec.rate.mixMatch !== mixRule?.source) continue;
      for (const w of this.#windows.get(d.name) ?? []) {
        if (t < w.from || t >= w.to) continue;
        const effect = { addLatencyMs: d.spec.addLatencyMs, seq: w.seq };
        return d.spec.rate === undefined
          ? { ...effect, responses: d.spec.rule.responses }
          : { ...effect, rate: w.rate ?? d.spec.rate.default, failure: d.spec.rate };
      }
    }
    return undefined;
  }
}
