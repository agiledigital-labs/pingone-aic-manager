/**
 * The driver running journeys that need more than the toy tree: tenant settings from the journeys
 * file, seeded users, positional and non-string fills, per-journey request extras and the report
 * by tree. Every case drives the real `Driver` over the real engine with a `manualPacer`; what the
 * driver sent is read at the engine's `request`, never recomputed here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAILURE_NODE_ID, SUCCESS_NODE_ID } from "../../src/aic/constants.ts";
import { Driver, manualPacer, type Report } from "../../src/demo/driver.ts";
import { parseJourneys, type EngineSettings } from "../../src/demo/load.ts";
import { parseMix, type Mix } from "../../src/demo/mix.ts";
import { person } from "../../src/demo/seed.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyEmulator, type JourneyConfig } from "../../src/journey/index.ts";
import type { AuthenticateRequest } from "../../src/journey/types.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { canon, configInput, MINUTE, Recording, T0 } from "./rig.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

let scripts = 0;
const script = (source: string) => ({ name: `demo-script-${++scripts}`, evaluatorVersion: "2.0", language: "JAVASCRIPT", script: Buffer.from(source).toString("base64") });

/**
 * - `esv-msg`: a script routes on `systemEnv.getProperty("esv.demo.flag")`, then a Message node
 *   whose text is `&{esv.demo.text}` asks yes (0) or no (1, its default); yes succeeds.
 * - `terms`: Accept Terms and Conditions, which needs the realm's terms.
 * - `declared`: a node type the emulator does not implement, whose outcome is declared.
 * - `tree-a`: the rig's name-then-check tree.
 */
const JOURNEYS = {
  ...configInput(),
  trees: {
    ...configInput().trees,
    "esv-msg": {
      entryNodeId: "flag",
      nodes: {
        flag: { nodeType: "ScriptedDecisionNode", connections: { true: "msg", false: FAILURE_NODE_ID } },
        msg: { nodeType: "MessageNode", connections: { true: SUCCESS_NODE_ID, false: FAILURE_NODE_ID } },
      },
    },
    terms: {
      entryNodeId: "whoT",
      nodes: {
        whoT: { nodeType: "ScriptedDecisionNode", connections: { true: "tc" } },
        tc: { nodeType: "AcceptTermsAndConditionsNode", connections: { outcome: SUCCESS_NODE_ID } },
      },
    },
    creates: {
      entryNodeId: "mk",
      nodes: { mk: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS_NODE_ID } } },
    },
    declared: {
      entryNodeId: "whoD",
      nodes: {
        whoD: { nodeType: "ScriptedDecisionNode", connections: { true: "inv" } },
        inv: { nodeType: "InventedNode", connections: { next: SUCCESS_NODE_ID } },
      },
    },
  },
  nodes: {
    ScriptedDecisionNode: { ...configInput().nodes["ScriptedDecisionNode"], flag: { script: "flag", outcomes: ["true", "false"] },
      whoT: { script: "who", outcomes: ["true"] },
      whoD: { script: "who", outcomes: ["true"] },
      mk: { script: "mk", outcomes: ["true"] },
    },
    MessageNode: { msg: { message: { en: "Hello &{esv.demo.text}" } } },
    AcceptTermsAndConditionsNode: { tc: {} },
    InventedNode: { inv: {} },
  },
  scripts: {
    ...configInput().scripts,
    // A journey succeeds only with a user in shared state (doc 25), so each tree names one first.
    flag: script("nodeState.putShared('username','someone');action.goTo(systemEnv.getProperty('esv.demo.flag') === 'on' ? 'true' : 'false');"),
    who: script("nodeState.putShared('username','someone');action.goTo('true');"),
    // Creates a user without naming its id, and logs the id IDM gave it.
    mk: script("var made=openidm.create('managed/alpha_user',null,{userName:'created',kind:'new'});logger.error('created '+made._id);nodeState.putShared('username','someone');action.goTo('true');"),
  },
  idm: {
    sync: { mappings: [] },
    managed: {
      objects: [{ name: "alpha_user", schema: { properties: { userName: { type: "string" }, mail: { type: "string" }, kind: { type: "string" }, password: { type: "string" } } } }],
    },
  },
};

