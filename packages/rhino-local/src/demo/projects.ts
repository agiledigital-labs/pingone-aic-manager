/**
 * Projects: groups of journeys that change together, deployed state by state while the demo runs.
 * Read from `--projects`:
 *
 *   {"login": {"label": "Login", "description": "...",
 *              "states": [
 *                {"label": "Baseline"},
 *                {"id": "mfa", "label": "Adds MFA", "trees": {...}, "nodes": {...}, "scripts": {...},
 *                 "engine": {"esv": {"esv.sms.url": "https://sms.example.com"}},
 *                 "mix": {"journeys": {"Login": {"steps": [...], "http": [...]}}}}]}}
 *
 * A state is a fragment: its `trees`, `nodes` (by node type, then id) and `scripts` replace the
 * same-keyed entries of the `--journeys` file while the state is current; `engine.esv` entries
 * replace the same-named ones; `mix.journeys.<tree>` replaces the named fields (not `users`: the
 * seeded people are fixed at start) of that tree's entry in the `--mix` file. A fragment is relative
 * to the base files, not to the state before it, so any state can be deployed from any other.
 *
 * How a deploy is written to the logs is a mode, `"deploy": "promotion" | "rest"`, set per project
 * and, for all of them, in a reserved top-level `"$defaults": {"deploy": ...}` (it cannot clash with
 * a project name, which starts with a letter or digit). `rest`, the default when neither says, is
 * the config writes of a REST change, one set per object, at the instant of the deploy. `promotion`
 * is what a deploy between environments logs (`promotion-records.ts`): promotion-API calls and
 * rolling restarts, over some virtual minutes, the new state going live partway through. The
 * default is `rest` so a projects file written before the mode existed behaves as it did.
 *
 * Two projects may not touch the same thing (a tree, a node, a script, an ESV, a mix tree): the
 * start is refused, naming both. Every state of every project is built and validated at start with
 * the validation the driver uses; a deploy is validated again against what is live (the other
 * projects may be in any state) and, if that fails, refused with nothing changed.
 */
import { JourneyConfig } from "../journey/config.ts";
import type { JourneyConfigInput } from "../journey/types.ts";
import { Check } from "./check.ts";
import type { Change } from "./deploy-records.ts";
import { engineSettings, type EngineSettings } from "./load.ts";
import { MixError, parseMix, type Mix } from "./mix.ts";

export type Fragment = {
  readonly trees: Readonly<Record<string, unknown>>;
  readonly nodes: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly scripts: Readonly<Record<string, unknown>>;
  readonly esv: Readonly<Record<string, string | null>>;
  readonly mix: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
};

export type ProjectState = { readonly id: string; readonly label: string; readonly description?: string; readonly fragment: Fragment };
export type DeployMode = "promotion" | "rest";
export type ProjectDef = {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly deploy: DeployMode;
  readonly states: readonly ProjectState[];
};

