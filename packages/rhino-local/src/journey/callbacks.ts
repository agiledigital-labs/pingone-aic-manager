/** Callback wire envelopes consumed by aic/callbacks.ts; AM binding effects stay shared. */
import type { CallbackEffect } from "../case/types.ts";
import type { JsonValue } from "../protocol.ts";
import { isDocument } from "../idm/document.ts";
export type WireCallback = {
  type: string;
  output: { name: string; value: JsonValue }[];
  input?: { name: string; value: JsonValue }[];
  /** AM numbers every callback a journey sends, counting up across the whole journey (doc 25). */
  _id?: number;
};
const SUPPORTED = [
  "NameCallback",
  "PasswordCallback",
  "TextInputCallback",
  "TextOutputCallback",
  "HiddenValueCallback",
  "StringAttributeInputCallback",
  "BooleanAttributeInputCallback",
  "TermsAndConditionsCallback",
  "ReCaptchaCallback",
  "ConfirmationCallback",
  "ChoiceCallback",
  "ValidatedCreatePasswordCallback",
  "ValidatedCreateUsernameCallback",
  "RedirectCallback",
  "DeviceProfileCallback",
  "SelectIdPCallback",
];
/** Callbacks whose echoed value is sent in the input only (doc 25). */
const VALUE_IN_INPUT = ["NameCallback", "ValidatedCreateUsernameCallback"];
/** Callbacks AM sends with no `input` key, so nothing answers them (doc 25). */
const NO_INPUT = ["TextOutputCallback", "RedirectCallback"];
export function toWire(
  callbacks: CallbackEffect[],
  absent: (name: string) => never,
): WireCallback[] {
  return callbacks.map((callback, index) => {
    if (!SUPPORTED.includes(callback.type)) absent(`callback wire type: ${callback.type}`);
    const output = Object.entries(callback)
      .filter(
        ([key, value]) =>
          key !== "type" &&
          !(VALUE_IN_INPUT.includes(callback.type) && key === "value") &&
          // Measured: null redirect data sends no redirectData output at all.
          !(callback.type === "RedirectCallback" && key === "redirectData" && value === null),
      )
      .map(([name, value]) => ({ name, value }));
    const out: WireCallback = { type: callback.type, output };
    if (!NO_INPUT.includes(callback.type))
      out.input = [
        {
          name: `IDToken${index + 1}`,
          value:
            callback.type === "StringAttributeInputCallback" || VALUE_IN_INPUT.includes(callback.type)
              ? (callback.value ?? "")
              : callback.type === "BooleanAttributeInputCallback"
                ? (callback.value ?? false)
              : callback.type === "HiddenValueCallback"
                ? (callback.id ?? "")
                : callback.type === "TextInputCallback"
                  ? (callback.defaultText ?? "")
                  : callback.type === "TermsAndConditionsCallback"
                    ? false
                    : callback.type === "ConfirmationCallback"
                      ? 0
                      : callback.type === "ChoiceCallback"
                        ? (callback.defaultChoice ?? 0)
                        : "",
        },
      ];
    if (
      callback.type === "StringAttributeInputCallback" ||
      callback.type === "BooleanAttributeInputCallback" ||
      callback.type === "ValidatedCreatePasswordCallback"
    )
      out.input?.push({ name: `IDToken${index + 1}validateOnly`, value: false });
    // Measured: the username's input repeats the answer's validateOnly.
    if (callback.type === "ValidatedCreateUsernameCallback")
      out.input?.push({ name: `IDToken${index + 1}validateOnly`, value: callback.validateOnly === true });
    return out;
  });
}
/** The callbacks whose text a Validated Username collects. */
export const USERNAME_CALLBACKS: readonly string[] = ["NameCallback", "ValidatedCreateUsernameCallback"];
export function fromWire(
  raw: JsonValue | undefined,
  absent: (name: string) => never,
  /** The callbacks a Validated Username waits on, by index: their answer was measured as `null` too. */
  usernames: ReadonlySet<number> = new Set(),
): CallbackEffect[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) absent("authenticate callbacks shape");
  return raw.map((callback, index) => {
    if (!isDocument(callback) || typeof callback.type !== "string")
      absent("authenticate callback shape");
    if (!SUPPORTED.includes(callback.type)) absent(`callback wire type: ${callback.type}`);
    if (
      !NO_INPUT.includes(callback.type) &&
      (!Array.isArray(callback.input) ||
        !isDocument(callback.input[0]) ||
        (typeof callback.input[0].value !== "string" &&
          !(usernames.has(index) && USERNAME_CALLBACKS.includes(callback.type) && callback.input[0].value === null) &&
          !(
            (callback.type === "TermsAndConditionsCallback" ||
              callback.type === "BooleanAttributeInputCallback") &&
            typeof callback.input[0].value === "boolean"
          ) &&
          !(
            (callback.type === "ConfirmationCallback" || callback.type === "ChoiceCallback") &&
            typeof callback.input[0].value === "number"
          )))
    )
      absent("authenticate callback input shape");
    const effect: CallbackEffect = { type: callback.type };
    if (Array.isArray(callback.output))
      for (const field of callback.output)
        if (isDocument(field) && typeof field.name === "string" && field.value !== undefined)
          effect[field.name] = field.value;
    if (
      Array.isArray(callback.input) &&
      isDocument(callback.input[0]) &&
      callback.input[0].value !== undefined
    )
      effect.value = callback.input[0].value;
    if (
      callback.type === "StringAttributeInputCallback" ||
      callback.type === "BooleanAttributeInputCallback" ||
      callback.type === "ValidatedCreatePasswordCallback" ||
      callback.type === "ValidatedCreateUsernameCallback"
    ) {
      if (
        !Array.isArray(callback.input) ||
        !isDocument(callback.input[1]) ||
        typeof callback.input[1].value !== "boolean"
      )
        absent(`${callback.type} validateOnly input shape`);
      effect.validateOnly = callback.input[1].value;
    }
    return effect;
  });
}
