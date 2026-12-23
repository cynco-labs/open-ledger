#!/usr/bin/env node
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { parseArgs } from "node:util";
import { sqlState, type Db } from "./db.ts";
import { openDemo } from "./demo.ts";
import { init } from "./init.ts";
import { migrationSql } from "./schema.ts";
import { startStudio } from "./studio/server.ts";
import { verify } from "./verify.ts";

const USAGE = `Usage: cynco-ledger <command>

  demo      Open sample books in the browser, with no database to set up
  init      Add the ledger to the app in this folder
  migrate   Create or update the ledger's tables
  studio    Open your books in the browser, read-only (--port 4680)
  verify    Check that every entry is intact and the protections are on
  sql       Print the tables' SQL, to run with your own migration tool

migrate, studio and verify use DATABASE_URL, from the environment, .env.local or .env.
`;

const say = (text: string): void => void process.stdout.write(`${text}\n`);

function databaseUrl(): string {
  // Whatever is set first wins: the environment, then .env.local, then .env.
  for (const file of [".env.local", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("Set DATABASE_URL to your Postgres address, in the environment or in .env.");
  return url;
}

async function connect() {
  const { default: pg } = await import("pg").catch(() => {
    throw new Error("Install the Postgres driver first: npm install pg");
  });
  const pool = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
  // A server that drops an idle connection must not stop the studio.
  pool.on("error", () => {});
  return pool;
}

type Pool = Awaited<ReturnType<typeof connect>>;

async function using<T>(work: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = await connect();
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/** One read-only transaction, so every figure on a page is from one moment. */
async function snapshot<T>(pool: Pool, work: (db: Db) => Promise<T>): Promise<T> {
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
}

async function runVerify(): Promise<void> {
  const { ok, entries, problems } = await using((pool) => snapshot(pool, verify));
  for (const { book, entryId, message } of problems) say(`✗ ${[book, entryId].filter(Boolean).join(" ")}${book ? ": " : ""}${message}`);
  say(ok ? `✓ ${entries} entries checked. Every one balances, and all protections are on.` : `\n${problems.length} problems in ${entries} entries.`);
  if (!ok) process.exitCode = 1;
}

async function runStudio(port: number): Promise<void> {
  const pool = await connect();
  // Fail here, in the terminal, rather than on the first page.
  await snapshot(pool, (db) => db.query("select 1 from cynco_ledger.documents limit 1")).catch(async (error: unknown) => {
    await pool.end();
    throw error;
  });
  const { url, server } = await startStudio((work) => snapshot(pool, work), port);
  say(`Your books are at ${url}\nRead-only, and only on this computer. Press Ctrl+C to stop.`);
  stopOnSignal(server, () => pool.end());
}

async function runDemo(port: number): Promise<void> {
  const { PGlite } = await import("@electric-sql/pglite").catch(() => {
    throw new Error("The demo runs on PGlite, a Postgres that lives in memory. Install it first: npm install --save-dev @electric-sql/pglite");
  });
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
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { port: { type: "string", default: "4680" }, help: { type: "boolean", short: "h" } },
  });
  const [command, ...extra] = positionals;
  if (values.help || command === undefined || command === "help") return say(USAGE);
  if (extra.length > 0) throw new Error(`"${command}" takes no further words.\n\n${USAGE}`);
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a number from 0 to 65535.");
  switch (command) {
    case "init":
      return init(process.cwd());
    case "sql":
      return void process.stdout.write(migrationSql());
    case "migrate":
      await using((pool) => pool.query(migrationSql()));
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
