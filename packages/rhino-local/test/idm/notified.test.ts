/**
 * Which records a write updates besides its own, and what a relationship's storage changes: the tenant's answers of 2026-12-27
 * (docs/api/10-managed-objects.md, "Who is notified" and "Selectors"). Each `hist` holds one `U` for each update.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator, type DeclaredSync, type Document, type ManagedType, type RestRequest } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { js } from "./fixtures.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });

const S = { type: "string" };
type Extra = Record<string, unknown>;
const NOTIFY = { notify: true }, SELF = { notifySelf: true };
const passes = (...names: string[]) => ({ notifyRelationships: names });
/** `inner` goes on the relationship node (`notify` on its resourceCollection), `outer` on the property. */
const one = (target: string, reverse?: string, { notify, ...inner }: Extra = {}): Document => ({ type: "relationship", validate: true,
  resourceCollection: [{ path: `managed/${target}`, label: target, query: { fields: ["name"], queryFilter: "true" }, ...(notify === undefined ? {} : { notify }) }],
  reverseRelationship: reverse !== undefined, ...(reverse === undefined ? {} : { reversePropertyName: reverse }),
  properties: { _ref: S, _refProperties: { type: "object", properties: { _id: S } } }, ...inner }) as Document;
const many = (target: string, reverse?: string, inner: Extra = {}, outer: Extra = {}): Document =>
  ({ type: "array", returnByDefault: false, items: one(target, reverse, inner), ...outer }) as Document;
const virt = (fields: JsonValue, picked?: string[], extra: Extra = {}): Document => ({ type: "array", isVirtual: true, returnByDefault: true, items: { type: "object" },
  queryConfig: { referencedRelationshipFields: fields, ...(picked && { referencedObjectFields: picked }), ...extra } }) as Document;
const type = (name: string, properties: Document, hooks: Extra = { onUpdate: js("object.hist = (object.hist || '') + 'U';") }): ManagedType =>
  ({ name, schema: { properties: { name: S, hist: S, ...properties }, required: ["name"] }, ...hooks }) as unknown as ManagedType;

const ref = (path: string): Document => ({ _ref: `managed/${path}` });
class Tenant {
  readonly emu: IdmEmulator;
  private readonly updates = new Map<string, number>();
  constructor(types: ManagedType[], { mapped = {}, ...rest }: { mapped?: Record<string, Document>; mappings?: Document[]; declaredSync?: Record<string, DeclaredSync> } = {}) {
    this.emu = new IdmEmulator(new IdmConfig({ sync: { mappings: (rest.mappings ?? []) as never }, managed: { objects: types },
      repo: { resourceMapping: { genericMapping: { "managed/*": {}, ...Object.fromEntries(Object.entries(mapped).map(([name, properties]) => [`managed/${name}`, { properties }])) } } } as never }),
    runner, rest.declaredSync ? { declaredSync: rest.declaredSync } : {});
  }
  async call(method: RestRequest["method"], path: string, body?: JsonValue, query: Document = {}, headers: Record<string, string> = {}) {
    const { status, body: answer } = await this.emu.request({ method, path: `managed/${path}`, query, headers, ...(body === undefined ? {} : { body }) });
    return { status, body: answer as Document };
  }
  async make(...paths: (string | [string, Document])[]) {
    for (const path of paths) {
      const [at, body] = typeof path === "string" ? [path, {}] : path;
      expect((await this.call("PUT", at, { name: at.split("/")[1]!, ...body }, {}, { "If-None-Match": "*" })).status, at).toBe(201);
    }
  }
  /** `field` alone adds to a list, `value` null removes a has-one. */
  patch(path: string, changes: Record<string, JsonValue>) {
    return this.call("PATCH", path, Object.entries(changes).map(([field, value]) => value === null ? { operation: "remove", field } : { operation: field.endsWith("-") ? "add" : "replace", field, value }));
  }
  async get(path: string, _fields: string): Promise<Document> { return (await this.call("GET", path, undefined, { _fields })).body; }
  async rev(path: string): Promise<number> { return Number((await this.get(path, "name"))._rev); }
  /** How many updates each record has run since the last call. */
  async ran(paths: string[]): Promise<number[]> {
    const out: number[] = [];
    for (const path of paths) {
      const total = String((await this.get(path, "hist")).hist ?? "").length;
      out.push(total - (this.updates.get(path) ?? 0));
      this.updates.set(path, total);
    }
    return out;
  }
}
type Step = [name: string, run: (tenant: Tenant) => Promise<{ status: number }>, updates: number[]];
async function follow(tenant: Tenant, records: string[], steps: Step[]) {
  await tenant.ran(records);
  const seen: [string, boolean, number[]][] = [];
  for (const [name, run] of steps) seen.push([name, (await run(tenant)).status < 300, await tenant.ran(records)]);
  expect(seen).toEqual(steps.map(([name, , updates]) => [name, true, updates]));
}

