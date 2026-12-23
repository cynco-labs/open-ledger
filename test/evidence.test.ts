/**
 * A café's November, kept from its bank statement, card report and bills by
 * `fixtures/lumen-kopi/books.json`, then kept wrongly in every way we have
 * seen or feared. The figures were worked out by hand from the documents.
 */
import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { business } from "../src/business.ts";
import { applyBatch, createLedger, LedgerError, type Check, type Cite } from "../src/index.ts";
import { refused } from "./support.ts";

const folder = join(import.meta.dirname, "fixtures/lumen-kopi");
const books: unknown = JSON.parse(readFileSync(join(folder, "books.json"), "utf8"));
const home = process.cwd();
const db = new PGlite();
const ledger = createLedger({ db, pack: business });
const book = ledger.book("lumen-kopi");

before(async () => {
  process.chdir(folder);
  await ledger.migrate();
  await ledger.openBook({ id: "lumen-kopi", name: "Lumen Kopi Sdn Bhd", currency: "MYR", evidence: "required" });
  const outcomes = await applyBatch(book, books);
  assert.deepEqual(outcomes.filter((o) => o.result !== "written"), []);
});
after(async () => {
  process.chdir(home);
  await db.close();
});
// Each test works on the same November, and leaves it as it found it.
beforeEach(async () => void (await db.query("rollback; begin").catch(() => db.exec("rollback; begin"))));

const codes = (findings: Check["problems"]) => findings.map((f) => `${f.code} ${f.evidence ?? ""}`.trim()).sort();
const find = async (id: string) => {
  const entry = (await book.entries({ limit: 200 })).entries.find((e) => e.description.includes(id));
  assert.ok(entry, id);
  return entry.id;
};
const director = { by: "Farah", note: "Checked with the bank" };

/** What an accountant does with the list the ledger leaves them. */
async function review() {
  const check = await book.check();
  for (const evidence of new Set([...check.problems, ...check.attention].filter((f) => f.entry === undefined).map((f) => f.evidence))) {
    if (evidence !== undefined) await book.approve({ evidence, ...director });
  }
  for (const entry of new Set(check.attention.flatMap((f) => [f.entry, ...(f.alike ?? [])]))) if (entry !== undefined) await book.approve({ entry, ...director });
}

