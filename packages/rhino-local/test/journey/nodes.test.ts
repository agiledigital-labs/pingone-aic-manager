import { afterAll, beforeAll, expect, it } from "vitest";
import { FAILURE_NODE_ID as FAILURE, SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { HostCallError, RhinoRunner } from "../../src/runner.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import {
  JourneyConfig,
  JourneyEmulator,
  type JourneyConfigInput,
  type JourneyOptions,
} from "../../src/journey/index.ts";
import { fillCallbackInputs } from "../../src/aic/callbacks.ts";
import type { JsonValue } from "../../src/protocol.ts";
let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});
const script = (source: string) => ({
  evaluatorVersion: "2.0",
  script: Buffer.from(source).toString("base64"),
});
function config(children: string[], source: string, outcomes = ["chosen"]): JourneyConfigInput {
  return {
    realm: "alpha",
    trees: {
      invented: {
        entryNodeId: "page",
        nodes: {
          page: {
            nodeType: "PageNode",
            connections: {
              outcome: "dump",
              chosen: children.at(-1) === "child" ? "dump" : SUCCESS,
            },
          },
          dump: { nodeType: "ScriptedDecisionNode", connections: {} },
        },
      },
    },
    nodes: {
      PageNode: {
        page: {
          nodes: children.map((id) => ({
            _id: id,
            nodeType:
              id === "user"
                ? "UsernameCollectorNode"
                : id === "pass"
                  ? "PasswordCollectorNode"
                  : "ScriptedDecisionNode",
          })),
        },
      },
      UsernameCollectorNode: { user: {} },
      PasswordCollectorNode: { pass: {} },
      ScriptedDecisionNode: {
        child: { script: "child", outcomes },
        dump: { script: "dump", outcomes: [] },
      },
    },
    scripts: {
      child: script(source),
      dump: script(
        "callbacksBuilder.hiddenValueCallback('state',JSON.stringify({username:nodeState.get('username'),password:nodeState.get('password'),seen:nodeState.get('seen'),passes:nodeState.get('passes'),page:nodeState.isDefined('pageNodeCallbacks')}));",
      ),
    },
  };
}
function make(
  input: JourneyConfigInput,
  options: JourneyOptions = {},
  idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [] } }), runner),
) {
  return new JourneyEmulator(new JourneyConfig(input), runner, idm, options);
}
function request(emu: JourneyEmulator, body: JsonValue = {}) {
  return emu.request({
    method: "POST",
    path: "authenticate",
    query: { authIndexType: "service", authIndexValue: "invented" },
    body,
  });
}
function answer(body: JsonValue, values: string[]): JsonValue {
  const copy = structuredClone(body) as { callbacks: { input?: { value: JsonValue }[] }[] };
  copy.callbacks.forEach((cb, index) => {
    if (cb.input?.[0]) cb.input[0].value = values[index] ?? "";
  });
  return copy as JsonValue;
}
function dump(body: JsonValue): unknown {
  return JSON.parse(
    String(
      (
        body as { callbacks: { output: { name: string; value: JsonValue }[] }[] }
      ).callbacks[0]?.output.find((field) => field.name === "value")?.value,
    ),
  );
}
const child =
  "if(callbacks.isEmpty()){callbacksBuilder.textOutputCallback(0,'notice');callbacksBuilder.nameCallback('Script name');action.goTo('chosen');}else{nodeState.putShared('seen',{username:nodeState.get('username'),password:nodeState.get('password'),own:String(callbacks.getNameCallbacks().get(0))});action.goTo('chosen');}";
it.each([false, true])(
  "Page order, callback isolation and sequential state: script last=%s",
  async (last) => {
    const emu = make(config(last ? ["user", "pass", "child"] : ["user", "child", "pass"], child));
    const first = await request(emu);
    expect(first.status).toBe(200);
    const callbacks = (first.body as { callbacks: { type: string; input?: { name: string }[] }[] })
      .callbacks;
    expect(callbacks.map((cb) => cb.type)).toEqual(
      last
        ? ["NameCallback", "PasswordCallback", "TextOutputCallback", "NameCallback"]
        : ["NameCallback", "TextOutputCallback", "NameCallback", "PasswordCallback"],
    );
    expect(callbacks.at(-1)?.input?.[0]?.name).toBe("IDToken4");
    const next = await request(
      emu,
      answer(
        first.body,
        last ? ["invented", "secret", "", "own"] : ["invented", "", "own", "secret"],
      ),
    );
    expect(next.status).toBe(200);
    expect(dump(next.body)).toEqual({
      username: "invented",
      password: "secret",
      passes: null,
      seen: { username: "invented", password: last ? "secret" : null, own: "own" },
      page: true,
    });
    const later = await request(emu, next.body);
    expect(dump(later.body)).toMatchObject({ username: "invented", password: null, page: true });
  },
);
it("Page rejects a non-last multi-outcome child at config construction", () => {
  expect(() => new JourneyConfig(config(["child", "pass"], child, ["a", "b"]))).toThrow(
    "Invalid config: Only the last node in a page can have more than one outcome",
  );
});
it("a declared outcome cannot bypass an emulated Page", () => {
  expect(() =>
    make(config(["user", "pass"], child), { declaredOutcomes: { page: "outcome" } }),
  ).toThrow("declared outcome for emulated node");
});
// Doc 25 Page table, discovery rows (experiment-journey-page-discovery.sh, 2026-11-02).
const PAGE_DISCOVERY =
  "PageNode discovery runs every scripted child once, with real effects and retained state, and ignores its goTo; submission runs it again";
