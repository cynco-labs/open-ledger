/** A shop's first month, in an in-memory Postgres. Run it: npm run example */
import { PGlite } from "@electric-sql/pglite";
import { createLedger } from "../src/index.ts";
import { shop } from "../src/shop.ts";

const db = new PGlite();
const ledger = createLedger({ db, pack: shop });
await ledger.migrate();
const book = await ledger.openBook({ id: "shop-1042", name: "Kedai Kopi", currency: "MYR" });

await book.record("owner.invested", { id: "start", date: "2026-12-01", amount: "1000.00" });
await book.record("order.paid", { id: "ord_1", date: "2026-12-03", total: "120.00", tax: "6.00", shipping: "10.00" });
await book.record("fee.charged", { id: "ord_1", date: "2026-12-03", amount: "3.90" });
await book.record("refund.issued", { id: "re_1", date: "2026-12-05", total: "20.00", tax: "1.00" });
await book.record("payout.received", { id: "po_1", date: "2026-12-08", amount: "96.10" });
await book.record("expense.paid", { id: "exp_1", date: "2026-12-09", amount: "45.00", account: "software" });

const pnl = await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" });
console.table([...pnl.income, ...pnl.expenses].map(({ name, amount }) => ({ name, amount })));
console.log(`Profit: ${pnl.currency} ${pnl.profit}`);

const sheet = await book.balanceSheet({ asOf: "2026-12-31" });
console.log(`Assets ${sheet.totalAssets} = liabilities ${sheet.totalLiabilities} + equity ${sheet.totalEquity}`);

// An open database keeps Node running for a few seconds more.
await db.close();
