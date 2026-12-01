import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeClockFile, clockFromEnv, fileClock, parseClock, realClock, virtualAt, virtualClock } from "../../src/logs/clock.ts";
import { parseRfc3339Ns } from "../../src/logs/time.ts";

const ns = parseRfc3339Ns;
const good = {
  real_origin: "2026-11-22T09:00:00Z",
  virtual_origin: "2026-11-17T00:00:00Z",
  rate: 15,
};

describe("clock arithmetic", () => {
  it("is virtual_origin + (real - real_origin) * rate, at a fixed fake real time", () => {
    const spec = parseClock(JSON.stringify(good));
    // 4 real minutes at rate 15 is one virtual hour.
    const fakeReal = ns("2026-11-22T09:04:00Z");
    expect(virtualClock(spec, () => fakeReal).nowNs()).toBe(ns("2026-11-17T01:00:00Z"));
    // And the same instant to the nanosecond: 1 real ns is 15 virtual ns.
    expect(virtualAt(spec, ns("2026-11-22T09:00:00.000000001Z"))).toBe(ns("2026-11-17T00:00:00.000000015Z"));
  });

  it("runs before the origin too, and truncates a fractional rate toward zero", () => {
    const spec = parseClock(JSON.stringify({ ...good, rate: 0.5 }));
    expect(virtualAt(spec, ns("2026-11-22T08:59:59Z"))).toBe(ns("2026-11-16T23:59:59.5Z"));
    expect(virtualAt(spec, ns("2026-11-22T09:00:00.000000003Z"))).toBe(ns("2026-11-17T00:00:00.000000001Z"));
    expect(virtualAt(spec, ns("2026-11-22T08:59:59.999999999Z"))).toBe(ns("2026-11-17T00:00:00Z")); // -0.5 ns truncates toward zero
  });

  it("stays exact over spans a double cannot hold in nanoseconds", () => {
    // 400 real days at rate 15: the elapsed ns exceeds 2^53 by a wide margin.
    const spec = parseClock(JSON.stringify(good));
    const real = ns("2026-11-22T09:00:00Z") + 400n * 86_400n * 1_000_000_000n + 1n;
    expect(virtualAt(spec, real)).toBe(ns("2026-11-17T00:00:00Z") + 400n * 86_400n * 15_000_000_000n + 15n);
  });

  it("is real time without KIKORI_CLOCK", () => {
    const fake = 1_700_000_000_123_456_789n;
    expect(clockFromEnv({}, () => fake).nowNs()).toBe(fake);
    expect(clockFromEnv({ KIKORI_CLOCK: "" }, () => fake).nowNs()).toBe(fake);
    expect(realClock(() => fake).nowNs()).toBe(fake);
  });

  it("reads the named file once, at start", () => {
    let reads = 0;
    const clock = clockFromEnv(
      { KIKORI_CLOCK: "/x/clock.json" },
      () => ns("2026-11-22T09:04:00Z"),
      () => {
        reads++;
        return JSON.stringify(good);
      },
    );
    clock.nowNs();
    clock.nowNs();
    expect(reads).toBe(1);
    expect(clock.nowNs()).toBe(ns("2026-11-17T01:00:00Z"));
  });
});

describe("clock file refusals", () => {
  for (const field of ["real_origin", "virtual_origin", "rate"] as const) {
    it(`refuses a file missing ${field}`, () => {
      const { [field]: _dropped, ...rest } = good;
      expect(() => parseClock(JSON.stringify(rest))).toThrow(new RegExp(`clock file: ${field}`));
    });
  }

  it.each([
    ["negative rate", `{"real_origin":"2026-11-22T09:00:00Z","virtual_origin":"2026-11-17T00:00:00Z","rate":-1}`],
    ["rate 1e999 (Infinity once parsed)", `{"real_origin":"2026-11-22T09:00:00Z","virtual_origin":"2026-11-17T00:00:00Z","rate":1e999}`],
    ["rate as a string NaN", `{"real_origin":"2026-11-22T09:00:00Z","virtual_origin":"2026-11-17T00:00:00Z","rate":"NaN"}`],
    ["rate as a string Infinity", `{"real_origin":"2026-11-22T09:00:00Z","virtual_origin":"2026-11-17T00:00:00Z","rate":"Infinity"}`],
    ["rate null", `{"real_origin":"2026-11-22T09:00:00Z","virtual_origin":"2026-11-17T00:00:00Z","rate":null}`],
  ])("refuses %s", (_name, text) => {
    expect(() => parseClock(text)).toThrow(/clock file: rate must be a non-negative number/);
  });

  it("refuses a malformed origin, malformed JSON and a non-object", () => {
    expect(() => parseClock(JSON.stringify({ ...good, real_origin: "yesterday" }))).toThrow(/clock file: real_origin: /);
    expect(() => parseClock(JSON.stringify({ ...good, virtual_origin: 5 }))).toThrow(/clock file: virtual_origin must be/);
    expect(() => parseClock("{")).toThrow(/^Error: clock file|clock file:/);
    expect(() => parseClock("[]")).toThrow(/clock file: must be a JSON object/);
  });

  it("names the variable and path when the file cannot be read", () => {
    expect(() =>
      clockFromEnv({ KIKORI_CLOCK: "/nope" }, () => 0n, () => {
        throw new Error("ENOENT");
      }),
    ).toThrow(/KIKORI_CLOCK=\/nope: ENOENT/);
  });
});

