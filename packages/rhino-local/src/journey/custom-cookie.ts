/**
 * The Set Custom Cookie node, saved in a journey or built by a Configuration Provider's script
 * (docs/api/25-journey-runtime.md, "Set Custom Cookie"). The two read their values differently, so each
 * has its own reader; what AM then does with the text is the same.
 */
import { isDocument } from "../idm/document.ts";
import type { Evidence } from "../idm/provenance.ts";
import type { NodeDocument, SetCookie } from "./types.ts";

const SOURCE = "docs/api/25-journey-runtime.md (Set Custom Cookie, 2026-12-29)";
const SAME_SITE: readonly unknown[] = ["STRICT", "LAX", "NONE"];
type Context = {
  readonly evidence: Evidence;
  readonly missing: (name: string) => never;
  readonly now: () => number;
};
/** A node's values once read: text as AM holds it, `undefined` for an attribute that is not sent. */
type Values = {
  name: string;
  value: string;
  maxAge: number | undefined;
  path: string | undefined;
  domain: string | undefined;
  httpOnly: boolean;
  sameSite: string;
};

/** What AM refuses when the node is saved. */
export function validateCustomCookie(node: NodeDocument): void {
  if (node.value === "" || node.value === undefined)
    throw new RangeError("400 Values for Custom Cookie Value is required.");
  if (typeof node.maxAge === "string")
    throw new RangeError(`400 Invalid attribute value syntax: '${node.maxAge}' Attribute name: maxAge`);
  if (node.sameSite !== undefined && !isDocument(node.sameSite) && !SAME_SITE.includes(node.sameSite))
    throw new RangeError("400 Data validation failed for the attribute, Custom Cookie SameSite attribute");
}

/** The cookie of a node saved in a journey, its ESV placeholders resolved. */
export function savedCookie(node: NodeDocument, ctx: Context): SetCookie {
  const text = (key: string): string => {
    const value = node[key];
    if (typeof value !== "string" || value === "")
      ctx.missing(`SetCustomCookieNode with a ${key} that is empty or not a string`);
    return value;
  };
  const optional = (key: string): string | undefined =>
    node[key] === undefined || node[key] === "" ? undefined : text(key);
  const { maxAge, sameSite = "LAX", useHttpOnlyCookie = false } = node;
  if (maxAge !== undefined && !Number.isInteger(maxAge))
    ctx.missing("SetCustomCookieNode with a maxAge that is not a whole number");
  if (typeof useHttpOnlyCookie !== "boolean")
    ctx.missing("SetCustomCookieNode with a useHttpOnlyCookie that is not a boolean");
  if (typeof sameSite !== "string" || !SAME_SITE.includes(sameSite))
    ctx.missing("SetCustomCookieNode with a sameSite that is not STRICT, LAX or NONE");
  return sent(
    {
      name: text("name"),
      value: text("value"),
      maxAge: maxAge as number | undefined,
      path: optional("path"),
      domain: optional("domain"),
      httpOnly: useHttpOnlyCookie,
      sameSite,
    },
    ctx,
  );
}

const wholeText = (value: unknown): boolean => typeof value === "string" && /^[+-]?\d+$/.test(value);
/** Whether AM can make the node's configuration of a Configuration Provider's `config`: CONFIGURATION_FAILED if not. */
export const readableCookie = ({ sameSite, maxAge }: NodeDocument, missing: (name: string) => never): boolean =>
  [sameSite, maxAge].some((value) => typeof value === "object" && value !== null)
    ? missing("a ConfigProviderNode script's SetCustomCookieNode sameSite or maxAge that is a list or a map")
    : SAME_SITE.includes(sameSite) && (maxAge === undefined || maxAge === null || typeof maxAge === "number" || wholeText(maxAge));

