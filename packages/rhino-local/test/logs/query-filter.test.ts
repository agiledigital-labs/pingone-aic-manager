/**
 * `_queryFilter` on the emulated logs server, as docs/api/08-logs.md "Filtering logs on the server"
 * (verified 2026-12-02) records the tenant: slash-prefixed payload paths, case-insensitive, applied
 * before paging. Every case goes through the HTTP server.
 */
import { afterEach, describe, expect, it } from "vitest";
import { type Clock } from "../../src/logs/clock.ts";
import type { LogRecord, LogSource } from "../../src/logs/record.ts";
import { startLogsServer, type LogsServer } from "../../src/logs/server.ts";
import { LogStore } from "../../src/logs/store.ts";
import { formatRfc3339Ns, parseRfc3339Ns } from "../../src/logs/time.ts";

const KEY = { id: "key-id", secret: "key-secret" };
const T0 = parseRfc3339Ns("2026-11-18T00:00:00Z");
const SECOND = 1_000_000_000n;

type Body = {
  result: LogRecord[];
  resultCount: number;
  pagedResultsCookie: string | null;
  message?: string;
};

type Payload = Record<string, unknown> | string;
type Rig = { server: LogsServer; store: LogStore; emit(source: LogSource, payload: Payload): void };
const running: LogsServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
});

async function rig(): Promise<Rig> {
  const fake: Clock = { nowNs: () => T0 + 10_000n * SECOND };
  const store = new LogStore({ clock: fake });
  const server = await startLogsServer({ store, clock: fake, keys: KEY, requestsPerMinute: false });
  running.push(server);
  let at = T0;
  return {
    server,
    store,
    emit(source, payload) {
      at += SECOND;
      store.emit({
        source,
        timestamp: formatRfc3339Ns(at),
        type: typeof payload === "string" ? "text/plain" : "application/json",
        payload,
      });
    },
  };
}

type Params = Record<string, string>;
async function get(r: Rig, params: Params) {
  const url = new URL("/monitoring/logs", r.server.url);
  const all: Params = {
    source: "am-core",
    beginTime: formatRfc3339Ns(T0),
    endTime: formatRfc3339Ns(T0 + 3600n * SECOND),
    ...params,
  };
  for (const [k, v] of Object.entries(all)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { "x-api-key": KEY.id, "x-api-secret": KEY.secret } });
  return { status: res.status, body: (await res.json()) as Body };
}

/** The `message` of each record returned, in order. */
const messages = (body: Body): unknown[] =>
  body.result.map((r) => (typeof r.payload === "string" ? r.payload : r.payload["message"]));

