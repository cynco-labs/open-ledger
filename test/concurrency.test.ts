/**
 * What only a real server with many connections can show. Set
 * TEST_DATABASE_URL to an empty, throwaway database to run it.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import { createLedger, LedgerError } from "../src/index.ts";
import { shop } from "../src/shop.ts";
import { refused } from "./support.ts";

const connectionString = process.env["TEST_DATABASE_URL"];
const options = { skip: connectionString ? false : "TEST_DATABASE_URL is not set" };
const pool = new pg.Pool({ connectionString, max: 20 });
const ledger = createLedger({ db: pool, pack: shop });
const open = () => ledger.openBook({ id: crypto.randomUUID(), name: "Shop", currency: "MYR" });

before(async () => {
  // Several servers starting at once must not trip over each other.
  if (connectionString) await Promise.all(Array.from({ length: 8 }, () => ledger.migrate()));
});
after(() => pool.end());

test("one event recorded from twenty requests at once is written once", options, async () => {
  const book = await open();
  const input = { id: "1", date: "2026-12-03", total: "120.00" };
  const results = await Promise.all(Array.from({ length: 20 }, () => book.record("order.paid", input)));
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(new Set(results.map((r) => r.entryId)).size, 1);
  assert.equal((await book.trialBalance({ asOf: "2026-12-31" })).totalDebit, "120.00");
});

test("one entry reversed from ten requests at once is reversed once", options, async () => {
  const book = await open();
  // Many rounds: this once failed only when two reversals met at one exact moment.
  for (let round = 0; round < 100; round++) {
    const { entryId } = await book.record("order.paid", { id: `${round}`, date: "2026-12-03", total: "120.00" });
    const results = await Promise.all(Array.from({ length: 10 }, () => book.reverse(entryId, { reason: "Mistake" })));
    assert.equal(results.filter((r) => r.created).length, 1);
  }
  assert.equal((await book.trialBalance({ asOf: "2026-12-31" })).rows.length, 0);
});

test("an entry in flight finishes before the period closes over it", options, async () => {
  const book = await open();
  const client = await pool.connect();
  await client.query("begin");
  await book.in(client).record("order.paid", { id: "1", date: "2026-12-03", total: "120.00" });
  let closed = false;
  const closing = book.close("2026-12-31").then(() => (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(closed, false);
  await client.query("commit");
  client.release();
  await closing;
  assert.equal((await book.trialBalance({ asOf: "2026-12-31" })).totalDebit, "120.00");
});

test("an entry that loses the race to a close is refused", options, async () => {
  const book = await open();
  const client = await pool.connect();
  await client.query("begin");
  await book.in(client).close("2026-12-31");
  // The books still look open from here, so only the database can refuse it.
  const late = book.record("order.paid", { id: "1", date: "2026-12-03", total: "120.00" }).catch((e: unknown) => e);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await client.query("commit");
  client.release();
  const error = await late;
  assert.ok(error instanceof LedgerError);
  assert.equal(error.code, "period_closed");
  assert.equal((await book.entries()).entries.length, 0);
});

const customer = { id: "c", name: "Acme" };

test("an invoice paid from twenty requests at once is never overpaid", options, async () => {
  const book = await open();
  await book.invoices.create({ id: "1", date: "2026-12-01", due: "2026-12-31", customer, taxDue: "on_payment", lines: [{ net: "100.00", tax: "8.00" }] });
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) => book.invoices.pay("1", { id: `p${i}`, date: "2026-12-03", amount: "10.80" })),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 10);
  for (const r of results) if (r.status === "rejected") assert.match(String(r.reason), /Nothing is owed on it any more/);
  assert.equal((await book.invoices.get("1"))?.status, "paid");
  assert.equal((await book.history("sales_tax", { from: "2026-12-01", to: "2026-12-31" })).closing, "8.00");
});

test("the same invoice and the same payment sent ten times at once are written once", options, async () => {
  const book = await open();
  const invoice = { id: "1", date: "2026-12-01", due: "2026-12-31", customer, lines: [{ net: "100.00" }] };
  const created = await Promise.all(Array.from({ length: 10 }, () => book.invoices.create(invoice)));
  const paid = await Promise.all(Array.from({ length: 10 }, () => book.invoices.pay("1", { id: "p", date: "2026-12-03", amount: "40.00" })));
  for (const results of [created, paid]) assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal((await book.invoices.get("1"))?.outstanding, "60.00");
});

test("a void and a payment at the same moment cannot both win", options, async () => {
  const book = await open();
  for (let i = 0; i < 10; i++) {
    const id = `${i}`;
    await book.invoices.create({ id, date: "2026-12-01", due: "2026-12-31", customer, lines: [{ net: "10.00" }] });
    const both = await Promise.allSettled([book.invoices.void(id, { reason: "Mistake" }), book.invoices.pay(id, { id: `p${i}`, date: "2026-12-03", amount: "10.00" })]);
    assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
  }
  assert.equal((await ledger.verify()).ok, true);
});

test("ten month-end revaluations at once write one", options, async () => {
  const book = await open();
  await book.addAccount({ id: "bank_usd", code: "1010", name: "US dollars", type: "asset", currency: "USD" });
  await book.transfer({ id: "t", date: "2026-12-01", from: { account: "bank", amount: "400.00" }, to: { account: "bank_usd", amount: "100.00" } });
  await book.invoices.create({ id: "1", date: "2026-12-01", due: "2026-12-31", customer, currency: "USD", rate: "4.00", lines: [{ net: "100.00" }] });
  await Promise.all(Array.from({ length: 10 }, () => book.revalue({ date: "2026-12-31", rates: { USD: "4.50" } })));
  const closing = async (id: string) => (await book.history(id, { from: "2026-12-01", to: "2026-12-31" })).closing;
  assert.deepEqual([await closing("bank_usd"), await closing("exchange_adjustments"), await closing("exchange_gains_cash")], ["450.00", "50.00", "50.00"]);
  assert.equal((await book.balanceSheet({ asOf: "2027-01-01" })).totalAssets, "450.00");
});

test("a statement line cited by ten entries at once is explained once", options, async () => {
  const book = await open();
  await book.evidence.addStatement({
    id: "nov", account: "bank", source: "typed", from: "2026-11-01", to: "2026-11-30", opening: "0.00", closing: "200.00",
    lines: [{ date: "2026-11-02", description: "A", in: "100.00" }, { date: "2026-11-02", description: "B", in: "100.00" }],
  });
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      book.post({
        key: `${i}`, date: "2026-11-02", description: "Both", evidence: i % 2 ? ["nov#1", "nov#2"] : ["nov#2", "nov#1"],
        lines: [{ account: "bank", debit: "200.00" }, { account: "owner_capital", credit: "200.00" }],
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of results) if (r.status === "rejected") assert.ok(r.reason instanceof LedgerError, String(r.reason));
  assert.equal((await book.check()).ready, true);
  assert.deepEqual((await ledger.verify()).problems, []);
});

test("two copies of a document added at once are one document", options, async () => {
  const book = await ledger.openBook({ id: crypto.randomUUID(), name: "Copies", currency: "MYR", evidence: "required" });
  const add = (id: string) => book.evidence.addDocument({ id, kind: "receipt", source: id, text: "Tesco R-9 03/11/2026 50.00", number: "R-9", party: "Tesco", date: "2026-11-03", total: "50.00" });
  const added = await Promise.all(["a", "b", "c", "d", "e"].map(add));
  assert.equal(added.filter((d) => d.copyOf === undefined).length, 1);
});

test("evidence cannot be cited for an entry that is being reversed", options, async () => {
  const book = await ledger.openBook({ id: crypto.randomUUID(), name: "Cited late", currency: "MYR", evidence: "required" });
  const { entryId } = await book.post({ key: "taxi", date: "2026-11-03", description: "Taxi", lines: [{ account: "other_expenses", debit: "5.00" }, { account: "owner_capital", credit: "5.00" }] });
  await book.evidence.addDocument({ id: "taxi", kind: "receipt", source: "taxi", text: "Taxi 03/11/2026 5.00", date: "2026-11-03", total: "5.00" });
  const client = await pool.connect();
  await client.query("begin");
  await book.in(client).reverse(entryId, { reason: "Wrong" });
  const cited = refused("conflict", book.cite(entryId, ["taxi"]));
  // Long enough to reach the entry, and wait for it.
  await new Promise((resolve) => setTimeout(resolve, 200));
  await client.query("commit");
  client.release();
  await cited;
  assert.deepEqual((await book.check()).problems.map((f) => f.code), ["document_unexplained"]);
});
