import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDemo } from "../src/demo.ts";
import { respond } from "../src/studio/pages.ts";

test("the demo's books add up, and every page of the studio has something on it", async () => {
  const db = new PGlite();
  const { ledger, book } = await openDemo(db);

  const pnl = await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual([pnl.totalIncome, pnl.totalExpenses, pnl.profit], ["1175.00", "2211.70", "-1036.70"]);
  const sheet = await book.balanceSheet({ asOf: "2026-12-31" });
  assert.deepEqual([sheet.totalAssets, sheet.totalLiabilities, sheet.totalEquity], ["11212.30", "2249.00", "8963.30"]);
  assert.equal((await ledger.verify()).ok, true);

  const open = async (path: string) => {
    const page = await respond(db, new URL(path, "http://localhost"));
    assert.equal(page.status, 200, path);
    return page.status === 200 ? page.body : "";
  };
  assert.deepEqual(await respond(db, new URL("/", "http://localhost")), { status: 302, location: "/kedai-kopi" });
  assert.match(await open("/kedai-kopi"), /December 2026.*<td>Loss<\/td><td class="n"><span>\(1,036\.70\)/s);
  assert.match(await open("/kedai-kopi/owed"), /Acme.*540\.00.*Landlord.*2,160\.00/s);
  assert.match(await open("/kedai-kopi/evidence"), /Not ready to close.*1 to fix.*DUITNOW TO H LIM, out 200\.00.*4 of 5.*B-77/s);
  assert.match(await open("/kedai-kopi/statement/bank-2026-12"), /POS SUBSCRIPTION.*Point-of-sale subscription.*DUITNOW TO H LIM.*Nothing yet/s);
  assert.match(await open("/kedai-kopi/seen/B-77"), /Landlord.*2,160\.00.*Not in the books.*0\.00/s);
  for (const path of ["seen/bank-2026-12%235", "journal", "trial-balance", "account/clearing", "invoice/INV-1", "bill/B-77", "customer/acme", "supplier/landlord"]) {
    await open(`/kedai-kopi/${path}`);
  }
  await db.close();
});
