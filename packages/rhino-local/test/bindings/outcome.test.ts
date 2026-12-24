import { describe, expect, it } from "vitest";
import { judge } from "../../src/case/index.ts";
import { loadBehaviour, runScript } from "./load-behaviour.ts";

describe("outcome", () => {
  it("records outcome = \"x\" and action.goTo(\"x\") identically", () => {
    const assigned = runScript('outcome = "true";');
    const goneTo = runScript('action.goTo("true");');
    expect(assigned.outcome).toBe("true");
    expect(goneTo.outcome).toBe("true");
    expect(assigned.outcome).toBe(goneTo.outcome);
  });

  // Measured 2026-12-24 (docs/api/25): each of these fails the journey with 401 on the tenant,
  // so `false` must not read as a route to "false".
  it.each(["false", "5", 'new String("true")', "null", '""'])("outcome = %s is no outcome", (value) => {
    expect(runScript(`outcome = ${value};`).outcome).toBeNull();
  });
  it.each(["const", "let"])("a top-level %s named outcome is not the global", (keyword) => {
    expect(runScript(`${keyword} outcome = "false";`).outcome).toBeNull();
    expect(runScript('var outcome = "false";').outcome).toBe("false");
    expect(runScript('this.outcome = "false";').outcome).toBe("false");
  });

  it("the global route drops the Action's session properties; beside a callback they stay", () => {
    const put = 'action.putSessionProperty("zz", "1");';
    const final = (more: string) =>
      runScript(`${put} ${more}`, { existingSession: { old: "o" } }).sessionProperties?.final;
    expect(final('action.goTo("true");')).toEqual({ old: "o", zz: "1" });
    expect(final('outcome = "true";')).toEqual({ old: "o" });
    expect(final('callbacksBuilder.textOutputCallback(0, "t"); outcome = "true";')).toEqual({
      old: "o",
      zz: "1",
    });
  });

  it("goTo wins over the global, whichever comes last, and leaves it unset", () => {
    expect(runScript('outcome = "true"; action.goTo("false");').outcome).toBe("false");
    expect(runScript('action.goTo("false"); outcome = "true";').outcome).toBe("false");
    expect(
      runScript('action.goTo("true"); nodeState.putShared("seen", typeof outcome);').sharedState
        .final,
    ).toEqual({ seen: "undefined" });
  });

  it("records null when the script sets neither", () => {
    const effects = runScript("1 + 1;");
    expect(effects.outcome).toBeNull();
  });

  it("returns the action builder from goTo / withErrorMessage / withHeader", () => {
    const sandbox = loadBehaviour();
    const action = sandbox.action as {
      goTo: (name: string) => unknown;
      withErrorMessage: (message: string) => unknown;
      withHeader: (header: string) => unknown;
      suspend: (text: string) => unknown;
      withIdentifiedUser: (username: string) => unknown;
      withStage: (stage: string) => unknown;
    };
    expect(action.goTo("true")).toBe(action);
    expect(action.withErrorMessage("no")).toBe(action);
    expect(action.withHeader("X-A: b")).toBe(action);
    expect(action.suspend("wait")).toBe(action);
    expect(action.withIdentifiedUser("alice")).toBe(action);
    expect(action.withStage("collect")).toBe(action);
  });

  it("records suspend as a callback and does not set an outcome", () => {
    const effects = runScript('action.suspend("Check your email");');
    expect(effects.outcome).toBeNull();
    expect(effects.callbacks).toEqual([
      { type: "SuspendedTextOutputCallback", message: "Check your email" },
    ]);
  });

  it("invokes additionalLogic with a resume URI and substitutes {0}", () => {
    const effects = runScript(
      [
        "action.suspend('Click: [{0}]', function (resumeUri) {",
        '  nodeState.putShared("uri", resumeUri);',
        "});",
      ].join("\n")
    );
    expect(effects.callbacks[0]).toEqual({
      type: "SuspendedTextOutputCallback",
      message: "Click: [https://rhino-local.invalid/resume]",
    });
    expect(effects.sharedState.final).toEqual({
      uri: "https://rhino-local.invalid/resume",
    });
  });

  it("chains the remaining action methods without setting an outcome", () => {
    const effects = runScript(
      [
        'action.withIdentifiedAgent("agent-1")',
        '.withDescription("d")',
        '.withLockoutMessage("locked")',
        '.putSessionProperty("k", "v")',
        '.removeSessionProperty("k")',
        ".withMaxSessionTime(60)",
        ".withMaxIdleTime(30);",
      ].join("\n")
    );
    expect(effects.outcome).toBeNull();
  });

  it("records session-property writes as fail-closed effects", () => {
    const script = 'action.goTo("done").putSessionProperty("new", "value").removeSessionProperty("old");';
    const given = { existingSession: { old: "before" } };
    const effects = runScript(script, given);
    expect(effects.sessionProperties).toEqual({
      initial: { old: "before" }, final: { new: "value" },
    });
    const kase = { name: "session effects", script, given, outcomes: ["done"] };
    expect(judge({ ...kase, expect: { outcome: "done", sessionProperties: {
      added: { new: "value" }, removed: ["old"],
    } } }, effects).pass).toBe(true);
    expect(judge({ ...kase, expect: { outcome: "done" } }, effects).pass).toBe(false);
  });

  it("chains goTo after withErrorMessage", () => {
    const effects = runScript(
      'action.withErrorMessage("denied").withHeader("X-A: 1").goTo("false");'
    );
    expect(effects.outcome).toBe("false");
  });
});
