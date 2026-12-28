/**
 * The `internal/role` records a managed object can link to (docs/api/18, "Links from managed objects"). They are
 * known for the sake of the links alone: `internal/role` itself is not a resource the emulator serves.
 */
import type { Document, InternalRole } from "./types.ts";

export const INTERNAL_ROLE = "internal/role";
export const INTERNAL_ROLES = "docs/api/18-internal-roles.md (Links from managed objects, 2026-12-29)";
/** The relationship of a role that lists its users, the only one a role has. */
export const ROLE_MEMBERS = "authzMembers";

/** The roles every tenant has, with the descriptions IDM gives them. */
const BUILT_IN: Readonly<Record<string, string>> = {
  "openidm-admin": "Administrative access",
  "openidm-authorized": "Basic minimum user",
  "openidm-cert": "Authenticated via certificate",
  "openidm-reg": "Anonymous access",
  "openidm-tasks-manager": "Allowed to reassign workflow tasks",
  "platform-provisioning": "Platform provisioning access",
};

export class InternalRoles {
  private readonly roles = new Map<string, Document>();
  /** Whether the caller listed the roles its tenant adds to the built-in ones, so that one that is not here does not exist. */
  readonly complete: boolean;

  constructor(supplied: readonly InternalRole[] | undefined) {
    this.complete = supplied !== undefined;
    for (const [_id, description] of Object.entries(BUILT_IN)) this.add({ _id, name: _id, description });
    for (const role of supplied ?? []) this.add(role);
  }

  private add({ _id, _rev, name, description, condition }: InternalRole): void {
    this.roles.set(`${INTERNAL_ROLE}/${_id}`, Object.freeze({ _id, _rev: _rev ?? "0", name: name ?? null, description: description ?? null, condition: condition ?? null }));
  }

  /** The fields of its own that a role has, by `internal/role/<id>`. */
  get(record: string): Document | undefined { return this.roles.get(record); }
}

export const isInternalRole = (record: string): boolean => record.startsWith(`${INTERNAL_ROLE}/`);
