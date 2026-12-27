/** Loading a pulled configuration checkout: the layout is fr-config-manager's, the content invented. */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { useRunner } from "../../src/harness/index.ts";
import { IdmConfig, IdmEmulator, readExportedIdm } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator, readExportedJourneys } from "../../src/journey/index.ts";

const jvm = useRunner();
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "rhino-export-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function put(path: string, body: unknown): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof body === "string" ? body : JSON.stringify(body));
}
const REALM = "realms/alpha";
const [PAGE, CHILD, CUSTOM, SCRIPTED, SCRIPT, LIBRARY] = [1, 2, 3, 4, 5, 6].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string, string, string, string];
const node = (id: string, type: string, rest: object = {}) => ({ _id: id, _rev: "1", _type: { _id: type, name: type, collection: true }, ...rest });

function checkout(): void {
  put(`${REALM}/journeys/Log In/Log In.json`, {
    _id: "Log In", _rev: "1", entryNodeId: PAGE, enabled: true, innerTreeOnly: false, mustRun: false, uiConfig: {},
    staticNodes: { startNode: { x: 70, y: 80 } },
    nodes: {
      [PAGE]: { nodeType: "PageNode", displayName: "Page", x: 1, y: 2, connections: { outcome: CUSTOM } },
      [CUSTOM]: { nodeType: "designer-abc123", displayName: "Custom", connections: { on: SCRIPTED } },
      [SCRIPTED]: { nodeType: "ScriptedDecisionNode", displayName: "Show", connections: { true: SUCCESS } },
    },
  });
  put(`${REALM}/journeys/Log In/nodes/Page - ${PAGE}.json`, node(PAGE, "PageNode", {
    nodes: [{ _id: CHILD, nodeType: "UsernameCollectorNode", displayName: "Name" }], pageHeader: { en: "Hello" }, pageDescription: {},
  }));
  put(`${REALM}/journeys/Log In/nodes/Page - ${PAGE}/Name - ${CHILD}.json`, node(CHILD, "UsernameCollectorNode"));
  put(`${REALM}/journeys/Log In/nodes/Custom - ${CUSTOM}.json`, node(CUSTOM, "designer-abc123"));
  put(`${REALM}/journeys/Log In/nodes/Show - ${SCRIPTED}.json`, node(SCRIPTED, "ScriptedDecisionNode", { script: SCRIPT, outcomes: ["true"], inputs: ["*"], outputs: ["*"] }));
  const script = (id: string, name: string, context: string, body: string) => {
    put(`${REALM}/scripts/scripts-config/${id}.json`, { _id: id, name, context, language: "JAVASCRIPT", evaluatorVersion: "2.0", script: { file: `scripts-content/${context}/${name}.js` } });
    put(`${REALM}/scripts/scripts-content/${context}/${name}.js`, body);
  };
  script(LIBRARY, "greeting", "LIBRARY", "exports.hello = function (name) { return 'Grüezi ' + name; };");
  script(SCRIPT, "show", "AUTHENTICATION_TREE_DECISION_NODE", `
    var thing = openidm.create("managed/alpha_thing", null, {});
    callbacksBuilder.textOutputCallback(0, [require("greeting").hello(nodeState.get("username")), nodeState.get("flag"), thing.label].join("|"));`);
  put("custom-nodes/nodes/Toggle/Toggle.json", { _id: "abc123-1", serviceName: "abc123", displayName: "Toggle", outcomes: ["on"], errorOutcome: false, inputs: [], outputs: [], properties: {}, script: { file: "Toggle.js" } });
  put("custom-nodes/nodes/Toggle/Toggle.js", 'nodeState.putShared("flag", "set"); outcome = "on";');
  put("managed-objects/alpha_thing/alpha_thing.json", {
    name: "alpha_thing", onCreate: { type: "text/javascript", globals: {}, file: "alpha_thing.onCreate.js" },
    schema: { type: "object", properties: { label: { type: "string" } } },
  });
  put("managed-objects/alpha_zone/alpha_zone.json", { name: "alpha_zone", onSync: { type: "text/javascript", file: "roles/onSync-roles.js" }, schema: { type: "object", properties: {} } });
  put("managed-objects/alpha_thing/alpha_thing.onCreate.js", "object.label = 'hooked';");
  put("endpoints/hello/hello.json", { _id: "endpoint/hello", type: "text/javascript", file: "hello.js", context: "endpoint/hello", description: "" });
  put("endpoints/hello/hello.js", "({ hello: true })");
}

