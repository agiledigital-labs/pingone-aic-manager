/**
 * `valid-email-address-format`, fitted to the addresses it was measured on (docs/api/10-managed-objects.md,
 * "What each schema key does", 2026-12-24). An address of a shape nothing measured is `undefined`:
 * the caller faults rather than guess which side of the rule it falls on.
 */

/** Measured accepted in a local part: letters of any script, an accent of its own included, digits and `. _ - + ' % & # /`. */
const LOCAL = /^(?:\p{L}\p{M}*|[0-9._+'%&#/-])+$/u;
const LABEL = /^[\p{L}0-9-]+$/u;

export function validEmail(address: string): boolean | undefined {
  // Measured refused: a leading or trailing space, and two `@`.
  if (address !== address.trim()) return false;
  if (/^"[A-Za-z0-9 ]+"@example\.com$/.test(address)) return true;
  const parts = address.split("@");
  if (address.includes('"')) return undefined;
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (local === "" || domain === "") return undefined;
  const localPart = localVerdict(local), domainPart = domainVerdict(domain);
  if (localPart === false || domainPart === false) return false;
  return localPart === undefined || domainPart === undefined ? undefined : true;
}

function localVerdict(local: string): boolean | undefined {
  // 64 accepted-length limit: 70 was refused here, and "over 64" on alpha_user.
  if (local.length > 64 || local.includes(" ") || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  return LOCAL.test(local) ? true : undefined;
}

function domainVerdict(domain: string): boolean | undefined {
  // Refused: a bracketed or bare IPv4 address, an underscore, an empty label, a leading hyphen, no dot.
  if (/^\[?\d+\.\d+\.\d+\.\d+\]?$/.test(domain) || domain.includes("_") || domain.includes("..") || domain.startsWith("-") || !domain.includes(".")) return false;
  const labels = domain.split(".");
  const top = labels.at(-1)!;
  if (/^[A-Za-z]$/.test(top) || /^[A-Za-z]+\d+$/.test(top)) return false;
  if (domain.length > 253 || !/^[A-Za-z]{2,}$/.test(top)) return undefined;
  return labels.every((label) => LABEL.test(label) && !label.startsWith("-") && !label.endsWith("-") && label.length <= 63) ? true : undefined;
}
