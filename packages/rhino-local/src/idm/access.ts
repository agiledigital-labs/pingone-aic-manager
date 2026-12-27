/**
 * What an end user's access token may do over REST, by `config/access`.
 *
 * Measured 2026-12-27 with a user's own token against the sandbox's rules (docs/api/19-config-access.md, "An
 * end user's token"). The rules are a disjunction: a request is allowed if any rule grants it. A rule's
 * `customAuthz` is JavaScript over helpers Ping does not publish, so the ones measured are recognised by name,
 * and any other is a harness fault, but only where it would decide the answer.
 */
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "../protocol.ts";
import type { IdmConfig } from "./config.ts";
import { isDocument, own } from "./document.ts";
import { IdmError, missing } from "./errors.ts";
import { header, patchedNames } from "./managed.ts";
import type { Evidence } from "./provenance.ts";
import type { AccessRule, Document, RestRequest } from "./types.ts";

export const ACCESS = "docs/api/19-config-access.md (An end user's token, 2026-12-27)";
/** What every signed-in end user has, whatever their `authzRoles` say. */
const AUTHORIZED = "internal/role/openidm-authorized";
const SCOPE = "fr:idm:*";

/** Who an access token belongs to. */
export type EndUser = {
  /** The `_id` of the user's `managed/<realm>_user` record. */
  readonly user: string;
  /** Default `alpha`. */
  readonly realm?: string;
  /** Default `["fr:idm:*"]`, without which IDM answers 403. */
  readonly scopes?: readonly string[];
  /** The user's `authzRoles` (`internal/role/<id>`), which add to `internal/role/openidm-authorized`. */
  readonly roles?: readonly string[];
  /** Whether the token is past its lifetime. Default: it never is. */
  readonly expired?: () => boolean;
};
type Principal = Required<EndUser> & { readonly component: string; readonly rolesGiven: boolean };

/** The tokens the emulator knows. An `idToken` is one IDM refuses; `revoked` is an access token AM no longer honours. */
export class Tokens {
  private known = new Map<string, Principal | "idToken" | "revoked">();
  inherit(parent: Tokens): void { this.known = new Map(parent.known); }
  add(token: string, holder: EndUser | "idToken" | "revoked"): void {
    if (typeof holder === "string") { this.known.set(token, holder); return; }
    const realm = holder.realm ?? "alpha";
    this.known.set(token, { user: holder.user, realm, scopes: [...holder.scopes ?? [SCOPE]], roles: [...new Set([AUTHORIZED, ...holder.roles ?? []])],
      rolesGiven: holder.roles !== undefined, expired: holder.expired ?? (() => false), component: `managed/${realm}_user` });
  }

  /** The end user whose token the request carries, or undefined for a caller the emulator does not check. */
  holder(request: RestRequest, evidence: Evidence): Principal | undefined {
    const authorization = header(request, "Authorization");
    if (authorization === undefined) return undefined;
    const found = this.known.get(/^bearer\s+(\S+)$/i.exec(authorization.trim())?.[1] ?? "");
    if (found === undefined && this.known.size > 0) {
      evidence.measured("a bearer that is no token, and HTTP Basic, are 401 with an empty body", ACCESS);
      throw new IdmError(401, "", undefined, "");
    }
    if (found === undefined) {
      evidence.assumed("an Authorization header that is not a token this emulator issued is an administrator's, whom config/access does not restrict");
      return undefined;
    }
    if (found === "revoked") missing(evidence, "a request with a revoked access token", "idm-access/revoked-token");
    if (found === "idToken") {
      evidence.measured("an id token is no access token: 401 with an empty body", ACCESS);
      throw new IdmError(401, "", undefined, "");
    }
    if (found.expired()) {
      evidence.measured("an expired access token is 401 with an empty body", ACCESS);
      throw new IdmError(401, "", undefined, "");
    }
    if (!found.scopes.includes(SCOPE)) {
      evidence.measured("a token without fr:idm:* is refused 403 with an empty body", ACCESS);
      throw new IdmError(403, "", undefined, "");
    }
    return found;
  }
}

/** The caller's place in a script's `context`. */
export function security(holder: Principal, evidence: Evidence): Document {
  evidence.assumed("a script sees an end user as context.security {authenticationId, authorization {id, component, roles}}, as it sees a service account; context.oauth2 is not supplied");
  return { authenticationId: holder.user, authorization: { id: holder.user, component: holder.component, roles: [...holder.roles] } };
}