it.each(["../alpha", "other/../alpha", "", "."])("refuses the realm %j before reading anything", (realm) => {
  checkout();
  expect(() => readExportedJourneys(root, realm)).toThrow("is not a realm name");
});

it("a pulled checkout runs: page children, a library, a custom node, a managed hook and an endpoint", async () => {
  checkout();
  const idm = new IdmEmulator(new IdmConfig({ ...readExportedIdm(root), sync: { mappings: [] } }), jvm.runner);
  const journey = new JourneyEmulator(new JourneyConfig(readExportedJourneys(root)), jvm.runner, idm);
  const post = (body: object) => journey.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "Log In" }, body: body as never });
  const first = (await post({})).body as unknown as { callbacks: { type: string; input: { value: string }[] }[] };
  expect(first.callbacks.map((one) => one.type)).toEqual(["NameCallback"]);
  first.callbacks[0]!.input[0]!.value = "Zoë";
  expect(JSON.stringify((await post(first)).body)).toContain("Grüezi Zoë|set|hooked");
  expect((await idm.request({ method: "GET", path: "endpoint/hello" })).body).toMatchObject({ hello: true });
});

it("keeps the file name of a script that is IDM's own, and leaves out what was not pulled", () => {
  checkout();
  const { managed, endpoints } = readExportedIdm(root);
  expect(managed.objects[0]).toMatchObject({ onCreate: { globals: {}, source: "object.label = 'hooked';" } });
  expect(managed.objects[1]!.onSync).toEqual({ type: "text/javascript", file: "roles/onSync-roles.js" });
  expect(managed.objects[0]!.onCreate).not.toHaveProperty("file");
  expect(Object.keys(endpoints)).toEqual(["hello"]);
  rmSync(join(root, "custom-nodes"), { recursive: true });
  rmSync(join(root, "endpoints"), { recursive: true });
  expect(readExportedJourneys(root).customNodeTypes).toEqual({});
  expect(readExportedIdm(root).endpoints).toEqual({});
});

it("reads the OAuth2 clients and the provider, and says nothing of a provider that was not pulled", () => {
  checkout();
  expect(readExportedJourneys(root)).toMatchObject({ oauthClients: {} });
  expect(readExportedJourneys(root)).not.toHaveProperty("oauthProvider");
  const client = { _id: "my app", coreOAuth2ClientConfig: { userpassword: null } }, provider = { _id: "", pluginsConfig: {} };
  put(`${REALM}/realm-config/agents/OAuth2Client/my app.json`, client);
  put(`${REALM}/services/oauth-oidc.json`, provider);
  const config = new JourneyConfig(readExportedJourneys(root));
  expect(config.oauthClients).toEqual({ "my app": client });
  expect(config.oauthProvider).toEqual(provider);
});

it("reads the sync mappings with every script put back, and says nothing of sync when none were pulled", () => {
  checkout();
  expect(readExportedIdm(root)).not.toHaveProperty("sync");
  put("sync/mappings/thing_other/thing_other.json", { _id: "sync/thing_other", name: "thing_other", source: "managed/alpha_thing", target: "managed/alpha_other",
    onCreate: { type: "text/javascript", file: "thing_other.onCreate.js" }, policies: [{ action: { type: "text/javascript", file: "roles/own.js" }, situation: "ABSENT" }],
    properties: [{ source: "a", target: "b", transform: { type: "text/javascript", file: "thing_other.b.js" } }] });
  put("sync/mappings/thing_other/thing_other.onCreate.js", "target.x = 1;");
  put("sync/mappings/thing_other/thing_other.b.js", "source;");
  const exported = readExportedIdm(root);
  expect(exported.sync.mappings).toEqual([{ _id: "sync/thing_other", name: "thing_other", source: "managed/alpha_thing", target: "managed/alpha_other",
    onCreate: { type: "text/javascript", source: "target.x = 1;" }, policies: [{ action: { type: "text/javascript", file: "roles/own.js" }, situation: "ABSENT" }],
    properties: [{ source: "a", target: "b", transform: { type: "text/javascript", source: "source;" } }] }]);
  expect(new IdmConfig(exported).syncMappings("alpha_thing").map((one) => one.name)).toEqual(["thing_other"]);
});

