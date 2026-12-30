import { EmulationFailure } from "../emulation.ts";
/** CREST response and host error projection; throw policy is context-dependent. */
import type { HostCause, JobResponse, JsonValue } from "../protocol.ts";
import { HostCallError } from "../host-error.ts";
import type { Evidence } from "./provenance.ts";
import { isDocument } from "./document.ts";
import type { Document } from "./types.ts";

/** The HTTP error serializer escapes strings, including nested detail members. */
export function escapeError(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    const entities: Record<string, string> = {
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&#34;", "'": "&#39;",
      "=": "&#61;", "`": "&#96;", "@": "&#64;", "+": "&#43;",
    };
    return value.replace(/[&<>"'=`@+]/g, (character) => entities[character] ?? character);
  }
  if (Array.isArray(value)) return value.map(escapeError);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, escapeError(child)]));
  return value;
}

/** CREST's reason phrase per status; the script tester's runtime.cjs holds the same table (`__rhinoLocalCrestReasons`). */
export const reasons: Record<number, string> = {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 409: "Conflict", 412: "Precondition Failed",
  500: "Internal Server Error", 501: "Not Implemented", 503: "Service Unavailable",
};
const classes: Record<number, string> = {
  400: "BadRequestException", 401: "PermanentException", 403: "ForbiddenException",
  404: "NotFoundException", 405: "PermanentException", 409: "ConflictException", 410: "PermanentException",
  412: "PreconditionFailedException", 500: "InternalServerErrorException",
  501: "NotSupportedException", 502: "PermanentException", 503: "ServiceUnavailableException", 504: "RetryableException",
};

/** Measured 2026-12-30 for each status listed, and for 200, 418 and 429, which have no class of their own. */
const className = (status: number): string => `org.forgerock.json.resource.${classes[status] ?? "UncategorizedException"}`;

export class IdmError extends Error {
  readonly status: number;
  readonly body: Document;
  readonly rawBody?: string;
  readonly escapeHttp: boolean;
  readonly assumption: string | undefined;
  /** The class a script sees, where it is not the status's own. */
  readonly javaClass: string | undefined;
  /** What a script's `getCause()` gives; undefined where it was not measured, which faults. */
  javaCause: HostCause | null | undefined;
  /** The empty detail stands for none: an endpoint's throw without one (see HostError). */
  noDetail = false;

  constructor(status: number, message: string, detail?: JsonValue, rawBody?: string, escapeHttp = false, assumption?: string, javaClass?: string) {
    super(message);
    this.javaClass = javaClass;
    this.status = status;
    this.escapeHttp = escapeHttp;
    this.assumption = assumption;
    this.body = { code: status, reason: reasons[status] ?? "Resource Exception", message,
      ...(detail === undefined ? {} : { detail }) };
    if (rawBody !== undefined) this.rawBody = rawBody;
  }

  /** Says which exception a script's `getCause()` gives, or null for none (docs/api/24, 2026-12-29). */
  causedBy(cause: HostCause | null): this {
    this.javaCause = cause;
    return this;
  }

  /** One with no detail carries a Java null (`String(getDetail())` is "null"), measured on 400, 404, 412, 500 and 501. */
  host(): HostCallError {
    return new HostCallError({
      class: this.javaClass ?? className(this.status),
      message: this.message, code: this.status, reason: String(this.body.reason),
      detail: this.body.detail ?? null,
      ...(this.noDetail && { noDetail: true as const }),
      ...(this.javaCause === undefined ? {} : { cause: this.javaCause }),
    });
  }
}

/** The directory's own error behind a record that is missing, taken or changed: it repeats the message, and prints without its class. */
export function directoryCause(name: "EntryNotFound" | "AssertionFailure" | "ConstraintViolation", message: string): HostCause {
  return { class: `org.forgerock.opendj.ldap.${name}Exception`, message, text: message, cause: null };
}