const ENGINE: EngineSettings = {
  esv: { "esv.demo.flag": "on", "esv.demo.text": "there" },
  termsAndConditions: { version: "1", terms: "Be nice.", createDate: "2026-01-01T00:00:00.000Z" },
  declaredOutcomes: { inv: "next" },
};

/** A journeys file as text, with `engine` set. */
const journeysFile = (engine: EngineSettings | undefined): string => JSON.stringify({ ...JOURNEYS, ...(engine === undefined ? {} : { engine }) });

/** One mix journey: 120 an hour, 30 people, no abandoning, the steps given. */
function journey(steps: unknown[], extra: Record<string, unknown> = {}): unknown {
  return {
    rate: { perHour: 120 },
    users: { count: 30, domain: "example.com" },
    networks: [{ cidr: "198.51.100.0/24", share: 1 }],
    latencyMs: { medianMs: 30, p95Ms: 90 },
    abandon: 0,
    steps,
    ...extra,
  };
}
const answer = (label: string, fill: unknown, outcome = "success") => ({ thinkSeconds: [1, 2], answers: [{ label, outcome, share: 1, fill }] });
const mixOf = (journeys: Record<string, unknown>): Mix => parseMix({ version: 1, tenant: { host: "tenant.example.com", realm: "alpha" }, journeys });

type Run = { report: Report; sent: AuthenticateRequest[]; records: Recording["records"]; idm: IdmEmulator; puts: { path: string; recordsBefore: number }[] };

/** Runs the real driver for `minutes` virtual minutes; every authenticate request the engines got is in `sent`. */
async function drive(
  mix: Mix,
  o: { engine?: EngineSettings | undefined; minutes?: bigint; concurrency?: number; seed?: string; seedWriteNs?: bigint } = {},
): Promise<Run> {
  const pacer = manualPacer(T0);
  const loaded = parseJourneys(journeysFile("engine" in o ? o.engine : ENGINE));
  const cfg: JourneyConfig = loaded.config;
  const idm = new IdmEmulator(new IdmConfig(loaded.idm), runner);
  const sink = new Recording();
  const sent: AuthenticateRequest[] = [];
  const puts: Run["puts"] = [];
  const driver = new Driver({
    mix,
    config: cfg,
    engine: loaded.engine,
    idm: {
      request: (request) => {
        puts.push({ path: request.path, recordsBefore: sink.records.length });
        // Seeding takes real time; this moves the clock by `seedWriteNs` per write.
        if (o.seedWriteNs !== undefined) pacer.set(pacer.nowNs() + o.seedWriteNs);
        return idm.request(request);
      },
      withIds: (ids, fn) => idm.withIds(ids, fn),
    },
    makeEngine: (options) => {
      const engine = new JourneyEmulator(cfg, runner, idm, options);
      const real = engine.request.bind(engine);
      engine.request = (request) => {
        sent.push(structuredClone(request));
        return real(request);
      };
      return engine;
    },
    sink,
    pacer,
    seed: o.seed ?? "journeys",
    concurrency: o.concurrency ?? 8,
  });
  const report = await driver.run({ until: T0 + (o.minutes ?? 20n) * MINUTE });
  return { report, sent, records: sink.records, idm, puts };
}

/** The first input of every callback the driver answered with, for one tree. */
const answered = (sent: readonly AuthenticateRequest[], tree: string): unknown[][] =>
  sent
    .filter((r) => r.query.authIndexValue === tree && r.body !== undefined)
    .map((r) => ((r.body as { callbacks: { input?: { value: unknown }[] }[] }).callbacks ?? []).map((cb) => cb.input?.[0]?.value));

