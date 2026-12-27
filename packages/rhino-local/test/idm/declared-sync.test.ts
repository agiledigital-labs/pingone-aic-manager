/** Sync mappings with a declared outcome, and `recon` from a script, against docs/api/16-sync-mappings.md (2026-12-27). Names are invented. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator, type DeclaredSync, type Document, type ManagedType } from "../../src/idm/index.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { js, send } from "./fixtures.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); }, 30_000);

const NOTE = "openidm.create('managed/note', null, { text: JSON.stringify(syncResults) });";
const type = (name: string, extra: Partial<ManagedType> = {}): ManagedType => ({ name, schema: { properties: { text: { type: "string" } } }, ...extra });
const mapping = (name: string, extra: Record<string, unknown> = {}) => ({ name, source: "managed/widget", target: "managed/gadget", properties: [], ...extra });
const RECON = "var r; try { r = openidm.action('recon', 'reconById', null, JSON.parse(request.additionalParameters.p)); } catch (e) { r = { error: String(e.message) }; } ({ r: r });";

function emulator(declaredSync: Record<string, DeclaredSync>, mappings: Array<Record<string, unknown>> = [mapping("one"), mapping("two")]): IdmEmulator {
  return new IdmEmulator(new IdmConfig({ sync: { mappings } as never, endpoints: { recon: js(RECON) },
    managed: { objects: [type("widget", { onSync: js(NOTE) }), type("gadget"), type("note")] } }), runner, { declaredSync });
}
const create = (emu: IdmEmulator, id = "w1", text = "a") =>
  send(emu, { method: "PUT", path: `managed/widget/${id}`, headers: { "If-None-Match": "*" }, body: { text } }, 201);
const change = (emu: IdmEmulator, text: string) =>
  send(emu, { method: "PATCH", path: "managed/widget/w1", body: [{ operation: "replace", field: "/text", value: text }] });
/** What `onSync` was told by each write so far. */
async function told(emu: IdmEmulator): Promise<Document[]> {
  const rows = (await send(emu, { method: "GET", path: "managed/note", query: { _queryFilter: "true" } })).result as Document[];
  return rows.map((row) => JSON.parse(row.text as string) as Document);
}
const brief = (runs: IdmEmulator["syncRuns"]) => runs.map((run) => `${run.mapping} ${run.action} ${run.sourceId} ${run.trigger} ${run.result}`);