async function filtered(r: Rig, filter: string, extra: Params = {}) {
  const res = await get(r, { _queryFilter: filter, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return messages(res.body);
}

describe("matching", () => {
  it("matches without letter case, on eq and sw alike", async () => {
    const r = await rig();
    r.emit("am-core", { level: "warn", message: "kept" });
    r.emit("am-core", { level: "INFO", message: "UNABLE to find the entry" });
    r.emit("am-core", { level: "INFO", message: "kept too" });
    // Discriminating: a case-sensitive match keeps the first two.
    expect(await filtered(r, '!(/payload/level eq "WARN")')).toEqual(["UNABLE to find the entry", "kept too"]);
    expect(await filtered(r, '!(/payload/message sw "unable to find")')).toEqual(["kept", "kept too"]);
  });

  it("sw is a prefix: a message holding the text mid-string is kept", async () => {
    const r = await rig();
    r.emit("am-core", { message: "Unable to find the entry" });
    r.emit("am-core", { message: "Cache lookup: unable to find the entry" });
    r.emit("am-core", { message: "Entry found" });
    // Discriminating: a `co` reading drops both.
    expect(await filtered(r, '!(/payload/message sw "Unable to find")')).toEqual([
      "Cache lookup: unable to find the entry",
      "Entry found",
    ]);
    expect(await filtered(r, '/payload/message co "UNABLE TO FIND"')).toEqual([
      "Unable to find the entry",
      "Cache lookup: unable to find the entry",
    ]);
  });

  it("reads nested paths, pr, true and false", async () => {
    const r = await rig();
    r.emit("am-core", { message: "get", http: { request: { method: "GET" } } });
    r.emit("am-core", { message: "post", http: { request: { method: "POST" } } });
    r.emit("am-core", { message: "none" });
    expect(await filtered(r, '!(/payload/http/request/method eq "get")')).toEqual(["post", "none"]);
    expect(await filtered(r, "/payload/http pr")).toEqual(["get", "post"]);
    expect(await filtered(r, "true")).toHaveLength(3);
    expect(await filtered(r, "false")).toEqual([]);
  });

  it("a plain-text payload matches no payload-field filter", async () => {
    const r = await rig();
    r.emit("idm-core", "level WARN text line");
    r.emit("idm-core", { level: "WARN", message: "structured" });
    expect(await filtered(r, '/payload/level eq "WARN"', { source: "idm-core" })).toEqual(["structured"]);
    // Measured: false, not the null-like unknown, so negation keeps the line.
    expect(await filtered(r, '!(/payload/level eq "WARN")', { source: "idm-core" })).toEqual([
      "level WARN text line",
    ]);
  });
});

describe("and, or and not, as kikori-aic builds them", () => {
  // One rule is `!(a and b and …)`; rules are joined by ` and `; a `contains` rule is
  // `!((message co p or logger co p or eventName co p))` (kikori-aic src/noise.rs `server_clause`).
  it("drops a record only when every selector of one rule matches", async () => {
    const r = await rig();
    r.emit("am-core", { level: "WARN", logger: "org.example.Repo", message: "dropped" });
    r.emit("am-core", { level: "WARN", logger: "org.example.Other", message: "other logger" });
    r.emit("am-core", { level: "INFO", logger: "org.example.Repo", message: "other level" });
    // Discriminating: reading it as `!(a) and b`, or as two negations, drops a different set.
    expect(await filtered(r, '!(/payload/level eq "WARN" and /payload/logger eq "org.example.Repo")')).toEqual([
      "other logger",
      "other level",
    ]);
  });

  it("drops a phrase found in any of message, logger or event name", async () => {
    const r = await rig();
    r.emit("am-core", { eventName: "STARTUP-BANNER", message: "in the event name" });
    r.emit("am-core", { logger: "org.example.Startup-Banner.Hook", message: "in the logger" });
    r.emit("am-core", { message: "a startup-banner line" });
    r.emit("am-core", { logger: "org.example.startup.Banner", message: "kept" });
    const phrase = "startup-banner";
    const filter = `!(/payload/level eq "DEBUG") and !((/payload/message co "${phrase}" or /payload/logger co "${phrase}" or /payload/eventName co "${phrase}"))`;
    // Discriminating: checking the message alone keeps the first two.
    expect(await filtered(r, filter)).toEqual(["kept"]);
  });

  // A string generated the way kikori-aic's `Noise::query_filter` builds one for a request of
  // `am-core` alone, from the rules
  //   {"source": "am-core", "level": "DEBUG"},
  //   {"source": "am-core", "level": "WARN", "logger": "org.example.cache.EntryRepo",
  //    "message": "Unable to find entry"},
  //   {"source": "am-core", "contains": "org.example.boot.VersionListener"},
  //   {"source": "am-core", "method": "GET"}
  // in file order, each rule's selectors in `server_clause` order (level, logger, message, method,
  // contains).
  const GENERATED =
    '!(/payload/level eq "DEBUG") and ' +
    '!(/payload/level eq "WARN" and /payload/logger eq "org.example.cache.EntryRepo" and /payload/message sw "Unable to find entry") and ' +
    '!((/payload/message co "org.example.boot.VersionListener" or /payload/logger co "org.example.boot.VersionListener" or /payload/eventName co "org.example.boot.VersionListener")) and ' +
    '!(/payload/http/request/method eq "GET")';

  it("evaluates a filter generated as kikori-aic generates one", async () => {
    const r = await rig();
    r.emit("am-core", { level: "DEBUG", message: "debug line" });
    r.emit("am-core", { level: "warn", logger: "org.example.cache.entryrepo", message: "unable to find entry 42" });
    r.emit("am-core", { level: "WARN", logger: "org.example.cache.EntryRepo", message: "Entry 42: unable to find entry" });
    r.emit("am-core", { level: "INFO", logger: "org.example.boot.VersionListener", message: "server version" });
    r.emit("am-core", { level: "INFO", message: "read", http: { request: { method: "GET" } } });
    r.emit("am-core", { level: "INFO", message: "write", http: { request: { method: "PUT" } } });
    r.emit("am-core", { level: "ERROR", message: "a real error" });
    expect(await filtered(r, GENERATED)).toEqual(["Entry 42: unable to find entry", "write", "a real error"]);
  });
});

describe("filtering happens before paging", () => {
  it("a page of N is N matching records, and the cookie continues the filtered query", async () => {
    const r = await rig();
    for (let i = 0; i < 5; i++) {
      r.emit("am-core", { level: "DEBUG", message: `noise ${i}` });
      r.emit("am-core", { level: "INFO", message: `kept ${i}` });
    }
    const query = { _queryFilter: '!(/payload/level eq "debug")', _pageSize: "2" };
    const seen: unknown[] = [];
    let cookie: string | null = null;
    let pages = 0;
    do {
      const res = await get(r, cookie === null ? query : { ...query, _pagedResultsCookie: cookie });
      expect(res.status).toBe(200);
      pages++;
      // Discriminating: paging first and filtering after gives pages of one.
      expect(res.body.resultCount).toBe(pages < 3 ? 2 : 1);
      seen.push(...messages(res.body));
      cookie = res.body.pagedResultsCookie;
    } while (cookie !== null);
    expect(seen).toEqual(["kept 0", "kept 1", "kept 2", "kept 3", "kept 4"]);
  });

  it("several sources page together under one filter", async () => {
    const r = await rig();
    r.emit("am-access", { level: "INFO", message: "access kept" });
    r.emit("am-core", { level: "DEBUG", message: "core noise" });
    r.emit("am-core", { level: "INFO", message: "core kept" });
    r.emit("am-access", { level: "DEBUG", message: "access noise" });
    const query = { source: "am-access,am-core", _queryFilter: '!(/payload/level eq "DEBUG")', _pageSize: "1" };
    const first = await get(r, query);
    expect(messages(first.body)).toEqual(["access kept"]);
    const next = await get(r, { ...query, _pagedResultsCookie: String(first.body.pagedResultsCookie) });
    expect(messages(next.body)).toEqual(["core kept"]);
    expect(next.body.pagedResultsCookie).toBeNull();
    // The cookie belongs to its filter.
    const other = await get(r, {
      ...query,
      _queryFilter: '!(/payload/level eq "INFO")',
      _pagedResultsCookie: String(first.body.pagedResultsCookie),
    });
    expect(other.status).toBe(400);
  });
});

describe("what the tenant refuses, and what nobody measured", () => {
  async function seeded() {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "a" });
    return r;
  }

  it.each([
    ['payload/level eq "INFO"'],
    ['payload/transactionId eq "keep"'],
    ['!(payload/logger eq "x")'],
    ['/source eq "am-core"'],
    ['/timestamp pr'],
    ['/type eq "application/json"'],
  ])("answers %s with the measured 500", async (filter) => {
    const res = await get(await seeded(), { _queryFilter: filter });
    expect(res.status).toBe(500);
    // Discriminating: an unexpected throw in the server is a 500 too, with its own message.
    expect(res.body.message).toBe("Internal server error");
  });

  it.each([
    ['/payload/level gt "INFO"', "operator gt"],
    ['/payload/level ne "INFO"', "operator ne"],
    ["/payload/status eq 200", "number literal"],
    ['/thread eq "x"', "path /thread"],
    ['/payload/message eq "say \\"hi\\""', "escape sequence in a string literal"],
    ['/payload/message eq "C:\\\\temp"', "escape sequence in a string literal"],
    // A backslash outside a literal is not an escape: the parser's own reason is named.
    ['/payload/message eq "unterminated\\', "an unterminated string"],
    ['not (/payload/level eq "INFO")', "a ( where an operator belongs"],
    ['/payload/level eq "INFO" and', "the filter ends where an expression belongs"],
    // A payload path without the slash is the measured 500 only when it is well formed.
    ['payload/ eq "x"', "the path payload/"],
    ['payload//level eq "x"', "the path payload//level"],
    ['payload/level/ eq "x"', "the path payload/level/"],
    ['payload/a~0b eq "x"', "an escaped pointer payload/a~0b"],
    // An unmeasured part wins over a measured 500 beside it, on either side.
    ['/payload/level gt "x" and payload/level eq "INFO"', "operator gt"],
    ['payload/level eq "INFO" and /payload/level gt "x"', "operator gt"],
  ])("refuses %s with a 501 naming it", async (filter, named) => {
    const res = await get(await seeded(), { _queryFilter: filter });
    expect(res.status).toBe(501);
    expect(res.body.message).toContain(filter);
    expect(res.body.message).toContain(named);
  });

  it("refuses a page whose answer turns on something unmeasured, and only then", async () => {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "ÉCHEC de connexion", tags: ["a"] });
    // An array field, and a non-ASCII case fold, are unrecorded.
    for (const filter of ['/payload/tags eq "a"', '/payload/message sw "échec"']) {
      const res = await get(r, { _queryFilter: filter });
      expect(res.status, filter).toBe(501);
      expect(res.body.message).toContain("Not modelled");
    }
    // Discriminating: the same unknown leaf behind a decided `and` leaves nothing undecided.
    expect(await filtered(r, '/payload/level eq "DEBUG" and /payload/tags eq "a"')).toEqual([]);
    expect(await filtered(r, '/payload/message sw "ÉCHEC"')).toEqual(["ÉCHEC de connexion"]);
  });
});

