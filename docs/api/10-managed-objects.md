# 10 — IDM managed objects

Implemented in: `src/managed/`

## Purpose

"Managed objects" are IDM's domain entities: users, applications, roles,
assignments, etc. The schema is editable per-tenant (you can add fields, events,
scripts). Documented because journeys reference `managed/alpha_user` and
similar, and because we may need to expose schema/hook editing later.

## Authentication

Service-account bearer. Scope: `fr:idm:*`.

## Endpoints (tenant-global; **not** realm-scoped under `/realms/...`)

| Op                        | Method   | Path                                                | Notes                                                                                                                |
| ------------------------- | -------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Read schema (all)         | `GET`    | `/openidm/config/managed`                           | Returns `{ _id: "managed", objects: [...] }`.                                                                        |
| Replace schema            | `PUT`    | `/openidm/config/managed`                           | Whole-document replace of `{ _id: "managed", objects: [...] }`. Mutate via read-modify-write; 200 on success.        |
| Read repo mapping         | `GET`    | `/openidm/config/repo.ds`                           | Maps managed properties to DJ attributes.                                                                            |
| Read object instance      | `GET`    | `/openidm/managed/{type}/{id}`                      | Per-record. `{type}` e.g. `alpha_user`.                                                                              |
| List records              | `GET`    | `/openidm/managed/{type}?_queryFilter=true`         | CREST.                                                                                                               |
| Create (client-set `_id`) | `PUT`    | `/openidm/managed/{type}/{id}` + `If-None-Match: *` | Atomic create-if-absent. 201 on create (returns instance `_rev`); **412 "Entry Already Exists"** if the id is taken. |
| Delete instance           | `DELETE` | `/openidm/managed/{type}/{id}`                      | 200 on delete.                                                                                                       |

## Create-if-absent observations

`PUT /openidm/managed/{type}/{id}` with header `If-None-Match: *` creates the
record **only if it doesn't exist**. The uniqueness check is enforced by the DJ
directory backend as an atomic LDAP add (the 412 body references the DN, e.g.
`uid=...,ou=role,o=alpha,o=root`), **not** by an IDM read-then-write when the
precondition is honored.

Sandbox verification 2026-06-09: 8 rounds × 25 truly-parallel PUTs of the same
`_id` → **exactly one 201 and 24×412 every round, zero anomalies**. This makes a
"lock" managed object (e.g. `_id = "${object}-${id}"`) look viable in a
single-node sandbox. Production cluster testing later disproved the `PUT` +
`If-None-Match` form as a reliable distributed lock; see the caveat below.
Reproduce the sandbox test with `scripts/experiment-lock-uniqueness.sh`.

Note: managed-object **instances** DO carry `_rev` (unlike scripts/ESVs and
unlike the `managed` _schema_ config, which is `_rev`-less). The 412 here is
driven by `If-None-Match: *`, independent of `_rev`.

### Three create paths — only two are "create-only" (verified 2026-06-10)

| Path                                                        | Exists already →                                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /managed/{t}/{id}` (no header)                         | **200, silent UPDATE**                                      | CREST maps bare PUT to create-or-**update** (upsert).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PUT /managed/{t}/{id}` + `If-None-Match: *`                | 412                                                         | Create-only _iff the precondition is honored_ — see caveat.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /managed/{t}?_action=create` (`_id` in body)          | 412 "Entry Already Exists"                                  | CREST `CreateRequest`; **no** update fallback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `openidm.create(container, id, content)` (script)           | throws `PreconditionFailedException` "Entry Already Exists" | Same `CreateRequest`. `id=null` → server-assigned UUID. **Never** updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `openidm.read("managed/{t}/{id}")` (script), record missing | **returns `null`** (does NOT throw)                         | Verified live 2026-07-17 (next-gen decision + LIBRARY), and again 2026-08-17 in the **IDM custom-endpoint** context (`endpoint/example-managed-users`, unused UUID: the handler's own `null` branch fired). Also `null` for a missing managed-object **type** (`managed/zzz_no_such_type/x`). Only a genuine read error (500/403/transport) throws. So a `try/catch` around `openidm.read` catches only real failures, not normal misses — guard the miss with `if (!rec) …` and reserve `logger.warn` for the `catch`. Probe: `scripts/rhino-script-tester/fixtures/lib-openidm-miss-probe.lib.js`. |

**Caveat — `If-None-Match: *` is NOT a safe distributed lock in production.**
Observed in a clustered prod tenant: 20 concurrent `PUT … If-None-Match: *` of
one `_id` returned **1×201, 4×200, 15×412** — the four 200s were _silent
updates_, i.e. the precondition was not enforced for those requests (LB/proxy
dropping the conditional header, or differing CREST routing). Four extra callers
got a 2xx "success" and would each have believed they held the lock. The
single-node sandbox cannot reproduce this (always 1×201 / N−1×412).

Because `POST ?_action=create` and `openidm.create` are `CreateRequest`s with
**no upsert path**, they cannot silently 200-update — a duplicate always errors.
They remain subject, in principle, to a DS multi-master add-add replication
conflict (two replicas both accept the add before replicating), which no
single-node test reproduces. Prefer create-based acquisition over PUT-upsert,
but do not treat any managed-object create as a hard mutex in a replicated
deployment without further validation.

Orchestrator-supplied sandbox probe **p24**, **2026-11-02**, reconfirmed that
script reads of an unconfigured managed type, endpoint, config resource and
system resource return `null`. Querying the unconfigured managed collection
instead threw `org.forgerock.json.resource.NotFoundException: Resource
'managed/<name>' not found`. This measures genuinely absent tenant resources;
it does not establish that an arbitrary unimplemented emulator namespace is
absent. A local emulator needs authoritative configuration coverage before
answering such an existence probe.

### Record fields and ids are object-type-specific

The maintainer measured two fixture-relevant differences on the sandbox on
2026-09-14:

- `managed/alpha_user.password` is write-only over HTTP. A create containing `password`
  returned 201 and produced a readable record, but the subsequent GET omitted
  `password`; teardown then deleted the record. A control retaining mixed-case
  `mail` without `password` round-tripped exactly. No other field has been
  established as write-only by this measurement.
- A caller-chosen `managed/alpha_user._id` is the `fr-idm-uuid` RDN and must be
  a 36-character UUID. The readable id `rl-probe-user-01` was rejected with 400
  `Invalid Attribute Syntax`, while `managed/alpha_role` accepted the readable
  id `rl-fix-role-01`. Do not generalize the user constraint to every managed
  object type.

**Internal calls differ from HTTP.** Orchestrator-supplied sandbox probes
**p22/p23**, **2026-11-02**, created and deleted UUID-named throwaway
`alpha_user` records through `script?_action=eval`:

| Read surface                                                                      | `password` result               |
| --------------------------------------------------------------------------------- | ------------------------------- |
| HTTP GET (2026-09-14 measurement above)                                           | Omitted                         |
| `openidm.read(path)`, `read(path, null, ["password"])`, `read(path, null, ["*"])` | Present, string                 |
| `openidm.query(collection, {_queryFilter: ...})`, also with `_fields: "password"` | Present on returned row, string |

The internal string was **90 characters**, began **`{PBKDF2-HMAC-SHA256}`**,
and differed from the submitted 27-character password. The body after the
prefix was not inspected: salt, iterations and encoding are **unmeasured**.
Only `alpha_user` was probed; do not infer `bravo_user` behavior from this.
These are the orchestrator's tenant measurements, not local emulator runs.

**Encoded password write-back.** The orchestrator's sandbox probe **p25**,
**2026-11-02**, created two throwaway UUID `alpha_user` records and deleted both:

| Internal write/call                                                                   | Observed result                                                                                                                            |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `openidm.update(path, null, readObject)` after changing `sn`                          | Stored password hash identical to the original (90 characters)                                                                             |
| `openidm.patch(path, null, [{operation: "replace", field: "password", value: hash}])` | Stored password hash identical                                                                                                             |
| `openidm.create(collection, secondId, {password: firstHash, ...})`                    | Second record's stored hash identical to the first record's; not re-hashed                                                                 |
| `openidm.matches(plain, hash)`                                                        | `false` for the original password against its own stored hash and every other pairing tried, including a hash passed as the plain argument |

Thus an already encoded `{PBKDF2-HMAC-SHA256}` password can be written back
verbatim, including to a different record; preservation is not conditional on
matching that record's previous value. These are orchestrator-supplied tenant
measurements, not local emulator runs. The hash body was not inspected. Acceptance
of malformed bodies or other `{SCHEME}` prefixes remains **unmeasured**. The
`matches` results do not establish verifier semantics: do not implement a password
verifier, or a constant-false substitute, from this observation.

The orchestrator's sandbox `script?_action=eval` probe **p21** on
**2026-11-02** also rejected readable ids on both `alpha_user` and `bravo_user`
with `org.forgerock.json.resource.BadRequestException: Invalid Attribute Syntax:
Entry "fr-idm-uuid=<id>,ou=user,o=<realm>,o=root,ou=identities" contains a value
"<id>…`. Nothing was created. The captured diagnostic was truncated at 200
characters; its remaining suffix is not established. This is supplied tenant
measurement, not a local emulator run. Other user-like type names remain
unmeasured.

Consequently, confirming a user create with GET can prove that the record and
its readable fields landed, but cannot prove the submitted password value.
Client-set user ids should be generated as UUIDs; readable labels belong in a
field such as `userName`, not `_id`.

### `managed/alpha_lock` advisory-lock type (sandbox, 2026-06-10)

A minimal custom type `alpha_lock` was added to the sandbox `managed` schema for
the reconById-serialisation lock: fields `lockKey`/`owner`/`acquiredAt`/
`expiresAt` (epoch-ms numbers), **no hooks and no sync mapping** so creating a
lock has no side effects. `_id` is the lock key (e.g. `${mapping}-${objectId}`).
The full acquire/retry/auto-expire/owner-fenced-release/lease-renew template is
`scripts/idm-recon-lock.template.js`; every path was exercised in-engine via a
scripted-endpoint harness (acquire/release, finally-on-throw, contention 503,
stale reclaim, owner-fenced release, lease renewal + fence, 12-way parallel
serialisation). The open question (is `openidm.create` reliably exclusive in
clustered prod?) is with Ping; the retry+expiry makes the template usable either
way but is not a hard multi-master mutex.

Exact duplicate-create error, as caught in an IDM script (verified 2026-06-10):
a Rhino-wrapped Java exception — `e.name === "JavaException"`,
`e.javaException.getClass().getName() == "org.forgerock.json.resource.PreconditionFailedException"`,
`e.message` starts
`org.forgerock.json.resource.PreconditionFailedException: Entry Already Exists: The entry 'uid=<id>,ou=alpha_lock,ou=managed,dc=openidm,dc=example,dc=com' …`,
and **`e.code` is undefined** (there is no numeric code property — match on the
class or the message, not a code). `getClass()` reflection is available in IDM
scripts (unlike AM next-gen), so the class is the most precise discriminator.

## Naming convention

Managed-object types that hold realm-owned data are realm-prefixed:
`alpha_user`, `alpha_role`, `alpha_application`, `bravo_user`, etc. The `alpha_`
/ `bravo_` prefix is the realm-scoping mechanism for that data on the IDM side
(whereas AM uses URL path segments).

Tenant-global service or configuration data should not borrow a realm prefix.
Use a descriptive non-realm prefix that identifies the owning service instead,
for example `idr_name_variants` for the tenant-wide IDR name-variant table.

## Object shape (schema, abbreviated, from sandbox)

```json
{
  "_id": "managed",
  "objects": [
    {
      "name": "alpha_application",
      "iconClass": "fa fa-database",
      "schema": {
        "$schema": "http://forgerock.org/json-schema#",
        "description": "Application Object",
        "icon": "fa-folder",
        "order": [
          "_id",
          "name",
          "description",
          "url",
          "icon",
          "mappingNames",
          "owners",
          "roles",
          "members",
          "authoritative",
          "connectorId" /* … */
        ],
        "properties": {
          /* per-field type, constraints, viewable, searchable, etc. */
        },
        "required": [/* … */]
      },
      "onCreate": { "type": "text/javascript", "source": "…" },
      "onUpdate": {
        "type": "text/javascript",
        "file": "scripts/managed/onUpdate-user.js"
      },
      "onDelete": {/* … */}
    }
    /* alpha_user, alpha_role, alpha_assignment, bravo_user, ... */
  ]
}
```

## Schema config writes (verified 2026-06-14)

`PUT /openidm/config/managed` is a whole-document replace. Mutations are
read-modify-write edits of `{ "_id": "managed", "objects": [...] }`; all sandbox
PUTs on throwaway `test_*` objects returned 200. The API stores `objects[]`
entries verbatim — no field injection, normalisation, or reordering was
observed.