describe("a declared mapping", () => {
  it("runs after the write in config order, and onSync is told of each", async () => {
    const emu = emulator({ one: { targetId: "t1" }, two: "ok" });
    await create(emu);
    const [results] = await told(emu);
    expect(results).toMatchObject({ success: true, action: "notifyCreate" });
    const details = results!.syncDetails as Document[];
    expect(Object.keys(details[0]!)).toEqual(["reconId", "mapping", "situation", "action", "sourceId", "linkQualifier", "targetId", "ambiguousTargetIds", "oldTargetValue", "result", "targetObjectSet"]);
    expect(details[0]).toMatchObject({ mapping: "one", situation: "ABSENT", action: "CREATE", sourceId: "w1", targetId: "t1", result: "SUCCESSFUL", targetObjectSet: "managed/gadget" });
    expect(details[1]).not.toHaveProperty("targetId");
    expect(details[1]!.reconId).toBe(details[0]!.reconId);
    await change(emu, "b");
    await send(emu, { method: "DELETE", path: "managed/widget/w1" });
    expect((await told(emu)).map((one) => [one.action, ...(one.syncDetails as Document[]).map((detail) => `${detail.situation}/${detail.action}/${detail.targetId}`)])).toEqual([
      ["notifyCreate", "ABSENT/CREATE/t1", "ABSENT/CREATE/undefined"],
      ["notifyUpdate", "CONFIRMED/UPDATE/t1", "CONFIRMED/UPDATE/undefined"],
      ["notifyDelete", "SOURCE_MISSING/DELETE/t1", "SOURCE_MISSING/DELETE/undefined"],
    ]);
    expect(emu.syncRuns.at(-1)).toMatchObject({ source: { text: "b" } });
  });

  it("that fails stops the mappings after it, never the write, and is still to be created next time", async () => {
    const emu = emulator({ one: { fail: "target is down" }, two: "ok" });
    await create(emu);
    const [results] = await told(emu);
    expect(results).toMatchObject({ success: false, syncDetails: [{ mapping: "one", result: "FAILED", cause: { code: 409, reason: "Conflict", message: "target is down" } }] });
    expect(results!.syncDetails).toHaveLength(1);
    emu.declareSync("one", "ok");
    await change(emu, "b");
    expect(brief(emu.syncRuns)).toEqual(["one CREATE w1 implicit failed", "one CREATE w1 implicit ok", "two CREATE w1 implicit ok"]);
  });

  it("can be a function, which sees the committed record and can write the target", async () => {
    const emu: IdmEmulator = emulator({ one: async ({ source, sourceId }) => {
      await send(emu, { method: "PUT", path: `managed/gadget/${sourceId}`, headers: { "If-None-Match": "*" }, body: { text: source!.text! } }, 201);
      return { targetId: sourceId };
    } }, [mapping("one")]);
    await create(emu);
    expect(await send(emu, { method: "GET", path: "managed/gadget/w1" })).toMatchObject({ text: "a" });
  });

  it("given to a parent is called with the fork that runs it, and a function can use that instead of its own", async () => {
    const emu = emulator({ one: async ({ sourceId, action }, idm) => {
      if (action === "CREATE") await send(idm, { method: "PUT", path: `managed/gadget/${sourceId}`, headers: { "If-None-Match": "*" }, body: { text: "made" } }, 201);
      return "ok" as const;
    } }, [mapping("one")]);
    const fork = emu.fork();
    await create(fork);
    expect(await send(fork, { method: "GET", path: "managed/gadget/w1" })).toMatchObject({ text: "made" });
    await send(emu, { method: "GET", path: "managed/gadget/w1" }, 404);
  });

  it("does not run when a write changes nothing", async () => {
    const emu = emulator({ one: "ok", two: "ok" });
    await create(emu);
    await change(emu, "a");
    expect(emu.syncRuns).toHaveLength(2);
  });

  it("carries its links into a fork, and nothing back", async () => {
    const emu = emulator({ one: "ok" }, [mapping("one")]);
    await create(emu);
    const fork = emu.fork();
    await change(fork, "b");
    expect(brief(fork.syncRuns)).toEqual(["one CREATE w1 implicit ok", "one UPDATE w1 implicit ok"]);
    expect(emu.syncRuns).toHaveLength(1);
  });
});

it("enableSync: false needs no declaration: the write syncs nothing", async () => {
  const emu = emulator({}, [mapping("one", { enableSync: false })]);
  await create(emu);
  expect(await told(emu)).toEqual([{ success: true, syncDetails: [], action: "notifyCreate" }]);
});

it("a queuedSync mapping is QUEUED to onSync, and runs when the test drains the queue", async () => {
  const emu = emulator({ one: { fail: "no" }, two: "ok" }, [mapping("one", { queuedSync: { enabled: true } }), mapping("two")]);
  await create(emu);
  expect(await told(emu)).toMatchObject([{ success: true, syncDetails: [{ sourceId: "w1", result: "QUEUED", mapping: "one", targetObjectSet: "managed/gadget" }, { mapping: "two" }] }]);
  expect(brief(emu.syncRuns)).toEqual(["two CREATE w1 implicit ok"]);
  await emu.drainSyncQueue();
  await emu.drainSyncQueue();
  expect(brief(emu.syncRuns)).toEqual(["two CREATE w1 implicit ok", "one CREATE w1 queue failed"]);
});

it("a queued entry whose function throws stays queued", async () => {
  let down = true;
  const emu = emulator({ one: () => { if (down) throw new Error("test bug"); return "ok"; } }, [mapping("one", { queuedSync: { enabled: true } })]);
  await create(emu);
  await expect(emu.drainSyncQueue()).rejects.toThrow("test bug");
  down = false;
  await emu.drainSyncQueue();
  expect(brief(emu.syncRuns)).toEqual(["one CREATE w1 queue ok"]);
});

