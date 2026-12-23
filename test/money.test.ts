import assert from "node:assert/strict";
import { test } from "node:test";
import { isDate } from "../src/dates.ts";
import { decimalsOf, formatMoney, parseMoney } from "../src/money.ts";

test("reads and writes amounts exactly, in each currency's own decimals", () => {
  for (const [currency, amount, units] of [
    ["MYR", "120.00", 12000n],
    ["MYR", "0.05", 5n],
    ["JPY", "120", 120n],
    ["KWD", "1.234", 1234n],
    ["USD", "90071992547409.93", 9007199254740993n],
  ] as const) {
    const decimals = decimalsOf(currency);
    assert.deepEqual(parseMoney(amount, decimals), { ok: true, value: units });
    assert.equal(formatMoney(units, decimals), amount);
  }
  assert.equal(formatMoney(-5n, 2), "-0.05");
});

test("refuses anything it would have to guess at or round", () => {
  for (const bad of [120, "1,200.00", "-5.00", "1.005", "", " 5", "RM5", "1e3", ".5", null, "9".repeat(30)]) {
    assert.equal(parseMoney(bad, 2).ok, false, String(bad));
  }
  assert.equal(parseMoney("10.50", 0).ok, false);
});

test("accepts only real calendar dates", () => {
  assert.ok(isDate("2028-02-29"));
  for (const bad of ["2026-02-29", "2026-13-01", "2026-1-1", "2026-12-01T00:00:00Z", 20261201]) assert.equal(isDate(bad), false);
});
