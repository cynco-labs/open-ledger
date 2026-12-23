import assert from "node:assert/strict";
import { test } from "node:test";
import { createLedger, defineEvent, definePack, credit, debit, type Book, type Events } from "../src/index.ts";
import { shop } from "../src/shop.ts";
import { openShop, refused } from "./support.ts";

const customer = { id: "c1", name: "Acme" };
const supplier = { id: "s1", name: "Landlord" };

/** An account's balance, positive on the side it grows. */
async function balance(book: Book<Events>, account: string, asOf = "2028-12-31"): Promise<string> {
  return (await book.history(account, { from: "2020-01-01", to: asOf })).closing;
}
async function balances(book: Book<Events>, ...accounts: string[]): Promise<string[]> {
  return Promise.all(accounts.map((account) => balance(book, account)));
}

test("Malaysia: service tax falls due as customers pay, and tax on purchases is a cost", async () => {
  const { ledger, book } = await openShop();
  // RM1,000 at 8%.
  await book.invoices.create({ id: "INV-1", date: "2026-10-01", due: "2026-10-31", customer, taxDue: "on_payment", lines: [{ net: "1000.00", tax: "80.00" }] });
  assert.deepEqual(await balances(book, "receivable", "sales", "sales_tax", "sales_tax_not_due"), ["1080.00", "1000.00", "0.00", "80.00"]);

  // A quarter of it is paid, so a quarter of the tax is due.
  await book.invoices.pay("INV-1", { id: "p1", date: "2026-11-05", amount: "270.00" });
  assert.deepEqual(await balances(book, "receivable", "bank", "sales_tax", "sales_tax_not_due"), ["810.00", "270.00", "20.00", "60.00"]);
  assert.equal((await book.invoices.get("INV-1"))?.taxNotDue, "60.00");

  // Twelve months on, the rest of the tax is due although nobody paid.
  await book.invoices.makeTaxDue("INV-1", { id: "12m", date: "2027-10-02" });
  assert.deepEqual(await balances(book, "sales_tax", "sales_tax_not_due"), ["80.00", "0.00"]);
  await book.invoices.pay("INV-1", { id: "p2", date: "2027-11-01", amount: "810.00" });
  assert.deepEqual(await balances(book, "receivable", "sales_tax", "sales_tax_not_due"), ["0.00", "80.00", "0.00"]);
  assert.equal((await book.invoices.get("INV-1"))?.status, "paid");

  // Tax that cannot be claimed back is part of what the rent cost.
  await book.bills.create({ id: "B-1", date: "2026-10-01", due: "2026-10-31", supplier, lines: [{ net: "2000.00", tax: "160.00", claimTax: false, account: "rent" }] });
  assert.deepEqual(await balances(book, "rent", "payable", "purchase_tax"), ["2160.00", "2160.00", "0.00"]);
  assert.equal((await ledger.verify()).ok, true);
});

