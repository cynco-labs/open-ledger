#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyBatch } from "./batch.ts";
import { business } from "./business.ts";
import { sqlState, type Db } from "./db.ts";
import { openDemo } from "./demo.ts";
import type { Finding } from "./evidence.ts";
import { visitFolder } from "./folder.ts";
import { init } from "./init.ts";
import { createLedger, type Book } from "./ledger.ts";
import { readStatement } from "./read.ts";
import type { ReportLine } from "./reports.ts";
import type { Events } from "./recipe.ts";
import { migrationSql } from "./schema.ts";
import { readFileText } from "./source.ts";
import { parsePeriod } from "./studio/period.ts";
import { startStudio, type Snapshot } from "./studio/server.ts";
import { verify } from "./verify.ts";

const USAGE = `Usage: cynco-ledger <command>

  demo      Open sample books in the browser, with no database to set up
  init      Add the ledger to the app in this folder
  migrate   Create or update the ledger's tables
  studio    Open your books in the browser, read-only (--port 4680)
  verify    Check that every entry is intact and the protections are on
  sql       Print the tables' SQL, to run with your own migration tool

For books kept from statements and documents:

  read <file>        Print a statement or document as the ledger reads it
  apply <file.json>  Write a file of statements, documents and entries
  check              Say what does not agree with them, and what needs a person
  report <month>     Profit and loss, and balance sheet, of 2026-11 or 2026
  approve <id>       Record a person's word on an entry or evidence
                     (--by "name" --note "why" --remember "WORDS")
                     Several ids at once are approved alike. --leave-out says
                     a document does not belong in these books
  forget <id>        Ask again about entries like an approved one
  remove <id>        Take back a statement or document nothing cites
  close <date>       Close the books through a date, once check is clean

  --book <id>        Which book, when there is more than one
  --through <date>   check: how far. The default is everything
  --json             check, apply, read, report: print JSON

Your books are in DATABASE_URL, from the environment, .env.local or .env. That
is a Postgres address, or file:books to keep them in a folder called books. Without
one, they are in the folder books.
`;

const TAKES_A_WORD = new Set(["read", "apply", "report", "approve", "forget", "remove", "close"]);

const say = (text: string): void => void process.stdout.write(`${text}\n`);

/** Books to work on: a Postgres server, or a folder that holds one. */
interface Store {
  /** One read-only view, so every figure on a page is from one moment. */
  snapshot: Snapshot;
  db: Db;
  end(): Promise<void>;
}

