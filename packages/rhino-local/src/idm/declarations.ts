/** Configuration-wide shape/location checks precede routing and storage work. */
import { judgeDefault } from "../declared-default.ts";
import type { IdmConfig } from "./config.ts";
import { isDocument } from "./document.ts";
import { missing } from "./errors.ts";
import type { Evidence } from "./provenance.ts";

/** Where a managed type and its top-level properties declare a script. */
export const TYPE_HOOKS = ["onCreate", "onUpdate", "onValidate", "onStore", "postCreate", "postUpdate", "onRetrieve", "onRead", "onDelete", "postDelete", "onSync"] as const;
export const PROPERTY_HOOKS = ["onValidate", "onStore", "onRetrieve"] as const;
const TYPES = ["string", "number", "integer", "boolean", "object", "array", "relationship"];

/** One known type, or a list of them that may include `"null"` (`["string", "null"]` in an export). */
function knownType(type: unknown): boolean {
  if (!Array.isArray(type)) return typeof type === "string" && TYPES.includes(type);
  return type.some((name) => name !== "null") && type.every((name) => name === "null" || name !== "relationship" && TYPES.includes(name as string));
}

export function validateDeclarations(config: IdmConfig, evidence: Evidence): void {
  const reject = (path: string, expected: string): never => missing(evidence, `schema declaration shape: ${path} (expected ${expected})`);
  const object = (value: unknown, path: string): Record<string, unknown> => {
    if (!isDocument(value)) reject(path, "object");
    return value as Record<string, unknown>;
  };
  const script = (value: unknown, path: string): Record<string, unknown> => {
    if (!isDocument(value)) reject(path, "script object");
    const declaration = value as Record<string, unknown>;
    if (typeof declaration.type !== "string") reject(`${path}/type`, "string");
    for (const key of ["source", "file"]) if (Object.hasOwn(declaration, key) && typeof declaration[key] !== "string") reject(`${path}/${key}`, "string");
    if (Object.hasOwn(declaration, "globals")) object(declaration.globals, `${path}/globals`);
    return declaration;
  };
  const visit = (value: unknown, path: string, depth: number): void => {
    const declaration = object(value, path);
    if (Object.hasOwn(declaration, "type") && !knownType(declaration.type)) missing(evidence, `property behavior type: ${path}`);
    for (const key of ["enum", "required", "policies"]) if (Object.hasOwn(declaration, key)) {
      // An export carries a boolean `required` on a property, which changes nothing (docs/api/10).
      if (key === "required" && depth > 0 && typeof declaration[key] === "boolean") continue;
      if (!Array.isArray(declaration[key])) reject(`${path}/${key}`, "array");
      if (key === "required" && !(declaration[key] as unknown[]).every((name) => typeof name === "string")) reject(`${path}/${key}`, "string array");
    }
    // Measured: AIC answers 404 for the whole type until the property is cleared (docs/api/10, 2026-11-05 onwards).
    if (depth === 1 && Array.isArray(declaration.notifyRelationships) && declaration.notifyRelationships.includes(path.slice(path.indexOf("/") + 1)))
      missing(evidence, `property behavior notifyRelationships: ${path} names itself${declaration.type === "relationship" || declaration.type === "array" ? ", which on a relationship makes AIC answer 404 for the whole type" : ", which was not measured on an ordinary property"}`);
    for (const hook of PROPERTY_HOOKS) if (Object.hasOwn(declaration, hook)) {
      const hookScript = script(declaration[hook], `${path}/${hook}`);
      if (depth !== 1) {
        if (typeof hookScript.file === "string") missing(evidence, `nested script file reference: ${path}/${hook}: ${hookScript.file}`);
        missing(evidence, `nested property behavior ${hook}: ${path}`);
      }
    }
    if (Object.hasOwn(declaration, "properties")) for (const [name, child] of Object.entries(object(declaration.properties, `${path}/properties`))) visit(child, `${path}/${name}`, depth + 1);
    if (Object.hasOwn(declaration, "items")) visit(object(declaration.items, `${path}/items`), `${path}/items`, depth + 1);
    if (Object.hasOwn(declaration, "default")) {
      // A default AIC refuses (or might) means the tenant keeps serving an earlier config/managed for
      // every type (measured 2026-11-08, docs/api/10), so no answer this config gives is trustworthy:
      // refused here, before any request, like every other declaration the emulator cannot serve.
      const verdict = judgeDefault(declaration.default, declaration);
      // Below the top level a default does nothing (docs/api/10); whether a bad one is refused is unmeasured.
      if (depth !== 1) { if (verdict !== "valid") missing(evidence, `nested ${verdict} default: ${path}`); }
      else if (verdict !== "valid") missing(evidence, `${verdict} default: ${path}`, `openidm-managed-${verdict}-default/${path.replace("/", ".")}`);
    }
  };
  for (const type of config.managed.objects) {
    visit(type.schema, type.name, 0);
    // Managed roots require properties; otherwise repository code cannot interpret them.
    object(type.schema.properties, `${type.name}/properties`);
    for (const hook of TYPE_HOOKS) {
      if (Object.hasOwn(type, hook)) script(type[hook], `${type.name}/${hook}`);
    }
    if (Object.hasOwn(type, "actions")) for (const [name, action] of Object.entries(object(type.actions, `${type.name}/actions`))) script(action, `${type.name}/actions/${name}`);
  }
  for (const [name, endpoint] of Object.entries(config.endpoints)) {
    const declaration = object(endpoint, `endpoint/${name}`);
    script(declaration.type === "scripted" ? declaration.script : declaration, `endpoint/${name}`);
  }
}
