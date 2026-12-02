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
    // Discriminating: a `co` reading drops both.
    expect(await filtered(r, '!(/payload/message sw "Unable to find")')).toEqual([
      "Cache lookup: unable to find the entry",
    ]);
    expect(await filtered(r, '/payload/message co "UNABLE TO FIND"')).toHaveLength(2);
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
  });

  it.each([
    ['/payload/level gt "INFO"', "operator gt"],
    ['/payload/level ne "INFO"', "operator ne"],
    ["/payload/status eq 200", "number literal"],
    ['/thread eq "x"', "path /thread"],
    ['/payload/message eq "say \\"hi\\""', "escape"],
    ['not (/payload/level eq "INFO")', "not"],
    ['/payload/level eq "INFO" and', "_queryFilter"],
    // An unmeasured part wins over a measured 500 beside it.
    ['/payload/level gt "x" and payload/level eq "INFO"', "operator gt"],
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
