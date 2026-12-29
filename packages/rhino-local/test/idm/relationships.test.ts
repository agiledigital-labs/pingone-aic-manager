/** Links between managed records, as the tenant answered on 2026-12-27 (docs/api/10-managed-objects.md, "Relationships"). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator, type Document, type ManagedType, type RestRequest, type Script } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { js } from "./fixtures.ts";

const S = { type: "string" };
type Extra = Record<string, unknown>;
const link = (target: string, reverse?: string, extra: Extra = {}): Document => ({ type: "relationship", validate: true,
  resourceCollection: [{ path: `managed/${target}`, label: target, query: { fields: ["name"], queryFilter: "true" }, ...(extra.notify === undefined ? {} : { notify: extra.notify }) }],
  reverseRelationship: reverse !== undefined, ...(reverse === undefined ? {} : { reversePropertyName: reverse }),
  properties: { _ref: S, _refProperties: { type: "object", properties: { _id: S, note: S } } },
  ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== "notify")) }) as Document;
const many = (target: string, reverse?: string, items: Extra = {}, extra: Extra = {}): Document =>
  ({ type: "array", returnByDefault: false, items: link(target, reverse, items), ...extra }) as Document;
const virt = (fields: JsonValue, picked?: string[], extra: Extra = {}): Document => ({ type: "array", isVirtual: true, returnByDefault: true, items: { type: "object" },
  queryConfig: { referencedRelationshipFields: fields, ...(picked && { referencedObjectFields: picked }), ...extra } }) as Document;
const type = (name: string, properties: Document, hooks: Record<string, Script> = {}): ManagedType =>
  ({ name, schema: { properties: { name: S, txt: S, ...properties }, required: ["name"] }, ...hooks }) as unknown as ManagedType;
const history = (mark: string): Script => js(`object.hist = (object.hist || '') + '${mark}'; if (object.txt === 'boom' && request.method === 'update') throw { code: 409, message: 'boom' };`);
const hooks = { onCreate: history("C"), onUpdate: history("U") };

const types = [
  type("a", {
    o1: link("b", "aMany"), o1d: link("b", undefined, { returnByDefault: true }), oo: link("b", "ooRev"), nv: link("b", undefined, { validate: false }),
    many: many("b", "aMany2"), manyD: many("b", undefined, {}, { returnByDefault: true }), dc: many("c", "aD"),
    vNest: virt([["many", "cs"], ["dc"]], ["name"]), vRefs: virt(["many"]), vNames: virt(["many"], ["name"]),
    vIds: virt(["many"], ["_id", "txts"], { flattenProperties: true }), vOne: virt(["o1"], ["name"]),
  }),
  type("b", { txts: { type: "array", items: S }, aMany: many("a", "o1"), aMany2: many("a", "many"), ooRev: link("a", "oo"), cs: many("c", "bs") }),
  type("c", { bs: many("b", "cs"), aD: many("a", "dc") }),
  type("d", { hist: S, m1: many("e", "r1", { notifySelf: true }), m2: many("e", "r2"), m3: many("e", "r3", { notify: true }), v1: virt(["m1"], ["name"]) }, hooks),
  type("e", { hist: S, r1: many("d", "m1", { notify: true }), r2: many("d", "m2", { notify: true }), r3: many("d", "m3") }, hooks),
  type("f", { hist: S, parent: link("f", "kids", { notify: true, notifySelf: true, notifyRelationships: ["kids"] }), kids: many("f", "parent", { notify: true, notifySelf: true }),
    anc: virt(["parent"], ["_id", "anc"], { flattenProperties: true }) }, hooks),
  type("alpha_user", { roles: many("b"), effectiveRoles: virt(["roles"]) }),
  type("seen", { event: S, object: { type: "object" }, old: { type: "object" } }),
  type("g", { r: many("c"), o: link("c"), od: link("c", undefined, { returnByDefault: true }) }, Object.fromEntries(
    ["onCreate", "postCreate", "onUpdate", "postUpdate", "onRead", "onDelete", "postDelete", "onSync"].map((event) => [event,
      js(`openidm.create('managed/seen', null, { name: 'x', event: '${event}', object: object, old: typeof oldObject === 'undefined' ? null : oldObject });`)]))),
];

let runner: RhinoRunner;
let emu: IdmEmulator;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });
beforeEach(() => { emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: types },
  repo: { resourceMapping: { genericMapping: { "managed/*": {} } } } }), runner); });

const ref = (path: string, note?: string): Document => ({ _ref: `managed/${path}`, ...(note === undefined ? {} : { _refProperties: { note } }) });
async function call(method: RestRequest["method"], path: string, body?: JsonValue, query: Document = {}, headers: Record<string, string> = {}) {
  const { status, body: answer } = await emu.request({ method, path: `managed/${path}`, query, headers, ...(body === undefined ? {} : { body }) });
  return { status, body: answer as Document };
}
const make = async (path: string, body: Document = {}) => call("PUT", path, { name: path.split("/")[1]!, ...body }, {}, { "If-None-Match": "*" });
const patch = (path: string, ...operations: [string, string, JsonValue?][]) =>
  call("PATCH", path, operations.map(([operation, field, value]) => ({ operation, field, ...(value === undefined ? {} : { value }) })));
const get = async (path: string, _fields: string): Promise<Document> => (await call("GET", path, undefined, { _fields })).body;
/** The records a relationship names, by `type/id`. */
const far = async (path: string, name: string): Promise<string[]> => {
  const value = (await get(path, name))[name];
  return (Array.isArray(value) ? value : value === null ? [] : [value]).map((one) => String((one as Document)._ref).replace("managed/", ""));
};
const script = async (source: string): Promise<JsonValue> => {
  const result = await runner.eval({ engine: "idm", source }, { onCall: (call) => emu.onCall(call, false) });
  expect(result.outcome, JSON.stringify(result)).toBe("ok");
  return result.value as JsonValue;
};
const message = ({ status, body }: { status: number; body: Document }) => [status, String(body.message).replaceAll("&#39;", "'").replaceAll("&#34;", '"').replaceAll("&#61;", "=")];
const three = async () => { for (const path of ["b/b1", "b/b2", "b/b3", "a/a1"]) await make(path); };

