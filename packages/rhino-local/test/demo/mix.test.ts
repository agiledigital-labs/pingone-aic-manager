import { describe, expect, it } from "vitest";
import { MixError, parseMix, ratePerHour } from "../../src/demo/mix.ts";
import { BreakError, endpointEffect, parseBreaks } from "../../src/demo/breaks.ts";
import { mixJson } from "./rig.ts";
import { MAX_SEEDED, person, seededRecord, seedPlan } from "../../src/demo/seed.ts";
import { parseRfc3339Ns } from "../../src/logs/time.ts";

// A mix is mutated by path in the table below; its shape is what is under test, so it is untyped here.
/* eslint-disable @typescript-eslint/no-explicit-any */
const clone = (): any => structuredClone(mixJson());

describe("mix validation", () => {
  it("accepts the fixture mix", () => {
    const mix = parseMix(mixJson());
    expect(Object.keys(mix.journeys)).toEqual(["tree-a"]);
    expect(mix.requests.map((r) => r.name)).toEqual(["token", "read"]);
  });

  const cases: [string, (m: any) => void, RegExp][] = [
    ["too many retry weights", (m) => (m.retries = { weights: Array(12).fill(1) }), /retries.weights: must have at most 11/],
    ["all-zero retry weights", (m) => (m.retries = { weights: [0, 0] }), /retries.weights: must have a positive weight/],
    ["negative retry weight", (m) => (m.retries = { weights: [1, -1] }), /retries.weights\[1\]: must be a number/],
    ["inverted retry delay", (m) => (m.retries = { delaySeconds: [20, 10] }), /retries.delaySeconds: max is below min/],
    ["a real-looking email domain", (m) => (m.journeys["tree-a"].users.domain = "corp.com"), /synthetic people only/],
    ["a subdomain of a non-reserved domain", (m) => (m.journeys["tree-a"].users.domain = "example.com.evil.io"), /synthetic people only/],
    ["an IPv6 network", (m) => (m.journeys["tree-a"].networks[0].cidr = "2001:db8::/32"), /not an IPv4 CIDR/],
    ["a prefix length of 33", (m) => (m.journeys["tree-a"].networks[0].cidr = "198.51.100.0/33"), /not an IPv4 CIDR/],
    ["all-zero network shares", (m) => (m.journeys["tree-a"].networks[0].share = 0), /shares must not all be zero/],
    ["an unknown field", (m) => (m.journeys["tree-a"].colour = "red"), /unknown field/],
    ["abandon above 1", (m) => (m.journeys["tree-a"].abandon = 1.5), /abandon: must be a number from 0 to 1/],
    ["abandon without steps", (m) => (m.journeys["tree-a"].steps = []), /never stops part way/],
    ["a daily curve of 23 numbers", (m) => (m.journeys["tree-a"].rate.daily = Array(23).fill(1)), /exactly 24 numbers/],
    ["byHourOfWeek with perHour", (m) => (m.journeys["tree-a"].rate = { perHour: 1, byHourOfWeek: Array(168).fill(1) }), /cannot be combined/],
    ["a negative rate", (m) => (m.journeys["tree-a"].rate.perHour = -1), /perHour: must be a number/],
    ["an answer outcome that is not one of three", (m) => (m.journeys["tree-a"].steps[0].answers[0].outcome = "maybe"), /outcome: must be/],
    ["an object fill value", (m) => (m.journeys["tree-a"].steps[0].answers[0].fill.NameCallback = {}), /fill.NameCallback: must be a string, number or boolean$/],
    ["an object in a positional fill", (m) => (m.journeys["tree-a"].steps[0].answers[0].fill = [null, {}]), /fill\[1\]: must be a string, number or boolean, or null/],
    ["a fill that is neither object nor array", (m) => (m.journeys["tree-a"].steps[0].answers[0].fill = "x"), /fill: must be an object by callback type or an array by position/],
    ["records on a request's users", (m) => (m.requests[0].users = { count: 5, records: [{ share: 1, record: {} }] }), /requests\[0\]\.users\.records: unknown field/],
    ["a users.object without records", (m) => (m.journeys["tree-a"].users.object = "alpha_user"), /users.object: names where records go/],
    ["a users.object that is not a name", (m) => Object.assign(m.journeys["tree-a"].users, { object: "managed/alpha_user", records: [{ share: 1, record: {} }] }), /users.object: must be a managed object name/],
    ["a record that is not an object", (m) => (m.journeys["tree-a"].users.records = [{ share: 1, record: "x" }]), /records\[0\]\.record: must be an object/],
    ["all-zero record shares", (m) => (m.journeys["tree-a"].users.records = [{ share: 0, record: {} }]), /users.records: shares must not all be zero/],
    ["a query that sets authIndexType", (m) => (m.journeys["tree-a"].request = { query: { authIndexType: "composite_advice" } }), /request.query.authIndexType: is the journey selector/],
    ["a query that sets authIndexValue", (m) => (m.journeys["tree-a"].request = { query: { authIndexValue: "other-tree" } }), /request.query.authIndexValue: is the journey selector/],
    ["the selector in another case (AuthIndexValue)", (m) => (m.journeys["tree-a"].request = { query: { AuthIndexValue: "x" } }), /request.query.AuthIndexValue: is the journey selector/],
    ["the selector in lower case (authindexvalue)", (m) => (m.journeys["tree-a"].request = { query: { authindexvalue: "x" } }), /request.query.authindexvalue: is the journey selector/],
    ["the selector with a trailing space", (m) => (m.journeys["tree-a"].request = { query: { "authIndexValue ": "x" } }), /request.query.authIndexValue : is the journey selector/],
    // JSON.parse gives an own `__proto__` key; an object literal would set the prototype instead.
    ["a __proto__ query name", (m) => (m.journeys["tree-a"].request = { query: JSON.parse('{"__proto__":"x","a":"b"}') }), /request.query.__proto__: is not a usable name/],
    ["a __proto__ header name", (m) => (m.journeys["tree-a"].request = { headers: JSON.parse('{"__proto__":"x"}') }), /request.headers.__proto__: is not a usable name/],
    ["a __proto__ cookie name", (m) => (m.journeys["tree-a"].request = { cookies: JSON.parse('{"__proto__":"x"}') }), /request.cookies.__proto__: is not a usable name/],
    ["a non-string header", (m) => (m.journeys["tree-a"].request = { headers: { "X-A": 1 } }), /request.headers.X-A: must be a string/],
    ["one header named twice in two cases", (m) => (m.journeys["tree-a"].request = { headers: { "X-A": "1", "x-a": "2" } }), /"x-a" is named twice/],
    ["an unknown request extra", (m) => (m.journeys["tree-a"].request = { body: {} }), /request.body: unknown field/],
    ["version 2", (m) => (m.version = 2), /version: must be 1/],
    ["a duplicate request name", (m) => (m.requests[1].name = "token"), /used twice/],
    ["a request stream that is not an access stream", (m) => (m.requests[0].stream = "am-core"), /am-access" or "idm-access/],
    ["a status of FAIL", (m) => (m.requests[0].status[0].status = "FAIL"), /SUCCESSFUL" or "FAILED/],
    ["a p95 below the median", (m) => (m.journeys["tree-a"].latencyMs = { medianMs: 100, p95Ms: 10 }), /p95Ms must not be below/],
    ["a path without a leading slash", (m) => (m.requests[0].path = "oauth2"), /must start with/],
    ["an HTTP rule with a broken regex", (m) => (m.journeys["tree-a"].http = [{ match: "(", responses: [{ share: 1, status: 200 }] }]), /regular expression/],
  ];
  it.each(cases)("refuses %s", (_name, change, message) => {
    const m = clone();
    change(m);
    expect(() => parseMix(m)).toThrow(MixError);
    expect(() => parseMix(m)).toThrow(message);
  });

  it("reports every problem at once, each with its path", () => {
    const m = clone();
    m.journeys["tree-a"].users.domain = "corp.com";
    m.requests[0].path = "x";
    try {
      parseMix(m);
      expect.unreachable();
    } catch (error) {
      expect((error as MixError).problems).toHaveLength(2);
    }
  });

  it("refuses text that is not JSON and a mix with no traffic", () => {
    expect(() => parseMix("{")).toThrow(/not JSON/);
    expect(() => parseMix({ version: 1 })).toThrow(/no traffic/);
  });
});

