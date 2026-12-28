# 18 — Internal roles and IDM authorization

Implemented in: [`src/roles/`](../../src/roles/) (`aic role`).

## Purpose

IDM **internal roles** are the authorization roles that gate `/openidm` routes.
They are what `config/access` rules and `config/authentication` subject mappings
refer to. They are distinct from **managed roles** (`managed/alpha_role`), which
are business roles granted to end users and drive provisioning.

The reason this feature exists: creating a role through the admin console
generates a **random UUID** `_id`, and every reference to that role in
`config/access` and `config/authentication` must use the `_id`, not the `name`.
Referring to it by name silently fails to match. `aic role create <id>` gives
the role an `_id` you chose, so the reference is the name you already know.

## Authentication

Service-account bearer, scope `fr:idm:*`. **Tenant-global — no realm segment**
(`/openidm/internal/role`), like ESVs and IDM config, unlike AM realm-config.
Internal roles are outside realms entirely; a realm is only how a human signs
in.

## Endpoints

`Accept-API-Version: resource=1.0` is sufficient; no protocol version needed.

| Op                        | Method   | Path                                       | Notes                                                                        |
| ------------------------- | -------- | ------------------------------------------ | ---------------------------------------------------------------------------- |
| List                      | `GET`    | `/openidm/internal/role?_queryFilter=true` | Returns `privileges` despite the schema's `returnByDefault: false`.          |
| Read                      | `GET`    | `/openidm/internal/role/{id}`              | A bare read returns everything. `_fields` **projects** — see the trap below. |
| **Create with chosen id** | `PUT`    | `/openidm/internal/role/{id}`              | **201**, `_id` equals the path segment. Neither header required.             |
| Replace                   | `PUT`    | `/openidm/internal/role/{id}`              | 200. **Destructive full replace** — see below.                               |
| Edit name/description     | `PATCH`  | `/openidm/internal/role/{id}`              | Re-read and confirm; preserves privileges.                                   |
| Create with generated id  | `POST`   | `/openidm/internal/role?_action=create`    | 201 with a **random UUID** `_id`. This is what the admin console does.       |
| Delete                    | `DELETE` | `/openidm/internal/role/{id}`              | 200; a follow-up `GET` 404s.                                                 |
| Field schema              | `GET`    | `/openidm/schema/internal/role`            | Titles and types. **One key is wrong** — see the `accessFlags` quirk.        |
| Effective privileges      | `GET`    | `/openidm/privilege/internal/role/{id}`    | What the _calling_ identity may do to that role. Not the role's own privs.   |

## Object shape

```json
{
  "_id": "service-desk",
  "name": "service-desk",
  "description": "Service desk operators",
  "privileges": [
    {
      "name": "Alpha realm - Users",
      "path": "managed/alpha_user",
      "actions": [],
      "permissions": ["VIEW", "UPDATE"],
      "accessFlags": [{ "attribute": "mail", "readOnly": false }]
    }
  ]
}
```

Role-level `name`, `description` and `privileges` are all **optional** — a bare
`{"name": "x"}` creates successfully. `temporalConstraints` and `condition`
exist but are not exercised here.

Reads carry an `_id` and a **`_rev`**. The schema marks both `privileges` and
`authzMembers` `returnByDefault: false`, but only `authzMembers` behaves that
way: `privileges` comes back on a bare single read _and_ on a bare
`_queryFilter=true` list. Do not rely on the flag either way — ask for what you
need.

**`_fields` projects, and that is a trap for read-modify-write.**
`?_fields=privileges` returns `_id`, `_rev` and `privileges` **only** — `name`
and `description` are dropped. Feed that into a `PUT` and you erase them. So an
amend-and-write cycle wants a bare `GET`.

**But the bare read is not writable as-is.** `GET` returns
`temporalConstraints`, and sending it back — even the empty array the read
produced — fails with `403 "Policy validation failed"`, naming that field as
invalid on write. It must be stripped. Isolated 2026-08-10 against a positive
control: strip all of `_id`/`_rev`/`condition`/`temporalConstraints` → 200;
`condition` alone retained → **200**; `temporalConstraints` alone retained →
**403**; `_id` and `_rev` retained in the body → **200**.

