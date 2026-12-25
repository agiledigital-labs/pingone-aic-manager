/**
 * What the keys of an exported managed schema do, as measured on AIC on 2026-12-24
 * (docs/api/10-managed-objects.md, "What each schema key does"; scripts/experiment-managed-exported-schema.sh).
 * Each expected value below is the tenant's answer to the same request. The types are invented.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator, type Document, type ManagedType } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { send } from "./fixtures.ts";

const S = { type: "string" };
const rel = (more: Document = {}): Document => ({
  type: "relationship", title: "Rel", reverseRelationship: false, validate: true,
  properties: { _ref: S, _refProperties: { type: "object", properties: { _id: { ...S, required: false } } } },
  resourceCollection: [{ path: "managed/target", label: "Target", query: { queryFilter: "true", fields: ["label"], sortKeys: [] } }], ...more,
});
const policy = (policyId: string, params: Document = {}): Document => ({ policyId, params });
const LIMITS: Record<string, Document> = { "minimum-length": { minLength: 1 }, "maximum-length": { maxLength: 9 }, "cannot-contain-characters": { forbiddenChars: ["/"] } };
const pol = (...ids: string[]) => ids.map((id) => policy(id, LIMITS[id]));

const properties: Document = {
  zready: { type: "boolean", default: true },
  plain: { ...S, title: "Plain", description: "p", searchable: true, viewable: true, userEditable: true },
  nstr: { type: ["string", "null"] },
  hidden: { ...S, viewable: false, userEditable: false, isPersonal: true, isProtected: true, usageDescription: "x", nullable: false, format: "email" },
  priv: { ...S, scope: "private" },
  rbdFalse: { ...S, returnByDefault: false },
  virt: { ...S, isVirtual: true },
  virtTrue: { ...S, isVirtual: true, returnByDefault: true },
  minLen: { ...S, minLength: 3 },
  patt: { ...S, pattern: "^a+$" },
  box: { type: "object", properties: { a: { ...S, required: false }, b: { ...S, required: true } } },
  strs: { type: "array", items: S },
  pMin: { ...S, policies: [policy("minimum-length", { minLength: "3" })] },
  pMax: { ...S, policies: [policy("maximum-length", { maxLength: 3 })] },
  pNotEmpty: { ...S, policies: [policy("not-empty")] },
  pMail: { ...S, policies: [{ policyId: "valid-email-address-format" }] },
  pChars: { ...S, policies: [policy("cannot-contain-characters", { forbiddenChars: ["/", "$"] })] },
  pUser: { ...S, policies: [{ policyId: "valid-username" }] },
  enumStr: { ...S, enum: ["new", "done"] },
  enumArr: { type: "array", items: { ...S, enum: ["new", "done"] } },
  noEnum: { ...S, enum: [] },
  both: { ...S, minLength: 2, pattern: "^a", policies: [policy("minimum-length", { minLength: 3 })] },
  minZero: { ...S, minLength: 0, pattern: "" },
  defMin: { ...S, default: "abc", minLength: 2 },
  oneF: rel({ returnByDefault: false }),
  oneT: rel({ returnByDefault: true }),
  manyF: { type: "array", returnByDefault: false, items: rel() },
  manyT: { type: "array", returnByDefault: true, items: rel() },
};
const lengths: Document = {
  optMax: { ...S, policies: pol("maximum-length") },
  optMin: { ...S, policies: pol("minimum-length") },
  optSchema: { ...S, minLength: 1, policies: pol("minimum-length", "maximum-length") },
  optEmptyFirst: { ...S, policies: pol("not-empty", "minimum-length", "maximum-length") },
  reqMax: { ...S, policies: pol("maximum-length") },
  reqMin: { ...S, policies: pol("minimum-length") },
  reqMaxEmpty: { ...S, policies: pol("maximum-length", "not-empty") },
  reqChars: { ...S, policies: pol("cannot-contain-characters", "valid-username", "valid-email-address-format") },
  reqUnion: { type: ["string", "null"], policies: pol("minimum-length", "maximum-length") },
  reqNum: { type: "number", policies: pol("minimum-length", "maximum-length") },
};
const shapes: Document = {
  numMin: { type: "number", policies: [policy("minimum-length", { minLength: 3 })] }, numMax: { type: "number", policies: [policy("maximum-length", { maxLength: 1 })] },
  numNe: { type: "number", policies: pol("not-empty") }, boolNe: { type: "boolean", policies: pol("not-empty") },
  objNe: { type: "object", properties: { p: S }, policies: pol("not-empty") },
  arrNe: { type: "array", items: S, policies: pol("not-empty") }, arrMin: { type: "array", items: S, policies: [policy("minimum-length", { minLength: 3 })] },
  arrNullNe: { type: "array", items: S, default: null, policies: pol("not-empty") },
  list: { type: "array", items: S }, str: S,
  deep: { type: "object", properties: { p: S, q: { type: "object", properties: { r: S } } } },
};
const rules: Record<string, Document> = {
  min: { ...S, minLength: 3 }, pat: { ...S, pattern: "^b" }, enum: { ...S, enum: ["b"] },
  pol: { ...S, policies: pol("cannot-contain-characters", "not-empty") }, priv: { ...S, scope: "private" }, virt: { ...S, isVirtual: true },
};
const obj = (p: Document, more: Document = {}): Document => ({ type: "object", properties: { p }, ...more });
const nested: Document = {
  ...Object.fromEntries(Object.entries(rules).flatMap(([key, rule]) => [
    [`o_${key}`, obj(rule)], [`a_${key}`, { type: "array", items: rule }], [`i_${key}`, { type: "array", items: obj(rule) }]])),
  o_req: obj(S, { required: ["p"] }), i_req: { type: "array", items: obj(S, { required: ["p"] }) }, o_def: obj({ ...S, default: "d" }),
};
const type = (name: string, props: Document, required: string[] = []): ManagedType => ({
  name, iconClass: "fa", type: "Managed Object",
  schema: { $schema: "http://example.com/schema#", id: `urn:jsonschema:${name}`, icon: "fa-x", "mat-icon": "x", type: "object",
    title: name, viewable: true, properties: props, required, order: Object.keys(props) },
} as unknown as ManagedType);
const types = [
  type("target", { label: S }),
  type("thing", properties),
  type("need", { other: S, req: S, reqDef: { type: "boolean", default: false }, reqMail: { ...S, policies: pol("valid-email-address-format", "not-empty") } }, ["req", "reqDef", "reqMail"]),
  type("lengths", lengths, Object.keys(lengths).filter((name) => name.startsWith("req"))),
  type("nested", nested),
  type("made", {
    links: rel(),
    plain: S, enc: { ...S, encryption: { purpose: "idm.password.encryption" } },
    calc: { type: "array", isVirtual: true, returnByDefault: true, items: S, queryConfig: { referencedRelationshipFields: ["links"], referencedObjectFields: ["*"], flattenProperties: true } },
  }),
  // The two shapes of an exported alpha_user, the first being its effectiveRoles.
  type("user", {
    plain: S, links: rel({ returnByDefault: false }),
    roles: { type: "array", isVirtual: true, returnByDefault: true, items: { type: "object" }, queryConfig: { referencedRelationshipFields: ["links"] } },
    assign: { type: "array", isVirtual: true, returnByDefault: true, items: { type: "object" }, queryConfig: { referencedRelationshipFields: ["links", "nowhere"], referencedObjectFields: ["*"] } },
    flat: { type: "array", isVirtual: true, returnByDefault: true, items: S, queryConfig: { referencedRelationshipFields: ["links"], flattenProperties: true } },
    unflat: { type: "array", isVirtual: true, returnByDefault: true, items: S, queryConfig: { referencedRelationshipFields: ["links"], referencedObjectFields: ["label"], flattenProperties: false } },
    pair: { type: "array", isVirtual: true, returnByDefault: true, items: S, queryConfig: { referencedRelationshipFields: ["links", "one"], referencedObjectFields: ["*"] } },
    one: { type: "relationship", returnByDefault: false },
  }),
  type("shapes", shapes),
  type("extras", {
    arrEmptyNe: { type: "array", items: S, default: [], policies: pol("not-empty") }, arrMax: { type: "array", items: S, policies: [policy("maximum-length", { maxLength: 1 })] },
    numText: { type: "number", policies: pol("cannot-contain-characters", "valid-email-address-format", "valid-username") },
    count: { type: "number" }, deep: { type: "object" }, items: { type: "array", items: { type: "object", properties: { w: S } } }, list: { type: "array", items: S }, str: S,
  }),
  type("arrays", { bare: { type: "array", items: S, default: null }, ne: { type: "array", items: S, default: null, policies: pol("not-empty") } }, ["bare", "ne"]),
];

let runner: RhinoRunner;
let emu: IdmEmulator;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
  emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: types },
    repo: { resourceMapping: { genericMapping: { "managed/*": {} } } } }), runner);
}, 60_000);
afterAll(async () => { await runner?.close(); });

const put = (emu: IdmEmulator, path: string, body: Document, create = false) =>
  emu.request({ method: "PUT", path: `managed/${path}`, headers: create ? { "If-None-Match": "*" } : { "If-Match": "*" }, body });
const patch = (emu: IdmEmulator, path: string, ...ops: [string, string, JsonValue?][]) =>
  emu.request({ method: "PATCH", path: `managed/${path}`, body: ops.map(([operation, field, value]) =>
    ({ operation, field, ...(value === undefined ? {} : { value }) })) });
const get = async (emu: IdmEmulator, path: string, _fields?: string): Promise<Document> => {
  const { _rev, ...rest } = await send(emu, { method: "GET", path: `managed/${path}`, ...(_fields ? { query: { _fields } } : {}) });
  return rest;
};
/** An IDM script's result, or a journey's when `journey`. */
const script = async (emu: IdmEmulator, source: string, journey = false): Promise<JsonValue> => {
  const result = await runner.eval({ engine: "idm", source }, { onCall: (call) => emu.onCall(call, journey) });
  expect(result.outcome, JSON.stringify(result)).toBe("ok");
  return result.value as JsonValue;
};

