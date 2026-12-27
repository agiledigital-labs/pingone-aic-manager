/** Device Profile Collector, Device Match and Device Save (measured 2026-12-27, docs/api/25). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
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

type Wire = { type: string; input?: { name: string; value: JsonValue }[]; output: { name: string; value: JsonValue }[] };
type Json = Record<string, JsonValue>;
const encode = (source: string) => Buffer.from(source).toString("base64");
const ID = "11111111-1111-4111-8111-111111111111";
const METADATA = {
  g: { a: "1", b: "2", c: "3" },
  h: { x: { p: "1", q: "2" }, y: "1" },
  t: "top", u: "top2", n: null, l: ["1", "2", "3"],
};
const LOCATION = { latitude: 1.5, longitude: 2.5 };
const PROFILE = { identifier: "d1", metadata: METADATA, location: LOCATION };
const stored = (identifier: string, lastSelectedDate: number, more: Json = { metadata: METADATA }) => ({ identifier, ...more, lastSelectedDate, recoveryCodes: [] });
/** A profile of so many bytes as JSON. */
const sized = (bytes: number) => ({ identifier: "d", m: "x".repeat(bytes - JSON.stringify({ identifier: "d", m: "" }).length) });
const LOGIN_FAILURE = { status: 401, body: { code: 401, reason: "Unauthorized", message: "Login failure" } };

type Setup = {
  /** What follows the collector; null for the collector alone, `bare` for the node with no collector. */
  then?: "match" | "save" | null;
  bare?: boolean;
  username?: string | null;
  collector?: Json;
  node?: Json;
  options?: JourneyOptions;
};
async function journey({ then = null, bare = false, username = "zed", collector = {}, node = {}, options = {} }: Setup = {}) {
  const type = then === "match" ? "DeviceMatchNode" : "DeviceSaveNode";
  const outcomes = ["outcome", "true", "false", "unknownDevice"];
  const config = new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "s", nodes: {
      s: { nodeType: "ScriptedDecisionNode", connections: { true: bare ? "n" : "c" } },
      c: { nodeType: "DeviceProfileCollectorNode", connections: { outcome: then ? "n" : "outcome" } },
      n: { nodeType: type, connections: Object.fromEntries(outcomes.filter((name) => (then === "match") !== (name === "outcome")).map((name) => [name, name])) },
      ...Object.fromEntries(outcomes.map((name) => [name, { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } }])),
    } } },
    nodes: {
      DeviceProfileCollectorNode: { c: { maximumSize: "3", deviceMetadata: true, deviceLocation: true, message: {}, ...collector } },
      DeviceMatchNode: { n: { script: "x", useScript: false, acceptableVariance: 0, expiration: 30, ...node } },
      DeviceSaveNode: { n: { maxSavedProfiles: 5, saveDeviceMetadata: true, saveDeviceLocation: true, variableName: "v", ...node } },
      ScriptedDecisionNode: Object.fromEntries(["s", ...outcomes].map((name) => [name, { script: name, outcomes: ["true"] }])),
    },
    scripts: {
      s: { evaluatorVersion: "2.0", script: encode(`${username === null ? "" : `nodeState.putShared('username',${JSON.stringify(username)});`}action.goTo('true');`) },
      ...Object.fromEntries(outcomes.map((name) => [name, { evaluatorVersion: "2.0", script: encode(`callbacksBuilder.hiddenValueCallback('end','${name} '+JSON.stringify(nodeState.get('forgeRock.device.profile')));`) }])),
    },
  });
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "alpha_user", schema: { properties: { userName: { type: "string" } } } }] } }), runner);
  expect((await idm.request({ method: "PUT", path: `managed/alpha_user/${ID}`, body: { userName: "zed" } })).status).toBe(201);
  const emulator = new JourneyEmulator(config, runner, idm, options);
  const send = (body: JsonValue = {}, to = emulator) => to.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body });
  const answer = async (value: JsonValue, to = emulator) => {
    const body = structuredClone((await send({}, to)).body) as { callbacks: Wire[] };
    body.callbacks[0]!.input![0]!.value = typeof value === "string" ? value : JSON.stringify(value);
    return send(body as unknown as JsonValue, to);
  };
  return { emulator, send, answer };
}
const callbacks = (result: { body: unknown }) => (result.body as { callbacks: Wire[] }).callbacks;
const shown = (result: { body: unknown }) => String(callbacks(result)[0]!.output.find((field) => field.name === "value")?.value);
const outcome = (result: { body: unknown }) => shown(result).split(" ")[0];