describe("writing links in a record", () => {
  it("shows a link from both ends, with one id, and only where it is asked for", async () => {
    await three();
    const made = await make("a/a2", { o1: ref("b/b1", "n1"), many: [ref("b/b2")] });
    expect(made).toMatchObject({ status: 201, body: { o1d: null, manyD: [], vNames: [{ name: "b2", _id: "b2", _ref: "managed/b/b2" }] } });
    expect(made.body).not.toHaveProperty("o1");
    const { o1 } = await get("a/a2", "o1") as { o1: Document };
    expect(o1).toEqual({ _ref: "managed/b/b1", _refResourceCollection: "managed/b", _refResourceId: "b1",
      _refProperties: { note: "n1", _id: expect.any(String), _rev: expect.any(String) } });
    const { aMany } = await get("b/b1", "aMany") as { aMany: Document[] };
    expect(aMany).toEqual([{ ...o1, _ref: "managed/a/a2", _refResourceCollection: "managed/a", _refResourceId: "a2" }]);
    expect(await far("b/b2", "aMany2")).toEqual(["a/a2"]);
  });
  it.each<[string, Document, number, string]>([
    ["a target that is not there", { o1: ref("b/none") }, 400, "The referenced object 'managed/b/none', does not exist"],
    ["another collection", { o1: ref("c/c1") }, 400, "Relationship ref, 'managed/c/c1', maps to an invalid collection of 'managed/c', for field 'o1' when it was expected to receive one of: '[managed/b]'"],
    ["an object with no _ref", { o1: { x: 1 } }, 400, "Invalid value format for relationship singleton: o1"],
    ["a null in a list", { many: [null] }, 400, "Invalid value format for relationship collection: many"],
    ["one record twice", { many: [ref("b/b1"), ref("b/b1")] }, 412, "Duplicate relationship specified in relationship collection."],
    ["a list for a has-one", { o1: [ref("b/b1")] }, 403, "Policy validation failed"],
    ["a wrong _refProperties value", { o1: { ...ref("b/b1"), _refProperties: { note: 1 } } }, 403, "Policy validation failed"],
  ])("refuses %s", async (_name, body, status, text) => {
    await three();
    const refused = await make("a/z", body);
    expect(message(refused)).toEqual([status, text]);
    expect((await call("GET", "a/z")).status).toBe(404);
    if (_name.startsWith("a wrong")) expect(refused.body.detail).toMatchObject({ failedPolicyRequirements: [{ property: "o1", policyRequirements: [{ property: "o1/_refProperties/note", policyRequirement: "VALID_TYPE", params: { invalidType: "number", validTypes: ["string"] } }] }] });
  });
  it("answers a link by _refResourceCollection and _refResourceId alone with an empty 500", async () => {
    await three();
    const { status, body } = await emu.request({ method: "PATCH", path: "managed/a/a1", body: [{ operation: "replace", field: "/o1", value: { _refResourceCollection: "managed/b", _refResourceId: "b1" } }] });
    expect([status, body]).toEqual([500, null]);
  });
  it("PATCH adds, replaces and removes links, and leaves _rev alone when only links change", async () => {
    await three();
    expect(await patch("a/a1", ["add", "/manyD/-", ref("b/b1")])).toMatchObject({ status: 200, body: { _rev: "0", manyD: [{ _ref: "managed/b/b1" }] } });
    await patch("a/a1", ["add", "/many/-", ref("b/b1")]);
    await patch("a/a1", ["add", "many/-", ref("b/b2")]);
    expect(await far("a/a1", "many")).toEqual(["b/b1", "b/b2"]);
    expect(message(await patch("a/a1", ["add", "/many/-", ref("b/b1")]))[0]).toBe(412);
    await patch("a/a1", ["remove", "/many", ref("b/b1")]);
    expect(await far("a/a1", "many")).toEqual(["b/b1", "b/b2"]);
    const { many: held } = await get("a/a1", "many") as { many: Document[] };
    await patch("a/a1", ["remove", "/many", held[0]!]);
    expect(await far("a/a1", "many")).toEqual(["b/b2"]);
    await patch("a/a1", ["add", "/many", [ref("b/b3"), ref("b/b2", "kept")]]);
    const { many: now } = await get("a/a1", "many") as { many: { _ref: string; _refProperties: Document }[] };
    expect(now.map((one) => one._ref)).toEqual(["managed/b/b2", "managed/b/b3"]);
    expect(now[0]!._refProperties).toMatchObject({ note: "kept", _id: (held[1]!._refProperties as Document)._id });
    await patch("a/a1", ["replace", "/o1", ref("b/b1")]);
    await patch("a/a1", ["remove", "/o1"]);
    expect(await get("a/a1", "o1")).toMatchObject({ o1: null });
  });
  it("a PATCH answers with the relationships it names or, naming none, with those returned by default", async () => {
    await three();
    expect(Object.keys((await patch("a/a1", ["replace", "/o1", ref("b/b1")])).body)).toEqual(expect.not.arrayContaining(["o1", "o1d", "manyD"]));
    const plain = (await patch("a/a1", ["replace", "/txt", "x"])).body;
    expect(plain).toMatchObject({ manyD: [] });
    expect(plain).not.toHaveProperty("o1d");
    expect((await patch("a/a1", ["replace", "/txt", "x"])).body).toMatchObject({ manyD: [], o1d: null });
  });
  it("a PUT keeps the links it leaves out, clears with null and [], and runs nothing for what is already there", async () => {
    await three();
    await patch("a/a1", ["add", "/o1", ref("b/b1")], ["add", "/many/-", ref("b/b2")]);
    await call("PUT", "a/a1", { name: "a1", txt: "p" });
    expect([await far("a/a1", "o1"), await far("a/a1", "many")]).toEqual([["b/b1"], ["b/b2"]]);
    const before = (await get("a/a1", "*,o1,many"));
    expect((await call("PUT", "a/a1", before, {}, { "If-Match": "*" })).body._rev).toBe(before._rev);
    await call("PUT", "a/a1", { name: "a1", o1: null, many: [] });
    expect([await far("a/a1", "o1"), await far("a/a1", "many"), await far("b/b1", "aMany")]).toEqual([[], [], []]);
  });
  it("refuses to take a record from the has-one that holds it, and moves it from its own side", async () => {
    await three();
    await make("a/a2", { o1: ref("b/b3"), oo: ref("b/b1") });
    expect(message(await patch("b/b1", ["add", "/aMany/-", ref("a/a2")]))).toEqual([400,
      "Field 'o1' of managed object 'a2' is not null, and thus not available for assignment since there is an existing relationship to 'managed/b/b3'"]);
    expect(message(await patch("a/a1", ["replace", "/oo", ref("b/b1")]))).toEqual([400,
      "Field 'ooRev' of managed object 'b1' is not null, and thus not available for assignment since there is an existing relationship to 'managed/a/a2'"]);
    await patch("a/a2", ["replace", "/o1", ref("b/b2")]);
    expect([await far("b/b3", "aMany"), await far("b/b2", "aMany")]).toEqual([[], ["a/a2"]]);
  });
  it("accepts a link to a missing record where validate is false, and reads none", async () => {
    await make("a/a1", { nv: ref("b/none") });
    expect(await get("a/a1", "nv")).toMatchObject({ nv: null });
  });
  it("deleting a record removes its links, and a fork's links are its own", async () => {
    await three();
    await patch("a/a1", ["add", "/many", [ref("b/b1"), ref("b/b2")]]);
    const parent = emu;
    emu = parent.fork();
    expect((await call("DELETE", "b/b1")).status).toBe(200);
    expect(await far("a/a1", "many")).toEqual(["b/b2"]);
    emu = parent;
    expect(await far("a/a1", "many")).toEqual(["b/b1", "b/b2"]);
  });
  it("faults on a link to a collection the configuration does not declare", async () => {
    expectEmulationFailure(/^idm-relationship\/write: .*internal\/notification.*$/);
    emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("u", { notes: { type: "array", items: { type: "relationship", resourceCollection: [{ path: "internal/notification" }] } } })] } }), runner);
    expect((await make("u/u1", { notes: [{ _ref: "internal/notification/n1" }] })).status).toBe(501);
  });
});

