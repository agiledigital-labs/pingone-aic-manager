/** Journey emulator gaps, round 7 (measured 2026-12-27); generic trees only. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../../src/journey/index.ts";
import type { JourneyConfigInput } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

const script = (source: string) => ({ evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") });
const widget = {
  name: "widget",
  schema: { properties: { text: { type: "string" }, n: { type: "object" }, count: { type: "number" } } },
};
const newIdm = () => new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [widget] } }), runner);

/** A one-tree journey of scripted decisions, each going to the next on `true`; the last reaches Success. */
function chain(sources: string[], tree: Record<string, unknown> = {}): JourneyConfigInput {
  const id = (i: number) => (i < sources.length ? `n${i}` : SUCCESS);
  return {
    realm: "alpha",
    trees: {
      t: {
        ...tree,
        entryNodeId: "n0",
        nodes: Object.fromEntries(
          sources.map((_s, i) => [id(i), { nodeType: "ScriptedDecisionNode", connections: { true: id(i + 1), false: FAILURE } }]),
        ),
      },
    },
    nodes: {
      ScriptedDecisionNode: Object.fromEntries(sources.map((_s, i) => [id(i), { script: id(i), outcomes: ["true", "false"] }])),
    },
    scripts: Object.fromEntries(sources.map((source, i) => [id(i), script(source)])),
  };
}
const start = (emu: JourneyEmulator, body: JsonValue = {}) =>
  emu.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body });
/** What the last script reports, sent as a HiddenValueCallback. */
const REPORT = (expression: string) =>
  `var r;try{r=${expression};}catch(e){r='threw '+String(e.message||e);}callbacksBuilder.hiddenValueCallback('r',JSON.stringify(r===undefined?'undefined':r));`;
async function report(sources: string[], idm = newIdm(), http?: ConstructorParameters<typeof JourneyEmulator>[3]): Promise<unknown> {
  const result = await start(new JourneyEmulator(new JourneyConfig(chain(sources)), runner, idm, http));
  expect(result).toMatchObject({ status: 200 });
  const callbacks = (result.body as unknown as { callbacks: { output: { name: string; value: string }[] }[] }).callbacks;
  return JSON.parse(callbacks[0]!.output.find((field) => field.name === "value")!.value);
}
const NEXT = "action.goTo('true');";

describe("openidm from a journey script", () => {
  it("query takes its fields as a third argument; null and [] return every default field", async () => {
    const seen = await report([
      REPORT(
        "(openidm.create('managed/widget','w1',{text:'a',count:2})," +
          "[['text'],[],null].map(function(f){return Object.keys(openidm.query('managed/widget',{_queryFilter:'true'},f).result[0]).sort().join();}))",
      ),
    ]);
    expect(seen).toEqual(["_id,_rev,text", "_id,_rev,count,text", "_id,_rev,count,text"]);
  });
  it("query refuses a string of fields, and an array beside _fields, with AIC's errors", async () => {
    expect(await report([REPORT("openidm.query('managed/widget',{_queryFilter:'true'},'text')")])).toMatch(
      /^threw .*Can't find method org\.forgerock\.openam\.integration\.idm\.scripting\.IdmIntegrationServiceScriptWrapper\.query\(string,object,string\)\.$/,
    );
    expect(await report([REPORT("openidm.query('managed/widget',{_queryFilter:'true',_fields:'text'},['text'])")])).toContain(
      "Unrecognized request parameter '_fields'",
    );
  });
  it("undefined at any depth of create, update and patch content is stored as null", async () => {
    const idm = newIdm();
    const read = async () => (await idm.request({ method: "GET", path: "managed/widget/w1" })).body as Record<string, JsonValue>;
    await report([REPORT("(openidm.create('managed/widget','w1',{text:'a',n:{u:undefined,l:[1,undefined]}}),1)")], idm);
    expect((await read()).n).toEqual({ u: null, l: [1, null] });
    await report([REPORT("(openidm.update('managed/widget/w1',null,{text:'b',n:{d:{u:undefined}}}),1)")], idm);
    expect((await read()).n).toEqual({ d: { u: null } });
    await report([REPORT("(openidm.patch('managed/widget/w1',null,[{operation:'replace',field:'/n',value:{p:undefined}}]),1)")], idm);
    expect((await read()).n).toEqual({ p: null });
  });
});

