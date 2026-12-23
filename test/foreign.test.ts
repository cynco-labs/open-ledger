import assert from "node:assert/strict";
import { test } from "node:test";
import { createLedger, definePack, type Book, type Events } from "../src/index.ts";
import { shop } from "../src/shop.ts";
import { openShop, refused } from "./support.ts";

const customer = { id: "c1", name: "Acme Inc" };
const supplier = { id: "s1", name: "Cloud Inc" };

/** A shop in ringgit that also has a US dollar account. */
async function openTrader(currency = "MYR") {
  const { db, ledger: plain } = await openShop();
  const pack = definePack({ accounts: [...shop.accounts, { id: "bank_usd", code: "1010", name: "US dollar bank", type: "asset", currency: "USD" }], events: shop.events });
  const ledger = createLedger({ db, pack });
  return { db, plain, ledger, book: await ledger.openBook({ id: `trader-${currency}`, name: "Trader", currency }) };
}

async function balances(book: Book<Events>, accounts: string[], to = "2029-12-31"): Promise<string[]> {
  return Promise.all(accounts.map(async (id) => (await book.history(id, { from: "2020-01-01", to })).closing));
}

test("a dollar invoice: this year's gain on paper, next year's gain in the bank", async () => {
  const { ledger, book } = await openTrader();
  // US$1,000 at 4.40 is a sale of RM4,400.
  await book.invoices.create({ id: "1", date: "2026-12-01", due: "2027-01-31", customer, currency: "USD", rate: "4.40", lines: [{ net: "1000.00" }] });
  const before = await book.invoices.get("1");
  assert.deepEqual([before?.currency, before?.rate, before?.outstanding, before?.carriedAt], ["USD", "4.40", "1000.00", "4400.00"]);

  // On 31 December it is worth RM4,500: a gain of 100, for that day's reports.
  const { created, items } = await book.revalue({ date: "2026-12-31", rates: { USD: "4.50" } });
  assert.equal(created, true);
  assert.deepEqual(items, [{ account: "receivable", currency: "USD", amount: "1000.00", carriedAt: "4400.00", worth: "4500.00", gain: "100.00" }]);
  const year = { from: "2026-01-01", to: "2026-12-31" };
  assert.equal((await book.profitAndLoss(year)).profit, "4500.00");
  assert.equal((await book.balanceSheet({ asOf: "2026-12-31" })).totalAssets, "4500.00");
  assert.equal((await book.balanceSheet({ asOf: "2027-01-01" })).totalAssets, "4400.00");

  // The bank credits RM4,470: 70 more than the sale, and 30 less than December said.
  await book.invoices.pay("1", { id: "p", date: "2027-01-20", amount: "1000.00", bookAmount: "4470.00" });
  assert.deepEqual(await balances(book, ["receivable", "bank", "exchange_gains", "exchange_gains_unrealised", "exchange_adjustments"]), ["0.00", "4470.00", "70.00", "0.00", "0.00"]);
  assert.equal((await book.profitAndLoss({ from: "2027-01-01", to: "2027-12-31" })).profit, "-30.00");
  assert.deepEqual((await ledger.verify()).problems, []);
});

test("tax keeps the invoice's own rate, whatever the money was worth when it came", async () => {
  const { book } = await openTrader();
  await book.invoices.create({ id: "1", date: "2026-10-01", due: "2026-10-31", customer, taxDue: "on_payment", currency: "USD", rate: "4.40", lines: [{ net: "1000.00", tax: "80.00" }] });
  assert.deepEqual(await balances(book, ["receivable", "sales", "sales_tax_not_due"]), ["4752.00", "4400.00", "352.00"]);
  // Half at 4.60 brings 2,484 for 2,376 of debt; half at 4.30 brings 2,322.
  await book.invoices.pay("1", { id: "a", date: "2026-11-01", amount: "540.00", rate: "4.60" });
  assert.deepEqual(await balances(book, ["receivable", "sales_tax", "sales_tax_not_due", "exchange_gains"]), ["2376.00", "176.00", "176.00", "108.00"]);
  assert.equal((await book.invoices.get("1"))?.taxNotDue, "176.00");
  await book.invoices.pay("1", { id: "b", date: "2026-12-01", amount: "540.00", rate: "4.30" });
  assert.deepEqual(await balances(book, ["receivable", "bank", "sales_tax", "sales_tax_not_due", "exchange_gains"]), ["0.00", "4806.00", "352.00", "0.00", "54.00"]);
});

