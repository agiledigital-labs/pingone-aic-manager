/** The social login nodes, against what docs/api/09-journeys.md ("Social login nodes") measured. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, type JourneyOptions } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

type Doc = Record<string, JsonValue>;
const TRANSFORM = `
  var out = { id: String(rawProfile.get("sub")), givenName: String(rawProfile.get("name")), from: String(nodeState.get("selectedIdp")) };
  nodeState.putShared("fromTransform", "x");
  out;`;
const HANDLER = `
  var out = { givenName: normalizedProfile.givenName, from: normalizedProfile.from, userName: "new-" + normalizedProfile.id };
  nodeState.putTransient("fromHandler", String(nodeState.get("fromTransform")));
  out;`;
const KEYS = ["access_token", "claims_set", "code_verifier", "expectProfileInformation", "expires_in", "fromHandler", "fromTransform", "id_token",
  "nonce", "objectAttributes", "pre", "provider", "scope", "selectedIdp", "socialOAuthData", "state", "token_type", "username"];
/** Sends the whole of what a later script finds in state. */
const SHOW = `
  var seen = {};
  ${JSON.stringify(KEYS)}.forEach(function (key) { var v = nodeState.get(key); if (v !== null && v !== undefined) seen[key] = v; });
  callbacksBuilder.hiddenValueCallback("seen", JSON.stringify(seen));`;
