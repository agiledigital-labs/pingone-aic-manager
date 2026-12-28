import { deepEqual } from "./equal.ts";
import { matchesValue } from "./matcher.ts";
import { STATE_CHANNELS } from "./types.ts";
import type { Expect, ExpectedValue, JsonObject, Mismatch, StateBucket, StateChannel, StateDiff, StateMutation, UnbucketedStateMutation, Unverified } from "./types.ts";
import { defineOwn, formatValue } from "./util.ts";
import { miss, remedy } from "./mismatch.ts";
import type { Strictness } from "./verdict.ts";

interface StateDeclaration {
  channel: StateChannel;
  key: string;
  operation: StateMutation["operation"];
  after?: ExpectedValue;
}

type HandledState = { [K in StateChannel]: Set<string> };

export function reconcileUnbucketedState(
  expect: Expect,
  mutations: UnbucketedStateMutation[],
  strictness: Strictness
): {
  mismatches: Mismatch[];
  unverified: Unverified[];
  handled: HandledState;
} {
  const mismatches: Mismatch[] = [];
  const unverified: Unverified[] = [];
  const handled: HandledState = {
    sharedState: new Set(),
    transientState: new Set(),
    secureState: new Set(),
  };
  for (const mutation of mutations) {
    const declarations = stateDeclarations(expect, mutation.key);
    if (declarations.length === 0) {
      const closed = mutation.possibleBuckets.filter(
        (bucket) => !strictness[bucket]
      );
      if (closed.length > 0) {
        mismatches.push(
          miss(
            "nodeState",
            mutation.key,
            "(none)",
            formatMutation(mutation),
            `nodeState: undeclared ${formatMutation(mutation)}; bucket is unobservable (could be ${mutation.possibleBuckets.join(", ")})` +
              `; declare this key in one of expect.${mutation.possibleBuckets.join("/")}, or set ${closed.map((bucket) => `allowUndeclared.${bucket}: true`).join(" and ")}`
          )
        );
      }
      continue;
    }
    for (const declaration of declarations) {
      handled[declaration.channel].add(declaration.key);
    }
    if (declarations.length !== 1) {
      mismatches.push(
        miss(
          "nodeState",
          mutation.key,
          declarations.map(formatDeclaration).join(" or "),
          formatMutation(mutation),
          `nodeState: ${JSON.stringify(mutation.key)} has multiple bucket expectations, but AIC exposes one unified value`
        )
      );
      continue;
    }
    const declaration = declarations[0];
    if (declaration === undefined) {
      continue;
    }
    if (!mutation.possibleBuckets.includes(declaration.channel)) {
      mismatches.push(
        miss(
          declaration.channel,
          mutation.key,
          formatDeclaration(declaration),
          `${formatMutation(mutation)} in ${mutation.possibleBuckets.join(" or ")}`,
          `${declaration.channel}: ${JSON.stringify(mutation.key)} cannot be attributed to that bucket`
        )
      );
      continue;
    }
    if (!mutationMatchesDeclaration(mutation, declaration)) {
      mismatches.push(
        miss(
          declaration.channel,
          mutation.key,
          formatDeclaration(declaration),
          formatMutation(mutation),
          `${declaration.channel}: ${JSON.stringify(mutation.key)} differed in unified nodeState`
        )
      );
      continue;
    }
    unverified.push({
      channel: declaration.channel,
      path: mutation.key,
      message: `${declaration.channel}: ${JSON.stringify(mutation.key)} ${mutation.operation} value matched, but its bucket is unobservable (could be ${mutation.possibleBuckets.join(", ")})`,
    });
  }
  return { mismatches, unverified, handled };
}