it("puts a source back only where a script is declared, never in data of the same shape", () => {
  checkout();
  const script = { type: "text/javascript", file: "alpha_thing.onCreate.js" };
  put("managed-objects/alpha_thing/alpha_thing.json", { name: "alpha_thing", onRead: script, actions: { go: script },
    schema: { type: "object", default: script, properties: { onStore: { type: "object", default: script, onStore: script } } } });
  const inlined = { type: "text/javascript", source: "object.label = 'hooked';" };
  expect(readExportedIdm(root).managed.objects[0]).toEqual({ name: "alpha_thing", onRead: inlined, actions: { go: inlined },
    schema: { type: "object", default: script, properties: { onStore: { type: "object", default: script, onStore: inlined } } } });
  put("endpoints/hello/hello.json", { _id: "endpoint/hello", type: "scripted", script: { type: "text/javascript", file: "hello.js" }, data: { file: "hello.js" } });
  expect(readExportedIdm(root).endpoints.hello).toEqual({ type: "scripted", script: { type: "text/javascript", source: "({ hello: true })" }, data: { file: "hello.js" } });
});

it.each([
  ["a tree", `${REALM}/journeys/Log In/Log In.json`, `${REALM}/journeys/Other/Other.json`],
  ["a script", `${REALM}/scripts/scripts-config/${SCRIPT}.json`, `${REALM}/scripts/scripts-config/copy.json`],
  ["a custom node", "custom-nodes/nodes/Toggle/Toggle.json", "custom-nodes/nodes/Other/Other.json"],
])("refuses two versions of %s, and takes the same one twice", (_name, from, to) => {
  checkout();
  if (from.startsWith("custom")) put("custom-nodes/nodes/Other/Toggle.js", readFileSync(join(root, "custom-nodes/nodes/Toggle/Toggle.js"), "utf8"));
  const body = JSON.parse(readFileSync(join(root, from), "utf8")) as object;
  put(to, body);
  expect(() => readExportedJourneys(root)).not.toThrow();
  put(to, { ...body, description: "another" });
  expect(() => readExportedJourneys(root)).toThrow(/differs from another file for the same id/);
});

it.each([
  ["a journey script", `${REALM}/scripts/scripts-config/${SCRIPT}.json`, { script: { file: "../outside.js" } }],
  ["a custom node", "custom-nodes/nodes/Toggle/Toggle.json", { script: { file: "../outside.js" } }],
  ["a managed hook", "managed-objects/alpha_thing/alpha_thing.json", { onCreate: { type: "text/javascript", file: "../outside.js" } }],
  ["an endpoint", "endpoints/hello/hello.json", { file: "../outside.js" }],
])("refuses the source of %s from outside its own directory", (_name, path, change) => {
  checkout();
  for (const directory of [REALM, "custom-nodes/nodes", "managed-objects", "endpoints"]) put(`${directory}/outside.js`, "1");
  put(path, { ...JSON.parse(readFileSync(join(root, path), "utf8")) as object, ...change });
  expect(() => [readExportedJourneys(root), readExportedIdm(root)]).toThrow(/names \.\.\/outside\.js, which is outside/);
});

it.each([
  ["a tree", `${REALM}/journeys/Log In/Log In.json`, { _id: "__proto__" }],
  ["a node", `${REALM}/journeys/Log In/nodes/Show - ${SCRIPTED}.json`, { _id: "__proto__" }],
  ["a node type", `${REALM}/journeys/Log In/nodes/Show - ${SCRIPTED}.json`, { _type: { _id: "__proto__" } }],
  ["a script", `${REALM}/scripts/scripts-config/${SCRIPT}.json`, { _id: "__proto__" }],
  ["an endpoint", "endpoints/hello/hello.json", { _id: "endpoint/__proto__" }],
])("refuses the id __proto__ for %s rather than losing it", (_name, path, change) => {
  checkout();
  put(path, { ...JSON.parse(readFileSync(join(root, path), "utf8")) as object, ...change });
  expect(() => [readExportedJourneys(root), readExportedIdm(root)]).toThrow(/uses the id __proto__/);
  expect(Object.hasOwn(Object.prototype, "x")).toBe(false);
});

