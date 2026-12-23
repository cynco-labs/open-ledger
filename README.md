# Cynco Ledger

**Real accounting inside your app.** Tell it what happened. It writes the debits and credits, in your own Postgres.

```ts
await book.record("order.paid", { id: order.id, date: "2026-12-23", total: "120.00", tax: "6.00" });

await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" });
```

- **No accounting knowledge needed.** Recipes turn events like `order.paid` into balanced entries.
- **Saved with your own data.** The entry joins your database transaction, so an order and its accounting are both saved or neither is.
- **Safe to retry.** Recording the same event twice writes it once.
- **Errors you can act on.** Every problem comes back at once, naming the field and the likely fix.
- **Hard to break.** Postgres itself refuses entries that do not balance, edits to history and writes into closed periods.

Your app gets no extra runtime dependencies. Tested on Node 26 and Postgres 14, 17 and 19.

> **Status: 0.1.** New code, not yet proven in production. Have an accountant check your first reports.

## Try it first

```bash
git clone https://github.com/cynco-labs/open-ledger.git
cd open-ledger && npm install && npm run demo
```

Open the address it prints to see a coffee shop's December: its reports, its journal and who owes what. It runs on a Postgres that lives in memory, so there is nothing to set up and nothing is saved.

## 1. Add it to your app

```bash
npx @cynco/ledger init
```

This installs what is missing and writes one file with your accounts and events: `ledger.ts` (`.js` or `.mjs` in a JavaScript app), in `src` if you have one. It never overwrites a file.

**Not on npm yet.** Until it is, install it from GitHub. It builds itself as it installs:

```bash
npm install github:cynco-labs/open-ledger
npx cynco-ledger init
```

## 2. Create the tables

```bash
npx cynco-ledger migrate
```

Run it again whenever you update this package. It uses `DATABASE_URL`, from the environment, `.env.local` or `.env`. The tables live in their own `cynco_ledger` schema, away from yours. To use your own migration tool, run `npx cynco-ledger sql` and save what it prints.

## 3. Record what happens

```ts
import { dayIn, fromMinorUnits } from "@cynco/ledger";
import { ledger } from "./ledger.ts";

// One book per business. Safe to repeat.
const book = await ledger.openBook({ id: "shop-1042", name: "Kedai Kopi", currency: "MYR" });

await book.record("order.paid", { id: "ord_1", date: "2026-12-23", total: "120.00", tax: "6.00" });
await book.record("fee.charged", { id: "ord_1", date: dayIn("Asia/Kuala_Lumpur"), amount: fromMinorUnits(390, "MYR") });

const report = await book.profitAndLoss({ from: "2026-12-01", to: "2026-12-31" });
console.log(report.profit);
```

`ledger.ts` reads `DATABASE_URL` from your app's environment. Frameworks load `.env` for you; with plain Node, run `node --env-file=.env`.

Two mistakes it saves you from:

- **Wrong amounts.** Amounts are strings such as `"120.00"`, never numbers. If you store cents, `fromMinorUnits(12000, "MYR")` converts them, and knows that yen have no cents.
- **Wrong days.** A sale at 7am in Kuala Lumpur is still yesterday in UTC. `dayIn("Asia/Kuala_Lumpur", order.paidAt)` gives the day it was for the business.

## See your books

```bash
npx cynco-ledger studio
```

Opens your real books in the browser: profit and loss, balance sheet, journal, trial balance, and who owes what. Click any figure to see the entries behind it, down to the id of the order in your app. It can only read, and only this computer can reach it.

## Check your books

```bash
npx cynco-ledger verify
```

Re-adds every entry and checks that the database's protections are on. It exits with an error if anything is wrong, so you can run it every night or after restoring a backup.

## What the shop pack records

| Event | Record it when |
| --- | --- |
| `order.paid` | A customer pays. `total` includes `tax` and `shipping`. |
| `refund.issued` | You give money back. `total` includes `tax`. |
| `fee.charged` | The payment provider takes its fee. |
| `payout.received` | The provider pays into your bank. |
| `expense.paid` | You pay for something. `account` says what kind, such as `rent`. |
| `tax.paid` | You pay the tax office. `claimed` is the tax on purchases you took off first. |
| `owner.invested`, `owner.withdrew` | The owner puts money in or takes it out. |

**A useful check:** the `clearing` account should always equal the balance your payment provider shows. If it does not, an event is missing.

## Invoices and bills

For money that moves later than the sale or the purchase:

```ts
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
console.log(invoice?.outstanding, invoice?.status); // "540.00" "open"

const late = await book.invoices.list({ status: "open", dueBefore: "2027-02-01" });
const aging = await book.invoices.aging({ asOf: "2027-01-31" });
```

`book.bills` works the same way for what you owe suppliers. Each line names what it was for, and whether you may claim its tax back:

```ts
await book.bills.create({
  id: "B-77",
  date: "2026-12-01",
  due: "2026-12-31",
  supplier: { id: "sup_1", name: "Landlord" },
  lines: [{ net: "2000.00", tax: "160.00", claimTax: false, account: "rent" }],
});
```

What is owed is added up from the entries each time, so it always agrees with the balance sheet.

| Call | Use it when |
| --- | --- |
| `pay` | Money arrives, in full or in part. |
| `credit` | You take something off: a return, or a wrong price. |
| `refund` | Money goes back, or a payment bounces. |
| `writeOff` | A customer will never pay. Invoices only. |
| `void` | It should never have existed. |
| `makeTaxDue` | Tax waiting for payment falls due anyway. |

### Tax works in any country

The ledger holds no rates and no country rules. Your app sends the tax, and answers two questions the ledger will not guess at:

