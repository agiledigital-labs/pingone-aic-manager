// Scripted-decision bindings shared by BOTH engine generations. Layered on top
// of rhino-1.7.14.d.ts + common.d.ts. The next-gen and legacy overlays add only
// the globals unique to each generation.
//
// nodeState/secrets shapes are transcribed from the next-gen binding metadata
// (docs/api/bindings/scripted-decision-next.json) and confirmed present on the
// legacy engine too (probe 2026-06-04). On legacy, nodeState.get() returns a
// Java JsonValue needing .asString()/.asMap(); on next-gen it returns a coerced
// JS value — a return-shape difference, not a presence one.

declare function _nodeStateGet(
  key: StringLike
): Record<string, any> | JavaString | boolean | null | undefined;
declare function _nodeStateGet(
  key: "objectAttributes"
): Record<string, any> | null | undefined;

interface NodeState {
  get: typeof _nodeStateGet;
  getObject: (key: StringLike) => object | null | undefined;
  /** True if the key is set in any state. */
  isDefined: (key: StringLike) => boolean;
  /** All defined state keys. */
  keys: () => object;
  /** Remove a key from shared state. */
  remove: (key: StringLike) => void;
  putShared: (key: StringLike, value: any) => NodeState;
  putTransient: (key: StringLike, value: any) => NodeState;
  mergeShared: (object: object) => NodeState;
  mergeTransient: (object: object) => NodeState;
}
declare const nodeState: NodeState;

declare const requestParameters: RequestMap;
declare const requestHeaders: RequestMap;

/** What a validated username or password callback was sent. */
interface ValidatedInput {
  readonly value: string;
  readonly validateOnly: boolean;
}

// Accessors for callbacks returned from a previous pass through this node.
interface Callbacks {
  isEmpty(): boolean;
  getNameCallbacks(): JavaArray<string>;
  getPasswordCallbacks(): JavaArray<string>;
  getHiddenValueCallbacks(): object;
  /** The indexes chosen in each choice callback, one unless it allows several. */
  getChoiceCallbacks(): JavaArray<{
    readonly [index: number]: number | undefined;
    readonly length: number;
  }>;
  getConfirmationCallbacks(): JavaArray<number>;
  getTextInputCallbacks(): JavaArray<string>;
  getStringAttributeInputCallbacks(): JavaArray<string>;
  getNumberAttributeInputCallbacks(): JavaArray<number>;
  getBooleanAttributeInputCallbacks(): JavaArray<boolean>;
  getDeviceProfileCallbacks(): JavaArray<string>;
  getKbaCreateCallbacks(): JavaArray<string>;
  getSelectIdPCallbacks(): JavaArray<string>;
  getTermsAndConditionsCallbacks(): JavaArray<boolean>;
  getLanguageCallbacks(): JavaArray<string>;
  getIdpCallbacks(): JavaArray<string>;
  getValidatedUsernameCallbacks(): JavaArray<ValidatedInput>;
  getValidatedPasswordCallbacks(): JavaArray<ValidatedInput>;
  getHttpCallbacks(): JavaArray<string>;
  getX509CertificateCallbacks(): JavaArray<string>;
  getConsentMappingCallbacks(): JavaArray<boolean>;
}
declare const callbacks: Callbacks;

interface Identity {
  // Method syntax (not an arrow property) so next-gen can merge a typed
  // attribute-name overload onto it (decision-node-next.d.ts + AmUserAttribute).
  getAttributeValues(attributeName: string): JavaArray<string>;
  getName(): string;
  getUniversalId(): string;
  setAttribute(attributeName: string, attributeValues: string[]): void;
  addAttribute(attributeName: string, attributeValue: string): void;
  store(): void;
  exists(): boolean;
}
interface IdRepository {
  getIdentity(uuid: StringLike): Identity;
}
declare const idRepository: IdRepository;

// Both engines let you set the journey outcome by assigning `outcome`
// (next-gen also offers the `action` binding — see decision-node-next.d.ts).
declare let outcome: StringLike | undefined;

interface ExistingSession {
  Principal: string;
  // A wrapped Java map, not a plain object (docs/api/12-script-bindings-matrix.md,
  // "existingSession access surface", measured 2026-09-14). Values are strings,
  // and `get` of an absent key is `null`. `keySet()` exists and throws, and
  // `hasOwnProperty` is absent, so neither is declared.
  get(key: string): string | null;
  containsKey(key: string): boolean;
  size(): number;
}
// AM leaves this name undeclared when no authenticated session is supplied.
// Guard with `typeof existingSession !== "undefined"` before reading it.
declare const existingSession: ExistingSession | undefined;

// Present on both engines (verified 2026-06-04).
declare const resumedFromSuspend: boolean;