describe("DeviceProfileCollectorNode", () => {
  it("sends its callback, and again on an empty answer", async () => {
    const { send, answer } = await journey({ collector: { deviceLocation: false, message: { en: "Hold on" } } });
    const expected = [{ type: "DeviceProfileCallback", output: [{ name: "metadata", value: true }, { name: "location", value: false }, { name: "message", value: "Hold on" }], input: [{ name: "IDToken1", value: "" }] }];
    expect(callbacks(await send())).toMatchObject(expected);
    expect(callbacks(await answer(""))).toMatchObject(expected);
  });
  it.each<[string, JsonValue]>([
    ["the profile", PROFILE],
    ["a profile with a key of its own", { ...PROFILE, zz: 1 }],
    ["an identifier alone", { identifier: "d" }],
    ["one of exactly maximumSize KB", sized(3072)],
  ])("writes %s to state", async (_name, profile) => {
    const text = shown(await (await journey()).answer(profile));
    expect(JSON.parse(text.slice(text.indexOf(" ")))).toEqual(profile);
  });
  it.each<[string, JsonValue]>([
    ["text that is not JSON", "abc"],
    ["an array", []],
    ["no identifier", { metadata: {} }],
    ["more than maximumSize KB", sized(3073)],
  ])("fails the login for %s", async (_name, profile) => {
    expect(await (await journey()).answer(profile)).toMatchObject(LOGIN_FAILURE);
  });
});

it("a Page of the collector alone says that its pageNodeCallbacks are assumed", async () => {
  const config = new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "p", nodes: { p: { nodeType: "PageNode", connections: { outcome: SUCCESS } } } } },
    nodes: { PageNode: { p: { nodes: [{ _id: "d", nodeType: "DeviceProfileCollectorNode", displayName: "d" }] } }, DeviceProfileCollectorNode: { d: { maximumSize: "3", deviceMetadata: true, deviceLocation: true, message: {} } } },
    scripts: {},
  });
  const emulator = new JourneyEmulator(config, runner, new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner));
  const sent = await emulator.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body: {} });
  expect(sent.provenance).toContainEqual({ kind: "assumed", behavior: "a Page whose only child is a DeviceProfileCollectorNode records it in pageNodeCallbacks" });
});

it("a Page holds the collector beside a username, and an empty answer sends the page again", async () => {
  const child = (nodeType: string, _id: string) => ({ _id, nodeType, displayName: _id });
  const config = new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "p", nodes: { p: { nodeType: "PageNode", connections: { outcome: "e" } }, e: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } } } } },
    nodes: {
      PageNode: { p: { nodes: [child("UsernameCollectorNode", "u"), child("DeviceProfileCollectorNode", "d")] } },
      UsernameCollectorNode: { u: {} },
      DeviceProfileCollectorNode: { d: { maximumSize: "3", deviceMetadata: true, deviceLocation: true, message: {} } },
      ScriptedDecisionNode: { e: { script: "e", outcomes: ["true"] } },
    },
    scripts: { e: { evaluatorVersion: "2.0", script: encode("callbacksBuilder.hiddenValueCallback('end',nodeState.get('username')+' '+nodeState.get('forgeRock.device.profile').identifier);") } },
  });
  const emulator = new JourneyEmulator(config, runner, new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner));
  const send = (body: JsonValue = {}) => emulator.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body });
  const answer = async (value: string) => {
    const body = structuredClone((await send()).body) as { callbacks: Wire[] };
    body.callbacks[0]!.input![0]!.value = "zed";
    body.callbacks[1]!.input![0]!.value = value;
    return send(body as unknown as JsonValue);
  };
  expect(callbacks(await answer("")).map(({ type }) => type)).toEqual(["NameCallback", "DeviceProfileCallback"]);
  expect(shown(await answer(JSON.stringify(PROFILE)))).toBe("zed d1");
});