describe("and, or and ! over an undecided leaf (Kleene)", () => {
  // One record: `/payload/tags eq "a"` is undecided on it (an array), `level` is INFO.
  async function seeded() {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "tagged", tags: ["a"] });
    return r;
  }
  it.each([
    // Discriminating: an `and` that answers undecided whenever its left is undecided, without
    // reading a false right, gives 501.
    ['/payload/tags eq "a" and /payload/level eq "DEBUG"', []],
    ['/payload/level eq "DEBUG" and /payload/tags eq "a"', []],
    // Discriminating: an `and` reading true and false as anything but false drops this under `!`.
    ['!(/payload/tags eq "a" and /payload/level eq "DEBUG")', ["tagged"]],
    // Discriminating: an `or` that answers its undecided left without reading a true right gives 501.
    ['/payload/tags eq "a" or /payload/level eq "INFO"', ["tagged"]],
    ['/payload/level eq "INFO" or /payload/tags eq "a"', ["tagged"]],
  ])("decides %s", async (filter, expected) => {
    expect(await filtered(await seeded(), filter)).toEqual(expected);
  });
  it.each([
    // Discriminating: an `or` reading undecided as false keeps nothing, with a 200.
    ['/payload/tags eq "a" or /payload/level eq "DEBUG"'],
    ['/payload/level eq "DEBUG" or /payload/tags eq "a"'],
    ['/payload/tags eq "a" and /payload/level eq "INFO"'],
    // Discriminating: `!` coercing the undecided verdict (`!{…}` is false) keeps nothing, with a 200.
    ['!(/payload/tags eq "a")'],
  ])("leaves %s undecided: 501", async (filter) => {
    const res = await get(await seeded(), { _queryFilter: filter });
    expect(res.status).toBe(501);
    expect(res.body.message).toContain("/payload/tags eq on an array");
  });
});