function databaseUrl(fallback?: string): string {
  // Whatever is set first wins: the environment, then .env.local, then .env.
  for (const file of [".env.local", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
  const url = process.env["DATABASE_URL"] || fallback;
  if (!url) throw new Error("Set DATABASE_URL to your Postgres address, in the environment or in .env.");
  return url;
}

const pglite = () =>
  import("@electric-sql/pglite").catch(() => {
    throw new Error("This runs on PGlite, a Postgres that needs no server. Install it first: npm install --save-dev @electric-sql/pglite");
  });

async function connect(fallback?: string, create = false): Promise<Store> {
  const url = databaseUrl(fallback);
  if (url.startsWith("file:")) {
    const path = resolve(url.slice("file:".length));
    if (!create && !existsSync(path)) throw new Error("There are no books here yet. Write some with: cynco-ledger apply <file.json>");
    const { visit, end } = visitFolder(path);
    // One process at a time has the folder, so whatever is read is from one moment.
    return { end, snapshot: visit, db: { query: (sql, values) => visit((db) => db.query(sql, values)) } };
  }
  const { default: pg } = await import("pg").catch(() => {
    throw new Error("Install the Postgres driver first: npm install pg");
  });
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  // A server that drops an idle connection must not stop the studio.
  pool.on("error", () => {});
  const snapshot: Snapshot = async (work) => {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("begin isolation level repeatable read read only");
      return await work(client);
    } finally {
      await client.query("rollback").catch((error: unknown) => {
        broken = error instanceof Error ? error : new Error(String(error));
      });
      client.release(broken);
    }
  };
  return { db: pool, end: () => pool.end(), snapshot };
}

async function using<T>(work: (store: Store) => Promise<T>, fallback?: string, create = false): Promise<T> {
  const store = await connect(fallback, create);
  try {
    return await work(store);
  } finally {
    await store.end();
  }
}

/** Works on one book kept from evidence: the one named, or the only one. */
async function withBook<T>(id: string | undefined, work: (book: Book<Events>) => Promise<T>): Promise<T> {
  return using(async ({ db }) => {
    const ledger = createLedger({ db, pack: business });
    if (id !== undefined) return work(ledger.book(id));
    const { books } = await ledger.books({ limit: 20 });
    const [only] = books;
    if (!only) throw new Error("There are no books here yet. Write some with: cynco-ledger apply <file.json>");
    if (books.length > 1) throw new Error(`Say which book with --book: ${books.map((b) => b.id).join(", ")}.`);
    return work(ledger.book(only.id));
  }, BOOKS);
}

const BOOKS = "file:books";
/** For commands that serve an app's books too: the folder, when there is one. */
const HERE = existsSync("books") ? BOOKS : undefined;
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function list(title: string, findings: readonly Finding[]): void {
  if (findings.length === 0) return;
  say(`\n${title}\n`);
  // The same advice for many is given once.
  for (const fix of new Set(findings.map((f) => f.fix))) {
    for (const { message, evidence, entry } of findings.filter((f) => f.fix === fix)) say(`  ${(evidence ?? entry?.slice(0, SHORT) ?? "").padEnd(SHORT)}  ${message}`);
    say(`  → ${fix}\n`);
  }
}

/** Enough of an entry's id to name it on the command line. */
const SHORT = 8;

/** Entries by the start of their id, evidence by the whole of it. */
const idOf = async (book: Book<Events>, id: string): Promise<{ entry: string } | { evidence: string }> =>
  /^[0-9a-f-]{8,36}$/i.test(id) && (await book.evidence.get(id)) === null ? { entry: id } : { evidence: id };

async function runApply(file: string, json: boolean, id: string | undefined): Promise<void> {
  const path = resolve(file);
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  let named = new Set<string>();
  const outcomes = await using(async ({ db }) => {
    const ledger = createLedger({ db, pack: business });
    await ledger.migrate();
    const about: unknown = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "book") : undefined;
    const field = (name: string): string => {
      const value: unknown = typeof about === "object" && about !== null ? Reflect.get(about, name) : undefined;
      if (typeof value !== "string") throw new Error(`The file must say whose books these are: "book": { "id": "acme", "name": "Acme Sdn Bhd", "currency": "MYR" }. It has no ${name}.`);
      return value;
    };
    const book = about === undefined && id !== undefined ? ledger.book(id) : await ledger.openBook({ id: field("id"), name: field("name"), currency: field("currency"), evidence: "required" });
    // Files are named from where the JSON is.
    process.chdir(dirname(path));
    named = filesNamed(parsed);
    return applyBatch(book, parsed);
  }, BOOKS, true);
  const refused = outcomes.filter((o) => o.result === "refused");
  if (refused.length > 0) process.exitCode = 1;
  if (json) return say(JSON.stringify(outcomes, null, 1));
  for (const { at, what, problems } of refused) say(`✗ ${what} (${at})\n${problems.map((p) => `    ${p.path}: ${p.message}`).join("\n")}`);
  for (const { what, attention } of outcomes) for (const { message } of attention.filter((f) => f.code === "copy")) say(`! ${what}: ${message}`);
  const unnamed = filesBeside(path).filter((file) => !named.has(file));
  if (unnamed.length > 0) say(`Files here that ${relative(process.cwd(), path)} does not name, so the ledger has not seen them:\n${unnamed.slice(0, 30).map((file) => `    ${file}`).join("\n")}${unnamed.length > 30 ? `\n    and ${unnamed.length - 30} more` : ""}`);
  const n = (result: string) => outcomes.filter((o) => o.result === result).length;
  say(`${refused.length > 0 ? "\n" : ""}${n("written")} written, ${n("same")} already there, ${n("refused")} refused.${refused.length > 0 ? " Correct those in the file and apply it again." : " Now run: cynco-ledger check"}`);
}

/** Statements and documents in the folder of a file, and the folders in it. */
function filesBeside(path: string): string[] {
  const top = dirname(path);
  const look = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((item) => {
      if (item.name.startsWith(".") || ["node_modules", "books", "vendor"].includes(item.name)) return [];
      const at = join(folder, item.name);
      if (item.isDirectory()) return look(at);
      return item.isFile() && /\.(pdf|csv|tsv|txt|jpe?g|png|heic|webp|tiff?|xlsx?|docx?|eml|html?)$/i.test(item.name) ? [relative(top, at)] : [];
    });
  return look(top).sort();
}