describe("reading through links", () => {
  beforeEach(async () => {
    await three();
    await make("c/c1");
    await patch("b/b1", ["add", "/cs/-", ref("c/c1")]);
    await patch("a/a1", ["add", "/o1", ref("b/b1", "n")], ["add", "/many", [ref("b/b1"), ref("b/b2")]]);
  });
  it.each<[string, string, Document]>([
    ["o1/name", "o1", { name: "b1", _id: "b1", _rev: "0", _ref: "managed/b/b1" }],
    ["o1/*", "o1", { name: "b1", _id: "b1", _rev: "0" }],
  ])("%s adds the linked record's fields", async (fields, name, expected) => {
    expect((await get("a/a1", fields))[name]).toMatchObject(expected);
  });
  it("gives a has-many's named field as _id and _rev alone, and its /* as the default fields", async () => {
    const named = (await get("a/a1", "many/name")).many as Document[];
    expect(named.map((one) => [one._id, one._rev, "name" in one])).toEqual([["b1", "0", false], ["b2", "0", false]]);
    const whole = (await get("a/a1", "many/*")).many as Document[];
    expect(whole.map((one) => one.name)).toEqual(["b1", "b2"]);
    expect(whole[0]).not.toHaveProperty("cs");
    expect(((await get("a/a1", "*,many/*")) as { many: Document[]; name: string })).toMatchObject({ name: "a1", many: [{ name: "b1" }, { name: "b2" }] });
  });
  it("reads the same from a script, a query and *_ref", async () => {
    expect(await script(`openidm.read("managed/a/a1", null, ["*", "many/*"]).many.map(function (one) { return one.name; }).join()`)).toBe("b1,b2");
    expect(await script(`openidm.query("managed/a", { _queryFilter: 'name eq "a1"' }, ["many/*"]).result[0].many[1].name`)).toBe("b2");
    expect(await get("a/a1", "*_ref")).toMatchObject({ o1: { _ref: "managed/b/b1" }, o1d: null, oo: null, many: [{}, {}] });
  });
  it("matches nothing on a filter by a relationship, and answers one by a computed property", async () => {
    for (const filter of ['/o1/_ref eq "managed/b/b1"', '/many/_refResourceId eq "b1"', "/o1 pr"]) {
      expect((await call("GET", "a", undefined, { _queryFilter: filter })).body.resultCount).toBe(0);
    }
    expect((await make("alpha_user/00000000-0000-0000-0000-000000000001", { roles: [ref("b/b1"), ref("b/b2")] })).status).toBe(201);
    for (const [id, count] of [["b2", 1], ["b3", 0]] as const) {
      expect((await call("GET", "alpha_user", undefined, { _queryFilter: `/effectiveRoles/_refResourceId eq "${id}"` })).body.resultCount).toBe(count);
    }
  });
});

