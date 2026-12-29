/** Exchanging a journey's session for tokens (measured 2026-12-27, docs/api/05-oauth2-oidc.md). */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, journeyHttp, type JourneyConfigInput, type JourneyOptions } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });

const ID = "00000000-0000-4000-8000-000000000001";
const text = { type: "string" };
const user = { name: "alpha_user", schema: { required: ["userName"], properties: { userName: { ...text, userEditable: false }, givenName: { ...text, userEditable: true }, description: text, city: text } } };
const access = { configs: [
  { pattern: "managed/alpha_user/*", roles: "internal/role/openidm-authorized", methods: "read", actions: "*", customAuthz: "ownDataOnly()" },
  { pattern: "managed/alpha_user/*", roles: "internal/role/openidm-authorized", methods: "update,patch,action", actions: "patch", customAuthz: "ownDataOnly() && onlyEditableManagedObjectProperties('alpha_user', [])" },
] };
const CB = "https://app.example.com/cb";
const inherited = (value: unknown) => ({ inherited: false, value });
type Settings = { client?: Record<string, unknown>; advanced?: Record<string, unknown>; overrides?: Record<string, unknown> };
const client = ({ client = {}, advanced = {}, overrides }: Settings = {}) => ({
  coreOAuth2ClientConfig: { clientType: inherited("Confidential"), status: inherited("Active"), redirectionUris: inherited([CB]), scopes: inherited(["openid", "profile|Your profile", "fr:idm:*", "extra"]),
    defaultScopes: inherited([]), accessTokenLifetime: inherited(3600), authorizationCodeLifetime: inherited(120), userpassword: null, ...client },
  advancedOAuth2ClientConfig: { grantTypes: inherited(["authorization_code"]), responseTypes: inherited(["code"]), tokenEndpointAuthMethod: inherited("client_secret_post"), isConsentImplied: inherited(true), ...advanced },
  coreOpenIDClientConfig: { jwtTokenLifetime: inherited(3600) },
  ...(overrides ? { overrideOAuth2ClientConfig: overrides } : {}),
});
const script = (source: string, rest: object = {}) => ({ evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64"), ...rest });

type Setup = Settings & { claims?: string; atm?: string; journey?: string; options?: JourneyOptions; config?: Partial<JourneyConfigInput>; scripts?: JourneyConfigInput["scripts"] };
async function setup({ claims, atm, journey = "", options = {}, config = {}, scripts = {}, ...settings }: Setup = {}) {
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [user] }, access }), runner);
  expect(await idm.request({ method: "PUT", path: `managed/alpha_user/${ID}`, headers: { "If-None-Match": "*" }, body: { userName: "zed", givenName: "Zed", city: "Cit" } })).toMatchObject({ status: 201 });
  const passed: JourneyOptions = { cookieName: "sso", oauthSecrets: { app: "s3cret" }, ...options };
  const engine = new JourneyEmulator(new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } } } } },
    nodes: { ScriptedDecisionNode: { n: { script: "s", outcomes: ["true"] } } },
    scripts: { s: script(`nodeState.putShared("username", "zed"); action.goTo("true").putSessionProperty("tier", "gold"); ${journey}`),
      ...(claims === undefined ? {} : { claims: script(claims, { name: "claims", context: "OIDC_CLAIMS" }) }),
      ...(atm === undefined ? {} : { atm: script(atm, { name: "atm", context: "OAUTH2_ACCESS_TOKEN_MODIFICATION" }) }), ...scripts },
    oauthClients: { app: client(settings) },
    oauthProvider: { pluginsConfig: {
      oidcClaimsPluginType: "SCRIPTED", oidcClaimsScript: claims === undefined ? "[Empty]" : "claims",
      accessTokenModificationPluginType: "SCRIPTED", accessTokenModificationScript: atm === undefined ? "[Empty]" : "atm" } },
    ...config,
  }), runner, idm, passed);
  return { idm, engine, passed, session: await login(engine) };
}
async function login(engine: JourneyEmulator): Promise<string> {
  const result = await engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body: {} });
  expect(result).toMatchObject({ status: 200 });
  return (result.body as { tokenId: string }).tokenId;
}
it("runs its scripts with the options it was made with, whatever their object is changed to later", async () => {
  const { engine, passed, session } = await setup({ claims: `({ values: { esv: systemEnv.getProperty("esv.late") } });` });
  passed.esvUndeclared = "absent";
  expect(await engine.exchangeSession(session, { clientId: "app", scopes: ["openid"] })).toMatchObject({ status: 501 });
  expectEmulationFailure(/^.*esv\.late.*$/s);
});
const AT = "/am/oauth2/realms/root/realms/alpha";
const without = (form: Record<string, string | undefined>) => Object.fromEntries(Object.entries(form).filter((entry): entry is [string, string] => entry[1] !== undefined));
async function authorize(engine: JourneyEmulator, session: string | undefined, over: Record<string, string | undefined> = {}) {
  const result = await engine.requestOAuth({ method: "POST", path: `${AT}/authorize`, ...(session === undefined ? {} : { cookies: { sso: session } }),
    form: without({ client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid", state: "s1", decision: "allow", csrf: session, ...over }) });
  const at = result.headers?.location;
  return { ...result, at: at?.split("?")[0], params: at === undefined ? {} : Object.fromEntries(new URL(at).searchParams) as Record<string, string> };
}
const token = (engine: JourneyEmulator, code: string | undefined, over: Record<string, string | undefined> = {}, headers?: Record<string, string[]>) =>
  engine.requestOAuth({ method: "POST", path: `${AT}/access_token`, ...(headers ? { headers } : {}),
    form: without({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: "app", client_secret: "s3cret", ...over }) });
const userinfo = (engine: JourneyEmulator, bearer?: string) =>
  engine.requestOAuth({ method: "GET", path: `${AT}/userinfo`, ...(bearer === undefined ? {} : { headers: { authorization: [`Bearer ${bearer}`] } }) });
const claimsOf = (jwt: unknown) => JSON.parse(Buffer.from(String(jwt).split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
const half = (value: string) => createHash("sha256").update(value).digest().subarray(0, 16).toString("base64url");
const scopes = ["openid"];

describe("the client's cases", () => {
  it("puts a claims script's claim in the id token", async () => {
    const { engine, session } = await setup({ claims: `
      ({ values: { sub: String(identity.getName()), tier: session.getProperty("tier"), given: String(identity.getAttributeValues("givenName").get(0)) } });` });
    const result = await engine.exchangeSession(session, { clientId: "app", scopes });
    expect(result).toMatchObject({ status: 200, idToken: { sub: ID, tier: "gold", given: "Zed", aud: "app", realm: "/alpha" }, accessToken: { sub: ID, client_id: "app", scope: ["openid"] } });
    expect(result.idToken).not.toHaveProperty("subname");
  });

  it("writes the user from the claims script, with session properties", async () => {
    const { engine, idm, session } = await setup({ claims: `
      openidm.patch("managed/alpha_user/" + claims.sub, null, [{ operation: "replace", field: "/description", value: "tier " + session.getProperty("tier") }]);
      ({ values: claims });` });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 200 });
    expect((await idm.request({ method: "GET", path: `managed/alpha_user/${ID}` })).body).toMatchObject({ description: "tier gold" });
  });

  it("gives an access token IDM refuses once it has expired, and faults on once its code was used again", async () => {
    let now = 1_800_000_000n;
    const { engine, idm, session } = await setup({ options: { now: () => now * 1_000_000_000n } });
    const read = (bearer: string) => idm.request({ method: "GET", path: `managed/alpha_user/${ID}`, headers: { Authorization: `Bearer ${bearer}` } });
    const { params } = await authorize(engine, session, { scope: "fr:idm:*" });
    const { access_token } = (await token(engine, params.code)).body as Record<string, string>;
    const later = (await engine.exchangeSession(session, { clientId: "app", scopes: ["fr:idm:*"] })).body as Record<string, string>;
    expect(await read(access_token!)).toMatchObject({ status: 200 });
    await token(engine, params.code);
    expect(await read(access_token!)).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*revoked.*$/s);
    now += 3600n;
    expect(await read(later.access_token!)).toMatchObject({ status: 401, body: null });
  });

  it("gives an access token IDM takes as the user's own", async () => {
    const { engine, idm, session } = await setup();
    const result = await engine.exchangeSession(session, { clientId: "app", scopes: ["openid", "fr:idm:*"] });
    const { access_token, id_token } = result.body as Record<string, string>;
    const patch = (bearer: string, field: string) => idm.request({ method: "PATCH", path: `managed/alpha_user/${ID}`, headers: { Authorization: `Bearer ${bearer}` }, body: [{ operation: "replace", field, value: "new" }] });
    expect(await patch(access_token!, "/userName")).toMatchObject({ status: 403, body: { message: "Access denied" } });
    expect(await patch(access_token!, "/givenName")).toMatchObject({ status: 200 });
    expect(await patch(id_token!, "/givenName")).toMatchObject({ status: 401 });
  });
});

describe("authorize", () => {
  it.each(["GET", "POST"] as const)("answers a %s with a code for the session", async (method) => {
    const { engine, session } = await setup();
    const query = { client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid", state: "s1" };
    const result = await engine.requestOAuth({ method, path: "/am/oauth2/alpha/authorize", cookies: { sso: session },
      ...(method === "GET" ? { query } : { form: { ...query, decision: "allow", csrf: session } }) });
    const params = [...new URL(result.headers!.location!).searchParams];
    expect(result.status).toBe(302);
    expect(params.map(([key]) => key)).toEqual(["code", "iss", "state", "client_id"]);
    expect(Object.fromEntries(params)).toMatchObject({ iss: "https://tenant.example.com:443/am/oauth2/realms/root/realms/alpha", state: "s1", client_id: "app" });
  });

  it.each<[string, Record<string, string | undefined>, string, string]>([
    ["no scope", { scope: undefined }, "invalid_scope", "No scope requested and no default scope configured"],
    ["an unknown scope", { scope: "openid nope" }, "invalid_scope", "Unknown/invalid scope(s)"],
    ["no decision", { decision: undefined }, "access_denied", "Resource Owner did not authorize the request"],
    ["a denial", { decision: "deny" }, "access_denied", "Resource Owner did not authorize the request"],
    ["another response type", { response_type: "device_code" }, "unsupported_response_type", "Client does not support this response type."],
    ["an unknown response type, whatever else is wrong", { response_type: "code zz", csrf: "zz", decision: "deny", scope: "nope" }, "unsupported_response_type", "Response type is not supported."],
  ])("sends %s back to the redirect URI", async (_, over, error, error_description) => {
    const { engine, session } = await setup();
    const result = await authorize(engine, session, over);
    expect(result).toMatchObject({ status: 302, at: CB, params: { error, error_description, state: "s1" } });
    expect(Object.keys(result.params)).toEqual(["error_description", "iss", "state", "error"]);
  });

  it.each<[string, Record<string, string | undefined>, object]>([
    ["an unknown client", { client_id: "nobody", csrf: "zz" }, { description: "Client authentication failed", message: "invalid_client" }],
    ["an unregistered redirect URI", { redirect_uri: "https://other.example.com/", csrf: "zz" }, { description: "The redirection URI provided does not match a pre-registered value.", message: "redirect_uri_mismatch" }],
    ["no csrf", { csrf: undefined }, { message: "bad_request" }],
    ["another csrf", { csrf: "zz" }, { message: "bad_request" }],
  ])("shows an error page for %s", async (_, over, error) => {
    const { engine, session } = await setup();
    const result = await authorize(engine, session, over);
    expect(result).toMatchObject({ status: 400, headers: { "content-type": expect.stringContaining("text/html") as string } });
    expect(result.rawBody).toContain(`"error":${JSON.stringify(error)}`);
  });

  it.each<[string, string[], RegExp | string]>([
    ["code code", ["code"], /cb\?code=/], ["code ", ["code"], /cb\?code=/],
    [" code", ["code"], /cb\?error_description=Response%20type%20is%20not%20supported\./], [" ", ["code"], /cb\?error_description=Response%20type%20is%20not%20supported\./],
    ["code  id_token", ["code id_token"], /cb#error_description=Response%20type%20is%20not%20supported\./],
    ["code id_token", ["code"], /cb#error_description=Client%20does%20not%20support/],
    ["id_token code id_token", ["code id_token"], "authorize response_type: id_token code id_token"],
  ])("takes response_type=%j as a set of words for a client with %j", async (response_type, responseTypes, wanted) => {
    const { engine, session } = await setup({ advanced: { responseTypes: inherited(responseTypes) } });
    const { status, headers } = await authorize(engine, session, { response_type });
    if (wanted instanceof RegExp) return expect(headers?.location).toMatch(wanted);
    expect(status).toBe(501);
    expectEmulationFailure(wanted);
  });

  it.each<[string, string, string, string]>([
    ["https://app.example.com", "?code=", "?error", "#error"],
    ["https://app.example.com/cb?a=b%20c'd", "&code=", "&error", "#error"],
    ["https://app.example.com/cb?", "&code=", "?error", "#error"],
  ])("leaves the redirect URI %s as it is registered", async (redirect_uri, code, error, fragment) => {
    const { engine, session } = await setup({ client: { redirectionUris: inherited([redirect_uri]) } });
    const to = async (over: Record<string, string>) => (await authorize(engine, session, { redirect_uri, ...over })).headers!.location!;
    const bare = redirect_uri.replace(/\?$/, "");
    expect((await to({})).startsWith(redirect_uri + code)).toBe(true);
    expect((await to({ scope: "nope" })).startsWith(bare + error)).toBe(true);
    expect((await to({ response_type: "token" })).startsWith(bare + fragment)).toBe(true);
  });

  it("never matches a redirect URI with a fragment", async () => {
    const redirect_uri = `${CB}#frag`, { engine, session } = await setup({ client: { redirectionUris: inherited([redirect_uri]) } });
    expect((await authorize(engine, session, { redirect_uri })).rawBody).toContain('"message":"redirect_uri_mismatch"');
  });

  it.each<[string, string]>([["token", "Client does not support this response type."], ["code id_token", "Client does not support this response type."], ["token zz", "Response type is not supported."]])(
    "answers response_type=%s in the fragment, encoded as an error is", async (response_type, description) => {
      const { engine, session } = await setup();
      const { headers } = await authorize(engine, session, { response_type, state: "a b+c&d/e:f?g=h'(~*)é%,;@!$" });
      expect(headers?.location).toBe(`${CB}#error_description=${description.replaceAll(" ", "%20")}&iss=https://tenant.example.com:443/am/oauth2/realms/root/realms/alpha`
        + "&state=a%20b%2Bc%26d/e:f?g%3Dh'(~*)%C3%A9%25,;@!$&error=unsupported_response_type");
    });

  it.each([undefined, ""])("refuses response_type %o by method", async (response_type) => {
    const { engine, session } = await setup();
    const query = { client_id: "app", redirect_uri: CB, scope: "openid", ...(response_type === undefined ? {} : { response_type }) };
    expect((await engine.requestOAuth({ method: "GET", path: `${AT}/authorize`, query })).headers?.location).toMatch(/cb\?error_description=Missing%20parameter,%20'response_type'&iss=.*&error=invalid_request$/);
    const result = await authorize(engine, session, { response_type, csrf: "zz" });
    expect(result.status).toBe(500);
    expect(result.rawBody).toContain(`"error":${JSON.stringify({ description: "Missing parameter, 'response_type'", message: "server_error" })}`);
  });

  it("wants the csrf before it looks at the scope", async () => {
    const { engine, session } = await setup();
    expect(await authorize(engine, session, { csrf: undefined, scope: "nope" })).toMatchObject({ status: 400 });
    expect(await authorize(engine, undefined, { scope: "nope" })).toMatchObject({ at: "https://tenant.example.com:443/am/UI/Login" });
  });

  const get = (engine: JourneyEmulator, session: string, extra: Record<string, string> = {}) =>
    engine.requestOAuth({ method: "GET", path: `${AT}/authorize`, cookies: { sso: session }, query: { client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid", ...extra } });
  it.each([{ decision: "deny" }, { csrf: "x" }])("ignores %o on a GET", async (extra) => {
    const { engine, session } = await setup();
    expect((await get(engine, session, extra)).headers?.location).toContain("?code=");
  });

  it.each([[true, false, true], [false, true, false], [undefined, true, true], [undefined, false, false]] as const)("with the client's clientsCanSkipConsent %s and the realm's %s, skips the consent page: %s", async (own, realm, skips) => {
    const { engine, session } = await setup({ overrides: { providerOverridesEnabled: own !== undefined, clientsCanSkipConsent: own ?? !realm },
      config: { oauthProvider: { pluginsConfig: {}, consent: { clientsCanSkipConsent: realm } } } });
    expect(await get(engine, session)).toMatchObject({ status: skips ? 302 : 501 });
    if (!skips) expectEmulationFailure(/^the consent page.*$/s);
  });

  it("says when it guesses which of two faults AM names", async () => {
    const { engine, session } = await setup();
    const guessed = (result: { provenance: unknown }) => JSON.stringify(result.provenance).includes("which of two things wrong");
    for (const csrf of ["zz", undefined]) for (const over of [{ scope: "nope" }, { decision: "deny" }]) {
      const refused = await authorize(engine, session, { ...over, csrf });
      expect([refused.status, guessed(refused)]).toEqual([400, false]);
    }
    const denied = await authorize(engine, session, { scope: "nope", decision: "deny" });
    expect([denied.params.error, guessed(denied)]).toEqual(["access_denied", false]);
    for (const [over, guess] of [[{ redirect_uri: "https://other.example.com/" }, false], [{ redirect_uri: "https://other.example.com/", code_verifier: "wrong" }, true]] as const) {
      const { params } = await authorize(engine, session, { code_challenge: "right" });
      const first = await token(engine, params.code, { code_verifier: "right", ...over });
      expect(first).toMatchObject({ status: 400, body: { error: "redirect_uri_mismatch" } });
      expect(guessed(first)).toBe(guess);
    }
  });

  it("goes to the login page without a live session", async () => {
    const { engine } = await setup();
    for (const cookie of [undefined, "nonsense"])
      expect(await authorize(engine, cookie)).toMatchObject({ status: 302, at: "https://tenant.example.com:443/am/UI/Login",
        params: { realm: "/alpha", goto: "https://tenant.example.com:443/am/oauth2/realms/root/realms/alpha/authorize" } });
  });

  it.each<[string, Record<string, string>]>([["prompt", { prompt: "none" }], ["max_age", { max_age: "60" }], ["claims", { claims: "{}" }]])("faults on the parameter %s", async (name, over) => {
    const { engine, session } = await setup();
    expect(await authorize(engine, session, over)).toMatchObject({ status: 501 });
    expectEmulationFailure(`OAuth2 authorize parameter: ${name}`);
  });
});

describe("access_token", () => {
  it("has the claims of each token", async () => {
    const { engine, session } = await setup({ options: { now: () => 1_800_000_000_123_000_000n } });
    const { params } = await authorize(engine, session, { nonce: "n1", scope: "extra openid" });
    const { status, body } = await token(engine, params.code) as { status: number; body: Record<string, JsonValue> };
    expect(status).toBe(200);
    expect(body).toEqual({ access_token: expect.any(String) as string, scope: "extra openid", id_token: expect.any(String) as string, token_type: "Bearer", expires_in: 3599, nonce: "n1" });
    const iss = "https://tenant.example.com:443/am/oauth2/realms/root/realms/alpha", iat = 1_800_000_000;
    const any = (length: number) => expect.stringMatching(new RegExp(`^.{${length}}$`)) as string;
    expect(claimsOf(body.id_token)).toEqual({
      at_hash: half(String(body.access_token)), sub: ID, auditTrackingId: any(44), subname: ID, iss, tokenName: "id_token", nonce: "n1", sid: any(44), aud: "app", c_hash: half(params.code!), acr: "0",
      "org.forgerock.openidconnect.ops": any(44), s_hash: half("s1"), azp: "app", auth_time: iat, realm: "/alpha", exp: iat + 3600, tokenType: "JWTToken", iat });
    expect(claimsOf(body.access_token)).toEqual({
      sub: ID, cts: "OAUTH2_STATELESS_GRANT", auth_level: 0, auditTrackingId: any(44), subname: ID, iss, tokenName: "access_token", token_type: "Bearer", authGrantId: any(27), nonce: "n1", client_id: "app",
      aud: "app", nbf: iat, grant_type: "authorization_code", scope: ["extra", "openid"], auth_time: iat, realm: "/alpha", exp: iat + 3600, iat, expires_in: 3600, jti: any(27) });
  });

  it("runs the claims script for the openid scope only", async () => {
    const { engine, session } = await setup({ claims: `throw "not run";` });
    const result = await engine.exchangeSession(session, { clientId: "app", scopes: ["extra"] });
    expect(result).toMatchObject({ status: 200, body: { scope: "extra" } });
    expect(result.idToken).toBeUndefined();
  });

  it("runs the access token script first, on the same session and user", async () => {
    const { engine, idm, session } = await setup({
      atm: `session.setProperty("seen", 7); identity.setAttribute("l", ["Rome"]); identity.store(); accessToken.setField("extra", session.getProperty("tier")); accessToken.setExpiryTime(accessToken.getExpiryTime() - 3000000);`,
      claims: `({ values: { seen: session.getProperty("seen"), none: session.getProperty("nope"), city: String(identity.getAttributeValues("l").get(0)) } });` });
    const result = await engine.exchangeSession(session, { clientId: "app", scopes });
    expect(result).toMatchObject({ status: 200, body: { expires_in: 599 }, accessToken: { extra: "gold" }, idToken: { sub: ID, subname: ID, seen: "7", city: "Rome" } });
    expect(result.idToken).not.toHaveProperty("none");
    expect((await idm.request({ method: "GET", path: `managed/alpha_user/${ID}` })).body).toMatchObject({ city: "Rome" });
  });

  it("keeps what a script sets on the session for the next exchange", async () => {
    const { engine, session } = await setup({ claims: `var n = Number(session.getProperty("n") || 0) + 1; session.setProperty("n", String(n)); if (n === 1) session.setProperty("AuthLevel", 9); ({ values: { n: n } });` });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ idToken: { n: 1 }, accessToken: { auth_level: 0 } });
    const fork = engine.fork();
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ idToken: { n: 2, acr: "0" }, accessToken: { auth_level: 9 } });
    expect(await fork.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ idToken: { n: 2 } });
  });

  it("keeps AM's own claims over a script's in the id token, and the script's at userinfo", async () => {
    const { engine, session } = await setup({ claims: `({ values: { acr: "mine", aud: "mine", iss: "mine", exp: 1, realm: "mine", auth_time: 1, azp: "mine", other: null } });` });
    const result = await engine.exchangeSession(session, { clientId: "app", scopes });
    const iat = result.idToken!.iat as number;
    expect(result.idToken).toMatchObject({ acr: "0", aud: "app", realm: "/alpha", azp: "app", iss: `https://tenant.example.com:443${AT}`, exp: iat + 3600 });
    expect(result.idToken!.auth_time).toBeGreaterThan(iat - 60);
    expect(await userinfo(engine, (result.body as Record<string, string>).access_token)).toMatchObject({ status: 200,
      body: { acr: "mine", aud: "mine", iss: "mine", exp: 1, realm: "mine", auth_time: 1, azp: "mine", other: null } });
  });

  describe("a client's overrideableOIDCClaims (measured 2026-12-29)", () => {
    const ALL = ["iss", "sub", "aud", "exp", "iat", "auth_time", "nonce", "acr", "azp", "at_hash", "c_hash", "s_hash", "realm", "tokenName", "tokenType", "auditTrackingId", "org.forgerock.openidconnect.ops", "jti", "nbf"];
    const exchange = async (values: string, list: string[] | undefined, on = true, over: Record<string, string> = { nonce: "n1", state: "s1" }) => {
      const { engine, session } = await setup({ claims: `({ values: ${values} });`, overrides: { providerOverridesEnabled: on, ...(list ? { overrideableOIDCClaims: list } : {}) } });
      const { params } = await authorize(engine, session, { nonce: undefined, state: undefined, ...over });
      const { status, body } = await token(engine, params.code);
      const { id_token, error, error_description } = body as Record<string, string>;
      return { status, error, description: error_description, claims: id_token === undefined ? {} : claimsOf(id_token) };
    };

    it("lets the script replace the claims it names, and no other", async () => {
      const values = `{ iss: "https://example.com", acr: "9", aud: ["app", "other"], exp: 4102444800.7, extra: 1 }`;
      const { claims } = await exchange(values, ["iss", "aud", "exp"]);
      expect(claims).toMatchObject({ iss: "https://example.com", aud: ["app", "other"], exp: 4102444800, acr: "0", extra: 1 });
      for (const [list, on] of [[["ISS", " aud", "Exp"], true], [[], true], [undefined, true], [["iss", "aud", "exp"], false]] as const)
        expect((await exchange(values, list && [...list], on)).claims).toMatchObject({ iss: `https://tenant.example.com:443${AT}`, aud: "app", acr: "0", extra: 1 });
    });

    it.each<[string, string, unknown]>([
      ["nonce", `"x"`, "x"], ["at_hash", "{ a: 1 }", { a: 1 }], ["c_hash", `"x"`, "x"], ["s_hash", `"x"`, "x"], ["azp", "7", 7], ["auth_time", `"5"`, "5"], ["realm", "5", 5], ["acr", `["1", "2"]`, ["1", "2"]],
      ["tokenName", `"x"`, "x"], ["tokenType", `"x"`, "x"], ["auditTrackingId", `"x"`, "x"], ["org.forgerock.openidconnect.ops", `"x"`, "x"], ["iat", "-1.5", -1], ["aud", `["one"]`, "one"], ["aud", `""`, ""], ["iss", `""`, ""],
    ])("takes %s %s only from the list", async (name, value, expected) => {
      expect((await exchange(`{ ${JSON.stringify(name)}: ${value} }`, ALL)).claims[name]).toEqual(expected);
      expect((await exchange(`{ ${JSON.stringify(name)}: ${value} }`, [])).claims[name]).not.toEqual(expected);
    });

    it("takes a claim AM does not write, or did not write in this token, whatever the list", async () => {
      expect((await exchange(`{ amr: ["pwd"], jti: "j", nbf: 5.9, sid: "s", nonce: "x", s_hash: "x", constructor: "c" }`, [], true, {})).claims).toMatchObject({ amr: ["pwd"], jti: "j", nbf: 5, sid: "s", nonce: "x", s_hash: "x", constructor: "c" });
    });

    it("leaves the response's nonce and userinfo as they were", async () => {
      const { engine, session } = await setup({ claims: `({ values: { nonce: "x", aud: ["one"], nbf: 5.9 } });`, overrides: { providerOverridesEnabled: true, overrideableOIDCClaims: ["nonce", "aud"] } });
      const { params } = await authorize(engine, session, { nonce: "n1" });
      const body = (await token(engine, params.code)).body as Record<string, string>;
      expect(claimsOf(body.id_token)).toMatchObject({ nonce: "x", aud: "one", nbf: 5 });
      expect(body.nonce).toBe("n1");
      expect((await userinfo(engine, body.access_token)).body).toMatchObject({ nonce: "x", aud: ["one"], nbf: 5.9 });
    });

    it("keeps AM's own claim over a null, and leaves aud out for an empty list", async () => {
      const { claims } = await exchange(`{ iss: null, sid: null, sub: null, subname: "p", exp: null, aud: [], jti: null }`, ALL);
      expect(claims).toMatchObject({ iss: `https://tenant.example.com:443${AT}`, sub: ID, subname: ID, sid: expect.any(String) as string, exp: expect.any(Number) as number });
      expect(claims).not.toHaveProperty("aud");
      expect(claims).not.toHaveProperty("jti");
    });

    const typed = (type: string, actual: string) => ({ status: 500, error: "server_error", description: `Value is not of the required type. Required, ${type}, actual, java.${actual}` });
    const empty = { status: 400, error: "invalid_client", description: "Subject Identifier must not be null." };
    it.each<[string, string[], object]>([
      ["{ iss: 5 }", ALL, typed("String", "lang.Double")],
      [`{ aud: ["a", 5] }`, ALL, typed("String", "lang.Double")],
      ["{ aud: { a: 1 } }", ALL, typed("String", "util.LinkedHashMap")],
      ["{ sub: [\"o\"] }", ALL, typed("String", "util.ArrayList")],
      [`{ exp: "4102444800" }`, ALL, typed("Date", "lang.String")],
      ["{ iat: true }", ALL, typed("Date", "lang.Boolean")],
      ["{ jti: 5 }", [], typed("String", "lang.Double")],
      [`{ jti: 5, nbf: "x" }`, [], typed("Date", "lang.String")],
      [`{ exp: "x", iss: 5 }`, ALL, typed("String", "lang.Double")],
      [`{ iat: "x", exp: true }`, ALL, typed("Date", "lang.Boolean")],
      ["{ aud: true, sub: 5 }", ALL, typed("String", "lang.Double")],
      [`{ sub: "", jti: 5 }`, [], empty],
    ])("refuses %s", async (values, list, expected) => {
      expect(await exchange(values, list)).toMatchObject(expected);
    });

    it("says which order of two refusals is assumed", async () => {
      const assumed = async (values: string) => {
        const { engine, session } = await setup({ claims: `({ values: ${values} });`, overrides: { providerOverridesEnabled: true, overrideableOIDCClaims: ALL } });
        const { params } = await authorize(engine, session);
        return JSON.stringify((await token(engine, params.code)).provenance).includes("RFC 7519's order");
      };
      expect(await assumed(`{ iss: 5, exp: "x" }`)).toBe(false);
      expect(await assumed(`{ iss: 5, sub: "" }`)).toBe(true);
    });

    it("keeps AM's own claim over a value of the wrong type for one the list does not name", async () => {
      expect(await exchange(`{ iss: 5, aud: true, sub: 5, subname: "p", exp: "x", iat: [] }`, [])).toMatchObject({ status: 200, claims: { iss: `https://tenant.example.com:443${AT}`, aud: "app", sub: ID, subname: ID } });
    });

    it("gives the realm's list to a client that has none", async () => {
      const { engine, session } = await setup({ claims: `({ values: { acr: "9" } });`, config: { oauthProvider: { coreOIDCConfig: { overrideableOIDCClaims: ["acr"] }, pluginsConfig: { oidcClaimsPluginType: "SCRIPTED", oidcClaimsScript: "claims" } } } });
      expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ idToken: { acr: "9" } });
    });
  });

  it("keeps a session's ops and sid from one exchange to the next, and no other session's", async () => {
    const { engine, session } = await setup();
    const of = async (token: string) => { const { idToken } = await engine.exchangeSession(token, { clientId: "app", scopes }); return [idToken!["org.forgerock.openidconnect.ops"], idToken!.sid]; };
    const first = await of(session), other = await of(await login(engine));
    expect(await of(session)).toEqual(first);
    expect(other[0]).not.toBe(first[0]);
    expect(other[1]).not.toBe(first[1]);
  });

  it("answers without a redirect_uri in either request, for a client that registers one", async () => {
    const { engine, session } = await setup({ claims: `({ values: { seen: Object.keys(requestProperties.requestParams).join() } });` });
    const { at, params } = await authorize(engine, session, { redirect_uri: undefined });
    expect(at).toBe(CB);
    const { status, body } = await token(engine, params.code, { redirect_uri: undefined });
    expect(status).toBe(200);
    expect(claimsOf((body as Record<string, string>).id_token).seen).toBe("code,grant_type,client_id");
  });

  it("shows the access token script the seconds left, and the lifetime as the claim", async () => {
    const { engine, session } = await setup({ client: { accessTokenLifetime: inherited(600) }, atm: `accessToken.setField("seen", accessToken.getField("expires_in") + " " + String(accessToken.getCustomFields()));` });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ body: { expires_in: 599 },
      accessToken: { expires_in: 600, seen: `600 { "subname": "${ID}", "expires_in": 599 }` } });
  });

  it("refuses another client's code", async () => {
    const { engine, session } = await setup({ config: { oauthClients: { app: client(), two: client() } }, options: { oauthSecrets: { app: "s3cret", two: "s3cret" } } });
    const { params } = await authorize(engine, session);
    expect(await token(engine, params.code, { client_id: "two" })).toMatchObject({ status: 400, body: { error: "invalid_grant", error_description: REFUSED } });
  });

  it("takes a code its parent gave on a fork, once on each", async () => {
    const { engine, session } = await setup();
    const { params } = await authorize(engine, session);
    const fork = engine.fork();
    const bearer = async (each: JourneyEmulator) => ((await token(each, params.code)).body as Record<string, string>).access_token;
    const mine = await bearer(engine), later = engine.fork();
    expect(await bearer(fork)).toEqual(expect.any(String));
    for (const each of [fork, later]) expect(await token(each, params.code)).toMatchObject({ status: 400 });
    expect(await userinfo(later, mine)).toMatchObject({ status: 401 });
    expect(await userinfo(engine, mine)).toMatchObject({ status: 200 });
  });

  it("gives both scripts the request, without the secret", async () => {
    const seen = `[requestProperties.requestUri, requestProperties.requestParams.get("grant_type").get(0), Object.keys(requestProperties.requestParams).join(), scopes.toString(), clientProperties.clientId].join(" ")`;
    const { engine, session } = await setup({ atm: `accessToken.setField("seen", ${seen}.toString());`, claims: `({ values: { seen: ${seen}.toString() } });` });
    const result = await engine.exchangeSession(session, { clientId: "app", scopes });
    const expected = `${AT}/access_token authorization_code code,grant_type,redirect_uri,client_id [openid] app`;
    expect(result).toMatchObject({ accessToken: { seen: expected }, idToken: { seen: expected } });
  });

  const REFUSED = "The provided access grant is invalid, expired, or revoked.";
  it.each<[string, Record<string, string | undefined>, number, string, string]>([
    ["an unknown code", { code: "nope" }, 400, "invalid_grant", REFUSED],
    ["no code", { code: undefined }, 400, "invalid_request", "Missing parameter, 'code'"],
    ["no redirect URI", { redirect_uri: undefined }, 400, "invalid_grant", REFUSED],
    ["another redirect URI", { redirect_uri: "https://other.example.com/" }, 400, "redirect_uri_mismatch", "The redirection URI provided does not match a pre-registered value."],
    ["a wrong secret", { client_secret: "nope" }, 400, "invalid_client", "Client authentication failed"],
    ["no secret", { client_secret: undefined }, 400, "invalid_client", "Client authentication failed"],
    ["an unknown client", { client_id: "nobody" }, 400, "invalid_client", "Client authentication failed"],
    ["no grant type", { grant_type: undefined }, 400, "invalid_request", "Grant type is not set"],
    ["an unknown grant type", { grant_type: "nope" }, 400, "unsupported_grant_type", "Unknown Grant Type"],
    ["a grant the client lacks", { grant_type: "client_credentials" }, 400, "unauthorized_client", "The authenticated client is not authorized to use this authorization grant type."],
  ])("refuses %s", async (_, over, status, error, error_description) => {
    const { engine, session } = await setup();
    const { params } = await authorize(engine, session);
    expect(await token(engine, params.code, over)).toMatchObject({ status, body: { error, error_description } });
  });

  it("refuses HTTP Basic from a client that posts its secret, and takes it from one that does not", async () => {
    const basic = { authorization: [`Basic ${Buffer.from("app:s3cret").toString("base64")}`] };
    const { engine, session } = await setup();
    const { params } = await authorize(engine, session);
    expect(await token(engine, params.code, { client_id: undefined, client_secret: undefined }, basic)).toMatchObject({ status: 401, body: { error: "invalid_client", error_description: "Invalid authentication method for accessing this endpoint." } });
    const other = await setup({ advanced: { tokenEndpointAuthMethod: "client_secret_basic" } });
    expect(await other.engine.exchangeSession(other.session, { clientId: "app", scopes })).toMatchObject({ status: 200, idToken: { sub: ID } });
  });

  it("revokes the access token when its code is used again", async () => {
    const { engine, session } = await setup();
    const { params } = await authorize(engine, session);
    const { access_token } = (await token(engine, params.code)).body as Record<string, string>;
    expect(await userinfo(engine, access_token)).toMatchObject({ status: 200, body: { sub: ID, subname: ID } });
    expect(await token(engine, params.code)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await userinfo(engine, access_token)).toMatchObject({ status: 401, body: { error: "invalid_token" } });
  });

  it("checks PKCE", async () => {
    const { engine, session } = await setup();
    const verifier = "v".repeat(43), S256 = createHash("sha256").update(verifier).digest("base64url");
    const exchange = async (challenge: Record<string, string>, code_verifier?: string) => token(engine, (await authorize(engine, session, challenge)).params.code, { code_verifier });
    expect(await exchange({ code_challenge: S256, code_challenge_method: "S256" }, verifier)).toMatchObject({ status: 200 });
    expect(await exchange({ code_challenge: verifier }, verifier)).toMatchObject({ status: 200 });
    expect(await exchange({ code_challenge: S256, code_challenge_method: "S256" }, "w".repeat(43))).toMatchObject({ status: 400, body: { error: "invalid_grant", error_description: REFUSED } });
    expect(await exchange({ code_challenge: verifier, code_challenge_method: "zz" }, verifier)).toMatchObject({ status: 400, body: { error: "invalid_request", error_description: "Invalid code challenge method specified." } });
    expect(await exchange({ code_challenge_method: "S256" })).toMatchObject({ status: 200 });
    expect(await exchange({}, verifier)).toMatchObject({ status: 400, body: { error: "invalid_grant", error_description: REFUSED } });
    expect(await exchange({ code_challenge: verifier })).toMatchObject({ status: 400, body: { error: "invalid_grant", error_description: "code_verifier parameter required" } });
  });

  it("is a 500 when either script throws", async () => {
    for (const [scripts, error_description] of [[{ claims: `throw "x";` }, "Error running OIDC claims plugin"], [{ atm: `throw "x";` }, "Error running access token modification plugin"]] as const) {
      const { engine, session } = await setup(scripts);
      expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 500, body: { error: "server_error", error_description } });
    }
  });

  it("names a journey once in the Service of a session it made before", async () => {
    const { engine } = await setup({ options: { sessions: { fixed: { UserToken: "zed", UserId: ID, AuthLevel: "0", Service: "/alpha:other|t" } } }, claims: `({ values: { service: session.getProperty("Service") } });` });
    const { body } = await engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t", ForceAuth: "true" }, cookies: { sso: "fixed" }, body: {} });
    expect(await engine.exchangeSession((body as { tokenId: string }).tokenId, { clientId: "app", scopes })).toMatchObject({ idToken: { service: "/alpha:t|other" } });
  });

  it("is a 500 when another journey replaced the session, and expires codes and tokens by the clock", async () => {
    let now = 1_800_000_000n;
    const { engine, session } = await setup({ options: { now: () => now * 1_000_000_000n, sessions: { fixed: { UserToken: "zed", UserId: ID, AuthLevel: "0", Service: "other", tier: "silver" } } },
      claims: `({ values: { tier: session.getProperty("tier"), service: session.getProperty("Service") } });` });
    expect(await engine.exchangeSession("fixed", { clientId: "app", scopes })).toMatchObject({ idToken: { tier: "silver", service: "other" } });
    const { params } = await authorize(engine, "fixed");
    const again = await engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, cookies: { sso: "fixed" }, body: {} });
    expect(await token(engine, params.code)).toMatchObject({ status: 500, body: { error: "server_error", error_description: "Invalid session ID.Session not found. This likely means it has expired and been removed." } });
    expect(await engine.exchangeSession((again.body as { tokenId: string }).tokenId, { clientId: "app", scopes })).toMatchObject({ idToken: { tier: "gold", service: "/alpha:t|other" } });
    const late = await authorize(engine, session);
    const { access_token } = (await engine.exchangeSession(session, { clientId: "app", scopes })).body as Record<string, string>;
    now += 121n;
    expect(await token(engine, late.params.code)).toMatchObject({ status: 400, body: { error: "invalid_grant", error_description: "Authorization code expired." } });
    now += 3600n;
    expect(await userinfo(engine, access_token)).toMatchObject({ status: 401 });
  });
});

