import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCase } from "../../src/bindings/index.ts";
import { defineCase } from "../../src/case/index.ts";
import { RhinoRunner } from "../../src/runner.ts";

/**
 * `java/HostOps.java` gives the utils mocks java.util.Base64, SecureRandom and
 * javax.crypto, which the AM allow-list withholds from scripts. The runner
 * defines it for the preamble only; if a script could reach it by name, the
 * local shutter would be more permissive than AIC's.
 *
 * Not a sandbox: Rhino's `__parent__` walks a function's closure scopes. A mock's
 * methods are the service guard's wrappers (`java/ServiceGuard.java`), whose parent
 * is the global scope, so the walk does not start from one. Disabling `__parent__`
 * would also disable `__proto__`, which scripts use.
 */
describe("the utils host bridge on the real Rhino engine", () => {
  let runner: RhinoRunner;

  beforeAll(async () => {
    runner = await RhinoRunner.spawn();
  }, 60_000);

  afterAll(async () => {
    await runner.close();
  }, 30_000);

  it("is gone before the script runs, while the mocks that captured it still work", async () => {
    const result = await runCase(
      runner,
      defineCase({
        name: "host-ops-hidden",
        script: [
          "var probe = {",
          "  global: typeof __rhinoLocalHostOp,",
          "  viaThis: typeof this.__rhinoLocalHostOp,",
          '  encoded: utils.base64.encode("abc"),',
          "};",
          "logger.info(JSON.stringify(probe));",
          'action.goTo("true");',
        ].join("\n"),
        outcomes: ["true"],
        given: {},
        expect: { outcome: "true" },
      }),
      { timeoutMs: 5_000 },
    );
    expect(result.verdict.summary).toBe("");
    const probe = JSON.parse(result.effects.logs[0]?.message ?? "{}") as Record<
      string,
      unknown
    >;
    expect(probe).toEqual({
      global: "undefined",
      viaThis: "undefined",
      encoded: "YWJj",
    });
  });

  it("is not in the parent scope of a method of utils", { timeout: 30_000 }, async () => {
    const { effects, verdict } = await runCase(runner, defineCase({
      name: "host-ops-parent",
      script: 'var up = utils.base64.encode.__parent__; logger.info([up === this, typeof up.hostOp].join()); action.goTo("true");',
      outcomes: ["true"],
      given: {},
      expect: { outcome: "true" },
    }), { timeoutMs: 5_000 });
    expect(verdict.summary).toBe("");
    expect(effects.logs[0]?.message).toBe("true,undefined");
  });
});

// Sol ctx r10 P2-2. nodeState.get uses the same signature helper. Next-gen
// only.
describe("a regexp is function in a decision-node overload signature", () => {
  let runner: RhinoRunner;

  beforeAll(async () => {
    runner = await RhinoRunner.spawn();
  }, 60_000);

  afterAll(async () => {
    await runner.close();
  }, 30_000);

  it("nodeState.get(/x/, 1) names get(function,number)", async () => {
    const result = await runCase(runner, defineCase({
      name: "regexp nodeState.get",
      script: [
        "var hit = false;",
        "try { nodeState.get(/x/, 1); } catch (e) {",
        "  hit = String(e).indexOf(\"get(function,number)\") >= 0;",
        "}",
        "nodeState.putShared(\"hit\", hit);",
        "action.goTo(\"true\");",
      ].join("\n"),
      outcomes: ["true"],
      given: { engine: "next-gen" },
      expect: { outcome: "true", sharedState: { added: { hit: true } } },
    }));
    expect(result.verdict.pass, result.verdict.summary).toBe(true);
    expect(result.effects.sharedState.final.hit).toBe(true);
  }, 60_000);

  // Sol ctx r11 P2-2. The same helper names a decision-node overload.
  // A constructor is java.lang.Class; a method reference stays function.
  const nodeSignature = async (name: string, value: string, needle: string) => {
    const result = await runCase(runner, defineCase({
      name,
      script: [
        "var hit = false;",
        `try { nodeState.get(${value}, 1); } catch (e) {`,
        `  hit = String(e).indexOf(${JSON.stringify(needle)}) >= 0;`,
        "}",
        "nodeState.putShared(\"hit\", hit);",
        "action.goTo(\"true\");",
      ].join("\n"),
      outcomes: ["true"],
      given: { engine: "next-gen" },
      expect: { outcome: "true", sharedState: { added: { hit: true } } },
    }));
    expect(result.verdict.pass, result.verdict.summary).toBe(true);
    expect(result.effects.sharedState.final.hit).toBe(true);
  };

  it("r11 P2-2 nodeState.get(java.lang.String, 1) names get(java.lang.Class,number)", async () => {
    await nodeSignature("r11 string ctor", "java.lang.String", "get(java.lang.Class,number)");
  }, 60_000);

  it("r11 P2-2 nodeState.get(java.util.HashSet, 1) names get(java.lang.Class,number)", async () => {
    await nodeSignature("r11 hashset ctor", "java.util.HashSet", "get(java.lang.Class,number)");
  }, 60_000);

  it("r11 P2-2 nodeState.get of a Java method reference stays get(function,number)", async () => {
    await nodeSignature("r11 method ref", "(new java.lang.String(\"s\")).isEmpty", "get(function,number)");
  }, 60_000);
});