describe("computed properties", () => {
  it("follow each path, once per record reached, in the shape the configuration picks", async () => {
    await three();
    await call("PUT", "b/b1", { name: "b1", txts: ["y", "x"] });
    await make("c/c1");
    await make("c/c2");
    await patch("b/b1", ["add", "/cs", [ref("c/c1"), ref("c/c2")]]);
    const { body } = await patch("a/a1", ["add", "/many", [ref("b/b1"), ref("b/b2")]], ["add", "/dc/-", ref("c/c2")]);
    expect(body).toMatchObject({ vRefs: [{ _ref: "managed/b/b1" }, { _ref: "managed/b/b2" }], vNames: [{ name: "b1" }, { name: "b2" }], vIds: ["b1", "y", "x", "b2"], vOne: [] });
    expect((body.vRefs as Document[])[0]).toEqual({ _refResourceCollection: "managed/b", _refResourceId: "b1", _ref: "managed/b/b1" });
    expect((body.vNest as Document[]).map((one) => one.name)).toEqual(["c1", "c2"]);
  });
  it("are stored: a linked record's own change shows only once the record is written again", async () => {
    await three();
    await patch("a/a1", ["add", "/many/-", ref("b/b1")]);
    await patch("b/b1", ["replace", "/name", "new"]);
    expect((await get("a/a1", "vNames")).vNames).toMatchObject([{ name: "b1" }]);
    expect((await patch("a/a1", ["replace", "/txt", "t"])).body.vNames).toMatchObject([{ name: "new" }]);
  });
});