describe("the end of a session", () => {
  const start = 1_800_000_000n;
  const LOGIN = "https://tenant.example.com:443/am/UI/Login";
  const clock = async (config: Partial<JourneyConfigInput> = {}) => {
    let now = start;
    const { engine, session } = await setup({ options: { now: () => now * 1_000_000_000n }, config });
    return { engine, session, at: async (minutes: number) => { now = start + BigInt(minutes * 60); return authorize(engine, session); } };
  };
  const limited = (settings: object): Partial<JourneyConfigInput> => ({
    trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "ScriptedDecisionNode", connections: { true: "p" } }, p: { nodeType: "SetSessionPropertiesNode", connections: { outcome: SUCCESS } } } } },
    nodes: { ScriptedDecisionNode: { n: { script: "s", outcomes: ["true"] } }, SetSessionPropertiesNode: { p: { properties: {}, ...settings } } },
  });

  it("comes 45 minutes after its last use, and 120 after the login", async () => {
    const { at } = await clock();
    for (const minutes of [44, 88, 119]) expect(await at(minutes)).toMatchObject({ at: CB });
    expect(await at(120)).toMatchObject({ at: LOGIN });
    const idle = await clock();
    expect(await idle.at(45)).toMatchObject({ at: LOGIN });
  });

  it("is put off by an exchange too", async () => {
    let now = start;
    const { engine, session } = await setup({ options: { now: () => now * 1_000_000_000n }, client: { authorizationCodeLifetime: inherited(7200) } });
    const { params } = await authorize(engine, session);
    now += 44n * 60n;
    expect(await token(engine, params.code)).toMatchObject({ status: 200 });
    now += 44n * 60n;
    expect(await authorize(engine, session)).toMatchObject({ at: CB });
  });

  it("never comes for a session the test supplies", async () => {
    let now = start;
    const { engine } = await setup({ options: { now: () => now * 1_000_000_000n, sessions: { fixed: { UserToken: "zed" } } } });
    now += 1_000_000n;
    expect(await engine.exchangeSession("fixed", { clientId: "app", scopes })).toMatchObject({ status: 200 });
  });

  it("does not give a session the test supplies a UserId it left out", async () => {
    const { engine } = await setup({ options: { sessions: { fixed: { UserToken: "zed" } } }, claims: `({ values: { id: session.getProperty("UserId") } });` });
    expect(await engine.exchangeSession("fixed", { clientId: "app", scopes })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*session\.getProperty\("UserId"\).*$/s);
  });

  it("faults on a limit of 0", async () => {
    const { at } = await clock(limited({ maxIdleTime: 0 }));
    expect(await at(1)).toMatchObject({ status: 501 });
    expectEmulationFailure("the end of a session whose maxIdleTime is 0");
  });

  it("comes when the journey says", async () => {
    const short = await clock(limited({ maxSessionTime: 10 }));
    expect(await short.at(9)).toMatchObject({ at: CB });
    expect(await short.at(10)).toMatchObject({ at: LOGIN });
    const idle = await clock(limited({ maxIdleTime: 5 }));
    expect(await idle.at(4)).toMatchObject({ at: CB });
    expect(await idle.at(9)).toMatchObject({ at: LOGIN });
  });
});