test("a dollar account: buy dollars, pay a bill from them, and bring the rest to the day's rate", async () => {
  const { ledger, book } = await openTrader();
  await book.transfer({ id: "t1", date: "2026-11-01", from: { account: "bank", amount: "4420.00" }, to: { account: "bank_usd", amount: "1000.00" } });
  await book.bills.create({ id: "B1", date: "2026-11-02", due: "2026-12-02", supplier, currency: "USD", rate: "4.40", lines: [{ net: "500.00", account: "software" }] });
  await book.bills.pay("B1", { id: "p", date: "2026-11-20", amount: "500.00", rate: "4.50", account: "bank_usd" });
  // The bill cost 50 more than it was booked at.
  assert.deepEqual(await balances(book, ["payable", "software", "exchange_gains", "bank_usd"]), ["0.00", "2200.00", "-50.00", "2170.00"]);

  await book.revalue({ date: "2026-11-30", rates: { USD: "4.60" } });
  const usd = await book.history("bank_usd", { from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual([usd.foreign, usd.closing], [{ currency: "USD", opening: "0.00", closing: "500.00" }, "2300.00"]);
  assert.deepEqual(usd.lines.map((l) => l.foreign), [
    { amount: "1000.00", balance: "1000.00" },
    { amount: "-500.00", balance: "500.00" },
    { amount: "0.00", balance: "500.00" },
  ]);
  // Spent 4,420; have 500 dollars worth 2,300. The loss is the 2,120 between.
  assert.equal((await book.profitAndLoss({ from: "2026-11-01", to: "2026-12-31" })).profit, "-2120.00");
  assert.deepEqual(await balances(book, ["exchange_gains_cash"]), ["130.00"]);
  assert.deepEqual((await ledger.verify()).problems, []);
});

test("revaluing again writes only what changed", async () => {
  const { book } = await openTrader();
  const invoice = { date: "2026-12-01", due: "2026-12-31", customer, currency: "USD", rate: "4.00", lines: [{ net: "100.00" }] };
  await book.invoices.create({ ...invoice, id: "1" });
  await book.bills.create({ id: "1", date: "2026-12-01", due: "2026-12-31", supplier, currency: "EUR", rate: "5.00", lines: [{ net: "10.00", account: "software" }] });
  const rates = { USD: "4.10", EUR: "5.20" };
  // 100 dollars gain 10; owing 10 euros loses 2.
  assert.deepEqual((await book.revalue({ date: "2026-12-31", rates })).items.map((i) => [i.account, i.amount, i.gain]), [["payable", "-10.00", "-2.00"], ["receivable", "100.00", "10.00"]]);
  assert.equal((await book.revalue({ date: "2026-12-31", rates })).created, false);
  await book.invoices.create({ ...invoice, id: "late" });
  await book.revalue({ date: "2026-12-31", rates });
  assert.deepEqual(await balances(book, ["exchange_adjustments"], "2026-12-31"), ["18.00"]);
  await book.revalue({ date: "2026-12-31", rates: { ...rates, USD: "3.90" } });
  assert.deepEqual(await balances(book, ["exchange_adjustments"], "2026-12-31"), ["-22.00"]);
  assert.deepEqual(await balances(book, ["exchange_adjustments", "exchange_gains_unrealised"], "2027-01-01"), ["0.00", "0.00"]);
  const { problems } = await refused("invalid", book.revalue({ date: "2026-12-31", rates: { EUR: "5.20" } }));
  assert.deepEqual(problems.map((p) => p.path), ["rates.USD"]);
  await book.close("2026-12-31");
  assert.equal((await book.revalue({ date: "2026-12-31", rates: { ...rates, USD: "3.90" } })).created, false);
  await refused("period_closed", book.revalue({ date: "2026-12-31", rates }));
});

test("credit notes, refunds, write-offs and mistakes in dollars", async () => {
  const { ledger, book } = await openTrader();
  const invoice = { date: "2026-10-01", due: "2026-10-31", customer, currency: "USD", rate: "4.00", taxDue: "on_invoice" } as const;
  await book.invoices.create({ ...invoice, id: "1", lines: [{ net: "100.00" }] });
  await book.invoices.pay("1", { id: "p", date: "2026-10-05", amount: "100.00", rate: "4.10" });
  await book.invoices.credit("1", { id: "cn", date: "2026-10-06", lines: [{ net: "40.00" }] });
  assert.deepEqual([(await book.invoices.get("1"))?.outstanding, (await book.invoices.get("1"))?.carriedAt], ["-40.00", "-160.00"]);
  const back = await book.invoices.refund("1", { id: "r", date: "2026-10-07", amount: "40.00", rate: "4.20" });
  // 10 gained on the payment, 8 lost giving 40 back.
  assert.deepEqual(await balances(book, ["receivable", "sales", "bank", "exchange_gains"]), ["0.00", "240.00", "242.00", "2.00"]);
  await book.reverse(back.entryId, { reason: "Not sent" });
  assert.equal((await book.invoices.get("1"))?.carriedAt, "-160.00");

  await book.invoices.create({ ...invoice, id: "2", lines: [{ net: "50.00" }] });
  await book.invoices.writeOff("2", { id: "w", date: "2026-11-01", reason: "Gone" });
  assert.deepEqual(await balances(book, ["bad_debts"]), ["200.00"]);

  // 80 of 100 is paid, then 40 is credited: 20 is settled and 20 is to give back, at the invoice's rate.
  await book.invoices.create({ ...invoice, id: "4", rate: "4.40", lines: [{ net: "100.00" }] });
  await book.invoices.pay("4", { id: "p4", date: "2026-10-05", amount: "80.00", rate: "4.40" });
  await book.invoices.credit("4", { id: "cn4", date: "2026-10-06", lines: [{ net: "40.00" }] });
  assert.deepEqual([(await book.invoices.get("4"))?.outstanding, (await book.invoices.get("4"))?.carriedAt], ["-20.00", "-88.00"]);

  // Crediting an invoice in thirds gives back exactly the tax it charged, though each third rounds down.
  await book.invoices.create({ ...invoice, id: "3", rate: "4.4415", lines: [{ net: "100.00", tax: "10.00" }] });
  const tax = (await balances(book, ["sales_tax"]))[0];
  assert.equal(tax, "44.42");
  for (const [i, t] of ["3.33", "3.33", "3.34"].entries()) await book.invoices.credit("3", { id: `t${i}`, date: "2026-11-02", lines: [{ net: i === 2 ? "33.34" : "33.33", tax: t }] });
  const third = await book.invoices.get("3");
  assert.deepEqual([third?.status, third?.carriedAt, (await balances(book, ["sales_tax"]))[0]], ["credited", "0.00", "0.00"]);
  assert.deepEqual((await ledger.verify()).problems, []);
});

test("currencies with other decimals convert exactly, halves rounding up", async () => {
  const { book } = await openTrader();
  await book.invoices.create({ id: "jpy", date: "2026-10-01", due: "2026-10-31", customer, currency: "JPY", rate: "0.0315", lines: [{ net: "10000" }] });
  assert.equal((await book.invoices.get("jpy"))?.carriedAt, "315.00");
  await refused("invalid", book.invoices.create({ id: "x", date: "2026-10-01", due: "2026-10-31", customer, currency: "JPY", rate: "0.0315", lines: [{ net: "10000.00" }] }));
  const { ledger } = await openTrader("JPY");
  const yen = ledger.book("trader-JPY");
  await yen.invoices.create({ id: "usd", date: "2026-10-01", due: "2026-10-31", customer, currency: "USD", rate: "150.25", lines: [{ net: "10.00" }] });
  assert.equal((await yen.invoices.get("usd"))?.carriedAt, "1503");
  // A US dollar account in dollar books is an ordinary account.
  const dollars = await ledger.openBook({ id: "us", name: "US", currency: "USD" });
  await dollars.transfer({ id: "t", date: "2026-10-01", from: { account: "bank", amount: "5.00" }, to: { account: "bank_usd", amount: "5.00" } });
  assert.equal((await dollars.history("bank_usd", { from: "2026-10-01", to: "2026-10-31" })).foreign, null);
});

test("nothing about a rate is guessed", async () => {
  const { db, book } = await openTrader();
  const invoice = { id: "1", date: "2026-10-01", due: "2026-10-31", customer, currency: "USD", rate: "4.40", lines: [{ net: "100.00" }] };
  const { rate: _, ...unrated } = invoice;
  assert.match((await refused("invalid", book.invoices.create(unrated))).message, /how many MYR one USD is worth/);
  await refused("invalid", book.invoices.create({ ...invoice, rate: "0" }));
  await refused("invalid", book.invoices.create({ ...invoice, currency: "MYR" }));
  await book.invoices.create(invoice);
  assert.equal((await book.invoices.create({ ...invoice, rate: "4.4" })).created, false);
  await refused("conflict", book.invoices.create({ ...invoice, rate: "4.41" }));

  const pay = { id: "p", date: "2026-10-02", amount: "10.00" };
  assert.deepEqual((await refused("invalid", book.invoices.pay("1", pay))).problems.map((p) => p.path), ["rate"]);
  await refused("invalid", book.invoices.pay("1", { ...pay, rate: "4.40", bookAmount: "44.00" }));
  await book.invoices.pay("1", { ...pay, rate: "4.40" });
  assert.equal((await book.invoices.pay("1", { ...pay, bookAmount: "44.00" })).created, false);
  await refused("conflict", book.invoices.pay("1", { ...pay, amount: "11.00", bookAmount: "44.00" }));
  await refused("invalid", book.invoices.pay("1", { ...pay, id: "q", amount: "90.01", rate: "4.40" }));

  await book.invoices.create({ id: "myr", date: "2026-10-01", due: "2026-10-31", customer, lines: [{ net: "10.00" }] });
  await refused("invalid", book.invoices.pay("myr", { ...pay, id: "m", rate: "1" }));
  assert.match((await refused("invalid", book.invoices.pay("myr", { ...pay, id: "m", account: "bank_usd" }))).message, /kept in USD/);

  // Entries by hand say both amounts, and only where there are two.
  const by = (lines: Parameters<typeof book.post>[0]["lines"]) => book.post({ key: "k", date: "2026-10-01", description: "x", lines });
  await refused("invalid", by([{ account: "bank_usd", debit: "44.00" }, { account: "owner_capital", credit: "44.00" }]));
  await refused("invalid", by([{ account: "bank", debit: "44.00", foreign: "10.00" }, { account: "owner_capital", credit: "44.00" }]));
  await refused("invalid", by([{ account: "exchange_adjustments", debit: "44.00" }, { account: "owner_capital", credit: "44.00" }]));
  await by([{ account: "bank_usd", debit: "44.00", foreign: "10.00" }, { account: "owner_capital", credit: "44.00" }]);

  await refused("invalid", book.transfer({ id: "t", date: "2026-10-01", from: { account: "bank", amount: "5.00" }, to: { account: "clearing", amount: "6.00" } }));
  await refused("invalid", book.transfer({ id: "t", date: "2026-10-01", from: { account: "bank", amount: "5.00" }, to: { account: "receivable", amount: "5.00" } }));
  assert.throws(() => definePack({ accounts: [{ id: "sales_usd", code: "1", name: "x", type: "income", currency: "USD" }], events: {} }), /own currency/);
  await assert.rejects(db.query("update cynco_ledger.accounts set currency = 'EUR' where id = 'bank_usd'"), /cannot be changed/);
  await assert.rejects(
    db.query(`with e as (insert into cynco_ledger.entries (book_id, key, date, description, total, line_count) values ('trader-MYR', 'z', '2026-10-01', 'x', 5, 2) returning id)
      insert into cynco_ledger.lines (entry_id, book_id, line_no, account_id, debit, credit) select e.id, 'trader-MYR', l.* from e, (values (1, 'bank_usd', 5, 0), (2, 'sales', 0, 5)) l (n, a, d, c)`),
    /needs a foreign_amount/,
  );
});

test("random dollar invoices and bills agree with a separate calculation", async () => {
  const { ledger, book } = await openTrader();
  let state = 11;
  const pick = (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const usd = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
  const rate = () => `${3 + pick(3)}.${String(pick(10_000)).padStart(4, "0")}`;
  // Carried as plain fractions of a sen, never rounded: the ledger may differ by one sen a step.
  const docs: { kind: "invoice" | "bill"; id: string; owed: number; carried: number; steps: number }[] = [];
  let bankWorth = 0;
  for (let i = 0; i < 30; i++) {
    const kind = i % 2 ? "invoice" : "bill";
    const [net, tax, r] = [1000 + pick(500_000), pick(90_000), rate()];
    const base = { id: `d${i}`, date: "2026-10-01", due: "2026-10-31", currency: "USD", rate: r, taxDue: pick(2) ? "on_payment" : "on_invoice" } as const;
    if (kind === "invoice") await book.invoices.create({ ...base, customer, lines: [{ net: usd(net), tax: usd(tax) }] });
    else await book.bills.create({ ...base, supplier, lines: [{ net: usd(net), tax: usd(tax), claimTax: true, account: "software" }] });
    docs.push({ kind, id: base.id, owed: net + tax, carried: (net + tax) * Number(r), steps: 1 });
  }
  for (let i = 0; i < 150; i++) {
    const doc = docs[pick(docs.length)]!;
    if (doc.owed === 0) continue;
    const amount = pick(4) ? 100 + pick(doc.owed) : doc.owed;
    if (amount > doc.owed) continue;
    const r = rate();
    const documents = doc.kind === "invoice" ? book.invoices : book.bills;
    await documents.pay(doc.id, { id: `p${i}`, date: "2026-11-01", amount: usd(amount), rate: r });
    bankWorth += (doc.kind === "invoice" ? 1 : -1) * Math.round(Number((amount * Number(r)).toFixed(6)));
    doc.carried *= (doc.owed - amount) / doc.owed;
    doc.owed -= amount;
    doc.steps++;
  }
  for (const doc of docs) {
    const shown = await (doc.kind === "invoice" ? book.invoices : book.bills).get(doc.id);
    assert.equal(shown?.outstanding, usd(doc.owed));
    assert.ok(Math.abs(Number(shown.carriedAt) * 100 - doc.carried) <= doc.steps + 0.001, `${doc.id}: ${shown.carriedAt} against ${doc.carried / 100}`);
    if (doc.owed === 0) assert.deepEqual([shown.carriedAt, shown.taxNotDue], ["0.00", "0.00"]);
  }
  assert.ok(docs.some((d) => d.owed === 0) && docs.some((d) => d.owed > 0));
  assert.equal((await balances(book, ["bank"]))[0], (bankWorth / 100).toFixed(2));
  await book.revalue({ date: "2026-11-30", rates: { USD: "4.2345" } });
  const net = docs.reduce((sum, d) => sum + (d.kind === "invoice" ? d.owed : -d.owed), 0);
  const [owedToYou, youOwe, adjustment] = await balances(book, ["receivable", "payable", "exchange_adjustments"], "2026-11-30");
  assert.ok(Math.abs(Number(owedToYou) - Number(youOwe) + Number(adjustment) - (net * 4.2345) / 100) <= 0.011);
  const sheet = await book.balanceSheet({ asOf: "2026-11-30" });
  assert.equal(sheet.totalAssets, sheet.totalLiabilitiesAndEquity);
  assert.deepEqual((await ledger.verify()).problems, []);
});
