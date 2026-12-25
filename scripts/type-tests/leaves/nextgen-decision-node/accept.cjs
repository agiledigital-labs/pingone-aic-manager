logger.info("plain");
logger.debug("one {} bound", nodeState.get("username"));
logger.warn("two {} and {}", 1, true);
logger.trace("escaped \\{} literal");
logger.error("double \\\\{} bound", "x");
var msg = "built at " + scriptName;
logger.error(msg, 1, 2);
logger.info(`user ${realm} said {}`, "hi");

// --- managed-record projection ---------------------------------------------
// Every line drives a branch that an EMPTY `ManagedObjects` would leave
// uninstantiated. Behaviour verified live in docs/api/10-managed-objects.md.
//
// Guarded reads are not enough on their own: `if (rec.manager) { … }` compiles
// under a correct projection AND under a broken one. Each block below either
// pins a shape by assignment or has a matching UNGUARDED case in reject.cjs.

// StoredRecord: a read always carries `_id` and `_rev`, and they are strings —
// not the optional ones the interface declares for an onCreate draft.
var whole = openidm.read("managed/__aic_fixture_user/alice");
if (whole) {
  /** @type {string} */
  var wholeId = whole._id;
  /** @type {string} */
  var wholeRev = whole._rev;
  logger.info("read {} rev {}", wholeId, wholeRev);
}

// ManagedRecordOf: a record path resolves to ITS OWN object, not to whichever
// interface the map happens to hold.
var device = openidm.read("managed/__aic_fixture_device/d-1");
if (device) {
  logger.info("device {} model {}", device.deviceId, device.model);
}

// SelectedMembers: a schema-optional property projects as a REQUIRED key whose
// value MAY be null. The annotation pins requiredness; the reject file pins the
// nullability, because `string` is assignable to `string | null` and this line
// alone would survive losing the `| null`.
var projected = openidm.read("managed/__aic_fixture_user/alice", undefined, [
  "userName",
  "telephoneNumber",
]);
if (projected) {
  /** @type {string | null} */
  var phone = projected.telephoneNumber;
  /** @type {string} */
  var required = projected.userName;
  logger.info("{} {}", required, phone === null ? "none" : phone);
}

// ExpansionOf, multi-valued: an array, never null, so `.length` needs no guard.
var roles = openidm.read("managed/__aic_fixture_user/alice", undefined, [
  "authzRoles/name",
]);
if (roles) {
  logger.info("role count {}", roles.authzRoles.length);
}

// MetaMemberOf: both spellings add the expansion.
var metaPath = openidm.read("managed/__aic_fixture_user/alice", undefined, [
  "_meta/lastChanged",
]);
if (metaPath && metaPath._meta) {
  logger.info("meta {}", metaPath._meta["lastChanged"]);
}
var metaBare = openidm.read("managed/__aic_fixture_user/alice", undefined, [
  "_meta",
]);
if (metaBare && metaBare._meta) {
  logger.info("meta bare {}", metaBare._meta._ref);
}

// `*` keeps the whole record.
var star = openidm.read("managed/__aic_fixture_user/alice", undefined, ["*"]);
if (star) {
  logger.info("star {}", star.sn);
}

// query projects every row the same way a read does.
var rows = openidm.query(
  "managed/__aic_fixture_user",
  { _queryFilter: 'userName eq "alice"' },
  ["userName"]
);
// `noUncheckedIndexedAccess` is on, so the element needs binding and a guard.
var row = rows.result[0];
if (row) {
  /** @type {string} */
  var rowId = row._id;
  logger.info("row {} {}", rowId, row.userName);
}

// query does not merely NARROW — it runs the same `Projected` as `read`. A
// relationship path must expand on a row, and an optional scalar must come back
// required-and-nullable. Without these, `QueryResult<StoredRecord<
// SelectedMembers<…>>>` would pass every other query case here: it narrows away
// an unselected field and carries `_id`, and carries none of the rest.
var qexpanded = openidm.query(
  "managed/__aic_fixture_user",
  { _queryFilter: "true" },
  ["telephoneNumber", "manager/displayName", "authzRoles/name"]
);
var qexpandedRow = qexpanded.result[0];
if (qexpandedRow) {
  logger.info(
    "phone {}",
    qexpandedRow.telephoneNumber === null
      ? "none"
      : qexpandedRow.telephoneNumber
  );
  // Multi-valued expansion on a query row: an array, never null.
  logger.info("roles {}", qexpandedRow.authzRoles.length);
  if (qexpandedRow.manager) {
    logger.info("manager {}", qexpandedRow.manager._ref);
  }
}

