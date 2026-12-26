/**
 * The three device nodes: Device Profile Collector, Device Match and Device Save, and the profiles
 * AM keeps for a user (`/users/<id>/devices/profile`; the IDM record never shows them).
 */
import type { CallbackEffect } from "../case/types.ts";
import { isDocument, own, setOwn } from "../idm/document.ts";
import type { Document } from "../idm/types.ts";
import type { JsonValue } from "../protocol.ts";
import type { ExtraContext } from "./extra-nodes.ts";
import type { NodeResult } from "./nodes.ts";
import { localizedText, loginFailure, lookupIdentities } from "./shared.ts";
import type { NodeDocument } from "./types.ts";

export const DEVICE_OUTCOMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  DeviceProfileCollectorNode: ["outcome"],
  DeviceMatchNode: ["true", "false", "unknownDevice"],
  DeviceSaveNode: ["outcome"],
});
/** A stored device profile, as AM's `/users/<id>/devices/profile` lists it. */
export type DeviceProfile = {
  readonly identifier: string;
  readonly metadata?: Document;
  readonly location?: JsonValue;
  /** Epoch milliseconds: when it was saved, or last matched. */
  readonly lastSelectedDate: number;
  readonly recoveryCodes: readonly string[];
};
export type DeviceProfiles = Map<string, DeviceProfile[]>;

const SOURCE = "docs/api/25-journey-runtime.md (Device nodes, 2026-12-27)";
/** Where the collector leaves what the browser sent. */
const STATE_KEY = "forgeRock.device.profile";
const DAY = 86_400_000;

const abort = (): NodeResult => ({ outcome: null, callbacks: [], abort: loginFailure() });
const same = (left: unknown, right: unknown): boolean => {
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((value, index) => same(value, right[index]));
  if (isDocument(left) && isDocument(right)) return !differences(left, right);
  return left === right;
};
/** An entry both hold as an object is compared entry by entry; any other that differs counts once. */
function differences(left: Document, right: Document): number {
  let count = 0;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) count++;
    else {
      const a = left[key], b = right[key];
      count += isDocument(a) && isDocument(b) ? differences(a, b) : same(a, b) ? 0 : 1;
    }
  }
  return count;
}

export class DeviceNodes {
  private readonly ctx: ExtraContext;
  private readonly profiles: DeviceProfiles;
  constructor(ctx: ExtraContext) {
    this.ctx = ctx;
    this.profiles = ctx.devices;
  }

  collect(config: NodeDocument, shared: Document, submitted: CallbackEffect[], acceptLanguage: boolean): NodeResult {
    const { evidence } = this.ctx;
    const { deviceMetadata, deviceLocation, message = {} } = config;
    const maximum = Number(config.maximumSize);
    if (!/^\d+$/.test(String(config.maximumSize))) this.ctx.missing("DeviceProfileCollectorNode maximumSize configuration");
    if (typeof deviceMetadata !== "boolean" || typeof deviceLocation !== "boolean")
      this.ctx.missing("DeviceProfileCollectorNode deviceMetadata or deviceLocation configuration");
    if (!isDocument(message)) this.ctx.missing("DeviceProfileCollectorNode message configuration");
    evidence.measured(
      `DeviceProfileCollectorNode sends one DeviceProfileCallback, sends it again on an empty answer, fails the login for one that is not a JSON object with an identifier or is over maximumSize KB, and else writes it whole to shared ${STATE_KEY}`,
      SOURCE,
    );
    const ask = (): NodeResult => ({
      outcome: null,
      callbacks: [{
        type: "DeviceProfileCallback",
        metadata: deviceMetadata,
        location: deviceLocation,
        message: localizedText(message, "DeviceProfileCollectorNode message", this.ctx.missing, acceptLanguage) ?? "",
      }],
    });
    if (!submitted.length) return ask();
    const answer = submitted[0];
    if (submitted.length !== 1 || answer?.type !== "DeviceProfileCallback" || typeof answer.value !== "string")
      this.ctx.missing("DeviceProfileCollectorNode callback submission");
    if (answer.value === "") return ask();
    const bytes = Buffer.byteLength(answer.value);
    if (bytes !== answer.value.length)
      evidence.assumed("DeviceProfileCollectorNode's maximumSize counts UTF-8 bytes; measured for ASCII only");
    if (bytes > maximum * 1024) return abort();
    let profile: unknown;
    try {
      profile = JSON.parse(answer.value);
    } catch {
      return abort();
    }
    if (!isDocument(profile) || !Object.hasOwn(profile, "identifier")) return abort();
    if (typeof profile.identifier !== "string" || profile.identifier === "")
      this.ctx.missing("a device profile whose identifier is empty or not text");
    if ((!deviceMetadata && profile.metadata !== undefined) || (!deviceLocation && profile.location !== undefined))
      evidence.assumed("DeviceProfileCollectorNode keeps metadata or location the browser sent though the node did not ask for it");
    setOwn(shared, STATE_KEY, profile);
    return { outcome: "outcome", callbacks: [] };
  }

