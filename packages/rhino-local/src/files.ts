/** Reading a configuration checkout in the layout fr-config-manager writes and `aic script export` / `aic managed export` match. */
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** A link to a directory is one, as a link to a file is that file. A link to nothing is an error. */
const isDirectory = (path: string): boolean => statSync(path).isDirectory();

/** Whether anything is at `path`, a link to nothing included, which is then an error to read. */
const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** The directories in `path`, by name. A part of the checkout nobody pulled is an empty one unless `required`. */
export function directories(path: string, required = false): string[] {
  if (!exists(path)) {
    if (required) throw new Error(`rhino-local: ${path} does not exist; pass the directory that holds the pulled configuration`);
    return [];
  }
  return readdirSync(path).filter((name) => isDirectory(join(path, name))).sort();
}

/** Every `.json` file under `path`, at any depth. */
export function jsonFiles(path: string): string[] {
  if (!exists(path)) return [];
  return readdirSync(path).flatMap((name) =>
    isDirectory(join(path, name)) ? jsonFiles(join(path, name)) : name.endsWith(".json") ? [join(path, name)] : []).sort();
}

const reading = <T>(path: string, read: (text: string) => T): T => {
  try {
    return read(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`rhino-local: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
};

export const source = (path: string): string => reading(path, (body) => body);

export function readObject(path: string): Record<string, unknown> {
  const value = reading(path, (body) => JSON.parse(body) as unknown);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`rhino-local: ${path} is not a JSON object`);
  return value as Record<string, unknown>;
}

export function text(document: Record<string, unknown>, key: string, path: string): string {
  const value = document[key];
  if (typeof value !== "string" || value === "") throw new Error(`rhino-local: ${path} has no ${key}`);
  return value;
}

/** The text of `file`, a path a document gives, which must lie under `directory`. */
export function sourceUnder(directory: string, file: string, path: string): string {
  const inside = relative(directory, join(directory, file));
  if (isAbsolute(file) || inside === ".." || inside.startsWith("../") || inside.startsWith("..\\")) throw new Error(`rhino-local: ${path} names ${file}, which is outside ${directory}`);
  return source(join(directory, file));
}

/** The `file` of a `script: { file }` entry. */
export function scriptFile(document: Record<string, unknown>, path: string): string {
  const script = document.script;
  if (script === null || typeof script !== "object" || Array.isArray(script)) throw new Error(`rhino-local: ${path} has no script.file`);
  return text(script as Record<string, unknown>, "file", `${path} script`);
}

/** Files `value` under `id`, refusing a second file that says something else for the same id. */
export function once<T>(into: Record<string, T>, id: string, value: T, path: string): void {
  if (id === "__proto__") throw new Error(`rhino-local: ${path} uses the id __proto__, which cannot be loaded`);
  if (Object.hasOwn(into, id) && !isDeepStrictEqual(into[id], value)) throw new Error(`rhino-local: ${path} differs from another file for the same id, ${id}`);
  into[id] = value;
}