describe("a leaf nobody measured is undecided", () => {
  // Each wrong reading named beside its case answers 200; only the undecided one answers 501.
  it.each<[string, Payload, string]>([
    // Read as a missing field: 200 [].
    ['/payload/items/kind eq "x"', { items: [{ kind: "x" }] }, "reaches through an array"],
    // Read as present: 200 with the record.
    ["/payload/detail pr", { detail: "" }, "pr on an empty value"],
    ["/payload/detail pr", { detail: {} }, "pr on an empty value"],
    // Read as the text "200": 200 with the record; read as no match: 200 [].
    ['/payload/status eq "200"', { status: 200 }, "eq on a number"],
    // `co ""` matching everything, or nothing, are both unrecorded.
    ['/payload/message co ""', { message: "anything" }, "co with an empty literal"],
    ['/payload/message eq ""', { message: "" }, "eq with an empty literal"],
    ['/payload/message sw ""', { message: "anything" }, "sw with an empty literal"],
    // Refused before reading records, so a record without the field cannot answer it.
    ['/payload/absent eq ""', { message: "anything" }, "eq with an empty literal"],
  ])("%s on %j: 501", async (filter, payload, reason) => {
    const r = await rig();
    r.emit("am-core", payload);
    const res = await get(r, { _queryFilter: filter });
    expect(res.status, JSON.stringify(res.body)).toBe(501);
    expect(res.body.message).toContain(reason);
  });

  it("an escaped pointer is refused, not read as its escaped text", async () => {
    const r = await rig();
    // Discriminating: splitting on `/` without decoding `~1` reads the key `a~1b` and keeps this.
    r.emit("am-core", { "a~1b": "x", message: "literal key" });
    r.emit("am-core", { "a/b": "x", message: "decoded key" });
    const res = await get(r, { _queryFilter: '/payload/a~1b eq "x"' });
    expect(res.status).toBe(501);
    expect(res.body.message).toContain("an escaped pointer /payload/a~1b");
  });

  it("an empty field against a non-empty literal is false under any reading", async () => {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "" });
    r.emit("am-core", { level: "INFO", message: "Unable to find the entry" });
    expect(await filtered(r, '!(/payload/message sw "Unable")')).toEqual([""]);
  });

  it("a backslash in a path is a key like any other, not an escape", async () => {
    const r = await rig();
    r.emit("am-core", { "a\\b": "x", message: "kept" });
    r.emit("am-core", { message: "other" });
    expect(await filtered(r, '/payload/a\\b eq "x"')).toEqual(["kept"]);
  });

  it.each([
    ["straße", "strasse"],
    ["STRASSE", "straße"],
    ["İ", "i"],
    ["ς", "σ"],
    ["µ", "μ"],
  ])("a case fold beyond ASCII, %s against %s: 501", async (stored, literal) => {
    const r = await rig();
    r.emit("am-core", { message: stored });
    // Discriminating: comparing toLowerCase() alone against the ASCII fold sees no difference,
    // and answers 200 [].
    const res = await get(r, { _queryFilter: `/payload/message eq "${literal}"` });
    expect(res.status, JSON.stringify(res.body)).toBe(501);
    expect(res.body.message).toContain("a case fold beyond ASCII");
  });
});

