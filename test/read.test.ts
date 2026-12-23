import assert from "node:assert/strict";
import { test } from "node:test";
import { linesFromCsv, readDate } from "../src/csv.ts";
import { readStatement } from "../src/read.ts";
import { amountsIn } from "../src/source.ts";

const RUNNING = `
 Statement date : 30/11/26                 PAGE 1
   ENTRY DATE       DESCRIPTION                       AMOUNT        BALANCE
                    BEGINNING BALANCE                                100.00
   01/11            PROFIT PAID                          .00+        100.00
   02/11            TRANSFER FROM A/C                1,000.00+     1,100.00
                      SITI BINTI ALI *
                      RENT NOV
   05/11            FUND TRANSFER TO                    50.10-     1,049.90
                    ENDING BALANCE :                               1,049.90
   LEDGER BALANCE NOTE 12/11 REF 12345 9.99
`;

test("reads a statement by its arithmetic, wrapped descriptions and all", () => {
  assert.deepEqual(readStatement(RUNNING), {
    proven: true, from: "2026-11-02", to: "2026-11-05", opening: "100.00", closing: "1049.90", unread: [],
    lines: [
      { date: "2026-11-02", description: "TRANSFER FROM A/C SITI BINTI ALI * RENT NOV", in: "1000.00", balance: "1100.00" },
      { date: "2026-11-05", description: "FUND TRANSFER TO", out: "50.10", balance: "1049.90" },
    ],
  });
});

const row = (date: string, words: string, ...amounts: string[]) => `${date}  ${words}   ${amounts.join("      ")}`;
const statement = (...rows: string[]) => readStatement(["Opening balance 1 Nov 2026    500.00", ...rows].join("\n"));

test("works out which way the money went when a balance covers several rows", () => {
  const read = statement(row("03 Nov 2026", "CHEQUE", "120.00"), row("03 Nov 2026", "GIRO", "75.50"), row("03 Nov 2026", "FEE", "5.00", "450.50"), "Closing balance 450.50");
  assert.equal(read.proven, true);
  assert.deepEqual(read.lines.map((l) => [l.in, l.out]), [[undefined, "120.00"], ["75.50", undefined], [undefined, "5.00"]]);
});

test("never guesses: what is not proven is handed back", () => {
  // Either row could be the one that came in.
  const either = statement(row("03 Nov 2026", "A", "10.00"), row("03 Nov 2026", "B", "10.00", "500.00"), "Closing balance 500.00");
  assert.deepEqual([either.proven, either.lines.length, either.unread.length], [false, 0, 2]);
  const missing = statement(row("03 Nov 2026", "A", "10.00", "490.00"), row("04 Nov 2026", "C", "5.00", "480.00"), "Closing balance 480.00");
  assert.deepEqual([missing.proven, missing.lines.length, missing.unread], [false, 1, ["04 Nov 2026 C 5.00 480.00"]]);
  const cut = statement(row("03 Nov 2026", "A", "10.00", "490.00"), "Closing balance 470.00");
  assert.equal(cut.proven, false);
  assert.equal(statement(row("03 Nov 2026", "A", "10.00", "490.00")).proven, false, "no closing balance to check against");
});

test("never leaves a row out of what it calls proven", () => {
  const refuses = (text: string) => {
    const { proven, unread } = readStatement(text);
    assert.equal(proven, false);
    assert.ok(unread.length > 0);
  };
  const open = "Opening balance 1 Nov 2026    500.00\n";
  // Undated rows that cancel each other out.
  refuses(`${open}${row("03 Nov 2026", "RENT", "100.00")}\n             CARD PAYMENT TESCO   20.00\n             REFUND SHOPEE   20.00   400.00\n${row("04 Nov 2026", "FEE", "10.00", "390.00")}\nClosing balance 390.00`);
  // Rows before the first balance it knows.
  refuses(`Start balance 1 Nov 2026    500.00\n${row("02 Nov 2026", "RENT", "100.00")}\nBalance carried forward  400.00\nBalance brought forward  400.00\n${row("03 Nov 2026", "FEE", "10.00")}\nBalance carried forward  390.00`);
  // Rows without cents that cancel each other out.
  refuses(`${open}${row("02 Nov 2026", "RENT", "100", "400")}\n${row("02 Nov 2026", "REFUND", "100", "500")}\n${row("03 Nov 2026", "FEE", "10.00", "490.00")}\nClosing balance 490.00`);
  // Two accounts, one after the other.
  refuses(`Opening balance 0.00\n${row("02 Nov 2026", "IN", "100.00", "100.00")}\n${row("03 Nov 2026", "OUT", "100.00", "0.00")}\nClosing balance 0.00\nOpening balance 0.00\n${row("05 Nov 2026", "SAVINGS", "70.00", "70.00")}\nClosing balance 70.00`);
});