const PROVIDER: Doc = {
  _id: "idp", _type: { _id: "oauth2Config" }, enabled: true, clientId: "app", clientSecret: null,
  authorizationEndpoint: "https://idp.example.com/authorize", tokenEndpoint: "https://idp.example.com/token", userInfoEndpoint: "https://idp.example.com/me",
  redirectURI: "https://app.example.com/back", scopes: ["openid", "profile"], scopeDelimiter: " ", pkceMethod: "S256", authenticationIdKey: "sub",
  responseMode: "DEFAULT", transform: "transform", uiConfig: {},
};
/** Without `enableNativeNonce`, which an OAuth 2.0 provider may also carry: the type decides. */
const OIDC: Doc = { _type: { _id: "oidcConfig" } };
const LOGIN = { profile: { sub: "s1", name: "Ada" } };
type Setup = {
  provider?: Doc; providers?: Record<string, Doc>; node?: Doc; transform?: string; handler?: string; login?: NonNullable<JourneyOptions["socialLogins"]>[string];
  before?: string; show?: string; select?: Doc; users?: Doc[]; to?: Record<string, string>; contexts?: [string, string]; version?: string; options?: JourneyOptions;
};
async function build(setup: Setup = {}): Promise<JourneyEmulator> {
  const script = (text: string, extra: object = {}) => ({ evaluatorVersion: "2.0", script: Buffer.from(text).toString("base64"), ...extra });
  const [transformContext, handlerContext] = setup.contexts ?? ["SOCIAL_IDP_PROFILE_TRANSFORMATION", "SOCIAL_PROVIDER_HANDLER_NODE"];
  const idm = new IdmEmulator(
    new IdmConfig({
      sync: { mappings: [] },
      managed: { objects: [{ name: "alpha_user", schema: { properties: {
        _id: { type: "string" }, userName: { type: "string", searchable: true }, aliasList: { type: "array", items: { type: "string" } },
      } } }] },
    } as unknown as ConstructorParameters<typeof IdmConfig>[0]),
    runner,
  );
  for (const { _id, ...body } of setup.users ?? []) {
    const made = await idm.request({ method: "PUT", path: `managed/alpha_user/${String(_id)}`, headers: { "If-None-Match": "*" }, body });
    expect(made).toMatchObject({ status: 201 });
  }
  return new JourneyEmulator(
    new JourneyConfig({
      realm: "alpha",
      trees: { t: { entryNodeId: "pre", nodes: {
        pre: { nodeType: "ScriptedDecisionNode", connections: { true: setup.select ? "start" : "social", false: FAILURE } },
        ...(setup.select ? { start: { nodeType: "SelectIdPNode", connections: { socialAuthentication: "social", localAuthentication: "local" } } } : {}),
        social: { nodeType: "SocialProviderHandlerNodeV2", connections: { ACCOUNT_EXISTS: "exists", NO_ACCOUNT: "none", SOCIAL_AUTH_INTERRUPTED: "stopped", ...setup.to } },
        ...Object.fromEntries(["exists", "none", "stopped", "local"].map((id) => [id, { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } }])),
      } }, outer: { entryNodeId: "inner", nodes: {
        inner: { nodeType: "InnerTreeEvaluatorNode", connections: { true: "local", false: FAILURE } },
        local: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } },
      } } },
      nodes: {
        InnerTreeEvaluatorNode: { inner: { tree: "t" } },
        SelectIdPNode: { start: setup.select ?? {} },
        SocialProviderHandlerNodeV2: { social: { clientType: "BROWSER", usernameAttribute: "userName", storeTokens: false, script: "handler", ...setup.node } },
        ScriptedDecisionNode: {
          pre: { script: "pre", outcomes: ["true", "false"] },
          ...Object.fromEntries(["exists", "none", "stopped", "local"].map((id) => [id, { script: id, outcomes: ["true"] }])),
        },
      },
      scripts: {
        pre: script(setup.before ?? 'nodeState.putShared("selectedIdp", "idp"); nodeState.putShared("pre", 1); action.goTo("true");'),
        ...Object.fromEntries(["exists", "none", "stopped", "local"].map((id) => [id, script((setup.show ?? SHOW).replace('"seen",', `"${id}",`))])),
        transform: script(setup.transform ?? TRANSFORM, { context: transformContext, ...(setup.version ? { evaluatorVersion: setup.version } : {}) }),
        handler: script(setup.handler ?? HANDLER, { context: handlerContext }),
      },
      socialProviders: setup.providers ?? { idp: { ...PROVIDER, ...setup.provider } },
    } as unknown as ConstructorParameters<typeof JourneyConfig>[0]),
    runner,
    idm,
    { socialLogins: { idp: setup.login ?? LOGIN }, ...setup.options },
  );
}
type Body = { authId?: JsonValue; callbacks: { type: string; _id?: number; output: { name: string; value: JsonValue }[]; input?: { name: string; value: JsonValue }[] }[] };
const post = (emu: JourneyEmulator, body: JsonValue = {}, query: Record<string, string> = {}) =>
  emu.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t", ...query }, body });
const out = (body: unknown, name: string): JsonValue | undefined => (body as Body).callbacks[0]!.output.find((one) => one.name === name)?.value;
const sentTo = (body: unknown): URL => new URL(String(out(body, "redirectUrl")));
const back = (body: unknown): Record<string, string> => ({ code: "c", state: sentTo(body).searchParams.get("state")! });
/** Where the journey stopped after the login and the state it found there. */
const ended = (body: unknown): [string, Record<string, JsonValue>] => [String(out(body, "id")), JSON.parse(String(out(body, "value"))) as Doc];
async function login(emu: JourneyEmulator): Promise<[string, Doc]> {
  const first = await post(emu);
  const last = await post(emu, first.body, back(first.body));
  expect(last.status, JSON.stringify(last.body)).toBe(200);
  return ended(last.body);
}
const alias = (id: string, userName: string): Doc => ({ _id: id, userName, aliasList: ["idp-s1"] });

