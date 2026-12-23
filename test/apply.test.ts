/** The command line, as a person or an agent uses it on a client's folder. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { visitFolder } from "../src/folder.ts";

const cli = join(import.meta.dirname, "../src/cli.ts");
const folder = mkdtempSync(join(tmpdir(), "books-"));
cpSync(join(import.meta.dirname, "fixtures/lumen-kopi"), folder, { recursive: true });
after(() => rmSync(folder, { recursive: true }));

const env = { ...process.env };
delete env["DATABASE_URL"];
const run = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((done) => {
    const child = execFile(process.execPath, [cli, ...args], { cwd: folder, env }, (error, stdout, stderr) => done({ code: typeof error?.code === "number" ? error.code : 0, out: stdout + stderr }));
    child.stdin?.end();
  });

test("a folder becomes books, and the books wait for a person", async () => {
  assert.match((await run("check")).out, /apply/, "says how to start");

  const first = await run("apply", "books.json");
  assert.deepEqual([first.code, /55 written, 0 already there, 0 refused/.test(first.out)], [0, true], first.out);
  assert.match((await run("apply", "books.json")).out, /0 written, 55 already there/);

  const check = await run("check");
  assert.equal(check.code, 1);
  assert.match(check.out, /36 of 36 statement lines.*For a person.*KADPAY SALES.*0 things to fix and 19 for a person/s);
  assert.doesNotMatch(check.out, /To fix:/);
  assert.match((await run("close", "2026-11-30")).out, /AMIRUL HAKIM/);

  const report = await run("report", "2026-11");
  assert.match(report.out, /Profit +21232\.88.*Bank +38416\.88/s);
  assert.match((await run("report", "Nov")).out, /not a month such as/);

  assert.match(first.out, /does not name.*notes-from-client\.txt/s);
  await run("approve", "KB-2231", "kadpay-2026-11", "--by", "Farah", "--note", "Compared");
  const open: unknown = JSON.parse((await run("check", "--json")).out);
  assert.ok(typeof open === "object" && open !== null && "attention" in open && Array.isArray(open.attention));
  // As `check` prints them.
  const waiting: { entry: string; message: string }[] = open.attention;
  const ids = (about: (message: string) => boolean): string[] => waiting.filter((f) => about(f.message)).map((f) => f.entry.slice(0, 8));
  const approve = async (...args: string[]) => {
    const { code, out } = await run("approve", ...args, "--by", "Farah", "--note", "Seen");
    assert.equal(code, 0, out);
  };
  for (const words of ["KADPAY SALES", "KADPAY FEES"]) await approve(...ids((m) => m.includes(words)), "--remember", words);
  await approve(...ids((m) => !/KADPAY (SALES|FEES)/.test(m)));
  assert.match((await run("check")).out, /Ready to close/);
  assert.equal((await run("close", "2026-11-30")).code, 0);
});

test("someone can look at the books while they are being written", async () => {
  const { visit, end } = visitFolder(join(folder, "books"));
  const entries = () => visit((db) => db.query("select 1 from cynco_ledger.entries")).then((r) => r.rows.length);
  assert.equal(await entries(), 40);
  // It waits for the folder to be let go, then writes.
  const applied = run("apply", "books.json");
  const seen = await Promise.all(Array.from({ length: 5 }, entries));
  assert.deepEqual(seen, [40, 40, 40, 40, 40]);
  assert.match((await applied).out, /55 already there/);
  assert.equal(await entries(), 40);
  await end();
  // What a killed program leaves behind does not lock the books for ever.
  writeFileSync(join(folder, "books.lock"), "999999999");
  assert.match((await run("verify")).out, /40 entries checked/);
  assert.equal((await run("check")).code, 0);
});

test("a wrong file says what is wrong with it, and writes the rest", async () => {
  const wrong: unknown = JSON.parse(readFileSync(join(folder, "books.json"), "utf8"));
  assert.ok(typeof wrong === "object" && wrong !== null);
  writeFileSync(join(folder, "wrong.json"), JSON.stringify({ ...wrong, entries: [{ type: "entrie", id: "x" }] }));
  const { code, out } = await run("apply", "wrong.json");
  assert.equal(code, 1);
  assert.match(out, /1 refused/);
  assert.match(out, /entries\[0\]/);
});