// An unknown path keeps the loose fallback: free-form fields, `any` result.
var other = openidm.read("internal/role/openidm-admin", undefined, ["name"]);
logger.info("other {}", other);

// ContentArg: a write takes a PARTIAL of the object, on both the collection
// path (create) and the record path (update/patch).
openidm.create("managed/__aic_fixture_user", null, {
  userName: "bob",
  sn: "b",
});
openidm.update("managed/__aic_fixture_user/alice", null, { sn: "smith" });
openidm.patch("managed/__aic_fixture_user/alice", null, [
  { operation: "replace", field: "sn", value: "smith" },
]);
openidm.create("managed/__aic_fixture_device", null, { deviceId: "d-2" });

// RecordResult: every write hands back the stored record, so `_id` and `_rev`
// are strings here too — a `null` id on create returns the generated one.
var made = openidm.create("managed/__aic_fixture_user", null, { userName: "carol" });
/** @type {string} */
var madeId = made._id;
/** @type {string} */
var madeRev = openidm.update("managed/__aic_fixture_user/" + madeId, null, { sn: "c" })._rev;
/** @type {string} */
var patchedRev = openidm.patch("managed/__aic_fixture_user/" + madeId, madeRev, [
  { operation: "replace", field: "sn", value: "d" },
])._rev;
/** @type {string} */
var deletedId = openidm.delete("managed/__aic_fixture_user/" + madeId, patchedRev)._id;
logger.info("deleted {}", deletedId);

// --- Lookup<T>: a Java collection takes a JS string literal ------------------
// The other small conditional in the ambient declarations. Every family reaches
// a Java collection with a plain literal — `scopes.contains("openid")` — and
// typing the parameter as the collection's own element type rejected all of
// them. The widening has to stay conditional: `any` would take anything.
//
// It goes through the ESV list read, whose declared return is
// `JavaArray<JavaString>` (a real java.util.ArrayList). It used to go through
// `requestParameters.get(...)`, but a request value list has no `includes`
// on AIC (measured 2026-11-08), so that row pinned a runtime defect.
var esvList = systemEnv.getProperty("esv.allowed.realms", "[]", "array");
if (esvList.contains("alpha")) {
  logger.info("realm allowed");
}

// --- Java lists: the measured surface ---------------------------------------
// A request value list, a query `result` and a has-many read answer `length`,
// `[i]`, `size()` and `get(i)`, and `[].concat(list)` copies one into a JS
// array (docs/api/12, 2026-11-08; a request list's concat 2026-11-10).
var realmParam = requestParameters.get("realm");
if (realmParam && realmParam.size() > 0) {
  logger.info("realm {} of {}", realmParam.get(0), realmParam.length);
  /** @type {string[]} */
  var realms = [].concat(realmParam);
  var realmsAndMore = ["first"].concat(realmParam, ["x"], realmParam);
  logger.info("{} {}", realms.join(","), realmsAndMore.length);
}
var allRows = openidm.query("managed/__aic_fixture_user", { _queryFilter: "true" }, ["userName"]);
/** @type {string[]} */
var allIds = [].concat(allRows.result).map(function (r) { return r._id; });
logger.info("ids {} {}", allIds.length, allRows.result.size());
// Several lists, among arrays and values, as the emulator accepts.
var twice = [allRows.result.get(0)].concat(allRows.result, allRows.result);
var mixed = [0].concat(allRows.result, [9], allRows.result);
logger.info("{} {}", twice.length, mixed.length);
// `*` beside a named relationship: the relationship is the Java list, the
// rest of the record is as stored; `*` alone leaves the stored array.
var starRoles = openidm.read("managed/__aic_fixture_user/alice", null, ["*", "authzRoles"]);
if (starRoles && starRoles.authzRoles) {
  logger.info("roles {}", starRoles.authzRoles.size());
}
var starOnly = openidm.read("managed/__aic_fixture_user/alice", null, ["*"]);
if (starOnly && starOnly.authzRoles) {
  logger.info("roles {}", starOnly.authzRoles.map(function (r) { return r._ref; }).join(","));
}
var withRoles = openidm.read("managed/__aic_fixture_user/alice", null, ["authzRoles"]);
if (withRoles && withRoles.authzRoles) {
  logger.info("roles {}", withRoles.authzRoles.size());
}
var starChildRoles = openidm.read("managed/__aic_fixture_user/alice", null, ["*", "authzRoles/name"]);
if (starChildRoles && starChildRoles.authzRoles) {
  logger.info("roles {}", starChildRoles.authzRoles.size());
}

