# Script Bindings & Runtime Feature Matrix

Implemented in: `src/scripts/templates/`

Feature matrix backing the script-linting/type-update work
(`script-linting-uplift-plan.md`). It records, per AM/IDM script family, which
language features and bindings are available, **and how we know** — so the
TypeScript declarations and ESLint rules can be grounded in fact rather than
copied assumptions.

> **Status legend (provenance of each claim):**
>
> - **D** — Documented by Ping (URL cited).
> - **V** — Runtime-verified in the sandbox via `scripts/rhino-script-tester/`.
> - **I** — Inferred from the existing sandbox corpus (a client checkout, which
>   `.ai/local.md` locates) — real scripts use it, so it must work, but not
>   isolated-probe confirmed.
> - **U** — Unknown / not yet verified. **Do not** encode as fact in types or
>   lint.

Compiled 2026-06-03 from the Ping docs listed below + the existing template
`.d.ts` files + a usage scan of the 384 `src/`, 56 `lib/`, 10 `oidc/` sandbox
scripts. Runtime-probe rows are filled in as probes land (see
`scripts/rhino-script-tester/`).

## Documentation sources

- Next-generation scripts —
  https://docs.pingidentity.com/pingoneaic/latest/am-scripting/next-generation-scripts.html
- Scripted Decision Node API —
  https://docs.pingidentity.com/pingoneaic/latest/am-scripting/scripting-api-node.html
- Migrate decision-node scripts to next-gen —
  https://docs.pingidentity.com/pingoneaic/latest/am-scripting/scripting-api-node-migrate.html
- Script bindings —
  https://docs.pingidentity.com/pingoneaic/latest/am-scripting/script-bindings.html
- Scripting environment —
  https://docs.pingidentity.com/pingoneaic/am-scripting/scripting-env.html
- Library scripts —
  https://docs.pingidentity.com/pingoneaic/am-scripting/library-scripts.html

## Key conclusion: engine generation is a _bindings_ axis, not a _syntax_ axis

Both legacy and next-generation AM scripts run on **Mozilla Rhino 1.7.14** with
"limited ES6 / ES2015 support" (scripting-env doc, **D**). The runtime probe
confirms next-gen still **rejects `let`** (`missing ; before statement`, **V**).
So "next-generation" does **not** mean a newer JS engine — it means a different
_binding set_ (simplified `logger`, fetch-like `httpClient`, `openidm`, `utils`,
`require()`/library support, `action`/`callbacksBuilder`/`nodeState` instead of
`Action`/`callbacks`/`sharedState`).

Practical consequence for this work:

- **One** Rhino syntax layer (`rhino-1.7.14.d.ts` + the shared ESLint syntax
  restrictions) applies to **all AM** scripts.
- Legacy vs next-gen splits only the **bindings** overlay, not the syntax rules.
- Naming the type file `rhino-1.7.14.d.ts` per product is correct; there is no
  separate "next-gen engine" type file needed for syntax.

**Qualified since this was written (2026-06-03):** the AM-vs-AM claim holds, but
this conclusion does **not** extend to IDM. Later probes found IDM running a
newer engine that accepts `let`, object shorthand and destructuring
(2026-06-04), and that has the ES2015 collection globals AM lacks entirely
(2026-07-30). AM and IDM share the _file_ name `rhino-1.7.14.d.ts`, not the same
language surface — the two products' syntax layers must be allowed to diverge.

## Language / syntax feature matrix (Rhino 1.7.14)

Applies to every script family. **All rows runtime-verified 2026-06-03** (the
duplicate-`const`-per-function row added 2026-06-06;
`String.prototype.normalize` row added 2026-07-02; nested-loop-block `const` and
while/do-while loop-body `const` probes added 2026-07-03; LIBRARY top-level
`const` and in-function loop-body `const` probes added 2026-07-13) via the
next-gen scripted decision probe (`scripts/rhino-script-tester/fixtures/`,
results in `tmp/rhino-script-tester/probe-results.json`). Probe semantics: a
fixture that PARSES + RUNS returns a `HiddenValueCallback` (`HTTP 200`); a
fixture that fails to PARSE returns no callback and the journey fails
(`HTTP 401`, confirmed via logs, e.g. object shorthand →
`org.mozilla.javascript.EvaluatorException: missing : after property id`).

