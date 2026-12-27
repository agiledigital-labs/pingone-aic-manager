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
  { pattern: "endpoint/peek", roles: authorized, methods: "read,action", actions: "*" },
];
// `required`, as the tenant's own schema has, so that the null a read answers for `preferences` may be written back.
const user: ManagedType = { name: "alpha_user", schema: { required: ["userName"], properties: {
  userName: { type: "string", userEditable: false }, givenName: { type: "string", userEditable: true }, sn: { type: "string", userEditable: true },
  mail: { type: "string" }, accountStatus: { type: "string", userEditable: false }, preferences: { type: "object", userEditable: true },
  seenBy: { type: "string" },
} }, onUpdate: js("object.seenBy = context.security ? context.security.authorization.component + '/' + context.security.authorization.id : 'nobody';") };
const open = js("({ who: context.security.authenticationId, roles: context.security.authorization.roles.length })");

const peek = js(`({ name: openidm.read("managed/alpha_user/${OTHER}").userName, method: request.method, action: request.action })`);

let runner: RhinoRunner;
let emu: IdmEmulator;
let token: string;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });
const start = async (configs: readonly AccessRule[] = rules): Promise<IdmEmulator> => {
  const made = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [user] }, endpoints: { open, peek }, access: { configs } }), runner);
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
    ["nothing but a slash", [replace("/")], false],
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
  it("wants _id in a PUT that changes something", async () => {
    await call("PATCH", ME, { body: [replace("/givenName")] });
    const { _rev, _id = ID, ...record } = (await call("GET", ME)).body;
    const put = (body: Document) => call("PUT", ME, { body, headers: { "If-Match": "*" } });
    expect((await put(record)).status).toBe(200);
    expect(await put({ ...record, givenName: "New" })).toMatchObject({ status: 400, body: { message: expect.stringMatching(/^Not Allowed on RDN: Entry fr-idm-uuid/) as string } });
    expect((await put({ ...record, _id, givenName: "New" })).status).toBe(200);
  });
  it("refuses an allowed PATCH whose If-Match is not the record's revision", async () => {
    expect((await call("PATCH", ME, { headers: { "If-Match": "stale" }, body: [replace("/givenName")] })).status).toBe(412);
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

  it("checks the body of ?_action=patch after it asks who may send it, an administrator's too", async () => {
    const send = (as: string | null, id: string, body: JsonValue) => call("POST", `managed/alpha_user/${id}`, { as, body, query: { _action: "patch" } });
    expect(await send(token, OTHER, {})).toEqual(DENIED);
    for (const as of [token, null]) expect(await send(as, ID, {})).toMatchObject({ status: 400, body: { message: expect.stringContaining("is not a JSON array of patch operations") as string } });
    expect((await send(null, OTHER, [replace("/userName", "new")])).body).toMatchObject({ userName: "new" });
    expect((await call("POST", "endpoint/peek", { query: { _action: "patch" }, body: {} })).body).toMatchObject({ method: "action", action: "patch" });
  });
  it("refuses a body that is no patch before it asks who may send it", async () => {
    for (const path of [ME, `managed/alpha_user/${OTHER}`]) {
      expect(await call("PATCH", path, { body: {} })).toMatchObject({ status: 400, body: { message: expect.stringContaining("is not a JSON array of patch operations") as string } });
      for (const op of [{ operation: "replace", value: "x" }, { operation: "nope", field: "/sn", value: "x" }])
        expect(await call("PATCH", path, { body: [op] })).toMatchObject({ status: 400, body: { message: expect.stringContaining("is not a valid JSON patch") as string } });
    }
  });
  it("answers a token without fr:idm:* and an id token with an empty body", async () => {
    for (const scope of ["openid", "fr:idm:other"]) expect(await call("GET", ME, { as: emu.endUserToken({ user: ID, scopes: [scope] }) })).toEqual({ status: 403, body: null, rawBody: "" });
    emu.refuseToken("id", "idToken");
    expect(await call("GET", ME, { as: "id" })).toEqual({ status: 401, body: null, rawBody: "" });
  });
  it("takes a caller for an administrator without a token, or with any while it has issued none", async () => {
    const other = `managed/alpha_user/${OTHER}`, refused = { status: 401, body: null, rawBody: "" };
    expect((await call("GET", other, { as: null })).status).toBe(200);
    expect(await call("GET", other, { as: "service" })).toEqual(refused);
    expect(await call("GET", other, { as: null, headers: { Authorization: "Basic bWU6cHc=" } })).toEqual(refused);
    emu = await start();
    expect((await call("GET", other, { as: "service" })).status).toBe(200);
  });
  it("gives a fork the tokens it had, and keeps the two apart after that", async () => {
    const fork = emu.fork();
    fork.refuseToken(token, "revoked");
    const later = fork.endUserToken({ user: ID });
    expect((await call("GET", ME)).status).toBe(200);
    expect((await call("GET", ME, { as: later })).status).toBe(401);
    emu = fork;
    expect((await call("GET", ME, { as: later })).status).toBe(200);
    expect((await call("GET", ME)).status).toBe(501);
    expectEmulationFailure(/^.*revoked.*$/s);
  });
  it("answers an expired token with an empty 401", async () => {
    let over = false;
    const as = emu.endUserToken({ user: ID, expired: () => over });
    expect((await call("GET", ME, { as })).status).toBe(200);
    over = true;
    expect(await call("GET", ME, { as })).toEqual({ status: 401, body: null, rawBody: "" });
  });
  it("does not check what a script asks for on the user's behalf", async () => {
    expect((await call("GET", "endpoint/peek")).body).toMatchObject({ name: "other" });
  });
  it("answers _meta and _notifications of the user's own record only", async () => {
    expect((await call("GET", `${ME}/_meta`)).status).not.toBe(403);
    expect(await call("GET", `managed/alpha_user/${OTHER}/_meta`)).toEqual(DENIED);
    expect(await call("GET", `managed/alpha_user/${OTHER}/_notifications`, { query: { _queryFilter: "true" } })).toEqual(DENIED);
  });
  it("knows no bind or unbind of a record", async () => {
    for (const as of [token, null]) for (const _action of ["bind", "unbind"])
      expect(await call("POST", ME, { as, query: { _action }, body: {} })).toMatchObject({ status: 400, body: { message: `Action ${_action} is not supported.` } });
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
  it("hold for every role with *, for a role given twice, and for the realm the token names", async () => {
    expect(await verdict(rule({ roles: "*" }))).toBe(200);
    expect((await call("GET", "endpoint/open", { as: emu.endUserToken({ user: ID, roles: [authorized] }) })).body.roles).toBe(1);
    const bravo = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ ...user, name: "bravo_user" }] }, access: { configs: own("bravo_user") } }), runner);
    await bravo.request({ method: "PUT", path: `managed/bravo_user/${ID}`, headers: { "If-None-Match": "*" }, body: { userName: "me" } });
    emu = bravo;
    expect((await call("GET", `managed/bravo_user/${ID}`, { as: emu.endUserToken({ user: ID, realm: "bravo" }) })).status).toBe(200);
  });
  it("fault on a helper that was not measured, only where it decides", async () => {
    expect(await verdict(rule({ customAuthz: "ownDataOnly() && isMyTask()" }))).toBe(403);
    expect(await verdict(rule({ customAuthz: "isMyTask()" }), "DELETE")).toBe(403);
    for (const customAuthz of ["isMyTask()", "ownDataOnly() || isMyTask()", "!(isMine() && false && isYours())", "onlyEditableManagedObjectProperties('alpha_user', ['mail'])"]) {
      expect(await verdict(rule({ customAuthz }))).toBe(501);
      expectEmulationFailure(/^idm-access\/custom-authz: .*$/s);
    }
  });
  it("fault on an action where a rule leaves its actions out", async () => {
    const { actions: _, ...silent } = rule({ methods: "action" });
    expect(await verdict(silent as AccessRule, "POST", { query: { _action: "other" } })).toBe(501);
    expectEmulationFailure(/^idm-access\/.*$/s);
  });
  it("say in the evidence that a refused user's roles were not given", async () => {
    const said = async (more: Partial<EndUser>) => JSON.stringify((await emu.request({ method: "GET", path: `managed/alpha_user/${OTHER}`, headers: { Authorization: `Bearer ${emu.endUserToken({ user: ID, ...more })}` } })).provenance).includes("authzRoles");
    expect(await said({})).toBe(true);
    expect(await said({ roles: [] })).toBe(false);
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

describe("a PUT without _id that changes the record", () => {
  const types = ["alpha_user", "bravo_organization", "alpha_role", "alpha_assignment", "widget"];
  const make = async (): Promise<IdmEmulator> => {
    const made = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: types.map((name) => ({ name, schema: { properties: { name: { type: "string" } } } })) } }), runner);
    for (const type of types) expect((await made.request({ method: "PUT", path: `managed/${type}/${ID}`, headers: { "If-None-Match": "*" }, body: { name: "a" } })).status).toBe(201);
    return made;
  };
  it.each([["alpha_user", "fr-idm-uuid", "ou=user,o=alpha"], ["bravo_organization", "uid", "ou=organization,o=bravo"], ["alpha_role", undefined, ""]])("%s", async (type, name, at) => {
    const made = await make(), path = `managed/${type}/${ID}`;
    const { status, body } = await made.request({ method: "PUT", path, body: { name: "b" } });
    if (name === undefined) { expect(status).toBe(200); return; }
    const message = `Not Allowed on RDN: Entry ${name}=${ID},${at},o=root,ou=identities cannot be modified because the change to attribute ${name} would have removed a value used in the RDN`;
    expect({ status, body }).toMatchObject({ status: 400, body: { message: message.replace(/=/g, "&#61;") } });
    const script = await runner.eval({ engine: "idm", source: `var said; try { openidm.update("${path}", null, { name: "b" }); } catch (e) { said = e.message; } ({ said: said, same: openidm.update("${path}", null, { name: "a" }).name })` }, { onCall: made.onCall });
    expect(script).toMatchObject({ outcome: "ok", value: { said: expect.stringContaining("Not Allowed on RDN") as string, same: "a" } });
    expect((await made.request({ method: "PUT", path, body: { _id: ID, name: "b" } })).status).toBe(200);
  });
  it("is a guess, and says so, for a type it was not tried on", async () => {
    const made = await make(), guess = "has no _id in its body is taken";
    for (const [type, said] of [["alpha_role", false], ["alpha_assignment", true], ["widget", true]] as const) {
      const { status, provenance } = await made.request({ method: "PUT", path: `managed/${type}/${ID}`, body: { name: "b" } });
      expect([status, JSON.stringify(provenance).includes(guess)]).toEqual([200, said]);
    }
  });
  it("with another record's _id is refused for a user, and a guess for the rest", async () => {
    const made = await make();
    for (const name of ["a", "b"])
      expect(await made.request({ method: "PUT", path: `managed/alpha_user/${ID}`, body: { _id: OTHER, name } })).toMatchObject({ status: 403, body: { message: "Policy validation failed",
        detail: { result: false, failedPolicyRequirements: [{ policyRequirements: [{ policyRequirement: "VALID_USERNAME" }], property: "userName" }] } } });
    expect((await made.request({ method: "GET", path: `managed/alpha_user/${ID}` })).body).toMatchObject({ name: "a" });
    const { status, provenance } = await made.request({ method: "PUT", path: `managed/bravo_organization/${ID}`, body: { _id: OTHER, name: "b" } });
    expect([status, JSON.stringify(provenance).includes("another _id in the body")]).toEqual([200, true]);
  });
  it("faults with another record's _id and another userName", async () => {
    expect((await emu.request({ method: "PUT", path: ME, body: { _id: OTHER, userName: "free" } })).status).toBe(501);
    expectEmulationFailure(/^.*another _id in its body and another userName.*$/s);
  });
  it("says that a null _id was tried on a user only", async () => {
    const made = await make();
    for (const [type, said] of [["alpha_user", false], ["bravo_organization", true]] as const) {
      const { status, provenance } = await made.request({ method: "PUT", path: `managed/${type}/${ID}`, body: { _id: null, name: "b" } });
      expect([status, JSON.stringify(provenance).includes("a null _id, or one")]).toEqual([400, said]);
    }
  });
  it("with a null _id is one without", async () => {
    const made = await make();
    for (const [name, status] of [["a", 200], ["b", 400]] as const)
      expect((await made.request({ method: "PUT", path: `managed/alpha_user/${ID}`, body: { _id: null, name } })).status).toBe(status);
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
