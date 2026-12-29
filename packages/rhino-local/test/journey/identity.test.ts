/** `idRepository` in a journey script reads and stores the IDM emulator's users (measured 2026-12-27, docs/api/14). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUCCESS_NODE_ID as SUCCESS } from "../../src/aic/constants.ts";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator } from "../../src/idm/index.ts";
import { JourneyConfig, JourneyEmulator } from "../../src/journey/index.ts";
import type { JsonValue } from "../../src/protocol.ts";
import { RhinoRunner } from "../../src/runner.ts";

let runner: RhinoRunner;
beforeAll(async () => {
  runner = await RhinoRunner.spawn();
}, 60_000);
afterAll(async () => {
  await runner?.close();
});

const ID = "00000000-0000-4000-8000-000000000001";
const text = { type: "string" };
const user = {
  name: "alpha_user",
  onUpdate: { type: "text/javascript", source: "throw 'no hook runs';" },
  schema: {
    properties: {
      ...Object.fromEntries(["userName", "givenName", "sn", "mail", "accountStatus", "city", "country", "displayName", "description",
        "frUnindexedString1", "frIndexedDate1", "custom_tier", "custom_other", "password"].map((name) => [name, text])),
      preferences: { type: "object" }, kbaInfo: { type: "array", items: { type: "object" } }, memberOfOrgIDs: { type: "array", items: text },
      aliasList: { type: "array", items: text },
      frIndexedMultivalued1: { type: "array", items: text },
    },
  },
};
async function idmWithUser(): Promise<IdmEmulator> {
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [user] } }), runner);
  const made = await idm.request({ method: "PUT", path: `managed/alpha_user/${ID}`, headers: { "If-None-Match": "*" }, body: {
    userName: "zed", givenName: "Zed", sn: "Probe", mail: "zed@example.com", accountStatus: "active", city: "Cit",
    frUnindexedString1: "s1", custom_tier: "gold", aliasList: ["a1", "a2"], preferences: { updates: true } } });
  expect(made).toMatchObject({ status: 201 });
  return idm;
}
async function run(source: string, idm: IdmEmulator) {
  const config = new JourneyConfig({
    realm: "alpha",
    trees: { t: { entryNodeId: "n", nodes: { n: { nodeType: "ScriptedDecisionNode", connections: { true: SUCCESS } } } } },
    nodes: { ScriptedDecisionNode: { n: { script: "s", outcomes: ["true"] } } },
    scripts: { s: { evaluatorVersion: "2.0", script: Buffer.from(source).toString("base64") } },
  });
  return new JourneyEmulator(config, runner, idm).request({
    method: "POST", path: "authenticate", query: { authIndexType: "service", authIndexValue: "t" }, body: {} });
}
/** What `expression` gives with `id` the user's identity and `get(name)` its values; a throw is `threw …`. */
async function value(expression: string, idm: IdmEmulator): Promise<unknown> {
  const result = await run(`var id=idRepository.getIdentity('${ID}');
    var get=function(n,i){var v=(i||id).getAttributeValues(n),a=[];for(var k=0;k<v.size();k++)a.push(v.get(k));return a;};
    var caught=function(f){try{return f();}catch(e){return 'threw '+e;}};
    callbacksBuilder.hiddenValueCallback('r',JSON.stringify(${expression}));`, idm);
  expect(result).toMatchObject({ status: 200 });
  const { callbacks } = result.body as unknown as { callbacks: { output: { name: string; value: string }[] }[] };
  return JSON.parse(callbacks[0]!.output.find((field) => field.name === "value")!.value);
}
const stored = async (idm: IdmEmulator) => (await idm.request({ method: "GET", path: `managed/alpha_user/${ID}` })).body as Record<string, JsonValue>;