| Feature                                                                                                                                 | Status | Result                                                                                                                                                                                                                                                                                                                 | Lint action                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `var`                                                                                                                                   | **V**  | ✅ works                                                                                                                                                                                                                                                                                                               | allow                                                             |
| `const` in a function body                                                                                                              | **V**  | ✅ works, correct value                                                                                                                                                                                                                                                                                                | **allow**                                                         |
| same `const` name twice in one function (separate, non-nested blocks)                                                                   | **V**  | ❌ parse error (Rhino scopes `const` to the function for redeclaration)                                                                                                                                                                                                                                                | **ban (all AM) — custom `rhino/no-dup-const` rule**               |
| `const` at top level (decision-node script)                                                                                             | **V**  | ⚠️ parses but value reads back `undefined` — silent data bug                                                                                                                                                                                                                                                           | **ban** (all AM)                                                  |
| `const` at top level of a `LIBRARY` script                                                                                              | **V**  | ✅ works, correct value (probed 2026-07-13, `lib-const-probe.lib.js` — a library's top level is function-like scope, so the decision-node bug does not apply)                                                                                                                                                          | allow (ban kept in lint for uniformity is fine)                   |
| `const` in a `for`/`for-in`/`for-of`/`while`/`do-while` loop body, including nested blocks such as `if` inside the loop                 | **V**  | ⚠️ parses but value reads back `undefined` — silent data bug (`value: ",,"` for nested-block/while/do-while probes)                                                                                                                                                                                                    | **ban**                                                           |
| `const` in a loop body INSIDE a function (decision-node and `LIBRARY` contexts)                                                         | **V**  | ⚠️ parses but the initializer runs only on the FIRST iteration; later iterations silently keep the first value (`"0,0,0"` where correct is `"0,2,4"`; probed 2026-07-13, both contexts)                                                                                                                                | **ban** (scope does not rescue loop-body `const`)                 |
| `const` in `for` init                                                                                                                   | **V**  | ❌ parse error                                                                                                                                                                                                                                                                                                         | ban                                                               |
| `const` in `for-in`                                                                                                                     | **V**  | ❌ parse error                                                                                                                                                                                                                                                                                                         | ban                                                               |
| `const` in `for-of`                                                                                                                     | **V**  | ❌ parse error                                                                                                                                                                                                                                                                                                         | ban                                                               |
| `for...of` **itself**, even with `var` (`for (var x of arr)`)                                                                           | **V**  | ❌ parse error: `missing ; after for-loop initializer` (probed 2026-07-30, `fixtures/for-of-var.script.js`, over both an array and a string; the index-loop control in the same fixture runs fine). Consistent with `Symbol` being absent — there is no iteration protocol to drive it                                 | **ban (all AM)** — the whole statement, not just its `const` form |
| `let` (any scope)                                                                                                                       | **V**  | ❌ parse error (`missing ; before statement`)                                                                                                                                                                                                                                                                          | ban (all AM)                                                      |
| object shorthand `{a, b}`                                                                                                               | **V**  | ❌ parse error (`missing : after property id`)                                                                                                                                                                                                                                                                         | ban                                                               |
| object destructuring `var {x} = o`                                                                                                      | **V**  | ❌ parse error                                                                                                                                                                                                                                                                                                         | ban                                                               |
| default parameters `f(a, b = 2)`                                                                                                        | **V**  | ❌ parse error                                                                                                                                                                                                                                                                                                         | **ban (NEW — not in current config)**                             |
| arrow functions `=>`                                                                                                                    | **V**  | ✅ works                                                                                                                                                                                                                                                                                                               | allow                                                             |
| template literals                                                                                                                       | **V**  | ✅ works                                                                                                                                                                                                                                                                                                               | allow                                                             |
| ES2015 methods: `Array` `includes`/`find`/`from`/`fill`, `String` `includes`/`startsWith`/`endsWith`/`repeat`, `Object` `assign`/`keys` | **V**  | ✅ all work. `Array.prototype.fill` + `Array.from({length}, () => …)` also verified in **`LIBRARY`** context (probed 2026-07-17, `fixtures/lib-array-fill-probe.lib.js` + `lib-array-fill-consumer.script.js`: `new Array(3).fill(false)` and `Array.from({length:3}, () => false)` both returned `false,false,false`) | allow                                                             |
| `String.prototype.normalize` (`NFD`/`NFC`) + combining-mark regex strip (`/[̀-ͯ]/`)                                                       | **V**  | ✅ works — decision-node AND `LIBRARY` context (probed 2026-07-02; handles stacked marks, `Nguyễn` → `Nguyen`)                                                                                                                                                                                                         | allow                                                             |
| ES2015 global objects: `Map`, `Set`, `WeakMap`, `WeakSet`, `Symbol`, `Proxy`, `Reflect`, `Promise`                                      | **V**  | ❌ **none of them exist on AM.** Every `typeof` is `"undefined"`; `new Map()` → `ReferenceError: "Map" is not defined.` Identical on legacy (1.0), next-gen (2.0), and inside `LIBRARY` scope (probed 2026-07-30). **IDM is the opposite** — see the ES2015-globals section below                                      | **ban (all AM)**                                                  |

> **Key takeaways for ESLint:** the existing AM bans on `let`, object shorthand,
> object destructuring, and `const` in loops are all now runtime-justified.
> `const` _inside functions_ must stay **allowed** (it works and is idiomatic).
> The top-level/loop-body `const` bans should apply to **all** AM scripted
> decision scripts, not just the old `src` glob, because the failure is a silent
> `undefined` (worse than a parse error). Loop-body means
> `for`/`for-in`/`for-of`/ `while`/`do-while` bodies at any block depth,
> stopping at nested function boundaries — but note 2026-07-13: an ENCLOSING
> function does NOT make loop-body `const` safe (a loop inside a function still
> only runs the initializer on the first iteration). Whether a function declared
> IN a loop body can safely use `const` per call is unprobed; the boundary stop
> in the lint rule predates that question. **Add a default-parameters ban** — it
> is a parse error and the current config misses it. Array destructuring was not
> probed separately but object destructuring fails, so treat both as banned.

## ES2015 global objects: absent on AM, mostly present on IDM (verified 2026-07-30)

This is the one axis where AM and IDM genuinely differ in the _language_, not
just the bindings — and it is a silent-failure class, so it gets its own table.
`typeof X` never throws, so presence and usability were probed separately.

| Global    | AM legacy (1.0) | AM next-gen (2.0) | AM `LIBRARY` scope | IDM endpoint |
| --------- | --------------- | ----------------- | ------------------ | ------------ |
| `Map`     | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `Set`     | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `WeakMap` | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `WeakSet` | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `Symbol`  | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `Promise` | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `Proxy`   | ❌ undefined    | ❌ undefined      | ❌ undefined       | ❌ undefined |
| `Reflect` | ❌ undefined    | ❌ undefined      | ❌ undefined       | ❌ undefined |
| `JSON`    | ✅ object       | ✅ object         | ✅ object          | ✅ object    |

Every cell is a probe result — there are no inferred or not-applicable cells.

`JSON` is the control row: it proves an all-`undefined` column is a real finding
and not a broken probe.

On AM, using one is a **runtime** failure, not a parse error — the script
compiles, runs, and throws `ReferenceError: "Map" is not defined.` at the
`new Map()` line. On IDM the verified surface is real, not nominal:
`m.set/get/size`, `s.add/has/size`, manual iterator walking (`m.keys()` →
`next()`), and `Array.from(new Set([3,1,3]))` → `3,1` all work. `Set` was
already verified on the **IDM schedule** engine on 2026-07-15 (construct, query,
`add`); the endpoint probe extends that to the whole collection family.

**Substitutes that are verified to work:**

- **All AM contexts** — a plain object for string keys (`o["a"] = 1`), and the
  object-keyed dedupe loop (`seen[item] = true`) in `LIBRARY` scope.
- **`java.util` collections** — available on both engines, but with a Map-shaped
  hole on next-gen. See the next section; do not assume `java.util.X` is
  reachable just because `JavaImporter` is.

**Do not generalise these rows to other ES6 features.** AM's Rhino is not simply
"ES6 off": arrow functions, template literals, `Array.from`, `String.includes`
and `String.normalize` all work, while `let`, destructuring, object shorthand
and every global above do not. That mix does not correspond to any single Rhino
language-version setting, so the status of any other ES6 feature has to be
probed, not inferred from this table.

Fixtures: `fixtures/es2015-globals.script.js` (next-gen),
`fixtures-legacy/legacy-es2015-globals.script.js` (legacy),
`fixtures/lib-es2015-globals-probe.lib.js` +
`lib-es2015-globals-consumer.script.js` (`LIBRARY`, uploaded as
`rhino-lib-es2015-globals-probe`, id `…7407`). The IDM column came from a
throwaway `endpoint/aicedit-mapset-probe`, deleted after the probe (`GET` → 404
confirmed).

> **Enforced since `TEMPLATES_VERSION` 46.** This used to type-check clean and
> fail in the tenant, because `src/scripts/templates/am/tsconfig.json` set
> `"lib": ["ES2015", …]` and TypeScript's `ES2015` umbrella lib DECLARES every
> global in the table above. AM is now narrowed to
> `["ES5", "ES2015.Core", "ES2016.Array.Include"]` — which keeps every ES2015
> feature AM verifiably has, since the templates' own types use hand-rolled
> `JavaMap`/`JavaSet` rather than the JS collections — and ESLint adds a
> `no-restricted-globals` entry naming the plain-object substitute. IDM keeps
> the collections it really has and drops only `ES2015.Proxy`/`ES2015.Reflect`.
> `ES2015.Iterable` is deliberately NOT in the AM list: it transitively pulls in
> `es2015.symbol` and would re-declare the `Symbol` global we are removing.
> Existing workspaces pick this up via `aic workspace update`.

## ES2017 `Object` members: absent on AM, present on IDM (verified 2026-10-31)

| Member                             | AM legacy (1.0) | AM next-gen (2.0) | AM `LIBRARY` scope | IDM endpoint |
| ---------------------------------- | --------------- | ----------------- | ------------------ | ------------ |
| `Object.values`                    | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `Object.entries`                   | ❌ undefined    | ❌ undefined      | ❌ undefined       | ✅ function  |
| `Object.getOwnPropertyDescriptors` | ❌ undefined    | ❌ undefined      | ❌ undefined       | ❌ undefined |
| `Object.keys` (control)            | ✅ function     | ✅ function       | ✅ function        | ✅ function  |

Every AM cell is a probe result from 2026-10-31; the IDM column is the
2026-10-08 probe in the next section. `typeof` answers `"undefined"`, and a
call throws `TypeError: Cannot find function values in object function
Object() { [native code for Object.Object, arity=1] }` — the same text for
`entries` — while `Object.keys({a: 1, b: 2})` returns `a,b` in the same run.
Like the ES2015 globals above, the source parses, so AM's `?_action=validate`
accepts it and the failure arrives when the journey runs the line.

**Enforced at push.** The pre-push check (`src/scripts/runtime.rs`, run by
`gate::write_checked` after the tenant's parse) refuses AM JavaScript that
**calls** one of these, or constructs or calls an ES2015 global from the table
above, and names the substitute. Feature detection (`typeof Object.values`,
`if (Object.entries)`) is not a call and stays legal, as does a name the source
declares itself. `--force=syntax-check` gets past it like any other verdict of
that check. Only the three contexts in the table were probed; the check applies
to every AM context on the same evidence the ES2015 table rests on — one engine
configuration — which is an assumption, not a measurement per context. The
TypeScript workspace already rejects them: the AM `tsconfig.json` lib has no
`ES2017.Object`.

Fixtures: `fixtures/es2017-object.script.js` (next-gen, `AIC-Rhino-Let-Probe`),
`fixtures-legacy/legacy-es2017-object.script.js` (legacy,
`AIC-Rhino-Legacy-Probe`), `fixtures/lib-es2017-object-probe.lib.js` +
`lib-es2017-object-consumer.script.js` (`LIBRARY`, uploaded as
`rhino-lib-es2017-object-probe` with an id minted by `aic script create`).

## Post-ES5 features on the IDM endpoint engine (verified 2026-08-19)

The TypeScript endpoint bundle is esbuild + Babel **ES5** output, so two
different questions hide behind one artifact: what the ENGINE provides, and what
Babel's downlevel needs in order to run. Both were probed from a single throwaway
`endpoint/aic-ts-runtime-probe`, built by the workspace's own pipeline, with each
case individually try/caught so one failure cannot mask the rest. **V**

| Probe                                             | Result                         | What it settles                                                                                 |
| ------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `typeof globalThis`                               | `"object"`                     | present — the only global the endpoint `lib` admits that the table above did not cover          |
| `typeof Object.entries`                           | `"function"`                   | **present, although `typescript/tsconfig.json` rejects it** — ES2017 is not in the pinned `lib` |
| `Object.values({a: 1, b: "x", c: [2, 3]})`        | `[1, "x", [2, 3]]` (an array)  | **present** (probed 2026-10-08, see below); `{}` → `[]`, `"hi"` → `["h", "i"]`                  |
| `Object.entries` behaviour (2026-10-08)           | `[["1","one"], …, ["b",1]]`    | **spec-conformant**, both methods: see the edge cases below the table                           |
| `typeof Object.getOwnPropertyDescriptors` (10-08) | `"undefined"`                  | **absent** — the third `ES2017.Object` member; calling it throws `Cannot find function`         |
| `[1, 2].includes(2)`                              | `true`                         | ES2016 method works, matching the `ES2016.Array.Include` lib entry                              |
| `for (const n of [1, 2, 3])` sum                  | `6`                            | works — but this is Babel's `for (var …)` output, NOT engine `for...of`                         |
| generator, `function* () { yield 7 }` → `.next()` | `7`                            | Babel 8 inlines the regenerator helpers (`_regeneratorDefine`) and they RUN on IDM              |
| `async` arrow: `typeof p` / `typeof p.then`       | `"object"` / `"function"`      | `_asyncToGenerator` runs; an async function returns a real thenable                             |
| same, value read synchronously after `.then(…)`   | `"not-resolved-synchronously"` | the continuation had **not** run by the time the handler returned                               |

The last row is the operative one for endpoint authors: **a handler must be
synchronous.** An `async` handler returns a pending Promise, and a scripted
endpoint's return value is serialised as-is, so the caller receives the Promise
instead of the value it will eventually hold — with no error anywhere.

`Object.entries` and `Object.values` are the rows that read the other way: both
are present on the engine, and Babel's `preset-env` polyfills neither, so using
them would work.
The pinned `lib` is NARROWER than the runtime here. That is the safe direction —
it cannot admit runtime-impossible code — but it does mean the `tsconfig.json`
comment claiming the lib is pinned "to what the IDM script engine actually
provides" overstates the match. Widening to ES2017+ is a judgement call, not a
correction, and would need `TEMPLATES_VERSION` bumped either way.

The two 2026-10-08 rows come from two separate plain-JS (not Babel-built)
endpoints, `endpoint/aic-object-values-probe` and
`endpoint/aic-object-entries-probe`. Each was called once with `GET` (HTTP 200),
then deleted (`no script named` confirmed after) and its local `.cjs` removed.
Both methods behave as ES2017 specifies:

- `Object.entries` returns a real array of real two-element arrays, so
  `.forEach(function (kv) { … kv[0] … kv[1] })` works and values keep their
  type (a number stays `"number"`).
- Key order matches `Object.keys`, the control: integer keys ascending first,
  then string keys in insertion order (`{b, a, 2, 1, c}` → `1, 2, b, a, c`).
- Own enumerable properties only: a prototype property and a
  `defineProperty(…, { enumerable: false })` property are both omitted.
- `{}` → `[]`; `5` → `[]`; `"hi"` → `[["0","h"],["1","i"]]`; an array
  gives string-index keys.
- `null` throws `TypeError: Cannot convert null to an object.`, for both
  methods.

A third endpoint, `endpoint/aic-object-gopds-probe`, checked the other member of
TypeScript's `ES2017.Object` lib: `Object.getOwnPropertyDescriptors` is
**absent** (`typeof` is `"undefined"`; a call throws `TypeError: Cannot find
function getOwnPropertyDescriptors in object function Object()`). So adding
`ES2017.Object` to `lib` as a whole would admit a runtime-absent method.

Method: created with `aic script create endpoint/aic-ts-runtime-probe --from …`,
invoked with one `GET /openidm/endpoint/aic-ts-runtime-probe` (HTTP 200), removed
with `aic script delete --force` (`no synced script matches` confirmed after, and
the local `.cjs` deleted from the workspace).

## `java.util` collections on AM (verified 2026-07-30)

The obvious answer to "no JS `Map`" is a Java collection, and `JavaImporter` is
present on **both** engines (`typeof JavaImporter` → `"function"`, `typeof java`
→ `"object"`, next-gen included). But next-gen enforces a Java allow-list, and
that list has a **Map-shaped hole**:

| Construction                           | AM legacy (1.0) | AM next-gen (2.0) | Next-gen `LIBRARY` |
| -------------------------------------- | --------------- | ----------------- | ------------------ |
| `new java.util.HashSet()`              | —               | ✅ `true:1`       | ✅ `true:1`        |
| `new java.util.ArrayList()`            | —               | ✅ `a:1`          | ✅ `a:1`           |
| `new java.util.LinkedHashSet()`        | —               | ✅ works          | —                  |
| `new java.util.TreeSet()`              | —               | ✅ `a:2`          | —                  |
| `new java.util.HashMap()`              | ✅ `1:1`        | ❌ **blocked**    | ❌ **blocked**     |
| `new java.util.LinkedHashMap()`        | —               | ❌ blocked        | —                  |
| `new java.util.TreeMap()`              | —               | ❌ blocked        | —                  |
| `java.util.Collections.emptyMap()`     | —               | ✅ `0`            | —                  |
| `java.util.Collections.singletonMap()` | —               | ✅ `1:1`          | ✅ `1:1`           |
| `JavaImporter(java.util)` + `HashSet`  | ✅              | ✅ works          | —                  |
| `JavaImporter(java.util)` + `HashMap`  | ✅ `1:1`        | ❌ blocked        | —                  |

A blocked class does not throw a security error — the name simply never resolves
to a constructor, so it stays a package object and you get a **`TypeError`**:

```
TypeError: [JavaPackage java.util.HashMap] is not a function, it is object.
```

Via `JavaImporter` the same block reads
`TypeError: org.mozilla.javascript.Undefined@… is not a function, it is undefined.`
Either way it is a runtime failure at the construction site, not a parse error.

`org.forgerock.json.JsonValue` through `JavaImporter` (next-gen, measured
2026-10-01, `live-java-importer-scope.e2e.test.ts`): importing the class or the
package `org.forgerock.json` both expose `JsonValue` with `typeof` `"function"`
(and `.object` a function); `JavaImporter()` and `JavaImporter(java.util)`
leave it `undefined`.

So a **mutable** `java.util` `Map` is unavailable to next-gen AM scripts by any
of the probed routes. (`org.forgerock.json.JsonValue.object()`, measured
separately in `live-json-value.e2e.test.ts`, does return one that accepts
`put`/`get`.) `Collections.singletonMap`/`emptyMap` return usable (immutable)
maps, and `Set`/`List` types are fine. For accumulating key→value data in a
next-gen script, a plain JS object remains the only verified option.

**The metadata's `allowLists` array is not the enforced list.** Each artifact
under `docs/api/bindings/` carries an `allowLists` array, and it is only a
partial guide:

- `scripted-decision-next.json` lists 51 entries including `java.util.HashSet`,
  `ArrayList`, `LinkedHashSet`, `TreeSet`, `LinkedList` and `Collections` — and
  notably **omits `java.util.HashMap`** while including
  `java.util.HashMap$KeyIterator` and `java.util.AbstractMap$*`. Enforcement
  matches: the listed classes work, `HashMap` is blocked.
- `library-next.json`, `oauth2-atm-next.json`, `oidc-claims-next.json` and
  `oauth2-validate-scope-next.json` each list only **three** entries
  (`java.lang.Object` plus the two `org.forgerock.util.promise` types).
  Enforcement matches neither the three nor the 51, and **differs between these
  contexts**: a `LIBRARY` script reaches `java.util.HashSet` and `ArrayList`
  perfectly well, while a next-gen validate-scope script cannot name
  `java.util` at all. `oauth2-atm-next` and `oidc-claims-next` are unprobed
  as lists. One data point (2026-11-10): an OIDC claims next-gen script is
  refused `java.util.HashSet`, `LinkedHashSet` and `TreeSet` on reading
  `clientProperties.allowed*` ("OIDC claims on both engines" below).

> **Corrected 2026-11-11.** The `LIBRARY` `HashSet` / `ArrayList` row above was a
> library required from a next-gen decision node. Required from a next-gen OAuth
> caller (token modification, validate scope, may-act, evaluate scope),
> `new java.util.HashSet()` is refused. `ArrayList` was not re-probed on those
> callers. The shutter is the caller's. See
> [Library scope when required](#library-scope-when-required-verified-2026-11-11).

Read the per-context list as "classes this context's metadata bothered to
declare", not as the sandbox boundary. This is the same metadata-is-not-behaviour
trap already recorded for context usability and invocation contracts in
`docs/api/13-script-contexts.md`.

> **Corrected 2026-09-08.** This section used to end "the enforced boundary
> appears uniform across next-gen contexts and … correspond[s] to the 51-entry
> decision-node list". That was inference from two contexts whose reachable
> classes (`HashSet`, `ArrayList`) are on the 51 anyway, so neither probe could
> have distinguished a uniform boundary from a per-context one. The
> validate-scope measurements in the next section falsify it. See
> [The Java class shutter](#the-java-class-shutter-verified-2026-09-08).

Fixtures: `fixtures/java-collections.script.js` (next-gen decision node),
`fixtures/lib-java-collections-probe.lib.js` +
`lib-java-collections-consumer.script.js` (`LIBRARY`, uploaded as
`rhino-lib-java-collections-probe`, id `…7408`). The legacy `HashMap` row comes
from `fixtures-legacy/legacy-es2015-globals.script.js`. Cells marked `—` were
not probed in that context.

## The Java class shutter (verified 2026-09-08)

`docs/api/14-am-identity-attributes.md` used to be the only place this was
written down, as a one-line note about reading an identity attribute. It is not
a property of that binding. Rhino runs behind a **class shutter** that decides,
per class and per script context, whether a Java class is visible at all — and
it fires on any object of a hidden class, however it reached the script.

Fixtures: `fixtures/java-class-shutter.script.js` and
`fixtures/for-each-java-collection.script.js` (next-gen scripted decision node),
`fixtures-oauth2/java-class-shutter.script.js`,
`for-each-requested-scopes.script.js` and `stringify-uncaught.script.js`
(next-gen `OAUTH2_VALIDATE_SCOPE`).

### Two failure shapes, and only one says "prohibited"

| How the class is hidden                       | What you get                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| You name it yourself (`new java.util.Date()`) | `TypeError: [JavaPackage java.util.Date] is not a function, it is object.`     |
| A call or binding hands you one               | `InternalError: Access to Java class "java.util.ArrayList$Itr" is prohibited.` |

The first is the one to recognise: a hidden name does not throw a security
error, it simply never resolves past the package object, so the failure is a
`TypeError` at the construction site and reads like a typo. A static field on a
hidden class is worse — it is silent. In validate-scope,
`String(java.util.concurrent.TimeUnit.SECONDS)` returns the plausible-looking
string `[JavaPackage java.util.concurrent.TimeUnit.SECONDS]` rather than
failing.

### The boundary is per context

Measured by running the same constructions in both contexts. `—` means not
probed in that context, following the convention of the section above; the
decision-node cells that are filled come from `fixtures/java-collections.script.js`
and `fixtures/java-class-shutter.script.js`.

| Construction                                 | Next-gen decision node | Next-gen `OAUTH2_VALIDATE_SCOPE` |
| -------------------------------------------- | ---------------------- | -------------------------------- |
| `new java.lang.Object()`                     | —                      | ✅                               |
| `new java.lang.String("a")`                  | —                      | ✅                               |
| `new java.lang.Integer(7)`                   | —                      | ✅                               |
| `java.lang.Math.max(1, 2)`                   | — (on the 51)          | ❌ hidden                        |
| `new java.lang.StringBuilder()`              | —                      | ❌ hidden                        |
| `new java.util.ArrayList()`                  | ✅                     | ❌ hidden                        |
| `new java.util.HashSet()`                    | ✅                     | ❌ hidden                        |
| `new java.util.LinkedHashSet()`              | ✅                     | ❌ hidden                        |
| `new java.util.HashMap()`                    | ❌ hidden              | ❌ hidden                        |
| `new java.util.Date()`                       | — (on the 51)          | ❌ hidden                        |
| `java.util.Collections.*`                    | ✅                     | ❌ hidden                        |
| `java.util.concurrent.TimeUnit.SECONDS`      | — (on the 51)          | ❌ hidden, **silently**          |
| `new java.text.SimpleDateFormat("yyyy")`     | —                      | ❌ hidden                        |
| `java.security.MessageDigest.getInstance(…)` | —                      | ❌ hidden                        |
| `new java.io.File("probe")`                  | —                      | ❌ hidden                        |
| `org.forgerock.util.promise.PromiseImpl`     | —                      | ✅                               |

So **a next-gen validate-scope script gets no `java.util` whatsoever** — no
list, no set, no map, no `Collections`. `java` and `JavaImporter` are both still
present (`typeof` `object` and `function`), which is what makes the failure a
`TypeError` rather than a `ReferenceError`.

`java.lang.String` and `java.lang.Integer` resolve in validate-scope although
neither is in that context's declared `allowLists`; `java.lang.Math` and
`java.lang.StringBuilder` do not. Recorded as measured — the rule behind that
split is not established.

> **`typeof` cannot test this.** A hidden class stays a `JavaPackage` **object**,
> so `typeof java.util.Date` answers `"object"` for a hidden class and for a
> live package alike. Only a construction or a call distinguishes them. An
> earlier pass of the validate-scope fixture read nine such `"object"`s as
> evidence of nine reachable classes; six of them were hidden.

### `.iterator()` — the rule is the iterator's class, not iteration

`ArrayList$Itr` is not on the decision node's 51-entry list. `HashMap$KeyIterator`
and `Collections$UnmodifiableCollection$1` are. Enforcement follows exactly that,
which means "iterators are banned" is the wrong model. Next-gen decision node
unless the row says otherwise:

| Call                                                  | Result                                         |
| ----------------------------------------------------- | ---------------------------------------------- |
| `new java.util.ArrayList().iterator()`                | ❌ `java.util.ArrayList$Itr` prohibited        |
| `new java.util.HashSet().iterator()`                  | ✅ works                                       |
| `new java.util.LinkedHashSet().iterator()`            | ❌ `java.util.LinkedHashMap$LinkedKeyIterator` |
| `new java.util.TreeSet().iterator()`                  | ❌ `java.util.TreeMap$KeyIterator`             |
| `Collections.singletonMap("a",1).keySet().iterator()` | ✅ works                                       |
| `Collections.unmodifiableList(list).iterator()`       | ✅ works                                       |
| `requestedScopes.iterator()` (validate-scope)         | ❌ `java.util.ArrayList$Itr` prohibited        |

The last row is the point of the section: a binding AM handed us, in a context
with no identity involved, fails with the identical error the identity-attributes
page reported. **The rule is general.**

### `for each` is not sugar for `.iterator()`

| Loop                                        | Result                                         |
| ------------------------------------------- | ---------------------------------------------- |
| `for each (v in ["a","b"])`                 | ✅ both contexts                               |
| `for each (v in new java.util.ArrayList())` | ✅ decision node                               |
| `for each (v in new java.util.HashSet())`   | ❌ decision node, `java.lang.Class` prohibited |
| `for each (v in requestedScopes)`           | ✅ validate-scope, returns both scopes         |

`for each` over a Java **List** iterates fine even where `.iterator()` on the
same list is prohibited. Over a **Set** it trips `java.lang.Class`, because
deciding how to iterate an unindexed object reaches for the class object.

### What to reach for instead

`requestedScopes` is a Java `List`, and Rhino surfaces those as array-like:
`.length` is `2`, `[0]` is the first scope, `.forEach` is a function, and so are
`.toArray` and `.size` — while `Array.isArray` is `false`. So an **index loop is
the portable answer** for a List, and `.toArray()` is what you need for a Set,
which has no index.

The generated type leaf already rejects the dangerous call: `requestedScopes` is
declared `any[]`, so `requestedScopes.iterator()` is `TS2339: Property 'iterator'
does not exist on type 'any[]'` (verified 2026-09-08 against
`src/scripts/templates/am/types/`). It also rejects `.toArray()`, which does
work at runtime — harmless, because the index loop it steers you to is correct.

### Debugging moves that are unsafe

- **`getClass()` is prohibited** — `java.lang.Class`, in both contexts. The
  reflex "what is this thing" call is the one that cannot answer.
- **`JSON.stringify` is safe until the walk reaches a hidden class.** It is not
  a blanket hazard, and it is not blanket safe either:

  | Value                             | Decision node  | Validate-scope                              |
  | --------------------------------- | -------------- | ------------------------------------------- |
  | `java.util.ArrayList`             | ✅ `["a","b"]` | n/a (cannot construct one)                  |
  | `java.util.LinkedHashSet`         | ✅ `["a"]`     | n/a                                         |
  | `Collections.singletonMap("a",1)` | ✅ `{"a":1}`   | n/a                                         |
  | `requestedScopes`                 | n/a            | ✅ `["aicedit-probe","aicedit-probe-keep"]` |
  | `requestProperties`               | n/a            | ✅ 1065 chars                               |
  | `clientProperties`                | n/a            | ❌ `java.util.LinkedHashSet` prohibited     |

  `clientProperties` fails because stringify descends into its values and one of
  them is a `LinkedHashSet` — a class that is reachable in a decision node and
  hidden here. So the same call on the same class succeeds or fails depending on
  the context it runs in.

- **An uncaught one costs the whole request.** Letting the
  `JSON.stringify(clientProperties)` error propagate out of
  `validateAccessTokenScope` returns **`500 server_error: Error while running
validate scope script`** and issues no token
  (`fixtures-oauth2/stringify-uncaught.script.js`, against
  `control-passthrough.script.js`'s `200` on the identical request). A logging
  line added to debug something else becomes the outage.

- **`String(x)` is the safe probe**, and `for…in` gives you the keys.
  `String(requestedScopes)` → `[aicedit-probe, aicedit-probe-keep]`. The two
  property bags enumerate as:

  | Binding             | Keys                                                                                                         |
  | ------------------- | ------------------------------------------------------------------------------------------------------------ |
  | `clientProperties`  | `allowedGrantTypes`, `allowedResponseTypes`, `allowedScopes`, `clientId`, `customProperties`, `redirectUris` |
  | `requestProperties` | `realm`, `requestHeaders`, `requestParams`, `requestUri`                                                     |

  Do not log the **values** of either: the request carried `client_secret`, and
  the client profile is the same one whose `userpassword` leaks through
  `identity.getAttributes()` in the legacy ATM context.

### The Rhino engine package is not reachable by name (verified 2026-11-10)

Fixtures: `fixtures/engine-package-access.script.js` (next-gen decision node,
`evaluatorVersion` 2.0) and `fixtures-legacy/legacy-engine-package-access.script.js`
(legacy, 1.0). Both engines gave identical answers, every step in its own
`try`/`catch`:

| Expression                                                  | Result (both engines)                                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `typeof Packages.org.mozilla.javascript`                    | `object`                                                                                                                 |
| `typeof Packages.org.mozilla.javascript.Context`            | `object` (a `[JavaPackage …]` placeholder, not a class)                                                                  |
| `typeof org.mozilla.javascript.Context`                     | `object`                                                                                                                 |
| `new Packages.org.mozilla.javascript.Context()`             | `TypeError: [JavaPackage org.mozilla.javascript.Context] is not a function, it is object.`                               |
| `new org.mozilla.javascript.Context()`                      | the same `TypeError`                                                                                                     |
| `JavaImporter(Packages.org.mozilla.javascript).Context`     | `undefined`                                                                                                              |
| `java.lang.Class.forName("org.mozilla.javascript.Context")` | `TypeError: Cannot call property forName in object [JavaPackage java.lang.Class]. It is not a function, it is "object".` |
| `typeof Packages.org.mozilla.javascript.ScriptableObject`   | `object`                                                                                                                 |

So AM treats the engine package like any class off the allow-list: a script
cannot construct a `Context`, hence cannot call `decompileFunction` or
`initStandardObjects`. The refusal is a catchable `TypeError`. (The engine's
own use of its classes, such as the `ConsString` a template literal produces,
is not script-named and is unaffected.) The decompile and fresh-scope steps
were never reached, because construction fails.

## `httpClient.send` body serialization (verified 2026-07-30)

`httpClient` does **not** serialize a JS object body with `JSON.stringify`
semantics. Two differences change what receivers see, and both are silent.
Probed by sending one object to a public echo service and diffing the raw body
it received against `JSON.stringify` of the same object computed in the same
script (`fixtures/httpclient-body-coercion.script.js`, next-gen decision node):

| Source value                        | `JSON.stringify` | On the wire via `httpClient` |
| ----------------------------------- | ---------------- | ---------------------------- |
| `intOne: 1`                         | `1`              | **`1.0`**                    |
| `intZero: 0`                        | `0`              | **`0.0`**                    |
| `negInt: -5`                        | `-5`             | **`-5.0`**                   |
| `bigInt: 1000000`                   | `1000000`        | **`1000000.0`**              |
| `floatVal: 1.5`                     | `1.5`            | `1.5`                        |
| `undefField: undefined`             | _key omitted_    | **`null`**                   |
| `nested: { u: undefined }`          | _key omitted_    | **`{"u":null}`**             |
| `arr: [1, undefined, 3]`            | `[1,null,3]`     | `[1.0,null,3.0]`             |
| `javaInt: new java.lang.Integer(1)` | `1`              | `1`                          |
| `javaLong: new java.lang.Long(1)`   | `1`              | `1`                          |

### 1. Every JS number becomes a double

JS numbers are IEEE doubles and the serializer renders them as such, so `1` goes
out as `1.0` at any depth (top level, nested object, array element) and at any
magnitude. Receivers that validate a JSON integer type — strict OpenAPI
`type: integer`, Jackson binding to `int`, many .NET models — reject it.

**Workaround (verified): box it.** `new java.lang.Integer(1)` and
`new java.lang.Long(1)` both serialize as `1`. `java.lang.Integer.valueOf(1)`
also works and avoids the deprecated boxing constructor — prefer it. For
contrast, `new java.lang.Double(1)` renders `1.0`, confirming the culprit is the
Java numeric type the value lands in.

A number the engine itself holds as an integer, such as `'abc'.length`, an
`indexOf` result or a Java `size()`, also goes out as an integer (measured on
the sandbox 2026-11-13). Not measured: a `JSON.parse` result. `rhino-local`
cannot tell one from a boxed `Integer`, so it writes `3`, not `3.0`, and marks
the run's body text as assumed.

Note that `java.lang.Integer` is **not** in the next-gen allow-list declared in
`docs/api/bindings/scripted-decision-next.json` (which has `Byte`, `Short`,
`Long`, `Float`, `Number`, `Void` but no `Integer`) yet constructs fine — a
third data point for the allow-list caveat in `docs/api/13-script-contexts.md`.

**An integer the engine holds goes out as an integer (measured on the sandbox
2026-11-13).** The same fixture sends a second body mixing JS controls with
integers that come from the Java side, as an object body and again as a
`JSON.stringify` string body. As echoed by the receiver:

| Source value                               | Object body | `JSON.stringify` string body |
| ------------------------------------------ | ----------- | ---------------------------- |
| `3` (JS literal)                           | **`3.0`**   | `3`                          |
| `1 + 2` (JS computed)                      | **`3.0`**   | `3`                          |
| `new java.lang.String("abc").length()`     | `3`         | `3`                          |
| `new java.lang.String("abc").indexOf("c")` | `2`         | `2`                          |
| `list.size()` on a `java.util.ArrayList`   | `3`         | `3`                          |
| `nodeState.keys().size()`                  | `3`         | `3`                          |
| `requestHeaders.size()`                    | `20`        | `20`                         |
| `"abc".length` (JS string literal)         | `3`         | `3`                          |
| `"abc".indexOf("c")` (JS string literal)   | `2`         | `2`                          |

So the trap is the JS _number_, not integer-ness: a count or index obtained
from a method call renders without a fraction, while a literal or an
arithmetic result renders as a double. `typeof` is `"number"` for every row,
so nothing in the script distinguishes them. `1 + 2` was a double here too;
`"abc".length` and `"abc".indexOf` came back as integers although they are
JS-side expressions. A `JSON.stringify` string body is sent verbatim, so it
renders every number as `JSON.stringify` does. `new java.util.HashMap()`
is not constructible (`TypeError: [JavaPackage java.util.HashMap] is not a
function, it is object.`).

### 2. `undefined` becomes an explicit `null`

`JSON.stringify` **drops** a key whose value is `undefined`; `httpClient` sends
it as `null`. This matters when the receiver distinguishes "absent" from "null"
— a PATCH-style API that treats `null` as "clear this field", or a validator
that rejects `null` for an optional-but-non-nullable field. Building a body with
`obj.maybe = someLookup()` that can return `undefined` therefore transmits an
intentional-looking `null`. Delete the key instead:

```js
if (typeof value === "undefined") {
  delete body.field;
}
```

Both behaviours were observed on the next-gen engine. The `form` option is §6;
the legacy `httpClient` was not probed.

### 3. A top-level `undefined` body is sent as `null` (verified 2026-11-04)

`scripts/experiment-journey-precedence.sh`, next-gen journey decision node, the
same httpbin.org echo as above; `data` is the raw body httpbin received.

| `options` passed to `httpClient.send` (all `POST`, `Content-Type: application/json`) | Body on the wire                                                      | Echoed `Content-Type`             |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | --------------------------------- |
| no `body` key (control)                                                              | empty, `Content-Length: 0`                                            | `application/json`                |
| `body: undefined`                                                                    | **`null`** (4 bytes)                                                  | `application/json; charset=UTF-8` |
| `body: null` (control)                                                               | `null` (4 bytes)                                                      | `application/json; charset=UTF-8` |
| `body: {count: 1}`                                                                   | `{"count":1.0}`; the script's own `JSON.stringify` gave `{"count":1}` | `application/json; charset=UTF-8` |

So `body: undefined` is not "no body": a conditional body built as
`body: maybeObject` posts the JSON literal `null` when the value is missing.
Omit the key instead. The last row re-confirms §1. The charset
suffix appears only when a body is serialized.

### 4. String escaping on the wire (verified 2026-11-04)

`scripts/experiment-journey-escaping-query.sh`, next-gen journey decision node,
`POST` with `Content-Type: application/json` and an object `body`, through the
same httpbin.org echo (here it returned the first body as a base64 `data:` URL,
so the bytes below are exact; `Content-Length` agreed with every count).
Control: the script's own `JSON.stringify` of the same object, returned
alongside. Hex is the UTF-8 the receiver got.

| String in the body                    | `JSON.stringify` (Rhino)                     | On the wire via `httpClient`                                                    |
| ------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------- |
| every char `0x20`–`0x7e` in one value | `"` → `\"`, `\` → `\\`, nothing else escaped | **byte-identical**: no `\/`, and `<`, `>`, `&`, `'` stay literal                |
| `"é"`, U+00A0, U+2028, U+FEFF         | raw                                          | raw UTF-8: `c3 a9`, `c2 a0`, `e2 80 a8`, `ef bb bf` — U+2028 is **not** escaped |
| U+007F                                | raw                                          | raw `7f`                                                                        |
| `"\n"`, `"\t"`                        | `\n`, `\t`                                   | `\n`, `\t`                                                                      |
| U+0001, U+001F                        | `\u0001`, `\u001f`                           | `\u0001`, **`\u001F`** — upper-case hex                                         |
| `"\ud83d\ude00"` (an astral emoji)    | raw (4 UTF-8 bytes)                          | **`\uD83D\uDE00`** — escaped, upper-case, ASCII only                            |
| lone surrogate `"\ud800"`             | raw lone surrogate                           | **accepted, sent as `\uD800`** (status 200)                                     |
| key `"k/<é"`                          | `{"k/<é":"x"}`                               | identical — keys are escaped like values, `é` raw (`c3 a9`)                     |
| `nul: null`                           | `"nul":null`                                 | `"nul":null` — a null value keeps its key                                       |

So for strings the serializer agrees with `JSON.stringify` except in two
places: control characters other than the short escapes use upper-case hex,
and every code point above U+FFFF — or an unpaired surrogate — goes out as
`\uXXXX` surrogate escapes instead of raw bytes. Both are valid JSON and parse
to the same value; only a receiver that hashes or signs the raw body (an HMAC
over the request, a byte-for-byte comparison) sees the difference. BMP
characters, U+2028 included, are never escaped. A lone surrogate is not
refused: it reaches the receiver as an escape that a strict UTF-16 decoder may
reject. Rhino's own `JSON.stringify` emits a lone surrogate raw, which is not
ES2019 well-formed output either.

### 5. Non-JSON values in an object body (verified 2026-11-04)

`scripts/experiment-journey-nonjson-body.sh`, next-gen journey decision node,
`POST` with `Content-Type: application/json` and an **object** `body` (the form
the rhino-local emulator models), through the same httpbin.org echo. One tree
per case, so a failure in one cannot hide another; each value sits under `v`
beside a sentinel `a: "x"`. Positive control: `{a: "x"}` arrived as exactly
`{"a":"x"}` (9 bytes). No case failed the journey (every `authenticate` was
HTTP 200 with the node's callback).

| `v` in the body             | `JSON.stringify` (Rhino)                                                          | `httpClient.send`                                                                | On the wire                                                                                                                                                                                                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Date(0)`               | `"1970-01-01T00:00:00.000Z"`                                                      | sends (200)                                                                      | **a ~1 KB bean dump of the Rhino `NativeDate`**: `{"className":"Date","empty":true,…,"prototype":{…"allIds":["constructor","toString",…]}…}` — the time value is **not** in it                                                                                                  |
| `NaN`                       | `null`                                                                            | sends                                                                            | **`"NaN"`** — a string                                                                                                                                                                                                                                                          |
| `1/0`, `-1/0`               | `null`, `null`                                                                    | sends                                                                            | **`"Infinity"`**, **`"-Infinity"`** — strings                                                                                                                                                                                                                                   |
| `-0`                        | `0`                                                                               | sends                                                                            | **`-0.0`**                                                                                                                                                                                                                                                                      |
| `function () { return 1; }` | key omitted                                                                       | sends                                                                            | **a ~1.7 KB bean dump of the Rhino function**: `sourceName` (the script's name), `encodedSource` (Rhino's encoded form of the function source), line numbers, and the `ids` of the enclosing `ScriptContextScope` — every binding and top-level variable **name** in the script |
| cycle (`b.self = b`)        | throws `TypeError: Cyclic org.mozilla.javascript.NativeObject value not allowed.` | **throws, catchable**: `InternalError: Cannot produce JSON from [object Object]` | nothing sent                                                                                                                                                                                                                                                                    |
| `/a/g`                      | `{}`                                                                              | sends                                                                            | **a ~1 KB bean dump of the Rhino `NativeRegExp`** (same scope `ids` list); neither source nor flags appear                                                                                                                                                                      |
| `new java.util.Date(0)`     | `"Thu Jan 01 00:00:00 UTC 1970"` (constructs: the class shutter allows it)        | sends                                                                            | **`0`** — an integer. Epoch 0 is the same in milliseconds, seconds and microseconds, so the unit is **inferred** as milliseconds (Jackson's default), not measured                                                                                                              |

So the serializer never refuses a value except a cycle, and it did not apply
`Date.prototype.toJSON`. No other `toJSON` was sent, so that it never calls one
is inferred. Only a root self-cycle was sent; that any cycle of plain objects
gives the same message is inferred from its naming only `[object Object]`. A JS `Date`, `RegExp` or function is reflected as a Java bean of the
Rhino object rather than converted, which sends a large meaningless object
and, for a function, sends source-derived data and the script's variable names
to the receiver. The non-finite numbers become strings rather than JSON's
`null`. A `java.util.Date` is the one date type that arrives as a usable value.
Convert before sending: `date.toISOString()` or `date.getTime()`.

### 6. The `form` option (verified 2026-11-25)

Same shape as §3 to §5: a next-gen journey decision node, one tree per case,
`POST https://httpbin.org/post`, `options = {method: "POST", form: {...}}`. The
echo returns the form it parsed and the headers it received, and
`Content-Length` is the byte length of the body, which is how encodings that
parse to the same value were told apart. The probe is a throwaway
`kdemo-g-` fixture set, deleted by name and re-listed empty.

| `options`                                                                                     | Received                                                                                                           | `Content-Length`                                                                                    |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `form: {a: "1", b: "x y"}`                                                                    | `Content-Type: application/x-www-form-urlencoded` (no charset), `a=1`, `b=x y`                                     | 9, which is `a=1&b=x+y`: space is `+`, not `%20` (11)                                               |
| keys and values `"k e&y": "v=1&z"`, `p: "a+b"`, `u: "é"`, `s: "/?#"`                          | all four parsed back exactly                                                                                       | 46, equal to the standard encoding with `&` `=` `+` `/` `?` `#` and the key's space and `&` escaped |
| `a: "*"`, `a: "~"`                                                                            | parsed back                                                                                                        | 3 and 5: `*` stays literal, `~` is `%7E` (Java's `URLEncoder`, not RFC 3986's unreserved set)       |
| `a: "%41"`                                                                                    | `%41` back                                                                                                         | 7: `%` is `%25`                                                                                     |
| `a: "\ud83d\ude00"` (astral)                                                                  | the emoji back                                                                                                     | 14: four UTF-8 bytes, `%F0%9F%98%80`                                                                |
| `headers: {"Content-Type": "text/plain"}, form: {a: "1"}`                                     | `application/x-www-form-urlencoded`                                                                                | 3: the script's header is **replaced**                                                              |
| `body: {x: 1}, form: {a: "1"}`                                                                | only `a=1`                                                                                                         | 3: the form **wins**, the body is not sent                                                          |
| `form: {}`                                                                                    | `application/x-www-form-urlencoded`, empty                                                                         | 0                                                                                                   |
| `headers: {"Content-Type": "application/x-www-form-urlencoded"}, body: "a=1&b=x+y"` (control) | same as the first row                                                                                              | 9                                                                                                   |
| `form: {n: 1, f: 1.5, t: true, z: null}`                                                      | **throws, catchable**: `InternalError: class java.lang.Double cannot be cast to class java.lang.String ...`        | nothing sent                                                                                        |
| `form: {a: "1", u: undefined}`                                                                | **throws**: `InternalError: Cannot invoke "String.length()" because "s" is null`                                   | nothing sent                                                                                        |
| `form: {a: ["p", "q"]}`                                                                       | **throws**: `InternalError: class org.mozilla.javascript.NativeArray cannot be cast to class java.lang.String ...` | nothing sent                                                                                        |

Every value must be a string; there is no stringification and no repeated key
for an array. Not measured: the order of the pairs on the wire (the echo parses
them), a lone surrogate, a `null` value on its own (the case that held one threw
on the number before it), and a non-object `form`. rhino-local encodes with
`URLEncoder` (UTF-8), keeps the object's key order, labels both of those
assumed, and refuses a non-string value as missing behaviour instead of
reproducing the `InternalError` text, which carries class-loader names.

### 7. A string a script built with `+` is not a `java.lang.String` (verified 2026-11-25)

`scripts/experiment-journey-httpclient-header.sh`: a next-gen journey decision
node per case, one `httpClient.send` under `try`, to the same httpbin.org echo
(`/headers` and `/post`, which return what they received, with `Content-Type`
and `Content-Length`). Objects are throwaway `kdemo-g2-` trees, nodes and
scripts, deleted by name and re-listed empty. `t` is a non-constant string
(`var t = ...` computed in the script), so `"Bearer " + t` is a concatenation
and `"Bearer " + "abc"` is a literal the compiler folds.

Rhino builds a `ConsString` for `+` on non-constant operands. On the tenant
that is **not** a `java.lang.String`: `typeof` reports `"object"` and it has no
`constructor`. `.toString()`, `.concat`, `String(x)`, `.slice(0)`,
`[..].join("")`, `.replace(..)`, `JSON.parse(..)` results and literals are
`java.lang.String` (`typeof` `"string"`). Wherever AIC needs a `java.lang.String`
the two differ, and **what it does about it depends on the position**:

| Position            | Value                                                                                                                          | Result                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| header value        | literal; `.toString()`, `.concat`, `String()`, `slice`, `join`, `replace`, `JSON.parse` result; the folded `"Bearer " + "abc"` | sent, and echoed                                                                                                                                                                                                          |
| header value        | `"Bearer " + t`; `"" + t`; `s += t`; `"Bearer " + JSON.parse(..).a`; a template literal (via `eval`); `new String(..)`         | **`send` throws, catchable**: `InternalError: Cannot add values for key 'X-Probe': Bearer abc` (the same for `Authorization`); nothing sent. It throws at `send`, before `.get()`                                         |
| header value        | `1`, `1.5`, `0`, `1e21`, `true`, `{a: 1}`                                                                                      | the same error, with the value's Java text: `1.0`, `1.5`, `0.0`, `1.0E21`, `true`, `[object Object]`                                                                                                                      |
| header value        | `null`, `undefined`, `[]`                                                                                                      | the header is **absent** at the receiver; no error                                                                                                                                                                        |
| header value        | `["a"]`, `["a", "b"]`                                                                                                          | accepted; the receiver saw `a` and `a,b` (one line or one per element: the echo cannot tell)                                                                                                                              |
| header value        | `[1]`, `["a", "b" + t]`, `[["a"]]`                                                                                             | throws `InternalError`: `class java.lang.Double cannot be cast to class java.lang.String ...`, the same for `ConsString`, and `null` for the nested array; the first two messages name the web application's class loader |
| header key          | `h["X-" + t] = "v"`                                                                                                            | sent as `X-abc`: keys are always strings                                                                                                                                                                                  |
| URL                 | `"https://httpbin.org/" + (cond ? "post" : "get")`                                                                             | sent: the URL is converted                                                                                                                                                                                                |
| `method`            | `"PO" + t.slice(0, 0) + "ST"`                                                                                                  | throws `InternalError: class org.mozilla.javascript.ConsString cannot be cast to class java.lang.String ...` (loader named)                                                                                               |
| `form` value        | `{a: "1", b: "x" + t}`                                                                                                         | the same `ClassCastException` text; the literal control is sent (docs/api/12 §6)                                                                                                                                          |
| object `body` value | `{a: "x" + t}`                                                                                                                 | fine: `{"a":"xabc"}`, `Content-Type: application/json; charset=UTF-8`, length 12                                                                                                                                          |
| string `body`       | a literal or `.toString()` result, with `Content-Type: application/x-www-form-urlencoded`                                      | sent **raw**, the form parsed by the receiver, the script's header kept (`text/plain`, `application/json` and no header likewise)                                                                                         |
| string `body`       | `"a=1&b=" + t` under **any** header (urlencoded, `text/plain`, `application/json`, none)                                       | sent as a **JSON string**: `"a=1&b=abc"` with its quotes (length 11, not 9), `Content-Type: application/json; charset=UTF-8`, the script's header replaced                                                                |
| string `body`       | `"q=\"" + t + "\\\u00e9"`                                                                                                      | `"q=\"abc\\é"`: quote and backslash escaped, `é` raw (§4)                                                                                                                                                                 |
| string `body`       | `JSON.stringify({a: 1})` under `application/json`                                                                              | raw `{"a":1}`, header unchanged, no charset                                                                                                                                                                               |

Two measured consequences that were found the hard way. A header built as
`"Bearer " + token` fails on the tenant with the error above. A urlencoded
token-request body built by concatenation arrives as a JSON string under
`application/json` and the token endpoint answers **400**, where the same text
through `.toString()`, or the `form` option (§6), works. Measured against the
sandbox's own `/am/oauth2/realms/root/realms/alpha/access_token` with a client
that does not exist: the literal body and the `form` option both reach client
authentication (`400 {"error":"invalid_client", ...}`), and the concatenated
body is turned away before it (`400 {"error":"invalid_request",
"error_description":"Invalid Content Type"}`). The cause is the type
of the string, not the content type the script set. The script's own header is
not what decides, which is why the failure looks like a wrong header.

Not measured: a `ConsString` in a `query` or other option, a number as a body
that is a string, the array header's wire form, a `ConsString` inside an array
in an object `body`. rhino-local refuses what it did not measure
(`Missing journey behavior`): a `ConsString` or other non-string in a header
array, a `method` or `form` value built with `+` (the tenant text names a class
loader the emulator does not have), and a header value of any other type. The
emulator reproduces the two catchable errors and the JSON-string body exactly.

### `openidm.create` content with an `undefined` value (verified 2026-11-04)

Same script; one next-gen journey decision node called
`openidm.create("managed/alpha_user", <uuid>, content)` four times, each
`content` being `{userName, givenName, sn, mail}` plus:

| `description` in `content`    | Create       | Returned object's `description` | IDM REST re-read      | `description pr` query |
| ----------------------------- | ------------ | ------------------------------- | --------------------- | ---------------------- |
| key omitted (control)         | succeeds     | `null`                          | `"description": null` | no match               |
| `undefined`                   | **succeeds** | `null`                          | `"description": null` | no match               |
| `null` (control)              | succeeds     | `null`                          | `"description": null` | no match               |
| `"zz-set"` (positive control) | succeeds     | `"zz-set"`                      | `"zz-set"`            | **match**              |

`description eq "undefined"` matched none of the four. So an `undefined` value
neither fails the create nor stores the string `"undefined"`; the record is
indistinguishable from one created without the key. A plain `GET` renders
every schema property, so absent and `null` both read as `null` — the presence
query is what shows nothing was stored. Whether `openidm` serialized the key as
`null` or dropped it is **not** observable this way (the store keeps neither).

**On a property with a schema `default` it is observable, and `undefined` is
sent as `null`** (verified 2026-11-04, `scripts/experiment-journey-defaults-case.sh`,
run twice). `alpha_user` has no defaulted property, so the probe used
`bravo_user.frIndexedInteger1` (`default: 0`) and wrote no schema:

| `frIndexedInteger1` in `content` | `openidm.create`                                                                                                                                  | Stored                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| key omitted (control)            | returns the record                                                                                                                                | `0` — the default applied |
| `null` (control)                 | throws `JavaException: …ResourceExceptionScriptAdapter: Policy validation failed`; `e.javaException.getDetail()` names `NOT_NULL` on the property | no record (GET 404)       |
| `undefined`                      | **throws the same, with the same `NOT_NULL` detail**                                                                                              | no record                 |
| `7` (positive control)           | returns the record                                                                                                                                | `7`                       |

So `openidm.create` serializes an `undefined` value as `null` — the same rule
as `httpClient`'s top-level body above. Where the property has no default
and no `NOT_NULL` guard the difference is invisible; where it has a default,
`{x: maybeValue}` both loses the default and fails the create. Delete the key
instead (`docs/api/10-managed-objects.md`, defaults table).

> **Surfaced since `TEMPLATES_VERSION` 46.** `HttpOptions.body` stays typed as
> plain `object` — neither trap is expressible as a type without contorting the
> signature — but it now carries a JSDoc block documenting both, so they appear
> on editor hover at the call site. That is the only place an author is looking
> when they build a request body.

### `openidm` write content with an undefined value (verified 2026-12-27)

Measured on the sandbox tenant, 2026-12-27, with throwaway `zz`-prefixed objects that were
deleted and re-read as 404 afterwards. The drivers were one-off scripts and are not committed.

Next-gen decision node and IDM endpoint:

- An `undefined` anywhere in `create` or `update` content, including inside an object or an
  array, is sent as `null`. So is one inside a patch operation's `value`.
- A patch operation whose `value` is itself `undefined` throws `The request could not be
processed because the provided content is not a valid JSON patch.`
- An `undefined` item in a patch of `/aliasList` throws an encoding error.
- An `undefined` query parameter throws `InternalError: /_pageSize: Expecting a value`.

### `openidm.action` content and params (verified 2026-12-29)

Next-gen decision node, `openidm.action(resource, action, content, params, fields)`
against a throwaway endpoint that echoed its request:

- An `undefined` anywhere in the content, at the top, in a nested object or in an
  array, is sent as `null` and its key is kept, as for `create` and `update`.
  `NaN`, `Infinity` and `-Infinity` are sent as strings, and `-0` as `0`.
- A param that is `undefined` or `null` is left out. A number is sent as Java
  writes a double, `1` as `"1.0"` and `-0` as `"-0.0"`; a boolean as `"true"`.
- A param holding an object or an array throws an error a script can catch, `The
value '{z=null}' for additional parameter 'p' is not of expected type String`. With
  several, it names the first in the order they were written. A numeric key is an
  `InternalError` instead.
- `undefined` as the whole content, params or fields argument is an
  `InternalError: Can't find method …IdmIntegrationServiceScriptWrapper.action(…)`.
  `null` content is accepted, `null` params are no params, and the trailing
  arguments can be left out.

### `openidm.query` fields argument (verified 2026-12-27)

On AM next-gen, `openidm.query(resource, params, fields)` accepts an array. The rows hold those
fields plus `_id` and `_rev`; `[]` and `null` mean every field. An array together with
`_fields` in `params` throws `Unrecognized request parameter '_fields'`. A string is an
`InternalError`. On IDM the callback form also accepts it:
[24](24-idm-script-runtime.md#openidmquery-fields-argument-verified-2026-12-27).

### A single-quoted filter string (verified 2026-12-27)

`userName eq 'x'` parses and matches as `userName eq "x"`, from AM, IDM and REST. An
unterminated string, a single-quoted property name, an unquoted `eq a.b` and an `in [...]`
list are 400 `The value '<filter>' for parameter '_queryFilter' could not be parsed as a valid
query filter`.

### `nodeState.get` of a string built with `+` (verified 2026-12-27)

A top-level string read back from `nodeState` is an ordinary string, in the same node or a
later one, shared or transient, and works as an `httpClient` header value. One held **inside
a stored object** is not converted: as a header it throws `InternalError: Cannot add values for
key 'x-probe': a-b`, exactly as the original does, a top-level `var` included. The next node in
the same request gets the same error; after a round trip to the client the value is an ordinary
string. Wrap it in `String(...)`; `+ ""` builds another one.

`mergeShared` and `mergeTransient` take one as a value, in a list or in `objectAttributes`, from a
top-level `var` too, and `openidm.patch` stores one as an ordinary string. `setAttribute` refuses one
(doc 14).

## Handing a decision node's bindings to a library (verified 2026-10-19)

A `LIBRARY` script gets only the common next-gen bindings — no `nodeState`,
`requestHeaders`, `requestParameters`, `requestCookies`, `existingSession` or
`action` — so a shared "read my inputs, route my outcome" library has to be
handed them. Measured with `fixtures/lib-common-scope-probe.lib.js` (uploaded as
`rhino-lib-common-scope-probe`) and `lib-common-scope-consumer.script.js` on the
next-gen decision node: 27 journeys, 8 sequential and 16 concurrent, plus 3 for
the type rows, all agreeing.

| Question                                                             | Result                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is top-level `this` in a decision node?                         | The binding scope: `this.nodeState === nodeState` and `this.action === action` are both `true`. Not `globalThis` (`false`). An arrow function at top level sees the same `this`                                                                                                                                                              |
| Can a library read the node's bindings through `require(…).fn(this)` | ✅ `nodeState`, `requestHeaders`, `requestParameters`, `requestCookies`, `action`, `logger` all reachable. `existingSession` is `undefined` on an anonymous journey                                                                                                                                                                          |
| `"name" in this`                                                     | ✅ works — `true` for `nodeState`/`realm`/`logger`, `false` for an unset name. Usable as a "would shadow a binding" guard                                                                                                                                                                                                                    |
| Library writes `scope[k] = v`; caller reads bare `k`                 | ✅ resolves — in an arrow defined **before** the write, in one defined after, and in a named function                                                                                                                                                                                                                                        |
| Does a write onto the scope survive into a later journey?            | ❌ never — 27/27 runs started with the injected names `undefined` and a scope counter unset, concurrent runs included. Each evaluation gets a fresh top-level scope                                                                                                                                                                          |
| Is a library's module state cached between journeys?                 | ❌ no — a module-level counter read `1` on every run. The library is re-evaluated per evaluation, so a module-level cache buys nothing                                                                                                                                                                                                       |
| Types after a write onto the scope                                   | Literal strings, numbers, `false`, `0`, `null`, arrays and objects keep their JS type and truthiness. A **concatenated** string (`"c-" + x`, and a template literal) reads back as `[object JavaObject]`: `typeof` `"object"`, `===` `false`, `==` `true`. `String(x)`, `x.toString()` and `x.slice(0)` before the write keep it a JS string |
| `Object.defineProperty` on the scope                                 | ❌ `TypeError: Expected argument of type object, but instead had type object`                                                                                                                                                                                                                                                                |
| `getClass()` inside a library                                        | ❌ `Access to Java class "java.lang.Class" is prohibited`                                                                                                                                                                                                                                                                                    |
| `nodeState.get` of a stored JS object                                | A JS object: `.region` works, `.get("region")` is `Cannot find function get`. A missing key is `null`                                                                                                                                                                                                                                        |
| `requestHeaders.get(h)` / `requestParameters.get(p)`                 | `[object JavaList]`, `Array.isArray` `false`, `.length` and `JSON.stringify` work; `[0]` is a JS string                                                                                                                                                                                                                                      |
| `requestCookies.get(c)` / `requestCookies.c`                         | A JS string either way                                                                                                                                                                                                                                                                                                                       |

So injecting values as bare identifiers works at runtime and does not leak
between users. It is **not** the shape the project uses, for a type-system
reason rather than a runtime one: TypeScript cannot introduce identifiers into a
callback's scope, so a bare name can only be typed by a global ambient
declaration, which every script would then type-check against whether or not it
asked for that value, and which cannot express a rename. The values are passed
as the callback's argument instead (`(_) => _.config`), which generics type from
the spec, renames included. `body.call(values)` with a typed `this` parameter
would also type, but needs a `function` rather than an arrow and gives `this`
two meanings in one file; it is unprobed on AM.

## AM binding matrix

`evaluatorVersion`: `2.0` = next-gen, `1.0` = legacy. "Folder slug" is the
workspace routing slug from `src/aic/script/am.rs::slug_for`.

| Binding                                  | Legacy                                                     | Next-gen                             | Status    | Shape / notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------- | ---------------------------------------------------------- | ------------------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `logger`                                 | yes                                                        | yes                                  | **V**     | Legacy: `error/message/warning(+Enabled)`. Next-gen: slf4j-style `trace/debug/info/warn/error`. **Shapes differ** — must split legacy vs next-gen. The METHOD NAMES differ; the ARGUMENT HANDLING does not — both engines bind `{}` from extra args and both take a trailing throwable (verified 2026-08-27, below). Live AIC-lane probe, 2026-10-01 (next-gen AUTHENTICATION_TREE_DECISION_NODE only): `getName()` returned `scripts.AUTHENTICATION_TREE_DECISION_NODE.<script _id uuid>.(<script name>)`; other contexts unmeasured.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `httpClient`                             | partial                                                    | yes                                  | **D/I**   | Next-gen: `httpClient.send(url, opts).get()` returning fetch-like `{status,ok,json(),text()}`. Legacy: Java `Request`/`Response`. Used in 25 `src/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `openidm`                                | no                                                         | yes                                  | **D/I**   | CRUDPAQ. Next-gen scripted decision + IDM only. Used in 63 `src/`. Not a legacy decision-node binding. `read` and **`query`** both take a third `fields` argument (verified 2026-08-17 — docs/api/10; the IDM type definitions were missing it on `query`). **LIBRARY confirmed** (2026-07-14): `openidm.read(...)` called from inside a function in a `require()`d LIBRARY script (not just the top-level decision-node script) works and returns the real record — `fixtures/lib-openidm-read-probe.lib.js` + `lib-openidm-read-consumer.script.js`, read `managed/alpha_name_variant/aaron_erin` and got the seeded row back verbatim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `openidm.query` paging                   | no                                                         | yes                                  | **V**     | **Measured 2026-12-18 on sandbox (orchestrator)** with [`openidm-query-paging.script.js`](../../scripts/rhino-script-tester/fixtures/openidm-query-paging.script.js). A positive `_pageSize` limits results. Zero or omission returned all rows and a null cookie. `_pagedResultsOffset` is zero-based with a positive page size. An offset with no page size was ignored, an offset of -1 returned a first-page-sized result, and an offset past the end returned an empty page. Passing back `_pagedResultsCookie` continues sorted and unsorted queries. The last page has a null cookie, including an exact fit. The response had `totalPagedResults: -1`, `totalPagedResultsPolicy: "NONE"` and no `remainingPagedResults`. A string `_pageSize` throws `InternalError`. `_totalPagedResultsPolicy`, a cookie containing an illegal base64 character, and offset with cookie each throw `JavaException`. The largest page size tried was 5000 on a collection of 28 rows. The page size cap and cookie reuse after a write were unmeasured.                                                                                                                                              |
| `utils`                                  | no                                                         | yes                                  | **D/I**   | base64/UUID/random. Used in 86 `src/`. Next-gen only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `nodeState`                              | yes                                                        | yes                                  | **D/I**   | Next-gen returns coerced JS types; legacy returns `JsonValue` needing `.asString()`. Used in 250 `src/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `sharedState`/`transientState`           | yes                                                        | **deprecated/removed**               | **D/I**   | Replaced by `nodeState.putShared/putTransient` in next-gen. Still in 34/4 `src/` (legacy).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `action`                                 | via `Action` class                                         | binding                              | **D/I**   | Next-gen: `action.goTo(...)` chainable `ActionWrapper`. Legacy: static `Action.goTo()` (`ActionBuilder`). Used in 106 `src/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `callbacks` / `callbacksBuilder`         | `callbacks`                                                | `callbacksBuilder`                   | **D/I**   | Legacy reads `callbacks`; next-gen builds via `callbacksBuilder.*`. Both names appear (~142 each).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `idRepository`                           | direct attr methods + `getIdentity()` → `ScriptedIdentity` | `getIdentity()` → `ScriptedIdentity` | **D/V/I** | `getIdentity()` exists on both engines. Legacy also has direct `getAttribute(user,attr)`. Used in 40 `src/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `requestHeaders`/`requestParameters`     | yes                                                        | yes                                  | **D/V/I** | `Map<String,String[]>`-ish `.get()` (case-insensitive on headers). **The lists really do hold more than one element**: repeat a header or a query parameter and you get one element per occurrence, in the order sent — and `x-forwarded-for` arrives with two without anyone duplicating anything (verified 2026-09-08 on both engines, below). `Origin` and `Referer` are passed through when the client sends them — used for hosted-UI vs custom-UI branching (verified 2026-08-13; see `docs/api/09-journeys.md`). `keySet()` is blocked; iterate with `for…in`, `String(map)` or `map.forEach(function (key, list) { … })` (next-gen, verified 2026-11-08, below); copy a value list into a JS array with `[].concat(map.get(k))`, and `JSON.stringify` writes it as a JSON array (next-gen, verified 2026-11-10, below).                                                                                                                                                                                                                                                                                                                                                               |
| `requestCookies`                         | no                                                         | yes                                  | **D**     | Next-gen only (migrate doc).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `existingSession` / `resumedFromSuspend` | yes                                                        | yes                                  | **V**     | `existingSession` is `undefined` unless the request carries a session cookie; with one it is a **flat string map**, enumerable with `for…in`. 23 keys on a minimal journey-issued session (2026-09-14): `AMCtxId`, `AuthLevel`, `CharSet`, `FullLoginURL`, `Host`, `HostName`, `IndexType`, `Locale`, `OidcSid`, `Organization`, `Principal`, `Principals`, `Service`, `UserId`, `UserProfile`, `UserToken`, `amlbcookie`, `authInstant`, `clientType`, `loginURL`, `successURL`, `sun.am.UniversalIdentifier`, plus every property a prior journey set with `action.putSessionProperty`. Values are strings (`AuthLevel` is `"0"`, not `0`). There is **no `username` key** — the principal is `UserId`/`Principals`. See `09-journeys.md` → "Minting a session for a test". `resumedFromSuspend` is **false on a callback round trip** (measured 2026-09-14): it belongs to `action.suspend()`, not to the ordinary send-callbacks-and-re-execute cycle, so it is not the way to tell a node's first pass from its later ones — `callbacks.isEmpty()` is. Shared state survives that round trip and transient state does not; see `09-journeys.md` → "What survives a callback round trip". |
| `cacheManager`                           | no                                                         | yes                                  | **D**     | Next-gen scripted decision only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `oauthApplication` / `samlApplication`   | no                                                         | yes                                  | **D**     | Next-gen only, journey-associated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `auditEntryDetail`                       | **output (measured)**                                      | **output (measured)**                | **D/V**   | **Not a binding the script is handed; a variable it assigns (measured 2026-11-25).** `typeof` is `"undefined"` before assignment and reading it is a `ReferenceError`, on both engines. Assigning a string or an object (`auditEntryDetail = {…}` or `var auditEntryDetail = {…}`) makes the node's `AM-NODE-LOGIN-COMPLETED` carry `info.nodeExtraLogging.auditInfo = <value>`; a top-level array fails the tree (`Invalid auditEntryDetail type from script`); a throw suppresses it. `nodeState` writes and `action.with*` do not reach the record. See `25-journey-runtime.md` and `08-logs.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `realm` / `systemEnv` / `scriptName`     | yes                                                        | yes                                  | **D/V**   | Live AIC-lane probe, 2026-10-01 (next-gen AUTHENTICATION_TREE_DECISION_NODE): `typeof scriptName` was `"string"`; its value was the uploaded subject name. `systemEnv.getProperty("esv.rl.probe.missing")` returned `null` for an absent ESV.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `require()` / library scripts            | **no**                                                     | **yes**                              | **D/V/I** | Only next-gen can `require` libraries. Libraries can require other libraries (17 `lib/` files do). Used in 225 `src/`. **Verified beyond scripted decision (2026-07-29):** works end-to-end from next-gen **token mod, validate scope, evaluate scope and may-act** (the whole reachable OAuth2 family — see the two sections below); `typeof require === "undefined"` in the legacy (`1.0`) token-mod script (`ReferenceError: "require" is not defined.`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `JavaImporter` / Java allowlist          | yes                                                        | **no**                               | **D/I**   | Legacy only. 26 `src/` use `JavaImporter`. Next-gen has no configurable Java access.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### `realm`, `cookieName` and `journey` in a next-gen scripted decision (verified 2026-12-27)

`realm` is the string `/alpha`, and `nodeState.get("realm")` is the same. `cookieName` is a
string and `typeof journey` is `object`.

### Runtime-verified binding presence (next-gen scripted decision, 2026-06-03)

`typeof <binding>` from inside a next-gen (`evaluatorVersion: 2.0`) scripted
decision node. Non-destructive (no method calls, no reads).

- **Present:** `require` (function), `openidm` (object), `httpClient` (object),
  `utils` (object), `logger` (object), `idRepository` (object), `nodeState`
  (object), `action` (object), `callbacks` (object), `callbacksBuilder`
  (object), `requestHeaders` (object), `requestParameters` (object),
  `requestCookies` (object), `realm` (string), `systemEnv` (object),
  `scriptName` (string), `secrets` (object), `resumedFromSuspend` (boolean),
  `JavaImporter` (function).
- **Absent (`undefined`):** `sharedState`, `transientState`, `existingSession`,
  `console`, `process`, `Buffer`, `setTimeout`.

Consequences:

- **No Node globals exist** — strip `console`/`process`/`Buffer`/timers from the
  AM ESLint globals (verified, not assumed).
- `sharedState`/`transientState` are **gone in next-gen** → keep them only in
  the legacy decision-node overlay; the next-gen overlay must not declare them.
- `systemEnv` and `JavaImporter` are present at runtime here (typeof) but are
  NOT in the editor binding metadata for any next-gen context (see
  `docs/api/13`). They're unlisted runtime globals: `systemEnv` is kept in the
  shared `common.d.ts` (usable everywhere); `JavaImporter` is typed only in the
  legacy overlay because next-gen has a fixed Java allow-list (the `allowLists`
  array in each artifact), so it shouldn't be relied on in next-gen.
- `existingSession` was `undefined` here only because the probe has no prior
  session; treat as context-dependent, not globally absent. Measured populated
  2026-09-14 by sending a session cookie — shape in the table above, recipe in
  `09-journeys.md` → "Minting a session for a test". The negative arm (same
  journey, same script, no cookie) still reported `undefined`, which is what
  makes the populated arm a measurement of the cookie rather than of the
  probe.
- With that session cookie sent, `requestCookies` lists it too: under the
  tenant's `cookieName`, `get` returns a string, `containsKey` is true, and
  `size()` counts it beside the request's other cookies (measured 2026-10-01,
  `live-session-cookie.e2e.test.ts`; only presence and type are asserted,
  since the token is per-run).

### `existingSession` access surface (both evaluators, 2026-09-14)

Probed on a live tenant by sending a session cookie minted by a two-line mini
journey (`09-journeys.md` → "Minting a session for a test"), with the same
journey and script run cookie-less as the negative control — that arm still
reported `typeof existingSession === "undefined"`, so everything below is a
measurement of the cookie and not of the probe.

It is **not a plain JavaScript object**. Next-gen wraps the session map in
`org.forgerock.openam.scripting.javascript.MapScriptWrapper` (the class names
itself in the arity error below); legacy hands over the Java map directly.

| Access                                             | Result                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| `typeof existingSession`                           | `"object"` with a cookie, `"undefined"` without                       |
| `session.UserId`, `session["UserId"]`              | the value, as a string                                                |
| a key that is not set                              | `undefined`                                                           |
| `for…in`, `Object.keys(...)`                       | both enumerate the data keys (23 on a minimal session)                |
| `"UserId" in session`                              | `true`                                                                |
| `session.get("UserId")`                            | the value; `get` of an absent key returns **`null`**, not `undefined` |
| `session.get()`                                    | `InternalError: Can't find method …MapScriptWrapper.get().`           |
| `session.size()`                                   | the key count; `put` and `containsKey` are present too                |
| `session.keySet()`                                 | **throws** — see below                                                |
| `session.hasOwnProperty`                           | `undefined` — the wrapper has no `Object` prototype                   |
| `Object.prototype.hasOwnProperty.call(session, k)` | works                                                                 |

Two of these bite:

- **`keySet()` is a trap.** The method exists, and calling it fails with
  `Access to Java class "java.util.HashMap$KeySet" is prohibited.` — the class
  shutter refuses the _return value_. Iterate with `for…in`, exactly as
  `requestHeaders` already requires.
- **`session.hasOwnProperty(k)` throws**, because the wrapper's prototype is not
  `Object.prototype`. This is the one that catches people: it is the idiom a
  developer reaches for, it works against any hand-rolled mock, and it fails
  only on the tenant.

`String(session)` differs by evaluator, which is the clearest evidence the two
hand over different objects:

```text
next-gen   { "Locale": "en_US", "authInstant": "…", "UserId": "alice", … }
legacy     {Locale=en_US, authInstant=…, UserId=alice, …}
```

Next-gen's is `MapScriptWrapper`'s own JSON-ish rendering; legacy's is Java's
`AbstractMap.toString`. Key order is AM's hash order in both, not insertion
order — do not parse either.

Availability is the same on both evaluators: legacy (`evaluatorVersion: 1.0`)
sees `existingSession` populated from the same cookie, with the same access
surface apart from `toString`. `existingSession` is therefore **not** in the
next-gen-only group listed below, despite the legacy probe there recording it
absent — that probe simply sent no cookie.

### Runtime-verified binding presence (LEGACY scripted decision, 2026-06-04)

Same `typeof` probe on a legacy (`evaluatorVersion: 1.0`) scripted decision node
(`scripts/rhino-script-tester/fixtures-legacy/legacy-bindings.script.js`; emits
via the classic `JavaImporter` + `Action.send(HiddenValueCallback)` path since
legacy has no `callbacksBuilder`).

- **Present (both engines):** `nodeState`, `callbacks`, `idRepository`,
  `httpClient`, `requestHeaders`, `requestParameters`, `resumedFromSuspend`,
  `secrets`, `JavaImporter`, `logger`, `realm`, `systemEnv`, `scriptName`.
- **Legacy-only (absent in next-gen):** `sharedState`, `transientState`.
- **Next-gen-only (absent in legacy):** `action`, `callbacksBuilder`, `openidm`,
  `utils`, `requestCookies`.

Consequences (applied to the type layering):

- `action` is **next-gen-only** (legacy imports the `Action` class via
  `JavaImporter` instead) → moved from `decision-node-base` to
  `decision-node-next`.
- `openidm` + `utils` are **next-gen-only** → moved from the shared
  `common.d.ts` to a new `nextgen-common.d.ts` included only by next-gen
  decision + library leaves, so the legacy leaf no longer mistypes them as
  present.
- `secrets` + `resumedFromSuspend` are in **both** → moved into
  `decision-node-base`.
- `nodeState` is present on **both** engines (legacy returns `JsonValue`-style
  values needing `.asString()`; next-gen returns coerced JS — a shape
  difference, not a presence one).
- **2026-07-22:** `library.d.ts` redeclares `NodeState`, `RequestHeaders`, and
  `RequestParameters` as types for library `.load(...)` factory parameters;
  their scripted-decision globals remain outside library scope.
- **2026-10-09:** `requestCookies` is typed `RequestCookieMap` (`get` returns
  `string | null`), no longer the header/parameter multimap `RequestMap`, in
  both next-gen contexts that have it (scripted decision, device match);
  `library.d.ts` aliases it as `RequestCookies` beside the other two. Evidence:
  on a next-gen scripted decision `requestCookies.get("suite") === "one"` holds
  and a cookie not sent is `null` (`live-request-cookies.e2e.test.ts`), and the
  session cookie's `get` has `typeof` `"string"` (`live-session-cookie`).
  Device match is typed the same by the binding's shared shape, not measured.
  A repeated cookie name is unmeasured.
- **2026-08-26:** the **legacy** token-modification leaf
  (`OAUTH2_ACCESS_TOKEN_MODIFICATION`, no `_NEXT_GEN`) declares its binding
  names. It had fallen into `am::leaf_tsconfig`'s catch-all — rhino + common +
  legacy-common — so `accessToken`, `identity`, `session`, `scopes`,
  `requestProperties` and `clientProperties` were all `Cannot find name`, while
  the ESLint config had listed them all along. That asymmetry is the bug:
  `no-undef` is **off** for AM scripts precisely because the type layer is meant
  to be the authority, so per-slug ESLint globals are inert and the authority
  knew less than the linter.

  Every one is `any`. **No legacy member shape is verified**, and the next-gen
  `AccessToken` interface came from `_NEXT_GEN` editor metadata, which says
  nothing about this context — copying it across would be the transcription §2
  forbids. To earn real types, probe the live context with a `typeof` fixture
  per binding under `scripts/rhino-script-tester/` and add a dated row here.
  Migrating the script to next-gen is usually worth more: it brings `openidm`,
  `utils`, `require()` and the generated overlay.

- **2026-08-26:** Java lookup parameters take a JS string. `JavaMap.get`,
  `JavaSet.contains` and `JavaArray.includes`/`contains` typed their argument as
  the collection's own element type, so every ordinary
  `scopes.contains("openid")` / `requestedClaims.get("email")` was a type error —
  seven of them in the stock legacy OIDC claims idiom alone. `Lookup<T>` in
  `rhino-1.7.14.d.ts` widens to `StringLike` **only** where the element really is
  a Java string, so `JavaArray<Claim>.contains("name")` and
  `JavaMap<JavaString, …>.get(42)` are still errors. The legacy OIDC
  `AMIdentity`/`Session` parameters widened the same way — they were `string`,
  which rejected the `JavaString` a legacy script has in hand.
- **2026-08-26:** `requestProperties` and `clientProperties` are named types
  (`RequestProperties`/`ClientProperties` in `nextgen-common.d.ts`) rather than
  the bare `object` the editor metadata yields. The metadata enumerates no
  members for either, and `object` under the workspace's `strict` tsconfig
  cannot be read, indexed or completed — so they were unusable in all seven
  contexts that bind them (the five next-gen OAuth2 token-endpoint scripts, DCR,
  and next-gen OIDC claims). The members named are the ones exercised by the
  live validate-scope script in
  [22-token-exchange.md](22-token-exchange.md) — `requestParams`,
  `requestHeaders`, `requestUri`, reached by **property access, not `.get()`**,
  with Java lists inside. `realm` and all of `ClientProperties` are carried over
  from the legacy OIDC claims bindings and are **not** verified next-gen; nor is
  DCR's `requestProperties`, which shares the binding name and nothing checked.
  An index signature keeps the unnamed members reachable by bracket. The legacy
  `oidc-claims` leaf keeps its own Java-shaped pair and pulls neither common
  file, so the two never meet. Note that `requestHeaders["content-type"][0]`
  does **not** compile: `noUncheckedIndexedAccess` makes the lookup possibly
  `undefined`, which is also what it is in Rhino when the request lacks that
  header. Bind and guard — `v && v.length ? String(v[0]) : null`.
- **2026-08-26:** `library-args.d.ts` carries the members every context
  **agrees** on, not their union. Unioning was unsound: `createUser` is on the
  JWT-issuer `idRepository` alone, so a merged `IdRepository` let a library call
  it on the scripted-decision binding — type-checked, "not a function" at run
  time. Members only some contexts have are **omitted**, and named in a generated
  comment with the context that has them (`createUser` is the only divergence
  across all 14 artifacts today). A context-qualified type carrying the extras
  was the other option and is worse: a caller resolves `require()` through its
  own leaf, which does **not** include `library-args.d.ts`, so a library
  annotated with such a name fails to compile in every caller — the whole
  module, not only that export. A library that needs an omitted member declares
  a module-local structural type or casts, which makes the context it is written
  for explicit rather than ambient.

  The same mechanism gives a rule for anyone hand-writing an overlay: a caller
  re-checks the library against its **own** same-named types, so an overlay
  declaring one must stay a compatible refinement of the common surface — extra
  members and more precise returns are fine, narrower parameters and
  incompatible returns are not. Put explicit JSDoc return types on exported
  library functions when a context-relative value escapes, so a caller's more
  precise type cannot silently change what the export infers.

- **2026-08-26:** the same argument applies to every other binding a caller can
  hand a library — `CallbacksBuilder` was the one that surfaced it — so the
  library leaf now also includes **`library-args.d.ts`**, one type per binding
  merged from every next-gen context's metadata (`gen-binding-types.mjs
--library-args`, regenerate command in the file's footer). The types are
  there; the `declare const`s are not, which is the distinction library scope
  actually makes. `NodeState` stays hand-written in `library.d.ts` (the metadata
  types `get` as a bare `object`), and `ExistingSession` and the
  `OAuthApplication` spelling live there too because the metadata cannot
  describe them. `am::leaf_tsconfig`'s unit tests read the binding artifacts
  directly, so a newly captured context fails until the file is regenerated.

### `requestHeaders` / `requestParameters` arity — BOTH engines (verified 2026-09-08)

Those bindings hand back a list per key, and the list **does** hold more than
one element: a caller can send the same header twice, or the same query
parameter twice, and the script sees every occurrence.

`fixtures/request-multivalue.script.js` (next-gen) and
`fixtures-legacy/legacy-request-multivalue.script.js` (legacy) enumerate both
maps and report each value's element count; `run-journey-multivalue.sh` invokes
the probe journey with a duplicated header and a duplicated query parameter
alongside single-valued controls. **Both engines answered identically:**

| Sent                                        | What the binding holds        |
| ------------------------------------------- | ----------------------------- |
| `X-Aic-Probe: alpha` + `X-Aic-Probe: bravo` | 2 elements — `alpha`, `bravo` |
| `?probeq=alpha&probeq=bravo`                | 2 elements — `alpha`, `bravo` |
| `X-Aic-Probe-Single: solo`                  | 1 element — `solo`            |
| `X-Aic-Probe-Joined: alpha,bravo`           | 1 element — `alpha,bravo`     |

What follows from that:

- **Order is send order, not sorted.** Sending `zulu` then `alpha` returns
  `zulu`, `alpha`. So `.get(0)` means "whichever one the client put first" — a
  client-controlled choice, not a normalisation.
- **A comma-joined single header is not split.** It stays one element containing
  the comma, so on AM the element count really does distinguish "sent twice"
  from "sent once with a comma". IDM cannot make that distinction — see
  `docs/api/11-idm-endpoints.md`.
- **You reach the multi-element case without anyone duplicating a thing.**
  `x-forwarded-for` came back with **2 elements** on a request that sent it
  zero times: the tenant's ingress appends its own hop. Any script reading it in
  production is already in the >1 case.
- **`.get()` is case-insensitive on headers, and iteration lowercases the
  keys.** `for…in` over `requestHeaders` yielded `x-aic-probe`, while both
  `.get("X-Aic-Probe")` and `.get("x-aic-probe")` returned the 2-element list.
  The two maps are disjoint: `requestParameters.get("x-aic-probe")` is `null`,
  and `requestHeaders.get("probeq")` likewise.
- **Check the arity before you read element 0** of anything you make a decision
  with. Two values means the request is ambiguous, and for an authorization or
  origin test the safe answer is to refuse rather than to pick one — a fronting
  proxy that honours the _last_ occurrence and a script that reads the first
  disagree about what the request said. No type can catch this: `.get()` returns
  a list either way, populated or not.

The probe reports element counts rather than naming the concrete Java multimap
class because `getClass()` on these maps is refused on **both** engines —
`InternalError: Access to Java class "java.lang.Class" is prohibited` — the
handed-you-one shape described under **The Java class shutter** above.

### Request map `forEach` and value lists — next-gen (verified 2026-11-08)

`keySet()` is blocked by the class shutter, so scripts iterate a request map
with `java.util.Map.forEach`. `fixtures/request-map-foreach.script.js` probed it
on `requestParameters` and `requestHeaders` (through
`run-journey-multivalue.sh`) and on `requestCookies` (the same run with a
`Cookie: probeqc=alpha; probeqd=bravo` header), on a next-gen scripted decision.
All three maps answered alike:

| Probe                                    | Result                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| `typeof map.forEach`                     | `"function"`                                                                    |
| callback arguments                       | exactly two, `(key, value)`; key is a JS `string`; `arguments[2]` absent        |
| `this` in the callback                   | an object, not the map                                                          |
| return value                             | `undefined`                                                                     |
| a `throw new Error("x")` in the callback | reaches the caller as that same `Error` (`name`, `message`, no `javaException`) |
| `map.forEach()`                          | `InternalError: Can't find method java.util.Map.forEach().`                     |
| `map.forEach(5)`                         | `InternalError: Can't find method java.util.Map.forEach(number).`               |
| a one-parameter callback                 | called once per key                                                             |
| key order                                | neither send order nor sorted: the map's hash order                             |

The value a parameter or header key holds is a Java list, not a JS array:
`typeof` is `"object"`, `Array.isArray` is `false`, `length`, `[0]`, `size()`
and `get(0)` work, `String(v)` is Java's `[alpha, bravo]`, `v.map` and `v.join`
are `undefined`, and `v.getClass()` is the shutter's `Access to Java class
"java.lang.Class" is prohibited.` A cookie's value is a JS string. Header keys
arrive lowercased, as with `for…in`. The legacy engine was not probed.

### Request value lists under `concat` and `JSON.stringify` — next-gen (verified 2026-11-10)

`fixtures/request-list-concat.script.js` probed what scripts do to copy a
request value list into a JS array, on a next-gen scripted decision, sending
each probe header and query parameter twice (`alpha`, `bravo`), once (`solo`),
once comma-joined (`alpha,bravo`) and once empty (`probeqempty=` and an empty
`X-Aic-Probe-Empty;` header). Parameters and headers answered identically.

| Probe (`many` = the two-value list, `single` = the one-value list)                  | Result                                                                                                                                                           |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[].concat(many)`                                                                   | a JS array (`Array.isArray` true), `length` 2, elements `typeof "string"` and `=== "alpha"` true; `join`, `String()` and `JSON.stringify` behave as on any array |
| `[].concat(single)`, `[].concat(joined)`                                            | one element each: `solo`, `alpha,bravo` (a comma never splits)                                                                                                   |
| an empty value                                                                      | `get` returns a list of **one** empty string, not an empty list: `size()` 1, `String(v)` `[]`, `[].concat(v)` is `[""]`                                          |
| a key not sent                                                                      | `get` returns `null`, so `[].concat(missing)` is `[null]`                                                                                                        |
| `[].concat(many, single)`                                                           | `[alpha, bravo, solo]`                                                                                                                                           |
| `[].concat("x", many, 1, single, ["y"])`                                            | `["x","alpha","bravo",1,"solo","y"]`, the number still a number                                                                                                  |
| `["first"].concat(many)`                                                            | `["first","alpha","bravo"]`                                                                                                                                      |
| `[].concat(parametersList, headersList)`                                            | the four elements, in argument order                                                                                                                             |
| `Array.prototype.concat.call(many, "z")`                                            | `["alpha","bravo","z"]`: as the receiver the list is copied too                                                                                                  |
| `typeof many.concat`                                                                | `"undefined"` (no `Array.prototype` member, as measured 2026-11-08)                                                                                              |
| `String(many)`                                                                      | `[alpha, bravo]` (as measured 2026-11-08)                                                                                                                        |
| `JSON.stringify(many)`, `JSON.stringify({ k: many })`, `[many]`                     | `["alpha","bravo"]`, `{"k":["alpha","bravo"]}`, `[["alpha","bravo"]]`                                                                                            |
| the list returned from `toJSON`, from a getter, from a replacer                     | written as the same JSON array                                                                                                                                   |
| a function replacer's view of the list                                              | the list itself: `Array.isArray` false, `typeof v.size` `"function"`, `v === many`                                                                               |
| under a property list (`JSON.stringify(many, ["0"])`, `({ v: many, w: 1 }, ["v"])`) | still the whole array of strings                                                                                                                                 |
| with `space` 1                                                                      | the indented array                                                                                                                                               |

A truly empty list (size 0) could not be produced: an empty header or
parameter arrives as one empty string. The legacy engine was not probed.

### `openidm.query` result and relationship arrays — next-gen (verified 2026-11-08)

`fixtures/openidm-query-result-type.script.js`, run through `test-cycle.sh` on a
next-gen scripted decision, described `openidm.query("managed/alpha_user",
{_queryFilter: "true", _pageSize: 2}, ["_id"]).result` (two records), the
`result` of a query matching nothing, and the empty `roles` of a user read with
`fields: ["roles"]`. All three answered alike, apart from their length:

| Probe                                       | Result                                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `typeof v` / `Array.isArray(v)`             | `"object"` / `false`                                                                                                  |
| `v.length`, `v.size()`                      | the element count                                                                                                     |
| `typeof v[0]`, `typeof v.get(0)`            | `"object"` (two-record query); `v.get(0)` on an empty list throws `InternalError: Index 0 out of bounds for length 0` |
| `typeof` `some` / `map` / `filter` / `join` | `"undefined"`; calling `v.some(fn)` throws `TypeError: Cannot find function some`                                     |
| `typeof v.forEach`                          | `"function"` (not called)                                                                                             |
| `[].concat(v)`                              | a JS array (`Array.isArray` true) holding every element                                                               |
| `Array.prototype.slice.call(v).length`      | the element count                                                                                                     |
| `for (k in v)`                              | one key per element                                                                                                   |
| `v.getClass()`                              | the shutter's `Access to Java class "java.lang.Class" is prohibited.`                                                 |

So a query's `result`, and a has-many relationship array on a read, are Java
lists, not JS arrays: array methods are absent, and `[].concat(v)` is the
measured way to get one. A populated relationship array was not probed; that it
is the same kind of list as the empty one is an inference from the query result.
`forEach`'s callback arguments were not probed.

A second probe, `fixtures/openidm-query-result-string.script.js` (sandbox,
2026-11-08), read the same query `result` populated (two records, fields
`["_id"]`) and empty:

| Probe                      | Populated (2 records)                                                                                                   | Empty                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typeof v.toJSON`          | `"undefined"`                                                                                                           | `"undefined"`                                                                                                                                              |
| `String(v)`, `"" + v`      | shape only (the probe never emits a populated list's contents): starts `[`, ends `]`, holds `{`, `=` and `_id`, no `":` | `[]`                                                                                                                                                       |
| `JSON.stringify(v)`        | a JSON array of 2 objects, keys `_id,_rev`                                                                              | `[]`                                                                                                                                                       |
| `v.get(2)` / `v.get(-1)`   | `InternalError: Index 2 out of bounds for length 2` / `InternalError: Index -1 out of bounds for length 2`              | —                                                                                                                                                          |
| `v.some(fn)` / `v.map(fn)` | `TypeError: Cannot find function some`                                                                                  | `TypeError: Cannot find function some in object [].` / `… map in object [].`                                                                               |
| `JSON.stringify(response)` | —                                                                                                                       | `{"totalPagedResults":-1,"result":[],"resultCount":0,"totalPagedResultsPolicy":"NONE","pagedResultsCookie":null}` (one call; see below — the order varies) |

So `JSON.stringify` serialises the list without any `toJSON` member, and the
`String` form has the shape of Java's `AbstractCollection` / `AbstractMap`
rendering (`[{_id=…, _rev=…}, …]`), which is also how Rhino words the `Cannot
find function` message. The `", "` separators are Java's, inferred rather than
seen; how a number inside a record renders (`Integer` versus `Double`) and the
order of a record's keys in that form were not probed.

A third probe, `fixtures/openidm-query-response-order.script.js` (sandbox,
2026-11-09), read the key order of four responses (populated and empty, each
with and without a field list) three ways:

| Read                             | Order                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `for (k in resp)`, `Object.keys` | `pagedResultsCookie, totalPagedResultsPolicy, totalPagedResults, resultCount, result` on all four                                                                         |
| `JSON.stringify(resp)`           | different between calls: `result` came second, third or fourth, and `resultCount` second or third, with `totalPagedResults` first and `pagedResultsCookie` last each time |

So enumeration order is stable and serialisation order is not; a script or a
test must not depend on the order of a serialised response.

`rhino-local` emulates the three tables on the next-gen engine (the legacy engine
has no `openidm`): `result` and every has-many array a read projects (a bare
name beside `*` included) are a `java.util.List` with `length`, `[i]`, `size()`
and `get(i)`, no array methods and no `toJSON` member. `get(i)` with any integer
out of range throws the measured `InternalError`. `[].concat(v)` copies it into
a JS array, and `JSON.stringify` writes a JSON array, nested lists included.
`String(v)` renders Java's form of strings, booleans, null, maps and lists, in
the record's own key order; a number is written as the script engine holds it
(`3`), which was not measured on AIC.
The query response's keys come in the measured enumeration order, and `JSON.stringify` writes them in that order too (AIC's serialised order varies). The other
`List` members (`forEach`, `isEmpty`, `contains`, `indexOf`, `toArray`) answer as Java's list does; they were not probed on AIC. Other
array-valued fields of a record, a has-many array read with `*` alone or with
no field list, and nested arrays inside a record are still JS arrays; whether
AIC hands those over as Java lists too is not measured.

### `openidm` failure `getDetail()` — next-gen (verified 2026-11-08)

`fixtures/openidm-error-detail.script.js`, run through `run-journey.sh`, made
three `openidm` calls fail from a next-gen scripted decision: a `bravo_user`
create with `frIndexedInteger1: null` (policy), a delete of a missing
`alpha_user`, and an unknown managed-collection action. Nothing was created.
Each threw a `JavaException` whose `e.javaException` answered
`typeof getDetail === "function"`:

| Call           | `getCode()` / `getReason()` | `String(e.javaException.getDetail())`                                                                                                                     |
| -------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| policy create  | `403` / `Forbidden`         | `{ "result": false, "failedPolicyRequirements": [ { "policyRequirements": [ { "policyRequirement": "NOT_NULL" } ], "property": "frIndexedInteger1" } ] }` |
| missing delete | `404` / `Not Found`         | `null`                                                                                                                                                    |
| unknown action | `400` / `Bad Request`       | `null`                                                                                                                                                    |

The detail is never a JS `null`: it is a CREST `org.forgerock.json.JsonValue`
(`typeof` `"object"`) in every case. `d.get("result")` is another `JsonValue`
(`String` gives `false`, or `null` on the null detail), `d.isNull()` is `true`
only for the null detail, `JSON.stringify(d.getObject())` is plain JSON, and
`JSON.stringify(d)` is the string form above, quoted. Dot access to a field
(`d.result`) is `undefined`. `Object.keys(d)` and `for…in` list the class's
Java members, not the detail's fields. The 404's message names the directory
entry it looked for, so it carries the record's id.

### `getDetail()` `asString()`, `get(index)` and member presence — next-gen (verified 2026-11-10)

`fixtures/openidm-detail-asstring.script.js` failed the same policy create
(403) and missing delete (404) from a next-gen scripted decision (nothing was
created) and read their `getDetail()` `JsonValue`s:

| Read                                                                                                                                                                      | Result                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `d.get("failedPolicyRequirements").get(0).get("property").asString()`                                                                                                     | `"frIndexedInteger1"`, a JS `string` (`===` a literal is `true`)                                                                                    |
| `asString()` on the 404's null detail, on `.get("result")` of it, and on a missing key of the 403's                                                                       | `null`                                                                                                                                              |
| `asString()` on `get("result")` (a boolean)                                                                                                                               | `InternalError: /detail/result: Expecting a java.lang.String but got java.lang.Boolean`                                                             |
| `asString()` on the detail, `failedPolicyRequirements`, its element `0`, and that element's `policyRequirements`                                                          | the same, with `/detail`, `/detail/failedPolicyRequirements`, `…/0`, `…/0/policyRequirements` and `java.util.LinkedHashMap` / `java.util.ArrayList` |
| `asString(1)`                                                                                                                                                             | `InternalError: Can't find method org.forgerock.json.JsonValue.asString(number).`                                                                   |
| `String(d.asString)`                                                                                                                                                      | `function asString() {/*\njava.lang.String asString()\n*/}\n`                                                                                       |
| `get(5)` past the end of an array, `get("property")` on an array, `get(0)` on an object or a string, `get(…)` on a null value, a missing key                              | a `JsonValue` whose `isNull()` is `true` and `String` is `null` (never a JS `null`)                                                                 |
| `get(-1)` on an array                                                                                                                                                     | `InternalError: /detail/failedPolicyRequirements: List index out of range: -1`                                                                      |
| `typeof d.<m>` / `"<m>" in d` for `asString`, `isString`, `asBoolean`, `asInteger`, `asList`, `asMap`, `isNull`, `get`, `size`, `keys`, `expect`, `defaultTo`, `required` | `"function"` / `true`, on the object, null and string values alike                                                                                  |
| `typeof d.class`                                                                                                                                                          | the class shutter's `InternalError: Access to Java class "java.lang.Class" is prohibited.`; `"class" in d` is `true`                                |
| `typeof d.zzNotAMember` / `in`                                                                                                                                            | `"undefined"` / `false`                                                                                                                             |

So a script can feature-detect a `JsonValue` method with `typeof`, and
`asString()` is a safe read of an optional string field: `null` when absent,
a catchable error when the field is not a string.

### `openidm.read` fields on a has-many relationship — next-gen (verified 2026-11-08)

`fixtures/array-relationship-fields.script.js`, run through `run-journey.sh`,
created two throwaway `alpha_role` records, one `alpha_user` holding both in
`roles` and one holding none, read each user with the selectors below, and
deleted all four. Per element of `roles`:

| Selector                                                                                                            | Each element carries                                                                                    |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `roles`                                                                                                             | `_ref`, `_refResourceCollection`, `_refResourceId`, `_refProperties`                                    |
| `roles/*`                                                                                                           | those, plus `_id`, `_rev`, `_refResourceRev` and every field of the role                                |
| `roles/*/name`, `roles/*/name/x`                                                                                    | the envelope with `_id`, `_rev`, `_refResourceRev`, plus `name` (whole: `/x` below a string is ignored) |
| `roles/_id`, `roles/name`, `roles/_ref`, `roles/_refProperties`, `roles/0`, `roles/*/_id`, `roles/*/_refProperties` | the envelope with `_id`, `_rev`, `_refResourceRev` only. `roles/name` does **not** return `name`        |
| `roles/*` with `roles/_id`; `roles` with `roles/*`                                                                  | the union: the same as `roles/*`                                                                        |

- **`*` combines with a child selector.** `["*", "roles/*"]` and
  `["*", "roles/name"]` return every top-level field, with `roles` projected as
  the child selector alone would project it.
- **`*` alone omits `roles`**: a relationship is not returned by default.
- **An empty relationship** reads as `[]`, key present, under every selector.
- **The value is a Java list**, not a JS array: `Array.isArray` is `false`,
  `length` and `size()` are both 2, `roles[0]` is an object and `roles.map` is
  `undefined`. `JSON.stringify` gives a JSON array.
- **Order is not stable.** The element order flipped between reads of the same
  record, and so did key order within an element.

`rhino-local` emulates the table for a seeded array of `_ref` objects. It
derives `_refResourceCollection`, `_refResourceId` and `_id` from `_ref` when
the seed leaves them out, and fills `_rev` and `_refResourceRev` from each
other. It keeps the seeded order and returns the same emulated Java list as a
query's `result` (next section). Three cases are
unmeasured and fault: `parent/*` on an element seeded as a bare reference
(`openidm-fields-unresolved-ref`), a path below an object field of an element,
below an envelope key (`parent/*/_refProperties/_id`) or more than one segment
past a non-`*` name (`parent/name/x`) (`openidm-fields-relationship-deep-path`),
and `*` with a child of anything
other than a relationship array (`openidm-fields-wildcard-with-path`). It does
not yet drop a seeded relationship under `*` alone.

### `requestProperties` arity — next-gen validate scope (verified 2026-09-08)

The token-endpoint contexts reach the same two maps through
`requestProperties`, and they answer the same way — with differences worth
knowing before porting a decision between the two families.
`fixtures-oauth2/request-properties-multivalue.script.js` is a passthrough
validate-scope script that logs the element counts; the answer is the LOG LINE
(`aic logs tx <txid>` for `AICPROBE-MV`), because this context has no callback
to emit a payload through.

| Sent on `POST …/access_token`               | `requestProperties` value         |
| ------------------------------------------- | --------------------------------- |
| `X-Aic-Probe: alpha` + `X-Aic-Probe: bravo` | `requestHeaders` — **2** elements |
| `X-Aic-Probe-Joined: alpha,bravo`           | `requestHeaders` — 1 element      |
| `scope=a` + `scope=b` (form body, twice)    | `requestParams` — **2** elements  |
| `?probeq=alpha&probeq=bravo` (query string) | `requestParams` — **2** elements  |
| `scope=a b` (once, space-delimited)         | `requestParams` — 1 element       |

- **Query and form parameters land in the same map.** An unknown query
  parameter on the token endpoint is not rejected (`200`) and arrives in
  `requestParams` alongside the form fields. `client_secret` is still absent
  from the map, as the legacy section below records.
- **AM and the script can disagree about a duplicated `scope`.** With `scope`
  sent twice, `requestParams.scope` held both values while AM's own
  `requestedScopes` held only the **first** — and the token came back carrying
  only that scope. So the platform resolves the duplication to element 0 and a
  script that reads the whole list is reasoning about a request AM has already
  decided differently. This is the concrete version of the warning above.
- **Key case is NOT normalised here**, unlike the scripted-decision map.
  Iteration yielded `Content-Type`, `Content-Length`, `X-Forwarded-For` and
  `X-ForgeRock-TransactionId` capitalised alongside lowercase `host` / `via` /
  `x-client-*`. Lookup is still case-insensitive
  (`requestHeaders["X-Aic-Probe"]` and `["x-aic-probe"]` both returned the
  2-element list), so read by name and never off the enumerated case.

### Method surfaces verified 2026-06-04 (legacy engine)

`typeof` of each member on a legacy scripted decision node
(`fixtures-legacy/legacy-nodestate-logger.script.js`):

- **`nodeState`** (legacy): `get`, `getObject`, `putShared`, `putTransient`,
  `mergeShared`, `mergeTransient` — plus **`isDefined` and `remove`** (function;
  _not in the docs_). There is **no** `nodeState.sharedState(key)` /
  `transientState(key)` / `secureState(key)` accessor — `get()` is the unified
  accessor (reads transient→secure→shared). Legacy shared/transient state is
  reached through the **standalone** `sharedState`/`transientState` bindings
  (e.g. `sharedState.get('k')`), which next-gen removes.
- **`logger`** (legacy): `error`, `message`, `warning`, `errorEnabled`,
  `messageEnabled`, `warningEnabled` — the classic `Debug` object.
  `trace`/`debug`/`info`/`warn` are **absent** (those are the next-gen slf4j
  shape). Now runtime-confirmed, not just doc-claimed.
- **`idRepository`** (legacy; verified 2026-07-06 with
  `fixtures-legacy/legacy-idrepository-methods.script.js`): `getIdentity`,
  `getAttribute`, `setAttribute`, and `addAttribute` are all functions.

Type model: the slf4j `logger` lives in `nextgen-common.d.ts`; the classic
`Debug` `logger` in `legacy-common.d.ts` (included by the legacy decision leaf
and the other unmigrated AM contexts). `nodeState.isDefined`/`remove` are merged
onto `NodeState` only on the legacy leaf (via `decision-node-legacy.d.ts`).

### `logger` argument handling — BOTH engines (verified 2026-08-27)

The classic Debug method names hid an slf4j back end. `error`/`message`/
`warning` were declared **single-argument**, which is wrong in the direction
that costs you working code: it rejected the two-argument calls scripts
actually write. Most visible in the legacy access-token-modification context,
whose own bindings say nothing about logging, so it inherits this shape whole.

Fixtures: `fixtures-legacy/legacy-logger-levels.script.js` and
`fixtures-legacy/legacy-logger-args.script.js` (legacy, evaluatorVersion 1.0),
`fixtures/logger-placeholders.script.js` (next-gen). Every call is tagged
`AICPROBE-…` and read back out of `am-core` — the whole event, not just the
message, because two of the rows below turn on the presence of an `exception`
field:

```bash
aic logs tx <txid> | jq -r '.[] | select(.payload.message|tostring|test("AICPROBE"))
  | {level: .payload.level, message: .payload.message, exception: .payload.exception}'
```

Identical answers on both engines:

| Call                              | Logged as                                    |
| --------------------------------- | -------------------------------------------- |
| `error("a")`                      | `a`                                          |
| `error("a {} b", "X")`            | `a X b`                                      |
| `error("a {} b {} c", "X", "Y")`  | `a X b Y c`                                  |
| `error("a {} b {} c", "X")`       | `a X b {} c` — **spare `{}` left verbatim**  |
| `error("a", "X")`                 | `a` — **surplus argument dropped**           |
| `error("a", throwable)`           | `a` + an `exception` field with the stack    |
| `error("a {} b", "X", throwable)` | `a X b` + the `exception` field              |
| `error("a {} b", throwable)`      | `a {} b` + the `exception` field — see below |
| `error("a \\{} b", "X")`          | `a {} b` — the `\` escapes it, binds nothing |
| `error("a \\\\{} b", "X")`        | `a \X b` — **`\\` is literal; `{}` binds**   |
| `error("a", new Error("boom"))`   | `a`, **no** `exception` field — dropped      |

Four of those rows are the ones that decide the type's shape, and three of them
were added only after a review pointed out the first pass could not have found
them:

- **A trailing throwable is stripped BEFORE formatting, unconditionally.** It is
  not "the extra argument when there is a spare one": `error("a {} b", throwable)`
  has one placeholder and one argument, and still logs a bare `{}`
  (`AICPROBE-H1`/`H2`). So a throwable never fills a placeholder.
- **`\\` is a literal backslash and the `{}` after it is live** (`AICPROBE-G1`
  logged `double \X bound`). The escape rule is backslash **parity**, not
  presence — a check that looks at one backslash rejects a correct call.
- **A JavaScript `Error` is not a throwable.** `AICPROBE-I1`/`I2` produced no
  `exception` field and `I2` dropped the `Error` outright. Typing `Error` as a
  throwable would license a call whose second half goes nowhere.

Both mismatch rows are **silent**: nothing throws, nothing warns, and the defect
only shows up in a log line nobody reads until an incident. So the types count
the `{}` and make the compiler ask for one argument each — `EndsInOddBackslashes`
/ `LogPlaceholders` / `LogArgs` / `LogFunction` / `JavaThrowable` in
`am/types/rhino-1.7.14.d.ts`, which is the one file every AM leaf includes (the
legacy OIDC claims leaf takes rhino plus its own overlay and nothing else, and
needs the check too), mirrored in `idm/types/rhino-1.7.14.d.ts`.

> **Surfaced since `TEMPLATES_VERSION` 85.**

Three deliberate decisions in that type:

- **The extra arguments are a UNION of two tuples**, `P | [...P, JavaThrowable]`,
  not one tuple with an optional tail. An optional element also accepts an
  explicit `undefined`, so `logger.error("boom", undefined)` compiled while the
  runtime dropped it. The cost is a `TS2345` where the tail form gave the
  friendlier `TS2554 Expected 3-4 arguments`; the nested message still names the
  required count.
- **A format string that has widened to `string` is unchecked.**
  `string extends S` detects a `var`-held string, a concatenation, or a
  `JavaString`. Without the guard the pattern match just fails and the call is
  typed as taking no extra arguments, rejecting every dynamically-built message.
  A template literal keeps its literal type, so `{}` written inside one is still
  counted — correctly, since `${}` interpolation and `{}` binding are different
  mechanisms.
- **The throwable-in-a-placeholder-slot case is not caught for an `any`-typed
  throwable**, even though the runtime row above proves it is a bug. The
  workspace sets `useUnknownInCatchVariables: false` and `java.*` is `any`, so
  every throwable a real script holds today is `any`, and no static shape can
  tell that from an ordinary `any` without rejecting both. A three-state
  validator — infer the argument tuple, treat an `any`/`unknown` tail as
  indeterminate, strip a tail that is statically known to extend `JavaThrowable`,
  compare arity otherwise — WOULD catch a throwable the compiler can see, e.g.
  one behind a `@type {JavaThrowable}` annotation. It is not implemented because
  it catches none of the unannotated Rhino cases that actually occur; if typed
  throwables start appearing in these workspaces, that is the shape to build.

Known approximations, all of which reject a correct call rather than accept a
wrong one:

- An **intentional unescaped `{}` with no argument** — the runtime prints the
  braces verbatim, and the type now calls it a deficit. This is the one
  source-compatibility break a client with existing scripts will actually hit;
  the migration is to write `\{}`, which says the same thing and is what the
  escape row above measures.
- An **open template-literal hole** whose interpolated value itself carries `{}`,
  and a **branded string subtype or unresolved generic parameter**, neither of
  which `string extends S` recognises as dynamic. Neither appears in the corpus,
  and with `noImplicitAny: false` an ordinary unannotated forwarding helper falls
  into `any` and stays compatible; only a deliberately typed wrapper is affected.

The type is gated. `scripts/type-tests/` compiles a declaration SUBSET of each
real leaf — `type_test_leaf_manifests_are_subsets_of_the_real_leaf_configs`
holds the manifests honest against what `leaf_tsconfig` actually emits — and runs
`tsc` over an `accept.cjs` and a `reject.cjs` per leaf, asserting the exact
diagnostic code on each rejected line and failing on any diagnostic the fixture
did not ask for, including one raised outside `reject.cjs`. CI runs it as the
`script workspace types` job. No cargo gate compiles these declarations at all —
the Rust tests check the strings that emit the files, never what a compiler makes
of them. The AM and IDM copies of the format types are held identical by
`logger_format_types_are_identical_across_the_two_workspaces`, because two copies
of a conditional type drift silently.

The **managed-record type machinery** (path resolution, `fields` projection,
relationship expansion, `_meta`, `read`/`query` result shaping) is gated the same
way. It exists in three copies — `idm/types/common.d.ts`,
`am/types/nextgen-common.d.ts` and the TypeScript project's
`framework/idm-globals.d.ts`. The first two are driven by the
`nextgen-decision-node` and `idm-endpoint` leaves against a
`managed-fixture.d.ts` that merges a managed object into the otherwise-EMPTY
`interface ManagedObjects` — without it every conditional takes its
unknown-path fallback and the machinery is parsed but never instantiated. The
third is covered by the TypeScript project's own `tests/openidm-types.test.ts`,
which CI now compiles.

The fixtures had to be made DISCRIMINATING to be worth anything, and it took two
rounds of review. The first pass guarded every read
(`if (record.manager) { … }`), which compiles under a correct projection and a
broken one alike, and it passed while the single-valued-expansion type was
mutated to always-present — the exact defect that once cost a live 500 against a
user with no manager (`docs/api/10-managed-objects.md`). The second pass was
still half-right: a `/** @type {string | null} */` annotation pins requiredness
only, because `string` is assignable to `string | null`. Eight named mutations
are now verified caught — query widening, scalar nullability, `_meta` made
non-null, `_meta` added to every projection, `PathParentOf` returning every
relationship, `ManagedRecordOf` collapsing to one interface, `ContentArg` losing
`Partial`, and `StoredRecord` dropping `_id`/`_rev`.

Provenance notes worth keeping:

- `new java.lang.RuntimeException(...)` is **blocked on next-gen** by the same
  allow-list that blocks `new java.util.HashMap()`, so the next-gen fixture
  catches a throwable from `java.lang.Integer.parseInt` instead. Rhino wraps it:
  on next-gen the Java throwable hangs off `e.rhinoException` (`e.javaException`
  is `undefined` for an engine-raised error, and a first pass that read it
  logged `undefined` and established nothing). On IDM's Rhino, `e.javaException`
  **is** populated.
- Next-gen `logger.trace` produced no line — the level is filtered, not absent.
  Next-gen coverage is also narrower than legacy: mismatch, throwable and escape
  rows run on `error` only, with exact substitution confirmed on `warn`/`info`.
- Both legacy fixtures are scripted-decision scripts. The strict type also
  applies to access-token modification, OIDC claims and every fallback legacy
  context. Multi-argument acceptance IS established for legacy access-token
  modification (`docs/api/12` ATM probe, same date); the detailed formatting
  rules there and in OIDC claims are carried over from the shared legacy Debug
  binding rather than probed per context.
- **The log API is eventually consistent.** A fetch immediately after the run
  returned six of nine lines; all nine were there minutes later. A partial read
  looks exactly like "that call never logged" — re-fetch before concluding.

**IDM: the types match AM, the evidence does not.** `idm/types/rhino-1.7.14.d.ts`
mirrors the AM block and `idm/types/common.d.ts`'s `Logger` uses it, at the
maintainer's direction. It is NOT probe-verified: a custom endpoint
(`endpoint/aicprobe-logger`, created and deleted 2026-08-27) called
`logger.error`/`warn`/`info`/`debug` and **none of it reached `idm-core` or
`idm-everything`** — only the `idm-access` record for the request itself, so
there was no formatted line to read. Open question: what makes IDM ship script
log output. Until that is answered, an IDM formatting surprise lands as a
compile error in a client workspace, and this paragraph is the thing to read.

### `logger` argument count and value text — next-gen (verified 2026-11-06)

E19 live probe, next-gen scripted decision (`AUTHENTICATION_TREE_DECISION_NODE`,
`evaluatorVersion 2.0`), a throwaway script and journey created and deleted
the same day. Each call ran in its own `try`/`catch`; lines read back from
`am-core` with `aic logs tx`. Control for "a refusal would be visible":
`openidm.read(path, null, [], "extra")` (no four-argument overload) threw
the catchable `InternalError: Can't find method …IdmIntegrationServiceScriptWrapper.read(string,null,object,string).`

- **`info`, `error`, `warn` and `debug` are true varargs.** 4, 5 and 6
  arguments returned normally at every level, and each line reached
  `am-core` at its level with every argument bound to a `{}`
  (`ZZEMU-L T6 warn A B C D E`). The `(format, [A, B, C])` form binds the
  array's elements too. `debug` lines do reach the log on the sandbox.
  `trace` was not probed.
- **A JS number argument prints as a Java `Double`** and an object as
  `[object Object]`: `(1, true, null, {k: "v"})` logged
  `1.0 true null [object Object]`.
- **`logger.warning` does not exist** on next-gen: a catchable
  `TypeError: Cannot find function warning`, with 1 argument or 5.

### Legacy access-token modification: the whole binding surface (verified 2026-08-27)

`OAUTH2_ACCESS_TOKEN_MODIFICATION` (evaluatorVersion `1.0`). Until this run
`am/types/oauth2-access-token.d.ts` declared six bindings as `any`, on the
honest grounds that no member shape had been probed. It is now typed from calls.

**Method.** A throwaway confidential client (`aicatm-probe`) with
`providerOverridesEnabled: true`, `accessTokenModificationPluginType: "SCRIPTED"`
and the probe script id, per
[05-oauth2-oidc.md](05-oauth2-oidc.md#per-client-script-overrides-verified-2026-07-29).
Results come back as `am-core` log lines (the `logger` now takes format args, see
above) and as token claims via `accessToken.setField`. A throwaway
`managed/alpha_user` supplied the `password` grant. Client and user deleted
afterwards; the script would not delete — see Quirks.

**`typeof` is not evidence here.** The first pass enumerated members with
`typeof`, which reports `"function"` for a Rhino-wrapped Java method that does
not exist: `typeof identity.getMemberships` is `"function"` and calling it throws
`Can't find method com.sun.identity.idm.AMIdentity.getMemberships()`. `typeof`
is reliable only in the negative. Every member in the `.d.ts` was invoked and
returned; every exclusion is either an invocation that threw or a `typeof` of
`undefined`.

#### Top-level bindings

| Binding             | Present  | Notes                                                                    |
| ------------------- | -------- | ------------------------------------------------------------------------ |
| `accessToken`       | yes      | Shape below. Not the next-gen shape.                                     |
| `identity`          | yes      | Classic `AMIdentity`, not the next-gen `Identity`.                       |
| `session`           | **null** | On `client_credentials` AND `password`.                                  |
| `scopes`            | yes      | A `java.util.HashSet`.                                                   |
| `requestProperties` | yes      | `requestParams`, `requestHeaders`, `realm`, `requestUri`.                |
| `clientProperties`  | yes      | Plus `customProperties`, which next-gen does not have.                   |
| `logger`            | yes      | Classic Debug names, slf4j formatting (above).                           |
| `httpClient`        | yes      | `send` is a function.                                                    |
| `systemEnv`         | yes      | `getProperty` is a function.                                             |
| `realm`             | yes      | `/alpha` — a JS string, not a `JavaString`.                              |
| `scriptName`        | yes      | JS string.                                                               |
| `JavaImporter`      | yes      | `new java.lang.RuntimeException(...)` constructs here.                   |
| **`secrets`**       | **no**   | `undefined`. See below — this one was declared and should not have been. |
| `openidm`           | no       | Next-gen only.                                                           |
| `utils`             | no       | Next-gen only.                                                           |
| `idRepository`      | no       | —                                                                        |
| `emailService`      | no       | Next-gen only.                                                           |
| `require`           | no       | Consistent with the 2026-07-29 finding above.                            |

**`secrets` was a false declaration.** `am/types/common.d.ts` had it in the
"present on ALL AM leaves" set, so this leaf's scripts type-checked against a
global that is `undefined` at runtime. It now lives in its own `secrets.d.ts`
which every leaf includes **except** this one. The evidence stops there: no
other legacy context has been probed for it, so nothing else was narrowed. The
sandbox's own ESLint globals block for this context never listed `secrets`,
which is a small corroboration that the type layer was the thing that was wrong.

#### `accessToken`

Callable, and what they return on a plain `client_credentials` token:

| Call                                                                                 | Returns                                                                                                         |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `getRealm`                                                                           | `/alpha`                                                                                                        |
| `getResourceOwnerId`                                                                 | client id; the IDM uuid on a user grant                                                                         |
| `getAuditTrackingId`, `getAuthGrantId`, `getTokenId`                                 | `JavaString`                                                                                                    |
| `getTokenName`, `getTokenType`, `getClientId`, `getGrantType`                        | `JavaString`                                                                                                    |
| `getAuthTimeSeconds`                                                                 | epoch **seconds**                                                                                               |
| `getExpiryTime`                                                                      | epoch **milliseconds**                                                                                          |
| `isExpired`                                                                          | `boolean`                                                                                                       |
| `getAudience`                                                                        | Java list                                                                                                       |
| `getScope`                                                                           | `java.util.Set`                                                                                                 |
| `getCustomFields`                                                                    | `{subname, expires_in}`                                                                                         |
| `toMap`                                                                              | `access_token, scope, token_type, expires_in`                                                                   |
| `getTokenInfo`                                                                       | object                                                                                                          |
| `getNonce`, `getClaims`, `getAuthLevel`                                              | **`null`**                                                                                                      |
| `getAct`, `getMayAct`, `getPermissions`, `getConfirmationKey`, `getField("<unset>")` | an **object** that prints `null`, `size()` 0 — not JS `null` (corrected 2026-11-10, stateless token; see below) |

Writers that work: `setField`, `setFields`, `setNonce`, `setRealm`, `setClaims`,
`setAuthLevel`, `addExtraData`, `addExtraJsonData` (argument types not
recorded; **`(string, string)` is refused** with `Can't find method`, corrected
2026-11-10), `setClientId`,
`setResourceOwnerId`, `setTokenName`, `setTokenType`, `setGrantType`,
`setAuthGrantId`, `setAuditTrackingId`, `setExpiryTime`, `setAuthTime`, and
every `remove*` (`removeRealm`, `removeNonce`, `removeClaims`,
`removePermissions`, `removeAuthLevel`, `removeTokenName`, `removeTokenType`,
`removeGrantType`, `removeAuditTrackingId`, `removeAuthGrantId`,
`removeClientId`, `removeResourceOwnerId`, `removeScopes`, `removeAuthTime`,
`removeConfirmationKey`).

Four traps, all of which a transcription from `oauth2-access-token-ng.d.ts`
would have gotten wrong:

- **`setAct`, `setMayAct`, `setPermissions`, `setConfirmationKey` are not
  callable.** `Can't find method …setAct(object)`. Checked against BOTH token
  flavours by flipping `statelessTokensEnabled`, so it is the context and not
  the implementation: the error names `StatelessAccessToken` in one run and
  `StatefulAccessToken` in the other. `setMayAct` **is** callable in
  `OAUTH2_MAY_ACT_NEXT_GEN` (a plain object) and in legacy `OAUTH2_MAY_ACT`
  (a `JsonValue`; 2026-11-10, the may-act section below) — and stamping it is
  not decoration. `may_act` is what makes an
  RFC 8693 token exchange legal at all: without a claim naming the acting
  client, every exchange is refused with `400 invalid_request "Invalid token
exchange."`, the same message four unrelated causes produce. See
  [22-token-exchange.md](22-token-exchange.md#may_act-is-the-gate-and-it-is-stamped-by-a-script),
  and `aic oauth exchange list` for which clients in a realm actually stamp it.
- **`setScope` wants a `java.util.Set`.** A JS array throws
  `Cannot convert org.mozilla.javascript.NativeArray to java.util.Set`.
  `new java.util.HashSet()` + `.add()` works.
- **`setId` is stateful-only.** On a stateless client it throws
  `Client-side token's ID cannot be changed`; on a CTS client it returns the new
  id. This is the one difference the flavour control DID find, which is what
  makes the three preceding rows trustworthy.
- **`setField` coerces numbers to doubles — and boxing only helps one level
  down.** `setField("n", 42)` reads back `42.0`, the same coercion `httpClient`
  applies to request bodies. This file used to say "box with
  `java.lang.Integer.valueOf`"; that is only half true, corrected 2026-08-28
  after probing all four cells:

  |                             | top-level `setField` | inside a nested object |
  | --------------------------- | -------------------- | ---------------------- |
  | plain JS number             | `45000.0`            | `45000.0`              |
  | `java.lang.Integer.valueOf` | `45000.0`            | **`45000`**            |

  So an integer claim is reachable **only** as a boxed value inside an object:
  `setField("tctx", { cost_cents: java.lang.Integer.valueOf(45000) })` emits
  `45000`, while the same call at top level does not. If the claim has to be a
  bare integer, there is no way — send a string.

  Two adjacent traps found in the same run. `java.lang.Integer.valueOf(n)`
  returns something Rhino presents as a **plain JS number** — `getClass` on the
  result is `TypeError: Cannot find function getClass in object 45000` — so
  there is no way to confirm the boxing worked except by reading the emitted
  claim. And the wider `java.*` surface is not reachable at all:
  `java.lang.Long.valueOf` and `new java.math.BigInteger(…)` both fail with
  `[JavaPackage …] is not a function, it is object`, so `Integer` is the only
  boxing type available.

- **`setField` takes nested objects, and they survive to the JWT.** A claim set
  to `{a: 1, nested: {deeper: true}}` arrives in the token with its structure
  intact. That is what makes a `tctx`/`rctx`-shaped token possible from a
  script.

Absent (`typeof undefined`, or a call that threw): `getType`, `getValue`,
`getCreationTime`, `getSubject`, `getExtraData`, `setExtraData`, `getIssuer`,
`setIssuer`, `getSessionId`, `getRefreshTokenId`, `getAuthModules`,
`getAuthenticationContextClassReference`, `getRedirectUri`, `getExpiresIn`,
`getScriptedClaims`, and `getResourceOwner` — which throws
`Access to Java class "org.forgerock.oauth2.core.ResourceOwner" is prohibited`.

#### `identity`, `session`, `scopes`, the two property bags

- **`identity` is a classic `AMIdentity`** and it resolves: `getName`,
  `getUniversalId`, `getRealm` (a DN, not `/alpha`), `getType` (`IdType: user`
  or `IdType: agentonly`), `isExists`, `isActive`, `getAttribute` (empty set,
  never `null`), `getAttributes`, `store`. On a `password` grant
  `getAttribute("mail")` returned the real address. What the two getters RETURN
  is the next section.

  The next-gen spellings `exists`, `getAttributeValues`, `setAttribute` and
  `addAttribute` are all absent, as is `getMemberships`.

  > **`identity.getAttributes()` returns the OAuth2 client's `userpassword`** on
  > an `agentonly` identity — the whole agent profile, secret included. Do not
  > log that object. It went into `am-core` once during this probe, on a
  > throwaway client that was deleted.

  Note this **contradicts** [22-token-exchange.md](22-token-exchange.md), which
  records `identity` bound but empty (`AMIdentity` is null) in the next-gen
  validate-scope context on the same two grants. Different context, different
  answer — neither result carries across.

- **`session` is `null`** on both grants; every member access throws
  `Cannot call method "…" of null`. No grant that populates it was exercised, so
  the member surface is unknown and the declaration stays `any` with a guard
  note rather than being transcribed from AM's `SSOToken` API.

- **`scopes` is a `java.util.HashSet`**: `contains`, `size`, `isEmpty`,
  `iterator`, `toArray`, `add`, `remove`. No `length`, and `scopes[0]` throws
  `Java class "java.util.HashSet" has no public instance field or method named
"0"`.

- **`requestProperties`** members are read as PROPERTIES: `requestParams`,
  `requestHeaders`, `realm`, `requestUri`. The maps inside are Java multimaps —
  `String(params.grant_type[0])`. Lowercase header keys work
  (`requestHeaders["content-type"]`). `requestParams` did not carry
  `client_secret`, matching the next-gen note in `nextgen-common.d.ts`.

- **`clientProperties`**: `clientId`, `allowedGrantTypes` (screaming case —
  `CLIENT_CREDENTIALS`), `allowedScopes`, `allowedResponseTypes`, and
  `customProperties`. `.contains()` works on the lists.

> **Surfaced since `TEMPLATES_VERSION` 86.** Gated by
> `the_legacy_token_modification_leaf_is_typed_from_calls_not_from_the_nextgen_overlay`
> and the `legacy-access-token` leaf in `scripts/type-tests/`, whose reject
> fixture asserts that each next-gen-only member is a compile error here.

### Access-token modification on both engines: the emulator's probes (verified 2026-11-10)

`OAUTH2_ACCESS_TOKEN_MODIFICATION` (legacy, `1.0`) and
`OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN` (`2.0`), measured for the
rhino-local token context. **Method.** One throwaway confidential client
(`zzemuC-atm`, `statelessTokensEnabled: true`, scopes `zzemuc-probe` and
`zzemuc-other`) pointed in turn at a legacy and a next-gen script, and a
`client_credentials` grant per probe. Each probe writes its record into the
token with `accessToken.setField("aicprobe", …)`, so the JWT carries the result
and the claims and response body show what the script changed. The six probe
scripts and their sanitised captures are committed as
`packages/rhino-local/test/fixtures/oauth2-atm/`, and
`test/bindings/oauth2-access-token.e2e.test.ts` runs the same scripts in the
emulator and requires the same record. Client and scripts were deleted
afterwards. `identity.getAttributes()` was never called.

#### Next-gen top-level bindings

| Binding                                                                                                                                                                      | Present | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `accessToken`                                                                                                                                                                | yes     | `AccessTokenScriptWrapper`. Getters return JS strings and numbers: `getClientId() === "<id>"` is `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `identity`                                                                                                                                                                   | yes     | `ScriptedIdentityScriptWrapper`: `getName`, `getUniversalId`, `exists()`, `getAttributeValues` (a list; `[]` for an attribute it lacks). `getAttribute` and `isExists` are `Cannot find function`. `setAttribute` stages values. On `password`, `store()` persists the user write (verified 2026-11-14 and rechecked 2026-11-15); `authorization_code`, `refresh_token`, implicit, `device_code` and JWT bearer behave the same, and token exchange follows the subject token's owner (verified 2026-11-28). On `client_credentials`, `store()` throws a catchable `IdentityUpdateException` and no write persists (verified 2026-11-15). See the [identity persistence probes below](#clientagent-identity-persistence-verified-2026-11-15). For other grants the emulator raises `oauth2-token-unmeasured/identity.store()`. |
| `session`                                                                                                                                                                    | **no**  | Not bound at all: reading it is `ReferenceError: "session" is not defined.`, where legacy binds `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `scopes`                                                                                                                                                                     | yes     | A Java list: `size()`, `contains()`, `scopes[0]` and `length` work, and `add()` mutates it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `requestProperties`                                                                                                                                                          | yes     | Four entries (`size()` is 4): `realm`, `requestHeaders`, `requestParams`, `requestUri`. Param and header values are lists; headers answer to lower and Title case. `requestParams` renders as JSON (`{ "grant_type": [ … ] }`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `clientProperties`                                                                                                                                                           | yes     | Six entries: `clientId`, `allowedGrantTypes`, `allowedScopes`, `allowedResponseTypes`, `customProperties`, `redirectUris`. **Reading any of the three `allowed*` sets throws** `Access to Java class "java.util.HashSet"` (`TreeSet`, `LinkedHashSet`) `is prohibited.`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `logger`, `httpClient`, `systemEnv`, `openidm`, `secrets`, `utils`, `require`, `cookieName`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`, `realm`, `scriptName` | yes     | `typeof` only, except `realm` (`/alpha`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `nodeState`, `action`, `callbacksBuilder`, `requestHeaders`, `existingSession`, `idRepository`, …                                                                            | no      | `typeof` is `undefined`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

`String(identity)` is the wrapper's Java `toString` (`…ScriptedIdentityScriptWrapper@<hash>`),
but `identity.toString()` is `TypeError: Cannot find function toString`.

#### Next-gen `accessToken`

Getters on a plain `client_credentials` token: `getCustomFields()` is
`{ "subname": "<client>", "expires_in": 3599 }` (JSON-rendered),
`getExpiryTime() - getAuthTimeSeconds() * 1000` is `3600000`, `getField` of an
unset key and `getNonce`/`getAct`/`getMayAct`/`getPermissions`/`getClaims`/
`getAuthLevel`/`getConfirmationKey` are `null`. `getType`, `getValue` and
`getExpiresIn` are `undefined`. `getField` reads back what `setField` stored as
a JS value (`42`, not `42.0`). `getField()` and `setField(key)` with the wrong
argument count are `Can't find method …AccessTokenScriptWrapper.getField().`

Writers measured: `setField`, `setFields`, `setNonce`, `setClaims`,
`setAuthLevel`, `setAct`, `setMayAct`, `setPermissions` (all return
`undefined`), `addExtraData(k, v)` and `addExtraJsonData(k, "<json>")`, which
both land in the **token endpoint's response body** rather than the JWT — the
JSON one as the string given, not parsed. `setScope` takes a JS array or the
`scopes` list; the token copies it, so a later `scopes.add()` does not reach the
token. `accessToken.getScope().add(…)` throws `InternalError: null`.
`setExpiryTime(auth + 600000)` shortens both the JWT and the body's `expires_in`
(599).

#### `setField("aud")` (verified 2026-11-14)

Next-gen `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN` only, on a
`client_credentials` grant, stateless token. Throwaway client `zzemuR3M-atm`
(scope `zzemuR3M-scope`) and script `zzemuR3M-atm`. Fixtures
`scripts/rhino-script-tester/fixtures-atm-ng/aud-*.script.js`, driven by
`run-atm-probes.sh`. Each case also called `setField("zzemuR3Mctl", "ctl-ok")`.
That claim was present on every issued token and every response was HTTP 200,
so the script ran and a custom claim set the same way is issued.

Before any write, `getField("aud")` is a string equal to the client id and
`getAudience()` is a one-element JavaList of that same id. The issued `aud`
is that string. `typeof accessToken.removeField` is `undefined`.

| Call                                            | Throws                                        | Issued `aud`                            |
| ----------------------------------------------- | --------------------------------------------- | --------------------------------------- |
| `setField("aud", "zzemuR3M-aud")`               | no; returns `undefined`                       | the string `zzemuR3M-aud`               |
| `setField("aud", ["zzemuR3M-aud"])`             | no; returns `undefined`                       | a one-element JSON array of that string |
| `setField("aud", ["zzemuR3M-a", "zzemuR3M-b"])` | no; returns `undefined`                       | a two-element JSON array, that order    |
| `setField("aud", null)`                         | no; returns `undefined`                       | claim absent (not JSON `null`)          |
| `removeField("aud")`                            | `TypeError: Cannot find function removeField` | unchanged client-id string              |

After a string write, `getField("aud")` is that string and `getAudience()` is
a one-element JavaList of it. After an array write, `getField` is that array
and `getAudience()` is a JavaList of the same elements in the same order.
After `null`, `getField` is `null` and `getAudience()` is an empty JavaList.
`removeField` changes neither.

**An empty array** (verified 2027-01-01, `client_credentials` and
`authorization_code`): `setField("aud", [])` returns `undefined`; `getField`
is then `[]` and `getAudience()` an empty JavaList. The token is issued with
`"aud": []`, HTTP 200. A later string write replaces it, and `[]` after a
two-element write leaves `[]`. `[""]` is issued as `[""]` and `""` as `""`.
The refresh and id tokens keep the client id as their `aud`, userinfo accepts
the token, a refresh starts again from the client id, and introspection answers
active with no `aud`.

A string is issued as a string, not wrapped in an array. An array is issued
as an array. `null` removes the claim. There is no `removeField` method.

In the probe claim, `length` of the array `getField` returns is `1.0` or
`2.0`, while `getAudience().length` in the same claim is the integer `1` or
`2`. String lengths in that claim stayed integers.

The string overwrite agrees with the 2026-08-28 exchange measurement in
`docs/api/22-token-exchange.md`. The array, `null`, and `removeField` cases
were not part of that run.

The throwaway client `zzemuR3M-atm` and script `zzemuR3M-atm` were deleted
later the same day. The client re-read was HTTP 404 and the script was not
on the tenant.

#### Client/agent identity persistence (verified 2026-11-15)

Measured on sandbox `alpha` using a throwaway confidential `zzemur4emu-…`
client, a next-gen access-token modification script, per-client scripted
plugin override, and stateless tokens. Only `description` and exception fields
were captured; no identity, request or session was serialized wholesale.

On `client_credentials`, `setAttribute("description", ["example"])` returned
`undefined`. Reads before, between and after the calls were `[]`.
`store()` threw a catchable exception with `name: "JavaException"` and message:

```text
org.forgerock.openam.scripting.api.identity.ScriptedIdentityScriptWrapper$IdentityUpdateException: Exception persisting attribute: Plug-in com.sun.identity.idm.plugins.internal.AgentsRepo: Error while setting attributes for agentonly=<client-id>
```

`String(e)` was `JavaException: ` followed by that message. Catching the
exception allowed HTTP 200 and a token containing the script's diagnostic
claim. The exact two-call script without a catch returned HTTP 500,
`error: "server_error"`,
`error_description: "Error running access token modification plugin"`, with
no access token. A separate read-only token request after each attempt still
reported `description: []`.

A second throwaway client using `password` and a `zzemur4emu-…` managed user
confirmed the user behavior below: pending set returned `undefined`, reads
stayed `["baseline"]` until store, then became `["example"]`; caught and
uncaught store scripts both issued tokens. The next read-only token and a
fresh managed read (`_fields=description`) confirmed `example` persisted.

All created scripts, clients and the user were deleted (HTTP 200), each then
re-read as HTTP 404. An initial user create using a non-UUID `_id` was rejected
with HTTP 400; the successful create used a UUID and the prefixed `userName`.
No realm configuration was changed; only throwaway clients had overrides.

#### `authorization_code` identity persistence (verified 2026-11-28)

Same method on sandbox `alpha`, with throwaway `zzr4ac-…` objects: a
confidential client (`authorization_code` only, implied consent, stateless
tokens, per-client scripted override), two next-gen access-token modification
scripts, a managed user, and a journey of a username/password page and a data
store decision. The user signed in through the journey's `authenticate`
callbacks, `/authorize` was posted with that session and `decision=allow`, and
the code was exchanged at `/access_token`.

`requestProperties.requestParams.get("grant_type")` read `[authorization_code]`.
`identity.exists()` was `true` and the name was 36 characters (the user's id).
Before the write, `getAttributeValues("description")` was the seeded baseline.
`setAttribute` and `store()` both returned. Afterwards the same wrapper read the
stored value, and a fresh managed read (`_fields=description`) showed it
persisted. That held both when `store()` was caught and when it was not; both
token requests returned HTTP 200 with the script's control claim. So the
identity is the resource-owner user and `store()` behaves as on `password`.

The client, both scripts, the journey and the user were deleted (HTTP 200) and
each re-read as HTTP 404.

#### `refresh_token`, implicit and `device_code` identity persistence (verified 2026-11-28)

The same setup with throwaway `zzr4gr-…` objects, the client's grant and
response types changed for each grant, and the scripts also reading
`accessToken.getGrantType()`:

| Grant           | How the token was obtained                                                                                                | `getGrantType()`                               | `requestParams` `grant_type`                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------ |
| `refresh_token` | Code issued and exchanged under the caught script, the description reset to the baseline, then `grant_type=refresh_token` | `refresh_token`                                | `[refresh_token]`                                |
| implicit        | `/authorize` with `response_type=token`; the token read from the redirect fragment                                        | `token`                                        | `null`                                           |
| `device_code`   | `/device/code`, then `/device/user` with the session and `decision=allow`, then polling `/access_token`                   | `urn:ietf:params:oauth:grant-type:device_code` | `[urn:ietf:params:oauth:grant-type:device_code]` |

For all three, caught and uncaught alike, `identity.exists()` was `true`, the
name was the user's 36-character id, `store()` returned, the wrapper and a
fresh managed read both showed the stored value, and the token was issued (HTTP
200 at `/access_token`; implicit a 302 carrying the token). So each is the
resource-owner user, and `store()` behaves as on `password`. Every object was
deleted and re-read as HTTP 404.

#### JWT bearer and token exchange identity persistence (verified 2026-11-28)

**JWT bearer** (`alpha`): a throwaway Trusted JWT Issuer holding one RSA public
key, its `allowedSubjects` limited to the throwaway user; a client allowing only
`urn:ietf:params:oauth:grant-type:jwt-bearer`; an assertion with `sub` set to
the user's id and `aud` set to the realm issuer from discovery.
`getGrantType()` returned `urn:ietf:params:oauth:grant-type:jwt-bearer`. The
identity was the user (36-character name, baseline description), and `store()`
persisted, caught or not, with the token issued (HTTP 200) both times.

**Token exchange** (`bravo`, the realm whose provider allows the grant): a
subject client allowing `password` and `client_credentials`, whose next-gen
may-act script named the acting client; an acting client allowing only the
exchange grant and carrying the modification scripts. `getGrantType()` returned
`urn:ietf:params:oauth:grant-type:token-exchange`. The identity is the
**subject token's** owner, not the acting client:

| Subject token                       | Identity                                                  | `store()` caught                                               | `store()` uncaught                                        |
| ----------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------- |
| user (`password` grant)             | the user (36-character id)                                | persisted; token 200                                           | persisted; token 200                                      |
| client (`client_credentials` grant) | the subject client's agent (`agentonly=<subject client>`) | throws `IdentityUpdateException`; nothing persisted; token 200 | HTTP **400** `invalid_request`, "Invalid token exchange." |

An uncaught agent `store()` fails the exchange with a 400, not the 500
`server_error` that `client_credentials` gives. The emulator does not model
either status; an uncaught throw fails the run in both cases.

Every object (clients, issuer, scripts including the may-act script, user) was
deleted and re-read as HTTP 404, and the signing key was removed from disk.

Still unmeasured: SAML2 bearer, CIBA and UMA. The emulator keeps raising
`oauth2-token-unmeasured/identity.store()` for them, and for token exchange when
a case does not name `exchangeSubject`.

#### `identity.setAttribute` and `identity.store` (verified 2026-11-14)

Next-gen `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN` on a password grant as
managed user `zzemuR3M-user`, same throwaway client and script as the `aud`
probe above (`zzemuR3M-atm`, stateless). Fixtures
`scripts/rhino-script-tester/fixtures-atm-ng/identity-set-nostore.script.js`
and `identity-set-store.script.js`. The attribute written was `description`.
Each request also set `zzemuR3Mctl` to `ctl-ok`. Both responses were HTTP 200
and that claim was present, so the script ran. Issued `aud` stayed the
client-id string.

`identity.exists()` is `true`. `getName()` is not the user's `userName`; the
name's length is 36. `typeof identity.setAttribute` and
`typeof identity.store` are both `"function"`. Before either write,
`getAttributeValues("description")` is a one-element list
`["zzemuR3M-baseline"]`.

| Call                                                              | Throws                                                                                          | Same wrapper afterwards                | Fresh managed read                                                                    |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------- |
| `setAttribute("description", ["zzemuR3M-nostore"])`, no `store()` | no; returns `undefined`                                                                         | still `["zzemuR3M-baseline"]`          | `description` still `zzemuR3M-baseline`; `accountStatus` `active`; revision unchanged |
| `setAttribute("description", ["zzemuR3M-stored"])` then `store()` | neither throws; both return `undefined`. Before `store()`, the wrapper still reads the baseline | after `store()`, `["zzemuR3M-stored"]` | `description` is `zzemuR3M-stored`; `accountStatus` `active`; revision changed        |

A JSON Patch replacing `/description` with `zzemuR3M-baseline` returned
HTTP 200. A fresh managed read then showed that baseline, `accountStatus`
`active`, and a revision that had moved again.

`setAttribute` without `store()` does not persist and is not visible on the
same wrapper. `store()` writes `description` through to a fresh managed read,
and the same wrapper then reads the stored value. This is the decision-node
rule in `docs/api/14-am-identity-attributes.md` (measured 2026-10-01). This
context had not been measured before.

The managed user `zzemuR3M-user` was deleted the same day, with `description`
still `zzemuR3M-baseline`. A query for that `userName` returned `resultCount`
0, and a read of the id returned 404.

#### Legacy additions to the 2026-08-27 surface

- `getClientId() === "<id>"` is **`false`** and `==` is `true`: the getters
  return `JavaString`s, so strict equality against a literal fails. The token,
  audit and grant ids are `object` too; `getAuthTimeSeconds` and
  `getExpiryTime` are numbers.
- They are real `java.lang.String`s (measured 2026-11-10, `zzemuC3`
  client_credentials token): inside a function, `identity.getName() ==
accessToken.getClientId()` of the same text is `true` and `===` is `false`;
  `identity.getName() === identity.getName()` is `true` (AMIdentity returns the
  same object each call); the tag is `[object JavaObject]`, `length` is a
  method and `name + ""` is a JS string. **A top-level `var` reads back as a JS
  string**: after `var n = identity.getName();` at script top level, `typeof n`
  is `"string"` and `n === "<id>"` is `true`, while the same assignment inside a
  function, or the value passed as an argument, stays `object`. A probe that
  stores a getter result in a top-level variable before testing it therefore
  measures the JS string, not the getter.
- `getAct()`, `getMayAct()`, `getPermissions()` and `getConfirmationKey()` render as `null` but are objects with
  `size()` 0, not JS `null`, on a stateless token. `getField` of an unset key
  is the same.
- `getField` of a value set by `setField` is a JSON value rendered with Java
  doubles (`42.0`, `[ "a", 2.0, false ]`); `Object.prototype.toString` calls it
  `[object JavaObject]`, and its members cannot be read as properties
  (`v.a` is `undefined`).
- `addExtraJsonData("<k>", "<json string>")` is `Can't find method
…StatelessAccessToken.addExtraJsonData(string,string).` The 2026-08-27 list
  above calls it working without recording the argument types, so the
  `(string, string)` shape is the one measured refusal.
- `clientProperties` has five entries (no `redirectUris`), and the `allowed*`
  sets are readable: `allowedScopes` rendered `[zzemuc-other, zzemuc-probe]`.
- `accessToken.getScope().add(…)` returns `true` and does not change the
  token.

#### Both engines

- **`removeScopes()` returns, and then AM cannot issue the token**: the token
  endpoint answers `500 server_error` with `error_description`
  `Cannot invoke "java.util.Collection.size()" because "c" is null`.
- **An uncaught throw** is `500 server_error`,
  `Error running access token modification plugin`, with nothing of the
  script's message.
- **The JWT's `expires_in` claim is `3600` while the custom field and the
  response body say `3599`.** `getField("expires_in")` reads the claim: `600`
  beside a `getCustomFields()` that shows `599` (2026-12-27).

### `session` on an `authorization_code` exchange (verified 2026-12-27)

Both next-gen scripts, `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN` and
`OIDC_CLAIMS_NEXT_GEN`, have `session` when a journey's session is exchanged at
`access_token`. The tables here that say it is unbound were measured on
`password` and `client_credentials`. It is unbound at userinfo.

- A `ScriptedSession`, `[object JavaObject]`. `for...in` lists `getClass, wait,
getProperty, hashCode, setProperty, equals, notifyAll, property, toString,
class, notify`. `get`, `getProperties`, `getPropertyNames`, `getUserId`,
  `getClientID`, `getTimeLeft`, `getMaxSessionTime` and `addProperty` are
  `undefined`, and so is `property`, although it is listed.
- `String(session)` is
  `org.forgerock.openam.scripting.api.ScriptedSession@<8 hex>`, and
  `JSON.stringify(session)` is that text in quotes. `session.hasOwnProperty` is
  `undefined`, so calling it throws. Assigning is an
  `InternalError` (`Java class "…ScriptedSession" has no public instance field
or method named "foo".`, `Java method "getProperty" cannot be assigned to.`).
  `delete session.getProperty` is `false` and changes nothing.
- `getProperty(name)` is a JS string, or `null` for a property the session
  lacks. `""` stays `""`. `session.name` is `undefined`.
- `getProperty()` is `InternalError: Can't find method
org.forgerock.openam.scripting.api.ScriptedSession.getProperty().`
- `setProperty(k, v)` returns `undefined` and changes the session itself: the
  script that runs next and every later exchange read it. A number is stored as
  its text (`7` as `"7"`). Even `AuthLevel` can be set; the next access token
  then has that `auth_level`, while the id token's `acr` stays `"0"`.
- System properties read: `UserId`, `UserToken`, `AuthLevel` `"0"`, `AuthType`
  `null`, `Service` (the journey), `Organization`, `successURL`, `FullLoginURL`,
  `Principals`.

The flow and tokens are in
[05](05-oauth2-oidc.md#authorization-code-from-a-journey-session-verified-2026-12-27).

### OIDC claims on both engines: the emulator's probes (verified 2026-11-10)

`OIDC_CLAIMS` (legacy, `1.0`) and `OIDC_CLAIMS_NEXT_GEN` (`2.0`), measured for
the rhino-local OIDC claims context.

**Method.** The probe setup was one throwaway managed user and one throwaway
client (`zzemuC2-oidc`, password grant, scopes `openid profile email
zzemuc2-probe zzemuc2-other`). The client's override block set
`oidcClaimsPluginType: SCRIPTED` and pointed in turn at a legacy and a next-gen
script. Each probe made a password-grant token request, then a `GET
/oauth2/realms/root/realms/alpha/userinfo` with the access token.

- The script runs on both calls.
- The id token carries the script's claims, because the sandbox realm has
  `alwaysAddClaimsToToken: true`.
- Each probe returns its own record as an `aicprobe` claim.

The five probe scripts, twelve one-line result scripts and their sanitised
captures are committed as `packages/rhino-local/test/fixtures/oidc-claims/`.
`test/bindings/oidc-claims.e2e.test.ts` runs the same scripts in the emulator
and requires the same record. The user, client and scripts were deleted
afterwards. `identity.getAttributes()` was never called.

#### What AM does with the result

The result is the script's **completion value** (its last expression), not a
`return`.

| Completion value                                                                                                                      | Legacy                                                                                | Next-gen              |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------- |
| `new org.forgerock.oauth2.core.UserInfoClaims(values, compositeScopes)` (`values` a Java map, `compositeScopes` a Java map or `null`) | 200, claims emitted                                                                   | not tried             |
| `{ values: {…}, compositeScopes: {…} }`, `compositeScopes` optional                                                                   | 500 `Error running OIDC claims plugin`                                                | 200, claims emitted   |
| a `java.util.LinkedHashMap`                                                                                                           | 500 `Cannot cast java.util.LinkedHashMap to org.forgerock.oauth2.core.UserInfoClaims` | not tried             |
| a plain object with no `values`                                                                                                       | not tried                                                                             | 200, no script claims |
| `undefined`                                                                                                                           | 200, no script claims                                                                 | 200, no script claims |
| an uncaught `throw` (legacy: also `InvalidRequestException`)                                                                          | 500 `Error running OIDC claims plugin`                                                | 500, same             |

**Emission.**

- **Userinfo body**: the returned values verbatim. A null value is kept as
  `null`, and there is no `sub` unless the script returns one.
- **Id token**: AM's own claims plus the values, with nulls dropped.
- **AM's own claims win** over a returned `acr`, `aud`, `iss`, `exp`, `realm`,
  `auth_time` or `azp` in the id token; userinfo still sends the script's
  (verified 2026-12-27). `overrideableOIDCClaims` can let the script's through:
  see [doc 05](05-oauth2-oidc.md#claims-a-script-may-override-verified-2026-12-29).
- **Subject rule**: when the values hold `sub`, the id token takes `sub` from
  them, and `subname` too (absent if the values lack it). Otherwise AM's `sub`
  and `subname` win, and a returned `subname` is ignored in the token.
- **`compositeScopes` filters nothing**: a claim mapped to a scope the token
  was not granted is still emitted.
- **Numbers**: a returned `42` is `42.0` in both outputs, on both engines.

#### The `claims` binding

On both engines `claims` is a copy of AM's `{sub, subname}`, both holding the
user's id. Changing it (`put`, `remove`, assignment) changes nothing unless the
script returns it.

| Probe                                      | Legacy                                           | Next-gen                                           |
| ------------------------------------------ | ------------------------------------------------ | -------------------------------------------------- |
| class                                      | `java.util.LinkedHashMap` (`{sub=…, subname=…}`) | script-friendly map (`{ "sub": …, "subname": … }`) |
| `claims.sub === identity.getName()` / `==` | `false` / `true` (Java strings)                  | `true` / `true`                                    |
| `Object.keys`, `in`, `hasOwnProperty`      | `sub,subname`, true, true                        | same                                               |
| `JSON.stringify(claims)`                   | `{"sub":…,"subname":…}`                          | `{"subname":…,"sub":…}` (note the order)           |
| `put(k, v)` returns / `get(missing)`       | `null` / `null`                                  | `null` / `null`                                    |
| `remove("sub")`                            | returns the value; key gone                      | same                                               |
| `delete claims.subname`                    | `false`, key kept                                | `false`, key kept                                  |

#### Top-level bindings

|                                         | Legacy                                                                                                                                                                                                                                     | Next-gen                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bound                                   | `claims`, `claimObjects`, `claimsLocales`, `requestedClaims`, `requestedTypedClaims`, `identity`, `scopes`, `session`, `requestProperties`, `clientProperties`, `realm`, `scriptName`, `logger`, `httpClient`, `systemEnv`, `JavaImporter` | `claims`, `claimsLocales`, `requestedClaims`, `identity`, `scopes`, `requestProperties`, `clientProperties`, `realm`, `scriptName`, `cookieName`, `logger`, `httpClient`, `openidm`, `utils`, `secrets`, `systemEnv`, `jwtAssertion`, `jwtValidator`, `policy`, `emailService`, `require`, `JavaImporter` |
| unbound (`typeof` `undefined`)          | `accessToken`, `openidm`, `utils`, `secrets`, `require`, `cookieName`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`, every decision-node binding                                                                               | `session`, `claimObjects`, `requestedTypedClaims`, `accessToken`, every decision-node binding                                                                                                                                                                                                             |
| `session`                               | bound, `null` on a password grant                                                                                                                                                                                                          | unbound                                                                                                                                                                                                                                                                                                   |
| `logger`                                | Debug: `message`, `warning`, `error`, `messageEnabled`, `warningEnabled` (`true`), `errorEnabled`, `getName`; no `info`                                                                                                                    | slf4j: `info`, `warn`, `error`, `debug`, `trace`, `isDebugEnabled`, `getName`; no `message`                                                                                                                                                                                                               |
| `identity`                              | `AMIdentity`: `getName()`/`getUniversalId()` Java strings, `isExists()` `true`, `getAttribute(name)` a `HashSet` (empty for an absent name); no `exists`, no `getAttributeValues`                                                          | `getName()`/`getUniversalId()` JS strings, `exists()` `true`, `getAttributeValues(name)` a list of JS strings (empty for an absent name); no `getAttribute`, no `isExists`                                                                                                                                |
| `scopes`                                | `HashSet`: `size()`, `contains()`, `toArray()`; `scopes[0]` is `InternalError`                                                                                                                                                             | list: `length`, `[i]`, `contains()`, `toArray()`                                                                                                                                                                                                                                                          |
| `claimsLocales`                         | Java list; `claims_locales=fr-CA en` gives `[fr-CA, en]` at the token endpoint, empty at userinfo                                                                                                                                          | same, JS strings                                                                                                                                                                                                                                                                                          |
| `requestedClaims`                       | empty map, renders `{}`, `get(x)` `null`                                                                                                                                                                                                   | empty map, renders `{  }`, `get(x)` `null`                                                                                                                                                                                                                                                                |
| `requestedTypedClaims` / `claimObjects` | empty list (`toArray()` `[]`) / two `Claim`s, `sub -> {values: [<id>], essential: false}` and the same for `subname`                                                                                                                       | unbound                                                                                                                                                                                                                                                                                                   |
| `requestProperties`                     | `realm`, `requestHeaders`, `requestParams`, `requestUri`; `password` and `client_secret` filtered out of the params; params empty at userinfo                                                                                              | same                                                                                                                                                                                                                                                                                                      |
| `clientProperties`                      | five keys (`allowedGrantTypes`, `allowedResponseTypes`, `allowedScopes`, `clientId`, `customProperties`), the `allowed*` readable `HashSet`s                                                                                               | six keys (adds `redirectUris`, a list); every `allowed*` member is `Access to Java class "java.util.{HashSet,LinkedHashSet,TreeSet}" is prohibited`, as in access-token modification                                                                                                                      |

`requestedClaims` and `requestedTypedClaims` could be measured only empty. The
`claims` request parameter is ignored because the realm has
`claimsParameterSupported: false`, and the client override block has no such
field. Measuring a populated one needs a realm-wide change, which was not made.

### OIDC claims: writing through `identity` (verified 2027-01-01)

Next-gen claims scripts, on a code exchange, a password grant, a refresh and a
userinfo call, which all behaved alike. Throwaway client, script and user, since
deleted; the managed record was read back after each run.

| Call                                                    | Result                                                                                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setAttribute("description", ["v"])`                    | returns `undefined`; `getAttributeValues` still gives the old value                                                                                          |
| then `store()`                                          | returns `undefined`; the wrapper and the managed record have the new value                                                                                   |
| two attributes, one `store()`                           | both persist                                                                                                                                                 |
| `store()` with nothing waiting                          | nothing changes                                                                                                                                              |
| `setAttribute("description", [])`, `store()`            | the wrapper reads `[]`; the managed record has no `description`                                                                                              |
| `addAttribute("description", "v")` when it has no value | `undefined`; not visible until `store()`, then `["v"]`                                                                                                       |
| `setAttribute` of an unknown name, `store()`            | `store()` throws a catchable `IdentityUpdateException`: `Exception persisting attribute: Illegal arguments: One or more required arguments is null or empty` |
| `store()`, then the script throws                       | 500 `server_error`, `Error running OIDC claims plugin`; the stored value stays                                                                               |

Not measured: `addAttribute` on an attribute that has a value.

### `AMIdentity.getAttribute` returns a HashSet (verified 2026-09-10)

The 2026-08-27 sweep proved the two getters **resolve**. It never asked what
they hand back, and both were typed `JavaArray<JavaString>` on that silence —
`oauth2-access-token.d.ts` and `oidc-claims.d.ts` alike, with
`oidc-claims.d.ts` additionally calling `getAttributes()` a list. Measured now,
with `fixtures-atm/identity-getattribute-shape.script.js` on a
`client_credentials` grant (so the identity is the throwaway client's own agent
profile and no user data is in reach).

| Member on `getAttribute(name)`                         | Result                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `size()`, `toArray()`, `contains(v)`, `iterator()`     | resolve                                                                                          |
| `length`                                               | `undefined` — the property is simply not there                                                   |
| `get(0)`, `includes(v)`, `charAt(0)`, `substring(0,1)` | `TypeError: Cannot find function …`                                                              |
| `v[0]`                                                 | `InternalError: Java class "java.util.HashSet" has no public instance field or method named "0"` |
| `String(v)`                                            | `[]` empty, `[Confidential]` populated — a collection's bracketed `toString`                     |

**AM names the class in its own error**, which is what makes this a measurement
rather than an inference from a method signature. It is the same failure shape `scopes` gives in this context, and the
same class shutter behaviour: `HashSet`'s iterator is allowed where
`ArrayList$Itr` is not.

Both the empty and the populated case were run — `fr-idm-custom-attrs` and a
bogus name return an empty set, `com.forgerock.openam.oauth2provider.clientType`
returns one element — and every member above reports identically for all three.
So the wrapper follows the return **class**, not whether there is data in it,
and a `size()` of 0 still cannot distinguish "unset" from "no such attribute".

`getAttributes()` is a Java **`Map`** whose values are those same `HashSet`s:
`size()`, `get(name)`, `containsKey(name)` and `entrySet()` resolve, `toArray`
does not, `length` is `undefined`, and `keySet()` throws `Access to Java class
"com.sun.identity.common…" is prohibited` — the class shutter again, so the
attribute names cannot be enumerated from here. `JavaMap` gained `size()` and
`isEmpty()` for this; `keySet()` was deliberately left off.

Consequences for a script, and they are the reason this mattered:
`String(v.toArray()[0])` is how a single-valued attribute is read, and the four
things the old declaration promised — `.length`, `[0]`, `.get(0)`, `.includes()`
— all throw. The `legacy-access-token` accept fixture had been demonstrating
`.get(0)` since `TEMPLATES_VERSION` 86.

**Since measured through an OIDC flow (2026-11-10):** legacy
`identity.getAttribute("mail")` is a one-element set, `[zzemuc2@example.com]`
with `size()` 1 and no `length`, and an absent name is an empty set, as above.
See "OIDC claims on both engines". `getAttributes()` was not called. The
original caveat follows.

Not measured through an OIDC flow: `oidc-claims.d.ts` was changed on the
grounds that it binds the same `com.sun.identity.idm.AMIdentity` on the same
engine (`evaluatorVersion 1.0`, Rhino 1.7.14), which is the class and the
engine but not the context. Its `getAttributes(Set)` overload is typed from
Java's parameter plus the measured `setScope` precedent (a JS array throws
there), not from a call — the leaf declares no constructible
`java.util.HashSet`, so there is no measured way to reach it from an OIDC claims
script at all.

One gap worth naming: numeric indexing of a `JavaSet` compiles clean. These
fixtures are `.cjs` under `checkJs`, where tsc does not raise the implicit-any
element-access error, so `identity.getAttribute("mail")[0]` and `scopes[0]`
type-check and throw. `reject.cjs` records this rather than pretending to gate
it.

### Social IdP profile transformation on both engines: the emulator's probes (verified 2026-11-10)

`SOCIAL_IDP_PROFILE_TRANSFORMATION` (legacy, `1.0`) and
`SOCIAL_IDP_PROFILE_TRANSFORMATION_NEXT_GEN` (`2.0`), measured for the
rhino-local social IdP context.

**Method.** A headless social login inside the sandbox tenant:

- **Provider.** A throwaway OAuth2 client in `bravo`, with a `bravo` login
  journey and one throwaway `bravo_user`.
- **Consumer.** A throwaway social identity provider (`oauth2Config`) in
  `alpha`, pointing at that client. Its `transform` script was set in turn to
  a legacy and a next-gen probe.
- **Journey.** An `alpha` journey of `SelectIdPNode` →
  `SocialProviderHandlerNodeV2` → a scripted decision node that recorded what
  the handler left in the node state. The legacy runs also set the handler's
  own `script` to a probe of `normalizedProfile`.

The login was driven over REST. `SelectIdPNode` auto-selects a single
provider, so the first response is the `RedirectCallback`. The `bravo` login
and the authorize request give a `code`. The journey resumes by POSTing the
previous step's JSON to `authenticate?…&code&state&iss&client_id`. Posting
`{}` instead fails with `/state: Expecting a value`.

The probe returns its record inside the profile (`aicprobe`). The probes,
eight one-line result scripts per engine, and their sanitised captures are
committed as `packages/rhino-local/test/fixtures/social-idp/`.
`test/bindings/social-idp.e2e.test.ts` runs the same scripts in the emulator
and requires the same record. Every object was deleted afterwards and its
deletion confirmed by re-read. The login created no `alpha_user`.

The context descriptor (`GET /am/json/realms/root/realms/alpha/contexts/SOCIAL_IDP_PROFILE_TRANSFORMATION_NEXT_GEN`)
is committed as `docs/api/bindings/social-idp-profile-transformation-next.json`.
Its three `allowLists` entries are the same as `SOCIAL_PROVIDER_HANDLER_NODE`'s.

#### What AM does with the result

The result is the script's **completion value**. It is the same on both
engines except where noted.

| Completion value                                                               | Outcome                            |
| ------------------------------------------------------------------------------ | ---------------------------------- |
| a plain object (`{}` included)                                                 | accepted; the handler receives it  |
| legacy: `new org.forgerock.json.JsonValue(m)`, `m` a `java.util.LinkedHashMap` | accepted                           |
| `undefined`, `null`, a string, a number, a boolean, an array                   | journey fails, 401 `Login failure` |
| an uncaught `throw`                                                            | journey fails, 401                 |

- **Numbers become doubles**: `4` reaches the handler as `4.0`, and
  `[1, "b"]` as `[1.0, "b"]`.
- **An `undefined` property**, at any depth, arrives as `null`. A `null` stays
  `null`.
- **Java values are accepted** (next-gen, 2027-01-01): `rawProfile` itself, and
  a list or map read from it inside a returned object. A result with no `id`,
  or a numeric, empty or `null` one, is accepted too.
- **Node-state writes persist** to later nodes: `nodeState.putShared`,
  `nodeState.putTransient`, and on legacy `sharedState.put`.
- **Legacy `org.forgerock.json.JsonValue.json(...)`** fails with
  `Access to Java class "java.lang.Class" is prohibited`.

#### Bindings

| Binding                                                                                                                        | Legacy                                                                                                                                                                                                                                                                                                                                                                                                                                            | Next-gen                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rawProfile`                                                                                                                   | a JsonValue (`[object JavaObject]`). `.sub` is `undefined`; `get("sub")` is a JsonValue printing `"…"` (quoted), whose `getObject()` is a Java string; `get(missing)` prints `null`; `isDefined()` a boolean; `getObject()` a `[object JavaMap]` printing `{k=v, …}`; `keys()` a `[object JavaObject]` printing `[k, …]`; `size()` a number. `for...in` lists the JsonValue's Java members. `JSON.stringify` gives its rendering as a JSON string | a Java map (`[object JavaMap]`). `.sub` and `get("sub")` are JS strings; `.missing` is `undefined`; `get(missing)` is `null`; `keys()` a `[object JavaList]`; `size()` a number; `for...in` lists the keys; `getObject` and `isDefined` are not functions. `JSON.stringify` gives the object, keys in hash order |
| `selectedIdp`                                                                                                                  | JS string, `=== "<provider>"` true                                                                                                                                                                                                                                                                                                                                                                                                                | same                                                                                                                                                                                                                                                                                                             |
| `nodeState`                                                                                                                    | `get("selectedIdp")` a JsonValue printing `"…"`; `putShared` works; `keys()` listed `expectProfileInformation,selectedIdp` and not a key the script had just put                                                                                                                                                                                                                                                                                  | `get` a JS string; `putShared` works; `keys()` throws `Access to Java class "java.util.HashSet" is prohibited`                                                                                                                                                                                                   |
| `sharedState`, `transientState`, `callbacks`                                                                                   | bound (`object`)                                                                                                                                                                                                                                                                                                                                                                                                                                  | `undefined`                                                                                                                                                                                                                                                                                                      |
| `httpClient`, `openidm`, `secrets`, `utils`, `require`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`, `cookieName` | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                       | bound                                                                                                                                                                                                                                                                                                            |
| `existingSession`                                                                                                              | `ReferenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                  | `ReferenceError`, although the descriptor lists it                                                                                                                                                                                                                                                               |
| `requestHeaders`, `requestParameters`                                                                                          | bound (21 and 5 keys on this flow)                                                                                                                                                                                                                                                                                                                                                                                                                | same                                                                                                                                                                                                                                                                                                             |
| `realm`, `scriptName`, `systemEnv`, `logger`                                                                                   | bound; `realm` is `/alpha`                                                                                                                                                                                                                                                                                                                                                                                                                        | same                                                                                                                                                                                                                                                                                                             |
| `logger.getName()`                                                                                                             | a Java string, `scripts.SOCIAL_IDP_PROFILE_TRANSFORMATION.<script id>.(<script name>)`                                                                                                                                                                                                                                                                                                                                                            | a JS string, `scripts.SOCIAL_IDP_PROFILE_TRANSFORMATION_NEXT_GEN.<script id>.(<script name>)`                                                                                                                                                                                                                    |
| `normalizedProfile`, `action`, `outcome`, `identity`, `session`, `callbacksBuilder`, `idRepository`                            | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                       | `undefined`                                                                                                                                                                                                                                                                                                      |

**The handler node's own script (legacy).** It runs under the same legacy
context id and binds `normalizedProfile`, a JsonValue holding the
transformation's result. `normalizedProfile.givenName` is `undefined`, and
`normalizedProfile.get("givenName")` is a JsonValue. `nodeState`,
`sharedState` and `transientState` are bound. Returning
`new JsonValue(LinkedHashMap)` sets the managed object's attributes: the
captured `givenName` reached the handler's `objectAttributes`. The emulator
does not run this legacy invocation; the next-gen one is the next section.

#### Values in `rawProfile` that are not strings (next-gen, verified 2027-01-01)

`rawProfile` is the userinfo body, or the ID token's claims when the provider's
`userInfoEndpoint` is empty. A throwaway claims script on the provider's client
gave it every JSON type.

| Profile value   | What the script reads                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| array           | a Java list, `[object JavaList]`; `String` gives `[1.0, 2.5, -3.0]`; `Array.isArray` is `false`. `length`, `size()`, `get(i)`, `[i]`, `indexOf`, `contains`, `forEach`, `add` and assignment to an index work; an index past the end is `undefined`. `includes`, `map`, `filter`, `join` and `push` are `Cannot find function`. `[].concat(list)`, `Array.prototype.slice.call(list)` and `Array.from(list)` give a JS array; `for…in` lists the indexes |
| object          | a Java map, `[object JavaMap]`; `String` gives `{ "a": 1.0, "b": { "c": [ "d" ] }, "n": null }`, and `{  }` when empty. Dot access, `in`, `Object.keys`, `keys()`, `size()` and `containsKey` work; a missing name is `undefined`; there is no `hasOwnProperty`                                                                                                                                                                                          |
| boolean, number | a JS boolean or number: `7` prints `7`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `null`          | `null`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

- **`JSON.stringify`** of the profile, or of a value in it, keeps every type,
  integers included. The keys come in a Java hash set's order.
- **The profile is writable.** `rawProfile.x = …`, `put` (returns `null` for a
  new key) and `remove` (returns the old value) work. `delete rawProfile.x` has
  no effect.
- **`keySet()` and `entrySet()`** throw `Access to Java class
"java.util.LinkedHashMap$LinkedKeySet" is prohibited.` and the same for
  `"java.util.HashSet"`. `values()` is a Java list.

### Social provider handler node (next-gen, verified 2027-01-01)

`SOCIAL_PROVIDER_HANDLER_NODE`, evaluator `2.0`: the script on
`SocialProviderHandlerNodeV2` itself, which runs after the provider's
`transform`. AM refuses a `SOCIAL_IDP_PROFILE_TRANSFORMATION_NEXT_GEN` script
there when the node is saved, with HTTP 400 `Data validation failed for the
attribute, Transformation Script`.

**Method.** The social login of the previous section, with throwaway OAuth 2.0
and OIDC providers, a scripted decision node before the handler that put shared
and transient markers, and one on each outcome that read the state. Every object
was deleted and its deletion confirmed. The journey's side of it is in
`docs/api/09-journeys.md`, "Social login nodes".

#### Bindings

- **Objects:** `normalizedProfile`, `nodeState`, `logger`, `httpClient`,
  `requestParameters`, `requestHeaders`, `cacheManager`, `secrets`, `systemEnv`,
  `openidm`, `utils`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`.
- **Strings:** `selectedIdp`, `realm` (`/alpha`), `scriptName`, `cookieName`.
  `require` is a function.
- **Undefined:** `rawProfile`, `sharedState`, `transientState`,
  `requestCookies`, `existingSession`, `callbacks`, `callbacksBuilder`,
  `action`, `outcome`, `identity`, `session`, `idRepository`.
- **`requestParameters`** has the query of the request that brought the user
  back, without `code` and `state`: `authIndexType`, `authIndexValue`, the
  provider's `client_id` and `iss`, AM's own `realm`, and a parameter the probe
  added. Read in the transform.
- **`logger.getName()`** is
  `scripts.SOCIAL_PROVIDER_HANDLER_NODE.<script id>.(<script name>)`.
- **`new java.util.HashMap()`** is a `TypeError`: `[JavaPackage
java.util.HashMap] is not a function, it is object.`

`normalizedProfile` is what the transform returned, and its type follows from
that:

- **A next-gen transform that returned a script object** gives a plain object
  (`[object Object]`, real arrays, no `get`).
- **A next-gen transform that returned `rawProfile`, or a legacy transform**,
  gives a Java map (`[object JavaMap]`): `get(missing)` is `null`, `.missing` is
  `undefined`, and there is no `hasOwnProperty`, `isDefined` or `asMap`.

#### What either hook's `nodeState` sees

Both next-gen hooks see two keys, `selectedIdp` and `expectProfileInformation`
(`true`), whether the provider is OAuth 2.0 or OIDC. Everything else is
`isDefined` false and `get`/`getObject` `null`: `claims_set`, `socialOAuthData`,
`id_token`, `idToken`, `access_token`, `realm`, `provider`, `code_verifier`, and
the shared and transient markers the node before had put. A key a hook puts is
not readable later in that hook, nor in the handler script when the transform
put it, but the next node has it.

A legacy transform's `nodeState` sees the same two keys. Its `sharedState` is a
Java map that also holds `id_token`, `access_token`, `realm`, `provider`,
`state`, `code_verifier`, the earlier nodes' shared keys, and `claims_set` and
`nonce` for an OIDC provider. `socialOAuthData` and `idToken` are not there, and
`transientState` is empty.

#### What AM does with the handler script's result

The completion value becomes the node's `objectAttributes`.

| Completion value, or what the script did                      | Outcome                                                |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| a plain object, `{}` included, or `normalizedProfile`         | accepted                                               |
| `undefined`, `null`, a string, a number, a boolean, an array  | 401 `Login failure`                                    |
| an uncaught `throw`                                           | 401                                                    |
| `userName` a list or a number                                 | 401                                                    |
| `aliasList` a string, or a Java list from `normalizedProfile` | 401                                                    |
| `nodeState.putShared`/`putTransient("objectAttributes", …)`   | 401                                                    |
| `nodeState.mergeShared({ zz: 1, objectAttributes: … })`       | accepted; `zz` is kept, `objectAttributes` overwritten |

- **Values** are kept as the transform's are: numbers become doubles and
  `undefined` `null`, at any depth; Java lists and maps are accepted. A function
  or a `Date` is stored as the script engine's own object.
- **A name is stored as a path.** `"c/d": 2` becomes `"c": { "d": 2.0 }`. A dot
  is an ordinary character: `"a.b"` stays one key.
- **`userName`** is moved to the state's `username`. `""` is moved too; `null`
  leaves the `username` an earlier node set.
- **`aliasList`** gets the login's own entry, `<provider>-<subject>`, added to a
  script array or created. The subject is the raw profile's
  `authenticationIdKey` value, whatever the transform returned as `id`; a
  numeric one prints as a double (`<provider>-7.0`).

### Config provider node on both engines: the emulator's probes (verified 2026-11-10)

`CONFIG_PROVIDER_NODE` (legacy, `1.0`) and `CONFIG_PROVIDER_NODE_NEXT_GEN`
(`2.0`), measured for the rhino-local config provider context. Both exist: the
`ConfigProviderNode` schema's `script` choice lists scripts of both contexts,
and a journey runs either. The node's own settings are `nodeType`, `script`
and `scriptInputs` (default `["*"]`).

**Method.** A throwaway `alpha` journey: a next-gen scripted decision node
that seeds the node state (`putShared` of a string, the number `42`, a nested
object and a boolean, `putTransient` of a string), then a `ConfigProviderNode`
with `nodeType` `MessageNode` and the probe as its script, then a scripted
decision node that reads the node state back. The journey was driven over
REST with one request header and one query parameter of the probe's own. The
probe carries its record out as the MessageNode's message. Thirty-one one-line
`config` scripts per engine pin what AM does with each kind of value: the
message and buttons the MessageNode showed, or the HTTP status. The probes
and their sanitised captures are committed as
`packages/rhino-local/test/fixtures/config-provider/`;
`test/bindings/config-provider.e2e.test.ts` runs the same scripts in the
emulator. Every object was deleted afterwards and its deletion confirmed by
re-read. No user was created.

The context descriptor (`GET /am/json/realms/root/realms/alpha/contexts/CONFIG_PROVIDER_NODE_NEXT_GEN`)
is committed as `docs/api/bindings/config-provider-node-next.json`. Its
bindings are `SCRIPTED_DECISION_NODE`'s less `cacheManager`, with the same
wrapper classes; its `allowLists` are `PromiseImpl`, `Promises$*` and
`java.lang.Object`. The legacy id returns 0 bindings.

#### What AM does with `config`

AM reads the script's **`config` global after the script ends**. It is the
same on both engines except where noted.

| `config`                                                                                 | Outcome                                                                                  |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| a plain object (`{}` included; `var config = …`, or assigned inside a function)          | accepted; the wrapped node is configured from it. `{}` gives the MessageNode's defaults  |
| changed after assignment (`config.message.en = …`)                                       | accepted; the final value is used                                                        |
| legacy: a `java.util.HashMap`                                                            | accepted                                                                                 |
| never assigned, `undefined`, `null`, a string, a number, a boolean, an array, a function | journey fails, HTTP 500 with an empty body; AM logs `Script must set 'config' to a Map.` |
| not assigned, but the script evaluates to a plain object                                 | journey fails, HTTP 500                                                                  |
| an uncaught `throw`                                                                      | journey fails, HTTP 500                                                                  |

- **Values inside the map.** Unknown keys are accepted. Numbers become
  doubles: the MessageNode shows `42` as `42.0`. A nested object is shown as
  `[object Object]`, a boolean as `true`. A `null` or `undefined` property
  (measured at depths one and two) arrives as `null`. An array of a number
  and a string is accepted.
- **Next-gen `new java.util.HashMap()`** is `TypeError: [JavaPackage
java.util.HashMap] is not a function`.
- **The script runs on every request through the node.** Submitting the
  MessageNode's callbacks runs it again. In that run the previous request's
  transient values are gone (`null`), next-gen `callbacks.isEmpty()` is
  `false`, and a next-gen node-state object comes back as `[object JavaMap]`
  printing doubles.

#### Bindings

| Binding                                                                                                                                                                                                    | Legacy                                                                                                                                                                                                                                                                                   | Next-gen                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `config` before assignment                                                                                                                                                                                 | `ReferenceError`                                                                                                                                                                                                                                                                         | `ReferenceError`                                                                                                                        |
| `nodeState.get`                                                                                                                                                                                            | a JsonValue (`[object JavaObject]`): String gives `"hello"` (quoted, `=== "hello"` false), `42.0`, `{ "a": 1.0, "b": [ 1.0, 2.0 ], "c": { "d": "e" } }`, `true`; `.a` is `undefined`; `JSON.stringify` gives the rendering as a JSON string; transient values visible; absent key `null` | plain JS values: `=== "hello"` true, the number `42`, a plain object (`.a` is `1`), `true`; transient values visible; absent key `null` |
| `nodeState.keys()`                                                                                                                                                                                         | a Java set, **live**: lists a key `putShared` added earlier in the script, transient keys, and AM's own (`authLevel`, `maxAuthenticationSessionDuration`, `realm`, `username`)                                                                                                           | throws `Access to Java class "java.util.HashSet" is prohibited`                                                                         |
| `nodeState.isDefined`, `putShared`, `putTransient`                                                                                                                                                         | work; writes reach the next node                                                                                                                                                                                                                                                         | same                                                                                                                                    |
| `sharedState`, `transientState`, `outcome`                                                                                                                                                                 | `undefined`                                                                                                                                                                                                                                                                              | `undefined`                                                                                                                             |
| `callbacks`                                                                                                                                                                                                | `undefined`                                                                                                                                                                                                                                                                              | bound; `isEmpty()` is `true` on the first request                                                                                       |
| `callbacksBuilder`                                                                                                                                                                                         | `undefined`                                                                                                                                                                                                                                                                              | bound; `textOutputCallback(0, "…")` throws nothing and adds nothing to what the MessageNode shows                                       |
| `action`                                                                                                                                                                                                   | `undefined`                                                                                                                                                                                                                                                                              | bound; `goTo("false")` throws nothing                                                                                                   |
| `idRepository`                                                                                                                                                                                             | bound; `for...in` lists `addAttribute`, `getAttribute`, `setAttribute`, `getIdentity`, `createUser`, …                                                                                                                                                                                   | bound; `for...in` lists `createUser`, `getIdentity`, `identity`, …                                                                      |
| `requestHeaders`, `requestParameters`                                                                                                                                                                      | bound; `get(name)` a `[object JavaList]` printing `[v1]`; `get(absent)` `null`                                                                                                                                                                                                           | same                                                                                                                                    |
| `requestCookies`, `openidm`, `utils`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`, `cookieName`, `journey`, `oauthApplication`, `samlApplication`, `locales`, `resumedFromSuspend`, `require` | `undefined`                                                                                                                                                                                                                                                                              | bound (`requestCookies` empty, `resumedFromSuspend` `false`)                                                                            |
| `existingSession`                                                                                                                                                                                          | `ReferenceError`                                                                                                                                                                                                                                                                         | `ReferenceError` on this flow (no session cookie), although the descriptor lists it                                                     |
| `identity`, `session`, `auditEntryDetail`, `properties`, `cacheManager`                                                                                                                                    | `undefined`                                                                                                                                                                                                                                                                              | `undefined`                                                                                                                             |
| `realm`, `scriptName`, `httpClient`, `secrets`, `systemEnv`, `logger`                                                                                                                                      | bound; `realm` is `/alpha`                                                                                                                                                                                                                                                               | same                                                                                                                                    |
| `logger.getName()`                                                                                                                                                                                         | a Java string, `scripts.CONFIG_PROVIDER_NODE.<script id>.(<script name>)`                                                                                                                                                                                                                | a JS string, `scripts.CONFIG_PROVIDER_NODE_NEXT_GEN.<script id>.(<script name>)`                                                        |
| `context`                                                                                                                                                                                                  | `Access to Java class "javax.script.SimpleScriptContext" is prohibited`                                                                                                                                                                                                                  | same                                                                                                                                    |

### OAuth2 validate scope on both engines: the emulator's probes (verified 2026-11-10)

`OAUTH2_VALIDATE_SCOPE` (legacy, `1.0`) and `OAUTH2_VALIDATE_SCOPE_NEXT_GEN`
(`2.0`), measured for the rhino-local validate scope context. Both exist: a
client's `overrideOAuth2ClientConfig.validateScopeScript` (with
`validateScopePluginType: "SCRIPTED"`) accepts a script of either context, and
AM runs either.

**Method.** A throwaway `alpha` client with `statelessTokensEnabled`, scopes
`zzemuc5-a`, `zzemuc5-b` and `zzemuc5-c`, default scope `zzemuc5-c`, and the
probe as its validate scope script. Each probe was one `client_credentials`
token request asking for `zzemuc5-a zzemuc5-b` unless noted. The surface probe
carries its record out as the `throwInvalidScope` message on next-gen and as
an `InvalidScopeException` message on legacy, so it arrives as the 400's
`error_description`. Twenty-nine one-line result scripts (thirty-four requests on
next-gen and thirty-one on legacy, counting the scope variants) pin what AM does with each kind of result:
the issued token's `scope`, or the error AM answers. The probes and their
sanitised captures are committed as
`packages/rhino-local/test/fixtures/oauth2-validate-scope/`;
`test/bindings/oauth2-validate-scope.e2e.test.ts` runs the same scripts in the
emulator. Both scripts and the client were deleted afterwards and their
deletion confirmed by re-read. No user was created.

#### What AM does with the result

AM runs the body, then calls the global `validateAccessTokenScope` with **no
arguments** (a parameter is `undefined`; `var validateAccessTokenScope =
function …` works as well as a declaration; declaring
`validateRefreshTokenScope` and `validateAuthorizationScope` beside it changes
nothing on this grant). Same on both engines except where noted.

| `validateAccessTokenScope()` returns or does                                              | Token request                                                                                                       |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| a JS array of scope strings                                                               | `200`; `scope` is **exactly** that list, duplicates removed                                                         |
| a list wider than the request (`zzemuc5-c` added)                                         | `200`, **widened**: `zzemuc5-a zzemuc5-b zzemuc5-c`; with only `zzemuc5-a` requested, `zzemuc5-a zzemuc5-c`         |
| a scope the client does not hold (`zzemuc5-nope`)                                         | `200`, granted: `zzemuc5-a zzemuc5-nope`                                                                            |
| `requestedScopes` itself                                                                  | `200`, the request                                                                                                  |
| `requestedScopes` after `requestedScopes.add("zzemuc5-c")`                                | `200`, `zzemuc5-a zzemuc5-b zzemuc5-c`                                                                              |
| `[]`, `null`, `undefined`                                                                 | `403 authorization_declined`, "The user has declined authorization"                                                 |
| the request unchanged when no `scope` parameter was sent                                  | `403`: `requestedScopes` is empty; the client's default scope is not in it                                          |
| a string (one scope, or two joined by a space), a plain object                            | `500 server_error`, "Error while running validate scope script"                                                     |
| a list holding a number                                                                   | `500`, `class java.lang.Double cannot be cast to class java.lang.String …`                                          |
| no `validateAccessTokenScope` (a top-level body only, or one evaluating to a list)        | `500`, "Error while running validate scope script"                                                                  |
| `throw new Error(…)`, at the top level or in the function                                 | `500`, `class org.mozilla.javascript.NativeError cannot be cast to class org.mozilla.javascript.NativeJavaObject …` |
| `throw "…"`                                                                               | `500`, `class java.lang.String cannot be cast to class org.mozilla.javascript.NativeJavaObject …`                   |
| next-gen: `scopeValidatorHelper.throwInvalidScope("zz denied")`                           | `400 invalid_scope`, `error_description` "zz denied"                                                                |
| next-gen: `throwInvalidScope(7)` / `throwInvalidScope(null)`                              | `400`, "7" / "The requested scope is invalid, unknown, or malformed."                                               |
| next-gen: `throwInvalidScope()`                                                           | `500`, "Error while running validate scope script"                                                                  |
| next-gen: `throwInvalidScope` inside `try`, the `catch` returning a list                  | `200`, the `catch`'s list                                                                                           |
| legacy: `throw new org.forgerock.oauth2.core.exceptions.InvalidScopeException("zz java")` | `400 invalid_scope`, "zz java"                                                                                      |
| next-gen: the same `InvalidScopeException`                                                | `500` (the class is not reachable)                                                                                  |
| legacy: `scopeValidatorHelper.throwInvalidScope(…)`                                       | `500`: `scopeValidatorHelper` is not bound                                                                          |

#### Bindings

| Binding                                                                                                                                                                                                                         | Legacy                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Next-gen                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requestedScopes`                                                                                                                                                                                                               | `java.util.HashSet` (`[object JavaObject]`); `size()`, `contains()`, `isEmpty()`, `String(v)` `[zzemuc5-a, zzemuc5-b]`; `toArray()` not a JS array, items Java strings (`typeof` `object`); `forEach` hands JS strings; `JSON.stringify` a JSON array; `[0]` is `Java class "java.util.HashSet" has no public instance field or method named "0"`; `add()` returns `true` and grows it; `iterator()` answers a Java iterator whose members were not read | `[object JavaList]` of JS strings; `length`, `size()`, `[i]`, `contains()`, `indexOf()`, `isEmpty()`, `forEach`, `toArray()` (not a JS array), `JSON.stringify`, `[].concat(v)`, `Array.prototype.slice.call(v)`; `add()` returns `true` and grows it (`String(v)` shows the addition); `iterator()` is `Access to Java class "java.util.ArrayList$Itr" is prohibited`; `join` is `Cannot find function join` |
| `allowedScopes`                                                                                                                                                                                                                 | `java.util.TreeSet`, otherwise as `requestedScopes`; `iterator()` is `Access to Java class "java.util.TreeMap$KeyIterator" is prohibited`                                                                                                                                                                                                                                                                                                                | as `requestedScopes`: the client's scopes                                                                                                                                                                                                                                                                                                                                                                     |
| `availableScopes`                                                                                                                                                                                                               | `ReferenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                         | as `requestedScopes`, `add()` not called: the client's scopes                                                                                                                                                                                                                                                                                                                                                 |
| `defaultScopes`                                                                                                                                                                                                                 | `java.util.TreeSet`: the client's default scopes                                                                                                                                                                                                                                                                                                                                                                                                         | as `availableScopes`                                                                                                                                                                                                                                                                                                                                                                                          |
| `scopeValidatorHelper`                                                                                                                                                                                                          | `ReferenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                         | `[object JavaObject]`, `String` `…ScopeValidatorScriptHelper@<hash>`; `toString()` is `Cannot find function toString`; `inheritAccessTokenScopesOnRefresh()` returns `undefined`                                                                                                                                                                                                                              |
| `identity`                                                                                                                                                                                                                      | `ReferenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                         | `…ScriptedIdentityScriptWrapper@<hash>`; on `client_credentials` `exists()` is `false`, `getName()` throws `Cannot invoke "com.sun.identity.idm.AMIdentity.getName()" because "this.amIdentity" is null`                                                                                                                                                                                                      |
| `requestProperties`                                                                                                                                                                                                             | `ReferenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                         | `[object JavaMap]` of four keys, `realm`, `requestHeaders` (nineteen, case-insensitive `get`, values `[object JavaList]`), `requestParams` (`client_id`, `grant_type`, `scope`; `get("absent")` `null`, a missing key `undefined`) and `requestUri` (a string: the token endpoint)                                                                                                                            |
| `clientProperties`                                                                                                                                                                                                              | `ReferenceError`                                                                                                                                                                                                                                                                                                                                                                                                                                         | `[object JavaMap]` of six keys: `clientId`, `customProperties` (an empty `[object JavaMap]`), `redirectUris` (an empty `[object JavaList]`); reading `allowedGrantTypes`, `allowedScopes` or `allowedResponseTypes` is `Access to Java class "java.util.HashSet"` / `"java.util.TreeSet"` / `"java.util.LinkedHashSet" is prohibited`                                                                         |
| `logger.getName()`                                                                                                                                                                                                              | a Java string, `scripts.OAUTH2_VALIDATE_SCOPE.<script id>.(<script name>)`                                                                                                                                                                                                                                                                                                                                                                               | a JS string, `scripts.OAUTH2_VALIDATE_SCOPE_NEXT_GEN.<script id>.(<script name>)`                                                                                                                                                                                                                                                                                                                             |
| `realm`, `scriptName`, `systemEnv`                                                                                                                                                                                              | bound; `realm` is `/alpha`                                                                                                                                                                                                                                                                                                                                                                                                                               | same                                                                                                                                                                                                                                                                                                                                                                                                          |
| `cookieName`, `httpClient`, `secrets`, `openidm`, `utils`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`, `require`                                                                                                  | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                              | bound                                                                                                                                                                                                                                                                                                                                                                                                         |
| `requestHeaders`, `requestParameters`, `nodeState`, `sharedState`, `transientState`, `callbacks`, `action`, `outcome`, `idRepository`, `existingSession`, `session`, `accessToken`, `token`, `claims`, `scopes`, `cacheManager` | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                              | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                   |
| `this` in the function                                                                                                                                                                                                          | `object`                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `object`                                                                                                                                                                                                                                                                                                                                                                                                      |

Two rows here overturn earlier text. The 2026-07-29 note in this file that a
returned extra scope "did **not** widen the grant" does not hold on this
client: the widening rows above were measured on both engines with the scope
in and out of the client's list. And
[13-script-contexts.md](13-script-contexts.md) lists legacy
`OAUTH2_VALIDATE_SCOPE` among the contexts with 0 bindings; that is the
context descriptor, and the legacy runtime binds the seven globals above
(`docs/api/99-quirks-and-open-questions.md`, 2026-11-10).

### OAuth2 may act on both engines: the emulator's probes (verified 2026-11-10)

`OAUTH2_MAY_ACT` (legacy, `1.0`) and `OAUTH2_MAY_ACT_NEXT_GEN` (`2.0`),
measured for the rhino-local may-act context. Both exist: a client's
`overrideOAuth2ClientConfig.accessTokenMayActScript` accepts a script of
either context, and AM runs either. There is no plugin-type companion; the
script id is enough (`docs/api/05-oauth2-oidc.md`).

**Method.** A throwaway `alpha` client with `statelessTokensEnabled`, scopes
`zzemuc6-a` and `zzemuc6-b`, default scope `zzemuc6-a`, and the probe as its
may-act script. Each probe was one `client_credentials` token request. The
surface probe carries its record out inside the issued `may_act` claim. 38
result cases (29 on next-gen, 19 on legacy; some are one engine only) pin
what AM stamps: the issued token's `may_act` and `act`, its `scope`, or the
error AM answers. `<absent>` in the captures is a missing claim, which is
not JSON null. The probes and their sanitised captures are
`packages/rhino-local/test/fixtures/oauth2-may-act/`;
`test/bindings/oauth2-may-act.e2e.test.ts` runs the same scripts in the
emulator. Both scripts and the client were deleted afterwards and their
deletion confirmed by re-read. No user was created.

#### What AM does with the script

AM runs the body. The top-level value is ignored. If the script returns, AM
stamps `may_act` and `act` from the token and issues the access token. A
throw is HTTP 500 and discards a claim set earlier in the same script. The
generic refusal is `Error running may_act script`.

| The script                                                        | Next-gen                                                                                                                                                                 | Legacy                                                                                 |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| does not call `setMayAct`                                         | `200`; both claims `<absent>`; `scope` is the request (`zzemuc6-a`)                                                                                                      | same                                                                                   |
| `setMayAct({ client_id })`                                        | `200`; `may_act` is that object, held by reference (a later write to the same object is in the claim)                                                                    | `500`, the generic refusal: a plain object is not a `java.util.Map`                    |
| `setMayAct(null)`                                                 | `200`; `may_act` is JSON null                                                                                                                                            | `200`; `may_act` is `<absent>` (cleared, not JSON null)                                |
| `setMayAct(new JsonValue(null))`                                  | not this call                                                                                                                                                            | `200`; `may_act` is JSON null                                                          |
| `setMayAct(new JsonValue("…"))`                                   | not this call                                                                                                                                                            | `200`; `may_act` is that string                                                        |
| `setMayAct(new JsonValue(linkedHashMap))`                         | not this call                                                                                                                                                            | `200`; `may_act` is the map, held by reference                                         |
| `setMayAct({})`                                                   | `200`; `may_act` is `{}`                                                                                                                                                 | `500`, as for any plain object                                                         |
| `setMayAct("…")`, `setMayAct(7)`, `setMayAct([…])`, `setMayAct()` | `500`, the generic refusal                                                                                                                                               | a string is the same `500`; the other three were not separate legacy cases             |
| `setMayAct` of a `java.util.HashMap`                              | `500`: constructing `java.util.HashMap` is the class shutter                                                                                                             | `500`: `Can't find method setMayAct(java.util.HashMap)`, uncaught                      |
| a `Date` as a direct property of the object                       | the script returns; the request is then `500`, `Failed to write json: … JsonMappingException: No Context associated with current Thread` through `may_act` → that `Date` | not measured                                                                           |
| `NaN` as a property                                               | `200`; that property is the string `"NaN"`                                                                                                                               | not measured                                                                           |
| `undefined` as a property                                         | `200`; that property is JSON null                                                                                                                                        | not measured                                                                           |
| `throw`, including after `setMayAct` succeeded                    | `500`, the generic refusal; the earlier set is discarded                                                                                                                 | a top-level `throw` is the same                                                        |
| two `setMayAct` calls                                             | `200`, the last object                                                                                                                                                   | `200`, the last JsonValue                                                              |
| `setAct({ sub })`                                                 | `200`; `act` is that object; `may_act` stays `<absent>`                                                                                                                  | a plain object throws, so it does not stamp `act`; `setAct(new JsonValue(…))` does     |
| `token.setScope(new java.util.HashSet(…))`                        | `setScope` is not a function                                                                                                                                             | `200`; the issued `scope` is that set. The `scopes` binding keeps the request's scopes |

A `Date`, a function or a `RegExp` passed _as_ the `setMayAct` argument (not
as a property) faults in the emulator: those shapes were not what the
captures called. `Infinity` inside an object was not measured and faults.

#### Bindings

| Binding                                                                                                          | Legacy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Next-gen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `token`                                                                                                          | `org.forgerock.oauth2.token.stateless.StatelessAccessToken`. `String(token)` is 1300 characters, prefix `eyJ`, two dots; `toString` is a function. `getMayAct()` / `getAct()` of an absent claim is a null JsonValue (`String` `null`, `size()` `0`), not JS `null`. `getField` of `client_id`, `sub`, `grant_type`, `expires_in`, `realm` answers; `getField("scope")` is a JsonValue of the live scope. `getField(null)` is `JavaException` `java.lang.NullPointerException`. `for...in` throws the class shutter for `org.forgerock.oauth2.core.ResourceOwner`. `setField` is a function whose call was not measured (it faults here). `removeField` is `undefined`. Other methods (`getClientId`, `addExtraData`, …) are functions whose calls fault | `org.forgerock.openam.oauth2.token.ExchangeableTokenScriptWrapper`. Five methods only: `getField`, `getAct`, `getMayAct`, `setAct`, `setMayAct`. `setField` and `toString` are absent (`Cannot find function`). `String(token)` is `class@<8 hex>`. `getMayAct()` of an absent claim and of JSON null are both JS `null`. `getField("scope")` is `Access to Java class "java.util.TreeSet" is prohibited`. `getField("client_id")` and `getField("sub")` are the client id; `grant_type` is `client_credentials`; `expires_in` is `3600`; `realm` is `/alpha`. `getField(null)` is `InternalError` whose message is `null`. `getField(7)`, `getField({})` and an absent key are JS `null`. `for...in` lists Java bean members; the emulator does not reproduce that list |
| `scopes`                                                                                                         | `java.util.HashSet`. `String` `[zzemuc6-a]` (no spaces). `[0]` is `Java class "java.util.HashSet" has no public instance field or method named "0"`. No `length`. `forEach` hands JS strings. `contains` wants a string. `toArray()` items are Java strings (`typeof` `object`). `iterator()` is a Java object, `String` `java.util.HashMap$KeyIterator@<hash>`. `JSON.stringify` is a JSON array. `setScope` replaces the token's scope, not this set                                                                                                                                                                                                                                                                                                   | `[object JavaList]` of JS strings. `length`, `size()`, `[i]`, `contains(string)`, `forEach` of JS strings, `toArray()` (not a JS array), `JSON.stringify`, `String` `[zzemuc6-a]`. `iterator()` is `Access to Java class "java.util.ArrayList$Itr" is prohibited`. `add()` was not measured and faults                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `identity`                                                                                                       | bound. `exists` is not a function (`Cannot call property exists`). `String(identity)` is the universal id `id=<clientId>,ou=agentonly,o=alpha,ou=services,ou=am-config`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `exists()` is `true`; `getName()` is the client id; the same universal id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `requestProperties`                                                                                              | a Java map. `requestUri` and `grant_type[0]` are Java strings, so `===` against the literal is `false`. The default request's parameters are `client_id` and `grant_type`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | a Java map. `requestUri` and `grant_type[0]` are JS strings (`===` the literal). Same default parameters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `clientProperties`                                                                                               | a Java map of five keys: `redirectUris` is not one of them (reading it is `undefined`). `String` of an empty `customProperties` is `{}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | a Java map that includes `redirectUris`. `String` of an empty `customProperties` is `{  }`. Reading `allowedGrantTypes`, `allowedScopes` or `allowedResponseTypes` is the class shutter (`HashSet`, `TreeSet`, `LinkedHashSet`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `logger.getName()`                                                                                               | a Java string, `scripts.OAUTH2_MAY_ACT.<script id>.(<script name>)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | a JS string, `scripts.OAUTH2_MAY_ACT_NEXT_GEN.<script id>.(<script name>)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `realm`, `scriptName`, `systemEnv`                                                                               | bound; `realm` is `/alpha`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session`                                                                                                        | `typeof` `object`. The capture does not show `null` against some other object                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cookieName`                                                                                                     | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `typeof` `string`. The value was not read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `httpClient`, `secrets`, `openidm`, `utils`, `emailService`, `jwtAssertion`, `jwtValidator`, `policy`, `require` | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | bound (the decision-node host set; their may-act behaviour was not re-measured here)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `accessToken`, `nodeState`, `sharedState`, `callbacks`, `requestHeaders`, `requestParameters`, `existingSession` | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `context`                                                                                                        | `Access to Java class "javax.script.SimpleScriptContext" is prohibited`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `org.forgerock.json.JsonValue`                                                                                   | a constructor the overlay installs. `new` is required, with one argument: `null`, a string, or a `java.util.Map`. `size()` of null and of a string is `0`; of a list, its length. `get(string)` on a null value is JS `null`. `isString()` is `true` for a string. `getObject()` of a string is a Java string. `String` of a null value is `null`. `[0]` is the no-public-field error. `size()` of a map or a number was not measured and faults                                                                                                                                                                                                                                                                                                         | not installed. `java.util` is behind the class shutter, so a script cannot construct one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Two rows here overturn earlier text. `docs/api/22-token-exchange.md` and
`docs/api/04-scripts.md` say the same JS body on legacy `OAUTH2_MAY_ACT`
fails. A plain object does, and that is what those notes called. A
`JsonValue` does not: the legacy rows above issued the claim.
`docs/api/13-script-contexts.md` lists legacy `OAUTH2_MAY_ACT` among the
contexts whose descriptor has 0 bindings, which is true of the descriptor.
At runtime it binds the globals in this table, and its `token` is a
`StatelessAccessToken`, not the next-gen five-method wrapper. The next-gen
descriptor's five names are what the runtime binds: `setField` and `toString`
are absent (`docs/api/99-quirks-and-open-questions.md`, 2026-11-10).

### Library `require()` from next-gen access-token modification (verified 2026-07-29)

Question: can an OAuth2 **access token modification** script use AM library
scripts? Answer: **yes, but only the next-gen context**
(`OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN`, `evaluatorVersion 2.0`). The
legacy context (`OAUTH2_ACCESS_TOKEN_MODIFICATION`, `1.0`) has no `require` at
all.

Probe (throwaway resources, all deleted afterwards): a `LIBRARY` script
exporting `stamp()` plus `typeof` readings; a next-gen token-mod script that
`require()`d it by **script name** and wrote the results with
`accessToken.setField(...)`; a throwaway confidential client
(`grantTypes: ["client_credentials"]`) with
`overrideOAuth2ClientConfig.providerOverridesEnabled = true`,
`accessTokenModificationPluginType: "SCRIPTED"`,
`accessTokenModificationScript: <probe id>`, and `statelessTokensEnabled: true`
so the claims are readable straight out of the JWT.

Resulting access-token claims:

| Claim                            | Value                       | Meaning                                                   |
| -------------------------------- | --------------------------- | --------------------------------------------------------- |
| `aicedit_typeof_require`         | `function`                  | `require` exists in the next-gen token-mod script         |
| `aicedit_probe`                  | `ok-from-library`           | library function executed, return value reached the token |
| `aicedit_lib_script_name`        | `aicedit-atm-nextgen-probe` | inside the library, `scriptName` is the **caller's** name |
| `aicedit_lib_typeof_accessToken` | `undefined`                 | the `accessToken` binding is **not** in library scope     |
| `aicedit_lib_typeof_openidm`     | `object`                    | `openidm` **is** in library scope                         |
| `aicedit_lib_typeof_httpClient`  | `object`                    | `httpClient` **is** in library scope                      |

Same client pointed at a legacy (`1.0`) token-mod script:
`aicedit_typeof_require = "undefined"` and
`require("…") → ReferenceError: "require" is not defined.` (caught, token still
issued).

Consequences:

- Context-specific bindings stay **outside** library scope. Measured for
  `accessToken` only; `identity`, `scopes`, `requestProperties` and
  `clientProperties` are inferred by the same rule, not probed. The
  scripted-decision globals (`nodeState`, `callbacksBuilder`, `action`, …) are
  _typed_ as absent from library scope (`library.d.ts`), which is consistent
  with this measurement but is a typing decision, not a probe of its own.
  Pass them in as arguments, or have the library return a value the caller
  applies with `accessToken.setField(...)`.
- `openidm` and `httpClient` are measured available in library scope, so
  shared code that reads managed objects or calls out over HTTP works unchanged
  in a token-mod call path. The other next-gen common bindings (`logger`,
  `secrets`, `utils`, `systemEnv`, `cacheManager`, `idRepository`) are
  **assumed** available, not probed; so are nested `require` from inside a
  library and whether caller and library share builtins (`Array.prototype`).
  **Corrected 2026-11-11**
  ([Library scope when required](#library-scope-when-required-verified-2026-11-11)).
  `logger`, `secrets`, `utils` and `systemEnv` are bound. `cacheManager` and
  `idRepository` are not. A nested `require()` sees the top-level caller's
  `scriptName` and `logger.getName()`, not the inner library's name.
  `nodeState` from a decision node and `accessToken` from token modification
  are both unbound inside the library, which is a probe now, not only a
  typing decision. Caller and library sharing `Array.prototype` is still
  unprobed.
- To use a library from an existing token-mod script you must first migrate that
  script to the `…_NEXT_GEN` context (`evaluatorVersion 2.0`) — the two contexts
  are separate ids, so this is a rewrite of the script's bindings, not a flag
  flip. The sandbox alpha realm's provider-level `Modify Access Token`
  (`a0000004-…`) and the per-client `TestAccessTokenModification` (`f65303d2-…`)
  were both still legacy `1.0` as of this probe.

The context's binding metadata (18 bindings, `JAVASCRIPT: ["2.0"]`, full
`accessToken` method surface) is captured at
`docs/api/bindings/oauth2-atm-next.json`. Note `require` is a language-level
function, not a binding — it appears in **no** context's binding list, including
`SCRIPTED_DECISION_NODE`, so its absence there is not evidence either way.

### Library `require()` across the rest of the next-gen OAuth2 family (2026-07-29)

Follow-up to the token-mod probe above. Each script `require()`d the same
throwaway `LIBRARY` script and logged
`AICEDIT-PROBE <ctx> require=<typeof require> value=<lib.stamp(...)>`; markers
were read back from `GET /monitoring/logs?source=am-core`. Scripts were attached
**one at a time** via `overrideOAuth2ClientConfig` on a throwaway
`client_credentials` client (never realm-wide), and everything was deleted
afterwards.

| Context (`…_NEXT_GEN`)                    | `require`       | How it was observed                                                                                    |
| ----------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------ |
| `OAUTH2_VALIDATE_SCOPE`                   | ✅ `function`   | log marker at top level **and** inside the AM-invoked `validateAccessTokenScope()`; token issued `200` |
| `OAUTH2_EVALUATE_SCOPE`                   | ✅ `function`   | returned map surfaced as `aicedit_es_probe: "es-from-library"` in `/oauth2/tokeninfo`                  |
| `OAUTH2_MAY_ACT`                          | ✅ `function`   | `token.setMayAct({client_id: lib.stamp("ma")})` → `may_act.client_id: "ma-from-library"` in the JWT    |
| `OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER` | **unprobed**    | needs an authenticated resource-owner session — see below                                              |
| `OAUTH2_SCRIPTED_JWT_ISSUER`              | **unreachable** | no configuration hook exists in AIC — see below                                                        |

So `require()` is confirmed on every next-gen context that can currently be
reached: scripted decision, library-to-library, token mod, validate scope,
evaluate scope, may-act.

### Library scope when required (verified 2026-11-11)

Question: when a next-gen script `require()`s a library, which bindings does
the library see, and do they depend on the caller? One `LIBRARY` body was
required from a next-gen decision node and from next-gen token modification,
validate scope, may-act and evaluate scope. Legacy decision and legacy token
modification have no `require()` (`ReferenceError: "require" is not defined.`).
The probe recorded `typeof eval(name)`, so an unbound name is `throw` (a
`typeof` of an unbound name would have been `"undefined"`, which is what the
2026-07-29 token-mod note recorded for `accessToken`). Module scope and the
body of the export saw the same names on every next-gen caller.

Present on every next-gen caller: `require` and `JavaImporter` (functions);
`exports`, `module`, `logger`, `httpClient`, `openidm`, `secrets`, `systemEnv`,
`utils`, `emailService`, `jwtAssertion`, `jwtValidator` and `policy` (objects);
`realm` (`/alpha`), `scriptName` (the **caller's** script name) and `cookieName`
(a string; the capture keeps the length, 15, and that it is not
`iPlanetDirectoryPro`). `logger.getName()` is
`scripts.<caller context id>.<script id>.(<caller script name>)` at module
scope, inside the export, and inside a nested `require()`. `systemEnv.getProperty`
of a key that is not declared is `null`. `utils.base64.encode("zz")` is `eno=`.
`openidm.read` of a missing managed id is `null`. `this` inside an export called
as a method is the object `require()` returned. Replacing `module.exports` is
what `require()` returns. `echo(undefined)` returns `undefined`; `echo(null)`
returns `null`. `throw new Error("…")` is an object named `Error` whose
`String` is `Error: …`. A thrown string has `typeof` `string`, an empty name,
and `String` equal to the string. A throw at the top of the library body
rejects the `require()` with that error.

Unbound on every next-gen caller: `accessToken`, `action`, `allowedScopes`,
`auditEntryDetail`, `availableScopes`, `cacheManager`, `callbacks`,
`callbacksBuilder`, `claims`, `clientProperties`, `config`, `console`,
`context`, `defaultScopes`, `existingSession`, `idRepository`, `identity`,
`journey`, `locales`, `nodeState`, `oauthApplication`, `outcome`, `process`,
`properties`, `rawProfile`, `requestCookies`, `requestHeaders`,
`requestParameters`, `requestProperties`, `requestedScopes`,
`resumedFromSuspend`, `samlApplication`, `scopeValidatorHelper`, `scopes`,
`selectedIdp`, `session`, `sharedState`, `token`, `transientState`. A local
`var` in the caller is also absent. `context`'s `throw` may be the class
shutter rather than a missing `var`; either way the library cannot use it.

The only differences across those five callers are `scriptName`, the logger
name, and `new java.util.HashSet()`. The decision-node caller constructs a
`HashSet` (`size()` 1 after one `add`). Each OAuth caller refuses it. The
message was not captured. `ArrayList` was not probed. The 11-name library
metadata does not list `emailService`, `jwtAssertion`, `jwtValidator` or
`policy`, which are present. It does not list `cacheManager` or `idRepository`
as absent, which they are.

OIDC claims, the social IdP profile transformation and the config provider node
were not used as callers. `OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER` was not
reached. `OAUTH2_SCRIPTED_JWT_ISSUER` still has no configuration hook.

#### Rebinding `logger` around `require()` (verified 2026-11-14)

Next-gen scripted decision, stored as `AUTHENTICATION_TREE_DECISION_NODE`
with `evaluatorVersion` `2.0`. Throwaway journey `zzemuR3M-logger`, script
`zzemuR3M-decision`, library `zzemuR3M-logger-lib` (`LIBRARY`, `2.0`).
Fixtures `scripts/rhino-script-tester/fixtures/zzemuR3M-logger-*.script.js`
and `zzemuR3M-logger-lib.lib.js`. The library is

```javascript
exports.load = function () {
  return {
    info: function (m) {
      logger.info(m);
    },
  };
};
```

The caller did `var logger = require("zzemuR3M-logger-lib").load();` and
then `logger.info("zzemuR3M-shadow")`. The journey answered HTTP 200 and the
hidden-value callback was `{ "ok": true, "result": "returned" }`. `aic logs
tx` (`am-core`) has that message once, level INFO. The logger name is
`scripts.AUTHENTICATION_TREE_DECISION_NODE.<decision script id>.(zzemuR3M-decision)`,
which is the decision script.

The library's `logger` stayed the library binding. `logger.info` wrote that
one line and returned.

Two controls on the same journey:

- The caller named its variable `log` and called
  `log.info("zzemuR3M-noshadow")`. HTTP 200, callback
  `{ "ok": true, "result": "returned" }`. The message was logged once, level
  INFO, under the same decision-script logger name.
- The library evaluated `String(nodeState)`. HTTP 200. The callback's `error`
  is `ReferenceError: "nodeState" is not defined.` and its `name` is
  `ReferenceError`.
  That is the unbound-name result already recorded above, so this run was in
  library scope.

The same rebinding was repeated on next-gen may-act
(`OAUTH2_MAY_ACT_NEXT_GEN`, script `zzemuR3M-mayact`, fixture
`fixtures-atm-ng/mayact-logger-shadow.mayact.js`), attached as
`overrideOAuth2ClientConfig.accessTokenMayActScript` on client `zzemuR3M-atm`.
The script has no `try`/`catch`. A `client_credentials` grant returned HTTP 200. The message `zzemuR3M-mayact-shadow` was logged once, level INFO, logger
`scripts.OAUTH2_MAY_ACT_NEXT_GEN.<may-act script id>.(zzemuR3M-mayact)`. The
`log` rename and the `nodeState` read were not repeated on may-act. The
client's access-token modification script for that request was the audience
baseline, which returns on this grant.

The journey, its decision node, the library, the decision script and the
may-act script were deleted the same day. The tree re-read was HTTP 404, the
node re-read was HTTP 404, and each script was not on the tenant.

**Next-gen scripted decision sends callbacks by accumulation, not by an
`action.send` (2026-08-25).** There is no `send` on the `action` binding at all;
call `callbacksBuilder.<type>(…)` as many times as you like. If any callbacks
are queued when the pass ends, AM sends them and suspends the node, even if
`action.goTo()` also ran. And `callbacks.getXCallbacks().get(0)`
returns the **submitted value**, not a callback object — `.getName()` /
`.getValue()` on it throw `TypeError`. Worked example and the two-post drive
loop: [09-journeys.md](09-journeys.md).

**`action.goTo()` does not halt the script (2026-09-12).** It records the
chosen outcome and returns; statements after it still execute. Verified by
appending a `nodeState.putTransient` snapshot after an author body ending in
`action.goTo("true")` and reading the payload back from the next node on a live
tenant — the suffix ran. This is what makes it possible to instrument a script
without editing its body, and it is also a hazard: cleanup or logging written
after a `goTo` runs, and a second `goTo` would overwrite the first. When
callbacks are queued, suspension takes precedence and the recorded outcome is
discarded. The orchestrator measured this through the AIC lane on 2026-09-30
with a next-gen scripted decision that queued a TextOutputCallback, wrote
shared state, and called `action.goTo("true")`: AIC returned the callback with
no outcome. This note attributes that probe; it was not re-run here.

**Next-gen validate-scope is a function-entry-point script.** This is a contract
difference, not a bindings one, and it bites immediately: a top-level script
body (the token-mod/evaluate-scope style) fails the token request with
`500 {"error":"server_error","error_description":"Error while running validate scope script"}`,
and the log's root cause is
`java.lang.IllegalArgumentException: validateAccessTokenScope is not a function`
(`RhinoScriptEngine.invokeFunction` → `ScriptedScopeValidator.runScript`). The
script must **declare named functions** that AM invokes per operation:

```javascript
function validateAccessTokenScope() {
  var lib = require("my-lib"); // works here — verified
  return toArray(requestedScopes);
}
function validateRefreshTokenScope() { … }
function validateAuthorizationScope() { … }
function validateBackChannelAuthorizationScope() { … }
function validateDeviceCodeScope() { … }
```

Only `validateAccessTokenScope` was observed being called (client-credentials
grant); the other four names are defensive and unconfirmed. Bindings are still
globals — the functions take no arguments. The top-level body **does** run (its
`require` and log fired) before the function is invoked, so top-level setup is
fine; the return value just has to come from the function.

Other observations worth keeping:

- Returning an extra scope from validate-scope did **not** widen the grant: with
  `requestedScopes = [aicedit-probe]` and the script returning
  `[aicedit-probe, vsd-from-library]` (the extra one configured on the client
  and present in `availableScopes`), the issued token's `scope` claim was still
  just `["aicedit-probe"]`. AM appears to intersect with what was requested for
  this grant type. **Not reproduced 2026-11-10:** on another
  `client_credentials` client AM granted exactly the returned list, widened
  scopes included (see "OAuth2 validate scope on both engines" below and
  `docs/api/99`, 2026-11-10).
- `availableScopes` reflects live client config — adding a scope to the client
  showed up in the next call's binding value.
- evaluate-scope's returned map lands in the **`/oauth2/tokeninfo` response as a
  top-level field**, and is **not** a claim in the client-based JWT.
- `identity` was not exercised: a `client_credentials` grant has no resource
  owner.

#### How a validate-scope script denies a scope (2026-09-08)

`scopeValidatorHelper` ships with no useful metadata —
`bindings/oauth2-validate-scope-next.json` publishes it as
`{"name": "scopeValidatorHelper", "javaScriptType": "unknown"}`, no `javaClass`
and no `elements` — so its members were enumerated live. A `for...in` yields the
inherited `java.lang.Object` members as well, and reading one gives `undefined`,
so filter on `typeof`:

| Member                                                                               | `typeof`    |
| ------------------------------------------------------------------------------------ | ----------- |
| `throwInvalidScope`                                                                  | `function`  |
| `inheritAccessTokenScopesOnRefresh`                                                  | `function`  |
| `class`, `equals`, `getClass`, `hashCode`, `notify`, `notifyAll`, `toString`, `wait` | `undefined` |

**Only `throwInvalidScope` denies a scope. The obvious alternatives do not, and
one of them fails open.** Measured on a throwaway `client_credentials` client,
one scope per row denied out of what was requested:

| How the script denies                                                         | Client sees                                               | Verdict          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------- |
| `scopeValidatorHelper.throwInvalidScope(msg)`                                 | `400 invalid_scope`, `error_description: msg`             | correct          |
| `throw new Error(msg)`                                                        | `500 server_error`                                        | obviously broken |
| return the requested list minus the denied scope, **another scope surviving** | **`200`**, token issued, denied scope absent from `scope` | **fails open**   |
| return the requested list minus the denied scope, **nothing surviving**       | `403 authorization_declined`, no token                    | safe by accident |

The third row is the trap, and the fourth is why it hides. Returning a narrowed
list is the intuitive reading of a function called "validate scope", and the
denial _appears_ to work when the denied scope is the only one requested —
that is the shape a probe naturally takes, and it refuses cleanly. Add a second
scope, which is what production looks like, and the same script issues a token
with the denied scope quietly missing. A caller that does not re-read the
response's `scope` field believes it holds a scope it was just refused.

Two details that matter when writing the denial:

- The `throwInvalidScope` message is passed to the client **verbatim** as
  `error_description`. Do not put internal detail in it.
- `throw new Error(...)` does not merely produce a `500`: the log's root cause is
  `class org.mozilla.javascript.NativeError cannot be cast to class
org.mozilla.javascript.NativeJavaObject`, because AM expects a thrown Java
  object here, not a JavaScript one. So a plain `throw` is never the answer in
  this context.

Fixtures: `scripts/rhino-script-tester/fixtures-oauth2/`, driven by
`run-oauth2-probes.sh` — the journey harness cannot reach this context, since a
validate-scope script is invoked by a token request rather than by a tree.

**`OAUTH2_SCRIPTED_JWT_ISSUER_NEXT_GEN` has metadata but nowhere to attach it.**
Searched every script/plugin field on the OAuth2 provider service
(`realm-config/services/oauth-oidc`), the OAuth2 client override block, and the
`TrustedJwtIssuer` agent template (9 fields: `allowedSubjects`, `jwkSet`,
`jwksUri`, `jwksCacheTimeout`, `jwkStoreCacheMissCacheTime`, `issuer`,
`consentedScopesClaim`, `resourceOwnerIdentityClaim`, `agentgroup`) — no
scripted-JWT-issuer reference anywhere. The context is typed for completeness;
it can't be exercised (or used) in AIC today.

**`OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER_NEXT_GEN` needs an end-user
session.** Confirmed not invoked by the two client-only paths: device-code
initiation (`POST /oauth2/device/code` → `200`, no marker logged) and an
unauthenticated `GET /oauth2/authorize` (`302` to `/am/UI/Login`; logs show
`SSOException: SessionID is empty` / `The request requires a redirect`). Probing
it requires authenticating as a resource owner in `alpha`, which means either
known test-user credentials or creating a throwaway managed user — the latter
touches the IDM sync queue and any `onCreate` hooks, so it wasn't done
unprompted.

### Next-gen scripted decision: every binding member (verified 2026-09-29)

Every member in `docs/api/bindings/scripted-decision-next.json` except
`emailService.send` (it sends mail) was called on the sandbox tenant by the
`scripts/rhino-script-tester/fixtures/binding-*` probes. Each fixture's live
payload is committed as a real-script corpus case in
`packages/rhino-local/cases/real/index.ts` — the raw evidence for the rows
below — except `binding-callbacks-http` and `binding-callbacks-x509`, whose
result is the failed `/authenticate` response quoted here. Two runs were
byte-identical once Java identity hashes were masked. Where the local harness
still differs, the case records a `KnownGap`. One claim has no committed
fixture: RSA padding was measured by having AIC encrypt under a throwaway public
key and decrypting offline with its private key, which was never committed.

**`utils`**

- `base64.encode` / `btoa`: UTF-8, standard alphabet, padded. `base64url`: no
  padding. `decode` / `atob` return a string; `decodeToBytes` a Java `byte[]`.
- `encode` given a JS array: `Cannot convert org.mozilla.javascript.NativeArray@… to byte[]`.
  A number takes the string overload (`encode(12)` is `MTI=`).
- Invalid input: `base64.decode` throws `Illegal base64 character 25`;
  `base64url.decode` returns `null`. Same input, different contract.
- `types.stringToBytes` returns a Java `byte[]` of **signed** values (`é` is
  `-61, -87`); `bytesToString` round-trips it, and also takes a JS array.
- `crypto.randomUUID`: a 36-character string with version nibble `4` and an
  RFC 4122 variant. `getRandomValues(array)`
  fills the JS array in place with 32-bit integers, negative ones included, and
  returns the **same** array. An array-like object has no matching method, and
  nor does `randomUUID(1)`.
- `crypto.checkBcrypt(hash, password)`: `true`/`false` against a `$2b$` hash.

**`utils.crypto.subtle`** — AM's own algorithm names, not WebCrypto's:

- `encrypt`/`decrypt` accept only `[AES, RSA]`, `generateKey` only
  `[AES, ECDSA, RSA, HMAC]` — the error lists them. `"AES-CBC"` and friends are
  rejected. For these the algorithm may be a string or `{ name }`.
- `digest(name, bytes)` takes the name as a **string** only, one of
  `[SHA-256, SHA-384, SHA-1, SHA-512]`; `{ name: "SHA-256" }` and `"MD5"` are
  both refused with that list. `"SHA-256"` of `"abc"` is the NIST vector; the
  data may be a JS array.
- `sign("HMAC", key, data)` is HMAC-SHA256 and `verify` checks it.
  `{ name: "HMAC", hash: "SHA-256" }` works; a WebCrypto
  `hash: { name: "SHA-256" }` fails with `Unsupported hashing algorithm: [object Object]`.
  `hash: "SHA-512"` works.
- AES is **AES-128-ECB with PKCS#5 padding** and so deterministic: the same key
  and plaintext give the same ciphertext (`openssl enc -aes-128-ecb` agrees). No
  IV, no authentication. Do not use it for anything that needs either. A
  24-byte key gives AES-192; a 5-byte key is `InvalidKeyException`. Key and
  data may be JS arrays.
- `generateKey`: AES and HMAC give a 32-byte `byte[]`; RSA (2048-bit) and ECDSA
  give `{ privateKey: byte[], publicKey: byte[] }`, the private key PKCS#8 and
  the public key X.509 SubjectPublicKeyInfo DER (an EC private key is the
  67-byte PKCS#8 form, without the public point). RSA encrypts with `publicKey`
  and decrypts with `privateKey`, using **PKCS#1 v1.5** padding, not OAEP.
  ECDSA is P-256 with SHA-256. It signs with `privateKey`, giving a 64-byte
  signature in **IEEE P1363 (`r‖s`)** form, not DER. It verifies with
  `publicKey`: an OpenSSL signature converted to P1363 verifies, while the DER
  original returns `false` rather than throwing. Passing the whole key-pair map
  as the key has no matching method.
- `deriveKey({ name: "PBKDF2", salt: byte[], iterations, hash: "SHA-256" }, password, bits)`
  is standard PBKDF2-HMAC-SHA256. The string form fails with
  `Salt must be provided for PBKDF2.`; a JS-array salt is a cast error.

**`callbacksBuilder`**

- `radioChoiceCallback(prompt, choices, defaultChoice)` is sent as a
  `ChoiceCallback` whose output has an extra `radio: true`.
- `SuspendedTextOutputCallback` / `TextOutputCallback` report `messageType` as a
  **string** (`"2"`). `scriptTextOutputCallback(script)` is sent as a
  `TextOutputCallback` with `messageType: "4"`.
- `consentMappingCallback(config, message, isRequired)` needs a `fields` list in
  `config` (without one: `Cannot invoke "java.util.List.stream()"…`), and each
  `fields` element — string or object alike — comes back `null` in the REST
  output.
- An `httpCallback` or `x509CertificateCallback` in the response fails the
  whole `/authenticate` call — 400 `…Cannot be converted into a JSON representation`
  for X.509, 401 `http-auth-failed` for HTTP — because REST cannot render
  them. They work only for clients that negotiate them in the initial request.
- An out-of-range numeric argument (message type, option type, default index)
  throws in the Java constructor.
- `redirectCallback` renders `redirectUrl`, `redirectMethod`, `redirectData`
  and `trackingCookie`. `trackingCookie` follows the 4th argument of the
  4-argument form and the 6th of the 6-argument form, and is otherwise
  `false`. The status parameter and redirect-back cookie are not rendered.

**`callbacks` getters** (second visit, AM's default inputs resubmitted):

- String-valued callbacks (`StringAttribute`, `Name`, `Password`, `TextInput`,
  `DeviceProfile`, `SelectIdP`) return a List of strings; `Choice` a List of
  `int[]`.
- `NumberAttribute` returns numbers; `BooleanAttribute` and
  `TermsAndConditions` booleans; `Confirmation` a number; `Language` the string
  `en_US`.
- `getHiddenValueCallbacks()` returns a **Map** `{ id: value }`, not a List:
  `.get(0)` is `null`.
- `Idp`, `ValidatedPassword`/`ValidatedUsername` and `KbaCreate` return Lists
  of maps (`{ validateOnly, value }`, `{ selectedAnswer, selectedQuestion }`);
  `ConsentMapping` a List of booleans.

**`action`**: every `with*`, `putSessionProperty` and `removeSessionProperty`
returns the same wrapper, which prints as
`org.forgerock.openam.auth.nodes.script.ActionWrapper@…`.
`withMaxSessionTime`/`withMaxIdleTime` take an Integer: `"120"` and `1.5`
convert, `"x"` throws `Cannot convert x to java.lang.Integer`, and `null` has
no matching method.

**Session properties across a callback (live AIC-lane probe,
2026-10-01).** A journey started with `existingSession.before = "initial"`.
The script successfully called `action.putSessionProperty("probe", "after")`
and `removeSessionProperty("before")` before sending a callback. On the
resumed pass, `existingSession.before` and `get("before")` still returned
"initial", with `containsKey("before")` true. The new `probe` property was
absent: dot access was `undefined`, `get("probe")` was `null`, and
`containsKey("probe")` was false. Thus action property effects do not change
the `existingSession` binding during the same journey. The local tester now
keeps the original session across callback passes while still judging each
put/remove effect.

This probe did not read the session after journey completion, so exactly when
AM applies those effects remains unmeasured. The AIC recorder cannot observe
the completed session with its current result dump; it marks this effect
channel as an observation gap. A separate journey with the returned session
cookie would measure the completed session (see `09-journeys.md`).

**`nodeState`** (`binding-nodestate`):

- `putShared` / `putTransient` / `mergeShared` / `mergeTransient` return
  `nodeState` itself; `remove` does not. `remove` clears the key from both
  buckets.
- `get` reads transient over shared. On an absent key `get` and `getObject` are
  `null` and `isDefined` is `false`. A key put with `null` is still defined.
- `putShared` accepts a nested object. **`mergeShared` refuses one**:
  `State must not contain nested objects unless they are inside registered state containers: objectAttributes`.
  The whole merge is dropped, including its flat keys. A flat
  `mergeShared` works, and so does a nested object under `objectAttributes`,
  which `get` then returns as a Java map (it prints `{ "rlOa": 1.0 }`, where a
  `putShared` object prints `[object Object]`). `mergeTransient` refuses a
  nested object with the same message.
- **`mergeShared` with a non-object is a catchable `InternalError`, and
  state is unchanged** (verified 2026-11-06, E19 live probe; controls: a flat
  merge and `putShared` both landed and survived every refusal):
  `"x"`, `42`, `true`, `undefined` and no argument give
  `Can't find method org.forgerock.openam.auth.node.api.NodeStateScriptWrapper.mergeShared(<type>).`
  with `string`, `number`, `boolean`, `org.mozilla.javascript.Undefined` and
  nothing as the type; `null` gives `InternalError: null` (a wrapped Java
  NPE, no line suffix); an array gives
  `Cannot convert org.mozilla.javascript.NativeArray@<hash> to java.util.Map`,
  and adds no `"0"` key. `mergeTransient("x")` is the same refusal naming
  `mergeTransient(string)`; its other shapes were not probed (rhino-local
  takes the overload and conversion refusals from `mergeShared`, and keeps
  `mergeTransient(null)`, which fails inside AM's method body, as a fault).
- `getObject` returns a Java map: it prints as `{ "a": 1.0, … }`, and
  `containsKey`, `size` and `keySet` are functions on it. `keys()` is
  a Java collection, iterated with `iterator()`, that includes **transient**
  keys.
  Indexing it fails (measured on the sandbox 2026-11-13, scripted decision
  node): `nodeState.keys()[0]` throws
  `InternalError: Java class "java.util.HashSet" has no public instance field or method named "0".`
  with the script name and line appended. `typeof nodeState.keys()` is
  `"object"`; `nodeState.keys().iterator().next()` returned a key (`realm`),
  and `.size()` works.

**Plain versus registered objectAttributes (live AIC-lane probe,
2026-10-01).** A value supplied by `nodeState.putShared("objectAttributes", {})`
came back as a plain JS object: `typeof value.put` was "undefined", and
calling `put` or `get` threw `Cannot find function ... in object
[object Object]`. That explains why a plain `state.shared.objectAttributes`
seed must stay plain locally. The earlier HTTP 401 did not prove that a Java
map's `put` failed; the AIC wrapper may have failed while snapshotting the
seeded object before author source.

The local script tester now has a separate
`registeredObjectAttributes` channel. Its AIC seed calls
`nodeState.mergeShared({objectAttributes: ...})`, the documented registered
container path. `live-object-attributes.e2e.test.ts` encodes the tenant result
for a map seeded that way: `typeof nodeState.get("objectAttributes").put` is
"function"; `put("probe", "value")` succeeds; `get("probe")` on the same
reference and on a fresh `nodeState.get("objectAttributes")` both return
"value"; and the wrapper snapshots it, recording `objectAttributes` as
**changed** to the seeded keys plus the put. Across a callback round trip
(measured 2026-10-01, `live-object-attributes-removed` and
`live-object-attributes-replaced`): after `nodeState.remove("objectAttributes")`
on pass 1, pass 2 reads `null`; after `putShared("objectAttributes", "scalar")`
it reads the string `"scalar"`. The registered map does not come back.

**Enumerating a registered map or `JsonValue.object()` (measured 2026-10-01,
`live-java-map-enumeration.e2e.test.ts`, next-gen, both surfaces identical).**
Each map held `plain`, `get` and `size`.

| Expression                                            | Result                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `for (k in map)`, `Object.keys(map)`                  | every key, method-named ones included: `get`, `plain`, `size`                       |
| `map.get`, `map["get"]` with a `get` entry            | the entry's value (`"string"`): **an entry shadows the method of that name**        |
| `map.get("plain")` with a `get` entry                 | throws `TypeError` (`... It is not a function, it is "string".`)                    |
| `map.keySet()`                                        | throws `Access to Java class "java.util.LinkedHashMap$LinkedKeySet" is prohibited.` |
| `map.entrySet().size()`                               | `3`; a **snapshot** (a later `put` leaves it at 3)                                  |
| `entrySet().iterator().hasNext()`, `toArray().length` | work                                                                                |
| `entrySet().iterator().next()`, `toArray()[0]`        | throw `... "java.util.LinkedHashMap$Entry" is prohibited.`                          |
| `map.values()`                                        | a snapshot list: `size()`, `get(i)` and `toArray()` work                            |
| `map.values().iterator()`                             | throws `... "java.util.ArrayList$Itr" is prohibited.`                               |
| `map.put(k, v)`                                       | the previous value, or `null` for a new key                                         |

So the only way to list a map's keys is `for…in` (or `Object.keys`), and the
only way to its values is `values().toArray()` or `map[k]`. A key named `get`,
`put`, `size` or `containsKey` disables that method on the map.

**`openidm` writes** (`binding-openidm-writes`, on a throwaway
`managed/alpha_role` record):

- `create(resource, id, content[, params[, fields]])` with a caller-chosen id
  returns the record with `_id` and `_rev` first. A `null` id generates one. A
  second create of the same id throws `Entry Already Exists`.
- `update(id, rev, value[, params[, fields]])`: a `null` rev is unconditional,
  while a wrong one throws `…expected version '0' does not match the current version …`.
  `patch` with a wrong rev throws the same. `delete` with a wrong rev throws
  `Assertion Failed: Entry uid=<id>,… cannot be removed because the request contained an LDAP assertion control and the associated filter did not match the contents of the entry`.
- `patch(id, rev, operations[, params[, fields]])` applies a `replace` and will
  `add` a field the schema does not declare. An unknown `operation` throws
  `…not a valid JSON patch.`
- `delete(id, rev[, params[, fields]])` returns the deleted record.
- `update` and `delete` on an absent record throw
  `No Such Entry: The search base entry 'uid=<id>,ou=role,o=alpha,o=root,ou=identities' does not exist`
  (`patch` on an absent record was not probed).
- Every write's `fields` argument narrows the returned record, keeping `_id`
  and `_rev`.
- Every successful write returns the stored record with `_id` and `_rev`:
  `create` (including a `null` id, which returns the generated one), `update`,
  `patch` and `delete`. Re-run 2026-10-29 on next-gen AM, and the same four
  calls checked on the IDM engine from a throwaway
  `endpoint/aicprobe-idm-writes` (one `GET`, HTTP 200; endpoint deleted after,
  `config/endpoint/aicprobe-idm-writes` 404, no probe records left in
  `managed/alpha_role`). The script templates type these returns as
  `StoredRecord`, the same as `read`.
- `action("policy/<resource>/<id>", "validateObject", content[, params[, fields]])`
  returns `{ result, failedPolicyRequirements }`. An unknown action on a
  managed collection throws
  `Expecting String containing one of: patch triggerSyncCheck updateLastSync`.
- `query(resource, params[, fields])` returns `result` plus
  `pagedResultsCookie: null`, `totalPagedResultsPolicy: "NONE"`,
  `totalPagedResults: -1` and `resultCount`, those four in that order (where
  `result` falls was not recorded). `fields` narrows each record to the named
  fields plus `_id` and `_rev`; no match is an empty `result`.
  - Params with none, or two, of `_queryId`/`_queryExpression`/`_queryFilter`
    throw `You must use exactly one of [_queryId, _queryExpression, _queryFilter].`
  - `_queryId: "query-all-ids"` returns every record of the type, each with
    only `_id` and `_rev`.
  - `_queryExpression` throws
    `Query Expressions are not supported when using DS as the repo`.
  - An unparseable filter throws
    `The value 'name eq' for parameter '_queryFilter' could not be parsed as a valid query filter`.
  - An unknown managed type throws `Resource 'managed/<type>' not found`.
- Errors surface as `JavaException: …ResourceExceptionScriptAdapter: …`.
- **The script exception has no `code` property (measured).**
  `live-openidm-error-shape.e2e.test.ts` makes a revision-mismatch `patch` that
  cannot alter its fixture and records `typeof error.code` as `"undefined"`
  alongside the `ResourceExceptionScriptAdapter` family. The HTTP code is not
  in the measured messages either; they carry the reason text (above). So the
  local script tester's injected failures (`openidmFailures`) carry no `code`
  property and put the code in their own message text,
  `injected ResourceException code <code>`. `getCode()` was not probed on
  that error. `e.javaException` was measured on the illegal-assertion 400
  (below) to be the adapter itself, answering `getCode()` and `getReason()`,
  so an injected failure's `e.javaException` answers `getCode()` with the
  stub's code and `getReason()` with CREST's reason for it (a code outside
  CREST's table faults, `openidm-failure-reason`). The revision-mismatch and
  `Response is not application/json` errors carry no `e.javaException`
  locally, because the status this binding reports for them was not
  captured.
- **An illegal filter assertion is a catchable `JavaException`, not IDM's
  `BadRequestException`** (verified 2026-11-06, E19 second probe, next-gen
  decision node). For `frIndexedInteger1 eq 7.5` (and `frIndexedDate1 eq
"notadate"`, same shape): `e.name` is `JavaException`; `e.message` is
  `org.forgerock.openam.scripting.wrappers.ResourceExceptionScriptAdapter: The request cannot be processed because it contained an illegal filter assertion value &#39;7.5&#39; for field &#39;/frIndexedInteger1&#39;`
  — **HTML-escaped as over REST** (`&#39;`; the message holds no raw `'`),
  where an IDM script's `e.message` is
  `org.forgerock.json.resource.BadRequestException: …` with plain quotes;
  `String(e)` is `JavaException: ` + the message, with **no
  `(script#line)` suffix**. `e.javaException` is an object whose string is
  the message; `getCode()` is `400` and `getReason()` is `Bad Request`, while
  `getMessage()` and `getClass()` are `TypeError: Cannot find function …`.
  `e instanceof Error` is true and the enumerable keys are
  `fileName,lineNumber`. The rows the same binding returns for the field
  rules match REST's (`docs/api/10`, DS matching rules).
- **An `InternalError`'s `(script#line)` suffix is inside `e.message`**
  (same probe, control): `openidm.read(path, null, [], "extra")` threw
  `InternalError` with `e.message`
  `Can't find method org.forgerock.openam.scripting.wrappers.IdmIntegrationServiceScriptWrapper.read(string,null,object,string). (<script name>#<line>)`,
  and `String(e)` is `InternalError: ` + that message.

**`systemEnv.getProperty`**

- `(name)` on an absent ESV: `null`. `(name, default)`: the default.
- `(name, default, returnType)` converts: `"string"`/`"String"` → string,
  `"number"`/`"integer"` → number, `"boolean"` → boolean (`"TRUE"` is `true`,
  `"42"` is `false`), `"array"`/`"list"` → a Java List split on commas **without
  trimming** (`"a, b"` has `" b"`), `"object"`/`"map"` → the value parsed as
  JSON. A Rhino class reference also works (`java.lang.Integer`, not
  `java.lang.Integer.class`), though the workspace types do not declare it.
- A value that does not convert throws `Property resolution failed`; any other
  name (`"int"`, `"java.lang.Integer"`) throws `Unsupported return type: …`.

**Other bindings**

- `secrets.*` on an absent id throws
  `…ScriptedSecretsException: Secret id <id> not accessible`.
- `cacheManager.named(name)` is `null` for an unknown cache; `exists` is
  `false`.
- `journey`: `name()`, `innerJourney()`, `mustRun()`, `identityResource()`
  (`managed/alpha_user`).
- `samlApplication` and `oauthApplication` are **`null`** in a journey not
  started by SAML or OAuth2 — guard them.
- `jwtAssertion.generateJwt`: `{}` returns `null`; an HS256 map needs
  `signingKey` as a **string** (a `byte[]` key is `Missing argument`) and
  returns a three-part JWT. `jwtValidator.validateJwtClaims` with
  `verificationKey` as a `byte[]` returns the claims (`issuer`, `subject`,
  `audience` as a list, `type`, `jwtId`, `issuedAt`, `expirationTime`); `{}`
  returns `null`, and a string argument has no matching method.
- `policy.evaluate` / `evaluateTree`: the subject must be `{ claims: {…} }`
  (`ssoToken`/`jwt` stand-ins are `Invalid value subject`); an unknown policy
  set is `Unable to retrieve application under realm /alpha.`; against
  `oauth2Scopes` both return `[{ resourceName, attributes, advices, actions }]`.
- `idRepository.createUser` is refused on AIC: `User creation through identity
repository is not allowed in this environment`. Attribute values must be
  arrays — a string is a `ClassCastException` first.
- `logger.getName()` is
  `scripts.AUTHENTICATION_TREE_DECISION_NODE.<scriptId>.(<script name>)`
  for the next-gen decision-node context (live AIC-lane probe, 2026-10-01);
  other contexts are unmeasured. `isTraceEnabled()` is `false`, the other
  levels `true`.
- `emailService` enumerates `send` plus the `java.lang.Object` members. It was
  not called: it sends mail.
- `realm` is `/alpha`, `scriptName` the script's name, `resumedFromSuspend`
  `false`, `cookieName` a string, `locales` a `ScriptedLocalizedMessageImpl`.
  A live AIC-lane probe, 2026-10-01, confirmed the subject's cookieName
  is nonempty. Its first exact-value assertion read the AIC recorder's empty
  shared-state bucket for a new key; the recorder stores new unified-state
  writes as unbucketed evidence. That false assertion does not establish a
  different tenant value. The corrected probe compares that evidence with
  the local serverinfo seed without printing the value.

### `openidm.query` result and relationship arrays — next-gen (verified 2026-11-08)

`fixtures/openidm-query-result-type.script.js`, run through `test-cycle.sh` on a
next-gen scripted decision, described `openidm.query("managed/alpha_user",
{_queryFilter: "true", _pageSize: 2}, ["_id"]).result` (two records), the
`result` of a query matching nothing, and the empty `roles` of a user read with
`fields: ["roles"]`. All three answered alike, apart from their length:

| Probe                                       | Result                                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `typeof v` / `Array.isArray(v)`             | `"object"` / `false`                                                                                                  |
| `v.length`, `v.size()`                      | the element count                                                                                                     |
| `typeof v[0]`, `typeof v.get(0)`            | `"object"` (two-record query); `v.get(0)` on an empty list throws `InternalError: Index 0 out of bounds for length 0` |
| `typeof` `some` / `map` / `filter` / `join` | `"undefined"`; calling `v.some(fn)` throws `TypeError: Cannot find function some`                                     |
| `typeof v.forEach`                          | `"function"` (not called)                                                                                             |
| `[].concat(v)`                              | a JS array (`Array.isArray` true) holding every element                                                               |
| `Array.prototype.slice.call(v).length`      | the element count                                                                                                     |
| `for (k in v)`                              | one key per element                                                                                                   |
| `v.getClass()`                              | the shutter's `Access to Java class "java.lang.Class" is prohibited.`                                                 |

So a query's `result`, and a has-many relationship array on a read, are Java
lists, not JS arrays: array methods are absent, and `[].concat(v)` is the
measured way to get one. A populated relationship array was not probed; that it
is the same kind of list as the empty one is an inference from the query result.
`forEach`'s callback arguments were not probed.

A second probe, `fixtures/openidm-query-result-string.script.js` (sandbox,
2026-11-08), read the same query `result` populated (two records, fields
`["_id"]`) and empty:

| Probe                      | Populated (2 records)                                                                                                   | Empty                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typeof v.toJSON`          | `"undefined"`                                                                                                           | `"undefined"`                                                                                                                                              |
| `String(v)`, `"" + v`      | shape only (the probe never emits a populated list's contents): starts `[`, ends `]`, holds `{`, `=` and `_id`, no `":` | `[]`                                                                                                                                                       |
| `JSON.stringify(v)`        | a JSON array of 2 objects, keys `_id,_rev`                                                                              | `[]`                                                                                                                                                       |
| `v.get(2)` / `v.get(-1)`   | `InternalError: Index 2 out of bounds for length 2` / `InternalError: Index -1 out of bounds for length 2`              | —                                                                                                                                                          |
| `v.some(fn)` / `v.map(fn)` | `TypeError: Cannot find function some`                                                                                  | `TypeError: Cannot find function some in object [].` / `… map in object [].`                                                                               |
| `JSON.stringify(response)` | —                                                                                                                       | `{"totalPagedResults":-1,"result":[],"resultCount":0,"totalPagedResultsPolicy":"NONE","pagedResultsCookie":null}` (one call; see below — the order varies) |

So `JSON.stringify` serialises the list without any `toJSON` member, and the
`String` form has the shape of Java's `AbstractCollection` / `AbstractMap`
rendering (`[{_id=…, _rev=…}, …]`), which is also how Rhino words the `Cannot
find function` message. The `", "` separators are Java's, inferred rather than
seen; how a number inside a record renders (`Integer` versus `Double`) and the
order of a record's keys in that form were not probed.

A third probe, `fixtures/openidm-query-response-order.script.js` (sandbox,
2026-11-09), read the key order of four responses (populated and empty, each
with and without a field list) three ways:

| Read                             | Order                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `for (k in resp)`, `Object.keys` | `pagedResultsCookie, totalPagedResultsPolicy, totalPagedResults, resultCount, result` on all four                                                                         |
| `JSON.stringify(resp)`           | different between calls: `result` came second, third or fourth, and `resultCount` second or third, with `totalPagedResults` first and `pagedResultsCookie` last each time |

So enumeration order is stable and serialisation order is not; a script or a
test must not depend on the order of a serialised response.

### SAML2 NameID mapper — next-gen (measured 2026-11-14)

The context id is `SAML2_NAMEID_MAPPER` (evaluatorVersion 2.0). The script is
not on the hosted IdP. It is the remote service provider's
`serviceProvider.assertionProcessing.accountMapper.nameIDMapperScript`. When
that field names a script, SP-initiated SSO runs it, and the assertion's
NameID text is the script's completion value.

Positive control, same second as a successful signed assertion: an `am-core`
INFO line from logger `scripts.SAML2_NAMEID_MAPPER.<script id>.(<script name>)`,
message `zzemuR3S-ran`. The NameID text was `zzemuR3S-nameid-return`, the
script's completion value. The format was
`urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress`, the format the SP
requested. `getNameIDValue()` had already returned the user's mail
`zzemuR3S@example.com`. That string is not the NameID.

`nameIDScriptHelper` is an object. Each function has `.length === 0`:

| Member                        | What the call did                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `getNameIDValue()`            | returned the mail string (the hosted IdP maps the email format to `mail`, one value) |
| `getNameIDFromSession()`      | returned `null`                                                                      |
| `shouldPersistNameIDFormat()` | returned `false`                                                                     |
| `createNameIdentifier`        | present; not called                                                                  |

A `for...in` also listed `class`, `equals`, `getClass`, `hashCode`, `notify`,
`notifyAll`, `toString`, `wait`, `nameIDFromSession` and `nameIDValue`. A
bracket read of each is `undefined`. `NAMEID_FORMAT_TRANSIENT`,
`NAMEID_FORMAT_PERSISTENT`, `NAMEID_FORMAT_UNSPECIFIED` and
`NAMEID_FORMAT_EMAIL` were not enumerable and were not read.

`identity` is an object. `exists()` is `true`. `getName()` is a string, the
managed object's `_id`, not the userName. `getAttributeValues("mail")` is an
object, `.length` is 1, and `[0]` is the mail string. `.size()` was not
called. `store`, `setAttribute`, `addAttribute` and `getUniversalId` were not
called.

| Binding          | Type   | Value in this SSO                                            |
| ---------------- | ------ | ------------------------------------------------------------ |
| `nameIDFormat`   | string | the email format above                                       |
| `remoteEntityId` | string | the SP entity id, `http://localhost:18080/realms/zzemuR3S`   |
| `hostedEntityId` | string | the hosted IdP entity id, `https://zzemuR3S-idp.example.com` |

`session` is bound (`typeof` `object`) even though the captured binding list
does not name it. No member was read.

| Script                                                                         | What SSO did                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| completion `zzemuR3S-nameid-return`                                            | assertion NameID text is that string; status Success                                                                                                                                                                                     |
| no completion (INFO `zzemuR3S-ran-void` and `zzemuR3S-void-body` still logged) | HTTP 500, no assertion. `am-core` ERROR `Unable to do sso or federation.` The exception text includes `Could not generate NameID`                                                                                                        |
| INFO `zzemuR3S-ran-throw`, then `throw "zzemuR3S-boom"`                        | HTTP 500, no assertion. ERROR `Script 'zzemuR3S-nameid' with evaluatorVersion 2.0 in realm /alpha terminated with exception`. The exception text includes the thrown string. The same second also logs `Unable to do sso or federation.` |

No helper setter was found. The NameID text is the completion value.

Not measured: calling `createNameIdentifier`, reading a `NAMEID_FORMAT_*`
constant, any `session` member, the identity writes and `getUniversalId`,
`getAttributeValues` of anything other than one `mail` value, `getNameIDValue`
for a format other than email, `getNameIDFromSession` returning a string,
`shouldPersistNameIDFormat` returning `true`, a completion other than a string
or `undefined` (the empty string was not sent), and whether the script can
change the NameID format. The assertion's format was the binding, which was
the format the SP requested.

Probes: `scripts/rhino-script-tester/fixtures-saml/nameid-enumerate.script.js`,
`nameid-void.script.js`, `nameid-throw.script.js`.

### AM script families (folder slugs)

| Family                                  | Slug                   | `evaluatorVersion` | Library support                               | Bindings overlay                                                                                                                                 |
| --------------------------------------- | ---------------------- | ------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scripted decision (next-gen)            | `decision-node`        | `2.0`              | yes                                           | decision-node-base + next-gen                                                                                                                    |
| Scripted decision (legacy)              | `decision-node-legacy` | `1.0`              | no                                            | decision-node-base + legacy                                                                                                                      |
| Library                                 | `lib`                  | (next-gen)         | yes (CommonJS)                                | library + library-args (caller argument types)                                                                                                   |
| OIDC claims                             | `oidc-claims`          | mixed              | next-gen only                                 | oidc-claims                                                                                                                                      |
| OAuth2 (token mod, scope, jwt, dcr, …)  | `oauth2-*`             | mixed              | next-gen only (token mod verified 2026-07-29) | all next-gen OAuth2 contexts typed (2026-07-29); legacy token mod names its bindings as `any` (2026-08-26), other legacy ids shared globals only |
| SAML2 (idp/sp adapter, mappers)         | `saml-*`               | mixed              | next-gen only                                 | NameID mapper measured 2026-11-14; other SAML contexts still per-context (future)                                                                |
| Social normalization/handler            | `social-*`             | mixed              | —                                             | per-context (future)                                                                                                                             |
| Config provider / device match / policy | various                | mixed              | —                                             | shared globals only (today)                                                                                                                      |

## IDM binding matrix

IDM scripts are tenant-global (no realm). The IDM **endpoint**
`request`/`context` shapes are runtime-verified (2026-06-04 — see
`docs/api/11`). The endpoint `request` is a discriminated union on `method`;
`context.http` carries the HTTP request.

| Binding          | Endpoint | Schedule | Status  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | -------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openidm`        | yes      | yes      | **I**   | CRUDPAQ + `update`. From `idmCommon.d.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `logger`         | yes      | yes      | **I**   | slf4j-style.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `identityServer` | yes      | yes      | **D/V** | `getProperty(name, defaultValue?, substitute?)`; a missing ESV/property returns `null` when no default is supplied, or the supplied default. Endpoint behavior verified 2026-07-22 below.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `request`        | yes      | no       | **V**   | Discriminated union per CREST method (read/create/update/patch/delete/action/query). `docs/api/11`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `context`        | yes      | no       | **V**   | `context.http` = {method,path,headers,parameters}; `context.security` = {authenticationId,authorization}; `context.oauth2` = {scopes (a `JavaSet` — use `.contains()`), rawInfo, token, expiresAt}, present only behind `rsFilter`; `rawInfo` is AM's 15-key introspection record (`client_id`, `user_id`, `exp`, …) — full table in `docs/api/11`. `context.http.headers` and `.parameters` are single-valued **strings**, unlike AM's lists — a duplicated query parameter is rejected with `400` before the script runs and a duplicated header is comma-joined (verified 2026-09-08; `docs/api/11`). |

### `openidm.query` result and has-many arrays — IDM (verified 2026-11-14)

A throwaway custom endpoint on the sandbox, created for this probe and deleted
afterwards (the config read and the route were both 404), described each value
with `Array.isArray`, `instanceof Array`, `Object.prototype.toString.call`,
`typeof` of `map` / `some` / `length` / `size` / `get`, whether `map` is
`Array.prototype.map`, what calling `map` returns, and whether `[].concat(v)`
is a real array of the same elements. A JS array literal in the same script
was the control.

The values were `openidm.query("managed/alpha_user", { _queryFilter: "true",
_pageSize: 2 }, ["_id"]).result` (two records), the `result` of
`_queryFilter: "false"` (zero records), `roles` from `openidm.read` of a
throwaway `alpha_user` holding one `alpha_role` and of one holding none, and
`members` from a read of that role (one). Those records were removed before
the request returned; a following query and read found none of them.

| Probe                                          | Query `result` (2 and 0) and the relationship arrays (`roles` 1 and 0, `members` 1) | JS array literal (3 and 0)                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| `Array.isArray` / `instanceof Array`           | `true` / `true`                                                                     | `true` / `true`                                 |
| `Object.prototype.toString.call`               | `[object Array]`                                                                    | `[object Array]`                                |
| `typeof map`, `typeof some`                    | `"function"`, `"function"`                                                          | `"function"`, `"function"`                      |
| `map === Array.prototype.map`                  | `true`                                                                              | `true`                                          |
| calling `map`                                  | an array of the same length                                                         | an array of the same length                     |
| `typeof length`                                | `"number"`, the element count                                                       | `"number"`                                      |
| `typeof size`, `typeof get`                    | `"undefined"`, `"undefined"`                                                        | `"undefined"`, `"undefined"`                    |
| `[].concat(v)`                                 | a real array of the same length, elements equal                                     | a real array of the same length, elements equal |
| `JSON.stringify(v)` first character            | `{`                                                                                 | `[`                                             |
| `JSON.stringify([].concat(v))` first character | `[`                                                                                 | `[`                                             |

IDM answers these probes the way a JS array does: `.map()` and `.some()` are
the ordinary array methods, and `size` / `get` are absent. The next-gen AM
table in this file (verified 2026-11-08) records that engine's list, where
`Array.isArray` is false and `map` is undefined. `JSON.stringify` of the IDM
list value itself begins with `{`, including when the list is empty; the same
quirk is in `docs/api/24-idm-script-runtime.md`. `[].concat(v)` begins with
`[`. The IDM workspace and the TypeScript endpoint declarations keep
`ReadList<T> = T[]`, and a type test pins `.map()` as accepted.

### IDM `identityServer.getProperty` missing ESV behavior (verified 2026-07-22)

`identityServer.getProperty("esv.some.variable")` **does not throw** when the
ESV/property does not exist. It returns JavaScript `null`. Supplying the
optional second argument returns that string instead:

```javascript
var absent = identityServer.getProperty(
  "esv.aicedit.definitely.nonexistent.20260722",
);
// absent === null

var fallback = identityServer.getProperty(
  "esv.aicedit.definitely.nonexistent.20260722",
  "aicedit-fallback-value",
);
// fallback === "aicedit-fallback-value"
```

Live probe: a temporary scripted IDM endpoint invoked both calls, returning
`{type:"object", value:null}` for the first (Rhino reports `typeof null` as
`"object"`) and `{type:"string", value:"aicedit-fallback-value"}` for the
second. It was deleted after verification. Use a default for optional ESVs;
otherwise explicitly guard for `null`.

### IDM endpoint engine — syntax (verified 2026-06-04)

The IDM script engine is **newer than AM's Rhino 1.7.14** — a source that fails
to compile makes the endpoint un-routable (404 on invoke; reverting to `var`
restores 200), which is how each row below was checked:

| Feature                               | IDM endpoint     | AM Rhino 1.7.14 (contrast)   |
| ------------------------------------- | ---------------- | ---------------------------- |
| `var`                                 | ✅               | ✅                           |
| `let` (any scope)                     | ✅ works         | ❌ parse error               |
| `const` top-level / in-function       | ✅ works         | ⚠️ top-level reads undefined |
| arrow fns, template literals          | ✅               | ✅                           |
| object shorthand, destructuring       | ✅ works         | ❌ parse error               |
| default parameters                    | ❌ compile-fails | ❌ parse error               |
| `const` in `for`/`for-of` initializer | ❌ compile-fails | ❌ parse error               |

Added 2026-07-30: the IDM engine also has the **ES2015 global objects** AM lacks
entirely (`Map`, `Set`, `WeakMap`, `WeakSet`, `Symbol`, `Promise` — but not
`Proxy`/`Reflect`). Full cross-engine table and verified method surface in the
ES2015-globals section above. Unlike the syntax rows, these are runtime presence
checks, so a missing one fails at the point of use rather than making the
endpoint un-routable.

For IDM endpoints, ESLint bans **default parameters** and **`const` in a loop
initializer** — NOT general `let`/`const`/shorthand/destructuring. Schedule
scripts have the additional loop-body restriction below.

### IDM schedule engine — syntax (verified 2026-07-15)

A disabled throwaway schedule was invoked synchronously with
`POST /openidm/scheduler/job/aicedit-idm-modern-syntax-probe?_action=trigger`.
It successfully evaluated root-level `const` and `let`, constructed and queried
a `Set`, used a template literal, and wrote the interpolated result
`root:2:2:true` through `openidm.create`. The temporary managed-object record
and schedule were deleted after the probe.

**Schedule-specific loop-body exception.** A follow-up live probe on 2026-07-15
showed that `const` declared inside a schedule loop body parses but silently
terminates the loop after its first iteration (created sum 0; expected 3). That
follow-up also live-verified `Set.add()`, producing a three-element set.
`for (let ...)` without a loop-body `const` completed correctly. Schedule
linting and generated source must therefore use `let` for every binding declared
in a `for`/`while`/`do-while` body or nested repeated block. Root-level
immutable bindings remain safe as `const`.

### IDM has no Java class shutter (verified 2026-09-10)

AM enforces a per-context Java allow-list — the section above measures where
that boundary sits, and it moves between contexts. **IDM has no such list.**
`GET /openidm/config/script` declares an `ECMAScript` block, a `Groovy` block
and a set of source directories, and nothing resembling AM's `allowLists`. So
the boundary in an IDM script is the JVM's, not a configured one, and a class
being absent from the types below means nobody has probed it — not that it is
blocked.

Measured on JDK **21.0.12.1**, in two IDM script contexts: a throwaway
`endpoint/aicedit-securerandom-probe` (created and deleted) and
`POST /openidm/script?_action=eval`.

#### `java.security.SecureRandom` — reachable, with three silent traps

Typed in `idm/types/java.d.ts` (all IDM families) and in the TypeScript
endpoint project's `framework/java-globals.d.ts`. Every trap below is silent at
runtime, and each is a compile error in both workspaces.

| Trap                                 | What actually happens                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------- |
| `rng.nextBytes(jsArray)`             | **Fills nothing.** 20 runs, 20 unchanged; control on a real `byte[]` changed 20 of 20. |
| `String(rng.getAlgorithm()) === alg` | `getAlgorithm()` is a `java.lang.String`, so `alg === "NativePRNG"` is always false.   |
| `rng.nextLong()`                     | Lossy in 100 of 100 draws — every value exceeded `Number.MAX_SAFE_INTEGER`.            |

`nextBytes` is the one that matters most: Rhino converts a JS array to a fresh
Java `byte[]`, fills that, and discards it. The only thing it fills is a real
`byte[]`, and the sole way to make one on this engine is reflection:

```js
var bytes = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 32);
new java.security.SecureRandom().nextBytes(bytes);
```

Measured behaviour:

| Call                                                   | Result                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------ |
| `new SecureRandom()`                                   | algorithm `NativePRNG`, provider `SUN`                       |
| `getInstance("SHA1PRNG" \| "NativePRNG" \| "DRBG")`    | all three resolve                                            |
| `getInstanceStrong()`                                  | `NativePRNGBlocking` — reads `/dev/random` and **can block** |
| `nextInt()` / `nextInt(bound)`                         | exact; `bound <= 0` throws `IllegalArgumentException`        |
| `nextInt(origin, bound)`                               | present (JDK 17+); measured 10..19 for `nextInt(10, 20)`     |
| `nextDouble()` / `nextBoolean()` / `nextGaussian()`    | exact                                                        |
| `nextBytes(byte[])` / `generateSeed(n)` / `getSeed(n)` | signed elements (`-128..127`)                                |
| `setSeed(long)` / `setSeed(byte[])`                    | accepted; supplements the seed, does not replace it          |

`getInstanceStrong()` is the one to avoid in a request path: it is a blocking
entropy source with no timeout the script controls. `new SecureRandom()` is
non-blocking.

Also reachable in the same probe, **not yet typed**: `java.lang.String`,
`java.lang.reflect.Array`, `java.lang.Byte`, `java.security.MessageDigest`,
`java.util.UUID.randomUUID`, `java.util.Base64`. Contrast the AM table above,
where `MessageDigest` and most of `java.util` are hidden.

#### Probe IDM with `script?_action=eval`, not a throwaway endpoint

`docs/api/11-idm-endpoints.md` records `?_action=eval` as the half of that
resource which **runs** the script rather than only parsing it. That makes it
the cheapest IDM probe channel available — it returns the script's value and
creates nothing, so there is no object to remember to delete. The
`getAlgorithm()` and `nextInt(origin, bound)` rows above were measured with it.

```bash
curl -sS -X POST "$TENANT_BASE_URL/openidm/script?_action=eval" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"text/javascript","source":"(function(){ return 1 + 1; })();"}'
```

Reach for a throwaway endpoint only when the question needs `request` or
`context`, which `eval` does not provide.

## Open items still requiring runtime probes

Resolved 2026-06-03 (next-gen scripted decision): all syntax rows above; binding
_presence_ (typeof). Resolved 2026-06-04: legacy (`evaluatorVersion: 1.0`)
binding _presence_ (see the legacy section above; the tester now takes
`EVALUATOR_VERSION`). Still open:

1. Binding _shapes_ (not just presence): `logger` method names + slf4j-style
   `{}` placeholder formatting; `openidm` call return shapes. Presence is
   verified; exact shapes still lean on docs. **Partially resolved 2026-07-30**
   for `httpClient.send(...).get()`: `ok`, `status`, `statusText` and `text()`
   are runtime-verified (`fixtures/httpclient-body-coercion.script.js`), as is
   the request-side body serializer (see the section above). `json()` and the
   `headers` shape are still unverified.
2. ~~`require()` of a real library from a next-gen scripted decision~~ RESOLVED
   — end-to-end library imports are verified from a next-gen scripted decision
   (2026-07-13/14 rows above) and from next-gen access-token modification
   (2026-07-29 section above), plus **validate scope, evaluate scope and
   may-act** in the follow-up probe the same day. Still unprobed: OIDC claims,
   DCR, SAML mappers/adapters (all typed, all given the library alias on the
   family rule — inference, not probe);
   `OAUTH2_AUTHORIZE_ENDPOINT_DATA_PROVIDER_NEXT_GEN` (needs a resource-owner
   session); and `OAUTH2_SCRIPTED_JWT_ISSUER_NEXT_GEN` (no config hook exists in
   AIC — unreachable, not merely unprobed).
3. IDM **schedule** scripts: binding shapes other than the now-verified
   `openidm.create`; modern syntax is verified above. Schedules can be probed
   synchronously with the scheduler `trigger` action documented in
   `docs/api/11-idm-endpoints.md`.
4. **Exact `callbacksBuilder` / `utils` argument sets.** RESOLVED (2026-06-04).
   The tenant owner extracted the script editor's authoritative binding metadata
   — saved at `docs/api/bindings/scripted-decision-next.json` (the
   `SCRIPTED_DECISION_NODE` next-gen binding surface: 25 bindings, every method
   with named params + types + overloads + the Java allow-list). All of it is
   now typed from that source: `callbacksBuilder` (every overload), `utils`
   (base64/base64url/crypto incl. full `subtle`, types), `action` (full
   chainable surface), `openidm` (CRUDPAQ + overloads), `nodeState` (incl.
   `isDefined`/`remove`/`keys`), `callbacks` getters, enriched `secrets`, and
   previously-missing bindings: `samlApplication`, `oauthApplication`,
   `jwtAssertion`, `jwtValidator`, `policy`, `journey`, `cacheManager`,
   `cookieName`. (Corrected guesses:
   `suspendedTextOutputCallback(messageType, message)`; `utils.crypto` has no
   `randomValues`.) The metadata only covers `evaluatorVersion 2.0`; the
   equivalent legacy dump would let us tighten the legacy leaf the same way.

   **Refreshed 2026-09-29** from a fresh console export of the same context.
   It now lists **27** bindings. Everything else is reordering; the members
   that are new since 2026-06-04 are:

   - `emailService` — `send(to, subject, body)` and
     `send(to, subject, body, mimeType)`.
   - `systemEnv` — `getProperty(name)`, `getProperty(name, defaultValue)`, and
     `getProperty(name, defaultValue, returnType)` with `returnType` typed both
     `object` and `string`. It was already present at runtime (typeof probe);
     the metadata now lists it.
   - `callbacksBuilder.radioChoiceCallback(prompt, choices, defaultChoice)`,
     three overloads.
   - `idRepository.createUser(userName, password)` and
     `createUser(userName, password, attributes)` — previously only on
     `OAUTH2_JWT_ISSUER`.
   - `policy.evaluateTree(subject, application, resourceName, environment)`.
   - `utils.crypto.checkBcrypt(bcryptString, password)` → boolean.

   Nothing was removed, and the Java allow-list is unchanged. This is
   metadata, not a measurement: what each new member does at runtime is
   recorded where a probe measured it — every member, new and old, in
   "Next-gen scripted decision: every binding member" above.

   Source: the script-context endpoint `GET /am/json/{realm}/contexts/{ID}` (see
   `docs/api/13-script-contexts.md`). It exposes the same metadata for any
   context **once upgraded to next-gen** — 9 have it today (artifacts in
   `docs/api/bindings/`). Legacy-only contexts (plain OIDC claims, most OAuth2,
   policy condition, SAML adapters/attr-mapper, config provider) return 0
   bindings until upgraded.

5. **`httpClient` auth.** Verified (user, 2026-06-04): next-gen `httpClient`
   ignores a directly-set `Authorization` header — use `HttpOptions.token`, sent
   as `Authorization: Bearer <token>`. **Open: Basic auth delivery.** The Basic
   credential itself is built with `utils.base64.encode("user:pass")` (per a
   script-bindings doc example), but how it's _delivered_ in next-gen is unknown
   (the header is ignored; `token` is Bearer-only). Investigate, then type it.