/** `property REQUIREMENT` per refused entry, or the status. */
function verdict(result: { status: number; body: unknown }): string[] | number {
  if (result.status !== 403) return result.status;
  const { failedPolicyRequirements: failed } = (result.body as { detail: { failedPolicyRequirements: { property: string; policyRequirements: { policyRequirement: string }[] }[] } }).detail;
  return failed.map((entry) => {
    expect(entry.policyRequirements).toHaveLength(1);
    return `${entry.property} ${entry.policyRequirements[0]!.policyRequirement}`;
  });
}

describe("what a create of a property's value answers", () => {
  it.each<[string, JsonValue, string | 201]>([
    ["plain", null, 201], ["plain", 5, "VALID_TYPE"], ["nstr", null, 201], ["nstr", 5, "VALID_TYPE"],
    ["hidden", "not an address", 201], ["hidden", null, 201],
    ["minLen", "ab", "MIN_LENGTH"], ["minLen", "", "REQUIRED MIN_LENGTH"], ["minLen", null, "REQUIRED MIN_LENGTH"],
    ["patt", "bbb", "MATCH_REGEXP"], ["patt", "", 201], ["patt", null, 201],
    ["box", { a: "1" }, 201], ["oneF", 5, "VALID_TYPE"], ["manyF", "x", "VALID_TYPE"], ["manyF", 5, "VALID_TYPE"],
    ["pMin", "ab", "MIN_LENGTH"], ["pMin", "abc", 201], ["pMin", null, 201], ["pMin", "", "MIN_LENGTH"], ["pMin", 5, "VALID_TYPE"],
    ["pMax", "abcd", "MAX_LENGTH"], ["pMax", "abc", 201], ["pMax", null, 201], ["pMax", "", 201],
    ["pNotEmpty", "", "REQUIRED"], ["pNotEmpty", null, "REQUIRED"], ["pNotEmpty", " ", 201],
    ["pMail", "nope", "VALID_EMAIL_ADDRESS_FORMAT"], ["pMail", "", 201], ["pMail", null, 201],
    ["pChars", "a/b$", "CANNOT_CONTAIN_CHARACTERS"], ["pChars", "", 201], ["pChars", null, 201],
    ["pUser", "", 201], ["pUser", null, 201],
    ["enumStr", "zz", "VALID_ENUM_VALUE"], ["enumStr", null, 201], ["enumStr", 5, "VALID_ENUM_VALUE VALID_TYPE"],
    ["enumArr", ["new", "zz"], "VALID_ENUM_VALUE"], ["enumArr", [], 201], ["noEnum", "a", "VALID_ENUM_VALUE"],
    ["both", "z", "MIN_LENGTH MATCH_REGEXP MIN_LENGTH"], ["both", "ab", "MIN_LENGTH"], ["minZero", "", 201],
    ["defMin", null, "NOT_NULL REQUIRED MIN_LENGTH"],
    ["oneF", null, 201], ["manyF", [], 201],
  ])("%s: %j", async (name, value, expected) => {
    const result = await put(emu.fork(), "thing/x", { [name]: value }, true);
    expect(verdict(result)).toEqual(expected === 201 ? 201 : expected.split(" ").map((one) => `${name} ${one}`));
  });

  it("sends each requirement's parameters as AIC does", async () => {
    const body = { patt: "b", pMin: "a", pChars: "a/b$", enumStr: "zz", nstr: 5 };
    const { detail } = (await put(emu.fork(), "thing/x", body, true)).body as { detail: Document };
    const one = (property: string, requirement: Document) => ({ policyRequirements: [requirement], property });
    const types = async (name: string, value: JsonValue) =>
      JSON.stringify((await put(emu.fork(), "thing/x", { [name]: value }, true)).body).match(/"validTypes":(\[[^\]]*\])/)?.[1];
    expect([await types("oneF", 5), await types("manyF", "x")]).toEqual(['["object"]', '["array"]']);
    // Schema order, whatever the body's.
    expect(detail.failedPolicyRequirements).toEqual([
      one("nstr", { params: { invalidType: "number", validTypes: ["string", "null"] }, policyRequirement: "VALID_TYPE" }),
      one("patt", { flags: null, params: { regexp: "^a&#43;$" }, policyRequirement: "MATCH_REGEXP", regexp: "^a&#43;$" }),
      one("pMin", { params: { minLength: "3" }, policyRequirement: "MIN_LENGTH" }),
      one("pChars", { params: { forbiddenChars: "/, $" }, policyRequirement: "CANNOT_CONTAIN_CHARACTERS" }),
      one("enumStr", { params: { enumValues: ["new", "done"] }, policyRequirement: "VALID_ENUM_VALUE" }),
    ]);
  });

  it.each([
    ...["a.b@example.com", "a+b@example.com", "a'b@example.com", "a/b@example.com", '"a b"@example.com', "A@EXAMPLE.COM", "a@xn--example.com", "é@example.com", "a@éxample.com", "a@example.museumlong",
      "\u5f20@example.com", "\u0436@example.com", "e\u0301@example.com", "a@\u672c.example", '" "@example.com', '" a"@example.com'].map((one) => [one, 201] as const),
    ...["a@b", "a b@example.com", "a..b@example.com", ".a@example.com", "a.@example.com", "a@example.c", "a@example.co1", "a@exam_ple.com", "a@-example.com", "a@example..com", "a@1.2.3.4", "a@[1.2.3.4]", "a@b@example.com", " a@example.com", "a@example.com ", `${"x".repeat(70)}@example.com`]
      .map((one) => [one, ["pMail VALID_EMAIL_ADDRESS_FORMAT"]] as const),
  ])("the address %s", async (address, expected) => {
    expect(verdict(await put(emu.fork(), "thing/x", { pMail: address }, true))).toEqual(expected);
  });

  it("valid-username refuses a value another record holds, ignoring case", async () => {
    const own = emu.fork();
    await put(own, "thing/a", { pUser: "Name" }, true);
    await put(own, "thing/b", { pUser: "other" }, true);
    expect(verdict(await put(own, "thing/c", { pUser: "nAME" }, true))).toEqual(["pUser VALID_USERNAME"]);
    expect(verdict(await patch(own, "thing/b", ["replace", "/pUser", "name"]))).toEqual(["pUser VALID_USERNAME"]);
    expect(verdict(await patch(own, "thing/a", ["replace", "/pUser", "NAME"]))).toBe(200);
  });
  it("for alpha_user.userName, ignores spaces and Unicode form too, and a record may keep its own", async () => {
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("alpha_user", { userName: { ...S, policies: [{ policyId: "valid-username" }] }, sn: S })] } }), runner);
    const [a, b] = ["1", "2"].map((n) => `alpha_user/00000000-0000-4000-8000-00000000000${n}`) as [string, string];
    expect(verdict(await put(own, a, { userName: "ann caf\u00e9" }, true))).toBe(201);
    for (const userName of ["ANN CAF\u00c9", " ann  caf\u00e9 ", "ann cafe\u0301", "\uff41nn caf\u00e9"]) {
      expect(verdict(await put(own, b, { userName }, true))).toEqual(["userName VALID_USERNAME"]);
      expect(verdict(await patch(own.fork(), a, ["replace", "/sn", "s"], ["replace", "/userName", userName]))).toBe(200);
    }
  });
});