describe("engine settings from the journeys file", () => {
  const msg = () => mixOf({ "esv-msg": journey([answer("yes", [null, 0])]) });

  // A script's systemEnv read and a node-config placeholder both resolve from engine.esv.
  it("an ESV read by a script and an &{esv.x} placeholder in node config both resolve", async () => {
    const { report } = await drive(msg());
    const t = report.byTree["esv-msg"]!;
    expect(t.started).toBeGreaterThan(10);
    expect(t.succeeded).toBe(t.started);
  }, 60_000);

  // Discriminating: an engine without engine.esv cannot pass either check. Without the script's
  // ESV it routes false (401); without the placeholder's the Message node is missing behaviour (501).
  it("the controls: without the script's ESV the journey fails, without the placeholder's it errors 501", async () => {
    const noFlag = await drive(msg(), { engine: { ...ENGINE, esvUndeclared: "absent", esv: { "esv.demo.text": "there" } } });
    expect(noFlag.report.byTree["esv-msg"]).toMatchObject({ succeeded: 0, errored: 0 });
    expect(noFlag.report.byTree["esv-msg"]!.failed).toBeGreaterThan(10);
    expectEmulationFailure("ESV placeholder not configured: esv.demo.text");
    const noText = await drive(msg(), { engine: { ...ENGINE, esv: { "esv.demo.flag": "on" } } });
    expect(noText.report.byTree["esv-msg"]!.succeeded).toBe(0);
    expect(noText.report.byTree["esv-msg"]!.erroredByStatus["501"]).toBeGreaterThan(10);
  }, 60_000);

  it("a declared outcome is honoured, and its absence is the emulator's 501", async () => {
    const mix = mixOf({ declared: journey([]) });
    const declared = await drive(mix);
    expect(declared.report.byTree["declared"]!.succeeded).toBe(declared.report.byTree["declared"]!.started);
    expectEmulationFailure("node type: InventedNode");
    const without = await drive(mix, { engine: { ...ENGINE, declaredOutcomes: {} } });
    expect(without.report.byTree["declared"]!.erroredByStatus["501"]).toBe(without.report.byTree["declared"]!.started);
  }, 60_000);

  it("a setting the engine refuses stops the driver at construction, not every journey", () => {
    const cfg = parseJourneys(journeysFile(undefined)).config;
    const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner);
    expect(
      () =>
        new Driver({
          mix: msg(),
          config: cfg,
          engine: { declaredOutcomes: { msg: "true" } },
          makeEngine: (options) => new JourneyEmulator(cfg, runner, idm, options),
          sink: new Recording(),
          pacer: manualPacer(T0),
          seed: "x",
        }),
    ).toThrow(/declared outcome for emulated node: MessageNode\/msg/);
  });
});

describe("positional and non-string fills", () => {
  // The Message node sends a text output (no input) and a confirmation whose input starts at 0
  // (yes); answering 1 is no, which fails the journey.
  it("a positional null keeps the callback's default; a number answers by position", async () => {
    const kept = await drive(mixOf({ "esv-msg": journey([answer("default", [null, null])]) }));
    const k = kept.report.byTree["esv-msg"]!;
    // Discriminating: writing the null into the input is refused by the node (an errored 501).
    expect(k.succeeded).toBe(k.started);
    expect(k.errored).toBe(0);
    expect(new Set(answered(kept.sent, "esv-msg").map((inputs) => JSON.stringify(inputs)))).toEqual(new Set([JSON.stringify([undefined, 0])]));
    // The control, so the default above is not merely what any fill leaves: 1 at position 1 is no.
    const no = await drive(mixOf({ "esv-msg": journey([answer("no", [null, 1], "failure")]) }));
    const n = no.report.byTree["esv-msg"]!;
    expect(n.failed).toBe(n.started);
    expect(answered(no.sent, "esv-msg").every((inputs) => inputs[1] === 1)).toBe(true);
  }, 60_000);

  it("a boolean fill reaches the input as a boolean and accepts the terms", async () => {
    const { report, sent } = await drive(mixOf({ terms: journey([answer("accept", { TermsAndConditionsCallback: true })]) }));
    const t = report.byTree["terms"]!;
    expect(t.succeeded).toBe(t.started);
    const inputs = answered(sent, "terms").flat();
    expect(inputs.length).toBeGreaterThan(0);
    // Discriminating: a fill coerced to a string sends "true", which the node also accepts.
    expect(inputs.every((v) => v === true)).toBe(true);
  }, 60_000);

  it("tallies a positional fill whose length differs from the round's callbacks, by tree and round, and runs on", async () => {
    const { report } = await drive(mixOf({ "esv-msg": journey([answer("short", [null])]) }));
    const t = report.byTree["esv-msg"]!;
    expect(t.fillMismatch).toEqual({ "0": t.started });
    // The one entry given is for the text output, which has no input; the confirmation keeps its default (yes).
    expect(t.succeeded).toBe(t.started);
  }, 60_000);

  // Discriminating: a check for a short fill only (`<`) misses this one.
  it("tallies a positional fill longer than the round's callbacks", async () => {
    const { report } = await drive(mixOf({ "esv-msg": journey([answer("long", [null, 0, 0])]) }));
    const t = report.byTree["esv-msg"]!;
    expect(t.started).toBeGreaterThan(0);
    expect(t.fillMismatch).toEqual({ "0": t.started });
    expect(t.succeeded).toBe(t.started);
  }, 60_000);

  it("the control: a fill of exactly the round's length tallies nothing", async () => {
    const { report } = await drive(mixOf({ "esv-msg": journey([answer("exact", [null, 0])]) }));
    const t = report.byTree["esv-msg"]!;
    expect(t.started).toBeGreaterThan(0);
    expect(t.fillMismatch).toEqual({});
  }, 60_000);
});