/** A JSON value as Java prints the maps and lists that hold it. */
function printed(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(printed).join(", ")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).map(([key, child]) => `${key}=${printed(child)}`).join(", ")}}`;
  return String(value);
}

/** What a create refused by policy wraps: the policy script's throw. */
export function policyCause(message: string, detail: JsonValue): HostCause {
  const thrown = "[object Object] (/opt/openidm/bin/defaults/script/policyFilter.js#69)", type = "org.mozilla.javascript.JavaScriptException";
  const wrapper = "org.forgerock.openidm.script.ScriptThrownException", text = `${wrapper}: [object Object] ${printed({ code: 403, detail, message })}`;
  return { class: wrapper, message: "[object Object]", text, cause: { class: type, message: thrown, text: `${type}: ${thrown}`, cause: null } };
}

export function invalidInput(message: string): IdmError {
  return new IdmError(400, message, undefined, undefined, false, "invalid request shape uses local 400 status and diagnostic");
}

/**
 * `id`, when given, is the harness-fault id the tally ranks this refusal under (E19); the cause then
 * reads `<id>: <behavior>`, as the AM runner's does, so `expectHarnessFault(id)` matches it.
 */
export function missing(evidence: Evidence, behavior: string, id?: string): never {
  const cause = id ? `${id}: ${behavior}` : behavior;
  evidence.add("missing", cause);
  throw new EmulationFailure({ kind: "missing", message: `Missing IDM behavior: ${cause}`, missing: [cause],
    ...(id ? { faults: [{ id, message: behavior }] } : {}) });
}

/** Hooks whose throws were read in a caller on 2026-12-30; the others are taken to be alike. */
const READ_HOOKS = ["onCreate", "onRead", "onUpdate", "onDelete", "onValidate", "postCreate", "postUpdate", "postDelete"];
/** Classes read for a `code` or `message` of the wrong type, on 2026-12-30. */
const READ_TYPES = ["code java.lang.String", "message java.lang.Integer"];
const READ_ENDPOINT_TYPES = [...READ_TYPES, "code java.lang.Boolean", ...["lang.Boolean", "lang.Double", "lang.Long", "util.ArrayList", "util.HashMap"].map((name) => `message java.${name}`)];
/** The codes thrown on 2026-12-30. */
const READ_CODES = [0, 200, 299, 400, 401, 403, 404, 405, 409, 410, 412, 418, 429, 500, 501, 502, 503, 504];
const THROWS = "docs/api/24-idm-script-runtime.md (What a script throws, 2026-12-30)";

export function scriptError(response: JobResponse, context: string, evidence: Evidence, property?: string): never {
  const thrown = response.thrown;
  const endpoint = context === "endpoint";
  const diagnostic = response.error?.message ?? "Internal Server Error";
  /** `detail`, when the throw has none: an endpoint's error gets `{}` and a hook's gets no detail at all. */
  const failure = (status: number, message: string, detail?: JsonValue, rawBody?: string, javaClass?: string): IdmError => {
    const error = new IdmError(status, message, detail ?? (endpoint ? {} : undefined), rawBody, endpoint, undefined, javaClass);
    error.noDetail = endpoint && (detail ?? null) === null;
    if (thrown?.cause !== undefined) error.causedBy(thrown.cause);
    return error;
  };
  if (endpoint && response.outcome === "compile_error") {
    evidence.measured("endpoint with invalid source is unroutable", "docs/api/11-idm-endpoints.md");
    throw new IdmError(404, "Not Found");
  }
  if (thrown?.kind === "unreadable") missing(evidence, "a thrown value that does not print, such as one that contains itself or a Java object", "idm-exception/unmeasured");
  if (context === "property onValidate") {
    evidence.measured("property onValidate: any throw is a 403 whose message is the thrown value as Java prints it, with no cause", THROWS);
    throw new IdmError(403, thrown?.text ?? `javax.script.ScriptException: ${String(thrown?.message ?? diagnostic)}`).causedBy(null);
  }
  if (property !== undefined) {
    evidence.measured("property onStore and onRetrieve: any throw is a 500 that names the property and the hook", THROWS);
    throw failure(500, `${property} ${context.replace("property ", "")} script encountered exception`);
  }
  if (endpoint || READ_HOOKS.includes(context)) evidence.measured(`${context}: what a throw becomes`, THROWS);
  else evidence.assumed(`${context}: a throw becomes what it does from another hook`);
  const generic = "Internal Server Error";
  if (thrown?.kind === "javaException") {
    if (typeof thrown.code === "number" && thrown.code <= 0) evidence.assumed("a code of 0 or below that a script lets through answers REST with an empty 500, as its own throw does");
    if (typeof thrown.code !== "number") throw failure(500, endpoint ? String(thrown.message) : generic);
    const own = typeof thrown.class === "string" && thrown.class !== className(thrown.code) ? thrown.class : undefined;
    if (own) evidence.assumed("an uncaught exception whose class is not its status's own keeps that class");
    if (isDocument(thrown.detail) && Object.keys(thrown.detail).length === 0) evidence.assumed("an empty detail that a script lets through is held as one a script threw");
    if (thrown.rethrown && thrown.detail !== null && thrown.detail !== undefined) evidence.assumed("a failure with a detail keeps it when a script throws `e.javaException`, as an uncaught one does");
    throw failure(thrown.code, String(thrown.message ?? diagnostic), thrown.detail, undefined, own);
  }
  if (thrown?.kind === "object" || thrown?.kind === "error") {
    const value = isDocument(thrown.value) ? thrown.value : {}, own = value.message, types = thrown.types ?? {};
    const mistyped = types.code !== undefined && typeof thrown.code !== "number" ? ["code", "Number", types.code] as const
      : types.code !== undefined && types.message !== undefined && types.message !== "java.lang.String" ? ["message", "String", types.message] as const : null;
    if (mistyped) {
      const [member, wanted, got] = mistyped;
      if ((endpoint ? READ_ENDPOINT_TYPES : READ_TYPES).includes(`${member} ${got}`)) evidence.measured("a throw whose code or message has the wrong type is a JsonValueException to a calling script", THROWS);
      else evidence.assumed(`${context}: a thrown ${member} of a type no probe threw is a JsonValueException that names ${got}`);
      if (endpoint) evidence.measured("endpoint: a throw whose code or message has the wrong type answers REST with an empty 500", THROWS);
      else evidence.assumed(`${context}: a throw whose code or message has the wrong type answers REST as an endpoint's does`);
      throw new IdmError(500, `/${member}: Expecting a java.lang.${wanted} but got ${got}`, undefined, "", endpoint, undefined, "org.forgerock.json.JsonValueException").causedBy(null);
    }
    if (typeof thrown.code === "number") {
      // AIC takes the member for the exception's own cause: with a string there the caller gets a ClassCastException.
      if (value.cause !== undefined && value.cause !== null) missing(evidence, "a thrown code with a `cause` member, which AIC takes for a Java exception", "idm-exception/unmeasured");
      // Any fraction is dropped (read from an endpoint).
      if (!READ_CODES.includes(thrown.code) || !endpoint && value.code !== thrown.code) evidence.assumed(`${context}: a thrown code no probe threw is handled as the others are`);
      throw failure(thrown.code, typeof own === "string" ? own : endpoint ? String(thrown.message) : generic, thrown.detail);
    }
    if (!endpoint && thrown.detail !== undefined) evidence.assumed(`${context}: a detail thrown without a code is dropped, as an endpoint's is`);
  }
  if (!endpoint && thrown?.value === "") evidence.assumed(`${context}: an empty string no probe threw is handled as the others are`);
  throw failure(500, endpoint ? String(thrown?.message ?? diagnostic) : generic);
}