describe("notified records", () => {
  const hist = async (path: string) => (await get(path, "hist")).hist;
  it("the far record runs an update where the writing side has notify, and nobody does for an ordinary change", async () => {
    await make("d/d1");
    for (const path of ["e/e1", "e/e2", "e/e3"]) await make(path);
    await patch("e/e1", ["add", "/r1/-", ref("d/d1")]);
    expect(await get("d/d1", "hist,v1")).toMatchObject({ hist: "CU", v1: [{ name: "e1" }] });
    await patch("e/e2", ["add", "/r2/-", ref("d/d1")]);
    await patch("e/e3", ["add", "/r3/-", ref("d/d1")]);
    await patch("e/e1", ["replace", "/name", "e1x"]);
    expect(await hist("d/d1")).toBe("CUU");
    await patch("d/d1", ["add", "/m3/-", ref("e/e1")]);
    expect(await hist("e/e1")).toBe("CUUU");
    await call("DELETE", "e/e1");
    expect(await get("d/d1", "hist,v1")).toMatchObject({ hist: "CUUUU", v1: [] });
  });
  it("a link's own route updates its owner only with notifySelf", async () => {
    await make("d/d1");
    await make("e/e1");
    await call("POST", "d/d1/m1", ref("e/e1"));
    expect(await get("d/d1", "hist,v1")).toMatchObject({ hist: "CU", v1: [{ name: "e1" }] });
    await call("POST", "d/d1/m2", ref("e/e1"));
    expect([await hist("d/d1"), await hist("e/e1")]).toEqual(["CU", "C"]);
  });
  it("notifyRelationships carries a change down a tree", async () => {
    for (const path of ["f/p", "f/q", "f/r", "f/s"]) await make(path);
    const tree = async () => Promise.all(["p", "q", "r", "s"].map(async (id) => { const one = await get(`f/${id}`, "hist,anc"); return `${String(one.hist)} ${(one.anc as string[] | undefined ?? []).join("")}`; }));
    await patch("f/r", ["replace", "/parent", ref("f/q")]);
    await patch("f/s", ["replace", "/parent", ref("f/r")]);
    expect(await tree()).toEqual(["C ", "CU ", "CUU q", "CU rq"]);
    await patch("f/q", ["replace", "/parent", ref("f/p")]);
    expect(await tree()).toEqual(["CU ", "CUU p", "CUUU qp", "CUU rqp"]);
    await patch("f/p", ["replace", "/kids", []]);
    expect(await tree()).toEqual(["CUU ", "CUUU ", "CUUUU q", "CUUU rq"]);
    await patch("f/p", ["add", "/kids/-", ref("f/q")]);
    await call("DELETE", "f/p");
    expect((await tree()).slice(1)).toEqual(["CUUUUU ", "CUUUUUU q", "CUUUUU rq"]);
  });
  it("a notified record whose hook throws keeps its old values, and the writer succeeds", async () => {
    await make("d/d1");
    await make("e/e1", { r1: [ref("d/d1")] });
    await patch("d/d1", ["replace", "/txt", "boom"]);
    expect((await patch("e/e1", ["replace", "/r1", []])).status).toBe(200);
    expect(await get("d/d1", "v1,m1")).toMatchObject({ v1: [{ name: "e1" }], m1: [] });
  });
});

