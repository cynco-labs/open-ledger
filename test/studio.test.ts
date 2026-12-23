import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { figure, respond } from "../src/studio/pages.ts";
import { parsePeriod } from "../src/studio/period.ts";
import { startStudio } from "../src/studio/server.ts";
import { openShop } from "./support.ts";

test("a reader can go from profit to the account to the order behind it", async () => {
  const { db, book } = await openShop();
  await book.record("order.paid", { id: "ord_1", date: "2026-12-03", total: "1234.50" });
  const base = `/${encodeURIComponent(book.id)}`;
  const open = async (path: string) => {
    const page = await respond(db, new URL(path, "http://localhost"));
    assert.equal(page.status, 200, path);
    return page.status === 200 ? page.body : "";
  };
  const follow = (body: string, part: string) => {
    const href = [...body.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? "").find((h) => h.includes(part));
    assert.ok(href, `no link to ${part}`);
    return href.replaceAll("&amp;", "&");
  };
  const reports = await open(base);
  assert.match(reports, /December 2026/);
  assert.match(reports, /<td>Profit<\/td><td class="n"><span>1,234\.50/);
  const account = await open(follow(reports, "/account/sales"));
  assert.match(account, /Closing balance.*1,234\.50/s);
  const entry = await open(follow(account, "/entry/"));
  assert.match(entry, /order\.paid<\/code> with your id <code>ord_1/);
  for (const path of ["/journal", "/trial-balance", "?period=2026", "?period=2026-11"]) await open(base + path);
});

test("a reader can go from who owes what to the invoice and its payments", async () => {
  const { db, book } = await openShop();
  const customer = { id: "a/b & c", name: "<b>Acme</b>" };
  await book.invoices.create({ id: "INV/1", date: "2026-11-01", due: "2026-11-30", customer, taxDue: "on_payment", lines: [{ net: "1000.00", tax: "80.00" }] });
  await book.invoices.pay("INV/1", { id: "p", date: "2026-12-01", amount: "270.00" });
  await book.bills.create({ id: "B1", date: "2026-12-01", due: "2027-01-31", supplier: { id: "s", name: "Landlord" }, lines: [{ net: "500.00", account: "rent" }] });
  let path = "/shop/owed?period=2026-12";
  for (const [expected, next] of [
    [/810\.00.*Landlord.*500\.00/s, "/customer/"],
    [/INV\/1.*Open.*1,080\.00.*810\.00/s, "/invoice/"],
    [/\(270\.00\).*810\.00.*60\.00 of its tax is not due.*Payment p for invoice/s, "/entry/"],
    [/Part of/, "/invoice/"],
  ] as const) {
    const page = await respond(db, new URL(path, "http://localhost"));
    assert.ok(page.status === 200, path);
    assert.match(page.body, expected);
    assert.doesNotMatch(page.body, /<b>/);
    path = [...page.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? "").find((h) => h.includes(next)) ?? "";
  }
  for (const [missing, status] of [["/shop/invoice/none", 404], ["/shop/customer/none", 404], ["/shop/supplier/s", 200], ["/shop/bill/B1", 200]] as const) {
    assert.equal((await respond(db, new URL(missing, "http://localhost"))).status, status, missing);
  }
});

test("dollars show as dollars, beside what the books carry them at", async () => {
  const { db, book } = await openShop();
  await book.addAccount({ id: "bank_usd", code: "1010", name: "US dollars", type: "asset", currency: "USD" });
  await book.invoices.create({ id: "1", date: "2026-12-01", due: "2026-12-31", customer: { id: "c", name: "Acme" }, currency: "USD", rate: "4.40", lines: [{ net: "1000.00" }] });
  const { entryId } = await book.invoices.pay("1", { id: "p", date: "2026-12-05", amount: "250.00", rate: "4.50", account: "bank_usd" });
  for (const [path, expected] of [
    ["/shop/invoice/1", /USD 1,000\.00.*USD 750\.00.*carry it at MYR 3,300\.00/s],
    ["/shop/customer/c", /USD 1,000\.00.*USD 750\.00/s],
    ["/shop/account/bank_usd?period=2026-12", /USD balance.*250\.00.*1,125\.00/s],
    ["/shop/owed?period=2026-12", /In MYR.*3,300\.00/s],
    [`/shop/entry/${entryId}`, /USD 250\.00/],
  ] as const) {
    const page = await respond(db, new URL(path, "http://localhost"));
    assert.ok(page.status === 200, path);
    assert.match(page.body, expected, path);
  }
});

