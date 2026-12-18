import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseHarvest } from "../../src/bindings/harvest.ts";
import { mockPreamble, withHarvest } from "../../src/bindings/preamble.ts";
import type { Given } from "../../src/case/types.ts";
import { expectHarnessFault } from "../../src/harness/emulation-guard.ts";
import { RhinoRunner } from "../../src/runner.ts";

const resource = "managed/alpha_user";
const rows = ["d", "b", "e", "a", "c"].map((_id) => ({ _id, _rev: "1" }));
const given = { managed: { [resource]: rows, "managed/bravo_user": rows } };
const adapter = "JavaException: org.forgerock.openam.integration.idm.scripting.ResourceExceptionScriptAdapter: ";
const helpers = `
  var resource = ${JSON.stringify(resource)};
  function query(options, fields) {
    if (options._queryFilter === undefined) options._queryFilter = "true";
    return openidm.query(resource, options, fields || ["_id"]);
  }
  function ids(page) {
    return [].concat(page.result).map(function (row) { return String(row._id); });
  }
`;

describe("AM openidm.query paging on the JVM", () => {
  let runner: RhinoRunner;
  beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
  afterAll(async () => { await runner?.close(); }, 30_000);

  const evaluate = (body: string, seed: Given = given) => runner.eval({
    preamble: mockPreamble(seed),
    source: withHarvest(`${helpers}
      nodeState.putShared("answer", JSON.stringify((function () { ${body} })()));
    `),
  });
  const answer = async (body: string, seed?: Given): Promise<unknown> => {
    const result = await evaluate(body, seed);
    expect(result.outcome, String(result.error)).toBe("ok");
    return JSON.parse(String(parseHarvest(result.value as string).sharedState.final.answer)) as unknown;
  };

  it("returns one of two records with _pageSize: 1 and preserves the envelope", async () => {
    expect(await answer(`
      var page = query({ _pageSize: 1 });
      return [ids(page), page.resultCount, page.pagedResultsCookie,
        page.totalPagedResultsPolicy, page.totalPagedResults, Object.keys(page)];
    `, { managed: { [resource]: rows.slice(0, 2) } })).toEqual([
      ["d"], 1, expect.stringMatching(/^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
      "NONE", -1, ["pagedResultsCookie", "totalPagedResultsPolicy", "totalPagedResults", "resultCount", "result"],
    ]);
  });

  it.each([
    ["sorted", ', _sortKeys: "_id"', [["a", "b"], ["c", "d"], ["e"]]],
    ["unsorted", "", [["d", "b"], ["e", "a"], ["c"]]],
  ])("walks %s pages exactly once, with page 2 starting after page 1", async (_mode, sort, expected) => {
    expect(await answer(`
      var pages = [];
      var cookie;
      for (var i = 0; i < 3; i += 1) {
        var page = query({ _pageSize: 2 ${sort}, _pagedResultsCookie: cookie });
        pages.push([ids(page), page.pagedResultsCookie === null]);
        cookie = page.pagedResultsCookie;
        if (cookie === null) break;
      }
      return pages;
    `)).toEqual(expected.map((page, index) => [page, index === expected.length - 1]));
  });

  it("returns a null cookie on an exact fit and one final row when one short", async () => {
    expect(await answer(`
      var exact = query({ _pageSize: 5, _sortKeys: "_id" });
      var short = query({ _pageSize: 4, _sortKeys: "_id" });
      var tail = query({ _pageSize: 4, _sortKeys: "_id", _pagedResultsCookie: short.pagedResultsCookie });
      return [[ids(exact), exact.pagedResultsCookie], [ids(short), typeof short.pagedResultsCookie],
        [ids(tail), tail.pagedResultsCookie]];
    `)).toEqual([[["a", "b", "c", "d", "e"], null], [["a", "b", "c", "d"], "string"], [["e"], null]]);
  });

  it("uses a zero-based offset only with a positive page size", async () => {
    expect(await answer(`
      return [
        { _pageSize: 2, _pagedResultsOffset: 1 },
        { _pagedResultsOffset: 1 },
        { _pageSize: 0, _pagedResultsOffset: 1 },
        { _pageSize: 5000 },
        { _pageSize: 2, _pagedResultsOffset: -1 },
      ].map(function (options) {
        options._sortKeys = "_id";
        var page = query(options);
        return [ids(page), page.pagedResultsCookie === null];
      });
    `)).toEqual([
      [["b", "c"], false],
      [["a", "b", "c", "d", "e"], true],
      [["a", "b", "c", "d", "e"], true],
      [["a", "b", "c", "d", "e"], true],
      [["a", "b"], false],
    ]);
  });

  it("returns an empty page and a null cookie past the end", async () => {
    expect(await answer(`
      var page = query({ _pageSize: 2, _pagedResultsOffset: 9 });
      return [ids(page), page.resultCount, page.pagedResultsCookie];
    `)).toEqual([[], 0, null]);
  });

  it("filters and sorts before paging and only projects the selected page", async () => {
    expect(await answer(`
      var page = query({ _queryFilter: 'givenName eq "keep"', _pageSize: 1, _sortKeys: "_id" }, ["parent/name"]);
      return [].concat(page.result);
    `, { managed: { [resource]: [
      { _id: "0", _rev: "1", givenName: "skip", parent: "unprojectable" },
      { _id: "b", _rev: "1", givenName: "keep", parent: { _ref: "managed/alpha_user/missing" } },
      { _id: "a", _rev: "1", givenName: "keep", parent: { _ref: "managed/alpha_user/p", name: "parent", hidden: true } },
    ] } })).toEqual([{ _id: "a", _rev: "1", parent: { _ref: "managed/alpha_user/p", name: "parent" } }]);
  });

  it.each([
    ['_pageSize: "1"', "InternalError: /_pageSize: Expecting a java.lang.Number but got java.lang.String"],
    ['_pageSize: 1, _totalPagedResultsPolicy: "EXACT"', adapter + "Unrecognized request parameter '_totalPagedResultsPolicy'"],
    ['_pageSize: 1, _pagedResultsCookie: "not-a-cookie"', adapter + "The value not-a-cookie cannot be base64-decoded because it contains an illegal character - that is not allowed in base64-encoded values"],
    ['_pageSize: 1, _pagedResultsOffset: 0, _pagedResultsCookie: query({_pageSize: 1}).pagedResultsCookie',
      adapter + "The parameters _pagedResultsOffset and _pagedResultsCookie are mutually exclusive"],
  ])("raises the measured error for %s", async (params, expected) => {
    expect(await answer(`
      try { query({ ${params} }); } catch (e) { return [e.name, e.message, String(e)]; }
      return "returned";
    `)).toEqual([expected.split(": ")[0], expected.slice(expected.indexOf(": ") + 2), expected]);
  });

  it.each([
    ["a foreign base64 cookie", 'query({ _pageSize: 1, _pagedResultsCookie: "Zm9yZWlnbg==" })'],
    ["a changed filter", 'query({ _pageSize: 1, _pagedResultsCookie: cookie, _queryFilter: "false" })'],
    ["a changed sort", 'query({ _pageSize: 1, _pagedResultsCookie: cookie, _sortKeys: "_id" })'],
    ["a changed resource", 'openidm.query("managed/bravo_user", { _queryFilter: "true", _pageSize: 1, _pagedResultsCookie: cookie })'],
    ["an offset below -1", "query({ _pageSize: 1, _pagedResultsOffset: -2 })"],
  ])("records a harness fault for %s even when the script catches it", async (_name, call) => {
    expectHarnessFault("openidm-query-paging");
    const result = await evaluate(`
      var cookie = query({ _pageSize: 1 }).pagedResultsCookie;
      try { ${call}; } catch (e) { return "caught"; }
      return "returned";
    `);
    expect(result.outcome).toBe("runtime_error");
    expect(result.emulation?.faults?.map((fault) => [fault.id, fault.message])).toEqual([
      ["openidm-query-paging", expect.stringContaining("unmeasured")],
    ]);
  });
});
