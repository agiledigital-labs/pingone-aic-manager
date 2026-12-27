/** An end user's token against config/access, as the tenant answered on 2026-12-27 (docs/api/19-config-access.md, "An end user's token"). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator, readExportedIdm, type AccessRule, type Document, type EndUser, type ManagedType, type RestRequest } from "../../src/idm/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { js } from "./fixtures.ts";

/** AIC takes only a UUID for a user's id. */
const ID = "a1b2c3d4-0000-4000-8000-000000000001";
const OTHER = "a1b2c3d4-0000-4000-8000-000000000002";
const authorized = "internal/role/openidm-authorized";
const own = (type: string): AccessRule[] => [
  { pattern: `managed/${type}/*`, roles: authorized, methods: "read,delete", actions: "", customAuthz: "ownDataOnly()" },
  { pattern: `managed/${type}/*`, roles: authorized, methods: "update,patch,action", actions: "patch", customAuthz: `ownDataOnly() && onlyEditableManagedObjectProperties('${type}', [])` },
  { pattern: `managed/${type}/*`, roles: authorized, methods: "read,query", actions: "*", customAuthz: "ownRelationshipCollection(['_meta','_notifications'])" },
];
const rules: AccessRule[] = [
  { pattern: "info/*", roles: "*", methods: "read", actions: "*" },
  { pattern: "*", roles: "internal/role/openidm-admin", methods: "*", actions: "*" },
  { pattern: "*", roles: authorized, methods: "read,action,delete", actions: "bind,unbind", customAuthz: "ownDataOnly()" },
  { pattern: "*", roles: authorized, methods: "update,patch,action", actions: "patch", customAuthz: "ownDataOnly() && onlyEditableManagedObjectProperties('user', [])" },
  ...own("alpha_user"),
  { pattern: "endpoint/open", roles: authorized, methods: "read", actions: "*" },
];
// `required`, as the tenant's own schema has, so that the null a read answers for `preferences` may be written back.
const user: ManagedType = { name: "alpha_user", schema: { required: ["userName"], properties: {
  userName: { type: "string", userEditable: false }, givenName: { type: "string", userEditable: true }, sn: { type: "string", userEditable: true },
  mail: { type: "string" }, accountStatus: { type: "string", userEditable: false }, preferences: { type: "object", userEditable: true },
  seenBy: { type: "string" },
} }, onUpdate: js("object.seenBy = context.security ? context.security.authorization.component + '/' + context.security.authorization.id : 'nobody';") };
const open = js("({ who: context.security.authenticationId, roles: context.security.authorization.roles.length })");

let runner: RhinoRunner;
let emu: IdmEmulator;
let token: string;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });
const start = async (configs: readonly AccessRule[] = rules): Promise<IdmEmulator> => {
  const made = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [user] }, endpoints: { open }, access: { configs } }), runner);
  for (const [id, userName] of [[ID, "me"], [OTHER, "other"]] as const) {
    const { status, body } = await made.request({ method: "PUT", path: `managed/alpha_user/${id}`, headers: { "If-None-Match": "*" },
      body: { userName, givenName: "G", sn: "S", mail: `${userName}@example.com`, accountStatus: "active" } });
    expect(status, JSON.stringify(body)).toBe(201);
  }
  return made;
};
beforeEach(async () => { emu = await start(); token = emu.endUserToken({ user: ID }); });

type Extra = { query?: Record<string, JsonValue>; headers?: Record<string, string>; body?: JsonValue; as?: string | null };
async function call(method: RestRequest["method"], path: string, { query, headers, body, as = token }: Extra = {}) {
  const answer = await emu.request({ method, path, ...(query && { query }), ...(body !== undefined && { body }),
    headers: { ...(as !== null && { Authorization: `Bearer ${as}` }), ...headers } });
  return { status: answer.status, body: answer.body as Document, rawBody: answer.rawBody };
}
const DENIED = { status: 403, body: { code: 403, reason: "Forbidden", message: "Access denied" }, rawBody: undefined };
const ME = `managed/alpha_user/${ID}`;
const replace = (field: string, value: JsonValue = "x"): Document => ({ operation: "replace", field, value });