const NOT_A_PATCH = "The request could not be processed because the provided content is not a JSON array of patch operations";
const INVALID_PATCH = "The request could not be processed because the provided content is not a valid JSON patch.";

/** What a PATCH body must be: before anything asks who sent it, unless `?_action=patch` made it one. */
export function checkPatchBody(body: JsonValue | undefined, evidence: Evidence, action?: "user" | "administrator"): void {
  const refuse = (message: string): never => {
    if (action === "administrator") evidence.measured("an administrator's ?_action=patch with a body that is not a list of patch operations is refused 400", ACCESS);
    else if (action) evidence.assumed("?_action=patch checks its body as a PATCH does, but after the access check");
    else evidence.measured("a PATCH body that is not a list of patch operations is refused 400, before the access check", ACCESS);
    throw new IdmError(400, message);
  };
  if (!Array.isArray(body)) return refuse(NOT_A_PATCH);
  for (const op of body) {
    if (!isDocument(op) || typeof op.field !== "string") return refuse(INVALID_PATCH);
    if (!["add", "replace", "remove", "increment", "move", "copy", "transform"].includes(String(op.operation))) return refuse(INVALID_PATCH);
  }
}

type Verdict = "grant" | "deny" | { readonly unknown: string };
type Asked = {
  readonly path: string;
  readonly method: string;
  readonly action: string | undefined;
  readonly body: JsonValue | undefined;
  readonly holder: Principal;
};

