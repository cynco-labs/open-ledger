import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { createLedger, LedgerError, type LedgerErrorCode } from "../src/index.ts";
import { shop } from "../src/shop.ts";

/** A fresh Postgres, in memory, with one shop's books open. */
export async function openShop() {
  const db = new PGlite();
  const ledger = createLedger({ db, pack: shop });
  await ledger.migrate();
  const book = await ledger.openBook({ id: "shop", name: "Shop", currency: "MYR" });
  return { db, ledger, book };
}

/** Asserts a call is refused with `code`, and returns the refusal. */
export async function refused(code: LedgerErrorCode, call: Promise<unknown>): Promise<LedgerError> {
  const error = await call.then(
    () => assert.fail("Expected the ledger to refuse this."),
    (e: unknown) => e,
  );
  assert.ok(error instanceof LedgerError, String(error));
  assert.equal(error.code, code, error.message);
  return error;
}
