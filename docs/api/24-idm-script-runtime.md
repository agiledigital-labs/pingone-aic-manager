# IDM script runtime

## Purpose

What an IDM script observes at runtime: the Rhino engine configuration, how
`openidm.*` results look to a script, the managed-object hook order and
bindings, and what custom endpoints do with return values and throws. This is
the ground truth for the local tenant emulator in `packages/rhino-local`, which
must reproduce it. Binding _presence_ per context is in
`12-script-bindings-matrix.md`; this file is about _behaviour_.

## Authentication

Service-account bearer with `fr:idm:*`. Every row was measured with
`POST /openidm/script?_action=eval` (see `12-script-bindings-matrix.md`, "Probe
IDM with `script?_action=eval`"), a throwaway `config/endpoint/zzemu-probe`, or
`scripts/experiment-managed-lifecycle-trace.sh`.

**Never serialise `context` in a probe.** `String(context)` and
`JSON.stringify(context)` include the oauth2 context's `token` and the AM
`sessionToken` of the caller, in clear, and the capture redactor does not
recognise a JWE. Read the fields you need by name (see `10-managed-objects.md`,
"Caller identity through a custom endpoint").

## Verified against

Sandbox tenant, IDM bundles `9.0.0-20261019…`, **2026-11-02** (spawn addition: orchestrator-supplied p20 evidence; other rows retain their earlier measurements).

## Engine configuration

Read from inside a script: IDM has no class shutter, so
`org.mozilla.javascript.Context.getCurrentContext()` is reachable.

| Property                    | IDM                                                                                                                                                                                                                                                                                                                                                                                                           | AM, for contrast (`packages/rhino-local/java/AmContextFactory.java`) |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Rhino                       | the Rhino bundled with IDM, upstream **1.7.14.1** (`getImplementationVersion()` reports `Rhino Snapshot`)                                                                                                                                                                                                                                                                                                     | 1.7.14.1                                                             |
| Language version            | 200 (`VERSION_ES6`)                                                                                                                                                                                                                                                                                                                                                                                           | per context                                                          |
| Optimisation level          | **9** — scripts are compiled, not interpreted                                                                                                                                                                                                                                                                                                                                                                 | -1 (interpreted)                                                     |
| Instruction observer        | threshold 0 — no script timeout                                                                                                                                                                                                                                                                                                                                                                               | every 1,000 instructions                                             |
| Context factory             | plain `ContextFactory`; `hasFeature` true for 3, 5, 6, 14, 16, 20 only; 21 (Java map access) false; 22 throws                                                                                                                                                                                                                                                                                                 | custom; 21 true                                                      |
| `spawn(fn)` child           | Orchestrator sandbox probe **p20**, **2026-11-02**: language **200**, optimisation **9**, observer threshold **0**, plain `org.mozilla.javascript.ContextFactory`, features **13/21 false**, identical to parent; `eval("let v=42;v")` returns **42**, `typeof openidm` is **"object"**, parent `var` closure visible. A throwing child dies; `join(5000)` returns normally, exception not visible to parent. | Not measured                                                         |
| Max interpreter stack depth | `Integer.MAX_VALUE`                                                                                                                                                                                                                                                                                                                                                                                           | 10000                                                                |
| Wrap factory                | plain; `isJavaPrimitiveWrap()` true                                                                                                                                                                                                                                                                                                                                                                           |                                                                      |
| JVM                         | JDK 21.0.12.1, `Etc/UTC`, default locale `en`                                                                                                                                                                                                                                                                                                                                                                 | Temurin 25, `Etc/UTC`, `en-US`                                       |

The `(<hash>:script-reg-svc#13)` suffix on an engine error's message names the
compiled script, not a source file.

### The global scope

- Rhino's **shell `Global`**: `readFile`, `runCommand`, `spawn`, `sync`,
  `readUrl`, `defineClass`, `serialize`, `quit`, `load`, `loadClass`, `print`,
  `version`, `help`, `gc`, `seal`, `toint32` are all functions. `sleep` is
  undefined. `atob`/`btoa` work (`btoa("hi") === "aGk="`), `secureRandom` is an
  object.
- Its prototype is IDM's deferred-binding scope. **`for (p in this)` at top
  level fails the whole request with a 500 that `try`/`catch` cannot catch**
  (`UnsupportedOperationException: There is no way know all the bound ids…`).
  The same holds inside a managed hook, where it also rolls the write back
  (`10-managed-objects.md`).
- `json` and `util` are undefined; `org` is a Java package object.

## How results look to a script

`openidm.read`, `openidm.query`, `openidm.hash`, `openidm.encrypt` return a
**`ScriptableMap`**: a Java-backed object, not a `NativeObject`.

| Probe on a `ScriptableMap` `r`                           | Result                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------- |
| `Object.prototype.toString.call(r)`                      | `[object ScriptableMap]`                                             |
| `Object.getPrototypeOf(r) === Object.prototype`          | `true`; `r instanceof Object`, `r.constructor === Object` too        |
| `Object.keys(r)`, `for…in`, `"k" in r`, `hasOwnProperty` | all work                                                             |
| `Object.getOwnPropertyNames(r)`                          | **empty**                                                            |
| `Object.getOwnPropertyDescriptor(r, "_id")`              | `undefined`                                                          |
| `String(r)`                                              | pretty-printed JSON text (`{ "objects": [ …`), not `[object Object]` |
| `r.o = {b:1, a:2, c:3, zz:4, aa:5}; Object.keys(r.o)`    | `zz,aa,a,b,c` — the assigned object became a `HashMap`               |
| `r.o === r.o` after that assignment                      | `true`                                                               |
| `r.x = Infinity`                                         | reads back as `9223372036854775807` (`Long.MAX_VALUE`)               |
| `r.y = -0`, `r.w = NaN`                                  | `0`, `NaN`                                                           |
| `delete r.k`                                             | works                                                                |

Lists inside a result (`r.objects`, `q.result`) report as arrays —
`Array.isArray` true, `[object Array]`, `map`/`forEach`/`filter`/`indexOf`
present, `Object.keys` gives `"0","1",…` — but they are **not** native arrays:

| Probe                      | Result                                                                   |
| -------------------------- | ------------------------------------------------------------------------ |
| `JSON.stringify(q.result)` | **`{"0":{…},"1":{…}}`** — an object, not `[…]`                           |
| `JSON.stringify(q)`        | `"result":[…]` — an array when stringified as a member                   |
| `String(q.result)`         | pretty-printed JSON array text                                           |
| `r.t = [1, null, 3]`       | `length` 3, **`1 in r.t` false**, `map` visits all three (`v1,vnull,v3`) |

A 2026-11-14 endpoint probe (deleted afterwards; config and route both 404)
re-checked `q.result` for a two-record page and for a filter that matches
nothing, plus `roles` on a read (one reference, and none) and `members` on
the role (one). All five agreed with a JS array literal in the same script:
`map` and `some` are functions, `map === Array.prototype.map`, `size` and
`get` are `"undefined"`, and `[].concat(v)` is a real array of the elements.
`JSON.stringify(v)` still begins with `{` for every one of those lists,
including the empty ones; the literal begins with `[`. The full table is in
`12-script-bindings-matrix.md` (`openidm.query` result and has-many arrays —
IDM).

Scalars convert to JS primitives: strings `typeof "string"` (not
`java.lang.String`), numbers `number`, booleans `boolean`.

### `openidm.*` call forms

| Call                                                       | Result                                                                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `openidm.read(missingId)`, `openidm.read("unrouted/path")` | `null`, no throw                                                                                                                                       |
| `openidm.read(5)`                                          | throws `JavaException: java.lang.NoSuchMethodException: Method not found read(Integer)`                                                                |
| `openidm.delete(id)` (one argument)                        | throws `NoSuchMethodException: Method not found delete(String)` — pass the revision (`null`) explicitly                                                |
| `openidm.delete(missingId, null)`                          | throws `JavaException: org.forgerock.json.resource.NotFoundException: …`                                                                               |
| `openidm.action(res, name, {}, null)`                      | throws `NoSuchMethodException: Method not found action(String,String,HashMap,null)` — omit the null instead                                            |
| `openidm.action("managed/<obj>", "unknown", {})`           | `BadRequestException: Expecting String containing one of: patch triggerSyncCheck updateLastSync`                                                       |
| `openidm.query(res, {})`                                   | `BadRequestException: Only one of [_queryId, _queryExpression, _queryFilter] is supported; multiple detected`                                          |
| `openidm.query(res, {…}, function (row) {…})`              | the function is called once per row; the result has **no** `result` or `resultCount` keys                                                              |
| `openidm.query(res, openidm.read, {…})`                    | a function argument that is not last is dropped; this behaves as `query(res, {…})`                                                                     |
| `openidm.query(res, params, ["_id"], fn)`                  | works; see [below](#openidmquery-fields-argument-verified-2026-12-27) (an earlier version of this row said it was refused)                             |
| `_queryExpression` on a DS-backed repo                     | `NotSupportedException: Query Expressions are not supported when using DS as the repo`                                                                 |
| `openidm.parseFilter('/a eq "b" and /c pr')`               | `{"subfilters":[{"field":"/a","value":"b","operator":"eq"},{"field":"/c","operator":"pr"}],"operator":"and"}`; `!` is `{"subfilter":…,"operator":"!"}` |
| `openidm.hash("x", "SHA-256")`                             | a `ScriptableMap` with one key, `$crypto`; `isHashed` true; `matches("x", h)` true                                                                     |
| `openidm.encrypt("x", null, "idm.password.encryption")`    | `{$crypto: …}`; `isEncrypted` true; `decrypt` gives `"x"`                                                                                              |
| `String(openidm.read)`                                     | throws `InternalError: Primitive type expected (had …ScriptableFunction instead)`                                                                      |

A failed call throws a Rhino `JavaException`: `e.name` is `"JavaException"`,
`e.message` is `"<exception class>: <message>"`, `Object.keys(e)` is
`fileName,lineNumber`, and `e.javaException` is the CREST exception —
`getCode()` gives the status (e.g. 403) and `getDetail()` holds the detail (e.g. a
policy failure's `failedPolicyRequirements`).

#### `openidm.query` fields argument (verified 2026-12-27)

`openidm.query(res, params, fields, fn)` and `query(res, params, fields)` accept an array of
field names. `null` and `[]` mean every field. A string, an object or a number is
`NoSuchMethodException: Method not found query(String,HashMap,<type>)`. `openidm.read(id, null,
"_id")` fails the same way.

#### `e.javaException` (verified 2026-12-27)

| Call                        | Result                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `getMessage()`, `.message`  | the message without the class name                                                               |
| `toString()`                | `<class>: <message>`, the same as `e.message`                                                    |
| `getReason()`, `getCode()`  | the HTTP reason and status                                                                       |
| `getDetail()`               | a `JsonValue`, never `null`: see [below](#the-detail-of-ejavaexception-verified-2026-12-30)      |
| `getCause()`                | the exception it wraps, or `null`: see [below](#the-cause-of-ejavaexception-verified-2026-12-29) |
| `toJsonValue()`             | `{code, reason, message}`, plus `detail` (`{  }` when empty) and `cause: {message}` when set     |
| `includeCauseInJsonValue()` | the exception itself                                                                             |
| `isServerError()`           | `true` from 500 up, `false` below (200, 400 to 429, 500 to 504 tried, 2026-12-30)                |

#### The detail of `e.javaException` (verified 2026-12-30)

`j.getDetail()` is **never `null`**. It is an `org.forgerock.json.JsonValue`, a Java object that holds the
detail, and that may hold null. So `if (j.getDetail())` is always true, and a plain member read finds
nothing. Read in a custom endpoint, with `d = j.getDetail()` for a thrown
`detail: {a: 1, s: "x", f: false, h: 1.5, b: {c: "x"}, l: [1, "y"]}`:

| Expression                                                           | Result                                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `d.a`, `d["a"]`, `d.asMap().a`, `d.getObject().a`, `j.detail.a`      | `undefined`; `"a" in d` is `false`                                                       |
| `d.get("a").asInteger()`, `d.get("b").get("c").asString()`           | `1`, `x`: how to read a member                                                           |
| `JSON.parse(String(d))`                                              | the detail as a plain object                                                             |
| `String(d)`, `d.toString()`                                          | one line: `{ "a": 1, … "l": [ 1, "y" ] }`; empty ones are `{  }` and `[  ]`              |
| `JSON.stringify(d)`                                                  | that text, quoted, whatever the detail holds (a `toJSON` member included)                |
| `JSON.stringify(d.getObject())`, `JSON.stringify(d.asMap())`         | ordinary JSON                                                                            |
| `d.get("zz")`, an index past the end, any `get` below those          | a `JsonValue` that holds null                                                            |
| `d.get("l").get(1)`, `.get("1")`, `.get("01")`, `.get(1.5)`          | the second element                                                                       |
| `d.get("l").get(-1)`                                                 | throws `/detail/l: List index out of range: -1`                                          |
| `d.get("h").asInteger()`, `d.get("a").asDouble()`                    | `1`, `1.0`                                                                               |
| `d.get("s").asInteger()`, and every other `as…` of another type      | throws `/detail/s: Expecting a java.lang.Number but got java.lang.String`                |
| `d.isDefined("a")`, `d.isDefined("zz")`, `d.get("l").isDefined("0")` | `true`, `false`, `true`                                                                  |
| `d.size()`, `d.get("l").keys()`, `d.get("s").keys()`                 | the number of members, `[0, 1]`, `[]`                                                    |
| `j.getDetail() === d`, `d.get("a") === d.get("a")`                   | `true`, `false`                                                                          |
| `d.get("a") == 1`, `d.get("a") + 1`                                  | `true`, `"11"`                                                                           |
| `Object.keys(d)`, `for…in`                                           | the Java members, not the detail's                                                       |
| `d.zz = 1`                                                           | `InternalError: Java class "org.forgerock.json.JsonValue" has no public instance field…` |

- **What `asString()` gives is a Java string**: compare it with `==` or `String(…)`. A `false` from
  `asBoolean()` is a Java object too, so it is truthy: write `asBoolean() == true`.
- What a wrong type throws is a `JavaException` whose class is `org.forgerock.json.JsonValueException`, with no
  `getCode` and a `null` cause. The types it asks for are `java.lang.Boolean`, `Number` and `String`,
  `java.util.List` and `Map`; the ones it names are `java.lang.String`, `Long`, `Boolean`,
  `java.util.HashMap` and `ArrayList`.
- **No detail is a `JsonValue` that holds null** (a failed `delete`, or a hook's throw without one): `isNull()` is
  `true`, it prints `null`, `getObject()` and every `as…` are `null`, the other `is…` are `false`, `size()` is 0.
  An endpoint's throw without a detail, or with `detail: null`, holds an empty map, so `isNull()` is
  `false`. That map is a `java.util.LinkedHashMap`, and a refusal names `/`; a thrown `detail: {}` is a
  `java.util.HashMap` at `/detail`.
- A string, a number, a boolean or an array for a `detail` is kept as it is, in the REST body too.
- `isNull`, `isMap`, `isList`, `isString`, `isNumber`, `isBoolean`, `notNull`, `map`, `list`, `string`, `number`,
  `boolean`, `null` and `object` read as properties also work. A policy failure's
  `d.get("failedPolicyRequirements").get(0).get("property").asString()` is the property's name.

#### The class of `e.javaException` (verified 2026-12-29)

Read on a `NotFoundException` and a `PreconditionFailedException`, in a custom endpoint:

| Expression, with `j = e.javaException`                                                                  | Result                                                                |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `j.getClass().getName()`, `j.getClass().name`, `j["class"].name`, `getTypeName()`, `getCanonicalName()` | `org.forgerock.json.resource.<Class>`, a Java string                  |
| `j.getClass().getSimpleName()`, `.simpleName`                                                           | `<Class>`                                                             |
| `String(j.getClass())`, `j.getClass().toString()`                                                       | `class org.forgerock.json.resource.<Class>`                           |
| `j.getClass().getPackage().getName()`                                                                   | `org.forgerock.json.resource`                                         |
| `j.getClass().getSuperclass().getName()`                                                                | `org.forgerock.json.resource.ResourceException`                       |
| `j.getClass() === j.getClass()`, `j.getClass().isInstance(j)`                                           | `true`                                                                |
| `j.getClass().nope`                                                                                     | `undefined`                                                           |
| `j.getClass(1)`                                                                                         | `InternalError: Can't find method java.lang.Object.getClass(number).` |

**Compare the name with `==` or `String(…)`, never `===` or `switch`**: a Java string is an
object, so `getName() === "org.forgerock…"` is `false` and a `switch` on it misses.
`endsWith`, `indexOf` and `match` work on it, and `length` is a method.
`docs/api/10` ("Errors of a missing, taken or changed record") says which class each
conflict throws.

#### The cause of `e.javaException` (verified 2026-12-29)

`j.getCause` is on every `e.javaException`: `typeof` is `"function"`, and `j.cause` is
`j.getCause()`. An argument is `InternalError: Can't find method
java.lang.Throwable.getCause(number).` Read in a custom endpoint, on `alpha_user` and on a
custom type:

| The call that failed                                                               | Class of the cause                                                              |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| delete, patch or update of a record that is not there, a lost delete race included | `org.forgerock.opendj.ldap.EntryNotFoundException`                              |
| delete with a revision the record no longer has                                    | `org.forgerock.opendj.ldap.AssertionFailureException`                           |
| create on an id that is taken                                                      | `org.forgerock.opendj.ldap.ConstraintViolationException`                        |
| **patch or update** with a revision the record no longer has                       | none: `null`                                                                    |
| a query filter that does not parse                                                 | none: `null`                                                                    |
| a patch that policy refuses                                                        | none: `null`                                                                    |
| an action a record does not have (`Action zznope is not supported.`)               | none: `null`                                                                    |
| a create that policy refuses                                                       | `org.forgerock.openidm.script.ScriptThrownException`, message `[object Object]` |
| a patch with an unknown `operation`                                                | `java.lang.IllegalArgumentException`, message `Invalid patch operation type zz` |

Added 2026-12-30:

| The call that failed                                                                      | Cause                                                             |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| a managed type, an endpoint or a route that does not exist (404 `Resource '…' not found`) | none: `null`                                                      |
| a query with no selector, or with two (400)                                               | none: `null`                                                      |
| `_queryExpression` (**501** `NotSupportedException`)                                      | none: `null`                                                      |
| an action a **type** does not have (400 `Expecting String containing one of: …`)          | `java.lang.IllegalArgumentException`, with the same message       |
| an endpoint or hook that threw                                                            | [What a script throws](#what-a-script-throws-verified-2026-12-30) |

All but the last have a detail that holds null. A record action is refused as unknown before the record is
looked for: on an id that is not there it is still the 400.

So a 412 alone does not have a cause: test `getCause() !== null` before reading it. The three
directory exceptions repeat the message of the exception that wraps them, `toString()` gives that
message without a class name, their superclass is `org.forgerock.opendj.ldap.LdapException`, and
their own `getCause()` is `null`. They have no `getCode()` or `getDetail()`. The cause of a refused
create has the superclass `javax.script.ScriptException` and a cause itself,
`org.mozilla.javascript.JavaScriptException`, whose message is
`[object Object] (/opt/openidm/bin/defaults/script/policyFilter.js#69)` and whose own cause is `null`.
The superclass of the unknown operation's is `java.lang.RuntimeException`, and its cause `null`.
That patch's own message is `The request could not be processed because the provided content is not a
valid JSON patch.`

The refused create's cause prints as
`…ScriptThrownException: [object Object] {code=403, detail={…}, message=Policy validation failed}`.

#### What a script throws (verified 2026-12-30)

A script calls an endpoint, or writes a record whose hook runs, and that script throws. Read with a
throwaway endpoint, through `action`, `create`, `read`, `query`, `update`, `patch` and `delete` (all the
same), and with a throwaway managed type whose `onCreate`, `onUpdate`, `onDelete`, `onRead`, `onValidate`,
`postCreate`, `postUpdate` and `postDelete` threw. For
`throw { code: 500, message: "Internal Service Error" }`, with `j = e.javaException` and `c = j.getCause()`:

| Expression                          | Result                                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `j.getClass().getName()`            | `org.forgerock.json.resource.InternalServerErrorException`                                                       |
| `j.getMessage()`                    | `Internal Service Error`                                                                                         |
| `j.getDetail()`                     | holds `{  }` from an endpoint, null from a hook                                                                  |
| `c.getClass().getName()`            | `org.forgerock.openidm.script.ScriptThrownException` (superclass `javax.script.ScriptException`)                 |
| `c.getMessage()`                    | `[object Object]`                                                                                                |
| `c.toString()`                      | `org.forgerock.openidm.script.ScriptThrownException: [object Object] {code=500, message=Internal Service Error}` |
| `c.getCause().getClass().getName()` | `org.mozilla.javascript.JavaScriptException` (superclass `org.mozilla.javascript.RhinoException`)                |
| `c.getCause().getMessage()`         | `[object Object] (<hash>:<script>#<line>)`                                                                       |
| `c.getCause().getCause()`           | `null`                                                                                                           |

- **The cause is the same whatever the code**, and does not repeat the thrown message: only `c.toString()`
  shows it, among the thrown members. `c` has `getValue()`; it has no `getCode()` or `getDetail()`.
- `<hash>` is the SHA-1 of the script's source followed by `text/javascript`. `<script>` is
  `org.forgerock.openidm.customendpoint` for every endpoint, `managed:<type>:<hook>`, or
  `schema:<property>:<hook>`.
- **A thrown `detail`** is what `j.getDetail()` holds, the REST body's `detail`, and one more member in
  `c.toString()`. Nothing else changes. Without a `code` it is only the last of these: the error is a 500
  whose detail is `{  }` (read from an endpoint).
- AIC reads `code`, `message` and `detail` from the thrown value as converted to Java. A hidden
  (`enumerable: false`) or inherited member is not there, and a getter runs once. The engine reads an
  `Error`'s `message` once before that, as it is thrown: a getter that counts gives `m1` in the cause's text and
  `m2` in `j.getMessage()`. A `toString` runs once, then too; one that throws gives `[object Object]`.
- The members print in Java's hash order, not the script's: `{code=500, detail={a=1, b=x}, message=m}`.
  Functions and dates print as `{}`, and `undefined` as `null`.
- `openidm.read` of an endpoint whose script throws a 404 returns `null`, as for a missing record; so does a
  read of a record whose `onRead` throws one. An `onRead` that throws while a query runs does not fail the query.

The class goes by the code:

| Code                    | Class                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 400, 403, 404, 409, 412 | `BadRequestException`, `ForbiddenException`, `NotFoundException`, `ConflictException`, `PreconditionFailedException` |
| 500, 501                | `InternalServerErrorException`, `NotSupportedException`                                                              |
| 503                     | `ServiceUnavailableException`, whose superclass is `RetryableException`                                              |
| 504                     | `RetryableException`                                                                                                 |
| 401, 405, 410, 502      | `PermanentException`                                                                                                 |
| 0, 200, 299, 418, 429   | `UncategorizedException` (a thrown 200 is still caught by the calling script)                                        |

Superclasses, as `getSuperclass().getName()` gives them: `JsonValueException` has `org.forgerock.json.JsonException`;
`EcmaError` and `JavaScriptException` have `org.mozilla.javascript.RhinoException`; `javax.script.ScriptException` has
`java.lang.Exception`; `IllegalArgumentException` has `java.lang.RuntimeException`;
`NoSuchMethodException` has `java.lang.ReflectiveOperationException`; `ArrayIndexOutOfBoundsException` has
`java.lang.IndexOutOfBoundsException`.

Of the classes in the table, each but `ServiceUnavailableException` has `ResourceException` for its superclass, and
`j.getClass().getSuperclass().isInstance(j)` is `true` for all of them.

What else a script may throw. `Internal Server Error` is the hook's message whenever the throw gives none:

| Throw                                      | From an endpoint                         | From a hook                              | `c.toString()` after the class                                        |
| ------------------------------------------ | ---------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------- |
| `{code: 400}`                              | 400 `[object Object]`                    | 400 `Internal Server Error`              | `[object Object] {code=400}`                                          |
| `{code: 400.5, message: "m"}`              | 400 `m`                                  | not read                                 | `[object Object] {code=400.5, message=m}`                             |
| `{message: "m"}`                           | 500 `[object Object]`                    | 500 `Internal Server Error`              | `[object Object] {message=m}`                                         |
| `"text"`, `7`, `[1, "a"]`                  | 500 `text`, `7`, `1,a`                   | 500 `Internal Server Error`              | `text text`, `7 7`, `1,a [1, a]`                                      |
| `null`                                     | 500 `null`                               | 500 `Internal Server Error`              | `null`                                                                |
| `new Error("oops")`                        | 500 `Error: oops`                        | 500 `Internal Server Error`              | `Error: oops {}`                                                      |
| an `Error` given `code` 400 and a `detail` | 400 `Error: …`, that detail              | 400 `Internal Server Error`, that detail | `Error: … {…}`                                                        |
| `""`                                       | 500 `Index 0 out of bounds for length 0` | not read                                 | that message; its cause is `java.lang.ArrayIndexOutOfBoundsException` |

- **An error of the engine itself** (`null.x`) puts a `javax.script.ScriptException` between:
  `ScriptThrownException`, `ScriptException`, then `org.mozilla.javascript.EcmaError`.
- **A thrown member of the wrong type** is not a CREST exception to the caller, so `getCode` is absent:
  `{code: "404"}` is `org.forgerock.json.JsonValueException: /code: Expecting a java.lang.Number but got
java.lang.String`, and a `message` that is not a string names `/message` and `Integer`, `Long`, `Double`
  (`NaN` too), `Boolean`, `java.util.ArrayList` or `java.util.HashMap`. REST answers an empty 500. It wins over a
  `cause`. A string for `cause` beside a `code` is a `java.lang.ClassCastException`, on an `Error` too; without a `code` it is only
  printed.
- **A fraction in a `code`** is dropped. `NaN` is 0 and `Infinity` is -1, both `UncategorizedException`. For
  `NaN` REST answers an empty 500, also when it is a script below the endpoint that threw it (that case is assumed).

**A failure a script did not make** (a `delete` of a missing record, say), leaving that script:

| The script                             | What its caller catches                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| does not catch it                      | the same class, code and message. The cause is a `ScriptThrownException` that prints the message, then `{code=404, reason=Not Found, message=…}`; its own cause is `null` |
| `catch (e) { throw e; }`               | **a 500**: `JavaException: org.forgerock.json.resource.NotFoundException: …` from an endpoint, `Internal Server Error` from a hook                                        |
| `catch (e) { throw e.javaException; }` | the same class, code, message **and cause** as the first failure                                                                                                          |

So a script that wants to pass a failure on throws `e.javaException`, not `e`. A failure that has a detail
keeps it on the way out (read for a policy refusal, uncaught in an endpoint and in a hook). One that has
none gets `{  }` from an endpoint and still holds null from a hook.

A property's hooks differ. `onValidate` is always a 403 whose message is the thrown value as printed
above (`{code=500, message=m}`), with no cause and no detail. `onStore` and `onRetrieve` are a 500
`<property> <hook> script encountered exception` (`p onStore …`) with the causes above and no detail.

A Java string has `typeof` `"object"`. A member it lacks is absent (`"nope" in e.javaException`
is `false`).

### `logger`, `console`, `identityServer`

- `logger.info("v={}", {a:1})` works (slf4j placeholders).
  **`logger.info({a:1})` throws**
  `NoSuchMethodException: Method not found info(HashMap)` — a lone non-string
  argument has no overload.
- `console` has one key, `log`.
- `identityServer.getProperty(name, default)` returns the default for a missing
  property, of any type (`{a:1}` comes back as an object). A third argument must
  be a boolean: `getProperty(name, 1, "yes")` is `NoSuchMethodException`.

### `require` and the bundled libraries

`require("lib/lodash")` returns the bundled lodash. **Its exports object is
shared across scripts and requests**: a property set on it by one request was
visible to the next, until deleted.

#### `require` of lodash (verified 2026-12-27)

`_.VERSION` is `3.10.1`, with the same 223 exports and arities as npm's lodash 3.10.1.
`require("lib/lodash.js")` returns the same object. `require("lodash")` throws `Error: Module
"lodash" not found.`

## Managed-object hooks

Measured by `scripts/experiment-managed-lifecycle-trace.sh`. It installs a
throwaway type in which every hook records its phase and bindings, then drives
the requests below.

### Order

| Request                                                                  | Hooks, in order                                                                                                                                                              |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| create (`PUT …/id` with `If-None-Match: *`, or `?_action=create`)        | `onCreate` → property `onValidate` (each) → `onValidate` → property `onStore` (each, in schema order) → `onStore` → `postCreate` → `onSync`                                  |
| read                                                                     | `onRetrieve` → property `onRetrieve` (each) → `onRead`                                                                                                                       |
| read with `_fields=v`                                                    | `onRetrieve` → `onRead`; property `onRetrieve` of an unrequested field does not run                                                                                          |
| query                                                                    | **none**                                                                                                                                                                     |
| query with `executeOnRetrieve=true`                                      | `onRetrieve` → property `onRetrieve`, per row; **no `onRead`**                                                                                                               |
| `PUT` with `If-Match`                                                    | a full read (`onRetrieve` → property `onRetrieve` → `onRead`) → `onUpdate` → property `onValidate` → `onValidate` → property `onStore` → `onStore` → `postUpdate` → `onSync` |
| `PATCH`                                                                  | same as `PUT` with `If-Match`                                                                                                                                                |
| `PATCH` that changes nothing                                             | the read hooks only; no write, no `postUpdate`, no `onSync`                                                                                                                  |
| `PUT` to an existing id with **no** `If-Match` and no `_rev` in the body | the **whole create chain first** (`onCreate` → … → `onStore`), then the update chain (`onUpdate` → … → `onSync`). The create attempt's changes are discarded                 |
| create on an existing id with `If-None-Match: *`                         | the create chain through `onStore`, **then** `412 Entry Already Exists`                                                                                                      |
| delete                                                                   | `onDelete` → `postDelete` → `onSync`; the response is the deleted object                                                                                                     |
| custom action (`POST …/id?_action=<name>`)                               | a read (read hooks) → the action script → a second read; **the response is that second read; the script's return value is discarded**                                        |
| custom action on the collection                                          | `400 Expecting String containing one of: patch triggerSyncCheck updateLastSync`                                                                                              |

A `PUT` whose content equals the stored record answers 200, leaves `_rev` alone and runs no
read or update hook, whatever the header. With no `If-Match` it still runs `onCreate` first. `PUT` with `If-Match: *` ran no read hooks before `onUpdate` (both 2026-12-27).

`onSync` runs after every create, update and delete, with or without a sync
mapping. A `PUT` carrying `_rev` in its body takes the update path (the read
hooks run first), like `If-Match`.

### Bindings

| Hook                             | Bindings present                                                                       | Notes                                                                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `onCreate`                       | `object`, `oldObject` (null), `newObject`, `request`, `context`, `resourceName`        | `object` is the request content; `newObject` has the same keys. Mutating `object` persists                                                    |
| `onUpdate`                       | same                                                                                   | `object`/`newObject` are the new content, `oldObject` the stored record with `_id`/`_rev`. Mutating `object` persists                         |
| `onValidate`, `onStore`          | `object`, `value`, `request`, `context`, `resourceName`                                | no `oldObject`/`newObject`. Mutating `object` in `onStore` persists                                                                           |
| `postCreate`, `postUpdate`       | `object`, `oldObject`, `newObject`, `request`, `context`, `resourceName`               | `object` is the stored record including `_id`, `_rev`                                                                                         |
| `onRetrieve`, `onRead`           | `object`, `oldObject` (null), `newObject` (null), `request`, `context`, `resourceName` | mutating `object` changes the response                                                                                                        |
| `onDelete`                       | `object`, `oldObject`, `newObject` (null), …                                           | `object` and `oldObject` are the stored record                                                                                                |
| `postDelete`                     | `object` (**null**), `oldObject`, `newObject` (null), …                                |                                                                                                                                               |
| `onSync`                         | `object` (**null**), `oldObject`, `newObject`, …                                       | `oldObject` null on create; `newObject` null on delete                                                                                        |
| property `onStore`, `onRetrieve` | `property`, `propertyName`, `object`, `request`, `context`, `resourceName`             | **no `value`**. The script's completion value **replaces the property**, always: a script whose last statement has no value sets it to `null` |
| property `onValidate`            | `property`, `request`, `context`, `resourceName`                                       | **no `object`, no `value`, no `propertyName`**                                                                                                |
| custom action                    | (see the order table)                                                                  |                                                                                                                                               |

`object` and its siblings are `[object ScriptableMap]`; `request` is a
`Scriptable<Method>Request` (`request.method` is `create`, `read`, `update`,
`patch`, `delete`); `resourceName` is a Java object (`[object JavaObject]`)
whose `String()` is `managed/<obj>/<id>`.

Property hooks run on **every** write, including writes that do not touch the
property. A property `onStore` therefore sees the _stored_ value on a `PATCH` of
another field and is applied again: `"a"` stored as `"a-stored"` became
`"a-stored-stored"` after an unrelated `PATCH`. It also runs when the property
is absent, with `property === null`: a server-id create without the field stored
`"null-stored"`.

### Errors

| Thrown from                                                     | Response                                                                                                                |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `onCreate`: `throw {code: 418, message: "tea", detail: {a: 1}}` | `418`, `{"code":418,"reason":"Resource Exception","message":"tea","detail":{"a":1}}`; nothing stored, no later hook ran |
| `onCreate`: `throw new Error("plain error")`                    | `500`, message `Internal Server Error`                                                                                  |
| `onCreate`: `throw {code: 400}`                                 | `400`, message `Internal Server Error`, no `detail` (2026-12-30)                                                        |
| property `onStore`: any throw                                   | `500`, message `<property> onStore script encountered exception` (2026-12-30)                                           |
| property `onValidate`: `throw "bad pval"`                       | `403`, message `bad pval`                                                                                               |
| property `onValidate`: a `ReferenceError`                       | `403`, message `javax.script.ScriptException: ReferenceError: …`                                                        |

A property typed `string` whose value is `null` fails policy (`VALID_TYPE`,
`invalidType: "null"`) on the next write even with `nullable: true`; a property
`onStore` that returns nothing therefore poisons every later full-body `PUT`.

## Custom endpoints

Measured with a throwaway `config/endpoint/zzemu-probe`.

| Request                      | `request.method` | `request` keys                                    | `resourceName` / `request.resourcePath` |
| ---------------------------- | ---------------- | ------------------------------------------------- | --------------------------------------- |
| `GET endpoint/x`             | `read`           | `method,fields,resourcePath,additionalParameters` | `""`                                    |
| `GET endpoint/x/a/b`         | `read`           | same                                              | `"a/b"`                                 |
| `POST endpoint/x?_action=go` | `action`         | `+ action, content`                               | `""`                                    |
| `POST endpoint/x`            | `create`         | `+ content, newResourceId`                        | `""`                                    |
| `PUT endpoint/x/id1`         | **`create`**     | `+ content, newResourceId`                        | `""`                                    |
| `PATCH endpoint/x/id1`       | `patch`          | `+ patchOperations, revision`                     | `"id1"`                                 |
| `DELETE endpoint/x/id1`      | `delete`         | `+ revision`                                      | `"id1"`                                 |

`resourceName` is an object (`typeof`), `object` is undefined, and
`context.http.parameters` is an object.

| Script returns / throws                           | Response                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| an object, for read/create/patch/delete           | that object with `_id` set to the last path segment (`""` at the root); create is `201`           |
| an object, for an action                          | the object, no `_id`                                                                              |
| `null` or `undefined`, for read                   | `404 script returned null`                                                                        |
| `null`, for an action                             | `200`, body `null`                                                                                |
| `null`, for a query                               | `200`, empty `result`                                                                             |
| an object, for a query                            | `500 Script returned unexpected query result structure of type class java.util.HashMap`           |
| an array, for a query                             | the rows as `result`; a row with `id` and no `_id` gains `_id` (its `id` kept)                    |
| an array, string or number, for read              | `200` with a **truncated, invalid body** (`{"_id":""`)                                            |
| a nested value                                    | `Date` → `{}`, `NaN` → `"NaN"`, `Infinity` → `9223372036854775807`; `{b:1,a:2}` → `{"a":2,"b":1}` |
| `throw {code: 400}`                               | `400`, message `[object Object]`, `detail: {}`                                                    |
| `throw {code: 409, message: "…", detail: {k: 1}}` | `409` with that message and detail                                                                |
| `throw {code: "404"}`                             | `500` with an **empty body**                                                                      |
| `throw new Error("x")`                            | `500`, message `Error: x`, `detail: {}`                                                           |
| `throw "x"`                                       | `500`, message `x`, `detail: {}`                                                                  |

## Not yet measured

Unverified runtime hypotheses and open cases; none below was verified live:

- Stale-revision `PUT`/`PATCH` ordering: whether retrieval hooks run before the
  revision precondition is checked. The emulator retains pre-read-before-check
  ordering, consistent with the measured normal update sequence, and labels the
  stale extension assumed; this stale case has not been measured on the tenant.
- Object-level `onStore` sees encrypted/hashed property values, and its `value`
  binding is the copy taken before `onValidate`.
- A throw from `onSync` fails the request after the write has committed.
- `policyFilter.js` runs on an external `PUT`'s raw body before any hook;
  `PATCH` runs `policy.js` per patched property even for internal callers.
- Scheduled scripts receive `object` as the schedule's `invokeContext.input`.
