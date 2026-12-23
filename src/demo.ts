/**
 * The books `cynco-ledger demo` shows: a coffee shop's December, with a little
 * of everything the studio has a page for.
 */
import type { Db } from "./db.ts";
import { createLedger } from "./ledger.ts";
import { shop } from "./shop.ts";

export async function openDemo(db: Db) {
  const ledger = createLedger({ db, pack: shop });
  await ledger.migrate();
  const book = await ledger.openBook({ id: "kedai-kopi", name: "Kedai Kopi", currency: "MYR" });

  await book.record("owner.invested", { id: "start", date: "2026-12-01", amount: "10000.00" });
  await book.bills.create({
    id: "B-77",
    date: "2026-12-01",
    due: "2026-12-31",
    supplier: { id: "landlord", name: "Landlord" },
    lines: [{ net: "2000.00", tax: "160.00", claimTax: false, account: "rent" }],
  });
  await book.record("order.paid", { id: "ord_1", date: "2026-12-03", total: "120.00", tax: "6.00", shipping: "10.00" });
  await book.record("fee.charged", { id: "ord_1", date: "2026-12-03", amount: "3.90" });
  await book.invoices.create({
    id: "INV-1",
    date: "2026-12-04",
    due: "2026-12-18",
    customer: { id: "acme", name: "Acme" },
    taxDue: "on_payment",
    lines: [{ net: "1000.00", tax: "80.00" }],
  });
  await book.record("refund.issued", { id: "re_1", date: "2026-12-05", total: "20.00", tax: "1.00" });
  await book.record("payout.received", { id: "po_1", date: "2026-12-08", amount: "96.10" });
  await book.record("expense.paid", { id: "exp_1", date: "2026-12-09", amount: "45.00", account: "software", note: "Point-of-sale subscription" });
  await book.record("order.paid", { id: "ord_2", date: "2026-12-10", total: "84.00", tax: "4.00" });
  await book.record("fee.charged", { id: "ord_2", date: "2026-12-10", amount: "2.80" });
  await book.invoices.pay("INV-1", { id: "tr_1", date: "2026-12-15", amount: "540.00" });

  return { ledger, book };
}