describe("notifyRelationships", () => {
  it("an ordinary property passes on to every linked record, a relationship to those that compute from it", async () => {
    const names = ["rd", "rf", "rg"];
    const tenant = new Tenant([
      type("d", { m: many("e", "rd", SELF), v: virt([["m", "c"]], ["name"]) }), type("f", { m: many("e", "rf", SELF), v: virt(["m"], ["name"]) }), type("g", { m: many("e", "rg", SELF) }),
      type("c", { ec: many("e", "c"), ec1: many("e", "c1") }),
      type("e", { rd: many("d", "m"), rf: many("f", "m"), rg: many("g", "m"), c: many("c", "ec", SELF, passes(...names)), c1: many("c", "ec1", {}, passes(...names)),
        o: one("c", undefined, passes(...names)), p1: { ...S, ...passes(...names) }, p2: { ...S, ...passes(...names) } }),
    ]);
    await tenant.make("c/1", "c/2", "c/3", "c/4", "d/1", "f/1", "g/1", ["e/1", { rd: [ref("d/1")], rf: [ref("f/1")], rg: [ref("g/1")] }]);
    let edge = "";
    await follow(tenant, ["d/1", "f/1", "g/1", "e/1"], [
      ["c record", (t) => t.patch("e/1", { "/c/-": ref("c/1") }), [1, 0, 0, 1]],
      ["c route", async (t) => { const made = await t.call("POST", "e/1/c", ref("c/2"), { _action: "create" }); edge = String(made.body._id); return made; }, [1, 0, 0, 1]],
      ["c route delete", (t) => t.call("DELETE", `e/1/c/${edge}`), [1, 0, 0, 1]],
      ["c from the far side", (t) => t.patch("c/3", { "/ec/-": ref("e/1") }), [0, 0, 0, 0]],
      ["c1 record", (t) => t.patch("e/1", { "/c1/-": ref("c/1") }), [0, 0, 0, 1]],
      ["c1 route, no notifySelf", (t) => t.call("POST", "e/1/c1", ref("c/2"), { _action: "create" }), [0, 0, 0, 0]],
      ["o", (t) => t.patch("e/1", { "/o": ref("c/1") }), [0, 0, 0, 1]],
      ["p1", (t) => t.patch("e/1", { "/p1": "a" }), [1, 1, 1, 1]],
      ["p1, same value", (t) => t.patch("e/1", { "/p1": "a" }), [0, 0, 0, 0]],
      ["p1 and p2", (t) => t.patch("e/1", { "/p1": "b", "/p2": "b" }), [2, 2, 2, 1]],
      ["p1 and o", (t) => t.patch("e/1", { "/p1": "c", "/o": ref("c/2") }), [2, 2, 2, 1]],
      ["p1 and c1", (t) => t.patch("e/1", { "/p1": "d", "/c1/-": ref("c/3") }), [2, 2, 2, 1]],
      ["name and c1", (t) => t.patch("e/1", { "/name": "n", "/c1/-": ref("c/4") }), [0, 1, 0, 1]],
      ["name", (t) => t.patch("e/1", { "/name": "n2" }), [0, 0, 0, 1]],
      ["p1 and its own link", (t) => t.patch("e/1", { "/p1": "e", "/rd": [] }), [0, 1, 1, 1]],
    ]);
  });

  it("goes on down a user, role and assignment", async () => {
    const tenant = new Tenant([
      type("u", { roles: many("r", "members", SELF), er: virt(["roles"]), ea: virt([["roles", "asgs"]], ["*"]) }),
      type("r", { members: many("u", "roles", NOTIFY), asgs: many("a", "roles", SELF, passes("members")), tc: { ...S, ...passes("members") } }),
      type("a", { attr: { ...S, ...passes("roles") }, roles: many("r", "asgs", NOTIFY) }),
    ]);
    await tenant.make("u/1", "r/1", ["a/1", { attr: "1" }]);
    const steps: Step[] = [
      ["user.roles", (t) => t.patch("u/1", { "/roles/-": ref("r/1") }), [1, 0, 0]],
      ["role.asgs", (t) => t.patch("r/1", { "/asgs/-": ref("a/1") }), [1, 1, 0]],
      ["assignment.name", (t) => t.patch("a/1", { "/name": "n2" }), [0, 0, 1]],
      ["assignment.attr", (t) => t.patch("a/1", { "/attr": "2" }), [1, 1, 1]],
      ["role.tc", (t) => t.patch("r/1", { "/tc": "2" }), [1, 1, 0]],
      ["role.name", (t) => t.patch("r/1", { "/name": "2" }), [0, 1, 0]],
      ["assignment.name and attr", (t) => t.patch("a/1", { "/name": "n3", "/attr": "3" }), [1, 1, 1]],
      ["role.asgs []", (t) => t.patch("r/1", { "/asgs": [] }), [1, 1, 0]],
      ["assignment.roles", (t) => t.patch("a/1", { "/roles/-": ref("r/1") }), [1, 1, 1]],
      ["assignment.roles []", (t) => t.patch("a/1", { "/roles": [] }), [1, 1, 1]],
      ["route role/asgs", (t) => t.call("POST", "r/1/asgs", ref("a/1"), { _action: "create" }), [1, 1, 0]],
      ["role.members []", (t) => t.patch("r/1", { "/members": [] }), [1, 1, 0]],
      ["role.members", (t) => t.patch("r/1", { "/members/-": ref("u/1") }), [1, 1, 0]],
    ];
    await follow(tenant, ["u/1", "r/1", "a/1"], steps);
    expect(await tenant.get("u/1", "ea")).toMatchObject({ ea: [{ name: "n3", attr: "3" }] });
    await follow(tenant, ["u/1", "r/1"], [["delete the assignment", (t) => t.call("DELETE", "a/1"), [1, 1]]]);
    expect(await tenant.get("u/1", "ea")).toMatchObject({ ea: [] });
  });

  it("is read from a has-many's property, not from its items", async () => {
    const tenant = new Tenant([
      type("d", { m: many("e", "r"), v: virt([["m", "c"]], ["name"]), vi: virt([["m", "i"]], ["name"]), vo: virt([["m", "o"]], ["name"]) }), type("c", {}),
      type("e", { r: many("d", "m"), c: many("c", undefined, {}, passes("r")), i: many("c", undefined, passes("r")), o: one("c", undefined, passes("r")) }),
    ]);
    await tenant.make("c/1", "c/2", "d/1", ["e/1", { r: [ref("d/1")] }]);
    await follow(tenant, ["d/1"], [
      ["in items", (t) => t.patch("e/1", { "/i/-": ref("c/1") }), [0]],
      ["on a has-one", (t) => t.patch("e/1", { "/o": ref("c/1") }), [1]],
      ["on the property", (t) => t.patch("e/1", { "/c/-": ref("c/1") }), [1]],
      ["the same link again", (t) => t.patch("e/1", { "/o": ref("c/1") }), [0]],
      ["another record", (t) => t.patch("e/1", { "/o": ref("c/2") }), [1]],
    ]);
    expect(await tenant.get("d/1", "vo,vi")).toMatchObject({ vo: [{ name: "2" }], vi: [{ name: "1" }] });
  });
});

