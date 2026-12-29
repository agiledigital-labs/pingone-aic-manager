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
const user = { name: "alpha_user", schema: { required: ["userName"], properties: { userName: { ...text, userEditable: false }, givenName: { ...text, userEditable: true }, description: text, city: text, accountStatus: text } } };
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
    expect(body).toEqual({ access_token: expect.any(String) as string, scope: "openid extra", id_token: expect.any(String) as string, token_type: "Bearer", expires_in: 3599, nonce: "n1" });
    const iss = "https://tenant.example.com:443/am/oauth2/realms/root/realms/alpha", iat = 1_800_000_000;
    const any = (length: number) => expect.stringMatching(new RegExp(`^.{${length}}$`)) as string;
    expect(claimsOf(body.id_token)).toEqual({
      at_hash: half(String(body.access_token)), sub: ID, auditTrackingId: any(44), subname: ID, iss, tokenName: "id_token", nonce: "n1", sid: any(44), aud: "app", c_hash: half(params.code!), acr: "0",
      "org.forgerock.openidconnect.ops": any(44), s_hash: half("s1"), azp: "app", auth_time: iat, realm: "/alpha", exp: iat + 3600, tokenType: "JWTToken", iat });
    expect(claimsOf(body.access_token)).toEqual({
      sub: ID, cts: "OAUTH2_STATELESS_GRANT", auth_level: 0, auditTrackingId: any(44), subname: ID, iss, tokenName: "access_token", token_type: "Bearer", authGrantId: any(27), nonce: "n1", client_id: "app",
      aud: "app", nbf: iat, grant_type: "authorization_code", scope: ["openid", "extra"], auth_time: iat, realm: "/alpha", exp: iat + 3600, iat, expires_in: 3600, jti: any(27) });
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
    const { engine, session } = await setup({ overrides: { ...both, oidcMayActScript: "[Empty]" }, scripts: { access: may(`token.getField("claims");`) }, atm: `accessToken.setClaims("{}");` });
    expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*token\.getField\("claims"\).*$/s);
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

