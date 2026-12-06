/**
 * A deploy by promotion: the records `promotionPlan` writes, and the real Driver running one on a
 * pacer that stops at chosen virtual times. Nothing here re-states a rule: the plan and the driver
 * produce the records, and the tests read them back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RhinoRunner } from "../../src/runner.ts";
import { Driver } from "../../src/demo/driver.ts";
import { Deployments, DeployError, parseProjects, ProjectsError } from "../../src/demo/projects.ts";
import { promotionPlan, TIMING, type PromotionPlan } from "../../src/demo/promotion-records.ts";
import { JourneyConfig } from "../../src/journey/index.ts";
import { KNOWN_SOURCES, LogStore, expandSources } from "../../src/logs/store.ts";
import { parseRfc3339Ns } from "../../src/logs/time.ts";
import type { LogRecord } from "../../src/logs/record.ts";
import { configInput, makeLiveEngine, MINUTE, mixJson, payload, Recording, scriptDoc, T0, triggerPacer } from "./rig.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

const at = { ns: T0, seed: "p", deployNo: 0, origin: "https://tenant.example.com" };
const records = (plan: PromotionPlan): LogRecord[] => plan.steps.flatMap((s) => s.records);
const ns = (r: LogRecord): bigint => parseRfc3339Ns(r.timestamp);
const secs = (a: bigint, b: bigint): number => Number(b - a) / 1e9;
function installerPage(seed: number): readonly LogRecord[] {
  const begin = 1793577600000000000n;
  const plan = promotionPlan({ ...at, ns: begin, seed });
  const store = new LogStore({ clock: { nowNs: () => plan.endNs } });
  for (const record of records(plan)) store.emit(record);
  const page = store.page({ sources: ["idm-core"], beginNs: begin, endNs: plan.endNs, pageSize: 1_000 });
  if (!("records" in page)) throw new Error("expected an IDM page");
  expect(page.next).toBeNull();
  return page.records;
}

it("serves one installer call per header for promotion seed 15", () => {
  const rows = installerPage(15);
  expect(rows).toHaveLength(90);
  for (let i = 0; i < rows.length; i += 2) {
    const header = rows[i];
    const level = rows[i + 1];
    if (header === undefined || level === undefined) throw new Error("missing JUL record");
    expect(header.payload).toMatch(/^\[fileinstall-.*\] .* setConfig$/);
    expect(level.payload).toMatch(/^INFO: setConfig /);
    expect(ns(level) - ns(header)).toBe(1_000n);
  }
});

it("gives installer records distinct instants across promotion seeds", () => {
  for (let seed = 0; seed < 256; seed++) {
    const rows = installerPage(seed);
    expect(new Set(rows.map(ns)).size, `seed ${seed}`).toBe(rows.length);
  }
});

const apiPath = (r: LogRecord): string => new URL(payload(r)["http"].request.path).pathname;
const call = (r: LogRecord): string => `${payload(r)["http"].request.method} ${apiPath(r).replace("/environment/promotion", "")}`;
/** A Tomcat startup line: the only raw-string am-core record (the journeys write structured ones). */
const isBanner = (r: LogRecord): boolean => r.source === "am-core" && typeof r.payload === "string";
const isApi = (r: LogRecord): boolean => r.source === "environment-access";
const writes = (plan: PromotionPlan): LogRecord[] => records(plan).filter((r) => isApi(r) && payload(r)["http"].request.method !== "GET");

