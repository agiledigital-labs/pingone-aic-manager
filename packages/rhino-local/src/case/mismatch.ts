import type { AllowUndeclaredChannel, EvidenceChannel, Expect, Mismatch } from "./types.ts";

/**
 * The remedy every undeclared-effect failure ends with. `declared` is true
 * when the failure exists only because the expectation named the channel —
 * reads and log lines are fail-open until then — which is the surprise the
 * hint has to explain.
 */
export function remedy(
  flag: AllowUndeclaredChannel,
  key: keyof Expect,
  noun: string,
  declared: boolean
): string {
  return declared
    ? `; declaring expect.${key} makes it exhaustive — declare this ${noun}, or set allowUndeclared.${flag}: true`
    : `; declare this ${noun} in expect.${key}, or set allowUndeclared.${flag}: true`;
}

export function miss(
  channel: EvidenceChannel,
  path: string,
  expected: string,
  actual: string,
  message: string
): Mismatch {
  return { channel, path, expected, actual, message };
}
