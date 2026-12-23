import assert from "node:assert/strict";
import { test } from "node:test";
import { dayIn, fromMinorUnits } from "../src/index.ts";
import { openShop, refused } from "./support.ts";

test("an account's history runs from its opening to its closing balance, across pages", async () => {
  const { book } = await openShop();
  await book.record("order.paid", { id: "nov", date: "2026-11-30", total: "10.00" });
  for (let i = 1; i <= 5; i++) await book.record("order.paid", { id: `o${i}`, date: "2026-12-03", total: "10.00" });
  await book.record("payout.received", { id: "p", date: "2026-12-04", amount: "35.00" });
  await book.record("order.paid", { id: "jan", date: "2027-01-01", total: "99.00" });

  const range = { from: "2026-12-01", to: "2026-12-31", limit: 4 };
  const first = await book.history("clearing", range);
  assert.deepEqual([first.opening, first.closing], ["10.00", "25.00"]);
  assert.deepEqual(first.lines.map((l) => l.balance), ["20.00", "30.00", "40.00", "50.00"]);
  const second = await book.history("clearing", { ...range, cursor: first.nextCursor ?? "" });
  assert.deepEqual(second.lines.map((l) => l.balance), ["60.00", "25.00"]);
  assert.equal(second.nextCursor, null);
  // Income grows by credits, so its balance reads as a positive figure.
  assert.equal((await book.history("sales", range)).closing, "60.00");
  await refused("invalid", book.history("sale", range));
  await refused("invalid", book.history("sales", { ...range, cursor: "2026-12-01_1_99999999999" }));
});

test("verify finds what a database owner could do behind the ledger's back", async () => {
  const { db, ledger, book } = await openShop();
  const { entryId } = await book.record("order.paid", { id: "1", date: "2026-12-03", total: "10.00" });
  const second = await book.record("order.paid", { id: "2", date: "2026-12-03", total: "10.00" });
  await book.reverse(second.entryId, { reason: "Mistake" });
  assert.deepEqual(await ledger.verify(), { ok: true, entries: 3, problems: [] });

  await db.query("alter table cynco_ledger.lines disable trigger lines_are_permanent");
  assert.match((await ledger.verify()).problems[0]?.message ?? "", /"lines_are_permanent" is switched off/);
  await db.query(`update cynco_ledger.lines set debit = 900 where entry_id = '${entryId}' and debit > 0`);
  await db.query(`update cynco_ledger.lines set account_id = 'bank' where entry_id = '${second.entryId}' and debit > 0`);
  await db.query("alter table cynco_ledger.lines enable trigger lines_are_permanent");
  const { ok, problems } = await ledger.verify();
  assert.equal(ok, false);
  assert.deepEqual(problems.map((p) => p.message).sort(), [
    "Debits, credits and lines do not match what was written.",
    "This reversal does not cancel the entry it reverses.",
  ]);
  assert.ok(problems.some((p) => p.entryId === entryId));
});

test("a sale lands on the day it happened where the business is", () => {
  const sevenInTheMorning = new Date("2026-12-31T23:00:00Z");
  assert.equal(dayIn("Asia/Kuala_Lumpur", sevenInTheMorning), "2027-01-01");
  assert.equal(dayIn("America/New_York", sevenInTheMorning), "2026-12-31");
  assert.match(dayIn("UTC"), /^\d{4}-\d{2}-\d{2}$/);
  assert.throws(() => dayIn("Mars/Olympus"), RangeError);
});

test("amounts kept in cents convert without a decimal point going astray", () => {
  assert.equal(fromMinorUnits(12000, "MYR"), "120.00");
  assert.equal(fromMinorUnits(12000, "JPY"), "12000");
  assert.equal(fromMinorUnits(5n, "KWD"), "0.005");
  assert.throws(() => fromMinorUnits(120.5, "MYR"), TypeError);
});

test("books can be listed, searched and paged", async () => {
  const { ledger } = await openShop();
  for (const id of ["a_1", "a%1", "b"]) await ledger.openBook({ id, name: `Kedai ${id}`, currency: "MYR" });
  const first = await ledger.books({ limit: 2 });
  const rest = await ledger.books({ limit: 2, cursor: first.nextCursor ?? "" });
  assert.equal(new Set([...first.books, ...rest.books].map((b) => b.id)).size, 4);
  assert.equal(rest.nextCursor, null);
  // The search is plain text: % and _ match only themselves.
  assert.deepEqual((await ledger.books({ search: "A%1" })).books.map((b) => b.id), ["a%1"]);
  assert.equal((await ledger.books({ search: "kedai" })).books.length, 3);
});