describe("refresh tokens", () => {
  const refreshes = { grantTypes: inherited(["authorization_code", "refresh_token"]) };
  const provider = (given: { claims?: string; atm?: string }, core: object = {}, advanced: object = {}) => ({ oauthProvider: {
    pluginsConfig: { oidcClaimsPluginType: "SCRIPTED", oidcClaimsScript: given.claims === undefined ? "[Empty]" : "claims",
      accessTokenModificationPluginType: "SCRIPTED", accessTokenModificationScript: given.atm === undefined ? "[Empty]" : "atm" },
    coreOAuth2Config: core, advancedOAuth2Config: advanced } } as Partial<JourneyConfigInput>);
  type Tokens = { access_token: string; refresh_token: string; id_token?: string; scope: string };
  async function first(given: Setup = {}, wanted: readonly string[] = ["openid", "extra"]) {
    const made = await setup({ ...given, advanced: { ...refreshes, ...given.advanced } });
    const { params } = await authorize(made.engine, made.session, { scope: wanted.join(" "), nonce: "n1" });
    const result = await token(made.engine, params.code);
    expect(result).toMatchObject({ status: 200 });
    return { ...made, code: params.code!, body: result.body as unknown as Tokens };
  }
  const refresh = async (engine: JourneyEmulator, refresh_token: string | undefined, over: Record<string, string | undefined> = {}, headers?: Record<string, string[]>) => {
    const result = await engine.requestOAuth({ method: "POST", path: `${AT}/access_token`, ...(headers ? { headers } : {}),
      form: without({ grant_type: "refresh_token", refresh_token, client_id: "app", client_secret: "s3cret", ...over }) });
    return { ...result, body: result.body as unknown as Tokens };
  };
  const gone = { status: 400, body: { error: "invalid_grant", error_description: "grant is invalid" } };
  /** Logs what a script reads into a claim of its own. */
  const seen = (name: string, reads: Record<string, string>) => `var seen = {};
    ${Object.entries(reads).map(([key, source]) => `try { var v = ${source}; seen[${JSON.stringify(key)}] = v === null ? "null" : String(v); } catch (e) { seen[${JSON.stringify(key)}] = String(e).replace(/ \\(.*/, ""); }`).join("\n")}
    accessToken.setField("${name}", JSON.stringify(seen));`;
  const read = (jwt: string, name = "seen") => JSON.parse(String(claimsOf(jwt)[name])) as Record<string, string>;

  it("has the claims of each token, first and refreshed", async () => {
    let now = 1_800_000_000n;
    const { engine, body: old } = await first({ options: { now: () => now * 1_000_000_000n } });
    const iss = "https://tenant.example.com:443/am/oauth2/realms/root/realms/alpha", iat = 1_800_000_000;
    const any = expect.any(String) as string;
    const held = claimsOf(old.refresh_token), access = claimsOf(old.access_token), id = claimsOf(old.id_token);
    const common = { sub: ID, cts: "OAUTH2_STATELESS_GRANT", auth_level: 0, auditTrackingId: any, subname: ID, iss, tokenName: "refresh_token", token_type: "Bearer", authGrantId: access.authGrantId, client_id: "app",
      sid: id.sid, aud: "app", acr: "0", ops: id["org.forgerock.openidconnect.ops"], scope: ["openid", "extra"], auth_time: iat, realm: "/alpha", expires_in: 604_800, jti: any };
    expect(held).toEqual({ ...common, nbf: iat, grant_type: "authorization_code", exp: iat + 604_800, iat });
    now += 100n;
    const { status, body } = await refresh(engine, old.refresh_token);
    expect(status).toBe(200);
    expect(body).toEqual({ access_token: any, refresh_token: any, scope: "openid extra", id_token: any, token_type: "Bearer", expires_in: 3599 });
    expect(claimsOf(body.refresh_token)).toEqual({ ...common, nbf: iat + 100, grant_type: "refresh_token", exp: iat + 100 + 604_800, iat: iat + 100 });
    const { nonce: _nonce, ...kept } = access;
    expect(claimsOf(body.access_token)).toEqual({ ...kept, auditTrackingId: any, jti: any, nbf: iat + 100, iat: iat + 100, exp: iat + 3700, grant_type: "refresh_token" });
    const { nonce: _n, c_hash: _c, s_hash: _s, ...idKept } = id;
    expect(claimsOf(body.id_token)).toEqual({ ...idKept, at_hash: half(body.access_token), auditTrackingId: any, iat: iat + 100, exp: iat + 3700 });
    expect(await userinfo(engine, old.access_token)).toMatchObject({ status: 200 });
    expect(await userinfo(engine, body.access_token)).toMatchObject({ status: 200 });
  });

  it("works once, and a second use revokes nothing", async () => {
    const { engine, body } = await first();
    const next = (await refresh(engine, body.refresh_token)).body;
    expect(await refresh(engine, body.refresh_token)).toMatchObject(gone);
    expect(await userinfo(engine, next.access_token)).toMatchObject({ status: 200 });
    expect(await refresh(engine, next.refresh_token)).toMatchObject({ status: 200 });
  });

  it("ends with every token of its authorization when the code is used again", async () => {
    const { engine, idm, code, session, body } = await first({}, ["openid", "fr:idm:*"]);
    const next = (await refresh(engine, body.refresh_token)).body;
    const other = (await engine.exchangeSession(session, { clientId: "app", scopes })).body as unknown as Tokens;
    expect(await token(engine, code)).toMatchObject({ status: 400, body: { error: "invalid_grant", error_description: "The provided access grant is invalid, expired, or revoked." } });
    for (const { access_token } of [body, next]) expect(await userinfo(engine, access_token)).toMatchObject({ status: 401 });
    expect(await refresh(engine, next.refresh_token)).toMatchObject(gone);
    expect(await refresh(engine, other.refresh_token)).toMatchObject({ status: 200 });
    expect(await idm.request({ method: "GET", path: `managed/alpha_user/${ID}`, headers: { Authorization: `Bearer ${next.access_token}` } })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*revoked.*$/s);
  });

  it("gives an access token IDM takes", async () => {
    const { engine, idm, body } = await first({}, ["openid", "fr:idm:*"]);
    const next = (await refresh(engine, body.refresh_token)).body;
    expect(await idm.request({ method: "GET", path: `managed/alpha_user/${ID}`, headers: { Authorization: `Bearer ${next.access_token}` } })).toMatchObject({ status: 200, body: { userName: "zed" } });
  });

  it("narrows the scope of the tokens, and not of the next refresh token", async () => {
    const { engine, body } = await first();
    const narrow = (await refresh(engine, body.refresh_token, { scope: "extra extra" })).body;
    expect(narrow).toMatchObject({ scope: "extra" });
    expect(narrow).not.toHaveProperty("id_token");
    expect(claimsOf(narrow.access_token)).toMatchObject({ scope: ["extra"] });
    expect(claimsOf(narrow.refresh_token)).toMatchObject({ scope: ["openid", "extra"] });
    const all = (await refresh(engine, narrow.refresh_token, { scope: "" })).body;
    expect(all).toMatchObject({ scope: "openid extra", id_token: expect.any(String) as string });
    for (const scope of ["profile", "nope", "openid nope"])
      expect(await refresh(engine, all.refresh_token, { scope })).toMatchObject({ status: 400, body: { error: "invalid_scope", error_description: "Unknown/invalid scope(s)" } });
    expect(await refresh(engine, all.refresh_token, { scope: "extra openid" })).toMatchObject({ status: 200, body: { scope: "openid extra" } });
  });

  it("refuses what AM does, in its order, and leaves the token to use", async () => {
    const { engine, body } = await first({ config: { oauthClients: {
      app: client({ advanced: refreshes }), other: client({ advanced: refreshes }), none: client() } }, options: { oauthSecrets: { app: "s3cret", other: "s3cret", none: "s3cret" } } });
    const { refresh_token } = body, missing = { status: 400, body: { error: "invalid_request", error_description: "Missing parameter, 'refresh_token'" } };
    const unknown = { status: 400, body: { error: "invalid_client", error_description: "Client authentication failed" } };
    expect(await refresh(engine, undefined, { client_secret: "wrong" })).toMatchObject(missing);
    expect(await refresh(engine, "", { client_id: "none" })).toMatchObject(missing);
    expect(await refresh(engine, refresh_token, { client_secret: "wrong" })).toMatchObject(unknown);
    expect(await refresh(engine, refresh_token, { client_id: "nobody" })).toMatchObject(unknown);
    expect(await refresh(engine, "junk", { client_id: "none" })).toMatchObject({ status: 400, body: { error: "unauthorized_client",
      error_description: "The client is not authorized to request an authorization code using this method." } });
    expect(await refresh(engine, refresh_token, { client_id: "other", scope: "nope" })).toMatchObject(gone);
    for (const wrong of ["junk", body.access_token, body.id_token, `${refresh_token}x`]) expect(await refresh(engine, wrong)).toMatchObject(gone);
    expect(await refresh(engine, refresh_token, { client_id: undefined, client_secret: undefined }, { authorization: [`Basic ${Buffer.from("app:s3cret").toString("base64")}`] }))
      .toMatchObject({ status: 401, body: { error: "invalid_client", error_description: "Invalid authentication method for accessing this endpoint." } });
    expect(await refresh(engine, refresh_token, { redirect_uri: "https://else.example.com", zz: "1" })).toMatchObject({ status: 200 });
  });

  it.each<[string, Setup, number]>([
    ["the realm's default", {}, 604_800],
    ["the client's", { client: { refreshTokenLifetime: inherited(60) } }, 60],
    ["the realm's for a client's 0", { client: { refreshTokenLifetime: inherited(0) }, config: provider({}, { refreshTokenLifetime: 90 }) }, 90],
    ["no end for a client's -1", { client: { refreshTokenLifetime: inherited(-1) } }, 251_603_667_001],
  ])("lasts as long as %s says, from each refresh", async (_, given, lifetime) => {
    let now = 1_800_000_000n;
    const { engine, body } = await first({ ...given, options: { now: () => now * 1_000_000_000n } });
    const { exp, iat, expires_in } = claimsOf(body.refresh_token) as Record<string, number>;
    expect([exp! - iat!, expires_in]).toEqual([lifetime, lifetime]);
    if (lifetime > 604_800) return;
    now += BigInt(lifetime - 1);
    const next = (await refresh(engine, body.refresh_token)).body;
    now += BigInt(lifetime - 1);
    const last = (await refresh(engine, next.refresh_token)).body;
    now += BigInt(lifetime);
    expect(await refresh(engine, last.refresh_token)).toMatchObject(gone);
  });

  it("is not given where the client or the realm says so, and can then be used again", async () => {
    expect((await first({ overrides: { providerOverridesEnabled: true, issueRefreshToken: false } })).body).not.toHaveProperty("refresh_token");
    expect((await first({ config: provider({}, { issueRefreshToken: false }) })).body).not.toHaveProperty("refresh_token");
    expect((await first({ advanced: { grantTypes: inherited(["authorization_code"]) } })).body).not.toHaveProperty("refresh_token");
    const { engine, body } = await first({ overrides: { providerOverridesEnabled: true, issueRefreshTokenOnRefreshedToken: false } });
    for (const _ of [1, 2]) {
      const result = await refresh(engine, body.refresh_token);
      expect(result).toMatchObject({ status: 200 });
      expect(result.body).not.toHaveProperty("refresh_token");
    }
  });

  it("faults on a second use within a realm's grace period, and on a realm without the grant", async () => {
    const { engine, body } = await first({ config: provider({}, { refreshTokenGracePeriod: 30 }) });
    expect(await refresh(engine, body.refresh_token)).toMatchObject({ status: 200 });
    expect(await refresh(engine, body.refresh_token)).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*refreshTokenGracePeriod is not 0.*$/s);
    const without = await first({ config: provider({}, {}, { grantTypes: ["authorization_code"] }) });
    expect(await refresh(without.engine, without.body.refresh_token)).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*grantTypes lack refresh_token.*$/s);
  });

  it("outlives the session, and not an inactive or a deleted user", async () => {
    let now = 1_800_000_000n;
    const { engine, idm, body } = await first({ options: { now: () => now * 1_000_000_000n } });
    now += 7200n;
    const next = await refresh(engine, body.refresh_token);
    expect(next).toMatchObject({ status: 200 });
    const status = (value: string) => idm.request({ method: "PATCH", path: `managed/alpha_user/${ID}`, body: [{ operation: "replace", field: "/accountStatus", value }] });
    expect(await status("inactive")).toMatchObject({ status: 200 });
    expect(await refresh(engine, next.body.refresh_token)).toMatchObject(gone);
    await status("active");
    const last = await refresh(engine, next.body.refresh_token);
    expect(last).toMatchObject({ status: 200 });
    expect(await idm.request({ method: "DELETE", path: `managed/alpha_user/${ID}` })).toMatchObject({ status: 200 });
    expect(await refresh(engine, last.body.refresh_token)).toMatchObject(gone);
  });

  it("takes a public client's client_id alone", async () => {
    const { engine, session } = await setup({ client: { clientType: inherited("Public") }, advanced: { ...refreshes, tokenEndpointAuthMethod: inherited("none") }, options: { oauthSecrets: {} } });
    const { refresh_token } = (await engine.exchangeSession(session, { clientId: "app", scopes })).body as Record<string, string>;
    expect(await engine.refreshTokens(refresh_token!, { clientId: "app" })).toMatchObject({ status: 200 });
  });

  it("has a helper that sends the client's credentials and reads the tokens", async () => {
    const { engine, session } = await setup({ advanced: { ...refreshes, tokenEndpointAuthMethod: inherited("client_secret_basic") } });
    const got = await engine.exchangeSession(session, { clientId: "app", scopes: ["openid", "extra"] });
    expect(got.refreshToken).toMatchObject({ grant_type: "authorization_code" });
    const { refresh_token } = got.body as Record<string, string>;
    expect(await engine.refreshTokens(refresh_token!, { clientId: "app", scopes: ["extra"] })).toMatchObject({
      status: 200, accessToken: { scope: ["extra"], grant_type: "refresh_token" }, refreshToken: { scope: ["openid", "extra"] } });
    expect(await engine.refreshTokens(refresh_token!, { clientId: "app" })).toMatchObject(gone);
  });

  it("gives refreshes sent at once their tokens, and revokes those of one that a replay of the code overtakes", async () => {
    const { engine, code, body } = await first();
    const both = await Promise.all([1, 2].map(() => refresh(engine, body.refresh_token)));
    expect(both.map(({ status }) => status)).toEqual([200, 200]);
    const [late, replay] = await Promise.all([refresh(engine, both[0]!.body.refresh_token), token(engine, code)]);
    expect([late.status, replay.status]).toEqual([200, 400]);
    expect(late.provenance.filter(({ kind }) => kind === "assumed").map(({ behavior }) => behavior)).toContain("a refresh under way when its grant is revoked gives tokens that are revoked too");
    for (const { access_token, refresh_token } of [both[0]!.body, both[1]!.body, late.body]) {
      expect(await userinfo(engine, access_token)).toMatchObject({ status: 401 });
      expect(await refresh(engine, refresh_token)).toMatchObject(gone);
    }
  });

  it("leaves no fork a token of a refresh that a replay of the code overtook", async () => {
    const { engine, code, body } = await first({}, ["extra"]);
    const forks: JourneyEmulator[] = [];
    let done = false;
    const late = refresh(engine, body.refresh_token).finally(() => { done = true; }), replay = token(engine, code);
    while (!done) { forks.push(engine.fork()); await undefined; }
    const { status, body: given } = await late;
    expect([status, (await replay).status]).toEqual([200, 400]);
    for (const fork of [engine, ...forks]) expect(await refresh(fork, given.refresh_token)).toMatchObject(gone);
  });

  it("lists scopes in AM's order, whatever the request's", async () => {
    const { engine, body } = await first({ client: { scopes: inherited(["openid", "zz1"]) } }, ["openid", "zz1"]);
    expect(body.scope).toBe("zz1 openid");
    expect((await refresh(engine, body.refresh_token, { scope: "openid zz1" })).body.scope).toBe("zz1 openid");
  });

  it("gives refreshes sent at once their tokens with no script or id token to wait for", async () => {
    const { engine, body } = await first({}, ["extra"]);
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => refresh(engine, body.refresh_token)));
    expect(all.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
    expect(await refresh(engine, body.refresh_token)).toMatchObject(gone);
  });

  it("is not used up by a script's response field named as one of AM's, which faults", async () => {
    const { engine, body } = await first({ atm: `if (accessToken.getGrantType() === "refresh_token" && accessToken.getScope().size() === 1) { accessToken.addExtraData("refresh_token", "other"); }` });
    expect(await refresh(engine, body.refresh_token, { scope: "extra" })).toMatchObject({ status: 501 });
    expectEmulationFailure(/^.*a script's response field named refresh_token.*$/s);
    expect(await refresh(engine, body.refresh_token)).toMatchObject({ status: 200 });
  });

  it("is kept apart on a fork", async () => {
    const { engine, body } = await first();
    const fork = engine.fork();
    expect(await refresh(fork, body.refresh_token)).toMatchObject({ status: 200 });
    expect(await refresh(engine, body.refresh_token)).toMatchObject({ status: 200 });
    expect(await refresh(fork, body.refresh_token)).toMatchObject(gone);
  });

  describe("its scripts", () => {
    it("run again without a session, on the refreshed token", async () => {
      const reads = { session: "typeof session", grant: "accessToken.getGrantType()", field: `accessToken.getField("grant_type")`, sub: `accessToken.getField("sub")`, level: `accessToken.getField("auth_level")`, nonce: `accessToken.getField("nonce")`,
        scope: `accessToken.getField("scope")`, scopes: "scopes", list: "accessToken.getScope()", getNonce: "accessToken.getNonce()", custom: "accessToken.getCustomFields()", mayAct: `accessToken.getField("may_act")`, who: "identity.getName()",
        params: `(function () { var k = []; for (var n in requestProperties.requestParams) { k.push(n); } return k.join(); })()` };
      const { engine, body } = await first({ atm: seen("seen", reads), claims: `({ values: { bound: typeof session, scopes: String(scopes) } });` });
      const prohibited = (name: string) => `InternalError: Access to Java class "java.util.${name}" is prohibited.`;
      const same = { sub: ID, level: "0", scopes: "[openid, extra]", list: "[openid, extra]", custom: `{ "subname": "${ID}", "expires_in": 3599 }`, mayAct: "null", who: ID };
      expect(read(body.access_token)).toEqual({ ...same, session: "object", grant: "authorization_code", field: "authorization_code", nonce: "n1", getNonce: "n1", scope: prohibited("LinkedHashSet"), params: "code,grant_type,redirect_uri,client_id" });
      const next = (await refresh(engine, body.refresh_token, { scope: "openid extra" })).body;
      expect(read(next.access_token)).toEqual({ ...same, session: "undefined", grant: "refresh_token", field: "refresh_token", nonce: "null", getNonce: "null", scope: prohibited("HashSet"), params: "refresh_token,grant_type,scope,client_id" });
      expect(claimsOf(next.id_token)).toMatchObject({ bound: "undefined", scopes: "[openid, extra]" });
    });

    it("change one access token, and not the scope of the reply or of the next refresh token", async () => {
      const { engine, body } = await first({ atm: `if (accessToken.getGrantType() === "refresh_token") {
        accessToken.setScope(["extra"]); accessToken.setNonce("late"); accessToken.setField("once", 1); accessToken.setExpiryTime(accessToken.getExpiryTime() - 3000000); accessToken.setField("aud", ["x", "y"]); }`,
        claims: `({ values: { scopes: String(scopes) } });` });
      const next = (await refresh(engine, body.refresh_token)).body;
      expect(next).toMatchObject({ scope: "openid extra", expires_in: 599 });
      expect(next).not.toHaveProperty("nonce");
      expect(claimsOf(next.access_token)).toMatchObject({ scope: ["extra"], nonce: "late", once: 1, expires_in: 3600, aud: ["x", "y"] });
      expect(claimsOf(next.id_token)).toMatchObject({ scopes: "[extra]" });
      const held = claimsOf(next.refresh_token);
      expect(held).toMatchObject({ scope: ["openid", "extra"], aud: "app", expires_in: 604_800 });
      expect(held).not.toHaveProperty("once");
      expect(held).not.toHaveProperty("nonce");
    });

    it("leave the refresh token to use again when one throws", async () => {
      const { engine, body } = await first({ atm: `if (requestProperties.requestParams.fail) { throw "no"; }` });
      expect(await refresh(engine, body.refresh_token, { fail: "1" })).toMatchObject({ status: 500, body: { error: "server_error", error_description: "Error running access token modification plugin" } });
      expect(await refresh(engine, body.refresh_token)).toMatchObject({ status: 200 });
    });

    it("carry act, may_act and the authentication level on, claims to one refresh token, and permissions to none", async () => {
      const { engine, body } = await first({ atm: `if (accessToken.getGrantType() !== "refresh_token") {
          accessToken.setMayAct({ sub: "m" }); accessToken.setAct({ sub: "a" }); accessToken.setPermissions({ p: "q" }); accessToken.setClaims("{}"); accessToken.setAuthLevel(5);
        } else { ${seen("seen", { may: "accessToken.getMayAct()", json: "JSON.stringify(accessToken.getMayAct())", act: "accessToken.getAct()", field: `JSON.stringify(accessToken.getField("may_act"))`, permissions: "accessToken.getPermissions()", claims: "accessToken.getClaims()", level: "accessToken.getAuthLevel()" })} }` });
      const carried = { act: { sub: "a" }, may_act: { sub: "m" }, auth_level: 5 };
      expect(claimsOf(body.access_token)).toMatchObject({ ...carried, permissions: { p: "q" }, claims: "{}" });
      expect(claimsOf(body.refresh_token)).toMatchObject({ ...carried, claims: "{}" });
      expect(claimsOf(body.refresh_token)).not.toHaveProperty("permissions");
      let held = body.refresh_token;
      for (const _ of [1, 2]) {
        const next = (await refresh(engine, held)).body;
        held = next.refresh_token;
        expect(read(next.access_token)).toEqual({ may: `{ "sub": "m" }`, json: `{"sub":"m"}`, act: `{ "sub": "a" }`, field: `{"sub":"m"}`, permissions: "null", claims: "null", level: "5" });
        for (const jwt of [next.access_token, held]) {
          expect(claimsOf(jwt)).toMatchObject(carried);
          expect(claimsOf(jwt)).not.toHaveProperty("claims");
          expect(claimsOf(jwt)).not.toHaveProperty("permissions");
        }
      }
    });

    it("stamp the refresh token as the access token, and read what it carries", async () => {
      const may = (source: string) => script(source, { context: "OAUTH2_MAY_ACT" });
      const { engine, body } = await first({ overrides: { providerOverridesEnabled: true, accessTokenMayActScript: "access", oidcMayActScript: "id" }, scripts: {
        access: may(`var held = token.getMayAct(); token.setMayAct({ sub: (held === null ? "" : String(held.sub)) + "+" + token.getField("grant_type") + ":" + token.getField("nonce") + ":" + typeof session });`),
        id: may(`token.setMayAct({ sub: String(token.getMayAct()) + ":" + typeof session });`) } });
      const one = "+authorization_code:n1:object", two = `${one}+refresh_token:null:undefined`;
      for (const jwt of [body.access_token, body.refresh_token]) expect(claimsOf(jwt)).toMatchObject({ may_act: { sub: one } });
      const next = (await refresh(engine, body.refresh_token)).body;
      for (const jwt of [next.access_token, next.refresh_token]) expect(claimsOf(jwt)).toMatchObject({ may_act: { sub: two } });
      expect(claimsOf(next.id_token)).toMatchObject({ may_act: { sub: "null:undefined" } });
    });

    it.each([
      ["a claim of AM's own not read before", `accessToken.getField("client_id");`, /^.*getField\("client_id"\).*$/s],
      ["a claim it has just set", `accessToken.setNonce("x"); accessToken.getField("nonce");`, /^.*getField\("nonce"\).*after it was set.*$/s],
      ["a may_act it has just set", `accessToken.setMayAct({ sub: "x" }); accessToken.getMayAct();`, /^.*getMayAct\(\).*after it was set.*$/s],
    ])("fault on %s", async (_, atm, cause) => {
      const { engine, session } = await setup({ atm });
      expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
      expectEmulationFailure(cause);
    });
  });

  describe("the realm's persistentClaims", () => {
    const listing = (atm: string, persistentClaims: JsonValue) => ({ atm, config: provider({ atm }, {}, { persistentClaims }) });
    const sets = `accessToken.setField("zz_a", "one"); accessToken.setField("zz_b", "b"); accessToken.setField("zz_obj", { k: "one", n: [1, 2] }); accessToken.setField("zz_arr", ["x", "one"]); accessToken.setField("zz_num", 7);`;
    const listed = ["zz_a", "zz_obj", "zz_arr", "zz_num", "zz_c"];
    const mine = (jwt: string) => Object.fromEntries(Object.entries(claimsOf(jwt)).filter(([name]) => name.startsWith("zz_")));
    const custom = seen("seen", { custom: "accessToken.getCustomFields()", a: `accessToken.getField("zz_a")`, n: `accessToken.getField("zz_obj") && accessToken.getField("zz_obj").n.length` });

    it("are carried to each refreshed token, and seen by its script", async () => {
      const { engine, body } = await first(listing(`if (accessToken.getGrantType() !== "refresh_token") { ${sets} } else { ${custom} }`, listed));
      const carried = { zz_a: "one", zz_obj: { k: "one", n: [1, 2] }, zz_arr: ["x", "one"], zz_num: 7 };
      expect(mine(body.access_token)).toEqual({ ...carried, zz_b: "b" });
      expect(mine(body.refresh_token)).toEqual(carried);
      const next = (await refresh(engine, body.refresh_token, { scope: "extra" })).body;
      expect(mine(next.access_token)).toEqual(carried);
      expect(mine(next.refresh_token)).toEqual(carried);
      expect(read(next.access_token)).toEqual({ a: "one", n: "2",
        custom: `{ "zz_arr": [ "x", "one" ], "zz_num": 7.0, "subname": "${ID}", "zz_a": "one", "zz_obj": { "k": "one", "n": [ 1.0, 2.0 ] }, "expires_in": 3599 }` });
      const third = (await refresh(engine, next.refresh_token)).body;
      expect(mine(third.id_token!)).toEqual({});
      for (const jwt of [third.access_token, third.refresh_token]) expect(mine(jwt)).toEqual(carried);
    });

    it("are replaced and cleared by a script on a refresh, for good", async () => {
      const { engine, body } = await first(listing(`if (accessToken.getGrantType() !== "refresh_token") { ${sets} }
        else if (String(accessToken.getField("zz_a")) === "one") { accessToken.setField("zz_a", "two"); accessToken.setField("zz_b", "late"); accessToken.setField("zz_c", 1.5); }
        else { accessToken.setField("zz_a", null); }`, ["zz_a", "zz_c"]));
      const two = (await refresh(engine, body.refresh_token)).body;
      expect(mine(two.access_token)).toEqual({ zz_a: "two", zz_b: "late", zz_c: 1.5 });
      expect(mine(two.refresh_token)).toEqual({ zz_a: "two", zz_c: 1.5 });
      const three = (await refresh(engine, two.refresh_token)).body;
      expect(mine(three.access_token)).toEqual({ zz_c: 1.5 });
      expect(mine(three.refresh_token)).toEqual({ zz_c: 1.5 });
    });

    it.each<[string, JsonValue]>([["an empty list", []], ["AM's empty value", {}]])("carry nothing for %s", async (_, none) => {
      const { engine, body } = await first(listing(`if (accessToken.getGrantType() !== "refresh_token") { ${sets} }`, none));
      expect(mine(body.refresh_token)).toEqual({});
      expect(mine((await refresh(engine, body.refresh_token)).body.access_token)).toEqual({});
    });

    it("fault on a claim that only AM's refresh token has", async () => {
      const { engine, session } = await setup({ advanced: refreshes, ...listing(`accessToken.setField("acr", "mine");`, ["acr"]) });
      expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
      expectEmulationFailure(/^.*persistentClaims with a acr that a script set.*$/s);
    });

    it("change nothing for a claim of AM's own", async () => {
      const own = ["scope", "aud", "nonce", "auth_level", "grant_type", "permissions", "claims"];
      const run = async (names: string[]) => {
        const { engine, body } = await first(listing(`if (accessToken.getGrantType() !== "refresh_token") { accessToken.setField("aud", ["x", "y"]); accessToken.setPermissions({ p: "q" });
          accessToken.setNonce("nx"); accessToken.setAuthLevel(7); accessToken.setClaims('{"id_token":{"a":null}}'); }`, names));
        const next = (await refresh(engine, body.refresh_token)).body;
        return [body.access_token, body.refresh_token, next.access_token, next.refresh_token].map((jwt) => Object.fromEntries(own.map((name) => [name, claimsOf(jwt)[name]])));
      };
      const listed = await run(own);
      expect(listed).toEqual(await run([]));
      expect(listed[1]).toMatchObject({ aud: "app", grant_type: "authorization_code", auth_level: 7 });
      expect(listed[2]).toMatchObject({ aud: "app", grant_type: "refresh_token" });
      for (const name of ["nonce", "permissions"]) for (const jwt of listed.slice(1)) expect(jwt[name]).toBeUndefined();
      expect(listed[1]!.claims).toBeDefined();
      expect(listed[2]!.claims).toBeUndefined();
    });

    it.each<[string, JsonValue]>([["an empty name", ["zz_a", ""]], ["a number", [1]], ["text", "zz_a"]])("fault on %s", async (_, wrong) => {
      const { engine, session } = await setup({ advanced: refreshes, ...listing(sets, wrong) });
      expect(await engine.exchangeSession(session, { clientId: "app", scopes })).toMatchObject({ status: 501 });
      expectEmulationFailure(/^.*persistentClaims that is not a list of claim names.*$/s);
    });
  });
});
