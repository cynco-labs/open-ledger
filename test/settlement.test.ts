/** Random invoices and bills, checked against totals kept separately. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMinorUnits } from "../src/index.ts";
import { openShop } from "./support.ts";

function random(seed: number) {
  let state = seed;
  return (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

for (const kind of ["invoice", "bill"] as const) {
  test(`random ${kind}s agree with separately kept totals`, async () => {
    const { ledger, book } = await openShop();
    const pick = random(kind === "invoice" ? 7 : 8);
    const rm = (cents: number) => fromMinorUnits(cents, "MYR");
    const documents = kind === "invoice" ? book.invoices : book.bills;
    const open: { id: string; net: number; tax: number; paid: number; lost: number; onPayment: boolean; late: boolean }[] = [];
    let bank = 0;

    for (let i = 0; i < 40; i++) {
      const net = 1 + pick(300_000);
      const tax = pick(4) ? pick(net) : 0;
      const doc = { id: `d${i}`, net, tax, paid: 0, lost: 0, onPayment: pick(3) > 0, late: false };
      const input = { id: doc.id, date: "2026-10-01", due: "2026-10-31", taxDue: doc.onPayment ? "on_payment" : "on_invoice" } as const;
      const party = { id: `p${pick(5)}`, name: "P" };
      if (kind === "invoice") await book.invoices.create({ ...input, customer: party, lines: [{ net: rm(net), tax: rm(tax) }] });
      else await book.bills.create({ ...input, supplier: party, lines: [{ net: rm(net), tax: rm(tax), claimTax: true, account: "rent" }] });
      open.push(doc);
    }
    for (let i = 0; i < 260; i++) {
      const doc = open[pick(open.length)]!;
      if (doc.lost) continue;
      const at = { id: `x${i}`, date: "2026-11-01" };
      const owed = doc.net + doc.tax - doc.paid;
      const undo = { ...doc };
      const before = bank;
      let entryId: string | undefined;
      switch (pick(8)) {
        case 0:
        case 1:
        case 2:
        case 3: {
          if (owed <= 0) break;
          const amount = pick(3) ? 1 + pick(owed) : owed;
          ({ entryId } = await documents.pay(doc.id, { ...at, amount: rm(amount) }));
          doc.paid += amount;
          bank += kind === "invoice" ? amount : -amount;
          break;
        }
        case 4: {
          if (doc.paid === 0) break;
          const amount = 1 + pick(doc.paid);
          ({ entryId } = await documents.refund(doc.id, { ...at, amount: rm(amount) }));
          doc.paid -= amount;
          bank -= kind === "invoice" ? amount : -amount;
          break;
        }
        case 5: {
          const net = 1 + pick(Math.max(1, doc.net - 1));
          if (net >= doc.net) break;
          const tax = pick(doc.tax + 1);
          const line = { net: rm(net), tax: rm(tax) };
          ({ entryId } = kind === "invoice"
            ? await book.invoices.credit(doc.id, { ...at, lines: [line] })
            : await book.bills.credit(doc.id, { ...at, lines: [{ ...line, claimTax: true, account: "rent" }] }));
          doc.net -= net;
          doc.tax -= tax;
          break;
        }
        case 6:
          if (kind === "bill" || owed <= 0 || pick(3)) break;
          ({ entryId } = await book.invoices.writeOff(doc.id, { ...at, reason: "Gone" }));
          doc.lost = owed;
          break;
        default:
          if (!doc.onPayment || doc.late || (await documents.get(doc.id))?.taxNotDue === "0.00") break;
          ({ entryId } = await documents.makeTaxDue(doc.id, at));
          doc.late = true;
      }
      if (entryId && pick(5) === 0) {
        await book.reverse(entryId, { reason: "Mistake" });
        Object.assign(doc, undo);
        bank = before;
      }
    }

    let owedInAll = 0;
    let taxInAll = 0;
    let waitingInAll = 0;
    let netInAll = 0;
    let lostInAll = 0;
    for (const doc of open) {
      const billed = doc.net + doc.tax;
      const owed = billed - doc.paid - doc.lost;
      // Exact fractions, compared in whole numbers: nearest cent, halves up.
      const due = !doc.onPayment || doc.late || doc.paid >= billed ? doc.tax : Number((BigInt(doc.tax) * BigInt(doc.paid) * 2n + BigInt(billed)) / (BigInt(billed) * 2n));
      const waiting = doc.lost ? 0 : doc.tax - due;
      const shown = await documents.get(doc.id);
      assert.deepEqual([shown?.outstanding, shown?.paid, shown?.taxNotDue], [rm(owed), rm(doc.paid), rm(waiting)], doc.id);
      owedInAll += owed;
      taxInAll += due;
      waitingInAll += waiting;
      netInAll += doc.net;
      if (doc.lost) lostInAll += doc.lost - (doc.tax - due);
    }
    const closing = async (account: string) => (await book.history(account, { from: "2026-01-01", to: "2026-12-31" })).closing;
    const [owedAccount, taxAccount, waitingAccount, other] =
      kind === "invoice" ? ["receivable", "sales_tax", "sales_tax_not_due", "sales"] : ["payable", "purchase_tax", "purchase_tax_not_due", "rent"];
    assert.equal(await closing(owedAccount), rm(owedInAll));
    assert.equal((await documents.aging({ asOf: "2026-12-31" })).totals.total, rm(owedInAll));
    assert.equal(await closing(taxAccount), rm(taxInAll));
    assert.equal(await closing(waitingAccount), rm(waitingInAll));
    assert.equal(await closing(other), rm(netInAll));
    assert.equal(await closing("bank"), rm(bank));
    assert.equal(await closing("bad_debts"), rm(lostInAll));
    const sheet = await book.balanceSheet({ asOf: "2026-12-31" });
    assert.equal(sheet.totalAssets, sheet.totalLiabilitiesAndEquity);
    assert.deepEqual((await ledger.verify()).problems, []);
  });
}
