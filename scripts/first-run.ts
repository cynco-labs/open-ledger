/**
 * Someone's first run, timed and checked. It opens the demo, then packs this
 * package, adds it to an empty app and follows the README from init to the
 * studio. It fails if a step breaks, a figure is wrong, or the app's own
 * script does not end by itself.
 *
 *   npm run first-run                                    the demo only
 *   TEST_DATABASE_URL=postgres://... npm run first-run   the whole way
 *
 * TEST_DATABASE_URL must be a throwaway database. Each run opens a new book in it.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const database = process.env["TEST_DATABASE_URL"];
const env = { ...process.env, ...(database ? { DATABASE_URL: database } : {}) };
// npm and npx are .cmd files on Windows, which only a shell can start.
const shell = process.platform === "win32";
const times: { step: string; seconds: number }[] = [];

async function step<T>(name: string, work: () => T | Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await work();
  times.push({ step: name, seconds: (performance.now() - start) / 1000 });
  return result;
}

/** Runs a command to its end and returns what it printed. */
function run(cwd: string, command: string, args: string[], timeout = 300_000): string {
  const { status, stdout, stderr, error } = spawnSync(command, args, { cwd, env, shell, encoding: "utf8", timeout });
  const late = error && "code" in error && error.code === "ETIMEDOUT";
  if (late) throw new Error(`\`${command} ${args.join(" ")}\` did not end by itself within ${timeout / 1000}s.\n${stdout}${stderr}`);
  if (error || status !== 0) throw new Error(`\`${command} ${args.join(" ")}\` failed.\n${stdout}${stderr}${error ? String(error) : ""}`);
  return stdout;
}

/** Starts a studio, reads one page as soon as it listens, and stops it. */
async function firstPage(cwd: string, command: string, args: string[], path: string): Promise<string> {
  // npx runs the studio as a process of its own, which outlives a signal sent
  // to npx alone on Linux. In a group of their own, both can be stopped at once.
  const child = spawn(command, [...args, "--port", "0"], { cwd, env, shell, detached: !shell });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let output = "";
      const fail = (why: string) => () => {
        clearTimeout(late);
        reject(new Error(`${why}\n${output}`));
      };
      const late = setTimeout(fail("The studio did not listen within 30s."), 30_000);
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        const found = /http:\/\/\S+/.exec(output);
        if (found) {
          clearTimeout(late);
          resolve(found[0]);
        }
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("error", fail(`${command} could not start.`));
      child.once("exit", fail("The studio stopped before it listened."));
    });
    const response = await fetch(url + path, { signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 200, `${url + path} answered ${response.status}.`);
    return await response.text();
  } finally {
    const { pid } = child;
    if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
      if (shell) child.kill();
      else process.kill(-pid, "SIGTERM");
    }
  }
}

/** README sections 1 to 3, in an empty app, from the package as npm would ship it. */
async function app(folder: string): Promise<void> {
  const book = `first-run-${Date.now()}`;
  mkdirSync(folder);
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "first-run", private: true, type: "module" }));

  await step("npm pack", () => run(repo, "npm", ["pack", "--pack-destination", folder]));
  const tarball = readdirSync(folder).find((name) => name.endsWith(".tgz"));
  assert.ok(tarball, "npm pack made no .tgz.");
  await step("npm install", () => run(folder, "npm", ["install", `./${tarball}`]));
  await step("cynco-ledger init", () => run(folder, "npx", ["--no", "cynco-ledger", "init"]));
  assert.ok(existsSync(join(folder, "ledger.js")), "init did not write ledger.js.");
  await step("cynco-ledger migrate", () => run(folder, "npx", ["--no", "cynco-ledger", "migrate"]));

  // The README's own examples, with the same order recorded twice.
  writeFileSync(
    join(folder, "first.js"),
    `import { fromMinorUnits } from "@cynco/ledger";
import { ledger } from "./ledger.js";

const book = await ledger.openBook({ id: process.argv[2], name: "Kedai Kopi", currency: "MYR" });
await book.record("order.paid", { id: "ord_1", date: "2026-12-23", total: "120.00", tax: "6.00" });
await book.record("order.paid", { id: "ord_1", date: "2026-12-23", total: "120.00", tax: "6.00" });
await book.record("fee.charged", { id: "ord_1", date: "2026-12-23", amount: fromMinorUnits(390, "MYR") });
await book.invoices.create({
  id: "INV-1",
  date: "2026-12-23",
  due: "2027-01-22",
  customer: { id: "cus_1", name: "Acme" },
  taxDue: "on_payment",
  lines: [{ net: "1000.00", tax: "80.00" }],
});
await book.invoices.pay("INV-1", { id: "tr_1", date: "2027-01-10", amount: "540.00" });

const invoice = await book.invoices.get("INV-1");
const { profit } = await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" });
console.log(JSON.stringify({ profit, outstanding: invoice?.outstanding, status: invoice?.status }));
`,
  );
  // A script that is done must end at once, not when the pool gives up its connections.
  const recorded = await step("first events and report", () => run(folder, "node", ["first.js", book], 5_000));
  // 114.00 of sales and 1,000.00 invoiced, less a 3.90 fee. The retried order counts once.
  assert.deepEqual(JSON.parse(recorded), { profit: "1110.10", outstanding: "540.00", status: "open" });

  const verified = await step("cynco-ledger verify", () => run(folder, "npx", ["--no", "cynco-ledger", "verify"]));
  assert.match(verified, /^✓/, verified);
  const page = await step("cynco-ledger studio", () => firstPage(folder, "npx", ["--no", "cynco-ledger", "studio"], `/${book}?period=2026-12`));
  assert.match(page, /<td>Profit<\/td><td class="n"><span>1,110\.10</, "The studio does not show the profit the report gave.");
}

const work = mkdtempSync(join(tmpdir(), "cynco-ledger-first-run-"));
try {
  const demo = await step("demo", () => firstPage(repo, process.execPath, ["src/cli.ts", "demo"], "/kedai-kopi"));
  assert.match(demo, /<td>Loss<\/td><td class="n"><span>\(1,036\.70\)/, "The demo does not show its December.");
  if (database) await app(join(work, "app"));
} catch (error) {
  process.stderr.write(`\nKept ${work} to look into.\n`);
  throw error;
}
rmSync(work, { recursive: true, force: true });

const total = times.reduce((sum, { seconds }) => sum + seconds, 0);
const rows = [...times, { step: "total", seconds: total }];
const width = Math.max(...rows.map(({ step }) => step.length));
process.stdout.write(`\nFirst run, in seconds\n\n${rows.map(({ step, seconds }) => `  ${step.padEnd(width)}  ${seconds.toFixed(1).padStart(5)}`).join("\n")}\n\n`);
process.stdout.write(database ? "✓ Every step worked and every figure matched.\n" : "✓ The demo works. Set TEST_DATABASE_URL to a throwaway database to go the whole way.\n");

const summary = process.env["GITHUB_STEP_SUMMARY"];
if (summary) {
  const table = rows.map(({ step, seconds }) => `| ${step} | ${seconds.toFixed(1)} |`).join("\n");
  appendFileSync(summary, `### First run\n\n| Step | Seconds |\n| --- | ---: |\n${table}\n`);
}
