// Probe: how a next-gen openidm.query honours paging parameters. Reads only;
// emits counts, envelope fields and whether ids repeat, never record contents.
function emit(payload) {
  if (callbacks.isEmpty()) {
    callbacksBuilder.hiddenValueCallback("result", JSON.stringify(payload));
  }
  outcome = payload.ok ? "ok" : "error";
}
function attempt(f) { try { return f(); } catch (e) { return "err:" + String(e); } }
function ids(resp) { var a = []; for (var i = 0; i < resp.result.length; i++) { a.push(String(resp.result[i]._id)); } return a; }
function shape(resp) {
  return {
    n: resp.result.length,
    resultCount: resp.resultCount,
    cookieType: resp.pagedResultsCookie === null ? "null" : typeof resp.pagedResultsCookie,
    total: resp.totalPagedResults,
    policy: String(resp.totalPagedResultsPolicy),
    remaining: typeof resp.remainingPagedResults === "undefined" ? "absent" : resp.remainingPagedResults
  };
}
var out = { ok: true };
var P = "managed/alpha_user";
var all = attempt(function () { return ids(openidm.query(P, { _queryFilter: "true", _pageSize: 1000 }, ["_id"])); });
out.allCount = typeof all === "string" ? all : all.length;
out.noPageSize = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true" }, ["_id"])); });
out.page1 = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 1 }, ["_id"])); });
out.page2Sorted = attempt(function () {
  var first = openidm.query(P, { _queryFilter: "true", _pageSize: 2, _sortKeys: "_id" }, ["_id"]);
  var r = shape(first);
  r.firstIds = ids(first).length;
  if (typeof first.pagedResultsCookie === "string") {
    var second = openidm.query(P, { _queryFilter: "true", _pageSize: 2, _sortKeys: "_id", _pagedResultsCookie: first.pagedResultsCookie }, ["_id"]);
    r.second = shape(second);
    var seen = ids(first);
    r.secondOverlap = ids(second).filter(function (id) { return seen.indexOf(id) >= 0; }).length;
    r.secondAfterFirst = ids(second).length > 0 && ids(second)[0] > seen[seen.length - 1];
  }
  return r;
});
out.offset = attempt(function () {
  var a = ids(openidm.query(P, { _queryFilter: "true", _pageSize: 2, _sortKeys: "_id" }, ["_id"]));
  var b = openidm.query(P, { _queryFilter: "true", _pageSize: 2, _sortKeys: "_id", _pagedResultsOffset: 1 }, ["_id"]);
  var r = shape(b);
  r.firstIsSecondOfPlain = ids(b)[0] === a[1];
  return r;
});
out.offsetNoPageSize = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pagedResultsOffset: 1 }, ["_id"])); });
out.exact = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 1, _totalPagedResultsPolicy: "EXACT" }, ["_id"])); });
out.pageSizeString = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: "1" }, ["_id"])); });
out.pageSizeZero = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 0 }, ["_id"])); });
out.pageSizeHuge = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 5000 }, ["_id"])); });
out.badCookie = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 1, _pagedResultsCookie: "not-a-cookie" }, ["_id"])); });
out.lastPage = attempt(function () {
  var n = all.length;
  var exactFit = openidm.query(P, { _queryFilter: "true", _pageSize: n, _sortKeys: "_id" }, ["_id"]);
  var r = { exactFit: shape(exactFit) };
  var short = openidm.query(P, { _queryFilter: "true", _pageSize: n - 1, _sortKeys: "_id" }, ["_id"]);
  var tail = openidm.query(P, { _queryFilter: "true", _pageSize: n - 1, _sortKeys: "_id", _pagedResultsCookie: short.pagedResultsCookie }, ["_id"]);
  r.tail = shape(tail);
  if (typeof exactFit.pagedResultsCookie === "string") {
    r.afterExactFit = shape(openidm.query(P, { _queryFilter: "true", _pageSize: n, _sortKeys: "_id", _pagedResultsCookie: exactFit.pagedResultsCookie }, ["_id"]));
  }
  r.offsetPastEnd = shape(openidm.query(P, { _queryFilter: "true", _pageSize: 2, _pagedResultsOffset: n + 5 }, ["_id"]));
  r.unsortedCookie = shape(openidm.query(P, { _queryFilter: "true", _pageSize: 2, _pagedResultsCookie: openidm.query(P, { _queryFilter: "true", _pageSize: 2 }, ["_id"]).pagedResultsCookie }, ["_id"]));
  r.negativeOffset = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 2, _pagedResultsOffset: -1 }, ["_id"])); });
  r.cookieAndOffset = attempt(function () { return shape(openidm.query(P, { _queryFilter: "true", _pageSize: 2, _pagedResultsOffset: 1, _pagedResultsCookie: short.pagedResultsCookie }, ["_id"])); });
  return r;
});
emit(out);