test("every link on the evidence page leads somewhere", async () => {
  const { db, book } = await openShop();
  await book.evidence.addStatement({ id: "dec", account: "bank", source: "typed.txt", text: "1 to 31 December 2026, closing 7.00", from: "2026-12-01", to: "2026-12-31", opening: "0.00", closing: "5.00", lines: [{ date: "2026-12-03", description: "X", in: "5.00" }] });
  await book.evidence.addDocument({ id: "R-1", kind: "receipt", source: "r.txt", text: "5.00", date: "2026-12-03", total: "5.00" });
  const at = (path: string) => respond(db, new URL(path, "http://localhost"));
  const page = await at(`/${encodeURIComponent(book.id)}/evidence?period=2026-12`);
  assert.ok(page.status === 200);
  const { body } = page;
  assert.match(body, />Statement<\/a>/);
  for (const [, path = ""] of body.matchAll(/href="(\/[^"]*)"/g)) assert.equal((await at(path.replaceAll("&amp;", "&"))).status, 200, path);
});

test("names and searches cannot inject markup", async () => {
  const { db, ledger } = await openShop();
  const evil = `<script>alert("1")</script>`;
  await ledger.openBook({ id: "evil", name: evil, currency: "MYR" });
  for (const path of ["/", "/evil", `/?q=${encodeURIComponent(evil)}`, `/${encodeURIComponent(evil)}`]) {
    const page = await respond(db, new URL(path, "http://localhost"));
    assert.ok(page.status !== 302);
    assert.doesNotMatch(page.body, /<script/i, path);
  }
});

test("bad addresses get a plain answer, not a crash", async () => {
  const { db, book } = await openShop();
  await book.record("order.paid", { id: "1", date: "2026-12-03", total: "1.00" });
  const base = `/${encodeURIComponent(book.id)}`;
  const expected = { "/none": 404, [`${base}/nope`]: 404, [`${base}/entry/zzz`]: 404, [`${base}/a/b/c`]: 404, [`${base}?period=2026-13`]: 400, [`${base}/journal?after=x`]: 400, "/%E0%A4%A": 400 };
  for (const [path, status] of Object.entries(expected)) assert.equal((await respond(db, new URL(path, "http://localhost"))).status, status, path);
});

test("the server answers only this computer's own address, and only reads", async () => {
  const { db } = await openShop();
  const { url, server } = await startStudio((work) => work(db), 0);
  const port = Number(new URL(url).port);
  const status = (host: string, method: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      request({ host: "127.0.0.1", port, method, path: "/", headers: { host } }, (r) => (r.resume(), resolve(r.statusCode))).on("error", reject).end();
    });
  try {
    assert.notEqual(await status(`localhost:${port}`, "GET"), 403);
    assert.equal(await status(`evil.example:${port}`, "GET"), 403);
    assert.equal(await status(`localhost:${port}`, "POST"), 405);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("periods and figures read as an accountant expects", () => {
  assert.deepEqual([parsePeriod("2028-02")?.to, parsePeriod("2026-02")?.to], ["2028-02-29", "2026-02-28"]);
  assert.deepEqual([parsePeriod("2026-12")?.next, parsePeriod("2026-01")?.previous, parsePeriod("2026")?.next], ["2027-01", "2025-12", "2027"]);
  assert.equal(parsePeriod("2026-1"), null);
  assert.deepEqual(["1234567.89", "-1234.50", "999", "1000", "0.00"].map(figure), ["1,234,567.89", "(1,234.50)", "999", "1,000", "0.00"]);
});