describe("SocialProviderHandlerNodeV2: the redirect", () => {
  it("sends one RedirectCallback, without an _id or inputs", async () => {
    const { body } = await post(await build());
    const [callback, ...rest] = (body as Body).callbacks;
    expect(rest).toEqual([]);
    expect(Object.keys(callback!).sort()).toEqual(["output", "type"]);
    expect(callback!.type).toBe("RedirectCallback");
    expect(callback!.output.slice(1)).toEqual([{ name: "redirectMethod", value: "GET" }, { name: "trackingCookie", value: true }]);
    expect(String(out(body, "redirectUrl")).replace(/(code_challenge|state)=[\w-]+/g, "$1=<x>")).toBe(
      "https://idp.example.com/authorize?response_type=code&client_id=app&redirect_uri=https://app.example.com/back&scope=openid%20profile&code_challenge=<x>&code_challenge_method=S256&state=<x>",
    );
  });
  it("an OpenID Connect provider's has a nonce first, and pkceMethod NONE sends no challenge", async () => {
    const { body } = await post(await build({ provider: { ...OIDC, pkceMethod: "NONE" } }));
    expect([...sentTo(body).searchParams.keys()]).toEqual(["nonce", "response_type", "client_id", "redirect_uri", "scope", "state"]);
  });
  it.each([
    ["an unknown provider", { before: 'nodeState.putShared("selectedIdp", "other"); action.goTo("true");' }],
    ["a disabled provider", { provider: { enabled: false } }],
  ])("%s fails the login", async (_name, setup) => {
    expect((await post(await build(setup))).status).toBe(401);
  });
  it("an authId alone sends the user again with a new state, and with a code finishes", async () => {
    const emu = await build(), first = await post(emu), authId = (first.body as Body).authId!;
    const again = await post(emu, { authId });
    expect(sentTo(again.body).searchParams.get("state")).not.toBe(sentTo(first.body).searchParams.get("state"));
    const last = await post(emu, { authId: (again.body as Body).authId! }, back(again.body));
    expect(ended(last.body)[0]).toBe("none");
  });
});