test("reads a card's statement, dates written either way, and pages that repeat the balance", () => {
  const card = readStatement(`Previous balance 200.00\n${row("05 Nov 2026", "FUEL", "50.00", "250.00")}\n${row("06 Nov 2026", "PAYMENT RECEIVED", "100.00CR", "150.00")}\nNew balance 150.00`, { owed: true });
  assert.deepEqual([card.proven, card.lines.map((l) => [l.in, l.out])], [true, [[undefined, "50.00"], ["100.00", undefined]]]);

  const american = readStatement(`Opening balance 500.00\n${row("01/02/2026", "RENT", "100.00", "400.00")}\n${row("02/03/2026", "FEE", "10.00", "390.00")}\n${row("03/21/2026", "SALE", "60.00", "450.00")}\nClosing balance 450.00`);
  assert.deepEqual([american.proven, american.lines.map((l) => l.date)], [true, ["2026-01-02", "2026-02-03", "2026-03-21"]]);

  const pages = readStatement(`Opening balance 500.00\n${row("30DEC26", "7 ELEVEN KLCC", "10.00DR", "490.00")}\nClosing balance 490.00\nOpening balance 490.00\n${row("02JAN27", "24 HOUR FITNESS", "90.00DR", "400.00")}\nEnding balance 400.00`);
  assert.deepEqual([pages.proven, pages.lines.map((l) => `${l.date} ${l.description}`)], [true, ["2026-12-30 7 ELEVEN KLCC", "2027-01-02 24 HOUR FITNESS"]]);
});

test("reads a bank's CSV by its headings", () => {
  const csv = 'My Bank,,,\r\nDate,Details,Money out,Money in,Balance\r\n01/11/2026,BALANCE B/F,,,"1,000.00"\r\n02/11/2026,"Rent, November","1,250.50",,-250.50\r\n03/11/2026,Sale,,300.00,49.50\r\n';
  const columns = { date: "Date", description: "Details", in: "Money in", out: "Money out", balance: "Balance", dates: "DD/MM/YYYY" };
  assert.deepEqual(linesFromCsv(csv, columns), [
    { date: "2026-11-02", description: "Rent, November", out: "1250.50", balance: "-250.50" },
    { date: "2026-11-03", description: "Sale", in: "300.00", balance: "49.50" },
  ]);
  assert.deepEqual(linesFromCsv("Day;What;Sum\n2026-11-02;A;-5.00\n2026-11-03;B;6.00", { date: "Day", description: "What", amount: "Sum" }).map((l) => l.out ?? l.in), ["5.00", "6.00"]);
  // The latest first, a stray quote, and every way to write money out.
  const latest = linesFromCsv('Day,What,Sum\n2026-11-04,27" MONITOR,(20.00)\n2026-11-03,B,5.00 DR\n2026-11-02,A,\u22121.00', { date: "Day", description: "What", amount: "Sum" });
  assert.deepEqual(latest.map((l) => [l.description, l.out]), [["A", "1.00"], ["B", "5.00"], ['27" MONITOR', "20.00"]]);
  assert.throws(() => linesFromCsv("Day;What;Sum\n2026-11-02;A;12,50", { date: "Day", description: "What", amount: "Sum" }), /"12,50" under "Sum" is not an amount/);
  assert.throws(() => linesFromCsv(csv, { ...columns, in: "Money im" }), /no column "Money im".*Did you mean "Money in"/);
  assert.throws(() => linesFromCsv(csv, { ...columns, dates: "YYYY-MM-DD" }), /not a date written YYYY-MM-DD/);
});

test("reads dates only as they are said to be written", () => {
  assert.equal(readDate("05/11/2026", "DD/MM/YYYY"), "2026-11-05");
  assert.equal(readDate("5 Nov 26", "DD MMM YY"), "2026-11-05");
  assert.equal(readDate("31/02/2026", "DD/MM/YYYY"), null);
  assert.equal(readDate("November", "DD/MM/YYYY"), null);
});

test("finds amounts however a document writes them", () => {
  const found = amountsIn("RM1,360.00 and 1360 less 45.5, ref 2026-11-05, 0.123, fee .80", 2);
  assert.deepEqual([136000n, 4550n, 80n, 12n, 36000n].map((a) => found.has(a)), [true, true, true, false, false]);
});