describe("a JSON null, as doc 08 measured it", () => {
  // One record whose revision is null, and one control without the field (which every leaf
  // reads as false, so `!( … )` keeps it).
  async function seeded() {
    const r = await rig();
    r.emit("am-core", { message: "null revision", revision: null });
    r.emit("am-core", { message: "no revision" });
    return r;
  }
  it.each<[string, string[]]>([
    // pr: present. Discriminating: reading null as missing keeps only the control under `!`.
    ["/payload/revision pr", ["null revision"]],
    ["!(/payload/revision pr)", ["no revision"]],
    // eq and co: unknown, which drops the record under `!` too. Discriminating: reading null as
    // false (as sw is) keeps it under `!`.
    ['/payload/revision eq "x"', []],
    ['!(/payload/revision eq "x")', ["no revision"]],
    ['!(/payload/revision co "x")', ["no revision"]],
    // Kleene: unknown or true is true; unknown and true is unknown.
    ['/payload/revision eq "x" or true', ["null revision", "no revision"]],
    ['/payload/revision co "x" or /payload/message eq "null revision"', ["null revision"]],
    ['!(/payload/revision eq "x" and true)', ["no revision"]],
    ['!(/payload/revision eq "x" and false)', ["null revision", "no revision"]],
    // unknown or false is unknown. Discriminating: reading it as false keeps the record under `!`.
    ['!(/payload/revision eq "x" or false)', ["no revision"]],
    // sw: plain false. Discriminating: reading it as eq and co read drops the record under `!`.
    ['/payload/revision sw "x"', []],
    ['!(/payload/revision sw "x")', ["null revision", "no revision"]],
  ])("%s", async (filter, expected) => {
    expect(await filtered(await seeded(), filter)).toEqual(expected);
  });

  it("an unmeasured leaf beside the measured unknown still turns the answer", async () => {
    const r = await rig();
    r.emit("am-core", { message: "both", revision: null, tags: ["a"] });
    // unknown or (true, false or unknown): the answer is keep or drop, so 501.
    const res = await get(r, { _queryFilter: '/payload/revision eq "x" or /payload/tags eq "a"' });
    expect(res.status).toBe(501);
    expect(res.body.message).toContain("/payload/tags eq on an array");
    // Discriminating: unknown and anything is never true, so the record is dropped either way.
    expect(await filtered(r, '/payload/revision eq "x" and /payload/tags eq "a"')).toEqual([]);
    // Discriminating against a flat four-valued logic (N and U = N, N or U = U): negation flips
    // which of these turns on the unmeasured leaf.
    const negatedAnd = await get(r, { _queryFilter: '!(/payload/revision eq "x" and /payload/tags eq "a")' });
    expect(negatedAnd.status).toBe(501);
    expect(await filtered(r, '!(/payload/revision eq "x" or /payload/tags eq "a")')).toEqual([]);
  });
});