describe("SocialProviderHandlerNodeV2: the return", () => {
  it("runs the transform then the handler script and leaves their state for a new user", async () => {
    const [outcome, state] = await login(await build());
    expect(outcome).toBe("none");
    expect(state).toMatchObject({
      pre: 1, provider: "idp", selectedIdp: "idp", username: "new-s1", scope: "openid profile", token_type: "Bearer", expires_in: 3599, expectProfileInformation: true,
      fromTransform: "x", fromHandler: "null",
      objectAttributes: { givenName: "Ada", from: "idp", aliasList: ["idp-s1"] },
    });
    expect(state.objectAttributes).not.toHaveProperty("userName");
    expect(state).not.toHaveProperty("claims_set");
    expect(state.socialOAuthData).toMatchObject({ idp: { pre: 1, username: "new-s1", fromTransform: "x", access_token: state.access_token } });
  });
  it("shared objectAttributes keep what was there and gain the username", async () => {
    const emu = await build({ before: 'nodeState.putShared("selectedIdp", "idp"); nodeState.putShared("objectAttributes", { pre: "x" }); action.goTo("true");' });
    const first = await post(emu);
    const last = await post(emu, first.body, back(first.body));
    // A round trip drops transient state, which leaves the shared one to see.
    const after = await post(emu, last.body);
    expect(after.status).toBe(200);
    expect(ended(after.body)[1].objectAttributes).toEqual({ pre: "x", userName: "new-s1" });
  });
  it("a user whose aliasList holds the alias is found whatever the script names them", async () => {
    const [outcome, state] = await login(await build({ users: [alias("00000000-0000-4000-8000-000000000001", "ada"), { _id: "00000000-0000-4000-8000-000000000002", userName: "new-s1" }] }));
    expect([outcome, state.username]).toEqual(["exists", "ada"]);
  });
  it("a user of the same name without the alias is not", async () => {
    expect((await login(await build({ users: [{ _id: "00000000-0000-4000-8000-000000000002", userName: "new-s1" }] })))[0]).toBe("none");
  });
  it("storeTokens keeps the case's access token; an OpenID Connect provider's claims are kept", async () => {
    const [, state] = await login(await build({
      provider: OIDC, node: { storeTokens: true },
      login: { ...LOGIN, claims: { sub: "s1", iss: "https://idp.example.com" }, accessToken: "at", idToken: "it" },
    }));
    expect(state).toMatchObject({ access_token: "at", id_token: "it", claims_set: { iss: "https://idp.example.com" } });
    expect(typeof state.nonce).toBe("string");
  });
  it("an aliasList the script returns gains the alias; a numeric subject is written as a double", async () => {
    const [, state] = await login(await build({ login: { profile: { sub: 7, name: "Ada" } }, handler: '({ aliasList: ["other"], userName: null })' }));
    expect(state.objectAttributes).toEqual({ aliasList: ["other", "idp-7.0"] });
    expect(state).not.toHaveProperty("username");
  });
  it("a transform that gives rawProfile back gives the handler a Java map", async () => {
    const [, state] = await login(await build({ transform: "rawProfile", handler: '({ givenName: String(normalizedProfile.get("name")) })' }));
    expect(state.objectAttributes).toMatchObject({ givenName: "Ada" });
  });
  it("the scripts do not see the code or the state", async () => {
    const [, state] = await login(await build({ handler: '({ seen: String(requestParameters.get("code")) + String(requestParameters.get("state")) })' }));
    expect(state.objectAttributes).toMatchObject({ seen: "nullnull" });
  });
  it.each<[string, Setup, Record<string, string>]>([
    ["a wrong state", {}, { code: "c", state: "no" }],
    ["a code without a state", {}, { code: "c" }],
    ["a transform that throws", { transform: 'throw new Error("no")' }, {}],
    ["a transform that returns text", { transform: '"x"' }, {}],
    ["a handler that throws", { handler: 'throw new Error("no")' }, {}],
    ["a handler that returns null", { handler: "null" }, {}],
    ["a profile without the subject", { transform: "({ id: 1 })", login: { profile: { name: "Ada" } }, handler: "({})" }, {}],
  ])("%s fails the login", async (_name, setup, query) => {
    const emu = await build(setup), first = await post(emu);
    const last = await post(emu, first.body, Object.keys(query).length ? query : back(first.body));
    expect([last.status, (last.body as Doc).message]).toEqual([401, "Login failure"]);
  });
});

describe("what the nodes after it read", () => {
  const show = (body: string) => `var seen = {}; ${body} callbacksBuilder.hiddenValueCallback("seen", JSON.stringify(seen));`;
  it("claims_set and socialOAuthData are Java maps, at every depth, and print whole numbers as such", async () => {
    const [, state] = await login(await build({
      provider: OIDC, login: { ...LOGIN, claims: { sub: "s1", iat: 1798762246, amr: ["pwd"], address: { city: "X" } } },
      show: show(`[nodeState.get("claims_set"), nodeState.get("claims_set").address, nodeState.get("socialOAuthData"), nodeState.get("socialOAuthData").get("idp")].forEach(function (map, i) {
        seen[i] = [Object.prototype.toString.call(map), typeof map.hasOwnProperty, String(map.get("none"))].join(); });
        seen.text = String(nodeState.get("claims_set")); seen.object = String(nodeState.getObject("claims_set"));`),
    }));
    const map = "[object JavaMap],undefined,null";
    expect(state).toEqual({ 0: map, 1: map, 2: map, 3: map, text: '{ "sub": "s1", "iat": 1798762246, "amr": [ "pwd" ], "address": { "city": "X" } }',
      object: '{ "sub": "s1", "iat": 1798762246.0, "amr": [ "pwd" ], "address": { "city": "X" } }' });
  });
  it("outlives a round trip as claims_set does, and an inner tree keeps its transient part", async () => {
    const emu = await build({ provider: OIDC, login: { ...LOGIN, claims: { sub: "s1", amr: ["pwd"] } } }), first = await post(emu), last = await post(emu, first.body, back(first.body));
    expect(ended((await post(emu, last.body)).body)[1].claims_set).toEqual({ sub: "s1", amr: ["pwd"] });
    const merged = await build({ provider: OIDC, login: { ...LOGIN, claims: { sub: "s1", amr: ["pwd"] } }, show: show(`nodeState.mergeShared(nodeState.get("claims_set")); seen = [nodeState.get("sub"), nodeState.get("amr")[0]];`) });
    expect((await login(merged))[1]).toEqual(["s1", "pwd"]);
    const inner = await build({ to: { NO_ACCOUNT: SUCCESS } }), sent = await post(inner, {}, { authIndexValue: "outer" });
    const [id, state] = ended((await post(inner, sent.body, { ...back(sent.body), authIndexValue: "outer" })).body);
    expect([id, state.username, state.socialOAuthData]).toEqual(["local", "new-s1", undefined]);
  });
  it.each([[true, "at"], [false, "changed"]])("storeTokens: %s decides whether the token is in transient state too", async (storeTokens, token) => {
    const [, state] = await login(await build({ node: { storeTokens }, login: { ...LOGIN, accessToken: "at" }, show: show(`nodeState.putShared("access_token", "changed"); seen.token = nodeState.get("access_token");`) }));
    expect(state).toEqual({ token });
  });
});

