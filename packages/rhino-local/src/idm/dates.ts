/** How a user type's date attributes store what a write sends (docs/api/10, "Date attributes in a filter", 2026-12-29). */
import { IdmError, missing } from "./errors.ts";
import { fieldRule, instant, notInstant } from "./filter.ts";
import type { Evidence } from "./provenance.ts";
import type { Document, ManagedType } from "./types.ts";

export const DATES = "docs/api/10-managed-objects.md (Date attributes in a filter, 2026-12-29)";
/** A write also takes the compact form, which a filter refuses. */
const COMPACT = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?(?:(Z)|([+-]\d{2})(\d{2}))$/;
const PARTS = /^(\d{4})(-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?(?:\.(\d+))?(?:Z|([+-]\d{2})(?::(\d{2}))?)$/;

/** `stored` is the record an update replaces. */
export function storeDates(type: ManagedType, object: Document, evidence: Evidence, stored?: Document): void {
  for (const [name, value] of Object.entries(object)) {
    if (typeof value !== "string" || fieldRule(type.name, name) !== "instant") continue;
    if (stored && value === stored[name] && value.startsWith("0000")) {
      evidence.assumed("an update leaves a year-zero date it does not change as it is, though it would store one it is sent as year one");
      continue;
    }
    const text = value.replace(COMPACT, (_all, year, month, day, hour, minute, second, fraction = "", z = "", sign = "", rest = "") =>
      `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}${z || `${sign}:${rest}`}`).toUpperCase();
    evidence.assumed("policy and the hooks before the store see a date as it was written, and the store then refuses or converts it");
    if (notInstant(text)) {
      evidence.measured("a user date attribute refuses what is not an ISO 8601 date and time with a zone", DATES);
      throw new IdmError(400, `The request cannot be processed because an error occurred while encoding the values for the field '/${name}': 'Could not parse the JSON value '${value}' as an ISO 8601 date and time'`,
        undefined, undefined, true);
    }
    const parts = instant(text) === null ? null : PARTS.exec(text);
    if (!parts) missing(evidence, `managed ${type.name}/${name}: a date written as ${JSON.stringify(value)}`, "idm-date/write");
    evidence.measured("a user date attribute stores its value with seconds, to the millisecond, with the offset as written", DATES);
    const [, year, rest, seconds = ":00", fraction = "", hours = "+00", minutes = "00"] = parts;
    const ms = `${fraction}000`.slice(0, 3);
    const zone = /^[+-]00$/.test(hours) && minutes === "00" ? "Z" : `${hours}:${minutes}`;
    object[name] = `${year === "0000" ? "0001" : year}${rest}${seconds}${ms === "000" ? "" : `.${ms}`}${zone}`;
    if (stored && value !== stored[name] && object[name] === stored[name]) {
      evidence.measured("a date written in another spelling of what is stored is no change to the record, so it does not move _rev", DATES);
      evidence.assumed("the update hooks and the sync take a stored date in another spelling for a change");
    }
  }
}