describe("the user's own record", () => {
  it("refuses a PATCH of userName, which is not userEditable, and leaves it as it was", async () => {
    expect(await call("PATCH", ME, { body: [replace("/userName", "new")] })).toEqual(DENIED);
    expect((await call("GET", ME, { as: null })).body.userName).toBe("me");
    expect((await call("PATCH", ME, { as: null, body: [replace("/userName", "new")] })).status).toBe(200);
  });
  it.each<[string, Document[], boolean]>([
    ["an editable property", [replace("/givenName")], true],
    ["one without its slash", [replace("givenName")], true],
    ["below an editable property", [replace("/preferences/anything", true)], true],
    ["removing one", [{ operation: "remove", field: "/givenName" }], true],
    ["no operation", [], true],
    ["one that is not", [replace("/accountStatus", "active")], false],
    ["one the schema does not flag", [replace("/mail")], false],
    ["an editable one with one that is not", [replace("/givenName"), replace("/mail")], false],
    ["an unknown one", [replace("/nope")], false],
    ["the id", [replace("/_id")], false],
    ["the whole record", [replace("")], false],
  ])("PATCH of %s", async (_what, body, allowed) => {
    expect((await call("PATCH", ME, { body })).status).toBe(allowed ? 200 : 403);
    expect((await call("POST", ME, { body, query: { _action: "patch" } })).status).toBe(allowed ? 200 : 403);
    expect((await call("POST", ME, { body, headers: { "x-http-method-override": "PATCH" } })).status).toBe(allowed ? 200 : 403);
  });
  it("reads and deletes it, after which the token gets a 500", async () => {
    expect((await call("GET", `/openidm/${ME}/`)).body.userName).toBe("me");
    expect((await call("GET", ME, { query: { _fields: "sn" } })).status).toBe(200);
    expect((await call("DELETE", ME)).status).toBe(200);
    expect(await call("GET", ME)).toMatchObject({ status: 500, body: { message: "Access Denied" } });
  });
  it("PUTs it with If-Match only, and only editable properties may differ", async () => {
    // The hook's own property is in the record before it is read, so that a write leaves it as it is.
    await call("PATCH", ME, { body: [replace("/givenName")] });
    const { _rev, ...record } = (await call("GET", ME)).body;
    const put = async (body: Document, headers: Record<string, string> = { "If-Match": "*" }) => (await call("PUT", ME, { body, headers })).status;
    expect(await put(record, {})).toBe(403);
    expect(await put({ ...record, _rev: "stale" }, {})).toBe(403);
    expect(await put(record)).toBe(200);
    expect(await put({ ...record, givenName: "New" })).toBe(200);
    expect(await put({ ...record, userName: "new" })).toBe(403);
    expect(await put({ ...record, unknown: "x" })).toBe(403);
    expect((await call("GET", ME)).body).toMatchObject({ userName: "me", givenName: "New" });
  });
  it("tells a hook and an endpoint who is calling", async () => {
    await call("PATCH", ME, { body: [replace("/givenName")] });
    expect((await call("GET", ME)).body.seenBy).toBe(ME);
    expect((await call("GET", "endpoint/open")).body).toMatchObject({ who: ID, roles: 1 });
  });
});

describe("anything else", () => {
  it.each<[RestRequest["method"], string, Extra?]>([
    ["GET", `managed/alpha_user/${OTHER}`], ["GET", `managed/alpha_user/${ID.toUpperCase()}`], ["GET", "managed/alpha_user/absent"], ["GET", "managed/nothing/me"], ["GET", "nowhere/at/all"],
    ["GET", "managed/alpha_user", { query: { _queryFilter: "true" } }], ["GET", ME, { query: { _queryFilter: "true" } }], ["GET", `${ME}/roles`], ["GET", `${ME}/_notifications/x`],
    ["PATCH", `managed/alpha_user/${OTHER}`, { body: [replace("/givenName")] }], ["PUT", `managed/alpha_user/${OTHER}`, { body: {}, headers: { "If-Match": "*" } }],
    ["POST", "managed/alpha_user", { query: { _action: "create" }, body: {} }], ["POST", "managed/alpha_user", { body: {} }], ["POST", ME, { query: { _action: "other" } }],
    ["POST", "endpoint/open", { query: { _action: "x" } }],
  ])("%s %s is refused before it is looked for", async (method, path, extra) => { expect(await call(method, path, extra)).toEqual(DENIED); });

  it("refuses a body that is no patch before it asks who may send it", async () => {
    for (const path of [ME, `managed/alpha_user/${OTHER}`]) {
      expect(await call("PATCH", path, { body: {} })).toMatchObject({ status: 400, body: { message: expect.stringContaining("is not a JSON array of patch operations") as string } });
      for (const op of [{ operation: "replace", value: "x" }, { operation: "nope", field: "/sn", value: "x" }])
        expect(await call("PATCH", path, { body: [op] })).toMatchObject({ status: 400, body: { message: expect.stringContaining("is not a valid JSON patch") as string } });
    }
  });
  it("answers a token without fr:idm:* and an id token with an empty body", async () => {
    expect(await call("GET", ME, { as: emu.endUserToken({ user: ID, scopes: ["openid"] }) })).toEqual({ status: 403, body: null, rawBody: "" });
    emu.refuseToken("id", "idToken");
    expect(await call("GET", ME, { as: "id" })).toEqual({ status: 401, body: null, rawBody: "" });
  });
  it("leaves a caller without one of its tokens alone, and a fork knows them", async () => {
    expect((await call("GET", `managed/alpha_user/${OTHER}`, { as: "service" })).status).toBe(200);
    emu = emu.fork();
    expect(await call("GET", `managed/alpha_user/${OTHER}`)).toEqual(DENIED);
  });
});