describe("the scripts' session binding", () => {
  it("lists, prints and serializes as the Java object does", async () => {
    const { engine, session } = await setup({ claims: `var all = []; for (var k in session) all.push(k);
      ({ values: { all: all.join(), text: String(session), json: JSON.stringify(session), property: typeof session.property, own: typeof session.hasOwnProperty } });` });
    const { idToken } = await engine.exchangeSession(session, { clientId: "app", scopes });
    expect(idToken).toMatchObject({ all: "getClass,wait,getProperty,hashCode,setProperty,equals,notifyAll,property,toString,class,notify", property: "undefined", own: "undefined",
      text: expect.stringMatching(/^org\.forgerock\.openam\.scripting\.api\.ScriptedSession@[0-9a-f]{8}$/) as string });
    expect(idToken!.json).toBe(JSON.stringify(idToken!.text));
  });

  it.each([`session.foo = "x"`, `session.getProperty = 1`, `delete session.getProperty`])("faults on %s, which AM refuses", async (source) => {
    const { engine, session } = await setup({ claims: `${source}; ({ values: {} });` });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*session\.(foo|getProperty).*$/s);
  });

  it("is the measured ScriptedSession", async () => {
    const { engine, session } = await setup({ claims: `
      var caught = function (f) { try { return String(f()); } catch (e) { return String(e); } };
      ({ values: { type: typeof session, text: Object.prototype.toString.call(session), list: session.getProperty(["tier"]), other: typeof session.getUserId, id: session.getProperty("UserId"),
        name: session.getProperty("UserToken"), level: session.getProperty("AuthLevel"), service: session.getProperty("Service"), none: caught(function () { return session.getProperty(); }) } });` });
    expect((await engine.exchangeSession(session, { clientId: "app", scopes })).idToken).toMatchObject({ type: "object", text: "[object JavaObject]", list: "gold", other: "undefined", id: ID,
      name: "zed", level: "0", service: "t", none: "InternalError: Can't find method org.forgerock.openam.scripting.api.ScriptedSession.getProperty()." });
  });

  it("is not there at userinfo", async () => {
    const { engine, session } = await setup({ claims: `({ values: { bound: typeof session, uri: requestProperties.requestUri, params: Object.keys(requestProperties.requestParams).length } });` });
    const { access_token } = (await engine.exchangeSession(session, { clientId: "app", scopes })).body as Record<string, string>;
    expect(await userinfo(engine, access_token)).toMatchObject({ body: { bound: "undefined", uri: `${AT}/userinfo`, params: 0 } });
  });

  it.each([`session.getProperty("Host")`, `session.getProperty("successURL")`, `session.setProperty("UserId", "x")`])("faults on %s", async (source) => {
    const { engine, session } = await setup({ claims: `try { ${source}; } catch (e) {}` });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*session\.(get|set)Property\(.*$/s);
  });
});