export class ProjectsError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[], what = "projects file") {
    super(`invalid ${what}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ProjectsError";
    this.problems = problems;
  }
}

/** A refused deploy: nothing changed. */
export class DeployError extends Error {
  readonly kind: "unknown" | "invalid" | "busy";
  constructor(kind: "unknown" | "invalid" | "busy", message: string) {
    super(message);
    this.name = "DeployError";
    this.kind = kind;
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MIX_KEYS_REFUSED = ["users"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseProjects(text: string): ProjectDef[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ProjectsError([`not JSON: ${error instanceof Error ? error.message : String(error)}`]);
  }
  const c = new Check();
  const top = c.object(value, "projects", Object.keys((value ?? {}) as object));
  if (top === undefined) throw new ProjectsError(c.problems);
  const out: ProjectDef[] = [];
  let defaultMode: DeployMode = "rest";
  if (top["$defaults"] !== undefined) {
    const d = c.object(top["$defaults"], "projects.$defaults", ["deploy"]);
    if (d?.["deploy"] !== undefined) defaultMode = deployMode(c, d["deploy"], "projects.$defaults.deploy") ?? defaultMode;
  }
  for (const [name, raw] of Object.entries(top)) {
    if (name === "$defaults") continue;
    const at = `projects[${JSON.stringify(name)}]`;
    if (!NAME.test(name)) c.bad(at, "the name must be letters, digits, '.', '_' or '-' (it is a URL path segment)");
    const p = c.object(raw, at, ["label", "description", "deploy", "states"]);
    if (p === undefined) continue;
    const label = c.string(p["label"], `${at}.label`);
    if (p["description"] !== undefined && typeof p["description"] !== "string") c.bad(`${at}.description`, "must be a string");
    const mode = p["deploy"] === undefined ? defaultMode : (deployMode(c, p["deploy"], `${at}.deploy`) ?? defaultMode);
    const rawStates = c.array(p["states"], `${at}.states`, 1) ?? [];
    const states: ProjectState[] = [];
    const ids = new Set<string>();
    for (const [i, rs] of rawStates.entries()) {
      const sp = `${at}.states[${i}]`;
      const s = c.object(rs, sp, ["id", "label", "description", "trees", "nodes", "scripts", "engine", "mix"]);
      if (s === undefined) continue;
      const slabel = c.string(s["label"], `${sp}.label`);
      let id = `state-${i}`;
      if (s["id"] !== undefined) {
        const given = c.string(s["id"], `${sp}.id`);
        if (given !== undefined) {
          if (/^\d+$/.test(given)) c.bad(`${sp}.id`, "must not be all digits (a number names a state by position)");
          id = given;
        }
      }
      if (ids.has(id)) c.bad(`${sp}.id`, `${JSON.stringify(id)} is used twice in this project`);
      ids.add(id);
      if (s["description"] !== undefined && typeof s["description"] !== "string") c.bad(`${sp}.description`, "must be a string");
      const fragment = parseFragment(c, s, sp);
      if (slabel !== undefined) {
        states.push({ id, label: slabel, ...(typeof s["description"] === "string" ? { description: s["description"] } : {}), fragment });
      }
    }
    if (label !== undefined) {
      out.push({ name, label, ...(typeof p["description"] === "string" ? { description: p["description"] } : {}), deploy: mode, states });
    }
  }
  if (out.length === 0 && c.problems.length === 0) c.bad("projects", "has no projects");
  if (c.problems.length > 0) throw new ProjectsError(c.problems);
  return out;
}

function deployMode(c: Check, v: unknown, at: string): DeployMode | undefined {
  if (v === "promotion" || v === "rest") return v;
  c.bad(at, 'must be "promotion" or "rest"');
  return undefined;
}

function parseFragment(c: Check, s: Record<string, unknown>, at: string): Fragment {
  const map = (key: string): Record<string, unknown> => {
    if (s[key] === undefined) return {};
    const o = c.object(s[key], `${at}.${key}`, Object.keys((s[key] ?? {}) as object));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o ?? {})) {
      if (isObject(v)) out[k] = v;
      else c.bad(`${at}.${key}[${JSON.stringify(k)}]`, "must be an object");
    }
    return out;
  };
  const nodes: Record<string, Record<string, unknown>> = {};
  for (const [type, bucket] of Object.entries(map("nodes"))) {
    const inner: Record<string, unknown> = {};
    for (const [id, v] of Object.entries(bucket as Record<string, unknown>)) {
      if (isObject(v)) inner[id] = v;
      else c.bad(`${at}.nodes[${JSON.stringify(type)}][${JSON.stringify(id)}]`, "must be an object");
    }
    nodes[type] = inner;
  }
  const esv: Record<string, string | null> = {};
  if (s["engine"] !== undefined) {
    const e = c.object(s["engine"], `${at}.engine`, ["esv"]);
    if (e?.["esv"] !== undefined) {
      const m = c.object(e["esv"], `${at}.engine.esv`, Object.keys((e["esv"] ?? {}) as object));
      for (const [k, v] of Object.entries(m ?? {})) {
        if (!/^esv\.[a-z0-9][a-z0-9.-]*$/.test(k)) c.bad(`${at}.engine.esv[${JSON.stringify(k)}]`, 'must be a full ESV name such as "esv.my.variable"');
        if (typeof v === "string" || v === null) esv[k] = v;
        else c.bad(`${at}.engine.esv[${JSON.stringify(k)}]`, "must be a string or null");
      }
    }
  }
  const mix: Record<string, Record<string, unknown>> = {};
  if (s["mix"] !== undefined) {
    const m = c.object(s["mix"], `${at}.mix`, ["journeys"]);
    if (m?.["journeys"] !== undefined) {
      const j = c.object(m["journeys"], `${at}.mix.journeys`, Object.keys((m["journeys"] ?? {}) as object));
      for (const [tree, v] of Object.entries(j ?? {})) {
        if (!isObject(v)) {
          c.bad(`${at}.mix.journeys[${JSON.stringify(tree)}]`, "must be an object");
          continue;
        }
        for (const k of MIX_KEYS_REFUSED) {
          if (k in v) c.bad(`${at}.mix.journeys[${JSON.stringify(tree)}].${k}`, "cannot change in a deploy (the seeded people are fixed at start)");
        }
        mix[tree] = v;
      }
    }
  }
  return { trees: map("trees"), nodes, scripts: map("scripts"), esv, mix };
}

/** What a deploy leaves live. */
export type Deployed = { readonly config: JourneyConfig; readonly engine: EngineSettings; readonly mix: Mix };

export type ProjectView = {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly states: readonly { id: string; label: string; description?: string }[];
  readonly current: number;
  readonly changedAt: bigint | undefined;
  readonly deploy: DeployMode;
  /** Set while a promotion of this project runs. `to` is the state's index, `since` the click. */
  readonly deploying: { readonly to: number; readonly stage: string; readonly since: bigint } | undefined;
};

const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );

/** The things a project's states touch, as `kind:key` strings, for the overlap check. */
function touched(p: ProjectDef): Set<string> {
  const keys = new Set<string>();
  for (const s of p.states) {
    for (const t of Object.keys(s.fragment.trees)) keys.add(`tree ${JSON.stringify(t)}`);
    for (const [type, b] of Object.entries(s.fragment.nodes)) for (const id of Object.keys(b)) keys.add(`node ${type}/${id}`);
    for (const id of Object.keys(s.fragment.scripts)) keys.add(`script ${JSON.stringify(id)}`);
    for (const k of Object.keys(s.fragment.esv)) keys.add(`ESV ${k}`);
    for (const t of Object.keys(s.fragment.mix)) keys.add(`mix journey ${JSON.stringify(t)}`);
  }
  return keys;
}

export class Deployments {
  readonly projects: readonly ProjectDef[];
  readonly #base: { readonly input: JourneyConfigInput; readonly engine: EngineSettings; readonly mix: Record<string, unknown> };
  readonly #current: number[];
  readonly #changedAt: (bigint | undefined)[];
  #live: Deployed;
  /** The one promotion in flight (the environment is locked: no other deploy runs meanwhile). */
  #promoting: { project: number; to: number; stage: string; since: bigint; next: Deployed; switched: boolean } | undefined;

  /**
   * `base` is the `--journeys` and `--mix` files as the driver would run them with no projects.
   * `mix` is the mix file's parsed JSON. Throws `ProjectsError` for an overlap or an invalid state.
   */
  constructor(base: { config: JourneyConfig; engine: EngineSettings; mix: unknown }, projects: readonly ProjectDef[]) {
    if (!isObject(base.mix)) throw new ProjectsError(["the mix must be a JSON object"], "mix");
    this.projects = projects;
    const cfg = base.config;
    this.#base = {
      input: { realm: cfg.realm, trees: cfg.trees, nodes: cfg.nodes, scripts: cfg.scripts, ...(Object.keys(cfg.customNodeTypes).length > 0 ? { customNodeTypes: cfg.customNodeTypes } : {}) },
      engine: base.engine,
      mix: base.mix,
    };
    const problems: string[] = [];
    const seen = new Map<string, string>();
    for (const p of projects) {
      for (const key of touched(p)) {
        const other = seen.get(key);
        if (other !== undefined && other !== p.name) problems.push(`projects ${JSON.stringify(other)} and ${JSON.stringify(p.name)} both change ${key}`);
        seen.set(key, p.name);
      }
    }
    if (problems.length > 0) throw new ProjectsError(problems);
    this.#current = projects.map(() => 0);
    this.#changedAt = projects.map(() => undefined);
    // Every state of every project, with the other projects at their first state.
    for (const [pi, p] of projects.entries()) {
      for (const si of p.states.keys()) {
        const sel = this.#current.slice();
        sel[pi] = si;
        try {
          this.#build(sel);
        } catch (error) {
          problems.push(`projects[${JSON.stringify(p.name)}].states[${si}] (${p.states[si]?.label ?? ""}): ${error instanceof Error ? error.message.replace(/\n\s*/g, "; ") : String(error)}`);
        }
      }
    }
    if (problems.length > 0) throw new ProjectsError(problems);
    this.#live = this.#build(this.#current);
  }

  /** What is live now. */
  current(): Deployed {
    return this.#live;
  }

  #build(selection: readonly number[]): Deployed {
    const frags = this.projects.map((p, i) => (p.states[selection[i] ?? 0] as ProjectState).fragment);
    const input = this.#base.input;
    const trees: Record<string, unknown> = { ...input.trees };
    const nodes: Record<string, Record<string, unknown>> = Object.fromEntries(Object.entries(input.nodes).map(([t, b]) => [t, { ...b }]));
    const scripts: Record<string, unknown> = { ...input.scripts };
    const esv: Record<string, string | null> = { ...this.#base.engine.esv };
    const mixed = structuredClone(this.#base.mix) as { journeys?: Record<string, Record<string, unknown>> };
    const problems: string[] = [];
    for (const f of frags) {
      Object.assign(trees, f.trees);
      Object.assign(scripts, f.scripts);
      for (const [type, b] of Object.entries(f.nodes)) nodes[type] = { ...nodes[type], ...b };
      Object.assign(esv, f.esv);
      for (const [tree, fields] of Object.entries(f.mix)) {
        const base = mixed.journeys?.[tree];
        if (base === undefined) problems.push(`mix journey ${JSON.stringify(tree)} is not in the mix file`);
        else Object.assign(base, fields);
      }
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
    const config = new JourneyConfig({ ...input, trees, nodes, scripts } as unknown as JourneyConfigInput);
    const c = new Check();
    const checked = engineSettings(c, { esv }, new Set());
    if (c.problems.length > 0) throw new Error(c.problems.join("; "));
    let mix: Mix;
    try {
      mix = parseMix(mixed);
    } catch (error) {
      if (error instanceof MixError) throw new Error(`the mix: ${error.problems.join("; ")}`, { cause: error });
      throw error;
    }
    const names = Object.keys(mix.journeys).filter((t) => config.tree(t) === undefined);
    if (names.length > 0) throw new Error(`the mix names journeys the journeys do not define: ${names.join(", ")}`);
    const { esv: _base, ...rest } = this.#base.engine;
    return { config, engine: { ...rest, ...(Object.keys(esv).length === 0 ? {} : { esv: checked.esv as Record<string, string | null> }) }, mix };
  }

  view(): ProjectView[] {
    return this.projects.map((p, i) => ({
      name: p.name,
      label: p.label,
      ...(p.description === undefined ? {} : { description: p.description }),
      states: p.states.map((s) => ({ id: s.id, label: s.label, ...(s.description === undefined ? {} : { description: s.description }) })),
      current: this.#current[i] as number,
      changedAt: this.#changedAt[i],
      deploy: p.deploy,
      deploying:
        this.#promoting?.project === i ? { to: this.#promoting.to, stage: this.#promoting.stage, since: this.#promoting.since } : undefined,
    }));
  }

  /** Index of `state` (an index, or an id) in project `name`. Throws `DeployError("unknown")`. */
  resolve(name: string, state: unknown): { project: number; state: number } {
    const pi = this.projects.findIndex((p) => p.name === name);
    const p = this.projects[pi];
    if (p === undefined) throw new DeployError("unknown", `no project named ${JSON.stringify(name)}`);
    const si =
      typeof state === "number" && Number.isInteger(state)
        ? state
        : typeof state === "string"
          ? /^\d+$/.test(state)
            ? Number(state)
            : p.states.findIndex((s) => s.id === state)
          : -1;
    if (si < 0 || si >= p.states.length) {
      throw new DeployError("unknown", `project ${JSON.stringify(name)} has no state ${JSON.stringify(state)} (0 to ${p.states.length - 1}, or an id: ${p.states.map((s) => s.id).join(", ")})`);
    }
    return { project: pi, state: si };
  }

  /**
   * Makes `state` of project `name` live at virtual time `now`. Returns the objects whose
   * definitions changed against what was live (empty when the state is already current, or when
   * only the mix or an ESV changed). Throws `DeployError`, leaving everything as it was.
   */
  deploy(name: string, state: unknown, now: bigint, validateMix?: (mix: Mix) => void): { from: number; to: number; changes: Change[] } {
    const { from, to, changes, next, project } = this.#prepare(name, state, validateMix);
    this.#commit(project, to, next, from === to ? undefined : now);
    return { from, to, changes };
  }

  /** The deploy mode of project `name`. Throws `DeployError("unknown")`. */
  modeOf(name: string): DeployMode {
    return (this.projects[this.resolve(name, 0).project] as ProjectDef).deploy;
  }

  /** Whether a promotion is running. */
  get promoting(): boolean {
    return this.#promoting !== undefined;
  }

  /**
   * Starts a promotion of `state` of project `name` at virtual time `now`: validates it as `deploy`
   * does, refuses (`DeployError("busy")`) while another is running, and records it as in progress at
   * stage `stage` (unless the state is already current: then nothing starts); what is live does not change until `switchLive`. The caller (the driver) writes the
   * promotion's records, moves `stage` along with `setStage`, and ends it with `finishPromotion`.
   * Returns the objects that will change.
   */
  beginPromotion(name: string, state: unknown, now: bigint, stage: string, validateMix?: (mix: Mix) => void): { from: number; to: number; changes: Change[] } {
    const { from, to, changes, next, project } = this.#prepare(name, state, validateMix);
    if (from !== to) this.#promoting = { project, to, stage, since: now, next, switched: false };
    return { from, to, changes };
  }

  setStage(stage: string): void {
    if (this.#promoting !== undefined) this.#promoting.stage = stage;
  }

  /** The promoted state starts serving, at virtual time `now`. */
  switchLive(now: bigint): void {
    const p = this.#promoting;
    if (p === undefined || p.switched) return;
    this.#commit(p.project, p.to, p.next, now);
    p.switched = true;
  }

  /** The promotion has ended (and, if it was not switched, is abandoned: nothing went live). */
  finishPromotion(): void {
    this.#promoting = undefined;
  }

  #prepare(name: string, state: unknown, validateMix?: (mix: Mix) => void): { project: number; from: number; to: number; changes: Change[]; next: Deployed } {
    if (this.#promoting !== undefined) {
      const p = this.projects[this.#promoting.project] as ProjectDef;
      throw new DeployError(
        "busy",
        `refused: a promotion of project ${JSON.stringify(p.name)} to state ${JSON.stringify((p.states[this.#promoting.to] as ProjectState).id)} is in progress (${this.#promoting.stage}); the environment is locked until it ends`,
      );
    }
    const { project, state: to } = this.resolve(name, state);
    const from = this.#current[project] as number;
    const selection = this.#current.slice();
    selection[project] = to;
    let next: Deployed;
    try {
      next = this.#build(selection);
      validateMix?.(next.mix);
    } catch (error) {
      throw new DeployError("invalid", `refused: ${error instanceof Error ? error.message : String(error)}`);
    }
    const changes = from === to ? [] : diff(this.#live.config, next.config);
    return { project, from, to, changes, next };
  }

  #commit(project: number, to: number, next: Deployed, changedAt: bigint | undefined): void {
    this.#live = next;
    this.#current[project] = to;
    if (changedAt !== undefined) this.#changedAt[project] = changedAt;
  }
}

/** The objects that differ between two configs, scripts first, then nodes, then trees; ids in order. */
export function diff(before: JourneyConfig, after: JourneyConfig): Change[] {
  const out: Change[] = [];
  const sorted = (a: Iterable<string>): string[] => [...new Set(a)].sort();
  const compare = (kind: Change["kind"], a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined, nodeType?: string): void => {
    for (const id of sorted([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) {
      const was = a !== undefined && Object.hasOwn(a, id) ? a[id] : undefined;
      const is = b !== undefined && Object.hasOwn(b, id) ? b[id] : undefined;
      if (was !== undefined && is !== undefined && canon(was) === canon(is)) continue;
      out.push({ kind, id, ...(nodeType === undefined ? {} : { nodeType }), op: was === undefined ? "CREATE" : is === undefined ? "DELETE" : "UPDATE" });
    }
  };
  compare("script", before.scripts, after.scripts);
  for (const type of sorted([...Object.keys(before.nodes), ...Object.keys(after.nodes)])) compare("node", before.nodes[type], after.nodes[type], type);
  compare("tree", before.trees, after.trees);
  return out;
}