describe("rules", () => {
  const verdict = async (extra: AccessRule, method: RestRequest["method"] = "GET", options: Extra = {}, holder: Partial<EndUser> = {}) => {
    emu = await start([...rules, extra]);
    return (await call(method, `managed/alpha_user/${OTHER}`, { as: emu.endUserToken({ user: ID, ...holder }), ...options })).status;
  };
  const rule = (more: Partial<AccessRule> = {}): AccessRule => ({ pattern: "managed/alpha_user/*", roles: authorized, methods: "read", actions: "*", ...more });
  it("are a disjunction: a later one grants what an earlier one refuses", async () => {
    expect(await verdict(rule())).toBe(200);
    expect(await verdict(rule({ customAuthz: "false" }))).toBe(403);
    expect(await verdict(rule({ pattern: "managed/alpha_user" }))).toBe(403);
    expect(await verdict(rule({ pattern: "config/x, managed/*" }))).toBe(200);
    expect(await verdict(rule({ methods: "query, *" }))).toBe(200);
    expect(await verdict(rule({ excludePatterns: "managed/alpha_user/*2" }))).toBe(403);
  });
  it("go by the user's roles, and a role that no rule names may hold a privilege the emulator does not know", async () => {
    const staff = "internal/role/staff";
    expect(await verdict(rule({ roles: staff }))).toBe(403);
    expect(await verdict(rule({ roles: staff }), "GET", {}, { roles: [staff] })).toBe(200);
    expect(await verdict(rule({ roles: "internal/role/else" }), "GET", {}, { roles: [staff] })).toBe(501);
    expectEmulationFailure(/^idm-access\/privileges: .*$/s);
  });
  it("fault on a helper that was not measured, only where it decides", async () => {
    expect(await verdict(rule({ customAuthz: "ownDataOnly() && isMyTask()" }))).toBe(403);
    expect(await verdict(rule({ customAuthz: "isMyTask()" }), "DELETE")).toBe(403);
    for (const customAuthz of ["isMyTask()", "ownDataOnly() || isMyTask()", "onlyEditableManagedObjectProperties('alpha_user', ['mail'])"]) {
      expect(await verdict(rule({ customAuthz }))).toBe(501);
      expectEmulationFailure(/^idm-access\/custom-authz: .*$/s);
    }
  });
  it("must be supplied", async () => {
    emu = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [user] } }), runner);
    await emu.request({ method: "PUT", path: ME, headers: { "If-None-Match": "*" }, body: { userName: "me" } });
    expect((await call("GET", ME, { as: emu.endUserToken({ user: ID }) })).status).toBe(501);
    expectEmulationFailure(/^idm-access\/config: .*$/s);
  });
  it("are checked when the config is made", () => {
    const make = (configs: unknown) => () => new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] }, access: { configs } as never });
    expect(make({})).toThrow("access.configs must be an array");
    expect(make([{ pattern: "*", roles: "*" }])).toThrow("access.configs[0] needs a string methods");
    expect(make([{ ...rule(), actions: ["patch"] }])).toThrow("access.configs[0].actions must be a string");
  });
});

it("reads access-config/access.json from a checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "rhino-local-access-"));
  try {
    mkdirSync(join(root, "managed-objects"));
    expect(readExportedIdm(root)).not.toHaveProperty("access");
    mkdirSync(join(root, "access-config"));
    writeFileSync(join(root, "access-config", "access.json"), JSON.stringify({ _id: "access", configs: rules }));
    expect(readExportedIdm(root).access?.configs).toEqual(rules);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
