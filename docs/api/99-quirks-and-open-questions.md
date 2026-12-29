# 99 — Cross-cutting quirks & open questions

This file collects findings that span multiple capability files, contradictions
the research process surfaced, and TODOs. Append-only with dated entries when
new things are learned.

---

## 2026-12-18 — sync queue count-only queries have a limited filter set

The July 29 probe returned a full result page with `_countOnly=true` and
protocol 2.2. The December request with `protocol=2.2,resource=1.0` and no
`_pageSize` returned an empty result array and a count. The likely difference
is that July's count-only query included `_pageSize`. The July verification
note does not record that request URL.

The December comparison with paged results found that count-only queries
honored `mapping`, `state` and `resourceId`. Filters on `syncAction` and
`nodeId` silently returned the collection total
(measured 2026-12-18 on sandbox (orchestrator; see review evidence)). The
earlier equality-filter observations apply to the paged query. See the
[filter comparison](16-sync-mappings.md#querying-the-queue-counts-sort-projection-verified-2026-07-29).

---

## 2026-12-18 — single-record reconciliation takes `id=`

`POST /openidm/recon?_action=reconById&mapping=<mapping>&ids=<sourceId>`
returned 400 with a missing parameter error for `id`. The same request with
`id=<sourceId>` succeeded (measured 2026-12-18 on sandbox (orchestrator; see review evidence)).
The earlier command and API documentation used the plural query key.

---

## 2026-11-30 — does AIC preserve managed schema numbers beyond `f64` precision?

**Open.** Whether AIC preserves JSON numbers beyond `f64` precision in
`config/managed` is unmeasured. The `aic` client decodes floating-point numbers
into `f64` and reserializes the whole document on a write. An untouched decimal
such as `1.0000000000000001` can therefore be sent back as `1.0`. An offline
socket fixture demonstrates this client behavior.

---

## 2026-11-08 — an invalid `default` freezes all of `config/managed`

`10-managed-objects.md` said a type-mismatched `default` bricks only its own
object ("the blast radius is that one object"). **Wrong.** Measured on the
sandbox by the zzemu_def probe (orchestrator probe note `probe-def/note.md`,
REST and IDM-script lanes; run by someone else, read by the rhino-local writer,
not re-run): the config `PUT` is 200 and reads back, but IDM keeps serving its
**last good compile**. Every type added afterwards stays 404, a type removed
meanwhile keeps serving, and the whole pending document applies at once when
the bad declaration is removed. The original measurement only checked that
already-live types still answered, which is exactly what stays true while the
config is frozen.

The same probe settled what counts as invalid: the top-level `type`, and for an
array each item against `items.type` (`["a", 2]` against `items: string` is
fatal, `["a", "b"]` is fine). An object default's nested `properties` are not
checked, and `default: null` on a string (plain or nullable) is valid, stored as
`null`, with no `NOT_NULL`. `NOT_NULL` keys on a non-null default, not on the
type. A follow-up the same day (zzemu_nd, `probe-nd/note.md`, run by someone
else, read by the rhino-local writer) found `default: null` valid on every type
tried, an array's null default stored as `[]`, and that **no JSON number is an
`integer`**: `{i: 3}` is 403 `VALID_TYPE invalidType: "number"`, so a numeric
`integer` default — `3` included — is invalid and freezes the config. Details, the unavailable-type surface, and what rhino-local does about
it: doc 10, "An invalid `default` freezes all of `config/managed`".

The `aic managed` default coercion already refused both measured invalid
shapes; its error text ("the object then 404s forever") still describes the old
one-object model.

---

## 2026-11-02 — journey runtime surprises

Measured with `scripts/experiment-journey-*.sh`; details and controls in
`25-journey-runtime.md`.

- **Deleting a tree deletes its nodes**, page children included. A node
  referenced by no tree survives the same `DELETE`; scripts are never deleted
  with a tree. `09-journeys.md` recorded only that the tree `GET` 404s
  afterwards. Anything that deletes a tree and then its nodes must accept 404
  for the nodes.
- **A node type's outcomes are listable**: `POST …/nodes/{nodeType}?_action=listOutcomes`
  with the node config as the body. The per-node path (`…/{id}?_action=listOutcomes`)
  is `501`. `09-journeys.md`'s catalog section did not list this action.
- **A replayed `authId` is accepted**, and callbacks posted with no `authId`
  start a fresh journey whose first node is handed them as if resuming.
- **Two different empty-body 500s** stand in for configuration faults: an
  outcome declared on a node (or page) but not connected in the tree, and
  reaching Success with no `username` in shared state. An outcome the node
  does not declare is instead the ordinary `401 Login failure`.
- **A Page node runs its scripted children when the page is first shown**,
  callback-free ones included, and runs them again on submit. `25-journey-runtime.md`
  first said a callback-free child "runs once" on submission; that came from a
  `nodeState` counter. Re-measured 2026-11-02 with an external side effect
  (`scripts/experiment-journey-page-discovery.sh`, an `openidm.create` per
  execution): two executions, the discovery run's state kept, its `goTo`
  ignored, and a throw in it fails the first POST with `401`.

---

## 2026-11-01 — the schema route works, but not for the service account

The 2026-10-26 entry below says the `/openidm/schema` API "refused all five
write forms tried". That was the service account with `resource=1.0` and an
unquoted `If-Match`. A console HAR shows the console mapping a relationship
through `PUT /openidm/schema/managed/<obj>/properties/<key>` with
`resource=2.0` and `If-Match: "*"`, and the server allocates the
`fr-idm-reference-<n>` column itself. The service account is `403` on that
exact request, so `aic` writes the same two `repo.ds` entries directly.

Converting a pair this way — console or `repo.ds` — **hides** its existing
links rather than deleting them: removing the mapping again brought them back.
That is the mechanism behind the operator-reported "re-saving a relationship
breaks it", and why a conversion must capture links before the switch.
Measured, with the table, in `10-managed-objects.md` ("Converting a pair
between storage modes").

---

## 2026-10-26 — relationships carry `repo.ds` mappings after all

`10-managed-objects.md` said generic custom objects need no `repo.ds`
mappings. True for scalar indexing; false for relationships, which may be
**mapped** (a `reference`/`reverseReference` pair under `genericMapping`) or
**generic** (no mapping). `config/managed` writes did not touch `repo.ds` in
the two operations tried, so renaming a mapped relationship through it left the
pair mixed: old links disappear from the renamed side, new links are
invisible from the reverse, and reverse-side writes 400. Measured, with the
full table, in `10-managed-objects.md` ("Relationship storage"). The
`/openidm/schema` API, which an operator report named as the console's write
path, refused all five write forms tried.

The probe also re-learned the positive-control lesson from the other side: a
record delete appeared to cascade to a related record. A sync mapping on the
probe types with `SOURCE_MISSING: DELETE` is the likely cause: a second pair
without one did not cascade, though that pair differed in other ways too.

## 2026-09-30 — library deletion after source replacement

The orchestrator ran `libraries.e2e` on a sandbox tenant against
`ec34a49`: all 17 lane assertions passed, but lease close and manual
`DELETE` left both owned `outer` and `inner` libraries with HTTP 500
`"The script <name> is used once"` after the subject graph was gone.
The orchestrator then `PUT` `outer` with source
`exports.value = "x";` (200), and `DELETE outer` and `DELETE inner`
both returned 200. The fixture retains a comment containing
`require("outer")` inside `outer`; AM counting that text as a
self-reference is inferred, not isolated. A control removing only
the comment was not run in that probe. Later on 2026-09-30, the
orchestrator ran the lease after `d7de205`: the five e2e files passed
17/17, close succeeded with empty-source PUT, and the sandbox returned
to 13 LIBRARY scripts. This confirms the tested cleanup but does not
isolate the comment as the original cause. Neither live run was
performed by the implementing agent.

---

## 2026-09-30 — queued callbacks supersede `goTo`

The orchestrator measured a next-gen scripted-decision pass through the AIC
lane: it queued a TextOutputCallback, wrote shared state, and called
`action.goTo("true")`. The tenant returned the callback and no outcome. This
contradicts the earlier claim in `12-script-bindings-matrix.md` and
`09-journeys.md` that callbacks are sent only without `goTo`. The measurement
was supplied to this change; it was not re-run by the implementing agent.

**Re-run 2026-11-02** (`scripts/experiment-journey-flow.sh`, part 3, with a
control identical minus the callback): **confirmed**. The callback was
returned and the outcome discarded; on resume the script ran again from the
top with `callbacks` non-empty and its `goTo` was then acted on. See
`25-journey-runtime.md`, "Callbacks versus `goTo`".

---

## Resolved (verified live 2026-05-17)

### Q1. Script body encoding

- **Status:** Resolved.
- **Answer:** Script bodies ARE base64-encoded over the wire, both directions
  (GET returns base64, PUT must send base64).
- **Evidence:** `GET /am/json/realms/root/realms/alpha/scripts/{id}` returned
  `"script": "LyoKICogQ29weXJpZ2h0..."` which base64-decodes to a JS comment
  header. Matches Ping docs and fr-config-manager's push code.
- **Why it mattered:** The frodo-lib research summary I received claimed scripts
  are NOT base64. That summary was wrong — verify before trusting library
  research summaries.
- **Documented in:** `04-scripts.md`.

### Q2. ESV endpoint shape

- **Status:** Resolved.
- **Answer:** `/environment/variables` and `/environment/secrets` (frodo-lib
  shape). `/environment/esv` (the path Ping docs sometimes use) returns 404 on
  the sandbox.
- **Documented in:** `03-esvs.md`.

### Q3. Token endpoint path

- **Status:** Resolved.
- **Answer:** `POST /am/oauth2/access_token` at the root (no `/realms/...`
  segment). `client_id=service-account` (a fixed string, not the SA UUID).
- **Documented in:** `00-auth.md`.

### Q4. `Accept-API-Version` per family

- **Status:** Resolved for the families we use.
- **Documented in:** `02-headers-and-versioning.md` (full table).

### Secret-stores availability

- **Status:** Resolved (negative).
- **Answer:** AIC explicitly refuses the secret-stores API. 403 with message
  "This operation is not available in PingOne Advanced Identity Cloud." ESVs are
  the only AIC secret-management surface.
- **Implication for UX:** Don't add a "Secret Stores" tab.
- **Documented in:** `07-secret-stores.md`.

### Scripts have no `_rev`

- **Status:** Resolved.
- **Answer:** Confirmed — neither list nor per-script GET returns `_rev`. The
  Scripts API uses no optimistic-locking header. Sync engine must use content
  equality. (See `04-scripts.md` for the algorithm.)

### ESV variables have no `_rev`

- **Status:** Resolved.
- **Answer:** Same as scripts — no `_rev`. `lastChangeDate` is the only
  staleness signal, and `lastChangeDate` precision can collide if two writes
  land in the same microsecond. Use content equality for variables too.

### Scripts: full context enumeration

- **Status:** Resolved.
- **Captured in:** `04-scripts.md` (41 contexts as of 2026-05-17, including
  `_NEXT_GEN` variants the libraries' research summaries missed).

### Managed config relationship reciprocity (resolved 2026-06-14)

- **Status:** Resolved.
- **Answer:** `PUT /openidm/config/managed` performs no cross-object
  relationship-reciprocity validation on write. A relationship property with
  `validate: true` and a dangling `reversePropertyName` returned 200 and was
  stored.
- **Implication:** Treat `validate` / `reverseRelationship` as runtime
  relationship-integrity flags, not config-schema write gates. Tooling must
  validate reciprocity itself if it wants to prevent one-way or dangling
  relationships.
- **Documented in:** `10-managed-objects.md`.

### Managed-object paging counts (resolved 2026-06-21)

- **Status:** Resolved.
- **Answer:** `totalPagedResults` is an optional hint for managed-object lists,
  not a safe completeness bound. Empty objects can return `-1` / policy `NONE`
  even when `_totalPagedResultsPolicy=EXACT` is requested; populated objects can
  return policy `ESTIMATE`.
- **Implication:** Full sync must walk cursor cookies until the cookie is empty
  or absent. Do not use `_pagedResultsOffset` for bulk record reads: it re-runs
  the query per page, can skip or duplicate records under concurrent backend
  changes, and deep offsets are costly. `totalPagedResults` is only an optional
  progress hint.
- **Documented in:** `10-managed-objects.md`.

### Managed query-filter negation spelling (resolved 2026-07-03)

- **Status:** Resolved.
- **Answer:** Managed-object `_queryFilter` accepts symbolic negation with `!`,
  for example `!(/description eq "lkj")`. The word form
  `not (/description eq "lkj")` is rejected with HTTP 400.
- **Implication:** Static query-filter validation should accept `!` but must not
  treat `not` as an alias.
- **Documented in:** `10-managed-objects.md`.

### Journey `_rev` and write semantics (resolved 2026-06-14)

- **Status:** Resolved.
- **Answer:** Journey trees and nodes accept plain `PUT` for both create and
  update; no `If-Match` or `If-None-Match` header is required. Their `_rev`
  values are content-derived: re-PUTting byte-identical content returned the
  same `_rev`.
- **Implication:** Use a local content snapshot for push conflict detection,
  stripping `_rev` before comparison. Do not treat `_rev` as a monotonic
  optimistic-lock counter for journeys.
- **Documented in:** `09-journeys.md`.

### OAuth2 client write semantics (resolved 2026-06-14)

- **Status:** Resolved.
- **Answer:** OAuth2 clients accept plain `PUT` for create and update; no
  `If-Match` header is required or available through the agent transport. A
  `PUT` body containing server-managed top-level fields `_id`, `_rev`, `_type`,
  or `_provider` is rejected with `400 "Invalid attribute specified."`.
- **Implication:** Strip those fields before every PUT, strip `*-encrypted` keys
  recursively, and use local content snapshots for conflict detection. Treat
  `_rev` as opaque metadata and ignore it in content comparisons.
- **Documented in:** `05-oauth2-oidc.md`.

### Journey join key (resolved 2026-07-01)

- **Status:** Resolved.
- **Answer:** Group journey progress on the full `payload.trackingIds[0]` value,
  verbatim, with no stripping or transformation.
- **Documented in:** `08-logs.md`.

### Log key minting requires admin-user bearer (resolved 2026-06-24)

- **Status:** Resolved.
- **Answer:** `GET /keys` and `POST /keys?_action=create` require an admin-user
  bearer; the service-account bearer 403s regardless of scopes.
- **Documented in:** `08-logs.md`.

---

## Open

### Q18. Is `null` on an undefaulted property accepted? (2026-11-06; create answered 2026-11-08)

- **Question:** every measured `null` refusal on a managed write (`403
NOT_NULL` on create; see `10-managed-objects.md`, `default` and `required`
  table) used a property with a non-null `default`. Does a create or update
  sending `null` for a property with **no** `default` succeed?
- **Answered for a create of a new record (2026-11-08, orchestrator probe note
  `probe-pol/note.md`, REST and IDM-script lanes; doc 10, "Explicit `null`,
  nested types and optional removes"):** accepted and stored as `null` when
  `schema.required` exists and does not name the property; 403 `VALID_TYPE`
  (`invalidType "null"`) when the schema has no `required` key; 403
  `VALID_TYPE` when `required` names it. The last **diverges from the
  prediction** this entry recorded (`REQUIRED` + `VALID_TYPE`): a null counts
  as present, so only `VALID_TYPE` is listed. The same probe found that
  only the top-level `type` is checked — nested `properties`/`items` schemas are
  stored and not enforced — and that a `PATCH remove` of an undefaulted,
  non-required property is 200 with the key gone.
- **Still open:**
  - ~~a whole-record `PUT` sending `null`~~ — answered 2026-12-24: policy judges
    a PUT as it does a create (doc 10, "What each schema key does");
  - ~~a `PATCH remove` of a defaulted property that `required` does not name~~ —
    answered 2026-12-24: 403 `REQUIRED`, a `null` default included;
  - ~~what triggers `NOT_NULL`~~ — answered 2026-11-08 by the zzemu_def probe
    (`probe-def/note.md`): a non-null default. An object defaulting to `{x: 1}`
    gets `NOT_NULL`, a string with `default: null` does not. A default-less
    boolean sent `null` is still untested;
  - ~~a top-level array whose own items mismatch `items.type`~~ — answered
    2026-12-24: stored, not enforced;
  - ~~a top-level mismatch against a declared `number`, `integer` or
    `boolean`~~ — answered 2026-11-08 by the zzemu_nd probe
    (`probe-nd/note.md`): 403 `VALID_TYPE` on each (`"x"` against all three),
    and on `integer` every number too (`invalidType: "number"`). Both
    rhino-local lanes now emulate the 403;
  - all of the above from a next-gen journey script's `openidm` binding.
- **To settle the rest:** send `null` for a default-less boolean, and repeat the
  creates from a journey script.

### Q5. Log API keys not present in `.envrc`

- **Status:** Resolved.
- **Answer:** The sandbox has no `LOG_API_KEY_ID` / `LOG_API_KEY_SECRET`, and
  `POST /keys?_action=create` is not service-account-accessible. Log-key minting
  requires an admin-user bearer; the SA bearer gets 403 regardless of scopes.
- **Documented in:** `08-logs.md`.

### Q15. Can a log API key delete itself? (2026-08-13)

- **Question:** `DELETE /keys/{id}` needs an admin-user bearer (`08-logs.md`,
  verified 2026-06-24). If the api-key **pair** were accepted on its own
  `/keys/{id}`, tenant offboarding could revoke a log key without an admin
  session. Worth knowing before anyone builds around the admin requirement.
- **Status: not established.** The probe ran, and the control failed, so the
  result is void: `DELETE /keys/00000000-0000-0000-0000-000000000000` with the
  stored sandbox pair returned **400 Bad Request**, but the positive control
  `GET /monitoring/logs/sources` with that same pair returned **401**. The
  credential was not authenticating at all, so the 400 says nothing about
  whether the pair is permitted on `/keys`. Recorded here rather than in
  `08-logs.md` precisely because it is not a finding.
- **To settle it:** store a known-good pair (`aic logs key set`), confirm
  `aic logs sources` → 200 as the control, mint a throwaway key, then try to
  delete **that** key with the pair. A 401/403 answers the question; a 404 on a
  nonexistent id after a green control answers it too.
- **Incidental:** the sandbox's stored `api_key_id` and the `API_KEY_SECRET` in
  `.envrc` no longer agree (or the key was rotated in the console) — that 401 is
  a live config problem, not a quirk.

### Q14. `config/managed` reads appeared to go backwards (2026-08-05)

- **Observed:** During CLI verification of `--default`, two throwaway objects
  lost properties that had already been confirmed written. `test_defaults3` was
  created and given `flag` then `tags`; a `GET` showed both. Roughly a minute
  later, with no write in between, `aic managed field edit test_defaults3.flag`
  failed `field 'flag' no longer exists`, and the next `field add` —
  read-modify-writing off that state — persisted an object holding only the new
  property. Same shape on `test_defaults4`. The `.aic/undo.log` write count
  matches the commands issued exactly, so `aic` made no phantom writes.
- **Not reproducible on demand.** The identical command sequence run
  back-to-back in one shell (`test_defaults5`: create → add → add → edit → edit
  → add) preserved every property, checked against the raw API after each step.
  A single write then polled every 5s for 70s stayed put. Twenty consecutive raw
  reads agreed with each other every time — no per-request flapping.
- **Reproduced the same day** by `scripts/experiment-managed-lost-updates.sh`,
  which removes the guesswork: create an object, add N fields one at a time,
  read the raw config after each.

  ```
  after add f1   ["f1"]
  after add f2   ["f2"]          <- f1 silently lost
  ...
  after add f8   ["f2".."f8"]
  settled (+10s) ["f2".."f7"]    <- f8 vanished with no write at all
  ```

  Every call returned 2xx. Two distinct failures are visible: a read backing
  write N returning the pre-write-(N-1) state (so the RMW discards it), and a
  property confirmed present immediately after its write being absent from a
  later read.

- **Not the daemon, and not a second writer.** The observing reads go straight
  to the tenant with `curl`, bypassing the `aic agent` that proxies the CLI's
  own calls, and they still show the loss. No other session was writing.
- **Independently observed in the AIC admin console** (Dave, 2026-08-05). That
  settles the layer: the console is a separate client doing its own
  read-modify-write against the same endpoint, so nothing about our transport,
  our daemon, or our request shape is implicated — it is the tenant's config
  store. It also means a user can lose a schema change made in the console, with
  no indication, which is worth knowing before blaming this tool.
- **Seen again 2026-10-31**, both failure shapes within one minute on the
  sandbox, from consecutive `aic managed relationship set` calls about a second
  apart. A reverse added to `zzevalqa.non` was confirmed by the write's own
  re-read and absent a minute later, while the reverse written by the call
  before it survived — consistent with the earlier write being applied after
  the later one. And a `set` read a document lacking `zzevalqa.und`, which the
  previous call had added and confirmed about a second earlier, so its write
  deleted it; `.aic/undo.log` holds both documents. The new relationship ends
  had each answered the activation probe (`10-managed-objects.md`, "Adding a
  reverse") before the next call, so a live end does not mean the document has
  settled.
- **The instantiation window is one cause, not the whole story.** Run without a
  wait after `object create` and the _first_ `field add` is the casualty every
  time — the new managed type is instantiated asynchronously and a write landing
  during that window does not survive. Waiting for the type to answer queries
  (9s) saved that first field, but f7 of 8 was still lost later in the same run.
- **This corrects `10-managed-objects.md`.** Its "config read-back is
  effectively immediate … strong consistency for the stored config" came from
  one ~164ms observation on 2026-06-14. `config/managed` is **not
  read-your-writes consistent**, and a 200 on the `PUT` does not mean the change
  is durable.
- **Consequence for tooling:** every `aic managed` write, and the admin
  console's equivalent, can silently discard a change it just made. A write path
  that cares has to re-read and confirm its own change landed, with a bounded
  retry, instead of trusting the status code. `aic` does not do this yet — see
  the note in `10-managed-objects.md`.
- **Confirm-after-write helps but does not close it (2026-08-05).**
  `api::replace_managed_confirmed` now PUTs, reads back, and retries up to six
  times (500ms–8s) until the change is visible, erroring instead of reporting
  success if it never becomes visible. That reliably fixes the deterministic
  case: the first `field add` after `object create`, previously lost 100% of the
  time, now survives every run. It does **not** make longer sequences safe — a
  14-field run still loses one or two writes that `aic` reported as successful.

  That residue is platform-side, and the reasoning matters: `aic` only returns
  success after reading the change back, and a stale read can return old data
  but cannot invent a property that was never written. So a field that was
  confirmed and is later absent _was_ stored. Either the document was rolled
  back afterwards, or the confirming read and the observing read hit replicas
  that disagree. Corroborating the rollback reading: **managed objects deleted
  hours earlier reappeared** in the config document (`test_defaults4`,
  `test_defaults5`), with `/environment/startup` reporting `ready` throughout,
  so this is not a restart.

- **Recommendation:** raise it with Ping. No client-side retry closes a
  rollback, and the same symptom is visible in their own console. Until then,
  treat a batch of managed schema writes as needing verification afterwards —
  the shape of that check is `scripts/experiment-managed-lost-updates.sh` — and
  prefer fewer, larger writes to many small ones.

- **Still open:** which of rollback or replica divergence it is. The behaviour
  is intermittent — short runs (8–10 fields) often pass cleanly — and sampling
  the agent-proxied and direct read paths side by side during a clean run showed
  no disagreement at all, so the simple divergence story does not obviously fit
  either.

- **Seen again 2026-10-26, on a single whole-document restore.** Two `PUT`s
  about a minute apart — a probe rename, then a restore of the backed-up
  document. The restore returned 200 and an immediate direct read equalled the
  backup; by the next check, about two minutes later, every read (twelve rounds of four direct reads over
  two minutes) showed the **renamed** document again, with no write in between.
  A second identical restore `PUT` then held. So a confirmed restore is not
  proof either: after restoring a backup, re-read it some minutes later, as
  `docs/api/10-managed-objects.md` ("Checking a pair") now records.

### Q6. PUT on resources without `_rev`

- For ESV variables and scripts (both lack `_rev`), what is the server's
  conflict behaviour? Last-write-wins, presumably. Verify by deliberately racing
  two PUTs on a throwaway script.

### Q7. `X-Requested-With: XMLHttpRequest` (partly resolved 2026-09-21)

- It is required for **anonymous POST to an IDM custom endpoint**. With a
  matching `roles: "*"` `config/access` rule, anonymous GET returned 200 but
  bare create POST and named-action POST returned 403 before the script ran.
  Adding `X-Requested-With: XMLHttpRequest` changed create to 201 and the named
  action to 200. Authenticated controls succeeded without it. Four throwaway
  endpoints and all temporary rules were removed, their absence confirmed, and
  `config/access` returned to its original digest. Documented in
  `11-idm-endpoints.md` and `02-headers-and-versioning.md`.
- Still open: frodo-lib sends the header on all AM requests. Whether an
  authenticated AM PUT/POST/DELETE independently requires it, rather than it
  merely being defensive there, has not been isolated.

### Q8. PUT response shape

- For `PUT /am/json/.../scripts/{id}` — does the server echo the full object, or
  return a thin `{_id, _rev}`? Test on a throwaway script before implementing
  the Rust client (affects whether we need an extra GET after PUT to refresh the
  in-memory model).

### Q9. ESV ID prefix rules

- Does AIC enforce the `esv-` prefix on user-created variables/secrets? Test by
  `PUT /environment/variables/foobar` (no prefix) on a throwaway.

### Q10. Custom-domain URL form

- With a custom domain, do `/am/json/...` paths still need the
  `/realms/root/realms/{realm}` segment, or does the hostname imply the realm?
  Not testable in sandbox (no custom domain configured).
- **Where custom domains are read (2026-10-31).**
  `GET /environment/custom-domains/{realm}` exists: on the sandbox and two
  client tenants it answers `403 "The access token does not have sufficient
scope"` to a token carrying `fr:am:*`, `fr:idm:*`, `fr:idc:esv:*`,
  `fr:idc:cookie-domain:*` (and, on one, `fr:idc:promotion:*`), and the bare
  `/environment/custom-domains` is `405` naming `POST`. The scope it wants is
  presumably `fr:idc:custom-domain:*`, which no context here holds, so the
  **success shape is unmeasured**; `aic whoami` reads it as `{"domains": [..]}`,
  the shape `GET /environment/cookie-domains` returned (`{"domains": []}`), and
  calls anything else unreadable. AM realm `aliases`
  (`/am/json/global-config/realms?_queryFilter=true`) were `[]` for root,
  alpha and bravo on all three tenants, so they are not where AIC records a
  custom domain — or none of the three has one.

### Q13. IDM script engine — does `openidm.query` take a `fields` argument? (2026-07-03)

- Ping docs claim `openidm.query(resourceName, params, fields)` in IDM-side
  scripts (endpoint/schedule/hooks), but we have never exercised that arity. The
  workspace typings deliberately omit it (`idm/types/common.d.ts` `query` has no
  `fields`; the generated managed overloads match). Verify by pushing a custom
  endpoint script that calls
  `openidm.query("managed/alpha_user", {_queryFilter: "true"}, ["userName"])`
  and checking whether results are trimmed to the requested field. If verified,
  add `fields` to the IDM `query` fallback (conditional `managed/…` pattern, see
  nextgen-common.d.ts) and to `render_openidm_overloads` (Engine::Idm), and bump
  `TEMPLATES_VERSION`.

### Q16. A bare `PUT /endpoint/x/{id}` is a create, not an update (resolved 2026-08-13)

`11-idm-endpoints.md`'s runtime-binding table said, since 2026-06-04, that
`PUT /endpoint/x/id` gives `request.method === "update"` with a `revision`
field. Live probing on 2026-08-13 with a routing endpoint
(`endpoint/aicdemo-a1-claude-widgets`, since deleted) showed the header-less
case is a CREST **create**:

| Call                                     | `request.method` | `resourcePath` | HTTP |
| ---------------------------------------- | ---------------- | -------------- | ---- |
| `PUT .../w-abcd` (no conditional header) | `create`         | `""`           | 201  |
| `PUT .../w-abcd` `If-None-Match: *`      | `create`         | `""`           | 201  |
| `PUT .../w-abcd` `If-Match: *`           | `update`         | `w-abcd`       | 200  |
| `PUT .../w-abcd` `If-Match: 0`           | `update`         | `w-abcd`       | 200  |

That is standard CREST create-with-client-supplied-id: the id moves out of
`resourcePath` and into `newResourceId`. The practical consequence for any
endpoint that routes on `resourcePath` is that a header-less `PUT .../{id}`
lands on the endpoint's **root** create handler, not on its `/{id}` update
handler — which is silent unless the two return different shapes. The table in
`11-idm-endpoints.md` is corrected.

The control that this is real rather than a routing artefact: the same endpoint
under `If-Match: *` returned the update handler's output for the same URL and
body, and the create output carried `newResourceId` as the record `_id`.

### Q17. An AM script that has RUN cannot be deleted — `500 "used once"` (open, 2026-08-27)

`DELETE /am/json{realm-path}/scripts/{id}` on a script that has executed returns:

```json
{
  "code": 500,
  "reason": "Internal Server Error",
  "message": "The script <name> is used once"
}
```

Observed on script `2e87a29c-…7201` in the sandbox's `alpha` realm. What was
ruled out, in this order:

- the client that referenced it: deleted, `GET` 404;
- a lingering reference: the realm's `oauth-oidc` service, its
  `advancedOAuth2Config`, and every `OAuth2Client` in `alpha`, `bravo` and root
  were fetched and searched for the script id — zero hits;
- a stale reference the delete left behind: the client was RECREATED with
  `accessTokenModificationScript: "[Empty]"`, `…PluginType: "PROVIDER"` and
  `providerOverridesEnabled: false`, then deleted again. Same refusal;
- a cache TTL, and the theory that AM counts an issued GRANT rather than a live
  configuration reference: retried every 30–50s for **75 minutes**, well past
  the CTS tokens' one-hour lifetime. Same refusal. That theory is dead;
- the other realms: `bravo` 404, root 403.

**2026-09-08 — the refusal is not the general rule.** A next-gen
`OAUTH2_VALIDATE_SCOPE` probe script was created, attached to a throwaway
client, **executed** by four token requests, and then deleted cleanly
(`aic script delete`, client deleted first). So "a script that has run cannot be
deleted" is too broad a reading of this entry: whatever `…7201` is stuck on is
specific to it, not a property of having executed. Q17 stays open on that
narrower question.

No explanation survives. `?_action=getUsage` and `?_action=usage` are 403, so
AM's own usage count cannot be inspected, and the script record carries no
usage field.

**Read this next part before writing another probe.** The script was NOT created
by the run that got stuck. Its `creationDate` is `1782897343930` —
2026-07-01 — while `lastModifiedDate` is the probe's. The probe had picked an id
in the `2e87a29c-0e30-4d85-bf0e-a1c0a11e7xxx` family the rhino harness uses
(`…7001`/`…7002` next-gen, `…7101`/`…7102` legacy, `…74xx` library), assumed
`…7201` was free, and `PUT` it. **The `PUT` returned `200`, not `201`** — an
update of something already there — and nobody read the status code. The prior
content is gone: there is no snapshot in `.aic-sync/`, nothing in the repo
mentions `…7201`, and `am-config` logs for 2026-07-01 are past the log API's
retention window, so it cannot be recovered or even identified.

Two things follow, and the second is the more useful:

1. `…7201` is undocumented, sits in the harness's throwaway-id family, and was
   already undeletable-shaped — a script created 2026-07-01 that survived the
   2026-07-29 access-token-modification probe whose write-up says its resources
   were "all deleted afterwards". The most likely story is that it was an
   earlier probe that hit this same refusal and was abandoned. That is a
   reconstruction, not a measurement.
2. **On a create-or-update `PUT`, the status code is the only thing that tells
   you which one happened.** `201` is create, `200` is replace. Check it, and
   `GET` an id first when you did not mint it in the same script. Both the AM
   scripts API and `/openidm/config/*` behave this way
   ([11-idm-endpoints.md](11-idm-endpoints.md)), so this applies to every probe
   in `scripts/rhino-script-tester/` and every one written by hand.

Consequence for this repo: a probe that attaches a script to a client leaves the
SCRIPT behind even when everything else cleans up. Budget for that when writing
one — give it an obvious throwaway name, pick an id no one else could have used,
and expect to remove it from the console. `aic script` does not currently
surface a delete for AM scripts, so there is nothing to fix on our side yet; if
it ever grows one, this is the error it has to explain rather than pass through.

---

---

---

## Contradictions discovered during research (for future-Claude awareness)

| Claim                                                                             | Source                               | Reality (verified)                                                                                                                                                                        |
| --------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Script bodies are plain text                                                      | frodo-lib research summary           | False — base64 in both directions.                                                                                                                                                        |
| Scripts have `_rev`                                                               | frodo-lib research summary           | False — no `_rev` anywhere.                                                                                                                                                               |
| ESV path is `/environment/esv`                                                    | Ping docs research summary           | 404 — use `/environment/variables` and `/environment/secrets`.                                                                                                                            |
| Secret stores API works in AIC                                                    | both library summaries               | 403 "not available in PingOne Advanced Identity Cloud".                                                                                                                                   |
| Secret `PUT` is an upsert                                                         | 03-esvs.md (transcribed)             | False — create-only; re-PUT → 400 "already exists". Change value via new version.                                                                                                         |
| Version status `changestatus` accepts DESTROYED                                   | 03-esvs.md (transcribed)             | False — only ENABLED/DISABLED. DESTROYED is via `DELETE …/versions/{v}` (one-way).                                                                                                        |
| Secret version objects have `_id`                                                 | 03-esvs.md (transcribed)             | False — versions are a bare array of `{version, createDate, loaded, status}`.                                                                                                             |
| `useInPlaceholders` defaults to true                                              | 03-esvs.md (transcribed)             | False — required on create, no default, and immutable afterwards.                                                                                                                         |
| Journey `_rev` means use `If-Match`                                               | 09-journeys.md (earlier note)        | Superseded — `_rev` is content-derived, and plain `PUT` works for create/update. Use content snapshots, not `If-Match`.                                                                   |
| OAuth2 client `_rev` means use `If-Match`                                         | 05-oauth2-oidc.md (earlier note)     | False — plain `PUT` works for create/update, and `_rev` must be stripped from the body. Use content snapshots, not `If-Match`.                                                            |
| Managed-object `totalPagedResults` is exact with `_totalPagedResultsPolicy=EXACT` | 10-managed-objects.md (earlier note) | False — empty objects can report `NONE`/`-1`, and populated objects can report `ESTIMATE`. Use cursor cookies for bulk record reads; do not use offset paging as a completeness strategy. |
| Script `evaluatorVersion` defaults to `"2.0"` on create                           | 04-scripts.md (earlier note)         | False — omitting it yields `"1.0"` (legacy engine) on both create routes. Always send it explicitly.                                                                                      |
| Relationship `resourceCollection[].query` is cosmetic                             | 10-managed-objects.md (earlier note) | False — the API stores an entry without it, but the console then cannot open the owning object at all. Always emit `query`, on both ends of a pair.                                       |
| Tree `uiConfig` "holds palette/zoom state when set"                               | 09-journeys.md (earlier note)        | Not observed — across all 36 `alpha` trees `uiConfig` holds only `categories` (19) and `annotations` (6), the latter a JSON-encoded **string**. No palette or zoom key occurred.          |

**Lesson:** Both libraries' research summaries had errors. Always verify
endpoints + shapes against the live tenant before writing code.

The last three rows are our own notes, not transcribed claims — a live probe
that only exercises the API can still leave a wrong conclusion behind if the
console is the real consumer.

### Q11. PKCE browser flow — superseded (resolved 2026-05-20)

- **Status:** Superseded by Q12. Original investigation kept for posterity.
- **Original finding:** `idmAdminClient` rejects `http://localhost:*/callback`
  loopback redirect URIs, so we tried provisioning a dedicated `AicEdit` OAuth2
  client in the alpha realm. That worked for alpha-realm identities, but
  platform admins (the users who actually need to bootstrap pingone-aic-manager)
  live in the **root realm** in AIC, and AIC explicitly blocks root-realm OAuth2
  client management API
  (`403 "This operation is not available in PingOne Advanced Identity Cloud"`).
  DCR is exposed but rejects SA bearers. Device code is in
  `grant_types_supported` but no `device_authorization_endpoint` is advertised.
  → no path to a loopback PKCE flow for the actual users.
- **Replacement:** Three bootstrap patterns documented in Q12 below. The
  `AicEdit` client is no longer required and can be deleted from tenants where
  it was provisioned.

### Q12. Bootstrap auth flows (resolved 2026-05-20)

- **Status:** Resolved end-to-end; verified by
  `scripts/verify-pattern1-cookie.sh` and `scripts/verify-pattern2-userpass.sh`.

Three patterns produce an initial Bearer that can
`POST /openidm/managed/svcacct` to mint a long-lived service account. After
bootstrap, the SA's JWK takes over; the bootstrap credentials are discarded.

**Pattern 1 — Paste session cookie.** User logs into the AIC admin console in
their normal browser (full SSO/MFA/passkey/SAML stack). They copy the AM session
cookie value from DevTools → Application → Cookies. pingone-aic-manager drives
the OAuth flow server-side using the cookie.

**Pattern 2 — Username/password in-app.** pingone-aic-manager walks AM's
authentication journey via `POST /am/json/realms/root/authenticate`, handling
each callback round (NameCallback, PasswordCallback, ConfirmationCallback,
etc.). Works for username+password and TOTP. Does NOT work for
passkey/push/CAPTCHA — those require a real browser.

**Pattern 3 — Paste SA details.** User already has a service account JWK and
client_id. pingone-aic-manager stores them directly. (Same path as
`scripts/verify-endpoint.sh`.)

#### Pattern 1 wire details

1. `GET /am/json/serverinfo/*` → `cookieName` (a per-tenant hex string,
   e.g. `<per-tenant-hex>`). Do NOT hardcode; AIC randomises per tenant.
2. PKCE: `code_verifier` random URL-safe 32 bytes,
   `code_challenge = base64url(SHA256(verifier))`.
3. `GET /am/oauth2/realms/root/authorize` with:
   - `client_id=idmAdminClient`
   - `response_type=code`
   - `scope=openid fr:idm:*` _(other `fr:_` scopes rejected by this client — see
     scope rules below)\*
   - `redirect_uri=https://{TENANT_BASE}/platform/appAuthHelperRedirect.html`
     _(must be exactly this URL; same host as AM, NOT `id.forgerock.io`)_
   - `code_challenge`, `code_challenge_method=S256`, `state`
   - Header: `Cookie: <cookieName>=<sessionValue>; amlbcookie=01`
   - HTTP client MUST NOT follow redirects.
4. Response is `HTTP 302` with `Location: <redirect_uri>?code=...&state=...`.
   Parse the `code` from the Location header — never navigate there.
5. `POST /am/oauth2/realms/root/access_token` (form-encoded):
   - `grant_type=authorization_code`
   - `code`, `client_id=idmAdminClient`, `redirect_uri` (same as above),
     `code_verifier`
6. Response JSON has `access_token` (a JWT) with scope `openid fr:idm:*`,
   audience `idmAdminClient`, `expires_in=3600`.

#### Pattern 2 wire details

1. `POST /am/json{realm-path}/authenticate` with NO body and header
   `Accept-API-Version: resource=2.0, protocol=1.0`. Do NOT specify
   `authIndexValue=Login` — AIC's root and alpha realms have NO named "Login"
   tree (returns `"No Configuration found"`). The realm's default journey is
   used when no `authIndexValue` is provided.
2. Response is a JSON `{ "authId": "...", "callbacks": [...] }`. Walk callbacks:
   - **NameCallback**: prompt `"User Name"` → username. Prompt
     `"Enter verification code"` (or anything containing
     `otp/code/token/verification`) → **OTP**. AIC reuses NameCallback for OTP
     entry; do not assume it's always the username.
   - **PasswordCallback**: password (or OTP if prompt contains an OTP keyword).
   - **ConfirmationCallback**: hidden "Submit" button. Send the `defaultOption`
     value from the callback's `output` array (typically `0`). Do NOT prompt the
     user — this is the form's submit button, not a question.
   - **BooleanAttributeInputCallback** (e.g. "Trust this device"): default
     `false`.
   - **TextOutputCallback**, **HiddenValueCallback**: leave as-is.
   - **PollingWaitCallback**: passkey/push — abort with a clear message.
3. POST the modified callback array back to the same URL. AIC may return more
   rounds (HAR shows 3 rounds for u/p+TOTP). Loop until the response contains
   `tokenId`.
4. `tokenId` is the session cookie value. Continue with Pattern 1 step 3 (skip
   step 1 — we already minted a session, just need the cookie name).

#### Bearer scope asymmetry (important)

The bootstrap Bearer from `idmAdminClient` only carries `openid fr:idm:*`. The
real admin console requests 15+ `fr:idc:*` scopes but the SA-creation API only
needs `fr:idm:*`. **The SA we create can declare WIDER scopes than the token
that minted it** — request the full set in the SA's `scopes` array:

```json
["fr:idm:*", "fr:am:*", "fr:idc:esv:*", "fr:idc:cookie-domain:*"]
```

The SA's own tokens (via JWT-bearer grant) then carry those wider scopes.
Verified 2026-05-20: SA bearer minted from a Pattern-1-bootstrapped SA had
`scope: "fr:am:* fr:idc:esv:* fr:idm:*"`.

#### Service account create body

`POST /openidm/managed/svcacct?_action=create` with:

```json
{
  "name": "...",
  "description": "...",
  "scopes": ["fr:idm:*", "fr:am:*", "fr:idc:esv:*", "fr:idc:cookie-domain:*"],
  "accountStatus": "Active",
  "jwks": "<full JWKS JSON as a string>"
}
```

- `jwks` is a **string** containing JSON `{"keys":[{...public RSA JWK...}]}`.
  Not a JSON object — the API stores it as an LDAP `fr-attr-jwks` directory
  string. An empty `jwks` returns
  `"Invalid Attribute Syntax: ... zero-length value"`.
- Only the public key fields go in (`kty`, `kid`, `alg`, `use`, `n`, `e`) —
  never `d/p/q/dp/dq/qi` (those stay private).
- 2048-bit RSA is sufficient. The kid you set here must match the `kid` header
  on JWT-bearer assertions later.

#### Cookie discovery

- `GET /am/json/serverinfo/*` → `cookieName` field. Required, not constant.
- The `amlbcookie=01` load-balancer cookie should also be sent on AM requests
  for stickiness.

---

## Changelog

- **2026-08-14** — **A tree's `uiConfig` is not just `categories`: 6 of the 36
  `alpha` trees also carry `annotations`, and its value is a JSON-encoded
  _string_, not an object.** All six hold the same value,
  `{"forNodes":{},"structural":[]}`. The survey establishes that wire shape,
  not the field's semantics. `09-journeys.md` had never recorded that the key
  occurs, and its only note on the field ("holds palette/zoom state when set")
  named keys that appear on no tree in the realm; both are corrected there and
  the second is now a row in the contradictions table. The cost of the omission
  was concrete: the sibling `terraform-provider-pingone-aic` fails closed on
  unknown API keys by design and allowlisted `categories` alone, so all six
  annotated trees were rejected outright — generate aborted and the provider
  could not read them. **A sixth of the realm was unusable because of a
  documentation gap, not a code bug.** The general lesson for any fail-closed
  consumer of the tree body: the `uiConfig` key set is larger than the one key
  the doc showed, and a survey of _every_ object is what surfaces that — the
  list form and a couple of spot reads would not have.

  Four more results from the same survey (36 trees, 178 tree nodes, 126 scripts,
  all fetched individually on the sandbox, realm `alpha`), now in
  `09-journeys.md` and `04-scripts.md`:

  1. **`staticNodes` is optional** — 3 of 36 trees have no such key at all, so a
     decoder must treat it as absent rather than defaulting it to `{}`. Its 96
     entries carry only `x` and `y`.
  2. **Tree node metadata had the same six-key set throughout this census** —
     `connections`, `displayName`, `nodeType`, `version`, `x`, `y`, all present
     on 178/178, with `version == "1.0"` on every one. This is not an API
     allowlist; clients must tolerate and preserve unknown keys.
  3. **`maximumIdleTime`, `maximumSessionTime` and `treeTimeout` are real and
     writable even though they appear on none of the 36 trees** — a `PUT`
     creating a tree with `7`/`11`/`13` returned **201** and echoed all three,
     as did a subsequent `GET` (probe tree deleted, follow-up `GET` 404).
     Absence from a response means "unset", not "unsupported"; a response echoes
     only what was set.
  4. **Script `evaluatorVersion` was present on every script in this census** —
     126/126 scripts in the realm carried it (88 `"1.0"`, 38 `"2.0"`). This is
     not an API guarantee, so clients must retain missing-field handling.

  Also worth knowing for anything that builds paths or filenames from a tree
  name: **two trees in the realm have spaces in their `_id`** (e.g.
  `OAuth2 Client Authorization Test`).

  **Two census traps, both of which corrupted the first draft of these
  figures.** They are method rather than API, but the numbers in this doc set
  are only worth anything if the census behind them is sound, so: (a) **a probe
  object created before the census is counted by it** — the throwaway
  `evaluatorVersion: "2.0"` script was written first and then swept up in its
  own script count, which read 127/39 instead of 126/38. Take the census before
  writing probes, or re-take it after deleting them (which is what was done
  here). (b) **A fetch loop can drop an object silently** — a filename-handling
  bug in the per-tree fetch quietly skipped one tree, so the first pass surveyed
  35 of 36 and nothing in the output said so. Reconcile the number of objects a
  census actually examined against the count from the list endpoint before
  believing any "N of M" in it.

- **2026-08-13** — **A header-less `PUT /endpoint/x/{id}` is a CREST create.**
  See Q16. `11-idm-endpoints.md`'s per-method table had claimed `update`
  unconditionally since 2026-06-04. Also new that day: IDM **HTML-escapes every
  string in a thrown error object** on its way to the caller (`<`, `>`, `"`,
  `'`, `=`, and backticks all become entities, in `message` and in nested
  `detail` alike), so endpoint error messages must be written in plain words.
  Both found while live-verifying the bundled TypeScript endpoint framework
  (`docs/typescript-endpoints.md`).

- **2026-08-10** — **The short realm path forms do NOT 404.**
  `01-realms-and-paths.md` had said since 2026-05-17 "Do **not** use the short
  form `/realms/alpha` — it 404s", and `CLAUDE.md` §4 repeated it. Verified
  live: `/am/json/alpha/scripts`, `/am/json/realms/alpha/scripts` and the
  canonical `/am/json/realms/root/realms/alpha/scripts` **all** return 200 with
  an identical 121 results, and realm resolution is genuine (a bravo-only script
  id is 404 under the alpha short form, 200 under bravo; a nonexistent realm
  404s with a form-specific message, which is the control proving 200 is not a
  catch-all). The long form stays the project convention — one canonical
  spelling — but the stated reason was false, and code that treated the short
  form as broken was defending against nothing. The practical bite:
  `~/w/aic/who-changed` has been using `/am/json/$realm/scripts` successfully
  all along, and `am-access` audit records store `http.request.path` **as
  sent**, so a single window contains both spellings for one resource. Match
  audit paths on the resource id, never on a realm-path prefix. Documented in
  `01-realms-and-paths.md` and `04-scripts.md`.

- **2026-08-10** — **AM scripts report "no author" as the literal string
  `"null"`, not JSON `null`.** `04-scripts.md` described
  `createdBy`/`lastModifiedBy` as "null" on product-internal scripts, which read
  as JSON null. It is not: the wire value is the four-character string `"null"`,
  with `creationDate`/`lastModifiedDate` set to `0`. Across 405 scripts in
  alpha + bravo, **zero** JSON nulls appear in either field — all 810 values are
  typed `string` — and `"null"` accounts for 277 `createdBy` and 184
  `lastModifiedBy` values. `Option<String>` therefore yields `Some("null")` and
  any absence test passes it straight through to the display layer as if it were
  a DN. Two further wrinkles: the sentinel is **not** confined to product
  defaults (38 `default: true` and 42 `default: false` in alpha alone carry it),
  and it does not always coincide with a zero date — the two
  `ForgeRock Internal: …` scripts pair `createdBy: "null"` with a real 2015
  `creationDate`, so "author unknown" and "date unknown" are independent tests.
  Same field, third representation: on `description`, `"null"` (19 records) and
  genuine JSON `null` (11) both occur. Documented in `04-scripts.md`.

- **2026-08-10** — Internal roles have a **non-round-trippable read**: a bare
  `GET /openidm/internal/role/{id}` returns `temporalConstraints`, and `PUT`ting
  that value back — including the empty array the read itself produced — returns
  `403 "Policy validation failed"` naming the field as invalid on write.
  Isolated against a positive control: `condition` may be written back (200),
  `_id` and `_rev` may stay in the body (200), only `temporalConstraints` must
  be dropped (403 when retained). Naive read-modify-write on this collection
  therefore fails on the _first_ write, not subtly later.

  This corrects `18-internal-roles.md` for the third time in one day. The
  preceding correction had just replaced "use `_fields`" with "do a bare `GET`
  so you hold the whole object" — advice that is itself wrong for exactly this
  reason. Found by an implementation agent probing the body shape before writing
  the feature, not by review of the doc.

- **2026-08-10 (same day, self-correction)** — `18-internal-roles.md` was
  published hours earlier claiming internal roles have **no `_rev` and no
  conditional-write support**. Both are wrong. Reads carry a `_rev`, and
  `If-Match` is honoured: current revision → 200, superseded revision → **412**,
  `If-Match: *` → 200. Internal roles are therefore a conditional-write family
  in the `CLAUDE.md` §5 sense, and amend-and-write should send `If-Match`. The
  false claim came from generalising `config/access` — which genuinely has no
  `_rev` — onto internal roles a few paragraphs later in the same document,
  while probe output showing `_rev` was on screen. It was caught by an
  implementation agent that was told the doc was ground truth and stopped rather
  than coding around the contradiction; that instruction is the only reason it
  surfaced before shipping.

  Two further schema/reality divergences found while correcting it: `privileges`
  is returned on bare reads and bare list queries **despite**
  `returnByDefault: false` (whereas `authzMembers` does honour the flag), and
  `_fields=privileges` drops `name`/`description`, so feeding a projected read
  into a full-replace `PUT` erases them.

- **2026-08-10** — `GET /openidm/schema/internal/role` declares the privilege
  access-flags key as **`accessflags`** (lowercase `f`); the API requires
  **`accessFlags`**. A `PUT` using the schema's own spelling returns
  `403 "Policy validation failed"` with a `REQUIRED` policy requirement, and the
  role is **not** created (a follow-up `GET` 404s) — so this is loud rejection,
  not silent field loss. The admin console sends `accessFlags`, which is what
  round-trips. Trust the API over its published schema here. Full detail in
  `18-internal-roles.md`.

  Method note: the first read of this behaviour recorded it as "silently
  dropped", because the probe discarded the `PUT` status and only inspected the
  read-back. The correction came from re-running with the status visible. A
  related batch of seven privilege-field probes initially returned a uniform 403
  and was nearly written up as seven findings; adding a **positive control**
  showed the shared confound. Both are the same lesson as the 2026-08-07
  retractions: one observation is not a mechanism, and a batch without a control
  is not evidence.

- **2026-08-04** — Relationship `resourceCollection[].query` verified **required
  by the admin console** even though `config/managed` accepts an entry without
  it. A relationship created by `aic managed relationship set` on `test_from`
  round-tripped through the API cleanly and every runtime read succeeded (record
  list, `_fields`/`_queryFilter`/`_sortKeys` over the new property, and
  `GET /openidm/schema/managed/test_from` — all 200), but the console could no
  longer open `test_from` at all. Adding
  `"query": {"fields": [], "queryFilter": "true", "sortKeys": []}` to each
  `resourceCollection` entry restored it. This corrects our **own**
  `10-managed-objects.md` claim of 2026-07-27 that the console's extra fields
  are all cosmetic — that was verified by config PUT and read-back, i.e. against
  the API only, never against the console rendering the result. General lesson:
  for schema config, "the API stored it verbatim" is not the same as "the
  console can display it"; a shape the console writes deserves the benefit of
  the doubt. `build_relationship_node` in `src/managed/ops.rs` now always emits
  `query`, pinned by a test.
- **2026-07-31** — AM script `default` verified **server-owned on write**: a
  client-sent `"default": true` is silently dropped to `false` on `PUT`-create,
  `POST ?_action=create`, and `PUT`-update. Clients cannot mint an undeletable
  script or promote one to a product default. Same probe run showed
  `evaluatorVersion` defaults to **`"1.0"`**, not `"2.0"` — see the
  contradictions table. Updated `04-scripts.md`.
- **2026-07-15** — IDM schedule console visibility verified: a schedule with
  `persisted:false` can exist and run through the API while being hidden from
  the AIC console. Changing only `persisted:true` made it visible with
  `enabled:false` unchanged. Manual-only schedules that should be visible use
  `persisted:true, enabled:false`.
- **2026-07-15** — IDM manual schedule trigger header behaviour verified:
  `POST /openidm/scheduler/job/<name>?_action=trigger` returns 501
  `Not Implemented` when sent `Accept-API-Version: resource=1.0`, but the
  identical headerless call returns 200 `{"success":true}`. Updated
  `11-idm-endpoints.md`; scheduler-trigger curl examples must omit the header.
- **2026-05-17** — Initial verification pass; Q1-Q4 + secret stores resolved.
- **2026-05-18** — Step 2 implemented (TUI skeleton, crypto, onboarding). Q11
  (PKCE redirect URI) resolved; `AicEdit` OAuth2 client provisioned.
- **2026-05-20** — Q11 superseded by Q12. Three bootstrap patterns verified
  end-to-end via `scripts/verify-pattern1-cookie.sh` and
  `scripts/verify-pattern2-userpass.sh`. `AicEdit` OAuth2 client no longer
  required.
- **2026-05-30** — Full ESV **secrets** lifecycle verified live
  (create/version/changestatus/destroy/delete on throwaway `esv-aicedit-sec*`).
  Corrected four wrong transcribed claims in `03-esvs.md` (see contradictions
  table). Key facts: secret PUT is create-only; value changes go through
  versions; `useInPlaceholders` required + immutable and gates the restart
  (`false` ⇒ never pending); `changestatus` is ENABLED/DISABLED only; latest
  version can't be disabled; encodings `generic`/`pem`/`base64hmac`/`base64aes`
  with the last two double-base64-encoded.
- **2026-05-31** — Secret `setDescription` returns **`200` with a zero-byte
  body**, _not_ the echoed object the doc previously claimed (verified on
  throwaway `esv-secret-test1`). A strict `resp.json()` on the success body
  fails with "error decoding response body". Fixed generically in
  `AicClient::check_response`: an empty success body now maps to JSON `null`
  instead of erroring, so any empty-`200` write action is handled. Corrected the
  `03-esvs.md` table row.
- **2026-05-31** — IDM custom endpoints verified for the script-sync feature
  (full CRUD on throwaway `endpoint/aicedit-verify`): `PUT` create → 201, `PUT`
  replace → 200, `DELETE` → 200 (echoes object), `GET` after → 404. Key facts:
  **no `_rev`** (so content-based conflict detection, same as AM scripts),
  `source` is **plain text** (not base64, unlike AM scripts), **no
  `Accept-API-Version`** header required for `/openidm` config, list
  (`/openidm/config?_queryFilter=true`) is unfiltered (filter `endpoint/` ids
  client-side), no `name` field (name = `_id` suffix). New doc
  `11-idm-endpoints.md`. Also: added an optional per-call `Accept-API-Version`
  override to the agent `ApiCall` protocol so AM scripts can send
  `protocol=2.0,resource=1.0` while everything else keeps the `resource=1.0`
  default.
- **2026-06-01** — AM scripts list paging: `_queryFilter=true` returns **all**
  results when `_pageSize` is omitted (alpha 107, bravo 283 in one response).
  With `_pageSize` set, the response caps at that size but `pagedResultsCookie`
  comes back **`null`** — cookie paging silently truncates.
  `_pagedResultsOffset` + `remainingPagedResults` work, so `am::list` now pages
  by offset (PAGE=1000, stop when `remainingPagedResults == 0`). This replaces
  the earlier (buggy) cookie loop. `docs/api/04-scripts.md` updated.
- **2026-06-01** — IDM **scheduled jobs** added as a syncable script kind
  (`config/schedule/*`). Verified live: only `invokeService:"script"` schedules
  carry an inline script (at `invokeContext.script.source`);
  `taskscanner`/`sync` ones don't. Same `/openidm/config` CRUD as endpoints (no
  `_rev`, PUT 201/200, DELETE 200). A source-only push merges just
  `invokeContext.script.source` and round-trips the rest (cron `schedule`,
  `enabled`, `globals`). See `11-idm-endpoints.md`.
- **2026-06-10** — Managed-object create paths + "lock object" viability
  (investigating duplicate `reconById` objects). Verified live on throwaway
  `alpha_role` records: bare `PUT /managed/{t}/{id}` is an **upsert** (201
  create, **200 silent update** on repeat); `PUT … If-None-Match: *` is
  create-only (201/412); `POST ?_action=create` and
  **`openidm.create(container,id,content)`** are CREST `CreateRequest`s with
  **no update fallback** — duplicate → `PreconditionFailedException` "Entry
  Already Exists" (DJ entry `uid=…,ou=role,…`). `openidm.create` with `id=null`
  → server-assigned UUID (confirms it's POST/create, not PUT). **Key finding:**
  the `If-None-Match: *` lock is NOT reliable in clustered prod — Dave observed
  1×201 / 4×**200** / 15×412 for 20 concurrent same-`_id` PUTs; the 200s are
  silent updates (precondition not honored for those requests), so multiple
  callers get a 2xx and all think they hold the lock. Single-node sandbox can't
  reproduce (always 1×201 / N−1×412). Create-based paths avoid the 200-upsert
  mode but remain theoretically exposed to DS multi-master add-add replication
  conflicts. See `10-managed-objects.md`; repro harness
  `scripts/experiment-lock-uniqueness.sh`.
- **2026-06-17** — **Secret mappings** (ESV secret → AM secret label) verified
  live; new doc `15-secret-mappings.md`. **Corrects `07-secret-stores.md`**: the
  AM secret-store _collection_ API stays 403 (`nextdescendents`, bare
  `secrets/stores`, `secrets/types`, `global-config/secrets/**`), but the
  **per-store-type subpaths are open** with our `fr:am:*` SA token. Mappings
  live at
  `…/realm-config/secrets/stores/GoogleSecretManagerSecretStoreProvider/ESV/mappings`
  (`protocol=2.0,resource=1.0`), per realm (alpha+bravo each). Each mapping is
  `{secretId,aliases:[<one esv id>],_id,_rev}`; `_rev` content-derived; PUT body
  needs only `{"aliases":["…"]}` and (unlike trees/OAuth) tolerates
  `_id`/`secretId`. Store type allows **exactly one alias**
  (`400 "Only a single alias per mapping…"`); creating a mapping to an unbacked
  alias → `400 "Secret value is missing"`. Schema enum lists 190 valid labels
  but supplies **no descriptions** (`enumNames`/`enum_titles` repeat the raw id)
  — helper text is curated client-side from the label taxonomy (≈132
  per-OAuth2-client labels derivable structurally; ≈58 platform purposes
  curated). **Create/update/delete all verified (create→201, update→200,
  delete→200) — but the PUT body MUST include `secretId` (the label); a body of
  only `{"aliases":[…]}` fails with
  `400 "Invalid config: Secret value is missing"` every time. That 400 is NOT
  eventual consistency/value-staging (an earlier mis-diagnosis) — adding
  `secretId` to the body fixes it for any label/alias pairing.**
  pingone-aic-manager validates the alias is an existing ESV secret before
  writing (the API itself accepts any string, creating dangling mappings).
- **2026-06-24** — **Logs API (`08-logs.md`) partial live pass.** (1) Real
  source list captured (no `idm-recon`; includes `am-core`, `ctsstore*`,
  `userstore*`); `am-everything`/`idm-everything` are the roll-ups → CLI
  defaults. (2) `transactionId=<id>` is a **direct top-level query param** on
  `/monitoring/logs` (the working `gt` path), not `_queryFilter`. (3) **`/keys`
  is not SA-accessible at all.** `GET /keys` AND `POST /keys?_action=create` →
  **403 insufficient scope** with our SA — and _still_ 403 after granting the SA
  **all 13** `fr:idc:*` scopes (`analytics`, `telemetry`, `dataset`,
  `certificate`, `content-security-policy`, `custom-domain`, `promotion`,
  `release`, `sso-cookie`, `cookie-domain`, `esv` + `fr:am:*`/`fr:idm:*`;
  confirmed each made it into the token via `/am/oauth2/realms/root/tokeninfo`).
  Bearer is accepted (not 401), so the endpoint is gated to a scope **no
  service-account can hold** → log-key management needs an **admin-user token**
  (cookie/AppAuth), not an SA token. The doc's frodo-derived "SA mints log keys"
  claim is stale. Probed alternates: `/monitoring/logs/keys` → 401 (api-key
  family), `/environment/logs/keys` → 404, `/dashboard/logs/keys` → 500.
  **Design impact:** mint-on-demand only works while we hold an admin session
  (onboarding); default is paste console-created keys into the vault. **Admin
  path confirmed live (2026-06-24):** an admin-user bearer from `idmAdminClient`
  PKCE (scope `openid fr:idm:*`, no extra scope) does GET `/keys` (200), POST
  create (200 → `{name, api_key_id, api_key_secret, created_at}`, secret once),
  DELETE `/keys/{id}` (204). So Phase 1 auto-mints at cookie/userpass
  onboarding + the log-only env flow; SA-only tenants paste. (4) Couldn't get a
  200 from `/monitoring/logs` — the only key on hand (from the prod log
  corpus) had been rotated (401). Auth model (api-key headers, not bearer) reconfirmed.
- **2026-07-01** — \*\*[SUPERSEDED 2026-07-01 (same day) — see the next entry
  - `08-logs.md`; the "corrected" key in this bullet is ALSO WRONG]\*\*
    **Journey-progress join key corrected (`08-logs.md`).** My own 2026-06-30
    taxonomy claim "node and tree events share `transactionId`; join on that" is
    **wrong**. Verified against the prod log corpus's `prod-logs.json` (14,470
    events;
    3,538 `AM-NODE-LOGIN-COMPLETED`, 138 `AM-TREE-LOGIN-COMPLETED`):
    `transactionId` is a **per-HTTP-request** id (`Root=1-…/0`, `…-request-2/0`)
    that differs within one journey execution. The correct grouping key is the
    **journey tracking UUID** = strip trailing `-<digits>` (`-\d+$`) from node
    `payload.trackingIds[0]` and from tree `payload._id`; both yield the same
    5-group UUID (3/3 attempts joined, 0 `treeName` mismatches), and it equals
    the `TrackingId` prefix in AIC's `Journey-Node-History` export. Tree event
    carries `result` (`SUCCESSFUL`→COMPLETED / `FAILED`→FAILED; node group with
    no tree event → ABANDONED), `principal[0]` (username) and `userId` (DN);
    node events carry no principal. Module/service-account logins
    (`AM-LOGIN-MODULE-COMPLETED`/`AM-LOGIN-COMPLETED`,
    `authIndex=module_instance`, no `treeName`) are OAuth2 client auth, not
    journeys — skip them. The pingone-aic-manager sandbox has only these module
    logins in the synced window, so journey rollup was verified against the client-a
    prod capture, not the sandbox.
- **2026-07-01 (later)** — **Journey join key RE-corrected — the same-day fix
  above was also wrong.** Stripping the trailing `-<digits>` and keying the tree
  event off `_id` (the fix in the prior bullet) MERGES thousands of executions:
  cross-checked against AIC's own `Journey-Node-History` export (146,159 rows),
  a single base UUID `a3c45e03-…` spans **3,226 distinct executions / 2,502
  users / multiple journeys** — the `<uuid>` prefix is an AM server/cluster
  instance id, not an execution. The symptom in `aic logs compact` was a
  rolled-up attempt with `node_count` 1,136 (a real login is ~20 nodes).
  **Correct key: the full `payload.trackingIds[0]`, verbatim, no stripping**;
  node AND tree events of one execution share it (tree `trackingIds[0]` ∈ node
  `trackingIds[0]` → 138/138; tree `_id` match → 0). Re-verified on
  `prod-logs.json`: 322 executions, median 19 nodes (max 49), 114 users, 8
  journeys, 127 SUCCESSFUL / 11 FAILED. Lesson: "3 attempts, 0 mismatches"
  looked like confirmation but was 3 giant merged blobs — validate the
  _cardinality and shape_ (nodes/execution, distinct users) against an
  independent source, not just internal self-consistency. `08-logs.md` join-key
  note rewritten.
- **2026-07-15** — IDM schedule scripts support root-level `const` and `let`,
  `new Set()` (`size`/`has`), and template literals. Verified in a disabled,
  manually triggered throwaway schedule that wrote the expected interpolated
  value with `openidm.create`; the schedule and record were removed afterward.
  **Exception:** a `const` declared inside a loop body parsed but silently
  terminated the loop after its first iteration (created sum 0, expected 3). The
  same `for (let ...)` loop without a body `const` completed correctly. Schedule
  scripts must use `let` for bindings declared in repeated loop bodies;
  root-level immutable bindings may remain `const`.
- **2026-07-15** — Managed-object naming convention corrected: `alpha_` and
  `bravo_` identify realm-owned data; they are not a blanket prefix for every
  custom object. Tenant-global service/configuration data should use a
  descriptive non-realm prefix, such as `idr_name_variants`. The earlier
  convention in `10-managed-objects.md` was too broad.
- **2026-07-31 (Q-enum, RESOLVED)** — Managed-object properties support an
  `enum` constraint, and it is a **constraint on a scalar, not a distinct
  property type**: the property keeps its `type` and gains a sibling `enum`
  array. Probed end-to-end against the sandbox with a throwaway
  `test_enum_probe` object (schema and records removed afterwards; the managed
  document was diffed back to byte-identical). All four originally-open
  questions answered:

  1. `options: { enum_titles: [...] }` **does** round-trip, positionally matched
     to `enum`.
  2. `enum` on an array's `items` **is** honoured and enforced.
  3. Numeric `enum` (`{"type":"number","enum":[1,2,3]}`) **is** accepted and
     enforced.
  4. The constraint **is enforced on record write**, not UI-only metadata: a
     value outside the set gives `403` / `"Policy validation failed"` with
     `policyRequirement: "VALID_ENUM_VALUE"` and `params.enumValues`.

  The operationally surprising part, and the reason this took a live probe
  rather than a doc read: **narrowing an enum on a populated field breaks
  read-modify-write but nothing else.** With a record still holding a removed
  value, `GET` returns 200 and a `PATCH` of an _unrelated_ field returns 200 —
  policy validates only the properties actually being written — but a `PUT` of
  the whole record exactly as it was read back returns 403 on the stale
  property. So the failure surfaces later, in whichever integration does
  read-modify-write, not at the point the schema changed. Widening is safe;
  narrowing needs the affected records migrated first. Full table in
  `10-managed-objects.md` → "Enum constraints".

- **2026-08-12** — **SAML circle-of-trust membership is stored in two places and
  the REST API exposes only one.** AM records "entity E is in CoT C" both in the
  CoT document's `trustedProviders` (what
  `realm-config/federation/circlesoftrust` returns) and in a `cotlist` attribute
  inside each entity's _extended_ metadata (never returned by
  `realm-config/saml2/{location}/{id64}`). **The runtime trust check reads the
  second one**: `SAML2Utils` resolves the hosted entity's `cotlist`, then looks
  up each named CoT _by name_ — it does not scan CoTs for the entity. So an
  entity with an empty `cotlist` rejects every assertion from its peer while the
  REST API reports a fully healthy CoT listing both parties.

  Found diagnosing a UAT `bravo` failure where `ClientBLogin` failed 15/15 with
  `Issuer in Response is invalid` while the structurally identical `ClientALogin`
  succeeded. Every REST-visible input matched: both entities present, entity IDs
  byte-identical to the assertion's `Issuer` (trailing slash and all), CoT
  `active` and listing both providers, SP and IdP documents diffed against the
  working pair and identical but for names. The fault was only visible in
  `am-core` debug logs, as an **absence**: the working ACS transaction resolves
  a CoT by name (`componentName = LIBCOT`, `configName = client-a`, `COTUtils`
  checking each provider); the failing one goes straight from reading the SP's
  entity config to `Issuer in Response is not valid` with no `LIBCOT` lookup at
  all — i.e. there was no CoT _name_ to resolve.

  Lessons worth keeping. **(1)** When every visible input matches and the
  outputs differ, the discriminating state is somewhere the API does not show
  you — go to the runtime logs rather than re-reading the same config harder.
  **(2)** The diagnosis was a _missing_ log line, which no amount of grepping
  for errors would have surfaced; it needed a known-good control captured under
  the same conditions (same tenant, realm, hour) and a line-by-line diff of the
  two traces. Finding that control cost one cheap query against the low-volume
  `am-authentication` source. **(3)** The tree-level error
  (`Saml2Node: AuthConsumer endpoint reported error code samlVerify …`,
  URL-encoded) is second-hand: the real verification runs in the browser's POST
  to `/am/AuthConsumer/…`, a separate transaction that `aic logs tx` will not
  reach and that `am-access` does not audit at all.

  Consequence for this project: **never present REST `trustedProviders` as the
  authoritative CoT membership**, and treat `PUT` on a CoT as unsafe until
  someone verifies it syncs the entity-side `cotlist` — writing one side and not
  the other manufactures exactly this failure. Same hazard on `importEntity`,
  which can drop a `cotlist` added after the entity was first imported.
  Documented in `06-saml.md`, which also carries the corrected object shapes
  (the pre-existing `serviceProvider: null` / `attributeQueryProvider` shape was
  library-research inference and is wrong) and the log signature for each case.

- **2026-08-12** — Logs API `_queryFilter` is barely usable:
  `payload/message co "…"` and `payload/logger eq "…"` both return **500
  Internal server error**. **Overturned 2026-12-02:** the paths need a leading
  slash (`/payload/logger eq "…"`), and with it level, logger, message, event
  name and nested fields all filter on the server. See `08-logs.md`, "Filtering
  logs on the server".

- **2026-08-12 (later)** — Follow-up to the CoT finding above:
  `SAML2Utils.verifyResponse` checks **`InResponseTo` against the CTS before it
  checks issuer trust**, and the ordering matters more than it sounds. After the
  `client-b` CoT was recreated, the next login still failed — but at the _earlier_
  gate, with `CTS: Token did not exist` /
  `InResponseTo attribute in Response is invalid`. The trust check was never
  reached, so the run says nothing about whether the fix worked. **A later gate
  cannot be confirmed by a run that fails at an earlier one**; the log just
  stops sooner and reads as "still broken".

  Cause of the second failure: the test **replayed a captured `AuthnRequest`**.
  AM stores an `AuthnRequestInfo` in the CTS when it issues a request and
  requires it at verification time; it is short-lived. Replaying yesterday's
  request gets a freshly minted, correctly signed `Response` from the IdP that
  echoes the _old_ request ID — the ID in the failing log was 7½ hours old and
  traceable to the previous day's capture. **A SAML capture is not a reusable
  test fixture**; federation changes must be tested with a fresh login. The tell
  is an `InResponseTo` you can find in an older capture.

  Second-order trap: a gate-2 failure also breaks the error path
  (`Saml2Proxy: getUrlWithError: Unable to determine AuthURL`), because the
  redirect target comes from the same missing per-request state. So the browser
  never returns to the tree, **no tree execution is recorded at all**, and the
  SDK's retry loop stops. The symptom change — "it stopped looping" — is not
  evidence of progress. Check which gate the ACS transaction reached. Gate table
  in `06-saml.md`.

- **2026-08-13** — IDM does not return a thrown CREST error object verbatim.
  A refinement probe threw only `{ code, message, detail }`; the HTTP response
  contained `{ code, reason, message, detail }`, with IDM synthesizing the
  standard `reason` from `code`. This corrects the earlier claim in
  `11-idm-endpoints.md` that all four fields had to be supplied by the script.
  The same probe returned a complete query paging envelope and observed IDM
  normalize `remainingPagedResults` to `-1` rather than preserve the script's
  computed value. Both `aicdemo-a1-claude-*` endpoint configs were deleted and
  their config and runtime URLs confirmed 404 after the probe.

- **2026-08-15** — OAuth2 client template vs schema, and PUT raw vs GET
  wrapped. The live `?_action=template` body still has 115 fields in six
  groups, but `?_action=schema` omits
  `advancedOAuth2ClientConfig.introspectionPolicySets` (present on the
  template as `[]` and on 9/45 alpha clients as
  `{"inherited":false,"value":[]}`). Catalogues that trust only the schema
  will reject those clients. Separately, a create `PUT` of the **raw**
  template (no `{inherited,value}` wrappers) returns 201; the subsequent
  `GET` wraps every field in the five non-override groups and leaves
  `overrideOAuth2ClientConfig` raw. Writers can send template-shaped raw
  values; readers must unwrap. Probe client
  `Terraform_oauth_probe_<ts>` was deleted. Documented in
  `05-oauth2-oidc.md`.

- **2026-08-15** — ESV ids are regex-enforced and `_pageSize` maxes at 100.
  `PUT /environment/variables/Terraform_esv-…` is 400
  (`^esv-[a-z0-9_-]{1,124}$`); `esv-terraform-…` is 200 and comes back
  `loaded:false` until a tenant restart, which we did not trigger. List
  `_pageSize=1000` is 400. Documented in `03-esvs.md`.

- **2026-08-15** — Concurrent `config/managed` writers drop each other's
  inserts. Two parallel GET-append-PUTs of `Terraform_test_from` and
  `Terraform_test_to` left only the latter; the first create had already
  confirmed. Serialising the RMW in-process recovered both; originals
  `test_from`/`test_to` were untouched. Documented in `10-managed-objects.md`.

- **2026-08-15** — Custom managed types accept the same lifecycle-hook
  shapes as Ping-shipped user/role objects, including a file-backed
  `onDelete` pointing at `roles/onDelete-roles.js`. A throwaway
  `Terraform_lifecycle_probe` stored inline copies of `alpha_user.onCreate`
  / `onUpdate` and `alpha_role.postCreate`; originals were byte-identical
  after the write. No probe records were created, so hook runtime was not
  re-fired. Inventory: only `*_user` and `*_role` carry hooks. Documented
  in `10-managed-objects.md`.

- **2026-08-15** — Schedule scripts live at two depths, and `taskscanner`
  schedules do have them. A read-only sweep of all six
  `config/schedule/*` documents in the alpha realm (captured 2026-08-14,
  committed as fixtures in `terraform-provider-pingone-aic`
  `internal/client/testdata/schedules/`) contradicts the note in
  `11-idm-endpoints.md` that only `invokeService: "script"` schedules carry
  an inline script: all three `taskscanner` documents hold 123–195 bytes of
  JavaScript at `invokeContext.task.script.source`, not
  `invokeContext.script.source`. A fourth value,
  `org.forgerock.openidm.script`, behaves as `script` and would be missed by
  an equality filter. Three of six emit `globals: {}` beside `source`, at
  whichever depth the script sits — a decoder that models the script as
  `{source, type}` and re-encodes deletes that key on the next
  whole-document write. Non-empty `globals` was **not** observed, so its
  value shape is still open. Observation, not a probe: nothing was written
  to the tenant. `11-idm-endpoints.md` corrected.

- **2026-08-25** — First pass over the **AM policy engine** and **RFC 8693
  token exchange**, in the `bravo` realm, for the capability-token demo. New
  files: `21-am-policies.md`, `22-token-exchange.md`. Five findings that
  contradict a reasonable prior and would each have cost an afternoon:

  1. **Create is asymmetric across three sibling collections.** Resource types
     create with `PUT /resourcetypes/{id}` (201, and the id need not be a UUID);
     policies and policy sets refuse `PUT` to a name that does not exist and
     create only via `POST ?_action=create`. `?_action=template` on
     `applications` is **501**.
  2. **`evaluatorVersion` is decided by the script's context id, not by the
     field.** `PUT` with `"context": "OAUTH2_MAY_ACT"` and
     `"evaluatorVersion": "2.0"` returns 201 echoing `"1.0"`, silently, and the
     script then runs under the legacy evaluator. `04-scripts.md` corrected —
     its "always send `evaluatorVersion` explicitly" advice is still right but
     was not sufficient.
  3. **Turning on `providerOverridesEnabled` applies every default in the
     override block**, not just the field you came for. `statelessTokensEnabled`
     defaults to `false` there, so attaching one script quietly switched a
     client from stateless JWTs to opaque tokens. Separately, `PUT` on an
     OAuth2 client is a whole-object replace and AM does **not** re-apply
     defaults to omitted groups: a partial create body left
     `signEncOAuth2ClientConfig` empty and every later token request failed with
     `"Unknown Signing Algorithm"`, an error that points nowhere near the cause.
     Both noted in `05-oauth2-oidc.md`.
  4. **Token exchange widens scope by default.** A subject token holding only
     `openid` was exchanged for `payments.refund` — AM checks the request
     against the _client's_ allowed scopes, not the subject token's. Any
     "capability token" design needs an explicit mint-time gate or it is
     decorative.
  5. **The obvious gate does not work on this path.**
     `usePolicyEngineForScope` + `scopesPolicySet` does engage on the exchange
     (it zeroed the issued scope) but the policy engine is handed an
     _unauthenticated_ subject — `AuthenticatedUsers` grants nothing and
     `NOT(AuthenticatedUsers)` grants. So the resource owner never reaches the
     policy. The working gate is a next-gen `validate-scope` script, where
     `identity` is also empty (`AMIdentity is null`) and the resource owner has
     to be recovered from `requestProperties.requestParams` — `username` on the
     password grant, `subject_token` on the exchange.

  Two smaller ones worth having in the index: with a `subject: {"jwt": …}`,
  `AuthenticatedUsers` **never** matches (a JWT is not a session) while
  `JwtClaim` matches **inside an array claim**, including the standard `scope`
  claim — which is what lets a policy read the capability out of the presented
  token instead of trusting the PEP to declare it. And an `AuthLevel` condition
  evaluated against a `jwt` subject returns **500**, not a deny.

  Also: stock resource types share UUIDs across realms while holding different
  content (`URL` is the same uuid in `alpha` and `bravo`, with 210 vs 475
  patterns). A matching uuid is not evidence of a shared object.

## 2026-08-28 — `setField` integer boxing only works one level down

`12-script-bindings-matrix.md` advised boxing with `java.lang.Integer.valueOf`
to stop `accessToken.setField` coercing a number to a double. Probing all four
cells showed that is only true **inside a nested object**: at top level the
boxed value is coerced to `45000.0` exactly like the plain one. The doc has
been corrected with the 2x2 table.

Two things made the original claim easy to get wrong and are worth knowing.
`java.lang.Integer.valueOf(n)` presents to Rhino as an ordinary JS number —
calling `getClass()` on it is a `TypeError` — so there is no way to check the
boxing worked except by reading the claim out of the emitted JWT. And the rest
of `java.*` is not reachable: `java.lang.Long.valueOf` and
`new java.math.BigInteger(…)` both fail with `[JavaPackage …] is not a
function`, so `Integer` is the only boxing type on offer.

## 2026-08-28 — the token exchange rejects exactly one extra parameter

Bisecting the RFC 8693 and `draft-ietf-oauth-transaction-tokens-11` parameters
against a working control exchange: `audience`, `request_details` and
`request_context` are all accepted, and only `requested_token_type` naming a
type AM does not issue (`…:token-type:txn_token`) fails. It fails as
`invalid_request: Invalid token exchange.` — the same opaque message as a
missing `may_act`, so without the control it reads as "the exchange is broken"
rather than "that one parameter is unsupported". Recorded in
`22-token-exchange.md`.

Corollary worth its own line: an access-token-modification script can set
`aud` to anything with `setField`, with `acceptAudienceParametersInTokenExchangeRequests`
off and no whitelist entry — so the audience whitelist constrains the _request
parameter_, not the claim.

## 2026-08-28 — a stale relationship expansion mints a token with an empty claim

The known read-your-writes lag on `config/managed` has a consumer that cannot
detect it. For a few seconds after a managed-config write, a relationship
expansion through AM's `openidm` script binding returns an **empty list** rather
than an error, while the REST API answers correctly throughout the same window.

A token-modification script that builds a claim from a user's roles or
relationships therefore mints a token with that claim empty, and every
authorization decision downstream denies with no visible cause. Observed
directly: `capability-tokens`' `chain.sh` returned `demoRoles: []` and denied
all three capabilities immediately after two managed-type deletes, then ran
correctly ~15 seconds later with nothing changed in between.

The usual mitigation — `GET` until the change appears — does not work here,
because REST was never wrong. Either wait after a `config/managed` apply, or
have the script treat an empty expansion as a failure rather than as "this user
has none". Recorded in `10-managed-objects.md`.

## 2026-08-28 — custom properties on a Ping-shipped managed object need `custom_`

Adding a property to `bravo_user` fails with `Request content includes
unprefixed attributes for bravo_user: ["…"]`. Only `custom_` satisfies it; the
realm prefix (`bravo_`) is rejected with the identical message, which makes the
error misleading if you infer the expected prefix from the object's own name.
`custom_*` properties are not indexed.

This is the binding constraint on **reverse relationships** into a shipped
object: the reverse property lives on the target, so a custom type pointing at
`bravo_user` can only name its reverse `custom_<something>`.

## 2026-09-07 — relationship defaults in `onUpdate`

An `onUpdate` hook's `object` and `oldObject` follow the relationship's
`returnByDefault` flag. An otherwise-identical relationship with the flag off
was absent from both bindings; with it on, the relationship envelope was
present on both, but a target `label` was not expanded. A projected
`openidm.read(String(resourceName), null, ["relationship/label"])` returned the
target field for either setting. This resolves the practical choice: enable
`returnByDefault` if the reference itself should always ride along; explicitly
read a relationship path when the hook needs target data.

The API does not expose whether that default expansion is literally an extra
repository query. It does not fetch ordinary target fields, but it does make
every read/update resolve and serialize the relationship envelope. That is
usually modest for a local has-one relationship; it can be substantial for a
has-many/reverse because inline relationship reads cannot filter or page. Use
the relationship sub-resource for large sets, and prefer a conditional explicit
read when only one hook branch needs the relationship. The two probe types and
their records were removed. Reproducer:
`scripts/experiment-managed-hook-relationships.sh`.

## 2026-09-07 — nested fields on generic custom objects query and index

A throwaway custom type held `name: {first, middle, last}`.
`_queryFilter=/name/last eq "Smith"` selected the right records and
`_sortKeys=name/last,_id` sorted them correctly. AIC custom types are generic
objects whose JSON properties Ping documents as indexed, so the old blanket
statement in `10-managed-objects.md` that every searchable property also
requires a hand-authored `repo.ds` mapping was too broad. It remains true for
explicit/hybrid mappings; notably, `custom_*` properties on the shipped user
object are unindexed. The probe type and all three records were removed.
Reproducer: `scripts/experiment-managed-nested-object-query.sh`.

## 2026-09-07 — managed post-hooks are operation-specific

`postUpdate` does not follow `onCreate`. A throwaway subject with all four
create/update hooks logged each invocation into a separate managed event type:
create produced only `onCreate` + `postCreate`, then PATCH added `onUpdate` +
`postUpdate`. In each pair the post-hook runs after its corresponding repository
operation and before further implicit target synchronization. All records and
both types were removed. Reproducer:
`scripts/experiment-managed-post-hook-routing.sh`.

## 2026-09-08 — duplicated headers/parameters: AM keeps both, IDM does not

The same question, asked of three surfaces, has three different answers, and
AM is the only place the duplication survives into the script.

- **AM scripted decision (both `evaluatorVersion`s).** `requestHeaders` /
  `requestParameters` values hold one element per occurrence, in send order. A
  comma-joined single header stays one element, so the arity distinguishes
  "sent twice" from "sent once with a comma". `x-forwarded-for` already arrives
  with two elements on an ordinary request, so the >1 case is not hypothetical.
- **IDM endpoint, query parameter.** CREST refuses the request: `400 "Multiple
values provided for a single-valued request parameter."` — the endpoint script
  never runs. Note that AM's `/am/json/…/authenticate` accepts the same
  duplication happily, so "the platform rejects duplicated parameters" is true
  of exactly one half of the tenant.
- **IDM endpoint, header.** Comma-joined into a single string, which is
  **indistinguishable** from one header sent with a comma in it. This is the
  lossy case: an endpoint cannot detect that a header was duplicated at all.
- **AM OAuth2 token endpoint (next-gen validate scope).** Same answer as the
  decision node — 2 elements for a header sent twice, and for a parameter sent
  twice from either the form body or the query string. But this is where the
  trap becomes concrete: with `scope` sent twice, `requestParams.scope` held
  both values while AM's own `requestedScopes` held only the **first**, and the
  token came back carrying only that scope. The platform resolved the
  duplication to element 0; a script reading the list is reasoning about a
  request AM has already decided differently.

The practical trap is reading element 0 as though it were the value — or
reading past it as though the platform had. A fronting proxy that honours the
last occurrence and a script that reads the first disagree about what the
request said; on IDM the disagreement is invisible; and on the token endpoint AM
itself has already picked one. Documented in
`docs/api/12-script-bindings-matrix.md` (AM) and
`docs/api/11-idm-endpoints.md` (IDM). Reproducers:
`scripts/rhino-script-tester/run-journey-multivalue.sh` with
`fixtures/request-multivalue.script.js`, and
`fixtures-oauth2/request-properties-multivalue.script.js` for the token
endpoint.

## 2026-09-09 — both script families store source that does not parse

Neither write path parses. `PUT /am/json{realm}/scripts/{id}` and
`PUT /openidm/config/endpoint/{name}` each returned **201** for a source with an
unbalanced paren (throwaways created and deleted, 404 confirmed). Each family
has an opt-in syntax action that the write path does not call, and the console
does not gate saving on it either:

| Family | Action                                 | Pass                 | Fail                                    | Line/col?                     |
| ------ | -------------------------------------- | -------------------- | --------------------------------------- | ----------------------------- |
| AM     | `POST …/scripts/?_action=validate`     | `200 {success:true}` | **`200`** `{success:false, errors:[…]}` | ✅ both languages             |
| IDM    | `POST /openidm/script?_action=compile` | `200 true`           | `400 {message:"…"}`                     | ❌ JS, ✅ Groovy (in message) |

Three traps in that table, and they point in opposite directions:

- **AM answers 200 on failure.** A caller that checks the status code sees every
  script as valid. The verdict is `success` in the body.
- **IDM answers 400 on failure but has no coordinates.** For JavaScript the
  message is the bare Rhino string — `"syntax error"` even when the fault is on
  line 40. Only Groovy gets line/column, formatted into the message text.
- **The engines are not the same ES level**, so the tempting fix — route IDM
  source through AM to get line numbers — reports failures IDM accepts. `let`
  and destructuring are the discriminating cases: AM rejects both, IDM compiles
  both. The seven measured sources prove the two acceptance sets **differ** and
  that two of them are IDM-only; they do not establish that AM's set is smaller
  in general, so do not substitute one action for the other in either
  direction.

The failure mode this prevents is worth naming because it does not look like a
syntax error. A broken IDM endpoint's **runtime URL returns 404** while its
config object reads back 200 — it presents as an endpoint that was never
created. Confirmed against a valid-source control that answered 200 on the next
request, so it is not registration lag. A broken AM script instead surfaces
whenever the journey or token flow that references it next evaluates, in a place
that does not mention the script.

Also: `script?_action=compile` returns **503** for an unrecognised `type` (e.g.
`JAVASCRIPT`, `text/groovy`) rather than a 400 — reproduced twice with a healthy
call in between, so **re-probing a known-bad type** deterministically returns 503. That is the whole of it, and it does not invert: a 503 arriving on a call
you believed was well-formed cannot be classified from the response, because
503 is also what an unwell service answers. Send only a type from the accepted
set (`javascript`, `text/javascript`, `groovy`) and a 503 stops being ambiguous
by construction; treat one that still arrives as _no verdict_ — worth
retrying, and not a syntax failure.

Documented in `docs/api/04-scripts.md` ("Syntax validation") and
`docs/api/11-idm-endpoints.md` ("Syntax validation").

## 2026-09-14 — transaction ids: the caller picks them, matching is by prefix

Two claims in this repo were wrong, and they were wrong in opposite directions.

`02-headers-and-versioning.md` described `X-ForgeRock-TransactionId` as
something **AM responses include** — read it off the response, correlate later.
It is also accepted on the _request_, and the supplied value wins: the response
echoes it back unchanged and `/monitoring/logs` serves the events under it. A
caller can therefore know the log key before it makes the call. That is the
difference between "find the logs for the request that just failed" and
"fetch the logs for the id I already wrote into the failure record".

`08-logs.md` claimed `aic logs tx` was **an exact match on the full transaction
id, not a prefix match**. It is a prefix match. AM stores a request under
`<root>/0/0` and `<root>/0/1`, and querying the bare `<root>` returns both —
which is precisely why supplying your own undecorated root works at all. The
old claim and the new capability are linked: had the exact-match claim been
true, a supplied id would have been useless, because you would have had to
guess AM's suffix to query for it.

The trap is in the same property. Prefix matching does not respect the
boundaries a caller imagines between its own ids:

```text
query <stem>-1   ->  <stem>-1/0/0   <stem>-1/0/1   <stem>-10/0/0  <stem>-10/0/1
query <stem>-10  ->  <stem>-10/0/0  <stem>-10/0/1
```

A run that numbers its steps `-1`, `-2`, … `-10` has step 1 silently absorb
step 10. Nothing errors, and the failure is _extra_ events rather than missing
ones, so it reads as a fuller log rather than as a bug — the worst shape for
something a human only looks at when already debugging something else. Zero-pad
any sequential suffix.

Measured on the sandbox with a control arm (one request supplying the header,
one not); both returned 4 `am-access` events, which is what separates "AIC
ignored my id" from "the query was wrong" from "the events had not landed yet".
Events were queryable 9 s after the request, on the first poll — a ceiling, not
a measurement of the lag.

## 2026-09-14 — `existingSession` measured, and it needs no real user

`existingSession` sat at status **D** with an empty shape column since the
bindings matrix was written, on the strength of one probe that saw `undefined`.
That probe simply had no session. Sending a session cookie populates it.

It is a **flat string map** — `for…in` enumerates it, values are strings
(`AuthLevel` is `"0"`) — with 23 keys on a minimal journey-issued session, plus
whatever a prior journey set with `action.putSessionProperty`. There is no
`username`; the principal is `UserId` / `Principals`.

The part worth knowing is how cheap a session is. The mini journey that mints
one is a single scripted decision node:

```javascript
nodeState.putShared("username", "alice");
action.goTo("true").putSessionProperty("rlProbe", "hello");
```

No Identify Existing User node, no callbacks, and **no such user**:
`GET /openidm/managed/alpha_user/alice` is 404, and the session still carries
`UserId: "alice"` and a `sun.am.UniversalIdentifier` DN for an entry that does
not exist. That is the same trap already recorded in `09-journeys.md` — a
`tokenId` is not evidence a journey did its work — seen from the other side and
used deliberately, because it makes session fixtures free.

Two negatives are worth recording because they cost time to establish:

- The receiving tree needs **no** configuration to accept an existing session.
  An ordinary default tree sees it.
- A probe journey that runs to **completion** cannot report anything. The
  `/authenticate` response for a finished journey is only
  `{tokenId, successUrl, realm}` — no state, no session, no callbacks. The
  first version of this probe wrote its findings to shared state and to a
  session property and returned neither, which read as a broken script rather
  than a missing channel. End a probe with a `hiddenValueCallback`.

The control matters here: the same journey and the same script, invoked without
the cookie, still reported `undefined`. Without that arm, a populated result
would have been evidence about the probe rather than about the cookie.

## 2026-09-14 — `existingSession` is a Java map, and two idioms fail on it

Follow-up probes on the same day pinned the **access surface** of the binding
above, on both evaluators. Full table in
`docs/api/12-script-bindings-matrix.md` → "`existingSession` access surface".
The two findings that change how you write a script:

- **`existingSession.keySet()` throws.** The method is present, and the call
  fails with `Access to Java class "java.util.HashMap$KeySet" is prohibited.`
  — the class shutter refuses the returned collection, not the call. Iterate
  with `for…in`, as `requestHeaders` already requires.
- **`existingSession.hasOwnProperty(k)` throws.** The wrapper's prototype is
  not `Object.prototype`, so the method does not exist on it;
  `Object.prototype.hasOwnProperty.call(session, k)` works. This is the
  dangerous one for a local test harness: the idiom passes against any
  hand-rolled plain-object mock and fails only on the tenant, which is exactly
  the failure shape a two-lane harness cannot see by agreeing with itself.
  `packages/rhino-local/`'s mock therefore builds the map with a null prototype
  and throws from `keySet()`.

Also measured: `get()` of an absent key returns `null` (not `undefined`);
`get()` with no argument is an `InternalError` naming
`org.forgerock.openam.scripting.javascript.MapScriptWrapper`, which is how the
wrapper class was identified; and `String(session)` renders JSON-ish on
next-gen but as Java's `AbstractMap.toString` on legacy — the clearest evidence
that the two evaluators hand the script different objects.

## 2026-09-14 — transient state does not survive a callback round trip

A scripted decision node that sends callbacks re-executes from the top when the
client submits them. Measured on a live tenant with one node: a value written
with `nodeState.putShared` is still there on the resumed pass; a value written
with `nodeState.putTransient` reads back `null` and is **absent from
`nodeState.keys()`**.

It is dropped, not promoted into secure state. `nodeState.get` reads
transient → secure → shared, so a promotion would have been visible. The
control — reading a key nobody ever set — returned the same `null`, which is
what makes the transient read a genuine miss rather than an artefact of the
probe.

This is the sharp edge for anything simulating a suspend locally. Carrying
transient state across the round trip is the plausible guess, it is wrong, and
it is invisible: a script that stashes a secret in transient state before
asking the user a question goes green in the mock and loses the secret on the
tenant. `packages/rhino-local/src/harness/step.ts` drops it, and the
discriminating test fails if that is changed.

The same run pinned two smaller things. **`resumedFromSuspend` is `false` on a
callback resume** — it belongs to `action.suspend()`, so it cannot be used to
tell a node's first pass from its later ones; `callbacks.isEmpty()` is the
idiom that works. And an **unanswered `HiddenValueCallback` is submitted
holding its own `id`**, not the value the script sent out, so echoing the
callbacks array back unchanged is not the same as submitting nothing.

Full table and the probe's controls: `docs/api/09-journeys.md` → "What survives
a callback round trip".

## 2026-09-16 — SAML `importEntity` wants base64URL, and says "invalid" for everything

`POST …/realm-config/saml2/remote/?_action=importEntity` takes
`{"standardMetadata": "<base64url of the XML>"}`. The **URL-safe alphabet is
mandatory**: the identical document encoded as standard base64 is rejected with
`400 Invalid standard metadata value in request` — the same message an **empty
body** gets, and the same message a raw XML string gets. Padding is the one
thing that does not matter; base64url with and without `=` both import.

The trap is that the error is indistinguishable across three unrelated causes,
so the obvious debugging move — "my XML must be malformed" — is wrong and
expensive. `docs/api/06-saml.md` carries the four-way encoding table; the
falsifying case is the byte-identical document that 400s in one alphabet and
200s in the other.

Nothing in frodo-lib or fr-config-manager said which alphabet, and the previous
version of `06-saml.md` listed the body shape as an open question ("JSON wrapper
around the XML, or multipart?"). It is a JSON wrapper.

Three smaller contradictions from the same pass:

- **`06-saml.md` said "Always send `Accept-API-Version: protocol=2.1,resource=1.0`".**
  It is optional on this family — a request with no such header at all returns 200. `resource=2.0` returns `404 Resource '' not found`, which reads as a bad
  path rather than a bad version. Corrected in place.
- **A CoT `PUT` that returns 500 has still written the document.** Every
  `500 An error occurred while updating the COT memberships` observed left
  `trustedProviders` exactly as submitted. Treating a 5xx as "nothing happened"
  is wrong here, and the resulting state is precisely the two-sided split that
  file's headline section warns about.
- **`DELETE` on a SAML entity edits every CoT that listed it.** A throwaway CoT
  holding one member came back empty immediately after that entity was deleted,
  with no CoT write of ours in between. Any undo of an entity delete has to
  restore CoT documents too.

## 2026-09-16 — a SAML signing certificate is not in the SAML entity

`serviceProvider.assertionContent.signingAndEncryption.secretIdAndAlgorithms`
reads `{}` on every live entity, and the metadata export still carries a
certificate — which makes it look as though the cert is hidden somewhere unseen.
It is not hidden: the entity holds at most a **label identifier**
(`secretIdIdentifier`), and the key lives in AM's secret store under
`am.applications.federation.entity.providers.saml2.<identifier>.{signing,encryption,mtls}`.
Unset, AM falls back to
`am.default.applications.federation.entity.providers.saml2.{sp,idp}.…`.

Measured rather than read: setting `secretIdIdentifier` to a made-up string on a
throwaway SP made exactly those three labels appear in the realm's
secret-mapping schema enum (`docs/api/15-secret-mappings.md`), and deleting the
entity removed them again.

The consequence for tooling is a routing one: **rotating a SAML signing key is
an ESV secret-mapping operation, not a SAML one.** A "SAML certificate" command
that only touches `realm-config/saml2` cannot work.

## 2026-09-16 — the schema's own help text is wrong about mapping cleanup

The SAML2 entity schema describes `secretIdIdentifier` with: _"When the secret
label identifier for a given role is modified, the corresponding mapping is
removed if it isn't referenced by other entities."_ Over REST it is not.

Measured on a throwaway hosted SP in the sandbox `bravo`, with only one entity
referencing the identifier — the case the sentence is explicitly about:
repointing the entity from `aicrot1` to `aicrot2` left
`…saml2.aicrot1.signing` listed by `GET STORE/mappings?_queryFilter=true`, and
so did deleting the entity outright. Only the **labels** disappear (from the
schema `enum`); the mapping rows stay.

Two things follow, both in `docs/api/15-secret-mappings.md`:

- Rotation tooling has to delete the mapping itself, and has to do it **before**
  the identifier changes or the entity goes.
- `aic secretmap remove` used to refuse orphans for the same reason: it gated on
  the enum the entity's removal had just emptied. It now keys off whether the
  mapping exists. `DELETE STORE/mappings/{label}` always worked — the refusal
  was an `aic` defect, not an API one.

Contrast with `DELETE` on a SAML entity, which _does_ silently edit every CoT
that listed it (previous entry): AM cascades into circles of trust and does not
cascade into secret mappings. Neither behaviour is guessable from the other.

## 2026-09-16 — AM's multi-alias key rollover does not exist on AIC

In self-managed AM, a secret mapping may carry several aliases and that is the
documented way to publish a next signing key. On AIC the ESV store refuses it:
`400 Invalid config: Only a single alias per mapping is allowed for this secret
store type` (first seen 2026-06-17 on `alpha`, re-confirmed 2026-09-16 on
`bravo` against a SAML signing label).

The rollover mechanism that _does_ work is **versions of one ESV secret**: AM
publishes a `<KeyDescriptor>` for every ENABLED version of the mapped secret, so
adding a version gives two certificates in the exported metadata and disabling
the old one takes it away again — within seconds, with no tenant restart. Any
guidance transcribed from AM documentation about aliases-as-rotation is wrong
here. Full measurement in `docs/api/06-saml.md`.

## 2026-09-28 — `importEntity` is not create-only after all

`docs/api/06-saml.md` said, from the 2026-09-16 measurement, that SAML
`importEntity` is create-only and that updating a remote entity means `DELETE`
and re-import. That was true of the body we sent. A console HAR capture on
2026-09-28 showed the console sending an extra field, `"updateType":
"UPDATE_CERTIFICATES"`, which updates an existing remote entity in place; a
measuring pass the same day confirmed it and mapped its edges. It replaces the
whole `KeyDescriptor` set of each role it names (encryption included), ignores
all other changes to an existing role, **adds** a role the entity lacks, is not
refused for a hosted entity, and — per AM's own debug log — writes the
existing `cotlist` back unchanged. The only other value found is `CREATE`, the
default; an invalid one is a 400 naming the Java enum
`SAML2MetaUtils.MetadataUpdateType` without listing its values. Full
measurement in `docs/api/06-saml.md`.

## 2026-10-26 — the promotion provisional report is not a diff of the pair

I read `GET /environment/promotion/report/provisional` as "what a promotion
would change now" and told the operator dev and UAT differed by 150 items.
The console said they were in sync, and it was right about every item
sampled: journeys, scripts and ESV secret mappings listed as added or
modified were byte-identical on both tenants. The report is the service's
claim against some baseline that is not the live upper env. Measurement and
the sampled table: `docs/api/23-promotion.md`.

## 2026-11-02 — a managed lifecycle hook cannot ask which event it is

Asked whether a lifecycle script can read its event from context. It cannot:
no `hook`/`event`/`method` binding exists, and the hook attachment is the only
signal. `request`/`context` are plain objects without `getClass`. Measured with
a throwaway type; `onDelete`/`postDelete` are unmeasured. Dumping `context`
leaks the caller's bearer token. Detail: `docs/api/10-managed-objects.md`
("Hook bindings").

## 2026-11-05 — revision-less `PATCH` retries on conflict; a confirmed managed create can still vanish

The four claims below were hypotheses, measured on a sandbox on 2026-11-05
with throwaway managed objects. Tables: `docs/api/10-managed-objects.md`
("Concurrent `PATCH` and hooks") and `pocs/managed-aggregate-cas/RESULTS.md`.

1. A `PATCH` with no revision reads the record, applies the operations, runs
   `onUpdate`, writes conditional on the revision it read, and on conflict
   re-reads and repeats, including `onUpdate`, with no obvious retry bound.
   **Matches.** No lost append through 200 concurrent writers, no `412`, no 5xx.
   `onUpdate` re-ran on every retry (up to 50 times for one request, 1670 runs
   for 100 commits with a side effect inside the hook). Every traced retry saw a
   newer `oldObject`. No bound appeared inside that range. N above 200 was not
   run.
2. A `PATCH` with `If-Match` does not retry. A conflict is `412`. **Matches.**
   The second call with the stale revision was `412` and stored nothing.
3. Relationship fields are stripped before the conditional write and persisted
   afterwards. `postUpdate` runs after that, once per successful write.
   **Matches, with a storage difference the hypothesis does not spell out.**
   `onUpdate` during a link add does not see the link that request is adding,
   mapped or generic, so a derivation from the relationship is stale and which
   subset it sees changes run to run. `postUpdate` ran once per committed parent
   revision, including at 200 writers. An edge `_refProperties` write does not
   run the parent's hooks. On a mapped pair it does move the parent's `_rev`
   (the link lives on the parent's entry); on a generic pair the `_rev` stays
   put. `notify` / `notifySelf` do not add a second, post-persist parent run for
   the link add. The strip itself was not observed; the
   hook timing and the `_rev` split are what was measured.
4. `update` (`PUT`) passes the request's revision straight through, and with no
   revision is an unconditional last-writer-wins. **The no-revision half
   matches.** Concurrent revision-less `PUT`s all returned `200` and kept one or
   two of twenty updates. `PUT` with a revision was not measured, so "passed
   straight through" is still only a hypothesis.

The same day, during install of those throwaway types, three sequential
`aic managed object create` calls each confirmed, and the second type was gone
after the third. Same family as Q14. `replace_managed_confirmed` retries until
its own conditions hold, and object create's only condition is that the new name
is present (`ObjectPresent` in `create_object_request`). A later create whose
read is missing an earlier type can `PUT` a document without it and still return
success. The installer waits until all three names survive three consecutive
reads (`pocs/managed-aggregate-cas/setup.mjs`). This pass did not re-run the
lost-create sequence.

Teardown the same day did not restore `config/repo.ds`. `aic managed
relationship delete alpha_poc_agg.children --remove-mapping` wrote nothing.
`repair::plan_sequence` refuses to remove `alpha_poc_agg.children` because
`config/repo.ds` reads through it from `alpha_poc_child.parent`, and refuses
that reverse end because it is the last mapped property of
`managed/alpha_poc_child`. Removing a mapping another one reads through, and
removing an object's last mapping, are both unmeasured
(`src/managed/repair.rs`). _(2026-11-09: the last-mapping refusal is gone —
the property is removed and the per-type entry kept with no properties, the
measured state of a new entry — so this teardown would now go through, reverse
end first. Removal of a last mapping was measured live the same day: records
stayed readable and creatable, `10-managed-objects.md`.)_ The refusal is judged on the managed document the
delete would write, so both ends already look stale while the live objects are
still there, and the command returns before either write. The three object
deletes then removed the types from `config/managed` and left the two
`genericMapping` entries. The script's compare printed `config equals backup:
false` (leftover type `alpha_poc_sink`) and `genericMapping equals backup:
false` (keys `managed/alpha_poc_agg`, `managed/alpha_poc_child`).

The sink type coming back is the delete-shaped sibling of the lost create
above. `delete_object_request` confirms only `ObjectAbsent` for the name it is
deleting (`src/managed/ops.rs`). The child delete's document still contained
`alpha_poc_sink`. The teardown's read, after the sink delete had printed
success, still listed that type. One more `aic managed object delete
alpha_poc_sink` removed it, and the whole `config/managed` document then
equaled the backup taken before the POC. `genericMapping` still has those two
keys and no others beyond the backup; their only properties are `children` and
`parent`. Both endpoint deletes returned 200, and a later read of each is 404.
No `PUT` of either config document was sent after the script stopped.

The same day's first relationship-notification pass reported that `DELETE` of a
linked child ran the parent's hooks when `notifySelf` was on the parent's
relationship and `notify` was on the child's. The script put `notify` on the
relationship node. A remeasure with the flag there did not run the parent
hooks: not at 6 s, not at 30 s, not with the child's scripts removed. The same
delete with `notify` on the child's `resourceCollection` did run them, mapped
and generic, which is where Ping's relationship-notification page says to put
`notify`
(`docs.pingidentity.com/pingidm/8/objects-guide/relationships-notification.html`).
The first pass's result matches the `resourceCollection` placement, not the
node placement its script wrote. Detail:
`pocs/managed-aggregate-cas/RESULTS.md`, "E21".

The same measurement found two further disagreements with that page, and one
hazard the page does not mention.

Putting `notifyRelationships` on a relationship property and naming that same
property (`parent` set to `["parent"]`) made `GET` and `POST` of the managed
type return 404, `Resource 'managed/<type>' not found`, while `config/managed`
still listed it. The other type stayed 200. Clearing the property restored
the type on the next read. The page's examples name a different relationship
(`attributes` names `roles`; `assignments` names `members`). They do not say
that naming itself removes the resource.

The page's `notifyRelationships` example is a property of the object. Setting
the array on the managed object itself stored it and did not notify the other
side, for a plain field change or a link change, with and without the
`notify` flags.

The page says relationship auditing is independent of `notify` and
`notifySelf`. A fetch of the caller's transaction for an edge patch contained
`relationshipUpdated` when `NOTIFY=1` was on the relationship node, and no
activity events when the flags were off. An audit under an id that does not
start with the caller's id was not searched for, so this is not a proof the
audit was skipped.

**2026-11-05 — concurrent edge patches on a mapped relationship drop edges.**
Ten concurrent `PATCH`es of `_refProperties` on ten different edges of one
mapped parent lost edges on every repetition (two to six), with `notify` /
`notifySelf` on the relationship node, with those flags off, and with
`notify` on `resourceCollection`. The generic pair, written the same way,
kept all ten edges in both flag states. The same ten mapped patches sent one
at a time kept every edge, and two concurrent mapped patches kept both. The
404 names an edge id that both sides listed immediately before the burst. The
child record stays. The edge is gone from the parent and from the child, and
is still gone about 30 s later. The 404 transaction has an access event and
no activity write: no `DELETE`, no relationship-removed event. `idm-core` in
the window had no `ERROR` line. Nothing in Ping's relationship-notification
page describes this. Detail: `pocs/managed-aggregate-cas/RESULTS.md`, "E21
`cas` repeated".

### Closed: removing the empty per-type `repo.ds` entry of an existing type (2026-11-10)

Measured live 2026-11-10 (`10-managed-objects.md`, "2026-11-10 — removing the
empty per-type `repo.ds` entry of an **existing** type"): records written while
the type was mapped stayed readable by id and by query, and new records stayed
creatable, immediately and after ~65 s. `relationship repair <object>
--empty-entry` therefore accepts an existing type, but only an entry equal to
the layout `aic` generates (`storage::generated_entry`); a custom `dnTemplate`,
`jsonAttribute`, object classes, matching rule or any extra field is refused by
name, because it was not measured. Also refused: an entry that maps a property,
and one another mapping names as a `resourcePath`.

## 2026-11-10 — two rows of the legacy access-token list were wrong

`docs/api/12-script-bindings-matrix.md`'s 2026-08-27 legacy
access-token-modification sweep said `addExtraJsonData` works and that
`getAct`, `getMayAct`, `getPermissions`, `getConfirmationKey` and
`getField("<unset>")` return `null`. The
rhino-local token-context probes (a stateless `client_credentials` token on a
throwaway client, results read back from the token's `aicprobe` claim) found:

- `accessToken.addExtraJsonData("<k>", "<json string>")` throws `Can't find
method …StatelessAccessToken.addExtraJsonData(string,string).` The earlier
  row never recorded which argument types it called with, so it may have used
  another overload; `(string, string)` is the refused shape.
- `getAct()`, `getMayAct()`, `getPermissions()`, `getConfirmationKey()` and
  `getField` of an unset key are
  objects: `typeof` is `object`, `String(v)` is `null` and `v.size()` is `0`.
  A script testing `=== null` gets `false`.

Both rows are corrected in place; the probe scripts and captures are
`packages/rhino-local/test/fixtures/oauth2-atm/setters.*` and `surface.*`.

## 2026-11-10 — validate scope widens the grant, and legacy binds the scope sets

Two claims about the validate scope context did not survive the rhino-local
probes (a stateless `client_credentials` client in `alpha`, both engines;
method and captures in `docs/api/12-script-bindings-matrix.md`, "OAuth2
validate scope on both engines"):

- **AM grants exactly the list `validateAccessTokenScope()` returns.** It does
  not intersect it with the request. Returning `zzemuc5-c` beside the two
  requested scopes granted all three, and returning `zzemuc5-nope`, which the
  client does not hold, granted that too. `docs/api/12`'s 2026-07-29 note
  ("did **not** widen the grant … AM appears to intersect") was a
  `client_credentials` grant as well, so the grant type does not explain the
  difference; what did is not identified. `docs/api/22-token-exchange.md` says
  the same of the token-exchange and `password` grants, where it was not
  re-measured. Both notes now point here. Until one of those grants is
  re-measured, treat a validate scope script as able to widen any grant, and
  write it to return only scopes it means to issue.
- **Legacy `OAUTH2_VALIDATE_SCOPE` is not bindingless.** `docs/api/13` lists it
  among the contexts whose descriptor has 0 bindings, which is true of the
  descriptor. At runtime it binds `requestedScopes` (a `java.util.HashSet`),
  `allowedScopes` and `defaultScopes` (`java.util.TreeSet`s), `logger`,
  `realm`, `scriptName` and `systemEnv`, and its invalid-scope denial is
  `throw new org.forgerock.oauth2.core.exceptions.InvalidScopeException(msg)`
  (`400`, `msg` verbatim).

## 2026-11-10 — legacy may-act accepts a JsonValue, and the claim's nulls differ

Three claims about the may-act context did not survive the rhino-local probes
(a stateless `client_credentials` client in `alpha`, both engines; method and
captures in `docs/api/12-script-bindings-matrix.md`, "OAuth2 may act on both
engines"):

- **A plain object is what fails on legacy, not the context.** `docs/api/22`
  and `docs/api/04` say the same JS body on `OAUTH2_MAY_ACT` is HTTP 500
  because Rhino will not coerce an object literal into the map `setMayAct`
  wants. That call does fail, with `Error running may_act script`.
  `token.setMayAct(new org.forgerock.json.JsonValue(linkedHashMap))` is
  accepted, and the issued `may_act` is that map. `new JsonValue(null)`
  writes JSON null; `new JsonValue("…")` writes that string. Both notes now
  point here.
- **JSON null and a missing claim are different, and the engines disagree
  about `setMayAct(null)`.** Next-gen `token.setMayAct(null)` issues
  `"may_act": null`. Legacy `token.setMayAct(null)` leaves the claim out of
  the token. `getMayAct()` is JS `null` in both of the next-gen states, and
  a null JsonValue (`size()` `0`, not `=== null`) in both of the legacy
  states. A case that treats "no call" and "called with null" as the same
  assertion is wrong on one engine.
- **Legacy `OAUTH2_MAY_ACT` is not bindingless, and the next-gen token is
  exactly the descriptor's five methods.** `docs/api/13` lists the legacy id
  among the contexts whose descriptor has 0 bindings, which is true of the
  descriptor. At runtime it binds `token`, `scopes`, `identity`,
  `requestProperties`, `clientProperties`, `logger`, `realm`, `scriptName`,
  `systemEnv` and `session`. The next-gen descriptor's `getField`, `getAct`,
  `getMayAct`, `setAct` and `setMayAct` are the methods that exist:
  `typeof token.setField` and `typeof token.toString` are `undefined`.
  `requestProperties.requestParams` values are JS strings on next-gen
  (`grant_type[0] === "client_credentials"`), not the `JavaString` the
  generated types describe.

## 2026-11-11 — a library's scope is the caller's common bindings, not the caller's context

A `LIBRARY` script required from five next-gen callers (decision node, token
modification, validate scope, may-act, evaluate scope) sees one set of
bindings. The caller's context bindings do not leak. Two earlier notes do not
survive that probe (`docs/api/12-script-bindings-matrix.md`, "Library scope
when required"):

- **`cacheManager` and `idRepository` are not in library scope.** The
  2026-07-29 token-mod note assumed `logger`, `secrets`, `utils`,
  `systemEnv`, `cacheManager` and `idRepository` were available because they
  had not been probed. The first four are bound. `cacheManager` and
  `idRepository` are not: `typeof eval(name)` throws. `nodeState` and
  `accessToken` are unbound too, which that note had only as a typing
  decision for the decision-node globals.
- **`emailService`, `jwtAssertion`, `jwtValidator` and `policy` are present,**
  and none of them is in the 11-name library metadata. No method on them was
  called.
- **`new java.util.HashSet()` follows the caller.** A library required from a
  decision node can construct one. The same library required from each of the
  four OAuth callers cannot. `docs/api/12`'s "`LIBRARY` reaches `HashSet` and
  `ArrayList`" row is the decision-node caller. `ArrayList` was not re-probed
  from an OAuth caller. The class shutter is the caller's, not a property of
  the library.
- **A nested `require()` does not get its own `scriptName`.** `scriptName` and
  `logger.getName()` inside the inner library are the top-level caller's.

## 2026-12-27 — `openidm.query` takes a fields array, and a sync detail says `SUCCESSFUL`

- `docs/api/24-idm-script-runtime.md` said an array of fields as the third
  argument of `openidm.query` was refused. It is accepted from IDM scripts and
  from next-gen AM scripts, and selects the fields. The row is corrected.
- A failing implicit sync does not fail the write that caused it. Only the
  source's `onSync` hook sees the failure (`docs/api/16-sync-mappings.md`).
- `recon`'s `reconById` with `waitForCompletion` answers `state: "SUCCESS"` even
  when the record failed, so a script cannot use that state to tell.

## 2026-12-29 — `!(x gt …)` leaves out users who have no `x`

- On `alpha_user` and `bravo_user`, a negated ordering does not match a record
  with no value for the property, while a negated `eq`, `co`, `sw` or `pr` does.
  A type under `managed/*` matches in every case. It is only the `!` directly on
  the comparison: `!(x gt … or false)` matches the record. The table is in
  `docs/api/10-managed-objects.md`, "Negating a comparison on an absent value".
- Every user date attribute filters by instant with all five comparison
  operators. The 2026-11-06 notes covered only two of them, with `eq`, `gt` and
  `lt`.

## 2026-12-29 — a pinned client's `goto` keeps `oauthObjectKey`, and its id token has no `acr`

- The 2026-09-03 note that resending `oauthObjectKey` returns no code did not
  repeat. In the query, the body or both, it changes nothing
  (`docs/api/05-oauth2-oidc.md`, "Driving a tree-pinned client headlessly").
- The transaction does not hold on to the request it was started for: the
  approved `TxId` gives a code for a changed `scope`.
- An id token from a client with a `treeName` has no `acr` unless the client has
  `defaultAcrValues`.
- A `defaultAcrValues` entry that `loaMapping` maps to `[Empty]` sends every
  `authorize` to the login page for a journey called `[Empty]`.

## 2026-12-29 — one broken AM script entry takes down every script in its realm

Seen on the sandbox's `alpha` realm.

**Symptom.** Every `/am/json{realm-path}/scripts` request answers `500` with an
empty message: the list, any id, an id that does not exist, `PUT` and `DELETE`.
Every scripted node in the realm fails. `bravo`, journeys, OAuth2 clients and
IDM keep working.

**How to recognise it.** `am-core` has these two errors for each failed request:

```text
Sub-config '<script-id>' of type 'ScriptConfigurations' in realm '/alpha' returned null (possible stale name list or corrupt config entry)
java.lang.NullPointerException
```

The first names the script that is broken.

**Likely cause.** Two probes were creating and deleting scripts in the realm at
the same time, one of them from four threads. The broken id was one of theirs.
Which request did it is not known, and it was not reproduced on purpose.

**What did not help.** Deleting the script three times and writing it back once,
all `500`.

**What cleared it.** A tenant restart, then waiting:

1. `POST /environment/startup?_action=restart` at 06:34:43Z.
2. `GET /environment/startup` said `ready` at 06:37:46Z. Scripts still answered
   `500`, with the same log entry, until at least 06:37:56Z.
3. A few minutes later the list answered `200` twelve times out of twelve, the
   broken id was a plain `404`, and the other scripts could be read and deleted.

So `ready` is not the end of it: check the script list again some minutes later
before deciding that a restart failed. The broken script was gone afterwards, so
restore it from the local copy if it was wanted.

**Avoid it.** Create and delete AM scripts one request at a time in a realm.
