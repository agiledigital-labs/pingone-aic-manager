/** Reads the managed objects and endpoints of a pulled configuration checkout into the shape `IdmConfig` takes. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { directories, readObject, source, text } from "../files.ts";
import type { ConfigInput, EndpointConfig, ManagedType } from "./types.ts";

/**
 * Put a script's source back where the pull split it into a file beside the document. A `file` that
 * is not there stays: it names one of IDM's own scripts, such as `roles/onSync-roles.js`.
 */
function inline(value: unknown, directory: string): unknown {
  if (Array.isArray(value)) return value.map((one) => inline(one, directory));
  if (value === null || typeof value !== "object") return value;
  const out = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, inline(child, directory)]));
  if (out.type !== "text/javascript" || typeof out.file !== "string" || out.source !== undefined || !existsSync(join(directory, out.file))) return out;
  const { file, ...rest } = out;
  return { ...rest, source: source(join(directory, file as string)) };
}

/**
 * Read `managed-objects/<name>/<name>.json` and `endpoints/<name>/<name>.json`, with the scripts
 * beside them, from `root`. Add `sync`, and `repo` if you have it, for an `IdmConfig`.
 */
export function readExportedIdm(root: string): Required<Pick<ConfigInput, "managed" | "endpoints">> {
  const read = (kind: string, name: string): Record<string, unknown> =>
    inline(readObject(join(root, kind, name, `${name}.json`)), join(root, kind, name)) as Record<string, unknown>;
  return {
    managed: { objects: directories(join(root, "managed-objects"), true).map((name) => read("managed-objects", name) as ManagedType) },
    endpoints: Object.fromEntries(directories(join(root, "endpoints")).map((name) => {
      const { _id, ...endpoint } = read("endpoints", name);
      return [text({ _id }, "_id", join(root, "endpoints", name)).replace(/^endpoint\//, ""), endpoint as EndpointConfig];
    })),
  };
}