describe("what a write stores", () => {
  it("an array's items whatever items.type says", async () => {
    const own = emu.fork();
    expect(verdict(await put(own, "thing/a", { strs: [2] }, true))).toBe(201);
    expect(await get(own, "thing/a", "strs")).toEqual({ _id: "a", strs: [2] });
  });
  it.each<[JsonValue]>([[null], [[]], [["x"]]])("nothing a create or a PUT sends for a computed property: %j", async (calc) => {
    const own = emu.fork();
    expect(await put(own, "made/a", { calc }, true)).toMatchObject({ status: 201, body: { calc: [] } });
    expect(await put(own, "made/a", { calc, plain: "p" })).toMatchObject({ status: 200, body: { calc: [], plain: "p" } });
    expect(await get(own, "made/a")).toEqual({ _id: "a", plain: "p", calc: [] });
    expect(verdict(await put(own, "made/a", { calc: "x" }))).toEqual(["calc VALID_TYPE"]);
  });
  it("reads alpha_user's computed properties as empty, and drops what a write sends for them", async () => {
    const own = emu.fork();
    const none = { _id: "a", plain: "p", roles: [], assign: [], flat: [], unflat: [], pair: [] };
    for (const value of [null, [], ["x"], [{ _ref: "a/b" }]] as JsonValue[]) {
      expect(await put(own.fork(), "user/a", { plain: "p", roles: value, assign: value, flat: value, unflat: value }, true)).toMatchObject({ status: 201, body: none });
      await put(own.fork(), "user/a", { plain: "p" }, true);
      const again = own.fork();
      await put(again, "user/a", { plain: "o" }, true);
      expect(await put(again, "user/a", { plain: "p", roles: value, assign: value, flat: value, unflat: value })).toMatchObject({ status: 200, body: none });
    }
    await put(own, "user/a", { plain: "p" }, true);
    expect(await get(own, "user/a")).toEqual(none);
    expect(await get(own, "user/a", "roles")).toEqual({ _id: "a", roles: [] });
    expect(verdict(await put(own, "user/a", { roles: "x" }))).toEqual(["roles VALID_TYPE"]);
  });
  it("faults on a queryConfig in any shape but the ones measured", async () => {
    const array = { type: "array", items: S, isVirtual: true, queryConfig: { referencedRelationshipFields: ["links"], referencedObjectFields: ["*"] } };
    expectEmulationFailure(/^.*queryConfig: odd\/calc: only a virtual array.*$/);
    // Only the ordinary one is returned by a write that does not name it.
    for (const [created, more] of [[201, { queryConfig: false }], [201, { queryConfig: {} }], [501, { isVirtual: false }], [201, { type: "string" }]] as [number, Document][]) {
      const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("odd", { plain: S, links: rel(), calc: { ...array, ...more } })] } }), runner);
      expect((await put(own, "odd/a", { plain: "p" }, true)).status).toBe(created);
      expect((await put(own, "odd/b", { calc: more.type === "string" ? "x" : ["x"] }, true)).status).toBe(501);
    }
  });
  it.each([{ _queryFilter: 'calc eq "x"' }, { _queryFilter: "!(/calc pr)" }, { _queryFilter: "true", _sortKeys: "plain,-calc" }])("faults on a query that filters or sorts by a computed property: %j", async (query) => {
    expectEmulationFailure(/^.*queryConfig: made\/calc: a filter or a sort.*$/);
    const own = emu.fork();
    await put(own, "made/a", { plain: "p" }, true);
    expect((await own.request({ method: "GET", path: "managed/made", query })).status).toBe(501);
    expect(await send(own, { method: "GET", path: "managed/made", query: { _queryFilter: 'plain eq "p"', _sortKeys: "plain" } })).toMatchObject({ resultCount: 1 });
  });
  it("a null for an encrypted property, and faults on a PATCH of a computed one", async () => {
    expectEmulationFailure(/^.*queryConfig: made\/calc.*$/);
    const own = emu.fork();
    expect(verdict(await put(own, "made/a", { enc: null }, true))).toBe(201);
    expect(await get(own, "made/a")).toEqual({ _id: "a", enc: null, calc: [] });
    for (const ops of [[["replace", "/calc", ["x"]]], [["remove", "/calc"]], [["add", "/calc/-", "x"], ["remove", "/calc"]]] as [string, string, JsonValue?][][])
      expect((await patch(own, "made/a", ...ops)).status).toBe(501);
  });
  it("an unmeasured queryConfig faults before the write that would return it, and below the top level", async () => {
    expectEmulationFailure(/^.*queryConfig: odd\/calc: only a virtual array.*$/);
    expectEmulationFailure(/^.*queryConfig: odd\/deep\/p: it was measured on a top-level property only.*$/);
    for (const queryConfig of [{}, false, { referencedObjectFields: ["*"] }, { referencedRelationshipFields: [] }, { referencedRelationshipFields: [""] }, { referencedRelationshipFields: ["links"], other: 1 }, { referencedRelationshipFields: ["nowhere"] }, { referencedRelationshipFields: ["plain"] },
      // Each key was measured, but not together so.
      { referencedRelationshipFields: ["links"], flattenProperties: false }, { referencedRelationshipFields: ["links", "nowhere"] }, { referencedRelationshipFields: ["links", "plain"], referencedObjectFields: ["*"] },
      { referencedRelationshipFields: ["links", "nowhere"], referencedObjectFields: ["*"], flattenProperties: true }, { referencedRelationshipFields: ["links", "links"] }]) {
      const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("odd", {
        plain: S, links: rel(), calc: { type: "array", items: S, isVirtual: true, returnByDefault: true, queryConfig }, deep: { type: "object", properties: { p: { ...S, queryConfig: {} } } } })] } }), runner);
      expect((await put(own, "odd/a", { plain: "p" }, true)).status).toBe(501);
      expect(await send(own, { method: "GET", path: "managed/odd", query: { _queryFilter: "true", _fields: "plain" } })).toMatchObject({ resultCount: 0 });
      expect((await put(own, "odd/a", { deep: { p: "x" } }, true)).status).toBe(501);
    }
  });
  it("a selector the emulator cannot answer faults before the write, not after it", async () => {
    expectEmulationFailure(/^.*reading noted _meta.*$/);
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...type("noted", { plain: S }), meta: { property: "_meta" } } as unknown as ManagedType] } }), runner);
    const query = { _fields: "_meta" };
    const write = (method: "PUT" | "PATCH" | "DELETE", path: string, body?: JsonValue) => own.request({ method, path: `managed/noted/${path}`, query, ...(body === undefined ? {} : { body }) });
    expect((await write("PUT", "a", { plain: "p" })).status).toBe(501);
    expect((await own.request({ method: "GET", path: "managed/noted/a" })).status).toBe(404);
    expect(verdict(await put(own, "noted/a", { plain: "p" }, true))).toBe(201);
    expect((await write("PUT", "a", { plain: "q" })).status).toBe(501);
    expect((await write("PATCH", "a", [{ operation: "replace", field: "/plain", value: "q" }])).status).toBe(501);
    expect((await write("DELETE", "a")).status).toBe(501);
    expect(await get(own, "noted/a")).toEqual({ _id: "a", plain: "p" });
  });
  it("only one of two creates sent together with the same valid-username", async () => {
    expectEmulationFailure(/^.*valid-username thing\.pUser: another record took the name.*$/);
    const own = emu.fork();
    const both = await Promise.all(["a", "b"].map((id) => put(own, `thing/${id}`, { pUser: "same" }, true)));
    expect(both.map((one) => one.status).sort()).toEqual([201, 501]);
    expect(await send(own, { method: "GET", path: "managed/thing", query: { _queryFilter: "true" } })).toMatchObject({ resultCount: 1 });
  });
});

