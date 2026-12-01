import { describe, expect, it } from "vitest";
import { JourneyConfig } from "../../src/journey/index.ts";
import { Deployments, parseProjects, ProjectsError, DeployError } from "../../src/demo/projects.ts";
import { changePath, deployRecords } from "../../src/demo/deploy-records.ts";
import { configInput, mixJson, payload, scriptDoc, T0 } from "./rig.ts";

const base = () => ({ config: new JourneyConfig(configInput()), engine: {}, mix: mixJson() });
const deployments = (projects: unknown): Deployments => new Deployments(base(), parseProjects(JSON.stringify(projects)));
const refusal = (projects: unknown): string[] => {
  try {
    deployments(projects);
  } catch (error) {
    if (error instanceof ProjectsError) return [...error.problems];
    throw error;
  }
  throw new Error("expected a refusal");
};

const broken = { label: "Check broken", scripts: { pass: scriptDoc("action.goTo('false');") } };

describe("the projects file", () => {
  it("refuses unknown fields, a missing label, duplicate and numeric ids, and an empty file, listing every problem", () => {
    expect(() =>
      parseProjects(JSON.stringify({ a: { label: "A", states: [{ label: "x", id: "7" }, { label: "y", id: "z" }, { label: "w", id: "z", extra: 1 }] }, "bad name": { states: [] } })),
    ).toThrow(ProjectsError);
    try {
      parseProjects(JSON.stringify({ a: { label: "A", states: [{ label: "x", id: "7" }, { label: "y", id: "z" }, { label: "w", id: "z", extra: 1 }] }, "bad name": { states: [] } }));
    } catch (error) {
      const text = (error as ProjectsError).problems.join("\n");
      expect(text).toMatch(/all digits/);
      expect(text).toMatch(/"z" is used twice/);
      expect(text).toMatch(/extra: unknown field/);
      expect(text).toMatch(/bad name.*URL path segment/);
      expect(text).toMatch(/"bad name"\]\.label/);
    }
    expect(() => parseProjects("{}")).toThrow(/has no projects/);
    expect(() => parseProjects("[")).toThrow(/not JSON/);
  });

  it("refuses a fragment that changes the mix's users, or names a mix journey that is not there", () => {
    expect(() => parseProjects(JSON.stringify({ a: { label: "A", states: [{ label: "x", mix: { journeys: { "tree-a": { users: { count: 3 } } } } }] } }))).toThrow(/cannot change in a deploy/);
    expect(refusal({ a: { label: "A", states: [{ label: "x" }, { label: "y", mix: { journeys: { nope: { abandon: 0 } } } }] } })[0]).toMatch(/states\[1\].*"nope" is not in the mix file/);
  });
});

