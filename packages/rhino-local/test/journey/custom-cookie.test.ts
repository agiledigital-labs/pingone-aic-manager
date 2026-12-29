/** The Set Custom Cookie node, alone and in a Configuration Provider (measured 2026-12-29, docs/api/25). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, journeyHttp, type JourneyOptions } from "../../src/journey/index.ts";
import type { LogRecord } from "../../src/logs/record.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

const NOW = Date.UTC(2026, 11, 29, 6, 21, 44);
const encode = (source: string) => Buffer.from(source).toString("base64");
type Node = Record<string, JsonValue>;
type Setup = {
  /** Nodes set one after another, each a saved node or the source of a provider's script. */
  cookies: readonly (Node | string)[];
  /** The script after them. */
  then?: string;
  username?: string | null;
  tree?: Record<string, JsonValue>;
  /** Puts the cookie nodes in an inner tree. */
  inner?: Record<string, JsonValue>;
  options?: JourneyOptions;
};
/** Sends one request, or the answer to an earlier one, and gives the status, body and `Set-Cookie` headers. */
function journey({ cookies, then = "outcome='next'", username = "alice", tree = {}, inner, options = {} }: Setup) {
  const ids = cookies.map((_, index) => `c${index}`);
  const type = (index: number) => (typeof cookies[index] === "string" ? "ConfigProviderNode" : "SetCustomCookieNode");
  const chain = (end: string) =>
    Object.fromEntries(ids.map((id, index) => [id, { nodeType: type(index), connections: { outcome: ids[index + 1] ?? end, CONFIGURATION_FAILED: "failed" } }]));
  const failed = { nodeType: "ScriptedDecisionNode", connections: { next: SUCCESS } };
  const nodes = (kind: string) =>
    Object.fromEntries(ids.flatMap((id, index) => (type(index) !== kind ? [] : [[id, typeof cookies[index] === "string" ? { nodeType: "SetCustomCookieNode", script: id, scriptInputs: ["*"] } : cookies[index]!]])));
  const config = new JourneyConfig({
    realm: "alpha",
    trees: {
      t: { entryNodeId: "seed", ...tree, nodes: {
        seed: { nodeType: "ScriptedDecisionNode", connections: { next: inner ? "inner" : "c0" } },
        ...(inner ? { inner: { nodeType: "InnerTreeEvaluatorNode", connections: { true: "then", false: "then" } } } : { ...chain("then"), failed }),
        then: { nodeType: "ScriptedDecisionNode", connections: { next: SUCCESS } },
      } },
      ...(inner ? { i: { entryNodeId: "c0", ...inner, nodes: { ...chain(SUCCESS), failed } } } : {}),
    },
    nodes: {
      ScriptedDecisionNode: Object.fromEntries(["seed", "then", "failed"].map((id) => [id, { script: id, outcomes: ["next"] }])),
      SetCustomCookieNode: nodes("SetCustomCookieNode"),
      ConfigProviderNode: nodes("ConfigProviderNode"),
      InnerTreeEvaluatorNode: { inner: { tree: "i" } },
    },
    scripts: {
      seed: { evaluatorVersion: "2.0", script: encode(`${username === null ? "" : `nodeState.putShared('username','${username}');`}outcome='next'`) },
      then: { evaluatorVersion: "2.0", script: encode(then) },
      failed: { evaluatorVersion: "2.0", script: encode("nodeState.putShared('successUrl','CONFIGURATION_FAILED');outcome='next'") },
      ...Object.fromEntries(cookies.flatMap((source, index) => (typeof source === "string" ? [[ids[index]!, { evaluatorVersion: "2.0", context: "CONFIG_PROVIDER_NODE_NEXT_GEN", name: ids[index]!, script: encode(source) }]] : []))),
    },
  });
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner);
  const engine = new JourneyEmulator(config, runner, idm, { now: () => BigInt(NOW) * 1_000_000n, ...options });
  let assumed: string[] = [];
  const http = journeyHttp({ request: async (request) => {
    const result = await engine.request(request);
    assumed = result.provenance.filter(({ kind }) => kind === "assumed").map(({ behavior }) => behavior);
    return result;
  } } as JourneyEmulator);
  const send = async (body: JsonValue = {}, cookie?: string) => {
    const reply = await http({
      method: "POST",
      url: "https://tenant.example.com/am/json/realms/root/realms/alpha/authenticate?authIndexType=service&authIndexValue=t",
      headerLines: [["content-type", "application/json"], ...(cookie ? [["cookie", cookie]] : [])],
      body: JSON.stringify(body),
    } as Parameters<typeof http>[0]);
    return { status: reply.status, body: reply.body && JSON.parse(reply.body), cookies: reply.headers.filter(([name]) => name === "set-cookie").map(([, value]) => value) };
  };
  /** What the last request took for granted. */
  return Object.assign(send, { assumed: () => assumed });
}
const NODE = { name: "zzc", value: "v1", useSecureCookie: false, useHttpOnlyCookie: false, sameSite: "LAX" };
const one = async (setup: Node | string) => journey({ cookies: [setup] })();

