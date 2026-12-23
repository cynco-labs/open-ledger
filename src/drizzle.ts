import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./db.ts";

/** A Drizzle database or transaction whose `execute` returns `{ rows }`. */
interface Executes {
  execute(query: SQL): PromiseLike<{ rows: unknown[] }>;
}

/**
 * Lets the ledger write inside a Drizzle transaction:
 *
 *   await db.transaction(async (tx) => {
 *     await tx.insert(orders).values(order);
 *     await book.in(fromDrizzle(tx)).record("order.paid", { ... });
 *   });
 */
export const fromDrizzle = (tx: Executes): Db => ({
  async query(text, params = []) {
    // The odd pieces are the numbers of the $1, $2 placeholders between SQL.
    const pieces = text.split(/\$(\d+)/);
    const query = sql.join(pieces.map((piece, i) => (i % 2 ? sql`${params[Number(piece) - 1]}` : sql.raw(piece))));
    const { rows } = await tx.execute(query);
    return { rows };
  },
});