/** The files a batch names, however it writes their paths. */
function filesNamed(value: unknown): Set<string> {
  const found = new Set<string>();
  const look = (item: unknown): void => {
    if (typeof item !== "object" || item === null) return;
    for (const [key, inner] of Object.entries(item)) {
      if (key === "file" && typeof inner === "string") found.add(relative(".", resolve(inner)));
      else look(inner);
    }
  };
  look(value);
  return found;
}

async function runCheck(book: string | undefined, through: string | undefined, json: boolean): Promise<void> {
  const { report, unsaid } = await withBook(book, async (b) => {
    const report = await b.check(through === undefined ? {} : { through });
    const { rows } = await b.trialBalance({ asOf: report.through });
    const suspense = rows.find((row) => row.account === "suspense");
    return { report, unsaid: suspense?.debit ?? suspense?.credit ?? null };
  });
  if (!report.ready) process.exitCode = 1;
  if (json) return say(JSON.stringify(report, null, 1));
  const { problems, attention, counts, ready } = report;
  say(`Through ${report.through}: ${counts.linesExplained} of ${count(counts.lines, "statement line")} and ${counts.documentsExplained} of ${count(counts.documents, "document")} are in the books, in ${count(counts.entries, "entry", "entries")}.`);
  list("To fix: the books and the evidence disagree", problems);
  list("For a person: the ledger cannot decide these", attention);
  if (unsaid !== null) say(`Still in suspense, waiting for an explanation: ${unsaid}.`);
  say(ready ? "\n✓ Every amount seen is in the books, and every amount booked was seen. Ready to close." : `✗ ${count(problems.length, "thing")} to fix and ${attention.length} for a person.`);
}

async function runReport(book: string | undefined, month: string, json: boolean): Promise<void> {
  const period = parsePeriod(month);
  if (!period) throw new Error(`"${month}" is not a month such as 2026-11, or a year such as 2026.`);
  const { pnl, sheet } = await withBook(book, async (b) => ({ pnl: await b.profitAndLoss(period), sheet: await b.balanceSheet({ asOf: period.to }) }));
  if (json) return say(JSON.stringify({ profitAndLoss: pnl, balanceSheet: sheet }, null, 1));
  const row = (name: string, amount: string): void => say(`  ${name.padEnd(44)}${amount.padStart(16)}`);
  const part = (title: string, lines: readonly Pick<ReportLine, "name" | "amount">[], total: string): void => {
    say(`\n${title}`);
    for (const { name, amount } of lines) row(name, amount);
    row(`Total ${title.toLowerCase()}`, total);
  };
  say(`${period.label}, in ${pnl.currency}`);
  part("Income", pnl.income, pnl.totalIncome);
  part("Expenses", pnl.expenses, pnl.totalExpenses);
  say("");
  row("Profit", pnl.profit);
  say(`\nAt ${period.to}`);
  part("Assets", sheet.assets, sheet.totalAssets);
  part("Liabilities", sheet.liabilities, sheet.totalLiabilities);
  part("Equity", [...sheet.equity, { name: "Profit to date", amount: sheet.retainedEarnings }], sheet.totalEquity);
}

async function runRead(file: string, json: boolean): Promise<void> {
  const read = await readFileText(resolve(file));
  if (!read) throw new Error(`There is no file "${file}" here.`);
  if (read.text === null) throw new Error(`"${file}" has no text the ledger can read: it is a picture, or pdftotext is not installed. Look at it yourself, and add it all the same: a person then confirms its amounts.`);
  if (!json) return say(read.text);
  say(JSON.stringify(readStatement(read.text), null, 1));
}

async function runVerify(): Promise<void> {
  const { ok, entries, problems } = await using(({ snapshot }) => snapshot(verify), HERE);
  for (const { book, entryId, message } of problems) say(`✗ ${[book, entryId].filter(Boolean).join(" ")}${book ? ": " : ""}${message}`);
  say(ok ? `✓ ${entries} entries checked. Every one balances, and all protections are on.` : `\n${problems.length} problems in ${entries} entries.`);
  if (!ok) process.exitCode = 1;
}