it.each([false, true])(
  "Page no-callback script runs at discovery and again on submit with state kept: last=%s",
  async (last) => {
    const input = config(
      last ? ["user", "pass", "child"] : ["user", "child", "pass"],
      "nodeState.putShared('passes',(nodeState.get('passes')||0)+1);nodeState.putShared('seen',callbacks.getNameCallbacks().size());action.goTo('chosen');",
    );
    const emu = make(input),
      first = await request(emu);
    // Not shown on the first response: only the collectors' callbacks.
    expect(
      (first.body as { callbacks: { type: string }[] }).callbacks.map((cb) => cb.type),
    ).toEqual(["NameCallback", "PasswordCallback"]);
    expect(first.provenance).toContainEqual({
      kind: "measured",
      behavior: PAGE_DISCOVERY,
      source: expect.stringContaining("25-journey-runtime") as string,
    });
    const next = await request(emu, answer(first.body, ["invented", "secret"]));
    expect(next.status).toBe(200);
    // The submit run read the discovery run's counter (1) and wrote 2.
    expect(dump(next.body)).toMatchObject({
      passes: 2,
      seen: 0,
      username: "invented",
      password: "secret",
    });
  },
);
function widgets() {
  return new IdmEmulator(
    new IdmConfig({ sync: { mappings: [] },
      managed: { objects: [{ name: "widget", schema: { properties: { x: { type: "string" } } } }] },
    }),
    runner,
  );
}
async function widgetCount(idm: IdmEmulator): Promise<number> {
  const listed = await idm.request({
    method: "GET",
    path: "managed/widget",
    query: { _queryFilter: "true" },
  });
  return (listed.body as { result: unknown[] }).result.length;
}
it.each([
  ["callback-free child after Username", ["user", "child"], "action.goTo('chosen');", ["invented"]],
  [
    "callback-free child before Username",
    ["child", "user"],
    "action.goTo('chosen');",
    ["invented"],
  ],
  [
    "callback-queuing child (positive control)",
    ["user", "child"],
    "if(callbacks.isEmpty()){callbacksBuilder.nameCallback('Own');}else{action.goTo('chosen');}",
    ["invented", "own"],
  ],
])(
  "Page %s writes once at discovery and again on submit",
  async (_name, children, tail, values) => {
    const idm = widgets();
    const emu = make(
      config(children, `openidm.create('managed/widget',null,{x:'created'});${tail}`),
      {},
      idm,
    );
    expect(await widgetCount(idm)).toBe(0);
    const first = await request(emu);
    expect(first.status).toBe(200);
    expect(await widgetCount(idm)).toBe(1);
    const next = await request(emu, answer(first.body, values));
    expect(next.status).toBe(200);
    expect(await widgetCount(idm)).toBe(2);
  },
);
it("Page discovery goTo is ignored; the submit run's goTo is the page outcome", async () => {
  const input = config(
    ["user", "child"],
    "if(nodeState.get('flag')){action.goTo('a');}else{nodeState.putShared('flag',true);action.goTo('b');}",
    ["a", "b"],
  );
  const tree = input.trees.invented as { nodes: Record<string, unknown> };
  const wired = {
    ...input,
    trees: {
      invented: {
        ...input.trees.invented,
        nodes: {
          ...tree.nodes,
          page: { nodeType: "PageNode", connections: { a: "dump", b: FAILURE } },
        },
      },
    },
  } as JourneyConfigInput;
  const emu = make(wired),
    first = await request(emu);
  // Had discovery's goTo('b') been taken, the first POST would be the Failure 401.
  expect(first.status).toBe(200);
  expect((first.body as { callbacks: unknown[] }).callbacks).toHaveLength(1);
  const next = await request(emu, answer(first.body, ["invented"]));
  // 'a' is only reachable through the flag the discovery run wrote.
  expect(next.status).toBe(200);
  expect(dump(next.body)).toMatchObject({ username: "invented" });
});
it.each([
  [
    "throws without username",
    "if(nodeState.get('username')===null){throw new Error('username required');}",
    401,
  ],
  [
    "reads username (control)",
    "nodeState.putShared('seen',{username:nodeState.get('username')});",
    200,
  ],
])("Page discovery run that %s: first POST %s", async (_name, head, status) => {
  const idm = widgets();
  const emu = make(
    config(
      ["user", "child"],
      `${head}openidm.create('managed/widget',null,{x:'c'});action.goTo('chosen');`,
    ),
    {},
    idm,
  );
  const first = await request(emu);
  expect(first.status).toBe(status);
  if (status === 401) {
    expect(first.body).toMatchObject({ message: "Login failure" });
    expect(await widgetCount(idm)).toBe(0);
    return;
  }
  // Discovery read username as null; the submit run sees the submitted value.
  const next = await request(emu, answer(first.body, ["invented"]));
  expect(dump(next.body)).toMatchObject({ seen: { username: "invented" } });
});
it("Page discovery run sends its HTTP for real, then again on submit", async () => {
  let calls = 0;
  const emu = make(
    config(
      ["user", "child"],
      "httpClient.send('https://service.example.com/x',{}).get();action.goTo('chosen');",
    ),
    {
      http: async () => {
        calls += 1;
        return { status: 200, body: {} };
      },
    },
  );
  const first = await request(emu);
  expect(first.status).toBe(200);
  expect(calls).toBe(1);
  await request(emu, answer(first.body, ["invented"]));
  expect(calls).toBe(2);
});
it("Page holding an unmeasured child type is missing before it runs", async () => {
  const cause = "PageNode child type: CreateObjectNode";
  expectEmulationFailure(cause);
  const idm = widgets();
  const input = config(["user", "make"], "");
  const page = input.nodes.PageNode?.page as { nodes: { _id: string; nodeType: string }[] };
  page.nodes[1] = { _id: "make", nodeType: "CreateObjectNode" };
  const withCreate = {
    ...input,
    nodes: { ...input.nodes, CreateObjectNode: { make: { identityResource: "managed/widget" } } },
  };
  const result = await request(make(withCreate, {}, idm));
  expect(result).toMatchObject({ status: 501, emulation: { missing: [cause] } });
  expect(await widgetCount(idm)).toBe(0);
});
it("Page re-sent after a scripted child ran on submission is missing", async () => {
  const cause = "PageNode re-sent after a scripted child ran on submission";
  expectEmulationFailure(cause);
  const emu = make(
    config(
      ["user", "child"],
      "nodeState.putShared('passes',(nodeState.get('passes')||0)+1);callbacksBuilder.nameCallback('Again');",
    ),
  );
  const first = await request(emu);
  expect(first.status).toBe(200);
  expect(await request(emu, answer(first.body, ["invented", "own"]))).toMatchObject({
    status: 501,
    emulation: { missing: [cause] },
  });
});
it.each(["chosen", "unwired", "undeclared"])("Page last scripted outcome %s", async (outcome) => {
  const input = config(
    ["user", "child"],
    `if(callbacks.isEmpty()){callbacksBuilder.nameCallback('Own');}else{action.goTo('${outcome}');}`,
    ["chosen", "unwired"],
  );
  const emu = make(input),
    first = await request(emu);
  const next = await request(emu, answer(first.body, ["invented", "own"]));
  if (outcome === "chosen") expect(next.status).toBe(200);
  else if (outcome === "unwired")
    expect(next).toMatchObject({ status: 500, rawBody: "", body: null });
  else expect(next).toMatchObject({ status: 401, body: { message: "Login failure" } });
});
const stateDump =
  "callbacksBuilder.hiddenValueCallback('state',JSON.stringify({username:nodeState.get('username'),id:nodeState.get('_id'),attrs:nodeState.get('objectAttributes'),password:nodeState.get('password'),branch:nodeState.get('branch')}));";
