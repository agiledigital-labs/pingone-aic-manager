# rhino-local TypeScript package

Two jobs, one package:

1. Generate the **scripted-decision mock binding surface** from the captured AM
   contexts metadata at `docs/api/bindings/scripted-decision-next.json`.
2. Talk to the long-lived JVM runner so tests can eval AM or IDM scripts without
   starting a JVM per case.

The generator emits presence, not behaviour: every method throws
`rhino-local: not mocked: <binding>.<method> arity=N overload=[…]` until the
handwritten overlay in `src/bindings/rhino/runtime.cjs` replaces it. A mock
that returned `undefined` would turn a missing feature into a passing test. That
throw is a [harness fault](#harness-faults-refusals-a-script-cannot-catch)
(`not-mocked/<binding>.<method>`), so catching it does not rescue the case.
A method the generated surface does not declare at all is refused the same way
(`not-implemented/<binding>.<method>`): AIC may have it, so the call is not
answered with a `TypeError` a script could catch and carry on from. That covers
every service object, the objects nested in one (`utils.crypto.subtle`), the
request maps (`requestParameters`, `requestHeaders`, `requestCookies`,
`existingSession`) and any object with methods that a service call returns,
named by the call that made it (`idRepository.getIdentity().<method>`,
`httpClient.send().get().<method>`, `nodeState.get().<method>`).

What it does not cover:

- A property read without a call. `typeof openidm.frobnicate` is `"undefined"`
  and `openidm.frobnicate.call(openidm)` is a plain `TypeError`; the engine
  gives no hook for a read, so an empty fault tally does not prove a script
  touched nothing the harness lacks.
- Plain data: a record `openidm.read` returns or a parsed body is the script's
  own object, where a missing method is a `TypeError` on AIC too.
- Java lists and sets, which refuse an unknown member themselves, as on AIC.
  On a decision node `nodeState.keys()` is a `java.util.HashSet` (walk it with
  `iterator()`), and a map's `values()` and an identity's
  `getAttributeValues()` are Java lists.
- The other script contexts' own views (`accessToken`, `identity`, `session`,
  …), which fault under their `<context>-unmeasured` ids.

The methods measured absent on AIC stay the engine's `TypeError`: the next-gen
`logger` has no `message`, `warning` or `*Enabled`, and `existingSession` has no
`hasOwnProperty`. An identity's whole member set was captured, so any name
outside it (`getAttribute`, `size`, `isExists`) is a `TypeError` and only a
member AIC has and the harness lacks (`hashCode`, `equals`, `getClass`) faults.
A map entry named like a method (`get`) also gives a `TypeError`, because it
hides the method as it does on AIC. A request map's `getClass()` is the
measured class refusal.

Implemented (still fail-loud for missing fixtures and for every method the
overlay does not replace): `nodeState` get/putShared/putTransient/isDefined,
request maps, `outcome` / `action.goTo`, `logger`, `openidm`, `httpClient`,
`callbacksBuilder` (the six authenticate-response types), `systemEnv`,
`idRepository.getIdentity` (reads, and `store()` as `identityWrites`), next-gen `require()` (CommonJS eval of seeded
library bodies; a missing id throws naming `given.libraries`), and an inert
`JavaImporter`. End-to-end cases live
in `cases/`.

## Supported engines

Next-gen (evaluator 2.0) scripts only. A case with `given.engine: "legacy"` is
refused at validation with fault id `case-invalid/engine-legacy`, and that
refusal is a row in the fault tally. Every other case-validation refusal is a
row too, one id per kind (`case-invalid/unknown-key`, `case-invalid/required`,
and the rest of `case-invalid/`), counted the same way an emulation fault is.

## Breaking change: the legacy (V1) script engine is no longer emulated

The emulator runs next-gen scripts only. Legacy decision nodes and the legacy
variants of the OAuth2 access-token, OIDC claims, social IdP, config provider,
validate-scope and may-act contexts get upgraded to next-gen in AM, not
patched, and the emulator is moving its next-gen bindings onto real Java, so a
second engine would be a second mechanism to maintain.

- A case with `given.engine: "legacy"` fails `validateCase` / `defineCase` /
  `runCase` at once, with fault id `case-invalid/engine-legacy` and a message
  naming the removal. It never falls through to next-gen. Drop `given.engine`
  (or leave it as `"next-gen"`) after upgrading the script. To assert that a
  case is refused, call `validateCase(…)` from `./case`: it is the check `runCase`
  makes first, and it needs no runner and so no JVM.
- `ENGINES` is now `["next-gen"]` and `Engine` is `"next-gen"`.
- The legacy-only bindings are gone: `sharedState`/`transientState` on a
  decision node, the legacy `JsonValue` construction route and `UserInfoClaims`
  construction (the next-gen `JsonValue.json` / `JsonValue.object` route
  remains), the legacy `Action.send` importer path, and the legacy variants of every context above.
- The conformance catalog rows named `<context>.legacy.<binding>` are removed;
  `<context>.next.<binding>` ids are unchanged.
- The JavaScript context ids (`OAUTH2_ACCESS_TOKEN_MODIFICATION`, ...) are
  unchanged and mean the next-gen context.

## Breaking change in 0.4.0-emulator.1: request values are Java lists

On the next-gen engine, a `requestParameters` or `requestHeaders` value is now
the Java list AIC hands over (measured 2026-11-08), not a JavaScript array.
Earlier builds returned an array, so a script calling an array method passed
here and failed on the tenant.

| Works, as on AIC                                 | Fails, as on AIC                                      |
| ------------------------------------------------ | ----------------------------------------------------- |
| `v.length`, `v[0]`, `v.size()`, `v.get(0)`       | `v.map(…)`, `v.join(…)`, any `Array.prototype` method |
| `String(v)` gives Java's `"[a, b]"`              | `Array.isArray(v)` is `false`                         |
| `requestParameters.forEach(function (k, v) {…})` | `v.getClass()` (the class shutter refuses it)         |
| `[].concat(v)` copies it into a JS array         |                                                       |
| `JSON.stringify(v)` writes a JSON array          |                                                       |

`[].concat(v)` (alone, among several lists or among plain values),
`Array.prototype.concat.call(v, …)` and `JSON.stringify` by every route were
measured on 2026-11-10. An empty header or parameter is a list of one empty
string, and a key not sent is `null`, so `[].concat(missing)` is `[null]`.

The value is a real `java.util.List`, so every other member answers as Java
does: `isEmpty()`, `contains(x)`, `indexOf(x)`, `toArray()`,
`forEach(function (x) {…})`. `get(i)` out of range throws
`InternalError: Index 2 out of bounds for length 2`, a wrong argument shape is
Rhino's catchable `Can't find method java.util.List.get().`, and `iterator()`
is refused by the class allow-list, as `getClass()` is. Those two refusals and
the `InternalError` come from the allow-list: a case run with
`classShutter: false` gets a `JavaException` from `get(2)` and a working
`iterator()`. A `[]` seed is an
empty list (`size()` 0, `String(v)` `"[]"`); AIC itself hands over `[""]` for
an empty value. An out-of-range bracket read (`v[5]`) is `undefined`.
The simplest copy is `[].concat(v)`; the loop
below also works:

```js
var values = requestParameters.get("q");
var copy = [];
for (var i = 0; i < values.size(); i++) copy.push(String(values.get(i)));
```

`requestCookies` values are still plain strings (measured).

### `openidm` query results and relationship arrays are Java lists too

`openidm.query(…).result`, and a has-many relationship array on an
`openidm.read`, are Java lists on AIC (measured 2026-11-08), and now here.
`length`, `[i]`, `size()` and `get(i)` work; `get(i)` out of range either way
throws AIC's `InternalError: Index 2 out of bounds for length 2`; `.map`,
`.some`, `.filter`, `.join` and every other array method are absent, so calling
one is the same `TypeError: Cannot find function some in object [].` the tenant
throws. `String(v)` has Java's shape, `[{_id=u1, _rev=1}]`, and there is no
`toJSON` member, but `JSON.stringify` still writes a JSON array, however it
reaches the list (nested, through a `toJSON`, a getter or a replacer). Copy into
a JS array with `[].concat(v)`, which is the measured way:

```js
var ids = []
  .concat(openidm.query("managed/alpha_user", params, ["_id"]).result)
  .map(function (r) {
    return r._id;
  });
```

It is a real `java.util.List`, so `forEach`, `isEmpty`, `contains`, `indexOf`
and `toArray` answer as Java does, and an empty result is an empty list.
`String(v)` of a list holding a number writes the number as the script engine
does (`3`, not `3.0`); AIC's rendering of that one was not measured. A has-many
array read with `*` alone, or with no field list, is still a JS array.

## Breaking change: access-token identity persistence follows the grant

Older access-token modification cases could persist a seeded user identity
without setting `given.accessToken.grantType`. Omitting it still defaults to
`client_credentials`, but `identity.store()` now throws the measured client
identity exception and records no `identityWrites`.

For tests of user persistence, set `given.accessToken.grantType` to `"password"`
(or `"authorization_code"`, `"refresh_token"`, `"token"` for implicit,
`"urn:ietf:params:oauth:grant-type:device_code"` or
`"urn:ietf:params:oauth:grant-type:jwt-bearer"`, which persist the same way;
these are the strings AIC's `getGrantType()` returns) and set `given.accessToken.resourceOwnerId` and `given.identity.name` to the
same user ID. Seed that user's starting attributes in `given.identity.attributes`.
`store()` of an attribute your tenant added needs it there too, `[]` when it has no value.

For token exchange (`"urn:ietf:params:oauth:grant-type:token-exchange"`), the
identity belongs to whoever owns the subject token, so also set
`given.accessToken.exchangeSubject`. `"user"` persists like `password`;
`"client"` is the subject client's agent identity, so `store()` throws the
client exception (set `given.identity.name` to the subject client's id).
`exchangeSubject` is refused on any other grant.

If a test needs to exercise any other grant, keep its actual grant. For SAML2
bearer, CIBA and UMA, and for token exchange without `exchangeSubject`, calling
`store()` raises
`oauth2-token-unmeasured/identity.store()` even if the script catches it.
Setting `given.request.params.grant_type` only changes what the script reads
from the request. `given.accessToken.grantType` selects persistence behavior.

## Using the installed package

```sh
npm install --save-dev @agiledigital/pingone-aic-script-tester vitest zod
```

**Requirements**:

- Node 24.
- A Java 25 **runtime**. The runner classes are prebuilt, so no `javac` is
  needed. Use `AIC_SCRIPT_TESTER_JAVA_HOME` or `JAVA_HOME`, else `java` on `PATH`.
- `vitest` and `zod`, as peer dependencies.

The first run downloads the Rhino jar from Maven Central and checks it by
SHA-256. On a machine without access, point `AIC_SCRIPT_TESTER_RHINO_JAR` at a copy
instead. `npx aic-script-tester-fetch-jar` fills the cache ahead of time.

A suite runs on the local lane by default:

```ts
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineSuite, useLease } from "@agiledigital/pingone-aic-script-tester";

const suite = defineSuite({
  name: "greet",
  script:
    'if (nodeState.get("userId") === "alice") { action.goTo("known"); } else { action.goTo("unknown"); }',
  outcomes: ["known", "unknown"],
  inputs: z.object({ userId: z.string() }),
});

describe("greet", () => {
  const lease = useLease(suite);
  it("knows alice", async () => {
    const run = await lease
      .run({ userId: "alice" })
      .expect({ outcome: "known" });
    expect(run.verdict.summary).toBe("");
  });
});
```

To run the same suite against a tenant, spread `aicWhenEnabled("<unique-id>")`
into the `useLease` options, then run with `AIC_SCRIPT_TESTER_AIC=1` and
Vitest's `--no-file-parallelism`: with test files in parallel, AM answers
journey writes and node deletes with 500s. The tenant comes from the first of these that is configured:

1. a `provider` passed in the options;
2. a provider registered with `setTenantProvider()`, typically from a Vitest
   `setupFiles` module;
3. the environment: `AIC_SCRIPT_TESTER_TENANT_URL` (https, no path), plus either
   `AIC_SCRIPT_TESTER_SA_ID` with `AIC_SCRIPT_TESTER_SA_JWK` or `AIC_SCRIPT_TESTER_SA_JWK_FILE`,
   plus optional `AIC_SCRIPT_TESTER_LOG_KEY_ID` and `AIC_SCRIPT_TESTER_LOG_KEY_SECRET`;
4. the `aic` CLI (`AIC_BIN`).

A partial environment configuration is an error rather than a fallthrough.

```ts
// test/tenant.setup.ts — list it in vitest.config's test.setupFiles
import {
  setTenantProvider,
  tokenCallbackProvider,
} from "@agiledigital/pingone-aic-script-tester/aic";

