/** What a journey or OAuth2 script asks of the host while it runs: `openidm`, `idRepository` and `httpClient`. */
import { EmulationFailure, emulationFailure } from "../emulation.ts";
import { isDocument } from "../idm/document.ts";
import type { IdmEmulator } from "../idm/emulator.ts";
import type { IdentityDates } from "../idm/managed.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { HostCall, JsonValue } from "../protocol.ts";
import { HostCallError } from "../host-error.ts";
import type { HttpMock } from "./types.ts";
const IDENTITY_SOURCE = "docs/api/14-am-identity-attributes.md (idRepository in a journey, 2026-12-27)";
const HTTP_BODY_SOURCE =
  "docs/api/12-script-bindings-matrix.md (httpClient.send body serialization; §4 string escaping, 2026-11-04)";

export type HostCallsOptions = {
  realm: string;
  idm: IdmEmulator;
  evidence: Evidence;
  missing: (name: string) => never;
  http: HttpMock | undefined;
  idmIds: Parameters<IdmEmulator["withIds"]>[0];
};
export class HostCalls {
  private readonly realm: string;
  private readonly idm: IdmEmulator;
  private readonly evidence: Evidence;
  private readonly missing: (name: string) => never;
  private readonly http: HttpMock | undefined;
  private readonly idmIds: HostCallsOptions["idmIds"];
  constructor({ realm, idm, evidence, missing, http, idmIds }: HostCallsOptions) {
    this.realm = realm;
    this.idm = idm;
    this.evidence = evidence;
    this.missing = missing;
    this.http = http;
    this.idmIds = idmIds;
  }

  private checkHostValue(value: JsonValue): void {
    try {
      JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)))
          this.missing("AM host non-finite or negative-zero result");
        if (["undefined", "function", "symbol", "bigint"].includes(typeof item))
          this.missing("AM host non-JSON result");
        return item;
      });
    } catch (error) {
      if (emulationFailure(error)) throw error;
      throw new EmulationFailure({
        kind: "protocol",
        message: "AM host result is not JSON serializable",
      });
    }
  }

  /** `idRepository.getIdentity` reads and stores the user's record, without IDM. */
  private async identityCall([verb, id, changes, dates]: JsonValue[]): Promise<JsonValue> {
    const users = `managed/${this.realm}_user`;
    if (typeof id !== "string") this.missing("idRepository identity id");
    if (verb === "read") {
      this.evidence.measured("idRepository.getIdentity finds a user by _id only, and reads the record as it now stands", IDENTITY_SOURCE);
      return this.idm.readIdentity(users, id);
    }
    if (verb === "dates") return this.idm.identityDates(users, id);
    if (!isDocument(changes) || !isDocument(dates)) this.missing("idRepository store changes");
    this.evidence.measured("an identity's store() writes the IDM record's properties at once and moves its _rev", IDENTITY_SOURCE);
    this.evidence.assumed("an identity's store() runs no IDM policy, hook or sync mapping: AM writes the directory entry itself");
    await this.idm.storeIdentity(users, id, changes, dates as IdentityDates);
    return null;
  }

  /** Answers one call of a script. */
  async answer(call: HostCall): Promise<JsonValue> {
    if (call.method === "identity") return this.identityCall(call.args);
    if (call.method !== "http") {
      try {
        // Script host calls arrive from the runner, outside the request's context.
        const result = await this.idm.withIds(this.idmIds, () => this.idm.onCall(call, true));
        this.checkHostValue(result);
        return result;
      } catch (error) {
        if (error instanceof HostCallError)
          this.evidence.assumed(
            "AM openidm errors use a JavaException-named JS adapter with string code and JSON detail",
          );
        throw error;
      }
    }
    const [url, options, wire] = call.args;
    if (
      typeof url !== "string" ||
      !isDocument(options) ||
      !isDocument(wire) ||
      !Array.isArray(wire.assumed) ||
      wire.assumed.some((reason) => typeof reason !== "string") ||
      !(wire.body === undefined || typeof wire.body === "string")
    )
      this.missing("httpClient request shape");
    if (!this.http) this.missing(`unmocked httpClient.send: ${url}`);
    this.evidence.assumed(
      "httpClient response is supplied by the test mock; get/json/text wrappers reuse AM binding shapes",
    );
    // Java names each way this request leaves the measured shape; only a request inside it
    // (an object body sent as application/json, strings in the classes doc 12 §4 sampled) gets
    // the measured label.
    if (wire.assumed.length === 0)
      this.evidence.measured(
        'httpClient body text: an object body sent as Content-Type: application/json renders JS numbers as Java doubles (1 is 1.0) and undefined as null, and escapes strings and keys as measured (in printable ASCII only " and \\; other BMP raw; \\n, \\t short; other controls, astral and lone high surrogates as upper-case \\u escapes); no body key is empty',
        HTTP_BODY_SOURCE,
      );
    for (const reason of wire.assumed as string[]) this.evidence.assumed(reason);
    let response: Awaited<ReturnType<HttpMock>>;
    try {
      response = await this.http(url, options, {
        bodyText: wire.body ?? "",
        ...(typeof wire.contentType === "string" ? { contentType: wire.contentType } : {}),
      });
    } catch (error) {
      throw new EmulationFailure(
        emulationFailure(error) ?? {
          kind: "internal",
          message: `journey HTTP mock failed: ${String(error)}`,
        },
      );
    }
    if (response && "failure" in response) {
      const { failure } = response;
      const host = new URL(url).hostname;
      const tail =
        failure.kind === "refused"
          ? "java.net.ConnectException: Connection refused (connect failed)"
          : failure.kind === "unknown-host"
            ? `java.net.UnknownHostException: ${host}: Name or service not known`
            : failure.kind === "connect-timeout" &&
                typeof failure.address === "string" &&
                Number.isInteger(failure.port)
              ? `java.net.ConnectException: Timeout connecting to [/${failure.address}:${failure.port}]`
              : undefined;
      if (tail === undefined) this.missing(`httpClient mock failure: ${url}`);
      const result = { failure: tail };
      this.checkHostValue(result);
      return result;
    }
    if (
      !response ||
      !Number.isInteger(response.status) ||
      response.status < 100 ||
      response.status > 599
    )
      this.missing(`httpClient mock response: ${url}`);
    const result = {
      status: response.status,
      body: response.body ?? null,
      headers: response.headers ?? {},
    };
    this.checkHostValue(result);
    return result;
  }
}