describe("seeded users", () => {
  const records = [
    { share: 1, record: { userName: "{username}", mail: "{email}", kind: "plain", tags: ["{userId}", 7], nested: { sn: "S-{username}" } } },
    { share: 1, record: { userName: "{username}", mail: "{email}", kind: "staff" } },
  ];
  /** Two journeys over the same people, `b` given `bRecords`. */
  const two = (bRecords: unknown, bUsers: object = {}): any => {
    const m = clone();
    const a = m.journeys["tree-a"];
    a.users = { count: 40, domain: "example.com", records };
    m.journeys["tree-b"] = { ...structuredClone(a), users: { count: 60, domain: "example.com", records: bRecords, ...bUsers } };
    return m;
  };

  // Discriminating: a draw keyed by the journey (or the run seed) gives tree-b's people other
  // records than tree-a's, which parseMix refuses as a conflict, and which the equality below catches.
  it("gives the same person the same record from two journeys", () => {
    const mix = parseMix(two(structuredClone(records)));
    const a = mix.journeys["tree-a"]!.users;
    const b = mix.journeys["tree-b"]!.users;
    for (let i = 0; i < 40; i++) expect(seededRecord(b, i)).toEqual(seededRecord(a, i));
    // Both records are drawn somewhere: the draw is per person, not one record for everyone.
    const kinds = new Set(Array.from({ length: 40 }, (_, i) => seededRecord(a, i)?.["kind"]));
    expect(kinds).toEqual(new Set(["plain", "staff"]));
  });

  it("fills placeholders in every string of the record, at any depth, and leaves other values", () => {
    const users = parseMix(two(structuredClone(records))).journeys["tree-a"]!.users;
    const i = Array.from({ length: 40 }, (_, k) => k).find((k) => seededRecord(users, k)?.["kind"] === "plain")!;
    const p = person(users, i);
    expect(seededRecord(users, i)).toEqual({ userName: p.username, mail: p.email, kind: "plain", tags: [p.userId, 7], nested: { sn: `S-${p.username}` } });
  });

  it("refuses two journeys that seed one person with different records", () => {
    const m = two([{ share: 1, record: { userName: "{username}", kind: "other" } }]);
    expect(() => parseMix(m)).toThrow(/journeys "tree-a" and "tree-b" seed managed\/<realm>_user\/00000000-0000-4000-8000-000000000001 \(person 1\) with different records/);
    // One problem per pair of journeys, not one per person.
    try {
      parseMix(m);
    } catch (error) {
      expect((error as MixError).problems).toHaveLength(1);
    }
  });

  // Discriminating: comparing records by JSON.stringify would see a reordered record as a conflict.
  it("accepts the same record written with its keys in another order", () => {
    const reordered = records.map(({ share, record }) => ({ share, record: Object.fromEntries(Object.entries(structuredClone(record)).reverse()) }));
    expect(Object.keys(reordered[0]!.record)).not.toEqual(Object.keys(records[0]!.record));
    const mix = parseMix(two(reordered));
    expect(seedPlan(Object.values(mix.journeys), "alpha").conflicts).toEqual([]);
  });

  it("the control: the reordered record with one value changed is refused", () => {
    const changed = records.map(({ share, record }) => ({ share, record: { ...Object.fromEntries(Object.entries(structuredClone(record)).reverse()), mail: "x-{email}" } }));
    expect(() => parseMix(two(changed))).toThrow(/with different records/);
  });

  it("refuses the same records over two domains: the id is shared, the email is not", () => {
    expect(() => parseMix(two(structuredClone(records), { domain: "example.net" }))).toThrow(/with different records/);
  });

  it("the control: the same people seeded into two different objects do not conflict", () => {
    const mix = parseMix(two([{ share: 1, record: { kind: "other" } }], { object: "alpha_staff" }));
    const plan = seedPlan(Object.values(mix.journeys), "alpha");
    // 40 people in alpha_user and 60 in alpha_staff.
    expect(plan.conflicts).toEqual([]);
    expect(plan.entries.filter((e) => e.object === "alpha_user")).toHaveLength(40);
    expect(plan.entries.filter((e) => e.object === "alpha_staff")).toHaveLength(60);
  });

  it("plans each person once across journeys, defaulting the object to the realm's users", () => {
    const mix = parseMix(two(structuredClone(records)));
    const plan = seedPlan(Object.values(mix.journeys), "alpha");
    expect(plan.entries).toHaveLength(60);
    expect(new Set(plan.entries.map((e) => `${e.object}/${e.person.userId}`)).size).toBe(60);
    expect(plan.entries.every((e) => e.object === "alpha_user")).toBe(true);
  });
});

