/**
 * The demo's synthetic people, and the managed-object records a mix seeds for
 * them. A person is fixed by a journey's `users` (count and domain) and an
 * index; the record a person gets is drawn from a stream keyed by the domain
 * and the index alone, never by the run seed or the journey, so every journey
 * (and every run) that names the same person seeds the same record. That is
 * what lets `parseMix` refuse a conflict before any run: the assignment is
 * known from the file.
 */
import type { JsonValue } from "../protocol.ts";
import { Rng } from "./rng.ts";

export type SeedRecord = { readonly share: number; readonly record: Readonly<Record<string, JsonValue>> };

export type Users = {
  readonly count: number;
  readonly domain: string;
  /**
   * The global index of this spec's first person (default 0): its person `i` is global person
   * `first + i`, whose username, email, id and seeded record every spec naming that index shares.
   */
  readonly first?: number;
  /**
   * Digits in a username (default: 4, or more for a larger index). `parseMix` sets one width for
   * the whole mix, the digits of its largest index, so a global index has one username everywhere.
   */
  readonly width?: number;
  /** The managed object seeded records go to; undefined means `<realm>_user`. */
  readonly object?: string;
  /** Weighted records, one per person; empty means nobody is seeded. */
  readonly records: readonly SeedRecord[];
};

export type Person = { readonly username: string; readonly email: string; readonly userId: string };

/** Digits in a username for people up to global index `last` (0-based): at least 4. */
export function usernameWidth(last: number): number {
  return Math.max(4, String(last + 1).length);
}

/**
 * The synthetic person `i` (0-based) of a spec, which is global person `first + i`: `user0001`,
 * `user0001@example.com` and a fixed id for global index 0.
 */
export function person(spec: Pick<Users, "count" | "domain" | "first" | "width">, i: number): Person {
  const g = (spec.first ?? 0) + i;
  const n = String(g + 1).padStart(spec.width ?? usernameWidth((spec.first ?? 0) + spec.count - 1), "0");
  return {
    username: `user${n}`,
    email: `user${n}@${spec.domain}`,
    userId: `00000000-0000-4000-8000-${(g + 1).toString(16).padStart(12, "0")}`,
  };
}

/** `{username}`, `{email}` and `{userId}` in `text`, filled from `p`. */
export function personalise(text: string, p: Person): string {
  return text.replaceAll("{username}", p.username).replaceAll("{email}", p.email).replaceAll("{userId}", p.userId);
}

/** Every string in `value`, at any depth, personalised; keys and other values unchanged. */
function personaliseDeep(value: JsonValue, p: Person): JsonValue {
  if (typeof value === "string") return personalise(value, p);
  if (Array.isArray(value)) return value.map((v) => personaliseDeep(v, p));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, personaliseDeep(v as JsonValue, p)]));
}

/** The record person `i` is seeded with, personalised, or undefined when `users` seeds nobody. */
export function seededRecord(users: Users, i: number): Record<string, JsonValue> | undefined {
  if (users.records.length === 0) return undefined;
  // Keyed by the global index, so the person is drawn the same record from any spec naming them.
  const g = (users.first ?? 0) + i;
  const chosen = users.records[Rng.derive("seed-user", users.domain, g).weighted(users.records.map((r) => r.share))] as SeedRecord;
  return personaliseDeep(chosen.record, person(users, i)) as Record<string, JsonValue>;
}

/** The most people a mix may seed. Planning holds every record in memory: a million took ~4 s and ~700 MB. */
export const MAX_SEEDED = 100_000;

/**
 * How many distinct people `seedPlan` would write, without drawing a record: a person is fixed by
 * (object, global index), so each object holds the union of the index ranges seeding it.
 */
export function seedVolume(journeys: readonly { readonly users: Users }[], realm: string): number {
  const ranges = new Map<string, [number, number][]>();
  for (const { users } of journeys) {
    if (users.records.length === 0) continue;
    const object = users.object ?? `${realm}_user`;
    const first = users.first ?? 0;
    ranges.set(object, [...(ranges.get(object) ?? []), [first, first + users.count]]);
  }
  let total = 0;
  for (const list of ranges.values()) {
    let end = -1;
    for (const [from, to] of list.sort((a, b) => a[0] - b[0])) {
      const start = Math.max(from, end);
      if (to > start) total += to - start;
      end = Math.max(end, to);
    }
  }
  return total;
}

export type SeedEntry = {
  readonly object: string;
  readonly person: Person;
  readonly record: Record<string, JsonValue>;
  /** The journey that first named this person, for messages. */
  readonly tree: string;
};

/** JSON with object keys sorted, so two records compare by content, not key order. */
function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, JsonValue>)[k] as JsonValue)}`).join(",")}}`;
}

/**
 * Every seeded person across the journeys, once each, in journey then index order, and every
 * conflict: one (object, userId) given different records by two journeys. A person's id depends
 * only on the index, so two journeys whose user ranges overlap must agree on those people. One
 * conflict is reported per pair of journeys (the first index), not one per person.
 */
export function seedPlan(
  journeys: readonly { readonly tree: string; readonly users: Users }[],
  realm: string,
): { entries: SeedEntry[]; conflicts: string[] } {
  const seen = new Map<string, { entry: SeedEntry; canon: string }>();
  const entries: SeedEntry[] = [];
  const conflicts: string[] = [];
  const reported = new Set<string>();
  for (const { tree, users } of journeys) {
    if (users.records.length === 0) continue;
    const object = users.object ?? `${realm}_user`;
    for (let i = 0; i < users.count; i++) {
      const record = seededRecord(users, i) as Record<string, JsonValue>;
      const p = person(users, i);
      const key = `${object}/${p.userId}`;
      const canon = canonical(record);
      const before = seen.get(key);
      if (before === undefined) {
        const entry = { object, person: p, record, tree };
        seen.set(key, { entry, canon });
        entries.push(entry);
      } else if (before.canon !== canon) {
        const pair = `${before.entry.tree}\u0000${tree}`;
        if (!reported.has(pair)) {
          reported.add(pair);
          conflicts.push(
            `journeys ${JSON.stringify(before.entry.tree)} and ${JSON.stringify(tree)} seed managed/${object}/${p.userId} ` +
              `(person ${(users.first ?? 0) + i + 1}) with different records; a person's id depends only on the index, so journeys whose users overlap must agree`,
          );
        }
      }
    }
  }
  return { entries, conflicts };
}
