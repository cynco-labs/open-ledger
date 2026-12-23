import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { fromDrizzle } from "../src/drizzle.ts";
import { createLedger, credit, debit, defineEvent, definePack } from "../src/index.ts";
import { shop } from "../src/shop.ts";
import { openShop, refused } from "./support.ts";

const order = { id: "1", date: "2026-12-03", total: "120.00" };

test("recording the same thing twice writes it once; something different is a conflict", async () => {
  const { book } = await openShop();
  const first = await book.record("order.paid", order);
  assert.equal(first.created, true);
  assert.deepEqual(await book.record("order.paid", order), { entryId: first.entryId, created: false });
  const conflict = await refused("conflict", book.record("order.paid", { ...order, total: "130.00" }));
  assert.match(conflict.message, /already recorded/);
  await refused("conflict", book.record("order.paid", { ...order, date: "2026-12-04" }));
  assert.equal((await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" })).profit, "120.00");
});

test("an entry posted by hand must balance", async () => {
  const { book } = await openShop();
  const entry = { key: "opening", date: "2026-12-01", description: "Opening balance" };
  const { problems } = await refused(
    "invalid",
    book.post({ ...entry, lines: [{ account: "bank", debit: "120.00" }, { account: "owner_capital", credit: "100.00" }] }),
  );
  assert.equal(problems[0]?.message, "Debits are 120.00 and credits are 100.00: credits are short by 20.00.");
  const near = await refused(
    "invalid",
    book.post({ ...entry, lines: [{ account: "bnak", debit: "1.00" }, { account: "owner_capital", credit: "1.00" }] }),
  );
  assert.deepEqual(near.problems[0]?.suggestions, ["bank"]);
  await book.post({ ...entry, lines: [{ account: "bank", debit: "120.00" }, { account: "owner_capital", credit: "120.00" }] });
  assert.equal((await book.balanceSheet({ asOf: "2026-12-01" })).totalAssets, "120.00");
});

test("a reversal cancels an entry once, and its id is not silently reused", async () => {
  const { book } = await openShop();
  const { entryId } = await book.record("order.paid", order);
  const reversal = await book.reverse(entryId, { reason: "Wrong amount" });
  assert.deepEqual(await book.reverse(entryId, { reason: "Again", date: "2026-12-20" }), { entryId: reversal.entryId, created: false });
  assert.equal((await book.trialBalance({ asOf: "2026-12-31" })).rows.length, 0);
  assert.equal((await book.find("order.paid", "1"))?.reversedBy, reversal.entryId);
  // A retry must not report success for an order the books no longer count.
  await refused("conflict", book.record("order.paid", order));
  await refused("invalid", book.reverse(reversal.entryId, { reason: "Undo" }));
  await refused("not_found", book.reverse("nonsense", { reason: "x" }));
});

test("a closed period takes nothing new, but a retry of something old still succeeds", async () => {
  const { book } = await openShop();
  const { entryId } = await book.record("order.paid", order);
  await book.close("2026-12-31");
  await book.close("2026-12-31");
  await refused("period_closed", book.record("order.paid", { ...order, id: "2" }));
  await refused("period_closed", book.reverse(entryId, { reason: "Late" }));
  assert.equal((await book.record("order.paid", order)).created, false);
  assert.equal((await book.preview("order.paid", { ...order, id: "2" })).ok, false);

  await refused("conflict", book.close("2026-11-30"));
  await book.reverse(entryId, { reason: "Late", date: "2027-01-02" });
  await book.reopen({ closedThrough: "2026-11-30", reason: "Missed an order" });
  await book.record("order.paid", { ...order, id: "2" });
  await refused("period_closed", book.record("order.paid", { ...order, id: "3", date: "2026-11-30" }));
});

test("the database refuses to break the books, even to hand-written SQL", async () => {
  const { db, ledger, book } = await openShop();
  await ledger.openBook({ id: "other", name: "Other", currency: "MYR" });
  const { entryId } = await book.record("order.paid", order);
  const entry = (total: number, date = "2026-12-01") =>
    `insert into cynco_ledger.entries (id, book_id, key, date, description, total, line_count)
     values (gen_random_uuid(), 'shop', gen_random_uuid()::text, '${date}', 'x', ${total}, 2) returning id, book_id`;
  const lines = (first: string, second: string) =>
    `insert into cynco_ledger.lines (entry_id, book_id, line_no, account_id, debit, credit)
     select e.id, l.* from e, (values ${first}, ${second}) as l (book_id, line_no, account_id, debit, credit)`;

  const good = `with e as (${entry(5)}) ${lines("('shop', 1, 'bank', 5, 0)", "('shop', 2, 'sales', 0, 5)")}`;
  await db.query(good);

  for (const [why, statement, message] of [
    ["unbalanced", `with e as (${entry(5)}) ${lines("('shop', 1, 'bank', 5, 0)", "('shop', 2, 'sales', 0, 4)")}`, /does not balance/],
    ["no lines", entry(5), /does not balance/],
    ["another book's account", `with e as (${entry(5)}) ${lines("('other', 1, 'bank', 5, 0)", "('other', 2, 'sales', 0, 5)")}`, /foreign key/],
    ["lines added later", `insert into cynco_ledger.lines (entry_id, book_id, line_no, account_id, debit, credit)
       values ('${entryId}', 'shop', 8, 'bank', 5, 0), ('${entryId}', 'shop', 9, 'sales', 0, 5)`, /does not balance/],
    ["changed amount", "update cynco_ledger.lines set debit = debit + 1 where debit > 0", /cannot be changed/],
    ["changed date", "update cynco_ledger.entries set date = '2026-01-01'", /cannot be changed/],
    ["deleted", "delete from cynco_ledger.lines", /cannot be changed/],
    ["truncated", "truncate cynco_ledger.entries cascade", /cannot be changed/],
    ["retyped account", "update cynco_ledger.accounts set type = 'asset' where id = 'sales'", /cannot be changed/],
  ] as const) {
    await assert.rejects(db.query(statement), message, why);
  }
  await book.close("2026-12-31");
  await assert.rejects(db.query(good), /closed through/);
  await db.query("update cynco_ledger.accounts set name = 'Online sales' where id = 'sales'");
});

test("the entry and your own rows are saved together, or neither is", async () => {
  const { db, book } = await openShop();
  await db.query("create table orders (id text primary key)");
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.query("insert into orders values ('1')");
      await book.in(tx).record("order.paid", order);
      throw new Error("Payment failed");
    }),
    /Payment failed/,
  );
  assert.equal((await book.entries()).entries.length, 0);

  const orm = drizzle({ client: db });
  await assert.rejects(
    orm.transaction(async (tx) => {
      await book.in(fromDrizzle(tx)).record("order.paid", order);
      throw new Error("Payment failed");
    }),
    /Payment failed/,
  );
  assert.equal((await book.entries()).entries.length, 0);

  await orm.transaction(async (tx) => {
    await tx.execute(sql`insert into orders values ('1')`);
    await book.in(fromDrizzle(tx)).record("order.paid", order);
  });
  assert.equal((await db.query("select * from orders")).rows.length, 1);
  assert.equal((await book.entries()).entries.length, 1);
});