describe("drainSyncQueue while it is already running", () => {
  const queued = [mapping("one", { queuedSync: { enabled: true } })];
  const slow = async () => { await new Promise((done) => setTimeout(done, 5)); return "ok" as const; };
  it("runs each entry once, and both calls wait for all of them", async () => {
    const emu = emulator({ one: slow }, queued);
    await create(emu);
    await change(emu, "b");
    await Promise.all([emu.drainSyncQueue(), emu.drainSyncQueue().then(() => expect(emu.syncRuns).toHaveLength(2))]);
    expect(brief(emu.syncRuns)).toEqual(["one CREATE w1 queue ok", "one UPDATE w1 queue ok"]);
  });
  it("does nothing when the mapping's own function calls it", async () => {
    const emu = emulator({ one: async (_event, idm) => { await idm.drainSyncQueue(); return slow(); } }, queued);
    await create(emu);
    await emu.drainSyncQueue();
    expect(brief(emu.syncRuns)).toEqual(["one CREATE w1 queue ok"]);
  });
});

it("drainSyncQueue called through a hook of a mapping's own function returns at once", async () => {
  const on = (name: string, source: string) => ({ name, source: `managed/${source}`, target: "managed/note", properties: [] });
  let inner = 0;
  const emu = new IdmEmulator(new IdmConfig({
    sync: { mappings: [{ ...on("one", "widget"), queuedSync: { enabled: true } }, on("two", "leaf")] } as never,
    managed: { objects: [type("widget"), type("gadget", { postCreate: js("openidm.create('managed/leaf', 'l1', { text: 'x' });") }), type("leaf"), type("note")] },
  }), runner, { declaredSync: {
    one: async (_event, idm) => { await idm.request({ method: "PUT", path: "managed/gadget/g1", headers: { "If-None-Match": "*" }, body: { text: "x" } }); return "ok" as const; },
    two: async (_event, idm) => { inner += 1; await idm.drainSyncQueue(); return "ok" as const; },
  } });
  await create(emu);
  await emu.drainSyncQueue();
  expect(inner).toBe(1);
  expect(brief(emu.syncRuns)).toEqual(["two CREATE l1 implicit ok", "one CREATE w1 queue ok"]);
}, 10_000);

describe("recon reconById from a script", () => {
  const recon = async (emu: IdmEmulator, params: Record<string, unknown>) => (await send(emu, { method: "GET", path: "endpoint/recon", query: { p: JSON.stringify(params) } })).r;

  it("runs the mapping for one record and answers a state that hides a failure", async () => {
    const emu = emulator({ one: { fail: "no" } }, [mapping("one")]);
    await create(emu);
    expect(await recon(emu, { mapping: "one", id: "w1" })).toMatchObject({ _id: expect.stringMatching(/^[0-9a-f-]{36}-1$/) as string, state: "ACTIVE" });
    expect(await recon(emu, { mapping: "one", id: "w1", waitForCompletion: true })).toMatchObject({ state: "SUCCESS" });
    expect(brief(emu.syncRuns)).toEqual(["one CREATE w1 implicit failed", "one CREATE w1 recon failed", "one CREATE w1 recon failed"]);
    expect(await recon(emu, { mapping: "one", id: "nobody" })).toMatchObject({ state: "ACTIVE" });
    expect(emu.syncRuns).toHaveLength(3);
  });

  it.each([
    [{ mapping: "one" }, "BadRequestException", "Action reconById requires a parameter 'id' with the identifier(s) to reconcile"],
    [{ id: "w1" }, "BadRequestException", "/mapping: Expecting a value"],
    [{ mapping: "nope", id: "w1" }, "NotFoundException", "ObjectMapping specified by nope not found."],
  ])("refuses %j as AIC does", async (params, name, message) => {
    expect(await recon(emulator({}), params)).toEqual({ error: `org.forgerock.json.resource.${name}: ${message}` });
  });

  it("of an undeclared mapping is the implicit-sync fault", async () => {
    expectHarnessFault("idm-implicit-sync/one");
    const result = await emulator({}).request({ method: "GET", path: "endpoint/recon", query: { p: JSON.stringify({ mapping: "one", id: "w1" }) } });
    expect(result.status).toBe(501);
  });
});

it("refuses a declaration for no mapping, or of no known shape", () => {
  expect(() => emulator({ three: "ok" })).toThrow("declaredSync.three: the supplied config/sync has no mapping of that name");
  expect(() => emulator({ one: { fail: 5 } as never })).toThrow('declaredSync.one: expected "ok"');
});
