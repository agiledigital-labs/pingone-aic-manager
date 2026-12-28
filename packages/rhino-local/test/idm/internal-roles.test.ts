/** Links from managed objects to `internal/role`, as the tenant answered on 2026-12-29 (docs/api/18, "Links from managed objects"). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator, type ConfigInput, type Document, type InternalRole, type ManagedType, type RestRequest } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { js } from "./fixtures.ts";

const S = { type: "string" };
const node = (extra: Document = {}): Document => ({ type: "relationship", validate: true, resourceCollection: [{ path: "internal/role", label: "Internal Role" }], ...extra });
const withHook = (event: string, role: string) => js(`if (object.name === '${event}') object.one = { _ref: 'internal/role/${role}' };`);
const thing = { name: "thing", schema: { properties: { name: S, one: node(), shown: node({ returnByDefault: true }), loose: node({ validate: false }),
  many: { type: "array", items: node() } }, required: ["name"] }, onCreate: withHook("create", "desk"), onUpdate: withHook("update", "openidm-reg") } as unknown as ManagedType;
const user = { name: "alpha_user", schema: { properties: { userName: S,
  authzRoles: { type: "array", returnByDefault: false, items: node({ reverseRelationship: true, reversePropertyName: "authzMembers" }) } } } } as unknown as ManagedType;
const DESK: InternalRole = { _id: "desk", _rev: "abc-7", name: "Service desk", description: "Operators", condition: null, privileges: [{ name: "p" }], temporalConstraints: [] };

let runner: RhinoRunner;
let emu: IdmEmulator;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });
const config = (more: Partial<ConfigInput> = {}): IdmConfig => new IdmConfig({ sync: { mappings: [] }, managed: { objects: [thing, user] },
  repo: { resourceMapping: { genericMapping: { "managed/*": {} } } }, internalRoles: [DESK], ...more });
beforeEach(() => { emu = new IdmEmulator(config(), runner); });

const role = (id: string): Document => ({ _ref: `internal/role/${id}` });
async function call(method: RestRequest["method"], path: string, body?: JsonValue, query: Document = {}, headers: Record<string, string> = {}) {
  const { status, body: answer } = await emu.request({ method, path: `managed/${path}`, query, headers, ...(body === undefined ? {} : { body }) });
  return { status, body: answer as Document };
}
const make = (path: string, body: Document) => call("PUT", path, body, {}, { "If-None-Match": "*" });
const patch = (path: string, operation: string, field: string, value: JsonValue) => call("PATCH", path, [{ operation, field, value }]);
const get = async (path: string, _fields: string): Promise<Document> => (await call("GET", path, undefined, { _fields })).body;
const refs = (value: unknown): unknown[] => (value as Document[]).map((one) => one._ref);
const message = ({ status, body }: { status: number; body: Document }) => [status, String(body.message).replaceAll("&#39;", "'")];
const absent = (id: string) => [400, `The referenced object 'internal/role/${id}', does not exist`];
const ONE = "thing/t1";
const USER = "alpha_user/00000000-0000-4000-8000-000000000001";

describe("a one-way link", () => {
  it("is written by a create and a PATCH, and shows what the role holds", async () => {
    const made = await make(ONE, { name: "x", one: role("desk"), shown: role("openidm-authorized"), many: [role("desk")] });
    expect(made).toMatchObject({ status: 201, body: { shown: role("openidm-authorized") } });
    expect(made.body).not.toHaveProperty("one");
    expect(await get(ONE, "one")).toMatchObject({ one: { _ref: "internal/role/desk", _refResourceCollection: "internal/role", _refResourceId: "desk" } });
    const { one } = await get(ONE, "one/*");
    expect(one).toMatchObject({ _id: "desk", name: "Service desk", description: "Operators", condition: null, privileges: null, temporalConstraints: null });
    expect(one).not.toHaveProperty("_refResourceRev");
    expect((await patch(ONE, "replace", "/one", role("openidm-reg"))).status).toBe(200);
    expect(await get(ONE, "one/*")).toMatchObject({ one: { name: "openidm-reg", description: "Anonymous access" } });
    expect((await patch(ONE, "add", "/many/-", role("openidm-admin"))).status).toBe(200);
    expect(refs((await get(ONE, "many")).many)).toEqual(["internal/role/desk", "internal/role/openidm-admin"]);
  });
  it.each([["create", "desk"], ["update", "openidm-reg"]])("is written by the %s hook", async (event, id) => {
    await make(ONE, { name: event === "create" ? "create" : "x" });
    if (event === "update") await patch(ONE, "replace", "/name", "update");
    expect(await get(ONE, "one")).toMatchObject({ one: role(id) });
  });
  it("is a resource of its own", async () => {
    await make(ONE, { name: "x" });
    const made = await call("POST", `${ONE}/many`, role("desk"), { _action: "create" });
    expect(made).toMatchObject({ status: 201, body: role("desk") });
    expect((await call("GET", `${ONE}/many`, undefined, { _queryFilter: "true", _fields: "*" })).body).toMatchObject({ resultCount: 1,
      result: [{ _refResourceRev: "abc-7", name: "Service desk", privileges: null }] });
    expect((await call("DELETE", `${ONE}/many/${String(made.body._id)}`)).status).toBe(200);
    expect(await get(ONE, "many")).toMatchObject({ many: [] });
  });
  it("is refused to a role the tenant does not have, but where validate is false", async () => {
    expect(message(await make(ONE, { name: "x", one: role("nope") }))).toEqual(absent("nope"));
    await make(ONE, { name: "x" });
    expect(message(await patch(ONE, "add", "/many/-", role("nope")))).toEqual(absent("nope"));
    expect(message(await patch(ONE, "replace", "/one", { _ref: "managed/thing/t1" }))).toEqual([400,
      "Relationship ref, 'managed/thing/t1', maps to an invalid collection of 'managed/thing', for field 'one' when it was expected to receive one of: '[internal/role]'"]);
    expect((await patch(ONE, "replace", "/loose", role("nope"))).status).toBe(200);
    expect(await get(ONE, "loose")).toMatchObject({ loose: role("nope") });
  });
});

describe("authzRoles", () => {
  beforeEach(async () => { await make(USER, { userName: "u1", authzRoles: [role("desk")] }); });
  it("shows the role's revision with its fields, and only that for one field", async () => {
    expect(await get(USER, "authzRoles/*")).toMatchObject({ authzRoles: [{ name: "Service desk", _refResourceRev: "abc-7" }] });
    const [link] = (await get(USER, "authzRoles/name")).authzRoles as Document[];
    expect(link).toMatchObject({ _refResourceRev: "abc-7" });
    expect(link).not.toHaveProperty("name");
    expect(await get(USER, "")).not.toHaveProperty("authzRoles");
  });
  it("moves the user's revision, and holds a role once", async () => {
    const before = (await get(USER, "userName"))._rev;
    await patch(USER, "add", "/authzRoles/-", role("openidm-reg"));
    expect((await get(USER, "userName"))._rev).not.toBe(before);
    expect(message(await patch(USER, "add", "/authzRoles/-", role("desk")))).toEqual([412, "Duplicate relationship specified in relationship collection."]);
    expect(message(await call("POST", `${USER}/authzRoles`, role("desk"), { _action: "create" }))).toEqual(
      [412, `Managed object 'managed/${USER}' has already been assigned relationship 'internal/role/desk'.`]);
  });
  it.each([['_ref eq "internal/role/desk"', 1], ['_refResourceId eq "desk"', 1], ['name eq "Service desk"', 1], ['_refResourceCollection eq "internal/role"', 2], ['name eq "x"', 0]])(
    "answers a query of its links by %s", async (_queryFilter, count) => {
      await patch(USER, "add", "/authzRoles/-", role("openidm-reg"));
      expect((await call("GET", `${USER}/authzRoles`, undefined, { _queryFilter })).body).toMatchObject({ resultCount: count });
    });
  it("is written from an IDM script, whose refusal it can catch", async () => {
    const source = `var P = 'managed/${USER}', out = {};
      openidm.patch(P, null, [{ operation: 'add', field: '/authzRoles/-', value: { _ref: 'internal/role/openidm-reg' } }]);
      out.count = openidm.read(P, null, ['authzRoles']).authzRoles.length;
      try { openidm.patch(P, null, [{ operation: 'add', field: '/authzRoles/-', value: { _ref: 'internal/role/nope' } }]); } catch (e) { out.error = String(e.javaException); }
      openidm.patch(P, null, [{ operation: 'replace', field: '/authzRoles', value: [] }]);
      out.left = openidm.read(P, null, ['authzRoles']).authzRoles.length;
      out;`;
    const result = await runner.eval({ engine: "idm", source }, { onCall: (one) => emu.onCall(one, false) });
    expect(result).toMatchObject({ outcome: "ok", value: { count: 2, left: 0,
      error: "org.forgerock.json.resource.BadRequestException: The referenced object 'internal/role/nope', does not exist" } });
  });
});

describe("the roles the test supplies", () => {
  it("are optional: without them the built-in ones are known, and another is a fault", async () => {
    emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [thing] } }), runner);
    expect((await make(ONE, { name: "x", one: role("platform-provisioning") })).status).toBe(201);
    expectEmulationFailure(/^idm-relationship\/write: .*internal\/role\/desk.*internalRoles.*$/);
    expect((await patch(ONE, "replace", "/one", role("desk"))).status).toBe(501);
  });
  it("do not make internal/role a resource", async () => {
    expectEmulationFailure("resource route: internal/role/desk");
    expect((await emu.request({ method: "GET", path: "internal/role/desk" })).status).toBe(501);
  });
  it.each<[string, unknown]>([["must be an array", {}], ["\\[0\\] must be a plain object", ["desk"]], ["_id must be", [{ name: "x" }]],
    ["name must be a string", [{ _id: "x", name: 1 }]], ["two internalRoles", [DESK, DESK]]])("are checked: %s", (error, internalRoles) => {
    expect(() => config({ internalRoles: internalRoles as InternalRole[] })).toThrow(new RegExp(error));
  });
});