describe("a length policy after REQUIRED", () => {
  const good: Document = Object.fromEntries(Object.keys(lengths).map((name) => [name, "a@example"]));
  Object.assign(good, { reqChars: "a@example.com", reqNum: 5 });
  // Create and PUT agree; the third column is the empty string, which PATCH answers alike.
  it.each<[string, string, string]>([
    ["optMax", "", ""], ["optMin", "", "MIN_LENGTH"],
    ["optSchema", "REQUIRED MIN_LENGTH MIN_LENGTH MAX_LENGTH", "REQUIRED MIN_LENGTH MIN_LENGTH MAX_LENGTH"],
    ["optEmptyFirst", "REQUIRED MIN_LENGTH MAX_LENGTH", "REQUIRED MIN_LENGTH MAX_LENGTH"],
    ["reqMax", "VALID_TYPE", ""], ["reqMin", "VALID_TYPE", "MIN_LENGTH"], ["reqMaxEmpty", "VALID_TYPE REQUIRED", "REQUIRED"],
    ["reqChars", "VALID_TYPE", ""], ["reqUnion", "", "MIN_LENGTH"], ["reqNum", "VALID_TYPE", "VALID_TYPE MIN_LENGTH"],
  ])("%s", async (name, onNull, onEmpty) => {
    const own = emu.fork();
    expect(verdict(await put(own, "lengths/one", good, true))).toBe(201);
    const refused = (codes: string, ok: number) => codes === "" ? ok : codes.split(" ").map((one) => `${name} ${one}`);
    for (const [value, codes] of [[null, onNull], ["", onEmpty]] as const) {
      expect(verdict(await put(own.fork(), "lengths/one", { ...good, [name]: value }))).toEqual(refused(codes, 200));
      const other = { ...good, reqChars: "b@example.com", [name]: value };
      expect(verdict(await put(own.fork(), "lengths/two", other, true))).toEqual(refused(codes, 201));
    }
    expect(verdict(await patch(own.fork(), "lengths/one", ["replace", `/${name}`, ""]))).toEqual(refused(onEmpty, 200));
  });
});