function flow(
  type: string,
  node: Record<string, unknown>,
  seed: string,
  branches: string[] = ["outcome"],
  source = stateDump,
): JourneyConfigInput {
  return {
    realm: "alpha",
    trees: {
      invented: {
        entryNodeId: "seed",
        identityResource: "managed/widget",
        nodes: {
          seed: { nodeType: "ScriptedDecisionNode", connections: { next: "node" } },
          node: {
            nodeType: type,
            connections: Object.fromEntries(branches.map((branch) => [branch, branch])),
          },
          ...Object.fromEntries(
            branches.map((branch) => [
              branch,
              { nodeType: "ScriptedDecisionNode", connections: {} },
            ]),
          ),
        },
      },
    },
    nodes: {
      [type]: { node },
      ScriptedDecisionNode: {
        seed: { script: "seed", outcomes: ["next"] },
        ...Object.fromEntries(branches.map((branch) => [branch, { script: branch, outcomes: [] }])),
      },
    },
    scripts: {
      seed: script(seed + ";action.goTo('next');"),
      ...Object.fromEntries(
        branches.map((branch) => [
          branch,
          script(`nodeState.putShared('branch',${JSON.stringify(branch)});` + source),
        ]),
      ),
    },
  };
}
function storage(required = false) {
  return new IdmEmulator(
    new IdmConfig({ sync: { mappings: [] },
      managed: {
        objects: [
          {
            name: "widget",
            schema: {
              ...(required ? { required: ["sn"] } : {}),
              properties: {
                userName: { type: "string", title: "Username" },
                mail: { type: "string", title: "Email Address" },
                givenName: { type: "string", title: "First Name" },
                sn: { type: "string", title: "Last Name" },
                password: { type: "string", title: "Password" },
              },
            },
            onCreate: {
              type: "text/javascript",
              source: "object.sn = object.sn ? object.sn + '-hook' : object.sn;",
            },
          },
        ],
      },
    }),
    runner,
    {
      policy: ({ object }) => {
        if (required && !object.sn)
          throw new HostCallError({
            class: "org.forgerock.json.resource.BadRequestException",
            code: 403,
            message: "Required sn",
            detail: { policyRequirements: [{ policyRequirement: "REQUIRED" }] },
          });
      },
    },
  );
}
it.each([false, true])(
  "Attribute + validated password shadow whole objectAttributes: password=%s",
  async (password) => {
    const input = flow(
      "PageNode",
      {
        nodes: [
          { _id: "user", nodeType: "UsernameCollectorNode" },
          { _id: "attrs", nodeType: "AttributeCollectorNode" },
          ...(password ? [{ _id: "pass", nodeType: "ValidatedPasswordNode" }] : []),
        ],
      },
      "nodeState.putShared('objectAttributes',{before:'seed'});",
    );
    const nodes = {
      ...input.nodes,
      UsernameCollectorNode: { user: {} },
      AttributeCollectorNode: {
        attrs: { attributesToCollect: ["givenName", "sn"], validateInputs: false, required: true },
      },
      ValidatedPasswordNode: { pass: { validateInput: false, passwordAttribute: "password" } },
    };
    const emu = make({ ...input, nodes }, {}, storage()),
      first = await request(emu);
    const wire = first.body as {
      callbacks: {
        type: string;
        input: { name: string; value: JsonValue }[];
        output: { name: string; value: JsonValue }[];
      }[];
    };
    expect(wire.callbacks[1]).toEqual({
      type: "StringAttributeInputCallback",
      output: [
        { name: "name", value: "givenName" },
        { name: "prompt", value: "First Name" },
        { name: "required", value: true },
        { name: "policies", value: {} },
        { name: "failedPolicies", value: [] },
        { name: "validateOnly", value: false },
        { name: "value", value: "" },
      ],
      input: [
        { name: "IDToken2", value: "" },
        { name: "IDToken2validateOnly", value: false },
      ],
      _id: 1,
    });
    const rejected = await request(emu, answer(first.body, ["invented", "Given", "", "secret"]));
    expect(rejected.status).toBe(200);
    const retry = rejected.body as typeof wire;
    expect(retry.callbacks).toHaveLength(password ? 4 : 3);
    expect(retry.callbacks[1]?.output.find((field) => field.name === "value")?.value).toBe("Given");
    expect(
      retry.callbacks[2]?.output.find((field) => field.name === "failedPolicies")?.value,
    ).toEqual([]);
    const next = await request(
      emu,
      answer(rejected.body, ["invented", "Given", "Family", "secret"]),
    );
    expect(dump(next.body)).toMatchObject({
      username: "invented",
      attrs: password
        ? { password: "secret" }
        : { before: "seed", givenName: "Given", sn: "Family" },
      password: password ? "secret" : null,
    });
    expect(dump((await request(emu, next.body)).body)).toMatchObject({
      username: "invented",
      attrs: { before: "seed", givenName: "Given", sn: "Family" },
      password: null,
    });
  },
);
it.each(["validateOnly", "policy", "password"])(
  "unmeasured collector validation fails closed: %s",
  async (variant) => {
    const type = variant === "password" ? "ValidatedPasswordNode" : "AttributeCollectorNode";
    const input = flow(
      type,
      variant === "password"
        ? {}
        : { attributesToCollect: ["sn"], validateInputs: variant !== "validateOnly" },
      "",
    );
    const emu = make(input, {}, storage());
    const cause =
      variant === "password"
        ? "ValidatedPasswordNode validateInput unspecified"
        : variant === "policy"
          ? "AttributeCollectorNode validateInputs: true needs JourneyOptions.attributePolicies"
          : "AttributeCollectorNode validateOnly";
    expectEmulationFailure(cause);
    let result = await request(emu);
    if (variant === "validateOnly") {
      const posted = answer(result.body, ["Family"]) as {
        callbacks: { input: { value: JsonValue }[] }[];
      };
      const flag = posted.callbacks[0]?.input[1];
      if (flag) flag.value = true;
      result = await request(emu, posted as JsonValue);
    }
    expect(result).toMatchObject({ status: 501, emulation: { missing: [cause] } });
  },
);
it.each([
  ["customPassword", "ValidatedPasswordNode passwordAttribute: customPassword"],
  [undefined, "ValidatedPasswordNode passwordAttribute: unspecified"],
])("ValidatedPasswordNode passwordAttribute %s is missing", async (attribute, cause) => {
  expectEmulationFailure(cause);
  const emu = make(
    flow(
      "ValidatedPasswordNode",
      { validateInput: false, ...(attribute ? { passwordAttribute: attribute } : {}) },
      "",
    ),
    {},
    storage(),
  );
  expect(await request(emu)).toMatchObject({ status: 501, emulation: { missing: [cause] } });
});
it.each(["shared", "transient", "username", "none", "wrongAttribute"])(
  "Identify user with %s source",
  async (variant) => {
    const idm = storage();
    await idm.request({
      method: "PUT",
      path: "managed/widget/record",
      body: { userName: "invented", mail: "invented@example.com", sn: "Family" },
    });
    const seed =
      variant === "shared"
        ? "nodeState.putShared('objectAttributes',{mail:'invented@example.com'});"
        : variant === "transient"
          ? "nodeState.putTransient('objectAttributes',{mail:'invented@example.com'});"
          : `nodeState.putShared('username','${variant === "username" ? "invented@example.com" : variant === "none" ? "absent@example.com" : "invented"}');`;
    const emu = make(
      flow(
        "IdentifyExistingUserNode",
        { identityAttribute: "mail", identifier: "userName" },
        seed,
        ["true", "false"],
      ),
      {},
      idm,
    );
    const found = ["shared", "transient", "username"].includes(variant);
    const next = await request(emu);
    expect(dump(next.body)).toMatchObject({
      branch: found ? "true" : "false",
      id: found ? "record" : null,
      username: found ? "invented" : variant === "none" ? "absent@example.com" : "invented",
    });
    if (found) {
      expect(dump((await request(emu, next.body)).body)).toMatchObject({
        id: "record",
        username: "invented",
        attrs:
          variant === "shared"
            ? { mail: "invented@example.com", userName: "invented" }
            : { userName: "invented" },
      });
    }
  },
);
it.each(["shared", "transient", "required"])(
  "Create uses IDM hooks, leaves state untouched: %s",
  async (variant) => {
    const idm = storage(true),
      bucket = variant === "transient" ? "Transient" : "Shared";
    const seed = `nodeState.put${bucket}('objectAttributes',${variant === "required" ? "{userName:'invented'}" : "{userName:'invented',sn:'Family'}"});`;
    const emu = make(
      flow("CreateObjectNode", { identityResource: "managed/widget" }, seed, [
        "CREATED",
        "FAILURE",
      ]),
      {},
      idm,
    );
    const next = await request(emu);
    expect(dump(next.body)).toMatchObject({
      branch: variant === "required" ? "FAILURE" : "CREATED",
      id: null,
      username: null,
    });
    const query = await idm.request({
      method: "GET",
      path: "managed/widget",
      query: { _queryFilter: "true" },
    });
    const records = (query.body as { result: { sn: string }[] }).result;
    expect(records).toHaveLength(variant === "required" ? 0 : 1);
    if (variant !== "required") expect(records[0]?.sn).toBe("Family-hook");
    if (variant === "transient")
      expect(dump((await request(emu, next.body)).body)).toMatchObject({ attrs: null });
  },
);
it.each(["id", "attribute", "username", "transient", "absent"])(
  "Patch source discriminates FAILURE / PATCHED / abort: %s",
  async (variant) => {
    const idm = storage();
    await idm.request({
      method: "PUT",
      path: "managed/widget/record",
      body: { userName: "invented", sn: "Family" },
    });
    const seed =
      variant === "id"
        ? "nodeState.putShared('_id','record');nodeState.putShared('objectAttributes',{sn:'Changed'});"
        : variant === "username"
          ? "nodeState.putShared('username','invented');nodeState.putShared('objectAttributes',{sn:'Changed'});"
          : `nodeState.put${variant === "transient" ? "Transient" : "Shared"}('objectAttributes',{userName:'${variant === "absent" ? "nobody" : "invented"}',sn:'Changed'});`;
    const next = await request(
      make(
        flow(
          "PatchObjectNode",
          {
            identityResource: "managed/widget",
            identityAttribute: "userName",
            patchAsObject: false,
            ignoredFields: [],
          },
          seed,
          ["PATCHED", "FAILURE"],
        ),
        {},
        idm,
      ),
    );
    if (variant === "absent")
      expect(next).toMatchObject({ status: 401, body: { message: "Login failure" } });
    else
      expect(dump(next.body)).toMatchObject({ branch: variant === "id" ? "FAILURE" : "PATCHED" });
    expect(
      (await idm.request({ method: "GET", path: "managed/widget/record" })).body,
    ).toMatchObject({ sn: ["id", "absent"].includes(variant) ? "Family-hook" : "Changed" });
  },
);
// Patch Object ignoredFields, measured 2026-11-25 (docs/api/25, "Patch Object ignoredFields"):
// a named attribute is dropped from the patch, with or without a leading slash, matched exactly,
// from either objectAttributes map. The discriminating cases: "SN" (a case-insensitive match
// would ignore sn), an ignored field the seed does not hold, and a transient-held field.
it.each([
  ["a bare name", ["sn"], {}, { sn: "Family-hook", givenName: "G1" }],
  ["a leading-slash pointer", ["/sn"], {}, { sn: "Family-hook", givenName: "G1" }],
  ["a name in a different case is not ignored", ["SN"], {}, { sn: "S1", givenName: "G1" }],
  ["a name the seed does not hold", ["zzz"], {}, { sn: "S1", givenName: "G1" }],
  ["the identity attribute", ["userName"], {}, { sn: "S1", givenName: "G1" }],
  ["two names", ["sn", "givenName"], {}, { sn: "Family-hook", givenName: "G0" }],
  ["every field", ["userName", "sn", "givenName"], {}, { sn: "Family-hook", givenName: "G0" }],
  ["a pointer beside a name", ["/sn", "givenName"], {}, { sn: "Family-hook", givenName: "G0" }],
  ["a field held in the transient map", ["sn"], { splitSn: true }, { sn: "Family-hook", givenName: "G1" }],
  ["no ignored fields on a split map", [], { splitSn: true }, { sn: "S1", givenName: "G1" }],
])("Patch ignoredFields: %s", async (_name, ignoredFields, { splitSn }: { splitSn?: boolean }, expected) => {
  const idm = storage();
  await idm.request({
    method: "PUT",
    path: "managed/widget/record",
    body: { userName: "invented", givenName: "G0", sn: "Family" },
  });
  const seed = splitSn
    ? "nodeState.putShared('objectAttributes',{userName:'invented',givenName:'G1'});nodeState.putTransient('objectAttributes',{sn:'S1'});"
    : "nodeState.putShared('objectAttributes',{userName:'invented',givenName:'G1',sn:'S1'});";
  const next = await request(
    make(
      flow(
        "PatchObjectNode",
        {
          identityResource: "managed/widget",
          identityAttribute: "userName",
          patchAsObject: false,
          ignoredFields,
        },
        seed,
        ["PATCHED", "FAILURE"],
      ),
      {},
      idm,
    ),
  );
  expect(dump(next.body)).toMatchObject({ branch: "PATCHED" });
  expect((await idm.request({ method: "GET", path: "managed/widget/record" })).body).toMatchObject(
    expected,
  );
  if (ignoredFields.length)
    expect(next.provenance).toContainEqual(
      expect.objectContaining({
        kind: "measured",
        source: "docs/api/25-journey-runtime.md (Patch Object ignoredFields, 2026-11-25)",
      }),
    );
});
it.each([
  ["a nested pointer", ["/a/b"], "PatchObjectNode ignoredFields entry that is not a plain attribute name"],
  ["a non-string entry", [1], "PatchObjectNode ignoredFields entry that is not a plain attribute name"],
  ["a non-array value", "sn", "PatchObjectNode ignoredFields that is not an array"],
])("Patch ignoredFields %s is missing, not guessed", async (_name, ignoredFields, cause) => {
  expectEmulationFailure(cause);
  const next = await request(
    make(
      flow(
        "PatchObjectNode",
        { identityAttribute: "userName", patchAsObject: false, ignoredFields },
        "nodeState.putShared('objectAttributes',{userName:'invented',sn:'x'});",
        ["PATCHED", "FAILURE"],
      ),
      {},
      storage(),
    ),
  );
  expect(next.status).toBe(501);
});
// docs/api/25 (2026-11-04): objectAttributes[identityAttribute], when present, is the
// only lookup value; username is consulted only when it is absent, with no fallback.
const PRECEDENCE = {
  kind: "measured",
  behavior:
    "IdentifyExistingUserNode looks up objectAttributes[identityAttribute] alone when present, ignoring username",
  source: "docs/api/25-journey-runtime.md (Identify Existing User precedence, 2026-11-04)",
};
async function twoUsers() {
  const idm = storage();
  for (const [id, userName, mail] of [
    ["a", "ua", "ma@example.com"],
    ["b", "ub", "mb@example.com"],
  ] as const)
    await idm.request({ method: "PUT", path: `managed/widget/${id}`, body: { userName, mail } });
  return idm;
}
it.each([
  ["agree", "ua", "ma@example.com", "true", "a", "ua"],
  ["oaB-unameA", "ua", "mb@example.com", "true", "b", "ub"],
  ["oaB-umailA", "ma@example.com", "mb@example.com", "true", "b", "ub"],
  ["oaB-unobody", "nobody@example.com", "mb@example.com", "true", "b", "ub"],
  ["oanobody-unameA", "ua", "nobody@example.com", "false", null, "ua"],
  ["oanobody-umailA", "ma@example.com", "nobody@example.com", "false", null, "ma@example.com"],
])(
  "Identify precedence %s: objectAttributes alone decides when present",
  async (_variant, username, mail, branch, id, after) => {
    const next = await request(
      make(
        flow(
          "IdentifyExistingUserNode",
          { identityAttribute: "mail", identifier: "userName" },
          `nodeState.putShared('username',${JSON.stringify(username)});nodeState.putShared('objectAttributes',{mail:${JSON.stringify(mail)}});`,
          ["true", "false"],
        ),
        {},
        await twoUsers(),
      ),
    );
    expect(dump(next.body)).toMatchObject({ branch, id, username: after });
    expect(next.provenance).toContainEqual(PRECEDENCE);
  },
);
it("Identify control: username alone finds the user objectAttributes missed above", async () => {
  const next = await request(
    make(
      flow(
        "IdentifyExistingUserNode",
        { identityAttribute: "mail", identifier: "userName" },
        "nodeState.putShared('username','ma@example.com');",
        ["true", "false"],
      ),
      {},
      await twoUsers(),
    ),
  );
  expect(dump(next.body)).toMatchObject({ branch: "true", id: "a", username: "ua" });
  expect(next.provenance).not.toContainEqual(PRECEDENCE);
});
it.each([
  ["page-agree", "ma@example.com", "a", "ua"],
  ["page-disagree", "mb@example.com", "b", "ub"],
])("Identify after Page[Username, AttributeCollector(mail)]: %s", async (_v, mail, id, after) => {
  const input = flow(
    "IdentifyExistingUserNode",
    { identityAttribute: "mail", identifier: "userName" },
    "",
    ["true", "false"],
  );
  const trees = {
    invented: {
      ...input.trees.invented,
      entryNodeId: "page",
      nodes: {
        ...input.trees.invented!.nodes,
        page: { nodeType: "PageNode", connections: { outcome: "node" } },
      },
    },
  };
  const nodes = {
    ...input.nodes,
    PageNode: {
      page: {
        nodes: [
          { _id: "user", nodeType: "UsernameCollectorNode" },
          { _id: "attrs", nodeType: "AttributeCollectorNode" },
        ],
      },
    },
    UsernameCollectorNode: { user: {} },
    AttributeCollectorNode: {
      attrs: { attributesToCollect: ["mail"], validateInputs: false, required: true },
    },
  };
  const emu = make({ ...input, trees, nodes }, {}, await twoUsers());
  const first = await request(emu);
  const next = await request(emu, answer(first.body, ["ua", mail]));
  expect(dump(next.body)).toMatchObject({ branch: "true", id, username: after });
  expect(next.provenance).toContainEqual(PRECEDENCE);
});
// docs/api/25 (2026-11-04, "A blank or null lookup value, and letter case"): "" is looked up and
// fails with no fallback; null counts as absent, so username is used.
const BLANK_SOURCE =
  "docs/api/25-journey-runtime.md (A blank or null lookup value, and letter case, 2026-11-04)";