// --- decision-node contract (next-gen) -------------------------------------
// The rows above pin logger arity, Lookup<T>, and the managed-record
// projection. None of them touch a decision-node binding. These do. Each call
// is correct at runtime on the next-gen engine; a non-chaining edit, a missing
// global, or a type that dropped `| undefined` breaks one of them.

// Action methods chain: `withStage` returning void compiles the first call and
// rejects the second, so a one-shot `.goTo(...)` would not catch it.
action.goTo("next").withStage("s");

// Both engines set the journey outcome by assignment (next-gen also has
// `action`). `StringLike` is the interesting half; the reject file pins that
// a number is not.
outcome = "next";

// putShared returns NodeState, the same chaining hazard as Action.
nodeState.putShared("k", "v").putTransient("t", 1);

if (callbacks.isEmpty()) {
  logger.info("no callbacks");
}

// AM leaves the name undeclared without a session, so a bare truthiness check
// can throw before the script reaches the branch.
if (typeof existingSession !== "undefined" && existingSession != null) {
  logger.info("principal {}", existingSession.Principal);
}

// Next-gen IdRepository is getIdentity, not the legacy getAttribute merge.
// The reject file is the discriminating half of that claim.
var ident = idRepository.getIdentity("alice");
logger.info("user {}", ident.getName());

// --- 2026-09-29 binding export ---------------------------------------------
// systemEnv's returnType names each pick their own result type (measured).
/** @type {number} */
var esvNumber = systemEnv.getProperty("esv.x", "42", "number");
/** @type {boolean} */
var esvFlag = systemEnv.getProperty("esv.x", "true", "boolean");
var esvList = systemEnv.getProperty("esv.x", "a,b", "list");
logger.info("{} {} {}", esvNumber, esvFlag, esvList.size());
callbacksBuilder.radioChoiceCallback("pick", ["a", "b"], 0);
/** @type {boolean} */
var bcryptOk = utils.crypto.checkBcrypt("$2b$05$x", "pw");
policy.evaluateTree({ claims: { sub: "u" } }, "oauth2Scopes", "profile", {});
idRepository.createUser("u", "p", { mail: ["u@example.com"] });
logger.info("{}", bcryptOk);

// --- requestCookies: one string per name, not a list ------------------------
// Measured: `get` is a JavaScript string (`=== "one"`), a missing cookie null.
var theme = requestCookies.get("theme");
if (theme !== null && theme === "dark" && requestCookies.containsKey("theme")) {
  logger.info("{} {}", theme.length, theme.toUpperCase());
}
/** @param {RequestCookieMap} cookies */
function hasConsent(cookies) {
  return cookies.get("consent") === "yes";
}
logger.info("{}", hasConsent(requestCookies));

// --- null params and existingSession.get (operator report, 2026-10-30) -----
// `read(path, null, fields)` is the measured convention for a projection with
// no parameters; `params` used to be `object | undefined`, so this was TS2345.
var projectedWithNull = openidm.read("managed/__aic_fixture_user/alice", null, ["userName"]);
if (projectedWithNull) {
  logger.info("{}", projectedWithNull.userName);
}
// The session map's `get` is measured on both evaluators; it used to be
// TS2339 because `ExistingSession` declared only `Principal`.
if (typeof existingSession !== "undefined" && existingSession) {
  /** @type {string | null} */
  var sessionUser = existingSession.get("UserId");
  logger.info("{} {}", sessionUser, existingSession.containsKey("UserId"));
}

// --- callback getters, as doc 12 measured them ------------------------------
var choices = callbacks.getChoiceCallbacks().get(0);
if (choices && choices.length > 0 && choices[0] === 1) {
  logger.info("second choice");
}
var typedName = callbacks.getValidatedUsernameCallbacks().get(0);
if (typedName && !typedName.validateOnly) {
  logger.info("{}", typedName.value.length);
}
if (callbacks.getTermsAndConditionsCallbacks().get(0) === true && callbacks.getNumberAttributeInputCallbacks().get(0) === 7) {
  logger.info("agreed");
}
if (callbacks.getBooleanAttributeInputCallbacks().get(0) === true || callbacks.getConsentMappingCallbacks().get(0) === false) {
  logger.info("answered");
}
