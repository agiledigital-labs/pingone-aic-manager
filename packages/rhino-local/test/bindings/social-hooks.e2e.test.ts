/**
 * The two social login hooks beyond the surface capture: profile values that
 * are not strings, what either hook's nodeState answers for, and what the
 * handler node does with the map its script returns. Every expected value was
 * read from a headless social login on a sandbox tenant on 2027-01-01
 * (docs/api/12-script-bindings-matrix.md, "Social provider handler node").
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CaseRunError, runCase } from "../../src/bindings/run.ts";
import { defineCase } from "../../src/case/validate.ts";
import type { JsonObject, JsonValue, SocialIdpCaseInit, SocialIdpSeed } from "../../src/case/types.ts";
import { expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { RhinoRunner } from "../../src/runner.ts";

type Hook = SocialIdpCaseInit["context"];
const TRANSFORM: Hook = "SOCIAL_IDP_PROFILE_TRANSFORMATION";
const HANDLER: Hook = "SOCIAL_PROVIDER_HANDLER_NODE";
const ALLOW = { socialIdp: true, sharedState: true, transientState: true, logs: true };

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); }, 30_000);

const seedFor = (context: Hook): SocialIdpSeed =>
  context === HANDLER ? { normalizedProfile: { id: "s" }, normalizedProfileType: "object" } : {};
const run = async (context: Hook, script: string, socialIdp: SocialIdpSeed = seedFor(context)) =>
  (await runCase(runner, defineCase({ name: "social hook", context, script, given: { socialIdp }, expect: { allowUndeclared: ALLOW } }))).effects;

/** Each expression's value as `typeof|String(value)`, or its error. */
async function read(context: Hook, socialIdp: SocialIdpSeed, rows: readonly string[]): Promise<Record<string, string>> {
  const script = `var R = {};\n${rows.map((row, i) =>
    `try { var v${i} = (function () { ${/^return |;/.test(row) ? row : `return ${row};`} }()); R[${JSON.stringify(row)}] = v${i} === null ? "null" : typeof v${i} + "|" + String(v${i}); } `
    + `catch (e) { R[${JSON.stringify(row)}] = "throw|" + String(e).replace(/ \\(.*$/, "").replace(/ in object .*$/, ""); }`).join("\n")}\n({ record: JSON.stringify(R) });`;
  const effects = await run(context, script, socialIdp);
  return JSON.parse(effects.socialIdp!.profile!.record as string) as Record<string, string>;
}
async function expectRead(context: Hook, socialIdp: SocialIdpSeed, want: Record<string, string>): Promise<void> {
  expect(await read(context, socialIdp, Object.keys(want))).toEqual(want);
}

const RAW: JsonObject = {
  zzTrue: true, zzInt: 7, sub: "538059df-09a9-46ba-886a-df29c2e0f7d9", zzEmptyObj: {}, zzNums: [1, 2.5, -3], zzFloat: 1.5,
  zzEmpty: [], zzEmptyStr: "", zzNull: null, given_name: "Prov", zzMixed: [1, "b", true, null, { k: "v" }, ["n"]],
  zzBig: 12345678901, email: "prov@example.com", zzArr: ["a", "b"], zzStr: "s", zzObj: { a: 1, b: { c: ["d"] }, n: null },
};
const OBJ = `{ "a": 1.0, "b": { "c": [ "d" ] }, "n": null }`;

describe("rawProfile values", () => {
  it("arrays are Java lists", () => expectRead(TRANSFORM, { rawProfile: RAW }, {
    "rawProfile.zzNums": "object|[1.0, 2.5, -3.0]",
    "rawProfile.get('zzMixed')": "object|[1.0, b, true, null, {k=v}, [n]]",
    "rawProfile.zzEmpty": "object|[]",
    "Object.prototype.toString.call(rawProfile.zzArr)": "string|[object JavaList]",
    "Array.isArray(rawProfile.zzArr)": "boolean|false",
    "JSON.stringify(rawProfile.zzNums)": "string|[1,2.5,-3]",
    "rawProfile.zzArr.length": "number|2",
    "rawProfile.zzArr.size()": "number|2",
    "rawProfile.zzArr.get(0)": "string|a",
    "rawProfile.zzArr[0]": "string|a",
    "rawProfile.zzArr[9]": "undefined|undefined",
    "rawProfile.zzArr.indexOf('b')": "number|1",
    "rawProfile.zzArr.contains('b')": "boolean|true",
    "rawProfile.zzArr.includes('b')": "throw|TypeError: Cannot find function includes",
    "rawProfile.zzArr.map(String)": "throw|TypeError: Cannot find function map",
    "rawProfile.zzArr.filter(String)": "throw|TypeError: Cannot find function filter",
    "rawProfile.zzArr.join()": "throw|TypeError: Cannot find function join",
    "rawProfile.zzArr.push('c')": "throw|TypeError: Cannot find function push",
    "['z'].concat(rawProfile.zzArr)": "object|z,a,b",
    "Array.prototype.slice.call(rawProfile.zzArr)": "object|a,b",
    "Array.from(rawProfile.zzArr)": "object|a,b",
    "var s = ''; rawProfile.zzArr.forEach(function (x) { s += x; }); return String(s);": "string|ab",
    "var s = ''; for (var i in rawProfile.zzArr) { s += i + ','; } return String(s);": "string|0,1,",
    "rawProfile.zzArr[0] = 'q'; return rawProfile.zzArr[0];": "string|q",
    "rawProfile.zzArr.add('n')": "boolean|true",
    "String(rawProfile.zzArr)": "string|[q, b, n]",
  }), 60_000);

  it("objects are Java maps", () => expectRead(TRANSFORM, { rawProfile: RAW }, {
    "rawProfile.zzObj": `object|${OBJ}`,
    "Object.prototype.toString.call(rawProfile.zzObj)": "string|[object JavaMap]",
    "rawProfile.zzEmptyObj": "object|{  }",
    "JSON.stringify(rawProfile.zzObj)": `string|{"a":1,"b":{"c":["d"]},"n":null}`,
    "Object.keys(rawProfile.zzObj).join()": "string|a,b,n",
    "rawProfile.zzObj.keys()": "object|[a, b, n]",
    "rawProfile.zzObj.size()": "number|3",
    "rawProfile.zzObj.containsKey('a')": "boolean|true",
    "'a' in rawProfile.zzObj": "boolean|true",
    "rawProfile.zzObj.hasOwnProperty('a')": "throw|TypeError: Cannot find function hasOwnProperty",
    "rawProfile.zzObj.b.c[0]": "string|d",
    "rawProfile.zzObj.n": "null",
    "rawProfile.zzObj.missing": "undefined|undefined",
    "rawProfile.zzObj.values()": "object|[1.0, {c=[d]}, null]",
  }), 60_000);

  it("booleans and numbers are the script's own", () => expectRead(TRANSFORM, { rawProfile: RAW }, {
    "rawProfile.zzTrue": "boolean|true",
    "rawProfile.zzInt": "number|7",
    "rawProfile.get('zzBig')": "number|12345678901",
    "rawProfile.zzFloat.toFixed(2)": "string|1.50",
    "rawProfile.get('zzNull')": "null",
    "rawProfile.zzEmptyStr.length": "number|0",
  }), 60_000);

  it("the profile itself is writable, refuses its sets, and serialises with its types in AIC's order", () =>
    expectRead(TRANSFORM, { rawProfile: RAW }, {
      // AIC's own order, to where the capture stopped.
      "JSON.stringify(rawProfile).slice(0, 248)":
        `string|{"zzBig":12345678901,"given_name":"Prov","zzMixed":[1,"b",true,null,{"k":"v"},["n"]],"zzEmptyObj":{},"email":"prov@example.com",`
        + `"zzEmptyStr":"","zzEmpty":[],"zzNull":null,"zzArr":["a","b"],"zzNums":[1,2.5,-3],"zzStr":"s","zzTrue":true,"zzFloat":1.5`,
      "rawProfile.zzNew = 'n'; return rawProfile.get('zzNew');": "string|n",
      "delete rawProfile.zzNew; return rawProfile.zzNew;": "string|n",
      "rawProfile.put('zzPut', 'p')": "null",
      "rawProfile.remove('zzPut')": "string|p",
      "rawProfile.isEmpty()": "boolean|false",
      "rawProfile.containsKey('sub')": "boolean|true",
      "rawProfile.keySet()": `throw|InternalError: Access to Java class "java.util.LinkedHashMap$LinkedKeySet" is prohibited.`,
      "rawProfile.entrySet()": `throw|InternalError: Access to Java class "java.util.HashSet" is prohibited.`,
      "Object.assign({}, rawProfile).zzInt": "number|7",
    }), 60_000);
});

describe.each([TRANSFORM, HANDLER])("%s nodeState", (context) => {
  it("answers for selectedIdp and expectProfileInformation only", async () => {
    await expectRead(context, { ...seedFor(context), selectedIdp: "idp" }, {
      "nodeState.get('selectedIdp')": "string|idp",
      "nodeState.getObject('selectedIdp')": "string|idp",
      "nodeState.get('expectProfileInformation')": "boolean|true",
      "nodeState.isDefined('expectProfileInformation')": "boolean|true",
      "nodeState.get('claims_set')": "null",
      "nodeState.getObject('socialOAuthData')": "null",
      "nodeState.isDefined('id_token')": "boolean|false",
      "nodeState.keys()": `throw|InternalError: Access to Java class "java.util.HashSet" is prohibited.`,
    });
  }, 60_000);

  it("keeps what the script puts for the next node, not for the script", async () => {
    const effects = await run(context,
      `nodeState.putShared("a", 1); nodeState.putTransient("b", 2); nodeState.mergeShared({ c: 3 });
       ({ seen: [nodeState.get("a"), nodeState.get("b"), nodeState.isDefined("c")] });`);
    expect(effects.socialIdp!.profile).toEqual({ seen: [null, null, false] });
    expect(effects.sharedState.final).toMatchObject({ a: 1, c: 3 });
    expect(effects.transientState.final).toEqual({ b: 2 });
  }, 60_000);
});

describe("results both hooks share", () => {
  const ACCEPTED: [string, JsonValue][] = [
    [`({});`, {}],
    [`({ "a.b": 1, n: null, u: undefined, deep: { u: undefined, l: [undefined, 1] } });`,
      { "a.b": 1, n: null, u: null, deep: { u: null, l: [null, 1] } }],
  ];
  const REFUSED: [string, string][] = [
    ["undefined;", "undefined"], ["null;", "null"], [`"s";`, "a string"], ["42;", "a number"], ["true;", "a boolean"], ["[1];", "an array"],
  ];
  describe.each([TRANSFORM, HANDLER])("%s", (context) => {
    it.each(ACCEPTED)("accepts %s", async (script, want) => {
      expect((await run(context, script)).socialIdp).toEqual({ returned: "profile", profile: want, refusal: null });
    }, 60_000);
    it.each(REFUSED)("refuses %s", async (script, kind) => {
      const { socialIdp } = await run(context, script);
      expect(socialIdp!.returned).toBe("none");
      expect(socialIdp!.refusal).toContain(`evaluated to ${kind}; AM fails the journey`);
    }, 60_000);
    it("a result nobody measured is a named fault", async () => {
      const id = `${context === HANDLER ? "social-handler" : "social-idp"}-unmeasured/result`;
      expectHarnessFault(id);
      const error = await run(context, "new Date(0);").then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(CaseRunError);
      expect(((error as CaseRunError).response.emulation?.faults ?? []).map((f) => f.id)).toContain(id);
    }, 60_000);
  });

  it("a transform may return rawProfile itself, or its lists and maps", async () => {
    expect((await run(TRANSFORM, "rawProfile;", { rawProfile: RAW })).socialIdp!.profile).toEqual(RAW);
    expect((await run(TRANSFORM, "({ l: rawProfile.zzNums, m: rawProfile.zzObj });", { rawProfile: RAW })).socialIdp!.profile)
      .toEqual({ l: RAW.zzNums, m: RAW.zzObj });
  }, 60_000);
});

describe("SOCIAL_PROVIDER_HANDLER_NODE", () => {
  const PROFILE: JsonObject = { id: "s", mail: "m@example.com", list: ["a"], o: { k: 1 } };

  it("normalizedProfile is a plain object when a next-gen transform returned one", () =>
    expectRead(HANDLER, { normalizedProfile: PROFILE, normalizedProfileType: "object" }, {
      "Object.prototype.toString.call(normalizedProfile)": "string|[object Object]",
      "normalizedProfile.mail": "string|m@example.com",
      "typeof normalizedProfile.get": "string|undefined",
      "normalizedProfile.hasOwnProperty('mail')": "boolean|true",
      "Array.isArray(normalizedProfile.list)": "boolean|true",
      "delete normalizedProfile.mail; return normalizedProfile.mail;": "undefined|undefined",
    }), 60_000);

  it("normalizedProfile is a Java map when the transform returned rawProfile or is legacy", () =>
    expectRead(HANDLER, { normalizedProfile: PROFILE, normalizedProfileType: "map" }, {
      "Object.prototype.toString.call(normalizedProfile)": "string|[object JavaMap]",
      "normalizedProfile.get('mail')": "string|m@example.com",
      "normalizedProfile.get('missing')": "null",
      "normalizedProfile.missing": "undefined|undefined",
      "normalizedProfile.size()": "number|4",
      "normalizedProfile.hasOwnProperty('mail')": "throw|TypeError: Cannot find function hasOwnProperty",
      "normalizedProfile.isDefined('mail')": "throw|TypeError: Cannot find function isDefined",
      "normalizedProfile": `object|{ "id": "s", "mail": "m@example.com", "list": [ "a" ], "o": { "k": 1.0 } }`,
    }), 60_000);

  it("binds what the node binds", () => {
    const want: Record<string, string> = {};
    for (const name of ["rawProfile", "sharedState", "transientState", "requestCookies", "existingSession", "callbacks",
      "callbacksBuilder", "action", "outcome", "identity", "session", "idRepository"]) want[`typeof ${name}`] = "string|undefined";
    for (const name of ["nodeState", "logger", "httpClient", "requestParameters", "requestHeaders", "cacheManager", "secrets",
      "systemEnv", "openidm", "utils", "emailService", "jwtAssertion", "jwtValidator", "policy"]) want[`typeof ${name}`] = "string|object";
    for (const name of ["selectedIdp", "realm", "scriptName", "cookieName"]) want[`typeof ${name}`] = "string|string";
    want["typeof require"] = "string|function";
    want["realm"] = "string|/alpha";
    want["/^scripts\\.SOCIAL_PROVIDER_HANDLER_NODE\\./.test(logger.getName())"] = "boolean|true";
    return expectRead(HANDLER, seedFor(HANDLER), want);
  }, 60_000);

  it("returning normalizedProfile is accepted", async () => {
    for (const normalizedProfileType of ["object", "map"] as const) {
      const { socialIdp } = await run(HANDLER, "normalizedProfile;", { normalizedProfile: PROFILE, normalizedProfileType });
      expect(socialIdp!.profile).toEqual(PROFILE);
    }
  }, 60_000);

  it.each([
    [`({ userName: ["u"] });`, "a userName that is a list"],
    [`({ userName: 7 });`, "a userName that is a number"],
    [`({ aliasList: "a" });`, "an aliasList that is a string"],
    [`({ aliasList: normalizedProfile.get("list") });`, "an aliasList that is a Java list"],
    [`nodeState.putShared("objectAttributes", { a: 1 }); ({});`, `called nodeState.putShared("objectAttributes", …)`],
    [`nodeState.putTransient("objectAttributes", { a: 1 }); ({});`, `called nodeState.putTransient("objectAttributes", …)`],
  ])("fails the journey: %s", async (script, why) => {
    const { socialIdp } = await run(HANDLER, script, { normalizedProfile: PROFILE, normalizedProfileType: "map" });
    expect(socialIdp!.refusal).toContain(why);
  }, 60_000);

  it.each([
    [`({ userName: "u" });`, { userName: "u" }],
    [`({ userName: "" });`, { userName: "" }],
    [`({ userName: null, aliasList: ["a"] });`, { userName: null, aliasList: ["a"] }],
  ])("accepts %s", async (script, want) => {
    expect((await run(HANDLER, script)).socialIdp!.profile).toEqual(want);
  }, 60_000);

  it("a merged objectAttributes is overwritten, the rest of the merge kept", async () => {
    const effects = await run(HANDLER, `nodeState.mergeShared({ zzMerged: 1, objectAttributes: { a: 1 } }); ({});`);
    expect(effects.sharedState.final).toMatchObject({ zzMerged: 1 });
    expect(effects.sharedState.final).not.toHaveProperty("objectAttributes");
  }, 60_000);
});