describe("configuration", () => {
  it("runs a client's own scripts only when its overrides are on", async () => {
    const overrides = { providerOverridesEnabled: true, oidcClaimsPluginType: "SCRIPTED", oidcClaimsScript: "own", accessTokenModificationPluginType: "PROVIDER", accessTokenModificationScript: "own" };
    const scripts = { own: script(`({ values: { from: "client" } });`) };
    const claims = `({ values: { from: "provider" } });`, atm = `accessToken.setField("from", "provider");`;
    const from = async (providerOverridesEnabled: boolean) => {
      const { engine, session } = await setup({ claims, atm, scripts, overrides: { ...overrides, providerOverridesEnabled } });
      const { idToken, accessToken } = await engine.exchangeSession(session, { clientId: "app", scopes });
      return [idToken?.from, accessToken?.from];
    };
    expect(await from(true)).toEqual(["client", "provider"]);
    expect(await from(false)).toEqual(["provider", "provider"]);
  });

  it.each<[string, Setup, RegExp]>([
    ["no secret", { options: { oauthSecrets: {} } }, /^.*the secret of OAuth2 client app.*$/s],
    ["a legacy script", { claims: "", scripts: { claims: { ...script(""), name: "old", evaluatorVersion: "1.0" } } }, /^.*legacy OIDC_CLAIMS script old.*$/s],
    ["a script of another context", { claims: "", scripts: { claims: script("", { context: "LIBRARY" }) } }, /^.*whose context is LIBRARY.*$/s],
    ["an encrypted id token", { client: {}, config: { oauthClients: { app: { ...client(), signEncOAuth2ClientConfig: { idTokenEncryptionEnabled: inherited(true) } } } } }, /^.*an encrypted id token.*$/s],
    ["an inactive client", { client: { status: inherited("Inactive") } }, /^.*status Inactive.*$/s],
    ["opaque tokens", { overrides: { providerOverridesEnabled: true, statelessTokensEnabled: false } }, /^.*statelessTokensEnabled false.*$/s],
    ["a pinned journey the configuration lacks", { advanced: { treeName: inherited("Step up") } }, /^.*treeName "Step up" is not a journey.*$/s],
    ["pairwise subjects", { advanced: { subjectType: inherited("Pairwise") } }, /^.*subjectType "Pairwise".*$/s],
    ["a may-act script the configuration lacks", { overrides: { providerOverridesEnabled: true, accessTokenMayActScript: "x" } }, /^.*script configuration: x.*$/s],
    ["a may-act script the client empties", { overrides: { providerOverridesEnabled: true, accessTokenMayActScript: "[Empty]" }, config: { oauthProvider: { coreOAuth2Config: { accessTokenMayActScript: "x" } } } }, /^.*accessTokenMayActScript is empty where the realm has one.*$/s],
    ["default ACR values without the realm's mapping", { config: { oauthClients: { app: { ...client(), coreOpenIDClientConfig: { defaultAcrValues: inherited(["gold"]) } } } } }, /^.*advancedOIDCConfig\.loaMapping.*$/s],
    ["loopback redirection", { client: { loopbackInterfaceRedirection: inherited(true) } }, /^.*loopbackInterfaceRedirection true.*$/s],
    ["the realm's scope validation script", { overrides: { providerOverridesEnabled: true, validateScopePluginType: "PROVIDER" }, config: { oauthProvider: { pluginsConfig: { validateScopePluginType: "SCRIPTED" } } } }, /^.*validateScopePluginType "SCRIPTED".*$/s],
    ["scopes by policy", { config: { oauthProvider: { coreOAuth2Config: { usePolicyEngineForScope: true } } } }, /^.*usePolicyEngineForScope true.*$/s],
    ["a realm without the grant", { config: { oauthProvider: { advancedOAuth2Config: { grantTypes: ["client_credentials"] } } } }, /^.*grantTypes lack authorization_code.*$/s],
    ["no provider", { config: { oauthProvider: undefined } as unknown as Partial<JourneyConfigInput> }, /^.*pass it as `oauthProvider`.*$/s],
  ])("faults on %s", async (_, given, cause) => {
    const { engine, session } = await setup(given);
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
    expectEmulationFailure(cause);
  });

  it("takes the settings a client and a realm usually have", async () => {
    const { engine, session } = await setup({
      advanced: { treeName: inherited("[Empty]"), subjectType: inherited("Public"), mixUpMitigation: inherited(false), require_pushed_authorization_requests: inherited(false) },
      overrides: { providerOverridesEnabled: false, accessTokenMayActScript: "unused", validateScopePluginType: "SCRIPTED" },
      config: { oauthProvider: { advancedOAuth2Config: { grantTypes: ["authorization_code"], persistentClaims: [], includeSubnameInTokenClaims: true }, advancedOIDCConfig: { amrMappings: {}, defaultACR: [] },
        pluginsConfig: { accessTokenModificationPluginType: "SCRIPTED", oidcClaimsPluginType: "SCRIPTED", validateScopePluginType: "JAVA" }, coreOAuth2Config: { accessTokenMayActScript: "[Empty]", oidcMayActScript: "[Empty]" } } } });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 200 });
  });

  it("faults on a signed userinfo, and only there", async () => {
    const { engine, session } = await setup({ config: { oauthClients: { app: { ...client(), signEncOAuth2ClientConfig: { userinfoResponseFormat: inherited("SIGNED_JWT") } } } } });
    const { status, body } = await engine.exchangeSession(session, { clientId: "app", scopes });
    expect(status).toBe(200);
    expect(await userinfo(engine, (body as Record<string, string>).access_token)).toMatchObject({ status: 501 });
    expectEmulationFailure("userinfoResponseFormat: SIGNED_JWT");
  });

  it("faults on the consent page", async () => {
    const { engine, session } = await setup({ advanced: { isConsentImplied: inherited(false) } });
    expect(await authorize(engine, session)).toMatchObject({ at: CB, params: { code: expect.any(String) as string } });
    expect(await engine.requestOAuth({ method: "GET", path: `${AT}/authorize`, cookies: { sso: session }, query: { client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid" } })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^the consent page.*$/s);
  });

  it("faults on the profile scope without a claims script, whose claims are the realm's own script's", async () => {
    const { engine, session } = await setup();
    expect(await engine.exchangeSession(session, { clientId: "app", scopes: ["openid", "profile"] })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*the claims of scope profile without a claims script.*$/s);
  });

  it("reports an authorize refusal", async () => {
    const { engine, session } = await setup();
    expect(await engine.exchangeSession(session, { clientId: "app", scopes: ["nope"] })).toMatchObject({ status: 302, body: { error: "invalid_scope" } });
  });
});

it("serves the endpoints over HTTP", async () => {
  const { engine, session } = await setup();
  const http = journeyHttp(engine), base = `https://aic.example.com${AT}`;
  const query = new URLSearchParams({ client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid" });
  const at = await http({ method: "GET", url: `${base}/authorize?${query}`, headerLines: [["cookie", `sso=${session}`]] } as never);
  const location = new URL(new Map(at.headers).get("location")!);
  expect(at.status).toBe(302);
  const form = new URLSearchParams({ grant_type: "authorization_code", code: location.searchParams.get("code")!, redirect_uri: CB, client_id: "app", client_secret: "s3cret" });
  const got = await http({ method: "POST", url: `${base}/access_token`, headerLines: [["content-type", "application/x-www-form-urlencoded"]], body: form.toString() } as never);
  expect(got.headers).toContainEqual(["content-type", "application/json"]);
  expect(claimsOf((JSON.parse(got.body) as Record<string, string>).id_token)).toMatchObject({ iss: `https://aic.example.com:443${AT}`, sub: ID });
});

describe("may-act scripts", () => {
  const may = (source: string) => script(source, { context: "OAUTH2_MAY_ACT" });
  const both = { providerOverridesEnabled: true, accessTokenMayActScript: "access", oidcMayActScript: "id" };
  const exchange = async (given: Setup, wanted = scopes) => {
    const { engine, session } = await setup(given);
    return engine.exchangeSession(session, { clientId: "app", scopes: wanted });
  };

  it("runs the access token's after the access token script, then the id token's, then the claims script", async () => {
    const step = (name: string, rest = "") => `session.setProperty("steps", (session.getProperty("steps") || "") + "${name} "); ${rest}`;
    const { accessToken, idToken } = await exchange({ overrides: both, atm: step("atm"),
      scripts: { access: may(step("access", `token.setMayAct({ sub: "a" });`)), id: may(step("id", `token.setMayAct({ sub: "i" }); token.setAct({ sub: "j" });`)) },
      claims: `${step("claims")} ({ values: { steps: session.getProperty("steps"), may_act: { sub: "c" } } });` });
    expect(accessToken).toMatchObject({ may_act: { sub: "a" } });
    expect(accessToken).not.toHaveProperty("act");
    expect(idToken).toMatchObject({ may_act: { sub: "i" }, act: { sub: "j" }, steps: "atm access id claims " });
  });

  it.each<[string, string, object]>([
    ["nothing", "", { may_act: { sub: "atm" }, act: { sub: "actor" } }],
    ["null", "token.setMayAct(null);", { may_act: null, act: { sub: "actor" } }],
    ["its own", `token.setMayAct({ sub: token.getMayAct().sub + "+" + token.getField("act").sub });`, { may_act: { sub: "atm+actor" }, act: { sub: "actor" } }],
  ])("keeps what the access token script set when the may-act script sets %s", async (_, source, expected) => {
    const { accessToken, idToken } = await exchange({ overrides: { ...both, oidcMayActScript: "[Empty]" },
      atm: `accessToken.setMayAct({ sub: "atm" }); accessToken.setAct({ sub: "actor" });`, scripts: { access: may(source) } });
    expect(accessToken).toMatchObject(expected);
    expect(idToken).not.toHaveProperty("may_act");
  });

  const report = (names: readonly string[]) => may(`
    var out = {}, read = function (name, get) { try { var value = get(); out[name] = value === null ? "null" : typeof value + ":" + value; } catch (e) { out[name] = "threw " + String(e).split(" (")[0]; } };
    ${JSON.stringify(names)}.forEach(function (name) { read(name, function () { return token.getField(name); }); });
    read("scopes", function () { return JSON.stringify(scopes); }); read("user", function () { return identity.getName(); });
    read("client", function () { return clientProperties.clientId; }); read("may", function () { return token.getMayAct(); });
    token.setMayAct(out);`);
  it("reads the claims of each token by name", async () => {
    const common = ["sid", "sub", "subname", "aud", "iat", "exp", "realm", "tokenName", "acr", "tier", "scope", "cts", "grant_type", "auth_level", "expires_in", "azp", "none"];
    const { accessToken, idToken } = await exchange({ overrides: both, atm: `accessToken.setField("tier", "gold"); accessToken.setMayAct({ sub: "atm" });`,
      scripts: { access: report(common.filter((name) => name !== "none").concat("none")), id: report(common) } });
    const prohibited = (name: string) => `threw InternalError: Access to Java class "${name}" is prohibited.`;
    expect(accessToken!.may_act).toEqual({ sid: "null", sub: `string:${ID}`, subname: `string:${ID}`, aud: "string:app", iat: `number:${String(accessToken!.iat)}`, exp: `number:${String(accessToken!.exp)}`, realm: "string:/alpha",
      tokenName: "string:access_token", acr: "null", tier: "string:gold", scope: prohibited("java.util.LinkedHashSet"), cts: prohibited("org.forgerock.am.cts.api.tokens.TokenType"),
      grant_type: "string:authorization_code", auth_level: "number:0", expires_in: "number:3600", azp: "null", none: "null", scopes: `string:["openid"]`, user: `string:${ID}`, client: "string:app", may: expect.stringMatching(/^object:/) as string });
    expect(idToken!.may_act).toEqual({ sid: `string:${String(idToken!.sid)}`, sub: `string:${ID}`, subname: `string:${ID}`, aud: "string:app", iat: `number:${String(idToken!.iat)}`, exp: `number:${String(idToken!.exp)}`, realm: "string:/alpha",
      tokenName: "string:id_token", acr: "string:0", tier: "null", scope: "null", cts: "null", grant_type: "null", auth_level: "null", expires_in: "null", azp: "string:app", none: "null", scopes: "string:[]", user: `string:${ID}`, client: "string:app", may: "null" });
  });

  it("runs the realm's, and the id token's only with the openid scope", async () => {
    const config = { oauthProvider: { coreOAuth2Config: { accessTokenMayActScript: "access", oidcMayActScript: "id" }, pluginsConfig: {} } };
    const { status, accessToken, idToken, provenance } = await exchange({ config, scripts: { access: may(`token.setMayAct({ sub: "a" });`), id: may(`throw new Error("ran");`) } }, ["extra"]);
    expect(provenance).toContainEqual({ kind: "assumed", behavior: "the realm's accessTokenMayActScript runs for a client without one of its own, as a client's own does" });
    expect({ status, may_act: accessToken?.may_act, idToken }).toEqual({ status: 200, may_act: { sub: "a" }, idToken: undefined });
  });

  it("leaves the id token's unread without the openid scope", async () => {
    const config = { oauthProvider: { coreOAuth2Config: { oidcMayActScript: "id" }, pluginsConfig: {} } };
    const empty = { providerOverridesEnabled: true, oidcMayActScript: "[Empty]" };
    expect(await exchange({ config, overrides: empty, scripts: { id: may("") } }, ["extra"])).toMatchObject({ status: 200 });
    expect(await exchange({ config, overrides: empty, scripts: { id: may("") } })).toMatchObject({ status: 501 });
    expectEmulationFailure("a client whose oidcMayActScript is empty where the realm has one");
  });

  it("runs the client's own when the realm has one too", async () => {
    const config = { oauthProvider: { coreOAuth2Config: { accessTokenMayActScript: "realms", oidcMayActScript: "realms" }, pluginsConfig: {} } };
    const { accessToken, idToken } = await exchange({ config, overrides: both, scripts: { realms: may(`token.setMayAct({ sub: "realm" });`), access: may(`token.setMayAct({ sub: "a" });`), id: may(`token.setMayAct({ sub: "i" });`) } });
    expect([accessToken, idToken]).toMatchObject([{ may_act: { sub: "a" } }, { may_act: { sub: "i" } }]);
  });

  it.each(["access", "id"])("answers a 500 when the %s one throws", async (which) => {
    const scripts = { access: may(""), id: may(""), [which]: may(`throw new Error("no");`) };
    expect(await exchange({ overrides: both, scripts })).toMatchObject({ status: 500, body: { error: "server_error", error_description: "Error running may_act script" } });
  });

  it("gives the access token's objects and arrays, which it can change, and the id token none of them", async () => {
    const { accessToken, idToken } = await exchange({ overrides: both,
      atm: `accessToken.setField("box", { a: 1, b: { c: "x" } }); accessToken.setField("list", ["p", "q"]); accessToken.setField("aud", ["a1", "b1"]);`,
      scripts: { access: may(`token.getField("box").a = 2; token.setMayAct({ inner: token.getField("box").b.c, keys: Object.keys(token.getField("box")).join(), aud: token.getField("aud").length, last: token.getField("list")[1] });`), id: may(`token.setMayAct({ none: token.getField("box") === null && token.getField("list") === null });`) } });
    expect(accessToken).toMatchObject({ box: { a: 2, b: { c: "x" } }, list: ["p", "q"], aud: ["a1", "b1"], may_act: { inner: "x", keys: "a,b", aud: 2, last: "q" } });
    expect(idToken).toMatchObject({ aud: "app", may_act: { none: true } });
    expect(idToken).not.toHaveProperty("box");
  });

  it("faults on a field whose value was not measured", async () => {
    const { engine, session } = await setup({ overrides: { ...both, oidcMayActScript: "[Empty]" }, scripts: { access: may(`token.getField("nonce");`) } });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes, nonce: "n1" })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*token\.getField\("nonce"\).*$/s);
  });
});

describe("default ACR values", () => {
  const given = (defaultAcrValues: string[], treeName?: string): Setup => ({ config: {
    oauthClients: { app: { ...client(treeName === undefined ? {} : { advanced: { treeName: inherited(treeName) } }), coreOpenIDClientConfig: { defaultAcrValues: inherited(defaultAcrValues) } } },
    oauthProvider: { pluginsConfig: {}, advancedOIDCConfig: { loaMapping: { login: "[Empty]", strong: "t" } } } } });

  it("changes nothing for values the realm's mapping lacks", async () => {
    const { engine, session } = await setup(given(["gold", "silver"]));
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 200, idToken: { acr: "0" } });
  });

  it.each([true, false])("goes to the login page for a value mapped to [Empty], session: %s", async (held) => {
    const { engine, session } = await setup(given(["gold", "login"]));
    const { at, params } = await authorize(engine, held ? session : undefined, { decision: undefined, csrf: undefined, ...(held ? { decision: "allow", csrf: session } : {}) });
    expect({ at, ...params }).toMatchObject({ at: "https://tenant.example.com:443/am/UI/Login", realm: "/alpha", authIndexType: "service", authIndexValue: "[Empty]" });
    if (held) expect(await authorize(engine, session, { acr_values: "other" })).toMatchObject({ at: CB, params: { code: expect.any(String) as string } });
  });

  it.each<[string, string[], string | undefined, RegExp]>([
    ["a value mapped to a journey", ["strong"], undefined, /^defaultAcrValues that the realm's loaMapping gives a journey: strong$/],
    ["a value mapped to [Empty] before one mapped to a journey", ["login", "strong"], undefined, /^defaultAcrValues that the realm's loaMapping gives a journey: strong$/],
    ["an acr_values the realm maps", [], "login", /^acr_values that the realm's loaMapping has: login$/],
  ])("faults on %s", async (_, defaults, acr_values, cause) => {
    const { engine, session } = await setup(given(defaults));
    expect(await authorize(engine, session, { acr_values })).toMatchObject({ status: 501 });
    expectEmulationFailure(cause);
  });

  it.each<[string[], string | undefined]>([[["login", "gold"], "login"], [[], undefined]])("gives a pinned client's id token the first of %j as its acr", async (defaults, acr) => {
    const { engine, session } = await setup(given(defaults, "t"));
    const { status, idToken, provenance } = await engine.exchangeSession(session, { clientId: "app", scopes });
    expect({ status, acr: idToken?.acr, has: "acr" in idToken! }).toEqual({ status: 200, acr, has: acr !== undefined });
    // Its loaMapping has login, which was not measured with a treeName.
    expect(JSON.stringify(provenance).includes("when the realm's loaMapping has it too")).toBe(acr === "login");
  });
});

describe("a client with a journey of its own", () => {
  const LOGIN = "https://tenant.example.com:443/am/UI/Login";
  const other = { entryNodeId: "o", nodes: { o: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } } } };
  const pinned = async (advanced: Record<string, unknown> = {}) => {
    const made = await setup({ advanced: { treeName: inherited("p"), ...advanced }, scripts: { p: script(`
        if (callbacks.isEmpty()) callbacksBuilder.textInputCallback("Code");
        else if (callbacks.getTextInputCallbacks().get(0) === "fail") throw new Error("no");
        else { nodeState.putShared("username", "zed"); action.goTo("true").putSessionProperty("type", String(requestParameters.get("authIndexType").get(0))); }`) },
      claims: `({ values: { type: session.getProperty("type") } });`,
      config: { trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } } } }, p: other },
        nodes: { ScriptedDecisionNode: { n: { script: "s", outcomes: ["true"] }, o: { script: "p", outcomes: ["true"] } } } } });
    const { engine } = made;
    /** Runs the journey an advice asks for, and gives the token of its session. */
    const approve = async (params: Record<string, string>) => {
      const query = { authIndexType: params.authIndexType!, authIndexValue: params.authIndexValue! };
      const first = await engine.request({ method: "POST", path: "authenticate", query, body: {} });
      const last = await engine.request({ method: "POST", path: "authenticate", query, body: first.body });
      expect(last).toMatchObject({ status: 200 });
      return (last.body as { tokenId: string }).tokenId;
    };
    const start = (session?: string) => get(session, { client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid", state: "s1" });
    const get = async (session: string | undefined, query: Record<string, string>) => {
      const result = await engine.requestOAuth({ method: "GET", path: `${AT}/authorize`, ...(session === undefined ? {} : { cookies: { sso: session } }), query });
      const at = result.headers?.location;
      return { ...result, at: at?.split("?")[0], params: at === undefined ? {} : Object.fromEntries(new URL(at).searchParams) as Record<string, string> };
    };
    const back = (params: Record<string, string>) => Object.fromEntries(new URL(params.goto!).searchParams) as Record<string, string>;
    return { ...made, approve, start, get, back };
  };

  it.each(["GET", "POST"])("runs it and finishes the request once, by %s", async (method) => {
    const { engine, approve, start, get, back } = await pinned();
    const { at, params } = await start();
    expect({ at, ...params }).toMatchObject({ at: LOGIN, realm: "/alpha", authIndexType: "composite_advice", oauthObjectKey: expect.any(String) as string });
    const query = back(params), session = await approve(params);
    expect(query).toMatchObject({ client_id: "app", state: "s1", oauthObjectKey: params.oauthObjectKey });
    const done = method === "GET" ? await get(session, query)
      : await engine.requestOAuth({ method: "POST", path: `${AT}/authorize`, cookies: { sso: session }, query, form: { decision: "allow", csrf: session } });
    const code = new URL(done.headers!.location!).searchParams.get("code")!;
    const { id_token } = (await token(engine, code)).body as Record<string, string>;
    expect(claimsOf(id_token)).toMatchObject({ type: "composite_advice" });
    expect(claimsOf(id_token)).not.toHaveProperty("acr");
    const again = await get(session, query);
    expect(again).toMatchObject({ at: LOGIN, params: { authIndexType: "composite_advice" } });
    expect(again.params.authIndexValue).not.toBe(params.authIndexValue);
  });

  it("says that the age of a transaction and what acr_values does to its acr are assumed", async () => {
    const { approve, get, back } = await pinned();
    const said = async (more: Record<string, string>) => {
      const { params } = await get(undefined, { client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid", ...more });
      const done = await get(await approve(params), back(params));
      return done.provenance.filter((entry) => entry.kind === "assumed" && /however long ago|^acr_values/.test(entry.behavior)).length;
    };
    expect([await said({}), await said({ acr_values: "silver" })]).toEqual([1, 2]);
  });

  const post = (engine: JourneyEmulator, session: string | undefined, query: Record<string, string>, form: Record<string, string>) =>
    engine.requestOAuth({ method: "POST", path: `${AT}/authorize`, ...(session === undefined ? {} : { cookies: { sso: session } }), query, form });
  const to = (result: { headers?: Record<string, string> }) => {
    const location = result.headers!.location!;
    return Object.fromEntries([["at", location.split("?")[0]!], ...new URL(location).searchParams]) as Record<string, string>;
  };
  const CODE = { at: CB, code: expect.any(String) as string }, ADVICE = { at: LOGIN, authIndexType: "composite_advice" };

  it("refuses by csrf, then decision, then scope once it is done, and can still finish", async () => {
    const { engine, approve, start, get, back } = await pinned();
    const { params } = await start(), query = back(params), own = await approve(params);
    const bad = { ...query, scope: "nope" };
    for (const [asked, form] of [[query, { decision: "allow", csrf: "no" }], [query, { decision: "deny", csrf: "no" }], [bad, { decision: "allow", csrf: "no" }]] as const)
      expect(await post(engine, own, asked, form)).toMatchObject({ status: 400, rawBody: expect.stringContaining('"message":"bad_request"') as string });
    for (const asked of [query, bad]) expect(to(await post(engine, own, asked, { decision: "deny", csrf: own }))).toMatchObject({ at: CB, error: "access_denied" });
    expect(to(await post(engine, own, bad, { decision: "allow", csrf: own }))).toMatchObject({ at: CB, error: "invalid_scope" });
    for (const early of [{ client_id: "nobody" }, { redirect_uri: "https://other.example.com/" }])
      expect(await post(engine, own, { ...query, ...early }, { decision: "allow", csrf: own })).toMatchObject({ status: 400 });
    expect(to(await post(engine, own, { ...query, response_type: "zz" }, { decision: "allow", csrf: own }))).toMatchObject({ error: "unsupported_response_type" });
    expect(await get(own, query)).toMatchObject({ at: CB, params: { code: expect.any(String) as string } });
  });

  it("leaves the approval to another request when it cannot answer one", async () => {
    const { engine, approve, start, get, back } = await pinned({ isConsentImplied: inherited(false) });
    const { params } = await start(), query = back(params), own = await approve(params);
    expectEmulationFailure(/^the consent page.*$/s);
    expect((await get(own, query)).status).toBe(501);
    expect(to(await post(engine, own, query, { decision: "allow", csrf: own }))).toMatchObject(CODE);
  });

  it("keeps the approval while its user is missing", async () => {
    const { engine, approve, start, get, back } = await pinned();
    const { params } = await start(), query = back(params), own = await approve(params);
    const at = "managed/alpha_user", { body } = await engine.idm.request({ method: "GET", path: at, query: { _queryFilter: 'userName eq "zed"' } });
    const { _id, _rev, ...user } = (body as { result: Record<string, JsonValue>[] }).result[0]!;
    await engine.idm.request({ method: "DELETE", path: `${at}/${String(_id)}` });
    expectEmulationFailure(/^the user of a session.*$/s);
    expect((await get(own, query)).status).toBe(501);
    await engine.idm.request({ method: "PUT", path: `${at}/${String(_id)}`, headers: { "If-None-Match": "*" }, body: user });
    expect(await get(own, query)).toMatchObject({ at: CB, params: { code: expect.any(String) as string } });
  });

  it.each(["response_type", "scope"])("faults on a %s sent twice, empty first, and can still finish", async (name) => {
    const { engine, approve, start, get, back } = await pinned();
    const { params } = await start(), query = back(params), own = await approve(params);
    const sent = await engine.requestOAuth({ method: "GET", path: `${AT}/authorize`, cookies: { sso: own }, query: { ...query, [name]: ["", query[name]!] } });
    expect(sent.status).toBe(501);
    expectEmulationFailure(`OAuth2 authorize parameter sent twice: ${name}`);
    expect(await get(own, query)).toMatchObject({ at: CB, params: { code: expect.any(String) as string } });
  });

  it("reads its TxId from the query, and grants the scope that finishes it", async () => {
    const { engine, approve, start, back } = await pinned();
    const { params } = await start(), query = back(params), own = await approve(params);
    const { TxId, oauthObjectKey, ...rest } = query, form = { decision: "allow", csrf: own };
    expect(to(await post(engine, own, { ...rest, oauthObjectKey: oauthObjectKey! }, { ...form, TxId: TxId! }))).toMatchObject(ADVICE);
    expect(to(await post(engine, own, rest, form))).toMatchObject(ADVICE);
    const done = to(await post(engine, own, { ...query, scope: "openid extra" }, { ...form, TxId: TxId!, oauthObjectKey: oauthObjectKey! }));
    expect(done).toMatchObject(CODE);
    expect(((await token(engine, done.code!)).body as { scope: string }).scope.split(" ").sort()).toEqual(["extra", "openid"]);
  });

  it("puts nothing of a form in its goto, which only a POST of the form again finishes", async () => {
    const { engine, approve, get, back } = await pinned();
    const form = { client_id: "app", response_type: "code", redirect_uri: CB, scope: "openid", decision: "allow" };
    const params = to(await post(engine, undefined, {}, form)), query = back(params), own = await approve(params);
    expect(Object.keys(query).sort()).toEqual(["TxId", "oauthObjectKey"]);
    expect(await get(own, query)).toMatchObject({ status: 400, rawBody: expect.stringContaining(`{"description":"Missing parameter, 'client_id'","message":"invalid_request"}`) as string });
    expect(to(await post(engine, own, query, { ...form, csrf: own }))).toMatchObject(CODE);
  });

  it("asks again after a journey that failed, whose advice still works", async () => {
    const { engine, session, approve, start, get, back } = await pinned();
    const { params } = await start(), query = back(params), at = { authIndexType: params.authIndexType!, authIndexValue: params.authIndexValue! };
    const first = await engine.request({ method: "POST", path: "authenticate", query: at, body: {} });
    const answer = structuredClone(first.body) as { callbacks: { input: { value: string }[] }[] };
    answer.callbacks[0]!.input[0]!.value = "fail";
    expect(await engine.request({ method: "POST", path: "authenticate", query: at, body: answer })).toMatchObject({ status: 401 });
    expect(await get(session, query)).toMatchObject({ at: LOGIN, params: { authIndexType: "composite_advice" } });
    expect(await get(await approve(params), query)).toMatchObject({ at: CB });
  });

  it("approves a transaction for the first of two journeys only", async () => {
    const { engine, start, get, back } = await pinned();
    const { params } = await start(), at = { authIndexType: params.authIndexType!, authIndexValue: params.authIndexValue! };
    const ask = (body: JsonValue) => engine.request({ method: "POST", path: "authenticate", query: at, body });
    const [one, two, three] = [await ask({}), await ask({}), await ask({})];
    const answers = await Promise.all([ask(one.body), ask(two.body)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 500]);
    expect(await ask(three.body)).toMatchObject({ status: 500, body: { message: "Unable to approve transaction" } });
    const { tokenId } = answers.find(({ status }) => status === 200)!.body as { tokenId: string };
    expect(await get(tokenId, back(params))).toMatchObject({ at: CB });
  });

  it("starts a new one for a TxId AM never gave", async () => {
    const { session, start, get, back } = await pinned();
    expect(await get(session, { ...back((await start()).params), TxId: "4f0f7b52-3c0e-4a59-9d0a-7f1d3f1f0a11" })).toMatchObject({ at: LOGIN, params: { authIndexType: "composite_advice" } });
  });

  it("asks for it whatever session there is, and before it is done", async () => {
    const { session, engine, start, get, back } = await pinned();
    const { params } = await start(session);
    expect(params).toMatchObject({ authIndexType: "composite_advice" });
    expect(await get(session, back(params))).toMatchObject({ at: LOGIN, params: { authIndexType: "composite_advice" } });
    expect(await authorize(engine, session, { decision: "deny", csrf: "no" })).toMatchObject({ at: LOGIN, params: { authIndexType: "composite_advice" } });
    expect(await authorize(engine, undefined, { scope: "nope", csrf: undefined, decision: undefined })).toMatchObject({ at: CB, params: { error: "invalid_scope" } });
  });

  it("sends another session, or none, to the journey by name, and still takes its own", async () => {
    const { session, engine, approve, start, get, back } = await pinned();
    const { params } = await start(), query = back(params), own = await approve(params);
    for (const one of [session, undefined]) expect(await get(one, query)).toMatchObject({ at: LOGIN, params: { authIndexType: "service", authIndexValue: "p" } });
    expect(await get(own, query)).toMatchObject({ at: CB });
    expect(await engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "composite_advice", authIndexValue: params.authIndexValue! }, body: {} }))
      .toMatchObject({ status: 500, body: { message: "Unable to approve transaction" } });
  });

  it("exchanges the session of that journey, and not another's", async () => {
    const { session, engine } = await pinned();
    const query = { authIndexType: "service", authIndexValue: "p" };
    const first = await engine.request({ method: "POST", path: "authenticate", query, body: {} });
    const { tokenId } = (await engine.request({ method: "POST", path: "authenticate", query, body: first.body })).body as { tokenId: string };
    expect(await engine.exchangeSession(tokenId, { clientId: "app", scopes })).toMatchObject({ status: 200, idToken: { type: "service" } });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 302, body: { authIndexType: "composite_advice" } });
  });

  it("keeps a fork's transactions its own", async () => {
    const { engine, approve, start, get, back } = await pinned();
    const { params } = await start(), fork = engine.fork(), own = await approve(params);
    expect(await get(own, back(params))).toMatchObject({ at: CB });
    expect(await fork.request({ method: "POST", path: "authenticate", query: { authIndexType: "composite_advice", authIndexValue: params.authIndexValue! }, body: {} })).toMatchObject({ status: 200, body: { authId: expect.any(String) as string } });
  });

  it("faults on an advice authorize did not give", async () => {
    const { engine } = await pinned();
    expect(await engine.request({ method: "POST", path: "authenticate", query: { authIndexType: "composite_advice", authIndexValue: "<Advices/>" }, body: {} })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^authIndexType composite_advice whose advice.*$/);
  });
});