describe("policies on values that are not strings", () => {
  it.each<[string, JsonValue, 201 | string]>([
    ["numMin", 5, 201], ["numMax", 55, 201], ["numNe", 0, 201], ["boolNe", false, 201], ["objNe", {}, 201],
    ["arrNe", [], "REQUIRED"], ["arrNe", [""], 201], ["arrMin", [], 201], ["arrMin", ["x"], 201],
    ["arrNullNe", null, "REQUIRED"], ["arrNullNe", [], "REQUIRED"], ["arrNullNe", ["x"], 201],
  ])("%s: %j", async (name, value, expected) => {
    expect(verdict(await put(emu.fork(), "shapes/a", { [name]: value }, true))).toEqual(expected === 201 ? 201 : [`${name} ${expected}`]);
  });
  it.each<[Document, 201 | string[]]>([
    [{}, 201], [{ bare: null, ne: null }, ["bare VALID_TYPE", "ne VALID_TYPE", "ne REQUIRED"]], [{ bare: [], ne: [] }, ["ne REQUIRED"]],
    [{ bare: null, ne: ["x"] }, ["bare VALID_TYPE"]], [{ bare: ["x"], ne: null }, ["ne VALID_TYPE", "ne REQUIRED"]],
  ])("required arrays that default to null: %j", async (body, expected) => {
    const own = emu.fork();
    expect(verdict(await put(own, "arrays/a", body, true))).toEqual(expected);
    if (expected === 201) expect(await get(own, "arrays/a")).toEqual({ _id: "a", bare: [], ne: [] });
  });
  it("a length policy's parameter is read before the value", async () => {
    expectEmulationFailure(/^.*odd\.n policy minimum-length.*$/);
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("odd", { n: { type: "number", policies: [policy("minimum-length", { minLength: "many" })] } })] } }), runner);
    expect((await put(own, "odd/a", { n: 5 }, true)).status).toBe(501);
  });
});