describe("a record reached more than one way", () => {
  const tree = () => new Tenant([type("f", { ups: many("f", "downs", { ...NOTIFY, ...SELF }, passes("downs")), downs: many("f", "ups", { ...NOTIFY, ...SELF }), anc: virt(["ups"], ["_id", "anc"], { flattenProperties: true }) })]);
  it("is updated once for each way, and ends right", async () => {
    const tenant = tree();
    await tenant.make("f/p", "f/a", "f/b", "f/c");
    await follow(tenant, ["f/p", "f/a", "f/b", "f/c"], [
      ["a over c", (t) => t.patch("f/a", { "/downs/-": ref("f/c") }), [0, 1, 0, 1]],
      ["b over c", (t) => t.patch("f/b", { "/downs/-": ref("f/c") }), [0, 0, 1, 1]],
      ["p over a and b", (t) => t.patch("f/p", { "/downs": [ref("f/a"), ref("f/b")] }), [1, 1, 1, 2]],
    ]);
    expect((await tenant.get("f/c", "anc")).anc).toEqual(["a", "p", "b"]);
    await follow(tenant, ["f/p", "f/a", "f/b", "f/c"], [["p over none", (t) => t.patch("f/p", { "/downs": [] }), [1, 1, 1, 2]]]);
    expect((await tenant.get("f/c", "anc")).anc).toEqual(["a", "b"]);
  });
  it("in a cycle is updated once more, and the change stops there", async () => {
    const tenant = tree();
    await tenant.make("f/x", "f/y");
    await follow(tenant, ["f/x", "f/y"], [
      ["x under y", (t) => t.patch("f/x", { "/ups/-": ref("f/y") }), [1, 1]],
      ["y under x", (t) => t.patch("f/y", { "/ups/-": ref("f/x") }), [2, 2]],
    ]);
    expect([(await tenant.get("f/x", "anc")).anc, (await tenant.get("f/y", "anc")).anc].map((anc) => [...anc as string[]].sort())).toEqual([["x", "y"], ["x", "y"]]);
  });
});

