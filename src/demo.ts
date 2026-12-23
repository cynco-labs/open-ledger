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

  await book.evidence.addStatement({
    id: "bank-2026-12",
    account: "bank",
    source: "The bank's statement for December",
    from: "2026-12-01",
    to: "2026-12-31",
    opening: "0.00",
    closing: "10391.10",
    lines: [
      { date: "2026-12-01", description: "DUITNOW FROM A RAHMAN", in: "10000.00" },
      { date: "2026-12-08", description: "STRIPE PAYOUT", in: "96.10" },
      { date: "2026-12-09", description: "POS SUBSCRIPTION", out: "45.00" },
      { date: "2026-12-15", description: "IBG ACME INV-1", in: "540.00" },
      { date: "2026-12-22", description: "DUITNOW TO H LIM", out: "200.00" },
    ],
  });
  await book.evidence.addDocument({
    id: "B-77", kind: "bill", number: "B-77", source: "Landlord's bill for December", date: "2026-12-01", party: "Landlord", total: "2160.00", lines: ["2000.00", "160.00"],
    text: "Bill B-77. Rent for December 2,000.00, service tax 160.00, total 2,160.00",
  });

  await book.record("owner.invested", { id: "start", date: "2026-12-01", amount: "10000.00", evidence: ["bank-2026-12#1"] });
  await book.bills.create({
    id: "B-77",
    date: "2026-12-01",
    due: "2026-12-31",
    supplier: { id: "landlord", name: "Landlord" },
    lines: [{ net: "2000.00", tax: "160.00", claimTax: false, account: "rent" }],
    evidence: ["B-77"],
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
  await book.record("payout.received", { id: "po_1", date: "2026-12-08", amount: "96.10", evidence: ["bank-2026-12#2"] });
  await book.record("expense.paid", { id: "exp_1", date: "2026-12-09", amount: "45.00", account: "software", note: "Point-of-sale subscription", evidence: ["bank-2026-12#3"] });
  await book.record("order.paid", { id: "ord_2", date: "2026-12-10", total: "84.00", tax: "4.00" });
  await book.record("fee.charged", { id: "ord_2", date: "2026-12-10", amount: "2.80" });
  await book.invoices.pay("INV-1", { id: "tr_1", date: "2026-12-15", amount: "540.00", evidence: ["bank-2026-12#4"] });
  // The last line of the statement is left for the studio to point at.

  return { ledger, book };
}