describe("whose claims the profile is", () => {
  const login2 = { profile: { sub: "one" }, claims: { sub: "two" } };
  it.each([["the userinfo body", {}, "idp-one"], ["the ID token's claims without a userinfo endpoint", { userInfoEndpoint: "" }, "idp-two"]])("%s", async (_name, provider, name) => {
    const [, state] = await login(await build({ provider: { ...OIDC, ...provider }, login: login2 }));
    expect(state).toMatchObject({ claims_set: { sub: "two" }, username: name.replace("idp", "new"), objectAttributes: { aliasList: [name] } });
  });
  it("an OAuth 2.0 provider has no claims_set, whatever settings it carries", async () => {
    const emu = await build({ provider: { enableNativeNonce: false }, login: login2 }), first = await post(emu);
    expect(sentTo(first.body).searchParams.has("nonce")).toBe(false);
    expect(ended((await post(emu, first.body, back(first.body))).body)[1]).not.toHaveProperty("claims_set");
  });
});

it("a fork and a later change of the caller's login leave what each engine replays alone", async () => {
  const mine = { profile: { sub: "s1", name: "Ada" } }, emu = await build({ login: mine }), first = await post(emu);
  mine.profile.sub = "changed";
  const fork = emu.fork();
  for (const one of [emu, fork]) expect(ended((await post(one, first.body, back(first.body))).body)[1]).toMatchObject({ username: "new-s1" });
});

describe("SocialProviderHandlerNodeV2: an interrupted login", () => {
  it.each<[string, (body: unknown) => Record<string, string>]>([
    ["an error", (body) => ({ error: "access_denied", state: back(body).state! })],
    ["nothing", () => ({})],
    ["only the state", (body) => ({ state: back(body).state! })],
  ])("%s from the provider runs neither script", async (_name, answer) => {
    const emu = await build(), first = await post(emu);
    const [outcome, state] = ended((await post(emu, first.body, answer(first.body))).body);
    expect(outcome).toBe("stopped");
    expect(state).toMatchObject({ provider: "idp", pre: 1 });
    for (const key of ["access_token", "fromTransform", "objectAttributes", "expectProfileInformation"]) expect(state).not.toHaveProperty(key);
  });
  it("looped back, sends the user again and can finish", async () => {
    const emu = await build({ to: { SOCIAL_AUTH_INTERRUPTED: "social" } }), first = await post(emu);
    const again = await post(emu, first.body, { error: "access_denied" });
    expect(out(again.body, "redirectUrl")).not.toBe(out(first.body, "redirectUrl"));
    expect(ended((await post(emu, again.body, back(again.body))).body)[0]).toBe("none");
  });
  it("a finished login looped back is interrupted at once", async () => {
    const [outcome, state] = await login(await build({ to: { NO_ACCOUNT: "social" } }));
    expect(outcome).toBe("stopped");
    expect(state).toHaveProperty("access_token");
    expect(state).not.toHaveProperty("expectProfileInformation");
  });
});