describe("a notified record", () => {
  const SEEN = js("object.hist = JSON.stringify([Object.keys(object).sort(), Object.keys(oldObject).sort()]);");
  it("has its default relationships in onUpdate's object and not in oldObject", async () => {
    const tenant = new Tenant([type("c", {}), type("h", { m: many("h", "n", NOTIFY), n: many("h", "m"), rd: many("c", undefined, {}, { returnByDefault: true }), od: one("c", undefined, { returnByDefault: true }) }, { onUpdate: SEEN })]);
    await tenant.make("c/1", ["h/1", { od: ref("c/1") }], "h/2");
    await tenant.patch("h/2", { "/m/-": ref("h/1") });
    expect(JSON.parse(String((await tenant.get("h/1", "hist")).hist))).toEqual([["_id", "_rev", "name", "od", "rd"], ["_id", "_rev", "name"]]);
  });
  it("with an unset default has-one, in a type that requires nothing, is updated", async () => {
    const bare = (name: string, properties: Document) => ({ name, schema: { properties: { name: S, hist: S, ...properties } }, onUpdate: js("object.hist = (object.hist || '') + 'U';") }) as unknown as ManagedType;
    const tenant = new Tenant([bare("c", {}), bare("h", { m: many("h", "n", NOTIFY), n: many("h", "m"), od: one("c", undefined, { returnByDefault: true }) })]);
    await tenant.make("h/1", "h/2");
    await follow(tenant, ["h/1"], [["link", (t) => t.patch("h/2", { "/m/-": ref("h/1") }), [1]]]);
  });
  it("whose onUpdate changes one of its links stops the test", async () => {
    const tenant = new Tenant([type("c", {}), type("h", { m: many("h", "n", NOTIFY), n: many("h", "m"), od: one("c", undefined, { returnByDefault: true }) }, { onUpdate: js("if (object._id === '1') object.od = {_ref: 'managed/c/1'};") })]);
    await tenant.make("c/1", "h/1", "h/2");
    expect((await tenant.patch("h/2", { "/m/-": ref("h/1") })).status).toBe(501);
    expectEmulationFailure(/^.*a notified record whose own onUpdate changes one of its links: managed\/h\/1.*$/s);
  });
  it("whose type a mapping reads runs that mapping, and stops the test when no outcome is declared", async () => {
    const types = [type("s", { m: many("t", "n", NOTIFY) }), type("t", { n: many("s", "m") })];
    const mappings = [{ name: "out", source: "managed/t", target: "system/crm/account" }];
    const link = async (tenant: Tenant) => { await tenant.make("s/1"); tenant.emu.declareSync("out", "ok"); await tenant.make("t/1"); };
    const tenant = new Tenant(types, { mappings });
    await link(tenant);
    expect((await tenant.patch("s/1", { "/m/-": ref("t/1") })).status).toBe(200);
    expect(tenant.emu.syncRuns.map((run) => `${run.action} ${run.sourceId}`)).toEqual(["CREATE 1", "UPDATE 1"]);
    // Nothing takes a declaration back, so the test does it by hand.
    tenant.emu["sync"]["declared"].delete("out");
    expect((await tenant.patch("s/1", { "/m": [] })).status).toBe(501);
    expectEmulationFailure(/^.*mapping out;.*it is of a record that another write notified, and that write has committed.*$/s);
  });
  it("of a has-many given something that is not a list, under a policy of the test's own, stops the test", async () => {
    const config = new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("s", { m: many("t") }, {}), type("t", {}, {})] } } as never);
    const emu = new IdmEmulator(config, runner, { policy: () => [] } as never);
    const answer = await emu.request({ method: "PUT", path: "managed/s/1", headers: { "If-None-Match": "*" }, body: { name: "1", m: ref("t/1") } });
    expect(answer.status).toBe(501);
    expectEmulationFailure(/^.*m.*$/s);
  });
});

