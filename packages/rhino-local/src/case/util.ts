import type { CallbackEffect, IdentityWriteEffect, JsonObject, JsonValue, StandardSchema } from "./types.ts";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Set `key` as an own enumerable data property. Plain assignment runs the legacy `__proto__`
 * setter for that one name and the key disappears, so code copying names it did not choose (schema
 * property names, record keys) into an object uses this instead (astra-r1 P2-2).
 */
export function defineOwn<T>(object: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
}

export function isStandardSchema(value: unknown): value is StandardSchema {
  if (typeof value !== "object" || value === null || !("~standard" in value)) return false;
  const standard = value["~standard"];
  return typeof standard === "object" && standard !== null &&
    "validate" in standard && typeof standard.validate === "function";
}

function describeSchema(value: StandardSchema): string {
  const vendor = value["~standard"].vendor;
  const zod = value as unknown as { _zod?: { def?: { type?: unknown; checks?: unknown[] } } };
  const kind = zod._zod?.def?.type;
  const checks = zod._zod?.def?.checks ?? [];
  const formats = checks.flatMap((check) => {
    const item = check as { _zod?: { def?: { format?: unknown } } };
    const format = item._zod?.def?.format;
    return typeof format === "string" ? [format] : [];
  });
  const detail = vendor === "zod" && typeof kind === "string"
    ? `: ${[kind, ...formats].join(" ")}` : "";
  return `schema (${vendor ?? "unknown"}${detail})`;
}

export function formatValue(value: unknown): string {
  if (value === undefined) {
    return "<absent>";
  }
  if (value instanceof RegExp) {
    return String(value);
  }
  if (isStandardSchema(value)) {
    return describeSchema(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "function") {
    return "<function>";
  }
  try {
    return JSON.stringify(formatNested(value));
  } catch {
    return String(value);
  }
}

function formatNested(value: unknown): unknown {
  if (value instanceof RegExp) return String(value);
  if (isStandardSchema(value)) return describeSchema(value);
  if (Array.isArray(value)) return value.map(formatNested);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, formatNested(item)]));
  }
  return value;
}

export function suggestKey(
  unknown: string,
  allowed: readonly string[]
): string | undefined {
  const lower = unknown.toLowerCase();
  const contained = allowed.filter(
    (key) =>
      key.toLowerCase().includes(lower) || lower.includes(key.toLowerCase())
  );
  if (contained.length === 1) {
    return contained[0];
  }

  let best: string | undefined;
  let bestDistance = Infinity;
  for (const key of allowed) {
    const distance = editDistance(lower, key.toLowerCase());
    if (distance < bestDistance) {
      bestDistance = distance;
      best = key;
    }
  }
  if (best !== undefined && bestDistance <= 2) {
    return best;
  }
  return contained[0];
}

export function unknownKeyError(
  path: string,
  key: string,
  allowed: readonly string[]
): Error {
  const suggestion = suggestKey(key, allowed);
  const hint = suggestion === undefined ? "" : ` (did you mean "${suggestion}"?)`;
  return new Error(
    `rhino-local: ${path} has unknown key "${key}"${hint}. Allowed: ${allowed.join(", ")}`
  );
}

function editDistance(a: string, b: string): number {
  const rows = a.length;
  const cols = b.length;
  const width = cols + 1;
  const dp = new Int32Array((rows + 1) * width);
  for (let i = 0; i <= rows; i += 1) {
    dp[i * width] = i;
  }
  for (let j = 0; j <= cols; j += 1) {
    dp[j] = j;
  }
  for (let i = 1; i <= rows; i += 1) {
    for (let j = 1; j <= cols; j += 1) {
      const cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      const deletion = (dp[(i - 1) * width + j] ?? 0) + 1;
      const insertion = (dp[i * width + (j - 1)] ?? 0) + 1;
      const substitution = (dp[(i - 1) * width + (j - 1)] ?? 0) + cost;
      dp[i * width + j] = Math.min(deletion, insertion, substitution);
    }
  }
  return dp[rows * width + cols] ?? Math.max(rows, cols);
}

export function parseJsonValue(raw: unknown, path: string): JsonValue {
  if (raw instanceof RegExp || isStandardSchema(raw)) {
    throw new Error(`rhino-local: ${path} cannot contain a matcher; matchers are allowed only in JSON-value expectations`);
  }
  if (raw === null || typeof raw === "string" || typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(`rhino-local: ${path} must be a finite number`);
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    assertDenseArray(raw, path);
    return raw.map((item, index) => parseJsonValue(item, `${path}[${index}]`));
  }
  if (isPlainObject(raw)) {
    const object: JsonObject = {};
    for (const [key, value] of Object.entries(raw)) {
      // A recorded key `__proto__` is data: assignment would drop it, or with an object value
      // replace this object's prototype (astra-r1 P2-2).
      defineOwn(object, key, parseJsonValue(value, `${path}.${key}`));
    }
    return object;
  }
  throw new Error(
    `rhino-local: ${path} is not a JSON value (${describeType(raw)})`
  );
}

export function assertDenseArray(value: readonly unknown[], path: string): void {
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      throw new Error(`rhino-local: ${path}[${index}] is missing; sparse arrays are not allowed`);
    }
  }
}

export function parseJsonObject(raw: unknown, path: string): JsonObject {
  const value = parseJsonValue(raw, path);
  if (!isPlainObject(value)) {
    throw new Error(`rhino-local: ${path} must be an object`);
  }
  return value;
}

export function parseStringMap(raw: unknown, path: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new Error(`rhino-local: ${path}.${key} must be a string`);
    }
    map[key] = value;
  }
  return map;
}

function describeType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (value instanceof RegExp) {
    return "RegExp";
  }
  return typeof value;
}

/** Shared by the harvest parser and `judge`, which both accept recorded effects. */
export function parseIdentityWriteEffect(raw: unknown, path: string): IdentityWriteEffect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.identity !== "string") {
    throw new Error(`rhino-local: ${path}.identity must be a string`);
  }
  if (typeof raw.attribute !== "string") {
    throw new Error(`rhino-local: ${path}.attribute must be a string`);
  }
  if (!Array.isArray(raw.values) || raw.values.some((value) => typeof value !== "string")) {
    throw new Error(`rhino-local: ${path}.values must be an array of strings`);
  }
  return { identity: raw.identity, attribute: raw.attribute, values: (raw.values as string[]).slice() };
}

export function parseCallbackEffect(raw: unknown, path: string): CallbackEffect {
  if (!isPlainObject(raw)) {
    throw new Error(`rhino-local: ${path} is not an object`);
  }
  if (typeof raw.type !== "string" || raw.type.trim() === "") {
    throw new Error(`rhino-local: ${path}.type must be a non-empty string`);
  }
  const callback: CallbackEffect = { type: raw.type };
  for (const [key, value] of Object.entries(raw)) {
    if (key === "type") {
      continue;
    }
    callback[key] = parseJsonValue(value, `${path}.${key}`);
  }
  return callback;
}