describe("SelectIdPNode", () => {
  const two = { idp: PROVIDER, idp2: { ...PROVIDER, _id: "idp2" }, off: { ...PROVIDER, enabled: false } };
  const BEFORE = 'action.goTo("true");';
  const select = (node: Doc, providers: Record<string, Doc> = two) => build({ select: { includeLocalAuthentication: true, filteredProviders: [], offerOnlyExisting: false, ...node }, providers, before: BEFORE });
  const choose = (body: unknown, value: string): JsonValue => {
    const filled = structuredClone(body) as Body;
    filled.callbacks[0]!.input![0]!.value = value;
    return filled as unknown as JsonValue;
  };
  it("offers the enabled providers, local authentication last", async () => {
    const { body } = await post(await select({}));
    expect((body as Body).callbacks).toEqual([{ type: "SelectIdPCallback", _id: 0, input: [{ name: "IDToken1", value: "" }], output: [
      { name: "providers", value: [{ provider: "idp", uiConfig: {} }, { provider: "idp2", uiConfig: {} }, { provider: "localAuthentication" }] }, { name: "value", value: "" },
    ] }]);
  });
  it("offers local authentication when the node does not say", async () => {
    const { body } = await post(await build({ select: {}, providers: two, before: BEFORE }));
    expect(out(body, "providers")).toContainEqual({ provider: "localAuthentication" });
  });
  it("a chosen provider is where the user is sent; local authentication is not kept as selectedIdp", async () => {
    const emu = await select({}), first = await post(emu);
    expect(out((await post(emu, choose(first.body, "idp2"))).body, "redirectUrl")).toBeDefined();
    const [outcome, state] = ended((await post(emu, choose(first.body, "localAuthentication"))).body);
    expect([outcome, state]).toEqual(["local", {}]);
  });
  it("a blank answer is asked again and an unknown one fails", async () => {
    const emu = await select({ includeLocalAuthentication: false }), first = await post(emu);
    expect((await post(emu, choose(first.body, ""))).body).toMatchObject({ callbacks: [{ type: "SelectIdPCallback" }] });
    for (const answer of ["other", "localAuthentication", "off"]) expect((await post(emu, choose(first.body, answer))).status).toBe(401);
  });
  it("one choice is taken without asking, and none fails", async () => {
    expect(out((await post(await select({ includeLocalAuthentication: false, filteredProviders: ["idp", "off", "gone"] }))).body, "redirectUrl")).toBeDefined();
    expect((await post(await select({ includeLocalAuthentication: false, filteredProviders: ["off"] }))).status).toBe(401);
    const [outcome, state] = ended((await post(await select({ filteredProviders: ["off"] }))).body);
    expect([outcome, state]).toEqual(["local", { selectedIdp: "localAuthentication" }]);
  });
});