describe("a relationship config/repo.ds maps", () => {
  const mapped = { p: { kids: { type: "reference" }, boss: { type: "reference" } }, k: { ups: { type: "reverseReference" } } } as unknown as Record<string, Document>;
  const types = () => [type("p", { kids: many("k", "ups"), boss: one("k", "bossOf"), loose: many("k", "looseUps") }, {}),
    type("k", { ups: many("p", "kids"), bossOf: many("p", "boss"), looseUps: many("p", "loose") }, {})];
  const build = async () => { const tenant = new Tenant(types(), { mapped }); await tenant.make("p/1", "k/1", "k/2"); return tenant; };
  const revs = async (tenant: Tenant) => [await tenant.rev("p/1"), await tenant.rev("k/1")];

  it("moves the _rev of the record holding the reference, whichever end is written; a generic one moves none", async () => {
    const tenant = await build();
    const moved = async (run: () => Promise<{ status: number }>) => {
      const before = await revs(tenant);
      expect((await run()).status).toBeLessThan(300);
      return (await revs(tenant)).map((now, at) => now > before[at]!);
    };
    expect(await moved(() => tenant.patch("p/1", { "/kids/-": ref("k/1") }))).toEqual([true, false]);
    expect(await moved(() => tenant.patch("k/1", { "/ups": [] }))).toEqual([true, false]);
    expect(await moved(() => tenant.patch("k/1", { "/ups/-": ref("p/1") }))).toEqual([true, false]);
    const [edge] = (await tenant.get("p/1", "kids")).kids as { _refProperties: { _id: string } }[];
    expect(await moved(() => tenant.call("DELETE", `p/1/kids/${edge!._refProperties._id}`))).toEqual([true, false]);
    expect(await moved(() => tenant.call("POST", "k/1/ups", ref("p/1"), { _action: "create" }))).toEqual([true, false]);
    expect(await moved(() => tenant.patch("p/1", { "/loose/-": ref("k/1") }))).toEqual([false, false]);
    expect(await moved(() => tenant.patch("k/1", { "/looseUps": [] }))).toEqual([false, false]);
  });
  it("carries _refResourceRev under a selector, where a has-many still leaves the named field out", async () => {
    const tenant = await build();
    await tenant.patch("p/1", { "/kids": [ref("k/1")], "/boss": ref("k/1"), "/loose": [ref("k/1")] });
    const { kids, boss, loose } = await tenant.get("p/1", "kids/name,boss/name,loose/name") as Record<string, JsonValue>;
    const keys = (value: JsonValue | undefined) => ["name", "_refResourceRev"].map((key) => Object.hasOwn((Array.isArray(value) ? value[0] : value) as Document, key));
    expect({ kids: keys(kids), boss: keys(boss), loose: keys(loose) }).toEqual({ kids: [false, true], boss: [true, true], loose: [false, false] });
    expect(keys((await tenant.get("k/1", "ups/*")).ups)).toEqual([true, true]);
  });
  it.each<[string, number, number]>([
    ["_refResourceId eq '1'", 1, 1], ["_ref eq 'managed/k/1'", 1, 0], ["name eq '1'", 1, 0],
  ])("is found by %s in its collection where a generic one gives nothing", async (filter, onMapped, onGeneric) => {
    const tenant = await build();
    await tenant.patch("p/1", { "/kids": [ref("k/1"), ref("k/2")], "/loose": [ref("k/1"), ref("k/2")] });
    const count = async (name: string) => ((await tenant.call("GET", `p/1/${name}`, undefined, { _queryFilter: filter.replaceAll("'", '"').replace(/^(\w+)/, "/$1") })).body.result as Document[]).length;
    expect([await count("kids"), await count("loose")]).toEqual([onMapped, onGeneric]);
  });
  it("a link moved to a record already in the list is a 412, and nothing changes", async () => {
    const tenant = await build();
    await tenant.patch("p/1", { "/kids": [ref("k/1"), ref("k/2")] });
    const held = (await tenant.get("p/1", "kids")).kids as { _refProperties: { _id: string } }[];
    const refused = await tenant.call("PATCH", `p/1/kids/${held[0]!._refProperties._id}`, [{ operation: "replace", field: "/_ref", value: "managed/k/2" }]);
    expect(refused).toMatchObject({ status: 412, body: { message: expect.stringContaining("has already been assigned relationship") } });
    expect((await tenant.get("p/1", "kids")).kids).toEqual(held);
  });
});