  async match(config: NodeDocument, shared: Document, transient: Document, resource: string): Promise<NodeResult> {
    const { evidence } = this.ctx;
    if (config.useScript === true) this.ctx.missing("DeviceMatchNode useScript: true");
    const variance = config.acceptableVariance;
    if (typeof variance !== "number") this.ctx.missing("DeviceMatchNode acceptableVariance configuration");
    evidence.measured(
      "DeviceMatchNode compares the metadata, never the location, with the user's stored profile of the same identifier: true (which dates the profile now) when at most acceptableVariance entries differ, else false; unknownDevice with no such profile or one stored without metadata; no profile in state, no metadata or no user fails the login",
      SOURCE,
    );
    const found = await this.current(shared, transient, resource);
    if (!found || !isDocument(found.profile.metadata)) return abort();
    const stored = this.profiles.get(found.user) ?? [];
    const index = stored.findIndex((one) => one.identifier === found.profile.identifier);
    const known = stored[index];
    if (!known?.metadata) return { outcome: "unknownDevice", callbacks: [] };
    const now = this.ctx.now();
    if (typeof config.expiration === "number" && now - known.lastSelectedDate >= config.expiration * DAY)
      this.ctx.missing("DeviceMatchNode over a profile older than its expiration");
    if (differences(known.metadata, found.profile.metadata) > variance) return { outcome: "false", callbacks: [] };
    stored[index] = { ...known, lastSelectedDate: now };
    return { outcome: "true", callbacks: [] };
  }

  async save(config: NodeDocument, shared: Document, transient: Document, resource: string): Promise<NodeResult> {
    const { evidence } = this.ctx;
    const { maxSavedProfiles: maximum, saveDeviceMetadata, saveDeviceLocation } = config;
    if (typeof maximum !== "number" || typeof saveDeviceMetadata !== "boolean" || typeof saveDeviceLocation !== "boolean")
      this.ctx.missing("DeviceSaveNode configuration");
    if (!Number.isSafeInteger(maximum) || maximum < 1) this.ctx.missing(`DeviceSaveNode maxSavedProfiles: ${maximum}`);
    evidence.measured(
      "DeviceSaveNode stores the profile in state (identifier, and metadata and location when it saves them) against the user, replacing one of the same identifier and keeping the maxSavedProfiles most recently saved or matched; no profile in state or no user fails the login",
      SOURCE,
    );
    const found = await this.current(shared, transient, resource);
    if (!found) return abort();
    const { identifier, metadata, location } = found.profile;
    if (saveDeviceMetadata && metadata !== undefined && !isDocument(metadata))
      this.ctx.missing("DeviceSaveNode over metadata that is not an object");
    const profile: DeviceProfile = {
      identifier: identifier as string,
      ...(saveDeviceMetadata && metadata !== undefined ? { metadata: structuredClone(metadata) as Document } : {}),
      ...(saveDeviceLocation && location !== undefined ? { location: structuredClone(location) } : {}),
      lastSelectedDate: this.ctx.now(),
      recoveryCodes: [],
    };
    const others = (this.profiles.get(found.user) ?? []).filter((one) => one.identifier !== identifier);
    // The new one is last, so it is kept when the clock has not moved.
    const kept = [...others, profile].sort((a, b) => a.lastSelectedDate - b.lastSelectedDate).slice(-maximum);
    this.profiles.set(found.user, kept);
    return { outcome: "outcome", callbacks: [] };
  }

  /** The profile in state and the `_id` of the user in shared `username`, by user name or `_id`. */
  private async current(shared: Document, transient: Document, resource: string): Promise<{ user: string; profile: Document } | undefined> {
    const { idm, evidence } = this.ctx;
    if (Object.hasOwn(transient, STATE_KEY)) this.ctx.missing(`a device node over a transient ${STATE_KEY}`);
    const profile = own(shared, STATE_KEY);
    if (profile !== undefined && (!isDocument(profile) || typeof profile.identifier !== "string"))
      this.ctx.missing(`a device node over a ${STATE_KEY} that is not a profile`);
    const username = own(shared, "username");
    if (username === undefined && Object.hasOwn(transient, "username")) this.ctx.missing("a device node over a transient username");
    if (profile === undefined || username === undefined) return undefined;
    if (typeof username !== "string" || username === "") this.ctx.missing("a device node over a username that is empty or not text");
    for (const attribute of ["userName", "_id"]) {
      const users = await lookupIdentities(idm, evidence, this.ctx.missing, { resource, attribute, value: username, fields: "_id", journey: false });
      if (users.length > 1) this.ctx.missing("a device node whose username matched several records");
      if (typeof users[0]?._id === "string") return { user: users[0]._id, profile };
    }
    return undefined;
  }
}