describe("SetCustomCookieNode", () => {
  it.each<[string, Node, string]>([
    ["with nothing optional, and Secure all the same", {}, "zzc=v1; Secure; SameSite=lax"],
    ["with everything", { maxAge: 60, path: "/zz", domain: ".example.com", useHttpOnlyCookie: true, sameSite: "NONE" }, "zzc=v1; Expires=Tue, 29 Dec 2026 06:22:44 GMT; Max-Age=60; Path=/zz; Domain=.example.com; Secure; HttpOnly; SameSite=none"],
    ["with a maxAge of 0, which is only an Expires", { maxAge: 0, sameSite: "STRICT" }, "zzc=v1; Expires=Tue, 29 Dec 2026 06:21:44 GMT; Secure; SameSite=strict"],
    ["with a maxAge in the past", { maxAge: -5 }, "zzc=v1; Expires=Tue, 29 Dec 2026 06:21:39 GMT; Secure; SameSite=lax"],
    ["with an empty path and domain", { path: "", domain: "" }, "zzc=v1; Secure; SameSite=lax"],
    ["with a path that has a semicolon", { path: "zz;x" }, "zzc=v1; Path=zz; Secure; SameSite=lax"],
    ["with a value that has a semicolon", { value: "a;b=1" }, "zzc=a; Secure; SameSite=lax"],
    ["with quotes and outer spaces", { value: ' {"a": "b c"} ' }, "zzc={a: b c}; Secure; SameSite=lax"],
    ["with characters sent as they are", { value: "a=b==,%20\\'\té+/" }, "zzc=a=b==,%20\\'\té+/; Secure; SameSite=lax"],
    ["with an odd name", { name: "zz=x y" }, "zz=x y=v1; Secure; SameSite=lax"],
    ["with an ESV as its value", { value: { $string: "&{esv.zz.cookie}" } }, "zzc=from-esv; Secure; SameSite=lax"],
  ])("%s", async (_name, node, expected) => {
    const send = journey({ cookies: [{ ...NODE, ...node }], options: { esv: { "esv.zz.cookie": "from-esv" } } });
    expect(await send()).toMatchObject({ status: 200, body: { tokenId: expect.any(String) }, cookies: [expected] });
  });
  it.each<[Node, string]>([
    [{ maxAge: "60" }, "400 Invalid attribute value syntax: '60' Attribute name: maxAge"],
    [{ value: "" }, "400 Values for Custom Cookie Value is required."],
    [{ sameSite: "lax" }, "400 Data validation failed for the attribute, Custom Cookie SameSite attribute"],
  ])("%j is refused at load", (node, message) => {
    expect(() => journey({ cookies: [{ ...NODE, ...node }] })).toThrow(message);
  });
  it.each<[Node, RegExp]>([
    [{ name: 5 }, /name that is empty or not a string/],
    [{ maxAge: 1.5 }, /maxAge that is not a whole number/],
    [{ value: "a\nb" }, /control character/],
    [{ value: "€" }, /Latin-1/],
    [{ path: '/"a"' }, /quote, a tab or an outer space in its path/],
  ])("%j fails loudly", async (node, message) => {
    expectEmulationFailure(new RegExp(`^.*${message.source}.*$`, "s"));
    expect(await one({ ...NODE, ...node })).toMatchObject({ status: 501, cookies: [] });
  });
  it("sends every node's cookie in order, two of one name included", async () => {
    const { cookies } = await journey({ cookies: [NODE, { ...NODE, name: "zzd" }, { ...NODE, value: "v3" }] })();
    expect(cookies.map((cookie) => cookie.split(";")[0])).toEqual(["zzc=v1", "zzd=v1", "zzc=v3"]);
  });
  it.each<[string, Partial<Setup>, object]>([
    ["a login that fails", { then: "throw new Error('no')" }, { status: 401, body: { message: "Login failure" } }],
    ["a journey that ends without a user", { username: null }, { status: 500, body: "" }],
    ["an inner tree", { inner: {} }, { status: 200, body: { tokenId: expect.any(String) } }],
    ["an inner tree before a throw", { inner: {}, then: "throw new Error('no')" }, { status: 401 }],
  ])("is sent with %s", async (_name, setup, expected) => {
    expect(await journey({ cookies: [NODE], ...setup })()).toMatchObject({ ...expected, cookies: ["zzc=v1; Secure; SameSite=lax"] });
  });
  it("is sent with the callbacks that follow it and not with the answer's response", async () => {
    const send = journey({ cookies: [NODE], then: "if(callbacks.isEmpty())callbacksBuilder.nameCallback('n '+requestCookies.get('zzc'));else outcome='next'" });
    const first = await send();
    expect(first).toMatchObject({ status: 200, cookies: ["zzc=v1; Secure; SameSite=lax"] });
    expect(first.body.callbacks[0].output[0].value).toBe("n null");
    expect(await send(first.body)).toMatchObject({ status: 200, body: { tokenId: expect.any(String) }, cookies: [] });
  });
});