describe("a write", () => {
  it("that creates a record does not count the properties it leaves unset", async () => {
    // An unset property of an alpha_user reads as null or [].
    const tenant = new Tenant([type("alpha_user", { r: many("d", "m"), p: { ...S, ...passes("r") }, l: { type: "array", items: S, ...passes("r") } }), type("d", { m: many("alpha_user", "r") })]);
    const user = (n: number, body: Document): Step[1] => (t) => t.call("PUT", `alpha_user/00000000-0000-0000-0000-00000000000${n}`, { name: "n", r: [ref("d/1")], ...body }, {}, { "If-None-Match": "*" });
    await tenant.make("d/1");
    await follow(tenant, ["d/1"], [["unset", user(1, {}), [0]], ["set", user(2, { p: "x" }), [1]]]);
  });
  it.each<[string, (rev: string) => Record<string, string>, string]>([
    ["no header", () => ({}), "C"], ["If-Match: *", () => ({ "If-Match": "*" }), ""], ["If-Match: its revision", (rev) => ({ "If-Match": rev }), ""],
  ])("that changes nothing runs no read or update hook with %s", async (_name, headers, ran) => {
    const log = (letter: string) => js(`openidm.patch('managed/log/1', null, [{operation:'replace', field:'/name', value: openidm.read('managed/log/1').name + '${letter}'}]);`);
    const tenant = new Tenant([type("log", {}, {}), type("t", {}, { onCreate: log("C"), onRead: log("R"), onRetrieve: log("T"), onUpdate: log("U") })]);
    await tenant.make("log/1", "t/1");
    const text = async () => String((await tenant.get("log/1", "name")).name);
    const before = await text();
    expect(await tenant.call("PUT", "t/1", { name: "1" }, {}, headers("0"))).toMatchObject({ status: 200, body: { _rev: "0" } });
    expect((await text()).slice(before.length)).toBe(ran);
  });
});