describe("what is not emulated is named", () => {
  it.each<[string, Setup, string]>([
    ["a native client", { node: { clientType: "NATIVE" } }, "clientType: NATIVE"],
    ["another subject attribute", { node: { subjectAttribute: "uid" } }, "subjectAttribute: uid"],
    ["a form-post answer", { provider: { responseMode: "FORM_POST" } }, "responseMode: FORM_POST"],
    ["a provider type's request object", { provider: { jwtRequestParameterOption: "VALUE" } }, "jwtRequestParameterOption: VALUE"],
  ])("%s, before the redirect", async (_name, setup, message) => {
    expectEmulationFailure(new RegExp(`^.*${message}.*$`));
    expect((await post(await build(setup))).status).toBe(501);
  });
  it.each<[string, Setup, string]>([
    ["a login the case does not give", { options: { socialLogins: {} } }, "what the provider idp says"],
    ["a legacy transform", { version: "1.0" }, "legacy SOCIAL_IDP_PROFILE_TRANSFORMATION"],
    ["a script of the other context", { contexts: ["SOCIAL_PROVIDER_HANDLER_NODE", "SOCIAL_PROVIDER_HANDLER_NODE"] }, "transform running a script whose context"],
    ["a transform that writes selectedIdp", { transform: 'nodeState.putShared("selectedIdp", "new"); ({ id: 1 })' }, "transform writes selectedIdp"],
    ["a transform that writes expectProfileInformation", { transform: 'nodeState.putTransient("expectProfileInformation", false); ({ id: 1 })' }, "transform writes expectProfileInformation"],
    ["an OAuth 2.0 provider without a userinfo endpoint", { provider: { userInfoEndpoint: "" } }, "without userInfoEndpoint"],
    ["a second visit after ACCOUNT_EXISTS", { users: [alias("00000000-0000-4000-8000-000000000001", "a")], to: { ACCOUNT_EXISTS: "social" } }, "other than one visit straight after NO_ACCOUNT"],
    ["a third visit", { to: { NO_ACCOUNT: "social", SOCIAL_AUTH_INTERRUPTED: "social" } }, "other than one visit straight after NO_ACCOUNT"],
    ["a second visit for another provider", { handler: 'nodeState.putShared("selectedIdp", "idp2"); ({})', to: { NO_ACCOUNT: "social" } }, "other than one visit straight after NO_ACCOUNT"],
    ["a transient selectedIdp at a second visit", { handler: 'nodeState.putTransient("selectedIdp", "idp2"); ({})', to: { NO_ACCOUNT: "social" } }, "other than one visit straight after NO_ACCOUNT"],
    ["a transient expectProfileInformation at a second visit", { handler: 'nodeState.putTransient("expectProfileInformation", true); ({})', to: { NO_ACCOUNT: "social" } }, "other than one visit straight after NO_ACCOUNT"],
    ["a copy of claims_set under a key that only prints like it", { provider: OIDC, show: 'nodeState.putShared("claims_set.foo", nodeState.get("claims_set")); action.goTo("true");' }, "host object"],
    ["an alias two accounts hold", { users: [alias("00000000-0000-4000-8000-000000000001", "a"), alias("00000000-0000-4000-8000-000000000002", "b")] }, "several accounts"],
  ])("%s, on the return", async (_name, setup, message) => {
    expectEmulationFailure(new RegExp(`^.*${message}.*$`));
    const emu = await build(setup), first = await post(emu);
    expect((await post(emu, first.body, back(first.body))).status).toBe(501);
  });
  it("a configuration without socialProviders", async () => {
    const config = new JourneyConfig({
      realm: "alpha", scripts: {},
      trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "SelectIdPNode", connections: { socialAuthentication: SUCCESS, localAuthentication: FAILURE } } } } },
      nodes: { SelectIdPNode: { n: {} } },
    });
    const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner);
    expectEmulationFailure(/^.*social identity providers.*$/);
    expect((await post(new JourneyEmulator(config, runner, idm))).status).toBe(501);
  });
  it("a login of the wrong shape, when the emulator is built", async () => {
    for (const [logins, message] of [
      [{ idp: { claims: {} } }, 'socialLogins["idp"].profile must be an object'], [[], "socialLogins must be an object"],
      [{ idp: { profile: { a: { b: undefined } } } }, "socialLogins.idp.profile.a.b is not a JSON value"], [{ idp: { profile: { a: [NaN] } } }, "socialLogins.idp.profile.a[0] must be a finite number"],
    ] as const) await expect(build({ options: { socialLogins: logins as never } })).rejects.toThrow(message);
  });
});