describe("what hooks see", () => {
  const seen = async (event: string): Promise<{ object: Document | null; old: Document | null }> => {
    const { body } = await call("GET", "seen", undefined, { _queryFilter: `event eq "${event}"` });
    return (body.result as { object: Document | null; old: Document | null }[]).at(-1)!;
  };
  const clear = async () => { for (const one of (await call("GET", "seen", undefined, { _queryFilter: "true" })).body.result as Document[]) await call("DELETE", `seen/${String(one._id)}`); };
  beforeEach(async () => {
    await make("c/c1");
    await make("c/c2");
    await make("g/g1", { od: ref("c/c1"), r: [ref("c/c1")] });
  });
  it("a create: its links as sent, then as stored", async () => {
    expect((await seen("onCreate")).object).toMatchObject({ od: ref("c/c1") });
    const { object } = await seen("postCreate");
    expect(Object.keys(object!.od as Document)).toEqual(["_id", "_rev", "_ref", "_refResourceCollection", "_refResourceId", "_refProperties"]);
    expect(object).not.toHaveProperty("o");
    expect((await seen("onSync")).old).toBeNull();
  });
  it("a PATCH: the default ones when it names none, else those it names", async () => {
    await patch("g/g1", ["replace", "/txt", "1"]);
    const plain = await seen("onUpdate");
    expect([plain.object, plain.old]).toMatchObject([{ od: { _ref: "managed/c/c1" } }, { od: { _ref: "managed/c/c1" } }]);
    await clear();
    await patch("g/g1", ["replace", "/o", ref("c/c1")]);
    const { object, old } = await seen("onUpdate");
    expect([object!.o, old!.o, "od" in object!, "od" in old!]).toEqual([ref("c/c1"), null, false, false]);
  });
  it("a PUT: only its content, and nothing at all for what is already there", async () => {
    await clear();
    expect((await call("PUT", "g/g1", { name: "g1" }, {}, { "If-Match": "*" })).body).toMatchObject({ _rev: "0", od: { _ref: "managed/c/c1" } });
    expect((await call("GET", "seen", undefined, { _queryFilter: "true" })).body.resultCount).toBe(0);
    await call("PUT", "g/g1", { name: "g1", o: ref("c/c2") }, {}, { "If-Match": "*" });
    const { object, old } = await seen("onUpdate");
    expect([Object.keys(object!).sort(), old!.o]).toEqual([["name", "o"], null]);
    expect((await call("GET", "seen", undefined, { _queryFilter: 'event eq "onRead"' })).body.resultCount).toBe(0);
  });
  it("a delete: every relationship", async () => {
    await call("DELETE", "g/g1");
    expect(await seen("onDelete")).toMatchObject({ object: { o: null, od: { _ref: "managed/c/c1" }, r: [{ _ref: "managed/c/c1" }] } });
    expect(await seen("postDelete")).toMatchObject({ object: null, old: { o: null, r: [{ _ref: "managed/c/c1" }] } });
  });
});

