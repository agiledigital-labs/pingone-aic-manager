/**
 * What `_fields` returns of a linked record's own relationships and virtual properties, as the tenant answered
 * on 2027-01-01 (docs/api/10-managed-objects.md, "Fields of a linked record"). The types are the measured ones:
 * `b`'s links differ by kind and by returnByDefault.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator, type Document, type ManagedType, type RestRequest } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { js } from "./fixtures.ts";

const S = { type: "string" };
const one = (to: string, reverse?: string, byDefault = false): Document => ({ type: "relationship", validate: true, returnByDefault: byDefault,
  resourceCollection: [{ path: `managed/${to}`, label: to, query: { fields: ["name"], queryFilter: "true" } }],
  reverseRelationship: reverse !== undefined, ...(reverse === undefined ? {} : { reversePropertyName: reverse }),
  properties: { _ref: S, _refProperties: { type: "object", properties: { _id: S, note: S } } } });
const many = (to: string, reverse?: string, byDefault = false): Document => ({ type: "array", returnByDefault: byDefault, items: one(to, reverse) });
const virt = (path: string, byDefault: boolean): Document => ({ type: "array", isVirtual: true, returnByDefault: byDefault, items: { type: "object" },
  queryConfig: { referencedRelationshipFields: [path], referencedObjectFields: ["name"] } });
const type = (name: string, properties: Document): ManagedType => ({ name, schema: { properties: { name: S, ...properties }, required: ["name"] } }) as unknown as ManagedType;
const scripted: Document = { ...S, isVirtual: true, returnByDefault: false, onRetrieve: js("'calc-' + object.name;") as unknown as JsonValue };
const b: Document = { txts: { type: "array", items: S }, priv: { ...S, scope: "private" }, ob: { type: "object", properties: { k: S, j: S } },
  aMany: many("a", "o1"), bo: one("c", "cb"), bod: one("c", undefined, true), cs: many("c"), csD: many("c", undefined, true),
  vF: virt("cs", false), vT: virt("cs", true), vsF: scripted };
const types = [
  type("a", { o1: one("b", "aMany"), many: many("b"), o1d: one("b", undefined, true), oe: one("b") }),
  type("b", b), type("c", { cb: many("b", "bo") }),
  type("s", { o: one("t") }), type("t", { vsT: { ...scripted, returnByDefault: true }, us: many("c"), w: one("c") }),
  type("alpha_user", { manager: one("alpha_user", "reports"), reports: many("alpha_user", "manager"), effectiveRoles: virt("reports", true), telephoneNumber: S }),
];

let runner: RhinoRunner, emu: IdmEmulator;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });

async function call(method: RestRequest["method"], path: string, body?: JsonValue, query: Document = {}) {
  const { status, body: answer } = await emu.request({ method, path: `managed/${path}`, query, headers: {}, ...(body === undefined ? {} : { body }) });
  return { status, body: answer as Document };
}
const make = async (path: string, body: Document = {}) => {
  const made = await call("PUT", path, { name: path.split("/")[1]!.toUpperCase(), ...body });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
};
const ref = (path: string): Document => ({ _ref: `managed/${path}` });
const get = async (path: string, _fields: string): Promise<Document> => (await call("GET", path, undefined, { _fields })).body;
const script = async (path: string, selectors: string[]): Promise<Document> => {
  const result = await runner.eval({ engine: "idm", source: `openidm.read(${JSON.stringify(path)}, null, ${JSON.stringify(selectors)});` }, { onCall: (one) => emu.onCall(one, false) });
  expect(result.outcome, JSON.stringify(result)).toBe("ok");
  return result.value as Document;
};
/** What a selector added to a link, beside the keys every answer has. */
const added = (value: unknown): Document => Object.fromEntries(Object.entries(value as Document)
  .filter(([key]) => !["_ref", "_refResourceCollection", "_refResourceId", "_refProperties", "_refResourceRev", "_rev", "_id"].includes(key)));
const plain = (path: string): Document => ({ _ref: `managed/${path}`, _refResourceCollection: `managed/${path.split("/")[0]}`, _refResourceId: path.split("/")[1]!, _refProperties: expect.any(Object) as JsonValue });
const entry = (id: string): Document => ({ name: id.toUpperCase(), _rev: expect.any(String) as JsonValue, _id: id, _refResourceCollection: "managed/c", _refResourceId: id, _ref: `managed/c/${id}` });

