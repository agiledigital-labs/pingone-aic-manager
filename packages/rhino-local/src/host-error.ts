import { emulationFailure } from "./emulation.ts";
import { decodeProtocol, stringifyProtocol } from "./protocol-values.ts";
import type { HostCause, HostError, JsonValue } from "./protocol.ts";

/** Throw from onCall to expose a CREST-shaped failure to the IDM script. */
export class HostCallError extends Error {
  readonly class: string;
  readonly code: number;
  readonly reason: string | undefined;
  readonly detail: JsonValue;
  /** The empty detail stands for none (see HostError). */
  readonly noDetail: boolean;
  readonly emulation: HostError["emulation"];
  readonly missing: string[] | undefined;
  /** The exception this one wraps; null for none, undefined where that is not known. */
  readonly javaCause: HostCause | null | undefined;
  constructor(error: HostError) {
    super(error.message);
    this.name = "HostCallError";
    this.class = error.class;
    this.code = error.code;
    this.reason = error.reason;
    this.detail = error.detail;
    this.noDetail = error.noDetail === true;
    this.javaCause = error.cause;
    this.missing = error.missing;
    this.emulation = error.emulation;
  }
}

/** Any thrown value as the error a script sees. What is neither a tenant reply nor a known fault is an emulator failure. */
export function hostError(error: unknown): HostError {
  const record =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const tenant = error instanceof HostCallError || (typeof record.class === "string" && typeof record.code === "number");
  const fatal = emulationFailure(error) ?? (tenant ? undefined : {
    kind: "internal" as const, message: typeof record.message === "string" ? record.message : String(error),
  });
  const normalized: HostError = {
    class: typeof record.class === "string" ? record.class : "rhino.local.HostCallException",
    message: typeof record.message === "string" ? record.message : String(error),
    code: typeof record.code === "number" ? record.code : 500,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    // A null detail stays null: a script reads it as a Java null (measured for a 404).
    detail: (record.detail === undefined ? {} : record.detail) as JsonValue,
    ...(error instanceof HostCallError && error.noDetail ? { noDetail: true as const } : {}),
    ...(error instanceof HostCallError && error.javaCause !== undefined ? { cause: error.javaCause } : {}),
    ...(error instanceof HostCallError && error.missing ? { missing: error.missing } : {}),
    ...(fatal ? { emulation: fatal } : {}),
  };
  try {
    return decodeProtocol(JSON.parse(stringifyProtocol(normalized))) as HostError;
  } catch {
    return {
      class: "rhino.local.HostCallException",
      message: "rhino-local: host error is not JSON serializable",
      code: 500,
      detail: {},
      emulation: { kind: "protocol", message: "rhino-local: host error is not JSON serializable" },
    };
  }
}
