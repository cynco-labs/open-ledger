/**
 * The accounts behind invoices, bills and foreign currency. The ledger finds them by id; their
 * names and codes are yours to change.
 */
import type { Account } from "./recipe.ts";

export const tradeAccounts = [
  { id: "receivable", code: "1200", name: "Owed by customers", type: "asset" },
  { id: "purchase_tax", code: "1300", name: "Tax to claim back", type: "asset" },
  { id: "purchase_tax_not_due", code: "1310", name: "Tax to claim back once paid", type: "asset" },
  { id: "payable", code: "2000", name: "Owed to suppliers", type: "liability" },
  { id: "sales_tax", code: "2100", name: "Sales tax payable", type: "liability" },
  { id: "sales_tax_not_due", code: "2110", name: "Sales tax not due yet", type: "liability" },
  { id: "exchange_adjustments", code: "1290", name: "Exchange adjustments to what is owed", type: "asset" },
  { id: "exchange_gains", code: "4800", name: "Exchange gains and losses", type: "income" },
  { id: "exchange_gains_unrealised", code: "4810", name: "Exchange gains and losses, not yet settled", type: "income" },
  { id: "exchange_gains_cash", code: "4820", name: "Exchange gains and losses on cash", type: "income" },
  { id: "bad_debts", code: "6700", name: "Bad debts", type: "expense" },
] as const satisfies readonly Account[];

export type DocumentKind = "invoice" | "bill";

/** The accounts each kind of document moves. */
export const ROLES = {
  invoice: { owed: "receivable", tax: "sales_tax", taxLater: "sales_tax_not_due" },
  bill: { owed: "payable", tax: "purchase_tax", taxLater: "purchase_tax_not_due" },
} as const;

/**
 * Accounts only invoices and bills may write to, and which. That is what
 * keeps them equal to the documents behind them; Postgres enforces it too.
 */
export const KEPT: ReadonlyMap<string, DocumentKind> = new Map([
  [ROLES.invoice.owed, "invoice"],
  [ROLES.invoice.taxLater, "invoice"],
  [ROLES.bill.owed, "bill"],
  [ROLES.bill.taxLater, "bill"],
]);

/** Accounts the ledger fills in itself, so a line of a document cannot. */
export const FILLED: ReadonlySet<string> = new Set([
  ...Object.values(ROLES).flatMap((roles) => Object.values(roles)),
  "exchange_adjustments",
  "exchange_gains",
  "exchange_gains_unrealised",
  "exchange_gains_cash",
]);