const C12 = [entry("c1"), entry("c2")], OB = { k: "v", j: "w" };

beforeEach(async () => {
  emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: types }, repo: { resourceMapping: { genericMapping: { "managed/*": {} } } } }), runner);
  await make("c/c1");
  await make("c/c2");
  await make("b/b1", { priv: "p", txts: ["x"], ob: OB, bo: ref("c/c1"), cs: [ref("c/c1"), ref("c/c2")], csD: [ref("c/c2")] });
  await make("b/b2");
  await make("a/a1", { o1: ref("b/b1"), many: [ref("b/b1"), ref("b/b2")] });
  await make("a/a2", { o1: ref("b/b2") });
});

describe("through the parent's has-one", () => {
  it.each<[string, Document]>([
    ["o1/bo", {}], ["o1/cs", {}], ["o1/aMany", {}], ["o1/vsF", {}], ["o1/nosuch", {}], ["o1/priv", {}], ["o1/_id", {}], ["o1/_refProperties/note", {}],
    ["o1/bo/name", {}], ["o1/bo/*", {}], ["o1/cs/name", {}], ["o1/txts/0", {}],
    ["o1/csD", { csD: [plain("c/c2")] }], ["o1/csD/name", { csD: [plain("c/c2")] }], ["o1/bod", { bod: null }],
    ["o1/vF", { vF: C12 }], ["o1/vT", { vT: C12 }], ["o1/vT/name", { vT: C12 }],
    ["o1/ob", { ob: OB }], ["o1/ob/k", { ob: OB }], ["o1/ob/zz", { ob: OB }],
    ["o1/name,o1/bo,o1/cs", { name: "B1" }], ["*_ref/bo", {}], ["*,o1/bo", {}],
    ["o1/*", { name: "B1", txts: ["x"], ob: OB, vF: C12, vT: C12, csD: [plain("c/c2")], bod: null }],
    ["o1/*_ref", { name: "B1", txts: ["x"], ob: OB, vF: C12, vT: C12, csD: [plain("c/c2")], bod: null }],
    ["*_ref/*", { name: "B1", txts: ["x"], ob: OB, vT: C12, csD: [plain("c/c2")], bod: null }],
    ["*_ref/*,o1/*", { name: "B1", txts: ["x"], ob: OB, vF: C12, vT: C12, csD: [plain("c/c2")], bod: null }],
  ])("%s", async (fields, want) => {
    const o1 = (await get("a/a1", fields)).o1 as Document;
    expect(o1).toMatchObject({ _ref: "managed/b/b1", _id: "b1", _rev: expect.any(String) });
    expect(added(o1)).toEqual(want);
    // A script's default read of the linked record also holds its private property.
    const everything = /(^|,)(o1\/\*|o1\/\*_ref|\*_ref\/\*)(,|$)/.test(fields);
    expect(added((await script("managed/a/a1", fields.split(","))).o1)).toEqual(everything || fields === "o1/priv" ? { ...want, priv: "p" } : want);
  });
  it("gives the plain reference for a path that names nothing below it", async () => {
    expect((await get("a/a1", "o1/")).o1).toEqual(plain("b/b1"));
  });
  it("shows what the linked record has none of as null or []", async () => {
    expect(added((await get("a/a2", "o1/*,o1/bo,o1/cs")).o1)).toEqual({ name: "B2", vF: [], vT: [], csD: [], bod: null });
    expect((await get("a/a1", "oe/bo")).oe).toBeNull();
  });
});