describe("PATCH on lists and below absent properties", () => {
  type Op = [string, string, JsonValue?];
  const start = { list: ["a", "b", "a"], str: "s" };
  const at = (field: string) => ({ status: 400, body: { code: 400, reason: "Bad Request", message: `Position-based operation is not allowed: ${field}` } });
  it.each<[Op[], Document]>([
    [[["remove", "/list", "a"]], { list: ["b"], str: "s" }],
    [[["remove", "/list", "zz"]], start],
    [[["remove", "/list", ["a"]]], start],
    [[["remove", "/list", "a"], ["remove", "/list", "b"]], { list: [], str: "s" }],
    [[["add", "/list/-", "n"]], { list: ["a", "b", "a", "n"], str: "s" }],
    [[["replace", "/list/-", "n"]], { list: ["a", "b", "a", "n"], str: "s" }],
    [[["remove", "/str", "s"]], { list: ["a", "b", "a"] }],
    [[["remove", "/str", "zz"]], start],
    [[["add", "/deep/p", "x"]], { ...start, deep: { p: "x" } }],
    [[["replace", "/deep/p", "x"]], { ...start, deep: { p: "x" } }],
    [[["remove", "/deep/p"]], start],
    [[["add", "/deep/q/r", "x"]], { ...start, deep: { q: { r: "x" } } }],
  ])("%j", async (ops, expected) => {
    const own = emu.fork();
    await put(own, "shapes/a", start, true);
    expect(await patch(own, "shapes/a", ...ops)).toMatchObject({ status: 200 });
    expect(await get(own, "shapes/a")).toEqual({ _id: "a", arrNullNe: [], ...expected });
  });
  it.each<[Op, ReturnType<typeof at>]>([
    [["remove", "/list/0"], at("/list/0")], [["add", "/list/0", "n"], at("/list/0")], [["replace", "/list/9", "n"], at("/list/9")],
  ])("%j names a position", async (op, expected) => {
    const own = emu.fork();
    await put(own, "shapes/a", start, true);
    expect(await patch(own, "shapes/a", op)).toMatchObject(expected);
  });
  it.each<[Op, 200 | string[], Document]>([
    [["add", "/list/-", "n"], 200, { list: ["n"] }], [["remove", "/list", "a"], 200, {}], [["remove", "/list/0"], 200, {}],
    [["add", "/list/0", "n"], ["list VALID_TYPE"], {}], [["replace", "/list/0", "n"], ["list VALID_TYPE"], {}],
  ])("%j on an unset list", async (op, expected, list) => {
    const own = emu.fork();
    await put(own, "shapes/a", { str: "s" }, true);
    expect(verdict(await patch(own, "shapes/a", op))).toEqual(expected);
    expect(await get(own, "shapes/a")).toEqual({ _id: "a", str: "s", arrNullNe: [], ...list });
  });
  it.each<[Op, number, Document?]>([
    [["replace", "/items/0/w", "n"], 200, { items: [{ w: "n" }] }], [["replace", "/items/5/w", "n"], 500], [["add", "/items/5/w", "n"], 500],
    [["remove", "/items/5/w"], 200], [["replace", "/list/0/w", "n"], 500], [["replace", "/list/5/w", "n"], 500],
    [["increment", "/count", 2], 200, { count: 2 }], [["increment", "/deep/n", 2], 200, { deep: { n: 2 } }], [["increment", "/count", "2"], 400], [["increment", "/count"], 400], [["increment", "/str", 1], 400],
  ])("%j below a list item, or an increment", async (op, status, changed = {}) => {
    const own = emu.fork();
    await put(own, "extras/a", { items: [{ w: "a" }], list: ["a"], str: "s" }, true);
    const answer = await patch(own, "extras/a", op);
    expect(answer.status).toBe(status);
    if (status === 500) expect(answer.rawBody).toBe("");
    if (op[1] === "/str") expect(answer.body).toMatchObject({ message: "The field &#39;/str&#39; is not a number" });
    expect(await get(own, "extras/a")).toEqual({ _id: "a", items: [{ w: "a" }], list: ["a"], str: "s", arrEmptyNe: [], ...changed });
  });
  it("adds increments up in one PATCH and the next", async () => {
    const own = emu.fork();
    await put(own, "extras/a", {}, true);
    await patch(own, "extras/a", ["increment", "/count", 2], ["increment", "/count", 3]);
    await patch(own, "extras/a", ["increment", "/count", 1]);
    expect(await get(own, "extras/a", "count")).toEqual({ _id: "a", count: 6 });
  });
  it.each<[string, (own: IdmEmulator) => Promise<unknown>]>([
    ["REST", async (own) => expect((await patch(own, "tally/a", ["increment", "/n", 1])).status).toBe(200)],
    ["an IDM script that passes no revision", (own) => own.onCall({ method: "patch", args: ["managed/tally/a", null, [{ operation: "increment", field: "/n", value: 1 }]] } as never)],
  ])("applies every increment of ten sent at once from %s, onUpdate once an attempt and postUpdate once a commit", async (_name, increment) => {
    const mark = (kind: string) => ({ type: "text/javascript", source: `openidm.create("managed/mark", null, { kind: "${kind}" });` });
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [
      { ...type("tally", { n: { type: "number" }, runs: { type: "number" } }), onUpdate: { type: "text/javascript", source: `${mark("try").source} object.runs = (oldObject.runs || 0) + 1;` }, postUpdate: mark("commit") } as unknown as ManagedType, type("mark", { kind: S })] } }), runner);
    await put(own, "tally/a", { n: 1 }, true);
    await Promise.all(Array.from({ length: 10 }, () => increment(own)));
    // `runs` counts commits: an attempt that lost leaves nothing, and each one is given the record it changes.
    expect(await get(own, "tally/a")).toEqual({ _id: "a", n: 11, runs: 10 });
    const count = async (kind: string) => (await send(own, { method: "GET", path: "managed/mark", query: { _queryFilter: `kind eq "${kind}"` } })).resultCount;
    expect(await count("commit")).toBe(10);
    expect(await count("try")).toBeGreaterThan(10);
  });
  it.each<[string, Record<string, string>]>([["without a revision", {}], ["for any revision", { "If-Match": "*" }]])("accepts every PUT of several sent at once %s, the last one winning", async (_name, headers) => {
    const own = emu.fork();
    await put(own, "extras/a", { str: "s" }, true);
    const all = await Promise.all(["a", "b", "c"].map((str) => own.request({ method: "PUT", path: "managed/extras/a", headers, body: { str } })));
    expect(all.map((one) => one.status)).toEqual([200, 200, 200]);
    expect(["a", "b", "c"]).toContain((await get(own, "extras/a", "str")).str);
  });
  it("faults on a relationship declared with what no probe covered, even for an unset one", async () => {
    expectEmulationFailure(/^.*policies on a relationship were not measured.*$/);
    expectEmulationFailure(/^.*property behavior zzOther: rels\/many.*$/);
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("rels", {
      one: { type: "relationship", policies: pol("not-empty") }, many: { type: "array", items: { type: "relationship" }, zzOther: true }, fine: { type: "relationship", policies: [] } })] } }), runner);
    expect((await put(own, "rels/a", { one: null }, true)).status).toBe(501);
    expect((await put(own, "rels/a", { many: [] }, true)).status).toBe(501);
    expect((await put(own, "rels/a", { fine: null }, true)).status).toBe(201);
  });
  it.each<[string, string[] | undefined, Document]>([
    ["a null for a required has-one", ["one"], { one: null }],
    ["an empty list for a required has-many", ["many"], { many: [] }],
    ["a null for a has-one with no required list", undefined, { one: null }],
  ])("faults on %s", async (_name, required, body) => {
    expectEmulationFailure(/^.*required relationship: rels\/.*$/);
    const rels = type("rels", { one: { type: "relationship" }, many: { type: "array", items: { type: "relationship" } } });
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...rels, schema: { properties: rels.schema.properties, ...(required && { required }) } } as ManagedType] } }), runner);
    expect((await put(own, "rels/a", body, true)).status).toBe(501);
  });
  it("faults on a PATCH that empties an unset required has-many", async () => {
    expectEmulationFailure(/^.*required relationship: rels\/many.*$/);
    const rels = type("rels", { a: S, many: { type: "array", items: { type: "relationship" } } });
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...rels, schema: { ...rels.schema, required: ["many"] } } as ManagedType] } }),
      runner);
    // No create leaves the list out, so the record is put in place.
    (own as unknown as { records: Map<string, Document> }).records.set("managed/rels/a", { _id: "a", _rev: "0", a: "old" });
    expect((await patch(own, "rels/a", ["replace", "/many", []])).status).toBe(501);
  });
  it.each<[string, string, Document, [string, string, JsonValue?][]]>([
    ["an emptying PATCH of an unset list", "rels/many", { type: "array", items: { type: "relationship" }, zzOther: true }, [["replace", "/many", []]]],
    ["the same beside an ordinary edit", "rels/many", { type: "array", items: { type: "relationship" }, policies: pol("not-empty") }, [["replace", "/many", []], ["replace", "/a", "new"]]],
    ["a value set and removed again", "rels/many", { type: "relationship", zzOther: true }, [["replace", "/many", { _ref: "managed/rels/b" }], ["remove", "/many"]]],
    ["a key on the items of a list", "rels/many\\[\\]", { type: "array", items: { type: "relationship", zzOther: true } }, [["replace", "/many", []]]],
  ])("faults on such a declaration for %s, and stores nothing", async (_name, at, many, edits) => {
    expectEmulationFailure(new RegExp(`^.*${at}.*$`));
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("rels", { a: S, many })] } }), runner);
    await put(own, "rels/a", { a: "old" }, true);
    expect((await patch(own, "rels/a", ...edits)).status).toBe(501);
    expect(await get(own, "rels/a", "a")).toEqual({ _id: "a", a: "old" });
  });
  it.each<[string, Document]>([
    ["one relationship with fields picked", { referencedRelationshipFields: ["links"], referencedObjectFields: ["*"] }],
    ["one relationship named twice", { referencedRelationshipFields: ["links", "links"], referencedObjectFields: ["*"] }],
    ["two relationships alone", { referencedRelationshipFields: ["links", "more"] }],
    ["two relationships, flattened", { referencedRelationshipFields: ["links", "more"], referencedObjectFields: ["*"], flattenProperties: true }],
  ])("faults on a computed property of a shape no probe covered: %s", async (_name, queryConfig) => {
    expectEmulationFailure(/^.*property behavior queryConfig: odd\/calc.*$/);
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("odd", { plain: S, links: { type: "relationship" }, more: { type: "relationship" },
      calc: { type: "array", isVirtual: true, returnByDefault: true, items: S, queryConfig } })] } }), runner);
    expect((await put(own, "odd/a", { calc: ["keep"] }, true)).status).toBe(501);
    // A write that neither sends it nor returns it goes through.
    const only = { query: { _fields: "plain" } };
    expect((await own.request({ method: "PUT", path: "managed/odd/a", headers: { "If-None-Match": "*" }, body: { plain: "p" }, ...only })).status).toBe(201);
    expect(await own.request({ method: "PATCH", path: "managed/odd/a", body: [{ operation: "replace", field: "/plain", value: "q" }], ...only })).toMatchObject({ status: 200, body: { plain: "q" } });
  });
  it("gives up on a PATCH whose own hook changes the record it runs for", async () => {
    expectEmulationFailure(/^.*a PATCH of managed\/loop\/a that found the record changed on each of.*$/);
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...type("loop", { n: { type: "number" }, m: S }),
      onUpdate: { type: "text/javascript", source: 'if (request.method === "patch") { var o = openidm.read("managed/loop/a"); o.n = o.n + 1; openidm.update("managed/loop/a", null, o); }' } } as unknown as ManagedType] } }), runner);
    await put(own, "loop/a", { n: 1 }, true);
    expect((await patch(own, "loop/a", ["replace", "/m", "x"])).status).toBe(501);
  }, 30_000);
  it.each<[Document, number | string[]]>([
    [{}, 201], [{ arrEmptyNe: [] }, ["arrEmptyNe REQUIRED"]], [{ arrEmptyNe: null }, ["arrEmptyNe NOT_NULL", "arrEmptyNe REQUIRED"]],
    [{ arrMax: ["x", "y"] }, 201], [{ arrMax: ["long"] }, 201], [{ numText: 5 }, 201],
  ])("%j under policies on a list or a number", async (body, expected) => {
    const result = await put(emu.fork(), "extras/a", body, true);
    expect(verdict(result)).toEqual(expected);
    if (expected === 201) expect(result.body).toMatchObject({ arrEmptyNe: [], ...body });
  });
  it("faults on a policy whose parameter it cannot read, whatever the value", async () => {
    expectEmulationFailure(/^.*without a list of forbiddenChars.*$/);
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("odd", { n: { type: "number", policies: [policy("cannot-contain-characters", { forbiddenChars: 5 })] } })] } }), runner);
    expect((await put(own, "odd/a", { n: 5 }, true)).status).toBe(501);
  });
  it.each<[string, Document]>([
    ["params.other", { policyId: "minimum-length", params: { minLength: 1, other: 1 } }], ["params.x", { policyId: "not-empty", params: { x: 1 } }],
    ["params that are not an object", { policyId: "not-empty", params: ["x"] }], ["without a list of forbiddenChars", policy("cannot-contain-characters")],
    ["maxLength", policy("maximum-length")],
  ])("faults on a policy declared with what no probe covered, even for a PATCH that leaves the property unset: %s", async (cause, declaration) => {
    expectEmulationFailure(new RegExp(`^.*odd\\.s .*${cause}.*$`));
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("odd", { plain: S, s: { ...S, policies: [declaration] } })] } }), runner);
    expect((await put(own, "odd/b", { s: "x" }, true)).status).toBe(501);
    expect(verdict(await put(own, "odd/a", { plain: "p" }, true))).toBe(201);
    const undone: [string, string, JsonValue?][] = [["add", "/s", "x"], ["remove", "/s"]];
    expect((await patch(own, "odd/a", ...undone)).status).toBe(501);
    expect((await patch(own, "odd/a", ...undone, ["replace", "/plain", "q"])).status).toBe(501);
    expect(await get(own, "odd/a")).toEqual({ _id: "a", plain: "p" });
  });
});

