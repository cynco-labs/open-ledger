/**
 * A recipe turns something that happened ("order.paid") into the debits and
 * credits that record it. A pack is a chart of accounts and the recipes that
 * use it.
 */

import type { Cite } from "./evidence.ts";
import { FILLED } from "./trade.ts";

export const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/** Assets and expenses grow by debits; everything else grows by credits. */
export const growsByDebit = (type: AccountType): boolean => type === "asset" || type === "expense";

export interface Account {
  /** The name your code uses, such as `payment_fees`. */
  id: string;
  /** The number an accountant sorts by, such as `6000`. */
  code: string;
  name: string;
  type: AccountType;
  /**
   * For money kept in another currency, such as a US dollar bank account.
   * Leave it out for the book's own currency.
   */
  currency?: string;
  /** Someone outside sends statements of it, such as a bank, so books kept from evidence need them. */
  statements?: boolean;
}

/** One side of an entry, in the currency's smallest unit. */
export interface Line {
  account: string;
  debit: bigint;
  credit: bigint;
  /** On an account kept in another currency, the same amount in that currency. */
  foreign?: bigint;
}

export const debit = (account: string, amount: bigint, foreign?: bigint): Line => ({ account, debit: amount, credit: 0n, ...(foreign === undefined ? {} : { foreign }) });
export const credit = (account: string, amount: bigint, foreign?: bigint): Line => ({ account, debit: 0n, credit: amount, ...(foreign === undefined ? {} : { foreign }) });

/**
 * What an event takes. `expense` is the id of an expense account. A `?` makes
 * the field optional; an optional amount reads as zero when left out.
 */
export type FieldKind = "money" | "money?" | "text" | "text?" | "expense";
export type Fields = Readonly<Record<string, FieldKind>>;

type Value<K extends FieldKind> = K extends "money" | "money?" ? bigint : K extends "text?" ? string | undefined : string;
type OptionalField<F extends Fields> = { [K in keyof F]: F[K] extends `${string}?` ? K : never }[keyof F];

// A type, not an interface: only a type is accepted where any event is.
type Occurrence = {
  /** Your own id for it, such as the order id. Recording it twice is safe. */
  id: string;
  /** The day it happened, YYYY-MM-DD. */
  date: string;
  /** The statement lines and documents it rests on. */
  evidence?: readonly Cite[];
};

/** What the caller sends: amounts as decimal strings. */
export type EventInput<F extends Fields> = Occurrence & {
  [K in Exclude<keyof F, OptionalField<F>>]: string;
} & { [K in OptionalField<F>]?: string | undefined };

/** What a recipe receives: amounts already checked, in smallest units. */
export type Values<F extends Fields> = Omit<Occurrence, "evidence"> & { readonly [K in keyof F]: Value<F[K]> };

export interface EventRecipe<F extends Fields = Fields> {
  /** One sentence saying when to record this. */
  readonly when: string;
  readonly fields: F;
  /** Refuses values that make no sense together, naming the field at fault. */
  check?(values: Values<F>): { field: string; message: string } | undefined;
  /** The entry to write. Lines of zero are left out. */
  entry(values: Values<F>): { description: string; lines: Line[] };
}

export type Events = Readonly<Record<string, EventRecipe>>;

export interface Pack<E extends Events = Events> {
  readonly accounts: readonly Account[];
  readonly events: E;
}

/** Declares one event, inferring its input type from `fields`. */
export const defineEvent = <const F extends Fields>(recipe: EventRecipe<F>): EventRecipe<F> => recipe;

const ACCOUNT_ID = /^[a-z][a-z0-9_]{0,62}$/;

/** What is wrong with an account's own details, or nothing. */
export function accountFault(account: Account): string | undefined {
  if (!ACCOUNT_ID.test(account.id)) return `Account id "${account.id}" must be lower_snake_case.`;
  if (!account.code.trim() || !account.name.trim()) return `Account "${account.id}" needs a code and a name.`;
  if (!ACCOUNT_TYPES.includes(account.type)) return `Account "${account.id}" must be one of: ${ACCOUNT_TYPES.join(", ")}.`;
  if (account.currency !== undefined) {
    if (!/^[A-Z]{3}$/.test(account.currency)) return `Account "${account.id}" has the currency "${account.currency}". Use a three-letter code such as "USD".`;
    if (account.type !== "asset" && account.type !== "liability") return `Account "${account.id}" is ${account.type}, which is always in the book's own currency.`;
    if (FILLED.has(account.id)) return `Account "${account.id}" is filled in by the ledger, in the book's own currency.`;
  }
  return undefined;
}

/** Declares a pack. Mistakes in it throw here, at start-up, not on a sale. */
export function definePack<const E extends Events>(pack: Pack<E>): Pack<E> {
  const ids = new Set<string>();
  const codes = new Set<string>();
  for (const account of pack.accounts) {
    const fault = accountFault(account);
    if (fault) throw new TypeError(fault);
    if (ids.has(account.id)) throw new TypeError(`Two accounts have the id "${account.id}".`);
    if (codes.has(account.code)) throw new TypeError(`Two accounts have the code "${account.code}".`);
    ids.add(account.id);
    codes.add(account.code);
  }
  for (const [name, event] of Object.entries(pack.events)) {
    if (!/^[a-z0-9_.-]{1,64}$/.test(name)) throw new TypeError(`Event name "${name}" may use a-z, 0-9, dot, dash and underscore.`);
    if (/^(invoice|bill|exchange)\./.test(name)) throw new TypeError(`Event "${name}": names starting with "invoice.", "bill." and "exchange." are the ledger's own.`);
    for (const reserved of ["id", "date", "evidence"]) {
      if (reserved in event.fields) throw new TypeError(`Event "${name}" cannot declare "${reserved}": every event already has it.`);
    }
  }
  return pack;
}