So the amend-and-write recipe is: bare `GET`, drop **`temporalConstraints`**,
`PUT` with `If-Match: <_rev>`. `condition`, `_id` and `_rev` may stay in the
body; the revision that counts is the header's.

**Privilege order is not preserved on write.** Replacing one privilege in place
returned the surrounding privileges reordered, which matches the LDAP-backed
store behind `cn=…,ou=roles,ou=internal` treating the list as an unordered
multi-valued attribute. Reads are self-consistent — repeated reads gave the same
order — so displaying what you read is fine, but nothing may depend on position,
and a test asserting privilege order would be testing the backend's whim.

Inside a privilege, **every** one of `name`, `path`, `actions`, `permissions`
and `accessFlags` is mandatory. Omitting any of them, or sending an empty
`accessFlags`, fails with `403 "Policy validation failed"` and a deeply nested
`failedPolicyRequirements` body. `actions` may be an empty array; `accessFlags`
may not. `filter` is optional — present on one live privilege
(`identity-access-manager` → `managed/alpha_organization`) as
`/name eq "Inactive Users to Review"`, and accepted on write.

A privilege whose `permissions` include anything other than `VIEW` also
requires **at least one** `accessFlags[].readOnly: false`. Verified 2026-08-15:
`permissions: ["VIEW","UPDATE"]` with every flag `readOnly: true` → **403**
`PRIVILEGE_AT_LEAST_ONE_ATTRIBUTE_READONLY_FALSE`. The same privilege with
one writable flag → 200. VIEW-only privileges may be all-readOnly (the
sandbox's `my-role` is).

AM validates the contents server-side: a non-existent `path`, an unknown
`permissions` value, and an `attribute` that is not a property of the target
object each produce the same opaque 403. `readOnly` must be a JSON boolean — the
string `"true"` is rejected.

### `PUT` is a destructive full replace

A `PUT` that omits `privileges` **silently empties them** — verified by writing
a privilege, then re-`PUT`ting the role without one and reading back
`privileges: []`. So:

- **create** must refuse an id that already exists, rather than replace it;
- **any privilege edit** must read the whole role, amend it, and write it back
  including `name` and `description`, or those are lost too.

**Internal roles are a verified conditional-write family** (cf. `CLAUDE.md` §5).
`If-Match: <_rev>` with the current revision returns 200, quoted or unquoted;
with a superseded revision it returns **412**; `If-Match: *` returns 200; and a
plain `PUT` with no header also returns 200. Because a full replace is
destructive, an amend-and-write cycle **should** send `If-Match` with the `_rev`
it read, so a concurrent edit fails loudly instead of being overwritten.

### Quirk: the published schema misspells `accessFlags`

`GET /openidm/schema/internal/role` declares the privilege key as
**`accessflags`** (lowercase `f`). The API requires **`accessFlags`**. Sending
the schema's own spelling fails with `403 "Policy validation failed"` and a
`REQUIRED` policy requirement — because the correctly-cased key is then missing.
Trust the API, not the schema. Also logged in
[99-quirks-and-open-questions.md](99-quirks-and-open-questions.md).

## How roles are referenced — and why a missing role is only a warning

Two configs refer to internal roles, **with different shapes**:

| Config                  | Location                                                           | `roles` shape                                                  |
| ----------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| `config/access`         | `configs[].roles`                                                  | **comma-separated string**, e.g. `internal/role/openidm-admin` |
| `config/authentication` | `rsFilter.staticUserMapping[].roles`, `anonymousUserMapping.roles` | **array of strings**                                           |

Anything that writes both must know the difference; a single "add a role" helper
that assumes one shape produces invalid config in the other.

**A referenced role does not have to exist as an `internal/role` object.**
`rsFilter` puts the role strings from a subject mapping straight into the
security context, and `config/access` matches those strings. So a purely
synthetic role can be granted in `config/authentication` and consumed in
`config/access` without ever being created — and per operator experience this is
normal practice, not a mistake.

Consequence for tooling: a role reference that resolves to no `internal/role`
object is **not** an error. Treat a reference as known if it either exists under
`internal/role` **or** appears in a `config/authentication` mapping, and only
**warn** when it appears in neither. That still catches the real footgun —
referring to a UUID-`_id` role by its `name`, which appears in neither place.

On the sandbox, `internal/role/client-a` is exactly the legitimate synthetic case: it
is granted to subject `test_client-b` in `staticUserMapping` and consumed by
the `endpoint/mock-client-a/*` access rule, while `GET /openidm/internal/role/client-a`
404s. Its neighbouring `localUser: "internal/role/client-a"` — where every other entry
uses `internal/user/…` — looks anomalous, but whether it matters has **not**
been established and it is deliberately not called a defect here.

## Links from managed objects

Measured on the sandbox on 2026-12-29: one-way relationships of a throwaway managed type whose
`resourceCollection` is `internal/role`, and the stock `alpha_user.authzRoles` on throwaway users. Every object
was deleted and re-read as 404 afterwards.

A link to a role is written and read like one to a managed object (`docs/api/10-managed-objects.md`,
"Relationships"): in a create, a `PUT`, a `PATCH`, an `onCreate` or `onUpdate` hook, an IDM script, or on the
relationship's own route.

- A role that does not exist is a 400 `The referenced object 'internal/role/<id>', does not exist`. With
  `validate: false` the write is accepted, and unlike a link to a missing managed object, a read shows it.
- `<f>/*` gives the role's `_id`, `name`, `description` and `condition`, and `null` for `privileges` and
  `temporalConstraints`, even though a read of the role itself gives a list for both.
- On `authzRoles`, `authzRoles/*` also gives `_refResourceRev`, and `authzRoles/name` gives only that.
- `authzRoles` is not `returnByDefault`. A read with `_fields=*` leaves it out too.
- Changing a user's `authzRoles` moves the user's `_rev` and not the role's.
- A second link to one role is a 412: `Duplicate relationship specified in relationship collection.` from a
  `PATCH` of the user, and `Managed object '…' has already been assigned relationship 'internal/role/<id>'.` from
  the relationship's own route, although `authzRoles` has no `notifySelf`.
- A query of `managed/alpha_user/<id>/authzRoles` can filter on `_ref`, `_refResourceId`,
  `_refResourceCollection` and the role's `name`.
- In a query of `managed/alpha_user`, `authzRoles pr` finds the users who have a role and `!(authzRoles pr)` the
  others. `authzRoles/_ref eq`, `authzRoles/_refResourceId eq` and `authzRoles/name pr` find nobody. The rule is the
  one for every relationship of a user: `docs/api/10-managed-objects.md`, "Querying by a relationship".
- The role's `authzMembers` lists the users linked through `authzRoles`. It stays empty for one-way links.
- Deleting a role removes the `authzRoles` links to it. A one-way link stays, and still reads as a reference.

The roles seen that nobody created: `openidm-admin`, `openidm-authorized`, `openidm-cert`, `openidm-reg`,
`openidm-tasks-manager` and `platform-provisioning`.

## The policy that consumes these roles lives in its own file

Everything about `config/access` itself — its shape, the optional `actions` key,
the absence of `_rev`, the fact that `configs` is a **disjunction** so an
appended rule can never revoke access, and the scoped bypass that stops `aic`
confirming a rule change empirically — is in
[19-config-access.md](19-config-access.md), together with the live calls that
established it.

Those sections were moved there when `src/access/` was built, with only their
cross-references adjusted — no claim was reworded. What remains in this file is
the _reference_ conventions above — the `_id`-not-`name` rule, the two differing
`roles` shapes, synthetic roles — because they are properties of a role
reference rather than of the policy that consumes it.

### Name and description — PATCH, then a re-read (verified 2026-11-14)

A name or description change is an IDM patch, not a `PUT`. The document is a
JSON array of `{operation, field, value}` objects. The JSON Patch spelling
(`op` / `path`) is **400** `not a valid JSON patch`.

| Call                                                                                                      | Result  | Re-read                                                                                                                  |
| --------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `PATCH` replace `/description`, no `If-Match`                                                             | 200     | New description. `name` unchanged.                                                                                       |
| `PATCH` replace `/name` with `If-Match` of the current `_rev`                                             | 200     | New name. Description unchanged.                                                                                         |
| `PATCH` replace `/name` and `/description` in one document, current `If-Match`, privilege already present | 200     | Both new values. Privilege count and its `userName` flag unchanged. `condition` and `temporalConstraints` still present. |
| `PATCH` replace `/description`, no `If-Match`, privilege present                                          | 200     | New description. Privilege still present.                                                                                |
| `PATCH` with `If-Match` of a revision that is not current                                                 | **412** | Description unchanged.                                                                                                   |
| `PUT` with current `If-Match` and the privilege omitted                                                   | 200     | `privileges: []`. Same destructive replace as 2026-08-10.                                                                |
| `PUT` with a revision that is not current                                                                 | **412** | Description unchanged.                                                                                                   |
| `PUT` with current `If-Match`, `name`, `description`, and `privileges`                                    | 200     | Name and description match the body.                                                                                     |

`aic role edit` sends the patch, with `If-Match` of the revision it read, and
reports `name` and `description` from a following `GET`. The patch response
itself is not the confirmation. The probe role was deleted afterwards; a
following `GET` was **404**.

### System fields on a privilege (verified 2026-11-14)

A managed-object read returns `_id` and `_rev` with no `accessFlags` entry for
either. Measured on `managed/alpha_user` (65 keys on a bare read; underscore
keys `_id`, `_rev`) and `managed/alpha_organization` (bare read underscore keys
`_id`, `_rev`). The caller's `GET /openidm/info/login` roles were
`internal/role/openidm-svcacct` and `internal/role/openidm-authorized`.
`openidm-authorized` and `openidm-admin` both exist and have an empty
`privileges` array; `openidm-svcacct` is not an `internal/role` object (404).
So those two fields are not coming from an accessFlags entry on the caller's
roles.

`_id` is a schema property on 8 of the sandbox's 29 managed objects and absent
from the other 21. On `alpha_user` the property is `type: string`,
`viewable: false`, `userEditable: false`, `searchable: false`. A privilege
flag `{attribute: "_id", readOnly: true}` on `managed/alpha_user` was **200**
and the re-read stored it, including a privilege whose only flag was `_id`.
The same flag on `managed/alpha_organization` (schema does not declare `_id`)
was **403** `INVALID_ACCESS_FLAG_ATTRIBUTE`, and the previous privilege was
unchanged. The flag is not what puts `_id` on a read.

`_fields=_id,_rev,_meta` on one `alpha_user` returned all three. The `_meta`
value was an object with keys `_ref`, `_refProperties`,
`_refResourceCollection`, `_refResourceId`. A bare read did not include
`_meta`. An accessFlags entry for `_meta` on `managed/alpha_user` was **200**
for both `readOnly: true` and `readOnly: false`, and the re-read stored each.
The same entry on `managed/alpha_organization` was **403**
`INVALID_ACCESS_FLAG_ATTRIBUTE`. It is not honoured on every object, so
`aic role privilege add` does not send it.

Explicit flags IDM rejected on `managed/alpha_user` (403
`INVALID_ACCESS_FLAG_ATTRIBUTE`, privilege unchanged on the re-read): `_rev`,
`_ref`, `_refProperties`, `_relationship`, `_notification`, `_parent`,
`_schema`.

`aic role privilege add` refuses `_id`, `_rev`, those rejected names, and
`_meta` before the write. The `_id` refusal says IDM returns the field with
no accessFlags entry. Any other name is still checked against
`schema.properties`.

## Open questions

- **Are `permissions` values enumerable from an API?** The role schema exposes
  no enum. `VIEW`, `CREATE`, `UPDATE`, `DELETE` and `ACTION` are the keys
  returned by `GET /openidm/privilege/internal/role/{id}`, but that is an
  inference from a different endpoint's response shape, not a published list.

## Verified against

- Tenant: `<your-tenant>.forgeblocks.com` (sandbox), no realm segment
- Date: 2026-08-10
- Verified by the author of this file, from live calls made while writing it —
  not transcribed from a task prompt or a neighbouring doc.
- Calls:
  - `GET /openidm/internal/role?_queryFilter=true&_fields=name,description` →
    200, 8 roles. Six built-ins have `_id == name`; two console-created ones
    (`identity-access-manager`, `my-role`) have UUID `_id`s.
  - `PUT /openidm/internal/role/test_aic_chosen` with
    `{"name":…,"description":…}` → **201**, `_id: "test_aic_chosen"`. Re-`PUT`
    with a privilege → 200. Third `PUT` without `privileges` → 200 and a
    read-back of `privileges: []`, establishing the destructive replace.
    `DELETE` → 200, follow-up `GET` → 404.
  - A privilege-field matrix, each batch run with a **positive control** that
    returned 201: omitting `actions`, privilege `name`, `permissions`, or
    `accessFlags` → 403; `accessFlags: []` → 403; `readOnly: "true"` → 403;
    `permissions: ["FLY"]` → 403; `attribute: "nope_not_real"` → 403;
    `path: "managed/nope_not_real"` → 403. Role-level `description` omitted →
    201, and no `privileges` at all → 201.
  - Conditional writes, each with the `_rev` re-read immediately beforehand (a
    first attempt was invalidated by the control `PUT` bumping the revision
    under it): `If-Match: <current>` → 200, quoted form → 200,
    `If-Match: <superseded>` → **412**, `If-Match: *` → 200, plain `PUT` → 200.
  - Field projection on one role: bare `GET` and `_fields=*` both return `_id`,
    `_rev`, `name`, `description`, `privileges`, `condition`,
    `temporalConstraints`; `_fields=privileges` returns only `_id`, `_rev`,
    `privileges`. A bare `_queryFilter=true` list row carries the same set, i.e.
    `privileges` is returned despite `returnByDefault: false`, while
    `authzMembers` is not.
  - `GET /openidm/schema/internal/role` → 200, declaring `accessflags`; a `PUT`
    using that spelling → 403 `REQUIRED`, with the role absent afterwards (404),
    confirming rejection rather than silent field loss.
  - `GET /openidm/config/access` → 200 plus an append-and-restore cycle; that
    bullet now lives with the section it supports, in
    [19-config-access.md](19-config-access.md).
  - `GET /openidm/config/authentication` → 200, `{_id, rsFilter}`;
    `staticUserMapping` role arrays inspected. `GET /openidm/internal/role/client-a` →
    404 while being referenced by both configs.
  - All `test_*` probe roles deleted; a final list confirmed 8 roles and no
    `test_` remnants. `config/access` left byte-identical to its original.
- **`config/access` evaluation order** and **bypass scoping** — two further live
  runs on 2026-08-10, whose calls are recorded in full in
  [19-config-access.md](19-config-access.md) alongside the sections they
  establish. The one finding of theirs that belongs to _this_ file is that
  `PUT /openidm/internal/role/{new-id}` → 201 and
  `GET /openidm/internal/role?_queryFilter=true` → 200 for a bearer that no
  `config/access` rule grants either operation.

### Chosen-id create, filter, If-Match, write-flag policy — 2026-08-15

- `PUT /openidm/internal/role/Terraform_role_probe` with a single VIEW
  privilege, `filter`, and `Accept-API-Version: resource=1.0` → **201**,
  `_id` equals the path. Re-GET keeps `filter`. `If-Match: <current>`
  update that adds UPDATE plus one `readOnly: false` flag → **200** and a
  new `_rev`. `If-Match: <superseded>` → **412**.
- PUT of a bare GET body (including `temporalConstraints: []`) → **403**.
  PUT omitting `privileges` → 200 and `privileges: []`. DELETE → 200,
  follow-up GET → 404. No `Terraform_` leftover. List without
  `Accept-API-Version` still 200 (8 roles).
- Privilege keys observed on the two console-created roles: `name`, `path`,
  `actions`, `permissions`, `accessFlags`, and (on one) `filter`. Role-level
  keys remain `_id`, `_rev`, `name`, `description`, `privileges`,
  `condition` (null), `temporalConstraints` (`[]`).
- Date: 2026-12-29 — links from managed objects, sandbox, a throwaway managed type, role and users, deleted
  afterwards.