test("United Kingdom: VAT is due on the invoice, purchases are claimed back, the difference is paid", async () => {
  const { ledger, db } = await openShop();
  const book = await createLedger({ db, pack: shop }).openBook({ id: "uk", name: "UK Ltd", currency: "GBP" });
  // 20% on sales of 500, 20% on a purchase of 200.
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-31", customer, taxDue: "on_invoice", lines: [{ net: "500.00", tax: "100.00" }] });
  await book.bills.create({ id: "1", date: "2026-10-02", due: "2026-10-31", supplier, taxDue: "on_invoice", lines: [{ net: "200.00", tax: "40.00", claimTax: true, account: "software" }] });
  assert.deepEqual(await balances(book, "sales_tax", "purchase_tax", "software", "payable"), ["100.00", "40.00", "200.00", "240.00"]);
  await book.record("tax.paid", { id: "q4", date: "2027-01-31", amount: "60.00", claimed: "40.00" });
  assert.deepEqual(await balances(book, "sales_tax", "purchase_tax", "bank"), ["0.00", "0.00", "-60.00"]);

  // Cash accounting: neither side counts until money moves.
  await book.invoices.create({ id: "2", date: "2026-11-01", due: "2026-11-30", customer, taxDue: "on_payment", lines: [{ net: "100.00", tax: "20.00" }] });
  await book.bills.create({ id: "2", date: "2026-11-01", due: "2026-11-30", supplier, taxDue: "on_payment", lines: [{ net: "50.00", tax: "10.00", claimTax: true, account: "software" }] });
  assert.deepEqual(await balances(book, "sales_tax", "sales_tax_not_due", "purchase_tax", "purchase_tax_not_due"), ["0.00", "20.00", "0.00", "10.00"]);
  await book.bills.pay("2", { id: "x", date: "2026-11-30", amount: "30.00" });
  assert.deepEqual(await balances(book, "purchase_tax", "purchase_tax_not_due"), ["5.00", "5.00"]);
  // Giving up on it drops the tax that never fell due; only the sale is lost.
  await book.invoices.writeOff("2", { id: "w", date: "2027-06-01", reason: "Closed down" });
  assert.deepEqual(await balances(book, "sales_tax", "sales_tax_not_due", "bad_debts"), ["0.00", "0.00", "100.00"]);
  assert.equal((await book.invoices.get("2"))?.status, "written_off");
  assert.equal((await ledger.verify()).ok, true);
});

test("thirds of a cent never go missing: the last payment settles the tax exactly", async () => {
  const { book } = await openShop();
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-01", customer, taxDue: "on_payment", lines: [{ net: "0.99", tax: "0.01" }, { net: "98.90", tax: "0.10" }] });
  for (const i of [1, 2, 3]) {
    await book.invoices.pay("1", { id: `p${i}`, date: "2026-10-02", amount: i === 3 ? "33.34" : "33.33" });
  }
  assert.deepEqual(await balances(book, "receivable", "sales_tax", "sales_tax_not_due"), ["0.00", "0.11", "0.00"]);
});

test("a credit note after payment leaves money to give back", async () => {
  const { book } = await openShop();
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-31", customer, taxDue: "on_payment", lines: [{ net: "100.00", tax: "8.00" }] });
  await book.invoices.pay("1", { id: "p", date: "2026-10-05", amount: "108.00" });
  await book.invoices.credit("1", { id: "CN-1", date: "2026-10-09", lines: [{ net: "25.00", tax: "2.00" }] });
  const after = await book.invoices.get("1");
  assert.deepEqual([after?.status, after?.outstanding, after?.credited, after?.total], ["overpaid", "-27.00", "27.00", "108.00"]);
  await book.invoices.refund("1", { id: "r", date: "2026-10-10", amount: "27.00" });
  assert.equal((await book.invoices.get("1"))?.status, "paid");
  assert.deepEqual(await balances(book, "receivable", "bank", "sales", "sales_tax"), ["0.00", "81.00", "75.00", "6.00"]);

  await book.invoices.create({ id: "2", date: "2026-10-01", due: "2026-10-31", customer, lines: [{ net: "10.00" }] });
  await book.invoices.credit("2", { id: "CN-2", date: "2026-10-01", lines: [{ net: "10.00" }] });
  assert.equal((await book.invoices.get("2"))?.status, "credited");
});

test("a bounced payment is owed again, with its tax", async () => {
  const { book } = await openShop();
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-31", customer, taxDue: "on_payment", lines: [{ net: "100.00", tax: "8.00" }] });
  await book.invoices.pay("1", { id: "cheque", date: "2026-10-05", amount: "54.00" });
  await book.invoices.pay("1", { id: "cash", date: "2026-10-06", amount: "27.00" });
  await book.invoices.refund("1", { id: "bounced", date: "2026-10-08", amount: "54.00" });
  assert.deepEqual(await balances(book, "receivable", "bank", "sales_tax", "sales_tax_not_due"), ["81.00", "27.00", "2.00", "6.00"]);
});