// Measured 2026-12-29 with openidm.update (docs/api/10).
it("a PUT with a stale revision is a 412 only when it changes something", async () => {
  const tenant = new Tenant([type("t", {}, {})]);
  await tenant.make("t/1");
  await tenant.patch("t/1", { "/name": "2" });
  expect(await tenant.call("PUT", "t/1", { name: "2" }, {}, { "If-Match": "0" })).toMatchObject({ status: 200, body: { _rev: "1" } });
  expect(await tenant.call("PUT", "t/1", { name: "3" }, {}, { "If-Match": "0" })).toMatchObject({ status: 412 });
});

it.each([[2, false], [3, true]])("a cycle of %i records says that where it stops is assumed: %s", async (size, assumed) => {
  const tenant = new Tenant([type("r", { p: { ...S, ...passes("next") }, next: one("r", "prev"), prev: one("r", "next") }, { onUpdate: js("object.p = (object.p || '') + 'x';") })]);
  const ids = Array.from({ length: size }, (_, n) => `r/${n + 1}`);
  await tenant.make(...ids);
  for (const [n, id] of ids.entries()) expect((await tenant.patch(id, { "/next": ref(ids[(n + 1) % size]!) })).status).toBe(200);
  const { status, provenance } = await tenant.emu.request({ method: "PATCH", path: "managed/r/1", body: [{ operation: "replace", field: "/name", value: "n" }] });
  expect(status).toBe(200);
  expect(provenance.some((entry) => entry.kind === "assumed" && entry.behavior.startsWith("a cycle of three or more"))).toBe(assumed);
});

describe("refusals", () => {
  it("a property whose notifyRelationships names itself stops the test", async () => {
    const tenant = new Tenant([type("t", { up: one("t", undefined, passes("up")) }, {})]);
    expect((await tenant.call("GET", "t/1")).status).toBe(501);
    expectEmulationFailure(/^.*t\/up names itself.*$/s);
  });
  it("a relationship of the client's own on a stock type has unknown storage without config/repo.ds, unlike a stock one", () => {
    const config = (repo?: unknown) => new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("alpha_user", {}, {})] }, ...(repo === undefined ? {} : { repo }) } as never);
    const of = (at: IdmConfig) => ["custom_boss", "roles"].map((field) => at.linkStorage("alpha_user", field));
    expect([of(config()), of(config({ resourceMapping: {} }))]).toEqual([["unknown", "reference"], ["generic", "reference"]]);
  });
  it("a role a user holds is not deleted", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    const tenant = new Tenant([type("alpha_user", { roles: many("alpha_role", "members") }, {}), type("alpha_role", { members: many("alpha_user", "roles") }, {})]);
    await tenant.make("alpha_role/r", `alpha_user/${id}`);
    await tenant.patch(`alpha_user/${id}`, { "/roles/-": ref("alpha_role/r") });
    expect(await tenant.call("DELETE", "alpha_role/r")).toMatchObject({ status: 409, body: { message: "Cannot delete a role that is currently granted" } });
    expect((await tenant.emu.request({ method: "DELETE", path: "managed/alpha_role/r" })).provenance).toContainEqual({ kind: "assumed", behavior: "that 409 comes before the role's onDelete" });
    await tenant.patch(`alpha_user/${id}`, { "/roles": [] });
    expect((await tenant.call("DELETE", "alpha_role/r")).status).toBe(200);
  });
  it("a link to the record itself stops the test before the write", async () => {
    const tenant = new Tenant([type("t", { up: one("t", "downs"), downs: many("t", "up") }, {})]);
    await tenant.make("t/1");
    expect((await tenant.patch("t/1", { "/up": ref("t/1") })).status).toBe(501);
    expectEmulationFailure(/^.*a link from managed\/t\/1 to itself.*$/s);
    expect((await tenant.get("t/1", "up")).up).toBeNull();
  });
});