describe("the promotion's records", () => {
  const plan = promotionPlan(at);

  it("calls the promotion API as the console does: lock, dry run, unlock, lock, promote, unlock, each accepted", () => {
    const w = writes(plan);
    const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    expect(w.map(call).map((c) => c.replace(new RegExp(uuid), "<id>"))).toEqual([
      "POST /lock",
      "POST /promote",
      "DELETE /lock/<id>",
      "POST /lock",
      "POST /promote",
      "DELETE /lock/<id>",
    ]);
    // Each lock is released by its own id, and the two are different locks.
    const ids = w.filter((r) => payload(r)["http"].request.method === "DELETE").map((r) => apiPath(r).split("/").pop());
    expect(new Set(ids).size).toBe(2);
    for (const r of w) {
      const p = payload(r);
      expect(p).toMatchObject({
        eventName: "PROMOTION-ACCESS-OUTCOME",
        topic: "access",
        request: { detail: { auth_type: "bearer_token" } },
        response: { status: "SUCCESS", statusCode: "202" },
      });
      expect(p["http"].request.path).toMatch(/^https:\/\/tenant\.example\.com\/environment\/promotion\//);
      expect(p["http"].request.headers["user-agent"][0]).toMatch(/^Mozilla\//);
    }
  });

  it("gives every API record a bare-uuid userId and a <uuid>/0 transactionId, and no am-access or per-object record exists", () => {
    const all = records(plan);
    for (const r of all.filter(isApi)) {
      expect(payload(r)["userId"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(payload(r)["transactionId"]).toMatch(/^[0-9a-f-]{36}\/0$/);
    }
    expect(all.filter((r) => r.source === "am-access" || r.source === "idm-access" || r.source === "idm-config")).toEqual([]);
    expect(all.filter((r) => r.source === "am-config" && payload(r)["eventName"] !== "AM-BOOT-JSON-UPDATED")).toEqual([]);
  });

  it("polls the status and the lock state every 10 to 20 seconds while a step runs", () => {
    const reads = records(plan).filter((r) => isApi(r) && payload(r)["http"].request.method === "GET");
    const promote = reads.filter((r) => apiPath(r).endsWith("/promote"));
    const state = reads.filter((r) => apiPath(r).endsWith("/lock/state"));
    expect(promote.length).toBe(state.length);
    expect(promote.length).toBeGreaterThan(100);
    for (const r of reads) expect(payload(r)["response"]).toMatchObject({ status: "SUCCESS", statusCode: "200" });
    // Between the first lock and the end of the first lock, ticks are 10-20 s apart (no gap larger).
    const w = writes(plan);
    const firstLock = ns(w[0] as LogRecord);
    const lockPolls = promote.filter((r) => ns(r) < firstLock + BigInt(TIMING.lock) * 1_000_000_000n * 95n / 100n).map(ns);
    expect(lockPolls.length).toBeGreaterThan(8);
    for (let i = 1; i < lockPolls.length; i++) {
      const d = secs(lockPolls[i - 1] as bigint, lockPolls[i] as bigint);
      expect(d).toBeGreaterThanOrEqual(10);
      expect(d).toBeLessThanOrEqual(20);
    }
  });

  it("takes the measured time for each step, and everything is stamped after the click, in step order", () => {
    const w = writes(plan).map(ns);
    const [lock1, dry, unlock1, lock2, real, unlock2] = w as bigint[];
    const gap = (a: bigint, b: bigint) => secs(a, b);
    // lock to the dry run: the lock's ~3 1/4 min, plus a click; dry run to unlock: ~8 1/2 min.
    expect(gap(lock1!, dry!)).toBeGreaterThan(190);
    expect(gap(lock1!, dry!)).toBeLessThan(260);
    expect(gap(dry!, unlock1!)).toBeGreaterThan(500);
    expect(gap(dry!, unlock1!)).toBeLessThan(580);
    // the second lock settles ~3 1/4 min before the real promote; the real one outlasts its restarts.
    expect(gap(lock2!, real!)).toBeGreaterThan(190);
    expect(gap(real!, unlock2!)).toBeGreaterThan(TIMING.beforeRestart + 5 * TIMING.podGap);
    expect(gap(unlock2!, plan.endNs)).toBeGreaterThan(180);
    expect(gap(unlock2!, plan.endNs)).toBeLessThan(215);
    for (const r of records(plan)) expect(ns(r)).toBeGreaterThan(at.ns);
    for (let i = 1; i < plan.steps.length; i++) expect((plan.steps[i] as { ns: bigint }).ns >= (plan.steps[i - 1] as { ns: bigint }).ns).toBe(true);
    expect(plan.steps.at(-1)).toMatchObject({ effect: "done" });
  });

  it("restarts the pods one by one after the real promote: Tomcat banners and a boot.json update per AM pod, setConfig lines per IDM pod", () => {
    const all = records(plan);
    const real = ns(writes(plan)[4] as LogRecord);
    const banners = all.filter(isBanner);
    for (const r of banners) {
      expect(r.type).toBe("text/plain");
      expect(r.payload as string).toMatch(/ INFO \[main\] org\.apache\.catalina\.startup\.VersionLoggerListener\.log /);
    }
    // one burst per AM pod: group the lines by gaps over a minute
    const bursts = (rs: LogRecord[]): bigint[][] => {
      const out: bigint[][] = [];
      for (const t of rs.map(ns).sort((a, b) => (a < b ? -1 : 1))) {
        const last = out.at(-1);
        if (last !== undefined && t - (last.at(-1) as bigint) < 60_000_000_000n) last.push(t);
        else out.push([t]);
      }
      return out;
    };
    const amBursts = bursts(banners);
    expect(amBursts).toHaveLength(3);
    const idmLines = all.filter((r) => r.source === "idm-core");
    expect(idmLines.length % 2).toBe(0);
    for (let i = 0; i < idmLines.length; i += 2) {
      const [header, level] = idmLines.slice(i, i + 2);
      expect(header?.type).toBe("text/plain");
      expect(header?.payload).toMatch(/^\[fileinstall-.*\] .* org\.forgerock\.openidm\.config\.installer\.JSONConfigInstaller setConfig$/);
      expect(level?.type).toBe("text/plain");
      expect(level?.payload).toMatch(/^INFO: setConfig /);
    }
    const idmBursts = bursts(idmLines);
    expect(idmBursts).toHaveLength(3);
    // a few minutes apart, all after the real promote, rolling over about a quarter of an hour
    const starts = [...amBursts, ...idmBursts].map((b) => b[0] as bigint).sort((a, b) => (a < b ? -1 : 1));
    for (let i = 1; i < starts.length; i++) {
      expect(secs(starts[i - 1] as bigint, starts[i] as bigint)).toBeGreaterThan(100);
      expect(secs(starts[i - 1] as bigint, starts[i] as bigint)).toBeLessThan(200);
    }
    expect(secs(starts[0] as bigint, starts.at(-1) as bigint)).toBeGreaterThan(600);
    expect(secs(starts[0] as bigint, starts.at(-1) as bigint)).toBeLessThan(900);
    expect(starts[0] as bigint).toBeGreaterThan(real + 300_000_000_000n);
    // AM and IDM alternate
    expect(starts.map((t) => (amBursts.some((b) => b[0] === t) ? "am" : "idm")).join(" ")).toBe("am idm am idm am idm");

    const boot = all.filter((r) => r.source === "am-config");
    expect(boot.length).toBeGreaterThanOrEqual(3);
    for (const r of boot) {
      expect(payload(r)).toMatchObject({ eventName: "AM-BOOT-JSON-UPDATED", component: "Boot Json", objectId: "boot.json", runAs: "", topic: "config" });
      expect(payload(r)["userId"]).toBeUndefined();
    }
    // each AM pod's boot update follows its own banner burst
    for (const b of amBursts) expect(boot.map(ns).some((t) => t > (b[0] as bigint) && secs(b[0] as bigint, t) < 60)).toBe(true);
  });

  it("goes live when the last AM pod has restarted: after the other restarts began, before the last IDM pod's", () => {
    const sw = plan.steps.filter((s) => s.effect === "switch");
    expect(sw).toHaveLength(1);
    expect((sw[0] as { ns: bigint }).ns).toBe(plan.switchNs);
    expect(sw[0]?.records.every((r) => r.source === "am-config")).toBe(true);
    const amStarts = records(plan).filter(isBanner).map(ns);
    const idm = records(plan).filter((r) => r.source === "idm-core").map(ns);
    const lastAmBanner = amStarts.reduce((m, t) => (t > m ? t : m), 0n);
    expect(plan.switchNs).toBeGreaterThan(lastAmBanner);
    expect(plan.switchNs).toBeLessThan(idm.reduce((m, t) => (t > m ? t : m), 0n));
    expect(plan.switchNs).toBeLessThan(ns(writes(plan)[5] as LogRecord));
  });

  it("is deterministic in the seed and deploy number, and honours a pod count", () => {
    expect(promotionPlan(at)).toEqual(plan);
    expect(promotionPlan({ ...at, deployNo: 1 })).not.toEqual(plan);
    const four = promotionPlan({ ...at, amPods: 4, idmPods: 3 });
    expect(records(four).filter((r) => r.source === "am-config").length).toBeGreaterThan(records(plan).filter((r) => r.source === "am-config").length);
    expect(() => promotionPlan({ ...at, amPods: 0 })).toThrow(/at least one/);
  });
});

describe("the sources a tenant lists", () => {
  it("lists environment-access, and answers a query naming it, outside both aggregates", () => {
    expect(KNOWN_SOURCES).toContain("environment-access");
    expect(expandSources(["environment-access"])).toEqual({ sources: ["environment-access"], unknown: [] });
    expect(expandSources(["am-everything", "idm-everything"]).sources).not.toContain("environment-access");
  });
});

describe("the projects file's deploy mode", () => {
  const states = [{ label: "A" }, { label: "B" }];
  const mode = (file: unknown): string[] => parseProjects(JSON.stringify(file)).map((p) => `${p.name}:${p.deploy}`);

  it("is rest when nothing says otherwise, the file's default when it names one, and a project's own when it has one", () => {
    expect(mode({ a: { label: "A", states } })).toEqual(["a:rest"]);
    expect(mode({ $defaults: { deploy: "promotion" }, a: { label: "A", states }, b: { label: "B", deploy: "rest", states } })).toEqual(["a:promotion", "b:rest"]);
    expect(mode({ a: { label: "A", deploy: "promotion", states }, b: { label: "B", states } })).toEqual(["a:promotion", "b:rest"]);
  });

  it("refuses an unknown mode, at the file or the project, and an unknown $defaults key", () => {
    for (const file of [{ $defaults: { deploy: "push" }, a: { label: "A", states } }, { a: { label: "A", deploy: "pull", states } }, { $defaults: { other: 1 }, a: { label: "A", states } }]) {
      expect(() => parseProjects(JSON.stringify(file))).toThrow(ProjectsError);
    }
    expect(() => parseProjects(JSON.stringify({ a: { label: "A", deploy: "pull", states } }))).toThrow(/a"\]\.deploy: must be "promotion" or "rest"/);
    expect(() => parseProjects(JSON.stringify({ $defaults: { deploy: "promotion" } }))).toThrow(/has no projects/);
  });
});

describe("Deployments while a promotion runs", () => {
  const base = () => ({ config: new JourneyConfig(configInput()), engine: {}, mix: mixJson() });
  const two = () =>
    new Deployments(
      base(),
      parseProjects(
        JSON.stringify({
          $defaults: { deploy: "promotion" },
          a: { label: "A", states: [{ label: "0" }, { id: "x", label: "1", scripts: { pass: scriptDoc("action.goTo('false');") } }] },
          b: { label: "B", states: [{ label: "0" }, { id: "y", label: "1", scripts: { ask: scriptDoc("action.goTo('false');") } }] },
        }),
      ),
    );

  it("holds the old state live until the switch, shows the stage, and refuses any other deploy, of any project, until it ends", () => {
    const d = two();
    const before = d.current();
    d.beginPromotion("a", "x", T0, "locking");
    expect(d.current()).toBe(before);
    expect(d.view()[0]).toMatchObject({ current: 0, changedAt: undefined, deploying: { to: 1, stage: "locking", since: T0 } });
    expect(d.view()[1]?.deploying).toBeUndefined();
    d.setStage("restarting-workloads");
    expect(d.view()[0]?.deploying?.stage).toBe("restarting-workloads");
    for (const [name, state] of [["a", 0], ["a", "x"], ["b", "y"]] as const) {
      try {
        d.deploy(name, state, T0);
        throw new Error("expected a refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(DeployError);
        expect((error as DeployError).kind).toBe("busy");
        expect((error as DeployError).message).toMatch(/promotion of project "a" to state "x" is in progress \(restarting-workloads\)/);
      }
    }
    d.switchLive(T0 + MINUTE);
    expect(d.view()[0]).toMatchObject({ current: 1, changedAt: T0 + MINUTE, deploying: { to: 1 } });
    expect(d.current()).not.toBe(before);
    // Still locked until it ends.
    expect(() => d.deploy("b", "y", T0)).toThrow(DeployError);
    d.finishPromotion();
    expect(d.view()[0]?.deploying).toBeUndefined();
    expect(d.deploy("b", "y", T0 + 2n * MINUTE)).toMatchObject({ from: 0, to: 1 });
  });

  it("does not start a promotion to the state that is already current", () => {
    const d = two();
    expect(d.beginPromotion("a", 0, T0, "locking")).toMatchObject({ from: 0, to: 0, changes: [] });
    expect(d.promoting).toBe(false);
  });

  it("refuses an invalid state before anything starts", () => {
    const d = new Deployments(
      base(),
      parseProjects(JSON.stringify({ a: { label: "A", states: [{ label: "0" }, { label: "1" }] } })),
    );
    expect(() => d.beginPromotion("a", 7, T0, "locking")).toThrow(/no state 7/);
    expect(d.promoting).toBe(false);
  });
});

/** One journey every ten seconds; everyone answers well; no other traffic. */
const steadyMix = (): Record<string, unknown> => {
  const m = mixJson({ perHour: 360, abandon: 0, requests: [] }) as { journeys: Record<string, { steps: { answers: unknown[] }[] }> };
  (m.journeys["tree-a"] as { steps: { answers: unknown[] }[] }).steps[0]!.answers = [{ label: "good", outcome: "success", share: 1, fill: { NameCallback: "{username}" } }];
  return m as unknown as Record<string, unknown>;
};

const broken = (mode?: string) =>
  JSON.stringify({
    "tree-a-project": {
      label: "Tree A",
      ...(mode === undefined ? {} : { deploy: mode }),
      states: [{ label: "Baseline" }, { id: "broken", label: "Check broken", scripts: { pass: scriptDoc("action.goTo('false');") } }],
    },
  });

type Seen = { stage: string | undefined; current: number };

async function drive(projectsJson: string, minutes: number, actions: Record<string, (d: Driver) => void>) {
  const config = new JourneyConfig(configInput());
  const mixRaw = steadyMix();
  const deployments = new Deployments({ config, engine: {}, mix: mixRaw }, parseProjects(projectsJson));
  const sink = new Recording();
  const ref = { driver: undefined as unknown as Driver };
  const seen = new Map<string, Seen>();
  const look = (label: string) => {
    const v = deployments.view()[0]!;
    seen.set(label, { stage: v.deploying?.stage, current: v.current });
  };
  const pacer = triggerPacer(
    T0,
    Object.entries(actions).map(([m, run]) => ({
      at: T0 + BigInt(Math.round(Number(m) * 60_000)) * 1_000_000n,
      run: () => {
        look(`before ${m}`);
        run(ref.driver);
        look(`after ${m}`);
      },
    })),
  );
  const driver = new Driver({ mix: deployments.current().mix, config, makeEngine: makeLiveEngine(runner), sink, pacer, seed: "promo", deployments });
  ref.driver = driver;
  await driver.run({ until: T0 + BigInt(minutes) * MINUTE });
  return { records: sink.records, seen, deployments };
}

const treeResults = (rs: LogRecord[], result: string): LogRecord[] =>
  rs.filter((r) => r.source === "am-authentication" && payload(r)["eventName"] === "AM-TREE-LOGIN-COMPLETED" && payload(r)["result"] === result);

describe("the driver deploying by promotion", () => {
  it("writes the promotion's records over virtual minutes and no config writes, switches the journeys partway, and shows and refuses meanwhile", async () => {
    const outcome: { value?: ReturnType<Driver["deploy"]>; busy?: DeployError } = {};
    const r = await drive(broken("promotion"), 56, {
      "1": (d) => {
        outcome.value = d.deploy("tree-a-project", "broken");
      },
      "10": (d) => {
        try {
          d.deploy("tree-a-project", 0);
        } catch (error) {
          outcome.busy = error as DeployError;
        }
      },
    });
    const promotion = outcome.value?.promotion;
    if (promotion === undefined) throw new Error("no promotion was started");
    expect(outcome.value).toMatchObject({ from: 0, to: 1, changes: [{ kind: "script", id: "pass", op: "UPDATE" }] });
    expect(outcome.busy).toBeInstanceOf(DeployError);
    expect(outcome.busy?.kind).toBe("busy");

    // The record sequence, as served: the six writes in order, from the click on.
    const w = r.records.filter((x) => isApi(x) && payload(x)["http"].request.method !== "GET");
    expect(w.map(call).map((c) => c.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<id>"))).toEqual(["POST /lock", "POST /promote", "DELETE /lock/<id>", "POST /lock", "POST /promote", "DELETE /lock/<id>"]);
    expect(ns(w[0] as LogRecord)).toBeGreaterThan(T0 + MINUTE);
    // No per-object record for the script the deploy changed.
    expect(r.records.filter((x) => x.source === "am-access" && String(payload(x)["http"]?.request?.path).includes("/scripts/"))).toEqual([]);
    expect(r.records.filter((x) => x.source === "am-config" && payload(x)["eventName"] === "AM-CONFIG-CHANGE")).toEqual([]);
    expect(r.records.filter(isBanner)).toHaveLength(12 * 3);

    // Live at the switch, not at the click and not at the end.
    const switchNs = promotion.switchNs;
    expect(switchNs).toBeGreaterThan(T0 + 20n * MINUTE);
    expect(switchNs).toBeLessThan(promotion.endNs);
    const failed = treeResults(r.records, "FAILED").map(ns);
    const ok = treeResults(r.records, "SUCCESSFUL").map(ns);
    expect(failed.length).toBeGreaterThan(5);
    expect(failed.every((t) => t > switchNs)).toBe(true);
    // Everything that succeeded after the switch started before it (a journey in flight finishes on the old state).
    expect(ok.filter((t) => t < switchNs).length).toBeGreaterThan(100);
    expect(ok.filter((t) => t > switchNs + 30_000_000_000n)).toEqual([]);

    // The state while it ran.
    expect(r.seen.get("after 1")).toEqual({ stage: "locking", current: 0 });
    expect(r.seen.get("before 10")).toMatchObject({ stage: "dry-run", current: 0 });
    expect(r.deployments.view()[0]).toMatchObject({ current: 1, deploying: undefined, changedAt: switchNs });
  }, 240_000);

  it("rest mode, the default, still writes the config records at once and no promotion records", async () => {
    const r = await drive(broken(), 5, { "1": (d) => void d.deploy("tree-a-project", "broken") });
    const scripts = r.records.filter((x) => x.source === "am-access" && String(payload(x)["http"]?.request?.path).includes("/scripts/"));
    expect(scripts).toHaveLength(4);
    for (const x of scripts) expect(ns(x)).toBeLessThan(T0 + MINUTE + MINUTE / 10n);
    expect(r.records.filter(isApi)).toEqual([]);
    expect(r.records.filter(isBanner)).toEqual([]);
    expect(r.seen.get("after 1")).toEqual({ stage: undefined, current: 1 });
  }, 120_000);

  it("starts nothing when the state is already current", async () => {
    const r = await drive(broken("promotion"), 3, { "1": (d) => void d.deploy("tree-a-project", 0) });
    expect(r.records.filter(isApi)).toEqual([]);
    expect(r.seen.get("after 1")).toEqual({ stage: undefined, current: 0 });
  }, 60_000);
});