describe("per-journey request extras", () => {
  const extras = {
    request: {
      headers: { "X-Demo-User": "{username}", "Accept-Language": "en" },
      query: { locale: "en", hint: "{email}" },
      cookies: { "demo-pref": "{userId}" },
    },
  };
  it("are sent on every round with the journey's user filled in", async () => {
    const { sent } = await drive(mixOf({ "tree-a": journey([answer("good", { NameCallback: "{username}" })], extras) }));
    expect(sent.length).toBeGreaterThan(20);
    // Every round: the first request and the callback answers alike.
    expect(sent.some((r) => r.body === undefined)).toBe(true);
    expect(sent.some((r) => r.body !== undefined)).toBe(true);
    for (const r of sent) {
      const name = r.headers?.["X-Demo-User"]?.[0];
      expect(name).toMatch(/^user\d{4}$/);
      const i = Number(name!.slice(4)) - 1;
      const p = person({ count: 30, domain: "example.com" }, i);
      expect(r.headers).toEqual({ "X-Demo-User": [p.username], "Accept-Language": ["en"] });
      expect(r.query).toEqual({ locale: "en", hint: p.email, authIndexType: "service", authIndexValue: "tree-a" });
      expect(r.cookies).toEqual({ "demo-pref": p.userId });
    }
  }, 60_000);

  // parseMix refuses a query naming the selector; a mix built past it still cannot move the journey.
  it("a journey with users.first draws only its own range of people", async () => {
    const own = { users: { count: 3, first: 100, domain: "example.com" }, request: { headers: { "X-Demo-User": "{username}" } } };
    const { sent } = await drive(mixOf({ "tree-a": journey([answer("good", { NameCallback: "{username}" })], own) }));
    const names = new Set(sent.map((r) => r.headers?.["X-Demo-User"]?.[0]));
    expect(names).toEqual(new Set(["user0101", "user0102", "user0103"]));
  }, 60_000);

  it("a query cannot override the journey selector, even in a mix that skipped the parser", async () => {
    const mix = mixOf({ "tree-a": journey([answer("good", { NameCallback: "{username}" })]) });
    const spec = mix.journeys["tree-a"]!;
    const forged: Mix = {
      ...mix,
      journeys: { "tree-a": { ...spec, request: { ...spec.request, query: { authIndexType: "composite_advice", authIndexValue: "other" } } } },
    };
    const { sent, report } = await drive(forged);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.query.authIndexType === "service" && r.query.authIndexValue === "tree-a")).toBe(true);
    expect(report.byTree["tree-a"]!.succeeded).toBeGreaterThan(0);
  }, 60_000);
});