test("books are separate, and opening them again is safe", async () => {
  const { ledger, book } = await openShop();
  const other = await ledger.openBook({ id: "other", name: "Other", currency: "JPY" });
  const { entryId } = await book.record("order.paid", order);
  await other.record("order.paid", { ...order, total: "500" });
  assert.equal((await other.trialBalance({ asOf: "2026-12-31" })).totalDebit, "500");
  assert.equal((await other.entries()).entries.length, 1);
  await refused("not_found", other.reverse(entryId, { reason: "Not mine" }));
  await refused("not_found", ledger.book("missing").entries());

  await ledger.migrate();
  await ledger.openBook({ id: "shop", name: "Shop", currency: "MYR" });
  await refused("conflict", ledger.openBook({ id: "shop", name: "Shop", currency: "USD" }));
  assert.equal((await book.entries()).entries.length, 1);
});

test("your own accounts and events sit beside the pack's", async () => {
  const { db } = await openShop();
  const cafe = definePack({
    accounts: [...shop.accounts, { id: "tips", code: "2200", name: "Tips owed to staff", type: "liability" }],
    events: {
      ...shop.events,
      "tip.received": defineEvent({
        when: "A customer leaves a tip.",
        fields: { amount: "money" },
        entry: ({ amount }) => ({ description: "Tip", lines: [debit("clearing", amount), credit("tips", amount)] }),
      }),
    },
  });
  // Books opened with the shop pack gain the new account.
  const book = await createLedger({ db, pack: cafe }).openBook({ id: "shop", name: "Shop", currency: "MYR" });
  await book.record("tip.received", { id: "1", date: "2026-12-01", amount: "5.00" });
  await book.record("order.paid", order);
  assert.equal((await book.balanceSheet({ asOf: "2026-12-31" })).totalLiabilities, "5.00");

  const grants = { id: "grants", code: "4200", name: "Grants", type: "income" } as const;
  await book.addAccount(grants);
  await book.addAccount(grants);
  await refused("conflict", book.addAccount({ ...grants, id: "awards" }));
  assert.throws(() => definePack({ accounts: [grants, grants], events: {} }), /Two accounts/);
});