describe("required", () => {
  const good = { req: "x", reqMail: "a@example.com" };
  it("is enforced on a create, a whole-record PUT and a PATCH remove", async () => {
    const own = emu.fork();
    expect(verdict(await put(own, "need/a", {}, true))).toEqual(["req REQUIRED", "reqMail REQUIRED"]);
    expect(verdict(await put(own, "need/a", { ...good, req: null }, true))).toEqual(["req VALID_TYPE"]);
    expect(verdict(await put(own, "need/a", { ...good, reqMail: null }, true))).toEqual(["reqMail VALID_TYPE", "reqMail REQUIRED"]);
    expect(verdict(await put(own, "need/a", good, true))).toBe(201);
    expect(verdict(await put(own, "need/a", { other: "o" }))).toEqual(["req REQUIRED", "reqMail REQUIRED"]);
    expect(verdict(await put(own, "need/a", { ...good, req: "" }))).toBe(200);
    expect(verdict(await patch(own, "need/a", ["remove", "/req"]))).toEqual(["req REQUIRED"]);
  });
  it("lets a PUT drop a property that has a default, and does not apply the default again", async () => {
    const own = emu.fork();
    await put(own, "need/a", good, true);
    expect(await get(own, "need/a")).toEqual({ _id: "a", ...good, reqDef: false });
    expect(verdict(await put(own, "need/a", good))).toBe(200);
    expect(await get(own, "need/a")).toEqual({ _id: "a", ...good });
  });
  it("lists a PATCH's refusals in operation order", async () => {
    const own = emu.fork();
    await put(own, "thing/a", { plain: "p" }, true);
    expect(verdict(await patch(own, "thing/a", ["replace", "/pMin", "a"], ["replace", "/minLen", "a"]))).toEqual(["pMin MIN_LENGTH", "minLen MIN_LENGTH"]);
  });
  it.each([["zready", ["zready REQUIRED"]], ["defMin", ["defMin REQUIRED"]], ["minLen", 200]] as const)("PATCH remove of an optional property: %s", async (name, expected) => {
    const own = emu.fork();
    await put(own, "thing/a", { minLen: "abc" }, true);
    expect(verdict(await patch(own, "thing/a", ["remove", `/${name}`]))).toEqual(expected);
  });
});

describe("a PATCH whose operations cancel out", () => {
  const nowhere = { _ref: "managed/target/none", _refProperties: {} };
  type Op = [string, string, JsonValue?];
  it.each<[string, string[] | number, Op[]]>([
    ["the same value", 200, [["replace", "/plain", "p"]]],
    ["remove of an absent defaulted", ["zready REQUIRED"], [["remove", "/zready"]]],
    ["add then remove of an absent defaulted", ["zready REQUIRED"], [["add", "/zready", true], ["remove", "/zready"]]],
    ["remove of an absent plain", 200, [["remove", "/nstr"]]],
    ["a wrong type put right", 200, [["replace", "/plain", 5], ["replace", "/plain", "p"]]],
    ["a value too short, then removed", 200, [["add", "/minLen", "a"], ["remove", "/minLen"]]],
    ["a link to nothing, then removed", 200, [["add", "/oneF", nowhere], ["remove", "/oneF"]]],
    ["a link to nothing, then removed, beside an edit", 200, [["add", "/oneF", nowhere], ["remove", "/oneF"], ["replace", "/minLen", "abc"]]],
    ["remove of an unset has-one", 200, [["remove", "/oneF"]]],
    ["null on an unset has-one", 400, [["replace", "/oneF", null]]],
    ["remove of an unset has-many", 400, [["remove", "/manyF"]]],
    ["replace of an unset has-many with nothing", 200, [["replace", "/manyF", []]]],
    ["replace of an unset has-many with nothing, beside an edit", 200, [["replace", "/manyF", []], ["replace", "/minLen", "abc"]]],
    ["a link in a has-many, then removed", 400, [["add", "/manyF/-", nowhere], ["remove", "/manyF"]]],
  ])("%s", async (_name, expected, ops) => {
    const own = emu.fork();
    await put(own, "thing/a", { plain: "p" }, true);
    await put(own, "thing/a", { plain: "p" }); // Drops the defaults.
    expect(verdict(await patch(own, "thing/a", ...ops))).toEqual(expected);
    const edited = ops.some(([, field, value]) => field === "/minLen" && value === "abc");
    expect(await get(own, "thing/a", "plain,zready,oneF,manyF,minLen")).toEqual({ _id: "a", plain: "p", oneF: null, manyF: [], ...(edited ? { minLen: "abc" } : {}) });
  });
});

describe("below the top level", () => {
  const bad: Record<string, string> = { min: "a", pat: "a", enum: "a", pol: "/", priv: "a", virt: "a" };
  const cases: [string, JsonValue][] = [
    ...Object.entries(bad).flatMap(([key, value]): [string, JsonValue][] => [[`o_${key}`, { p: value }], [`a_${key}`, [value]], [`i_${key}`, [{ p: value }]]]),
    ["o_req", {}], ["i_req", [{}]], ["o_def", {}], ["o_min", { p: null }],
  ];
  it.each(cases)("%s: %j is stored and returned as sent, but for a top-level array's items.enum", async (name, value) => {
    const own = emu.fork();
    const refusal = name === "a_enum" ? [`${name} VALID_ENUM_VALUE`] : undefined;
    expect(verdict(await put(own, "nested/a", { [name]: value }, true))).toEqual(refusal ?? 201);
    if (refusal) return;
    expect(await get(own, "nested/a")).toEqual({ _id: "a", [name]: value });
    expect(await script(own, `openidm.read("managed/nested/a")[${JSON.stringify(name)}]`)).toEqual(value);
  });
});