describe("seeded users", () => {
  const records = [
    { share: 3, record: { userName: "{username}", mail: "{email}", kind: "plain" } },
    { share: 1, record: { userName: "{username}", mail: "{email}", kind: "staff" } },
  ];
  const seeded = () =>
    mixOf({
      "tree-a": journey([answer("good", { NameCallback: "{username}" })], { users: { count: 30, domain: "example.com", records } }),
      "esv-msg": journey([answer("yes", [null, 0])], { users: { count: 50, domain: "example.com", records } }),
    });

  it("writes every seeded person to IDM once, before the first record, as the plan drew them", async () => {
    const { idm, puts, records: written, report } = await drive(seeded(), { minutes: 5n });
    // 30 people are shared by both journeys and written once: 50 in all.
    expect(puts).toHaveLength(50);
    expect(new Set(puts.map((p) => p.path)).size).toBe(50);
    expect(puts.every((p) => p.recordsBefore === 0)).toBe(true);
    expect(written.length).toBeGreaterThan(0);
    expect(report.seeded.users).toBe(50);
    const kinds: Record<string, number> = {};
    for (let i = 0; i < 50; i++) {
      const p = person({ count: 50, domain: "example.com" }, i);
      const read = await idm.request({ method: "GET", path: `managed/alpha_user/${p.userId}` });
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ _id: p.userId, userName: p.username, mail: p.email });
      const kind = (read.body as { kind: string }).kind;
      kinds[kind] = (kinds[kind] ?? 0) + 1;
    }
    expect(Object.keys(kinds).sort()).toEqual(["plain", "staff"]);
  }, 60_000);

  // Discriminating: a start taken before seeding schedules from T0, so the first events are 50
  // minutes behind the clock, which the lag's maximum and `fromNs` show.
  it("starts the schedule from the clock after seeding, so nothing is stamped before the handoff", async () => {
    const { report, records: written } = await drive(seeded(), { minutes: 70n, seedWriteNs: MINUTE });
    expect(report.seeded.users).toBe(50);
    expect(report.fromNs).toBe(T0 + 50n * MINUTE);
    expect(report.journeys.started).toBeGreaterThan(0);
    // A flat-out manual clock lags a little anyway (82 events over 30 s here); not by the seeding's 50 minutes.
    expect(report.lag.overall.maxNs).toBeLessThan(10n * MINUTE);
    expect(written.length).toBeGreaterThan(0);
  }, 60_000);

  it("a write IDM refuses stops the start, naming the person and the error", async () => {
    const mix = mixOf({ "tree-a": journey([answer("good", { NameCallback: "{username}" })], { users: { count: 3, domain: "example.com", object: "alpha_nothing", records } }) });
    // The emulator knows no alpha_nothing, so its answer is a 501; a tenant would answer 404.
    expectEmulationFailure("resource route: managed/alpha_nothing/00000000-0000-4000-8000-000000000001");
    await expect(drive(mix)).rejects.toThrow(
      'seeding user0001 (managed/alpha_nothing/00000000-0000-4000-8000-000000000001, from journey "tree-a"): IDM answered 501: Missing IDM behavior: resource route',
    );
  }, 60_000);

  it("refuses to start without an IDM to write to", () => {
    const cfg = parseJourneys(journeysFile(ENGINE)).config;
    expect(
      () => new Driver({ mix: seeded(), config: cfg, makeEngine: () => ({}) as JourneyEmulator, sink: new Recording(), pacer: manualPacer(T0), seed: "x" }),
    ).toThrow(/the mix seeds users, so the driver needs the IDM/);
  });
});

describe("report by tree", () => {
  it("splits finished journeys and answers by tree, and the trees add up to the totals", async () => {
    const mix = mixOf({
      "tree-a": journey([
        {
          thinkSeconds: [1, 2],
          answers: [
            { label: "good", outcome: "success", share: 1, fill: { NameCallback: "{username}" } },
            { label: "bad", outcome: "failure", share: 1, fill: { NameCallback: "intruder" } },
          ],
        },
      ], { abandon: 0.2 }),
      declared: journey([]),
      "esv-msg": journey([answer("yes", [null, 0])]),
    });
    expectEmulationFailure("ESV placeholder not configured: esv.demo.text");
    const { report } = await drive(mix, { engine: { ...ENGINE, esv: { "esv.demo.flag": "on" } } });
    const a = report.byTree["tree-a"]!;
    expect(a.succeeded).toBeGreaterThan(0);
    expect(a.failed).toBeGreaterThan(0);
    expect(a.abandoned).toBeGreaterThan(0);
    expect(Object.keys(a.answers).sort()).toEqual(["bad", "good"]);
    expect(report.byTree["declared"]).toMatchObject({ failed: 0, errored: 0, answers: {} });
    // The Message node's placeholder is unset here: every esv-msg journey errors 501.
    const m = report.byTree["esv-msg"]!;
    expect(m.erroredByStatus).toEqual({ "501": m.started });
    for (const k of ["succeeded", "failed", "abandoned", "errored", "brokenByEndpoint"] as const) {
      expect(Object.values(report.byTree).reduce((n, t) => n + t[k], 0)).toBe(report.journeys[k]);
    }
    expect(Object.values(report.byTree).reduce((n, t) => n + t.started, 0)).toBe(report.journeys.started);
  }, 60_000);
});

