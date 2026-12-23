/**
 * Hundreds of random events, checked against totals kept separately with
 * nothing shared: no recipe, no account and no SQL of the ledger's own.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMinorUnits } from "../src/index.ts";
import { openShop } from "./support.ts";

/** A repeatable random number generator, so a failure can be replayed. */
function random(seed: number) {
  let state = seed;
  return (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

for (const seed of [1, 2, 3]) {
  test(`reports agree with separately kept totals (seed ${seed})`, async () => {
    const { ledger, book } = await openShop();
    const pick = random(seed);
    const rm = (cents: number) => fromMinorUnits(cents, "MYR");
    const months = [0, 1, 2].map(() => ({ sold: 0, spent: 0, provider: 0, bank: 0, tax: 0, owner: 0 }));

    for (let i = 0; i < 250; i++) {
      const m = pick(3);
      const month = months[m]!;
      const at = { id: `e${i}`, date: `2026-1${m}-${String(1 + pick(28)).padStart(2, "0")}` };
      const cents = 1 + pick(5_000_000);
      const tax = pick(2) ? pick(cents) : 0;
      let entryId: string;
      const undo = { ...month };
      switch (pick(7)) {
        case 0:
        case 1: {
          const shipping = pick(2) ? pick(cents - tax) : 0;
          ({ entryId } = await book.record("order.paid", { ...at, total: rm(cents), tax: rm(tax), shipping: rm(shipping) }));
          month.sold += cents - tax;
          month.tax += tax;
          month.provider += cents;
          break;
        }
        case 2:
          ({ entryId } = await book.record("refund.issued", { ...at, total: rm(cents), tax: rm(tax) }));
          month.sold -= cents - tax;
          month.tax -= tax;
          month.provider -= cents;
          break;
        case 3:
          ({ entryId } = await book.record("fee.charged", { ...at, amount: rm(cents) }));
          month.spent += cents;
          month.provider -= cents;
          break;
        case 4:
          ({ entryId } = await book.record("payout.received", { ...at, amount: rm(cents) }));
          month.bank += cents;
          month.provider -= cents;
          break;
        case 5:
          ({ entryId } = await book.record("expense.paid", { ...at, amount: rm(cents), account: "marketing" }));
          month.spent += cents;
          month.bank -= cents;
          break;
        default:
          ({ entryId } = await book.record("owner.invested", { ...at, amount: rm(cents) }));
          month.owner += cents;
          month.bank += cents;
      }
      if (pick(10) === 0) {
        await book.reverse(entryId, { reason: "Mistake" });
        months[m] = undo;
      }
    }

    const all = { sold: 0, spent: 0, provider: 0, bank: 0, tax: 0, owner: 0 };
    for (const [m, month] of months.entries()) {
      const from = `2026-1${m}-01`;
      const to = `2026-1${m}-28`;
      for (const key of ["sold", "spent", "provider", "bank", "tax", "owner"] as const) all[key] += month[key];

      const pnl = await book.profitAndLoss({ from, to });
      assert.deepEqual([pnl.totalIncome, pnl.totalExpenses, pnl.profit], [rm(month.sold), rm(month.spent), rm(month.sold - month.spent)]);

      const sheet = await book.balanceSheet({ asOf: to });
      const line = (lines: { account: string; amount: string }[], id: string) => lines.find((l) => l.account === id)?.amount ?? "0.00";
      assert.equal(line(sheet.assets, "bank"), rm(all.bank));
      assert.equal(line(sheet.assets, "clearing"), rm(all.provider));
      assert.equal(line(sheet.liabilities, "sales_tax"), rm(all.tax));
      assert.equal(line(sheet.equity, "owner_capital"), rm(all.owner));
      assert.equal(sheet.retainedEarnings, rm(all.sold - all.spent));
      assert.equal(sheet.totalAssets, sheet.totalLiabilitiesAndEquity);

      const trial = await book.trialBalance({ asOf: to });
      assert.equal(trial.totalDebit, trial.totalCredit);
      assert.equal((await book.history("bank", { from, to })).closing, rm(all.bank));
    }
    assert.equal((await ledger.verify()).ok, true);
  });
}