describe("who sees what", () => {
  const full = { plain: "p", hidden: "h", priv: "pv", rbdFalse: "f", virt: "v", virtTrue: "vt" };
  const shown = { _id: "a", zready: true, defMin: "abc", plain: "p", hidden: "h", rbdFalse: "f", virtTrue: "vt", oneT: null, manyT: [] };
  const seeded = async () => { const own = emu.fork(); expect((await put(own, "thing/a", full, true)).status).toBe(201); return own; };

  it("REST never shows a private property, and shows a virtual one when it is named", async () => {
    const own = await seeded();
    expect(await get(own, "thing/a")).toEqual(shown);
    expect(await get(own, "thing/a", "priv,virt,strs,oneF,manyF")).toEqual({ _id: "a", virt: "v", oneF: null, manyF: [] });
    expect(await get(own, "thing/a", "*_ref")).toEqual({ _id: "a", oneF: null, oneT: null, manyF: [], manyT: [] });
  });
  it("an IDM script sees the private property, a journey does not", async () => {
    const own = await seeded();
    const read = (fields = "") => `var r = openidm.read("managed/thing/a"${fields}); ({ priv: r.priv === undefined ? null : r.priv, virt: r.virt === undefined ? null : r.virt })`;
    expect(await script(own, read())).toEqual({ priv: "pv", virt: null });
    expect(await script(own, read(`, null, ["priv", "virt"]`))).toEqual({ priv: "pv", virt: "v" });
    expect(await script(own, read(`, null, ["priv", "virt"]`), true)).toEqual({ priv: null, virt: "v" });
  });
  it("a filter on a private property is a 400; one on a virtual property matches", async () => {
    const own = await seeded();
    const query = (_queryFilter: string) => own.request({ method: "GET", path: "managed/thing", query: { _queryFilter, _fields: "_id" } });
    expect(await query('priv eq "pv"')).toMatchObject({ status: 400, body: { message: "Invalid Query Filter" } });
    expect(await query('virt eq "v"')).toMatchObject({ status: 200, body: { resultCount: 1 } });
    expect(await query("oneF pr")).toMatchObject({ status: 200, body: { resultCount: 0 } });
  });
  it("pr is false for a stored null and true for a stored []", async () => {
    const own = emu.fork();
    await put(own, "thing/a", { plain: null, strs: [] }, true);
    const count = async (_queryFilter: string) => (await send(own, { method: "GET", path: "managed/thing", query: { _queryFilter } })).resultCount;
    expect([await count("plain pr"), await count("strs pr"), await count("nstr pr"), await count("!(plain pr)")]).toEqual([0, 1, 0, 1]);
  });
  it("a changed PATCH's response leaves out the unset has-one", async () => {
    const own = await seeded();
    const { _rev, ...body } = (await patch(own, "thing/a", ["replace", "/plain", "q"])).body as Document;
    const { oneT: _oneT, ...rest } = shown;
    expect(body).toEqual({ ...rest, plain: "q" });
  });
  it.each<[string, Document]>([
    ["oneF", { oneF: null }], ["oneF,plain", { oneF: null, plain: "q" }], ["oneT", { oneT: null }],
    ["*_ref", { oneF: null, oneT: null, manyF: [], manyT: [] }], ["*", { ...shown, plain: "q" }], ["*,oneF", { ...shown, plain: "q", oneF: null }],
  ])("unless the PATCH has _fields: %s", async (_fields, expected) => {
    const { _rev, ...body } = (await (await seeded()).request({ method: "PATCH", path: "managed/thing/a", query: { _fields },
      body: [{ operation: "replace", field: "/plain", value: "q" }] })).body as Document;
    expect(body).toEqual({ _id: "a", ...expected });
  });

  const kept = `var r = openidm.read("managed/thing/a", null, ["priv", "virt", "plain", "zready"]); [r.priv, r.virt, r.plain, r.zready].map(function (v) { return v === undefined ? null : v; })`;
  it("a PUT that omits them keeps virtual and private values and drops the rest", async () => {
    const own = await seeded();
    expect((await put(own, "thing/a", { hidden: "h" })).status).toBe(200);
    expect(await script(own, kept)).toEqual(["pv", "v", null, null]);
  });
  it("a PUT keeps a virtual property whatever its name", async () => {
    const props = JSON.parse('{ "plain": { "type": "string" }, "__proto__": { "type": "string", "isVirtual": true } }') as Document;
    const own = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [type("named", props)] } }), runner);
    await put(own, "named/a", JSON.parse('{ "__proto__": "v" }') as Document, true);
    await put(own, "named/a", { plain: "p" });
    expect(Object.entries(await get(own, "named/a", "__proto__"))).toContainEqual(["__proto__", "v"]);
  });
  it.each([["an IDM script's", false, null], ["a journey's", true, "pv"]] as const)("%s openidm.update: the private value", async (_name, journey, priv) => {
    const own = await seeded();
    await script(own, `openidm.update("managed/thing/a", null, { plain: "z" }); "done"`, journey);
    expect(await script(own, kept)).toEqual([priv, "v", "z", null]);
  });
});

describe("relationships, which the emulator does not store", () => {
  it("a real link is missing behaviour, and a has-many null is AIC's 400", async () => {
    expectEmulationFailure(/^idm-relationship\/write: .*thing\/oneF.*$/);
    const own = emu.fork();
    expect(await put(own, "thing/a", { manyF: null }, true)).toMatchObject({ status: 400, body: { message: "Relationship collection cannot be null: manyF" } });
    const linked = await put(own, "thing/a", { oneF: { _ref: "managed/target/t1", _refProperties: {} } }, true);
    expect(linked.status).toBe(501);
    expect((await own.request({ method: "GET", path: "managed/thing/a" })).status).toBe(404);
  });
});

describe("keys nothing measured", () => {
  const one = (name: string, config: Document) => new IdmEmulator(new IdmConfig({ sync: { mappings: [] },
    managed: { objects: [type("odd", { plain: S, [name]: config })] } }), runner);
  it.each([
    ["an unknown policy", "zz-custom", { ...S, policies: [policy("zz-custom")] }],
    ["encryption", "encryption", { ...S, encryption: { purpose: "idm.password.encryption" } }],
    ["an unknown key", "zzUnknown", { ...S, zzUnknown: true }],
  ])("%s is a fault only when a write reaches the property", async (_name, cause, config) => {
    expectEmulationFailure(new RegExp(`^.*${cause}.*$`));
    const own = one("odd", config as Document);
    expect((await put(own, "odd/a", { plain: "p" }, true)).status).toBe(201);
    const result = await put(own, "odd/b", { odd: "x" }, true);
    expect(result.status, JSON.stringify(result.body)).toBe(501);
    expect(result.provenance.some((entry) => entry.kind === "missing")).toBe(true);
  });
});
