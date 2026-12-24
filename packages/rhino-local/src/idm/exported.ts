/** Reads the managed objects and endpoints of a pulled configuration checkout into the shape `IdmConfig` takes. */
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { directories, once, readObject, sourceUnder, text } from "../files.ts";
import { PROPERTY_HOOKS, TYPE_HOOKS } from "./declarations.ts";
import { isDocument } from "./document.ts";
import type { ConfigInput, EndpointConfig, ManagedType } from "./types.ts";

type Json = Record<string, unknown>;

/**
 * Put a script's source back where the pull split it into a file beside the document. A `file` that
 * is not there stays: it names one of IDM's own scripts, such as `roles/onSync-roles.js`. Not so one
 * named after the directory (`thing.onCreate.js`), which only a pull writes: that one is an error.
 */
function inline(script: unknown, directory: string): unknown {
  if (!isDocument(script) || typeof script.file !== "string" || script.source !== undefined) return script;
  if (!script.file.startsWith(`${basename(directory)}.`) && !existsSync(join(directory, script.file))) return script;
  const { file, ...rest } = script;
  return { ...rest, source: sourceUnder(directory, file as string, directory) };
}

/** `owner` with the scripts under `keys` inlined. Only a script's own place is looked at: a default may hold the same shape as data. */
const inlined = (owner: Json, keys: readonly string[], directory: string): Json =>
  Object.fromEntries(Object.entries(owner).map(([key, value]) => [key, keys.includes(key) ? inline(value, directory) : value]));

function managed(type: Json, directory: string): Json {
  const out = inlined(type, TYPE_HOOKS, directory);
  if (isDocument(out.actions)) out.actions = inlined(out.actions, Object.keys(out.actions), directory);
  if (isDocument(out.schema) && isDocument(out.schema.properties)) {
    out.schema = { ...out.schema, properties: Object.fromEntries(Object.entries(out.schema.properties).map(([name, property]) =>
      [name, isDocument(property) ? inlined(property, PROPERTY_HOOKS, directory) : property])) };
  }
  return out;
}

/**
 * Read `managed-objects/<name>/<name>.json` and `endpoints/<name>/<name>.json`, with the scripts
 * beside them, from `root`. Add `sync`, and `repo` if you have it, for an `IdmConfig`.
 */
export function readExportedIdm(root: string): Required<Pick<ConfigInput, "managed" | "endpoints">> {
  const objects = directories(join(root, "managed-objects"), true).map((name) => {
    const directory = join(root, "managed-objects", name);
    return managed(readObject(join(directory, `${name}.json`)), directory) as unknown as ManagedType;
  });
  const endpoints: Record<string, EndpointConfig> = {};
  for (const name of directories(join(root, "endpoints"))) {
    const directory = join(root, "endpoints", name);
    const path = join(directory, `${name}.json`);
    const { _id, ...endpoint } = inlined(inline(readObject(path), directory) as Json, ["script"], directory);
    once(endpoints, text({ _id }, "_id", path).replace(/^endpoint\//, ""), endpoint as EndpointConfig, path);
  }
  return { managed: { objects }, endpoints };
}