describe("an undecided record fails only the page whose answer turns on it", () => {
  const FILTER = '/payload/level eq "INFO" or /payload/tags eq "a"';

  it("is evaluated only once it is the next record across every source", async () => {
    const r = await rig();
    r.emit("am-access", { level: "INFO", message: "a1" });
    r.emit("am-access", { level: "INFO", message: "a2" });
    r.emit("am-core", { level: "DEBUG", message: "undecided", tags: ["a"] });
    const query = { source: "am-access,am-core", _queryFilter: FILTER, _pageSize: "1" };
    // Discriminating: filtering each source's head before comparing across sources reaches the
    // am-core record on page 1, and answers 501.
    const first = await get(r, query);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(messages(first.body)).toEqual(["a1"]);
    // Page 2 holds a2; whether a page follows it turns on the undecided record, and nothing
    // after it passes.
    const second = await get(r, { ...query, _pagedResultsCookie: String(first.body.pagedResultsCookie) });
    expect(second.status).toBe(501);
    expect(second.body.message).toContain("/payload/tags eq on an array");
  });

  it("a page whose lookahead passes an undecided record to a match is answered", async () => {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "first" });
    r.emit("am-core", { level: "DEBUG", message: "undecided", tags: ["a"] });
    r.emit("am-core", { level: "INFO", message: "third" });
    const query = { _queryFilter: FILTER, _pageSize: "1" };
    // Discriminating: failing on the first undecided record in the lookahead answers 501 here,
    // although `third` proves more records follow whatever `undecided` is.
    const first = await get(r, query);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(messages(first.body)).toEqual(["first"]);
    expect(first.body.pagedResultsCookie).not.toBeNull();
    // Page 2 would hold `undecided` or not: that page turns on it.
    const second = await get(r, { ...query, _pagedResultsCookie: String(first.body.pagedResultsCookie) });
    expect(second.status).toBe(501);
    expect(second.body.message).toContain("/payload/tags eq on an array");
  });

  it("a page whose cookie turns on an undecided record, with no match after it, is 501", async () => {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "first" });
    r.emit("am-core", { level: "DEBUG", message: "undecided", tags: ["a"] });
    r.emit("am-core", { level: "DEBUG", message: "no match" });
    // Discriminating: reading the undecided lookahead as "no more" answers 200 with a null cookie,
    // and as "more" answers 200 with a cookie. Either is a guess.
    const res = await get(r, { _queryFilter: FILTER, _pageSize: "1" });
    expect(res.status).toBe(501);
    expect(res.body.message).toContain("/payload/tags eq on an array");
  });
});

describe("the paging cookie", () => {
  it("a cookie whose query is null is a 400, not a crash", async () => {
    const r = await rig();
    r.emit("am-core", { level: "INFO", message: "a" });
    const cookie = Buffer.from(JSON.stringify({ v: 3, q: null })).toString("base64url");
    const res = await get(r, { _queryFilter: "true", _pagedResultsCookie: cookie });
    expect(res.status).toBe(400);
  });
});

describe("the transaction id", () => {
  it("/payload/transactionId eq selects that id exactly", async () => {
    const r = await rig();
    r.emit("am-access", { transactionId: "keep", message: "keep" });
    r.emit("am-access", { transactionId: "keep/0", message: "child" });
    r.emit("am-access", { transactionId: "drop", message: "drop" });
    // Discriminating: the transactionId parameter, a prefix match, also returns the child.
    expect(await filtered(r, '/payload/transactionId eq "keep"', { source: "am-access" })).toEqual(["keep"]);
  });
});