describe("users.first: a journey's own range of people", () => {
  const plain = [{ share: 1, record: { kind: "plain" } }];
  const locked = [{ share: 1, record: { kind: "locked" } }];
  const two = (a: object, b: object): any => {
    const m = clone();
    const base = m.journeys["tree-a"];
    m.journeys = { "tree-a": { ...structuredClone(base), users: { domain: "example.com", ...a } }, "tree-b": { ...structuredClone(base), users: { domain: "example.com", ...b } } };
    return m;
  };

  it("person i of the range is global person first + i: username, email, id and record", () => {
    const mix = parseMix(two({ count: 40, records: plain }, { first: 40, count: 20, records: locked }));
    const b = mix.journeys["tree-b"]!.users;
    expect(person(b, 0)).toEqual({ username: "user0041", email: "user0041@example.com", userId: "00000000-0000-4000-8000-000000000029" });
    expect(seededRecord(b, 0)).toEqual({ kind: "locked" });
  });

  it("disjoint ranges with different records do not conflict", () => {
    const mix = parseMix(two({ count: 40, records: plain }, { first: 40, count: 20, records: locked }));
    const plan = seedPlan(Object.values(mix.journeys), "alpha");
    expect(plan.conflicts).toEqual([]);
    expect(plan.entries).toHaveLength(60);
    expect(plan.entries.filter((e) => e.record["kind"] === "locked").map((e) => e.person.username)).toEqual(
      Array.from({ length: 20 }, (_, i) => `user${String(41 + i).padStart(4, "0")}`),
    );
  });

  it("overlapping ranges with different records are refused, naming the first shared person", () => {
    expect(() => parseMix(two({ count: 40, records: plain }, { first: 30, count: 20, records: locked }))).toThrow(
      /journeys "tree-a" and "tree-b" seed managed\/<realm>_user\/00000000-0000-4000-8000-00000000001f \(person 31\) with different records/,
    );
  });

  // Discriminating: a record drawn by the range's own index (not the global one) gives person 10
  // of tree-a one record and the same person, tree-b's 0, another, which is a conflict.
  it("overlapping ranges with the same weighted records agree, because the draw is by global index", () => {
    const mixed = [{ share: 1, record: { kind: "plain" } }, { share: 1, record: { kind: "staff" } }];
    const mix = parseMix(two({ count: 40, records: mixed }, { first: 10, count: 50, records: structuredClone(mixed) }));
    expect(seedPlan(Object.values(mix.journeys), "alpha").conflicts).toEqual([]);
  });

  it("pads usernames to the mix's largest index, so a person has one username everywhere", () => {
    const mix = parseMix(two({ count: 40, records: plain }, { first: 9_990, count: 20, records: locked }));
    // Index 10,009 needs five digits; tree-a's people take the same width.
    expect(person(mix.journeys["tree-a"]!.users, 0).username).toBe("user00001");
    expect(person(mix.journeys["tree-b"]!.users, 19).username).toBe("user10010");
    expect(person(mix.requests[0]!.users, 0).username).toBe("user00001");
    // The control: a mix under 10,000 keeps four digits.
    expect(person(parseMix(two({ count: 40 }, { first: 100, count: 20 })).journeys["tree-a"]!.users, 0).username).toBe("user0001");
  });

  // A behaviour change since 0.4.0-emulator.4, pinned so it stays deliberate: that release padded
  // each journey to its own count, so the count-50 journey's first person was `user0001` while the
  // count-20000 journey's was `user00001`, which gave one person two usernames. The mix-wide width
  // applies without `first`.
  it("pads a small journey to a large one's width with no first (changed since 0.4.0-emulator.4)", () => {
    const mix = parseMix(two({ count: 50 }, { count: 20_000 }));
    expect(person(mix.journeys["tree-a"]!.users, 0).username).toBe("user00001");
    expect(person(mix.journeys["tree-b"]!.users, 0).username).toBe("user00001");
    expect(person(mix.journeys["tree-b"]!.users, 19_999).username).toBe("user20000");
  });

  it.each([
    ["a negative first", { first: -1, count: 5 }, /users\.first: must be a number from 0/],
    ["a fractional first", { first: 1.5, count: 5 }, /users\.first: must be a whole number/],
  ])("refuses %s", (_name, users, message) => {
    expect(() => parseMix(two({ count: 5 }, users))).toThrow(message);
  });
  it("is a journey's: a request's users cannot set it", () => {
    const m = clone();
    m.requests[0].users = { count: 5, first: 3 };
    expect(() => parseMix(m)).toThrow(/requests\[0\]\.users\.first: unknown field/);
  });
});