- **When does it fall due?** `taxDue: "on_invoice"`, or `"on_payment"` for schemes that follow the money, such as Malaysian service tax or UK VAT cash accounting. A part payment makes the same part of the tax due.
- **Can you claim it back?** `claimTax: true` keeps it apart as money to claim. `false` makes it part of the cost.

## Other currencies

Books stay in one currency. An invoice, a bill or a bank account can be in another. You give the rate; the ledger never looks one up.

```ts
await book.invoices.create({
  id: "INV-2",
  date: "2026-12-01",
  due: "2026-12-31",
  customer: { id: "cus_2", name: "Acme Inc" },
  currency: "USD",
  rate: "4.40", // what one dollar is worth in your books
  lines: [{ net: "1000.00" }],
});

// Paid in dollars; your bank credited ringgit.
await book.invoices.pay("INV-2", { id: "tr_2", date: "2026-12-20", amount: "600.00", bookAmount: "2676.00" });

// On the last day of each month, before you read the reports.
await book.revalue({ date: "2026-12-31", rates: { USD: "4.50" } });
```

The ledger works out the exchange gain or loss each time, and keeps apart what is settled (`exchange_gains`), what is still owed (`exchange_gains_unrealised`) and what you hold in cash (`exchange_gains_cash`). Tax stays at the invoice's own rate.

To keep money in another currency, give its account one, then pay into it or move money with `transfer`:

```ts
await book.addAccount({ id: "bank_usd", code: "1010", name: "US dollar bank", type: "asset", currency: "USD" });
await book.transfer({
  id: "fx_1",
  date: "2026-12-21",
  from: { account: "bank", amount: "4420.00" },
  to: { account: "bank_usd", amount: "1000.00" },
});
```

`revalue` is safe to repeat: it writes only what changed. If you change an earlier month, run it for the months after too.

## Save it together with your own rows

```ts
const client = await pool.connect(); // your own pg Pool
try {
  await client.query("begin");
  await client.query("insert into orders (id) values ($1)", ["ord_2"]);
  await book.in(client).record("order.paid", { id: "ord_2", date: "2026-12-23", total: "80.00" });
  await client.query("commit");
} catch (error) {
  await client.query("rollback");
  throw error;
} finally {
  client.release();
}
```

With Drizzle:

```ts
import { fromDrizzle } from "@cynco/ledger/drizzle";

await db.transaction(async (tx) => {
  await tx.insert(orders).values(order);
  await book.in(fromDrizzle(tx)).record("order.paid", { id: order.id, date, total });
});
```

For anything else, pass an object with `query(text, params)` that returns `{ rows }`.

## Write your own recipe

```ts
import { credit, debit, defineEvent, definePack } from "@cynco/ledger";

export const cafe = definePack({
  accounts: [...shop.accounts, { id: "tips", code: "2200", name: "Tips owed to staff", type: "liability" }],
  events: {
    ...shop.events,
    "tip.received": defineEvent({
      when: "A customer leaves a tip.",
      fields: { amount: "money" },
      entry: ({ amount }) => ({
        description: "Tip",
        lines: [debit("clearing", amount), credit("tips", amount)],
      }),
    }),
  },
});
```

`record("tip.received", ...)` is then typed and checked like the rest. **Debit** what the business gains or spends on; **credit** where it came from.

## Everything else

| Call | What it does |
| --- | --- |
| `book.preview(event, input)` | Shows the entry, or every problem with it. Writes nothing. |
| `book.transfer({ from, to })` | Moves money between your own accounts. |
| `book.revalue({ date, rates })` | Brings other currencies to a day's rates. |
| `book.post({ key, date, description, lines })` | Posts debits and credits you choose, such as opening balances. |
| `book.previewEntry(entry)` | The same check for `post`. |
| `book.find(event, id)` / `book.entry(entryId)` | One entry. |
| `book.history(account, { from, to })` | An account's lines with a running balance. |
| `book.entries({ account, from, to })` | Entries behind a figure, a page at a time. |
| `book.reverse(entryId, { reason })` | Cancels a mistake and keeps both entries in the history. |
| `book.close("2026-12-31")` / `book.reopen(...)` | Locks a finished period, or unlocks it with a reason. |
| `book.trialBalance` / `profitAndLoss` / `balanceSheet` | The reports. |
| `ledger.books({ search })` | The books you have opened. |
| `ledger.verify()` | The same check as `cynco-ledger verify`. |
| `book.accounts()` / `book.addAccount(account)` | The chart of accounts. |

Refusals are a `LedgerError` with a `code` (`invalid`, `conflict`, `period_closed` or `not_found`) and a list of `problems`.

## What it does not do yet

- It does not fetch exchange rates. Reports are in the book's currency only.
- An invoice has one rate, for its tax as well as its amount.
- Orders, expenses and your own recipes are in the book's currency. Use an invoice, a bill or `post` for others.
- No tax returns, tax rates, invoice PDFs, e-invoicing, stock counts, bank feeds or payroll.
- A payment settles one invoice or bill. If one transfer covers several, record a part against each with its own id.
- An overpayment or a deposit is not kept as credit for a customer.
- It is for a business's accounts, not for customer wallets or points.
- It does not know who your users are. Check that someone may use a book before you call `ledger.book(id)`.
- Someone with full rights to your database can still switch off its protections.

## Licence

Source-available under the [Business Source License 1.1](LICENSE).

| Who runs it | Cost |
| --- | --- |
| Development, testing and any non-commercial use | Free |
| A business of one person | Free |
| A business of two or more people | Needs a commercial licence from [Cynco](https://cynco.io) |

What counts is who **runs** the app, not who uses it. Each version becomes Apache 2.0 four years after release. The LICENSE file decides if this summary differs.