function stateDeclarations(expect: Expect, key: string): StateDeclaration[] {
  const declarations: StateDeclaration[] = [];
  for (const channel of STATE_CHANNELS) {
    const state = expect[channel];
    if (Object.prototype.hasOwnProperty.call(state?.added ?? {}, key)) {
      const after = state?.added?.[key];
      if (after !== undefined) {
        declarations.push({ channel, key, operation: "added", after });
      }
    }
    if (Object.prototype.hasOwnProperty.call(state?.changed ?? {}, key)) {
      const after = state?.changed?.[key];
      if (after !== undefined) {
        declarations.push({ channel, key, operation: "changed", after });
      }
    }
    if ((state?.removed ?? []).includes(key)) {
      declarations.push({ channel, key, operation: "removed" });
    }
  }
  return declarations;
}

function mutationMatchesDeclaration(
  mutation: StateMutation,
  declaration: StateDeclaration
): boolean {
  if (mutation.operation !== declaration.operation) {
    return false;
  }
  if (mutation.operation === "removed") {
    return true;
  }
  return declaration.after !== undefined && matchesValue(declaration.after, mutation.after);
}

function formatMutation(mutation: StateMutation): string {
  if (mutation.operation === "removed") {
    return `removed ${formatValue(mutation.key)}`;
  }
  if (mutation.operation === "added") {
    return `added ${formatValue(mutation.key)}=${formatValue(mutation.after)}`;
  }
  return `changed ${formatValue(mutation.key)} from ${formatValue(mutation.before)} to ${formatValue(mutation.after)}`;
}

function formatDeclaration(declaration: StateDeclaration): string {
  if (declaration.operation === "removed") {
    return `${declaration.channel} removed ${formatValue(declaration.key)}`;
  }
  return `${declaration.channel} ${declaration.operation} ${formatValue(declaration.key)}=${formatValue(declaration.after)}`;
}

function diffState(
  initial: JsonObject,
  final: JsonObject
): { added: JsonObject; changed: JsonObject; removed: string[] } {
  const added: JsonObject = {};
  const changed: JsonObject = {};
  const removed: string[] = [];
  const initialKeys = new Set(Object.keys(initial));
  const finalKeys = new Set(Object.keys(final));
  for (const key of finalKeys) {
    if (!initialKeys.has(key)) {
      const value = final[key];
      if (value !== undefined) {
        defineOwn(added, key, value);
      }
      continue;
    }
    if (!deepEqual(initial[key], final[key])) {
      const value = final[key];
      if (value !== undefined) {
        defineOwn(changed, key, value);
      }
    }
  }
  for (const key of initialKeys) {
    if (!finalKeys.has(key)) {
      removed.push(key);
    }
  }
  removed.sort();
  return { added, changed, removed };
}