describe("idRepository in a journey script", () => {
  it.each<[string, unknown]>([
    ["uid", ["zed"]], ["GIVENNAME", ["Zed"]], ["Mail", ["zed@example.com"]], ["l", ["Cit"]], ["fr-idm-uuid", [ID]],
    ["fr-attr-str1", ["s1"]], ["FR-ATTR-STR1", ["s1"]], ["inetUserStatus", ["Active"]], ["fr-idm-preferences", ['{"updates":true}']],
    ["iplanet-am-user-alias-list", ["a1", "a2"]], ["fr-idm-custom-attrs", ['{"custom_tier":"gold"}']],
    // AM knows none of these: they are IDM's names, or nobody's.
    ["userName", []], ["city", []], ["aliasList", []], ["frUnindexedString1", []], ["description", []], ["zzNope", []],
    ["memberOfOrgIDs", []], ["fr-idm-kbaInfo", []], ["pwdChangedTime", []],
  ])("reads %s", async (name, expected) => {
    expect(await value(`get(${JSON.stringify(name)})`, await idmWithUser())).toEqual(expected);
  });
  it("names the identity by its _id", async () => {
    expect(await value("[id.getName(),id.getUniversalId(),id.exists()]", await idmWithUser()))
      .toEqual([ID, `id=${ID},ou=user,o=alpha,ou=services,ou=am-config`, true]);
  });
  it("gives an identity that only answers exists() for an id no user has, a userName included", async () => {
    const seen = await value(`(function(){var u=idRepository.getIdentity('zed');return [u.exists()].concat(['getName','getUniversalId','store'].map(function(m){
      return caught(function(){return u[m]();});}),[caught(function(){return get('mail',u);})]);})()`, await idmWithUser());
    const text = (method: string) => `threw InternalError: Cannot invoke "org.forgerock.openam.scripting.api.identity.ScriptedIdentity.${method}" because "this.amIdentity" is null`;
    expect(seen).toEqual([false, text("getName()"), text("getUniversalId()"), text("storeAndThrow()"), text("getAttributeValues(String)")]);
  });
  it("store() writes the record, which IDM and the same identity then show, and runs no hook", async () => {
    const idm = await idmWithUser();
    const before = await stored(idm);
    expect(await value(`(function(){id.setAttribute('givenname',['New']);id.setAttribute('co',['NZ']);id.setAttribute('l',[]);
      id.setAttribute('mail',['a@example.com','b@example.com']);id.addAttribute('fr-attr-imulti1','m1');id.setAttribute('fr-idm-preferences',['{"updates":false}']);
      id.setAttribute('iplanet-am-user-alias-list',[]);
      var pending=get('givenName');id.store();return [pending,get('givenName'),openidm.read('managed/alpha_user/${ID}').givenName];})()`, idm))
      .toEqual([["Zed"], ["New"], "New"]);
    const after = await stored(idm);
    expect(after).toEqual({ ...before, _rev: expect.any(String), givenName: "New", country: "NZ", city: null,
      mail: ["a@example.com", "b@example.com"], frIndexedMultivalued1: ["m1"], preferences: { updates: false }, aliasList: [] });
    expect(after._rev).not.toBe(before._rev);
    // An emptied list is unset again, to a query too.
    const found = await idm.request({ method: "GET", path: "managed/alpha_user", query: { _queryFilter: "aliasList pr" } });
    expect(found.body).toMatchObject({ resultCount: 0 });
  });
  it("reads a date back as a script stored it, on a later request and a fork too, until IDM writes another", async () => {
    const idm = await quiet();
    const read = "get('fr-attr-idate1')", patch = (value: string) => idm.request({ method: "PATCH", path: `managed/alpha_user/${ID}`,
      body: [{ operation: "replace", field: "/frIndexedDate1", value }] });
    expect(await value(`(function(){id.setAttribute('fr-attr-idate1',['2026100112.5Z']);id.store();return ${read};})()`, idm)).toEqual(["2026100112.5Z"]);
    expect((await stored(idm)).frIndexedDate1).toBe("2026-10-01T12:30:00Z");
    expect(await value(`(function(){id.setAttribute('givenName',['Other']);id.store();return ${read};})()`, idm)).toEqual(["2026100112.5Z"]);
    const fork = idm.fork();
    await patch("2026-10-01T12:30:00.250Z");
    expect(await value(read, idm)).toEqual(["20261001123000.250Z"]);
    await patch("2026-10-01T12:30:00Z");
    expect(await value(read, idm)).toEqual(["20261001123000Z"]);
    expect(await value(read, fork)).toEqual(["2026100112.5Z"]);
  });
  it("keeps the year-one date through an IDM patch of another property", async () => {
    const idm = await quiet();
    expect(await value("(function(){id.setAttribute('fr-attr-idate1',['00010101000000Z']);id.store();return 1;})()", idm)).toBe(1);
    await idm.request({ method: "PATCH", path: `managed/alpha_user/${ID}`, body: [{ operation: "replace", field: "/givenName", value: "Other" }] });
    expect(await stored(idm)).toMatchObject({ givenName: "Other", frIndexedDate1: "0000-12-30T00:00:00Z" });
    expect(await value("get('fr-attr-idate1')", idm)).toEqual(["00010101000000Z"]);
  });
  it("an identity already held shows what openidm wrote since", async () => {
    expect(await value(`(function(){openidm.patch('managed/alpha_user/${ID}',null,[{operation:'replace',field:'/givenName',value:'ByIdm'}]);return get('givenName');})()`,
      await quiet())).toEqual(["ByIdm"]);
  });
  it.each([
    ["sn", "[]", "ldap errorcode=65"],
    ["displayName", "['a','b']", "ldap errorcode=65"],
    ["fr-idm-preferences", "['nope']", "ldap errorcode=21"],
  ])("store() of %s = %s throws and writes nothing", async (name, values, code) => {
    const idm = await idmWithUser();
    const before = await stored(idm);
    expect(await value(`caught(function(){id.setAttribute('${name}',${values});id.store();})`, idm)).toMatch(
      new RegExp(`^threw JavaException: org\\.forgerock\\.openam\\.scripting\\.api\\.identity\\.ScriptedIdentityScriptWrapper\\$IdentityUpdateException: .*${code}$`));
    expect(await stored(idm)).toEqual(before);
  });
  it("setAttribute takes only a list of strings", async () => {
    expect(await value("['x',5,null,[5]].map(function(v){return caught(function(){id.setAttribute('mail',v);});})", await idmWithUser())).toEqual([
      "threw InternalError: Can't find method org.forgerock.openam.scripting.api.identity.ScriptedIdentityScriptWrapper.setAttribute(string,string).",
      "threw InternalError: Can't find method org.forgerock.openam.scripting.api.identity.ScriptedIdentityScriptWrapper.setAttribute(string,number).",
      'threw InternalError: Cannot invoke "java.util.List.toArray(java.util.function.IntFunction)" because "attributeValues" is null',
      "threw InternalError: java.lang.Double",
    ]);
  });
  it.each<[string, string, string]>([
    ["a string built in the list", "[a+b]", "org.mozilla.javascript.ConsString"],
    ["a top-level variable built with +", "[top]", "org.mozilla.javascript.ConsString"],
    ["a second element built with +", "['B',a+b]", "org.mozilla.javascript.ConsString"],
    ["a function's variable built with +", "(function(){var v=a+b;return [v];})()", "org.mozilla.javascript.ConsString"],
    ["a custom bag built with +", "[bag]", "org.mozilla.javascript.ConsString"],
    ["a boolean", "[true]", "java.lang.Boolean"],
    ["an object", "[{a:1}]", "org.mozilla.javascript.NativeObject"],
    ["null, at store()", "[null]", "null"],
    ["undefined, at store()", "[undefined]", "null"],
  ])("setAttribute refuses %s, as AIC does, and nothing is stored", async (name, list, message) => {
    const idm = await idmWithUser(), before = await stored(idm);
    const attribute = name.startsWith("a custom bag") ? "fr-idm-custom-attrs" : "givenName";
    const result = await run(`var a=String(Date.now()).slice(0,3),b=String(Date.now()).slice(3,6),top=a+b,bag='{"custom_tier":"'+a+'"}',at='set',said='ok';
var id=idRepository.getIdentity('${ID}');try{id.setAttribute('${attribute}',${list});at='store';id.store();}catch(e){said=at+' '+e;}
callbacksBuilder.hiddenValueCallback('r',said);if(!callbacks.isEmpty())action.goTo('true');`, idm);
    expect(JSON.stringify(result.body)).toContain(`${name.endsWith("store()") ? "store" : "set"} InternalError: ${message}`);
    expect(await stored(idm)).toEqual(before);
  });
  it("setAttribute takes String(a + b), and addAttribute takes a string built with +", async () => {
    const idm = await idmWithUser();
    await run(`var a=String(Date.now()).slice(0,1),v='x'+a+'y';var id=idRepository.getIdentity('${ID}');id.setAttribute('givenName',[String(v)]);id.setAttribute('description',[]);id.addAttribute('description',v);id.store();action.goTo('true');`, idm);
    expect(await stored(idm)).toMatchObject({ givenName: expect.stringMatching(/^x\dy$/), description: expect.stringMatching(/^x\dy$/) });
  });
  it("replaces the whole custom bag with one JSON object, and shows no property the bag does not hold", async () => {
    const idm = await idmWithUser();
    const store = (bag: string) => `(function(){id.setAttribute('fr-idm-custom-attrs',['${bag}']);id.store();return get('fr-idm-custom-attrs')[0];})()`;
    expect(await value(store('{"custom_other":"o"}'), idm)).toBe('{"custom_other":"o"}');
    expect(await stored(idm)).toMatchObject({ custom_other: "o", custom_tier: null });
    expect(await value(store("{}"), idm)).toBe("{}");
    expect(await value("get('fr-idm-custom-attrs')", idm)).toEqual(["{}"]);
  });
  it("clearing inetUserStatus throws", async () => {
    expect(await value("caught(function(){id.setAttribute('inetUserStatus',[]);id.store();})", await idmWithUser())).toBe("threw InternalError: null");
  });
  it.each(['[]', `['{"plain":"x"}']`, `['"x"']`, `['1']`, `['null']`, `['{"custom_tier":null}']`])("fails loudly on a custom bag of %s, which the record cannot hold", async (bag) => {
    const idm = await idmWithUser(), before = await stored(idm);
    expectEmulationFailure(/^.*identity-bag-in-journey.*$|^.*a journey keeps fr-idm-custom-attrs.*$/s);
    expect(await run(`var id=idRepository.getIdentity('${ID}');id.setAttribute('fr-idm-custom-attrs',${bag});id.store();action.goTo('true');`, idm)).toMatchObject({ status: 501 });
    expect(await stored(idm)).toEqual(before);
  });
  it("fails loudly on an attribute whose populated form was not measured", async () => {
    const idm = await idmWithUser();
    expectEmulationFailure(/^.*fr-idm-managed-user-roles.*$/s);
    expect(await run(`idRepository.getIdentity('${ID}').getAttributeValues('fr-idm-managed-user-roles');`, idm)).toMatchObject({ status: 501 });
  });
  it("createUser is refused as AIC refuses it", async () => {
    expect(await value("caught(function(){idRepository.createUser('a','b',{});})", await idmWithUser()))
      .toBe("threw InternalError: User creation through identity repository is not allowed in this environment");
  });
  it.each([
    [/idRepository\.getGroup\(\) is not a member/, "idRepository.getGroup('g')"],
    [/"city" is the IDM field name; AM names this attribute "l"/, "id.setAttribute('city',['x'])"],
    [/may have a value for "dn"/, "id.getAttributeValues('dn')"],
    [/may have a value for "cn"/, "id.getAttributeValues('cn')"],
    [/AM stores "cn" outside the IDM managed record/, "id.setAttribute('cn',['x'])"],
    [/element 1 is object of a kind/, "id.setAttribute('mail',['a',['b']])"],
    [/element 0 is object of a kind/, "(nodeState.mergeShared({objectAttributes:{a:'b'}}),id.setAttribute('mail',[nodeState.getObject('objectAttributes')]))"],
    [/a list holding null beside a value for "mail"/, "(id.setAttribute('mail',['a@example.com',null]),id.store())"],
    [/getObject\("k"\) of a string built with/, "(nodeState.putShared('k',String(nodeState.get('realm'))+String(id)),nodeState.getObject('k'))"],
    [/a uid another user has/, "(id.setAttribute('uid',['taken']),id.store())"],
  ])("%s: %s fails the test even when the script catches it", async (fault, expression) => {
    const idm = await idmWithUser();
    await idm.request({ method: "PUT", path: "managed/alpha_user/00000000-0000-4000-8000-000000000002", headers: { "If-None-Match": "*" },
      body: { userName: "Taken", sn: "x", givenName: "y", mail: "t@example.com" } });
    expectEmulationFailure(new RegExp(`^.*${fault.source}.*$`, 's'));
    expect(await run(`var id=idRepository.getIdentity('${ID}');try{${expression};}catch(e){}action.goTo('true');`, idm)).toMatchObject({ status: 501 });
  });
});

/** The same user in a type without the hook that throws, for the test that writes through IDM. */
async function quiet(): Promise<IdmEmulator> {
  const { onUpdate: _onUpdate, ...plain } = user;
  const idm = new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: [plain] } }), runner);
  await idm.request({ method: "PUT", path: `managed/alpha_user/${ID}`, headers: { "If-None-Match": "*" },
    body: { userName: "zed", givenName: "Zed", sn: "Probe", mail: "zed@example.com" } });
  return idm;
}