/** The cookie of a Configuration Provider's readable `config`, or null when it has no name, which fails the login. */
export function providedCookie(config: NodeDocument, ctx: Context): SetCookie | null {
  ctx.evidence.measured(
    "a Set Custom Cookie node built by a script needs sameSite as STRICT, LAX or NONE and a maxAge that is null, a number or whole-number text; it reads numbers as doubles, and a missing name fails the login",
    SOURCE,
  );
  const { maxAge, useHttpOnlyCookie } = config;
  if ((typeof useHttpOnlyCookie === "object" && useHttpOnlyCookie !== null) || /^\s*true\s*$/i.test(String(useHttpOnlyCookie)) && String(useHttpOnlyCookie) !== "true")
    ctx.missing("a ConfigProviderNode script's useHttpOnlyCookie that is a list, a map or another spelling of true");
  const text = (key: string): string | undefined => {
    const value = config[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") return value;
    if (typeof value === "number" && key !== "name") {
      // Java's Double.toString: a decimal point always, and an exponent outside this range.
      if (value !== 0 && (Math.abs(value) < 1e-3 || Math.abs(value) >= 1e7))
        ctx.missing(`a ConfigProviderNode script's ${key} that Java writes with an exponent`);
      return Number.isInteger(value) ? `${value}.0` : String(value);
    }
    if (key === "value" && typeof value === "boolean") return String(value);
    if (key === "value" && isDocument(value)) return "[object Object]";
    // Measured on ["a"]. What another list gives is not known.
    if (key === "value" && Array.isArray(value) && value.length === 1 && typeof value[0] === "string") return "";
    return ctx.missing(`a ConfigProviderNode script's SetCustomCookieNode ${key} of this type`);
  };
  const name = text("name");
  if (!name) return null;
  return sent(
    {
      name,
      value: text("value") ?? "",
      maxAge: maxAge === undefined || maxAge === null ? undefined : Math.trunc(Number(maxAge)),
      path: text("path"),
      domain: text("domain"),
      httpOnly: String(useHttpOnlyCookie) === "true",
      sameSite: config.sameSite as string,
    },
    ctx,
  );
}

/** AM writes the values out as a cookie, and reads that text back before it sends it. */
function sent(values: Values, ctx: Context): SetCookie {
  const { maxAge } = values;
  for (const [key, text] of Object.entries(values))
    if (typeof text === "string" && /[^\t\x20-\x7e\xa0-\xff]/.test(text))
      ctx.missing(`SetCustomCookieNode with a control character, or one outside Latin-1, in its ${key}`);
  if (/^\s|["\t]|\s$|^[;=]/.test(values.name))
    ctx.missing("SetCustomCookieNode with a quote, a tab or an outer space in its name");
  const attribute = (key: "path" | "domain"): string | undefined => {
    const text = values[key];
    if (text !== undefined && /^\s|["\t]|\s$|^;/.test(text))
      ctx.missing(`SetCustomCookieNode with a quote, a tab or an outer space in its ${key}`);
    return text?.split(";")[0]!.trimEnd();
  };
  if (maxAge !== undefined && Math.abs(maxAge) > 0x7fffffff)
    ctx.missing("SetCustomCookieNode with a maxAge out of range");
  // A `;` ends the cookie wherever it stands, in the name too.
  const [pair = ""] = `${values.name}=${values.value}`.replaceAll('"', "").split(";");
  const at = pair.indexOf("=");
  const [name, value] = at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1).trim()];
  const path = attribute("path");
  const domain = attribute("domain");
  ctx.evidence.measured(
    "SetCustomCookieNode's cookie is always Secure, whatever useSecureCookie says; a value ends at its first `;` and loses its double quotes and outer spaces, and an empty one is sent as \"\"; a maxAge above 0 is sent as Expires and Max-Age, any other as Expires alone",
    SOURCE,
  );
  return {
    name: name.trimEnd(),
    value: value === "" ? '""' : value,
    ...(maxAge === undefined ? {} : { expires: new Date(ctx.now() + maxAge * 1000).toUTCString() }),
    ...(maxAge !== undefined && maxAge > 0 ? { maxAge } : {}),
    ...(path === undefined ? {} : { path }),
    ...(domain === undefined ? {} : { domain }),
    secure: true,
    httpOnly: values.httpOnly,
    sameSite: values.sameSite.toLowerCase() as SetCookie["sameSite"],
  };
}