describe("determinism with journeys that create users", () => {
  // Discriminating: IDM's default id source is random, so the logged ids (and the records) of two
  // runs differ, at any concurrency, unless the driver hands each journey its own seeded source.
  it("gives created users the same ids at concurrency 1 and 8", async () => {
    const mix = () => mixOf({ creates: journey([]), "tree-a": journey([answer("good", { NameCallback: "{username}" })]) });
    const one = await drive(mix(), { concurrency: 1, minutes: 10n });
    const eight = await drive(mix(), { concurrency: 8, minutes: 10n });
    const created = (records: Run["records"]) =>
      records.map((r) => String((r.payload as { message?: unknown }).message ?? "")).filter((m) => m.startsWith("created "));
    expect(created(one.records).length).toBeGreaterThan(3);
    expect(created(one.records).every((m) => /^created [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/.test(m))).toBe(true);
    expect(new Set(created(one.records)).size).toBe(created(one.records).length);
    expect(canon(eight.records)).toEqual(canon(one.records));
  }, 120_000);
});

describe("seeded passwords", () => {
  const withPassword = () =>
    mixOf({ "tree-a": journey([answer("good", { NameCallback: "{username}" })],
      { users: { count: 5, domain: "example.com", records: [{ share: 1, record: { userName: "{username}", password: "Secret-1" } }] } }) });
  /** Each seeded user's stored password, read as an IDM script reads it (HTTP omits it). */
  const bodies = (run: Run) =>
    Promise.all(Array.from({ length: 5 }, async (_, i) => {
      const read = await run.idm.hostRequest({ type: "call", id: "probe", seq: 1, method: "read", args: [`managed/alpha_user/${person({ count: 5, domain: "example.com" }, i).userId}`] });
      return (read.body as { password: string }).password;
    }));

  // Discriminating: written outside a seeded source, the bodies are keyed by IDM's random default
  // and differ between two runs.
  it("stores the same encoded body for a seeded user's password on every run with the same seed", async () => {
    const [one, two, other] = [await drive(withPassword(), { minutes: 1n }), await drive(withPassword(), { minutes: 1n }),
      await drive(withPassword(), { minutes: 1n, seed: "another" })];
    const first = await bodies(one);
    expect(first.every((b) => /^\{PBKDF2-HMAC-SHA256\}[0-9a-f]{70}$/.test(b))).toBe(true);
    expect(new Set(first).size).toBe(5);
    expect(first.every((b) => one.idm.verifyPassword(b, "Secret-1"))).toBe(true);
    expect(await bodies(two)).toEqual(first);
    expect(await bodies(other)).not.toEqual(first);
  }, 60_000);
});

describe("determinism with seeded users and request extras", () => {
  it("same seed, same records and same IDM at any concurrency", async () => {
    const records = [
      { share: 1, record: { userName: "{username}", mail: "{email}", kind: "plain" } },
      { share: 1, record: { userName: "{username}", mail: "{email}", kind: "staff" } },
    ];
    const mix = mixOf({
      "tree-a": journey([answer("good", { NameCallback: "{username}" })], {
        rate: { perHour: 600 },
        users: { count: 30, domain: "example.com", records },
        request: { headers: { "X-Demo-User": "{username}" }, query: { hint: "{email}" }, cookies: { pref: "{userId}" } },
      }),
    });
    const one = await drive(mix, { concurrency: 1, minutes: 10n });
    const many = await drive(mix, { concurrency: 16, minutes: 10n });
    expect(one.records.length).toBeGreaterThan(100);
    expect(canon(many.records)).toEqual(canon(one.records));
    // The extras are in the records: the access log carries the query.
    expect(one.records.some((r) => JSON.stringify(r.payload).includes("hint"))).toBe(true);
    const all = async (run: Run) =>
      Promise.all(Array.from({ length: 30 }, (_, i) => run.idm.request({ method: "GET", path: `managed/alpha_user/${person({ count: 30, domain: "example.com" }, i).userId}` }).then((r) => r.body)));
    expect(await all(many)).toEqual(await all(one));
    const other = await drive(mix, { seed: "another", minutes: 10n });
    expect(canon(other.records)).not.toEqual(canon(one.records));
  }, 120_000);
});
