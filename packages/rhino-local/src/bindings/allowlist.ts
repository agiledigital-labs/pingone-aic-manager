import { readFileSync } from "node:fs";
import {
  accessTokenBindingsJsonPath,
  bindingsJsonPath,
  configProviderBindingsJsonPath,
  oidcClaimsBindingsJsonPath,
  socialIdpBindingsJsonPath,
  validateScopeBindingsJsonPath,
  mayActBindingsJsonPath,
  nameIdMapperBindingsJsonPath,
} from "../paths.ts";

let cached: string[] | undefined;

/**
 * Boxed value types AM permits that its declared `allowLists` does not name.
 *
 * NOT from the descriptor, and kept separate from it so the audit trail shows
 * which half of the policy is documented and which is not.
 *
 * The descriptor names `java.lang.Byte`, `Character`, `Float`, `Long`,
 * `Number` and `Short` — but not `Double`, `Integer`, `Boolean` or `String`.
 * That reads as an omission in AM's descriptor rather than a policy, because
 * enforcing it would break rows the live matrix records as WORKING:
 *
 * - `java.util.Collections.*` is a live ✅ on the decision node, yet
 *   `Collections.singletonMap("a", 1).get("a")` needs `java.lang.Double` —
 *   Rhino converts a JS number to a Double. Without it the call fails with
 *   `Access to Java class "java.lang.Double" is prohibited`.
 * - An index loop is what `docs/api/12-script-bindings-matrix.md` calls "the
 *   portable answer" for a Java List, and `list.get(0)` on a list of strings
 *   hands back a `java.lang.String`.
 *
 * The same page records the matching anomaly in the other context:
 * `java.lang.String` and `java.lang.Integer` resolve in validate-scope although
 * neither is declared there — "the rule behind that split is not established".
 *
 * Scoped to the types Rhino produces converting JS primitives across the
 * boundary, rather than a speculative widening.
 *
 * STATUS: inferred from live-recorded rows, NOT directly measured on a decision
 * node. `packages/rhino-local` has a probe ready; measure and then either
 * fold these into the descriptor's story or drop them.
 */
export const OBSERVED_BASE: readonly string[] = [
  "java.lang.String",
  "java.lang.Double",
  "java.lang.Integer",
  "java.lang.Boolean",
];

/**
 * The scripted decision node's Java class allow-list: the descriptor's declared
 * entries plus `OBSERVED_BASE`.
 *
 * Read from the binding descriptor this project already pulled from the tenant
 * (`docs/api/bindings/scripted-decision-next.json`), so the policy has one
 * source and cannot drift from the document the rest of the harness generates
 * its mocks from. Not hand-transcribed: a copied list is a list that goes
 * stale silently.
 */
export function decisionNodeClassAllowList(): string[] {
  if (cached === undefined) {
    cached = [...declaredAllowList(bindingsJsonPath), ...OBSERVED_BASE];
  }
  return cached;
}

let cachedAccessToken: string[] | undefined;

/**
 * The next-gen access-token-modification context's allow-list, from its own
 * descriptor (`docs/api/bindings/oauth2-atm-next.json`) plus the same
 * `OBSERVED_BASE`. Far narrower than the decision node's: it names no
 * `java.util` class at all, so `new java.util.HashSet()` is refused there.
 */
export function accessTokenClassAllowList(): string[] {
  if (cachedAccessToken === undefined) {
    cachedAccessToken = [...declaredAllowList(accessTokenBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedAccessToken;
}

let cachedOidcClaims: string[] | undefined;

/**
 * The next-gen OIDC claims context's allow-list, from its own descriptor
 * (`docs/api/bindings/oidc-claims-next.json`) plus the same `OBSERVED_BASE`.
 */
export function oidcClaimsClassAllowList(): string[] {
  if (cachedOidcClaims === undefined) {
    cachedOidcClaims = [...declaredAllowList(oidcClaimsBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedOidcClaims;
}

let cachedSocialIdp: string[] | undefined;

/**
 * The next-gen social login hooks' allow-list, from the profile transformation's
 * descriptor; the handler node's (`social-provider-handler-next.json`) lists the
 * same classes. From `docs/api/bindings/social-idp-profile-transformation-next.json`
 * (captured 2026-11-10) plus the same `OBSERVED_BASE`. It names no `java.util`
 * class: `nodeState.keys()` there fails with `Access to Java class
 * "java.util.HashSet" is prohibited` (measured the same day).
 */
export function socialIdpClassAllowList(): string[] {
  if (cachedSocialIdp === undefined) {
    cachedSocialIdp = [...declaredAllowList(socialIdpBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedSocialIdp;
}

let cachedConfigProvider: string[] | undefined;

/**
 * The next-gen config provider node context's allow-list, from its own
 * descriptor (`docs/api/bindings/config-provider-node-next.json`, captured
 * 2026-11-10) plus the same `OBSERVED_BASE`. Like the social context's, it
 * names no `java.util` class: `nodeState.keys()` fails with `Access to Java
 * class "java.util.HashSet" is prohibited`, and `new java.util.HashMap()` is
 * `[JavaPackage java.util.HashMap] is not a function` (both measured that day).
 */
export function configProviderClassAllowList(): string[] {
  if (cachedConfigProvider === undefined) {
    cachedConfigProvider = [...declaredAllowList(configProviderBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedConfigProvider;
}

let cachedValidateScope: string[] | undefined;

/**
 * The next-gen validate scope context's allow-list, from its own descriptor
 * (`docs/api/bindings/oauth2-validate-scope-next.json`) plus the same
 * `OBSERVED_BASE`. It names no `java.util` class: a scope list's iterator()
 * fails with `Access to Java class "java.util.ArrayList$Itr" is prohibited`,
 * and clientProperties' sets with the HashSet/TreeSet/LinkedHashSet refusals
 * (measured 2026-11-10).
 */
export function validateScopeClassAllowList(): string[] {
  if (cachedValidateScope === undefined) {
    cachedValidateScope = [...declaredAllowList(validateScopeBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedValidateScope;
}

let cachedMayAct: string[] | undefined;

/**
 * The next-gen may-act context's allow-list, from its own descriptor
 * (`docs/api/bindings/oauth2-may-act-next.json`, captured 2026-11-10) plus
 * the same `OBSERVED_BASE`. It names no `java.util` class: `new
 * java.util.HashMap()` fails with `[JavaPackage java.util.HashMap] is not a
 * function`, and `token.getField("scope")` with the TreeSet shutter.
 */
export function mayActClassAllowList(): string[] {
  if (cachedMayAct === undefined) {
    cachedMayAct = [...declaredAllowList(mayActBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedMayAct;
}

let cachedNameIdMapper: string[] | undefined;

/**
 * The SAML2 NameID mapper context's allow-list, from its own descriptor
 * (`docs/api/bindings/saml2-nameid-mapper-next.json`) plus the same
 * `OBSERVED_BASE`.
 */
export function nameIdMapperClassAllowList(): string[] {
  if (cachedNameIdMapper === undefined) {
    cachedNameIdMapper = [...declaredAllowList(nameIdMapperBindingsJsonPath), ...OBSERVED_BASE];
  }
  return cachedNameIdMapper;
}

function declaredAllowList(path: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const lists =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { allowLists?: unknown }).allowLists
      : undefined;
  if (!Array.isArray(lists) || lists.some((item) => typeof item !== "string")) {
    throw new Error(`rhino-local: ${path} has no allowLists array of strings`);
  }
  return lists as string[];
}