describe("seed volume", () => {
  const record = [{ share: 1, record: { kind: "plain" } }];
  const mixWith = (users: object[]): any => {
    const m = clone();
    const base = m.journeys["tree-a"];
    m.journeys = Object.fromEntries(users.map((u, i) => [`tree-${i}`, { ...structuredClone(base), users: { domain: "example.com", records: record, ...u } }]));
    return m;
  };
  it(`refuses a mix that seeds more than ${MAX_SEEDED} people, naming the figure`, () => {
    expect(() => parseMix(mixWith([{ count: MAX_SEEDED + 1 }]))).toThrow(`mix.journeys: seed ${MAX_SEEDED + 1} people in all; at most ${MAX_SEEDED} can be seeded`);
  });
  // Discriminating: two journeys over one object share their people, so the figure is the larger
  // count, not the sum; over two objects it is the sum.
  it("counts people once per object: shared people are not counted twice", () => {
    expect(() => parseMix(mixWith([{ count: 60_000 }, { count: 60_000 }]))).not.toThrow();
    expect(() => parseMix(mixWith([{ count: 60_000 }, { count: 60_000, object: "alpha_staff" }]))).toThrow(/seed 120000 people in all/);
  });
  // Discriminating: the largest count (60,000 and 60,000) admits the overlapping pair below, and a
  // sum (120,000) refuses the adjacent pair; only the union gets both right.
  it("counts the union of the ranges seeding one object", () => {
    expect(() => parseMix(mixWith([{ count: 60_000 }, { first: 50_000, count: 60_000 }]))).toThrow(/seed 110000 people in all/);
    expect(() => parseMix(mixWith([{ count: 60_000 }, { first: 60_000, count: 40_000 }]))).not.toThrow();
    expect(() => parseMix(mixWith([{ count: 60_000 }, { first: 20_000, count: 30_000 }, { first: 70_000, count: 30_000 }]))).not.toThrow();
  });

  it("the control: users without records seed nobody, so their count is not limited", () => {
    const m = mixWith([{ count: MAX_SEEDED * 2 }]);
    delete m.journeys["tree-0"].users.records;
    expect(() => parseMix(m)).not.toThrow();
  });
});

