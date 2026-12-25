import { expect, it } from "vitest";
import { SUCCESS_NODE_ID } from "../../../src/aic/constants.ts";
import { useRunner } from "../../../src/harness/index.ts";
import { IdmConfig, IdmEmulator } from "../../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../../../src/journey/index.ts";

/** A journey whose script runs behind the class shutter; `hook` adds an IDM script, which does not. */
export function runnerFile(hook: boolean): void {
  const jvm = useRunner();
  it("runs a journey", async () => {
    const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [
      { name: "thing", schema: { type: "object", properties: { label: { type: "string" } } },
        ...(hook ? { onCreate: { type: "text/javascript", source: "object.label = 'hooked';" } } : {}) },
    ] } }), jvm.runner);
    const emu = new JourneyEmulator(new JourneyConfig({
      realm: "alpha",
      trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS_NODE_ID } } } } },
      nodes: { ScriptedDecisionNode: { n: { script: "s", outcomes: ["true"] } } },
      scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from("callbacksBuilder.textOutputCallback(0, typeof leaked + typeof String.prototype.leaked); leaked = 1; String.prototype.leaked = 1;").toString("base64") } },
    }), jvm.runner, idm);
    const response = await emu.request({ method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body: {} });
    expect(response.status).toBe(200);
    // The JVM is shared with the file before; what its script left on the globals is not.
    expect(JSON.stringify(response.body)).toContain("undefinedundefined");
    if (hook) expect((await idm.request({ method: "POST", path: "managed/thing", query: { _action: "create" }, body: {} })).body).toMatchObject({ label: "hooked" });
  });
}