describe("startup validation", () => {
  it("refuses at startup a state whose merged journeys are invalid, naming the project and state", () => {
    const problems = refusal({
      a: { label: "A", states: [{ label: "ok" }, { label: "page in page", nodes: { PageNode: { p: { nodes: [{ nodeType: "PageNode", _id: "q" }, { nodeType: "ScriptedDecisionNode", _id: "login" }] } } } }] },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^projects\["a"\]\.states\[1\] \(page in page\): .*Illegal child node type: PageNode/);
  });

  it("refuses a state whose mix fragment makes the mix invalid", () => {
    const problems = refusal({ a: { label: "A", states: [{ label: "ok" }, { label: "bad mix", mix: { journeys: { "tree-a": { abandon: 7 } } } }] } });
    expect(problems[0]).toMatch(/states\[1\] \(bad mix\).*abandon/);
  });

  it("refuses a state whose ESV name is not an ESV name", () => {
    expect(() => parseProjects(JSON.stringify({ a: { label: "A", states: [{ label: "x", engine: { esv: { "not-esv": "x" } } }] } }))).toThrow(/full ESV name/);
  });

  it("refuses two projects that change the same script, naming both", () => {
    const [p] = refusal({
      a: { label: "A", states: [{ label: "0" }, broken] },
      b: { label: "B", states: [{ label: "0" }, { label: "1", scripts: { pass: scriptDoc("action.goTo('true');") } }] },
    });
    expect(p).toMatch(/projects "a" and "b" both change script "pass"/);
  });

  it("refuses two projects that change the same tree, node, ESV or mix journey", () => {
    const tree = { "tree-a": configInput().trees["tree-a"] };
    const esv = { "esv.x.y": "1" };
    const mix = { journeys: { "tree-a": { abandon: 0.2 } } };
    const a = { label: "A", states: [{ label: "0" }, { label: "1", trees: tree, nodes: { ScriptedDecisionNode: { login: configInput().nodes["ScriptedDecisionNode"]!["login"] } }, engine: { esv }, mix }] };
    const problems = refusal({ a, b: a });
    expect(problems.join("\n")).toMatch(/tree "tree-a"/);
    expect(problems.join("\n")).toMatch(/node ScriptedDecisionNode\/login/);
    expect(problems.join("\n")).toMatch(/ESV esv\.x\.y/);
    expect(problems.join("\n")).toMatch(/mix journey "tree-a"/);
  });

  it("allows projects that touch different things, in any combination of states", () => {
    const d = deployments({
      a: { label: "A", states: [{ label: "0" }, broken] },
      b: { label: "B", states: [{ label: "0" }, { label: "1", mix: { journeys: { "tree-a": { abandon: 0.5 } } } }] },
    });
    d.deploy("a", 1, T0);
    d.deploy("b", 1, T0);
    expect(d.current().mix.journeys["tree-a"]?.abandon).toBe(0.5);
    expect(Buffer.from(d.current().config.scripts["pass"]?.script ?? "", "base64").toString()).toContain("goTo('false')");
  });
});

describe("deploying", () => {
  const mfa = () => {
    const input = configInput();
    const tree = structuredClone(input.trees["tree-a"]!) as { nodes: Record<string, unknown> };
    const nodes = tree.nodes as Record<string, { connections: Record<string, string> }>;
    const after = { ...nodes["check"]!.connections }; // what comes after the check now comes after MFA
    nodes["check"]!.connections = { ...after, true: "mfa" };
    nodes["mfa"] = { nodeType: "ScriptedDecisionNode", displayName: "MFA", connections: after } as never;
    return { label: "Adds MFA", trees: { "tree-a": tree }, nodes: { ScriptedDecisionNode: { mfa: { script: "pass", outcomes: ["true", "false"] } } } };
  };
  const project = { login: { label: "Login", states: [{ label: "Baseline" }, mfa(), { ...mfa(), label: "MFA script broken", scripts: { pass: scriptDoc("action.goTo('false');") } }] } };

  it("reports the changed objects: scripts, then nodes, then trees; a create, an update, a delete", () => {
    const d = deployments(project);
    expect(d.deploy("login", 1, T0).changes).toEqual([
      { kind: "node", nodeType: "ScriptedDecisionNode", id: "mfa", op: "CREATE" },
      { kind: "tree", id: "tree-a", op: "UPDATE" },
    ]);
    expect(d.deploy("login", 2, T0).changes).toEqual([{ kind: "script", id: "pass", op: "UPDATE" }]);
    expect(d.deploy("login", "state-0", T0).changes).toEqual([
      { kind: "script", id: "pass", op: "UPDATE" },
      { kind: "node", nodeType: "ScriptedDecisionNode", id: "mfa", op: "DELETE" },
      { kind: "tree", id: "tree-a", op: "UPDATE" },
    ]);
    expect(d.deploy("login", 0, T0).changes).toEqual([]);
  });

  it("refuses an unknown project or state and leaves the live state alone; reports current and changedAt", () => {
    const d = deployments(project);
    const live = d.current();
    expect(() => d.deploy("nope", 0, T0)).toThrow(DeployError);
    expect(() => d.deploy("login", 9, T0)).toThrow(/no state 9/);
    expect(() => d.deploy("login", "nope", T0)).toThrow(DeployError);
    expect(d.current()).toBe(live);
    d.deploy("login", "state-1", T0 + 5n);
    expect(d.view()[0]).toMatchObject({ name: "login", current: 1, changedAt: T0 + 5n });
  });
});

describe("deploy records", () => {
  const at = { ns: T0, seed: "s", deployNo: 0, realm: "alpha", origin: "https://tenant.example.com" };

  it("writes the measured pair for an updated script, a single create or delete for the rest, one record per object", () => {
    const records = deployRecords(
      [
        { kind: "script", id: "pass", op: "UPDATE" },
        { kind: "node", nodeType: "ScriptedDecisionNode", id: "mfa", op: "CREATE" },
        { kind: "tree", id: "tree-a", op: "DELETE" },
      ],
      at,
    );
    const rows = records.map((r) => {
      const p = payload(r);
      return `${r.source} ${p["eventName"]} ${p["request"].operation} ${p["http"].request.method} ${new URL(p["http"].request.path).pathname.replace("/am/json/realms/root/realms/alpha", "")} ${p["response"]?.status ?? "-"} ${p["response"]?.statusCode ?? "-"}`;
    });
    expect(rows).toEqual([
      "am-access AM-ACCESS-ATTEMPT CREATE PUT /scripts/pass - -",
      "am-access AM-ACCESS-OUTCOME CREATE PUT /scripts/pass FAILED 412",
      "am-access AM-ACCESS-ATTEMPT UPDATE PUT /scripts/pass - -",
      "am-access AM-ACCESS-OUTCOME UPDATE PUT /scripts/pass SUCCESSFUL ",
      "am-access AM-ACCESS-ATTEMPT CREATE PUT /realm-config/authentication/authenticationtrees/nodes/ScriptedDecisionNode/mfa - -",
      "am-access AM-ACCESS-OUTCOME CREATE PUT /realm-config/authentication/authenticationtrees/nodes/ScriptedDecisionNode/mfa SUCCESSFUL ",
      "am-access AM-ACCESS-ATTEMPT DELETE DELETE /realm-config/authentication/authenticationtrees/trees/tree-a - -",
      "am-access AM-ACCESS-OUTCOME DELETE DELETE /realm-config/authentication/authenticationtrees/trees/tree-a SUCCESSFUL ",
    ]);
    const outcome = payload(records[3]!);
    expect(outcome["response"].detail.revision).toBeNull();
    expect(payload(records[5]!)["response"].detail.revision).toMatch(/^[0-9a-f]{16}$/);
    expect(payload(records[1]!)["response"].detail.reason).toBe("Script with UUID pass already exist in realm /alpha");
    // Attempt and outcome of one write share a transactionId; two objects do not.
    expect(payload(records[2]!)["transactionId"]).toBe(outcome["transactionId"]);
    expect(payload(records[4]!)["transactionId"]).not.toBe(outcome["transactionId"]);
  });

  it("is deterministic in the seed and the deploy number, and stamps every record after the deploy", () => {
    const change = [{ kind: "script", id: "pass", op: "UPDATE" }] as const;
    const a = deployRecords(change, at);
    expect(deployRecords(change, at)).toEqual(a);
    expect(deployRecords(change, { ...at, deployNo: 1 })).not.toEqual(a);
    for (const r of a) expect(Date.parse(r.timestamp)).toBeGreaterThan(Number(T0 / 1_000_000n));
  });

  it("names the object's path in the config API, per kind", () => {
    expect(changePath("alpha", { kind: "tree", id: "Login", op: "UPDATE" })).toBe("/am/json/realms/root/realms/alpha/realm-config/authentication/authenticationtrees/trees/Login");
  });
});