describe("rate curves", () => {
  it("indexes the week from Monday 00:00 UTC", () => {
    const weekly = [1, 1, 5, 1, 1, 1, 1]; // Wednesday
    const mix = parseMix({ ...clone(), requests: [], journeys: { x: { ...clone().journeys["tree-a"], rate: { perHour: 10, weekly } } } });
    const curve = mix.journeys["x"]!.rate;
    // 2026-11-18 is a Wednesday, 2026-11-17 a Tuesday.
    expect(ratePerHour(curve, parseRfc3339Ns("2026-11-18T10:00:00Z"))).toBe(50);
    expect(ratePerHour(curve, parseRfc3339Ns("2026-11-17T10:00:00Z"))).toBe(10);
  });
});

describe("break file", () => {
  const w = { from: "2026-11-18T01:00:00Z", to: "2026-11-18T02:00:00Z" };
  it("reads kikori's four kinds", () => {
    const b = parseBreaks(
      JSON.stringify([
        { ...w, kind: "endpoint", path: "/am/x", share: 0.5, slower: 3 },
        { ...w, kind: "node-fails", node: "n1", share: 0.2 },
        { ...w, kind: "template", stream: "am-core", text: "boom <*>", per_hour: 100 },
        { ...w, kind: "surge", network: "203.0.113.0/24", per_hour: 50 },
      ]),
    );
    expect(b.map((x) => x.kind)).toEqual(["endpoint", "node-fails", "template", "surge"]);
    expect(b[0]).toMatchObject({ slower: 3, index: 0 });
  });
  it("defaults slower to 1", () => {
    expect(parseBreaks(JSON.stringify([{ ...w, kind: "endpoint", path: "/", share: 1 }]))[0]).toMatchObject({ slower: 1 });
  });
  it.each([
    ["an unknown field", { ...w, kind: "node-fails", node: "n", share: 1, extra: 1 }, /unknown field/],
    ["an unknown kind", { ...w, kind: "meteor" }, /kind must be/],
    ["an empty window", { from: w.to, to: w.from, kind: "node-fails", node: "n", share: 1 }, /window is empty/],
    ["a share above 1", { ...w, kind: "endpoint", path: "/", share: 1.1 }, /share must be a number/],
    ["a network that is not IPv4 CIDR", { ...w, kind: "surge", network: "nope", per_hour: 1 }, /not IPv4 CIDR/],
    ["a negative rate", { ...w, kind: "template", stream: "am-core", text: "x", per_hour: -1 }, /per_hour/],
    ["a stream that is not a log stream", { ...w, kind: "template", stream: "nope", text: "x", per_hour: 1 }, /not a log stream/],
  ])("refuses %s", (_n, entry, message) => {
    expect(() => parseBreaks(JSON.stringify([entry]))).toThrow(BreakError);
    expect(() => parseBreaks(JSON.stringify([entry]))).toThrow(message);
  });
  it("refuses a file that is not an array", () => {
    expect(() => parseBreaks("{}")).toThrow(/array/);
  });
});

describe("endpoint break path", () => {
  const at = parseRfc3339Ns("2026-11-18T00:30:00Z");
  const brk = (path: string) =>
    parseBreaks(JSON.stringify([{ from: "2026-11-18T00:00:00Z", to: "2026-11-18T01:00:00Z", kind: "endpoint", path, share: 1, slower: 2 }]));
  const url = "https://tenant.example.com/am/json/realms/root/realms/alpha/authenticate";

  it("matches an absolute-URL prefix of http.request.path, as kikori-aic's generator does", () => {
    expect(endpointEffect(brk("https://tenant.example.com/am/json/"), "s", at, url, "k")).toEqual({ slower: 2 });
  });

  // The discriminating case: a matcher that also tried the bare path part would hit here,
  // and the same break file would then fire in the emulator but not in the generator.
  it("does not match a bare path prefix", () => {
    expect(endpointEffect(brk("/am/json/"), "s", at, url, "k")).toBeUndefined();
  });
});