describe("a relationship's own routes", () => {
  beforeEach(three);
  const NO_SUCH = (id: string) => `No Such Entry: The search base entry 'uid=${id},ou=relationships,dc=openidm,dc=example,dc=com' does not exist`;
  it("create, read, patch and delete one link", async () => {
    const made = await call("POST", "a/a1/many", ref("b/b1", "s"), { _action: "create" });
    expect([made.status, Object.keys(made.body)]).toEqual([201, ["_id", "_rev", "_ref", "_refResourceCollection", "_refResourceId", "_refProperties"]]);
    const at = `a/a1/many/${String(made.body._id)}`;
    expect((await call("GET", at)).body).toEqual(made.body);
    expect(await call("PATCH", at, [{ operation: "replace", field: "/_refProperties/note", value: "s2" }])).toMatchObject({ status: 200, body: { _refProperties: { note: "s2" } } });
    expect(await call("PATCH", at, [{ operation: "replace", field: "/_ref", value: "managed/b/b2" }])).toMatchObject({ status: 200, body: { _id: made.body._id, _ref: "managed/b/b2" } });
    expect([await far("b/b1", "aMany2"), await far("b/b2", "aMany2")]).toEqual([[], ["a/a1"]]);
    expect((await call("DELETE", at)).status).toBe(200);
    expect(message(await call("DELETE", at))).toEqual([404, NO_SUCH(String(made.body._id))]);
  });
  it("a has-one is one resource", async () => {
    expect(message(await call("GET", "a/a1/o1"))).toEqual([404, "Not Found"]);
    expect((await call("POST", "a/a1/o1", { _refResourceCollection: "managed/b", _refResourceId: "b1" })).status).toBe(201);
    expect((await call("GET", "a/a1/o1", undefined, { _fields: "*" })).body).toMatchObject({ name: "b1", _refResourceRev: "0", _ref: "managed/b/b1" });
    expect(message(await call("PUT", "a/a1/o1", ref("b/b2")))).toEqual([400, "The resource instance does not support create"]);
    expect((await call("GET", "a/a1/o1", undefined, { _queryFilter: "true" })).status).toBe(501);
    expect((await call("DELETE", "a/a1/o1")).status).toBe(200);
    expect(await get("a/a1", "o1")).toMatchObject({ o1: null });
  });
  it("a has-many is queried, a page at a time", async () => {
    for (const id of ["b1", "b2", "b3"]) await call("POST", "a/a1/many", ref(`b/${id}`));
    const all = await call("GET", "a/a1/many", undefined, { _queryFilter: "true", _fields: "name" });
    expect(all.body).toMatchObject({ resultCount: 3, totalPagedResultsPolicy: "NONE", totalPagedResults: -1, remainingPagedResults: -1 });
    expect(Object.keys((all.body.result as Document[])[0]!)).toEqual(["_id", "_rev", "_refResourceCollection", "_refResourceId", "_refResourceRev", "name", "_ref", "_refProperties"]);
    expect((await call("GET", "a/a1/many", undefined, { _queryFilter: '/_refResourceId eq "b2"' })).body).toMatchObject({ resultCount: 1, result: [{ _refResourceId: "b2" }] });
    const first = await call("GET", "a/a1/many", undefined, { _queryFilter: "true", _pageSize: 2, _totalPagedResultsPolicy: "EXACT" });
    expect(first.body).toMatchObject({ resultCount: 2, totalPagedResultsPolicy: "ESTIMATE", totalPagedResults: 3 });
    expect((await call("GET", "a/a1/many", undefined, { _queryFilter: "true", _pageSize: 2, _pagedResultsCookie: first.body.pagedResultsCookie! })).body).toMatchObject({ resultCount: 1, pagedResultsCookie: null });
  });
  it.each<[RestRequest["method"], string, JsonValue | undefined, number, string]>([
    ["GET", "many", undefined, 400, "The resource collection cannot be read"],
    ["PATCH", "many", [], 400, "The resource collection cannot be patched"],
    ["DELETE", "many", undefined, 400, "The resource collection cannot be deleted"],
    ["GET", "many/none", undefined, 404, NO_SUCH("none")],
    ["GET", "name", undefined, 404, "Resource 'managed/a/a1/name' not found"],
    ["GET", "nope", undefined, 404, "Resource 'managed/a/a1/nope' not found"],
    ["POST", "many", { x: 1 }, 400, `The referenced relationship '{ "x": 1 }', is invalid. A relationship reference must have the keys _refResourceId and _refResourceCollection defined. Alternatively you can reference a relationship by defining just the _ref key.`],
    ["POST", "many", { _ref: "managed/b/none" }, 400, "The referenced object 'managed/b/none', does not exist"],
  ])("%s %s is refused as AIC refuses it", async (method, path, body, status, text) => {
    expect(message(await call(method, `a/a1/${path}`, body))).toEqual([status, text]);
  });
  it("a second link to one record is refused only with notifySelf", async () => {
    await call("POST", "a/a1/many", ref("b/b1"));
    expect((await call("POST", "a/a1/many", ref("b/b1"))).status).toBe(201);
    await make("d/d1");
    await make("e/e1");
    await call("POST", "d/d1/m1", ref("e/e1"));
    expect(message(await call("POST", "d/d1/m1", ref("e/e1")))).toEqual([412, "Managed object 'managed/d/d1' has already been assigned relationship 'managed/e/e1'."]);
    expect(message(await call("PUT", "d/d1/m1/mine", ref("e/e1")))).toEqual([404, NO_SUCH("mine")]);
    const put = await call("PUT", "a/a1/many/mine", ref("b/b2"));
    expect([put.status, put.body._id === "mine"]).toEqual([201, false]);
  });
  it("answers a script: absences are null, and refusals throw", async () => {
    expect(await script(`
      var made = openidm.create("managed/a/a1/many", null, { _ref: "managed/b/b1" });
      var at = "managed/a/a1/many/" + made._id, out = [openidm.read(at)._ref, openidm.query("managed/a/a1/many", { _queryFilter: "true" }).resultCount];
      openidm.patch(at, null, [{ operation: "add", field: "/_refProperties/note", value: "n" }]);
      out.push(openidm.read(at)._refProperties.note, openidm["delete"](at, null)._ref, openidm.read(at), openidm.read("managed/a/a1/o1"), openidm.read("managed/a/a1/name"));
      try { openidm.read("managed/a/a1/many"); } catch (e) { out.push(e.javaException.getCode()); }
      try { openidm.patch("managed/a/a1", null, [{ operation: "add", field: "/many", value: [{ _ref: "managed/b/b1" }, { _ref: "managed/b/b1" }] }]); } catch (e) { out.push(String(e.message), e.javaException.getDetail() === null); }
      out`)).toEqual(["managed/b/b1", 1, "n", "managed/b/b1", null, null, null, 400,
      "org.forgerock.openidm.relationship.DuplicateRelationshipException: Duplicate relationship specified in relationship collection.", false]);
  });
});