describe("DeviceMatchNode", () => {
  type Edited = Omit<typeof METADATA, "g" | "n"> & { g: { a?: string; b?: string } | string; n: unknown; z?: unknown };
  const edit = (change: (metadata: Edited) => void) => {
    const metadata: Edited = structuredClone(METADATA);
    change(metadata);
    return { ...PROFILE, metadata } as unknown as JsonValue;
  };
  const known = (more?: Json): JourneyOptions => ({ deviceProfiles: { [ID]: [stored("d1", Date.now(), more)] } });
  it.each<[string, number, (metadata: Edited) => void]>([
    ["nothing", 0, () => {}],
    ["one entry", 1, (m) => { m.g = { ...METADATA.g, a: "z" }; }],
    ["two entries of one object", 2, (m) => { m.g = { ...METADATA.g, a: "z", b: "z" }; }],
    ["two entries of a nested object", 2, (m) => { m.h.x.p = m.h.x.q = "z"; }],
    ["entries of two objects", 2, (m) => { m.g = { ...METADATA.g, a: "z" }; m.h.x.p = "z"; }],
    ["a whole object gone", 1, (m) => { delete (m as { g?: unknown }).g; }],
    ["two entries gone", 2, (m) => { m.g = { c: "3" } as Edited["g"]; }],
    ["an object more", 1, (m) => { m.z = { a: 1, b: 2 }; }],
    ["an array", 1, (m) => { m.l = ["3", "2"]; }],
    ["an object that is now text", 1, (m) => { m.g = "s"; }],
    ["a null set", 1, (m) => { m.n = "z"; }],
  ])("counts %s as %i", async (_name, count, change) => {
    const options = known();
    const at = async (acceptableVariance: number) => outcome(await (await journey({ then: "match", node: { acceptableVariance }, options })).answer(edit(change)));
    expect(await at(count)).toBe("true");
    if (count) expect(await at(count - 1)).toBe("false");
  });
  it.each<[string, string, JsonValue, JourneyOptions]>([
    ["true whatever the location", "true", { ...PROFILE, location: { latitude: 50 } }, known()],
    ["unknownDevice for another identifier", "unknownDevice", { ...PROFILE, identifier: "d9" }, known()],
    ["unknownDevice for a user with none", "unknownDevice", PROFILE, {}],
    ["unknownDevice for one stored without metadata", "unknownDevice", PROFILE, known({})],
  ])("takes %s", async (_name, expected, profile, options) => {
    expect(outcome(await (await journey({ then: "match", options })).answer(profile))).toBe(expected);
  });
  it("finds the user by _id in username too, and dates the matched profile", async () => {
    const options = { deviceProfiles: { [ID]: [stored("d1", 5)] }, now: () => 7_000_000n };
    const { answer, emulator } = await journey({ then: "match", username: ID, options });
    expect(outcome(await answer(PROFILE))).toBe("true");
    expect(emulator.deviceProfiles(ID)).toEqual([stored("d1", 7)]);
  });
  it("dates it in a fork alone", async () => {
    const { answer, emulator } = await journey({ then: "match", options: { deviceProfiles: { [ID]: [stored("d1", 5)] }, now: () => 7_000_000n } });
    const fork = emulator.fork();
    expect(outcome(await answer(PROFILE, fork))).toBe("true");
    expect([fork, emulator].map((one) => one.deviceProfiles(ID)[0]!.lastSelectedDate)).toEqual([7, 5]);
  });
  it.each<[string, Setup, JsonValue]>([
    ["no metadata", {}, { identifier: "d1" }],
    ["an unknown user", { username: "nobody" }, PROFILE],
    ["no user", { username: null }, PROFILE],
  ])("fails the login for %s", async (_name, setup, profile) => {
    expect(await (await journey({ then: "match", options: known(), ...setup })).answer(profile)).toMatchObject(LOGIN_FAILURE);
  });
  it("fails the login with no profile in state", async () => {
    expect(await (await journey({ then: "match", bare: true })).send()).toMatchObject(LOGIN_FAILURE);
  });
  it.each<[string, RegExp, Json, JourneyOptions]>([
    ["useScript", /^.*DeviceMatchNode useScript: true.*$/s, { useScript: true }, {}],
    ["an expired profile", /^.*older than its expiration.*$/s, {}, { deviceProfiles: { [ID]: [stored("d1", 5)] } }],
  ])("fails loudly on %s", async (_name, message, node, options) => {
    expectEmulationFailure(message);
    expect(await (await journey({ then: "match", node, options })).answer(PROFILE)).toMatchObject({ status: 501 });
  });
});