export function judgeState(
  channel: "sharedState" | "transientState" | "secureState" | "sessionProperties" | "accessToken",
  expected: StateDiff | undefined,
  bucket: StateBucket,
  allowUndeclared: boolean,
  handled: ReadonlySet<string> = new Set()
): Mismatch[] {
  const actual = diffState(bucket.initial, bucket.final);
  const expectedAdded = expected?.added ?? {};
  const expectedChanged = expected?.changed ?? {};
  const expectedRemoved = expected?.removed ?? [];
  const expectedRemovedSet = new Set(expectedRemoved);
  const mismatches: Mismatch[] = [];

  for (const key of Object.keys(expectedAdded)) {
    if (handled.has(key)) {
      continue;
    }
    const want = expectedAdded[key];
    if (Object.prototype.hasOwnProperty.call(actual.added, key)) {
      if (want !== undefined && !matchesValue(want, actual.added[key])) {
        mismatches.push(
          miss(
            channel,
            key,
            formatValue(want),
            formatValue(actual.added[key]),
            `${channel}: added ${formatValue(key)} differed`
          )
        );
      }
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(actual.changed, key)) {
      mismatches.push(
        miss(
          channel,
          key,
          `added ${formatValue(want)}`,
          `changed to ${formatValue(actual.changed[key])}`,
          `${channel}: ${formatValue(key)} was changed, not added (already present in initial state)`
        )
      );
      continue;
    }
    if (actual.removed.includes(key)) {
      mismatches.push(
        miss(
          channel,
          key,
          `added ${formatValue(want)}`,
          "removed",
          `${channel}: ${formatValue(key)} was removed, not added`
        )
      );
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(bucket.final, key)) {
      mismatches.push(
        miss(
          channel,
          key,
          `added ${formatValue(want)}`,
          `unchanged ${formatValue(bucket.final[key])}`,
          `${channel}: ${formatValue(key)} was unchanged, not added`
        )
      );
      continue;
    }
    mismatches.push(
      miss(
        channel,
        key,
        formatValue(want),
        "<absent>",
        `${channel}: missing added ${formatValue(key)}`
      )
    );
  }

  for (const key of Object.keys(expectedChanged)) {
    if (handled.has(key)) {
      continue;
    }
    const want = expectedChanged[key];
    if (Object.prototype.hasOwnProperty.call(actual.changed, key)) {
      if (want !== undefined && !matchesValue(want, actual.changed[key])) {
        mismatches.push(
          miss(
            channel,
            key,
            formatValue(want),
            formatValue(actual.changed[key]),
            `${channel}: changed ${formatValue(key)} differed`
          )
        );
      }
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(actual.added, key)) {
      mismatches.push(
        miss(
          channel,
          key,
          `changed to ${formatValue(want)}`,
          `added ${formatValue(actual.added[key])}`,
          `${channel}: ${formatValue(key)} was added, not changed (absent from initial state)`
        )
      );
      continue;
    }
    if (actual.removed.includes(key)) {
      mismatches.push(
        miss(
          channel,
          key,
          `changed to ${formatValue(want)}`,
          "removed",
          `${channel}: ${formatValue(key)} was removed, not changed`
        )
      );
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(bucket.final, key)) {
      mismatches.push(
        miss(
          channel,
          key,
          `changed to ${formatValue(want)}`,
          `unchanged ${formatValue(bucket.final[key])}`,
          `${channel}: ${formatValue(key)} did not change`
        )
      );
      continue;
    }
    mismatches.push(
      miss(
        channel,
        key,
        formatValue(want),
        "<absent>",
        `${channel}: missing changed ${formatValue(key)}`
      )
    );
  }

  for (const key of expectedRemoved) {
    if (handled.has(key)) {
      continue;
    }
    if (actual.removed.includes(key)) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(bucket.final, key)) {
      mismatches.push(
        miss(
          channel,
          key,
          "removed",
          formatValue(bucket.final[key]),
          `${channel}: ${formatValue(key)} was not removed`
        )
      );
      continue;
    }
    mismatches.push(
      miss(
        channel,
        key,
        "removed",
        "<absent from initial state>",
        `${channel}: ${formatValue(key)} was absent, not removed`
      )
    );
  }

  if (allowUndeclared) {
    return mismatches;
  }

  const mentioned = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(expectedAdded, key) ||
    Object.prototype.hasOwnProperty.call(expectedChanged, key) ||
    expectedRemovedSet.has(key);

  for (const key of Object.keys(actual.added)) {
    if (mentioned(key)) {
      continue;
    }
    mismatches.push(
      miss(
        channel,
        key,
        "(none)",
        formatValue(actual.added[key]),
        `${channel}: undeclared added ${formatValue(key)}${remedy(channel, channel, "key", false)}`
      )
    );
  }
  for (const key of Object.keys(actual.changed)) {
    if (mentioned(key)) {
      continue;
    }
    mismatches.push(
      miss(
        channel,
        key,
        "(none)",
        formatValue(actual.changed[key]),
        `${channel}: undeclared changed ${formatValue(key)}${remedy(channel, channel, "key", false)}`
      )
    );
  }
  for (const key of actual.removed) {
    if (mentioned(key)) {
      continue;
    }
    mismatches.push(
      miss(
        channel,
        key,
        "(none)",
        "removed",
        `${channel}: undeclared removed ${formatValue(key)}${remedy(channel, channel, "key", false)}`
      )
    );
  }
  return mismatches;
}