describe("a concatenated string in shared state", () => {
  const PUT = "var r=String(nodeState.get('realm'));var c=r+r;nodeState.putShared('k',c);";
  const SEND = (value: string) =>
    REPORT(`httpClient.send('https://service.example.com/x',{method:'GET',headers:{'x-probe':${value}}}).get().status`);
  const http = { http: () => ({ status: 200 }) };
  it("read back with nodeState.get works as a header value, in the same node and the next", async () => {
    expect(await report([PUT + SEND("nodeState.get('k')")], newIdm(), http)).toBe(200);
    expect(await report([PUT + NEXT, SEND("nodeState.get('k')")], newIdm(), http)).toBe(200);
  });
  // The next node in the same request refuses it too on AIC (2026-12-27), and here does not: docs/rhino-local-gaps.md.
  it.each([["itself, from a top-level variable", "c"], ["from inside a stored object", "nodeState.get('o').h"]])("is refused as a header value: %s", async (_name, value) => {
    expect(await report([`${PUT}nodeState.putShared('o',{h:c});${SEND(value)}`], newIdm(), http)).toBe("threw Cannot add values for key 'x-probe': /alpha/alpha");
  });
});

describe("merging a string built with + (doc 12)", () => {
  it.each(["mergeShared", "mergeTransient"])("%s takes one, from a top-level variable too", async (merge) => {
    expect(await report([`var r=String(nodeState.get('realm')),c=r+r;nodeState.${merge}({k:c,i:r+r,l:[c]});nodeState.mergeShared({objectAttributes:{givenName:c}});` +
      REPORT("[nodeState.get('k'),nodeState.get('i'),nodeState.get('l')[0],nodeState.get('objectAttributes').givenName].map(String)")])).toEqual(Array(4).fill("/alpha/alpha"));
  });
});

it("a string built with + prints in a stored object as any other string", async () => {
  expect(await report(["var r=String(nodeState.get('realm')),c=r+r;nodeState.mergeShared({objectAttributes:{t:c,i:r+r}});" +
    REPORT("[String(nodeState.get('objectAttributes'))]")])).toEqual(['{ "t": "/alpha/alpha", "i": "/alpha/alpha" }']);
});

describe("a journey's enabled (doc 25)", () => {
  const LOGIN = "nodeState.putShared('username','u1');nodeState.putShared('r',1);callbacksBuilder.hiddenValueCallback('r','1');";
  const status = async (enabled: unknown, esv: Record<string, string> = {}) => {
    const emu = new JourneyEmulator(new JourneyConfig(chain([LOGIN], { enabled })), runner, newIdm(), { esv });
    const { status, body } = await start(emu);
    return status === 200 ? 200 : [status, (body as { message: string }).message];
  };
  const OFF = [400, "No Configuration found"];
  it.each([
    [true, {}, 200],
    [false, {}, OFF],
    [{ $bool: "false" }, {}, OFF],
    [{ $bool: "&{esv.flag}" }, { "esv.flag": "true" }, 200],
    [{ $bool: "&{esv.flag}" }, { "esv.flag": "false" }, OFF],
    [{ $bool: "&{esv.flag}" }, { "esv.flag": "yes" }, OFF],
    [{ $bool: "&{esv.flag|false}" }, {}, OFF],
    [{ $bool: "&{esv.flag|false}" }, { "esv.flag": "true" }, 200],
  ])("%j with %j", async (enabled, esv, expected) => {
    expect(await status(enabled, esv as Record<string, string>)).toEqual(expected);
  });
  it("an ESV the test did not declare is a fault", async () => {
    expectEmulationFailure("ESV placeholder not configured: esv.flag");
    expect(await status({ $bool: "&{esv.flag}" })).toEqual([501, expect.stringContaining("esv.flag")]);
  });
});