describe("DeviceSaveNode", () => {
  const now = () => 9_000_000n;
  const saved = async (setup: Setup, profile: JsonValue = PROFILE) => {
    const { answer, emulator } = await journey({ then: "save", ...setup, options: { now, ...setup.options } });
    expect(outcome(await answer(profile))).toBe("outcome");
    return emulator.deviceProfiles(ID);
  };
  it.each<[string, Json, JsonValue, Json]>([
    ["the whole profile, less keys of its own", {}, { ...PROFILE, zz: 1 }, { metadata: METADATA, location: LOCATION }],
    ["no metadata", { saveDeviceMetadata: false }, PROFILE, { location: LOCATION }],
    ["no location", { saveDeviceLocation: false }, PROFILE, { metadata: METADATA }],
    ["an identifier alone", {}, { identifier: "d1" }, {}],
  ])("stores %s", async (_name, node, profile, expected) => {
    expect(await saved({ node }, profile)).toEqual([stored("d1", 9, expected)]);
  });
  it("replaces the profile of the same identifier and keeps the most recently used", async () => {
    const options = { deviceProfiles: { [ID]: [stored("d2", 4), stored("d1", 3), stored("d3", 2)] } };
    const seen = async (maxSavedProfiles: number) => (await saved({ node: { maxSavedProfiles }, options })).map(({ identifier, lastSelectedDate }) => [identifier, lastSelectedDate]);
    expect(await seen(3)).toEqual([["d3", 2], ["d2", 4], ["d1", 9]]);
    expect(await seen(2)).toEqual([["d2", 4], ["d1", 9]]);
  });
  it("a fork has the profiles saved before it, and its own after", async () => {
    const { emulator, answer } = await journey({ then: "save" });
    await answer(PROFILE);
    const fork = emulator.fork();
    expect(fork.deviceProfiles(ID)).toEqual(emulator.deviceProfiles(ID));
    expect(fork.deviceProfiles(ID)).toHaveLength(1);
    await answer({ ...PROFILE, identifier: "d2" }, fork);
    expect([fork, emulator].map((one) => one.deviceProfiles(ID).map(({ identifier }) => identifier))).toEqual([["d1", "d2"], ["d1"]]);
  });
  it.each([0, -1, 1.5])("fails loudly on maxSavedProfiles %s", async (maxSavedProfiles) => {
    expectEmulationFailure(/^.*DeviceSaveNode maxSavedProfiles.*$/s);
    expect(await (await journey({ then: "save", node: { maxSavedProfiles } })).answer(PROFILE)).toMatchObject({ status: 501 });
  });
  it.each<[string, Setup]>([["an unknown user", { username: "nobody" }], ["no user", { username: null }]])("fails the login for %s", async (_name, setup) => {
    expect(await (await journey({ then: "save", ...setup })).answer(PROFILE)).toMatchObject(LOGIN_FAILURE);
  });
  it("fails the login with no profile in state", async () => {
    expect(await (await journey({ then: "save", bare: true })).send()).toMatchObject(LOGIN_FAILURE);
  });
});

it("a device node whose outcome is declared sends nothing and takes it", async () => {
  const options = { declaredOutcomes: { c: { outcome: "outcome" }, n: { outcome: "unknownDevice" } } };
  expect(shown(await (await journey({ then: "match", options })).send())).toBe("unknownDevice null");
});