**Corrected 2026-08-05 — `config/managed` is NOT read-your-writes consistent,
and a 200 on the `PUT` does not mean the change is durable.** This paragraph
previously claimed strong consistency on the strength of one observation (a
fresh GET reflecting a 200'd PUT ~164 ms later). That generalised wrongly.
`scripts/experiment-managed-lost-updates.sh` reproduces two failures on demand:
a read backing the next read-modify-write returns the _pre-write_ state, so the
next write silently discards the previous one; and a property confirmed present
immediately after its write is absent from a later read with no write in
between. Every call returns 2xx, and the observing reads bypass the local agent,
so this is the tenant's config store. See Q14 in
`99-quirks-and-open-questions.md`.

Two practical rules follow. **Do not write a new object's fields until its type
has instantiated** — without that wait, the first `field add` after
`object create` is lost every time. And **a write path that must not lose
changes has to re-read and confirm its own change landed**, with a bounded
retry, rather than trusting the status code; waiting for instantiation alone is
not sufficient, since a later write in the same sequence was still lost.

`aic` does this as of 2026-08-05: every `config/managed` write goes through
`api::replace_managed_confirmed`, which states what it expects to observe
(`ConfigConfirm`) and re-reads after writing. The schema reads that authorize
the first PUT must match the planned document as decoded, including each
number's integer or floating-point representation. If the change is still
unconfirmed, the failed confirmation read must match that same base before a
retry is considered. The writer checks the schema base again after backoff
and after any applicable `repo.ds` or operation reads. For a resend, all
numbers in the matching documents must have been decoded as exact signed or
unsigned integers. Floating-point values can hide a change in the original JSON, even
when their decoded values compare equal. A mismatch or ambiguous number
blocks a resend even if a later read returns an older document (Q14). The
writer then polls up to three more times for confirmation. If the write
remains unconfirmed, the command reports the uncertainty. A new invocation
reads and plans from the current schema.
The bounded retry allows up to six attempts over about 15 seconds and
addresses the deterministic post-`object create` loss. It does **not** make long write
sequences safe — see Q14 for why the residue is platform-side and what to do
about it.

**Concurrent writers of the same document lose inserts.** Verified 2026-08-15:
two parallel Terraform creates (test_from + test_to copies) each GET-appended
and PUT; the second PUT won and `Terraform_test_from` vanished even though its
own confirm had passed. Serialising GET+mutate+PUT in one process recovered both
copies. Confirm-after-write is not enough when two mutators share `objects[]`.

The `managed_hooks` sync path already polls, because it waits for hook source to
go live in the running IDM runtime — which is a separate concern from config
read-back, and remains so.

| Shape                   | Accepted / observed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Minimal custom object   | `{ "name": "...", "schema": { "type": "object", "title": "...", "properties": {}, "required": [], "order": [] } }`. Objects carry no `_id`/`$id`; the document's `_id: "managed"` is the only id.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Standard object marker  | **Two markers, governing two different things — do not collapse them.** (a) Top-level `"type": "Managed Object"` was present on Ping's ten realm objects in the 2026-11-14 sandbox census; a console-created custom object carried no `type`. The census of 30 objects found exactly the ten Ping built-ins (`alpha_`/`bravo_` × `user`, `role`, `organization`, `application`, `assignment`) marked. Protection is by name only: `object_protection` refuses rename/delete for the existing `alpha_`/`bravo_` Ping-name list, regardless of marker, and allows custom names even when marked. The 2026-11-05 client report that console-created custom objects carry this marker is not reproduced in that sandbox. (b) Top-level `meta` marks the objects whose _fields_ Ping constrains: **only `alpha_user` and `bravo_user`** carry it (verified 2026-07-27, re-confirmed 2026-08-07). This is the `custom_` prefix and shipped-fields protection test — `object_class`. `role`/`organization`/`assignment`/`application` have `type` but no `meta`, and accept ordinary un-prefixed properties (maintainer confirmation against `alpha_organization`, 2026-08-07; not independently re-run here). Keying field capability on `type` would force `custom_` names the server never required. |
| Scalar property         | `{ "title": "...", "description": "...", "type": "string", "searchable": true, "viewable": true, "userEditable": true }` round-trips.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Enum-constrained scalar | `{ "type": "string", "title": "...", "enum": ["new", "done"], "options": { "enum_titles": ["Brand new", "All done"] }, "searchable": …, "viewable": …, "userEditable": … }`. **`enum` is a constraint on a scalar, not a distinct property type** — the property keeps its `type` and gains a sibling `enum` array. Round-trips verbatim, including optional `options.enum_titles` display labels. Also works on `"type": "number"` (`enum: [1,2,3]`) and on an array's items (`{"type":"array","items":{"type":"string","enum":[…]}}`). **Enforced on record write**, not just UI metadata — see "Enum constraints" below. Verified 2026-07-31.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Single relationship     | `{ "type": "relationship", "resourceCollection": [{ "path": "managed/<target>" }] }`. `reversePropertyName`, `validate`, and explicit `_ref`/`_refProperties` are optional at config-write time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Array of relationships  | `{ "type": "array", "items": { "type": "relationship", "resourceCollection": [{ "path": "managed/<target>" }] } }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Lifecycle hook          | Top-level sibling of `schema`, e.g. `"onCreate": { "type": "text/javascript", "source": "..." }`. Round-trips verbatim and is immediately discoverable/pullable via `aic script list managed` / `aic script pull managed/<object>.<hook>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### Enum constraints (verified 2026-07-31)

`enum` is a constraint on a scalar, not a fourth property type. The property
keeps `"type": "string"` (or `number`, or `array` with the constraint on
`items`) and gains a sibling `enum` array. Optional display labels go in
`options.enum_titles`, positionally matched to `enum`. All of these round-trip
through `PUT /openidm/config/managed` verbatim.

**The constraint is enforced on record write.** A value outside the set is
rejected `403 Forbidden` / `"Policy validation failed"` with a machine-readable
detail naming the property and the permitted values:

```json
{
  "code": 403,
  "message": "Policy validation failed",
  "detail": {
    "failedPolicyRequirements": [
      {
        "property": "status",
        "policyRequirements": [
          {
            "policyRequirement": "VALID_ENUM_VALUE",
            "params": { "enumValues": ["new", "done"] }
          }
        ]
      }
    ]
  }
}
```

Enforcement applies to array items and numeric enums too, not just strings.

**Narrowing an enum on a populated field is a data-affecting change.** Removing
a value that existing records still hold does _not_ rewrite or invalidate them,
and it does not break everything — but it breaks the most common update idiom:

| Operation on a record holding a now-removed value | Result                                                        |
| ------------------------------------------------- | ------------------------------------------------------------- |
| `GET` the record                                  | 200 — the stale value reads back                              |
| `PATCH` an **unrelated** field                    | 200 — policy checks only the properties being written         |
| `PATCH` the enum field to the removed value       | 403                                                           |
| **`PUT` the whole record as read back**           | **403** — the unchanged stale value is re-submitted and fails |

So read-modify-write of an untouched record starts failing, while targeted
patches keep working. Widening an enum is safe; narrowing one needs the affected
records migrated first. Anything that offers enum editing should treat removing
a value differently from adding one.

The CLI can set or clear these constraints with `aic managed field add` and
`aic managed field edit`; see [`docs/CLI.md`](../CLI.md) for its narrowing gate.
The whole table above was re-confirmed against the sandbox through those
commands on 2026-08-01, including the `403` on the whole-record `PUT`.

Two further observations from that run:

- **Whole floats are normalised to integers.** A config `PUT` sending
  `"enum": [1.0, 2.0]` reads back as `[1, 2]`, and a record holding integer `2`
  validates against it. Managed config comparisons can treat these decoded
  representations as equal for confirmation. An automatic resend requires an
  exact match with the approved base and only numbers decoded as integers (§5).
  Whole-document writes may reserialize untouched decimals through `f64`, and
  [AIC's precision beyond that representation is unmeasured](99-quirks-and-open-questions.md#2026-11-30--does-aic-preserve-managed-schema-numbers-beyond-f64-precision).
- **Schema changes are not immediately effective for record policy.** A widening
  `PUT` to `config/managed` followed straight away by a record write was
  rejected `403` against the _old_ enum. A second attempt moments later
  succeeded. Don't write a record immediately after changing the constraint that
  governs it, and don't read a 403 there as a failed schema write — re-`GET` the
  config to see which one actually happened.

No cross-object reverse-property validation runs on config write. A PUT with
`validate: true` and a `reversePropertyName` that did not exist on the target
object returned 200 and stored the property. Treat `validate` and
`reverseRelationship` as runtime relationship-integrity flags, not schema write
gates. One-way relationships are accepted; fully bidirectional pairs also
round-trip.

There is no server-side rename or delete primitive for schema config: both are
whole-document RMW edits. `schema.order` is independent of `schema.properties`,
and `schema.required` is independent too; the API does not auto-prune either
list when a property is removed or renamed.

### Property `default` and `required` (verified 2026-08-05)

A scalar property may carry a sibling `default`; it round-trips through
`PUT /openidm/config/managed` verbatim, and **the server applies it on record
create.** It is not UI-only prefill metadata. Probe: `test_defaults` with four
booleans, one of them `default: true` so an applied default is distinguishable
from an absent property.

Verified for every scalar shape the CLI can write — create the record omitting
the property, and it reads back holding the default:

| Property                                                                  | Record holds     |
| ------------------------------------------------------------------------- | ---------------- |
| `{"type": "string", "default": "hello"}`                                  | `"hello"`        |
| `{"type": "number", "default": 7}` / `"default": 0`                       | `7` / `0`        |
| `{"type": "boolean", "default": true}` / `false`                          | `true`/`false`   |
| `{"type": "array", "items": {…}, "default": ["a","b"]}` / `"default": []` | `["a","b"]`/`[]` |

For an array the `default` sits on the **outer** property, beside `items` — not
inside `items`.

**A managed type answering queries does not mean its property schema is
effective.** Immediately after a new object started returning 200 on
`GET /openidm/managed/<object>?_queryFilter=true`, record creates succeeded
while applying **no defaults at all** and enforcing **no policy** — an explicit
`null` on a `required` property returned 201. Seconds later the identical calls
behaved correctly. This is the record-policy lag noted under "Enum constraints"
extended to defaults, and it makes the obvious readiness check useless: the only
trustworthy signal is a default actually landing on a throwaway record. Tooling
that writes a schema and then immediately writes records against it must poll
for that, not for the type responding. (`scripts/experiment-managed-defaults.sh`
does exactly this.)

**An invalid `default` freezes all of `config/managed`, with no error
anywhere (corrected 2026-11-08).** `{"type": "boolean", "default": "nope"}` is
accepted by the config `PUT` with **200**, reads back verbatim, and the object
never comes live: every `/openidm/managed/<object>` call returns **404
indefinitely**. This doc used to say "the blast radius is that one object".
**That was wrong.** The config change as a whole fails to apply, and IDM keeps
serving the **last good compile** of `config/managed` (zzemu_def probe below):

- a valid type added while the bad one is present stays 404 — a type declaring
  nothing but a readiness sentinel stayed 404 for 150 s, twice;
- a type **removed** while the bad one is present keeps serving: it answered
  200 for a minute after its removal was confirmed, and `create {}` still
  applied its default;
- changed schemas keep their old behaviour, by the same mechanism;
- types that were already live keep working, which is why "the other types
  still answer" is not evidence that a schema write took effect;
- removing the bad declaration applies the **whole** pending document at once:
  everything waiting came live, and the removed type went 404, at the first
  poll (≤1 s).

Because there is no server-side signal, `aic managed field add`/`edit` coerce
`--default` against the declared type (array items included) and refuse a
mismatch locally. A readiness check after any schema write has to see a
sentinel default land on the **changed** type; a check that only re-reads types
that were already live stays green while every later managed change is
frozen. A default outside an `enum` is refused for a different reason: the
default is applied before policy, so every create would fail
`VALID_ENUM_VALUE`.

**Default validation (verified 2026-11-08).** What makes a `default` invalid,
from the same probe (each type added alone, with `required: []`):

| Declaration                                                            | Valid? | Notes                                                                                     |
| ---------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------- |
| `{type: "boolean", default: true}`                                     | yes    | control; `create {}` stores `true`                                                        |
| `{type: "boolean", default: "nope"}`                                   | **no** | top-level type mismatch; freezes the config                                               |
| `{type: "string", default: null}`                                      | yes    | `create {}` stores and returns `"text": null` (present, not absent)                       |
| `{type: ["string", "null"], default: null}`                            | yes    | same as the plain string in every row                                                     |
| `{type: "array", items: {type: "string"}, default: ["a", "b"]}`        | yes    | `create {}` stores `["a", "b"]`                                                           |
| `{type: "array", items: {type: "string"}, default: ["a", 2]}`          | **no** | an item mismatching `items.type` is fatal, though a record's nested items are not checked |
| `{type: "object", properties: {x: {type: "string"}}, default: {x: 1}}` | yes    | nested `properties` are **not** checked against an object default; stored `{x: 1}`        |
| `{type: "boolean", default: null}`                                     | yes    | `create {}` stores `flag: null` (present); zzemu_nd                                       |
| `{type: "number", default: null}`                                      | yes    | `create {}` stores `null`; zzemu_nd                                                       |
| `{type: "integer", default: null}`                                     | yes    | `create {}` stores `null`; zzemu_nd                                                       |
| `{type: "object", default: null}`                                      | yes    | `create {}` stores `null`; zzemu_nd                                                       |
| `{type: "array", items: {type: "string"}, default: null}`              | yes    | `create {}` stores **`[]`**, not `null`; zzemu_nd                                         |
| `{type: "string", default: null}`, no `required` key                   | yes    | `create {}` stores `null`; zzemu_nd                                                       |
| `{type: "number", default: 3}` / `default: 3.5`                        | yes    | applies `3` / `3.5`; zzemu_nd                                                             |
| `{type: "integer", default: 3}` / `default: 3.5`                       | **no** | **both** freeze the config: no JSON number is an `integer` (below); zzemu_nd              |

So the check is the top-level `type` against the default, plus each item of an
array default against `items.type` — the same `VALID_TYPE` check a record
gets. It does not recurse into an object default's `properties`, and a `null`
default passes on every type tried (string, boolean, number, integer, object,
array). Not measured: arrays of arrays, a `null` default nested under `items`,
a type list other than one concrete type plus `"null"` (two concrete types, a singleton such as `["string"]`, a repeated `"null"`), a default nested under `properties` or
`items`, non-empty `required` lists, and whether the frozen state survives an
IDM restart.

**`integer` admits no number (verified 2026-11-08, zzemu_nd).** `integer` is an
accepted declared type, but IDM's type check classifies every JSON number as
`"number"`, never `"integer"`. On `i: {type: "integer", default: null}`, in
both lanes: `{i: 3}` and `{i: 3.5}` are each 403
`VALID_TYPE {invalidType: "number", validTypes: ["integer"]}`, `{i: "x"}` is
403 `invalidType: "string"`, and only `null` or omitting the key succeed. A
numeric `default` on `integer` — `3` as much as `3.5` — is therefore invalid
and freezes `config/managed` like any other invalid default; the `number`
controls with defaults `3` and `3.5` came live and applied them.

**`default: null` (verified 2026-11-08).** On `string` and `["string", "null"]`
with `required: []`, in both lanes: `create {}` is 201 holding `text: null`;
`{text: "a"}` is 201; an explicit `{text: null}` is **201 with no `NOT_NULL`**;
`{text: 5}` is 403 `VALID_TYPE` whose `validTypes` echoes the declared type
verbatim (`["string"]`, or `["string", "null"]` for the nullable form).
`NOT_NULL` keys on a **non-null** default, not on the type: the control's
`flag: {type: "boolean", default: true}` and an object defaulting to `{x: 1}`
both refuse `null` with 403 `NOT_NULL`, while the null-defaulted string does
not.

The zzemu_nd probe extended this to every type, with `required: []`: on
`boolean`, `number`, `integer`, `object` and `array` a `default: null` is
valid, `create {}` stores the property, and an explicit `null` is 201 with no
`NOT_NULL`. **An array is the exception in what it stores**: both `create {}`
and an explicit `{a: null}` store and read back `a: []`. A wrong-typed value is
403 `VALID_TYPE` on each (`{flag: "x"}`, `{n: "x"}`, `{o: "x"}`, `{a: "x"}`,
all `invalidType: "string"`). Dropping the `required` key flips the explicit
null on a string: `text: {type: "string", default: null}` with no `required`
key still stores `null` for `create {}`, but `{text: null}` is 403
`VALID_TYPE {invalidType: "null", validTypes: ["string"]}`. Whether the other
types flip the same way without the key was not measured.

**An unavailable type looks exactly like an undeclared one (verified
2026-11-08).** Captured for an invalid type, a valid type frozen behind it, and
a name never declared: all three are byte-identical.

| Lane       | Call                                            | Result                                                                                                                                                                                                                  |
| ---------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REST       | `GET managed/<t>?_queryFilter=true`             | 404 `{"code":404,"reason":"Not Found","message":"Resource &#39;managed/<t>&#39; not found"}` — the quote is HTML-escaped in the body                                                                                    |
| REST       | `GET`/`PATCH`/`DELETE managed/<t>/<id>`         | 404, message names `managed/<t>/<id>`                                                                                                                                                                                   |
| REST       | `POST managed/<t>?_action=create`               | 404, message names `managed/<t>`                                                                                                                                                                                        |
| REST       | `PUT managed/<t>/<id>` with `If-None-Match: *`  | 404, message names **`managed/<t>`**, not the id                                                                                                                                                                        |
| IDM script | `openidm.read("managed/<t>/<id>")`              | returns **`null`**, does not throw (as for a missing record in a live type)                                                                                                                                             |
| IDM script | `openidm.query` / `create` / `patch` / `delete` | throws `JavaException`: `org.forgerock.json.resource.NotFoundException: Resource 'managed/<t>' not found` (patch/delete name the id), `getCode()` 404, reason `Not Found`, `getDetail()` holding null; not HTML-escaped |

The next-gen journey (AM) `openidm` binding was not probed for an unavailable
type.

**What rhino-local does with this.** Both lanes judge a default with one
function (`packages/rhino-local/src/declared-default.ts`): a default is invalid
exactly when it fails `VALID_TYPE` for the declared type, `null` always passes,
and so every numeric default on `integer` is invalid. A default it calls
invalid, or one no probe covered (a type list other than one concrete type plus `"null"` (two concrete types, a singleton such as `["string"]`, a repeated `"null"`), or a
default nested under `items` or `properties`, for example), means the tenant is serving an earlier config the local one does not
describe, so neither lane answers **any** managed call. The IDM emulator refuses
the whole config before every request. The AM lane faults every `openidm` call
on a `managed/…` resource. Both use one stable id naming the first offending
property, `openidm-managed-invalid-default/<type>.<property>` (or
`…-unmeasured-default/…`). Neither emulates the 404 surface above: answering
404 for the bad type would imply its siblings are live as written, which is
false.

`default` and `required` answer different questions and neither blocks the
other:

| Write                                                                                                                            | Result                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Create** omitting a property that has a `default`                                                                              | 201, and the record comes back holding the default — `false`/`true`/`0` alike                                                               |
| **Create** omitting a `required` property that has a `default`                                                                   | 201 — the default is applied _before_ policy runs, so `REQUIRED` is satisfied                                                               |
| **Create** sending an explicit `null` on a property with a non-null `default`                                                    | **403 `NOT_NULL`** (+ a separate `VALID_TYPE` entry when the property is also `required`, or the schema has no `required` key — 2026-11-08) |
| **Create** from a next-gen journey script's `openidm.create` with the property `undefined`                                       | **403 `NOT_NULL`**, exactly as `null` — the key is sent as `null`, not dropped, so the default does not land (2026-11-04, below)            |
| Same, with the property removed from `schema.required`                                                                           | **still 403 `NOT_NULL`** — for a defaulted property the null guard is independent of `required`                                             |
| **Create** omitting a property declaring `default: null` (`required: []`)                                                        | 201, stored and read back as `null` (2026-11-08)                                                                                            |
| **Create** sending `null` on a property declaring `default: null` (`required: []`)                                               | **201**, no `NOT_NULL` (2026-11-08), on every type tried                                                                                    |
| **Create** omitting, or sending `null` on, an **array** declaring `default: null` (`required: []`)                               | 201, stored and read back as **`[]`** (2026-11-08, zzemu_nd)                                                                                |
| **Create** sending `null` on a **string** declaring `default: null`, the schema has **no `required` key**                        | **403 `VALID_TYPE`** `{invalidType: "null", validTypes: ["string"]}`; omitting it still stores `null` (2026-11-08, zzemu_nd)                |
| **Create** sending any number (`3`, `3.5`) to an `integer` property                                                              | **403 `VALID_TYPE`** `{invalidType: "number", validTypes: ["integer"]}` (2026-11-08, zzemu_nd)                                              |
| **Create** sending `null` on an **undefaulted** property, `schema.required` present and not naming it (`[]` or a list of others) | **201**, stored and read back as JSON `null` (2026-11-08)                                                                                   |
| Same, the schema has **no `required` key**                                                                                       | **403 `VALID_TYPE`**, `{invalidType: "null", validTypes: [<type>]}` (2026-11-08)                                                            |
| **Create** sending `null` on an undefaulted property that `required` names                                                       | **403 `VALID_TYPE`**, not `REQUIRED`: a null counts as present (2026-11-08)                                                                 |
| `PATCH remove` an undefaulted property that `required` does not name                                                             | **200**, the key absent on read-back, with `required: []` and with no key (2026-11-08)                                                      |
| **Update** (`PUT` whole record) omitting the property                                                                            | **200, and the stored value is dropped**: a `default` exempts it. Without one it is 403 `REQUIRED` (2026-12-24)                             |
| `PATCH remove` the property (still named in `schema.required`)                                                                   | 403 `REQUIRED`                                                                                                                              |
| `PATCH replace` it with `null`                                                                                                   | 400 — rejected as an invalid JSON patch, before policy                                                                                      |

**Explicit `null`, nested types and optional removes (verified 2026-11-08).**
The 2026-08-05 `null` rows were all measured on properties with a `default`. A
probe on 2026-11-08 (orchestrator probe note `probe-pol/note.md`, REST and IDM
script lanes; read by the rhino-local writer, not re-run) measured the
undefaulted case on three throwaway types sharing `text: {type: "string"}`,
`box: {type: "object", properties: {tags: {type: "array", items: {type: "string"}}}}`,
`rows: {type: "array", items: {type: "object", properties: {inner: {type: "number"}}}}`
and a readiness sentinel `zready: {type: "boolean", default: true}`, differing
only in `required`: `[]`, absent, and `["rows"]`. Policy was live before any
answer counted: a default had landed, and the top-level negative controls were
refused. Most rows ran in both lanes (the `["rows"]` type and the `box`/`rows`
negative controls were REST only; the note lists each), and the lanes agreed
wherever both ran.

- **Only the top-level property's `type` is checked.** `{text: 5}`,
  `{box: "s"}` and `{rows: "s"}` are 403 `VALID_TYPE` with
  `{invalidType: <sent>, validTypes: [<declared>]}`. Schemas under `properties`
  and `items` are stored and **not enforced**: `{box: {tags: [2]}}` and
  `{rows: [{inner: "bad"}]}` are 201 and read back verbatim. So is a top-level
  `string[]` holding a number (2026-12-24, below).
- **A `null` passes the type check only when `schema.required` exists and does
  not name the property.** With `required: []`, or `["rows"]` for `text`,
  `{text: null}` is 201 and reads back `"text": null`. With no `required` key
  the same body is 403 `VALID_TYPE`, `invalidType "null"`. `{rows: null}` with
  `rows` required is `VALID_TYPE`, not `REQUIRED`; omitting `rows` is
  `REQUIRED`. So an absent `required` key is not "everything required" — an
  omitted property is still accepted — it only changes whether `null` passes.
  A tool that normalises a missing `required` key to `[]` accepts nulls the
  tenant refuses.
- **`NOT_NULL` was seen only on a defaulted property.** `{zready: null}` is
  `NOT_NULL` alone with `required: []`, and `NOT_NULL` then a separate
  `VALID_TYPE` (`invalidType "null"`, `validTypes ["boolean"]`) entry with no
  `required` key. A default-less string never gets `NOT_NULL`. This probe did
  not separate the `default` from the boolean type; the zzemu_def probe later
  the same day did: an object with a non-null default gets `NOT_NULL`, a string
  with `default: null` does not ("Default validation" above).
- **`PATCH remove` of an undefaulted property `required` does not name** is 200
  under both `required` shapes, and the key is then absent, not `null`.
- **Read-back shows only what was stored.** On these custom types a record's
  read with `_fields=*` and its create response carried only the properties
  written or defaulted: no `null` for an unset string, no `[]` for an unset
  array. That differs from `alpha_user`'s materialized read (below).
- **Surfaces.** REST: the 403 body
  `{code: 403, reason: "Forbidden", message: "Policy validation failed", detail: {result: false, failedPolicyRequirements: [...]}}`,
  one entry per failing requirement, each `{policyRequirements: [{params?, policyRequirement}], property}`.
  IDM script (`openidm.create`): a catchable `JavaException`; `e.message` is
  `org.forgerock.json.resource.ForbiddenException: Policy validation failed`,
  `e.javaException.getCode()` is 403, and `getDetail()` holds the same
  `failedPolicyRequirements`, read as
  `getDetail().get("failedPolicyRequirements").get(0).get("property").asString()` (docs/api/24). `e.javaException.getClass().getName()` is
  `org.forgerock.json.resource.ForbiddenException`, and
  `String(e.javaException.getDetail())` is CREST's **one-line** JsonValue
  form, `{ "result": false, "failedPolicyRequirements": [ { "policyRequirements": [ { "policyRequirement": "NOT_NULL" } ], "property": "zready" } ] }`
  (probe-pol and probe-def, 2026-11-08). The rhino-local IDM emulator reproduces those reads, and faults the read of a
  member no probe read as `idm-exception/unmeasured`; `name in e.javaException` only says whether it exists.
  `Object.keys`, `for…in` and `JSON.stringify` fault, since no probe listed AIC's
  members. `Object.getOwnPropertyNames` is Rhino's `TypeError` for any Java
  object, before the object is asked (assumed the same on AIC's Rhino; not
  probed).

Not measured: `PATCH replace` with `null` beyond the existing 400 rows, a
`PATCH` operation with no `value` key (rhino-local treats it as `value: null`
in both lanes, an inference), a hook
declared under `properties` or `items` (rhino-local faults such a write in
both lanes rather than guess; `enum`, `policies` and `required` there were measured on
2026-12-24, below), the next-gen
journey `openidm` lane for these cases, and a default-less boolean sent `null`. Open remainder: Q18 in
`99-quirks-and-open-questions.md`.

Three consequences worth carrying:

- **Removing `required` will not make a `default` "start working"** — the
  default already applies on create. It does not make an explicit `null`
  acceptable, and it does not lose the `PATCH remove` guard: any property with a
  `default` is `403 REQUIRED` there (2026-12-24, below).
- **`null` is not a substitute for "unset" where there is a `default`.** A caller that
  sends `null` for an untouched field that declares one, or that is required, gets a 403 that reads like "you must supply a value", when
  the fix is to _omit_ the key and let the default land. Strip null-valued keys
  from create bodies rather than adding `default`s to satisfy them.
- **`undefined` from a journey script is `null`, not "omitted".** Measured
  2026-11-04 with `scripts/experiment-journey-defaults-case.sh` on `bravo_user.frIndexedInteger1`
  (`default: 0`; `alpha_user` has **no** property with a `default` in the live
  schema, and no schema was written). One next-gen decision node called
  `openidm.create` four times: key omitted → created, stored `0` (control: the
  default applies); `null` → refused, `detail` naming `NOT_NULL` on the
  property (control); `undefined` → **refused identically**; `7` → stored `7`
  (positive control). IDM REST repeated the omitted (201, `0`) and `null` (403
  `NOT_NULL`) controls. So a script building `{x: maybeValue}` defeats the
  default; delete the key instead. Run twice, same result.
- **Defaults apply on create only, and whole-record `PUT` silently drops absent
  properties**, except a required one with no `default`, which is a 403
  (2026-12-24, below). So a read-modify-write that loses a key usually just
  erases the value. Adding a `required`
  property to an object that already has records is likewise not retroactive:
  existing records stay without it, and `GET` → `PUT` of one still returns 200.

### Errors of a missing, taken or changed record (verified 2026-12-29)

What a script in a custom endpoint catches. The class is
`e.javaException.getClass().getName()`, each in `org.forgerock.json.resource`;
`getDetail()` holds null in every row (`isNull()` is `true`; docs/api/24, "The detail of `e.javaException`"). REST sends the same messages
HTML-escaped.

| Call                                                                                | Class, code                        | Message                                                                                                                                                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openidm.delete` with a revision the record no longer has                           | `PreconditionFailedException`, 412 | `Assertion Failed: Entry <dn> cannot be removed because the request contained an LDAP assertion control and the associated filter did not match the contents of the entry` |
| `openidm.patch` with such a revision, or an `openidm.update` that changes something | `PreconditionFailedException`, 412 | `The resource could not be accessed because the expected version '<rev>' does not match the current version '<rev>'`                                                       |
| `openidm.update` with such a revision and the content the record already holds      | none                               | it succeeds and writes nothing                                                                                                                                             |
| `openidm.create` on an id that is taken                                             | `PreconditionFailedException`, 412 | `Entry Already Exists: The entry '<dn>' cannot be added because an entry with that name already exists`                                                                    |
| any of them, on a record that is not there                                          | `NotFoundException`, 404           | `No Such Entry: The search base entry '<dn>' does not exist`                                                                                                               |

`<dn>` is `uid=<id>,ou=<type>,ou=managed,dc=openidm,dc=example,dc=com` for a
custom type, and `fr-idm-uuid=<id>,ou=user,o=alpha,o=root,ou=identities` for an
`alpha_user`.

`getCause()` is a directory exception in the first, fourth and fifth rows and `null` in the
second (docs/api/24, "The cause of `e.javaException`").

A policy refusal has two messages: `Policy validation failed` on a create, and `Failed policy
validation` on a patch.

**A delete that loses a race is a 404, not a 412.** Six requests at once
deleted one record with its current revision: one succeeded, and every other
caught `NotFoundException`, with the message above or `No Such Entry: Entry
<dn> does not exist in the Directory Server`. So code that redeems a one-time
record by deleting it has to treat `NotFoundException` as "already used", and
`PreconditionFailedException` as "changed since it was read".

Six patches or updates at once with the current revision: one succeeded and the
rest were 412s, with the message above or `Assertion Failed: Entry <dn> cannot
be modified because …`. Six creates of one id: one succeeded and the rest were
`Entry Already Exists`. A patch that raced a delete was a 404, or once a 400
`BadRequestException`, `Error: object and properties were not provided in
request content, and they are unable to be retrieved.`

### What each schema key does (verified 2026-12-24)

Measured with `scripts/experiment-managed-exported-schema.sh` on throwaway types whose
schemas carry every key the sandbox's own `alpha_user` export does, over REST and from an
IDM script, with the reads repeated from a journey. The config stores every declaration
verbatim, nested `required: false` and the root's `$schema`, `id`, `icon` and `mat-icon`
included. `config/managed` was put back and compared equal.

**These change neither a write nor a read:** `viewable`, `userEditable`, `isPersonal`,
`isProtected`, `usageDescription`, `nullable`, `format`, `searchable`, the titles and
icons, a boolean `required` on a property, and `returnByDefault: false` on an ordinary
property. `nullable: true` does not make a null acceptable; the union `["string", "null"]`
does. A top-level array's `items.type` is not enforced either: `{strs: [2]}` is stored.

**Who sees a property.** "Named" means in `_fields`, or the third argument of
`openidm.read`.

| Declaration                             | REST                     | IDM script               | Journey `openidm`        |
| --------------------------------------- | ------------------------ | ------------------------ | ------------------------ |
| `scope: "private"`                      | never, even when named   | always                   | never, even when named   |
| `isVirtual: true`                       | when named               | when named               | when named               |
| `isVirtual` and `returnByDefault: true` | always                   | always                   | always                   |
| relationship                            | when named, or `*_ref`   | when named               | when named               |
| relationship, `returnByDefault: true`   | always                   | always                   | always                   |
| ordinary, no stored value               | omitted, even when named | omitted, even when named | omitted, even when named |

- `*` returns what a default read returns. The same rules shape create, PUT and PATCH
  responses and query results.
- A filter on a private property is REST `400 Invalid Query Filter`, and a catchable error
  with that message in an IDM script and in a journey. Sorting by one is a 200. A filter on
  a virtual property matches its stored value.
- An unset relationship that is returned reads `null` (has-one) or `[]` (has-many), and so
  does `rel/child` or `rel/*` below it. The response of a PATCH that changed something and
  has no `_fields` leaves the has-one `null` out. With `_fields` (`*`, `*_ref` or the name) it
  is there, as it is for a PATCH that changed nothing, a PUT and a DELETE.
- `pr` is false for a stored `null` and true for a stored `[]`.
- `alpha_user` differs in one thing: an unset ordinary property reads `null` or `[]`. Its
  `cn`, `lastSync` and `password` are private.

**A whole-record PUT keeps what the caller may not have seen.** One that omits a virtual or
a private property, or a relationship, leaves the stored value. So does a journey's
`openidm.update`. An IDM script's `openidm.update` keeps virtual values and **drops** an
omitted private one, which the script could read. Ordinary properties are dropped, and
defaults are not applied again.

**Policies.** A refusal is `403`, one `failedPolicyRequirements` entry per failing
requirement. Create and PUT list properties in schema order; a PATCH lists them in the order
of its operations. Within a property the order is `NOT_NULL`, the schema's `minLength`,
`pattern`, `enum`, `VALID_TYPE`, then `policies` as listed.

| Declaration                      | Refusal                                                                         | `null`                   | `""`                      |
| -------------------------------- | ------------------------------------------------------------------------------- | ------------------------ | ------------------------- |
| `minLength: n`                   | `MIN_LENGTH` `{minLength}`                                                      | `REQUIRED`, `MIN_LENGTH` | the same, unless `n` is 0 |
| `pattern`                        | `MATCH_REGEXP` `{regexp}`, with `flags: null` and `regexp` beside `params`      | passes                   | passes                    |
| `enum`                           | `VALID_ENUM_VALUE` `{enumValues}`; an empty list refuses every value            | passes                   | not in the list: refused  |
| a top-level array's `items.enum` | one `VALID_ENUM_VALUE` for the property                                         |                          |                           |
| `minimum-length`                 | `MIN_LENGTH`, `minLength` as declared, a string included                        | passes, see below        | refused                   |
| `maximum-length`                 | `MAX_LENGTH` `{maxLength}`                                                      | passes, see below        | passes, see below         |
| `not-empty`                      | `REQUIRED`                                                                      | refused                  | refused; `" "` passes     |
| `cannot-contain-characters`      | `CANNOT_CONTAIN_CHARACTERS` `{forbiddenChars: "/, $"}`                          | passes                   | passes                    |
| `valid-email-address-format`     | `VALID_EMAIL_ADDRESS_FORMAT`                                                    | passes                   | passes                    |
| `valid-username`                 | `VALID_USERNAME` when another record of the type holds the value, ignoring case | passes                   | passes                    |

- `pattern` is searched for, not matched whole, and REST escapes it (`^a+$` arrives as
  `^a&#43;$`).
- **The two length policies refuse a `null` or `""` once the property has already failed
  `REQUIRED`**, through the schema's `minLength` or an earlier `not-empty`. So `minLength: 1`
  with both policies answers `""` with `REQUIRED`, `MIN_LENGTH`, `MIN_LENGTH`, `MAX_LENGTH`,
  as `alpha_user.userName` does. `schema.required` plays no part in that.
- `valid-username` works on any type and any property. A record may repeat its own value.
- **For `alpha_user.userName` it also ignores spaces and Unicode form** (2026-12-24,
  `scripts/experiment-journey-validated-username.sh names`): a name held as `zz x one` is
  taken when sent with leading, trailing or doubled spaces, a tab or a no-break space, or
  with a full-width letter, and `é` is taken by `e` plus a combining accent, in either case.
  Without the space, or without the accent, the name is free. Five of these were tried as REST
  creates too, each `403 VALID_USERNAME`. Other types and properties were not tried.
- Addresses accepted: `a.b@`, `a+b@`, `a'b@`, `a%b@`, `a&b@`, `a#b@`, `a/b@`, `"a b"@`
  (all at `example.com`), capitals, an accented letter on either side (an `e` plus a combining accent too), a Cyrillic, Greek or Chinese
  local part, a Cyrillic or Chinese domain label, a quoted local part of spaces alone or with a space first, `xn--example.com`,
  `example.museumlong`. Refused: no dot in the domain, a dot first, last or doubled in the
  local part, a one-letter or digit-ending top level, `_` or a leading `-` in the domain, an
  IP address, a space, two `@`, a 70-character local part.
- **`schema.required`**: an absent property is one `REQUIRED` and its other policies do not
  run. `""` is accepted. `null` is `VALID_TYPE`, then whatever `policies` say.
- **A whole-record PUT is judged like a create.** Leaving out a required property is
  `403 REQUIRED`, unless it declares a `default`: then the PUT is a 200 and the value is
  dropped. The 2026-08-05 rows, which said `required` does not protect a PUT, had
  measured only a defaulted property.
- **PATCH `remove`** is `403 REQUIRED` on a required property and on any property that
  declares a `default`, a `null` default included. On any other it is a 200, under
  `minLength` too.
- **PATCH `add` with `null`** is `400` "not a valid JSON patch", as `replace` is.
- `default: null`: a sent `null` is stored, as `[]` on an array, on create and PUT alike. In
  `schema.required`, an array's sent `null` is refused (below).

**Below the top level nothing is enforced.** Under `properties`, under `items`, and in
objects inside arrays, `minLength`, `pattern`, `enum`, `policies`, `required` in either
form, `scope: "private"`, `isVirtual` and a valid `default` were each given a value that
breaks them: all were stored and returned as sent, to REST and to an IDM script, and no
default was applied. The one exception is a top-level array's `items.enum`.

**Relationships on a write.** `null` for a has-one and `[]` for a has-many are accepted. A
has-many `null` is `400 Relationship collection cannot be null: <property>`. A string for a
has-one is `403 VALID_TYPE`, with `validTypes` `["object"]`, and so is a number; a string or a number
for a has-many is too, with `["array"]` (`PARTS=edges`). A target that does not exist is `400`. A link
without `_refProperties` is accepted.

**Encrypted and computed properties on a write.** A `null` for a property with `encryption`
is accepted, stored and read as `null`. For a virtual array with a `queryConfig` object, a create
or a PUT accepts `null`, `[]` or `["x"]` and drops it: the property reads `[]`. A string is
`403 VALID_TYPE` on a PUT. A PATCH `add`, `replace` or `remove` of the property, or `add` of an item,
is a 200 that drops the value too. All but `replace` with `[]` answered as a PATCH that changed
something does (without the unset has-one).

A `queryConfig` with only `referencedRelationshipFields`, as on `alpha_user.effectiveRoles`, or with
`referencedObjectFields` and no `flattenProperties`, as on `effectiveAssignments`, behaves the same
(2026-12-24, `PARTS=shapes scripts/experiment-managed-exported-schema.sh`): with nothing linked it
reads `[]` in REST, a script and a query, and a create or a PUT drops `null`, `[]`, `["x"]` or
`[{"_ref": …}]`. A new `alpha_user` reads `[]` in both. One with `flattenProperties: true` and no
`referencedObjectFields`, and one with `flattenProperties: false` and `referencedObjectFields`, also
read `[]` in REST and a script, and drop a create's `["x"]` (`PARTS=extras`; nothing else was sent to
those two, and no query was tried). A filter or a sort on any of them was not tried. One naming only a
relationship the type does not have is stored as sent. Other shapes of `queryConfig` were not tried.

**Policies on values that are not strings** (2026-12-24, `PARTS=shapes`). `minimum-length` and
`maximum-length` refuse no number and no array, whatever its size. `not-empty` accepts `0`, `false`,
`{}` and `[""]`, and refuses `[]` with `REQUIRED`. An array declaring `default: null` that is also in
`schema.required` stores `[]` when a create omits it, `not-empty` or not, and refuses an explicit
`null` with `VALID_TYPE` (then `REQUIRED` under `not-empty`). An array declaring `default: []` and
`not-empty` (`PARTS=extras`) stores `[]` when a create omits it, and refuses a `[]` that is sent with
`REQUIRED` and a `null` with `NOT_NULL` and `REQUIRED`. `cannot-contain-characters`,
`valid-email-address-format` and `valid-username` accept a number.

**A PATCH whose operations cancel out** (2026-12-24,
`PARTS=cancelled scripts/experiment-managed-exported-schema.sh`) is judged by what it leaves. On a
record without the defaulted property, `remove` of it, alone or after an `add`, is `403 REQUIRED`.
A value of the wrong type or too short, put right or removed by a later operation, is a 200. So is
a link to a record that does not exist, removed again from a has-one. On an unset has-one, `remove`
is a 200 and `replace` with `null` is `400` "not a valid JSON patch". On an unset has-many, `replace`
with `[]` is a 200 and `remove`, alone or after an `add` of an item, is `400` "Invalid value format
for relationship array". Each answered alike beside an operation that changed something else.

### Relationship cardinality + bidirectional writes (verified 2026-07-27, corrected 2026-08-04)

Verified live against `test_from`/`test_to` (all six forward×reverse
combinations, created from the web console) and `test_obj2` (self-referential
pair + custom `_refProperties`). The console model:

**Forward cardinality is the property `type`.**

- **has one** → the property _is_ the relationship node:
  `{ "type": "relationship", <attrs>, "resourceCollection": [...], <reverse fields>, "properties": { "_ref", "_refProperties" } }`.
- **has many** → an array wrapper whose `items` is the relationship node:
  `{ "type": "array", <attrs>, "returnByDefault": false, "items": { "type": "relationship", "resourceCollection": [...], <reverse fields>, "properties": {...} } }`.

**Attribute placement.** `viewable` / `searchable` / `userEditable` /
`returnByDefault` live on the **outer** property (the array wrapper for
has-many, the relationship node for has-one). `required` is carried in the
object's `schema.required` (relationships _can_ be required —
`test_from.firstName` aside, `test_obj2.asdf` is in `required`). `validate`
lives on the **relationship node** (top-level for has-one, inside `items` for
has-many). `title`/`description` on the outer property.

**Reverse cardinality is the type of the reverse property _on the target
object_** — there is no reverse-cardinality field on the source. The three
reverse options:

| Reverse  | Source relationship node                                  | Reverse property on target                                           |
| -------- | --------------------------------------------------------- | -------------------------------------------------------------------- |
| has none | `reverseRelationship: false`, no `reversePropertyName`    | **none created** (one-way)                                           |
| has one  | `reverseRelationship: true`, `reversePropertyName: <rev>` | a `type:"relationship"` property named `<rev>`, cross-linked back    |
| has many | `reverseRelationship: true`, `reversePropertyName: <rev>` | a `type:"array"`/`items:relationship` property named `<rev>`, linked |

A bidirectional pair cross-links: the source's `reversePropertyName` is the
reverse property's key and vice-versa, and **both** carry
`reverseRelationship: true`. Self-referential relationships (source == target,
e.g. `test_obj2.asdf` ↔ `test_obj2.obj2`) put both properties on the one
object.

**No server-side cascade.** Creating/editing a relationship with a reverse must
write the reverse property on the target object itself — so an add/edit is a
**whole-document RMW touching two objects** (or one, when self-referential),
_not_ a single-object splice. Reconciliation on edit: if the reverse cardinality
drops to none, or the target is repointed, the tool must remove/move the old
reverse property (the server won't). `config/managed` PUT accepted every combo
with 200 and stored verbatim.

**A dangling reverse stays dangling, at runtime too** (verified 2026-08-21).
No cross-object validation runs on write (see above), so a
`reversePropertyName` naming a property the target never got is accepted and
stored — and Ping ships six of them: `alpha_application.members`/`owners`/
`roles` and their `bravo_` twins name `alpha_user.applications`,
`alpha_user.ownerOfApp` and `alpha_role.applications`, none of which exist in
`alpha_user`/`alpha_role`. The missing side is **not** inferred from the
source's declaration; it is absent from the runtime as well as the schema:

| Request                                             | Result              |
| --------------------------------------------------- | ------------------- |
| `GET /openidm/managed/alpha_user/<id>/roles`        | 200 `{"result":[]}` |
| `GET /openidm/managed/alpha_user/<id>/applications` | 404 Not Found       |
| `GET /openidm/managed/alpha_user/<id>/bogusField`   | 404 Not Found       |

A declared-but-uncreated reverse is indistinguishable from a field name nobody
ever mentioned. Consequences:

- **Generated types are right to omit it.** A missing member in
  `idm/types/managed/alpha_user.d.ts` reflects the tenant, not the generator.
  `aic workspace update` names every dangling pair it finds;
  `managed::ops::dangling_reverses` is the audit behind that warning.
- **There is no traversal from the target side.** Query the source instead:
  `managed/alpha_application?_queryFilter=/members/_ref eq "managed/alpha_user/<id>"`.
- **The relationship editor treats it as its own state**, labelled
  `declared, missing on target`, rather than folding it into one of the three
  choices. Reporting it as `has one` made an otherwise-untouched save create
  the property on the target; reporting it as `has none` made the same save
  strip the source's claim. Both are decisions the operator did not make, so an
  untouched reverse is re-written verbatim and stays dangling. Cycling the field
  leaves that state and cannot return to it — authoring a _new_ dangling
  declaration is not on offer — so clearing the claim, or creating the missing
  property, is an explicit choice either way.

Caveat on the evidence: the sandbox holds no `alpha_application` records, so the
404s establish that IDM registers no route for the property, not that a
populated read would skip it.

**An edit keeps what the editor does not model.** Both surfaces rebuild the
property out of typed fields (`managed::ops::source_property`), so every key
outside that vocabulary — `policies`, the console's `id`/`notify`/`notifySelf`,
the `required`/`labelText` on a custom `_refProperties` definition, a resource
collection entry pointing outside `managed/` — is carried across from the
property the edit opened rather than reconstructed (`ops::carry_unmodelled`).
The property also goes back to the `schema.order` slot it came from instead of
to the end. Keys the form _does_ model are still rewritten from the form, so
clearing a title clears it and repointing a target drops the entry it left.

**`resourceCollection[].query` is required by the console, not by the API**
(corrected 2026-08-04 — see `99-quirks-and-open-questions.md`). The console
additionally writes `id`/`notifySelf`/`label`/`notify`/`propName`; those really
are cosmetic, and the minimal shapes in the table above round-trip. `query` does
not: omit it and every console page that renders the property fails to load.
Always write

```json
"query": { "fields": [], "queryFilter": "true", "sortKeys": [] }
```

on each `resourceCollection` entry, on **both** ends of a bidirectional pair.

**`_refProperties` are per-side.** The baseline is
`"_refProperties": { "type": "object", "properties": { "_id": { "type": "string" } } }`.
Custom relationship properties (e.g. `test_obj2.asdf._refProperties.relProp`)
are added only on the side where they were defined — the reverse side kept just
`_id`. Console shape for a custom one:
`{ "label": "...", "type": "string", "required": false, "propName": "<name>", "labelText": "..." }`;
minimal `{ "type": "...", "label": "..." }` is sufficient.

**Backlog:** the console does not appear to guard cardinality _reductions_ (e.g.
has-many → has-one) against existing instance data that would violate the new
bound; detecting that pre-write (query the relationship edges first) is a
possible future safety check, not done here.

### Relationship storage and `repo.ds` mappings (verified 2026-10-26)

A relationship property was observed in one of two modes, and both can work:

- **Mapped.** `config/repo.ds` has an entry under
  `resourceMapping.genericMapping."managed/<obj>".properties.<prop>`. The side
  that holds the link has
  `{"type": "reference", "ldapAttribute": "fr-idm-reference-<n>", "resourcePath": "managed/<target>", "isMultiValued": …, "primaryKey": "uid"}`;
  the reverse has
  `{"type": "reverseReference", "propertyName": "<forward>", "resourcePath": "managed/<source>", "isMultiValued": …}`.
  A link's `_refProperties._id` has the shape `<uuid>-<counter>`.
- **Generic.** No mapping, and `_refProperties._id` is a plain UUID. Where
  those links are stored is inference — presumably IDM's generic relationships
  table, but `/openidm/repo/relationships` is 403 to the service account.
  E21 on 2026-11-05 got the same 403, body `Access denied`. What a
  console-created pair writes was not measured.

Either way, the forward and reverse sides report the **same**
`_refProperties._id` for a link. The id shape matched the mapping mode on every
link probed, but that is an observed association over a handful of links, not a
documented allocation rule; treat it as a hint, never as a classifier.

A custom attribute declared on one side only is one value on that shared edge
(verified 2026-11-05, E21). `status` was declared on the parent end of
`children` / `gchildren` and not on the child's reverse. Both sides'
relationship reads returned `_refProperties` keys `_id`, `_rev` and `status`.
A patch of the child's has-one subresource changed the status the parent
read, and a patch through the parent changed the status the child read,
mapped and generic. The write moved the mapped parent's `_rev` and not the
generic parent's, and not the child's, from either side. `GET` of the object
omits relationship fields unless `returnByDefault` is true. `GET` with
`_fields=<rel>` returns the edge either way. With `returnByDefault` false, a
plain-field `onUpdate` on either object saw no relationship field in
`object` or `oldObject`. With it true, both sides' plain-field hooks saw the
edge, including `status`. The schema note above still holds: the declaration
is per side. The stored value is not. Detail:
`pocs/managed-aggregate-cas/RESULTS.md`, "E21".

**`PUT config/managed` did not write `repo.ds` in either operation tried** —
creating a pair, and renaming a mapped property (below). A has-many ↔ has-one
pair created with `aic managed relationship set` between two fresh types got no
mapping, re-checked over two minutes, and navigated fully in generic mode:
link from the forward side, read from both sides, one shared edge id. Not every
query filter works there — see "Querying a relationship collection" below. The mapped
pairs on the sandbox (`test_from` ↔ `test_to`) date from those types being
opened in the console (99-quirks, 2026-08-04), so the console writing mappings
is an inference, not an observation.

**`/openidm/schema/managed/<obj>` refused every write form tried**, with the
service-account bearer. It serves the object's schema on `GET`, but
`PUT …/properties/<p>` is 400 "Create not supported", the same `PUT` with
`If-Match: *` is 501, and `PUT`/`PATCH` on the object and `POST ?_action=…` are 501. Those five forms are all that was tried; a write route needing another
shape, version or credential is not ruled out.

**Superseded 2026-11-01** for the route itself, not for the service account:
the console maps a pair through `PUT …/properties/<p>` with
`Accept-API-Version: resource=2.0` and a quoted `If-Match: "*"`, and the
service account is refused that form too. See "Converting a pair between
storage modes" below.

#### Converting a pair between storage modes (measured 2026-11-01)

Measured on the sandbox's test objects, from an operator's console HAR, and
with one dry-run promotion on a dev → UAT pair (undone; see "Verified
against").

**The console's route.** Saving an existing relationship in the console sent
one request: `PUT /openidm/schema/managed/<obj>/properties/<key>` with
`Accept-API-Version: resource=2.0` and `If-Match: "*"`, a body equal to the
property as `GET` returns it plus `"notifySelf": false`, and the operator's
user session. It returned 200. Comparing the console's own `repo.ds` reads
before and after, it added exactly two entries: the forward end as a
`reference` on `fr-idm-reference-8`, and the reverse as a `reverseReference`.
**The server chose the column**; the request named none. A second console save,
of another pair, took `-9`. The console's source (`platform-ui`,
`SchemaApi.saveSchemaProperty`) adds `?waitForCompletion=true`, which the same
source describes elsewhere as waiting "for the config change to propagate
before resolving"; the console build captured did not send it.

**The service account cannot use that route.** The same `PUT`, with or without
`waitForCompletion=true`, is `403 "Access denied"` — including a byte-for-byte
`PUT` of an already-mapped property's own `GET` body. Nothing changed on a 403:
`repo.ds` was byte-identical and existing links still resolved. IDM's
`/openidm/info/login` names the service account's roles as
`internal/role/openidm-svcacct` and `internal/role/openidm-authorized`, and no
`config/access` rule grants either `update` on `schema/*` (the account's
`config/*` writes are evidently authorised outside `config/access`). An empty
body is `400 Invalid relationship schema`, so validation runs before the access
check. fr-config-manager v1.9.0 `fr-config-push` replays pulled schemas through
this same route with a service account's `fr:idm:*` scope; from its source it
should meet the same 403 — not run.

**The service account can write the mapping into `repo.ds` itself.** A
whole-document `PUT config/repo.ds?waitForCompletion=true` adding the same two
entries (forward `{"type": "reference", "ldapAttribute":
"fr-idm-reference-<n>", "primaryKey": "uid", "resourcePath":
"managed/<target>", "isMultiValued": <bool>}`, reverse `{"type":
"reverseReference", "resourcePath": "managed/<source>", "propertyName":
"<forward>", "isMultiValued": <bool>}`) was 200, re-read identical, and a link
written afterwards resolved from both ends; `aic managed relationship verify`
confirmed both ends mapped at runtime. Ping's own page says to manage
relationships "only [with] the admin console or the Schema API" and that
"other methods might cause your data to de-sync"; nothing measured here showed
a de-sync, but this is the "other method".

**Converting a pair hides its existing links; it does not delete them.**
Measured both ways round on generic pairs with links:

| Step                                         | Existing generic link                                         | Link written while mapped   |
| -------------------------------------------- | ------------------------------------------------------------- | --------------------------- |
| Console save (pair becomes mapped)           | `null` on the forward end, absent from the reverse collection | —                           |
| `aic`-style `repo.ds` write (becomes mapped) | `null` forward, absent reverse                                | resolves from both ends     |
| Mapping removed again (back to generic)      | **back**, resolving from both ends                            | `null` — now the hidden one |

So each store keeps its own links and `repo.ds` only chooses which one IDM
reads. A hidden generic link cannot be read back (`/openidm/repo/relationships`
is 403 to the service account), so anything that converts a pair with links
must read them **before** the switch and write them again after it. This is
the operator-reported "re-saving a relationship in the console breaks its
existing links". A JSON-patch `replace` with `"value": null` is
`400 … not a valid JSON patch`; `remove` unlinks a has-one end.

**Columns are `fr-idm-reference-1` to `-10`, numbered per object.** A
`repo.ds` naming `fr-idm-reference-11` was accepted (200) and the first link
write through it was `400 … objectClassViolation … prohibitedAttribute
fr-idm-reference-11`, which matches Ping's "objects are limited to 10 custom
relationships". `managed/test_obj2` and `managed/test_from` each hold a
`fr-idm-reference-1`, so the column is per object, not per tenant. Ping's page
also warns that a deleted relationship's attribute can be reused and its
orphaned values "unpredictably reappear"; reusing a freed column was not
measured.

**A new object type has no `repo.ds` entry of its own.** Creating two types and
a pair between them through `config/managed` left `repo.ds` unchanged; such a
type falls under `genericMapping."managed/*"` (`dnTemplate
"ou=managed,dc=openidm,dc=example,dc=com"`). Adding a per-type entry
(`dnTemplate "ou=<obj>,ou=managed,dc=openidm,dc=example,dc=com"`,
`objectClasses ["uidObject", "fr-idm-generic-obj"]`, `jsonAttribute
"fr-idm-json"`, `jsonQueryEqualityMatchingRule "caseIgnoreJsonQueryMatch"`,
`properties {}`) left an existing record and its generic link readable and new
records creatable; mapping the pair then behaved as in the table.

**Deleting the type leaves its per-type entry (2026-11-28).** Two throwaway
types, `relationship set … --wait-activation --force --probe-prefix`, then
`relationship delete --remove-mapping --force` and `object delete` of both:
`config/managed` matched its pre-test backup, but `repo.ds` still held
`genericMapping."managed/<obj>"` with `properties {}`. It was removed by a
whole-document `PUT ?waitForCompletion=true` from a fresh read, and `repo.ds`
then matched its backup. The guarded CLI command for an already-deleted type
is `aic managed relationship repair <obj> --empty-entry`. Use
`aic managed object delete <obj> --remove-mapping` to plan both changes
together. It confirms the schema delete before removing the generated empty
entry through the same repair workflow. In a second sandbox run on
2026-11-28, the activation probe was read back and deleted, and both
throwaway record collections were confirmed empty. After relationship
deletion left the empty entry, rename refused it and
`object delete --remove-mapping` removed it. After deleting both types,
fresh reads of both config documents matched their pre-test backups
ignoring `_rev`.

**Reported from a client tenant (2026-11-03), not reproduced here:** a record
created _immediately_ after a new per-type entry went in landed in the old
generic store; once the entry activated the record could no longer be read, and
reverting the entry exposed it again. Waiting before creating records avoided
it. How long activation takes is unmeasured. `relationship set`/`map` print a
warning after any write that adds a per-type entry
(`storage::activation_warning`). `--wait-activation` does not wait a guessed
interval either: it writes a probe record, as measured below.

**Not reproduced on the sandbox (2026-11-09).** Two throwaway pairs, plain
`{}` creates, every record read back by id and counted by `_queryFilter=true`
60 s or more after the last create. Run 1 created a record every ~1.1 s from
0.8 s to 52 s after `relationship set` returned (45 records). Run 2 created one
every ~0.4 s from 3 s _before_ `set` started, through the 4 s it ran, to 25 s
after it returned (76 records). Every record in both runs read back `200` and
both query counts were complete, including those created before the per-type
entry existed and during its write, and the run-2 records again several minutes
later. So no activation lag was observable here at any timing, and there is no
measured interval to wait for; the warning stays. What differs on the reporting
tenant is unknown.

**No validated read-only activation signal was found (2026-11-14).** A
pending activation state could not be reproduced on this sandbox. The checks
did not establish known pending and active runtime controls, so unchanged
post-write responses cannot exclude a signal that flipped before sampling.
Throwaway types `zzemuR3A_thing`, `zzemuR3A_ou`, and `zzemuR3A_rec` were
created for the checks and deleted afterwards; `config/repo.ds` was backed up
and restored to that backup.

- Config read-back of the new `genericMapping` entry was immediate, for
  `PUT /openidm/config/repo.ds` (0.102 s, 200) and the same PUT with
  `waitForCompletion=true` (0.272 s, 200). The entry was present on the first
  re-read. This establishes config visibility, without identifying the live store.
- A record created in the generic store before the entry, and one created
  immediately after it (body `{}`), both stayed `GET` 200 by id for the whole
  ~20 s watch. The earlier record stayed readable after the entry was removed.
  This control shows that immediate readability does not establish cutover.
  The 2026-11-03 failure mode did not occur here.
- **Candidates without a pending-state control:** `_queryFilter=true`
  (plain, with `totalPagedResultsPolicy=EXACT`, and `_countOnly` with
  `Accept-API-Version: protocol=2.2,resource=1.0`) kept the same envelope.
  `resultCount` changed because a record was added. `info/ping` stayed
  `ACTIVE_READY`. These observations do not disprove either candidate.
- **Blocked or unavailable:** `GET /openidm/repo/managed/<object>` stayed
  403, preventing inspection. `info/config`, `maintenance`, and `config/repo`
  were 404. These provide no evidence about runtime activation.
- **Disproved as a sufficient signal by a control:** the missing-id 404
  changed from an OU message to a uid-under-OU message when the per-type entry
  was added (first poll, dt 0.0 s), and remained that way for 15 s after removal.
  Creating one generic record, with no per-type entry, flipped the same message;
  deleting that record left it flipped. `managed/alpha_lock`, without a per-type
  entry, also returned the uid form. OU existence therefore cannot establish
  per-type store activation.

`relationship set` and `relationship map` offer a consented fallback,
`--wait-activation[=SECONDS]` (default 60, from 1 to 3600). The plan lists
script-shaped hooks and sync mappings for the affected types, including hooks
on managed targets of those mappings. The command requires terminal consent
or `--force`. On map, one `--force` approves the conversion and the requested
probe. `--yes` authorizes production writes. If either inventory is unreadable,
the command refuses even with `--force`.

A refusal of consent, including a non-interactive invocation without
`--force`, leaves tenant configuration untouched. The command re-reads the
inventory after consent, before recording undo or saving the capture and
sending the configuration writes. For a consented probe, `set` also checks
`config/managed` for drift immediately before the PUT. The check narrows the
window for overwriting a concurrent edit but cannot close it because this
revisionless document has no conditional write. Pause other managed-schema
writers through the write.

The command checks the inventory again before each probe. If the inventory
changed or cannot be re-read after configuration landed, the command reports
the confirmed writes and per-type outcomes, exits non-zero, and preserves any
recovery ids from earlier probes.
The shared probe deadline starts after the first post-write inventory recheck.
A later recheck that starts but exceeds the deadline counts as unreadable
inventory. Expiry before the next recheck starts still yields `not_confirmed`.
Map retains its capture without starting link restoration after that refusal.
Verify the configuration before resuming with the retained capture. Once an
entry is installed, mapping it again does not repeat the probe.

After a write adds a per-type entry, the command creates one probe in each
such type with `POST /openidm/managed/<object>?_action=create` and the planned
`_id`. This is the create-only path described above. The default id is a
random UUID. With `--wait-activation`, `--probe-prefix PREFIX` prepends a
literal prefix to that UUID. The prefix must have 1–64 ASCII characters,
start with a letter or digit, and contain only letters, digits, hyphens or
underscores. The plan shows each
full id before consent. The probe reads the id, deletes the record, and
confirms absence with GET 404. Create is never retried. `--dry-run` writes
no probe.

One shared deadline bounds create/read waits across all newly mapped types.
No create starts after it. Each started type gets a separate **15-second
cleanup allowance**. An outstanding create is awaited for up to the first ten
seconds of cleanup, reserving time for deletion and confirmation. Each
cleanup request waits at most two seconds. Transient DELETE failures retry
within the allowance with confirm reads. A missing read cannot settle an
outstanding create. An unsettled write or unresolved cleanup retains the full
id and requests manual removal. Ctrl-C can cancel the inventory refresh and
preserve the confirmed-write report. Once a probe starts, Ctrl-C is latched
until bounded cleanup finishes. Further Ctrl-C presses do not skip cleanup.

`--json` adds `storage_activation` with `outcome` `readable`,
`not_confirmed`, `refused`, or `not_needed`, plus `interrupted`, timing
where applicable, and per-type details with any recovery id. The partial
progress report lists `confirmed_writes`. `readable` means the command read the probe within the
deadline and confirmed its deletion. It does not establish storage cutover.
`not_confirmed` covers timeout, a rejected create, interruption, or
unresolved cleanup. Ordinary unconfirmed probes keep the command successful.
A post-write refusal or interruption exits non-zero after rendering progress.
`not_needed` means no per-type entry was added. Without the flag the command
only warns and omits `storage_activation`. The separate `activation` field
reports relationship-end liveness.

**Promotion (measured 2026-11-02, three real dev → UAT promotions of
throwaway types).** `repo.ds` is promoted as a **whole document**: after each
promotion UAT's `repo.ds` was byte-equal to dev's, including when the
promotion _removed_ a mapping and two per-type entries that by then existed
only in UAT. So a mapping present only in the upper environment is deleted,
not merged. Links are records and are not promoted: UAT's three generic links
on the converted pair were hidden from the record field and the reverse end
immediately after the mapping landed, exactly as in the table.

The report is not a reliable signal for `repo.ds`. A promotion whose only
change was the mapping listed `IDMConfig / Uncategorized — 1 modified:
repo.ds`; one that also deleted the two probe types listed only `Managed
Objects — 2 deleted`, and the 2026-11-01 dry run that added types and a
mapping listed only `Managed Objects — 2 added`.

**Renaming a mapped relationship through `config/managed` breaks it.** Measured
by renaming `test_from.hasOnehOne` (mapped, reverse `test_to.hasOneHasOne`) to
`hasOneRen` and repointing the reverse's `reversePropertyName`; the `PUT` was a
200 and `repo.ds` did not change. Probed within about a minute of the rename;
whether the state below persists, or settles, was not checked:

| Read or write                           | Result                                                            |
| --------------------------------------- | ----------------------------------------------------------------- |
| Existing link, from the renamed forward | absent                                                            |
| Existing link, from the reverse         | still present                                                     |
| New link written on the forward side    | present forward, plain-UUID id (generic), **absent** from reverse |
| New link written on the reverse side    | `400 "No reference configured for relationship."`                 |

Restoring the original document (byte-identical) brought the existing link back
on the forward side. So the failure is a **mixed** pair: one side's mapping no
longer names the property the other side declares, and reads and writes go to
different stores. Mode alone is not a health check: both modes can work, and
this pair broke while one side was still mapped. This is why `aic` refuses
every relationship key rename, forward or reverse. Renames on a generic pair
and reverse-only renames were **not** measured; refusing them is a precaution,
not evidence about them.

**Retargeting a mapped end breaks it** (measured 2026-10-26 on
`test_from.hasOneHasNone`, mapped `reference`, no reverse). After `aic managed
relationship set … --target test_from` (was `test_to`) the `PUT` was a 200 and
`repo.ds` still named `managed/test_to`. A link write to an existing
`test_from` record was `400 "the resource … referenced in field
'/hasOneHasNone' does not exist"` — it resolved against the mapping's old
`resourcePath` — and that failed `PATCH` **still removed the end's existing
link** (the record's `_rev` moved and the property read `null`). So `aic`
refuses a retarget when either old end is mapped. Only a mapped `reference`
with no reverse was measured; refusing the same move when the mapped end is a
`reverseReference` is a precaution.

**Deleting a mapped end leaves its mapping** (same probe): after `aic managed
relationship delete`, `repo.ds` still held the `fr-idm-reference-7` entry on
three reads over a minute. Recreating the **same key with the same target**
through `config/managed` picked that mapping up again: a new link had the
mapped `<uuid>-<counter>` edge id and was found by `<key> pr`. So delete is
allowed, with a note naming what stays mapped. What a leftover mapping can
then contradict is checked on the whole resulting document, at the one function
every `config/managed` write goes through (`managed::api::replace_managed_confirmed`,
`managed::verify::transition_refusal`): an end recreated over a mapping naming a
**different** target (the retarget state above), a pair recreated with a new
key whose partner's `reverseReference` still reads through the old one, a pair
left with one end mapped, and a scalar reusing a mapped key. Only the first is
the measured state; the others are the disagreements `verify` reports, refused
because nothing has shown them to be harmless. An object rename that a mapping
names — its own `managed/<obj>` entry, or another mapping's `resourcePath` — is
refused on the same reasoning; that one is inferred, not measured. The boundary
refuses it too, as any write that removes one object while adding another,
because an undo replays a rename as a whole document. A disagreement counts as
already present, and so does not block a write, only when every read of the
document before it — the one the change was built from, and the boundary's own
— holds the same disagreement between the same ends. Under Q14 either read can
be stale, so the guarantee is relative to what was read, not an atomic tenant
state. Mapping `isMultiValued` is not compared against the schema's array
shape; whether a mismatch there matters is unmeasured. The config document was
restored from a backup afterwards and re-read for five minutes.

A mapping can also outlive its property: the sandbox's `managed/test_from`
mapping still lists `hasOneHasOne`, which `config/managed` no longer declares.

Not established: what exactly the console writes; whether delete-and-recreate
is a repair for a mixed pair (it reused the mapping for an end with no
reverse, which is not the same question); and an operator-reported `400 Invalid relationship schema`
when re-creating a relationship whose reverse has a stale mapping. A
`config/managed` `PUT` of that state was a 200 here, which says only that
config validation accepts it — not where the operator's 400 came from. `aic`
refuses that write before sending it, and removing the stale mapping (below)
let the same `set` through.

#### Removing a stale mapping (`aic managed relationship repair`, measured 2026-10-31)

All on the sandbox's `test_from` / `test_to` types and throwaway records, with
both config documents saved first and restored byte-identical afterwards.

**A JSON `PATCH` does not edit `repo.ds`.** `PATCH /openidm/config/repo.ds`
with `[{"operation":"remove","field":"/resourceMapping/genericMapping/managed~1test_from/properties/hasOneHasOne"}]`
was a `200` whose body still held the entry, and three re-reads were
byte-identical to the document before it. Whether CREST honours the `~1`
escape in that field path was not separated from "PATCH is ignored here"; it
does not matter to `aic`, which never patches this document.

**A whole-document `PUT` does.** The read document with one entry deleted,
sent back with `PUT /openidm/config/repo.ds`, was a `200` whose body equalled
the document sent, as did every re-read (four, over 30 s). Three removals
were measured:

| Removed                                                                                                                                                            | Afterwards                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test_from.hasOneHasOne`, a stale `reference` nothing read through                                                                                                 | the mapped pairs left alone still resolved both ways and a new link on one got a mapped `<uuid>-<counter>` id; `set test_from.hasOneHasOne` with a reverse, refused before, succeeded and its links resolved both ways |
| `test_to.hasOneHasOne`, a stale `reverseReference` whose forward `test_from.hasOnehOne` was also stale (the state `relationship delete` of the reverse end leaves) | `set test_from.<new key> --reverse-key hasOneHasOne`, refused before, succeeded and its links resolved both ways                                                                                                       |
| `test_to.hasOneHasOne`, a stale `reverseReference` whose forward `test_from.hasOnehOne` was still declared and mapped (no reverse)                                 | the forward's existing link read back with the same mapped edge id, a new link on it got a mapped id, and both were found by `hasOnehOne pr`                                                                           |

`alpha_user` records still read `200` after each write.

So `aic managed relationship repair <object>.<key>` removes exactly one
relationship mapping that names no declared property, by that `PUT`. It reads
both documents, plans, asks (or takes `--force`), passes the production gate,
then re-reads both and refuses if `repo.ds` changed at all or the plan no
longer holds; backs the document up to `.aic/backups/repo.ds-<tenant>-…json`;
sends the whole document; and polls for up to 30 s until a read equals what
was sent. A read still equal to the old document — the PATCH behaviour above
— or to a third document is reported and exits non-zero, judged over every
read rather than the last, as does a failed send, which is never assumed not
to have landed. Only `genericMapping."managed/<obj>"` is edited: a mapping
found only under another section is refused, and so is a key mapped in more
than one section, because which copy IDM honours is unmeasured and removing
one would not leave the key unmapped. Where two sections disagree, the
guards read a relationship mapping in either as "mapped", and `verify` and the
`config/managed` write boundary report the disagreement itself as a finding
(`MappingConflict`), so a write that introduces a relationship over it is
refused. No resource appears in both sections on the sandbox. The sandbox's `repo.ds` also
maps four objects (`alpha_group`, `bravo_group`, `teammember`,
`teammembergroup`) under `explicitMapping` — none of them declared in its
`config/managed` — so an object's own mappings are read from **every**
section that has a `managed/<obj>` entry, by `verify`, `managed get` and the
write guards alike; reading `genericMapping` alone would take "mapped
elsewhere" for "not mapped" and let a retarget through. It never adds or edits a
mapping, and it refuses what was not measured: a declared property (even one
declared as a scalar), IDM's own `_meta` / `_notifications`, a mapping
another `reverseReference` reads through (a stale one is named, to be
repaired first — the order the second row above used) — looked for in every
section of `resourceMapping` and on every resource, because the sandbox's
`explicitMapping."internal/role".authzMembers` and
`genericMapping."internal/notification".target` are `reverseReference`s
reading through `managed/alpha_user` — and an object `config/managed` does
not declare. An object's last mapped property is removed and its per-type
entry kept with `properties: {}` (since 2026-11-09): that is the state a newly
added per-type entry starts in, measured above to keep records readable and
creatable. `relationship repair <object> --empty-entry` removes the empty entry,
for a deleted type or a type that still exists, **only when it is the layout
`aic` generates** (`storage::generated_entry`; any other value or extra field is
refused by name), by the same recheck/backup/
whole-document `PUT`/read-back path. Measured 2026-11-10 for an existing type
(below, "Empty per-type entry removal"); for a deleted type on 2026-11-09 (the
dated entry at the end of this file).
Measured 2026-11-09 on a throwaway pair whose ends were each their type's only
mapping, one end holding 45 records: `delete --remove-mapping --force` removed
both mappings reverse end first, each confirmed by re-read, leaving both
per-type entries with `properties: {}`. After 30 s all 45 records still counted
by query, and a new record on each type created and read back `200`.
Whether links written while a key was mapped reappear if the key is
recreated after a repair was not measured.

`aic managed relationship delete <object>.<key> --remove-mapping` chains the
two (measured 2026-11-01 on `test_from.hasOnehOne` ↔ `test_to.hasOneHasOne`,
both mapped): one `config/managed` write removing both ends, then
`test_to.hasOneHasOne`'s `reverseReference` and `test_from.hasOnehOne`'s
`reference` removed in that order, each confirmed by re-read. The resulting
`repo.ds` equalled the document before it minus exactly those two entries.
Both documents were restored from copies taken first, and four re-reads over
a minute matched them.

#### Checking a pair (`aic managed relationship verify`, measured 2026-10-26)

`verify` reads `config/managed` and `config/repo.ds` and reports a pair whose
ends **disagree**: exactly one end mapped (the measured broken state), a
`reverseReference` whose `propertyName` is not its partner's key, a mapping
whose `resourcePath` is not a declared target, both ends mapped with the same
`type`, a relationship mapping on a property declared as a scalar, and a
`repo.ds` entry naming a property `config/managed` does not
declare. Mode alone is never a finding. A relationship with several
`managed/` targets is one pair per target; a non-`managed/` target is listed as
unchecked. It then samples links from both ends
and requires the far end to list the near record under the **same**
`_refProperties._id`. A pair whose ends have no links in the records read is
reported **untested**, not healthy. Measured shapes it relies on:

| Read                                                                       | Mapped end                      | Generic end           |
| -------------------------------------------------------------------------- | ------------------------------- | --------------------- |
| `managed/<obj>?_queryFilter=<key> pr`                                      | finds the linked record         | **finds nothing**     |
| `managed/<obj>/<id>/<key>?_queryFilter=_refResourceId eq "<near>"` (array) | the edge, same `_id` as forward | same                  |
| `managed/<obj>/<id>/<key>` on a singular end                               | not tried                       | `501 Not Implemented` |

So links are found by paging records with `_fields=_id,<key>`, never by `pr`,
and a singular far end is read with `_fields` on the record.

**The `pr` asymmetry is how `verify` tells the stored config from the running
one** (measured 2026-11-01, sandbox). `repo.ds` is stored configuration, and
nothing else says whether IDM has loaded it. With a link in place,
`managed/<obj>?_queryFilter=_id eq "<id>" and <key> pr` found the record on
every mapped end tried — `test_from.hasOnehOne`, `test_from.hasOneHasMany`,
`test_from.hasOneHasNone` (references) and `test_to.hasManyHasOne` (a
`reverseReference`) — and found nothing on the generic pair `test_from.aicRel` ↔
`test_to.revAicRel` with a link present on both ends. `verify` runs that query
for one resolved link per direction and for both ends of a `--probe` link, and
reports a stored mapping the query does not see (or the reverse) as a finding.
Only the agreeing cases have been observed; the two disagreements are
reported, not explained.

**A required has-one cannot be emptied from its own side** (measured
2026-11-01, sandbox). `test_from.aicRel` is listed in `schema.required`. A
`--probe` through it wrote its test link, and the cleanup `PATCH` removing the
property was refused `403 Failed policy validation` (`REQUIRED`), stranding the
link. `DELETE managed/test_to/<id>/revAicRel/<edgeId>` — the same edge through
the generic has-many reverse collection — returned 200 and emptied
`test_from.aicRel` with no policy complaint, and was used to clean up. So the
policy check runs on a write to the record holding the required property, not
on the edge. `verify --probe` now refuses to probe a pair with a required end
rather than rely on that.

Positive and negative control, sandbox: with one link on each of the mapped
pairs `hasOnehOne` ↔ `hasOneHasOne` and `hasManyHasMany` ↔ `hasManyhasMany`,
every sampled link resolved in both directions. After the rename above was
reproduced (`hasOnehOne` → `hasOneRen` through `config/managed`), `verify` on
the pair reported the partner mismatch, the mixed mapping, and the existing
link as not listed by the renamed forward end, and exited non-zero.

Two side effects observed while restoring, both worth knowing before running
such a probe: record reads (`managed/test_from/<id>`) returned **404 for a few
seconds** after the restoring `config/managed` `PUT` and then recovered with
data intact; and the restore itself was **lost** — a `200`, a read equal to the
backup, then the renamed document on every read for over two minutes until a
second `PUT` — Q14 again (`99-quirks-and-open-questions.md`).

### Querying a relationship collection (verified 2026-10-31)

"Generic works" holds for navigation — reading the property, `GET`ting the
collection, and linking from either end — but **not for every query filter**.
Measured on the sandbox against a throwaway generic pair (a has-one forward
with a has-many reverse, plus a has-one ↔ has-one pair, both created through
`config/managed`, no `repo.ds` entry) and, as the control, the mapped
`alpha_role.members` ↔ `alpha_user.roles`. Each row filters the has-many
collection `managed/<obj>/<id>/<rel>` for a link the collection is known to
list:

| `_queryFilter` on the has-many collection | Generic pair   | Mapped pair |
| ----------------------------------------- | -------------- | ----------- |
| `true`                                    | lists the link | lists it    |
| `/_refResourceId eq "<id>"`               | finds it       | finds it    |
| `/_ref eq "managed/<obj>/<id>"`           | **0 results**  | finds it    |
| a target field, e.g. `/userName eq "…"`   | **0 results**  | finds it    |

And on both pairs:

- **A singular end's collection is 501.** `managed/<obj>/<id>/<rel>?_queryFilter=true`
  on a has-one property — forward or reverse, generic or mapped
  (`alpha_user.manager`) — is `501 Not Implemented`. Read the record with
  `_fields=<rel>` instead.
- **Filtering the parent collection on a relationship sub-field returned 0.**
  `managed/<obj>?_queryFilter=/<rel>/_refResourceId eq "<id>"` found nothing on
  either pair, so this is not a generic-only limit and the query shape itself
  may be wrong; not pursued.

So on a generic pair, filter a relationship collection only on
`/_refResourceId` — a `/_ref` or target-field filter silently returns an empty
result, which reads as "no link" rather than as an error.
`aic managed relationship verify` tries `/_ref eq` on each has-many end it
samples and reports which of the two it got; a miss on a **mapped** end counts
as a failure, because the mapped control answers it.

### Adding a reverse to a relationship that has links (verified 2026-10-31)

Measured on the sandbox with throwaway generic pairs (`config/managed` only, no
`repo.ds` entry): a has-many forward and a has-one forward, each given links
while forward-only and then given a reverse with `aic managed relationship set
… --reverse`.

**A new end is not live when the `PUT` returns.** A link written from the new
reverse end immediately after the `PUT` answered `200` and was **lost**; one
written from about four seconds on stuck. The forward end read briefly empty
(about one second) during the same window. The read-only probe

```
GET /openidm/managed/<obj>/<id>/<key>?_queryFilter=true&_pageSize=1
```

answers `404` while the end is not live — the same `404` a key that does not
exist gets — and, once live, `200` on a has-many end and `501` on a has-one end
(the has-one collection is never readable, see below). The flip took 0.0–1.1 s
across six new ends; two writes made immediately after it both stuck. `aic
managed relationship set` now polls this probe (every 0.5 s, up to 60 s) for
every relationship end its write declares, through any one record of that
object, and says when it could not: an object with no records has nothing to
probe through. An end that already existed answers the probe throughout, so a
reconfiguration of one cannot be waited on this way.

**Links written before the reverse existed are never migrated.** Every one of
them stays listed by the forward end and unlisted by the new reverse, which
`relationship verify` reports as "the far end does not list it". No write that
leaves the link in place changes that:

| Write on the near record                    | Result                    |
| ------------------------------------------- | ------------------------- |
| `PATCH replace /<key>` with the same `_ref` | 200, still one-sided      |
| `PATCH add` of a `_ref` already linked      | 200, still one-sided      |
| `PATCH remove` naming the link by value     | 200, link **not** removed |

Removing the edge and creating it again does, on both shapes — the new edge is
listed by both ends, carries the old custom `_refProperties`, and other links
on the record are untouched:

| Near end | Remove                                                                 | Create                                                                                          |
| -------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| has-many | `DELETE managed/<obj>/<id>/<key>/<edgeId>`                             | `POST managed/<obj>/<id>/<key>?_action=create` with `{"_ref": …, "_refProperties": {…}}`        |
| has-one  | `PATCH managed/<obj>/<id>` `[{"operation":"remove","field":"/<key>"}]` | `PATCH` `[{"operation":"replace","field":"/<key>","value":{"_ref": …, "_refProperties": {…}}}]` |

`replace` with `null` is a `400` ("not a valid JSON patch"), which is why the
has-one removal is `remove`. The edge gets a new `_id`. Whether `onUpdate` or
other hooks fire for either write is **unmeasured**. `aic managed relationship
relink <obj>.<key>` performs exactly these two writes for each link the far
end does not list, rechecking each link just before its writes and confirming
from the far end afterwards; `relationship set` samples the links after adding
a reverse and points at it. Because the two writes are two requests, relink
records each one in `.aic/managed-links.json` before the remove and clears it
once a read shows the link back; a later run re-creates a link that entry says
was removed and nothing replaced. It refuses to start while `relationship
verify`'s configuration checks report a problem with the pair, and skips a
link whose far end is a has-one already holding another link.

**The touched objects flap for a few seconds after any `config/managed`
write.** Measured right after `relationship set` and `relationship delete`:
`GET managed/<obj>?_queryFilter=true` answered
`404 Resource 'managed/<obj>' not found`, then 200, then 404 again on a later
request in the same run; a `PATCH managed/<obj>/<id>` of an existing record
answered `404 Resource 'managed/<obj>/<id>' not found` and wrote nothing (the
record read back unchanged). The waits observed were 0.6–1.1 s. A record that
does not exist answers a different body —
`No Such Entry: The search base entry 'uid=<id>,ou=<obj>,…' does not exist` —
so the two can be told apart, and only the router's `Resource '…' not found`
for the object or a path under it is the settling one. That a `POST` or
`DELETE` given the same 404 also wrote nothing is inferred from the router
answering, not measured. This is the "transient 404" a `verify` run straight
after a `delete` hit. `aic` retries the router 404 only within 120 s
of a `config/managed` write the same process made; otherwise a missing
property's 404 (identical shape) is reported at once rather than waited on.

Two Q14 instances turned up during the measurement
(`99-quirks-and-open-questions.md`): a reverse confirmed by re-read was gone a
minute later, and a `relationship set` issued about a second after another one
read a document without the property that one had just added, and deleted it.

### Conditional link writes and `_rev` (verified 2026-10-31)

Measured on the sandbox on one record with two has-one properties: one with a
`repo.ds` mapping and one generic. For each, the record's `_rev` was read, a
link was replaced with `If-Match: <that _rev>`, and then a second replace and a
remove were sent with the now-stale `_rev`:

| Has-one property | Link change moves the record's `_rev` | Stale `If-Match` on replace / remove |
| ---------------- | ------------------------------------- | ------------------------------------ |
| mapped           | yes                                   | `412`, nothing written               |
| generic          | **no**                                | **`200`, the write lands**           |

A link written from the **far** record moved the near record's `_rev` on the
mapped pair as well. Measured again on 2026-11-05 from the child side of a
has-many / has-one pair (`pocs/managed-aggregate-cas`, E21): an edge
`_refProperties` patch through the child, and a replace of the child's reverse
link, each moved the mapped parent's `_rev` and did not move the generic
parent's, and did not move the child's own `_rev` even when the child's
`onUpdate` ran. The reverse-link replace moved both mapped parents, the one the
child left and the one it joined. So `If-Match` on a record `PATCH` protects a
link only on a mapped end; on a generic end it is accepted and ignored, because
nothing a link write changes is in the `_rev`. `aic managed relationship relink`
and `verify --probe` send `If-Match` on every has-one write and re-read the
property immediately before it, which closes the window on a mapped end and only
narrows it on a generic one.

**A link into an occupied has-one is refused, not displacing.** Measured
2026-10-31, writing from the near end to a far record whose has-one reverse
already held another link:

| Pair                               | Write                        | Result                                                                                                                                                                      |
| ---------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| mapped has-one ↔ has-one           | near `PATCH replace`         | `400` "Field '<far key>' of managed object '<id>' is not null, and thus not available for assignment since there is an existing relationship to '<other>'"; nothing written |
| generic has-many → has-one reverse | near `POST …?_action=create` | the same `400`; nothing written                                                                                                                                             |
| generic has-one ↔ has-one          | near `PATCH replace`         | **`200`**: the near record links the far record, the far record still links the other one — one-sided, nothing displaced                                                    |

So in the three measured shapes a near-side write did not take a far
has-one's link away; the worst a race on the far end caused was a refusal or
a one-sided link. Not measured: a mapped has-many → has-one reverse, which
`aic` therefore does not assume behaves the same.

**A link write's response names the edge it created.** A has-many
`POST …/<key>?_action=create` answers with the edge itself, its top-level
`_id` the edge id; a has-one `PATCH replace` sent with `?_fields=<key>`
answers with the record and `<key>._refProperties._id`. Both equal the id a
following read lists. This is how `verify --probe`, `relink` and a restore
tell their own new link from another writer's link to the same record, which
a before/after comparison cannot; a probe whose response names no edge
removes nothing. Measured on a generic pair, and on 2026-10-31 on the
sandbox's mapped pairs (`hasManyHasMany`, and `hasOnehOne` with
`?_fields=hasOnehOne`), where both ids had the mapped `<uuid>-<counter>` shape.

Two reads distinguish a record that does not exist:
`managed/<obj>/<id>?_fields=_id` is `404` "No Such Entry", but
`managed/<obj>/<id>/<rel>?_queryFilter=true` on a has-many property is `200`
with an **empty** result — the same answer as an existing record with no
links. An empty collection is therefore not evidence the record exists; `aic`
reads the record itself before treating an empty far end as "does not list
it".

### Nullable, object and array-of-object property declarations (verified 2026-11-09)

A whole-document `PUT config/managed` that added, to a fresh custom object,
`{"type": ["string", "null"]}`, `{"type": "object"}` and
`{"type": "array", "items": {"type": "object"}}` was accepted, and the re-read
returned each declaration verbatim, with `schema.order` in the order written
(a key inserted mid-order stayed there). This is what `aic managed field add
--nullable`, `--type object`, `--type object[]` and `--after` write. Record
writes against those declarations were **not** exercised.

### Object-type rename orphans records (verified 2026-07-27)

The July sandbox probe used a custom type whose storage fell under
`genericMapping."managed/*"` at both names. Changing `objects[].name` (X → Y)
and issuing a whole-document `PUT` of `config/managed` returned 200. For
`test_from` (three records), the original name still identified the stored
records and the rename did not migrate them.

1. Immediately after the PUT, `GET /openidm/managed/X` still returns the records
   (runtime activation lags a few seconds behind config read-back).
2. After activation (~seconds): `GET /openidm/managed/Y` serves an **empty**
   collection (`resultCount: 0`, no 404), and `GET /openidm/managed/X` →
   **404**. The original records are **orphaned** in the old backend —
   inaccessible via the managed API under either name.
3. The orphaning is **soft, not destructive**: renaming Y → X back (restore the
   original config) makes all original records reappear (same `_id`s) once the
   runtime re-activates. In this wildcard layout the records survived the
   rename and detached from the managed API while the old name was absent.

`config/repo.ds` contained **no** references to custom object names when
checked on 2026-07-27. That no longer holds in general: a custom object with a
**mapped** relationship has a `genericMapping."managed/<obj>"` entry keyed on
its name, and its partners' entries carry `resourcePath: "managed/<obj>"`
([Relationship storage](#relationship-storage-and-repods-mappings-verified-2026-10-26),
2026-10-26). The July result applies to the measured wildcard layout, with
neither name having a per-type entry and no relationship mapping naming the
old type. The effect of a rename with a per-type entry is unmeasured,
including an entry with empty properties.

`aic` refuses a rename when `repo.ds` contains a per-type entry under the
old name, including an empty entry. Records created with the generated entry
use the per-type store (`ou=<old>`). A new name without its own entry would
use the wildcard `managed/*` mapping, and the effect on those records is
unmeasured.

Practical consequence for tooling: an object rename must repoint every inbound
relationship (`resourceCollection[].path == "managed/X"` → `"managed/Y"`, across
all objects) itself — no server-side cascade — and must warn that existing
records will be orphaned (recoverable only by renaming back). `config/sync`
mappings referencing `managed/X` are likewise not rewritten server-side.

### Deleting an object type (verified 2026-07-31)

Probed on the sandbox with `test_del_probe` (2 records) plus `test_del_src`
holding a relationship pointing at it; both removed afterwards and the config
re-listed to confirm nothing was left behind.

- **Removing the object's entry from `objects[]` and PUTting the document is the
  only delete route** — there is no object-level DELETE. `PUT` → **200**.
- **Records survive, exactly as with a rename.** After ~6.5s the runtime
  deactivates the type and `GET /openidm/managed/test_del_probe` → **404**.
  Restoring the object entry brings the collection back with **both original
  `_id`s intact** (activation ~3s). Deletion of a type is therefore _soft_: the
  records detach from the API surface while no configured type owns their
  backend name, and nothing is destroyed. This is what makes an undo of a
  config-level delete a genuine recovery.
- **A dangling relationship path is accepted.** PUTting a document in which
  `test_del_src.link` still has
  `resourceCollection[].path == "managed/test_del_probe"` after that object is
  gone returns **200** — no validation, no cascade. The server will happily hold
  a broken reference.

Practical consequence for tooling: a delete must sweep inbound relationships
itself (remove the property, and prune its key from `schema.order` and
`schema.required` — neither is auto-reconciled), because nothing server-side
will refuse or clean up the dangling path. `aic`'s `D` (delete object) and
`aic managed object delete` do this; `D` lists the properties before
confirming, and the CLI verb prints them after the write. The CLI asks for
consent when `--remove-mapping` has planned a separate storage removal. A property that also targets other objects is not removed — only the
deleted object's `resourceCollection` entry goes — and a standard field the
delete would remove outright is refused. That records' links to the other
targets survive the narrowing is inferred from the schema edit; it has not been
measured.

## Hook scripts (verified 2026-06-13)

Hook keys **observed in use** on the sandbox schema: `onCreate`, `onUpdate`,
`onDelete`, `postCreate`, `postUpdate`, `postDelete`. Two storage forms coexist
on the same tenant:

- **Inline** — `{ "type": "text/javascript", "source": "…" }`. Round-trips
  through `PUT /openidm/config/managed`; this is the form tenant tooling can
  edit.
- **File-backed** —
  `{ "type": "text/javascript", "file": "roles/onDelete-roles.js" }` (stock Ping
  hooks). The config API provides no way to read or write the referenced file,
  so tooling must treat file-backed hooks as **read-only markers** — never
  convert them to inline or drop them on push.

Sync tooling should detect hooks **by value shape** (any object property with
`type` + `source`/`file`), not by a hardcoded key list — which event keys beyond
the six observed are accepted/fired remains an open question.

**Hook bindings — there is no event variable (verified 2026-11-02).** A
throwaway type (`alpha_hook_probe`, since deleted) carried `onCreate`,
`onUpdate`, `postCreate` and `postUpdate` hooks that dumped their scope into a
second type's records; one `PUT` create and one `PATCH` update fired them.

- **In scope in all four:** `object`, `newObject`, `oldObject`, `request`,
  `context`, `resourceName`, `openidm`, `logger`. **Absent:** `hook`, `event`,
  `trigger`, `method`, `action`, `id`, `state`. The hook a script is attached to
  _is_ the event; to share one body across hooks, pass a literal from a
  one-line wrapper per hook.
- `resourceName` is a string, `managed/<type>/<id>`.
- `request` and `context` are **plain script objects, not Java objects**:
  `request.getClass()` throws `Cannot find function getClass`. A create shows
  `method: "create"`, `resourcePath`, `newResourceId`; a patch shows
  `patchOperations` (whether `method` is also present on a patch was lost to
  truncation — unmeasured).
- **Unmeasured:** `onDelete` / `postDelete` (`aic script list` does not surface
  them, so they could not be probed).
- **Do not dump `context`.** It includes the HTTP context's request headers, so
  a hook that logs or stores it writes the caller's `Authorization` bearer
  token. The probe's sink records held one and were deleted at once.
- A custom type created only via config (here `Terraform_lifecycle_probe`) has
  no storage entry: `PUT` create answers **500** and `PATCH` answers `404 No
Such Entry … ou=<type>,ou=managed`. `aic managed object create` produces a
  type that works.

**A custom type can carry the same hook shapes as the Ping-shipped objects.**
Verified 2026-08-15: a throwaway custom type `Terraform_lifecycle_probe` was
inserted via the usual whole-document RMW. It accepted:

- copies of `alpha_user.onCreate` / `onUpdate` (inline `require('onCreateUser')`
  / `require('onUpdateUser')` one-liners);
- a copy of `alpha_role.postCreate` (inline
  `require('roles/postOperation-roles').manageTemporalConstraints`);
- a file-backed `onDelete` pointing at the same product path
  `roles/onDelete-roles.js` as `alpha_role.onDelete`.

The config PUT stored those siblings verbatim. `alpha_user` / `alpha_role` /
`bravo_user` hook sources were byte-identical before and after. No records of
the probe type were created, so hook **runtime** was not re-fired. Empty
`globals: {}` (present on `bravo_user` hooks) is accepted on read and can be
omitted on write.

Live inventory the same day: of 26 types, only the Ping-shipped `*_user` and
`*_role` objects carried hooks. All 14 custom types (plus the two Terraform\_
relationship copies) had none. `bravo_user` onCreate/onUpdate are the only
inline hooks with a body longer than a one-line `require` (and the only ones
with a `globals` key, empty).

### Hook runtime bindings (live probe, 2026-06-13)

Probed by installing temporary `onCreate`/`onUpdate` hooks on the scratch type
`alpha_lock`, dumping bindings into the created record, then restoring the
schema byte-identical and deleting the probe records. Full sanitized results:
[`bindings/managed-hooks-idm.json`](bindings/managed-hooks-idm.json).

| Binding                                          | onCreate                                                                  | onUpdate              | Notes                            |
| ------------------------------------------------ | ------------------------------------------------------------------------- | --------------------- | -------------------------------- |
| `object`                                         | draft record, **mutable**                                                 | new state, mutable    | writes persist                   |
| `oldObject`                                      | `null`                                                                    | previous record state |                                  |
| `newObject`                                      | `=== object`                                                              | `=== object`          | alias, verified                  |
| `request`                                        | CreateRequest (`method:"create"`, `content`, `newResourceId`, …)          | `method:"update"`     |                                  |
| `context`                                        | full context chain (http headers ⚠ incl. Authorization, security, oauth2) | same                  | treat as sensitive               |
| `resourceName`                                   | `ResourcePath` (`managed/<type>/<id>`)                                    | same                  | only Java-classed binding        |
| `openidm`, `logger`, `identityServer`, `require` | present                                                                   | present               | same surface as endpoint scripts |

**Fatal gotcha:** `for (var k in this)` at hook top level throws — the
triggering request gets **HTTP 500** and the write rolls back. Any uncaught hook
exception surfaces the same way. Probe with `typeof <name>`, never by
enumerating scope.

### Caller identity through a custom endpoint (verified 2026-10-28)

A custom endpoint's synchronous `openidm.patch(...)` and
`openidm.update(...)` calls preserve the originating caller's identity in
`onUpdate`'s `context`. Read selected fields rather than serializing the
security context (its parent chain can include credentials):

```javascript
var security = context.security;
var authorization = security && security.authorization;
var actorId = authorization && authorization.id;
var actorComponent = authorization && authorization.component;
var authenticationId = security && security.authenticationId;
```

The component identifies the collection containing the actor; the actor is
distinct from the managed record being changed. A service-account bearer
identifies the service account, not a human on whose behalf an application
might be acting. An authenticated end-user caller is expected to retain its
mapped user identity by the same context inheritance, but an end-user token
was **not** exercised in this probe. This measurement also does not cover a
separate HTTP request, an asynchronous job, or a deliberately replaced context.

The probe used a temporary managed type, record, and endpoint. The hook stored
an allowlist of scalar fields in the draft record; the endpoint compared that
snapshot with its own context. For both PATCH and update, all five fields
matched: `security.authenticationId`, `security.authorization.id`,
`security.authorization.component`, `oauth2.rawInfo.user_id`, and `http.path`.
The component was `managed/svcacct`, and authentication ID, authorization ID,
and OAuth user ID were equal. Both writes changed the record as intended.
All probe resources were deleted and the complete managed configuration was
confirmed equal to its pre-probe content. The reproduce script was a scratch
file, not committed.

### Relationship properties on `onUpdate`'s `object` (verified 2026-09-07)

`object` and `oldObject` do not unconditionally contain relationship
properties. Their presence is governed by the relationship property's
`returnByDefault` setting, just as it is for an ordinary unprojected read.

A live probe put two otherwise-identical has-one relationships on a throwaway
custom type, patched an unrelated scalar, and recorded what the `onUpdate` hook
saw:

| Relationship configuration | On `object` | On `oldObject` | Related target's requested field |
| -------------------------- | ----------- | -------------- | -------------------------------- |
| `returnByDefault: false`   | absent      | absent         | n/a                              |
| `returnByDefault: true`    | present     | present        | absent                           |

The value returned by default is the relationship envelope/reference, not an
expanded related object. Setting `returnByDefault: true` is therefore enough
when the hook only needs the relationship itself (for example its `_ref`), but
it does **not** make arbitrary target fields available on `object`.

**Performance:** the supported API does not expose an internal query plan, so
do not turn this observation into a claim that the implementation issues
exactly one extra DJ query (or none). What is observable is narrower:
`returnByDefault` makes IDM resolve and serialize that relationship field on
every ordinary read and in every update binding; it does **not** retrieve the
target's ordinary fields. For a local has-one reference this is normally a
small amount of extra work and is likely cheaper than making an unconditional
second `openidm.read` from the hook. For a has-many or reverse relationship it
can be material: inline relationship fields are not pageable or filterable, so
the work and response/binding size grow with cardinality. Ping recommends the
relationship sub-resource query for large sets because it can filter and page.

Practical rule: if every update needs a has-one `_ref`, `returnByDefault: true`
is reasonable. If only one branch needs it, or the relationship can be large,
leave it false and retrieve it explicitly only on that branch (or query the
relationship sub-resource when paging matters). Benchmark with production-like
cardinality before enabling it on a hot object; this small probe is not a
meaningful performance benchmark.

For target data, explicitly project the relationship path in a script-side
read. Both relationships below returned the target's `label`, independently of
their `returnByDefault` setting:

```javascript
var current = openidm.read(String(resourceName), null, [
  "relDefaultFalse/label",
  "relDefaultTrue/label",
]);
```

This probe patched a property unrelated to either relationship, so the read and
the hook bindings referred to the same relationship state. If the update itself
changes the relationship, remember that `onUpdate` runs before persistence: do
not assume a separate read of the same resource has already observed the
incoming relationship change. The reproducible probe is
`scripts/experiment-managed-hook-relationships.sh`.

### `postCreate` versus `postUpdate` routing (verified 2026-09-07)

The post-hooks are operation-specific; `postUpdate` does **not** run after
`onCreate`:

| Request | Hook sequence                                 |
| ------- | --------------------------------------------- |
| create  | `onCreate` → repository create → `postCreate` |
| update  | `onUpdate` → repository update → `postUpdate` |

A live probe installed all four hooks on one throwaway custom type. Each hook
created a uniquely named record in a second throwaway event type. Immediately
after creating the subject, the event collection contained only `onCreate` and
`postCreate`. After PATCHing it, the collection additionally contained
`onUpdate` and `postUpdate`.

The “post” distinction means after the corresponding repository operation, not
“after either kind of write.” Both post-hooks run before any further implicit
synchronization of targets. Reproduce with
`scripts/experiment-managed-post-hook-routing.sh`.

### Concurrent `PATCH` and hooks (verified 2026-11-05)

A revision-less `PATCH` of a managed record is a compare-and-swap. IDM applies
the operations, runs `onUpdate`, and writes conditional on the revision it read.
A conflict re-reads and repeats the attempt, including `onUpdate`. A `PATCH`
with `If-Match` does not retry. The pattern this supports — facts on the
parent's own fields, derivation in a pure `onUpdate` — is written up in
[managed-object aggregates](../managed-object-aggregates.md). Per-run rows and
the driver are in `pocs/managed-aggregate-cas/`.

Storage: the parent and the side-effect sink are generic custom objects (a
per-type `genericMapping`, no property mappings). Relationship rows below name
the pair. "trace" means `onUpdate` also created one sink record per run, which
is how runs are counted; that write is inside the attempt and lengthens it.

#### Revision-less `PATCH` retries `onUpdate` and commits once

N concurrent `PATCH add /inbox/-`, no `If-Match`. Fold mode, trace on,
`postUpdate` creating one sink per commit. Three runs at each N. Every response
was `200`, every entry was stored, `derived` matched a recomputation from the
stored entries, and no retry saw the same `oldObject._rev` twice.

| N   | p50 ms (three runs) | max ms | `onUpdate` runs | `postUpdate` runs | requests retried | max runs / request |
| --- | ------------------- | ------ | --------------- | ----------------- | ---------------- | ------------------ |
| 2   | 238–352             | 352    | 3               | 2                 | 1                | 2                  |
| 10  | 628–1060            | 1315   | 36–55           | 10                | 7–9              | 8–10               |
| 50  | 3281–6225           | 8888   | 667–836         | 50                | 47–49            | 33–40              |

`postUpdate`'s distinct `_rev`s equalled the commits, so it ran once per commit.
`onUpdate` ran once per attempt: 836 sink records for 50 commits at the high
end. A side effect in `onUpdate` is repeated by every retry.

The same appends from a custom endpoint's `openidm.patch(path, null, ops)`
(`POST /openidm/endpoint/pocagg?_action=append`, config `PUT` returned `201`)
matched that. N = 10 and N = 50, three runs, all `200`, all entries present,
`derived` consistent, `postUpdate` once per commit, no retry on the same base. N
= 50 p50 was 2831–2908 ms, with 743–807 `onUpdate` runs. One uncontended pair,
fetched with `aic logs tx`: the endpoint call and a direct `PATCH` recorded the
same `userId` and the same `runAs` on the parent `PATCH` and on the sink
`CREATE`. The access event is the outer call. The script's `openidm.patch` has
no access event of its own.

A stale `If-Match` does not retry. The first `PATCH` with the read `_rev` was
`200`. The second with the same `_rev` was `412` and stored nothing further.

#### `PUT` and a client-computed array lose updates

Both of these return `200`. `onUpdate` recomputes from what was stored, so
`derived` stays consistent with the surviving entries and cannot restore what
the caller dropped.

| Call                                                           | N   | entries kept (three runs) | lost  |
| -------------------------------------------------------------- | --- | ------------------------- | ----- |
| revision-less `PUT` of a full record built from a prior read   | 5   | 1                         | 4     |
| revision-less `PUT`                                            | 20  | 1–2                       | 18–19 |
| `PATCH replace /entries` with an array built from a prior read | 5   | 1                         | 4     |
| `PATCH replace /entries`                                       | 20  | 1                         | 19    |

`PUT` carrying a revision was not measured.

#### `postUpdate` throwing, and `onUpdate` throwing

`throw { code: 500, message: "POC_POST_THROW" }` in `postUpdate`: the caller
received `500` "POC_POST_THROW", and the parent change was stored. A client that
treats that 500 as "not written" and retries appends twice.

`throw { code: 409, message: "POC_TERMINAL: …" }` in `onUpdate`, once the
derived outcome is terminal: the caller received `409` and nothing was stored.
Concurrently, threshold 5, N = 20, three runs: `5 × 200` and `15 × 409`, five
entries, outcome `closed`, `derived` consistent. The guard runs inside the swap,
on the state the write would commit.

#### A hook patching its own parent

Guarded, one request each, 90 s client timeout. Neither hung.

| Caller                                            | HTTP | ms  | `onUpdate` runs | stored result         |
| ------------------------------------------------- | ---- | --- | --------------- | --------------------- |
| `onUpdate` calls `openidm.patch` on this record   | 200  | 294 | 3               | counter 1001, 1 entry |
| `postUpdate` calls `openidm.patch` on this record | 200  | 77  | 2               | counter 2000, 1 entry |

From `postUpdate` the nested patch is an ordinary second `PATCH` after the
commit, and the guard stops a loop. From `onUpdate` the nested patch races the
attempt that called it: the two first runs shared a base revision, the nested
run committed `derived.count == 0` with the counter already moved, and the outer
attempt retried into the final entry. An unguarded loop was not measured.

#### A no-op patch

`PATCH replace /name` with the value already stored, fold mode and plain mode:
`200`, `_rev` unchanged, `onUpdate` did not run. Fold mode's hook would have
incremented `derived.runs` had it run, so the short-circuit is before the hook.
A no-op does not force a recompute. Whether a `304` is ever returned was not
measured; these two were `200`.

#### Heavy contention

`postUpdate` still created one sink per commit. With the trace sink off, retry
counts are invisible (that counter is the sink). The runner stops at the first
non-200. Nothing stopped it.

| trace | N   | HTTP      | p50 / max ms | entries | `postUpdate` | `onUpdate` runs | requests retried     |
| ----- | --- | --------- | ------------ | ------- | ------------ | --------------- | -------------------- |
| off   | 50  | 50 × 200  | 1392 / 2093  | 50      | 50           | —               | —                    |
| off   | 100 | 100 × 200 | 2454 / 3842  | 100     | 100          | —               | —                    |
| off   | 200 | 200 × 200 | 5019 / 9348  | 200     | 200          | —               | —                    |
| on    | 100 | 100 × 200 | 5194 / 9236  | 100     | 100          | 1670            | 96, max 50 / request |

All entries present, `derived` consistent, `postUpdate` once per commit. No 412,
no 5xx, no timeout, through 200 writers with the trace off and 100 with it on.
No retry bound appeared in this range. The untraced N = 50 p50 (1392 ms) sits
next to the traced N = 50 p50 above (3281–6225 ms): the sink create inside
`onUpdate` is a large part of the traced latency. N above 200 was not measured.
On the untraced rows `derived.runs` equalled N, which counts committed folds
only.

#### Array size

One parent created already holding N entries (id, number, 40-character note),
then five sequential appends and ten concurrent ones. Trace off. The first
failing create would have stopped the series. None failed.

| entries at create | JSON bytes | create ms | sequential p50 / max ms | concurrent 10 p50 / max ms | final entries |
| ----------------- | ---------- | --------- | ----------------------- | -------------------------- | ------------- |
| 10                | 721        | 142       | 39 / 188                | 391 / 430                  | 25            |
| 100               | 7381       | 40        | 43 / 45                 | 160 / 228                  | 115           |
| 1000              | 74791      | 90        | 89 / 99                 | 792 / 1131                 | 1015          |
| 5000              | 378391     | 256       | 315 / 395               | 4017 / 5028                | 5015          |

Every patch was `200` and `derived` matched a recomputation. Create stayed cheap
through ~370 KB. The fold's rewrite of the whole array is what gets expensive,
and one run per size means the size-10 concurrent row being slower than size 100
is noise. The point at which create or patch fails was not reached.

#### The audit trail written in `onUpdate`

`onUpdate` diffs `oldObject` → `object` and appends one entry per changed leaf
to `object.audit` in memory, in the same write. k sequential changes to nested
data, one writer:

| k   | data `PATCH` + audit `PATCH` per change | one `PATCH` per change, hook audits | one `PATCH` with k operations, hook audits |
| --- | --------------------------------------- | ----------------------------------- | ------------------------------------------ |
| 1   | 2 calls, 237 ms                         | 1 call, 41 ms                       | 1 call, 41 ms                              |
| 10  | 20 calls, 819 ms                        | 10 calls, 443 ms                    | 1 call, 40 ms                              |
| 50  | 100 calls, 4245 ms                      | 50 calls, 2188 ms                   | 1 call, 49 ms                              |

All three shapes produced k audit entries. The batched `PATCH` is flat in k.

N writers at once, each `PATCH` carrying three operations (a shared leaf, a leaf
of its own, an append). Three runs. Every response was `200`.

| N   | p50 / max ms     | audit entries | shared-leaf chain breaks | `onUpdate` runs |
| --- | ---------------- | ------------- | ------------------------ | --------------- |
| 10  | 307–474 / 660    | 30 / 30       | 0                        | 34–53           |
| 50  | 3280–4571 / 7328 | 150 / 150     | 0                        | 747–814         |

Exactly one run id per commit in the trail. Sequence numbers were distinct and
contiguous. A retried attempt's entries were discarded with the attempt. A write
that sets a leaf to its current value leaves no diff entry;
`request.patchOperations` is the source for intent rather than effect.

### `PATCH` array operations (verified 2026-11-05)

Single-parent measurements on a generic object. Concurrent `increment /counter`
by 1: N = 10 left the counter at 10, N = 50 left it at 50 (p50 1040 ms), every
response `200`.

| Operation                                                   | Result                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `add /items/-` on an absent array                           | `200`, the array is created                                                  |
| `add /items/0` while `items` is absent, ten concurrent      | `403` "Failed policy validation": the index produced an object, not an array |
| `add /items/0` on an existing array                         | `400` "Position-based operation is not allowed: /items/0"                    |
| `remove /items/0`                                           | `400`, the same message                                                      |
| `remove /items` with `value`                                | `200`, removes every element equal to the value                              |
| `replace /items/0/w`                                        | `200`                                                                        |
| `replace /items/5/w` past the end                           | `500`, empty body                                                            |
| `increment /data/n` while `data.n` is absent                | `200`, creates it as the increment                                           |
| one `PATCH` with `add /-`, `replace`, and a new nested path | `200`, all applied                                                           |

More operations, on a generic object with `list: ["a", "b", "a"]` and `str: "s"` (2026-12-24,
`PARTS=shapes scripts/experiment-managed-exported-schema.sh`):

| Operation                                                             | Result                                            |
| --------------------------------------------------------------------- | ------------------------------------------------- |
| `remove /list` with `"a"`                                             | `200`, leaves `["b"]`                             |
| `remove /list` with a value not in it, or with the list `["a"]`       | `200`, nothing removed                            |
| `remove`, `add` or `replace` at `/list/0`, `replace /list/9`          | `400` "Position-based operation is not allowed"   |
| `replace /list/-`                                                     | `200`, appends, as `add` does                     |
| `remove /str` with `"s"`                                              | `200`, removed; with another value it is kept     |
| `add` or `replace` at `/obj/p`, `add /obj/q/r`, while `obj` is absent | `200`, the objects are created                    |
| `remove /obj/p` while `obj` is absent                                 | `200`, nothing changes                            |
| `add /list/-` while `list` is absent                                  | `200`, `list` is `["n"]`                          |
| `add` or `replace` at `/list/0` while `list` is absent                | `403 VALID_TYPE`, the index having made an object |
| `remove /list/0`, or `remove /list` with a value, while it is absent  | `200`, nothing changes                            |

`/-` and `increment` are the position-free operations. An index names whichever
element sits there when the attempt runs, so a retry can apply it to a different
element than the client read. For a patch whose operations cancel out, see "What
each schema key does".

Below a list item, and `increment` (2026-12-24,
`PARTS=extras scripts/experiment-managed-exported-schema.sh`), with `items: [{"w": "a"}]`,
`list: ["a"]` and `str: "s"`:

| Operation                                                | Result                                         |
| -------------------------------------------------------- | ---------------------------------------------- |
| `add` or `replace` at `/items/5/w`, past the end         | `500`, empty body                              |
| `replace /list/0/w` or `/list/5/w`, in a list of strings | `500`, empty body                              |
| `remove /items/5/w`                                      | `200`, nothing changes                         |
| `increment /count` by 2 while it is absent               | `200`, `count` is 2; by 3 in the same patch, 5 |
| `increment /str` by 1                                    | `400` "The field '/str' is not a number"       |
| `increment /count` by `"2"`, or with no value            | `400` "not a valid JSON patch"                 |

### Relationship writes sit outside the parent swap (verified 2026-11-05)

Each writer created a child and linked it with `PATCH add /<rel>/-`. `onUpdate`
queried the relationship and stored a count and a sum. No notification flags.
Three runs. Every link landed, in both storage modes, and `derived` was wrong on
every run: the hook runs before the request's own link is persisted, so the last
writer's link is never counted, and which of the others are counted depends on
the interleaving.

| pair    | N   | links | `derived.count` across runs | `derived.sum` / want      |
| ------- | --- | ----- | --------------------------- | ------------------------- |
| mapped  | 5   | 5     | 0, 4, 4                     | 0/15, 11/15, 10/15        |
| mapped  | 20  | 20    | 19, 19, 19                  | 194/210, 207/210, 193/210 |
| generic | 5   | 5     | 4, 4, 4                     | 10/15, 14/15, 11/15       |
| generic | 20  | 20    | 19, 19, 19                  | 203/210, 208/210, 194/210 |

The mapped N = 5 run that counted nothing was the first write through a pair
just mapped; a fresh pair needs a few seconds before it is live. Not
investigated further. The retries in this table come from `derived` itself, a
plain field the hook changes, which moves `_rev`. They are not evidence that the
link write is inside the swap.

An edge `PATCH` replacing `/_refProperties/status`:

| pair    | HTTP | edge changed | parent `_rev` moved | parent `onUpdate` ran |
| ------- | ---- | ------------ | ------------------- | --------------------- |
| mapped  | 200  | yes          | yes                 | no                    |
| generic | 200  | yes          | no                  | no                    |

Patching the linked child's own `value` from 5 to 50 did not run the parent
hook, did not move the parent's `_rev`, and left `derived.sum` at 5, in both
modes.

#### Notification flags (verified 2026-11-05)

`notifySelf: true` on the parent's relationship node and `notify: true` on the
child's reverse node (`NOTIFY=1`). `NOTIFY=2` swaps the ends. This table puts
both flags on the relationship node. Ping's page puts `notify` on
`resourceCollection`; that placement is the next table. The child counted
`onUpdate`, `postUpdate` and `onDelete`; the parent counted both of its hooks.
One write each, settled for 6 s. Two rows were read again at 30 s and had not
moved. A direct `PATCH` of each record fired that record's hooks in every flag
mode, so a "neither" cell is a hook that the same run could see. The same in
both storage modes.

| Write                                          | default          | `NOTIFY=1`                         | `NOTIFY=2`       |
| ---------------------------------------------- | ---------------- | ---------------------------------- | ---------------- |
| child created with its reverse link set        | neither          | neither                            | neither          |
| child `PATCH` of its reverse link              | child update     | child update; neither parent       | child update     |
| child `PATCH` of a plain field                 | child update     | child update                       | child update     |
| child record `DELETE`                          | child `onDelete` | child `onDelete` only              | child `onDelete` |
| edge `PATCH` through the parent's relationship | neither          | parent `onUpdate` and `postUpdate` | neither          |
| edge `PATCH` through the child's relationship  | neither          | neither                            | child update     |
| parent `PATCH add /<rel>/-`                    | parent, once     | parent, once                       | parent, once     |
| parent `PATCH` of a plain field                | parent, once     | parent, once                       | parent, once     |
| parent record `DELETE`                         | neither          | neither                            | neither          |

The child's has-one reverse accepted `PATCH <child>/<rel>` of
`/_refProperties/status` (200, first attempt) on both pairs.

Round 1, same node placement, reported a parent hook when the child was
deleted under `NOTIFY=1`. This run does not: not at 6 s, not at 30 s, not with
the child's scripts removed. The edge patch through the parent under the same
flags did run the parent hooks, so the flags were live. With the flag on the
node, the rounds otherwise agree. The notified edge run is inside the caller's
response (one sample went from 48 ms to 94 ms mapped, 44 ms to 73 ms generic).
It does not add a second post-persist run to the parent's own link add, so
`derived` on that write stays one link behind, as round 1 measured. A link or
a field change made from the child does not reach the parent. A parent field
patch does not reach the child. `NOTIFY=2` runs the child's own hooks for an
edge patch made through the child, and does not move the child's `_rev`.

| Write                             | `NOTIFY=1` on `resourceCollection` | `NOTIFY=2` on `resourceCollection` |
| --------------------------------- | ---------------------------------- | ---------------------------------- |
| child `PATCH` of its reverse link | parent and child update            | child update; no parent            |
| child `PATCH` of a plain field    | child update; no parent            | child update; no parent            |
| child record `DELETE`             | parent update and child `onDelete` | child `onDelete`; no parent        |
| edge `PATCH` through the parent   | parent update                      | child update; no parent            |
| edge `PATCH` through the child    | parent update; no child            | child update; no parent            |
| parent `PATCH add /<rel>/-`       | parent, once; no child             | parent, once, and child update     |

`notify` on `resourceCollection` notifies the referenced object, which is
where Ping's page says to put it. That includes `DELETE` of the child record.
Round 1's parent-hook-on-delete result matches this placement, not the node
placement its script wrote. A plain field change still does not cross. Where
the parent hooks ran, the generic parent's `_rev` moved, because the
notification commits a parent update.

An edge or membership change on the mapped pair moves the parent's `_rev`
whether or not a hook runs. On the generic pair it does not, unless that
notification commits a parent update. Replacing the child's reverse link with
the flag on the node moves `_rev` on both mapped parents and on neither
generic parent.

`notifyRelationships` on the object is stored and does not notify anyone
(verified 2026-11-05). On the field that changes, it does, with no `notify`
flag: a child `value` change that names `parent` and `gparent` ran the
parent's hooks, both storage modes, and moved the generic parent's `_rev`.
A parent `name` change that names `children` and `gchildren` ran the child's
hooks, and the child's `_rev` stayed put. The child script does not assign
to `object`. A change to a different field did not propagate. The tenant
puts this on the field (`alpha_role.temporalConstraints` names `members`).
`alpha_user` declares none.

On the relationship property, naming that same relationship 404'd the
managed resource (`Resource 'managed/<type>' not found`) for about 24 s
while `config/managed` still listed the type. The other POC type stayed 200. Clearing the property brought it back. Naming the other relationship,
which is what `alpha_organization.parent` does, did not notify that other
relationship's objects. The referenced object was notified only when
`notify` was also on `resourceCollection`.

A has-many / has-many generic pair (`peers` / `peerOf`) matched the
node-placement table above, including no parent hook on child `DELETE`
under `NOTIFY=1`. `notify` on a has-one forward's relationship node changed
nothing. On that forward's `resourceCollection` it notified the referenced
parent for a create-with-link, a reverse-link replace, a child-side edge
patch and a child `DELETE`, and not for a plain field. `notifySelf` on the
forward notified the child for a child-side edge patch.

The notified hook's transaction id was the id the client sent plus `/0`.
The sink creates were in the one `idm-activity` transaction that
`aic logs tx` returned for the sent id, along with `relationshipUpdated`
on the parent and no separate parent `UPDATE`. The client waited: three
samples went from 46–48 ms with the flags off to 72–85 ms with `NOTIFY=1`
on the node, and the sink was already in the response. Ten concurrent
notified edge patches ran `onUpdate` 38 times and `postUpdate` 9 (mapped)
or 10 (generic), with a repeated `oldRev`. The generic final `derived`
matched the ten edges. The mapped pair returned one 404, finished with
nine edges, and its `derived.sum` was 50 rather than 55.

Repeated the same day, five fresh bursts of those ten patches lost mapped
edges every time (two to six of the ten). The same loss happened with the
flags off and with `notify` on `resourceCollection`. The generic pair kept
all ten edges in five bursts with the flag and five without. The ten mapped
patches sent one at a time kept every edge, and two concurrent mapped
patches kept both, five times each. The 404 body was `Resource '<id>' not
found` for an edge both sides had listed immediately before the burst. The
child record stayed. The edge was gone from the parent and from the child,
and a read about 30 s later did not bring it back. The 404's transaction had
an access event and no activity: no `DELETE`, no relationship-removed event.
`idm-core` in that window had no `ERROR` line. Where the notification ran,
`derived` matched the edges still stored. Where it did not, `derived` stayed
at the value the link-adds had left. (verified 2026-11-05)

`DELETE` of the relationship URL, as distinct from `DELETE` of the child
record, was not its own row. A notification received through one
relationship and propagated out along another was not isolated. Tables:
`pocs/managed-aggregate-cas/RESULTS.md`, "E21" and "E21 `cas` repeated".

### Relationships (verified 2026-12-27)

Measured on the sandbox tenant, 2026-12-27, with throwaway `zz`-prefixed objects that were
deleted and re-read as 404 afterwards. The drivers were one-off scripts and are not committed.

Two throwaway types with has-one, has-many, `returnByDefault`, `notify` and `notifySelf`
properties, driven over REST and from next-gen AM and IDM scripts. REST HTML-escapes the
quotes in the messages below.

**Writing a relationship in a record.**

| Write                                                         | Result                                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a target that does not exist                                  | 400 `The referenced object 'managed/T/id', does not exist`                                                                                             |
| a target of the wrong type                                    | 400 `Relationship ref, '<ref>', maps to an invalid collection of '<type>', for field '<f>' when it was expected to receive one of: '[managed/…]'`      |
| an object with no `_ref`                                      | 400 `Invalid value format for relationship singleton: <f>`                                                                                             |
| a `null` or string item in a list                             | 400 `Invalid value format for relationship collection: <f>`                                                                                            |
| only `_refResourceCollection` and `_refResourceId`, no `_ref` | 500 with an empty body (the subresource `POST` accepts this form)                                                                                      |
| an array for a has-one, or an object for a has-many           | 403 policy failure, `VALID_TYPE`                                                                                                                       |
| a declared `_refProperties` member of the wrong type          | 403, `property: "<f>/_refProperties/<name>"`                                                                                                           |
| an undeclared `_refProperties` member                         | accepted and stored                                                                                                                                    |
| the same target twice in one list                             | 412                                                                                                                                                    |
| a target already held by a has-one on the far side            | 400 `Field '<far>' of managed object '<id>' is not null, and thus not available for assignment since there is an existing relationship to 'managed/…'` |
| `PATCH` `add` on `/<f>/-`                                     | appends; `412` if the link exists                                                                                                                      |
| `PATCH` `add` on `/<f>` with a list                           | replaces the list                                                                                                                                      |
| `PATCH` `remove` with a value                                 | removes the entry only when the value equals the whole stored entry                                                                                    |
| `PATCH` `remove` on a has-one                                 | sets it to `null`; `replace` with `null` is a 400                                                                                                      |
| `PUT` that omits the property                                 | leaves the links; `null` or `[]` clears them; the same targets keep their edge ids                                                                     |

Both ends of a link report the same edge `_id`. What happens to `_rev` depends on how
`config/repo.ds` stores the relationship. A generic one moves no `_rev`. A mapped one moves the
`_rev` of the record that holds the `reference` (the user, for `roles`, `manager` and `members`),
whichever end is written. A create that links to the record being created is 400 `The referenced
object '…', does not exist`.

**What the write returns.** Relationships are returned only when they are `returnByDefault`. A no-op `PATCH` includes the `returnByDefault` relationships. A
changing `PATCH` that names no relationship includes the ones that are set, and `[]` for an
empty has-many. A write that names relationships returns, of those it names, only the
`returnByDefault` ones, and none it does not name.

Links to `internal/role` (`authzRoles`, or a relationship of your own) follow the same rules. The differences are
in `docs/api/18-internal-roles.md`, "Links from managed objects".

**Selectors.** `<f>/*` gives the far record's default fields plus `_rev`, `_id` and the
reference keys. `<f>/<name>` on a has-one gives `<name>`, `_rev` and `_id`. On the throwaway
has-many it gave only `_rev` and `_id`. On a mapped relationship, such as the stock ones, both
selectors add `_refResourceRev`; `<f>/<name>` gives the field on a has-one and still leaves it
out on a has-many. `*_ref` selects every relationship. Queries and script reads agree. What
`<name>` gives when it is itself a relationship or a virtual property is in
"Fields of a linked record" below.

**Subresource routes** (`managed/T/<id>/<f>`):

| Request                             | has-one                                             | has-many                                                                        |
| ----------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `GET`                               | the reference; unset is 404 `Not Found`             | 400 `The resource collection cannot be read`                                    |
| `GET ?_queryFilter=`                | 501 `Not Implemented`                               | 200 with the entries                                                            |
| `GET …/<edge id>`                   | —                                                   | 200, or 404 `No Such Entry: …`                                                  |
| `POST ?_action=create`              | 201                                                 | 201                                                                             |
| `PUT`                               | 400 `The resource instance does not support create` | `…/<edge id>`: 201, but the id in the URL is ignored and a new one is generated |
| `PATCH`, `DELETE` on `…/<edge id>`  | —                                                   | 200; a `PATCH` that moves `_ref` to a record already in the list is a 412       |
| `PATCH`, `DELETE` on the collection | —                                                   | 400 `The resource collection cannot be patched` / `deleted`                     |

- A property that is not a relationship is 404 `Resource 'managed/T/<id>/<f>' not found`.
- A duplicate `POST` is a 412 `Managed object '…' has already been assigned relationship '…'.`
  only when the property has `notifySelf`.
- A `POST` body without the reference keys is 400 `The referenced relationship '…', is invalid. …`.
- A `POST` to a has-one that is already set returns 201 with a new edge, but reads still show
  the old link. Don't rely on it.
- A query with `_pageSize` and `_totalPagedResultsPolicy=EXACT` answers with the policy
  `ESTIMATE` and a count; without a page size the policy is `NONE` and the count `-1`.
- From a script, reading an unset has-one, a deleted edge or a scalar property gives `null`;
  reading a has-many collection throws the 400.

- A collection query on a generic relationship finds an entry by `/_refResourceId` only; a filter
  on `/_ref` or a field of the far record matches nothing. A mapped one matches all three.

**Who is notified.** Changing a link through property P of record X notifies X when P has
`notifySelf`, and the far record when P's `resourceCollection[].notify` is `true`. A delete
removes the record's links and notifies by the same rule.

`notifyRelationships` is a list of relationship names on the **property** (for a has-many, on
the array, not its `items`, which is where `notifySelf` and `notify` go). It acts when the record
itself is updated, by a write or by a notification:

- An ordinary property that changes value updates every record linked through each named
  relationship, once per such property. The same value again updates nobody, and neither does a
  property without `notifyRelationships`.
- A relationship property that changes updates only the far records with a computed property that
  the change affects: one whose path comes through this record and then the changed relationship,
  or ends here and picks a field that changed. If an ordinary property with `notifyRelationships`
  changed in the same write, every changed one counts as ordinary.
- Records the same write unlinked are not updated through `notifyRelationships`.
- An updated record passes it on by the same rules. A record reached by two paths is updated once
  per path. In a two-record cycle each record was updated twice, and it stopped there.

A notified record runs its read hooks, `onUpdate`, `postUpdate` and `onSync`. (One link change logged
one more read before the first post hook than the writer's and the notified record's account for.) `object` holds the
`returnByDefault` relationships and `oldObject` holds none. If its `onUpdate` throws, the original write still
returns 200, the link change stays, and the notified record's computed values stay stale.

**What hooks see on the record being written.**

| Write                          | Hook views                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| create                         | `onCreate`'s `object` has only the relationships sent, as sent. `postCreate`'s has them in full reference form |
| `PATCH` naming no relationship | `object` and `oldObject` hold the `returnByDefault` ones                                                       |
| `PATCH` naming one             | `object` and `oldObject` hold only that one (`null` in `oldObject` when it was unset)                          |
| `PUT` naming one               | `onUpdate`'s `object` is the content; `oldObject` holds that one with its old value                            |
| `DELETE`                       | `onDelete`, `postDelete` and `onSync` get **every** relationship property, `null` or `[]` when empty           |

### Fields of a linked record (verified 2027-01-01)

`_fields=<f>/<name>`, where `<name>` is a relationship or a virtual property of the linked record.
Measured on three throwaway types linked A → B → C, and on `alpha_user`'s `manager` and `reports`.

**Through the parent, on a has-one.** `_rev` and `_id` are always added. Besides them:

| `<name>` in the linked record                                            | Adds                                                                  |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| a relationship that is not `returnByDefault`, set or unset               | nothing                                                               |
| a `returnByDefault` relationship                                         | its plain references; `null` or `[]` when unset                       |
| a property computed by `queryConfig`, `returnByDefault` or not           | its value; with none, `[]` on a generic type, `null` on a mapped one  |
| a virtual property with an `onRetrieve`                                  | its value when `returnByDefault`, otherwise nothing                   |
| an unknown name, or a private property over REST (an IDM script sees it) | nothing                                                               |
| `<name>/<more>` of a relationship or a computed property                 | the same as `<name>`: a path never goes through a second relationship |
| `<name>/<more>` of an object                                             | the whole object                                                      |
| `<name>/<index>` of an array, `_id`, `_ref`, `_refProperties`            | nothing                                                               |

So `manager/manager`, `manager/reports` and `manager/roles` add nothing, and
`manager/effectiveRoles` gives the value.

- `<f>/*` gives the default fields, the `returnByDefault` relationships, and the computed properties
  that are **not** `returnByDefault` as well. `*_ref/*` leaves those last ones out. On a has-one,
  `<f>/*_ref` acts as `<f>/*`.
- On a has-many, `<f>/<anything but *>` adds only `_rev` and `_id`, whatever it names, unless **any**
  relationship in the same `_fields` has `/*`. Then every has-many named with a path is expanded as
  with its own `/*`, the computed properties that are not `returnByDefault` included:
  `many/name,o1/*` and `*_ref/*,o1/*` both gave them. A bare `many` beside `o1/*` stays plain
  references, `o1/*_ref` and `*,o1/*` expand no has-many, and a has-one beside a `/*` gives only what
  it names.
- `*_ref/<name>` acts as `<f>/<name>` on every relationship.
- The answers to `PATCH`, `PUT` and `POST` with `_fields`, a query, and an IDM script's read agree,
  apart from the next point.

**A has-one can come back as an array.** When the value of an expanded has-one includes a
`returnByDefault` has-one that is set, a REST response for a single record gives the has-one as a
JSON **array of its values, without their names**: `_ref`, `_refResourceCollection`,
`_refResourceId`, `_refProperties`, the linked record's own fields in schema order, `_rev`, `_id`,
then its `returnByDefault` relationships. `GET`, `PATCH`, `PUT` and a create do it. A query, an IDM
script's read, a has-many, and a has-one whose inner has-one is unset don't. No stock `alpha_user`
relationship is `returnByDefault`, so the stock links never show it. An AM script's `openidm.read`
was not measured.

**On the link's own route** (`managed/T/<id>/<f>`, `…/<f>/<edge id>`, and a query of `<f>`) every
relationship named is returned, `returnByDefault` or not, as plain references (`null` or `[]` when
unset). `<name>/<more>` of a relationship or a computed property gives the same as `<name>`, and
`<name>/<more>` of an object gives **only that member**, and the object's own `_id` and `_rev` when
it has them. `*` gives the default fields without the
computed properties that are not `returnByDefault`; `*,<name>` adds those it names; `*_ref` gives
every relationship. A scripted virtual property that is not `returnByDefault`, a private property
and an unknown name add nothing. `_refResourceRev` is added, except where `_fields` is `_id` or
`_ref` alone.

### Computed properties (verified 2026-12-27)

Measured on the sandbox tenant, 2026-12-27, with throwaway `zz`-prefixed objects that were
deleted and re-read as 404 afterwards. The drivers were one-off scripts and are not committed.

A property with a `queryConfig` is computed from relationships and **stored** on the record.

- It is recomputed on the record's own writes and when the record is notified. A change to a
  far record that notifies nobody leaves it stale.
- With no `referencedObjectFields`, each link gives `{_refResourceCollection, _refResourceId, _ref}`.
- With fields, each link gives those fields plus `_rev`, `_id` and the reference keys. `["*"]`
  gives the far record's default fields, `returnByDefault` relationships included.
- `flattenProperties: true` with fields gives a flat list of the distinct values. With no
  fields it gives bare references.
- A target reached by two paths appears once. A path that resolves to nothing gives `[]`.
- A path through a parent chain gives the ancestors, nearest first.
- Create and patch responses include the computed value.

A collection query on `alpha_user` with `/effectiveRoles/_refResourceId eq "<role id>"` finds the
users holding that role. The same filter on `/roles/...` or `/manager/...` finds none.

On the stock `alpha_user`, linking a user to a role updates `effectiveRoles` at once, and
deleting a granted role is a 409 `Cannot delete a role that is currently granted`.

### `regexpMatches` (verified 2026-12-27)

Measured on the sandbox tenant, 2026-12-27, with throwaway `zz`-prefixed objects that were
deleted and re-read as 404 afterwards. The drivers were one-off scripts and are not committed.

- It is a **search**, not a whole-value match, with JavaScript syntax. Anchor it yourself. `$`
  does not match before a trailing newline.
- The failure's `params` are the ones declared, `flags` included (`null` when absent). Two
  entries on one property give two `policyRequirements`.
- `null` and `""` pass. A number on a string property fails only `VALID_TYPE`.

## Examples

```bash
# Read the entire managed schema
$SCRIPTS/verify-endpoint.sh "/openidm/config/managed"

# Query users (alpha realm)
$SCRIPTS/verify-endpoint.sh "/openidm/managed/alpha_user?_queryFilter=true&_pageSize=1"
```

## Field selectors from a script (verified 2026-08-17)

Probed from a custom endpoint against `managed/alpha_user`, read-only. This is
what the `fields` projection in the type definitions encodes — `Projected<T, F>`
in `idm/types/common.d.ts`, `am/types/nextgen-common.d.ts` and
`typescript/framework/idm-globals.d.ts`.

| Call                                             | Keys returned                                          |
| ------------------------------------------------ | ------------------------------------------------------ |
| `openidm.read(path)`                             | `_id`, `_rev`, every non-relationship property         |
| `openidm.read(path, null, ["userName", "mail"])` | `_id`, `_rev`, `mail`, `userName` — and nothing else   |
| `openidm.read(path, null, ["_id"])`              | `_id`, `_rev` — **both**, having asked for one         |
| `openidm.read(path, null, ["*"])`                | same as no selector                                    |
| `openidm.query(coll, params)`                    | rows of `_id`, `_rev`, every non-relationship property |
| `openidm.query(coll, params, ["userName"])`      | rows of `_id`, `_rev`, `userName`                      |
| `openidm.query(coll, {…, _fields: "userName"})`  | identical to the line above                            |

**Comma selectors — measured 2026-10-02 by the maintainer**, using
`scripts/rhino-script-tester/fixtures/query-fields-comma.script.js` at `42a34b8`,
next-gen journey, `managed/alpha_user`. Both `read(path, null, fields)` and
`query(coll, params, fields)` returned:

| `fields`                   | Keys returned                            |
| -------------------------- | ---------------------------------------- |
| `["givenName", "sn"]`      | `_id`, `_rev`, `givenName`, `sn`         |
| `["givenName,sn"]`         | `_id`, `_rev`, `givenName`, `sn`         |
| `["givenName, sn"]`        | `_id`, `_rev`, `givenName`               |
| `["givenName,sn", "mail"]` | `_id`, `_rev`, `givenName`, `mail`, `sn` |

Each element is split on commas **without trimming**: `" sn"` matches nothing.
Wildcard and `parent/child` selectors apply to each resulting name. The local
harness uses the same projection for the third argument and params `_fields`.

Four things fall out of that:

- **`_id` and `_rev` come back whatever you ask for.** A selector cannot drop
  them, so a field-restricted read keeps the "`_id` and `_rev` plus properties"
  guarantee. This file previously implied the opposite and the type definitions
  hedged accordingly; both are corrected.
- **`openidm.query` takes a third `fields` argument**, exactly like `read`, with
  the same effect as `_fields` in the params. The IDM type definitions were
  missing it — a hand-written sandbox endpoint had been calling the
  three-argument form for months and failing `tsc` with "Expected 2 arguments,
  but got 3".
- **Relationships are absent unless requested.** No `manager`, `roles`,
  `memberOfOrg` … on an unselected read or query. Asking for `manager` (bare) or
  `manager/userName` (a path) both add the key.
- **A `parent/child` path returns the reference envelope PLUS the requested
  members**, not the bare reference. `_meta/lastChanged` returned:

  ```json
  {
    "_meta": {
      "_id": "c44d79cf-…",
      "_rev": "af504ab6-…",
      "_ref": "managed/alpha_usermeta/c44d79cf-…",
      "_refResourceCollection": "managed/alpha_usermeta",
      "_refResourceId": "c44d79cf-…",
      "_refResourceRev": "af504ab6-…",
      "_refProperties": { "_id": "7a5654ba-…", "_rev": "7a5654ba-…" },
      "lastChanged": { "date": "2025-01-25T06:37:03.551561402Z" }
    }
  }
  ```

  Note `_refResourceRev`, which the generated `RelationshipRef` interface does
  not declare, and that `_meta` is itself a relationship — to
  `managed/<realm>_usermeta`. The bare `_meta` form returned the envelope
  without the target's `_id`/`_rev`/`_refResourceRev`.

  The local harness keeps exactly the documented reference-envelope fields
  `_id`, `_rev`, `_ref`, `_refResourceCollection`, `_refResourceId`,
  `_refResourceRev` and `_refProperties`, plus explicitly requested children.
  Other underscore-prefixed siblings are not implicitly included. Child-path
  projection requires a pre-expanded object parent: scalar/null/array parents,
  unresolved bare `_ref` values and reference expansion refuse locally as
  unmeasured. These are local fidelity boundaries, not additional tenant
  measurements; the harness does not resolve even a separately seeded target.
  Child selectors are checked before any wildcard return. Combining `*` with a
  `parent/child` selector is also unmeasured and refused locally, even with a
  pre-expanded parent; standalone `*` remains supported. The same rule applies
  to read/query fields and params `_fields`, including comma-joined selectors.

Two more observations from the same probe:

- **`openidm.query` does not return `remainingPagedResults`.** The envelope was
  `result`, `resultCount`, `pagedResultsCookie`, `totalPagedResults`,
  `totalPagedResultsPolicy` — five keys. IDM **requires** the sixth on a query
  handler's _return_ value, so a script cannot pass a query result straight back
  out of an endpoint. The type definitions now make that a compile error.
- **A record carries properties `config/managed` does not declare.**
  `assignedDashboard`, `displayName`, `isMemberOf` and `profileImage` came back
  on every `alpha_user` read but are absent from that object's
  `schema.properties`, so the generated interfaces cannot include them.
  Platform-injected; reach them through an index, and do not treat a generated
  interface as exhaustive.

### A selected member is PRESENT and `null`, not absent (verified 2026-08-18)

Probed from a throwaway `endpoint/aic-fields-probe` (deleted after), reading
`managed/alpha_user/4542b497-…` — user `demo3`, who has no `telephoneNumber`, no
`description` and no `manager` — with
`["userName", "telephoneNumber", "manager/userName", "description"]`:

```
_id="4542b497-…"  _rev="4aa64e7e-…"  userName="demo3"
telephoneNumber=null   description=null   manager=null
```

All three unset members came back as **present keys holding `null`**. So on
`alpha_user` a selector never omits what you asked for; it hands you `null`
instead. (A type in generic storage does omit an unset ordinary property, even
when named: see the table under "What each schema key does".) Two consequences:

- `"telephoneNumber" in projected` is **always true** for a requested member, so
  an existence check tells you nothing — check the value.
- the projected type must be a REQUIRED key with a NULLABLE value, which is what
  `SelectedMembers<T, F>` now encodes on all three surfaces. It used to be
  `Pick<T, …>`, which kept the schema's `?` and dropped the `null` — wrong in
  both directions at once.

The same probe on a **plain** read (no selector) shows the two halves differ: an
unset scalar is present and `null` (`telephoneNumber` was `null`), while an
unset relationship is **absent** (`manager` was `undefined`). The generated
interfaces say `telephoneNumber?: string`, which is therefore still optimistic
for a plain read — see the open question at the end of this file.

### `_pagedResultsCookie: null` is a 500 (verified 2026-08-18)

Passing an explicit null cursor to a script-side query throws:

```
org.forgerock.json.JsonValueException: /_pagedResultsCookie: Expecting a value
```

**Omit the key** to start at the first page. `cursor ?? null` in a handler is a
live opaque 500, and the type definitions invited it by declaring
`_pagedResultsCookie?: string | null`; they now say `string`, and neither they
nor the `QueryParams` index signature admits `null`.

The same probe pins the rest of the script-side paging envelope, for a query
with `_pageSize: 2` and no total requested:

```
rows=2  cookie="AAAAAAAAAKw="  resultCount=2
totalPagedResults=-1  totalPagedResultsPolicy="NONE"  remainingPagedResults=undefined
```

`-1` / `"NONE"` is IDM saying "I did not count", so forwarding those values out
of a query handler is honest; synthesising `totalPagedResults: rows.length`
instead (what building the envelope by hand tends to do) tells the caller the
collection has exactly one page. Confirmed end to end through
`endpoint/example-managed-users`: page one returned `['81055514', '81060852']`
and a cookie, and that cookie returned `['99999999', 'a']`.

## Record querying + change detection (drives the `idmstore` sync feature)

Verified 2026-06-20/06-21 against sandbox
`alpha_user`/`bravo_user`/`alpha_role`.

**Records carry no timestamp.** A managed-object instance returns only `_id` and
`_rev` plus its declared properties — there is **no** `lastModified`/ `created`
field on the record. `_rev` is a per-object change counter (suffix e.g. `…-34`),
**not** a global "changed-since" cursor; do not use it to detect which records
changed across a collection.

**The change signal lives in a `_meta` relationship — user objects only.**
`alpha_user`/`bravo_user` each have a `_meta` relationship to a sidecar managed
object `managed/<type>meta` (e.g. `alpha_usermeta`) carrying `createDate` and
`lastChanged: { date }` (ISO-8601). Fetch it inline with
`_fields=*,_meta/_id,_meta/lastChanged`. The sidecar collection is **directly
queryable and sortable** by that timestamp:

```
GET /openidm/managed/alpha_usermeta
  ?_queryFilter=lastChanged/date ge "2026-06-01T00:00:00Z"
  &_sortKeys=-lastChanged/date&_fields=_id,lastChanged          → 200, ordered
```

This is the incremental-sync watermark source. **`alpha_rolemeta` → 404**:
roles, organizations, assignments, applications have **no** `*meta` sidecar and
no per-record timestamp, so they have no incremental signal — re-pull them in
full (or use the `idm-activity` audit log, which needs a Log API key, see
`08-logs.md`).

**You cannot filter/sort the parent object by the related sidecar.**
Relationship traversal in the query is unsupported:
`_queryFilter=_meta/lastChanged/date gt …` returns `resultCount: 0`, and
`_sortKeys=-_meta/lastChanged` → **HTTP 500**
(`ByteString.toBase64String() … normalized is null`). So: query the _sidecar_
for changed ids, and keep a local `meta_id ↔ record _id` map (built when
records are pulled with `_fields=…,_meta/_id`). Detect creates/deletes with a
cheap `_fields=_id` id-list diff against the local store.

**Paging (verified 2026-06-21).** Unlike AM scripts, managed lists return a
**usable `pagedResultsCookie`** — pass it back as `_pagedResultsCookie` to walk
pages sequentially to completion. Bulk record reads must use this cursor, not
`_pagedResultsOffset`: offset paging re-runs the query for each page, can skip
or duplicate records under concurrent backend changes, and deep offsets are
costly on DJ. Do **not** use `totalPagedResults` as a completeness bound: empty
objects may return `totalPagedResults: -1` with policy `NONE` even when
`_totalPagedResultsPolicy=EXACT` is requested, and populated objects may return
policy `ESTIMATE`. Treat counts as optional progress hints only. Cursor walks
end on an absent/empty cookie, including an empty first page. Re-verified
2026-10-26 through `aic idm get --all-pages`: `alpha_user` walked at
`_pageSize=2` returned the same 27 distinct ids as one page at 1000. A
single-resource read rejects the paging parameters:
`GET /openidm/config/ui/configuration?_pageSize=1000` is
`400 Unrecognized request parameter '_pageSize'`.

**The estimate is wrong, not just approximate (verified 2026-10-31).** The
parameter is `_totalPagedResultsPolicy`; `_countPolicy=EXACT` is
`400 Unrecognized request parameter '_countPolicy'`. Asked for `EXACT` at
`_pageSize=1`/`2` with `_fields=_id`, the sandbox answered policy `ESTIMATE`
every time, and the number disagreed with a full cursor walk of the same
query: `alpha_user` `_queryFilter=true` estimated 27 and walked 27, but
`alpha_role` `_queryFilter=true` estimated **4** and walked **1**, and
`alpha_user` `userName sw "a"` estimated **7** and walked **4** (each walk
cross-checked against one unpaged response). So `aic idm get --all-pages`
reports the pages it fetched and the distinct records it kept, not a tenant
total.

**Query-filter negation (verified 2026-07-03).** AIC accepts symbolic CREST
negation with `!`, for example `_queryFilter=!(/description eq "lkj")`. It
rejects the word form `not (/description eq "lkj")` with HTTP 400
`"A value could not be parsed as a valid query filter"`.

**Query-filter operators (verified 2026-07-03).** Managed-object queries reject
`ne`: `_queryFilter=/_id ne "asdf"` returns HTTP 400 with
`"unrecognized or unsupported filter operator 'ne'"`. They also reject `in`:
`_queryFilter=/_id in ["asdf"]` returns HTTP 400
`"A value could not be parsed as a valid query filter"`. Array values are not a
fallback form either: `_queryFilter=/_id eq ["asdf"]` returns the same parse
error. Do not offer `ne` or `in` in script-template query validation.

### Record read / query / delete for a test harness (verified 2026-09-14)

Measured against `managed/alpha_user` in realm `alpha` with one throwaway
fixture, created and deleted inside the probe. This is the contract a
tenant-backed `IdmHandle` in `packages/rhino-local/` has to implement, and the
three traps below are all cases where the tenant answers 200 with the wrong
answer rather than failing.

| Call                                 | Status | Body                                     |
| ------------------------------------ | ------ | ---------------------------------------- |
| `POST .../alpha_user?_action=create` | 201    | the full materialized record             |
| `GET .../alpha_user/<present id>`    | 200    | the full materialized record             |
| `GET .../alpha_user/<absent id>`     | 404    | `{code, reason, message}`                |
| `GET .../alpha_user?_queryFilter=…`  | 200    | `{result, resultCount, …}`, `[]` if none |
| `DELETE .../alpha_user/<present id>` | 200    | **the deleted record**, not empty        |
| `DELETE .../alpha_user/<absent id>`  | 404    | `{code, reason, message}`                |

**A read returns the whole schema, not what you wrote.** A record created with
five properties read back with roughly sixty keys: every declared property is
materialized, unset ones as `null` or `[]`, plus `_id` and `_rev`. A harness
comparing a read against the record it submitted must compare the declared
fields only — a local mock that stores what the script wrote will never match
this shape.

**Delete answers 200 with the deleted record.** Not 204 and not an empty body,
so a handle that treats "no body" as the success signal reads a successful
delete as a failure.

**404 messages are HTML-escaped and name the directory DN**, e.g.
`No Such Entry: The search base entry &#39;fr-idm-uuid&#61;…,ou&#61;user,…&#39;
does not exist`. Map the status to absence; do not parse the message.

**Query filter encoding.** `_queryFilter=<field> eq "<value>"`, spaces and
quotes percent-encoded, is what matches. `_fields=*` changes nothing — rows
already carry every field. `totalPagedResults` comes back `-1` with policy
`NONE`, so `resultCount` is the only count to read.

Three ways a filter silently matches nothing, all HTTP 200:

- **A double quote in the value cannot be escaped.** `sn eq "Twelve\" B"`
  parses and returns zero rows, where the same record matches
  `sn eq "Twelve B"`. An encoder must refuse a value containing `"` rather
  than emit a backslash escape.
- **An unknown field name is not an error.** `nosuchfield eq "x"` → 200,
  `resultCount: 0`.
- **A number matches quoted or unquoted.** `frIndexedInteger1 eq 7` and
  `frIndexedInteger1 eq "7"` both matched the same integer-valued field, so
  quoting cannot be used to distinguish a string from a number. That holds
  for a DS integer attribute only: on a generic (JSON-stored) type a quoted
  literal never matches a number (below, 2026-11-06).

**`eq` on `mail` and `userName` is case-insensitive** (verified 2026-11-04,
`scripts/experiment-journey-defaults-case.sh`, run twice). One `alpha_user` stored with an all-lower-case
`userName` and `mail`; `mail eq "<alternating-case copy>"` and
`userName eq "<alternating-case copy>"` each returned the record
(`resultCount: 1`), as the exact-case controls did — over IDM REST and through
`openidm.query` from a next-gen journey script alike. Identify Existing User
matches the same way (`docs/api/25-journey-runtime.md`).

The rest of the comparison is case- and edge-space-insensitive too (verified
2026-11-04, `scripts/experiment-journey-escaping-query.sh`, run twice). One
`alpha_user` stored with lower-case `userName` `<p>-alice` and `mail`
`<p>@example.com`, each filter returning 0 or 1 row:

| Filter                                                                                                 | IDM REST                             | `openidm.query` (journey) | Control             |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------ | ------------------------- | ------------------- |
| `mail eq " <mail>"`, `mail eq "<mail> "` (leading / trailing space)                                    | **1**                                | **1**                     | exact value: 1      |
| `mail eq "<local>@ example.com"` (space after `@`)                                                     | 0                                    | 0                         | exact value: 1      |
| `userName eq " <name>"`, `"<name> "`                                                                   | **1**                                | **1**                     | exact value: 1      |
| `userName eq "zze mu…"` (interior space)                                                               | 0                                    | 0                         | exact value: 1      |
| `userName gt "<p>-Alice"`                                                                              | **0** (code-point order would match) | 0                         | `gt "<p>-alice"`: 0 |
| `userName ge "<p>-ALICE"`                                                                              | **1** (code-point order would not)   | 1                         | `ge "<p>-alice"`: 1 |
| `userName lt "<p>-B"`                                                                                  | **1** (code-point order would not)   | 1                         | `lt "<p>-b"`: 1     |
| `userName gt "<p>-alicd"` (same case)                                                                  | 1                                    | 1                         | —                   |
| `givenName`, `sn`, `description`, `frIndexedString1`, `frUnindexedString1` `eq` the case-swapped value | **1** each (REST)                    | not run                   | exact value: 1 each |

Each `gt`/`ge`/`lt` filter was run ANDed with `_id eq "<uuid>"` and,
separately, with `userName sw "<p>"`; both agreed. Identify Existing User
seeded with `objectAttributes.mail` behaved as `eq`: leading and trailing space
→ `true` (the user found), space after `@` → `false`.

So on `alpha_user` string properties — indexed, unindexed and `description`
alike — `eq` and the ordering operators compare **case-folded with leading and
trailing spaces ignored**; an inserted interior space is significant. That is
the shape of LDAP `caseIgnoreMatch` / `caseIgnoreOrderingMatch` on the DS
repository. Not probed: whether a run of interior spaces collapses to one (as
that matching rule would), non-ASCII case folding, `sw`/`co` with edge spaces,
and other managed objects.

`true`, `false` and `3.5` all parse as literals. **`eq null` is a 400** —
there is no null literal; ask for absence with `!(field pr)`. A malformed
filter is 400 `A value could not be parsed as a valid query filter`, as is the
word form `not (…)` (see the 2026-07-03 notes above).

**DS matching rules on `alpha_user`, and JSON storage** (verified
2026-11-06, E19 live probe). Three throwaway `alpha_user` records (a, b, c)
and three records on an existing empty generic type, created and deleted the
same day. Every filter ran ANDed with a prefix on the probe's own records, over
IDM REST and from an IDM script (`openidm.query` via `script?_action=eval`);
**the two agreed on every case**, and where REST answered 400 the script got a
catchable `JavaException: org.forgerock.json.resource.BadRequestException`
with the same message. A second probe the same day (below) ran the open
cases again through REST, the IDM script and AM's next-gen `openidm.query`.

`telephoneNumber` (a stores `+614-9999-9999`; the sandbox's phone policy
needs a mobile shape) is DS `telephoneNumberMatch` — **spaces, hyphens and
`+` are ignored anywhere, in the value and the literal**, for `eq`, `sw` and
`co` (`+` settled by the second probe; b stores `+614-1111-1111`):

| Filter                                                                                                  | Rows  |
| ------------------------------------------------------------------------------------------------------- | ----- |
| `eq "+614-9999-9999"` / `eq "+614-9999-9998"` (controls)                                                | a / — |
| `eq "+614 9999 9999"`, `eq "+61499999999"`, `eq "+61 4 9999 9999"`, `eq "+6 1-4 99 99-9999"`            | a     |
| `sw "+6149"`, `co "99 99"`                                                                              | a     |
| `eq "61499999999"`, `eq "614-9999-9999"`, `eq "6+1499999999"`, `co "+9999"`, `co "9999"` (second probe) | a     |
| `sw "614"`, `sw "+614"` (second probe)                                                                  | a, b  |
| `eq "61499999998"`, `eq "+61499999998"` (second probe, negative controls)                               | —     |

Other separators (`(`, `)`, `.`) and ordering were not probed.

**AM's next-gen `openidm.query` returns the same rows** (second probe,
2026-11-06). The same three records, the same filters, from a throwaway
next-gen scripted decision node: every phone row above, `frIndexedDate1`
`gt`/`lt` `"2026-01-01T00:00:00Z"` and `eq "2025-12-31T23:00:00Z"`,
`frIndexedInteger1` `eq 7`, `eq "7"` and `eq 7.0`, and `pr` / `!(… pr)` on
`frIndexedMultivalued1` gave exactly the REST and IDM-script rows. `eq 7.5`
and `eq "notadate"` threw; that surface differs from IDM's and is in
`docs/api/12` (`openidm`).

`frIndexedDate1` and `frUnindexedDate1` (a stores
`2026-01-01T10:00:00+11:00`, an earlier instant than `2026-01-01T00:00:00Z`
that sorts later as text; b `2026-01-02T00:00:00Z`) **compare as instants**:
`gt "2026-01-01T00:00:00Z"` → b, `lt` → a, `eq "2025-12-31T23:00:00Z"` → a,
and an offset literal orders the same way. **`eq "notadate"` is a 400**:
`The request cannot be processed because it contained an illegal filter
assertion value 'notadate' for field '/frIndexedDate1'` (quotes HTML-escaped
over REST). The other operators, literal forms and date attributes are in
"Date attributes in a filter" below.

`frIndexedInteger1` (a `7`, b `8`) **converts the literal to an integer
whatever its JSON type**: `eq 7`, `eq "7"`, `eq 7.0`, `eq 7.00` and
`eq "7.0"` → a; `ge 7.0` → a, b. **`eq 7.5`, `lt 7.5`, `gt 6.5`, `eq "7.5"`
and `eq "abc"` are each a 400** `illegal filter assertion value '<v>'`, not
an empty result. `frIndexedInteger2 eq 7.5` and `eq "abc"` are the same 400 on
both user types (2026-12-29); the other integer attributes were not probed.

**A number with no `.` must be a long** (REST, 2026-12-29). `1e3`, `1E3`,
`1e-3`, `1e+3`, `-1e3`, `9223372036854775808`, `-9223372036854775809` and
`99999999999999999999` are each the 400 `A value could not be parsed as a valid
query filter`, against an integer, a date, a string or a field the schema lacks.
The largest and smallest longs are a 200. With a `.` an exponent parses:
`frIndexedInteger1 eq 1.5e3` is a 200 and `eq 1.5e-3` the illegal-value 400 for
`0.0015`; which records `1.5e3` matches was not settled.

**Date attributes in a filter** (verified 2026-12-29). All ten
`frIndexedDate1`–`5` and `frUnindexedDate1`–`5` on `alpha_user`, and
`frIndexedDate1`, `frIndexedDate2` on `bravo_user`, over REST; AM's next-gen
`openidm.query` gave the same rows. `eq`, `gt`, `ge`, `lt` and `le` compare
**instants**, to the millisecond; `pr` is presence.

| Literal                                                                                  | Result                                                             |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `2026-06-01T00:00:00Z`, `…+10:00`, `…+10`, lower-case `t`/`z`, `2026-06-01T00:00Z`       | an instant                                                         |
| `…00.5Z`, `…00.123Z`                                                                     | an instant                                                         |
| `…00.123456Z`, `…00.1239Z` against a stored `…00.123Z`                                   | equal: digits past the millisecond are dropped, for every operator |
| `20260601000000Z`, `20260601000000.5Z`, `2026-06-01`, no zone, `+1000`, `2026-06-01T00Z` | 400                                                                |
| month 13, `T24:00:00Z`, second `60`, `,` before the fraction, a space for the `T`        | 400                                                                |
| `notadate`, `2026`, `""`, a number, `true`                                               | 400                                                                |
| `sw` or `co` with `2026` or `20260601`                                                   | 400                                                                |
| `sw` or `co` with a whole date and time                                                  | 200; which records it matches was not settled                      |
| `2026-02-30…`, `2025-02-29…`, `1500-02-29…`, `…+24:00`, `…+00:75`, `1.5`, `-5`           | 400                                                                |
| `…+15:00`, `…+18:00`                                                                     | an instant                                                         |
| `0001-…`, `0099-…`                                                                       | that year, not 1901 or 1999; `0000-…` is `0001-…`                  |
| `1e3`, not quoted                                                                        | 400 `A value could not be parsed as a valid query filter`          |

The 400 is `The request cannot be processed because it contained an illegal
filter assertion value '<literal>' for field '/frIndexedDate2'`. Over REST and in
AM's error text it is HTML-escaped: `'` is `&#39;` and `+` is `&#43;`. With two
such literals in one filter, whatever joins them, it names the one written first.

**A write takes the forms a filter takes and the compact one**, and stores one
spelling (`frIndexedDate2`, 2026-12-29):

| Written                                            | Stored, and answered        |
| -------------------------------------------------- | --------------------------- |
| `20260601000000Z`, `2026-06-01T00:00Z`, `…00.000Z` | `2026-06-01T00:00:00Z`      |
| `…00.5Z`, `20260601000000.5Z`                      | `…00.500Z`                  |
| `…00.123456Z`, `…00.1239+10:00`                    | `…00.123Z`, `…00.123+10:00` |
| `…T10:00:00+10:00`, `…+10`, `20260601100000+1000`  | `2026-06-01T10:00:00+10:00` |
| `+00:00`, `-00:00`, lower-case `z`                 | `Z`                         |
| `0000-01-01T00:00:00Z`                             | `0001-01-01T00:00:00Z`      |
| a date alone, no zone, `…T00:00:00+1000`, `…T00Z`  | 400                         |
| `2026-02-30…`, month 13, hour 24, second 60, `""`  | 400                         |

The 400 is `The request cannot be processed because an error occurred while
encoding the values for the field '/frIndexedDate2': 'Could not parse the JSON
value '…' as an ISO 8601 date and time'`.

A PATCH that writes the stored date in another of these spellings leaves `_rev`
as it was. The same instant with another offset is a new value, and moves it. Not
measured: whether such a write runs the update hooks and the sync, and which
spelling the policy and the hooks see.

**Negating a comparison on an absent value** (verified 2026-12-29). On a user
type `!(…)` treats an ordering differently from the other operators when the
record has no value for the property:

| Filter, on a record without the property         | `alpha_user`, `bravo_user` | a type under `managed/*` |
| ------------------------------------------------ | -------------------------- | ------------------------ |
| `!(x eq …)`, `!(x co …)`, `!(x sw …)`, `!(x pr)` | matches                    | matches                  |
| `!(x gt …)`, and `ge`, `lt`, `le`                | **does not match**         | matches                  |
| `!(x gt … or false)`, `!(x gt … and true)`       | matches                    | not measured             |
| `x gt …`                                         | does not match             | does not match           |

The rule holds only for a `!` directly on the comparison, once double negations
have cancelled: `!(!(x gt …))` does not match, and `!(!(x gt …) or false)` does.

So on a user `frIndexedDate2 gt d` and `!(frIndexedDate2 gt d)` together leave
out everyone with no date. It was measured on `frIndexedDate2` and on the string
`description`, over REST and from AM. To include them write
`!(frIndexedDate2 pr) or !(frIndexedDate2 gt d)`. On the generic type it was
measured for a string, a number, a nested string and an undeclared property, with
`null` stored or nothing.

**Querying by a relationship** (verified 2026-12-29). Three throwaway
`alpha_user` records, one with a `manager` and an `authzRoles` link, in a query of
`managed/alpha_user` over REST:

| Filter                                                                                                   | Finds                                     |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `authzRoles pr`, `manager pr`                                                                            | the user with the link                    |
| `reports pr`                                                                                             | the manager, though `manager` was written |
| `!(authzRoles pr)`                                                                                       | the others                                |
| `manager/_ref eq …`, `manager/_refResourceId eq …`, `authzRoles/_ref pr`, `authzRoles/_refResourceId pr` | nobody, 200                               |
| `authzRoles/name pr`, `authzRoles eq …`, `gt …`, `sw …`                                                  | nobody, 200                               |
| `!(manager/_refResourceId eq …)`, `!(authzRoles/_ref eq …)`                                              | everybody                                 |
| `!(authzRoles gt …)`, `!(manager gt …)`, `!(authzRoles eq …)`                                            | everybody, with a link or without         |
| `authzRoles pr and authzRoles eq true`                                                                   | nobody                                    |
| `authzRoles pr or authzRoles gt …`                                                                       | the user with the link                    |

So a comparison on a relationship is always false, and the rule above for negating
an ordering on an absent value does not apply to it. To find users by whom they
link to, query the relationship from the other end.

**An explicitly written `[]` is not present.** a wrote `[]` to
`frIndexedMultivalued1` and `frUnindexedMultivalued1` and PATCHed `roles` to
`[]`; b holds `["x"]` and one role; c never wrote them. `pr` → b and
`!(… pr)` → a, c on all three: a behaves like c.

**On a generic type a quoted literal never matches a number.** A
`type: number` property on a type under the `managed/*` generic mapping, with
records holding `7`, `8` and `7.5`:

| Filter                                                      | Rows                                               |
| ----------------------------------------------------------- | -------------------------------------------------- |
| `count eq 7` (control), `count eq 7.0`                      | the `7` record                                     |
| `count eq 7.5`                                              | the `7.5` record — a fraction is an ordinary value |
| `count gt 6.5`                                              | all three                                          |
| `count eq "7"`, `eq "7.0"`, `eq "7.5"`, `gt "6"`, `lt "10"` | **none**, 200                                      |

So JSON storage compares numbers by value and never coerces a quoted literal
— the **opposite** of `frIndexedInteger1`. A rule for "a number field"
must be per storage kind. `custom_*` properties on `alpha_user` (a JSON
attribute on a DS-mapped type) were not probed: the sandbox declares none.

**`mail`, `givenName` and `sn` are required by policy on `alpha_user`.** A
create missing any of them is refused `403 Policy validation failed` — and the
body names every offender, in `detail.failedPolicyRequirements`:

```json
{
  "code": 403,
  "reason": "Forbidden",
  "message": "Policy validation failed",
  "detail": {
    "result": false,
    "failedPolicyRequirements": [
      {
        "policyRequirements": [{ "policyRequirement": "REQUIRED" }],
        "property": "givenName"
      },
      {
        "policyRequirements": [{ "policyRequirement": "REQUIRED" }],
        "property": "sn"
      }
    ]
  }
}
```

Read `detail`, not `message`. The top-level message is the same opaque string
whatever failed, which is what makes this look unattributable when a client
logs only `code` and `message`.

**An undeclared property is a different refusal.** A create carrying a
property the managed schema does not declare is `400 Bad Request`,
`Request content includes undeclared attributes: ["preferredLocale"]` — so the
name is in `message` here, not in `detail`. A local mock that stores whatever
it is handed will accept such a record happily.

### Querying a child of an object-valued property (verified 2026-09-07)

Yes: use a slash-separated JSON path in the CREST filter. A throwaway custom
type declared this ordinary object-valued property:

```json
{
  "name": {
    "type": "object",
    "searchable": true,
    "properties": {
      "first": { "type": "string", "searchable": true },
      "middle": { "type": "string", "searchable": true },
      "last": { "type": "string", "searchable": true }
    }
  }
}
```

With records for Alice Smith, Bob Jones and Carol Smith, this returned exactly
Alice and Carol:

```text
GET /openidm/managed/test_nested_query_probe
    ?_queryFilter=/name/last eq "Smith"
    &_fields=_id,name
```

Nested sort keys work too: `_sortKeys=name/last,_id` ordered Jones before the
two Smith records. Use `name/last`, not JavaScript-style `name.last`, in query
and sort paths.

**Indexing:** a custom managed-object type in AIC is a _generic_ object. Ping's
AIC identity-schema documentation says generic custom objects are stored in an
indexed JSON structure and that all of their custom properties are indexed.
That includes a nested path such as `name/last`; no separate `repo.ds` entry is
needed for each child property. `searchable: true` controls whether the
property is offered as searchable by the product UI/schema surface; it is not a
request to create a per-property DJ index on a generic custom object.

Do not generalise this to a custom property on `alpha_user`/`bravo_user`.
Those are hybrid objects: their `custom_*` JSON properties are unindexed, and a
searchable user value must use one of the predefined indexed extension
properties. The live POC proves filter/sort behaviour; physical index use is a
repository characteristic rather than something a three-row query plan can
prove. The index statement is corroborated by Ping's documented AIC storage
model, linked under Source citations. Reproduce the query behaviour with
`scripts/experiment-managed-nested-object-query.sh`.

## Quirks

### A property added to a Ping-shipped object must be named `custom_*` (verified 2026-08-28)

`bravo_user` ships with 70 properties, and AIC refuses to let you add a
71st under an arbitrary name:

```
400 Bad Request
Request content includes unprefixed attributes for bravo_user: ["myClients"]
```

The message says "unprefixed" and means one specific prefix. **`custom_` is the
one that works** — and the realm prefix does _not_: `bravo_zzprobeClients` is
rejected with the same error as the bare name, which makes the message
actively misleading if you guess from the object's own name. `custom_*`
properties are **not indexed**, so filter on them at your peril; expanding one
by `_id` (below) is unaffected.

This matters most for a **reverse relationship**: the reverse property lives on
the _target_, so a custom object pointing at `bravo_user` can only declare
`reversePropertyName: "custom_<something>"`.

```bash
aic managed relationship set bravo_client.accountManager \
    --target bravo_user --forward one --reverse many \
    --reverse-key custom_clients
```

### Two traps around a has-many reverse (verified 2026-08-28)

Both found while proving out an in-script relationship read; both are silent.

**A relationship created before the reverse property exists is not
retro-linked.** Add the reverse first, then the records. A link written while
the source declared `reverseRelationship: false` stays invisible from the target
side even after the reverse is added — the target read simply omits it, with no
error. Consistent with "no server-side cascade" above, but the failure mode is
missing data rather than a rejected write.

**After a `config/managed` write, a relationship expansion through AM's
`openidm` script binding returns nothing for a few seconds.** Not an error —
an empty list. A token-modification script that reads a user's roles or clients
to build a claim will happily mint a token with that claim **empty**, and every
downstream authorization decision then denies for no visible reason.
Recovered on its own within ~15s. This is the read-your-writes problem in
[Q14](99-quirks-and-open-questions.md) pointed at a consumer that cannot see it:
the REST API answered correctly throughout the same window, so the usual
`GET`-until-it-appears check does not detect it.

The practical rule: **after Terraform touches `config/managed`, wait before
exercising anything whose authorization depends on a relationship-derived
claim** — or have the script treat an empty expansion as a failure rather than
as "this user has none".

### A managed **record** creates with `PUT` and then needs its `_id` (verified 2026-12-27)

`PUT /openidm/managed/{obj}/{id}` with a caller-chosen 36-char UUID creates the
record. A second `PUT` that **changes something and has no `_id` in its body**
is:

```
400 Bad Request
Not Allowed on RDN: Entry fr-idm-uuid=<id>,ou=user,o=bravo,… cannot be modified
because the change to attribute fr-idm-uuid would have removed a value used in
the RDN
```

A replace without the `_id` would remove `fr-idm-uuid`, the directory entry's
RDN. Measured 2026-12-27 (2026-08-25 had only seen the refusal):

| Second `PUT`, or a script's `openidm.update` | `*_user`, `*_organization`               | `*_role` |
| -------------------------------------------- | ---------------------------------------- | -------- |
| no `_id` or null, a value changed            | 400 as above (`uid` for an organization) | 200      |
| no `_id` or null, nothing changed            | 200 (user; organization not tried)       | —        |
| the record's `_id`, a value changed          | 200                                      | 200      |
| another `_id`, a value changed or not        | 403 `Policy validation failed` (user)    | —        |

(A null and another `_id` were tried with a REST `PUT` of a user, `userName`
unchanged.) The 403 names `VALID_USERNAME` on
`userName`: the policy takes the body for another user, whose name is then in
use. `If-Match` makes no difference. Assignments, applications and custom types were
not tried. So "create or update with one idempotent `PUT`"
needs the `_id` in the body, and it also removes every property the body leaves
out. A converging provisioner is safer with a `GET` and a `PATCH`:

```jsonc
PATCH /openidm/managed/bravo_user/{id}
[ {"operation": "replace", "field": "/mail",  "value": "…"},
  {"operation": "replace", "field": "/roles", "value": [{"_ref": "managed/bravo_role/…"}]} ]
```

A `replace` on `/roles` sets the whole relationship set, which is what a
converging provisioner wants.

This one bites late: a script that only ever runs after a teardown looks
idempotent for months, and fails the first time a value differs on a tenant that
still has its users.

### Re-setting the password a user already has is a 400 (verified 2026-08-25)

```
400 Constraint Violation: The provided new password was found in the password
history for the user
```

…with a `passwordQualityAdvice` block naming the failing criterion. The realm
keeps a password history, so a converging update must **omit** `password`
rather than write the value it believes is already there. Only send a password
on create, or when actually rotating it.

- **PUT is "replace entire schema"** — there's no partial patch. Read, modify
  the relevant `objects[]` entry, write back. Object entries store verbatim; no
  server field injection, normalisation, or reordering was observed.
- **`_rev`-less at the top level** — concurrency control is at the per-record
  level for instance data, not schema. Two concurrent schema edits will
  last-write-wins.
- **Inline vs file scripts.** Tooling should normalize to file form for storage;
  the API accepts either.
- **`repo.ds` is only the directly inspectable source for explicit/hybrid
  mappings.** In AIC, custom managed-object types are generic objects backed by
  the platform's indexed JSON structure; their individual properties do not
  need explicit `repo.ds` mappings. User objects are the opposite case:
  `custom_*` values live in their unindexed JSON extension, and searchable user
  data must use a predefined indexed extension property. The old blanket rule
  here ("every searchable property requires both `managed` and `repo.ds`") was
  wrong for generic custom objects. That concerns scalar indexing; relationship
  properties on generic objects **may** have `repo.ds` mappings — see
  [Relationship storage](#relationship-storage-and-repods-mappings-verified-2026-10-26).
- **Config read-back is immediate; hook runtime activation can lag.** A fresh
  `GET /openidm/config/managed` reflected a 200'd PUT on the first poll (~164
  ms, 2026-06-14). Separately, the running hook registry can catch up a beat
  later (observed 2026-06-13: a record created right after a 200'd schema PUT
  still fired the _previous_ hook source; ~5s later the new source was live).
  Push tooling can re-read config to confirm storage, but should not
  fire-and-verify hooks immediately after a push.
- **`schema.order` / `schema.required` are manual.** The config API does not
  auto-prune them when properties are removed or renamed.
- **A `default` takes away `required`'s protection on a whole-record `PUT`.**
  Omitting a required property is 403 `REQUIRED`, but if it declares a
  `default` the PUT is a 200, the stored value is erased, and nothing puts the
  default back. See "What each schema key does".
- **A script-side `fields` list accepts relationship and `_meta` paths**
  (verified 2026-08-17). The `manager/userName` and `_meta/lastChanged` syntax
  was verified over REST above; the same list passed as the third argument to
  `openidm.read` inside a custom endpoint also returned 200. So
  `ManagedField<T>` in the type definitions is right to allow both forms for
  script calls as well as REST ones.

## Verified against

- Date: 2026-12-27 — a repeat `PUT` with and without `_id`, sandbox: throwaway
  user, organization and role records of both realms, over REST, and an
  `alpha_user` from a script's `openidm.update`. Records deleted and confirmed 404.
- Date: 2026-12-24 — schema keys, sandbox, nine throwaway `zzr6_*` types and
  throwaway `alpha_user` records, with
  `scripts/experiment-managed-exported-schema.sh` (parts `reads`, `policies`,
  `updates`, `lengths`, `nested`, `edges`, `cancelled`, `shapes`, `extras`). Each part waited until a default was applied
  and a wrong type refused before measuring, removed its records and types, and
  compared `config/managed` equal to the original. See "What each schema key
  does".
- Date: 2026-11-14 — storage-activation signals, sandbox, throwaway
  `zzemuR3A_thing`, `zzemuR3A_ou`, and `zzemuR3A_rec` (each `managed object
create`, no relationships). `config/repo.ds` was backed up first. A per-type
  entry for `zzemuR3A_thing` was added by whole-document `PUT` without
  `waitForCompletion` (200 in 0.102 s) and, on a second pass, with it (200 in
  0.272 s). Both times the entry was on the first re-read. A record created
  before the entry and one created immediately after (body `{}`) stayed `GET`
  200 by id across a ~20 s watch; the earlier record stayed readable after the
  entry was removed, then deleted (200, confirm `GET` 404). Query envelopes did
  not change shape (`_countOnly` needs `Accept-API-Version:
protocol=2.2,resource=1.0`, then 200). `info/ping` stayed `ACTIVE_READY`.
  `/openidm/repo/managed/<object>` stayed 403. `info/config`, `maintenance`,
  and `config/repo` were 404. On a never-used name the missing-id 404 named
  the OU as missing; the per-type entry flipped it to a uid under the OU at
  the first poll (dt 0.0 s) and the uid form remained for 15 s after the entry
  was removed. One generic record on `zzemuR3A_rec`, with no per-type entry,
  flipped the same 404, and deleting the record left it flipped.
  `managed/alpha_lock` has no per-type entry and already 404s as a uid under
  its OU. `config/repo.ds` was restored to the backup (re-read matched; the
  per-type entry was absent) and the three types were deleted. No read-only
  signal was validated; a pending activation state could not be reproduced.
  The 403/404 candidates were blocked/unavailable, and unchanged query/ping
  responses had no pending-state control. The generic-create missing-id control
  rules out OU existence as a sufficient activation signal.

- Date: 2026-11-14 — name-only object protection, sandbox, read-only
  `GET /openidm/config/managed`: a console-created custom object carried no
  `type`; among 30 objects exactly the ten Ping built-ins (`alpha_`/`bravo_` ×
  user, role, organization, application, assignment) carried
  `"type": "Managed Object"`. Protection is by name only. This evidence does
  not reproduce the 2026-11-05 client report that console-created custom
  objects carry the marker.
- Date: 2026-11-10 — removing the empty per-type `repo.ds` entry of an
  **existing** type, sandbox, throwaway `zzemuA_thing` and `zzemuA_owner`
  (`object create`, a `label` string each, `relationship set thing.owner
--forward one --reverse many`). Five `zzemuA_thing` records written while
  mapped, each linked to one owner; the owner showed 5 links. Reads, each of
  by id (5), `_queryFilter=true`, `label eq "zz"` and a fresh `POST` create
  read back by id, taken at four points: (1) mapped (positive control: 5/5 by
  id, 201 create); (2) after `relationship delete --remove-mapping --force`,
  which left `genericMapping."managed/zzemuA_thing"` with `properties: {}`
  (5/5, 201); (3) immediately after a whole-document `PUT` of `config/repo.ds`
  minus that entry (backed up; `PUT` 200, re-read equal to the document sent,
  entry absent): 5/5, queries 200 with the expected counts, create 201 and
  read back 200; (4) the same at ~30 s and ~65 s: unchanged. Records created
  in states (2) and (3) also read back by id afterwards (5 of 5). So removing
  the empty entry of an existing type did not make its records unreadable or
  uncreatable in this run. The entry was the one `aic` generates; a custom
  `dnTemplate`, `jsonAttribute`, object classes or matching rule was not
  measured, and `--empty-entry` refuses it. Not measured: a type with links _still stored_
  through a mapping (the mapping was removed first, so links through it
  were not read after), a restart of IDM, or a larger collection. All records
  and both types were then deleted.

- Date: 2026-11-09 — mapping activation and last-mapping removal, sandbox,
  throwaway `zzemu_act_a`–`zzemu_act_d` built with `aic managed object create`
  and `relationship set --forward one --reverse one`. Creates spanning
  `relationship set` (3 s before to 52 s after) all read back by id and query;
  no activation loss reproduced. `relationship delete --remove-mapping` of each
  type's only mapping kept 45 records readable and new records creatable. All
  records deleted, the four types deleted, and the four empty per-type entries
  then removed from `config/repo.ds` by a backed-up whole-document `PUT`
  confirmed by re-read (`object delete` leaves them, as recorded in
  `99-quirks-and-open-questions.md`).

- Date: 2026-11-08 — `default: null` on non-string types and `integer`
  defaults (orchestrator probe note `probe-nd/note.md` with its driver,
  scripts and redacted log; sandbox tenant, REST and IDM-script lanes; run by
  someone else and read by the rhino-local writer, not re-run). Fourteen
  throwaway types `zzemu_nd*`, each added alone by one confirmed
  `PUT /openidm/config/managed` with the `zready` readiness sentinel and
  `required: []` unless stated, polled up to 150 s. Calls:
  `POST /openidm/managed/<t>?_action=create`, `GET …/<id>?_fields=*`, and
  `POST /openidm/script?_action=eval` running `openidm.create/read`; REST and
  IDM agreed on every row. Results: `default: null` valid on boolean, number,
  integer, object, array and string (no `required` key too), each live at 0 s;
  explicit `null` 201 with no `NOT_NULL` on all of them; an array's null
  default and an explicit null both stored `[]`; `{i: 3}` and `{i: 3.5}` on an
  `integer` 403 `VALID_TYPE invalidType: "number"`; `integer` defaults `3` and
  `3.5` each left the type 404 for 150 s (unfrozen by removal, proved by a
  fresh control), while `number` defaults `3` and `3.5` applied; a string
  `default: null` with no `required` key refused an explicit `null` with 403
  `VALID_TYPE` and accepted it with `required: []`. Records (75) deleted, each
  confirmed by a 404; the config restored and compared equal to the backup,
  ignoring `_rev`, on 8/8 re-reads.
- Date: 2026-11-08 — edge and invalid `default` declarations (orchestrator
  probe note `probe-def/note.md` with its driver, scripts and redacted log;
  sandbox tenant, REST and IDM-script lanes; run by someone else and read by
  the rhino-local writer, not re-run). Ten throwaway types `zzemu_def*`, each
  added by one confirmed `PUT /openidm/config/managed` (every `PUT` 200), each
  carrying a readiness sentinel `zready: {type: "boolean", default: true}` and
  `required: []`; poll up to 150 s for the sentinel to land. Calls:
  `POST /openidm/managed/<t>?_action=create`, `GET`/`PUT`/`PATCH`/`DELETE
…/<id>`, `GET …?_queryFilter=true`, and `POST /openidm/script?_action=eval`
  running `openidm.create/read/query/patch/delete`. Results: `default: null`
  valid on `string` and `["string","null"]` (`create {}` stores `null`; explicit
  `null` 201, no `NOT_NULL`); an object default with a nested mismatch valid and
  stored verbatim, with `NOT_NULL` on `null`; boolean `"nope"` and array
  `["a", 2]` against `items: string` invalid, each leaving the type 404 **and**
  every later type 404 until it was removed, a type removed meanwhile still
  serving, and the whole document applying at once on removal; the unavailable
  type's REST and IDM-script shapes identical to an undeclared name's. Records
  (48) deleted, each confirmed by a 404; the config restored and compared
  equal to the backup, ignoring `_rev`, on 8/8 re-reads.
- Date: 2026-11-08 — explicit `null`, nested types and optional remove
  (orchestrator probe note `probe-pol/note.md` with its driver, scripts and
  redacted log; sandbox tenant, REST and IDM-script lanes; read by the
  rhino-local writer, not re-run): three throwaway types `zzemu_pol`
  (`required: []`), `zzemu_pol2` (no `required`) and `zzemu_pol3`
  (`required: ["rows"]`, REST only), appended by one confirmed
  `PUT /openidm/config/managed` each and restored to the byte-equal backup
  afterwards. Calls: `POST /openidm/managed/<t>?_action=create`,
  `PATCH /openidm/managed/<t>/<id>`, `GET …/<id>?_fields=*`, and
  `POST /openidm/script?_action=eval` running `openidm.create/patch/read`.
  Results: top-level mismatches 403 `VALID_TYPE`; nested `properties`/`items`
  mismatches 201 stored verbatim; `{text: null}` 201 stored `null` with a
  `required` array not naming it, 403 `VALID_TYPE` with no `required` key;
  `{rows: null}` with `rows` required 403 `VALID_TYPE`; defaulted boolean null
  `NOT_NULL` (+ `VALID_TYPE` with no key); `PATCH remove` of an optional
  undefaulted property 200, key absent. Q1–Q4 on `zzemu_pol` repeated two
  minutes later with identical results. All 24 records deleted, each confirmed
  by a 404.
- Date: 2026-12-29 — date filters and negation, sandbox, throwaway users and a
  throwaway type under `managed/*` (`zz` prefix; config restored and compared,
  every record deleted): `GET /openidm/managed/{alpha_user,bravo_user,<type>}?_queryFilter=…`
  with each date attribute, operator and literal form above, stored values with
  and without fractions, and `!(…)` over present, absent and `null` values; the
  date and string rows again through `openidm.query` in a throwaway next-gen
  decision node.
- Date: 2026-11-06 — E19 second live probe (orchestrator probe note 2 and
  its captures `compare.out`, `am-errshape.out`; read by the fix-round writer,
  not re-run): three throwaway `alpha_user` records (`zzemu-e19b-` prefix),
  every filter in three lanes — `GET /openidm/managed/alpha_user?_queryFilter=…`,
  `POST /openidm/script?_action=eval` (`openidm.query`), and a throwaway
  next-gen scripted decision node (`openidm.query`) — rows identical on all
  22 row-returning filters: `telephoneNumber` `eq "61499999999"`,
  `eq "614-9999-9999"`, `eq "6+1499999999"`, `sw "614"`, `co "+9999"` (match:
  `+` ignored), `eq "61499999998"`, `eq "+61499999998"` (no match);
  `frIndexedDate1` `gt`/`lt`/`eq`; `frIndexedInteger1` `eq 7`/`"7"`/`7.0`;
  `frIndexedMultivalued1` `pr`/`!pr`. `eq 7.5` and `eq "notadate"` threw in
  both script lanes (surfaces in `docs/api/12`). Records, script, node and
  journey deleted, each confirmed by a 404 read.
- Date: 2026-11-06 — E19 live probe (orchestrator probe note, §3–§4;
  throwaway records, every delete confirmed by a 404 read):
  `POST /openidm/managed/alpha_user?_action=create` ×3 (a, b, c);
  `GET /openidm/managed/alpha_user?_queryFilter=…` and the same filters
  through `POST /openidm/script?_action=eval` (`openidm.query`), three runs,
  identical: `telephoneNumber` `eq`/`sw`/`co` with spaces and hyphens (match),
  `frIndexedDate1` / `frUnindexedDate1` `gt`/`lt`/`eq` across offsets
  (instant order), `eq "notadate"` (400), `frIndexedInteger1` with `7`,
  `"7"`, `7.0`, `7.00`, `"7.0"`, `ge 7.0` (match) and `eq 7.5`, `lt 7.5`,
  `gt 6.5`, `eq "7.5"`, `eq "abc"` (400), `pr` and `!(… pr)` on `frIndexedMultivalued1`,
  `frUnindexedMultivalued1` and `roles` written as `[]` (absent);
  `POST /openidm/managed/<generic type>?_action=create` ×3 and `count` with
  `7`, `"7"`, `7.0`, `"7.0"`, `7.5`, `"7.5"`, `gt 6.5`, `gt "6"`, `lt "10"`.

- Date: 2026-11-05 — concurrent `PATCH` and managed hooks, sandbox, throwaway
  `alpha_poc_agg` / `alpha_poc_child` / `alpha_poc_sink`. Parent and sink
  generic; one `repo.ds`-mapped relationship pair (`children`) and one generic
  pair (`gchildren`). The runs are E1–E16 and E18–E20 in
  `pocs/managed-aggregate-cas/RESULTS.md`: revision-less `PATCH` retries
  `onUpdate` and commits every append through N = 200; `If-Match` conflicts are
  `412`; revision-less `PUT` and client-computed `replace` lose updates; a throw
  in `onUpdate` stores nothing and a throw in `postUpdate` stores the change;
  relationship and edge writes are outside the swap, with and without `notify` /
  `notifySelf`. E21 the same day counted hooks on both ends. `notify` on the
  relationship node did not run the parent hooks on `DELETE` of the child
  record; `notify` on the child's `resourceCollection` did, and that
  notification moves a generic parent's `_rev`. Field-level
  `notifyRelationships` notified the other side on a change of that field;
  the same key on the object did not. A relationship property that named
  itself 404'd that managed type until the property was cleared. Concurrent
  notified edge patches retried `onUpdate` several times per commit. A repeat
  lost mapped edges on every burst of ten, with the node flags, with `notify`
  on `resourceCollection`, and with the flags off; the generic pair did not,
  and the same ten mapped patches sent one at a time did not. An in-memory
  audit trail stays exact under contention;
  `idm-activity` shows the committed parent write once and every retried hook
  side effect. See "Concurrent `PATCH` and hooks".

- Date: 2026-10-31 — `config/repo.ds` repair, sandbox `test_from` / `test_to`
  with throwaway records, both config documents restored byte-identical
  afterwards: `PATCH /openidm/config/repo.ds` with one `remove` (200, document
  unchanged on three re-reads); `PUT /openidm/config/repo.ds` of the read
  document minus one relationship entry, three times over three stale shapes
  (200; response and every re-read equal to the document sent); afterwards
  `set` calls refused before the removal succeeded, links on the remaining
  and recreated pairs resolved both ways, and `alpha_user` read 200. Mapped
  link-write responses: `POST …/hasManyHasMany?_action=create` top-level
  `_id` and `PATCH …?_fields=hasOnehOne` `hasOnehOne._refProperties._id`
  each equalled the following read's edge id, both `<uuid>-<counter>`.
  `aic managed relationship repair` was then run on two stale mappings left
  by `relationship delete test_to.hasOneHasOne`: the forward first was
  refused (the reverse reads through it), the reverse then the forward each
  removed exactly their own entry, confirmed on the first re-read, and the
  pair recreated over them passed `verify --probe`.
- Date: 2026-10-31 — link-write responses, sandbox, throwaway `zzrla`/`zzrlb`
  records created by `aic managed relationship set` (a has-many ↔ has-many
  pair and a has-one with no reverse): the `POST …?_action=create` response's
  `_id` and the `PATCH …?_fields=one` response's `one._refProperties._id` each
  matched the edge id a following read listed. See "A link write's response
  names the edge it created".
- Date: 2026-10-31 — conditional link writes, sandbox, throwaway records on a
  pair with one mapped and one generic has-one property: `_rev` read with
  `_fields`, `PATCH replace` with the current `_rev` (200), the same with the
  stale one (mapped 412 and unchanged; generic 200 and changed), `PATCH remove`
  with the stale one (same split), and a far-end write's effect on the near
  `_rev` (mapped: moved). A missing record's relationship collection read
  `200` empty; its `_fields=_id` read `404`. A near-side write into an
  occupied far has-one on three shapes (mapped has-one ↔ has-one, generic
  has-many → has-one, generic has-one ↔ has-one), with both ends read after
  each. See "Conditional link writes and `_rev`".
- Date: 2026-10-31 — relationship activation and re-linking, sandbox, throwaway
  `zzevalqa`/`zzevalqb` generic pairs. The probe's 404 → 200 (has-many) and
  404 → 501 (has-one) flip observed through `aic managed relationship set` on
  six new ends; a key that does not exist is 404. `aic managed relationship
relink` re-created 3 has-many and 2 has-one one-sided links; `relationship
verify` then resolved every link from both ends, and raw reads of the far
  records showed the custom `note` carried over. See "Adding a reverse to a
  relationship that has links". The settling 404 measured the same day: three
  `relationship delete` → `relationship verify --probe` runs, the first of
  which failed on it before the retry existed and the next two waited 0.6 s and
  1.1 s; a missing record's 404 body read from `managed/zzevalqb/nosuch`.
- Date: 2026-10-28 — development tenant; custom endpoint → synchronous
  `openidm.patch` / `openidm.update` → managed `onUpdate`. Caller identity and
  originating HTTP path matched across both hops with a service-account
  bearer. See "Caller identity through a custom endpoint" above for fields,
  scope, and confirmed cleanup. End-user bearer not exercised.
- Date: 2026-10-26 — `config/managed` write-boundary check and `verify`
  coverage, sandbox. `aic managed field add test_from.hasOneHasOne --type
string` (a key `config/managed` no longer declares but `repo.ds` still maps as
  a `reference` to `managed/test_to`) was refused before any `PUT`; `verify
test_from.hasOneHasOne` afterwards still reported the key undeclared. Control:
  `field add`/`field delete` of the unmapped `test_from.zzBoundaryProbe` both
  wrote, and `config/managed` then read equal to a backup taken first on three
  reads over 40 s. `repo.ds` maps `_meta` (to `managed/<realm>_usermeta`) and
  `_notifications` (to `internal/notification`) on `alpha_user` and
  `bravo_user` as `reference`s that `config/managed` never declares; `verify
alpha_user` now skips them and exits 0, with `authzRoles` → `internal/role`
  listed as unchecked and three sampled links resolving.
- Date: 2026-10-26 — mapped-end delete and retarget, sandbox, on
  `test_from.hasOneHasNone` (mapped, no reverse). Backed up `config/managed`
  and `repo.ds`; `aic managed relationship delete`, then three `repo.ds` reads
  over a minute; `relationship set` to recreate it with the same target, a
  link `PATCH`, a read and a `pr` query; `relationship set --target test_from`,
  a read of the existing link, a link `PATCH` to an existing `test_from`
  record (400) and a re-read (link gone); a `repo.ds` read. Restored the
  backup with one `PUT` and compared it on three reads every 15 s for five
  minutes.
- Date: 2026-10-26 — `relationship verify` shapes, sandbox, on
  `test_from`/`test_to`. Linked one `test_from` record to one `test_to` record
  through `aicRel` (generic), `hasManyHasMany` and `hasOnehOne` (mapped); read
  `<key> pr` filters on both modes, the reverse relationship collection with
  `_refResourceId eq` (match and non-match) on both modes, and the singular
  end's collection endpoint (501). Took a `config/managed` backup, renamed
  `hasOnehOne` → `hasOneRen` (and the reverse's `reversePropertyName`), ran
  `verify` (three findings), restored — the restore was lost once and re-sent,
  then confirmed equal on repeated reads — and removed every probe link.

- Date: 2026-10-26 — cursor paging re-check, sandbox, through
  `aic idm get`: `managed/alpha_user?_queryFilter=true&_fields=_id` at
  `_pageSize=2` (cookie walk to completion) and at `_pageSize=1000` both
  returned 27 distinct ids; `config/ui/configuration?_pageSize=1000` returned
  `400 Unrecognized request parameter '_pageSize'`.
- Date: 2026-10-26 — relationship storage, sandbox. Read `config/repo.ds`
  (200) before and after each step. Created `test_rp_a`/`test_rp_b` and
  `test_rp_a.toB` (has-many, reverse `fromA` has-one) with `aic managed`, polled
  `repo.ds` four times over two minutes, created one record each and linked
  them, then read the link from the forward subresource, the reverse field and
  the reverse subresource (all 200, one shared edge id). Tried five writes
  against `/openidm/schema/managed/test_rp_a` (all refused, statuses above).
  On the console-created `test_from`/`test_to`: positive control on the mapped
  pair (`hasOnehOne` ↔ `hasOneHasOne`) and the generic pair (`aicRel` ↔
  `revAicRel`), then a `config/managed` rename of `hasOnehOne` with a backup
  taken first, three probes after it, and a byte-identical restore confirmed by
  comparison. A record-delete control found that deleting a `test_from` record
  also deletes its `test_to` partner; that is the sandbox's sync mapping
  `managedTest_from_managedTest_to` (`SOURCE_MISSING: DELETE`) — inferred from
  the mapping's configuration and from the `test_rp_*` pair, which has no sync
  mapping, not deleting its partner; no log or same-fixture intervention
  isolated it. All probe records, the relationship and both `test_rp_*` types
  were deleted.

- Date: 2026-09-14 — `IdmHandle` semantics for the rhino-local harness, realm
  `alpha`. One `managed/alpha_user` fixture created and deleted per arm:
  read present / read absent / delete present / delete absent / create, and
  nine `_queryFilter` forms including a positive control that returned the
  fixture. The first run of the filter arms was discarded — its fixture create
  had 403'd, so every query returned zero rows for the wrong reason; the
  re-run carries the control that distinguishes "no match" from "nothing to
  match". No reproduce script — the probes were scratch files, not committed.

- Date: 2026-09-14 — fixture seeding through the rhino-local harness's own
  `seedManagedFixtures` (`packages/rhino-local/src/aic/managed.ts`), realm
  `alpha`; every record created was deleted afterward. Four arms:
  a `managed/alpha_user` with `password` created (201) but its GET omitted
  `password`; the same record without `password`, keeping mixed-case
  `mail: "Mixed.Case@Example.com"`, round-tripped exactly; and a
  `managed/alpha_user` with the readable `_id` `rl-probe-user-01` was refused
  400 `Invalid Attribute Syntax` naming `fr-idm-uuid`, where a
  `managed/alpha_role` with the readable `_id` `rl-fix-role-01` had created
  cleanly. The fourth planted a record by hand at an id a fixture then
  claimed: the create was refused and the planted record was afterward
  byte-identical, same `_rev`, confirming `POST ?_action=create` does not
  upsert. No reproduce script — the probes were scratch files, not committed.

- Date: 2026-09-07 — throwaway `test_post_hook_subject` carrying all four
  create/update hooks plus `test_post_hook_event`. Create produced exactly
  `onCreate` + `postCreate`; a subsequent PATCH added exactly `onUpdate` +
  `postUpdate`. All records and both type definitions were removed. Reproduce
  with `scripts/experiment-managed-post-hook-routing.sh`.
- Date: 2026-09-07 — throwaway custom type `test_nested_query_probe` with three
  records, all deleted afterward; its type definition was removed in a fresh
  read-modify-write. `_queryFilter=/name/last eq "Smith"` returned exactly two
  Smith records; `_sortKeys=name/last,_id` ordered Jones before Smith. Reproduce
  with `scripts/experiment-managed-nested-object-query.sh`.
- Date: 2026-09-07 — two throwaway custom types
  (`test_hook_relationship_probe` and `test_hook_relationship_target`), one
  target and one source record, both deleted afterward; both type definitions
  were removed in a fresh read-modify-write. An unrelated scalar PATCH fired
  `onUpdate` and showed `returnByDefault:false` absent from both
  `object`/`oldObject`,
  `returnByDefault:true` present on both but without the target's `label`, and
  an explicit `openidm.read(..., ["relationship/label"])` returning the label
  for both. Reproduce with `scripts/experiment-managed-hook-relationships.sh`.
- Date: 2026-08-28 — realm `bravo`, throwaway `bravo_zzprobeClient` type with a
  has-one `accountManager` to `bravo_user` and a has-many `custom_zzprobeClients`
  reverse, three records, all deleted afterwards.
- Calls: `aic managed object create` / `relationship set` / `field add`; the
  reverse-key rejection reproduced with both the bare name and the realm prefix
  before `custom_` was accepted; three records created by
  `POST ?_action=create` (201 each) and read back through the reverse in one
  `GET managed/bravo_user/{id}?_fields=custom_zzprobeClients/*` (3 of 3). The
  same read then run from inside an `OAUTH2_ACCESS_TOKEN_MODIFICATION_NEXT_GEN`
  script on a throwaway client, which returned all three into a token claim.
  `capability-tokens`' `chain.sh` was run before and after; the run immediately
  after the schema deletes returned empty role claims and the next run, ~15s
  later, was correct — which is the staleness note above.

- Tenant: `<your-tenant>.forgeblocks.com`
- Date: 2026-08-25 (managed **records** in `bravo`, writes: a repeat `PUT` to an
  existing `managed/bravo_user/{uuid}` is `400 Not Allowed on RDN`; a `PATCH`
  of the same fields is 200; a `PATCH` that re-sends the user's current password
  is `400 Constraint Violation` from the realm's password history, and the same
  `PATCH` without `/password` succeeds. Found by re-running a provisioning
  script that had only ever been exercised against a torn-down tenant.)
- Date: 2026-08-21 (dangling reverse properties: the six Ping-shipped
  half-declared relationships on `*_application` were confirmed absent from the
  target objects' `schema.properties`, and the relationship sub-resource route
  for one 404s exactly as an invented field name does — read-only, no records or
  config altered. See "A dangling reverse stays dangling".)
- Date: 2026-08-18 (two corrections to the 2026-08-17 field-selector results,
  both from a throwaway `endpoint/aic-fields-probe`, deleted afterwards, reading
  `managed/alpha_user` read-only. **One:** a selected member the record has no
  value for comes back as a PRESENT key holding `null`, not absent — `demo3`
  returned `telephoneNumber=null`, `description=null`, `manager=null` — while on
  a plain read an unset scalar is `null` and an unset relationship is absent. So
  `Pick<T, …>` was the wrong projection on all three surfaces and is now
  `SelectedMembers<T, F>`, a required key with a nullable value. **Two:**
  `_pagedResultsCookie: null` throws
  `JsonValueException: /_pagedResultsCookie: Expecting a value` — omit the key
  instead; the type said `string | null` and invited a live 500. Same probe
  pinned the script-side paging envelope: `totalPagedResults=-1`,
  `totalPagedResultsPolicy="NONE"`, `remainingPagedResults=undefined`, real
  cookie. Cursor paging then confirmed end to end through
  `endpoint/example-managed-users`.)
- Date: 2026-08-17 (field selectors from a script — see "Field selectors from a
  script" for the full table: `_id`/`_rev` returned whatever the selector says,
  `openidm.query` accepting a third `fields` argument, relationship-path
  expansion shape, `remainingPagedResults` absent from a script-side query
  result, and four runtime properties absent from `config/managed`. Plus two
  re-confirmations in the IDM **custom-endpoint** context, which the earlier
  probes did not cover: `openidm.read` on a missing record returns `null` —
  already established 2026-07-17 for next-gen decision and LIBRARY — and a
  script-side `fields` list accepts relationship and `_meta` paths. All probed
  from a throwaway endpoint plus `endpoint/example-managed-users` against
  `managed/alpha_user`, read-only, no records altered). 2026-08-15 (custom-type
  hook copy: `Terraform_lifecycle_probe` PUT accepted inline
  `onCreate`/`onUpdate`/`postCreate` plus file-backed
  `onDelete: roles/onDelete-roles.js`; originals
  `alpha_user`/`alpha_role`/`bravo_user` hook hashes unchanged; no records
  created so runtime not re-fired; inventory still 4 shipped types with hooks,
  no custom type had any). 2026-08-07 (read-only inventory of all 24 objects in
  `GET /openidm/config/managed`: the 10 Ping-shipped realm objects — `*_user`,
  `*_role`, `*_organization`, `*_assignment`, `*_application` across both realms
  — each carried top-level `"type": "Managed Object"`, and no other value of
  `type` appeared anywhere; the 14 custom objects (`alpha_lock`, `mock_*`,
  `test_*`, `Test_Object`, `idr_*`) carried **no** top-level `type` key at all;
  only `alpha_user` and `bravo_user` carried `meta`). 2026-08-05 (property
  `default` + `required`: `default` round-trips and is applied server-side on
  create, satisfying `REQUIRED`; explicit `null` is 403 `NOT_NULL` with or
  without `required`; whole-record `PUT` omitting that defaulted property drops it silently;
  `PATCH remove` is 403, `PATCH replace null` is 400; re-confirmed end-to-end
  through `aic managed field add --default` by
  `scripts/experiment-managed-defaults.sh`, which also established that a type
  answering queries is not a signal that its defaults or policies are effective
  yet). 2026-08-01 (enum constraints exercised end-to-end through
  `aic managed field add`/`edit`: string+titles, numeric and array-`items`
  shapes; `VALID_ENUM_VALUE` enforcement on all three; the read-modify-write
  table re-confirmed; whole floats normalised to integers; schema changes lag
  before record policy sees them). 2026-07-31 (object-type delete: records
  detach and return intact on config restore; dangling relationship path
  accepted by the config PUT). 2026-06-21 (record querying + change detection:
  no record timestamp; `_meta`→`<type>meta` sidecar with
  `lastChanged/createDate`, queryable/sortable on the sidecar but **not** via
  parent traversal — `_meta/...` filter → 0, sort → 500; `alpha_rolemeta` 404 /
  non-user objects have no sidecar; cursor paging works and is the required
  bulk-read path; `EXACT` count policy). 2026-07-03 (query-filter negation: `!`
  accepted, word `not` rejected; query-filter operators: `ne` rejected as
  unsupported, `in` and array values rejected as parse errors). 2026-06-14
  (managed-config write behaviour, custom object/property/relationship/hook
  round-trips, no reverse-property validation); 2026-06-13 (hook inventory, hook
  bindings probe, schema PUT round-trip + application lag); 2026-06-09
  (create-if-absent test); 2026-05-17 (schema read).
- Calls: `GET /openidm/config/managed` (200); `PUT /openidm/config/managed`
  (200, full-document replace; object entries stored verbatim; fresh GET
  reflected changes on first poll, ~164 ms); relationship PUT with
  `validate: true` + dangling `reversePropertyName` (200, stored);
  `PUT /openidm/managed/alpha_lock/{id}` + `If-None-Match: *` (201/412); bare
  `PUT` update (200, fires onUpdate); `DELETE` (200);
  `GET /openidm/managed/alpha_user/{id}/roles?_queryFilter=true` (200, empty
  result) vs `…/applications`, `…/ownerOfApp` and an invented `…/bogusNotAField`
  (all 404, identical shape);
  `GET …?_queryFilter=true&_fields=_id` (200);
  `GET …?_queryFilter=!(/description eq "lkj")&_pageSize=1` (200);
  `GET …?_queryFilter=not (/description eq "lkj")&_pageSize=1` (400);
  `GET …?_queryFilter=/_id ne "asdf"&_pageSize=1` (400);
  `GET …?_queryFilter=/_id in ["asdf"]&_pageSize=1` (400);
  `GET …?_queryFilter=/_id eq ["asdf"]&_pageSize=1` (400).

- Date: 2026-11-01 — relationship storage conversion. Sandbox, test objects
  only (`test_from`/`test_to` and throwaway types): read an operator's console
  HAR of one relationship save; replayed its schema `PUT` with the service
  account (403, `repo.ds` and links re-read unchanged), with and without
  `waitForCompletion=true`, and on two already-mapped properties; read
  `/openidm/info/login` and `config/access`. Created generic pairs with
  `aic managed relationship set`, linked them, then switched them to mapped by
  console save and by `PUT config/repo.ds`, reading every link from both ends
  and through `verify` after each step; removed the mapping again and re-read.
  Mapped a pair on `fr-idm-reference-11` and wrote a link (400). Created two
  types, added per-type entries, then a mapping, with records and links read
  after each step. Every document was restored from backups taken first and
  compared equal; links were removed from both stores first. Dev → UAT: backed
  up both tenants' `config/managed` and `repo.ds` (identical), created two
  probe types and a pair on dev, wrote a mapped entry into dev's `repo.ds`,
  locked UAT, ran one dry run (report read with `aic promotion report`),
  unlocked, restored dev's `repo.ds` from the backup and deleted the probe
  types; both dev documents then compared equal to the backups. Nothing was
  promoted.

- Date: 2026-11-02 — relationship mappings through real promotions, dev →
  UAT, throwaway types `aicprobe_from`/`aicprobe_to` only (operator's
  go-ahead). Backed up both tenants' `config/managed` and `repo.ds` (equal).
  Promotion 1 carried the types with a generic pair; three links with a
  custom `_refProperties.note` were created on UAT. The pair was mapped on dev
  with `aic managed relationship map`, UAT captured with `capture-links`,
  dry run (report read), promotion 2, with `relationship verify` and direct
  reads on both tenants and a fresh link on each tenant as the control. All
  records were deleted on both tenants, dev's `repo.ds` restored from the
  backup and the types deleted; promotion 3 carried that. Each promotion's
  report was read and both tenants' documents compared after each; after
  promotion 3 all four equalled the backups. Promotion 1 also carried one
  pending ESV secret-store mapping from dev.

## Source citations

- Ping AIC, [Advanced Identity Cloud identity
  schema](https://docs.pingidentity.com/pingoneaic/identities/identity-cloud-identity-schema.html)
  — custom managed-object types are generic and their custom properties are
  indexed; user `custom_*` properties are the contrasting unindexed case.
- Ping AIC, [Customize managed object
  types](https://docs.pingidentity.com/pingoneaic/identities/customize-object-types.html)
  — object-valued properties and the `searchable` UI/schema setting.
- PingIDM, [Configuring
  relationships](https://docs.pingidentity.com/pingidm/8/objects-guide/relationships.html)
  — inline relationship fields cannot be filtered or paged; use the
  relationship endpoint for large result sets.
- PingIDM, [Managed objects
  reference](https://docs.pingidentity.com/pingidm/7.2/objects-guide/appendix-managed-objects.html)
  — defines `postCreate` after create and `postUpdate` after update, before
  further target synchronization.
- frodo-lib: `src/api/cloud/IdmApi.ts` (and `src/ops/IdmConfigOps.ts`).
- fr-config-manager: `packages/fr-config-pull/src/scripts/managed.js`,
  `packages/fr-config-push/src/scripts/update-managed-objects.js`.

## Open questions

- Which hook event keys beyond the six observed in use (`onCreate`, `onUpdate`,
  `onDelete`, `postCreate`, `postUpdate`, `postDelete`) are accepted **and
  fired** by AIC (`onValidate`, `onRead`, `onRetrieve`, `onStore`, `onSync`, …).
  Partially resolved 2026-06-13: tooling sidesteps this by detecting hooks by
  value shape rather than key list; verify firing per-key before documenting any
  of the others as supported.
- Complete binding shapes for `onDelete`/`post*` hooks have not been enumerated.
  `postCreate`/`postUpdate` event selection and access to `openidm` are verified
  2026-09-07; `postDelete` runtime remains unprobed.
- Should the **generated interfaces** declare an optional scalar as
  `name?: T | null` rather than `name?: T`? A plain read returns `null`, not
  absent, for an unset scalar (verified 2026-08-18), so `name?: T` is optimistic
  and a handler can dereference a `null` after a perfectly good `!== undefined`
  guard. The projection is now correct (`SelectedMembers`), but the plain-read
  path is not. Deliberately not changed yet: the same interfaces type an
  onCreate hook's draft object, `managed_types.rs` writes 85 files per tenant,
  and every existing handler that reads an optional scalar would start failing
  `tsc` — real bugs, but a wide blast radius that wants its own change rather
  than a rider on a point release.
