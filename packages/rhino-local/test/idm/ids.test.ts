/** The id source for created objects that name no `_id`: random by default, injectable, scoped by `withIds`. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { RhinoRunner } from "../../src/runner.ts";
import { SUCCESS_NODE_ID } from "../../src/aic/constants.ts";
import { JourneyConfig, JourneyEmulator } from "../../src/journey/index.ts";
import { js, send, simple } from "./fixtures.ts";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); }, 30_000);

/** UUID-shaped ids (alpha_user refuses any other), the first group naming the source. */
const counter = (source: "own" | "scoped" | "journey"): (() => string) => {
  const group = { own: "0000000a", scoped: "0000000b", journey: "0000000c" }[source];
  let n = 0;
  return () => `${group}-0000-4000-8000-${String(++n).padStart(12, "0")}`;
};
const id = (source: "own" | "scoped" | "journey", n: number): string => {
  const group = { own: "0000000a", scoped: "0000000b", journey: "0000000c" }[source];
  return `${group}-0000-4000-8000-${String(n).padStart(12, "0")}`;
};
// A parent's create hook creates a child without naming its id, through the runner's host call.
const parented = { ...simple, onCreate: js("if (object.text === 'parent') { openidm.create('managed/widget', null, { text: 'child' }); }") };
const make = (newId?: () => string) =>
  new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [parented] } }), runner, newId === undefined ? {} : { newId });
const post = (emu: IdmEmulator, text: string) => send(emu, { method: "POST", path: "managed/widget", query: { _action: "create" }, body: { text } }, 201);
const ids = async (emu: IdmEmulator) =>
  ((await send(emu, { method: "GET", path: "managed/widget", query: { _queryFilter: "true" } })).result as { _id: string; text: string }[])
    .map((r) => `${r.text}:${r._id}`).sort();

describe("ids of created objects", () => {
  it("are random UUIDs by default", async () => {
    const emu = make();
    const a = await post(emu, "a"), b = await post(emu, "b");
    expect(a._id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a._id).not.toBe(b._id);
  });

  it("come from `newId` when given, in forks too", async () => {
    const emu = make(counter("own"));
    expect((await post(emu, "a"))._id).toBe(id("own", 1));
    expect((await post(emu.fork(), "b"))._id).toBe(id("own", 2));
  });

  it("come from the `withIds` source inside it, nested hook creates included, and the emulator's own outside", async () => {
    const emu = make(counter("own"));
    await emu.withIds(counter("scoped"), () => post(emu, "parent"));
    // Discriminating: the child is created by a script's host call, which arrives from the runner
    // outside the request's async context; without carrying the source it gets the emulator's own.
    expect(await ids(emu)).toEqual([`child:${id("scoped", 2)}`, `parent:${id("scoped", 1)}`]);
    expect((await post(emu, "after"))._id).toBe(id("own", 1));
  });

  it("a named _id is kept whatever the source", async () => {
    const emu = make(counter("own"));
    await emu.withIds(counter("scoped"), () => send(emu, { method: "POST", path: "managed/widget", query: { _action: "create" }, body: { _id: "chosen", text: "a" } }, 201));
    expect(await ids(emu)).toEqual(["a:chosen"]);
  });
});

describe("an alpha_user password's encoded body", () => {
  const users = (newId?: () => string) =>
    new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "alpha_user",
      schema: { properties: { userName: { type: "string" }, password: { type: "string" } } } }] } }), runner, newId === undefined ? {} : { newId });
  const stored = async (emu: IdmEmulator, ids?: () => string): Promise<string> => {
    const create = () => send(emu, { method: "POST", path: "managed/alpha_user", query: { _action: "create" }, body: { _id: id("own", 9), userName: "u", password: "Secret-1" } }, 201);
    await (ids === undefined ? create() : emu.withIds(ids, create));
    // An IDM script's read exposes the stored body (HTTP omits it), so a hook can log it.
    const read = await emu.hostRequest({ type: "call", id: "probe", seq: 1, method: "read", args: [`managed/alpha_user/${id("own", 9)}`] });
    const password = (read.body as { password: string }).password;
    expect(password).toMatch(/^\{PBKDF2-HMAC-SHA256\}[0-9a-f]{70}$/);
    expect(emu.verifyPassword(password, "Secret-1")).toBe(true);
    return password;
  };

  it("is keyed by the id source: the same source gives the same body, the default a fresh one", async () => {
    // Discriminating: a randomly keyed body differs between two emulators given the same source.
    expect(await stored(users(counter("own")))).toBe(await stored(users(counter("own"))));
    expect(await stored(users(), counter("scoped"))).toBe(await stored(users(), counter("scoped")));
    expect(await stored(users())).not.toBe(await stored(users()));
  });
});

describe("a journey engine's idmIds", () => {
  const script = (source: string) => ({ name: "s", evaluatorVersion: "2.0", language: "JAVASCRIPT", script: Buffer.from(source).toString("base64") });
  const users = () =>
    new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [{ name: "alpha_user", schema: { properties: { userName: { type: "string" } } } }] } }), runner, { newId: counter("own") });
  const config = new JourneyConfig({
    realm: "alpha",
    trees: {
      // A Create Object node creates in the engine itself; the script creates through a host call from the runner.
      node: { entryNodeId: "seed", nodes: { seed: { nodeType: "ScriptedDecisionNode", connections: { true: "create" } },
        create: { nodeType: "CreateObjectNode", connections: { CREATED: SUCCESS_NODE_ID, FAILURE: SUCCESS_NODE_ID } } } },
      script: { entryNodeId: "mk", nodes: { mk: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS_NODE_ID } } } },
    },
    nodes: {
      ScriptedDecisionNode: { seed: { script: "seed", outcomes: ["true"] }, mk: { script: "mk", outcomes: ["true"] } },
      CreateObjectNode: { create: { identityResource: "managed/alpha_user" } },
    },
    scripts: {
      seed: script("nodeState.putShared('username','u');nodeState.putShared('objectAttributes',{userName:'by-node'});action.goTo('true');"),
      mk: script("openidm.create('managed/alpha_user',null,{userName:'by-script'});nodeState.putShared('username','u');action.goTo('true');"),
    },
  });
  const start = (tree: string) => ({ method: "POST" as const, path: "/am/json/realms/root/realms/alpha/authenticate", query: { authIndexType: "service", authIndexValue: tree } });

  // Discriminating: each path loses the engine's source in its own way (the node runs inside the
  // request, the script's call arrives from the runner), and either loss falls back to the IDM's own.
  it.each([["node"], ["script"]])("names what a %s creates from the engine's source", async (tree) => {
    const idm = users();
    const engine = new JourneyEmulator(config, runner, idm, { idmIds: counter("journey") });
    const reply = await engine.request(start(tree));
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const rows = (await idm.request({ method: "GET", path: "managed/alpha_user", query: { _queryFilter: "true" } })).body as { result: { _id: string; userName: string }[] };
    expect(rows.result.map((r) => `${r.userName}:${r._id}`)).toEqual([`by-${tree}:${id("journey", 1)}`]);
  }, 60_000);
});