const EMPTY_LOOKUP = {
  kind: "measured",
  behavior:
    "IdentifyExistingUserNode looks up an empty objectAttributes[identityAttribute] and does not fall back",
  source: BLANK_SOURCE,
};
const NULL_LOOKUP = {
  kind: "measured",
  behavior:
    "IdentifyExistingUserNode treats a null objectAttributes[identityAttribute] as absent and uses username",
  source: BLANK_SOURCE,
};
it.each([
  ["seed-empty", "{mail:''}", "false", null, "ma@example.com", { mail: "" }, EMPTY_LOOKUP],
  ["seed-null", "{mail:null}", "true", "a", "ua", { mail: null, userName: "ua" }, NULL_LOOKUP],
  ["seed-nomail", "{sn:'x'}", "true", "a", "ua", { sn: "x", userName: "ua" }, undefined],
])(
  "Identify %s: username = mail A, objectAttributes %s",
  async (_variant, attrs, branch, id, username, after, label) => {
    const next = await request(
      make(
        flow(
          "IdentifyExistingUserNode",
          { identityAttribute: "mail", identifier: "userName" },
          `nodeState.putShared('username','ma@example.com');nodeState.putShared('objectAttributes',${attrs});`,
          ["true", "false"],
        ),
        {},
        await twoUsers(),
      ),
    );
    expect(dump(next.body)).toMatchObject({ branch, id, username, attrs: after });
    for (const other of [EMPTY_LOOKUP, NULL_LOOKUP])
      if (other === label) expect(next.provenance).toContainEqual(other);
      else expect(next.provenance).not.toContainEqual(other);
  },
);
it.each([
  ["blank", "", "false", null, "ma@example.com"],
  ["filled", "ma@example.com", "true", "a", "ua"],
])(
  "Identify after Page[Username, AttributeCollector(mail, required: false)] answered %s",
  async (variant, mail, branch, id, username) => {
    const input = flow(
      "IdentifyExistingUserNode",
      { identityAttribute: "mail", identifier: "userName" },
      "",
      ["true", "false"],
    );
    const trees = {
      invented: {
        ...input.trees.invented,
        entryNodeId: "page",
        nodes: {
          ...input.trees.invented!.nodes,
          page: { nodeType: "PageNode", connections: { outcome: "node" } },
        },
      },
    };
    const nodes = {
      ...input.nodes,
      PageNode: {
        page: {
          nodes: [
            { _id: "user", nodeType: "UsernameCollectorNode" },
            { _id: "attrs", nodeType: "AttributeCollectorNode" },
          ],
        },
      },
      UsernameCollectorNode: { user: {} },
      AttributeCollectorNode: {
        attrs: { attributesToCollect: ["mail"], validateInputs: false, required: false },
      },
    };
    const emu = make({ ...input, trees, nodes }, {}, await twoUsers());
    const first = await request(emu);
    const next = await request(emu, answer(first.body, ["ma@example.com", mail]));
    expect(dump(next.body)).toMatchObject({ branch, id, username, attrs: { mail } });
    const blank = {
      kind: "measured",
      behavior: "AttributeCollectorNode writes a blank non-required answer as the empty string",
      source:
        "docs/api/25-journey-runtime.md (Attribute Collector, a non-required attribute left blank, 2026-11-04)",
    };
    if (variant === "blank") expect(next.provenance).toContainEqual(blank);
    else expect(next.provenance).not.toContainEqual(blank);
  },
);
// Case-insensitive eq was measured on alpha_user only, so these rows use that type.
const USER_A = "00000000-0000-0000-0000-0000000000a1";
async function alphaUser() {
  const idm = new IdmEmulator(
    new IdmConfig({ sync: { mappings: [] },
      managed: {
        objects: [
          {
            name: "alpha_user",
            schema: {
              properties: {
                userName: { type: "string", title: "Username" },
                mail: { type: "string", title: "Email Address" },
              },
            },
          },
        ],
      },
    }),
    runner,
  );
  await idm.request({
    method: "PUT",
    path: `managed/alpha_user/${USER_A}`,
    body: { userName: "ua", mail: "ma@example.com" },
  });
  return idm;
}
it.each([
  [
    "ieu-mail-mixed",
    "mail",
    "nodeState.putShared('objectAttributes',{mail:'mA@eXaMpLe.CoM'});",
    { mail: "mA@eXaMpLe.CoM", userName: "ua" },
  ],
  [
    "ieu-mail-exact",
    "mail",
    "nodeState.putShared('objectAttributes',{mail:'ma@example.com'});",
    { mail: "ma@example.com", userName: "ua" },
  ],
  ["ieu-uname-mixed", "userName", "nodeState.putShared('username','uA');", { userName: "ua" }],
  ["ieu-uname-exact", "userName", "nodeState.putShared('username','ua');", { userName: "ua" }],
])(
  "Identify %s on alpha_user: found, username takes the stored case",
  async (variant, identityAttribute, seed, attrs) => {
    const next = await request(
      make(
        flow(
          "IdentifyExistingUserNode",
          { identityAttribute, identifier: "userName", identityResource: "managed/alpha_user" },
          seed,
          ["true", "false"],
        ),
        {},
        await alphaUser(),
      ),
    );
    expect(dump(next.body)).toMatchObject({ branch: "true", id: USER_A, username: "ua", attrs });
    const label = {
      kind: "measured",
      behavior: "eq on alpha_user mail and userName ignores letter case",
      source:
        "docs/api/10-managed-objects.md (eq on mail and userName is case-insensitive, 2026-11-04)",
    };
    if (variant.endsWith("mixed")) expect(next.provenance).toContainEqual(label);
    else expect(next.provenance).not.toContainEqual(label);
  },
);
// docs/api/25 (2026-11-04): leading and trailing spaces in objectAttributes.mail are ignored, a
// space inside the value is a miss.
it.each([
  [" ma@example.com ", "true"],
  ["ma@ example.com", "false"],
])("Identify alpha_user mail %j: %s", async (mail, branch) => {
  const next = await request(
    make(
      flow(
        "IdentifyExistingUserNode",
        {
          identityAttribute: "mail",
          identifier: "userName",
          identityResource: "managed/alpha_user",
        },
        `nodeState.putShared('objectAttributes',{mail:${JSON.stringify(mail)}});`,
        ["true", "false"],
      ),
      {},
      await alphaUser(),
    ),
  );
  expect(dump(next.body)).toMatchObject({ branch });
  const space = {
    kind: "measured",
    behavior: "eq on alpha_user mail and userName ignores leading and trailing spaces",
    source: "docs/api/10-managed-objects.md (eq/gt/lt ignore case and edge spaces, 2026-11-04)",
  };
  if (branch === "true") expect(next.provenance).toContainEqual(space);
  else expect(next.provenance).not.toContainEqual(space);
});
it("Identify on an unprobed type whose match turns on letter case is missing", async () => {
  const cause = "openidm-query-filter: query eq whose match turns on letter case: widget mail";
  expectEmulationFailure(cause);
  const next = await request(
    make(
      flow(
        "IdentifyExistingUserNode",
        { identityAttribute: "mail", identifier: "userName" },
        "nodeState.putShared('objectAttributes',{mail:'MA@example.com'});",
        ["true", "false"],
      ),
      {},
      await twoUsers(),
    ),
  );
  expect(next).toMatchObject({ status: 501, emulation: { missing: [cause] } });
});
it.each(["PatchObjectNode"])("conflicting identity sources are missing: %s", async (type) => {
  const cause = `${type} conflicting identity sources`;
  expectEmulationFailure(cause);
  const idm = storage();
  for (const name of ["one", "two"])
    await idm.request({ method: "PUT", path: `managed/widget/${name}`, body: { userName: name } });
  expect(
    await request(
      make(
        flow(
          type,
          { identityAttribute: "userName", identifier: "userName", patchAsObject: false },
          "nodeState.putShared('username','one');nodeState.putShared('objectAttributes',{userName:'two'});",
          ["true", "false"],
        ),
        {},
        idm,
      ),
    ),
  ).toMatchObject({ status: 501, emulation: { missing: [cause] } });
});
it("Patch patchAsObject is missing", async () => {
  const cause = "PatchObjectNode patchAsObject: true or unspecified";
  expectEmulationFailure(cause);
  expect(
    await request(make(flow("PatchObjectNode", { patchAsObject: true }, ""), {}, storage())),
  ).toMatchObject({ status: 501, emulation: { missing: [cause] } });
});
it("AttributeCollector accepts optional empty input and uses the common tenant callback filler", async () => {
  const emu = make(
    flow(
      "AttributeCollectorNode",
      { attributesToCollect: ["sn"], validateInputs: false, required: false },
      "",
    ),
    {},
    storage(),
  );
  const first = await request(emu);
  expect(
    (
      first.body as { callbacks: { output: { name: string; value: JsonValue }[] }[] }
    ).callbacks[0]?.output.find((field) => field.name === "required")?.value,
  ).toBe(false);
  const next = await request(
    emu,
    JSON.parse(
      fillCallbackInputs(
        first.body,
        [{ type: "StringAttributeInputCallback", value: "" }],
        "invented",
      ),
    ) as JsonValue,
  );
  expect(dump(next.body)).toMatchObject({ attrs: { sn: "" } });
});
it("whole-value transient shadowing also applies to an ordinary caller key", async () => {
  const input = flow(
    "UsernameCollectorNode",
    {},
    "nodeState.putShared('ordinary',{a:1});nodeState.putTransient('ordinary',{b:2});",
    ["outcome"],
    "callbacksBuilder.hiddenValueCallback('state',JSON.stringify(nodeState.get('ordinary')));",
  );
  // Callback-free seed -> script lets us observe both maps before any suspension.
  const tree = input.trees.invented;
  if (!tree) throw new Error("fixture tree missing");
  const modified = {
    ...input,
    trees: {
      invented: {
        ...tree,
        nodes: { ...tree.nodes, node: { nodeType: "ScriptedDecisionNode", connections: {} } },
      },
    },
    nodes: {
      ...input.nodes,
      ScriptedDecisionNode: {
        ...input.nodes.ScriptedDecisionNode,
        node: { script: "observe", outcomes: [] },
      },
    },
    scripts: {
      ...input.scripts,
      observe: script(
        "callbacksBuilder.hiddenValueCallback('state',JSON.stringify(nodeState.get('ordinary')));",
      ),
    },
  };
  const emu = make(modified),
    first = await request(emu);
  expect(dump(first.body)).toEqual({ b: 2 });
  expect(dump((await request(emu, first.body)).body)).toEqual({ a: 1 });
  expect(first.provenance).toContainEqual({
    kind: "assumed",
    behavior:
      "nodeState transient-first whole-value shadowing generalizes measured objectAttributes behavior to other keys",
  });
});
it("Identify followed by Success issues a session; Create alone does not invent a principal", async () => {
  const idm = storage();
  await idm.request({
    method: "PUT",
    path: "managed/widget/record",
    body: { userName: "invented", sn: "Family" },
  });
  for (const type of ["IdentifyExistingUserNode", "CreateObjectNode"]) {
    const input = flow(
      type,
      { identityAttribute: "userName", identifier: "userName", identityResource: "managed/widget" },
      "nodeState.putShared('objectAttributes',{userName:'invented',sn:'Family'});",
      type === "CreateObjectNode" ? ["CREATED"] : ["true"],
    );
    const tree = input.trees.invented;
    if (!tree) throw new Error("fixture tree missing");
    const changed = {
      ...input,
      trees: {
        invented: {
          ...tree,
          nodes: {
            ...tree.nodes,
            node: { nodeType: type, connections: { true: SUCCESS, CREATED: SUCCESS } },
          },
        },
      },
    };
    const result = await request(make(changed, {}, idm));
    if (type === "IdentifyExistingUserNode")
      expect(result).toMatchObject({ status: 200, body: { tokenId: expect.any(String) } });
    else expect(result).toMatchObject({ status: 500, body: null, rawBody: "" });
  }
});
type WirePage = {
  callbacks: {
    type: string;
    input: { name: string; value: JsonValue }[];
    output: { name: string; value: JsonValue }[];
  }[];
};
/** A Page of the given collector children, wired to the state dump on its outcome. */
function collectorPage(
  children: [string, string][],
  extra: Record<string, Record<string, Record<string, unknown>>> = {},
  scripts: Record<string, string> = {},
): JourneyConfigInput {
  const input = flow(
    "PageNode",
    { nodes: children.map(([_id, nodeType]) => ({ _id, nodeType })) },
    "",
  );
  return {
    ...input,
    nodes: {
      ...input.nodes,
      ...extra,
      ScriptedDecisionNode: {
        ...input.nodes.ScriptedDecisionNode,
        ...Object.fromEntries(
          Object.keys(scripts).map((id) => [id, { script: id, outcomes: ["outcome"] }]),
        ),
      },
    },
    scripts: {
      ...input.scripts,
      ...Object.fromEntries(Object.entries(scripts).map(([id, source]) => [id, script(source)])),
    },
  };
}
const COLLECTORS = {
  UsernameCollectorNode: { user: {} },
  PasswordCollectorNode: { pass: {} },
  AttributeCollectorNode: {
    attrs: { attributesToCollect: ["givenName", "sn"], validateInputs: false, required: true },
  },
};
it("a re-sent Page echoes Name and attribute values; Password goes out as first sent", async () => {
  const emu = make(
    collectorPage(
      [
        ["user", "UsernameCollectorNode"],
        ["attrs", "AttributeCollectorNode"],
        ["pass", "PasswordCollectorNode"],
      ],
      COLLECTORS,
    ),
    {},
    storage(),
  );
  const first = await request(emu);
  const rejected = await request(
    emu,
    answer(first.body, ["invented", "Given", "", "super-secret-pw"]),
  );
  expect(rejected.status).toBe(200);
  const sent = first.body as WirePage,
    retry = rejected.body as WirePage;
  expect(JSON.stringify(retry)).not.toContain("super-secret-pw");
  // The re-sent page's callbacks are numbered on from the first send's four (doc 25, callback _id).
  expect(retry.callbacks[0]).toEqual({
    ...sent.callbacks[0],
    input: [{ name: "IDToken1", value: "invented" }],
    _id: 4,
  });
  expect(retry.callbacks[3]).toEqual({
    type: "PasswordCallback",
    output: [{ name: "prompt", value: "Password" }],
    input: [{ name: "IDToken4", value: "" }],
    _id: 7,
  });
  expect(retry.callbacks[1]?.output.find((field) => field.name === "value")?.value).toBe("Given");
  // Review round 3 P2-3: the rejecting child is the attribute collector, so its measurement applies.
  const measured = (rejected.provenance ?? []).filter((e) => e.kind === "measured").map((e) => e.behavior);
  expect(measured).toContain(
    "required empty attribute re-sends the whole page with echoed values and empty failedPolicies",
  );
  // The re-sent page is what the snapshot expects back.
  const done = await request(
    emu,
    answer(rejected.body, ["invented", "Given", "Family", "super-secret-pw"]),
  );
  expect(dump(done.body)).toMatchObject({ username: "invented", password: "super-secret-pw" });
});
it("a scripted Page child after a rejecting sibling is missing before it runs", async () => {
  const cause = "PageNode scripted child after a rejected sibling on submission";
  expectEmulationFailure(cause);
  const idm = storage();
  const emu = make(
    collectorPage(
      [
        ["attrs", "AttributeCollectorNode"],
        ["after", "ScriptedDecisionNode"],
      ],
      COLLECTORS,
      {
        after:
          "openidm.create('managed/widget',null,{userName:'side-effect'});action.goTo('outcome');",
      },
    ),
    {},
    idm,
  );
  const first = await request(emu);
  expect(await widgetCount(idm)).toBe(1); // discovery runs the script for real (doc 25)
  expect(await request(emu, answer(first.body, ["Given", ""]))).toMatchObject({
    status: 501,
    emulation: { missing: [cause] },
  });
  expect(await widgetCount(idm)).toBe(1);
});
it("a ValidatedUsernameNode Page child with a declared outcome is missing", async () => {
  const cause = "ValidatedUsernameNode with a declared outcome as a PageNode child";
  expectEmulationFailure(cause);
  const input = collectorPage(
    [
      ["vu", "ValidatedUsernameNode"],
      ["pass", "PasswordCollectorNode"],
    ],
    { ...COLLECTORS, ValidatedUsernameNode: { vu: { usernameAttribute: "userName" } } },
  );
  expect(await request(make(input, { declaredOutcomes: { vu: "outcome" } }, storage()))).toMatchObject({ status: 501, emulation: { missing: [cause] } });
  // Control: undeclared, and validateInput absent, it collects as `false` does.
  expect(JSON.stringify((await request(make(input, {}, storage()))).body)).toContain("User Name");
});
it("ValidatedPasswordNode over existing transient objectAttributes is missing", async () => {
  const cause = "ValidatedPasswordNode over existing transient objectAttributes";
  expectEmulationFailure(cause);
  const emu = make(
    collectorPage(
      [
        ["seed2", "ScriptedDecisionNode"],
        ["vpw", "ValidatedPasswordNode"],
      ],
      { ValidatedPasswordNode: { vpw: { validateInput: false, passwordAttribute: "password" } } },
      { seed2: "nodeState.putTransient('objectAttributes',{custom:'x'});action.goTo('outcome');" },
    ),
    {},
    storage(),
  );
  const first = await request(emu);
  expect(await request(emu, answer(first.body, ["secret"]))).toMatchObject({
    status: 501,
    emulation: { missing: [cause] },
  });
});
it("withErrorMessage in a Page discovery run is missing", async () => {
  const cause = "action.withErrorMessage in a PageNode discovery run";
  expectEmulationFailure(cause);
  const emu = make(
    collectorPage(
      [
        ["early", "ScriptedDecisionNode"],
        ["user", "UsernameCollectorNode"],
      ],
      COLLECTORS,
      { early: "action.goTo('outcome').withErrorMessage('discarded');" },
    ),
    {},
    storage(),
  );
  expect(await request(emu)).toMatchObject({ status: 501, emulation: { missing: [cause] } });
});
it("objectAttributes a node wrote is a Java map in the next script", async () => {
  const input = flow(
    "AttributeCollectorNode",
    { attributesToCollect: ["mail"], validateInputs: false, required: false },
    "",
    ["outcome"],
    "callbacksBuilder.hiddenValueCallback('state',JSON.stringify({mail:nodeState.get('objectAttributes').get('mail'),printed:String(nodeState.get('objectAttributes'))}));",
  );
  const emu = make(input, {}, storage());
  const first = await request(emu);
  const next = await request(emu, answer(first.body, ["invented@example.com"]));
  expect(dump(next.body)).toEqual({
    mail: "invented@example.com",
    printed: '{ "mail": "invented@example.com" }',
  });
  expect(next.provenance).toContainEqual({
    kind: "assumed",
    behavior:
      "objectAttributes written by a node or carried across a round trip is a Java map in later scripts; its printed form is measured, its get/put are inferred",
  });
});
it.each([
  [
    "AttributeCollectorNode",
    { attributesToCollect: ["mail"], validateInputs: false, required: false },
    "nodeState.putShared('objectAttributes','not-an-object');",
    "AttributeCollectorNode over non-object shared objectAttributes",
  ],
  [
    "IdentifyExistingUserNode",
    { identityAttribute: "mail" },
    "nodeState.putShared('username','invented@example.com');",
    "IdentifyExistingUserNode identifier configuration",
  ],
  [
    "PatchObjectNode",
    { identityAttribute: "userName", patchAsObject: false },
    "",
    "PatchObjectNode missing objectAttributes",
  ],
] as const)("unmeasured identity input is missing: %s %#", async (type, node, seed, cause) => {
  expectEmulationFailure(cause);
  const idm = storage();
  await idm.request({
    method: "PUT",
    path: "managed/widget/record",
    body: { userName: "invented", mail: "invented@example.com" },
  });
  const emu = make(flow(type, { ...node }, seed, ["outcome", "true", "false"]), {}, idm);
  const first = await request(emu);
  const result =
    type === "AttributeCollectorNode"
      ? await request(emu, answer(first.body, ["invented@example.com"]))
      : first;
  expect(result).toMatchObject({ status: 501, emulation: { missing: [cause] } });
});
// Measured 2026-11-25 (docs/api/25, "Identify Existing User with no identity value"): every
// one of these takes false and writes nothing. The store holds a user, so an implementation that
// ran the lookup without a filter, or with `undefined`, would find one and answer true.
it.each([
  ["nothing seeded", ""],
  ["empty objectAttributes", "nodeState.putShared('objectAttributes',{});"],
  ["objectAttributes without the identity attribute", "nodeState.putShared('objectAttributes',{sn:'x'});"],
  ["a null username", "nodeState.putShared('username',null);"],
  ["a null identity attribute and no username", "nodeState.putShared('objectAttributes',{mail:null});"],
  [
    "a null identity attribute and a null username",
    "nodeState.putShared('objectAttributes',{mail:null});nodeState.putShared('username',null);",
  ],
  ["a null identity attribute in transient", "nodeState.putTransient('objectAttributes',{mail:null});"],
])("Identify Existing User with %s takes false and writes no identity", async (_name, seed) => {
  const idm = storage();
  await idm.request({
    method: "PUT",
    path: "managed/widget/record",
    body: { userName: "invented", mail: "invented@example.com" },
  });
  const next = await request(
    make(
      flow("IdentifyExistingUserNode", { identityAttribute: "mail", identifier: "userName" }, seed, [
        "true",
        "false",
      ]),
      {},
      idm,
    ),
  );
  expect(next.status).toBe(200);
  const state = dump(next.body) as Record<string, unknown>;
  expect(state).toMatchObject({ branch: "false", id: null });
  expect(state.username ?? null).toBeNull();
  expect(next.provenance).toContainEqual({
    kind: "measured",
    behavior:
      "IdentifyExistingUserNode with no identity value (no username and no objectAttributes[identityAttribute], or only nulls) takes false and writes no state",
    source: "docs/api/25-journey-runtime.md (Identify Existing User with no identity value, 2026-11-25)",
  });
});
it("Identify Existing User with an empty username is a lookup of the empty string: a miss, username kept", async () => {
  const idm = storage();
  await idm.request({
    method: "PUT",
    path: "managed/widget/record",
    body: { userName: "invented", mail: "invented@example.com" },
  });
  const next = await request(
    make(
      flow(
        "IdentifyExistingUserNode",
        { identityAttribute: "mail", identifier: "userName" },
        "nodeState.putShared('username','');",
        ["true", "false"],
      ),
      {},
      idm,
    ),
  );
  expect(dump(next.body)).toMatchObject({ branch: "false", id: null, username: "" });
});
it("Patch with no identity value records its measured FAILURE", async () => {
  const next = await request(
    make(
      flow(
        "PatchObjectNode",
        { identityAttribute: "userName", patchAsObject: false },
        "nodeState.putShared('objectAttributes',{sn:'Changed'});",
        ["PATCHED", "FAILURE"],
      ),
      {},
      storage(),
    ),
  );
  expect(dump(next.body)).toMatchObject({ branch: "FAILURE" });
  expect(next.provenance).toContainEqual({
    kind: "measured",
    behavior:
      "PatchObjectNode ignores _id, uses identity attribute or username, and aborts on no match",
    source: "docs/api/25-journey-runtime.md (measurement agent, 2026-11-02)",
  });
});
it("callbacks without authId to a collector entry node are missing", async () => {
  const cause = "callbacks without authId to a UsernameCollectorNode entry node";
  expectEmulationFailure(cause);
  const input: JourneyConfigInput = {
    realm: "alpha",
    trees: {
      invented: {
        entryNodeId: "user",
        nodes: { user: { nodeType: "UsernameCollectorNode", connections: { outcome: SUCCESS } } },
      },
    },
    nodes: { UsernameCollectorNode: { user: {} } },
    scripts: {},
  };
  const emu = make(input);
  const first = await request(emu);
  const forged = structuredClone(first.body) as { authId?: string };
  delete forged.authId;
  expect(await request(emu, answer(forged as JsonValue, ["forged"]))).toMatchObject({
    status: 501,
    emulation: { missing: [cause] },
  });
});