test("asking twice writes once, whatever happened in between", async () => {
  const { book } = await openShop();
  const invoice = { id: "1", date: "2026-10-01", due: "2026-10-31", customer, taxDue: "on_payment", lines: [{ net: "100.00", tax: "8.00" }] } as const;
  const payment = { id: "p", date: "2026-10-05", amount: "50.00" };
  await book.invoices.create(invoice);
  await book.invoices.pay("1", payment);
  await book.invoices.pay("1", { id: "q", date: "2026-10-06", amount: "58.00" });
  await book.close("2026-12-31");
  assert.equal((await book.invoices.create(invoice)).created, false);
  assert.equal((await book.invoices.pay("1", payment)).created, false);
  await refused("conflict", book.invoices.create({ ...invoice, due: "2026-11-30" }));
  await refused("conflict", book.invoices.create({ ...invoice, taxDue: "on_invoice" }));
  await refused("conflict", book.invoices.create({ ...invoice, customer: { id: "c2", name: "Acme" } }));
  await refused("conflict", book.invoices.pay("1", { ...payment, amount: "51.00" }));
  await refused("period_closed", book.invoices.create({ ...invoice, id: "2" }));
});

test("mistakes come off in the order they went on", async () => {
  const { book } = await openShop();
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-31", customer, lines: [{ net: "100.00" }] });
  const first = await book.invoices.pay("1", { id: "p", date: "2026-10-05", amount: "40.00" });
  const off = await book.invoices.writeOff("1", { id: "w", date: "2026-10-06", reason: "Gone" });
  assert.match((await refused("invalid", book.invoices.pay("1", { id: "late", date: "2026-10-07", amount: "60.00" }))).message, /Reverse the write-off first/);
  await refused("conflict", book.invoices.void("1", { reason: "Mistake" }));
  await refused("conflict", book.reverse(first.entryId, { reason: "Mistake" }));
  await book.reverse(off.entryId, { reason: "They paid" });
  await book.reverse(first.entryId, { reason: "Wrong invoice" });
  assert.equal((await book.invoices.get("1"))?.outstanding, "100.00");
  assert.equal((await book.invoices.void("1", { reason: "Mistake" })).created, true);
  assert.equal((await book.invoices.void("1", { reason: "Mistake" })).created, false);
  const gone = await book.invoices.get("1");
  assert.deepEqual([gone?.status, gone?.outstanding, gone?.history.length], ["void", "0.00", 6]);
  await refused("invalid", book.invoices.pay("1", { id: "again", date: "2026-10-07", amount: "1.00" }));
  await refused("conflict", book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-31", customer, lines: [{ net: "100.00" }] }));
});

test("every mistake is named at once, and nothing about tax is guessed", async () => {
  const { book } = await openShop();
  const { problems } = await refused(
    "invalid",
    book.bills.create({ id: "1", date: "2026-10-09", due: "2026-10-01", supplier: { id: "", name: "" }, lines: [{ net: "10", tax: "1.00", account: "rnet" }, { net: "5.00", tax: "1.00", claimTax: true, account: "purchase_tax" }] }),
  );
  assert.deepEqual(problems.map((p) => p.path), ["due", "supplier", "lines[0].account", "lines[0].claimTax", "lines[1].account", "taxDue"]);
  assert.deepEqual(problems[2]?.suggestions, ["rent"]);

  await book.invoices.create({ id: "1", date: "2026-10-09", due: "2026-10-09", customer, lines: [{ net: "10.00" }] });
  assert.match((await refused("invalid", book.invoices.pay("1", { id: "p", date: "2026-10-09", amount: "10.01" }))).message, /Only 10\.00 is still owed/);
  await refused("invalid", book.invoices.pay("1", { id: "p", date: "2026-10-08", amount: "1.00" }));
  await refused("invalid", book.invoices.pay("1", { id: "p", date: "2026-10-09", amount: "1.00", account: "sales" }));
  await refused("invalid", book.invoices.refund("1", { id: "p", date: "2026-10-09", amount: "1.00" }));
  await refused("invalid", book.invoices.credit("1", { id: "p", date: "2026-10-09", lines: [{ net: "10.01" }] }));
  await refused("invalid", book.invoices.create({ id: "2", date: "2026-10-09", due: "2026-10-09", customer, lines: [] }));
  await refused("not_found", book.invoices.pay("9", { id: "p", date: "2026-10-09", amount: "1.00" }));
  assert.equal(await book.invoices.get("9"), null);
  assert.equal((await book.entries()).entries.length, 1);
});

test("nothing is owed without an invoice or bill behind it", async () => {
  const { db, ledger, book } = await openShop();
  const lines = [{ account: "receivable", debit: "5.00" }, { account: "sales", credit: "5.00" }];
  assert.match((await refused("invalid", book.post({ key: "x", date: "2026-10-01", description: "x", lines }))).message, /book\.invoices/);
  const event = defineEvent({ when: "x", fields: { amount: "money" }, entry: ({ amount }) => ({ description: "x", lines: [debit("receivable", amount), credit("sales", amount)] }) });
  assert.throws(() => definePack({ accounts: [], events: { "invoice.paid": event } }), /ledger's own/);
  const byHand = `with e as (insert into cynco_ledger.entries (book_id, key, date, description, total, line_count) values ('shop', 'k', '2026-10-01', 'x', 5, 2) returning id)
    insert into cynco_ledger.lines (entry_id, book_id, line_no, account_id, debit, credit)
    select e.id, 'shop', l.* from e, (values (1, 'receivable', 5, 0), (2, 'sales', 0, 5)) l (n, a, d, c)`;
  await assert.rejects(db.query(byHand), /Only an invoice or a bill/);
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-01", customer, lines: [{ net: "10.00" }] });
  for (const sql of ["update cynco_ledger.documents set due = '2030-01-01'", "delete from cynco_ledger.documents", "truncate cynco_ledger.documents cascade"]) {
    await assert.rejects(db.query(sql), /cannot be changed/, sql);
  }
  await db.query("alter table cynco_ledger.lines disable trigger owed_has_a_document");
  await db.query(byHand);
  assert.deepEqual((await ledger.verify()).problems.map((p) => p.message), [
    'The protection "owed_has_a_document" is switched off or missing.',
    "Something is owed here with no invoice or bill behind it.",
  ]);
});

test("lateness is counted from the due date, and lists page in due order", async () => {
  const { book } = await openShop();
  const due = { a: "2026-12-31", b: "2026-12-30", c: "2026-12-01", d: "2026-11-30", e: "2026-10-02", f: "2026-10-01" };
  for (const [id, day] of Object.entries(due)) {
    await book.invoices.create({ id, date: "2026-09-01", due: day, customer: { id: id < "d" ? "c1" : "c2", name: id }, lines: [{ net: "1.00" }] });
  }
  await book.invoices.create({ id: "paid", date: "2026-09-01", due: "2026-09-02", customer, lines: [{ net: "7.00" }] });
  await book.invoices.pay("paid", { id: "p", date: "2027-01-01", amount: "7.00" });
  const { rows, totals } = await book.invoices.aging({ asOf: "2027-01-01" });
  assert.deepEqual(totals, { notDue: "0.00", days1to30: "2.00", days31to60: "2.00", days61to90: "0.00", over90: "2.00", total: "6.00" });
  assert.deepEqual(rows.map((r) => [r.customer.id, r.total]), [["c1", "3.00"], ["c2", "3.00"]]);
  // The day before it was paid, it was still owed.
  assert.equal((await book.invoices.aging({ asOf: "2026-12-31" })).totals.total, "13.00");

  const late = { status: "open", dueBefore: "2026-12-31", limit: 3 } as const;
  const first = await book.invoices.list(late);
  const second = await book.invoices.list({ ...late, cursor: first.nextCursor ?? "" });
  assert.deepEqual([...first.items, ...second.items].map((i) => i.id), ["f", "e", "d", "c", "b"]);
  assert.equal(second.nextCursor, null);
  assert.deepEqual((await book.invoices.list({ party: "c2" })).items.map((i) => i.id), ["f", "e", "d"]);
});