const SECOND = 1_000_000_000n;
const spec = (over: Record<string, unknown> = {}): string => JSON.stringify({ ...good, ...over });

describe("a live clock file", () => {
  it("accepts rate 0 as a paused clock", () => {
    const paused = parseClock(spec({ rate: 0 }));
    expect(virtualAt(paused, ns("2026-11-22T09:00:00Z") + 50n * SECOND)).toBe(ns("2026-11-17T00:00:00Z"));
  });

  it("re-reads the file at most once per real second, and follows a change", () => {
    let real = ns("2026-11-22T09:00:00Z");
    let text = spec();
    let reads = 0;
    const clock = fileClock("/x", () => real, () => {
      reads++;
      return text;
    });
    expect(reads).toBe(1);
    clock.nowNs();
    real += SECOND / 2n;
    clock.nowNs();
    expect(reads).toBe(1);
    text = spec({ real_origin: "2026-11-22T09:00:01Z", virtual_origin: "2026-11-17T00:00:15Z", rate: 1 });
    real += SECOND / 2n + 1n;
    clock.nowNs();
    expect(reads).toBe(2);
    real += 10n * SECOND;
    // rate 1 from the new origin, not 15
    expect(clock.nowNs()).toBe(ns("2026-11-17T00:00:15Z") + 10n * SECOND + 1n);
  });

  it("is monotonic: a file that would move time back is clamped, not followed back", () => {
    let real = ns("2026-11-22T09:00:00Z");
    let text = spec();
    const clock = fileClock("/x", () => real, () => text);
    real += 10n * SECOND;
    const before = clock.nowNs();
    text = spec({ real_origin: "2026-11-22T09:00:10Z", virtual_origin: "2026-11-01T00:00:00Z", rate: 1 });
    real += 2n * SECOND;
    expect(clock.nowNs()).toBe(before);
    real += 2n * SECOND;
    expect(clock.nowNs()).toBe(before);
  });

  it("keeps the last good clock on a bad or missing file, warns once per distinct problem, and recovers", () => {
    let real = ns("2026-11-22T09:00:00Z");
    let text: string | Error = spec();
    const warnings: string[] = [];
    const clock = fileClock(
      "/x",
      () => real,
      () => {
        if (text instanceof Error) throw text;
        return text;
      },
      (m) => warnings.push(m),
    );
    const tick = (): bigint => {
      real += 2n * SECOND;
      return clock.nowNs();
    };
    tick();
    text = "{";
    const a = tick();
    tick();
    tick();
    expect(warnings).toHaveLength(1);
    text = new Error("ENOENT");
    const b = tick();
    tick();
    expect(warnings).toHaveLength(2);
    expect(b - a).toBe(6n * SECOND * 15n); // still running at the old rate
    text = spec({ rate: 2 });
    tick();
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toMatch(/readable again/);
  });

  it("a file invalid at start still fails the start", () => {
    expect(() => fileClock("/x", () => 0n, () => "nope")).toThrow(/clock file/);
  });
});

describe("changeClockFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "clock-test-"));
  const file = join(dir, "clock.json");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps time continuous across a rate change, a pause and a resume, via an atomic rename", () => {
    writeFileSync(file, spec());
    let real = ns("2026-11-22T09:04:00Z"); // one virtual hour in
    const at = (): bigint => virtualAt(parseClock(readFileSync(file, "utf8")), real);
    expect(at()).toBe(ns("2026-11-17T01:00:00Z"));
    changeClockFile(file, { rate: 60 }, () => real);
    expect(at()).toBe(ns("2026-11-17T01:00:00Z")); // no jump at the change
    real += 60n * SECOND;
    expect(at()).toBe(ns("2026-11-17T02:00:00Z")); // one real minute at 60
    changeClockFile(file, { rate: 0 }, () => real);
    real += 1000n * SECOND;
    expect(at()).toBe(ns("2026-11-17T02:00:00Z")); // paused
    changeClockFile(file, { rate: 1 }, () => real);
    real += 30n * SECOND;
    expect(at()).toBe(ns("2026-11-17T02:00:30Z"));
    expect(readdirSync(dir)).toEqual(["clock.json"]); // no temp file left
  });

  it("refuses a bad rate and a bad file, and writes nothing", () => {
    writeFileSync(file, spec());
    const before = readFileSync(file, "utf8");
    expect(() => changeClockFile(file, { rate: -1 })).toThrow(/non-negative/);
    expect(() => changeClockFile(file, { rate: Number.NaN })).toThrow(/non-negative/);
    writeFileSync(file, "{");
    expect(() => changeClockFile(file, { rate: 1 })).toThrow(/clock file/);
    writeFileSync(file, before);
    renameSync(file, `${file}.moved`);
    expect(() => changeClockFile(file, { rate: 1 })).toThrow();
    renameSync(`${file}.moved`, file);
    expect(readdirSync(dir).sort()).toEqual(["clock.json"]);
  });
});