it.each([
  ["a managed hook", "managed-objects/alpha_thing/alpha_thing.onCreate.js"],
  ["an endpoint", "endpoints/hello/hello.js"],
])("a split source of %s that is not there is an error, not one of IDM's scripts", (_name, path) => {
  checkout();
  rmSync(join(root, path));
  expect(() => readExportedIdm(root)).toThrow(path);
});

it("a link to nothing where a part of the checkout goes is an error", () => {
  checkout();
  for (const part of ["endpoints", "custom-nodes/nodes"]) {
    rmSync(join(root, part), { recursive: true });
    symlinkSync(join(root, "nowhere"), join(root, part));
  }
  expect(() => readExportedIdm(root)).toThrow(/ENOENT/);
  expect(() => readExportedJourneys(root)).toThrow(/ENOENT/);
});

it.each(["name", "context", "language"])("refuses a script with no %s, which AIC does too", (key) => {
  checkout();
  const path = `${REALM}/scripts/scripts-config/${SCRIPT}.json`;
  put(path, { ...JSON.parse(readFileSync(join(root, path), "utf8")) as object, [key]: undefined });
  expect(() => readExportedJourneys(root)).toThrow(new RegExp(`${SCRIPT}\\.json has no ${key}`));
});

it("follows a link to a directory as it does one to a file", () => {
  checkout();
  const read = () => [readExportedIdm(root), readExportedJourneys(root)];
  const before = read();
  for (const path of ["managed-objects/alpha_thing", `${REALM}/journeys/Log In`, `${REALM}/journeys`]) {
    const real = join(root, `real-${path.replaceAll("/", "-")}`);
    renameSync(join(root, path), real);
    symlinkSync(real, join(root, path));
  }
  expect(read()).toEqual(before);
});

it("names the path of anything it cannot read", () => {
  expect(() => readExportedJourneys(root)).toThrow(/realms\/alpha\/journeys does not exist/);
  expect(() => readExportedIdm(root)).toThrow(/managed-objects does not exist/);
  checkout();
  expect(() => readExportedJourneys(root, "bravo")).toThrow(/realms\/bravo\/journeys does not exist/);
  put(`${REALM}/journeys/Log In/nodes/Name - x.json`, { _id: "x" });
  expect(() => readExportedJourneys(root)).toThrow(/Name - x\.json has no _type/);
  put(`${REALM}/journeys/Log In/nodes/Name - x.json`, "{");
  expect(() => readExportedJourneys(root)).toThrow(/cannot read .*Name - x\.json/);
  // One node of a type and id in a realm: the same file twice is fine, two versions are not.
  put(`${REALM}/journeys/Log In/nodes/Name - x.json`, node(CHILD, "UsernameCollectorNode"));
  expect(() => readExportedJourneys(root)).not.toThrow();
  put(`${REALM}/journeys/Log In/nodes/Name - x.json`, node(CHILD, "UsernameCollectorNode", { more: true }));
  expect(() => readExportedJourneys(root)).toThrow(/differs from another file for the same id/);
  rmSync(join(root, `${REALM}/journeys/Log In/nodes/Name - x.json`));
  rmSync(join(root, `${REALM}/scripts/scripts-content/LIBRARY/greeting.js`));
  expect(() => readExportedJourneys(root)).toThrow(/cannot read .*greeting\.js/);
});

it("refuses two scripts whose sources a pull wrote to one file", () => {
  checkout();
  const path = `${REALM}/scripts/scripts-config/`;
  const library = JSON.parse(readFileSync(join(root, path, `${LIBRARY}.json`), "utf8")) as object;
  put(`${path}other.json`, { ...library, _id: "00000000-0000-4000-8000-000000000009", name: "greet*ing" });
  expect(() => readExportedJourneys(root)).toThrow(/both name scripts-content\/LIBRARY\/greeting\.js/);
});