const list = (value: string): string[] => value.split(",").map((item) => item.trim()).filter((item) => item !== "");
const glob = (pattern: string, path: string): boolean =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, "\\$&")).join(".*")}$`, "s").test(path);
const within = (patterns: string, path: string): boolean => list(patterns).some((pattern) => glob(pattern, path));
const lists = (names: string, name: string): boolean => list(names).some((one) => one === "*" || one === name);

/** The CREST method a request is, as a rule's `methods` name it. */
function methodOf(request: RestRequest): string {
  const query = request.query ?? {};
  switch (request.method) {
    case "GET": return ["_queryFilter", "_queryId", "_queryExpression"].some((key) => own(query, key) !== undefined) ? "query" : "read";
    case "POST": return query._action === undefined || query._action === "create" ? "create" : "action";
    // Without If-Match a PUT is a create, even of a record that is there.
    case "PUT": return header(request, "If-Match") === undefined ? "create" : "update";
    case "PATCH": return "patch";
    case "DELETE": return "delete";
  }
}

export class Access {
  private readonly config: IdmConfig;
  private readonly evidence: Evidence;
  /** The named properties of a record, as the script a rule runs reads them. */
  private readonly read: (path: string, names: readonly string[]) => Promise<Document>;
  constructor(config: IdmConfig, evidence: Evidence, read: (path: string, names: readonly string[]) => Promise<Document>) {
    this.config = config;
    this.evidence = evidence;
    this.read = read;
  }

  /** Throws the 403 AIC answers where no rule lets the user do this. It comes before routing: a path that is nothing is refused too. */
  async check(request: RestRequest, holder: Principal): Promise<void> {
    const { access } = this.config;
    if (!access) missing(this.evidence, "an end user's request: config/access says what it may do, so pass that document as `access` of IdmConfig", "idm-access/config");
    const path = request.path.replace(/^\/?(?:openidm\/)?/, "").replace(/\/$/, "");
    const action = request.query?._action;
    const asked: Asked = { path, method: methodOf(request), action: typeof action === "string" ? action : undefined, body: request.body, holder };
    let unknown: string | undefined;
    for (const rule of access.configs) {
      const verdict = await this.judge(rule, asked);
      if (verdict === "grant") {
        this.evidence.measured("an end user's request is allowed if any config/access rule grants it", ACCESS);
        return;
      }
      if (verdict !== "deny") unknown ??= verdict.unknown;
    }
    if (unknown !== undefined) missing(this.evidence, `config/access: no rule the emulator can judge allows ${asked.method} ${path}, and one it cannot might: ${unknown}`, "idm-access/custom-authz");
    if (holder.roles.length > 1 && /^(?:managed|internal)\//.test(path))
      missing(this.evidence, `config/access: no rule allows ${asked.method} ${path}, but a role of the user might, by the privileges it holds (delegated administration)`, "idm-access/privileges");
    if (!holder.rolesGiven) this.evidence.assumed("an end user whose token was made without `roles` has no authzRoles");
    this.evidence.measured("an end user's request that no config/access rule grants is 403 Access denied, whether or not the resource exists", ACCESS);
    throw new IdmError(403, "Access denied");
  }

  private async judge(rule: AccessRule, asked: Asked): Promise<Verdict> {
    if (!within(rule.pattern, asked.path)) return "deny";
    if (!list(rule.roles).some((role) => role === "*" || asked.holder.roles.includes(role))) return "deny";
    if (!lists(rule.methods, asked.method)) return "deny";
    if (rule.excludePatterns !== undefined && within(rule.excludePatterns, asked.path)) {
      this.evidence.assumed("a config/access rule's excludePatterns take paths out of its pattern");
      return "deny";
    }
    if (asked.method === "action") {
      if (rule.actions === undefined) return { unknown: `the rule for ${rule.pattern} grants the method action and has no actions` };
      if (!lists(rule.actions, asked.action ?? "")) return "deny";
    }
    return rule.customAuthz === undefined || rule.customAuthz.trim() === "" ? "grant" : this.authorize(rule.customAuthz, asked);
  }

  /** The terms of an expression that only has `&&`. */
  private async authorize(expression: string, asked: Asked): Promise<Verdict> {
    const terms = expression.split("&&");
    const balanced = (term: string): boolean => term.split("(").length === term.split(")").length;
    if (/\|\||\?|;/.test(expression) || !terms.every(balanced)) return { unknown: expression };
    let unknown = false;
    for (const term of terms) {
      const verdict = await this.term(term.trim(), asked);
      if (verdict === false) return "deny";
      if (verdict === undefined) unknown = true;
    }
    return unknown ? { unknown: expression } : "grant";
  }

  /** Whether one term holds, or undefined for one that was not measured. */
  private async term(term: string, asked: Asked): Promise<boolean | undefined> {
    const { holder, path } = asked;
    const record = `${holder.component}/${holder.user}`;
    if (term === "false") return false;
    if (/^ownDataOnly\(\s*\)$/.test(term)) return path === record;
    const fields = /^ownRelationshipCollection\(\s*\[([^\]]*)\]\s*\)$/.exec(term)?.[1];
    if (fields !== undefined) {
      const names = list(fields).map((name) => /^(['"])([^'"]*)\1$/.exec(name)?.[2]);
      return names.includes(undefined) ? undefined : names.some((name) => path === `${record}/${name}`);
    }
    const type = /^onlyEditableManagedObjectProperties\(\s*(['"])([^'"]*)\1\s*,\s*\[\s*\]\s*\)$/.exec(term)?.[2];
    return type === undefined ? undefined : this.editable(type, asked);
  }

  /** Whether everything the request changes is a property its schema calls `userEditable`. */
  private async editable(type: string, asked: Asked): Promise<boolean | undefined> {
    const properties = this.config.managedType(type)?.schema.properties ?? {};
    const allowed = (name: string): boolean => Object.hasOwn(properties, name) && properties[name]?.userEditable === true;
    if (asked.method === "patch" || asked.method === "action" && asked.action === "patch") {
      this.evidence.measured("a user may PATCH a property of their own only where the schema has userEditable: true for it, whatever the value; the rest of a pointer is not looked at", ACCESS);
      return patchedNames(asked.body).every(allowed);
    }
    if (asked.method !== "update" || !isDocument(asked.body)) return undefined;
    // The other terms of a rule may already refuse the path, so what is there to compare with is the user's own record.
    if (asked.path !== `${asked.holder.component}/${asked.holder.user}`) return undefined;
    const names = Object.keys(asked.body).filter((name) => name !== "_rev" && !allowed(name));
    this.evidence.measured("a user may PUT back a property of their own that is not userEditable, but not change it", ACCESS);
    if (names.some((name) => name !== "_id" && !Object.hasOwn(properties, name) && !name.startsWith("_"))) return false;
    if (names.length === 0) return true;
    const current = await this.read(asked.path, names);
    return names.every((name) => isDeepStrictEqual(plain(current[name]), plain((asked.body as Document)[name])));
  }
}

/** Without the null prototypes a config snapshot or the runner gives, which `isDeepStrictEqual` tells apart. */
const plain = (value: JsonValue | undefined): JsonValue => structuredClone(value ?? null);
