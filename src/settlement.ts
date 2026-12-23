/**
 * What an invoice or bill still owes, and how much of its tax is due. Pure.
 *
 * Every change to a document is worked out the same way: take where it
 * stands, work out where it should stand after, and post the difference.
 *
 * What is owed is counted in the document's own currency. What the books
 * carry it at, and its tax, are in the book's. When the two currencies are
 * the same, so are the figures, and no exchange difference can arise.
 */
import { divide } from "./exchange.ts";
import { credit, debit, type Line } from "./recipe.ts";
import { ROLES, type DocumentKind } from "./trade.ts";

export interface Standing {
  /** Invoiced, less credit notes. Tax included. */
  billed: bigint;
  /** The tax within `billed`. */
  billedTax: bigint;
  /** Paid, less money returned. */
  paid: bigint;
  writtenOff: bigint;
  /** What the books carry the rest at, in the book's currency. */
  carried: bigint;
  /** The tax in the book's currency, fixed at the document's own rate. */
  tax: bigint;
  /** Whether tax falls due as the document is paid, not when it is issued. */
  taxOnPayment: boolean;
}

export const NOTHING: Standing = { billed: 0n, billedTax: 0n, paid: 0n, writtenOff: 0n, carried: 0n, tax: 0n, taxOnPayment: false };

export const outstanding = ({ billed, paid, writtenOff }: Pick<Standing, "billed" | "paid" | "writtenOff">): bigint => billed - paid - writtenOff;

/**
 * How much of the tax is due. When it follows payment, a part payment makes
 * the same part of the tax due, to the nearest unit. Working from the total
 * paid so far keeps rounding from building up: the last payment always makes
 * exactly the rest due.
 */
export function taxDue({ billed, tax, paid, taxOnPayment }: Standing): bigint {
  if (!taxOnPayment || paid >= billed) return tax;
  return paid <= 0n ? 0n : divide(tax * paid, billed);
}

/** The tax still waiting for payment. Once written off, it never falls due. */
const taxLater = (at: Standing): bigint => (at.writtenOff > 0n ? 0n : at.tax - taxDue(at));

/**
 * What the books carry a debt at after it changes by `change`, a change worth
 * `value` today. Settling part of a debt takes off the same part of what it is
 * carried at; any difference from `value` is an exchange gain or loss. New
 * debt is carried at what it is worth.
 */
export function carry(owed: bigint, carried: bigint, change: bigint, value: bigint): bigint {
  const left = owed + change;
  if (change === 0n) return carried;
  if (owed === 0n || owed > 0n === change > 0n) return carried + value;
  if (left === 0n) return 0n;
  if (left > 0n === owed > 0n) return divide(carried * left, owed);
  // It settled all that was owed and went past it, so now the other side owes.
  return divide(value * left, change);
}

/** The lines that move a document from one standing to the next. */
export function movement(kind: DocumentKind, before: Standing, after: Standing): Line[] {
  const roles = ROLES[kind];
  // An invoice is owed to you, so it grows by debits. A bill is its mirror.
  const side = kind === "invoice" ? 1n : -1n;
  return [
    signed(roles.owed, side * (after.carried - before.carried)),
    signed(roles.tax, -side * (taxDue(after) - taxDue(before))),
    signed(roles.taxLater, -side * (taxLater(after) - taxLater(before))),
  ].filter((line) => line.debit !== 0n || line.credit !== 0n);
}

/** A debit, or a credit if the amount is negative. */
export const signed = (account: string, amount: bigint, foreign?: bigint): Line =>
  amount >= 0n ? debit(account, amount, foreign) : credit(account, -amount, foreign);

/** The line that makes `lines` balance, or none if they already do. */
export function balancing(account: string, lines: readonly Line[]): Line[] {
  const short = lines.reduce((sum, line) => sum + line.credit - line.debit, 0n);
  return short === 0n ? [] : [signed(account, short)];
}
