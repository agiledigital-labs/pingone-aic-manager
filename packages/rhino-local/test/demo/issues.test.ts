import { describe, expect, it } from "vitest";
import { FOREVER, Issues, IssuesError, parseIssues } from "../../src/demo/issues.ts";
import { T0, MINUTE } from "./rig.ts";

const sample = {
  "sms-provider": { label: "SMS provider failing", description: "503s", kind: "http", match: "^https://sms\\.example\\.com/", responses: [{ share: 1, status: 503 }], addLatencyMs: 500 },
  "login-slow": { label: "Login slow", kind: "endpoint", path: "https://tenant.example.com/am/json/realms/root/realms/alpha/authenticate", share: 0.5, slower: 4 },
  "check-down": { label: "Check failing", kind: "node-fails", node: "check", share: 1 },
  deploy: { label: "Deploy error", kind: "template", stream: "am-core", text: "failed for <*>", per_hour: 100 },
  surge: { label: "New network", kind: "surge", network: "203.0.113.0/24", per_hour: 600 },
};

const problems = (value: unknown): string => {
  try {
    parseIssues(JSON.stringify(value));
  } catch (error) {
    if (error instanceof IssuesError) return error.problems.join("\n");
    throw error;
  }
  return "";
};

describe("the issues file", () => {
  it("accepts every kind", () => {
    expect(parseIssues(JSON.stringify(sample)).map((d) => `${d.name}:${d.spec.kind}`)).toEqual([
      "sms-provider:http",
      "login-slow:endpoint",
      "check-down:node-fails",
      "deploy:template",
      "surge:surge",
    ]);
  });

  it("validates the rate definition and accepts exactly one response mode", () => {
    const def = { label: "Service failure rate", kind: "http", match: "/validate$" };
    const rate = { status: 503, default: 0.1 };
    expect(problems({ service: { ...def, rate } })).toBe("");
    expect(problems({ service: { ...def, rate: { ...rate, default: 1.1 } } })).toContain('.rate.default: must be a number from 0 to 1');
    expect(problems({ service: { ...def, rate: { ...rate, status: 200 } } })).toContain('.rate.status: must be a number from 400 to 599');
    expect(problems({ service: { ...def, rate, responses: [{ share: 1, status: 503 }] } })).toContain('.responses: unknown field');
  });

  it("refuses with each problem and its path: a window (the issue has none), unknown fields, a bad kind, name, share, regex, network, stream", () => {
    const text = problems({
      "bad name": { label: "x", kind: "node-fails", node: "n", share: 1 },
      windowed: { label: "x", kind: "node-fails", node: "n", share: 1, from: "2026-01-01T00:00:00Z" },
      nokind: { label: "x", kind: "teleport" },
      nolabel: { kind: "node-fails", node: "n", share: 1 },
      share: { label: "x", kind: "endpoint", path: "p", share: 2 },
      regex: { label: "x", kind: "http", match: "(", responses: [{ share: 1, status: 500 }] },
      net: { label: "x", kind: "surge", network: "nope", per_hour: 1 },
      stream: { label: "x", kind: "template", stream: "nowhere", text: "t", per_hour: 1 },
      httpfield: { label: "x", kind: "http", match: "a", responses: [{ share: 1, status: 500 }], path: "x" },
      latency: { label: "x", kind: "http", match: "a", responses: [{ share: 1, status: 500 }], addLatencyMs: -1 },
    });
    expect(text).toMatch(/bad name.*URL path segment/);
    expect(text).toMatch(/windowed.*unknown field "from"/);
    expect(text).toMatch(/nokind"\]\.kind: must be one of/);
    expect(text).toMatch(/nolabel"\]\.label/);
    expect(text).toMatch(/share.*share must be a number from 0 to 1/);
    expect(text).toMatch(/regex.*match: "\(" is not a regular expression/);
    expect(text).toMatch(/net.*network is not IPv4 CIDR/);
    expect(text).toMatch(/stream.*is not a log stream/);
    expect(text).toMatch(/httpfield.*path: unknown field/);
    expect(text).toMatch(/latency.*addLatencyMs/);
    expect(() => parseIssues("[")).toThrow(/not JSON/);
  });
});

describe("Issues windows", () => {
  const issues = (): Issues => new Issues(parseIssues(JSON.stringify(sample)));
  const on = (i: Issues, now: bigint): string[] => i.view(now).filter((v) => v.on).map((v) => v.name);

  it("is off at first; on opens a window at now, off closes it at now, and the history stays", () => {
    const i = issues();
    expect(on(i, T0)).toEqual([]);
    i.set("check-down", true, T0 + MINUTE);
    expect(on(i, T0 + MINUTE - 1n)).toEqual([]);
    expect(on(i, T0 + 5n * MINUTE)).toEqual(["check-down"]);
    expect(i.view(T0 + 5n * MINUTE).find((v) => v.name === "check-down")).toMatchObject({ since: T0 + MINUTE });
    i.set("check-down", false, T0 + 3n * MINUTE);
    expect(on(i, T0 + 3n * MINUTE)).toEqual([]);
    expect(on(i, T0 + 2n * MINUTE)).toEqual(["check-down"]); // an event stamped before the toggle still sees it
    const [b] = i.breaks();
    expect(b).toMatchObject({ kind: "node-fails", from: T0 + MINUTE, to: T0 + 3n * MINUTE });
  });

  it("forMinutes ends the window at a known time; turning on again re-opens a fresh window", () => {
    const i = issues();
    i.set("surge", true, T0, 2n * MINUTE);
    expect(i.view(T0 + MINUTE)[4]).toMatchObject({ on: true, until: T0 + 2n * MINUTE });
    expect(on(i, T0 + 2n * MINUTE)).toEqual([]);
    i.set("surge", true, T0 + 10n * MINUTE);
    expect(i.view(T0 + 11n * MINUTE)[4]).toMatchObject({ on: true, since: T0 + 10n * MINUTE });
    expect(i.view(T0 + 11n * MINUTE)[4]?.until).toBeUndefined();
    expect(i.breaks().map((b) => b.to)).toEqual([T0 + 2n * MINUTE, FOREVER]);
    expect(new Set(i.breaks().map((b) => b.index)).size).toBe(2);
  });

  it("http issues answer by url and time; others do not match", () => {
    const i = issues();
    expect(i.httpEffect("https://sms.example.com/send", T0)).toBeUndefined();
    i.set("sms-provider", true, T0);
    expect(i.httpEffect("https://sms.example.com/send", T0 + 1n)?.addLatencyMs).toBe(500);
    expect(i.httpEffect("https://other.example.com/", T0 + 1n)).toBeUndefined();
    expect(i.httpEffect("https://sms.example.com/send", T0 - 1n)).toBeUndefined();
  });

  it("keeps the rate an HTTP call had at its scheduled time across updates", () => {
    const i = new Issues(parseIssues(JSON.stringify({
      service: { label: "Service failure rate", kind: "http", match: "/validate$", rate: { status: 503, default: 0.1 } },
    })));
    const url = "https://service.example.com/validate";
    const rule = { source: "/validate$", match: /\/validate$/, responses: [{ share: 1, status: 200 }] };
    i.set("service", true, T0, undefined, 0.3);
    i.set("service", true, T0 + MINUTE, MINUTE, 0);
    expect(i.httpEffect(url, T0 + MINUTE - 1n, rule)?.rate).toBe(0.3);
    expect(i.httpEffect(url, T0 + MINUTE, rule)?.rate).toBe(0);
    expect(i.httpEffect(url, T0 + 2n * MINUTE, rule)).toBeUndefined();
    expect(i.view(T0 + 2n * MINUTE)[0]).toMatchObject({ on: false, rate: 0.1, defaultRate: 0.1 });
  });

  it("refuses an unknown name", () => {
    expect(() => issues().set("nope", true, T0)).toThrow(/no issue named "nope"/);
  });
});