setTenantProvider(
  tokenCallbackProvider({
    baseUrl: "https://tenant.example.com",
    // Called again with reason "rejected" after a 401; don't return the same token.
    getToken: async ({ reason }) => fetchBearerSomehow(reason),
    // Optional, and needed only for aic-script-tester-show-log.
    logKeys: {
      id: process.env.LOG_KEY_ID!,
      secret: process.env.LOG_KEY_SECRET!,
    },
  }),
);
```

### Harness faults: refusals a script cannot catch

When a script does something the harness does not emulate, the harness refuses
it with a **harness fault** rather than guessing. Examples are an unmocked
binding method, an unseeded fixture, an argument count whose accepted range is
the harness's guess, or a JS `Date` in an `httpClient.send` body. A harness fault **fails the case even if the script
catches it and then succeeds**, because the harness cannot say what AIC does
there: it may throw something the harness has not measured (a write to a type
the tenant lacks), or nobody knows (a guessed argument count). One family is
different in kind. Under `script-defect/` AIC's behaviour is measured — it sends
a `Date`, `RegExp` or function body as a dump of the Rhino object and carries on
— and the fault is a refusal to pass a script that would send that dump, not a
gap in the harness. The tally lists that family apart, so it does not read as
harness work. In each case a `try`/`catch` around the call must not turn a
gap in the harness into a passing test.

```text
rhino-local harness fault script-defect/send-body-js-date: httpClient.send body.d is a JS Date: … (script defect: AIC's behaviour here is measured and is not what the script means; this fails the run even if the script caught it)
```

Every fault has a stable id: a kebab-case slug, or a family prefix such as
`arity-unknown/<binding.method>`, `not-mocked/<binding.method>`,
`not-implemented/<binding.method>`,
`fixture/<kind>` or `script-defect/<kind>`.
Ids are never derived from line numbers or message text, so they survive a
release. [`docs/rhino-local-gaps.md`](../../docs/rhino-local-gaps.md#harness-faults)
lists them.

Errors that AIC itself raises and the harness emulates stay ordinary,
catchable script errors. One example is `Entry Already Exists` from a
colliding `openidm.create`, `Resource 'managed/<type>' not found` from
`openidm.query` on a `managed/<type>` the environment profile (from
`aic-script-tester-pull-profile`) does not declare, or the `_queryFilter` parse error for a filter AIC is measured (or
certain) to reject, such as `name eq` or the word form `not (…)` (raised before any record is read, so an empty
collection does not hide it). A filter the harness's CREST grammar cannot read, an operator it does not evaluate
(`gt`/`ge`/`lt`/`le`, except on the date attributes of `alpha_user` and `bravo_user`), `ne` (refused by AIC, in words not measured from a script), an empty or `null` filter, an escaped quote anywhere
but a bare `eq` joined by `and` alone, and a record whose match turns on letter case, spaces or Unicode normalisation
(AIC folds them for some fields, unmeasured for the rest), on a type mismatch (a number field against a quoted
integer such as `"7"` is decided on `alpha_user` `frIndexedInteger1` only, and this lane knows no other types), on a decimal literal against a
number, on `pr` of `""`, `[]` or `{}`, on a pointer through an array (except a bare `eq` joined by `and` alone), or on
an `alpha_user`/`bravo_user` field DS does not compare by caseIgnoreMatch (`telephoneNumber`, the date and integer
families) beyond what the 2026-11-06 probes measured (refused before any record is read) are the harness fault
`openidm-query-filter` instead: AIC may well parse a filter the harness cannot. Where the probes measured AM's
`openidm.query` on `alpha_user` — `telephoneNumber` with spaces, hyphens and `+` ignored, `frIndexedDate1` and
`frUnindexedDate1` as instants under `eq`/`gt`/`lt`, an integral literal of either JSON type under `eq` on
`frIndexedInteger1`, `pr` of an explicitly written `[]` — the script tester answers as AIC does, and a literal AIC
cannot convert (`frIndexedInteger1 eq 7.5`, `frIndexedDate1 eq "notadate"`) throws AIC's catchable `JavaException`:
`org.forgerock.openam.scripting.wrappers.ResourceExceptionScriptAdapter: The request cannot be processed because it
contained an illegal filter assertion value &#39;7.5&#39; for field &#39;/frIndexedInteger1&#39;`, with
`e.javaException.getCode()` 400 and `getReason()` `Bad Request` (`docs/api/12`). A script
that catches one of those passes, just as it would on the tenant. `openidm.read`
of an undeclared type returns `null`, as AIC's does. A profile speaks only for `managed/<type>`: any other unseeded
resource (`internal/role`, `config/…`, a relationship collection) is the fault `fixture/managed` with or without one.

**Query paging.** AM's `openidm.query` filters and sorts on `_sortKeys` before
slicing a page, then projects the returned rows. Give it a positive integer
`_pageSize` and either a zero-based `_pagedResultsOffset` or a
`_pagedResultsCookie` from the same resource, query and sort in the current
evaluation. An absent or zero page size returns all matching rows, and the
final page has a null cookie. A well-formed cookie that the harness did not
issue for that query, or an offset below -1 with an active page size, records
an `openidm-query-paging` fault. Offset -1 starts at the first row in the
harness. The tenant probe measured the size of that page.
[`openidm-query-paging.script.js`](../../scripts/rhino-script-tester/fixtures/openidm-query-paging.script.js)

**Argument counts.** A call with an argument count AIC has no overload for is
refused the way Rhino refuses it on AIC — a catchable
`InternalError: Can't find method <java class>.<method>(<argument types>).` —
wherever the accepted counts have a basis: measured on AIC
(`existingSession.get`, `utils.crypto.randomUUID`, `nodeState.mergeShared`) or read from AIC's binding
introspection (`docs/api/bindings/scripted-decision-next.json`). Where the
harness's range is its own guess, the call is the harness fault
`arity-unknown/<binding.method>` instead, The same fault covers a count
that only a reading of the introspection decides: where an overload's last
parameter is listed as an `array`, it may be Java varargs, which Rhino calls
with any count from one fewer upwards. So `logger.trace` with four or more
arguments and `openidm.read(r, null, ["_id"], "x")` fault rather than pass or
throw. `logger.debug`/`info`/`warn`/`error` were measured true varargs on
2026-11-06: any count is accepted, each argument fills a `{}`, and a number
prints as Java's `Double` text (`1.0`). `nodeState.mergeShared`/`mergeTransient`
with a non-object throws AIC's measured catchable `InternalError`, leaving state
unchanged; only a function argument is still the fault
`node-state-merge-non-object`. The class named in an introspection-based refusal is the introspection's
declaring class; that Rhino names that class, and not an implementation
subclass, is measured for `existingSession.get` and `randomUUID` only.

**The fault tally.** At the end of a run the package's Vitest reporter prints a
per-id summary to stderr. It shows how many cases hit each fault and in how
many files, and counts a case once per id however often it hit it. Each run
also writes the tally as JSON, even when it is empty. The default path is
`<state dir>/harness-faults/tally.json`, where the state dir is
`AIC_SCRIPT_TESTER_STATE_DIR` or else `<project>/.aic-script-tester`. Set
`AIC_SCRIPT_TESTER_FAULT_TALLY` to write it somewhere else. The tally covers
every file, worker and pooled JVM in the run, and each fault is attributed to
the case whose job raised it. A validation refusal from a nested suite's
`beforeAll` is attributed to that suite: the hook's error is stored on the
suite and its tests are skipped. Missing journey and IDM behaviour that has no id
yet is listed separately, under its cause text. In watch mode with
`isolate: false` the audit history spans reruns, so a rerun's tally can count
cases from earlier runs; read the tally from a plain `vitest run`.

```json
{
  "version": 1,
  "harness": "0.4.0-emulator.4 (commit unknown)",
  "faults": [
    {
      "id": "script-defect/send-body-js-date",
      "cases": 2,
      "failed": 2,
      "files": ["test/a.test.ts", "test/b.test.ts"],
      "message": "…"
    }
  ],
  "unidentified": []
}
```

`harness` is the version of this package and the commit of the packed tree:
`<version> (<commit>)`, or `<version> (<commit>-dirty)` when that tree was
dirty. A checkout that has not been packed prints `<version> (commit unknown)`
and does not ask git. A pack whose tree has no git metadata (no `.git`, or git
absent) still finishes, and that build prints `(commit unknown)`. The summary's
heading names the same string, so a pasted tally says which build produced it.
The timing summary and the benchmark print it too.
`failed` is the number of cases the fault failed. The rest declared it on
purpose with `expectHarnessFault(id)`, which is how a test that exercises the
refusal itself asserts it:

```ts
import { expectHarnessFault } from "@agiledigital/pingone-aic-script-tester";
expectHarnessFault("script-defect/send-body-js-date");
await expect(lease.run().expect({ outcome: "done" })).rejects.toThrow(
  /harness fault script-defect\/send-body-js-date/,
);
```

### Libraries used by `require()`

Put each next-gen library on the suite, keyed by the exact name passed to
`require()`. The value is the JavaScript source, not a path. Load source from a
file before defining the suite:

```ts
import { readFileSync } from "node:fs";
import { defineSuite } from "@agiledigital/pingone-aic-script-tester";

const suite = defineSuite({
  name: "library example",
  script:
    'nodeState.putShared("code", require("codeLookup").code()); action.goTo("done");',
  outcomes: ["done"],
  libraries: {
    codeLookup: readFileSync(
      new URL("./lib/codeLookup.js", import.meta.url),
      "utf8",
    ),
  },
});
```

For example, `lib/codeLookup.js` can contain `exports.code = function () {
return "ready"; };`. A library cannot see its caller's bindings or the caller's
own `var`s: on AIC, `nodeState`, `action`, `callbacks`, `requestHeaders` and the
other context bindings are unbound inside a required library, and reading one is
a `ReferenceError`, locally as on the tenant. Pass what the library needs as
arguments (`require("codeLookup").save(nodeState, "code")`). Another library in the same map can call
`require("codeLookup")`. The local lane loads both from the map; the AIC file
lease provisions absent entries as `LIBRARY` scripts in declaration order,
then creates the subject. AM's write path does not syntax-check scripts;
whether it validates `require()` targets at create time has not been measured.
An A → B → C chain resolves locally; a three-library chain has not yet been
measured on AM. In a diamond (A and B both require C), C runs once per local
pass; AM's evaluation count is unmeasured. In a cycle (A ↔ B), local Rhino
hands B A's partially built exports; AM's cycle behavior is unmeasured.
Declare every name in the suite map: an undeclared name may resolve to a
tenant-only library on AIC and make the lanes disagree.
At close, the lease deletes the subject's graph, replaces each owned library's
source with an empty body, confirms that update by reading it back, then
retries deletion until no further delete succeeds. The blanking step removes
references among owned libraries, including possible self-references in comments;
it can be replayed from a journal with explicit owned status after a lost
response. Unreleased, older library journals without that status are read-only
probes and require operator inspection. The
orchestrator's 2026-09-30 live run after `d7de205` confirmed that AM accepts
the empty-source PUT and the tested lease left no library residue. An owned
library still referenced by a reused external library remains journalled and
is reported as residue at close.
Names are realm-wide. A same-name library with byte-identical source can be
reused only if it has no lease ownership marker. A library owned by another
file lease is refused even when the source matches; the error names its
`aic.id` (or its hash for older markers). Give libraries distinct names or run
them through one lease with one `aic.id`. A different source or script context
found during preflight is an error before any lease write. AM has no measured
atomic create precondition: another writer could create the deterministic ID
between the preflight read and the lease's PUT. If AM returns 200 for that
PUT, the lease may already have overwritten the other library's source. It
marks the ID not owned in its journal, leaves it for operator inspection, and
will not automatically blank, delete, or recreate it on a later open. Use one
host per `aic.id`, as for the other leased resources.
Before blanking or deleting a library it created, the lease checks its current
source and ownership fields; if they changed, it leaves the library and recovery
journal in place and reports a cleanup warning. It never blanks or deletes a
reused library.

### Callback suspension

On a next-gen pass, queued callbacks make AM pause and wait for a reply. They
win even if the script also called `action.goTo()`: the pass has no outcome.
Expect `outcome: null` and the emitted callbacks, then use `.step({ reply })`
to submit a response and run the next pass. A pass with no queued callbacks
keeps its `goTo` outcome.

`action.putSessionProperty` and `removeSessionProperty` produce a judged
`sessionProperties` state diff. Declare `added`, `changed`, and `removed` keys
in the pass's expectation; undeclared changes fail locally. The local step
runner keeps the journey's starting `existingSession` on the next callback
pass; action writes are not visible through that binding within the journey
(measured). When AM applies them to the session — at journey completion or
otherwise — is unmeasured. AIC cannot currently read the completed subject
session, so this effect channel reports an observation gap there.

`identity.store()` on an `idRepository.getIdentity(id)` handle produces judged
`identityWrites` effects, one per attribute stored:
`{ identity: id, attribute: <AM attribute name>, values: [...] }`. Declare them
in `expect.identityWrites` (`identity` and `attribute` take a string or RegExp,
`values` any expected value, `times` a count). The channel is fail-closed like
`openidm` writes: an undeclared write fails unless
`allowUndeclared: { identityWrites: true }`. `store()` is not an `openidm` call —
AM persists through its identity repository — so it never appears in
`expect.openidm` and `openidmFailures` stubs do not count or fail it. Passing an
IDM field name (`userName`, `frUnindexedString1`, …) to `setAttribute` or
`addAttribute` throws naming the AM attribute (`uid`, `fr-attr-str1`), because
what AM stores for an unknown name is unmeasured. After `store()` the same
wrapper and a fresh `getIdentity` see the new values at once; without
`store()` nothing persists, matching AIC.

On `OAUTH2_ACCESS_TOKEN_MODIFICATION` the bound `identity` records the same
effect. `setAttribute(name, values)` does not change `getAttributeValues`
until `store()`. For a user (`given.accessToken.grantType: "password"`),
`store()` writes one entry per attribute,
`{ identity, attribute, values }`, where `identity` is `identity.getName()`
(the fixture's `given.identity.name`) and `values` are the strings the script
passed. Starting values are `given.identity.attributes`. `addAttribute` on
that binding is unmeasured and faults. `OIDC_CLAIMS` records it too, for every
request, and there `addAttribute` works on an attribute with no value. This path
does not use the IDM layouts below. Client/agent persistence and the grant selection rules are described
in the access-token context below.

`store()` lays each attribute out in IDM as measured on AIC
(`docs/api/14-am-identity-attributes.md`, "What `store()` writes"):

| AM attribute                                  | IDM property                                       | 1 value                     | 2+ values                              | `[]`                |
| --------------------------------------------- | -------------------------------------------------- | --------------------------- | -------------------------------------- | ------------------- |
| `fr-attr-str1`..`5`, `fr-attr-istr1`..`20`    | `frUnindexedStringN`, `frIndexedStringN`           | string                      | throws                                 | removed             |
| `fr-attr-multi1`..`5`, `fr-attr-imulti1`..`5` | `frUnindexedMultivaluedN`, `frIndexedMultivaluedN` | array                       | array                                  | `[]`                |
| `fr-attr-int1`..`5`, `fr-attr-iint1`..`5`     | `frUnindexedIntegerN`, `frIndexedIntegerN`         | number                      | throws                                 | removed             |
| `fr-attr-date1`..`5`, `fr-attr-idate1`..`5`   | `frUnindexedDateN`, `frIndexedDateN`               | ISO string                  | throws                                 | removed             |
| `givenName`, `telephoneNumber`, `mail`        | same name                                          | string                      | array                                  | removed             |
| `sn`                                          | `sn`                                               | string                      | array                                  | throws              |
| `fr-idm-custom-attrs`                         | persisted bag keys (initial seed: `custom_*`)      | whole-bag replace from JSON | throws 65 for valid JSON, otherwise 21 | removed; bag size 0 |

One member of each family was measured; the rest are assumed to match it.
Pass integers as decimal strings (`"42"`) and dates as GeneralizedTime
(`"20261001120000Z"` or `"20261001120000.123Z"`); `getAttributeValues` returns
the text you stored. AIC refuses an ISO timestamp, so convert one with
`new Date().toISOString().replace(/[-:T]/g, "")`. Where
AIC refuses a store — several values on a single-valued attribute, `[]` on
`sn`, a non-integer, an ISO date — the script gets AM's own `JavaException`
(`…IdentityUpdateException: … ldap errorcode=65` or `21`) and nothing in that
`store()` is applied, so a script's error handling can be tested. Inputs AIC
was not measured with (a signed integer, a date before 1583 other than `00010101000000Z`)
throw a `rhino-local:` refusal instead. `cn` is refused: AM keeps it outside
the IDM managed record, which the local lane does not model.

`fr-idm-custom-attrs` needs no declared layout. An initial seed derives one
compact JSON object from exactly the record's `custom_*` properties, preserving
JSON types; with none, the default is one `{}`. Ordinary seeded properties are
not inferred to be bag keys. Direct IDM `custom_x` attribute reads return empty.
Check the bag's size before parsing its element; JSON key ordering is not a
contract. Reads show persisted values until `store()`.

A bag write preserves its exact JSON text. Object bags expose every key as an
IDM property, including unknown `custom_*` keys, nested values and unprefixed
keys such as `plain`, with no type coercion. Collisions are unmeasured and
refused before persistence: `_`-prefixed record metadata and known ordinary/OOTB
identity fields cannot be bag keys. A whole-bag replacement and another AM
attribute write cannot target the same property in one `store()`, in either
pending order; use separate stores for those writes. A replacement touches the
whole `custom_*` set, including keys it removes. Distinct targets can share a store.

Declared `identityAttributes` layouts retain precedence: an alias mapped to a
`custom_*` property can write it whether seeded or bag-written. Each accepted
key write updates the persisted object bag and record together, preserves other
keys, and restores an absent `[]` bag to one object element. Single-valued clears
remove that key; multi-valued clears leave its value as `[]`. An unused
declaration permits clearing the whole bag. A declaration of
`fr-idm-custom-attrs` itself still overrides the default and its seed contract.
Key writes into non-object bags (including JSON null) refuse as unmeasured;
restore an object bag in a separate store first. An `_id` declaration cannot
change the identity resource. Every transition is preflighted before applying
or recording any pending write. Whole-bag replacement deletes omitted bag-owned keys. `["{}"]` leaves one empty-object element; `[]` leaves
size 0. An ordinary IDM patch or update restores a cleared bag to `["{}"]`.
Multiple valid JSON elements throw errorcode 65; malformed text throws 21 in
any position, even with multiple elements. These failures are atomic.

A single JSON string, number, array, boolean or `null` also persists and reads
back through AM. **Tenant hazard:** string, number, array and boolean bags make
a full IDM read throw “Response is not application/json”; JSON `null` permits
that read. A string bag also makes `openidm.delete` fail without deleting the
record (REST DELETE returns 500); restoring `["{}"]` through AM permits deletion.
Other non-object deletes are unmeasured and refused locally. `_id`-only filtered
queries work for string/number/array/null bags; boolean queries are unmeasured.
Other projected reads, query shapes and IDM mutations refuse locally before
changing the record. IDM field projection also refuses `*` combined with a
`parent/child` selector as unmeasured, even for pre-expanded parents. Child
selectors are checked before wildcard return; standalone `*` remains supported.
This applies to read/query fields and params `_fields`, including comma-joined
forms. See the maintainer's 2026-10-02
[edge measurements](../../docs/api/14-am-identity-attributes.md#fr-idm-custom-attrs),
including `identity-custom-attrs-nonobject.script.js` at `f7d684b`.

Both public `check(idm)` handles receive bag metadata. Non-object materialized
read/query behavior through the external handle is unmeasured, so checks refuse
it (including null); string deletes report the measured REST failure and other
non-object deletes refuse as unmeasured. Final checks clone metadata alongside
the store, keeping housekeeping out of recorded effects.

Declare one effect for the bag using the original string array, not one per IDM key:

```ts
identityWrites: [
  {
    identity: "example-id",
    attribute: "fr-idm-custom-attrs",
    values: ['{"custom_example":"written"}'],
  },
];
```

A 0.2.0 explicit `"fr-idm-custom-attrs"` record seed is accepted only when its
parsed JSON agrees with the derived bag, ignoring key order; it is then
canonicalised away. Conflicting seeds now fail (**breaking for 0.2.0**): seed
the IDM `custom_*` properties once. An explicit `identityAttributes` layout
still wins and exempts that attribute's seeds from this normalization,
consistently with other measured overrides, and stays AIC-eligible.

Identity wrappers resolve the current persisted record after IDM update. Create
and delete/recreate bag lifecycle is unmeasured: successful local operations
clear old bag metadata, and fresh wrappers derive the new seed's bag. A retained
wrapper after delete/recreate refuses and requires a fresh wrapper.

Any other attribute — a tenant's own, say — throws until you declare how the
tenant stores it, keyed by the AM name:

```ts
const suite = defineSuite({
  // ...
  always: {
    identityAttributes: {
      "custom-consent-date": {
        field: "custConsentDate",
        cardinality: "single",
      },
      "custom-history": { field: "custHistory", cardinality: "multi" },
    },
  },
});
```

`"single"` stores one value as a string and removes the property on `[]`;
several values are refused, since what DS does then depends on its schema.
`"multi"` always stores an array. Values are stored as the strings given — a
declared attribute gets no integer or date conversion. A declaration also
overrides a measured default. Add or override entries per test with
`.run().identityAttributes({...})`, or edit `request.identityAttributes` in
`beforeRun`; entries merge by attribute name. A raw `Case` takes the same map
as `given.identityAttributes`.

The declaration is **local only** and, unlike `http` and `bindingOverrides`,
it does **not** make a case AIC-ineligible. Those inputs change what the
script observes in a way the tenant cannot reproduce, so a tenant run without
them is a different case. A declaration changes nothing the script can do; it
is a claim about the tenant's mapping, and the AIC lane simply writes through
the real one. Keeping the case eligible is what checks the claim: a wrong
`field` or `cardinality` makes the lanes disagree on whatever the script reads
back (`live-identity-declared.e2e.test.ts` pins both outcomes). The AIC lane cannot observe
the write itself (only what the script reads back), so this channel reports an
observation gap there.

### Declared call and log channels

An omitted `openidm` expectation permits undeclared reads and queries, while
still rejecting undeclared writes. An omitted `logs` expectation permits log
lines. Declaring either channel makes its list exhaustive, including an empty
list:

```ts
// Before 0.1.x change: a query could run and this expectation still passed.
// Now: the query fails the verdict as an undeclared OpenIDM read.
.expect({ outcome: "done", openidm: [] })

// Now: any emitted log line fails as undeclared.
.expect({ outcome: "done", logs: [] })
```

`allowUndeclared: { logs: true }` permits additional log lines while every
entry in `expect.logs` remains required, unordered, with `times` honoured:

```ts
.expect({
  outcome: "done",
  logs: [{ level: "info", message: "completed", times: 2 }],
  allowUndeclared: { logs: true },
}) // requires exactly two matching lines; other lines are allowed
```

Likewise, `allowUndeclared: { openidmReads: true }` permits extra reads and
queries while each entry in `expect.openidm` remains required with its declared
`times`. Undeclared writes still fail unless `openidmWrites: true` is explicit.
These waivers do not ignore the declared lists. This changes verdicts for 0.1.x
tests that declared either channel while relying on its former fail-open default.

Two more channels are new since 0.1.2 and fail closed on undeclared effects:

- `sessionProperties`. 0.1.2 accepted `action.putSessionProperty` and
  `removeSessionProperty` and recorded nothing. Now every put or removal must
  be declared in `expect.sessionProperties`, or the test opts out with
  `allowUndeclared: { sessionProperties: true }` in its expectation.
- `identityWrites`. 0.1.2 recorded `identity.store()` as an `openidm` patch with
  an invented body. Move such declarations from `expect.openidm` to
  `expect.identityWrites`, or opt out with
  `allowUndeclared: { identityWrites: true }`.

Every undeclared-effect failure names its remedy: the channel to declare it in
and the `allowUndeclared` flag that waives it.

`judge()` still accepts effects recorded by 0.1.2, which carry neither channel.
It reports the two as unobserved rather than empty — a 0.1.2 run may have made
writes it never recorded — so the verdict passes but is not `conclusive` unless
the case opts out of both channels.

The same holds at compile time. In the public `RecordedEffects` type both
channels are optional, so a 0.1.2 producer still type-checks;
`diffRecordedEffects()` reports an omitted one as an observation gap, and
`normaliseEffects()` fills it in and marks it unobserved. Effects the harness
hands back (`RunResult.effects`) are `CompleteRecordedEffects`, with both
present. Likewise the channels `RequestDraft` gained since 0.1.2 (`cookies`,
`http`, `openidmActions`, `openidmFailures`, `bindingOverrides`, `esvInState`,
`esvUndeclared`, `identityAttributes`) are optional, and
`toGiven()` reads an absent one as empty (`resolveDraft()` fills them).
`beforeRun` is handed a `ResolvedRequestDraft`, with all of them present.
`esv` values widened from `string` to `string | null` (a `null` declares an
absent ESV), so code that reads a draft's `esv` value as a `string` needs a
null check.

Optional `identityCustomAttrs` and `identityCustomAttrsOwnedKeys` runner
bookkeeping accompanies `managedStore` across callback passes. Both maps use
full managed resource paths. The first stores persisted AM string arrays,
preserving exact JSON text and the `[]`/`["{}"]` distinction. The second stores
unique historical bag-owned keys independently of current values: clearing an
alias, an object bag or the whole bag does not forget ownership. Re-adding a
proven unprefixed key such as `plain` through its declared alias restores it in
the bag and record; a later whole-bag clear removes it. Successful local
create/delete discards the prior resource's ownership history.

Entries must identify existing records and use dense arrays; every currently
present owned property must project from the current bag. Both current object
bag keys and historical keys reject `_`-prefixed metadata and known ordinary/OOTB
AM fields at given/effect validation. Validation and Rhino use one shared layout
inventory and checker from the packaged `identity-policy.cjs` asset. Node requires
it; Rhino reads canonical file text, so host coverage instrumentation cannot
introduce missing helpers into the sandbox. IDM patch/update also preflight bag
synchronization before changing the record or metadata, so supplied history
cannot promote `givenName`
or `_rev` into the bag. Only properties actually present in a valid proven bag
bypass profile checking; ordinary properties and their enum values remain strict.
Older metadata without an ownership map infers ownership from current bag values,
but cannot reconstruct cleared historical keys. Both fields
are optional for 0.1.2 producers and local carry metadata, with no draft/builder
methods or judged channels. Bag writes are judged only through `identityWrites`.
Full resource paths prevent collisions across collections.

Every function that takes effects also takes the 0.1.2 shape and normalises
it: `judgeBoth()`, `chainFromRunResult()` (whose parameter is
`RunResultInput`, so a 0.1.2 `RunResult` is accepted), and the `LeaseLaneCheck`
hooks a `LeaseLane` calls, which hand your `check()` the complete form with
the missing channels marked unobserved. What the harness hands _to_ your code
(`RunResult`, `StepResult`, `CheckContext`, `StepContext`, `BeforeRunContext`)
stays complete, so a test that builds one of those by hand needs the new
fields. The one deliberate widening is `EvidenceChannel`, which gained
`"accessToken"`, `"oidc"`, `"socialIdp"`, `"configProvider"`,
`"validateScope"`, `"mayAct"`, `"returns"` and `"nameId"` for the added contexts, so an
exhaustive `switch` over it written against 0.1.2 needs new arms. `test/compat/consumer-0.1.2.ts` holds this line: it compiles every
0.1.2 export's shape against the current one, and `npm run typecheck` fails on
any new break.

### Project-wide suite defaults

Channels and libraries that most suites in a project share, such as the ESVs a
common library reads on most paths, can be declared once:

```ts
// test/suite.ts
import { readFileSync } from "node:fs";
import { withSuiteDefaults } from "@agiledigital/pingone-aic-script-tester";

export const defineSuite = withSuiteDefaults({
  always: { esv: { "common.url": "https://api.example.com" } },
  libraries: { common: readFileSync("src/library/common.js", "utf8") },
});
```

Each suite built with that `defineSuite` starts from the defaults. Precedence,
lowest first: the defaults, the suite's `always`, then a case's `.run()`
overrides. Maps merge per key, stub lists put the upper layer's entries first,
and a suite's library replaces a default library of the same name. Set
`defaults: false` on a suite to opt it out. Defaults only add declarations, so
an ESV nobody declared is still refused unless a layer sets `esvUndeclared`.
`layerChannels(base, top)` is the merge on its own, for composing defaults.

### ESV declarations

Declare values read through `systemEnv.getProperty("esv.<name>")` with the
`esv` channel. It is available in `always`, per-test `.esv()`, and `beforeRun`'s
`request.esv`. The local lane seeds `given.esv`; the AIC lane reads the tenant's
real ESVs and never writes them. Declare an absent ESV as `null` to test its
one-argument `null` result or a supplied default. An undeclared local read
throws with the missing key, even if other ESVs were declared.
Use only the part after `esv.` as a channel key: for
`systemEnv.getProperty("esv.feature")`, declare `esv: { feature: "on" }`.
`esv: { "esv.feature": "on" }` is rejected instead of becoming
`esv.esv.feature`. A management API ID such as `esv-feature` is also rejected:
the ID does not reliably identify the script property name. Look at the
script's `getProperty` call and declare its suffix.

Before this change, `esv: { feature: "on" }` only wrote `esv.feature` into
shared state. Now it makes `systemEnv.getProperty("esv.feature")` return
`"on"` locally. If a script uses a config library that reads shared-state
overrides, opt in to both behaviors:

```ts
const suite = defineSuite({
  name: "feature check",
  script:
    'action.goTo(systemEnv.getProperty("esv.feature") === "on" ? "on" : "off");',
  outcomes: ["on", "off"],
  always: { esv: { feature: "on" }, esvInState: true },
});
// One test can also call lease.run().esvInState() before .expect(...).
```

`esvInState` writes `esv.feature` into shared state on both lanes. With it on,
an input named `esv.feature` is rejected as a collision. A declared local
value can differ from the tenant's ESV; conformance can detect a difference
only when the script exposes it in recorded effects. Check tenant ESV values
before using the AIC lane for value-sensitive tests. Tenant ESV changes require
a restart and are outside the lease.

An explicit `null` reproduces AM's absent-ESV behavior for one property:
`.esv({ feature: null })`, or raw `given.esv: { "esv.feature": null }`, returns
`null` without a default and the supplied default otherwise. Harness `.esv()`
keys omit `esv.`; raw `given.esv` keys include it.

Undeclared ESV reads throw by default. Use `always: { esvUndeclared: "absent" }`,
`.run().esvUndeclared("absent")`, or `request.esvUndeclared = "absent"` in
`beforeRun` to make every undeclared property behave like a declared `null`.
Raw cases use `given.esvUndeclared`. A third `returnType` argument converts a
non-null default just as for a declared `null`; null bypasses conversion.
`"error"` restores strict reads. This given-side policy changes script input;
it does not waive verdict checks. Cases remain AIC-eligible: AIC resolves real
ESVs, so a tenant property that exists can still produce a disagreement.

### Session and its principal

`always: { session: { tier: "gold" } }` or `.run().session({ tier: "gold" })`
asks for a logged-in session; the script sees it as `existingSession`, a flat
string map. Custom properties only: `UserId`, `AuthLevel` and the other keys AM
sets itself are refused, because the AIC lane cannot override them.

The five keys AM derives from the principal (`UserId`, `Principals`,
`UserToken`, `Principal`, `sun.am.UniversalIdentifier`) come from
`sessionPrincipal`: `always: { sessionPrincipal: "alice" }` or
`.run().sessionPrincipal("alice")`. Declaring it also asks for a session. It is
independent of shared state, so a test can put one user in `existingSession`
and another in `nodeState`. Without it, the principal is shared-state
`username`, then `rl-session`. The AIC lane logs in as the principal through a
mini journey (the principal need not exist), and the local lane mints the same
five keys (`live-session-principal`). A principal that would need escaping in a
DN (`,+"\<>;=`, or edge spaces) is refused, because AM's handling of it is
unmeasured.

### Request cookies

Declare cookies with `always: { cookies: { name: "value" } }`, override one
name with `.run().cookies({ name: "other" })`, or edit `request.cookies` in
`beforeRun`. The three sources merge per cookie name. The local lane seeds
`requestCookies`; the AIC lane sends the same values on `/authenticate`.
When a test also requests `session`, the harness adds the tenant's session
cookie and refuses an author cookie with that name instead of overwriting it.
AM lists that session cookie in `requestCookies` as a string, beside the
author's cookies (measured, `live-session-cookie`). The local lane does the
same under its `cookieName`, with the fixed value
`"rhino-local-session-token"`, and refuses the same collision. Presence,
`size()` and type agree across lanes; the value cannot, because the tenant's
token changes every run, so do not copy it into an effect you compare.

`state.shared.objectAttributes` seeds a plain object, just as `putShared`
does on AIC. To seed the registered Java-map container, use
`always: { registeredObjectAttributes: { key: "value" } }`, override keys with
`.run().registeredObjectAttributes({ key: "other" })`, or set
`request.registeredObjectAttributes` in `beforeRun`. This channel uses
`mergeShared` on AIC and is eligible for conformance. The two seed paths
cannot be declared together for the same run.

HTTP replies can be declared in `always.http`, supplied with `.run().http()`,
or edited in `beforeRun` via `request.http`. The first matching stub wins;
per-test stubs precede suite defaults. Each call gets a fresh copy of its reply,
including body and headers, so response mutations cannot change later replies.
They feed local `httpClient.send()` and the request is judged through `expect.http`. AIC cannot inject an HTTP reply,
so such cases are AIC-ineligible and report an observation gap. Set the file
lease's `aic.unsupported` to `"skip"` to keep the local verdict while making
that gap explicit.

Declare local action replies in `always.openidmActions`, `.run().openidmActions()`
or `request.openidmActions` in `beforeRun`:

```ts
openidmActions: [
  {
    match: { resource: "endpoint/example", action: "evaluate" },
    reply: { body: { accepted: true } },
  },
];
```

Like HTTP stubs, the first matching reply wins, per-test replies precede suite
defaults, and resource accepts a string or regex. Match uses resource and action
name; HTTP reply matching also does not inspect request content. The unchanged
call effect is judged by `expect.openidm` (`actionName`, `body`). Failure stubs
win over reply stubs. Unmatched actions now throw naming `given.openidmActions`
(**breaking for 0.2.0**), instead of inventing `{}`. The managed-collection
actions `patch`, `triggerSyncCheck` and `updateLastSync` are the names AIC's
refusal lists (measured); what they return was not measured, and on AIC they
run the records' write chain or the type's sync mappings. Unstubbed, each is
the harness fault `openidm-managed-collection-action/<action>` (E15b; it used
to return an invented `{}`). An explicit reply answers it. Other
managed-collection actions still throw the measured refusal, even with a reply.
Action replies are local only: like HTTP replies, they make cases AIC-ineligible
and report the same observation gap (`aic.unsupported: "skip"` opts into skipping).

Use `openidmFailures` to make one local IDM call fail: each stub has
`match: { method, resource, ordinal }` and `reply: { code, detail?, message? }`. `ordinal` is
one-based among calls with the same method and resource, so a second patch
can fail after the first succeeds. On a `.step()` chain the count runs across
the whole journey, not per pass: "patch #1" fails once, so a retry on the
next pass reaches #2 and succeeds. (HTTP stubs keep no count; a stub answers
every matching request on every pass.) Declare stubs in `always`, add them with
`.run().openidmFailures()`, or edit `request.openidmFailures` in `beforeRun`.
The failed call is still recorded in `expect.openidm`. The script sees a
`JavaException` whose text reads
`…ResourceExceptionScriptAdapter: injected ResourceException code <code>`, and
no `code` property — AIC's adapter has none (`typeof error.code` measured
`"undefined"`), so a script cannot route on one there either. It routes on
`e.javaException.getCode()`, which answers the stub's code, as AIC's adapter
answers its status; `getReason()` answers CREST's reason phrase for it (a code
outside CREST's table faults, `openidm-failure-reason`). The message text
is the harness's own unless the stub gives `message`, which replaces the text
after `ResourceExceptionScriptAdapter: `; AIC's carries the reason phrase or
IDM's own words, not the number. `detail` is what `getDetail()` returns, as
AIC's CREST `JsonValue` (measured 2026-11-08 and 2026-11-10, docs/api/12):
`get(key)`, `get(index)`, `isNull()`, `getObject()`, `asString()` and its
one-line string form. `asString()` is the string, or `null` for a null value
(a null detail, a missing key, an index past the end), and on a boolean,
object or array throws AIC's catchable `<pointer>: Expecting a
java.lang.String but got <class>`. A policy failure's detail is its
`{ result: false, failedPolicyRequirements: [...] }` object; a 404 or 400 from
`openidm` carries `null`, so `getDetail().get("x").asString()` is `null`
there. `typeof detail.<member>` is `"function"` and `"<member>" in detail` is
`true` for every `JsonValue` method, as measured, so feature detection works;
calling a member the probes did not exercise (or binding it, rendering it as a
string, or serialising it with `JSON.stringify` by any route but one: an
author's `toJSON` returning it under a property list is not caught) is the
fault `openidm-failure-detail`, as is rendering any member but `asString` as a
string (`String(detail.get)`), whose text was not measured; `asString` renders
as AIC's Java signature by every route, as
is a `get` index that is not an integer within a Java `int` (on any value,
a null one included), as is calling `getDetail()` on a stub
without `detail`. These
stubs are AIC-ineligible. An AIC-enabled file lease refuses such a case unless
its `aic.unsupported` is `"skip"`, which keeps the local verdict and reports
the observation gap.

For a local method that the mock does not implement, use `bindingOverrides`.
Each value is a JavaScript expression evaluated after the normal seed and
assigned to a known binding, for example
`always: { bindingOverrides: { logger: '({getName: function(){return "probe";}})' } }`.
Use `.run().bindingOverrides({ logger: expression })` for one test, or edit
`request.bindingOverrides` in `beforeRun`. Entries merge by binding name;
per-test values take precedence over suite defaults. These replacements are
local only. An AIC-enabled file lease refuses a case with one unless its
`aic.unsupported` is `"skip"`; with `"skip"` it keeps the local verdict,
reports the observation gap and does not run the tenant lane. This is separate from `given.bindings`, which supplies JSON
seed data to supported mocks.

An override expression can also wrap the original binding and call through to
it. This is useful for a local-only call spy, but the expression is arbitrary
JavaScript: the harness cannot prove that it preserves arguments, return
values, or errors. It therefore remains AIC-ineligible. For the reported
observation-only preambles, use the judged `sessionProperties` effect and the
`esv`/`esvInState` channels instead. A generic AIC-eligible spy would produce
call evidence only on the local lane, with no tenant call trace to compare, so
there is no separate spy channel. Replacements for still-unimplemented
binding behavior remain supported through `bindingOverrides`.

### `scriptName`

The local harness seeds `scriptName` on every run. It defaults to the suite's
`name`; set `scriptName` on `defineSuite` for a different local-only name.
With `useLease(..., { aic: ... })`, the local lane instead uses the exact
generated subject name that AIC uploads (`rl-aic-<hash>-subject`), so scripts
that depend on the binding compare the same value on both lanes. An explicit
suite `scriptName` with AIC enabled fails setup because the uploaded name
cannot be changed to a deployed script's name. A direct low-level `Case` may
still seed `given.scriptName` locally; the one-shot AIC runner rejects that
seed. The one-shot `conform(..., { aic: "tenant" })` path supplies its generated
name to the local runner for the same comparison.
`aicWhenEnabled()` retains an AIC-intent marker when the lane is off, so a
suite with explicit `scriptName` fails setup in both modes. Use an explicit
`scriptName` only for suites that are always local-only.

`sourceName` is the name the subject compiles under: the script's path or id.
It defaults to the suite `name`, and it is shared by every test and callback
step, so a suite compiles the subject once. Stack traces and parse errors name
that file. The test or step name stays on the verdict and on the timing row.
`scriptName` is the binding the script reads; changing it does not change the
compile name.

`cookieName` follows the same fixed-tenant rule. Local-only suites can set it
in `always`, with `.cookieName(name)`, or in `beforeRun` via
`request.cookieName`. With `aicWhenEnabled()`, any explicit author value is
refused even when the AIC lane is off. When AIC is enabled, the lease reads
`/am/json/serverinfo/*` before the local pass and seeds that tenant value;
the one-shot `conform` path discovers it before its local pass too. A failed
discovery is handled like any other tenant failure on that path: the lease
fails the file's setup, as a failed lease `open()` does, while `conform`
reports it as `report.aic.error`, skips the AIC lane and still runs the local
lane, without a cookie name rather than with an invented one.
For a pre-recorded one-shot chain, choose `oneShotRunId`, seed each local
case's `given.scriptName` and `given.loggerScriptId` with
`oneShotSubjectName(oneShotRunId)` and `oneShotSubjectId(oneShotRunId)`, then
pass that ID to `conformChain`; it checks both values and removes the local-only
seeds before invoking AIC.
For a chain produced by `suite.lease`, use
`suite.lease({ runner, oneShotRunId })` **before** calling `.run()`. The lease
seeds both bindings and `chainFromRunResult(result)` carries the run ID and
identity provenance to `conformChain()`. A plain lease result also carries
provenance, so its AIC runner is called; if the script reads its identity,
choose `oneShotRunId` before the local pass to make the names and IDs agree.
Raw author-seeded Cases remain ineligible for one-shot AIC execution. This
changes the migration path for lease consumers: forwarding a lease's seeded
Case alone loses provenance; forward `chainFromRunResult(result)` instead.

In next-gen decision-node scripts, local `logger.getName()` uses the measured
`scripts.AUTHENTICATION_TREE_DECISION_NODE.<script id>.(<script name>)` form.
With an AIC lease, the ID is its deterministic subject UUID. A local-only
suite uses `<unseeded-script-id>` as an obvious placeholder; a raw `Case` can
provide `given.loggerScriptId`. The logger-name form for other script contexts
has not been measured.

### Match a value's shape

An expected JSON value can be a `RegExp` (for a string) or a synchronous
Standard Schema, such as a zod 4 schema. Matchers work recursively in every
state channel's `added` and `changed` values, callback fields, OpenIDM bodies,
and HTTP request bodies:

```ts
import { z } from "zod";

const run = await lease.run().expect({
  outcome: "done",
  sharedState: {
    added: {
      tracking: { id: z.string().uuid(), token: /^[0-9a-f]{32}$/ },
    },
  },
});
```

Use `z.unknown()` when a key must be present but any JSON value is acceptable.
The key is still declared: missing keys, wrong state buckets, extra object
fields, and undeclared mutations still fail. Each lane validates its own value;
the lane comparison ignores value differences only at declared matcher leaves
and keeps presence, location, and every exact sibling strict. AIC can check a
matcher only when that channel is observable. For example, state on a pass
that suspends with callbacks is unverified because the result node did not run.
`allowUndeclared: { sharedState: true }` is the blunt option: it allows all
undeclared shared-state mutations, rather than checking one random key's shape.
Matchers are expectation-only; `given` seeds and HTTP stub replies remain
plain JSON.

**State.** Failure records, the log view and environment profiles can all
contain tenant data. They go to `<project>/.aic-script-tester/`, which writes its own
`*` `.gitignore`; the files are `0600`. `<project>` is the nearest ancestor with
a `.git`. `AIC_SCRIPT_TESTER_PROJECT` overrides the project and `AIC_SCRIPT_TESTER_STATE_DIR`
overrides the directory.

**Bins.** Both commands that talk to a tenant take
`--provider-module <file>`. That is the same setup module, or any module whose
default export is a `TenantProvider`. It exists because a bin runs in its own
process, where the Vitest registration does not reach.

- `aic-script-tester-pull-profile [--tenant <name>]` writes
  `.aic-script-tester/profiles/<tenant>.json`. It prints only counts. The
  profile records each type's properties, `required` (and whether the schema
  has the array at all), `enum`s, `default`s, the `policyId`s of declared
  `policies`, `conditionalPolicies` and `fallbackPolicies`, and the **names**
  of its script hooks (object-level `onCreate`, `postUpdate`, …, and
  property-level `onStore`, …), never their source or conditions. It carries
  `profileVersion: 3`: version 3 keeps any `type` list other than the exact
  `["<type>", "null"]` pair (as `type: "any"` plus `types`) and the `properties` nested under a property,
  so a default the earlier versions erased is still judged.

**Writes on types with hooks or policies (E15b).** The script tester's
`openidm.create`/`update`/`patch`/`delete` write `given.managed` directly: they
run no hook and evaluate no policy. On AIC the same write runs both, so for a
type whose profile declares either, a local pass says nothing (an `alpha_user`
create without `mail`/`givenName`/`sn` is a measured 403 there). Such a write
is a harness fault: `openidm-managed-hook/<type>.<hook>`, naming the first hook
the write would run, in the measured order (a create runs `onCreate`, property
`onValidate`, `onValidate`, property `onStore`, `onStore`, `postCreate`,
`onSync`; an update or patch first reads the record, running `onRetrieve`,
property `onRetrieve` and `onRead`, then the `onUpdate`/`postUpdate`
equivalents of the create chain; a delete `onDelete`, `postDelete`, `onSync`;
hook names the harness does not know count for every write), or
`openidm-managed-policy/<type>` when the type declares only policies
(`required`, an `enum`, property `policies`, `conditionalPolicies` or
`fallbackPolicies`; a delete is not judged on policy). Declarations nested
under a property's `properties` or `items` count as well, though AIC ignores a nested
policy: a nested hook faults every write as
`openidm-managed-unmeasured-hook/<type>.<path>.<hook>`, and a nested policy or
non-empty `required` as `openidm-managed-policy/<type>`. A write a test stubs with `given.openidmFailures`
never reaches the store and does not fault. A type with neither keeps writing
silently, and without a profile nothing changes. A profile whose
`profileVersion` is absent, below 3 or not an integer (`"3"` is a string)
cannot say a type declares nothing, nor describe every default, so every write under it is
`openidm-managed-profile-stale` until it is pulled again. A hand-written
profile cannot be re-pulled: add `hooks` to each type (`[]` for none) and
`noRequiredArray: true` to a type whose schema has no `required` array, add
`default`, `conditionalPolicies` and `fallbackPolicies` to each property the
tenant gives them, record any `type` list other than the exact `["<type>", "null"]` pair as
`"type": "any"` with the list in `types`, and copy any `properties` nested under
a property, then set `"profileVersion": 3`. A type's
defaults are applied on create (`default: null` stores `null`, and `[]` on an
array, as does a `null` sent to that array), and a `null`
sent for a property with a non-null default is AIC's measured `403 Policy
validation failed` on a create of a new record and a harness fault otherwise
(`docs/rhino-local-gaps.md`). If any type's profile records an invalid
`default` (a type mismatch such as `{"type": "boolean", "default": "nope"}`,
any numeric default on `integer` — AIC calls every JSON number `"number"`, so
`3` fails too — or an array item not of `items.type`), every `openidm` call on any `managed/…`
resource faults, reads included, as
`openidm-managed-invalid-default/<type>.<property>`: AIC stores such a config
but keeps serving an earlier one for every type, which the profile does not
describe. A default no probe covered — on any `type` list other than the exact
`["<type>", "null"]` pair, or nested under `items` or `properties` — faults the same way as
`openidm-managed-unmeasured-default/<type>.<property>`. A `null` default is
valid on every type. The IDM emulator refuses the same declarations with the same rule. A profile must key each type by its
own `name`: one whose `objects` key and `name` disagree is refused when read
and when a case is given it. Expect this to fail
client tests that write without stubs; the fault tally counts them, by type
and hook (E19).

- `aic-script-tester-show-log [--stdout]` fetches the logs of recorded failures. It
  writes them to `.aic-script-tester/failures/latest-logs.json`, and opens that in
  `$LOGS_EDITOR` or `$EDITOR` if one is set. `--stdout` prints them instead;
  don't use it in CI.

**Entry points:**

| Import          | What it provides                                       |
| --------------- | ------------------------------------------------------ |
| `.`             | the harness                                            |
| `./case`        | case definition and judging                            |
| `./aic`         | providers and `setTenantProvider`                      |
| `./profile`     | `pullProfile` and the profile store                    |
| `./diagnostics` | failure records, `runShowLog` and `loadProviderModule` |
| `./bindings`    | the bindings runtime                                   |
| `./runner`      | `RhinoRunner`                                          |

More detail lives in this repository's `docs/rhino-local-harness.md`, which is
not shipped with the package.

### Access-token modification scripts

A case runs a decision-node script unless it names another script context.
`context: "OAUTH2_ACCESS_TOKEN_MODIFICATION"` runs an OAuth2 access-token
modification script instead (the next-gen `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN`
engine). A case without `context` behaves exactly as before.

```ts
import { defineCase } from "@agiledigital/pingone-aic-script-tester/case";

defineCase({
  name: "stamps the owner claim",
  context: "OAUTH2_ACCESS_TOKEN_MODIFICATION",
  script,
  given: {
    engine: "next-gen",
    accessToken: { clientId: "widget-client", scope: ["read"] },
    identity: {
      attributes: {
        "com.forgerock.openam.oauth2provider.clientType": ["Confidential"],
      },
    },
    client: {
      allowedScopes: ["read", "write"],
      customProperties: { owner: "a" },
    },
    request: {
      headers: { "Content-Type": ["application/x-www-form-urlencoded"] },
    },
  },
  expect: { accessToken: { fields: { added: { owner: "a" } } } },
});
```

**Fixtures.** Every one is optional. `accessToken` is the token's starting
state (client, owner, grant type, realm, scope, audience, auth time, expiry,
custom `fields`, nonce, auth level, claims); by default it is a
`client_credentials` token for `test-client` in `/alpha`, valid for an hour,
whose custom fields are AM's `subname` and `expires_in`. `identity` is the
identity fixture (name, universal id, `exists`, attributes). Its persistence
kind comes from `accessToken.grantType`: `client_credentials` (the default)
is the client/agent; `password`, `authorization_code`, `refresh_token`, `token`
(implicit), device code and JWT bearer are the resource-owner user, and a token
exchange is what `accessToken.exchangeSubject` says. A fixture name or
universal id does not override the grant's kind. Other grants have unmeasured
persistence and `store()` raises `oauth2-token-unmeasured/identity.store()`
even if the script catches it. For a user write, seed e.g.
`accessToken: { grantType: "password", resourceOwnerId: "user-1" }` and
`identity: { name: "user-1", attributes: { description: ["baseline"] } }`.
`client` supplies `clientProperties`. `scopes` overrides the `scopes` binding,
which otherwise holds the token's scope. `request` supplies `requestProperties`
with params, headers and the request URI.

**Assertions.** `expect.accessToken` judges the token after the script:
`fields` and `responseFields` (added/changed/removed, as for state buckets),
`scope` (compared as a set), `expiryTime`, `nonce`, `authLevel`, `claims`,
`act`, `mayAct` and `permissions` (each a value or a matcher), and `issued`.
`aud` is a field on that map. It starts as the client id when the audience has
one element (the default), as the audience array when it has several, and
absent when the audience is empty. `setField("aud", value)` sets a string or an
array of strings, and `null` removes the claim. Declare that change
in `fields`. `getAudience()` reads the claim back (a string is a one-element
list, an array is its elements, a missing claim is empty). `getCustomFields()`
does not list `aud`. There is no `removeField`.
Any change the case does not declare fails the verdict, as every other channel
does, unless `allowUndeclared: { accessToken: true }`. `issued` defaults to
`true`. A script can return normally and still leave AM unable to issue the
token: measured, `accessToken.removeScopes()` makes the token
endpoint answer 500 with `Cannot invoke "java.util.Collection.size()" because
"c" is null`. Such a run reports that refusal; declare `issued: false` to
expect it. An uncaught throw fails the run with `CaseRunError`, as AM fails the
token request. `expect.outcome` and `outcomes` are refused: this script decides
nothing. `logs`, `http` and `openidm` are judged as usual.

`expect.identityWrites` judges successful user `store()` calls (one entry per
attribute). Client/agent `setAttribute("description", ["example"])` returns
`undefined`, but `store()` throws a catchable `JavaException` naming
`ScriptedIdentityScriptWrapper$IdentityUpdateException` and the Agents plugin
failure. It records no writes and leaves reads unchanged. A caught error allows
issuance (`expect.accessToken.issued: true`); an uncaught error fails the run
with `CaseRunError`, matching AM's HTTP 500 with no token. `issued: false`
asserts a script that completed but left a token refusal; use a rejected-run
assertion for an uncaught exception. A test expecting the agent write to succeed
now fails. User persistence was measured on 2026-11-14 and rechecked alongside
the agent failure on 2026-11-15; see `docs/api/12-script-bindings-matrix.md`.

**Bindings.** Only measured members are emulated (2026-08-27 and 2026-11-10,
`docs/api/12-script-bindings-matrix.md`). `session` is bound for
`grantType: "authorization_code"` only; `accessToken.sessionProperties` gives its
properties, as strings, and `expect.sessionProperties` judges what
`setProperty` changes. On any other grant reading it is a `ReferenceError`.
Decision-node bindings such as `nodeState`, `action` and `callbacksBuilder` are
not defined. Every member
nobody measured raises a harness fault, `oauth2-token-unmeasured/<binding>.<member>`,
which fails the run and is tallied. `docs/rhino-local-gaps.md` lists what is
approximated.

A token-context case runs locally only: the AIC lane wraps its subject in a
journey, which can run only a decision-node script, so it reports the case as
unsupported rather than run it.

The types are exported from `./case`: `AccessTokenCaseInit` (what
`defineCase` accepts for this context), `AccessTokenSeed`, `IdentitySeed`,
`ClientSeed`, `TokenRequestSeed`, `AccessTokenExpect` and the recorded
`AccessTokenEffect`. Types for the script itself are the `aic` script
workspace's `oauth2-access-token.d.ts` and `oauth2-access-token-ng.d.ts`.

### OIDC claims scripts

`context: "OIDC_CLAIMS"` runs an OIDC claims script (next-gen,
`OIDC_CLAIMS_NEXT_GEN`). The script's
result is its **completion value**, the value of its last expression, as AM
reads it: `({ values: { … }, compositeScopes: { … } })`, with
`compositeScopes` optional.

```ts
defineCase({
  name: "adds the mail claim",
  context: "OIDC_CLAIMS",
  script, // ...; ({ values: { mail: String(identity.getAttributeValues("mail")[0]) } });
  given: {
    engine: "next-gen",
    identity: { name: "user-1", attributes: { mail: ["user@example.com"] } },
    scopes: ["openid", "email"],
  },
  expect: { oidc: { userinfo: { mail: "user@example.com" } } },
});
```

**Fixtures.** Every one is optional. `identity` is the user (name, universal
id, `exists`, attributes); the name defaults to `rhino-local-user`. `scopes`
defaults to `["openid"]`. `client` is what `clientProperties` reports. `request` is `requestProperties`. By default it is a
password-grant token request, with AM's filtering applied: no `password` and
no `client_secret`. To model the userinfo endpoint, which runs the same script
a second time, give the userinfo URI with empty params. `oidc` holds the
`claims` binding's seed (`sub` and `subname`, both defaulting to the identity's
name) and `claimsLocales`. `oidc.sessionProperties` holds the properties of the
session behind an authorization-code exchange, as strings. Giving it makes the
default request a code exchange, the one grant whose script has `session`; on
any other `grant_type`, `session` is unbound.

**Assertions.** `expect.oidc` judges what AM would emit:

- `userinfo`: the userinfo body, which is the returned values verbatim, nulls
  included.
- `idToken`: the id token's script claims. These are the values with nulls
  dropped, under AM's subject rule: when the values hold `sub`, the token takes
  `sub` and `subname` from them; otherwise the seed's `sub` and `subname` win.
  A value for a claim AM writes itself (`aud`, `iss`, …) is left out, as with
  an empty `overrideableOIDCClaims`; `JourneyEmulator` applies a client's list.
- `compositeScopes`: as returned.
- `issued`: defaults to `true`.

Any of the first three can be a value or a matcher. A non-empty userinfo body
or composite-scopes map that the case does not declare fails the verdict
unless `allowUndeclared: { oidc: true }` is set. The id token is never called
undeclared, because it is derived from the values.

An uncaught throw fails the run with
`CaseRunError`. A completion value of `undefined`, or an object without
`values`, is a 200 with no script claims. A refused token request (an empty
`sub`, a `jti` that is not a string) is recorded;
declare `issued: false` to expect it.
`expect.outcome` is refused.

`identity.store()` records `expect.identityWrites`, one per attribute, as
described under
[identity writes](#breaking-change-access-token-identity-persistence-follows-the-grant);
`session.setProperty` changes show in the `expect.sessionProperties` diff. Either
fails the verdict when the case does not declare it.

**Bindings.** Only measured members are emulated (2026-11-10,
`docs/api/12-script-bindings-matrix.md`):

- `claims` is a JS-friendly map: its keys enumerate, `===`
  works, and `get`/`put`/`remove`/`containsKey` are available. Changing it
  changes nothing unless the script returns it.
- `accessToken` and the decision-node bindings are not bound.

Every unmeasured member raises the harness fault
`oidc-claims-unmeasured/<binding>.<member>`. So does returning a claim AM
writes for some requests only (`nonce`, `s_hash`, …) and deleting a key of next-gen `claims`
(which AIC refuses quietly).

An OIDC case runs locally only. The types are exported from `./case`:
`OidcClaimsCaseInit`, `OidcClaimsSeed`, `OidcClaimsExpect` and the recorded
`OidcClaimsEffect`.

### Social login scripts: the provider's transform and the handler node's

Two contexts cover the two scripts a social login runs (both next-gen). Each
script's result is its **completion value**, a map.

- `context: "SOCIAL_IDP_PROFILE_TRANSFORMATION"` is a social identity provider's
  `transform` (`SOCIAL_IDP_PROFILE_TRANSFORMATION_NEXT_GEN`): `rawProfile` in, the
  normalised profile out.
- `context: "SOCIAL_PROVIDER_HANDLER_NODE"` is the script on
  `SocialProviderHandlerNodeV2`: `normalizedProfile` in, the node's
  `objectAttributes` out.

```ts
defineCase({
  name: "maps the provider's subject",
  context: "SOCIAL_IDP_PROFILE_TRANSFORMATION",
  script, // ...; ({ id: rawProfile.sub, mail: rawProfile.get("email") });
  given: {
    socialIdp: {
      selectedIdp: "my-idp",
      rawProfile: { sub: "abc", email: "user@example.com" },
    },
  },
  expect: { socialIdp: { profile: { id: "abc", mail: "user@example.com" } } },
});

defineCase({
  name: "builds the managed user",
  context: "SOCIAL_PROVIDER_HANDLER_NODE",
  script, // ...; ({ mail: normalizedProfile.mail });
  given: {
    socialIdp: {
      normalizedProfile: { id: "abc", mail: "user@example.com" },
      normalizedProfileType: "object",
    },
  },
  expect: { socialIdp: { profile: { mail: "user@example.com" } } },
});
```

**Fixtures.** `socialIdp.rawProfile` is the provider's profile (default `{}`).
The handler's case needs `socialIdp.normalizedProfile` and
`normalizedProfileType`: `"object"` when a next-gen transform returned a script
object, `"map"` when it returned `rawProfile` itself or is a legacy script. AIC
hands over a plain object in the first case and a Java map in the second, and a
script that calls `normalizedProfile.get(…)` works only with the map.
`socialIdp.selectedIdp` is the provider's name (default `rhino-local-idp`).
`requestHeaders`, `requestParameters`, `cookieName` and `loggerScriptId` are
accepted too.

**Node state.** On AIC either script's `nodeState` sees only `selectedIdp` and
`expectProfileInformation`. A case that seeds any other key in `sharedState` or
`transientState` (`claims_set`, `id_token`, `access_token`, …) is refused, naming
the key. A key the script puts persists for later nodes and is judged through
`expect.sharedState` / `expect.transientState`, fail-closed, but the script
cannot read it back.

**Assertions.** `expect.socialIdp.profile` is the map the script returned, as a
value or a matcher. A returned map the case does not declare fails the verdict
unless `allowUndeclared: { socialIdp: true }`. Numbers reach the node as doubles
(`4` arrives as `4.0`), which JSON cannot tell apart, and `undefined` arrives as
`null`. When the script evaluates to anything but a map, AM fails the journey
with 401 Login failure. So it does when the handler returns a `userName` that is
a script array or a number, an `aliasList` that is a string or a Java list, or puts
`objectAttributes` in the node state itself. The run records that refusal;
declare `accepted: false` to expect it. An uncaught throw fails the run with
`CaseRunError`, as it fails the journey. `expect.outcome` is refused.

**Bindings** (`docs/api/12-script-bindings-matrix.md`):

- `rawProfile`, and a `normalizedProfile` of type `"map"`, are Java maps. A
  missing key reads `undefined` by dot and `null` by `get`; an array inside is a
  Java list (`Array.isArray` is false; no `map`, `filter` or `includes`) and an
  object a Java map. `JSON.parse(JSON.stringify(rawProfile))` is a plain copy
  with every type kept.
- `nodeState.keys()` fails with AIC's class-shutter error. `httpClient`,
  `openidm`, `secrets`, `utils`, `require` and the other next-gen shared bindings
  are the decision node's.
- `sharedState`, `transientState`, `callbacks`, `action`, `outcome`,
  `existingSession` and the other hook's profile are not bound.

An unmeasured member raises `social-idp-unmeasured/<binding>.<member>` or
`social-handler-unmeasured/…`, and so does a result of any other kind.

A social case runs locally only. The types are exported from `./case`:
`SocialIdpCaseInit`, `SocialIdpSeed`, `SocialIdpExpect` and the recorded
`SocialIdpEffect`.

### Config provider node scripts

`context: "CONFIG_PROVIDER_NODE"` runs a Configuration Provider node's
script (next-gen, `CONFIG_PROVIDER_NODE_NEXT_GEN`). The script builds the configuration of the
node the Configuration Provider wraps. AM reads its **`config` global** after
the script ends: a plain object. A script that only evaluates to a map is refused.

```ts
defineCase({
  name: "greets by name",
  context: "CONFIG_PROVIDER_NODE",
  script, // config = { message: { en: "Hello " + nodeState.get("username") } };
  given: { engine: "next-gen", sharedState: { username: "ada" } },
  expect: { configProvider: { config: { message: { en: "Hello ada" } } } },
});
```

**Fixtures.** The node state comes from `sharedState` / `transientState`, as
on the decision node. `requestHeaders`, `requestParameters`, `cookieName` and
`loggerScriptId` are accepted too.

**Assertions.** `expect.configProvider.config` is the map the wrapped node is
configured from, as a value or a matcher. How the wrapped node reads it is
that node's business and is not emulated. A map the case does not declare
fails the verdict unless `allowUndeclared: { configProvider: true }`. Numbers
reach the node as doubles (`42` arrives as `42.0`), which JSON cannot tell
apart. An `undefined` property arrives as `null`. If `config` is never
assigned, or is `undefined`, `null`, a string, a number, a boolean, an array
or a function, AM fails the journey with HTTP 500 ("Script must set 'config'
to a Map."). The run records that refusal; declare `accepted: false` to
expect it. An uncaught throw fails the run with `CaseRunError`, as it fails
the journey. Node-state writes (`nodeState.putShared`/`putTransient`) persist
to later nodes and are judged through `expect.sharedState` /
`expect.transientState`, fail-closed. `expect.outcome` is refused: the
wrapped node decides the outcome.

**Bindings.** Only measured members are emulated (2026-11-10,
`docs/api/12-script-bindings-matrix.md`):

- **Next-gen** binds the decision node's bindings except `sharedState`,
  `transientState` and `outcome`. `nodeState.keys()` fails with AIC's
  class-shutter error. `callbacks.isEmpty()` is `true`,
  `callbacksBuilder.textOutputCallback(type, message)` is accepted and adds
  nothing to what the wrapped node shows, and `action.goTo(name)` is accepted
  and routes nothing. Every other member of those three raises a harness
  fault.
- `identity`, `session` and `cacheManager` are not bound.
  `existingSession` is a `ReferenceError` on a request without a session
  cookie, although the descriptor lists it; with one it was not
  measured, so `given.existingSession` is refused.
  `requestHeaders.get(name)` and `requestParameters.get(name)` are Java lists
  (`[v1]`), and `null` for an absent name.

A value inside `config` of any kind not measured raises the harness fault
`config-provider-unmeasured/config.<path>`. Every other unmeasured member
raises `config-provider-unmeasured/<binding>.<member>`.

AM runs the script again on every request that reaches the node, including
the one that submits the wrapped node's callbacks. One case is one
invocation; the re-run, in which transient state is gone and next-gen node
state objects come back as Java maps, is not emulated.

A config provider case runs locally only. The types are exported from
`./case`: `ConfigProviderCaseInit`, `ConfigProviderExpect` and the recorded
`ConfigProviderEffect`.

### OAuth2 validate scope scripts

`context: "OAUTH2_VALIDATE_SCOPE"` runs an OAuth2 client's validate scope
script (next-gen, `OAUTH2_VALIDATE_SCOPE_NEXT_GEN`). AM runs the script's body, then calls its
global **`validateAccessTokenScope()`** with no arguments and grants **exactly
the list it returns**: AM does not intersect it with the request, so a script
can widen a grant, even with a scope the client does not hold.

```ts
defineCase({
  name: "drops the admin scope",
  context: "OAUTH2_VALIDATE_SCOPE",
  script, // function validateAccessTokenScope() { return Array.prototype.slice.call(requestedScopes).filter(function (s) { return s !== "admin"; }); }
  given: {
    engine: "next-gen",
    validateScope: { requested: ["read", "admin"], allowed: ["read", "admin"] },
  },
  expect: { validateScope: { granted: ["read"] } },
});
```

**Fixtures.** `given.validateScope` seeds `requested`, `allowed`,
`available` (next-gen only; defaults to `allowed`) and `defaults`, each a list
of scope strings (default `[]`). `client` and `request` seed next-gen's
`clientProperties` and `requestProperties`, as for access-token modification;
the default request is a `client_credentials` token request whose `scope`
parameter is `requested`. `loggerScriptId` and `cookieName` are accepted too.

**Assertions.** `expect.validateScope.granted` is the granted scopes, compared
as a set (AM removes duplicates). A grant the case does not declare fails the
verdict unless `allowUndeclared: { validateScope: true }`. AM issues no token
when the function returns `[]`, `null` or `undefined` (HTTP 403, "The user has
declined authorization"), a string or a plain object (HTTP 500), or a list
holding a number (HTTP 500, a `Double` cast), or when there is no
`validateAccessTokenScope` function at all (HTTP 500). The run records those
refusals; declare `accepted: false` to expect one. `scopeValidatorHelper.throwInvalidScope(message)` is AM's invalid-scope denial
(HTTP 400 with `message` as the `error_description`, verbatim); declare it as
`invalidScope: "<message>"`. Any other uncaught throw fails the run with
`CaseRunError`, as it fails the token request with HTTP 500. A denial the
script catches itself denies nothing.

**Bindings.** Only measured members are emulated (2026-11-10,
`docs/api/12-script-bindings-matrix.md`):

- `requestedScopes`, `allowedScopes`, `availableScopes`
  and `defaultScopes` as Java lists (`[object JavaList]`) of JS strings:
  `length`, `size()`, `[i]`, `contains()`, `indexOf()`, `isEmpty()`,
  `forEach()`, `toArray()` (not a JS array), `JSON.stringify`,
  `[].concat(v)` and `Array.prototype.slice.call(v)` answer, and so does
  `add()` on `requestedScopes` and `allowedScopes`; `iterator()` is AIC's
  class-shutter error. It also binds `scopeValidatorHelper`
  (`throwInvalidScope`, and `inheritAccessTokenScopesOnRefresh()`, which
  returns `undefined`), `identity` (on a `client_credentials` grant
  `exists()` is `false` and `getName()` throws), `requestProperties`,
  `clientProperties`, `logger`, `httpClient`, `secrets`, `systemEnv`,
  `realm`, `scriptName`, `cookieName`, `openidm`, `utils`, `emailService`,
  `jwtAssertion`, `jwtValidator`, `policy` and `require`.
- Not bound: the request maps, node state, callbacks, `session`
  or `existingSession`.

A returned value of a kind not measured raises the harness fault
`oauth2-validate-scope-unmeasured/validateAccessTokenScope()`. Every other
unmeasured member raises `oauth2-validate-scope-unmeasured/<binding>.<member>`.

One case is one access-token request. AM's other entry points
(`validateRefreshTokenScope`, `validateAuthorizationScope`, …) were not
measured and are never called.

A validate scope case runs locally only. The types are exported from
`./case`: `ValidateScopeCaseInit`, `ValidateScopeSeed`, `ValidateScopeExpect`
and the recorded `ValidateScopeEffect`.

### OAuth2 may act scripts

`context: "OAUTH2_MAY_ACT"` runs an OAuth2 client's may-act script, on either
(next-gen, `OAUTH2_MAY_ACT_NEXT_GEN`).
AM runs the script's body and then, if it did not throw, stamps `may_act` and
`act` from what the script stored on `token`. The body's return value is
ignored. A script that throws is HTTP 500 (`Error running may_act script`) and a
claim set earlier in that script is discarded.

```ts
defineCase({
  name: "names the actor",
  context: "OAUTH2_MAY_ACT",
  script, // next-gen: token.setMayAct({ client_id: "actor" })
  given: {
    engine: "next-gen",
    client: { clientId: "subject-client" },
    scopes: ["read"],
  },
  expect: { mayAct: { mayAct: { client_id: "actor" }, scope: ["read"] } },
});
```

**Fixtures.** There is no `given.mayAct`. `client`, `scopes`, `request`,
`identity` and `accessToken` seed the same bindings as access-token
modification, but a may-act `accessToken` accepts only `clientId`, `grantType`
(`"client_credentials"` only), `realm`, `scope` and `fields.expires_in`. Any
other token member, any other field, and `request.params.grant_type` other than
`["client_credentials"]` are rejected: this context was measured only for that
grant, and an unread member would otherwise be a fixture the script never sees.
`loggerScriptId` and `cookieName` are accepted too. The default request is a
`client_credentials` token request. `scopes` defaults to `accessToken.scope`, or
`[]`. `expires_in` defaults to `3600`.

**Assertions.** `expect.mayAct.mayAct` is the `may_act` claim and
`expect.mayAct.act` is the `act` claim. A key present with the value `null`
means the claim was JSON null; omitting the key means the claim was absent.
On this context `token.setMayAct(null)` writes
JSON null.
A claim the case does not declare fails the verdict unless
`allowUndeclared: { mayAct: true }`. `scope` is the issued token's scopes,
compared as a set; it defaults to the request's scopes. `issued: false` expects no token (HTTP 500) and
cannot be combined with `mayAct`, `act` or `scope`. `refusal` is the
`error_description`. A `Date` stored as a direct property of the claim does not
throw inside the script; AM then fails the write with its Jackson message, which
`refusal` can name. Any other uncaught throw fails the run with `CaseRunError`.

**Bindings.** Only measured members are emulated (2026-11-10,
`docs/api/12-script-bindings-matrix.md`):

- `token` has five methods: `getField`, `getAct`, `getMayAct`,
  `setAct` and `setMayAct`. `setMayAct` and `setAct` take one plain object,
  stored by reference, or `null` (JSON null). A string, number, boolean or a
  second argument is `Can't find method`; a function or an array, where a map is
  required, is the recorded `InternalError`. `getField("scope")` is the class
  shutter's refusal of `java.util.TreeSet`. `scopes` is a Java list of JS
  strings. `identity.exists()` is `true` and `getName()` is the client id on a
  `client_credentials` grant. `requestProperties` and `clientProperties` are the
  same maps as access-token modification. The decision-node host bindings
  (`httpClient`, `openidm`, `require`, …) stay bound. `session` is not bound.
  `cookieName` is a string; the capture records the type, not the value.

An unmeasured member raises `oauth2-may-act-unmeasured/<binding>.<member>`.

One case is one client-credentials access-token request. The journey emulator runs both may-act
scripts on a code exchange and a refresh ("Exchanging the session for tokens"). Token exchange was not
measured.

A may-act case runs locally only. The types are exported from `./case`:
`MayActCaseInit`, `MayActExpect` and the recorded `MayActEffect`.

### SAML2 NameID mapper scripts

`context: "SAML2_NAMEID_MAPPER"` runs the remote service provider's NameID
mapper (next-gen). The assertion's NameID text is the script's completion
value when that value is a nonempty string. A completion of `undefined` fails SSO with
`Could not generate NameID`. A thrown script fails the run (`CaseRunError`)
and the message contains the thrown value. Measured 2026-11-14
(`docs/api/12-script-bindings-matrix.md`).

```ts
defineCase({
  name: "returns a stable NameID",
  context: "SAML2_NAMEID_MAPPER",
  script, // next-gen: the last expression is the NameID text
  given: {
    identity: {
      name: "subject-id",
      attributes: { mail: ["user@example.com"] },
    },
  },
  expect: { nameId: { value: "user@example.com" } },
});
```

**Fixtures.** `given.nameId` seeds `format` (default the email URN
`urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress`), `remoteEntityId`
(default `http://localhost/sp`), `hostedEntityId` (default
`https://idp.example.com`) and `mappedValue`. `identity` seeds `name`
(default `"subject"`), `exists` (default `true`) and `attributes`. The only
attribute the measurement read is one `mail` string, so the context-specific
`NameIdIdentitySeed` type accepts only `attributes: { mail: [string] }` and
omits `universalId`. Other attributes and mail cardinalities are rejected
at validation too. `mappedValue` defaults to that mail string. `loggerScriptId` and `cookieName` are accepted
too. `realm` defaults to `"/alpha"`.

**Assertions.** `expect.nameId.value` is the NameID text. Omitting it on a
success is a mismatch unless `allowUndeclared: { nameId: true }`. `format` is
compared only when declared. `accepted: false` expects the measured void
failure and cannot be combined with `value`; `refusal` then names the text
(`Could not generate NameID` on a completion of `undefined`), and omitting
`refusal` is a mismatch unless `allowUndeclared.nameId` is set.

**Bindings.** Only measured members are emulated (2026-11-14):

- `nameIDScriptHelper.getNameIDValue()` returns `mappedValue` (the mail
  string in the measured email-format case). `getNameIDFromSession()` returns
  `null`. `shouldPersistNameIDFormat()` returns `false`. All three calls fault
  outside the measured email format.
  `createNameIdentifier` is present and calling it faults. The
  `NAMEID_FORMAT_*` constants were not read in the live probe, so a
  read faults. Unmeasured helper member reads fault, including capability
  checks with `typeof`; the names measured as `undefined` still return it
  (`class`, `equals`, `getClass`, `hashCode`, `notify`, `notifyAll`, `toString`,
  `wait`, `nameIDFromSession` and `nameIDValue`).
- `identity.exists()` and `identity.getName()` answer the fixture.
  `getName()` in the measured SSO was the managed object's `_id`, not the
  userName. `getAttributeValues("mail")` is a list of that one string.
  `store`, `setAttribute`, `addAttribute` and `getUniversalId` fault, as do
  unmeasured member reads such as `typeof identity.getAttributes`.
- `nameIDFormat`, `remoteEntityId` and `hostedEntityId` are the seeded
  strings. Assigning to `nameIDFormat` faults, including assignment of the
  current value or an assignment whose exception the script catches.
  `session` is an object; no member of it was read.
  `logger.getName()` is
  `scripts.SAML2_NAMEID_MAPPER.<script id>.(<script name>)`.

An unmeasured member or a completion other than a nonempty string or `undefined`
raises `saml2-nameid-mapper-unmeasured/<binding>.<member>`.

A NameID mapper case runs locally only. The types are exported from `./case`:
`NameIdCaseInit`, `NameIdIdentitySeed`, `NameIdSeed`, `NameIdExpect` and the
recorded `NameIdEffect`.

### Library scripts

`context: "LIBRARY"` calls an export of a next-gen library script directly.
The case's `script` is the library body. The harness `require()`s it through the
same loader a decision node uses and calls `given.library.export` with
`given.library.args` (default `[]`). The call is a method call, so `this` is the
object `require()` returned.

```ts
defineCase({
  name: "echoes its argument",
  context: "LIBRARY",
  script, // exports.echo = function (v) { return v; };
  given: { library: { export: "echo", args: [{ n: 1 }] } },
  expect: { returns: { status: "returned", value: { n: 1 } } },
});
```

**Assertions.** `expect.returns` is fail-closed. Omitting it requires the export
to return `undefined` and not throw, unless
`allowUndeclared: { returns: true }`. A returned JSON value is `value`. A
returned `undefined` is `undefined: true` (JSON `null` is a different result).
Declare exactly one of those. A throw is `status: "thrown"` with `type`
(`typeof` of the thrown value), `name` (`""` for a thrown string) and `message`
(`String(error)`, so `new Error("x")` is `"Error: x"`). `phase` is `"export"`
(the default) or `"module"` when the library body throws while it loads, before
the export is called. A status mismatch does not also compare the other fields.

An argument of `undefined` is not a JSON value, so `args` cannot express one. A
returned value is admitted only when it is JSON, nested `null` included, or
top-level `undefined`. A function, a cycle, a nested `undefined`, a non-finite
number (including `-0`), a `Date`, an `Error`, a Java object, or anything else
JSON would drop or rewrite is the harness fault `library-unmeasured/return`.
`JSON.stringify` succeeding is not that check.

**Bindings.** Measured 2026-11-11 (`docs/api/12-script-bindings-matrix.md`).
Inside the library, at module scope and inside the export, the same names are
bound. Present: `require`, `JavaImporter`, `exports`, `module`, `logger`,
`httpClient`, `openidm`, `secrets`, `systemEnv`, `utils`, `emailService`,
`jwtAssertion`, `jwtValidator`, `policy`, `realm`, `scriptName` and
`cookieName`. The caller's own bindings (`nodeState`, `accessToken`, `scopes`,
…) are not. `scriptName` and `logger.getName()` are the caller's, including
inside a nested `require()`. A caller variable named `logger` does not replace
the library's `logger`: `var logger = require(lib).load(); logger.info(...)`
logs once, through that logger. `logger.getName()` is
`scripts.<caller context>.<script id>.(<script name>)`. `systemEnv.getProperty`
of a missing key is `null`. `utils.base64.encode` and `openidm.read` of a
missing id behave as they do for a decision node.

`given.library.callerContext` selects that logger segment and that caller's
class shutter. The default is `AUTHENTICATION_TREE_DECISION_NODE`, where
`new java.util.HashSet()` constructs (`"ok-1"`). The other measured callers are
`OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN`, `OAUTH2_VALIDATE_SCOPE_NEXT_GEN`,
`OAUTH2_MAY_ACT_NEXT_GEN` and `OAUTH2_EVALUATE_SCOPE_NEXT_GEN`. Each of those
refuses `HashSet` (the captures record `"err"`). The refusal message was not
captured; the runner uses that caller's allow-list, so the error is the class
shutter's. `logger.getName()` was measured with no arguments. Any other count is
`library-unmeasured/logger.getName(…)`. `realm`, `scriptName`, `loggerScriptId`
and `cookieName` seed the same values the caller would have had.

`emailService`, `jwtAssertion`, `jwtValidator` and `policy` were present and
none of their methods was called. Each function member is
`library-unmeasured/<binding>.<member>`. `String(binding)` and
`JSON.stringify(binding)` were not measured either:
`library-unmeasured/String(<binding>)` and
`library-unmeasured/JSON.stringify(<binding>)`. `logger`, `httpClient`,
`openidm`, `secrets`, `systemEnv` and `utils` keep the decision-node harness:
the probe called `logger.getName`, `systemEnv.getProperty`,
`utils.base64.encode` and `openidm.read`. Shared channels (`logs`, `http`,
`openidm`) are judged as elsewhere.

A library case runs locally only. The types are exported from `./case`:
`LibraryCaseInit`, `LibrarySeed`, `LibraryExpect`, `LibraryCallerContext`,
`LIBRARY_CALLER_CONTEXTS` and the recorded `LibraryEffect`.

### Phase timing

To see where a suite's time goes, set `AIC_SCRIPT_TESTER_TIMING` to a file and
summarise it afterwards:

```sh
AIC_SCRIPT_TESTER_TIMING=timing.jsonl npx vitest run
npx aic-script-tester-timing timing.jsonl        # --json for machine output
npx aic-script-tester-timing --share timing.jsonl  # names replaced by hashes
```

The summary's first line, and `harness` in `--json`, is the same build identity
the fault tally prints.

Timing rows include JVM startups, transport borrows and eval jobs. A
`borrow` row counts a pooled transport that became ready, one per lane.
Overlapping `useLease` calls that use an already open transport do not add
another row. When a later file opens a fresh connection to the same JVM,
its borrow row has the same `jvmId`. Use that ID to join pooled `spawn`,
`borrow` and `pool-discard` rows. Each of these, and each job row, names its test file in `file`: a
pooled `spawn` the file it was started for, a `pool-discard` the last file to hold
the JVM. A launch that fails before the ready
line can have a discard row without a spawn row.

A job row carries the bytes written (`lineBytes`), the source text shipped with it
(`sourceBytes`, `sourcesShipped`), `stringifyMs`, `roundTripMs` and
`transportMs`, and the JVM's own phases under `jvm`: reader decode, setup,
prelude, preamble (where the seed is parsed) and subject compile and exec,
library compile and load, harvest, host-call wait, and compile-cache hits and
misses. A phase that threw or timed out still reports its time.

Subject execution breaks down further. `moduleBodyMs` is the time library
module bodies ran (a body runs when a script first requires it, inside subject
execution), and `moduleBodies` gives each library its own share, less the
libraries it required in turn. `harvestMs` is collecting the case's result.
`subjectOwnMs` is what is left: the script's own work and the bindings it
called. `libraryLoaderExecMs` is only creating each module's loader function,
not running its body.

`outcome` is the script's own outcome, so a script that caught a harness
refusal reads `"ok"`; `emulationFault` says whether the run failed the fault
audit, and `faultIds` names the faults. A `defineCase` or `validateCase`
refusal is a job row with its fault id too, though no JVM ran. `runCase`
validates through that same call, so one refusal is one row.

The summary counts the JVMs the pool dropped, by reason, and the spawns made
outside it, and lists the test files behind both: a file there with a spawn of its
own calls `RhinoRunner.spawn()`, or runs with the pool off. It adds a table of
module-body time per library and of JVM time per test source. `--share` replaces
every library id, source name and test file with a salted
hash, so the summary can be sent to someone outside the project; the salt is
random unless you pass `--salt=<text>`, which makes two summaries comparable.
Timing is off unless the variable is set, and it never changes a response or a
lane comparison. `src/timing.ts` documents every field.

### Vitest settings for a fast suite

Vitest's default isolation re-evaluates every module in every test file. One
client suite of 97 files evaluated 117 modules 666 times under it, and took
58 s; with `isolate: false` it took 26 s (client measurement, Node 24 and
Java 25 on 4 cores). Both settings are supported: the readiness suite runs the
`forks` and `threads` pools with isolation on and off.

```ts
// vitest.config.ts
export default defineConfig({
  test: {
    isolate: false,
    maxWorkers: 3, // see below
    setupFiles: ["@agiledigital/pingone-aic-script-tester/vitest-setup"],
    runner: "@agiledigital/pingone-aic-script-tester/vitest-runner",
    reporters: [
      "default",
      "@agiledigital/pingone-aic-script-tester/vitest-reporter",
    ],
  },
});
```

With `isolate: false`, module-level state in a test file or a setup module
carries into the next file on the same worker, so keep fixtures inside
`defineSuite` and `useLease`. In watch mode the fault tally also spans reruns
(above).

Each Vitest worker borrows one warm JVM from the pool, and in that client's
suite the Node workers were idle 81–83% of the time, waiting on Java. A worker
beyond the core count therefore adds a JVM competing for the same CPUs; they
ran 3 workers on 4 cores. The best number for another machine is not measured
here: try one or two values with phase timing on.

A suite on the local lane does not load the tenant lane's modules; they load
in `beforeAll` only for a suite given `aicWhenEnabled(...)` options with
`AIC_SCRIPT_TESTER_AIC=1` set. That halves the package entry's import time
(63 ms to 33 ms here), which counts once per worker with `isolate: false` and
once per file without it.

## JVM runner client

`src/runner.ts` chooses the JVMs a caller gets, and `src/jvm-process.ts` launches
each one and speaks line-delimited JSON to it. Java 25 comes from
`AIC_SCRIPT_TESTER_JAVA_HOME` or `JAVA_HOME` (`shell.nix` provides
`temurin-bin-25`).
`AIC_SCRIPT_TESTER_JVM` selects `host` (default), `container`, or `both`; the latter
lanes require Docker and the reference JVM image. The cache defaults to
`~/.cache/aic-script-tester`; `AIC_SCRIPT_TESTER_CACHE` overrides it. Correlate by job `id`
— do not assume the JVM answers in order. A crashed JVM rejects every pending
job rather than hanging. `close()` ends stdin and waits for the process;
`afterAll` should call it.

**JVM reuse.** Under the package's Vitest reporter, `useLease` borrows its JVM
from a pool the reporter keeps in the main Vitest process, so a worker runs
every file it is given on one JVM rather than starting one per file. The pool
keeps one JVM per worker and per lane (two with `AIC_SCRIPT_TESTER_JVM=both`)
for compatible `useLease` calls, including overlapping leases in nested or
concurrent suites. When a lease closes while others still hold the same JVM,
it lets its jobs finish within the teardown deadline and then cancels any
that remain. The last lease waits up to two seconds for cancellation
acknowledgements before returning the JVM and its warm caches to the pool.
A JVM that crashed, retired itself after a spawned thread survived cleanup,
or still has work running when it is returned is discarded.
Lower-level runner borrows stay exclusive by default because they can run
unshuttered jobs.

Runner readiness has a 60-second deadline. `useLease(suite, { spawnTimeoutMs })`
can raise it. Different limits affect sharing only while a JVM is starting.
Once validated, a JVM can be shared by otherwise compatible leases with any
readiness limit.

Vitest's `test.testTimeout` separately limits the whole test, including every
eval in a multi-pass journey. Slow machines can hit Vitest's default 5-second
limit while the JVM is still working, which can also trigger an outstanding-work
diagnostic. For slow or multi-pass suites, raise the limit in your existing
Vitest config:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
  },
});
```

Pending jobs report the JVM's exit code and signal when it dies. With phase
timing enabled, `pool-discard` rows record why a JVM was dropped, including
startup and return-check timeouts, active jobs, unshuttered work, and runner
build changes.

What reuse guarantees:

- **JavaScript state never crosses a case.** Every case runs in a fresh
  `initStandardObjects()` scope, and only compiled code is shared.
- **Java-level state crosses a file only on a JVM whose every job ran behind
  the class shutter, which hides the classes that could change it.** A script that can reach `java.lang.System`, `java.util.TimeZone` or
  `java.lang.Thread` can change the JVM itself (a default timezone, a system
  property, a thread it started), and a normal finish does not undo that. The
  next-gen decision-node shutter, which is on by default, hides all of those
  classes. Any job without it (`classShutter: false`,
  an IDM-engine script, or a raw `runner.eval` with no `classAllowList`) marks
  its JVM as not lendable, so the file that ran it gets a JVM to itself and the
  next file starts a new one, as it would with no pool.
- **Within one file, cases share a JVM, as they always have.** An unshuttered
  case can still leave Java-level state for a later case in the same file.

`test/harness/isolation.e2e.test.ts` and `pool-files.e2e.test.ts` pin these.

`useLease` borrows from the pool by itself. For the journey and IDM emulators,
which take a runner, use `useRunner()` in place of `RhinoRunner.spawn()`:

```ts
import { useRunner } from "@agiledigital/pingone-aic-script-tester";

const jvm = useRunner(); // at the top of the file, or in a describe

it("logs in", async () => {
  const idm = new IdmEmulator(idmConfig, jvm.runner);
  const journey = new JourneyEmulator(journeyConfig, jvm.runner, idm);
  // …
});
```

It closes the runner after the tests, and starts a JVM of its own when there is
no pool. Journey scripts run behind the class shutter, so files that run only
those pass one JVM along. A managed hook, endpoint or other IDM script does not,
and a file that runs one costs the next file a new JVM.

The pool runs in the main Vitest process, so it and the JVMs it launches read
**that** process's environment: set `AIC_SCRIPT_TESTER_JVM_POOL`,
`JAVA_TOOL_OPTIONS` and the like in the shell that runs Vitest, not in
`test.env`, which only reaches workers. Set `AIC_SCRIPT_TESTER_JVM_POOL=0` to
start a JVM per lease as before.

To profile the host JVMs with Java Flight Recorder, give Java an existing
output directory so each process writes its own recording:

```sh
recordings=$(mktemp -d)
JAVA_TOOL_OPTIONS="-Xlog:jfr+startup=warning:stderr -XX:StartFlightRecording=settings=profile,dumponexit=true,filename=$recordings" \
  node bench/run.ts --workers=4
```

Use `jfr summary` and `jfr print` to inspect the recordings. If the run also
compiles the runner, retain recordings for the Java command `Runner`. The
container lane uses its image's JVM settings.

Within a JVM, the case prelude (generated mocks, identity policy, runtime), the
preamble and each library body are compiled once and cached by content hash. Each
distinct prelude and library text crosses the pipe once per JVM, whichever lease, worker or file
sends it: the pool hands each lease the hashes earlier leases shipped. The
subject script is cached the same way, keyed by its text and its source name,
so the tests and callback steps of one script compile it once. A case therefore costs a few
milliseconds, plus executing the libraries it `require`s, however large the
library map. `node bench/run.ts [--workers=N]`, `node bench/micro.ts` and
`node bench/journey.ts [records]` (what a journey costs as the store grows)
measure this on invented fixtures.

Use `BENCH_SHAPE=single-read node bench/run.ts --workers=4` for the same test
layout with scalar records and one read per eval. The default workload
exercises repeated queries and relationship projection.

Job shape (open enough to carry later mock bindings):

- `source` / `sourceName` — author's script; `sourceName` is Rhino's source
  name, so a parse error names the author's file and line, not `<eval>`.
  It is part of the compile cache key. A suite passes one stable `sourceName`
  for every test and step; the test or step name is recorded on the timing
  row instead
- `engine` — `"am"` (default) or `"idm"`
- `globals` — AM JSON values placed in ENGINE_SCOPE Bindings
- `preamble` — evaluated first so concatenating mocks into `source` is not
  needed (that would shift line numbers)
- `prelude` — optional; evaluated before `preamble` and compiled once per JVM
  per distinct text. `preamble` continues its line numbers
- `preambleData` — optional string, visible to the preamble only as
  `__rhinoLocalPreambleData`; per-case data travels here rather than as a
  literal, which would make each case's preamble a new text to compile
- `libraries` — optional `require()` id → body, compiled once per JVM per
  distinct body. The runtime's `require` reads them; an undeclared id is
  still refused
- `timeoutMs` — per-job; AM's `Error("Interrupt.")` past the instruction
  observer. Omit for the runner's 10s harness default; `0` disables timeouts

Outcomes are machine-readable and distinct: `ok`, `compile_error`,
`runtime_error`, `timeout`.

### IDM scripts and re-entrant host calls

The IDM lane uses ES6 (200), compiled optimization level 9, the plain Rhino
feature set, and a Context locale of `en`. AM retains its interpreter and
`en-US` Context locale. `timeoutMs: 0` uses an actual plain `ContextFactory`
and observer threshold 0, matching the measured IDM configuration. Positive
timeouts enable instruction checks in compiled bytecode, including tight loops;
they also bound waits for host replies. Java code called by a script is outside
the instruction observer. Both engines run on the runner's Java 25 runtime;
the measured tenant IDM runtime uses Java 21.

Each IDM job has a fresh shell `Global` above a deferred binding scope. Named
bindings resolve; enumerating the global with `for (p in this)` fails the job
with an uncatchable Java `UnsupportedOperationException`. Fresh `Global`
initialization measured about 0.063 ms after warmup, so globals and standard
prototypes remain isolated per job.

```ts
import {
  HostCallError,
  RhinoRunner,
} from "@agiledigital/pingone-aic-script-tester/runner";

const runner = await RhinoRunner.spawn();
try {
  const response = await runner.eval(
    {
      engine: "idm",
      source: "object.label = openidm.read('managed/example/1').label; object",
      bindings: { object: {}, resourceName: "managed/example/1" },
      resourceNameBindings: ["resourceName"],
    },
    {
      onCall: async (call) => {
        // This may await runner.eval(...) to run a hook that itself calls out.
        if (call.method === "read") return { label: "example" };
        throw new HostCallError({
          class: "org.forgerock.json.resource.PermanentException",
          message: "example handler only supports read",
          code: 405,
          detail: {},
        });
      },
    },
  );
  // response.value is JSON; response.bindings includes mutations to seeded maps/lists.
} finally {
  await runner.close();
}
```

`bindings` supplies whichever top-level names the caller needs. Maps and lists
are Java-backed replicas: map own-property names/descriptors are empty even
though enumeration works, assigned objects become `HashMap`s, and lists pass
`Array.isArray` while direct `JSON.stringify(list)` produces indexed objects.
Map JSON serialization turns nested lists into arrays. `resourceNameBindings`
marks string-valued bindings to wrap as Java resource-name objects.

`openidm.read/create/update/patch/delete/query/action` emit host calls with
converted JSON arguments. Numeric-path metadata outside the user value preserves
NaN, infinities and negative zero in internal protocol frames, including nested
endpoint arguments/results; literal data fields cannot collide with the metadata.
This internal choice is labeled assumed because tenant special-number transfer
has not been measured. Endpoint HTTP output retains its measured serializer.
The emulator opts into `internalValues` for raw completions/bindings while the
ordinary runner's `value` remains endpoint wire output. Function arguments are dropped; a final query callback
runs on the JVM once per returned row, with `result` and `resultCount` removed
from the query completion. Resource routing, missing-resource behavior, query
validation, and storage policy belong to `onCall`; the experimental IDM core
below provides that handler. A job without `onCall` fails with a protocol diagnostic. A handler must return a JSON value (use `null` for no result).
Throw `HostCallError` to preserve a CREST class, message, numeric code, reason and detail;
the script receives a Rhino `JavaException` whose `message` names the CREST
class you named, with `javaException.getCode()`, `getReason()` and
`getDetail()`, including in joined shell `spawn` threads. `getClass()`
answers as the tenant's does for what was measured of it (`getName()`,
`getSimpleName()`, `getPackage().getName()`, `getSuperclass()`, `isInstance`;
docs/api/24; the superclass of every class a status gives, and of a cause's, but not of a class you
name yourself or of `DuplicateRelationshipException`, which fault). Its name is a Java string, so compare it with `==` or `String(…)`. `getCause()`
answers with the directory's exception, or the throw of the policy script, endpoint or hook that failed,
or `null`, as measured for each kind of failure (docs/api/24, "The cause of `e.javaException`" and "What a
script throws"). A hook read from a `file` has no measured name, so its throw's cause faults. A `HostCallError` says what its own is with
`cause`; without one, calling `getCause()` faults and `typeof` still gives `"function"`. `getDetail()` is AIC's
`JsonValue`, never `null`: test `getDetail().isNull()`, and read a member with `getDetail().get("a").asString()`
or `JSON.parse(String(getDetail()))`, since `getDetail().a` is `undefined` (docs/api/24, "The detail of
`e.javaException`"). Any other
member of `javaException` that is read, or an enumeration of them (`in` answers
`true` for a member that exists and `false` for one that does not), and what no probe read of a detail (setting or
listing its members, the string form of a string needing an escape or of an extreme number), faults
`idm-exception/unmeasured`, because the exception is not the CREST class it names. Ordinary handler errors
are internal emulation failures; use an explicit CREST HostCallError for a
catchable tenant failure.
Emulation failures (missing behavior, admission/protocol failures and harness
timeouts) carry structured `emulation` diagnostics and always fail the outer
job/request. On the pinned Rhino, feature 13 is off and the Java `Error`
used for these failures escapes script catches. Tenant CREST exceptions remain
catchable. Nested runner failures survive adapters that ignore their response;
policy and hook mappings preserve the same failure class. The asynchronous fatal
scope spans runner instances along a logical call chain. A job's sticky timeout
state includes host waits and instruction observers on joined shell threads;
`finally` returns and child-thread completion cannot erase a recorded failure.

IDM responses add `bindings`, ordered `logs` (`surface`, `level`, `message`,
`args`), and, on failure, `thrown`. `thrown.kind` distinguishes `object`, `error`,
`string`, `primitive`, `javaException` and raw `java` failures; `value`, `class`,
`code`, `message` and `detail` retain the information the emulator needs to apply
its hook/endpoint HTTP policy. A string-valued `code` stays a string. AM's
response shape is unchanged. IDM completion objects are returned as JSON;
undefined completions have `valueKind: "undefined"` and `value: null`.

`logger` and `console.log` append to `logs` without host calls. Shell `print`
writes to stderr to protect the protocol. `identityServer.getProperty` reads the
job's optional `properties` map, returning the supplied default for missing names
and recording `assumed: property <name> absent` in the response. `require`, `parseFilter`, `hash`,
`encrypt`, `isHashed`, `matches`, `decrypt`, and `isEncrypted` fail explicitly
with `rhino-local: <name> is not emulated yet`.

In the `both` lane, the primary runs first and invokes `onCall` once. The shadow
replays snapshots of the primary replies, checking method, arguments and sequence
as well as the final response. Extra, missing or different calls raise
`LaneDivergenceError`, even when the script catches the failure and returns the
same final value. Nested evaluations use the same policy. The primary transcript
is frozen when its response arrives. JVM responses name emitted host sequences
whose replies the worker never consumed; replay withholds those replies even
when a synchronous Node handler returned before Node read the timeout response.

The stdin reader dispatches jobs to worker threads and routes replies to waiting
calls; stdout writes are serialized. Jobs may complete in any order. IDs must
be unique among active jobs; sequence numbers start at 1 for each job.
Admission uses at most 128 job workers by default; excess jobs receive `protocol_error` immediately, including nested
evaluations. There is no queue that can deadlock behind blocked parent jobs.
`RhinoRunner.spawn({maxConcurrentJobs})` sets the limit. Capacity refusal on
either lane is reported as an emulation failure, not a script divergence.
A primary refusal is returned without admitting the job on the shadow.
Shutdown stops admission, keeps routing replies, and waits up to 5 seconds for
accepted jobs; remaining jobs receive `protocol_error` before the shutdown
acknowledgement and process exit. `shutdownWaitMs` sets that bound; client
public `close()` first drains accepted evaluations, including shadow replay,
while permitting their nested callbacks and replies. It then requests protocol
shutdown instead of closing stdin. Each phase is bounded by `shutdownWaitMs`;
process termination has one extra second of grace and a two-second SIGTERM bound.

Existing job/response records remain untagged. The new records are:

```jsonl
{"id":"outer","engine":"idm","source":"openidm.read('managed/example/1').label"}
{"type":"call","id":"outer","seq":1,"method":"read","args":["managed/example/1"]}
{"type":"reply","id":"outer","seq":1,"result":{"label":"example"}}
{"id":"outer","outcome":"ok","valueKind":"string","value":"example","error":null,"logs":[],"bindings":{}}
```

A failed call uses an error reply instead of `result`:

```jsonl
{
  "type": "reply",
  "id": "outer",
  "seq": 1,
  "error": {
    "class": "org.forgerock.json.resource.ForbiddenException",
    "message": "denied",
    "code": 403,
    "detail": {
      "policy": "example"
    }
  }
}
```

## Experimental IDM emulator core

`@agiledigital/pingone-aic-script-tester/experimental/idm` exports `IdmConfig`,
`readExportedIdm`, `IdmEmulator` and their REST/config types. The `experimental` in the path is the
contract: these types and results can change in any release.
The core has no dependency on a test framework.

```ts
import {
  IdmConfig,
  IdmEmulator,
} from "@agiledigital/pingone-aic-script-tester/experimental/idm";

const config = new IdmConfig({
  sync: { mappings: [] }, // required: the tenant's config/sync, or [] for none
  managed: {
    _id: "managed",
    objects: [
      {
        name: "widget",
        schema: { properties: { label: { type: "string" } } },
        onCreate: {
          type: "text/javascript",
          source: "object.label += '-created';",
        },
      },
    ],
  },
  endpoints: { example: { type: "text/javascript", source: "({ok:true});" } },
});
const idm = new IdmEmulator(config, runner);
const result = await idm.request({
  method: "POST",
  path: "managed/widget",
  query: { _action: "create" },
  body: { label: "sample" },
});
// result: {status:201, body:{_id, _rev, label:"sample-created"}, provenance:[...]}
const isolated = idm.fork(); // shares frozen config and runner; deep-copies state
```

Paths can have a leading `/openidm/` or use resource names directly. Query values
are already decoded. Inline scripts use the tenant's `{type, source, globals?}`
shape; endpoint configs can instead wrap one in `{type:"scripted", script}`.
Managed schemas retain object hooks, property hooks and custom `actions`.
`config/managed` and `config/endpoint/<name>` are readable snapshots; config writes
fail as missing behavior. A script `file` reference and a `require(id)` name one
of IDM's own runtime scripts, which come from the `runtimeScripts` provider
(below). The caller owns the runner and closes it after every emulator/fork
using it has finished.

A create that names no `_id` gets a random UUID, as on AIC. The `newId` option
(`new IdmEmulator(config, runner, { newId })`) replaces that source, and a fork
keeps it. `idm.withIds(source, fn)` uses `source` for every create made inside
`fn`, including nested creates by hooks and other scripts. A `JourneyEmulator`'s
`idmIds` option does the same for its journeys' creates. The same source keys the
encoded body an `alpha_user` password is stored as, so a seeded source seeds
those too: an IDM hook that reads a user's stored `password` sees the same value
on every run. Each password write (a create, `PUT` or `PATCH` carrying a plain
password, even one that names its `_id`) takes one draw from the source. The
paged-results cookie is signed with a key that stays random per store; it
reaches a log only if a script logs a `pagedResultsCookie`.

Namespace roots (`managed`, `endpoint`, `config`, and `config/endpoint`) are
unmeasured and fail as `missing`, regardless of completeness declarations.
Unimplemented routes fail as `missing`. Supplying managed types or endpoint
implementations covers only the listed names; unlisted names remain unknown,
including with an empty map. To model genuinely absent names, explicitly declare
namespace completeness:

```ts
new IdmConfig({
  sync: { mappings: [] },
  managed: { objects: [widgetType] },
  endpoints: {},
  complete: { managed: true, endpoints: true },
});
```

Both flags default to false. Managed config is required, but even a full
`managed.json` pull needs `complete.managed: true`: the emulator cannot distinguish
that document from a partial fixture by its shape. A caller loading a complete
pull can make that declaration explicitly. Endpoint completeness requires an
explicit endpoint map, including `{}` for an empty namespace. Omission or
undefined means no endpoint snapshot was supplied. Namespace containers must be
plain objects (ordinary or null prototype); null, arrays, primitives and class
instances are configuration errors at construction, before normalization.

`repo` takes the tenant's `config/repo.ds` document, optionally. It is how the
emulator knows a type's storage kind (`IdmConfig.storage`): a type that
`genericMapping` names, or that `managed/*` covers without an
`explicitMapping` entry, is stored as JSON. There a quoted literal never matches
a number and numbers compare by value, `7.5` included, as measured on
2026-11-06. A property that the type's `genericMapping` entry maps to an
attribute of its own is excluded. Without `repo`, or for a type in both
sections, those queries stay the `openidm-query-filter` fault. The measured
shape is a type covered by `managed/*` alone; a type with its own
`genericMapping` entry is decided the same way, labelled `assumed`. Pass the
whole document: a partial `repo` holding only `managed/*` makes every non-user
type generic, including types the tenant maps under `explicitMapping`, and the
emulator cannot tell.

`sync` takes the tenant's `config/sync` document (`{mappings: [...]}`), and
it is **required**: omitting it is a type error and a `TypeError` at
construction. Pass `{ mappings: [] }` to state that the tenant has no
mappings; like `complete.managed`, that is your claim and the emulator records
it rather than checking it. `readExportedIdm` reads it from an export's `sync/mappings/`.

**An end user's requests.** `idm.endUserToken({ user: id })` gives an access token for that
`alpha_user`; an access token the journey emulator issued works too. A request that sends it as
`Authorization: Bearer …` is checked against `config/access`, which `access` of `IdmConfig` takes and
`readExportedIdm` reads from `access-config/access.json`. A request with no `Authorization` header is an
administrator's, as before. Any other bearer or HTTP Basic is a 401 once the emulator has issued a token;
until then it is taken for an administrator's.

```ts
const token = idm.endUserToken({ user: id });
const reply = await idm.request({
  method: "PATCH",
  path: `managed/alpha_user/${id}`,
  headers: { Authorization: `Bearer ${token}` },
  body: [{ operation: "replace", field: "/userName", value: "new" }],
});
expect(reply.status).toBe(403);
```

That 403 comes from two places together: the rule's `onlyEditableManagedObjectProperties` and
`userEditable: false` on `userName` in the managed schema (doc 19, "An end user's token"). `scopes` and
`roles` (the user's `authzRoles`) can be given. The journey emulator does not know a user's roles: for a
token of its own, call `idm.endUserToken({ user, roles }, accessToken)` to say them. A PUT that changes a
user or an organization needs `_id` in its body, as on AIC (doc 10). Of the `customAuthz` helpers, `ownDataOnly`,
`ownRelationshipCollection` and `onlyEditableManagedObjectProperties(type, [])` are judged. Any other is
a fault, but only where it would decide the answer.

On AIC a committed managed write on a mapping's `source` runs that mapping. The
emulator does not run mappings: their transforms, policies and connectors belong to the
target system. A test declares what each one does, with `declaredSync`:

```ts
const idm = new IdmEmulator(config, runner, {
  declaredSync: {
    managedWidget_crm: "ok",
    managedWidget_hr: { targetId: "hr-1" }, // `targetId` in onSync's syncResults
    managedWidget_erp: { fail: "ERP is down" },
    // Or a function of the event, which can write a stand-in target.
    managedWidget_audit: async ({ action, sourceId, source }, idm) => "ok",
  },
});
idm.declareSync("managedWidget_crm", { fail: "timeout" }); // from here on
idm.syncRuns; // [{ mapping, action, sourceId, source, trigger, result, message? }]
```

A function's second argument is the emulator that ran the mapping. Use it rather than one the
function closed over: after `fork()` it is the fork. On an update or delete, AIC's
`oldTargetValue` is the target's record; the emulator does not know it and leaves it out.

As measured (doc 16, "What a write on a mapping's source sees"), a type's mappings run
after the write commits, in config order, and stop at the first failure. A failure never
fails the write; only the source's `onSync` hook sees it, in `syncResults`. A mapping with
`enableSync: false` does not run. One with `queuedSync` reports `QUEUED` and runs when the
test calls `await idm.drainSyncQueue()`. Only one drain runs at a time: a call made while a mapping's
function runs, from the function or a hook it sets off, returns at once, and an overlapping call waits
its turn. If a function throws, every waiting call rejects and the entry stays queued. A `fork()` taken
inside a function still holds the entry being run.

`openidm.action("recon", "reconById", null, { mapping, id })` runs the same declaration,
and returns `{ _id, state }` whatever its outcome, as AIC does. Any other recon action or
parameter is missing.

A write or a recon that would run a mapping nobody declared is the harness fault
`idm-implicit-sync/<mapping>`, raised before the store changes. A patch that changes
nothing runs nothing. Declaring a name that is not in `sync` is a `TypeError`.

With explicit completeness, an unlisted name reads as null internally and queries
throw NotFoundException. Each such absence carries `assumed: caller declared
managed namespace complete` or `assumed: caller declared endpoints namespace
complete`: the emulator cannot verify the caller's claim. The null read and
managed-query diagnostic are measured by orchestrator p24 (2026-11-02); endpoint
query diagnostic reuse is assumed. Endpoint completeness also covers absent
`config/endpoint/<name>` snapshots (assumed). REST absence uses 404 (assumed).
Declare endpoints complete only with the tenant's whole `config/endpoint`
pull: AIC also ships endpoints of its own (`oauthproxy`, `gettasksview`,
docs/api/11-idm-endpoints.md), and a map built from your custom endpoints
alone, declared complete, makes those read as absent locally where AIC answers
them.
Forks preserve the declarations. Unknown general `config/*`, `system/*` and other
namespaces remain missing, even though p24 observed null for genuinely absent
tenant resources there: the emulator was not given those namespaces.
An absent id in an implemented collection continues to read as null. The built-in collection actions `patch`, `triggerSyncCheck` and
`updateLastSync` are explicit missing boundaries. Readable ids remain supported
except on measured `alpha_user` and `bravo_user`, which require UUID syntax.

**A managed schema is accepted as the tenant exports it**, so pass
`config/managed` or an fr-config-manager export unedited. What a schema declares costs
nothing until a request reaches it. What each key does was measured (doc 10, "What each
schema key does"): private and virtual properties, `required`,
`minLength`, `pattern`, `enum` and the policies `minimum-length`, `maximum-length`,
`not-empty`, `cannot-contain-characters`, `valid-email-address-format` and
`valid-username` and `regexpMatches` behave as on AIC. So do the display keys, which change nothing, and
policies nested below a top-level property, which AIC ignores.

**Relationships** are stored as links with an edge id both ends share, and follow doc 10
("Relationships", 2026-12-27): links in a create, `PUT` or `PATCH` with AIC's refusals, the
subresource routes `managed/<type>/<id>/<property>` and `…/<edge id>`, the `<property>/*`,
`<property>/<field>` and `*_ref` selectors, `returnByDefault`, and `notify`, `notifySelf` and
`notifyRelationships`, which run the notified record's `onUpdate`, `postUpdate` and `onSync`.
A **computed property** (`queryConfig`) is stored, and is recomputed on the record's own
writes and when a link change notifies it, so it goes stale exactly where AIC's does. A link
to anything but a type `config/managed` declares or an internal role is the fault `idm-relationship/write`.

**Internal roles** can be linked to, from `authzRoles` or a relationship of your own (doc 18, "Links from managed
objects"). The roles every tenant has (`openidm-admin`, `openidm-authorized`, `openidm-cert`, `openidm-reg`,
`openidm-tasks-manager`, `platform-provisioning`) are known. Pass your own as `internalRoles` of `IdmConfig`, as
`internal/role?_queryFilter=true` lists them:

```ts
const config = new IdmConfig({
  managed,
  sync,
  internalRoles: [{ _id: "service-desk", name: "Service desk" }],
});
```

Those and the built-in roles are then all there are, and a link to any other is AIC's 400. Without `internalRoles`, a link
to a role that isn't built in is a fault. `internal/role` itself is not served: reading, querying or writing a role
is still a fault, and so is `authzMembers`. In a query of users, `authzRoles pr` and its negation work, and a filter on
a field of the role finds nobody, as on the tenant.

Three things are still refused for the whole configuration, before routing: a malformed
schema or script, a property whose `notifyRelationships` names itself, and a `default` AIC would call invalid or that no probe covered, because AIC
keeps serving an earlier configuration then. A hook nested below a top-level property is
missing too; only immediate property hooks run.

Updates retain pre-read/retrieval hooks before revision validation, including
stale revisions. The stale-case ordering is explicitly assumed until measured;
a stale revision cannot hide an unsupported retrieval hook.

These are missing only when a write puts a value there: `encryption` (but for a `null`, which is stored) or
`secureHash`, a policy or an unknown key on a relationship (an empty value included), an empty value for a relationship that `schema.required` names, a null for one in a schema with no `required` list, a `queryConfig` in a shape that was not measured, `isConditional` and `isTemporalConstraint`, a policy no probe covered or one with
a parameter it does not read, and a key the emulator does not know. Reading `_meta`
or a notifications property by name is missing as well. HTTP reads/queries omit `alpha_user.password`;
internal calls expose a 90-character `{PBKDF2-HMAC-SHA256}`-prefixed string
(orchestrator p22/p23, 2026-11-02). Its opaque body is assumed: 70 hex characters
from a randomly keyed HMAC-SHA512, stored at commit. Orchestrator p25 (2026-11-02)
measured verbatim hash retention through full-object update, password PATCH and
copying the hash into a second user's create. The emulator preserves its issued
prefixed tokens in all three forms, independently of the destination's old value.
Token recognition is shared by forks. Since the tenant body grammar is unmeasured,
other prefixed bodies (even plausible 70-character bodies) fail as missing; no
format validator is guessed. Foreign `{SCHEME}` prefixes are also missing.
This does not model IDM's salt/iteration encoding or password verification.
Commit timing and explicit HTTP password projection omission remain assumptions.
Unmeasured non-string password values or retrieval-hook changes to its
representation are missing. `openidm.matches` remains missing: p25's observed
false results do not establish verifier semantics.
`bravo_user.password` remains missing; no cross-type password rule is inferred.

Results add `provenance: {kind, behavior, source?}[]`, deduplicated per request.
`measured` entries cite the verified API docs; `assumed` entries identify the
choices the measurements leave open. A reached `missing` entry fails the request
with 501 and names the behavior. Nested calls share provenance, including a
missing call caught by script code; concurrent requests use separate scopes.
Both `IdmEmulator` and `RhinoRunner` expose detached `emulationFailures` snapshots
with a sequence, context, owning test and failure cause. Entries go to one
process-wide registry and cannot be deleted. Forks share a family journal for
inspection; verdicts belong to the test that started each request or evaluation,
including when callbacks finish during a later test. Replacing or clearing a
fixture variable does not remove its evidence.

The supported Vitest integration uses all three package entries (Vitest 5):

```ts
// vitest.config.ts
export default defineConfig({
  test: {
    setupFiles: ["@agiledigital/pingone-aic-script-tester/vitest-setup"],
    runner: "@agiledigital/pingone-aic-script-tester/vitest-runner",
    reporters: [
      "default",
      "@agiledigital/pingone-aic-script-tester/vitest-reporter",
    ],
  },
});
```

Vitest has one `test.runner` slot. To retain a client's runner behavior, adapt
that behavior into a subclass of the package runner and select that subclass:

```ts
// test/client-runner.ts
import EmulationRunner from "@agiledigital/pingone-aic-script-tester/vitest-runner";
import type { RunnerTask } from "vitest";

export default class ClientRunner extends EmulationRunner {
  override onAfterRunTask(task: RunnerTask): void {
    // Perform the client's task bookkeeping here.
    super.onAfterRunTask(task); // Preserve the final emulation verdict.
  }
}
// vitest.config.ts: test.runner = "./test/client-runner.ts"
```

When overriding them, preserve calls to `super.onBeforeCollect`,
`super.importFile`, `super.onCollectStart`, `super.onAfterRunTask`,
`super.onAfterRunSuite` and `super.onAfterRunFiles`. Await superclass imports and
async hooks; retain final verdict hooks after any client result changes.
Leave the `onTaskUpdate` transport hook to Vitest. An unrelated runner cannot
also occupy that single slot; port its hooks into this subclass.

Other setup files and reporters coexist in their normal arrays. Append client
setup files to `setupFiles` and client reporters to `reporters`, retaining the
three package entries above. Asynchronous reporter hooks are supported:
imports made before collection starts bypass readiness, while imports for each
new collection file await its readiness, with a timeout
bounded by `hookTimeout` (10 seconds when disabled). A client overriding a
collection hook without its superclass call receives a readiness error.

The setup wraps each test and its hooks in an async ownership context, then checks
the global registry after cleanup. It covers every runner and emulator without
naming sources. Vitest 5's `aroundEach` preserves separate contexts for concurrent
tests, including sibling forks; a clean sibling does not inherit another test's
failures. `useLease` also installs ownership guarding automatically. Legacy
`useEmulationGuard()` calls remain supported; their source arguments are ignored.
The custom runner publishes audit deltas in task metadata through Vitest's
`onTaskUpdate` hook: each boundary sends only the entries recorded or changed
since the last acknowledged publish, plus any earlier ones not yet
acknowledged, and the reporter merges them into one ledger per worker, newest
revision of each entry winning. The hook resolves only after the main process
has handled the update, so an entry is dropped from the worker's resend set
only once the reporter holds it; a worker that crashes or times out loses
nothing it had already published. `AIC_SCRIPT_TESTER_AUDIT_SNAPSHOTS=1` sends
the whole audit at every boundary instead, as earlier releases did; it is a
diagnostic fallback and gives the same verdict. Its `onAfterRunFiles` check
runs outside test control flow; the reporter checks the ledger in the main
process at `onTestRunEnd` and
sets a non-zero exit status, naming every unexpected cause and its original
owner. It also handles updates received after that final check. This backstop
works in the `forks` and `threads` pools with either isolation setting. Import-time
records and outstanding work fail their file when attributable; unowned evidence
always fails the run. Late callbacks retain the file and owner where their work
started, even if those checks have already finished.

The runner marks an owning test failed after Vitest's expected-failure inversion
and retry handling, and always marks its file failed when it contains unexpected
emulation failures. Dynamic skips can remain displayed as skipped; their file
still fails. These are persistent task results, so
`dangerouslyIgnoreUnhandledErrors` cannot suppress them. Named expectations
continue to allow intentional failures.

The setup requires both the custom runner and the main-process reporter. The
reporter announces its presence with Vitest's public `provide`/`inject` context;
setup refuses a missing reporter, including when CLI `--reporter` selection
replaces the configured list. Keep the package reporter alongside other
reporters, including on the CLI. The final worker throw is supplemental; the
failed task states and independent main-process verdict enforce the result.
Runners and reporters are trusted configuration; spoofing the presence handshake
or forcing `process.exitCode = 0` from a reporter is out of scope.

Direct use without this configuration remains possible. `useLease` and legacy
helpers install the per-test guard only; they cannot install a main-process
reporter from inside a worker. Core users in another framework must enforce
their own run verdict over the registry.

An unfinished request, evaluation or accepted host callback fails immediately as `outstanding work at
test end`. The guard does not wait for a gate that only later hooks might release.
Late completion keeps the original owner. A shell `spawn` child still alive when
its job finishes reports `missing: spawned thread outlived its job` before the
result is published; detached-thread tenant semantics are unmeasured. Joined or
already completed children remain supported. Detached cleanup has a 100 ms total
bound and interrupts script observers / Java waits; daemon children cannot hold
JVM shutdown open. `spawn` with `timeoutMs: 0` is refused as uncatchable
`missing: spawn with disabled deadline`: bytecode compiled without observer
checks cannot gain them in a child. A deadline-disabled parent keeps its measured
plain context when it does not spawn. With a deadline, joined children retain
measured language 200, optimisation 9, features 13/21 off, closure visibility,
`openidm` and throwing-child join behavior (orchestrator p20, 2026-11-02).
The harness observer threshold 1000 and custom deadline factory are assumed
execution controls, differing from the measured tenant child threshold 0/plain
factory. If any child survives the bounded cleanup (for example an
uninterruptible Java wait), that JVM is retired: subsequent evaluations receive
an explicit protocol refusal. Close that runner and create another; shutdown
remains available. It never accepts a new job in that contaminated JVM.

Log appends and response snapshots are synchronized. Shared Java-backed binding
maps/lists synchronize each operation and copy each container under its own
lock for serialization. Wrapper identities remain cached per graph. Compound
script operations such as concurrent read-modify-write remain subject to normal
interleaving; graph-wide atomicity and thread log order are not inferred.
Log argument snapshots at emission carry an explicit assumption label.

Tests deliberately exercising an unsupported feature declare its named cause:

```ts
import { expectEmulationFailure } from "@agiledigital/pingone-aic-script-tester";
expectEmulationFailure("named _queryId: intentionally-unsupported");
await idm.request({
  method: "GET",
  path: "managed/widget",
  query: { _queryId: "intentionally-unsupported" },
});
```

Each declaration covers exactly one cause: an exact missing behavior name, or
an exact failure message for other failure kinds. A regular expression must
match the entire cause name and binds to one cause, even if it matches several.
Declare every cause in an aggregated result separately. Repeated observations
of the same cause through nested mappings need only one declaration; the
`runtime helper: ` provenance prefix is normalized to that underlying cause.
Declarations apply only to the current test, retain the entries with an
`expected` annotation once all their causes are covered, and fail the test if
the declared cause never occurs. It cannot waive outstanding work. There is no reset
API. Ordinary tenant failures, including tenant 501, are not recorded. The
emulator's diagnostic 501 response alone is insufficient to validate a negative
test; the setup enforces the independent verdict.

Some hooks can commit nested writes before a later failure. A post-hook failure
after repository commit reports `assumed: post-hook failure after commit keeps
the write`; successful post hooks do not add that failure label. This is not a transactional clone of
DS. See [IDM-DONE.md](IDM-DONE.md) for the complete assumption/boundary inventory.

The optional `rawBody` is authoritative when present and `body` is then null.
This preserves both the measured invalid JSON bytes (`{"_id":""`) for scalar/
array endpoint reads and the empty-body 500 for a string-valued thrown `code`.
A transport must send those bytes verbatim, including the missing closing brace.

Attach `idm.onCall` to `runner.eval(..., {onCall})` for standalone script callers.
It maps all seven host operations into the same core, returns null for missing
reads, and throws `HostCallError` with CREST class/code/detail otherwise.
`idm.hostRequest(call)` exposes a standalone call's body/status/provenance when
the host needs to retain its evidence; `onCall` returns only the script value.
`hostRequest` sets `javaClass` for every failure except the emulator's own, which has `emulation`. Test it as
well as the status: a script may throw a code of 200.
Evaluation results now retain host-side evidence too: `provenance` preserves
kind, behavior and source, while `assumed` and `measured` include host behavior
summaries alongside JVM runtime evidence. This covers successful and caught-error
calls, `hostRequest`/REST adapters, bound hook callbacks and nested evaluations,
even if an adapter ignores a nested result. Metadata is carried on host replies
and recorded by the JVM only when consumed. Shadow replay uses the identical
reply metadata; late unanswered replies cannot change the completed report.
Missing metadata remains fatal even if an adapter returns an error body as data.

REST-driven scripts automatically aggregate all their nested evidence. Missing
host behavior also travels in error metadata to the outer JVM job: its response
contains `missing` and a non-`ok` outcome without requiring `reportMissing`.
Script catches cannot handle that failure as a tenant error. Independent jobs retain separate diagnostics.

Managed create applies declared property defaults to omitted keys before policy;
explicit null is retained and updates never apply defaults. Placement before
create hooks and generic JSON default handling are labeled assumptions.
`onCreate` and `onUpdate` preserve the measured `object === newObject` alias.
JSON pointers traverse own properties only; literal `__proto__`, `constructor`
and `prototype` fields are ordinary data (assumed). Paging returns authenticated
opaque continuation cookies and the measured count/policy envelope. Cookies
re-evaluate offset pages; stability under concurrent data changes is assumed.
Cookie parsing rejects trailing data. Forks copy the signing key: a parent cookie
works on an unchanged fork, and after divergence it remains valid but re-evaluates
the fork's own rows with the encoded offset. Updates and deletes guard the captured
repository entry identity as well as revision, so deleting/recreating the same ID
cannot satisfy a stale guard. Visible recreated revisions restart at `0`, assumed.
Config snapshots have null prototypes; routes, actions, hook slots and document
property lookups require own fields. Property-hook writeback defines own data
properties, preserving literal prototype-named keys.

Constructor options can supply `{properties: {"esv.feature": "on"}}`. Each
emulator copies this map; forks inherit the snapshot. Property lookups missing
from that map carry the absence assumption on the request's provenance.

Policy: `policy.js` is **not run**. Without an evaluator, a validated
create/update/changed patch is checked against IDM's implicit schema policies
where they were measured, and faults where they were not (E15a,
`src/idm/policy.ts`):

- Measured on a create of a new record (`docs/api/10-managed-objects.md`, the
  2026-11-08 probe over REST and from an IDM script), and emulated as
  `403 Policy validation failed` in doc 10's envelope, one
  `failedPolicyRequirements` entry per failing requirement, e.g.
  `{"code":403,"reason":"Forbidden","message":"Policy validation failed","detail":{"result":false,"failedPolicyRequirements":[{"policyRequirements":[{"params":{"invalidType":"null","validTypes":["string"]},"policyRequirement":"VALID_TYPE"}],"property":"<name>"}]}}`.
  An IDM script's `openidm.create` catches it as CREST's
  `ForbiddenException` with `getCode()` 403 and the same `getDetail()`:
  - **only the top-level `type` is checked**: a value whose JSON type is not
    the declared `string`, `boolean`, `number`, `integer`, `object` or `array`
    is `VALID_TYPE` (`invalidType`, `validTypes`). Every JSON number is
    `"number"`, so **any number sent to an `integer` is refused**, `3` as much
    as `3.5`. Schemas under `properties` and `items` are **not** enforced, but for a
    top-level array's `items.enum`, and nested values are stored as sent;
  - a `null` on a property with a non-null `default` is `NOT_NULL`;
  - a `null` passes the type check where `type` is a list with `"null"` in it, and
    otherwise only when the schema's `required` key exists and does not name the property. With no `required` key it is `VALID_TYPE`,
    `invalidType "null"`, after any `NOT_NULL` for the same property;
    otherwise an undefaulted property's `null` is stored as `null`;
  - a `default: null` is applied on create, and a `null` sent to such a
    property passes with no `NOT_NULL`; on an array both store `[]`, but a `null` sent for one in `required` is `VALID_TYPE`. With no
    `required` key a string's sent `null` is still `VALID_TYPE`, while its
    applied default is stored.
- `required`, `minLength`, `pattern`, `enum` and a property's `policies` are enforced as
  measured, each failing requirement an entry of its own: in schema order on a create or
  PUT, in operation order on a PATCH (doc 10, "What each schema key does").
- A PATCH `remove` is `REQUIRED` on a required property and on any that declares a
  `default`; elsewhere it commits. A PUT may leave out a required property only when it
  declares a `default`.
- Faults (`idm-policy/*`), because unmeasured: a value for a property with no `type`
  (`idm-policy/valid-type`); a non-string's `default: null` when the schema has no
  `required` array (`idm-policy/valid-type`); a policy id nothing measured, or an email
  address of a shape no probe covered (`idm-policy/unmeasured`); and a property that fails only
  after a hook of a PATCH changed it (`idm-policy/not-null`, `idm-policy/unmeasured`).
- A `valid-username` value that another record took between this write's policy and its
  commit is `missing`: what AIC does with two such writes at once is unmeasured.
- A PATCH is checked only on the properties its operations name or whose value
  changed, as AIC's enum check is measured to do.

Every pass records the measured outcomes it relied on, plus
`assumed: policy.js not run: no config/policy resource policies apply to this
write`. The optional constructor
`{policy: evaluator}` seam replaces all of this, and runs between validation hooks and store hooks. It can
throw `HostCallError` to reject with a CREST status and detail; its provenance is
`assumed: caller-supplied policy evaluator`. It is intended for the real
`policy.js`, not a TypeScript reconstruction of it.

Runner jobs can opt into `reportMissing: true`, which adds a `missing: string[]`
diagnostic even for caught uses of unsupported runtime helpers. The emulator
uses this to enforce its fidelity boundary. Reached missing behavior is always
reported; the option also requests an empty diagnostic list on complete jobs. `crestBindings: true` supplies the measured request class tags and
case-insensitive HTTP header maps. These optional wrappers and missing-use
diagnostics are the slice's Java changes; the IDM engine itself is unchanged.

### IDM runtime scripts

IDM runs scripts of its own: about 60 files under the tenant's
`/opt/openidm/bin/defaults/script` (`policy.js`, `roles/effectiveRoles.js`,
`onCreateUser.js`, `router-authz.js`, …) plus the engine's bundled `lib/lodash`,
`lib/handlebars` and `lib/validator`. A tenant reaches them from configuration,
either as a hook's `{type: "text/javascript", file: "roles/onDelete-roles.js"}`
or from an inline one-liner such as `alpha_user.onCreate`'s
`require('onCreateUser')`. This package ships one of them: `lib/lodash`, which
is lodash 3.10.1, the version AIC reports. The rest are Ping's own, and the project
supplies them, through a provider:

```ts
const idm = new IdmEmulator(config, runner, {
  // A directory named by IDM's relative paths: <dir>/roles/effectiveRoles.js.
  // Absolute, or a file: URL, so its base never depends on the process cwd.
  runtimeScripts: new URL("./idm-runtime-scripts/", import.meta.url),
  // …or a loader: (scriptPath) => string | undefined (it may return a promise)
  // runtimeScripts: (path) => myScripts[path],
});
```

The intended directory is a fetch from the tenant, run when you choose and
never at test time: `aic idm runtime-scripts pull` (planned; until it ships,
copy the files by hand in the same layout). Commit the output beside the rest
of the configuration. Test runs then stay offline, and a later re-fetch shows
ForgeRock's changes to these scripts as a diff. The directory holds each
script at its IDM path, byte for byte, plus a `manifest.json` recording the
tenant, the fetch time, the IDM version and each file's SHA-256. The emulator
does not read the manifest. `test/fixtures/idm-runtime-scripts/` is an
invented example of the layout.

A directory provider is checked and indexed once, when the emulator is
constructed: a relative path, one that is not a directory, or a tree with a
subdirectory it cannot read, is a `TypeError` naming it, and a file added
afterwards is not seen (its fault says the file is missing from the index made
at construction). Names are looked up exactly
as AIC's case-sensitive loader does, so a name that matches a file only in
another letter case is unsupplied (the message names the near match), as is a
directory's name. Symbolic links are never followed: a name that is a link, or
passes through a linked directory, is `idm-runtime-script-path`, because a link
can stand in for something that is not the tenant's bytes. That holds at read
time too: a file or directory replaced by a link after construction is
`idm-runtime-script-path`, because the read opens the file without following a
final link and then checks that the open file is the one at the canonical path
under the root. Forks share the index.

`require("lib/lodash")` works with no provider. The copy is the unmodified npm release with
its MIT licence, in `vendor/lodash-3.10.1/`. It is bundled and not a dependency because
`npm audit` reports 3.10.1 as critical, and every project that installs this package would
inherit that finding. It runs only inside the emulated scripts. AIC runs the same version, so
the advisories apply to your scripts there: don't pass user
input to `_.merge`, as a path to `_.set`, or as the template of `_.template`. A provider that supplies `lib/lodash.js` is used instead.

A `file` reference runs the supplied source with the bindings an inline script
in the same place gets. `require(id)` loads `<id>.js` (or `id` if it already
ends in `.js`) as a CommonJS module, as an assumption not yet measured on AIC. The module sees the caller's bindings
(`openidm`, `object`, `request`, …) and keeps its own top-level `var`s. The
module cache is keyed by the id as written: within one script
invocation `require('x')` runs `x.js` once, but `require('x')` and
`require('x.js')` are two instances and each runs the body. Everything runs
again in the next invocation. A require cycle sees the partial exports: the
original `exports` object, not a replacement already assigned to
`module.exports`; once the module returns, `require` answers
`module.exports` (a primitive comes back as its object wrapper). A module that
throws is not cached. These rules are recorded as `assumed` provenance. Two
differences from IDM are deliberate and also recorded: IDM preloads
`lib/lodash`, `lib/handlebars` and `lib/validator` once per engine, shares
their exports and runs them without the caller's bindings, where here they run
per invocation and see the caller's bindings; and a relative id (`./x`) is
refused, because IDM's resolution of it is unmeasured.

A script the provider does not supply is the harness fault
`idm-runtime-script/<path>`, for example `idm-runtime-script/onCreateUser.js`.
This includes the case where no provider is configured at all. The message
names the script, how it was reached (`onCreate file reference`,
`require("onCreateUser")`) and how to fetch it. As with every harness fault, a
script that catches the failure still fails the request with 501, and the run's
fault tally counts it; a fault raised inside a nested write keeps its id on the
outer result's `emulation.faults`. A name that is not a canonical path under
the script root (absolute, a `.`, `..` or empty segment, a trailing slash, a
backslash or a NUL byte) is the fault `idm-runtime-script-path`. A loader that
throws or returns something other than a string or `undefined`, or a listed
file that cannot be read, is `idm-runtime-script-provider`. A script declaring
both `file` and `source` is `idm-script-file-and-source`. Supplying a
script does not make the behaviour around it emulated: `policy.js` in
particular is not wired. Writes go through the `policy` evaluator seam or the
implicit checks under "Policy" above.

`runner.eval({ engine: "idm" })` called directly, outside the emulator, keeps
the old behaviour: `require` is the `missing` behaviour `require`. The emulator
opts its own jobs in with `idmRequire: true`, which turns `require` into a
`require` host call that it answers from the provider.

## Monitoring logs server

`src/logs/` emulates the tenant's `GET /monitoring/logs`, so a client written for
a real tenant (kikori-aic's `pull`) reads emulator traffic through the same API.
Three parts: a shared clock (`clock.ts`), an in-memory `LogStore` that is a
`LogSink` producers emit into (`store.ts`), and the HTTP server (`server.ts`).
Import them from `@agiledigital/pingone-aic-script-tester/logs`:

```ts
import {
  clockFromEnv,
  LogStore,
  startLogsServer,
} from "@agiledigital/pingone-aic-script-tester/logs";

const clock = clockFromEnv(); // KIKORI_CLOCK file, or real time
const store = new LogStore({ clock });
const server = await startLogsServer({
  store,
  clock,
  keys: { id, secret },
  port: 0,
});
// store.emit({ source: "am-access", timestamp, type: "application/json", payload })
```

Or run `aic-emulator-logs [--port N] [--seed records.jsonl] [--retention-days N]
[--requests-per-minute N|off]` with `API_KEY_ID` / `API_KEY_SECRET` (the names
kikori-aic reads) in the environment.

- **Clock.** `KIKORI_CLOCK` names a JSON file `{real_origin, virtual_origin,
rate}`; now is `virtual_origin + (real now - real_origin) * rate`. All three
  fields are required, the origins RFC 3339, `rate` a finite number, 0 or more
  (0 is a paused clock); anything else is refused with a `clock file: ...`
  error. The arithmetic is exact integer nanoseconds (not doubles), truncating
  toward zero. The real-time source is injectable. The file is live, under the
  same contract as Kikori's: a writer replaces it atomically (a temp file in the
  same directory, renamed over it) and keeps time continuous (the new
  `real_origin` is the real instant of the change, the new `virtual_origin` is
  what the old file said the virtual time was then; `changeClockFile` does
  this); a reader re-reads it at most once per real second, keeps the last good
  clock when the file turns unparseable or goes missing (warning once per
  distinct problem, and again when it recovers), and a file that is bad at start
  still fails the start. `now` never returns less than it returned before in the
  process, so a file that would move time back is clamped. Every real wait
  derived from a virtual span is capped (the driver's pacer sleeps at most 40
  ms and recomputes), so a change reaches the driver within the recheck
  interval plus 40 ms, and a paused clock neither divides by zero nor sleeps
  for ever. The status line and the retention cutoff read `now` and wait on
  nothing.
- **Precision.** Timestamps are compared as nanosecond integers, so two records a
  microsecond apart either side of a bound are told apart. Records are served
  verbatim; the store parses only `timestamp` (and `payload.transactionId` for
  the filter).
- **Bounds.** `(beginTime, endTime]`: exclusive at an exact event timestamp at
  the begin, inclusive at the end (measured, docs/api/08-logs.md). A window over
  24 hours is a 400 naming the span. `endTime` is required with `beginTime`.
  With neither, the server serves the last hour (unmeasured on the tenant).
- **Paging.** `_pageSize` defaults to and is capped at 1000 (400 outside 1..1000).
  Reply `{result, resultCount, pagedResultsCookie}`; a null cookie ends the
  window. A cookie is a stateless snapshot: it names the filter, the upper bound
  actually served (`min(endTime, now)` at the first page), the highest record
  sequence that existed then, and the position after the last record returned.
  A retried cookie therefore returns the same page even if records have since
  arrived inside the window, as long as the page's records are still retained;
  once one passes retention a retry skips it (see Retention). A fresh query sees
  new records. It also carries the window
  the first page resolved, so with bounds omitted a continuation pages that same
  last hour after the clock moves. A cookie presented with a different query (other
  sources, filter, or explicit bounds) is a 400.
- **Sources.** Comma-separated; `am-everything` / `idm-everything` expand to every
  `am-*` / `idm-*` stream (the doc does not say what the aggregates cover beyond
  "catch-all roll-ups", so all of them, `*-core` included). Each record keeps its
  own stream in `source`. Other sources the tenant lists (`ctsstore`,
  `userstore*`) are accepted and empty; anything else is a 400.
- **`transactionId`** is a prefix match on `payload.transactionId`, as measured.
- **`_queryFilter`** is evaluated as docs/api/08-logs.md "Filtering logs on the
  server" (verified 2026-12-02) records it, and no wider: `eq`, `sw`, `co`, `pr`,
  `and`, `or`, `!( … )`, `true` and `false`, with string literals, on
  slash-prefixed payload paths (`/payload/level`, `/payload/message`,
  `/payload/http/request/method`, …). Matching ignores ASCII letter case; a
  plain-text payload matches no field; the filter applies **before paging**, so a
  page of N holds N matching records, across several sources alike. The grammar
  is the shared CREST one (`src/bindings/rhino/crest-filter.cjs`); the evaluator
  is the log store's own (`src/logs/filter.ts`), because the IDM evaluator carries
  directory-server measurements. A well-formed payload path **without** the
  leading slash, and `/source`, `/type` or `/timestamp`, answer the tenant's `500`
  (status measured, body not); one with an empty segment or a `~` escape is the
  `501` it would be with the slash. Anything else is a `501` naming it: other operators (`gt`, `ne`, …),
  number or boolean literals, other paths, any `\` escape in a literal, input the
  grammar does not read, and a page that reaches a record whose answer turns on
  something nobody measured (a path through or onto an array, `pr` on an empty
  value, a comparison with a non-string field, a comparison with an empty
  string, a letter-case fold beyond ASCII). A page fails only when its records,
  or whether a page follows, turn on such a record. As doc 08 measured: a leaf on
  a field the record lacks, or on a plain-text payload, is false, so `!( … )`
  keeps that record; on a JSON `null`, `pr` is true, `sw` is false, and `eq` and
  `co` are an unknown that drops the record under `!( … )` too. Any
  filter combined with `transactionId`, any parameter given more than once, and
  any parameter the server does not know is a `501` too: the emulator's own
  refusal for what was never measured, rather than a page that silently ignores
  it. The paging cookie is bound to the filter text like the rest of the query.
- **Publication.** A record is visible once virtual now >= its timestamp (zero
  lag, which meets "published within two virtual minutes"). A record stamped in
  the future stays hidden until the clock reaches it.
- **Retention.** 30 days of virtual time by default; expired records are dropped
  lazily, on every write and every read of a source (an idle source included), so
  slightly older ones may linger, never younger ones lost.
- **Auth.** `x-api-key` / `x-api-secret`; anything else is `401` with a CREST-style
  body `{code, reason, message}` (the doc records the status, not the body).
- **Rate limit.** 60 requests per real minute for the **whole environment**,
  every source sharing one quota, as the tenant documents it (docs/api/08-logs.md;
  documented by Ping, not measured); over quota is `429` with `Retry-After` in whole seconds,
  rounded up, until the oldest counted request leaves the window. Rejected and
  unauthenticated requests spend nothing. `requestsPerMinute` configures it;
  `false` disables it.
- **Faults.** `fault` (option) or `server.setFault(hook)`: a hook that sees
  `{sources, cookie, attempt}` and returns `{status, body?, retryAfterSeconds?}` to
  answer instead of the real reply. It runs after auth and the quota, so an
  injected 5xx still spends quota, as a real one does.

`GET /monitoring/logs/sources` lists the known sources and the two aggregates as `{"result": [...]}`, sorted. It needs the same key pair and costs one request against the quota. The docs record the ids a tenant lists but not the body, so the envelope is the one `aic` and `kikori-aic` read (they also accept a bare array).

Not served: `/monitoring/logs/tail`, and any `_queryFilter` but the ones above.

## Artefacts

Committed under `generated/`:

- `scripted-decision-mocks.cjs` — evaluated inside AM's Rhino as part of the
  script-under-test's scope
- `scripted-decision-mocks.d.ts` — TypeScript types for case authors

They are committed on purpose. Regenerating after Ping adds a method produces a
diff of the surface, which is the point of generating rather than hand-writing.

## Re-run

From this directory (Node 24):

```bash
npm install
npm run generate
npm test
npm run typecheck
npm run lint
npm run lint:am
npm run measure   # JVM startup + per-job timings
npm run show-log  # fetch AIC logs for a failed test (needs `aic login`)
```

When a test that hit the AIC lane fails, `useLease` appends a JSONL record to
`.aic-script-tester/failures/failures.jsonl`. `npm run show-log` lists those records
newest first and fetches their logs from the tenant provider: the `aic` CLI's
`aic logs tx`, or the log API when log keys are configured. It fetches the
stem first, so one call covers a whole authenticate chain, and it never issues
a range query. It writes the logs to the 0600 view described above.

## Per-file AIC lease

Opt a suite into automatic local-versus-AIC checking through `useLease`:

```ts
const lease = useLease(suite, {
  aic: {
    id: "resolve-identity",
    realm: "alpha",
    unsupported: "fail",
  },
});
```

`id` is a stable, repository-chosen lease identity. The adapter opens one
deterministically named journey before the file, replaces and confirms its
subject script for each run, invokes it, and deletes the graph after the file.
`realm` defaults to `alpha` and seeds the same realm into the local lane;
`tenant` selects an AIC context, and `project` selects the CLI project and
binary location. Both are optional and otherwise use the current defaults.
The returned `RunResult.conformance` contains the per-pass AIC verdict,
disagreements, and observation gaps. A file may have only one AIC-enabled
`useLease`; split different scripts or outcome vocabularies into separate test
files.

Unsupported input fails by default. `unsupported: "skip"` is the explicit
opt-out for a suite that must retain skip behaviour. Step and final `check()`
hooks replay against a tenant-backed `IdmHandle` at their matching response
boundaries. Suite `cleanup()` runs afterwards in a `finally`, before fixture
deletion, even if a check throws. The remote handle returns full materialized
tenant records rather than projecting them to the local mock's shape, so assert
the fields a check needs instead of whole-record equality. An AIC-only throw is
reported as a lane disagreement naming the remote hook.

Object-form queries reject values that cannot be represented faithfully as the
measured CREST `eq` filter (quotes, nulls, arrays/objects, control characters,
and non-finite numbers) before making a request. Unknown fields are not
preflighted because AIC reports them as a successful zero-row query.

Every AM write is followed by a confirming read. A process lock excludes the
same lease on one host, and an identifier-only journal makes stale owned
resources discoverable after process death. Simultaneous use of the same
`aic.id` on different hosts is unsupported because no atomic AM create
precondition has been established. Generated subject and session-minter source
can contain test seeds while a lease is open; never put credentials or real
secrets in them.

For capacity planning only, the design estimate uses `O` distinct subject
outcomes after adding `true` and `false`, and `R = 2O + 3` graph resources. For
`N` one-pass cases without managed fixtures or sessions, the base call count is
`3 + 4R + 3N`: two CLI session calls, one `serverinfo` read to discover the
session cookie's name, three calls per resource at open, one delete per
resource at close, and three calls per case. At the smallest `R = 9`, that is
an estimated `39 + 3N`, or 69 calls for ten cases. (The `38 + 3N` measured on
2026-09-14 predates the cookie-name discovery.)
Each `IdmHandle` read, encodable query, or delete in checks/cleanup adds one REST
call. Each additional outcome adds an estimated eight file-lifetime calls.
Step chains, managed fixtures, session minting, and credential refresh add
calls too.

`runAicChain()` remains the one-shot compatibility facade for external callers.
It provisions and deletes a throwaway graph per call. `useLease()` uses the
pre-opened file runner and does not route through that facade. The one-shot
facade refuses `given.libraries` before contacting the tenant; use `useLease()`
for library-backed suites.

`npm run generate` reads the captured JSON (offline; it does not call the
tenant) and overwrites the two artefacts. Completeness tests fail if the
artefacts drift from the JSON, if a method is dropped, or if you forget to
regenerate after changing the emitter.

## The `.cjs` is AM-safe JavaScript

The generated mock is **not** Node. AM's Rhino 1.7.14 rejects or silently
miscompiles a large slice of ES2015; the rules are runtime-verified in
`docs/api/12-script-bindings-matrix.md` and encoded in
`src/scripts/templates/am/eslint.config.js`. The emitter stays inside that
subset:

- `var` at top level; **no `let`**; **no top-level `const`** (parses, then
  reads back `undefined` in a scripted-decision script)
- **no `for...of`**, object shorthand, destructuring, or default parameters
- **no `Map` / `Set` / `Symbol` / `Promise` / `WeakMap` / `WeakSet`**
- `function () { … arguments … }` for methods (no rest parameters)
- `const` _inside a function_ is allowed; this file just does not need it

`npm run lint:am` runs those Rhino rules over `generated/*.cjs`. The generator
itself is ordinary TypeScript and has no such limits.

## What the JSON does not name

Empty-`elements` bindings (`requestHeaders`, `requestParameters`,
`requestCookies`, `locales`) are emitted as `{}` — a seam a test case seeds
directly. Scalar bindings (`realm`, `scriptName`, `cookieName`) start as
`"__rhino-local-unseeded__"`; `resumedFromSuspend` starts as `false`.

### Experimental journey emulator core (J1/J2)

`@agiledigital/pingone-aic-script-tester/experimental/journey` exports
`JourneyConfig`, `readExportedJourneys`, `JourneyEmulator`, `journeyHttp`, `SUCCESS_NODE_ID`,
`FAILURE_NODE_ID` and their types; as with `experimental/idm`, they can change in
any release. Use the mandatory Vitest setup/runner/reporter
described above when testing it. Its requests, runner evaluations and shared IDM
calls use the same append-only emulation audit and verdict guard as IDM.

```ts
const config = new JourneyConfig({
  realm: "alpha",
  trees: { Example: treeDocument },
  nodes: { ScriptedDecisionNode: { [nodeId]: nodeDocument } },
  scripts: { [scriptId]: scriptDocument }, // script is REST base64, evaluatorVersion "2.0"
});
const journey = new JourneyEmulator(config, runner, idm, {
  declaredOutcomes: {
    [protectNodeId]: "true",
    // A journey that goes back to it: what it did each time, in order.
    [pushNodeId]: ["TIMEOUT", "TRUE"],
    // What the node did to state, for the nodes after it to read.
    [socialNodeId]: {
      outcome: "ACCOUNT_EXISTS",
      shared: { objectAttributes: { mail: "a@example.com" } },
      transient: { socialToken: "t-1" },
    },
  },
  // wire.bodyText is the body as AIC would send it: `1` goes out as `1.0`.
  http: async (url, options, wire) => mockResponse(url, options, wire.bodyText),
});
const result = await journey.request({
  method: "POST",
  path: "authenticate",
  query: { authIndexType: "service", authIndexValue: "Example" },
  body: {},
});
```

From a checkout in the layout fr-config-manager writes, read the config instead of
assembling it. `root` is the directory that holds `realms/`:

```ts
const config = new JourneyConfig(readExportedJourneys(root, "alpha"));
const idm = new IdmEmulator(new IdmConfig(readExportedIdm(root)), jvm.runner, {
  declaredSync: { managedAlpha_user_crm: "ok" },
});
```

`readExportedJourneys` reads the realm's journeys with every node under their
`nodes/`, all its scripts, and the Node Designer types in `custom-nodes/`.
`readExportedIdm` (from `./experimental/idm`) reads `managed-objects/`,
`endpoints/` and `sync/mappings/` with the scripts beside them; a hook whose `file` is not there names
one of IDM's own scripts, and keeps it. One named as a pull names them
(`alpha_user.onCreate.js` in `alpha_user/`) is an error when it is not there. Links to files and
directories are followed. Both return plain objects, so a test can
change a node or a hook before building the config. Mappings come
in directory order, because an export does not record the tenant's: reorder `sync.mappings`
where a test turns on which of two mappings on one source fails first. An export with no
`sync/mappings/` gives no `sync`, and `IdmConfig` asks for it.

A scripted decision routes by `action.goTo` or, when it never calls it, by its
global `outcome`, which must be a string: `outcome = false` fails the journey, as
on the tenant. `withHeader`, `withStage` and `withDescription` go out beside the
callbacks queued on the same pass, a shared `failureUrl` (from
`SetFailureUrlNode` or a script) goes out as the 401's `detail.failureUrl`, and a
`RedirectCallback` carries no `input`. A tree's `enabled` may be `{"$bool": "&{esv.x}"}`, read from `JourneyOptions.esv`. A tree's `mustRun` decides only whether a
request whose `sessions` fixture names that tree in `Service` (alone, or among the
journeys of `/alpha:second|first`) runs the journey or gets the empty-`tokenId` 200 (doc 25, the 2026-12-24 sections). Each
request's own cookie decides the session, so send it with every answer, as a
browser does. A request that carries a session puts the fixture's `UserToken` in
shared `username` when the journey has none of its own, as AM does, so a step-up
script reads the user with `nodeState.get("username")`; a session fixture without
`UserToken` is a fault. A journey that succeeds under a session must still have
that user there. The IDM records say who a name is now, so after a rename the new
name passes and the old one does not. For a user they do not hold, the fixture says:
`username` must be its `UserToken` or `UserId`, and it needs both. Another user is a 401, and a blank or `null` one the empty 500. Success ends that
session, and the emulator treats the cookie as unknown to AM from there on.
`fork()` before it if another case needs the same fixture. `staticNodes` holds the editor's coordinates (doc 09) and is
ignored.

**A social login** runs end to end. The case says what the provider knows of the
user, and the provider's own endpoints are never called:

```ts
const config = new JourneyConfig({
  ...readExportedJourneys(root, "alpha"),
  // as the tenant stores it; an export holds no providers
  socialProviders: { "my-idp": provider },
});
const journey = new JourneyEmulator(config, jvm.runner, idm, {
  socialLogins: { "my-idp": { profile: { sub: "s1", name: "Ada" } } },
});
```

`SelectIdPNode` offers the enabled providers, or a script puts the name in shared
`selectedIdp`. `SocialProviderHandlerNodeV2` answers with its `RedirectCallback`. To
come back from the provider, send that response again with `code` (any text) and the
`state` from `redirectUrl` in the **query**; send `error` instead, or the whole
response with no `code`, for a login the user abandoned. The response's `authId` alone,
with no `code`, sends the user out again. The provider's `transform` then runs on `profile`, the node's
`script` on its result, and the node takes `ACCOUNT_EXISTS` when an IDM user's
`aliasList` holds `<provider>-<subject>` (doc 09, "Social login nodes"). A login
may also give `claims` (an OpenID Connect provider's ID token, kept as `claims_set`,
and the profile when the provider has no `userInfoEndpoint`),
`accessToken` and `idToken`. Both scripts must be next-gen. `clientType: NATIVE`,
`offerOnlyExisting`, a `SelectIdPNode` in a page, and request objects are faults.
To skip all this, declare the node's outcome as below.

A node type the emulator does not run (the PingOne Protect nodes, for example) is a fault until
`declaredOutcomes` says what it did: its outcome, or `{ outcome, shared,
transient }` with the state it left. Each key given replaces the whole value that
was there, `objectAttributes` included. The node sends no callbacks, and the
result's `provenance` labels the declaration `assumed`. What your tenant's node
writes is for you to find out: log `nodeState` in a script after it once.

For a Protect evaluation, that is the outcome plus whatever your later scripts read, such as
the risk result.

A list of these gives one for each time a journey reaches the node, in order, which is what a
journey that retries needs: an evaluation that fails, then passes. Each journey starts the list
again, and a visit past its end is a fault. A captcha counts as visited when its answer is accepted.

`JourneyOptions.esv` takes an ESV's full name (`esv.my.flag`) or, as `defineSuite`
does, what follows `esv.` (`my.flag`), so both can be given the same map. A script that
reads an ESV the map does not name fails the test, as in `defineSuite`. Give it as `null`
to say the environment lacks it, or set `JourneyOptions.esvUndeclared: "absent"` to say that of
every ESV not named.

The `http` mock may also return `{ failure: { kind: "refused" | "unknown-host" } }` or
`{ failure: { kind: "connect-timeout", address, port } }`: the script's `httpClient.send(...).get()` then throws the
JavaException the tenant throws (doc 25, "httpClient connection failures").

**`idRepository`** in a decision script reads and writes the IDM emulator's `alpha_user`
records under their AM attribute names (doc 14, "`idRepository` in a journey"): an identity sees
an `openidm.patch` made since, and `store()` is visible to `openidm`. Reading a relationship by its
AM name (`fr-idm-managed-user-roles`) is missing, links or none; read it with `openidm`. That `store()` runs no
IDM policy, hook or mapping is assumed.

**The custom-attribute bag.** A journey keeps `fr-idm-custom-attrs` as the IDM record's `custom_*`
properties and nothing else. `store()` of one JSON object of such keys replaces them all, and `{}`
clears them. Any other bag AIC would accept (`[]`, unprefixed keys, null or empty-list values, JSON
that is not an object) fails the test, because the record cannot show it.

**`noSession`** on the journey gives a success with no `tokenId` (doc 25, "A journey with noSession").
On an inner tree, under a session, or with session properties or a persistent cookie, it is a fault. That it asks for input and fails as any other journey is assumed, and with `logSink`, its
log having no `AM-SESSION-CREATED` is assumed.

**`ConfigProviderNode`** runs its script on each request that reaches it and then behaves as its
`nodeType` node with the `config` the script set (doc 25, "Configuration Provider"). A script that throws or sets
no usable map gives `CONFIGURATION_FAILED`. The script runs even when the node's outcome is
declared. Wrapping a type the emulator does not run needs
`declaredOutcomes` for the node.

**Device nodes.** Device Profile Collector, Device Match and Device Profile Save run as measured
(doc 25, "Device nodes"). `JourneyOptions.deviceProfiles` says what AM already holds, by user
`_id`, and `journey.deviceProfiles(userId)` reads it back. A match against a profile older than the
node's `expiration`, and `useScript: true`, are missing.

**Exchanging the session for tokens.** `journey.exchangeSession(tokenId, { clientId, scopes })` does what an
application does after a login: `authorize`, then `access_token`, by the authorization code flow
(doc 05, "Authorization code from a journey session"). The realm's or the client's next-gen access token
modification, may-act and claims scripts run, with `session`, `identity`, `openidm` and the rest bound to this
emulator's own session and records.

```ts
const journey = new JourneyEmulator(config, jvm.runner, idm, {
  oauthSecrets: { "my-app": "made-up" }, // an export holds no secrets
});
const { status, body, idToken, accessToken } = await journey.exchangeSession(
  tokenId,
  {
    clientId: "my-app",
    scopes: ["openid", "profile"],
  },
);
expect(idToken).toMatchObject({ my_claim: "gold" });
```

`idToken` and `accessToken` are the decoded claims; `body` has the tokens as sent. A script that writes the
user is checked by reading `idm` afterwards. `readExportedJourneys` reads the clients
(`realm-config/agents/OAuth2Client/`) and the provider (`services/oauth-oidc.json`); otherwise pass
`oauthClients` and `oauthProvider` to `JourneyConfig`, each document as the tenant stores it.

**Refreshing the tokens.** A client whose `grantTypes` has `refresh_token` also gets a refresh token.
`journey.refreshTokens(refreshToken, { clientId, scopes })` exchanges it as the application would, and gives
the same reply as `exchangeSession`; `scopes` is for asking for fewer. In both, `refreshToken` is the
decoded claims of the refresh token, if one was given: `issueRefreshToken` turns it off for the first exchange, and
`issueRefreshTokenOnRefreshedToken` for a refresh, whose old token then stays usable. The scripts run again, without
`session`. The realm's `persistentClaims` decides which claims of the access token script are still there
(doc 05, "Refresh tokens" and "Persistent claims").

```ts
// `body` is the exchange's, above.
const { refresh_token } = body as { refresh_token: string };
const refreshed = await journey.refreshTokens(refresh_token, {
  clientId: "my-app",
});
expect(refreshed.accessToken).toMatchObject({ my_kept_claim: "gold" });
```

For a test of the endpoints themselves, `journey.requestOAuth({ method, path, form, cookies })` takes
`authorize`, `access_token` and `userinfo` and gives the status, `headers` (`location`) and body.
`authorize` needs `cookieName`. `journeyHttp` serves the same paths. Refusals, PKCE, code reuse and the expiry
of codes and tokens answer as measured. A session ends after its `maxSessionTime` or `maxIdleTime`, 120 and
45 minutes unless the journey set them, by the `now` of the options. These requests leave no log record.

**A client with its own journey (`treeName`).** `exchangeSession` takes the `tokenId` of that journey, run by
name, or a `sessions` fixture. The session of another journey gets what AM gives it: a 302 to the login page and no tokens. To test the
redirects themselves, `requestOAuth` the `authorize`, run the journey with the `authIndexType` and
`authIndexValue` of its `location`, then request the `goto` with the new session (doc 05, "What a pinned
client's transaction accepts"). A client's `defaultAcrValues` need the realm's
`advancedOIDCConfig.loaMapping` in `oauthProvider`, which an export has.

A claims script replaces one of AM's own id token claims only when `overrideableOIDCClaims` names it:
the client's list where `providerOverridesEnabled` is on, otherwise the realm's (doc 05, "Claims a
script may override"). A replacement of the wrong type for `iss`, `sub`, `aud`, `exp`, `iat`, `nbf` or `jti`
fails the exchange, as AM does. Two are taken whatever the list says: a `sub` that is text, which
brings the script's `subname` or none, and `sid`. Where AM keeps its own value, the script's type does not matter. AM
writes a script's `5` as `5.0` in the id token's JSON and the emulator as `5`, which decode alike.

The tokens are signed with a key of the emulator's own. An access token it issued also works on
`idm.request`, as its user ("An end user's requests"). These are faults: a legacy script (migrate it to next-gen), any other
grant or response type, a refresh token used twice where the realm has a `refreshTokenGracePeriod`, `prompt` and the other `authorize` parameters nothing here reads, encrypted or
opaque tokens, a client or realm setting whose effect is not modelled (a scope validation script, pairwise subjects and so on), the consent page (a `GET` for a client whose `isConsentImplied` or `clientsCanSkipConsent` is off), and `profile`, `email` and the like without a claims script.

**Strings built with `+`.** AIC refuses one as an `httpClient` header value, and so does the
emulator, a top-level variable and a member of a stored object included. One difference remains:
stored inside an object and read by a **later node in the same request**, AIC still refuses it,
while the emulator has an ordinary string. `setAttribute` refuses one in its list too. Wrap such
values in `String(...)`.

The caller supplies one IDM emulator per test, shared with the journey, so
script `openidm` calls execute managed hooks in that instance. `fork()` shares
frozen config and the runner, forks IDM records, copies authentication snapshots,
and shares failure history. The caller closes the runner. `journeyHttp(journey)`
implements `AicIo.http` for the existing `invokeJourney`/`driveJourney` transport;
no parallel callback driver or verdict implementation is introduced.

The REST result uses `{status, body, rawBody?, provenance, emulation?}` just like
IDM. Callbacks use the tenant `{authId, callbacks}` output/input envelopes;
`aic/callbacks.ts` fills their inputs unchanged. Queued callbacks beat `goTo`;
the node runs again on resume. Shared state survives, transient survives
callback-free edges and is dropped at a round trip. Inner trees share shared
state, isolate their transient state and restore outer transient state. Callbacks
inside an inner tree resume there and inner trees nest; a Page inside an inner
tree works like any Page, with its own header/description/stage (doc 25). A throw in
an inner tree's script fails the whole journey with 401, and is missing under an
evaluator with `displayErrorOutcome`. Unsupported bindings, unsupported tree
flags and unmocked HTTP are fatal missing behavior, even if script catches or
`finally` tries to hide the failure. So is every `rhino-local:` diagnostic the
binding runtime raises for behaviour it does not model (an argument count whose
range is a guess, `new JsonValue(...)`, and so on): in a journey the runtime's
diagnostic constructor, `__rhinoLocalFail`, is a Java function that fails the
run, so the decision never depends on an error's text. Errors the runtime
emulates from AIC (`keySet()` on a request map, a `consentMappingCallback`
field refusal, an argument count AIC itself refuses) stay catchable in a
journey, as they are on the tenant. `utils` members measured in `docs/api/12` run locally and record
that provenance; any other `utils` member is refused.

Node effects are serialized in Java from the values themselves, never through a
script-reachable `JSON.stringify` or `toJSON`. Shared and transient state, queued
callback arguments and `openidm`/`httpClient` arguments must be plain JSON: a
custom or null prototype, an accessor, a non-enumerable property, an array
expando or hole, a cycle, `undefined`, a non-finite number, a function or a host
object is missing, never rewritten or thrown as a catchable error. The measured
exceptions (`docs/api/12`, 2026-11-04): `undefined` anywhere in an
`httpClient.send` body, including `body: undefined` itself, goes out as `null`;
and a top-level `undefined` field of `openidm.create` content is sent as `null`,
so a schema `default` does not land and a `NOT_NULL` policy refuses it.
Nested `undefined` in
`openidm` content goes out as `null` too, `openidm.action` content included (2026-12-27 and 2026-12-29),
and an `openidm.action` parameter that is `undefined` or `null` is left out; an array element inside a
patch's `value` and any other parameter that is `undefined` stay missing. The HTTP mock receives the body as parsed
JSON and, as its third argument, `{ bodyText }`: the text AIC would send, where
every JS number is a Java double (`1` is `1.0`), a boxed `java.lang.Integer` or
`Long` is written as is, and no `body` key is `""`. Strings and keys are
escaped as measured: in printable ASCII only `"` and `\` (no `\/`), other BMP
characters raw (U+2028 included), `\n` and `\t` short, other C0 controls and
every astral character or lone high surrogate as upper-case `\uXXXX`. That is
measured for an object body sent with `Content-Type: application/json`. Each
other shape is rendered the same way and labelled assumed with its reason: no
such header, a string or top-level non-object body, `\r`/`\b`/`\f`, a C1
control, a lone low surrogate, a
fraction or an integer past 1e6, or a number the script engine holds as a Java
Integer (written as an integer, which is measured for `s.length`, `indexOf` and
`size()` results and assumed for a `JSON.parse` result). A `form` request goes out
urlencoded as Java's `URLEncoder` writes it, with the content type AIC sets, and the
mock's third argument carries it as `contentType` (docs/api/12 §6); a
non-string value is missing. A string a script built with `+` is a Rhino
`ConsString`, which AIC does not treat as a `java.lang.String` (docs/api/12
§7): as a header value (and a number, a boolean, an object or a `new String`)
`send` throws the tenant's catchable `InternalError: Cannot add values for key
'Authorization': Bearer abc`, and as the `body` it goes out as a JSON string
(`"a=1&b=abc"`, quotes included) under `application/json; charset=UTF-8`,
replacing the script's header, which is why a urlencoded token body built by
`+` gets a 400 there; `.toString()`, `String(x)`, `concat`, `slice`, `join` and
`replace` results are plain strings and pass. A `form` value or a `method` built
with `+` is missing behaviour. `objectAttributes` that a node
wrote, or that crossed a callback round trip, reaches the next script as a Java
map (`get`/`put` work); its printed form is measured, the methods are inferred
and labelled assumed.

The guarantee is against accidental false passes from realistic scripts, not a
sandbox. AM's global scope cannot be made read-only, so a script that
deliberately rebinds the runtime's own globals — `__rhinoLocalFail`,
`__rhinoLocal`, built-ins such as `Error.prototype` or `Object.prototype` — can
still change what the local runtime does. The cheap paths are closed: refusals
and diagnostics are classified in Java by which function ran, and the harvest
reads the runtime object handed to Java before author code, not a global.

AuthIds use signed immutable local snapshot references (assumed format).
Suspended snapshots may be replayed; tampering returns the measured 400. A fork
accepts snapshots present when it forked; a parent's later snapshots are not
present there. An answer that logged in may be replayed too, as on the tenant. The
replay starts from the shared state its `authId` was issued with, and mints another
token if that state, or the replay's own session, names the user. If only the ended
session did, the replay is the empty 500. Session tokenIds are local UUIDs;
principal existence is not modeled; the session properties a script or node put
are on `result.session`, without the ones the tenant also carries over from a
session it replaces. Success is currently
measured only for realm alpha. `existingSession` can be supplied as complete flat
string-map fixtures under `sessions: { [cookieValue]: properties }` with an
explicit `cookieName`; unknown cookies fail missing instead of inventing session
properties. Newly issued tokenIds do not synthesize such a session fixture.

Declared outcomes are assumptions, not implementations of the named node. They
carry `assumed: declared by test: <tree>/<node> -> <outcome>`, with the node's type in place of the tree for a
type the emulator otherwise runs or knows as a node of its own (Validated Username, Captcha, `extra-nodes.ts`). Known type
vocabularies come from doc 25, including Page's last stored child's outcomes.
Undeclared types are missing. Basic Name/Password/TextInput/TextOutput/HiddenValue
callback wire shapes reuse the AM binding runtime; other wire types remain
missing until implemented. Input defaults, local Java collection facsimiles,
initial ambient state values, HTTP response fixtures and AM host-error adapters
retain explicit assumptions. The request's provenance distinguishes these from
the measurement agent's doc 25 rows; those rows were not measured by this agent.

`timeoutMs` bounds each script job (default 10 seconds); `maxTransitions` bounds
a callback-free request (default 1000 transitions). Exhaustion is an audited
emulation failure. Malformed JSON and callback shapes, callback metadata that
no longer matches a signed snapshot, and non-finite/negative-zero host values
remain missing rather than becoming plausible answers. The ambient duration
key's initial value/bucket is explicitly assumed; ordinary caller-written shared
state is preserved even when its key has an ambient name.

Page executes children in config order, merges their callbacks inline, and routes
by the last child's outcome. Each scripted child receives only its own answers.
A non-last child with multiple known outcomes is rejected by `JourneyConfig`
with a `RangeError` carrying the measured `400 Invalid config: Only the last
node in a page can have more than one outcome` diagnostic. Construction is the
local config-loading boundary; this core does not expose node PUT. Declaring an
outcome for any emulated node (including a Page child) throws `TypeError` when
constructing `JourneyEmulator`, so declarations cannot bypass its implementation. The one
exception is `ValidatedUsernameNode` (below): declared on its own it is used, and declared as a
Page child it is missing when the Page runs.

Username/Password collectors write shared username/transient password.
AttributeCollector (`validateInputs: false`) uses string-property titles from
the shared IDM schema, emits the two-input attribute callback, and writes shared
objectAttributes. Empty required fields re-send the Page with empty
failedPolicies: attribute callbacks echo their submitted value (measured), while
an accepted sibling's other callbacks go out as first sent — a PasswordCallback
never carries the password (measured), other types are labelled assumed. A
scripted child after a sibling that rejected the submission is missing before it
runs, since whether AM runs it is unmeasured. `ValidatedPasswordNode` (`validateInput: false`) writes
transient password and transient objectAttributes. `nodeState.get` returns the
whole transient value when present, otherwise shared; objectAttributes maps are
never merged across these buckets. Extending that shadowing to other caller keys
is labelled assumed. Every callback carries a top-level `_id` counting across the
journey, and shared `pageNodeCallbacks` is the measured map of callback `_id` to
child index, accumulating over re-sends and revisits (doc 25).
Page discovery evaluates every script child once for real and retains its state
effects, ignoring its goTo (measured); submission evaluates each child again.
`withErrorMessage` beside queued callbacks is not in the response, and is the
message of a later 401 that sets no other; a Page loses its child's (measured).
In a discovery run whose child queues no callbacks it is missing.

IdentifyExistingUser queries the same IDM emulator and writes shared _id,
username and the identifier in shared objectAttributes. When
`objectAttributes[identityAttribute]` is present it is the only lookup value:
a hit overwrites `username`, a miss is `false` with `username` untouched and no
fallback; `username` is used only when that key is absent or `null`, and an
empty string, as a blank optional AttributeCollector answer writes it, is
looked up and fails (measured 2026-11-04). The IDM emulator's `eq` ignores
letter case and leading/trailing spaces on `alpha_user` strings, and
`gt`/`ge`/`lt` on `userName` ignore case (measured on the probed properties;
the rest of `alpha_user`, `le` and ordering on other properties are assumed),
so Identify finds a mixed-case or space-padded input and `username` takes the
stored case. A query whose answer for a record turns on an unmeasured case or
space rule (another managed type, `sw`, `co`, non-ASCII folding, repeated
interior spaces), on Unicode normalisation, on an unmeasured type mismatch (a
quoted integer is decided only on `alpha_user`, and a quoted literal against a
number only on a type `repo` declares generic), on a decimal literal against a
number, on `pr` of an explicitly empty string or object, on `pr` of an empty array outside
`alpha_user` (absent) and a type `repo` declares generic (present), on a pointer
through an array, or on `telephoneNumber`, a date or an integer attribute beyond
what the 2026-11-06 probe measured on `alpha_user` (`docs/rhino-local-gaps.md`) is the
`openidm-query-filter` fault, since either answer could be a false pass; one
whose answer does not turn on it, in any operand order, is not. CreateObject uses that
emulator's create path (including managed hooks and the caller-supplied IDM
policy evaluator) and writes no journey state. Missing-required policy rejection
routes to FAILURE; the broader mapping of IDM 400/403 to FAILURE is assumed.
PatchObject uses the identity attribute or username, ignores _id for lookup,
and aborts with 401 when an identifier names nobody. Identify/Create do not add
an extra principal-existence check at Success: doc 25 does not establish one.
Create alone leaves username absent and therefore cannot produce a session.

#### Built-in node types added from the 2026-11-25 measurements

`src/journey/extra-nodes.ts` holds these; each row is measured in doc 25
("Built-in node types"). Config is read from the node JSON as the tenant stores
it, and the node `PUT` refusals are raised by `JourneyConfig` as `RangeError`s
carrying the tenant's `400` text.

- `DataStoreDecisionNode` checks shared `username` (a username only in
  transient state aborts 401, as on the tenant) and the password from either
  bucket against the IDM emulator's `alpha_user`, case-insensitively on
  `userName`, and writes no state. The IDM emulator now keeps the plain text of
  a password it stored, so it can answer this (fidelity, not security). An
  account that is inactive or has no password is `missing`.
- `SetSessionPropertiesNode`, `SetPersistentCookieNode`: the result of a
  successful `request` carries `session: {properties, maxIdleTime?,
maxSessionTime?}` (minutes) and `cookies` (the persistent cookie, `Secure`
  always set, `Expires` = now + `maxLife` hours, `SameSite` lower-cased);
  `journeyHttp` emits them as `Set-Cookie`. The persistent cookie's value has the
  tenant's shape: an HS256 JWS (`cty` JWT) over a five-part JWE. The outer part
  is a real HMAC under `hmacSigningKey` (a plain string, or `{"$string": ...}`
  with a literal or an `&{esv.…}` placeholder from `JourneyOptions.esv`); the
  inner part is sealed with A128CBC-HS256 under a constant key of the emulator's
  own (`alg` is `dir`, not the tenant's RSA1_5), carrying `sub`, `iat` and `exp`,
  which are the emulator's claim names. So a cookie one emulator issued is read
  by any other, `PersistentCookieDecisionNode` takes the user from the sealed
  part (not the signing key), and a hand-signed cookie with plain claims is a
  401, as measured (doc 25, "Persistent cookie value"). Not modelled: the RSA
  key wrap, the tenant's claim names, an expiry rule beyond `exp`, `idleTimeout`.
  A configuration with no `hmacSigningKey` ends as the tenant's empty 500.
  Request cookies need no `cookieName` option: they reach the nodes, and only
  one whose value is a configured `sessions` key is refused for want of a name. The emulator does **not**
  mint a session cookie or build `existingSession` from a newly issued tokenId.
- `SetCustomCookieNode`, alone or in a `ConfigProviderNode`: the cookie is in the result's `cookies`
  and a `Set-Cookie` header from `journeyHttp`, on whatever response the request ends with, a
  failed login and a journey with `noSession` included. `Secure` is always set, as AM does whatever
  `useSecureCookie` says. In a provider's `config`, `sameSite` is required and must be in upper case
  (doc 25, "Set Custom Cookie"). Faults: a control character or one outside Latin-1; a quote, tab or
  outer space in the name, path or domain; most lists as a provider's `value`.
- `OneTimePasswordGeneratorNode` writes shared `oneTimePassword` (digit string,
  leading zeros kept) and `oneTimePasswordTimestamp` (epoch seconds); lengths
  above 8 abort 401 as measured.
- `RetryLimitDecisionNode` counts in shared `<nodeId>.retryCount`. The user
  attribute behind `incrementUserAttributeOnFailure` is not modelled (no
  IDM-visible change was measured).
- `AcceptTermsAndConditionsNode` sends `TermsAndConditionsCallback`; the terms
  come from `JourneyOptions.termsAndConditions` (`{version, terms,
createDate}`), the tenant takes them from a realm service. The accept
  timestamp carries milliseconds then zeros; the tenant's nanoseconds are not
  reproducible.
- `product-CaptchaNode` is a **stub**: the `ReCaptchaCallback` shape is
  measured, but the provider verdict could not be reproduced on the tenant, so
  the outcome must come from `declaredOutcomes` (undeclared is `missing`).
  `reCaptchaV3` is not modelled. `JourneyOptions.now` replaces the clock.

`SetFailureUrlNode` (doc 25, "Failure URL", 2026-12-24) is implemented too.

Also implemented from the second batch (doc 25 sections of the same date):
`AnonymousUserNode`, `SetSuccessUrlNode`, `SetStateNode`, `ModifyAuthLevelNode`,
`AuthLevelDecisionNode`, `MessageNode`, `ChoiceCollectorNode` (new
`ConfirmationCallback` and `ChoiceCallback` support),
`ValidatedUsernameNode` (below),
`OneTimePasswordCollectorDecisionNode` and `PersistentCookieDecisionNode`
(reads the request cookie). Username and Password collectors re-prompt on an
empty answer. Stubs whose outcome comes from `declaredOutcomes`: push nodes,
`PollingWaitNode`, `product-Saml2Node`, the OTP senders and a few display
nodes.

`ValidatedUsernameNode` with `validateInput: true` sends the property's policies from
the schema in `IdmConfig` (the tree's identity resource) and judges the answer by them
and by the users in the store, as an IDM write is judged; `JourneyOptions.attributePolicies`
is not used. A property with a `pattern`, an `enum`, a `default`, no title or a policy of
your own is `missing`, and so is an `IdmEmulator` with its own `policy`. For those, and for a
test that wants to skip the callback, declare its outcome in `declaredOutcomes`, which
always stands in for the node (standalone only).

`ValidatedUsernameNode`, `MessageNode` and
`GetAuthenticatorAppNode` run standalone and as `PageNode` children, as measured
(doc 25, "Nodes as Page children"). A `MessageNode` must be the last child, and a
page whose only child is a display node, a one-time-password collector or a choice
collector leaves no `pageNodeCallbacks`. An empty or blank answer to a
`MessageNode` or `ChoiceCollectorNode` is `missing` (unmeasured), not index 0.

ESV placeholders in node configuration (`&{esv.…}`, bare or wrapped as
`{"$string": …}`, `{"$int": …}` or `{"$bool": …}`) resolve from
`JourneyOptions.esv` for the emulated node types and for custom node
properties; `$bool` follows Java's `parseBoolean` (doc 25, "ESV placeholders in
custom node properties"). An unconfigured ESV is `missing`.

Custom Node Designer types: put the type definition in
`JourneyConfigInput.customNodeTypes`, keyed `designer-<serviceName>`
(`outcomes`, `errorOutcome`, `inputs`, `outputs`, `script`, `properties`). The
script runs as an ordinary top-level script in a scope of its own, with
`properties`, `nodeState` (`get` and `putShared` only), `systemEnv`
(`getProperty` only, reading `JourneyOptions.esv`) and `outcome` defined in
it. A read of a next-gen Scripted Decision binding other than these
(`openidm`, `httpClient`, `logger`, `action`, …, plus `existingSession`,
`require`, `sharedState` and `transientState`) is `missing`, naming it
(`custom node binding: openidm`), whether read bare or through `this`; so is a
call to any other method the next-gen `nodeState` has
(`custom node binding: nodeState.getObject`). The emulated `systemEnv` has no
other member, so `systemEnv.getSecret` reads `undefined` and calling it is a
`TypeError`; what the tenant's other members do is unmeasured. Anything else is ordinary
JavaScript: an unknown global is a `ReferenceError`, and the legacy
`nodeState.getShared` / `getTransient`, absent from the next-gen `nodeState`
(doc 25), are a `TypeError` when called; both are throws like any other. A
bare `typeof` of an unbound binding is `"undefined"`, as for any unbound name
(`typeof this.httpClient` refuses), and `"logger" in this` is `false`. A name
the script declares or assigns at its own top level (`var logger = …`) is its
own and is never refused, and declarations hoist as in any script; a helper's
locals and declaration-like text in a string or comment leave the refusal in
place. Top-level `const` and `let` behave as in a Scripted Decision script (doc
12). `outcome` routes by the string value the host reads when the script ends,
computed (`'o' + suffix`) or literal; a `new String('ok')` object is not a
string and is treated as unlisted. That is the host's read, not the script's: a
script that reads back a top-level `outcome = 'o' + suffix` sees
`typeof outcome === 'object'`, and `outcome === 'ok'` is false, while a
`join` reads back as a primitive. Doc 12 measures the same top-level coercion
in a Scripted Decision scope; a custom node's read-back and the routing of a
boxed string are unmeasured. A throw or
unlisted outcome takes `Script Error` when `errorOutcome` is set; without it the
journey fails with `401` at the top level, and in an inner tree, which is
unmeasured, it is `missing` (`inner tree script exception`). Not modelled:
the `inputs` read restriction, and `outputs` (also unrestrictive on the tenant).
The OTP expiry boundary, cookie expiry and `idleTimeout` are
unmeasured. In a Page, a `ValidatedPasswordNode` with `validateInput: true` is
judged as it is alone, which the run reports as assumed, and a validate-only answer to one is `missing`.

An Attribute Collector accepts a slash path (`preferences/otp`): the schema is
walked a segment at a time, the callback is named by the path and the value is
stored nested. Only a string property is built, and it is taken from the
measured boolean case, so the run says so.

Captcha (as the last child) and Terms and Conditions are accepted as Page
children, a Page sends its `pageHeader` and `pageDescription` as `header` and
`description`, and a Page whose children queue no callbacks passes through.

Patch Object's `ignoredFields` drops each named attribute (`sn` or `/sn`, case-sensitive) from the patch, from either `objectAttributes` map (docs/api/25).

Identify Existing User with no identity value (none, empty, or only nulls) takes `false` and
writes nothing, as measured (docs/api/25).

Gaps in this set: the persistent cookie's `secretLabelIdentifier` signing, claims
and `idleTimeout` are not modelled.

validateOnly on a passing attribute value, a policy requirement other than `REQUIRED` / `VALID_EMAIL_ADDRESS_FORMAT`, validated-password validation beyond the `JourneyOptions.passwordPolicy` fields (`minLength`,
`characterSets` as `"0:<chars>"`, `minCharacterSets`), a key held as an object in both split objectAttributes maps, conflicting identity
sources for Patch, a null identity source for Patch, `httpClient.send` with no URL, Patch with neither an
identity value nor objectAttributes, a non-object shared objectAttributes under
AttributeCollector or Identify, `ValidatedPasswordNode` over an existing
transient objectAttributes, a `ValidatedUsernameNode` Page child with a
declared outcome, a Page with more than one `ValidatedUsernameNode` that validates, a
scripted decision whose script has another `context`, callbacks
posted without an authId to an entry node other than a scripted decision, a
non-array `outcomes` configuration and Patch patchAsObject (and `ignoredFields` that is not a list of plain attribute names)
remain fatal missing behavior when
reached. A Page that holds a Page is refused when the configuration is loaded,
with AM's measured `400 Invalid config: Illegal child node type: PageNode`
(doc 09). Policy evaluation is not copied
into the journey layer: managed writes use the existing IDM policy seam.

AttributeCollector with `validateInputs: true` (doc 25, 2026-11-25) takes its
policy from `JourneyOptions.attributePolicies`, the sibling of `passwordPolicy`
(the tenant reads both from IDM, so the caller supplies what the tenant
reported): `{ mail: { policies: <the callback's policies, verbatim>,
requirements: ["REQUIRED", "VALID_EMAIL_ADDRESS_FORMAT"] } }`. A failing page is
sent again with answers kept and `failedPolicies` as JSON text; `validateOnly`
re-sends. An attribute with no entry, or any other requirement, is missing.

### Journey log records (`logSink`)

`JourneyOptions.logSink` makes the journey emulator write the AIC log records an
`authenticate` request produces into a `LogSink` (`src/logs/record.ts`), in a
tenant's order. Without a sink nothing is emitted and nothing else changes.
`now` (epoch nanoseconds, default real time) is injected, so a virtual clock
drives the timestamps; `origin` spells `http.request.path` when the request has
no `url`; `latencyMs` overrides the measured `response.elapsedTime`. The request
may carry `url`, `clientIp`, `userAgent` and `transactionId` (or the
`x-forgerock-transactionid` header, which becomes `<id>/0`).

Per request, in order: `am-access` `AM-ACCESS-ATTEMPT`; each script's `logger.*`
lines (`am-core`, `trace` never, `debug` and up as the sandbox emits them, logger
`scripts.AUTHENTICATION_TREE_DECISION_NODE.<script id>.(<script name>)`); one
`am-authentication` `AM-NODE-LOGIN-COMPLETED` per node that completed
(`nodeOutcome` is always a string); `AM-TREE-LOGIN-COMPLETED` when the tree ends;
the am-core 401 WARN; `am-access` `AM-ACCESS-OUTCOME`. Every record of one
journey, across its round trips, carries one `trackingIds[0]`. A script that
throws writes no node record and the measured am-core ERROR and three WARN
lines; an abandoned journey simply stops. A decision script may assign a
top-level `auditEntryDetail` (a string or an object): it lands in that node's
record as `nodeExtraLogging.auditInfo` (keys sorted, `undefined` as `null`;
`null` or unassigned writes nothing; an array, number or boolean fails the tree
with 401; a throw writes nothing). `nodeState.putShared("auditEntryDetail", ...)`
does not count. Shapes: `docs/api/08-logs.md` ("Script logger lines, and the
node completion record") and `docs/api/25-journey-runtime.md` ("What a script can
put in the audit log"). To read a script's output back in a test, collect the
records and filter: the script's `logger.*` calls are the `am-core` records whose
`payload.logger` starts `scripts.` (`payload.level`, `payload.message`, already formatted, in call order), and an
`auditEntryDetail` assignment is `payload.entries[0].info.nodeExtraLogging.auditInfo`
on the `AM-NODE-LOGIN-COMPLETED` record of its node:

```ts
const records: LogRecord[] = [];
const emu = new JourneyEmulator(config, runner, idm, {
  logSink: { emit: (record) => records.push(record) },
});
await emu.request({ method: "POST", path: "authenticate", query, body: {} });
const lines = records
  .filter((r) =>
    String((r.payload as { logger?: string }).logger).startsWith("scripts."),
  )
  .map((r) => r.payload);
```

The successful end `AM-TREE-LOGIN-COMPLETED` was never
measured (the sandbox answers 500); it is written in one function,
`RequestLog.treeSucceeded` in `src/journey/emit.ts`, so a measurement changes one
place. Every other unmeasured choice is marked `UNMEASURED` in that file.

### `failAt`

`JourneyOptions.failAt({tree, nodeId})` is a harness hook for the demo driver,
not an AM behaviour. When it answers true for a node that is about to complete
normally, the node's record is written with `nodeOutcome` `"false"`, the tree
ends in `AM-TREE-LOGIN-COMPLETED` with a failure, and the request answers 401
`Login failure`, whatever the node's own script decided. Absent, nothing
changes.

## Demo driver

`src/demo/` and `aic-emulator-demo` drive synthetic traffic through the journey
emulator into the monitoring logs server, so a log-anomaly demo has a tenant to
pull from. **Everything it writes is synthetic.** Journey records come from the
real engine running the journeys you give it; the non-journey OAuth2 token and
IDM read traffic is invented from the mix file and writes only `am-access` /
`idm-access` records and the `am-core` / `idm-core` lines the mix lists.
Synthetic IDM core lines use `text/plain` in the form `SEVERE: Example message`
with the configured level and message. Users
are `user0001@example.com` style, networks are the CIDRs you name, and the
mix refuses any email domain that is not reserved for documentation.

```sh
API_KEY_ID=... API_KEY_SECRET=... KIKORI_CLOCK=clock.json \
  aic-emulator-demo --journeys journeys.json --mix mix.json \
    [--breaks breaks.json] [--projects projects.json] [--issues issues.json] \
    [--control-port N] [--port 8080] [--seed demo] [--scale 1] \
    [--concurrency 8] [--retention-days 30] [--requests-per-minute 60|off]
```

`--projects`, `--issues` and `--control-port` are the live-control additions
(see "Live control" below); without them the run is what it always was.

It starts the logs server, then runs the driver on the shared clock until
SIGINT. It runs journeys on Java 25 like the rest of the package; from a source
checkout (not the packed tarball, which ships prebuilt classes) that has to be a
JDK, since the runner classes are compiled on first use: point `JAVA_HOME` (or
`AIC_SCRIPT_TESTER_JAVA_HOME`) at a JDK 25, or it fails with `spawn javac ENOENT`. It prints a status line every 30 s (journeys started, finished, errored, lag). On SIGINT or SIGTERM it prints the final report (journeys by outcome, errored by status, then the same by tree with the answers drawn and any positional-fill mismatches) and exits `1` if any journey hit an engine `501` (an unmodelled behaviour) or `400`, else `0`.

**Journeys file.** One JSON object: the `JourneyConfig` input (`realm`, `trees`,
`nodes`, `scripts`) plus two optional keys. `idm` is an IDM config, for nodes
that read or write managed objects and for seeded users (below). `engine` holds
the tenant settings every engine the driver makes is given, the same ones a
`JourneyEmulator` takes as options:

```json
{
  "realm": "alpha",
  "trees": {},
  "nodes": {},
  "scripts": {},
  "idm": { "sync": { "mappings": [] }, "managed": { "objects": [] } },
  "engine": {
    "esv": { "esv.my.variable": "value", "esv.unset.one": null },
    "esvUndeclared": "error",
    "declaredOutcomes": { "<node id>": "<outcome>" },
    "passwordPolicy": {
      "minLength": 8,
      "characterSets": ["1:0123456789"],
      "minCharacterSets": 1
    },
    "cookieName": "session-cookie",
    "termsAndConditions": {
      "version": "1",
      "terms": "...",
      "createDate": "2026-01-01T00:00:00.000Z"
    },
    "attributePolicies": {
      "mail": {
        "policies": {},
        "requirements": ["REQUIRED", "VALID_EMAIL_ADDRESS_FORMAT"]
      }
    }
  }
}
```

`esv` names are full (`esv.` first) and feed both `systemEnv.getProperty` in
scripts and `&{esv.…}` placeholders in node configuration. A script that reads an ESV not named
there is an error, unless `esvUndeclared` is `"absent"`. A `declaredOutcomes`
value is an outcome or `{ outcome, shared, transient }`, or a list of them, one for each visit, and its
id must name a node in the journeys (a tree's node, or any node in the `nodes`
buckets, which is where a page's children are), and one for a node type the emulator
implements, other than a `ValidatedUsernameNode` outside a page, stops the start (the engine
refuses it). Unknown keys and wrong types
are refused with their path in the file, all at once. The driver's own hooks
(`http`, `logSink`, `now`, `origin`, `latencyMs`, `failAt`) are not settings and
are refused here, as are `sessions` (a per-request fixture) and the engine
limits `maxTransitions` and `timeoutMs`.

**Mix file** (`version: 1`; every refusal names its path in the file):

```json
{
  "version": 1,
  "tenant": { "host": "tenant.example.com", "realm": "alpha" },
  "journeys": {
    "tree-a": {
      "rate": { "perHour": 600, "daily": [24 numbers], "weekly": [7 numbers] },
      "users": {
        "count": 500, "domain": "example.com",
        "object": "alpha_user",
        "records": [
          { "share": 3, "record": { "userName": "{username}", "mail": "{email}", "givenName": "Demo", "sn": "{username}" } },
          { "share": 1, "record": { "userName": "{username}", "mail": "{email}", "givenName": "Staff", "sn": "{username}" } }
        ]
      },
      "networks": [{ "cidr": "198.51.100.0/24", "share": 1 }],
      "userAgents": ["..."],
      "latencyMs": { "medianMs": 30, "p95Ms": 90 },
      "abandon": 0.1,
      "steps": [{
        "thinkSeconds": [1, 5],
        "answers": [
          { "label": "good", "outcome": "success", "share": 0.8, "fill": { "NameCallback": "{username}" } },
          { "label": "bad", "outcome": "failure", "share": 0.2, "fill": { "NameCallback": "intruder" } }
        ]
      }, {
        "answers": [
          { "label": "accept", "outcome": "success", "share": 1, "fill": [null, true, 0] }
        ]
      }],
      "request": {
        "headers": { "Accept-Language": "en" },
        "query": { "locale": "en" },
        "cookies": { "demo-pref": "{userId}" }
      },
      "http": [{ "match": "...", "responses": [{ "share": 1, "status": 200, "body": {} }] }]
    }
  },
  "requests": [{
    "name": "token", "stream": "am-access", "method": "POST",
    "path": "/am/oauth2/realms/root/realms/alpha/access_token",
    "rate": { "perHour": 300 }, "networks": [...],
    "status": [{ "share": 0.95, "status": "SUCCESSFUL", "statusCode": 200 },
               { "share": 0.05, "status": "FAILED", "statusCode": 401 }],
    "core": []
  }]
}
```

A rate is either `{perHour, daily[24], weekly[7]}` (the base rate times a daily
and a weekly multiplier) or `{byHourOfWeek: [168 numbers]}`, hour 0 being Monday
00:00 UTC. Shares need not sum to 1; they are weights. `outcome` is the author's
intent and only labels the driver's tallies.

The optional top-level `retries` object applies to all journeys in the mix.
`weights` gives the relative chances for 0 through 10 retries in order, with
omitted trailing counts at zero. The defaults are
`[0.08, 0.10, 0.17, 0.25, 0.15, 0.10, 0.06, 0.04, 0.025, 0.015, 0.01]`.
Set `weights` to `[1]` to disable retries. `delaySeconds` defaults to `[10, 120]`.
The driver draws a uniform virtual delay from that range after each failure and
draws the retry budget once per initial failure. Each retry starts a fresh
journey and uses the same person, client IP and user agent with new transaction
IDs. The first `NameCallback` whose prompt matches the journey's `loginPrompt`
carries the visitor's submitted login name, even when its position changes.
`loginPrompt` defaults to `User Name`, the prompt emitted by the built-in
username collector. Set it in the journey's mix entry for a different prompt.
Matching ignores case and leading or trailing whitespace.
Success, abandonment or running out of retries ends the sequence.

`fill` says what goes in each callback's first input, in one of two forms. An
object maps a callback type to the value (every callback of that type gets it).
An array answers by position: element `n` is for the `n`th callback of the
round, and `null` leaves that callback's input as the engine sent it. Values may
be strings, numbers or booleans, so a terms checkbox (`true`) or a choice or
confirmation index (`0`) can be answered; only strings have `{username}`,
`{email}` and `{userId}` replaced by the journey's user. A positional array
whose length differs from the round's callback count is not an error, since a
page can change shape: it is applied as far as it goes and tallied in the
report as `fillMismatch`, by tree and round (round 0 is the first callback
response, `steps[0]`).

`request` adds headers, query parameters and cookies to every authenticate round
of the journey, with the same placeholders as `fill`. Headers are sent in the
engine's `string[]` form. The query cannot name `authIndexType` or
`authIndexValue`, in any case or with surrounding space: the driver selects the
journey from its key in the mix, and a lookalike would reach the access log as a
second selector. No query, header or cookie may be named `__proto__`.

**Seeded users.** A journey's `users.records` gives each synthetic person a
managed-object record, chosen by weight. The draw is keyed by the person alone
(the domain and the index), never by the journey or the run seed, so every
journey that names a person gives them the same record. Strings anywhere in a
record take the `fill` placeholders. `users.object` names the managed object
(default `<realm>_user`, the mix's realm). Before the first record is emitted
the driver writes every such person to the IDM emulator with
`PUT managed/<object>/<userId>`, once each, and a write IDM refuses stops the
start with the person, the path and IDM's error. A person's `userId` depends
only on the index (`userId` of person 1 is `…000000000001` whatever the domain
or count), so journeys whose user ranges overlap in one object share people,
and two journeys that would give the same person different records are refused
when the mix is parsed. Different domains over the same object therefore
conflict as soon as a record carries `{email}`. The IDM emulator runs without a
policy evaluator here, so a write its schema's measured policies refuse stops
the start, and one that reaches unmodelled behaviour is a 501.

A journey's `users.first` (a whole number, default 0) gives it its own range of
people: its person `i` is global person `first + i`, and the username, email,
`userId` and seeded record all follow the global index. So a journey with
`{"first": 9000, "count": 50, "records": [...locked...]}` seeds people 9001 to
9050 with its own records without conflicting with a shared population below
9000; ranges that overlap with different records are still refused. Usernames
are padded to one width for the whole mix: four digits, or the digits of the
largest global index any journey or request names, so a person has the same
username everywhere. This is a behaviour change from 0.4.0-emulator.4, which
padded each journey to its own count and so could give one person two usernames:
a mix whose largest index reaches 10,000 now pads every username to that width,
with or without `first`. A journey of count 50 beside one of count 20000 gives
its first person `user00001`, where 0.4.0-emulator.4 gave `user0001`. The seeding limit counts the union of the ranges in each
object.

Seeding is fast enough to do eagerly: on this machine (22 cores, host JVM, a
six-property record, no `onCreate` hooks), 30 journeys x 500 users in one
object (500 distinct people) seeded in 11-17 ms, and 30 journeys x 500 users in
30 objects (15,000 distinct writes) in 825-853 ms, about 0.06 ms a write.
Parsing that mix, conflict check included, took about 90 ms. Hooks that run
scripts on create would add their own cost per write. Planning holds every
record in memory (a million people took about 4 s and 700 MB), so a mix that
seeds more than 100,000 distinct people is refused when parsed; people one
object shares between journeys count once.

**Breaks** are read from kikori-aic's break file as it is (the same file drives
the generator and the emulator): `endpoint` (a share of requests under a path
fail, and hit requests run `slower` times slower; the path is an absolute-URL
prefix of `http.request.path`, as the generator matches it, so a bare `/am/...`
matches nothing), `node-fails` (a share of
journeys at a node end there), `template` (a new message at a rate in a stream)
and `surge` (extra requests from one network). A window is `[from, to)` in
virtual time. Unknown fields are refused as the Rust parser does. Each break
draws from its own random stream. An injected failure can create retry traffic
after its window closes.

**Live control** (opt-in). For a presenter's panel: change the clock's speed, pause it, move named groups of
journeys ("projects") between ordered states, and switch faults ("issues") on and
off, all while the demo runs. It is opt-in: `--control-port N` starts a second
HTTP server, on 127.0.0.1 only and apart from the logs server (which stands in
for the tenant and has no extra endpoints). `--projects` and `--issues` load the
files below and mean nothing without the port; the bin says so.

**Control API.** JSON over HTTP. There is no event stream: a panel polls
`GET /control/state` (about once a second is plenty) and uses the `PUT` routes.
A refused request is `{"error": "..."}` with 400 (bad body), 404 (no such
project, state or issue), 405, 409 (no clock file in use, or a promotion is in
progress and no other deploy may start) or 422 (a deploy that does not validate).

| Route                          | Body                                       | Effect                                                                                                                                                                                                                                                               |
| ------------------------------ | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /control/state`           |                                            | everything below                                                                                                                                                                                                                                                     |
| `PUT /control/clock`           | `{"rate": 60}` or `{"paused": true}`       | rewrites the `KIKORI_CLOCK` file (atomically, time continuous), so every process sharing it, Kikori included, follows; `rate` 0 pauses; `{"paused": false}` resumes at the last nonzero rate this process saw (1 if it saw none); 409 when `KIKORI_CLOCK` is not set |
| `PUT /control/projects/<name>` | `{"state": 2}` or `{"state": "mfa-fixed"}` | deploys that state, forwards or back, any index; in `promotion` mode it starts a promotion and answers at once (see "Deploy by promotion")                                                                                                                           |
| `PUT /control/issues/<name>`   | `{"on": true, "forMinutes": 10}`           | turns the issue on; with `forMinutes` (virtual minutes) it ends itself; `{"on": false}` ends it now                                                                                                                                                                  |

```sh
curl -s localhost:9090/control/state
curl -s -X PUT localhost:9090/control/clock -d '{"rate": 120}'
curl -s -X PUT localhost:9090/control/clock -d '{"paused": true}'
curl -s -X PUT localhost:9090/control/projects/login -d '{"state": "mfa"}'
curl -s -X PUT localhost:9090/control/issues/sms-provider -d '{"on": true, "forMinutes": 15}'
```

```json
{
  "clock": {
    "virtualNow": "2026-11-18T09:14:03.5Z",
    "rate": 120,
    "paused": false,
    "file": "/run/demo/clock.json"
  },
  "projects": {
    "login": {
      "label": "Login",
      "description": "...",
      "states": [
        { "id": "baseline", "label": "Baseline" },
        { "id": "mfa", "label": "Adds MFA", "description": "..." }
      ],
      "current": 0,
      "changedAt": null,
      "deploy": "promotion",
      "deploying": {
        "to": 1,
        "stage": "restarting-workloads",
        "since": "2026-11-18T09:10:00.25Z"
      }
    }
  },
  "issues": {
    "sms-provider": {
      "label": "SMS provider failing",
      "kind": "http",
      "on": true,
      "since": "2026-11-18T09:12:00Z",
      "until": "2026-11-18T09:27:00Z"
    }
  },
  "driver": {
    "started": 412,
    "finished": {
      "succeeded": 380,
      "failed": 21,
      "abandoned": 9,
      "brokenByEndpoint": 0
    },
    "errored": 0,
    "lag": { "currentSeconds": 0.2, "maxSeconds": 1.5 },
    "records": 5120,
    "recordsPerMinute": 88.4
  }
}
```

Times are RFC 3339 virtual times. Without a clock file `clock` is
`{"virtualNow": ..., "rate": 1, "paused": false, "file": null}`. `changedAt` is
null until a project's first deploy (in `promotion` mode, until the new state
goes live). `deploy` is the project's mode. `deploying` is null unless a
promotion of that project is running: `to` is the target state's index, `stage`
one of `locking`, `dry-run`, `unlocking`, `promoting` or `restarting-workloads`
(a panel can show "promoting..." for any non-null value), and `since` is when
the deploy was requested. The project's `current` and `changedAt` change when
the state goes live, partway through, not at the request. `deploying` is always
null in `rest` mode. `since`/`until` are present while an issue is
on (`until` only when it has an end). `recordsPerMinute` is records per virtual
minute over the last five virtual minutes (0 while paused), sampled once a
real second. `lag.currentSeconds` is how late the last event ran; `maxSeconds` is
the run's worst.

The server refuses a request whose `Host` is not a loopback name or whose
`Origin` is not a loopback origin (403), and answers CORS preflights for loopback
origins, so a page served from another localhost port can call it. There is no
authentication: anything on the machine can drive the demo.

**What a clock change costs.** The demo process refreshes its own clock when it
writes the file, so its driver follows within the pacer's 40 ms. Another process
on the file re-reads it at most once a real second, so a change reaches it within
about 1 s plus its own wait cap. A driver that was behind the clock when it was
paused still finishes events that were already due (it stamps them with their
scheduled time, as ever) and then stops: nothing scheduled after the pause starts
and no record is stamped after it, bar the fraction of a second one request's
records span.

**Projects file** (`--projects`): an object keyed by project name (letters,
digits, `.`, `_`, `-`; it is a URL segment). A project is a named group of
journeys that change together; its `states` are ordered, and a state is a
fragment of the journeys and mix files. Two optional keys choose how a deploy
is written to the logs (see "Deploy by promotion"): `"deploy": "promotion" |
"rest"` on a project, and a reserved top-level `"$defaults": {"deploy": ...}`
for the whole file. With neither, a project deploys as `rest`, so a file written
before the mode existed behaves as it always did:

```json
{
  "$defaults": { "deploy": "promotion" },
  "login": {
    "label": "Login",
    "description": "Password login, then MFA",
    "states": [
      { "id": "baseline", "label": "Baseline" },
      {
        "id": "mfa",
        "label": "Adds MFA",
        "description": "An SMS step after the password",
        "trees": { "Login": { "entryNodeId": "...", "nodes": {} } },
        "nodes": {
          "ScriptedDecisionNode": {
            "sms-code": { "script": "send-code", "outcomes": ["true", "false"] }
          }
        },
        "scripts": {
          "send-code": {
            "name": "send-code",
            "script": "<base64>",
            "language": "JAVASCRIPT",
            "evaluatorVersion": "2.0"
          }
        },
        "engine": {
          "esv": { "esv.sms.url": "https://sms-provider.example.com" }
        },
        "mix": {
          "journeys": {
            "Login": {
              "steps": [],
              "http": [
                {
                  "match": "^https://sms-provider\\.example\\.com/",
                  "responses": [{ "share": 1, "status": 200 }]
                }
              ]
            }
          }
        }
      },
      {
        "id": "mfa-broken",
        "label": "MFA script broken",
        "scripts": {
          "send-code": {
            "name": "send-code",
            "script": "<base64 of a broken version>",
            "language": "JAVASCRIPT",
            "evaluatorVersion": "2.0"
          }
        }
      }
    ]
  }
}
```

- A state's `trees` (by name), `nodes` (by node type, then id) and `scripts` (by
  id) replace the same-keyed entries of the `--journeys` file while that state
  is current; `engine.esv` entries replace the same-named ones; `mix.journeys.<tree>`
  replaces the fields it names (`rate`, `steps`, `http`, `abandon`, `networks`,
  `latencyMs`, `userAgents`, `request`; not `users`, since the seeded people are
  fixed at start) of that tree's entry in the `--mix` file, so a state can bring a
  new step's answers or an extra `http` mock. A tree or node is replaced whole,
  not merged. The mix fragment may only name trees the mix already has.
- A fragment is relative to the base files, not to the state before it, so any
  state can be deployed from any other. State 0 is current at start and is
  normally empty; it writes no deploy records. There is no way to delete a
  tree, node or script: a state that has it replaces it, one that does not
  leaves the base's (the deploy records do write a DELETE when going from a
  state that adds an object back to one that does not).
- `id` is optional (default `state-<index>`) and must not be all digits; the API
  takes an index or an id.
- **Validation.** At start, every state of every project is built (with the other
  projects at their first state) through the same validation the driver uses
  (`JourneyConfig`, `parseMix`, the ESV names), and any that fails stops the
  start, naming the project and state. A deploy validates what would be live
  again, since the other projects may be in any state, and a refusal (422) leaves
  everything as it was.
- **Two projects may not touch the same thing**: the same tree, node (type and
  id), script, ESV or mix journey in any of their states. The start is refused,
  naming both projects. The check looks at what states mention, not at whether
  the mentions are the same today.
- **Deploying.** Journeys that start after the deploy use the new definitions (and
  the new mix fragment: rate, answers, `http` mocks); a journey in flight
  finishes on the definitions it started with, since an engine is built per
  journey from the definitions live at its start. Sliding back restores the
  earlier state's definitions. A deploy to the state already current does
  nothing.

**Deploy records (`rest` mode).** A deploy writes the log records AIC's AM writes when a
journey, node or script is changed through its REST config API, one write per
changed object (compared against what was live: a script, node or tree that
differs, is new, or is gone), stamped at the virtual time of the deploy and
after it. The shape lives in one place, `src/demo/deploy-records.ts`. To select
deploys in a log consumer:

- stream `am-access` (and `am-config`, one `AM-CONFIG-CHANGE` per successful
  write); `payload.eventName == "AM-ACCESS-OUTCOME"` and
  `payload.response.status == "SUCCESSFUL"`;
- `payload.request.operation` is `CREATE`, `UPDATE` or `DELETE` (with
  `payload.http.request.method` `PUT`, `PUT`, `DELETE`);
- the target is in `payload.http.request.path`, the absolute URL of the object in
  the config API: `https://<host>/am/json/realms/root/realms/<realm>/scripts/<id>`,
  `.../realm-config/authentication/authenticationtrees/trees/<name>` or
  `.../realm-config/authentication/authenticationtrees/nodes/<NodeType>/<id>`;
- the principal is `payload.userId`, `id=a0000001-0000-4000-8000-000000000001,ou=user,ou=am-config`
  (the docs' placeholder admin), from `192.0.2.10`, user agent `deploy-tool/1.0`.

Select by path and operation; `payload.component` is `Script` or `Config`.

_Measured_ (docs/api/08-logs.md, "Config writes", sandbox, 2026-12-01; scripts, nodes
and trees alike): each write is an `am-access` ATTEMPT then OUTCOME pair with
`request: {operation, protocol: "CREST"}`, the full-DN `userId` and a successful
write's `statusCode` empty, plus one `am-config` `AM-CONFIG-CHANGE` record
(`topic: "config"`, `objectId` the object's config DN, `runAs`
`id=dsameuser,...`, the same `transactionId`; `changedFields` on an update).
`component` is `Script` for a script and `Config` for both a node and a tree. A
`PUT` onto an existing object is logged as a phantom `CREATE` (FAILED,
`statusCode` "412") followed by the `UPDATE`, under one `transactionId`; the
refusal's `detail.reason` is `Script with UUID <id> already exist in realm
/<realm>` for a script, `Unable to save config: Service already exists` for a
node and `Precondition Failed` for a tree. A create's `response.detail.revision`
is non-null; an update's is null for a script and non-null for a node and a
tree. Deleting a tree also writes a second DELETE attempt and outcome run as
`id=dsameuser,...` (the nodes it takes with it). A bundle import is the same
writes, nodes first, the tree last, one `transactionId` each. Select deploys
on the `am-access` outcomes by path and operation, or on `am-config` by
`objectId`.

_Not measured_: the revision value, elapsed times, `changedFields` contents
(the emulator's are placeholders), the principal and client address; the cascade's
own per-node `am-config` records and the order a real tool deletes a tree and its
nodes in (the emulator deletes in diff order). A promotion between tenants is
modelled by these records: measured on real upper tenants, it writes no per-object
record at all (see "Deploy by promotion", the `promotion` mode); these records
model a REST deploy such as `aic journey push`. An ESV change writes nothing here (where the platform logs it is
not known). A change to the mix alone (a state with no journey changes) writes
nothing.

**Deploy by promotion** (`"deploy": "promotion"`). A real deploy between
environments is a promotion, and it logs nothing like the REST writes above
(docs/api/08-logs.md, "Promotions: what a deploy between environments logs";
docs/api/23-promotion.md, "The write cycle"). In this mode a deploy request
starts a promotion and returns at once; the records come over the next virtual
minutes and the new state goes live partway through. The shape and timing live
in one place, `src/demo/promotion-records.ts`. The sequence, from the request
at virtual time T (the durations are the measured ones; the gaps are a person's
clicks):

| Virtual time from T | What is written                                                          | `deploying.stage`        |
| ------------------- | ------------------------------------------------------------------------ | ------------------------ |
| 0                   | `POST …/lock`; status polls until the lock settles (about 3 min 15 s)    | `locking`                |
| about 4 min         | `POST …/promote` (a dry run; the body is not logged); polls, about 8 min | `dry-run`                |
| about 12.5 min      | `DELETE …/lock/<promotionId>`; polls, about 3 min 15 s                   | `unlocking`              |
| about 17 min        | `POST …/lock`; polls, about 3 min 15 s                                   | `locking`                |
| about 21 min        | `POST …/promote` (the real one); polls for about 6 min                   | `promoting`              |
| about 27 min        | "Restart workloads": six pod restarts about 2.5 min apart, see below     | `restarting-workloads`   |
| about 42 min        | polls for about 1.5 min more, then `DELETE …/lock/<promotionId>`; polls  | `promoting`, `unlocking` |

(The whole run is about 45 virtual minutes.) That is the console's usual run
(lock, dry run, unlock, lock, promote) and then the unlock that releases the
second lock; a real tenant's closing unlock is not verified.

- **`environment-access`**: a new source, listed by the logs API's sources
  endpoint and queryable by name (it is in neither `am-everything` nor
  `idm-everything`, as the real tenant's is not). Each API call is one
  `PROMOTION-ACCESS-OUTCOME`; select deploys with
  `payload.http.request.path co "promotion"` and the `POST …/promote`, ignoring
  every `GET`. The lock, promote and unlock are `202` / `SUCCESS`; between them
  the console's polls of `GET …/promote` and `GET …/lock/state` land every 10 to
  20 virtual seconds, `200`. `userId` is a bare uuid, `transactionId`
  `<uuid>/0`, `request.detail.auth_type` `bearer_token`, the user agent a
  browser's, the client `192.0.2.10`.
- **The rolling restarts** begin about six minutes after the real promote, a
  pod at a time, AM and IDM alternating, about 2.5 virtual minutes apart (3 AM
  and 3 IDM pods; the count is a choice). Per AM pod: a burst of raw Tomcat
  startup lines on `am-core` (a `text/plain` record, the logger
  `org.apache.catalina.startup.VersionLoggerListener` in the line) and, some
  seconds later, an `AM-BOOT-JSON-UPDATED` group on `am-config` (`component`
  "Boot Json", `objectId` "boot.json", empty `runAs`, no `userId`). Per IDM pod: a
  burst of raw `org.forgerock.openidm.config.installer.JSONConfigInstaller`
  `setConfig` lines on `idm-core` (a `text/plain` record holding a JSON line).
- **No per-object record**: no `am-access` write, no `AM-CONFIG-CHANGE` for the
  promoted objects, nothing on `idm-access` or `idm-config`.
- **The switch.** The promoted state starts serving when the last AM pod's
  restart finishes (its `AM-BOOT-JSON-UPDATED`), about 38 virtual minutes after
  the request, not at the click: journeys that start after that use the new
  definitions, and ones in flight finish on the old, as for a `rest` deploy. The
  IDM pods restart a little after it. `PUT` answers 200 with a `promotion`
  object, `{"switchesAt": ..., "endsAt": ...}` (RFC 3339 virtual times).
- **One at a time.** While a promotion runs (until its closing unlock settles) a
  second deploy of any project is refused with 409 and a message naming the
  promotion in progress, as the real environment is locked. A deploy to the
  state already current starts nothing, in either mode. A deploy that changes
  only the mix or an ESV does still run a promotion.
- The journeys' own traffic is not dipped while a pod restarts.
- The promotion's progress is driven by the demo's event queue: it runs while the
  driver runs, and a run that ends first leaves it unfinished.
- _Not measured_ (invented here): the pod counts and order, the gaps between a
  person's clicks, the poll interval's spread, the text of the Tomcat and
  `setConfig` lines, the size of an `AM-BOOT-JSON-UPDATED` group (two records),
  how long a real promotion takes before its restarts (six minutes), whether
  `statusCode` is a string here, and the client address.

**Issues file** (`--issues`): an object keyed by issue name, each
`{label, description?, kind, ...params}`:

```json
{
  "sms-provider": {
    "label": "SMS provider failing",
    "kind": "http",
    "match": "^https://sms-provider\\.example\\.com/",
    "responses": [{ "share": 1, "status": 503 }],
    "addLatencyMs": 800
  },
  "partner-api": {
    "label": "Partner credentials rotated",
    "kind": "http",
    "match": "partner-api\\.example\\.com",
    "responses": [
      { "share": 1, "status": 401, "body": { "error": "invalid_client" } }
    ]
  },
  "password-check": {
    "label": "Password check failing",
    "kind": "node-fails",
    "node": "check-password",
    "share": 1
  },
  "login-slow": {
    "label": "Login endpoint slow",
    "kind": "endpoint",
    "path": "https://tenant.example.com/am/json/realms/root/realms/alpha/authenticate",
    "share": 0.5,
    "slower": 4
  },
  "new-network": {
    "label": "Traffic surge from a new network",
    "kind": "surge",
    "network": "203.0.113.0/24",
    "per_hour": 600
  },
  "deploy-error": {
    "label": "Deploy error",
    "kind": "template",
    "stream": "am-core",
    "text": "deploy failed for <*>",
    "per_hour": 200
  }
}
```

The kinds `node-fails`, `endpoint`, `template` and `surge` are the break kinds
above with the same parameters and refusals, without the window. `http` replaces
the response of a journey's outbound call (`httpClient.send` in a script) whose
URL matches `match`, a regular expression tried the way the mix's `http` rules
are, with a weighted choice of `responses` (`share`, `status`, optional `body`),
and adds `addLatencyMs` (default 0) to the request's `elapsedTime` and to the
journey's next step. While an `http` issue is on it wins over the mix's rule for
that URL. Unknown fields and names are refused with their path, all at once.

An `http` issue can instead use `"rate": {"status": 503, "body": "", "default": 0.1}`.
`status` (400–599) and optional `body` describe the injected failure, and
`default` gives its starting probability from 0 to 1. A rate issue applies when
the URL matches the issue and the first rule selected by the mix has the same
`match` string. If the mix uses a different expression, specify its `match`
string in `rate.mixMatch`. This identifies the rule without inferring whether
two regular expressions overlap. When the issue is on, calls that draw a
non-failure use that mix rule's responses below HTTP 400, keeping their relative
weights. Startup and deployment preflight check that the rule exists and has a
positive-weight response below HTTP 400. The mix runs as written when the issue
is off.

An issue with a failure rate accepts an optional `rate` from 0 to 1 in its
`PUT /control/issues/<name>` body with `"on": true`. A new activation starts at
the default if `rate` is omitted, and an active issue keeps its rate if omitted.
Changing the rate starts a new window and uses the new `forMinutes`, if supplied.
The control state shows `rate` and `defaultRate` for these issues. While off,
`rate` shows the configured default. `baselineRate` is the loaded mix's share of
HTTP 400–599 responses by weight, or `null` when the matched journeys have
different shares. It follows the live mix when a deployment changes it.

An issue is a list of virtual-time windows, which is all a break is, so the
faults are the same code as `--breaks`: turning an issue on opens a window at the
virtual now, off closes it at the virtual now, and `forMinutes` opens it with its
end known. An event is judged by its own scheduled time, so a driver running
late applies the issue as it stood at the event's time. A `surge` or `template`
issue starts its arrival stream when switched on and stops it with the window.
Every window draws from its own random stream. `--breaks` is unchanged and
still means fixed windows; both may be used together.

**Behaviour.**

- Arrivals are Poisson per journey and per request stream, redrawn at each
  virtual hour boundary. Every random choice is keyed by (seed, journey or
  request), and every timestamp is scheduled, not read from a clock, so the same
  seed gives the same records at any `--concurrency`. That includes the `_id` of
  a managed object a journey creates without naming one: each journey's engine
  draws those from its own stream (`idmIds`, through `IdmEmulator.withIds`),
  where IDM alone would give a random UUID, and the encoded body of a created
  user's password, which an IDM hook can read and log. Seeding writes its users
  under a stream of its own (`idm-seed`), so a seeded record's `password` is
  stored the same way on every run too. A password write takes one draw from the
  journey's stream, so in a journey that writes a password, the ids of objects
  it creates after that write differ from those of a build whose salt was not
  seeded; a journey that writes no password draws the same ids as before. Randomness a journey's own script
  makes (`java.util.UUID.randomUUID()`, `Math.random()`) is the script's and is
  not seeded: records that carry it differ from run to run.
- The driver emits nothing at or before the instant it starts, which is the
  clock's time once seeding has finished; the first record is strictly after it. That is the history-to-live handoff: a puller's
  `beginTime` is exclusive.
- `--scale` multiplies base rates (not breaks). `--concurrency` bounds journeys
  in flight; waiting for a slot delays a journey but never changes what it does.
- The report carries lag (virtual time behind the clock, which journeys),
  throughput, the seeding count and time, and `byTree`: per tree, journeys
  started, retried, succeeded, failed, abandoned, broken by an endpoint break and errored
  (with status), the answer labels drawn and the positional-fill mismatches. Lag is only meaningful against a real pacer; a flat-out run
  (tests) has none. `driver.retries` in control state counts started retry
  attempts, also included in `driver.started`. The per-tree report and
  `driver.retryLoginPromptMisses` in control state count finished retries that
  never received a callback matching the login prompt.

**Throughput** (this machine, 22 cores, host JVM, flat out, a two-node tree with
two round trips per journey): about 350-450 finished journeys per real second
(3,400-4,200 records per second), at concurrency 8 and 64 respectively. A
virtual clock at rate 15 runs 15 virtual seconds per real second (virtual =
origin + real elapsed x rate, `src/logs/clock.ts`), so that sustains about 23-30
journeys per virtual second (84,000-108,000 per virtual hour), well above the
default peak of one a virtual second. It is also above what the log quota lets a
puller read at that rate: 60 pages of 1,000 records per real minute is about 1,000
records, or roughly 100 journeys, per real second, under 7 per virtual second.

That figure is for a toy tree. A realistic journeys file costs far more per
journey: on one of about 70 trees and several hundred scripts, with 10,000
seeded users that identity nodes look up, a flat-out run at concurrency 8 makes
about 55-60 journeys per real second, roughly 55% of it waiting on the JVM. Each
lookup scans the managed object's records, so the cost grows with the seeded
population.

**Default rates.** The example above, scaled to a peak of 3,600 journeys per
virtual hour (60 a minute), plus 300 token and 200 read requests an hour,
writes per virtual minute about 234 `am-access`, 149 `am-authentication`, 117
`am-core` and 3 `idm-access` rows (about 500 for `am-everything`). At rate 15
the whole-environment quota of 60 requests a real minute at 1,000 rows a page
reads 4,000 rows per virtual minute, so a puller keeps up with a margin of
eight; the ceiling to stay under is about 1,000 rows per virtual minute per
source. These are demo choices, not measurements of any tenant.

**Unmeasured** (choices the tenant was not observed making):

- The OAuth2 `component` string and an `am-access` outcome's `detail.reason` on
  anything but the 401.
- `idm-access`'s `request.{protocol,operation}` block (carried over from the AM
  CREST shape).
- A `template` break's level and logger (`am-core`/`idm-core` lines).
- A `surge` break's copy semantics: it emits extra requests from the network; it
  does not copy existing ones.
- The successful `AM-TREE-LOGIN-COMPLETED` shape (see the journey log records).
- `AM-ACCESS-OUTCOME`'s stamp against its `elapsedTime`: the outcome is stamped
  at the end of the request's scheduled work and `elapsedTime` is drawn from the
  mix's latency, so they need not agree to the millisecond.
- The shapes of the deploy records for trees and nodes (see "Deploy records").
- Whether `http.request.path` is absolute (`https://host/...`) or stripped; the
  driver writes it absolute.