it("a has-many's named field adds only _rev and _id, whatever it names, and /* the default read", async () => {
  for (const name of ["bo", "bod", "cs", "vF", "bo/name", "cs/*", "*_ref"]) {
    for (const item of (await get("a/a1", `many/${name}`)).many as Document[]) {
      expect(added(item), name).toEqual({});
      expect(item._id).toBe(item._refResourceId);
    }
  }
  expect(added(((await get("a/a1", "many/*,many/bo")).many as Document[])[0])).toEqual({ name: "B1", txts: ["x"], ob: OB, vF: C12, vT: C12, csD: [plain("c/c2")], bod: null });
  // Another relationship's /* gives this one's records whole as well, when it is named with a path.
  const whole = { name: "B1", txts: ["x"], ob: OB, vF: C12, vT: C12, csD: [plain("c/c2")], bod: null }, { vF: _late, ...swept } = whole;
  for (const [fields, want] of [["o1/*,many/bo", whole], ["o1/*,*_ref/*", whole], ["many/bo,*_ref/*", swept], ["many,*_ref/*", swept], ["many/bo,o1/*_ref", {}]] as const)
    expect(added(((await get("a/a1", fields)).many as Document[])[0]), fields).toEqual(want);
  for (const fields of ["many,o1/*", "*_ref,o1/*"]) expect((await get("a/a1", fields)).many, fields).toEqual([plain("b/b1"), plain("b/b2")]);
  expect(added((await get("a/a1", "many/*,o1/name")).o1)).toEqual({ name: "B1" });
});

