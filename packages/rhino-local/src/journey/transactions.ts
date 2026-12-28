/**
 * The transactions AM makes of authorize requests whose client pins its journey (`treeName`): the
 * request is answered with an advice, the advice runs the journey, and the session the journey gives
 * finishes the request, once.
 *
 * Measured 2026-12-29 (docs/api/05-oauth2-oidc.md, "What a pinned client's transaction accepts").
 */
import { randomUUID } from "node:crypto";

export type Transaction = {
  readonly client: string;
  readonly tree: string;
  /** The session its journey gave. */
  session?: string;
  used?: boolean;
};

export class Transactions {
  private held = new Map<string, Transaction>();
  inherit(parent: Transactions): void { this.held = structuredClone(parent.held); }
  /** Starts one, and returns its id. */
  begin(client: string, tree: string): string {
    const id = randomUUID();
    this.held.set(id, { client, tree });
    return id;
  }
  /** Gives one the session its journey made. False when it has one already: AM approves a transaction once. */
  approve(id: string, session: string): boolean {
    const transaction = this.held.get(id)!;
    if (transaction.session !== undefined) return false;
    transaction.session = session;
    return true;
  }
  get(id: string | undefined): Transaction | undefined { return id === undefined ? undefined : this.held.get(id); }
}

/** The `authIndexValue` that asks for a transaction's journey, as AM writes it. */
export const advice = (id: string): string =>
  `<Advices>\n    <AttributeValuePair>\n        <Attribute name="TransactionConditionAdvice"/>\n        <Value>${id}</Value>\n    </AttributeValuePair>\n</Advices>\n`;
/** The transaction an advice names, or undefined when it is some other advice. */
export const transactionIn = (text: string): string | undefined =>
  /^\s*<Advices>\s*<AttributeValuePair>\s*<Attribute name="TransactionConditionAdvice"\/>\s*<Value>([^<\s]+)<\/Value>\s*<\/AttributeValuePair>\s*<\/Advices>\s*$/.exec(text)?.[1];