describe("a journey with noSession", () => {
  it("succeeds without a tokenId, with the cookie", async () => {
    expect(await journey({ cookies: [NODE], tree: { noSession: true } })()).toEqual({
      status: 200, body: { successUrl: "/enduser/?realm=/alpha", realm: "/alpha" }, cookies: ["zzc=v1; Secure; SameSite=lax"] });
  });
  it("needs a user as any other", async () => {
    expect(await journey({ cookies: [NODE], tree: { noSession: true }, username: null })()).toEqual({
      status: 500, body: "", cookies: ["zzc=v1; Secure; SameSite=lax"] });
  });
  it("logs no created session", async () => {
    const events: unknown[] = [];
    const options = { logSink: { emit: (record: LogRecord) => events.push((record.payload as { eventName?: string }).eventName) } };
    await journey({ cookies: [NODE], options })();
    expect(events).toContain("AM-SESSION-CREATED");
    events.length = 0;
    await journey({ cookies: [NODE], tree: { noSession: true }, options })();
    expect(events).toContain("AM-TREE-LOGIN-COMPLETED");
    expect(events).not.toContain("AM-SESSION-CREATED");
  });
  it.each(["t", "other"])("fails loudly under a session journey %s made", async (Service) => {
    expectEmulationFailure(/^.*noSession under a session.*$/s);
    const send = journey({ cookies: [NODE], tree: { noSession: true }, options: { cookieName: "sess", sessions: { s1: { UserToken: "u", UserId: "u", Service } } } });
    expect(await send({}, "sess=s1")).toMatchObject({ status: 501 });
  });
  it.each<[string, string, object]>([
    ["asks for input", "if(callbacks.isEmpty())callbacksBuilder.nameCallback('n');else outcome='next'", { status: 200, body: { authId: expect.any(String) } }],
    ["fails", "action.goTo('nowhere')", { status: 401 }],
  ])("%s as any other, unless it has session properties", async (_name, then, expected) => {
    const send = journey({ cookies: [NODE], tree: { noSession: true }, then });
    expect(await send()).toMatchObject(expected);
    expect(send.assumed()).toContain("a journey with noSession asks for input and fails as any other");
    expectEmulationFailure(/^.*session properties or a persistent cookie in a journey with noSession.*$/s);
    const put = `if(callbacks.isEmpty())action.goTo('next').putSessionProperty('p','v');${then}`;
    expect(await journey({ cookies: [NODE], tree: { noSession: true }, then: put })()).toMatchObject({ status: 501 });
  });
  it("fails loudly as an inner tree", async () => {
    expectEmulationFailure(/^.*an inner tree with noSession.*$/s);
    expect(await journey({ cookies: [NODE], inner: { noSession: true } })()).toMatchObject({ status: 501 });
  });
});