describe("a linked record that holds a returnByDefault has-one", () => {
  beforeEach(async () => { await call("PATCH", "b/b1", [{ operation: "add", field: "/bod", value: ref("c/c1") }]); });
  const head = ["managed/b/b1", "managed/b", "b1", expect.any(Object) as unknown], tail = [expect.any(String) as unknown, "b1"];
  const body = [{ operation: "replace", field: "/name", value: "new" }];

  it.each<[string, unknown[]]>([
    ["o1/bod", [...head, ...tail, plain("c/c1")]],
    ["o1/bod/name", [...head, ...tail, plain("c/c1")]],
    ["o1/name,o1/bod", [...head, "B1", ...tail, plain("c/c1")]],
    ["o1/bod,o1/csD", [...head, ...tail, [plain("c/c2")], plain("c/c1")]],
    ["*,o1/bod", [...head, ...tail, plain("c/c1")]],
    ["o1/*", [...head, "B1", ["x"], OB, C12, C12, ...tail, [plain("c/c2")], plain("c/c1")]],
  ])("%s on one record over REST is an array of values", async (fields, want) => {
    expect((await get("a/a1", fields)).o1).toEqual(want);
  });
  it("so are a PATCH's, a PUT's and a create's answers", async () => {
    const want = [...head, ...tail, plain("c/c1")], query = { _fields: "o1/bod" };
    expect((await call("PATCH", "a/a1", body, query)).body.o1).toEqual(want);
    expect((await call("PUT", "a/a1", { name: "put", o1: ref("b/b1") }, query)).body.o1).toEqual(want);
    expect((await call("POST", "a", { name: "made", o1: ref("b/b1") }, { ...query, _action: "create" })).body.o1).toEqual(want);
  });
  it("an AM script's read of it was not measured", async () => {
    const source = `openidm.read("managed/a/a1", null, ["o1/bod"]);`;
    expectEmulationFailure(/^idm-relationship\/read: an AM script's read whose fields reach bod, .*has-one$/);
    await runner.eval({ engine: "idm", source }, { onCall: (one) => emu.onCall(one, true) });
  });
  it("a query, a script, a has-many and a link's own route keep the names", async () => {
    const want = { bod: plain("c/c1") };
    expect(added(((await call("GET", "a", undefined, { _queryFilter: 'name eq "A1"', _fields: "o1/bod" })).body.result as Document[])[0]!.o1)).toEqual(want);
    expect(added((await script("managed/a/a1", ["o1/bod"])).o1)).toEqual(want);
    expect(added(((await get("a/a1", "many/*")).many as Document[])[0])).toMatchObject(want);
    expect(added(await get("a/a1/o1", "bod"))).toEqual(want);
  });
});

describe("on a link's own route", () => {
  it.each<[string, Document]>([
    ["bo", { bo: plain("c/c1") }], ["bo/name", { bo: plain("c/c1") }], ["cs/*", { cs: [plain("c/c1"), plain("c/c2")] }], ["bod", { bod: null }],
    ["name,bo", { name: "B1", bo: plain("c/c1") }], ["vF", { vF: C12 }], ["vF/0", { vF: C12 }], ["vsF", {}], ["priv", {}], ["nosuch", {}], ["txts/0", {}],
    ["ob", { ob: OB }], ["ob/k", { ob: { k: "v" } }],
    ["*", { name: "B1", txts: ["x"], ob: OB, vT: C12, csD: [plain("c/c2")], bod: null }],
    ["*,bo,vF", { name: "B1", txts: ["x"], ob: OB, vF: C12, vT: C12, csD: [plain("c/c2")], bod: null, bo: plain("c/c1") }],
    ["*_ref", { aMany: [plain("a/a1")], csD: [plain("c/c2")], bod: null, bo: plain("c/c1"), cs: [plain("c/c1"), plain("c/c2")] }],
  ])("%s", async (fields, want) => {
    const own = await get("a/a1/o1", fields);
    expect(own).toMatchObject({ _ref: "managed/b/b1", _refResourceRev: expect.any(String), _refProperties: expect.any(Object) });
    expect(added(own)).toEqual(want);
    const rows = (await call("GET", "a/a1/many", undefined, { _queryFilter: "true", _fields: fields })).body.result as Document[];
    expect(added(rows[0])).toEqual(want.aMany ? { ...want, aMany: [plain("a/a1")] } : want);
  });
  it("a member of an object keeps the object's own _id and _rev, here only", async () => {
    const ob = { _id: "inner", _rev: "7", k: "v", j: "w" };
    await call("PATCH", "b/b1", [{ operation: "replace", field: "/ob", value: ob }]);
    expect(added(await get("a/a1/o1", "ob/k"))).toEqual({ ob: { _id: "inner", _rev: "7", k: "v" } });
    expect(added((await get("a/a1", "o1/ob/k")).o1)).toEqual({ ob });
  });
  it("_ref or _id alone returns no other reference key", async () => {
    const own = await get("a/a1/o1", "bo");
    expect(await get("a/a1/o1", "_id")).toEqual({ _id: own._id, _rev: own._rev });
    expect(await get("a/a1/o1", "_ref")).toEqual({ _id: own._id, _rev: own._rev, _ref: "managed/b/b1" });
  });
});

describe("an explicitly mapped alpha_user", () => {
  const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
  beforeEach(async () => {
    emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: types }, repo: { resourceMapping: { genericMapping: { "managed/*": {} },
      explicitMapping: { "managed/alpha_user": { dnTemplate: "ou=user,o=alpha", properties: {
        manager: { type: "reference", ldapAttribute: "manager", resourcePath: "managed/alpha_user", primaryKey: "uid" },
        reports: { type: "reverseReference", propertyName: "manager", resourcePath: "managed/alpha_user" } } } } } } }), runner);
    for (const n of [1, 2, 3]) await make(`alpha_user/${id(n)}`, { name: `U${n}`, ...(n === 1 ? {} : { manager: ref(`alpha_user/${id(n - 1)}`) }) });
  });
  it.each<[string, Document]>([
    ["manager/manager", {}], ["manager/reports", {}], ["manager/manager/name", {}], ["manager/name", { name: "U2" }], ["manager/telephoneNumber", { telephoneNumber: null }],
  ])("%s", async (fields, want) => {
    const { manager } = await get(`alpha_user/${id(3)}`, fields) as { manager: Document };
    expect(manager).toMatchObject({ _id: id(2), _refResourceRev: expect.any(String) });
    expect(added(manager)).toEqual(want);
  });
  it("reads a computed property that holds nothing as null through a link, on either route", async () => {
    await make(`alpha_user/${id(4)}`);
    await make(`alpha_user/${id(5)}`, { manager: ref(`alpha_user/${id(4)}`) });
    expect(added((await get(`alpha_user/${id(5)}`, "manager/effectiveRoles")).manager)).toEqual({ effectiveRoles: null });
    expect(added(await get(`alpha_user/${id(5)}/manager`, "effectiveRoles"))).toEqual({ effectiveRoles: null });
    expect(added(await get(`alpha_user/${id(5)}/manager`, "reports"))).toEqual({ reports: [plain(`alpha_user/${id(5)}`)] });
  });
});

it("a scripted property its default read returns is a named fault", async () => {
  await make("t/t1");
  await make("s/s1", { o: ref("t/t1") });
  expect(added((await get("s/s1", "o/name")).o)).toEqual({ name: "T1" });
  expectEmulationFailure(/^idm-relationship\/read: _fields returning the scripted property vsT of a linked record$/);
  expect((await call("GET", "s/s1", undefined, { _fields: "o/*" })).status).toBe(501);
});
