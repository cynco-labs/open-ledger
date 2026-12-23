import assert from "node:assert/strict";
import { test } from "node:test";
import { createLedger, type Events, type Pack } from "../src/index.ts";
import { shop } from "../src/shop.ts";
import { openShop, refused } from "./support.ts";

test("a month of trading reaches the statements", async () => {
  const { book } = await openShop();
  await book.record("owner.invested", { id: "start", date: "2026-12-01", amount: "1000.00" });
  await book.record("order.paid", { id: "1", date: "2026-12-03", total: "120.00", tax: "6.00", shipping: "10.00" });
  await book.record("fee.charged", { id: "1", date: "2026-12-03", amount: "3.90" });
  await book.record("refund.issued", { id: "1", date: "2026-12-05", total: "20.00", tax: "1.00" });
  await book.record("payout.received", { id: "1", date: "2026-12-08", amount: "96.10" });
  await book.record("expense.paid", { id: "1", date: "2026-12-09", amount: "45.00", account: "software" });
  await book.record("owner.withdrew", { id: "1", date: "2026-12-10", amount: "100.00" });
  await book.record("tax.paid", { id: "dec", date: "2027-01-15", amount: "5.00" });

  const pnl = await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(pnl.totalIncome, "95.00");
  assert.equal(pnl.totalExpenses, "48.90");
  assert.equal(pnl.profit, "46.10");

  const sheet = await book.balanceSheet({ asOf: "2026-12-31" });
  // Everything the provider held was paid out, so only the bank is left.
  assert.deepEqual(sheet.assets.map((a) => [a.account, a.amount]), [["bank", "951.10"]]);
  assert.deepEqual(sheet.liabilities.map((l) => [l.account, l.amount]), [["sales_tax", "5.00"]]);
  assert.equal(sheet.retainedEarnings, "46.10");
  assert.equal(sheet.totalEquity, "946.10");

  // Paying the tax clears the debt and is not an expense.
  const january = await book.balanceSheet({ asOf: "2027-01-31" });
  assert.deepEqual([january.totalLiabilities, january.totalAssets, january.retainedEarnings], ["0.00", "946.10", "46.10"]);

  const trial = await book.trialBalance({ asOf: "2026-12-31" });
  assert.equal(trial.totalDebit, trial.totalCredit);
});

test("statements count only their own dates", async () => {
  const { book } = await openShop();
  await book.record("order.paid", { id: "nov", date: "2026-11-30", total: "10.00" });
  await book.record("order.paid", { id: "dec", date: "2026-12-01", total: "25.00" });
  assert.equal((await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" })).profit, "25.00");
  assert.equal((await book.balanceSheet({ asOf: "2026-11-30" })).totalAssets, "10.00");
  assert.equal((await book.balanceSheet({ asOf: "2026-12-31" })).totalAssets, "35.00");
});

test("every problem is reported at once, naming the field and a likely fix", async () => {
  const { db, book } = await openShop();
  const typo = { id: "1", date: "2026-12-32", total: "120", taxx: "6.00" };
  const { problems } = await refused("invalid", book.record("order.paid", typo));
  assert.deepEqual(problems.map((p) => [p.path, p.code]), [["date", "invalid_date"], ["taxx", "unknown_field"]]);
  assert.deepEqual(problems[1]?.suggestions, ["tax"]);

  const wrong = await refused("invalid", book.record("expense.paid", { id: "1", date: "2026-12-01", amount: "5.00", account: "sofware" }));
  assert.deepEqual(wrong.problems[0]?.suggestions, ["software"]);
  // With nothing close, it lists the choices rather than guessing at one.
  const lost = await refused("invalid", book.record("expense.paid", { id: "1", date: "2026-12-01", amount: "5.00", account: "zebra" }));
  assert.doesNotMatch(lost.message, /Did you mean/);
  assert.match(lost.message, /"rent"/);
  // An expense cannot be sent to an account that is not one.
  await refused("invalid", book.record("expense.paid", { id: "1", date: "2026-12-01", amount: "5.00", account: "bank" }));
  await refused("invalid", book.record("order.paid", { id: "1", date: "2026-12-01", total: "5.00", tax: "6.00" }));
  await refused("invalid", book.record("order.paid", { id: "1", date: "2026-12-01", total: "0.00" }));

  // The types refuse an unknown event too, so this goes in as plain JavaScript would.
  const loose: Pack<Events> = shop;
  const untyped = createLedger({ db, pack: loose }).book("shop");
  const unknown = await refused("invalid", untyped.record("order.payed", { id: "1", date: "2026-12-01", total: "5.00" }));
  assert.deepEqual(unknown.problems[0]?.suggestions, ["order.paid"]);
  assert.equal((await book.entries()).entries.length, 0);
});

test("a preview shows the entry and writes nothing", async () => {
  const { book } = await openShop();
  const preview = await book.preview("order.paid", { id: "1", date: "2026-12-03", total: "106.00", tax: "6.00" });
  assert.deepEqual(preview, {
    ok: true,
    description: "Order 1",
    lines: [
      { account: "clearing", name: "Payment provider balance", debit: "106.00", credit: null, foreign: null },
      { account: "sales", name: "Sales", debit: null, credit: "100.00", foreign: null },
      { account: "sales_tax", name: "Sales tax payable", debit: null, credit: "6.00", foreign: null },
    ],
  });
  assert.equal((await book.entries()).entries.length, 0);
});

test("a figure leads back to what happened", async () => {
  const { book } = await openShop();
  for (let i = 1; i <= 5; i++) await book.record("order.paid", { id: `o${i}`, date: "2026-12-03", total: "10.00" });
  await book.record("fee.charged", { id: "o1", date: "2026-12-03", amount: "1.00" });

  const seen: (string | undefined)[] = [];
  let cursor: string | undefined;
  do {
    const page = await book.entries({ account: "sales", limit: 2, ...(cursor ? { cursor } : {}) });
    seen.push(...page.entries.map((e) => e.event?.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.deepEqual(seen, ["o1", "o2", "o3", "o4", "o5"]);
  assert.equal((await book.find("order.paid", "o3"))?.lines[0]?.debit, "10.00");
  assert.equal(await book.find("order.paid", "nope"), null);
});