async function runStudio(port: number): Promise<void> {
  const { snapshot, end } = await connect(HERE);
  // Fail here, in the terminal, rather than on the first page.
  await snapshot((db) => db.query("select 1 from cynco_ledger.evidence limit 1")).catch(async (error: unknown) => {
    await end();
    throw error;
  });
  const { url, server } = await startStudio(snapshot, port);
  say(`Your books are at ${url}\nRead-only, and only on this computer. Press Ctrl+C to stop.`);
  stopOnSignal(server, end);
}

async function runDemo(port: number): Promise<void> {
  const { PGlite } = await pglite();
  const db = new PGlite();
  await openDemo(db);
  // Nothing writes to the demo, so every page already reads one moment.
  const { url, server } = await startStudio((work) => work(db), port);
  say(`A coffee shop's December is at ${url}\nIn memory, so nothing is saved. Press Ctrl+C to stop.`);
  stopOnSignal(server, () => db.close());
}

function stopOnSignal(server: Server, release: () => Promise<unknown>): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.closeAllConnections();
      server.close(() => void release());
    });
  }
}

/** The part of an error a person can act on. */
function explain(error: unknown): string {
  const state = sqlState(error);
  if (state === "42P01" || state === "3F000" || state === "42703") return "The ledger's tables are missing or out of date in this database. Run: cynco-ledger migrate";
  if (state === "EADDRINUSE") return "That port is in use. Choose another with --port.";
  if (error instanceof AggregateError) return error.errors.map(explain).join("\n");
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  // The command comes first, so a rule that allows or refuses one by how its line starts holds.
  const [first = ""] = process.argv.slice(2);
  if (first.startsWith("-") && !["-h", "--help"].includes(first)) throw new Error(`Say the command first, then ${first}.\n\n${USAGE}`);
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: "4680" }, help: { type: "boolean", short: "h" }, json: { type: "boolean", default: false },
      book: { type: "string" }, through: { type: "string" }, by: { type: "string" }, note: { type: "string" }, remember: { type: "string" }, "leave-out": { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  const takesWord = command !== undefined && TAKES_A_WORD.has(command);
  const [word, extra] = takesWord ? [rest[0], rest.slice(1)] : [undefined, rest];
  if (values.help || command === undefined || command === "help") return say(USAGE);
  if (extra.length > 0 && command !== "approve") throw new Error(`"${command}" takes no further words.\n\n${USAGE}`);
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a number from 0 to 65535.");
  const named = (what: string): string => {
    if (word === undefined) throw new Error(`Say ${what}: cynco-ledger ${command} <${what.split(" ").at(-1)}>`);
    return word;
  };
  const { json, book } = values;
  switch (command) {
    case "read":
      return runRead(named("which file"), json);
    case "apply":
      return runApply(named("which file"), json, book);
    case "check":
      return runCheck(book, values.through, json);
    case "report":
      return runReport(book, named("which month"), json);
    case "approve": {
      const ids = [named("which id"), ...extra];
      const said = { by: values.by ?? "", note: values.note ?? "", ...(values.remember === undefined ? {} : { remember: values.remember }), ...(values["leave-out"] ? { leaveOut: true } : {}) };
      await withBook(book, async (b) => {
        for (const id of ids) await b.approve({ ...(await idOf(b, id)), ...said });
      });
      return say(`Approved ${ids.join(", ")}.`);
    }
    case "forget":
      await withBook(book, (b) => b.forget(named("which id")));
      return say(`Entries like ${word} will be asked about again.`);
    case "remove":
      await withBook(book, (b) => b.evidence.remove(named("which id")));
      return say(`Removed ${word}.`);
    case "close":
      await withBook(book, (b) => b.close(named("which date")));
      return say(`The books are closed through ${word}.`);
    case "init":
      return init(process.cwd());
    case "sql":
      return void process.stdout.write(migrationSql());
    case "migrate":
      await using(({ db }) => createLedger({ db, pack: business }).migrate(), undefined, true);
      return say("The ledger's tables are up to date.");
    case "verify":
      return runVerify();
    case "studio":
      return runStudio(port);
    case "demo":
      return runDemo(port);
    default:
      throw new Error(`There is no command "${command}".\n\n${USAGE}`);
  }
}

await main().catch((error: unknown) => {
  process.stderr.write(`${explain(error)}\n`);
  process.exitCode = 1;
});