describe("SetCustomCookieNode in a ConfigProviderNode", () => {
  const FAILED = "CONFIGURATION_FAILED";
  it.each<[string, string]>([
    ["name:'zzc',value:'v1',sameSite:'STRICT'", "zzc=v1; Secure; SameSite=strict"],
    ["name:'zzc',value:'v1'", FAILED],
    ["name:'zzc',value:'v1',sameSite:null", FAILED],
    ["name:'zzc',value:'v1',sameSite:'lax'", FAILED],
    ["name:'zzc',value:'v1',sameSite:'LAX',maxAge:60.5,path:'/',domain:'example.com',useHttpOnlyCookie:'true',other:1", "zzc=v1; Expires=Tue, 29 Dec 2026 06:22:44 GMT; Max-Age=60; Path=/; Domain=example.com; Secure; HttpOnly; SameSite=lax"],
    ["name:'zzc',value:'v1',sameSite:'LAX',maxAge:'0',useHttpOnlyCookie:1", "zzc=v1; Expires=Tue, 29 Dec 2026 06:21:44 GMT; Secure; SameSite=lax"],
    ["name:'zzc',value:'v1',sameSite:'LAX',maxAge:null,path:null,domain:null,useHttpOnlyCookie:null", "zzc=v1; Secure; SameSite=lax"],
    ["name:'zzc',value:'v1',sameSite:'LAX',maxAge:''", FAILED],
    ["name:'zzc',value:'v1',sameSite:'LAX',maxAge:' 60'", FAILED],
    ["name:'zzc',value:'v1',sameSite:'LAX',maxAge:true", FAILED],
    ["name:'zzc',value:'v1',sameSite:'LAX',path:'',domain:5", "zzc=v1; Path=; Domain=5.0; Secure; SameSite=lax"],
    ["name:'zzc',sameSite:'LAX'", 'zzc=""; Secure; SameSite=lax'],
    ["name:'zzc',value:5,sameSite:'LAX'", "zzc=5.0; Secure; SameSite=lax"],
    ["name:'zzc',value:true,sameSite:'LAX'", "zzc=true; Secure; SameSite=lax"],
    ["name:'zz;c',value:'v',sameSite:'LAX'", 'zz=""; Secure; SameSite=lax'],
    ["name:'zzc',value:{a:1},sameSite:'LAX'", "zzc=[object Object]; Secure; SameSite=lax"],
    ["name:'zzc',value:['a'],sameSite:'LAX'", 'zzc=""; Secure; SameSite=lax'],
  ])("config={%s}", async (config, expected) => {
    const { status, body, cookies } = await one(`config={${config}};`);
    expect(status).toBe(200);
    expect(body.successUrl === FAILED ? FAILED : cookies.join("|")).toBe(expected);
  });
  it.each(["value:'v'", "name:'',value:'v'", "name:null,value:'v'"])("fails the login without a name: %s", async (config) => {
    expect(await one(`config={${config},sameSite:'LAX'};`)).toMatchObject({ status: 401, body: { message: "Login failure" }, cookies: [] });
  });
  it("fails before a declared outcome stands in for the node", async () => {
    const options = { declaredOutcomes: { c0: { outcome: "outcome" } } };
    expect((await journey({ cookies: ["config={name:'c',value:'v'};"], options })()).body.successUrl).toBe(FAILED);
    expect(await journey({ cookies: ["config={name:'c',value:'v',sameSite:'LAX'};"], options })()).toMatchObject({ status: 200, body: { successUrl: "/enduser/?realm=/alpha" }, cookies: [] });
  });
  it.each(["name:5,value:'v'", "name:'c',value:['a','b']", "name:'c',value:[1]", "name:'c',value:1e9", "name:'c',useHttpOnlyCookie:['true']", "name:'c',useHttpOnlyCookie:'TRUE'", "name:'c',maxAge:[60]", "name:'c',maxAge:{}"])("fails loudly on %s", async (config) => {
    expectEmulationFailure(/^.*a ConfigProviderNode script's.*$/s);
    expect(await one(`config={${config},sameSite:'LAX'};`)).toMatchObject({ status: 501, cookies: [] });
  });
});