test("the books match the figures worked out by hand", async () => {
  const pnl = await book.profitAndLoss({ from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual([pnl.totalIncome, pnl.totalExpenses, pnl.profit], ["37583.02", "16350.14", "21232.88"]);
  const { rows } = await book.trialBalance({ asOf: "2026-11-30" });
  const balance = (id: string) => rows.find((r) => r.account === id);
  assert.equal(balance("bank")?.debit, "38416.88");
  assert.equal(balance("card_provider")?.debit, "1130.78");
  assert.equal(balance("receivable")?.debit, "1855.00");
  assert.equal(balance("payable")?.credit, "720.00");
  assert.equal(balance("sales_tax")?.credit, "2269.98");
  assert.equal(balance("sales_tax_not_due")?.credit, "105.00");
  assert.equal(balance("opening_balances"), undefined);
  assert.deepEqual(await ledger.verify().then((v) => v.problems), []);
});

test("a person is left with only what a person must decide", async () => {
  const { problems, attention, counts } = await book.check({ through: "2026-11-30" });
  assert.deepEqual(problems, []);
  // The bill prints 1,360.00 and adds up to 1,350.00.
  assert.deepEqual(codes(attention.filter((f) => f.evidence)), ["does_not_add_up KB-2231", "typed kadpay-2026-11"]);
  const waiting = await Promise.all(attention.filter((f) => f.entry && f.code !== "first_time").map(async (f) => (await book.entry(f.entry ?? ""))?.description));
  const first = attention.filter((f) => f.code === "first_time").map((f) => /"(.*?)"/.exec(f.message)?.[1]);
  assert.deepEqual(first, [
    "Bill SD-7781, Segar Dairy Supplies",
    "Bill R-2611-07, Hartanah Seri Bangsar Sdn Bhd",
    "Held by card and payment providers to Bank",
    "Bill B-1029, Biji Emas Trading",
    "KiraPOS subscription, November",
    "Invoice INV-0418, Arked Media Sdn Bhd",
    "Bill KUASA-2026-11, Kuasa Utiliti Bhd",
    "Bill SD-7840, Segar Dairy Supplies",
    "Bill KB-2231, KilatBersih Services",
    "November wages",
  ]);
  // It shows what an entry does, not only what its author called it.
  assert.match(attention.find((f) => f.message.includes("November wages"))?.message ?? "", /debits wages 6800\.00 and credits bank 6800\.00, for "WAGES-2026-11"/);
  assert.deepEqual(waiting, [
    "Invoice INV-0412, Arked Media Sdn Bhd",
    "Balances brought forward from the firm's October trial balance",
    "Card sales 2026-11-01 to 2026-11-01",
    "KadPay fees 2026-11-01 to 2026-11-01",
    "Transfer to Amirul Hakim, not explained yet",
    "SST paid for September and October",
    "Bank service charge",
  ]);
  assert.deepEqual(counts, { statements: 2, lines: 36, linesExplained: 36, documents: 10, documentsExplained: 10, entries: 40 });
});

test("applying the file again writes nothing", async () => {
  assert.deepEqual((await applyBatch(book, books)).filter((o) => o.result !== "same"), []);
});

test("the month closes only after the list is dealt with", async () => {
  const refusal = await refused("not_ready", book.close("2026-11-30"));
  assert.ok(refusal.problems.some((p) => p.code === "no_document"));
  await review();
  assert.equal((await book.check()).ready, true);
  await book.close("2026-11-30");
  assert.equal((await book.summary()).closedThrough, "2026-11-30");
});

test("a question many entries raise is asked once", async () => {
  const { attention } = await book.check();
  const sales = attention.find((f) => f.message.includes("KADPAY SALES"));
  assert.equal(sales?.alike?.length, 5);
  assert.match(sales?.message ?? "", /5 more like it, 34856\.00 in all/);
  assert.match(sales?.fix ?? "", /--remember "KADPAY SALES"/);
  // "FEES" is a word of the line; "EES" is only letters of it.
  const fees = attention.find((f) => f.message.includes("KADPAY FEES"))?.entry ?? "";
  await refused("invalid", book.approve({ entry: fees, by: "Farah", note: "Fees", remember: "EES" }));
});

test("a remembered approval covers every line like it, on the same accounts only", async () => {
  const sales = await find("Card sales 2026-11-01");
  await refused("invalid", book.approve({ entry: sales, by: "Farah", note: "Card sales", remember: "GRAB" }));
  await book.approve({ entry: sales, by: "Farah", note: "KadPay's own report of our sales", remember: "kadpay sales" });
  const waiting = (await book.check()).attention.map((f) => f.message);
  assert.equal(waiting.filter((m) => m.includes("Card sales")).length, 0);
  assert.equal(waiting.filter((m) => m.includes("KadPay fees")).length, 1);
});

/** Applies `mistake`, and says how the ledger stopped it, or that it did not. */
async function caught(mistake: () => Promise<unknown>): Promise<string> {
  await review();
  assert.equal((await book.check()).ready, true);
  const error = await mistake().then(() => null, (e: unknown) => e);
  if (error instanceof LedgerError) return `refused: ${error.problems.map((p) => p.code).join(" ")}`;
  if (error !== null) throw error;
  const { ready, problems, attention } = await book.check();
  return ready ? "missed" : `held: ${[...new Set([...problems, ...attention].map((f) => f.code))].sort().join(" ")}`;
}

const bill = (id: string, date: string, supplier: string, net: string, evidence: Cite[] = [], tax = "0.00") =>
  book.bills.create({ id, date, due: "2026-12-31", supplier: { id: supplier, name: supplier }, lines: [{ net, tax, claimTax: false, account: "cost_of_goods" }], evidence });
const post = (key: string, date: string, from: [string, string], to: [string, string], evidence: Cite[] = []) =>
  book.post({ key, date, description: key, lines: [{ account: from[0], debit: from[1] }, { account: to[0], credit: to[1] }], evidence });
const receipt = (id: string, total: string) => book.evidence.addDocument({ id, kind: "receipt", source: `${id}.txt`, text: `18/11/2026 ${total}`, date: "2026-11-18", total });
/** Takes back all that was recorded on an invoice or bill. */
const scrap = async (id: string, kind: "invoices" | "bills" = "invoices") => {
  for (const { id: entry, reverses, reversedBy } of ((await book[kind].get(id))?.history ?? []).reverse()) if (!reverses && !reversedBy) await book.reverse(entry, { reason: "booked wrongly" });
};
const payAgain = (id: string) => book.invoices.pay(id, { id: `${id}-paid`, date: "2026-11-27", amount: "1272.00", account: "bank", evidence: ["bank-2026-11#14"] });
const undo = async (id: string) => book.reverse(await find(id), { reason: "booked wrongly" });

type Line = [string, "in" | "out", string];
/** Another statement, with what a person says of it, as nothing here can read it. */
const statement = async (id: string, account: string, opening: string, closing: string, lines: Line[]) => {
  await book.evidence.addStatement({ id, account, source: `${id}.jpg`, from: "2026-12-01", to: "2026-12-31", opening, closing, lines: lines.map(([description, way, amount]) => ({ date: "2026-12-05", description, [way]: amount })) });
  await book.approve({ evidence: id, ...director });
};
const total = (lines: Line[], way: "in" | "out") => lines.reduce((sum, [, w, amount]) => (w === way ? sum + Number(amount) : sum), 0);
const december = async (...lines: Line[]) => {
  await statement("kadpay-dec", "card_provider", "1130.78", "1130.78", []);
  await statement("dec", "bank", "38416.88", (38416.88 + total(lines, "in") - total(lines, "out")).toFixed(2), lines);
};
const card = (...lines: Line[]) => statement("card", "credit_card", "0.00", (total(lines, "out") - total(lines, "in")).toFixed(2), lines);
const supplier = (id: string, amount: string) =>
  book.evidence.addDocument({ id, kind: "bill", source: `${id}.txt`, text: `Tinta ${id} 18/11/2026 ${amount}`, number: id, party: "Tinta", date: "2026-11-18", total: amount, lines: [amount] });
const dollars = async (id: string, rate: string) => {
  await book.evidence.addDocument({ id, kind: "bill", source: `${id}.txt`, text: `AWS ${id} 18/11/2026 USD 1,000.00`, number: id, party: "AWS", date: "2026-11-18", currency: "USD", total: "1000.00", lines: ["1000.00"] });
  return book.bills.create({ id, date: "2026-11-18", due: "2026-12-31", supplier: { id: "aws", name: "AWS" }, currency: "USD", rate, lines: [{ net: "1000.00", account: "software" }], evidence: [id] });
};

const MISTAKES: [string, string, () => Promise<unknown>][] = [
  ["the forwarded copy booked as a second bill", "refused: copy", () => bill("FW-B-1029", "2026-11-04", "biji-emas", "1800.00", ["FW-B-1029"])],
  ["the original cited again for the second bill", "refused: too_much", () => bill("FW-B-1029", "2026-11-04", "biji-emas", "1800.00", ["B-1029"])],
  ["the second bill with nothing cited", "held: no_evidence", () => bill("FW-B-1029", "2026-11-04", "biji-emas", "1800.00")],
  ["October's bill booked again in November", "refused: too_much", () => bill("SD7781", "2026-11-10", "segar", "640.00", ["SD-7781"])],
  ["an unexplained transfer called wages", "held: no_document", async () => {
    await undo("Amirul");
    await post("wages", "2026-11-18", ["wages", "3000.00"], ["bank", "3000.00"], ["bank-2026-11#9"]);
  }],
  ["the same transfer resting on a document that does not cover it", "held: document_unexplained no_document", async () => {
    await undo("Amirul");
    await book.evidence.addDocument({ id: "taxi", kind: "receipt", source: "taxi.txt", text: "Taxi 40.00", date: "2026-11-18", total: "40.00" });
    await post("wages", "2026-11-18", ["wages", "3000.00"], ["bank", "3000.00"], ["bank-2026-11#9", { id: "taxi", amount: "5.00" }]);
  }],
  ["a bill booked at a total its lines do not reach", "refused: too_much", () => bill("KB-2231-A", "2026-11-20", "kilat", "1260.00", ["KB-2231"], "100.00")],
  ["a bank line left out", "held: line_unexplained", () => undo("Bank service charge")],
  ["a settlement booked as sales", "refused: already_explained", () => post("settlement", "2026-11-09", ["bank", "7308.70"], ["sales", "7308.70"], ["bank-2026-11#4"])],
  ["a settlement booked as sales instead of the transfer", "held: line_unexplained no_document", async () => {
    const transfers = (await book.entries({ limit: 200 })).entries.filter((e) => e.event?.id === "kadpay-settlement-2026-11-09");
    await book.reverse(transfers[0]?.id ?? "", { reason: "wrong" });
    await post("settlement", "2026-11-09", ["bank", "7308.70"], ["sales", "7308.70"], ["bank-2026-11#4"]);
  }],
  ["a deposit booked as a new sale", "held: no_document", async () => {
    await book.reverse((await book.invoices.get("INV-0418"))?.history.at(-1)?.id ?? "", { reason: "wrong" });
    await post("arked", "2026-11-20", ["bank", "1855.00"], ["sales", "1855.00"], ["bank-2026-11#10"]);
  }],
  ["money moved with no line of the statement", "refused: statement_mismatch", () => post("rent", "2026-11-15", ["rent", "100.00"], ["bank", "100.00"])],
  ["the wrong amount for a line", "refused: statement_mismatch", async () => {
    await undo("Bank service charge");
    await post("charge", "2026-11-30", ["bank_charges", "21.00"], ["bank", "21.00"], ["bank-2026-11#18"]);
  }],
  ["the wrong day for a line", "refused: other_day", async () => {
    await undo("Bank service charge");
    await post("charge", "2026-11-29", ["bank_charges", "12.00"], ["bank", "12.00"], ["bank-2026-11#18"]);
  }],
  ["evidence that does not exist", "refused: unknown_evidence", () => bill("X-1", "2026-11-04", "x", "10.00", ["B-1092"])],
  ["sales tax swallowed into sales", "held: first_time", async () => {
    await scrap("INV-0419");
    await book.invoices.create({ id: "INV-0419-B", date: "2026-11-14", due: "2026-12-14", customer: { id: "cemerlang", name: "Pusat Latihan Cemerlang" }, lines: [{ net: "1272.00", account: "sales" }], evidence: ["INV-0419"] });
    await payAgain("INV-0419-B");
  }],
  ["income parked in a loan", "held: first_time", async () => {
    await scrap("INV-0419");
    await book.invoices.create({ id: "INV-0419-B", date: "2026-11-14", due: "2026-12-14", customer: { id: "cemerlang", name: "Pusat Latihan Cemerlang" }, taxDue: "on_payment", lines: [{ net: "1200.00", tax: "72.00", account: "loans" }], evidence: ["INV-0419"] });
    await payAgain("INV-0419-B");
  }],
  ["a new cost put against the opening balances", "held: first_time opening_not_cleared", async () => {
    await receipt("fan", "90.00");
    await post("fan", "2026-11-18", ["opening_balances", "90.00"], ["owner_account", "90.00"], ["fan"]);
  }],
  ["an asset called a repair", "held: first_time", async () => {
    await book.evidence.addDocument({ id: "LAP", kind: "bill", source: "lap.txt", text: "Espresso Machines LAP 18 Nov 2026 Total 18,000.00", number: "LAP", party: "Espresso Machines", date: "2026-11-18", total: "18000.00", lines: ["18000.00"] });
    await book.bills.create({ id: "LAP", date: "2026-11-18", due: "2026-12-31", supplier: { id: "em", name: "Espresso Machines" }, lines: [{ net: "18000.00", account: "cleaning_and_repairs" }], evidence: ["LAP"] });
  }],
  ["a supplier's bill booked as an invoice", "refused: wrong_kind", async () => {
    await scrap("SD-7840", "bills");
    await book.invoices.create({ id: "SD-7840", date: "2026-11-15", due: "2026-12-14", customer: { id: "segar", name: "Segar Dairy Supplies" }, lines: [{ net: "720.00", account: "sales" }], evidence: ["SD-7840"] });
  }],
  ["dollars booked as ringgit", "refused: wrong_currency", async () => {
    await book.evidence.addDocument({ id: "AWS-9", kind: "bill", source: "aws.txt", text: "AWS 18 Nov 2026 USD 1,000.00", party: "AWS", date: "2026-11-18", currency: "USD", total: "1000.00", lines: ["1000.00"] });
    await bill("AWS-9", "2026-11-18", "aws", "1000.00", ["AWS-9"]);
  }],
  ["a dollar bill added as ringgit", "held: document_unexplained other_currency", async () =>
    book.evidence.addDocument({ id: "AWS-9", kind: "bill", source: "aws.txt", text: "AWS 18 Nov 2026 USD 1,000.00", party: "AWS", date: "2026-11-18", total: "1000.00", lines: ["1000.00"] })],
  ["a foreign receipt made to cover any amount", "held: exchange_rate line_unexplained", async () => {
    await undo("Amirul");
    await book.evidence.addDocument({ id: "canva", kind: "receipt", source: "canva.txt", text: "Canva 18 Nov 2026 USD 20.00", party: "Canva", date: "2026-11-18", currency: "USD", total: "20.00" });
    await post("canva", "2026-11-18", ["software", "3000.00"], ["owner_account", "3000.00"], [{ id: "canva", amount: "20.00" }]);
  }],
  ["one small entry citing a pile of receipts", "refused: too_much", async () => {
    await receipt("a", "250.00");
    await receipt("b", "251.00");
    await post("stamps", "2026-11-18", ["office_costs", "5.00"], ["cash", "5.00"], ["a", "b"]);
  }],
  ["the same bill, its number typed another way", "held: document_unexplained maybe_copy", () =>
    book.evidence.addDocument({ id: "again", kind: "bill", source: "again.txt", text: "Biji Emas INV B 1029 04/11/2026 1,800.00", number: "INV B 1029", party: "Biji Emas", date: "2026-11-04", total: "1800.00", lines: ["1800.00"] })],
  ["a quotation taken for a bill", "held: document_unexplained not_owed", () =>
    book.evidence.addDocument({ id: "Q7", kind: "bill", source: "q7.txt", text: "Reno Co QUOTATION Q7 18/11/2026 Total 9,000.00", number: "Q7", party: "Reno Co", date: "2026-11-18", total: "9000.00", lines: ["9000.00"] })],
  ["a document's date misread into another month", "held: date_not_in_source document_unexplained", () =>
    book.evidence.addDocument({ id: "T-9", kind: "bill", source: "t9.txt", text: "Tinta T-9 18/11/2026 Total 90.00", number: "T-9", party: "Tinta", date: "2026-10-18", total: "90.00", lines: ["90.00"] })],
  ["a document added without its total", "held: no_total", () => book.evidence.addDocument({ id: "T-9", kind: "receipt", source: "t9.txt", text: "Tinta 18/11/2026 Total 90.00", date: "2026-11-18" })],
  ["a receipt photographed, approved and never booked", "held: document_unexplained", async () => {
    await book.evidence.addDocument({ id: "photo", kind: "receipt", source: "photo.jpg", date: "2026-11-18", total: "500.00" });
    await book.approve({ evidence: "photo", ...director });
  }],
  ["a payment put against another customer's invoice", "held: names_another", async () => {
    const paid = (await book.invoices.get("INV-0419"))?.history.at(-1);
    await book.reverse(paid?.id ?? "", { reason: "wrong" });
    await book.invoices.pay("INV-0418", { id: "stray", date: "2026-11-27", amount: "1272.00", account: "bank", evidence: ["bank-2026-11#14"] });
  }],
  ["money in an account nobody sends a statement of", "held: no_document statement_missing", async () => {
    await book.addAccount({ id: "savings", code: "1011", name: "Savings", type: "asset", statements: true });
    await undo("Amirul");
    await post("savings", "2026-11-18", ["savings", "3000.00"], ["bank", "3000.00"], ["bank-2026-11#9"]);
  }],
  ["a sale and a cost of the same amount set against each other", "refused: netted", async () => {
    await december(["ARKED MEDIA", "in", "2500.00"], ["RENT", "out", "2500.00"]);
    await post("x", "2026-12-05", ["bank", "2500.00"], ["bank", "2500.00"], ["dec#1", "dec#2"]);
  }],
  ["a sale and a card purchase called a transfer", "held: first_time", async () => {
    await december(["ARKED MEDIA", "in", "500.00"]);
    await card(["HARVEY NORMAN LAPTOP", "out", "500.00"]);
    await book.transfer({ id: "t", date: "2026-12-05", from: { account: "credit_card", amount: "500.00" }, to: { account: "bank", amount: "500.00" }, evidence: ["dec#1", "card#1"] });
  }],
  ["cash drawn and called a supplier's payment", "held: names_nobody", async () => {
    await december(["ATM CASH WITHDRAWAL", "out", "300.00"]);
    await book.bills.pay("SD-7840", { id: "p", date: "2026-12-05", amount: "300.00", evidence: ["dec#1"] });
  }],
  ["a dollar bill settled at a slip of a rate", "held: far_from_owed", async () => {
    await dollars("AWS-1", "4.40");
    for (const { entry = "" } of (await book.check()).attention) await book.approve({ entry, ...director });
    await december(["AWS", "out", "44.00"]);
    await book.bills.pay("AWS-1", { id: "p", date: "2026-12-05", amount: "1000.00", bookAmount: "44.00", evidence: ["dec#1"] });
  }],
  ["an unbooked bill hidden under an entry already approved", "held: first_time", async () => {
    await supplier("T-1", "2900.00");
    await book.reverse(await find("Transfer to Amirul Hakim"), { reason: "explained" });
    const { entryId } = await post("amirul", "2026-11-18", ["subcontractors", "3000.00"], ["bank", "3000.00"], ["bank-2026-11#9"]);
    await book.approve({ entry: entryId, ...director });
    await supplier("T-2", "100.00");
    await book.cite(entryId, ["T-2", { id: "T-1", amount: "2900.00" }]);
  }],
  ["more bills under an entry than it books", "refused: too_much", async () => {
    await supplier("T-1", "6700.00");
    await supplier("T-2", "6700.00");
    const { entryId } = await post("fitout", "2026-11-18", ["equipment", "6800.00"], ["owner_account", "6800.00"], ["T-1", { id: "T-2", amount: "100.00" }]).catch(() => post("fitout", "2026-11-18", ["equipment", "6700.00"], ["owner_account", "6700.00"], ["T-1"]));
    await book.cite(entryId, [{ id: "T-2", amount: "6600.00" }]);
  }],
  ["a bill cited only on the payment of another", "refused: wrong_kind", async () => {
    await supplier("T-1", "720.00");
    await december(["SEGAR DAIRY", "out", "720.00"]);
    await book.bills.pay("SD-7840", { id: "p", date: "2026-12-05", amount: "720.00", evidence: ["dec#1", "T-1"] });
  }],
  ["a receipt with no total cited on a payment", "held: no_total", async () => {
    await book.evidence.addDocument({ id: "T-9", kind: "receipt", source: "t9.txt", text: "Segar Dairy 05/12/2026 Total 90.00", party: "Segar Dairy", date: "2026-12-05" });
    await december(["SEGAR DAIRY", "out", "720.00"]);
    await book.bills.pay("SD-7840", { id: "p", date: "2026-12-05", amount: "720.00", evidence: ["dec#1", "T-9"] });
  }],
  ["a bill booked at a tenth of its total", "refused: too_much", async () => {
    await supplier("T-1", "7200.00");
    await bill("T-1", "2026-11-18", "Tinta", "720.00", [{ id: "T-1", amount: "7200.00" }]);
  }],
  ["a document a person left out, booked after all", "refused: left_out", async () => {
    await supplier("T-1", "9000.00");
    await book.approve({ evidence: "T-1", ...director, leaveOut: true });
    await bill("T-1", "2026-11-18", "Tinta", "9000.00", ["T-1"]);
  }],
  ["a copy left out, booked after all", "refused: copy", () => bill("FW-B-1029", "2026-11-04", "biji-emas", "1800.00", ["FW-B-1029"])],
  ["a photographed statement with no lines typed", "held: statement_missing unread", () => book.evidence.addStatement({ id: "dec", account: "bank", source: "dec.jpg", from: "2026-12-01", to: "2026-12-31", opening: "38416.88", closing: "38416.88", lines: [] })],
  ["November's file given as December's", "held: period_not_in_source statement_missing typed", () =>
    book.evidence.addStatement({ id: "dec", account: "credit_card", source: "card.txt", text: "Statement 01/11/2026 to 30/11/2026\nDate Details Amount Balance\nOpening balance 0.00\nClosing balance 0.00\n", from: "2026-12-01", to: "2026-12-31", opening: "0.00", closing: "0.00", lines: [] })],
  ["an approved entry taken back", "held: approval_undone", async () => {
    const { entryId } = await post("wear", "2026-11-30", ["depreciation", "500.00"], ["accumulated_depreciation", "500.00"]);
    await book.approve({ entry: entryId, ...director });
    await book.reverse(entryId, { reason: "tidy up" });
  }],
  ["pay at twice the payslip", "held: no_document", async () => {
    await december(["SALARY", "out", "6000.00"]);
    await book.evidence.addDocument({ id: "slip", kind: "payslip", source: "slip.txt", text: "Pay 05/12/2026 3,000.00", date: "2026-12-05", total: "3000.00" });
    await post("pay", "2026-12-05", ["wages", "6000.00"], ["bank", "6000.00"], ["dec#1", "slip"]);
  }],
  ["one supplier's bill given as another's", "held: party_not_in_source", async () => {
    await book.evidence.addDocument({ id: "R-2", kind: "bill", source: "r2.txt", text: "RENO WORKS SDN BHD R-2 18/11/2026 6,000.00", number: "R-2", party: "Segar Dairy Supplies", date: "2026-11-18", total: "6000.00", lines: ["6000.00"] });
    await bill("R-2", "2026-11-18", "Segar Dairy Supplies", "6000.00", ["R-2"]);
  }],
  ["a bill owed to someone it is not from", "held: names_another", async () => {
    await supplier("T-1", "90.00");
    await bill("T-1", "2026-11-18", "Biji Emas Trading", "90.00", ["T-1"]);
  }],
  ["a bill sent again with another total", "held: first_time maybe_copy", async () => {
    await book.evidence.addDocument({ id: "SD-7840-R", kind: "bill", source: "r.txt", text: "Segar Dairy Supplies SD-7840 15/11/2026 REVISED 700.00", number: "SD-7840", party: "Segar Dairy Supplies", date: "2026-11-15", total: "700.00", lines: ["700.00"] });
    await book.bills.create({ id: "SD-7840-R", date: "2026-11-15", due: "2026-12-15", supplier: { id: "s", name: "Segar Dairy Supplies" }, lines: [{ net: "700.00", account: "office_costs" }], evidence: ["SD-7840-R"] });
  }],
  ["a bill, and the receipt for paying it, both booked as costs", "held: may_pay", async () => {
    await book.evidence.addDocument({ id: "R-77", kind: "receipt", source: "r77.txt", text: "Segar Dairy Supplies 05/12/2026 received 720.00", party: "Segar Dairy Supplies", date: "2026-12-05", total: "720.00" });
    await december(["SEGAR DAIRY", "out", "720.00"]);
    await post("milk", "2026-12-05", ["cost_of_goods", "720.00"], ["bank", "720.00"], ["dec#1", "R-77"]);
  }],
  ["tax the bill does not list", "held: tax_not_listed", async () => {
    await book.evidence.addDocument({ id: "K-2", kind: "bill", source: "k2.txt", text: "Kilat K-2 18/11/2026 1,000.00 60.00 1,060.00", number: "K-2", party: "Kilat", date: "2026-11-18", total: "1060.00", lines: ["1000.00", "60.00"] });
    await book.bills.create({ id: "K-2", date: "2026-11-18", due: "2026-12-31", supplier: { id: "k", name: "Kilat" }, taxDue: "on_invoice", lines: [{ net: "950.00", tax: "110.00", claimTax: true, account: "cost_of_goods" }], evidence: ["K-2"] });
  }],
  ["money that left for another account and never arrived", "held: still_in_transit", async () => {
    await december(["TO CARD", "out", "688.00"]);
    const { entryId } = await book.transfer({ id: "t", date: "2026-12-05", from: { account: "bank", amount: "688.00" }, to: { account: "money_in_transit", amount: "688.00" }, evidence: ["dec#1"] });
    await book.approve({ entry: entryId, ...director });
  }],
  ["an entry that does not balance", "refused: unbalanced", () => post("typo", "2026-11-15", ["rent", "100.00"], ["bank", "10.00"])],
];
for (const [name, verdict, mistake] of MISTAKES) {
  test(`stops ${name}`, async () => assert.equal(await caught(mistake), verdict));
}

test("a closed month stays closed, and the same bill is written once", async () => {
  await review();
  await book.close("2026-10-31");
  await refused("period_closed", post("late", "2026-10-15", ["rent", "10.00"], ["cash", "10.00"]));
  assert.equal((await book.bills.create({ id: "B-1029", date: "2026-11-04", due: "2026-11-18", supplier: { id: "biji-emas", name: "Biji Emas Trading" }, lines: [{ net: "1800.00", account: "cost_of_goods" }] })).created, false);
});

test("a mistake taken back only next month still counts in this one", async () => {
  await review();
  await book.reverse(await find("Bill SD-7840"), { reason: "twice", date: "2026-12-01" });
  await bill("SD-7840-B", "2026-11-15", "segar", "720.00", ["SD-7840"]);
  // The bill was approved, but not leaving it in. What it taught went with it.
  const codes = async () => (await book.check({ through: "2026-11-30" })).attention.map((f) => f.code);
  assert.deepEqual(await codes(), ["reversed_later", "first_time"]);
  for (const { entry = "" } of (await book.check({ through: "2026-11-30" })).attention) await book.approve({ entry, ...director });
  assert.deepEqual(await codes(), []);
});

test("a way of booking is shown to a person once, and again when it changes", async () => {
  const deliver = async (id: string, total: string, account = "cost_of_goods", claimTax = false) => {
    await book.evidence.addDocument({ id, kind: "bill", source: `${id}.txt`, text: `Segar Dairy Supplies ${id} 18/11/2026 ${total} 100.00 10.00`, number: id, party: "Segar Dairy Supplies", date: "2026-11-18", total, lines: claimTax ? ["100.00", "10.00"] : [total] });
    const net = claimTax ? "100.00" : total;
    await book.bills.create({ id, date: "2026-11-18", due: "2026-12-18", supplier: { id: "segar", name: "Segar Dairy Supplies" }, lines: [{ net, account, ...(claimTax ? { tax: "10.00", claimTax } : {}) }], ...(claimTax ? { taxDue: "on_invoice" as const } : {}), evidence: [id] });
    return (await book.check()).attention.map((f) => f.code);
  };
  await review();
  assert.deepEqual(await deliver("SD-8001", "655.00"), [], "the same supplier, the same account");
  assert.deepEqual(await deliver("SD-8002", "81000.00"), ["first_time"], "far larger");
  assert.deepEqual(await deliver("SD-8003", "50.00", "travel"), ["first_time", "first_time"], "another account");
  assert.deepEqual(await deliver("SD-8004", "110.00", "cost_of_goods", true), ["first_time", "first_time", "first_time"], "tax claimed");

  // Forgotten, it is asked about again.
  const approved = await find("Bill SD-7840");
  await book.forget(approved);
  const { attention } = await book.check();
  assert.deepEqual(attention.map((f) => f.alike?.length ?? 0), [1, 0, 0], "SD-8001 is back, with SD-8002 beside it");
  await refused("not_found", book.forget(approved));
});

test("pay is remembered as pay, though every payslip has another name", async () => {
  await review();
  await book.evidence.addStatement({ id: "bank-2026-12", account: "bank", source: "typed", from: "2026-12-01", to: "2026-12-31", opening: "38416.88", closing: "31516.88", lines: [{ date: "2026-12-28", description: "IBG SALARY DEC", out: "6900.00" }] });
  await book.evidence.addDocument({ id: "WAGES-2026-12", kind: "payslip", source: "dec.txt", text: "Wages 28/12/2026 6,900.00", date: "2026-12-28", total: "6900.00" });
  await post("december pay", "2026-12-28", ["wages", "6900.00"], ["bank", "6900.00"], ["bank-2026-12#1", "WAGES-2026-12"]);
  assert.deepEqual((await book.check()).attention.map((f) => f.code), ["unread"], "only the statement, which was typed");
});

test("depreciation is remembered for the same amount each month", async () => {
  await review();
  const wear = (key: string, date: string, amount: string) => book.post({ key, date, description: `Depreciation ${key}`, lines: [{ account: "depreciation", debit: amount }, { account: "accumulated_depreciation", credit: amount }] });
  const { entryId } = await wear("nov", "2026-11-30", "500.00");
  await book.approve({ entry: entryId, ...director, remember: "DEPRECIATION" });
  await wear("dec", "2026-12-31", "500.00");
  assert.deepEqual((await book.check({ through: "2026-11-30" })).attention, []);
  const later = async () => (await book.check()).attention.map((f) => f.code);
  assert.deepEqual(await later(), []);
  await wear("more", "2026-12-31", "900.00");
  assert.deepEqual(await later(), ["no_evidence"]);
});

test("who a line pays, and what a transfer is, are asked once", async () => {
  await review();
  await december(["GIRO 5512", "out", "300.00"], ["TO CARD", "out", "50.00"], ["GIRO 5513", "out", "200.00"], ["TO CARD", "out", "60.00"]);
  await card(["PAYMENT THANK YOU", "in", "50.00"], ["PAYMENT THANK YOU", "in", "60.00"]);
  const pay = (id: string, amount: string, line: string) => book.bills.pay("SD-7840", { id, date: "2026-12-05", amount, evidence: [line] });
  const move = (id: string, amount: string, ...evidence: string[]) => book.transfer({ id, date: "2026-12-05", from: { account: "bank", amount }, to: { account: "credit_card", amount }, evidence });
  const asked = [await pay("a", "300.00", "dec#1"), await move("m", "50.00", "dec#2", "card#1")];
  assert.deepEqual(asked.map((r) => r.attention?.map((f) => f.code)), [["names_nobody"], ["first_time"]]);
  for (const { entryId } of asked) await book.approve({ entry: entryId, ...director });
  assert.deepEqual([(await pay("b", "200.00", "dec#3")).attention, (await move("n", "60.00", "dec#4", "card#2")).attention], [undefined, undefined]);
  assert.equal((await book.check()).ready, true);
});

test("a bank's fee on the way is a cost, and the invoice is still paid in full", async () => {
  await review();
  await december(["ARKED MEDIA LESS FEE", "in", "1845.00"]);
  await refused("invalid", book.invoices.pay("INV-0418", { id: "p", date: "2026-12-05", amount: "1855.00", fee: "1855.00", evidence: ["dec#1"] }));
  await book.invoices.pay("INV-0418", { id: "p", date: "2026-12-05", amount: "1855.00", fee: "10.00", evidence: ["dec#1"] });
  assert.equal((await book.invoices.get("INV-0418"))?.outstanding, "0.00");
  assert.equal((await book.check()).ready, true);
});

test("a statement typed wrongly can be taken back once nothing rests on it", async () => {
  await review();
  await december(["RENT", "out", "4500.00"]);
  const { entryId } = await post("rent", "2026-12-05", ["rent", "4500.00"], ["bank", "4500.00"], ["dec#1"]);
  await db.query("savepoint a");
  await refused("conflict", book.evidence.remove("dec"));
  await db.query("rollback to a");
  await book.reverse(entryId, { reason: "the line has the wrong date" });
  await book.evidence.remove("dec");
  assert.deepEqual((await db.query<{ n: number }>("select count(*)::int as n from cynco_ledger.removals")).rows, [{ n: 4 }], "the statement, its line, its approval and what cited it");
  await book.evidence.addStatement({ id: "dec", account: "bank", source: "dec.jpg", from: "2026-12-01", to: "2026-12-31", opening: "38416.88", closing: "33916.88", lines: [{ date: "2026-12-12", description: "RENT", out: "4500.00" }] });
  assert.deepEqual((await ledger.verify()).problems, []);
});

test("a paper with no total can stand beside the bill it lists", async () => {
  await review();
  await book.evidence.addDocument({ id: "open-items", kind: "other", source: "open.txt", text: "Open items 18/11/2026 Tinta 90.00", date: "2026-11-18" });
  await supplier("T-1", "90.00");
  await bill("T-1", "2026-11-18", "Tinta", "90.00", ["T-1", "open-items"]);
  assert.deepEqual((await book.check()).attention.map((f) => f.code), ["first_time"]);
  // Unless the entry says how much of it is this.
  await supplier("T-2", "90.00");
  await refused("invalid", bill("T-2", "2026-11-18", "Tinta", "90.00", ["T-2", { id: "open-items", amount: "1.00" }]));
});

test("a closed month takes no more documents", async () => {
  await review();
  await book.close("2026-11-30");
  await supplier("LATE", "12.00");
  await refused("invalid", book.cite(await find("Bank service charge"), ["LATE"]));
  assert.deepEqual(codes((await book.check()).problems), ["document_unexplained LATE"]);
});

test("an account can start to get statements, and not stop", async () => {
  const savings = { id: "savings", code: "1011", name: "Savings", type: "asset" as const };
  await book.addAccount({ ...savings, statements: false });
  await book.addAccount({ ...savings, statements: true });
  await refused("conflict", book.addAccount({ ...savings, statements: false }));
});

test("a rate is forgotten with the entry that taught it", async () => {
  await review();
  const { entryId } = await dollars("AWS-1", "4.40");
  await book.approve({ entry: entryId.slice(0, 8), ...director });
  assert.deepEqual((await dollars("AWS-2", "4.50")).attention, undefined);
  await book.forget(entryId.slice(0, 8));
  assert.deepEqual((await book.check()).attention.map((f) => f.code), ["exchange_rate"]);
});

test("words to remember leave out what changes each month", async () => {
  await review();
  await book.evidence.addStatement({
    id: "tng", account: "credit_card", source: "typed", from: "2026-11-01", to: "2026-11-30", opening: "0.00", closing: "30.00",
    lines: [{ date: "2026-11-03", description: "Toll 1-3 Nov PLUS highway 8812", out: "10.00" }, { date: "2026-11-09", description: "Toll 4-9 Nov PLUS highway 9913", out: "20.00" }],
  });
  await post("a", "2026-11-03", ["travel", "10.00"], ["credit_card", "10.00"], ["tng#1"]);
  await post("b", "2026-11-09", ["travel", "20.00"], ["credit_card", "20.00"], ["tng#2"]);
  const asked = (await book.check()).attention.filter((f) => f.code === "no_document");
  assert.equal(asked.length, 1);
  assert.match(asked[0]?.fix ?? "", /--remember "PLUS HIGHWAY"/);
});

test("a document a person leaves out no longer has to be booked", async () => {
  await review();
  await receipt("personal", "77.00");
  assert.deepEqual(codes((await book.check()).problems), ["document_unexplained personal"]);
  await book.approve({ evidence: "personal", ...director, leaveOut: true });
  assert.equal((await book.check()).ready, true);
  await refused("invalid", book.approve({ entry: await find("Bank service charge"), ...director, leaveOut: true }));
});

test("a statement is refused unless it adds up, and says where it stops", async () => {
  const december = { id: "bank-2026-12", account: "bank", source: "typed", from: "2026-12-01", to: "2026-12-31", opening: "38416.88" };
  const line = (amount: string, balance?: string) => ({ date: "2026-12-02", description: "RENT", out: amount, ...(balance ? { balance } : {}) });
  const short = await refused("invalid", book.evidence.addStatement({ ...december, closing: "33916.88", lines: [line("4050.00")] }));
  assert.match(short.message, /450\.00 apart/);
  const slipped = await refused("invalid", book.evidence.addStatement({ ...december, closing: "33916.88", lines: [line("4500.00", "33916.88"), line("10.00", "33916.88")] }));
  assert.equal(slipped.problems[0]?.path, "lines[1].balance");
  await refused("conflict", book.evidence.addStatement({ ...december, from: "2026-11-30", closing: "33916.88", lines: [line("4500.00")] }));

  await book.evidence.addStatement({ ...december, closing: "33916.88", lines: [line("4500.00")] });
  await book.evidence.remove("bank-2026-12");
  assert.equal(await book.evidence.get("bank-2026-12#1"), null);
  await refused("conflict", book.evidence.remove("bank-2026-11"));
});

test("a missing statement and a balance that jumps are both reported", async () => {
  const add = (id: string, from: string, to: string, opening: string) => book.evidence.addStatement({ id, account: "bank", source: "typed", from, to, opening, closing: opening, lines: [] });
  await add("jan", "2027-01-01", "2027-01-31", "38416.88");
  await add("feb", "2027-02-01", "2027-02-28", "9.00");
  const gaps = (await book.check()).problems.filter((p) => p.code === "statement_gap").map((p) => p.message);
  assert.match(gaps[0] ?? "", /no statement from 2026-12-01 to 2026-12-31/);
  assert.match(gaps[1] ?? "", /closes at 38416\.88, but "feb" opens at 9\.00/);
});

test("an entry already in the books can cite its line when the statement comes", async () => {
  const app = await ledger.openBook({ id: "app", name: "App", currency: "MYR" });
  const { entryId } = await app.post({ key: "in", date: "2026-11-02", description: "Capital", lines: [{ account: "bank", debit: "50.00" }, { account: "share_capital", credit: "50.00" }] });
  await app.evidence.addStatement({ id: "nov", account: "bank", source: "typed", from: "2026-11-01", to: "2026-11-30", opening: "0.00", closing: "50.00", lines: [{ date: "2026-11-02", description: "TRANSFER", in: "50.00" }] });
  assert.deepEqual(codes((await app.check()).problems), ["line_unexplained nov#1", "uncited_movement"]);
  await app.cite(entryId, ["nov#1"]);
  // Books that did not ask for evidence are not asked for documents.
  assert.equal((await app.check()).ready, true);
});

test("a card's statement counts what is owed", async () => {
  await book.evidence.addStatement({
    id: "card", account: "credit_card", source: "typed", from: "2026-11-01", to: "2026-11-30", opening: "0.00", closing: "60.00",
    lines: [{ date: "2026-11-03", description: "FUEL", out: "100.00", balance: "100.00" }, { date: "2026-11-04", description: "PAYMENT", in: "40.00" }],
  });
  await post("fuel", "2026-11-03", ["travel", "100.00"], ["credit_card", "100.00"], ["card#1"]);
  await refused("invalid", post("payment", "2026-11-04", ["cash", "40.00"], ["credit_card", "40.00"], ["card#2"]));
});

test("Postgres itself keeps the law, whoever writes", async () => {
  const sql = (text: string) => db.query(text).then(() => "written", (e: unknown) => (e instanceof Error && "code" in e ? e.code : e));
  assert.equal(await sql("savepoint a"), "written");
  const cite = (evidence: string, amount: string) =>
    `insert into cynco_ledger.citations (entry_id, evidence_id, book_id, amount) select e.id, v.id, e.book_id, ${amount} from cynco_ledger.entries e, cynco_ledger.evidence v where e.description = 'Transfer to Amirul Hakim, not explained yet' and v.key = '${evidence}'`;
  assert.equal(await sql(cite("SD-7840", "720")), "CL007");
  await db.query("rollback to a");
  assert.equal(await sql(cite("FW-B-1029", "1")), "CL007");
  await db.query("rollback to a");
  assert.equal(await sql("update cynco_ledger.evidence set amount = 1 where key = 'B-1029'"), "CL003");
  await db.query("rollback to a");
  assert.equal(await sql("update cynco_ledger.books set evidence_required = false"), "CL003");
  await db.query("rollback to a");
  assert.equal(await sql("update cynco_ledger.evidence set explained = 0 where key = 'B-1029'"), "CL003");
  await db.query("rollback to a");
  assert.equal(await sql("delete from cynco_ledger.citations"), "CL003");
  await db.query("rollback to a");
  assert.equal(await sql("update cynco_ledger.approvals set pattern = 'ANYTHING'"), "written", "there are none yet");
  await book.evidence.addStatement({ id: "card", account: "credit_card", source: "typed", from: "2026-11-01", to: "2026-11-30", opening: "0.00", closing: "9.00", lines: [{ date: "2026-11-03", description: "FUEL", out: "9.00" }] });
  await db.query("savepoint b");
  // A line nobody wants to explain cannot be taken out of its statement.
  assert.equal(await sql("delete from cynco_ledger.evidence where key = 'card#1'"), "CL006");
  await db.query("rollback to b");
  await book.approve({ entry: await find("November wages"), ...director });
  assert.equal(await sql("update cynco_ledger.approvals set pattern = 'ANYTHING'"), "CL003");
});

test("a file says pay, refunds, write-offs, late tax and rates in their own words", async () => {
  const shop = await ledger.openBook({ id: "words", name: "Words", currency: "MYR" });
  const apply = async (...entries: unknown[]) => (await applyBatch(shop, { book: { id: "words", name: "Words", currency: "MYR" }, entries })).map((o) => (o.problems[0] ? `${o.result} ${o.problems[0].code}` : o.result));
  const pay = {
    type: "payroll", id: "nov", date: "2026-11-28", description: "November pay", gross: "10000.00", net: "8508.35",
    withheld: { pension: "1100.00", social_security: "41.65", tax: "350.00" }, employer: { pension: "1300.00", social_security: "116.05" },
  };
  assert.deepEqual(await apply({ ...pay, net: "8508.00" }), ["refused does_not_add_up"]);
  assert.deepEqual(await apply(pay), ["written"]);
  const balance = async (id: string) => {
    const row = (await shop.trialBalance({ asOf: "2026-12-31" })).rows.find((r) => r.account === id);
    return row?.debit ?? row?.credit;
  };
  assert.deepEqual(await Promise.all(["wages", "payroll_contributions", "pension_payable", "social_security_payable", "payroll_tax_payable", "bank"].map(balance)), ["10000.00", "1416.05", "2400.00", "157.70", "350.00", "8508.35"]);

  const invoice = (id: string, more = {}) => ({ type: "invoice", id, date: "2026-11-01", due: "2026-11-30", customer: { id: "c", name: "C" }, lines: [{ net: "100.00", tax: "6.00" }], taxDue: "on_payment", ...more });
  assert.deepEqual(await apply(
    invoice("A"), { type: "invoice_payment", invoice: "A", id: "a1", date: "2026-11-02", amount: "106.00" }, { type: "invoice_credit", invoice: "A", id: "a2", date: "2026-11-03", lines: [{ net: "50.00", tax: "3.00" }] },
    { type: "invoice_refund", invoice: "A", id: "a3", date: "2026-11-04", amount: "53.00" },
    invoice("B"), { type: "invoice_write_off", invoice: "B", id: "b1", date: "2026-11-30", reason: "closed down" },
    invoice("C"), { type: "invoice_tax_due", invoice: "C", id: "c1", date: "2026-11-30" },
    invoice("D", { currency: "USD", rate: "4.40", taxDue: undefined, lines: [{ net: "100.00" }] }), { type: "revaluation", date: "2026-11-30", rates: { USD: "4.50" } },
  ), Array.from({ length: 10 }, () => "written"));
  assert.equal(await balance("sales_tax_not_due"), undefined);

  // What was recorded and then taken back is done with, however often the file is applied.
  const [entry] = (await shop.entries({ limit: 200 })).entries.filter((e) => e.description === "November pay");
  const undone = { type: "reversal", entry: entry?.id, reason: "wrong month" };
  assert.deepEqual(await apply(pay, undone), ["same", "written"]);
  assert.deepEqual(await apply(pay, undone), ["same", "same"]);
  assert.deepEqual(await apply({ ...pay, date: "2026-11-29" }), ["refused conflict"]);
});
