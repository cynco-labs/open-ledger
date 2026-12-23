---
name: review
description: Review books that were kept with cynco-ledger, before a person signs them off. Use when asked to review, check or audit a month's books or an agent's bookkeeping.
---

# Reviewing the books

The ledger has already proved the arithmetic: every statement line is in the books once, nothing is booked twice, and documents add up or are listed. Do not redo that. You are here for what arithmetic cannot see: whether each thing was called what it is.

```bash
npx cynco-ledger check --json    # start here
npx cynco-ledger report 2026-11  # profit and loss, and balance sheet
npx cynco-ledger studio          # the books, with every figure leading to its document
npx cynco-ledger read <file>     # any document again
```

`books.json` is what the bookkeeper recorded: what each payment was put against, and what each entry cites. `check` counts documents that have a total, and leaves out copies.

If `check` has anything under `problems`, stop: send it back to be fixed first.

## Look, in this order

1. **Everything in `attention`.** Each shows what the entry debits and credits: read that, not its description. Open the document or line behind it. Say what you would do and why, in a sentence. A `first_time` matters most, as approving it teaches the ledger to book the next one the same way.
2. **Every document against its entry.** Is it an asset or a cost? The right kind of cost? In the month it belongs to? A year of insurance is not one month's cost.
3. **Payments matched to the wrong thing.** Same customer, two invoices: which did they pay? A deposit is not a sale.
4. **People.** Transfers to a name, round amounts, a director or an employee. Wages, a loan, drawings or a claim? If no document says, it stays in `suspense` as a question.
5. **What is missing.** Rent, wages, a phone bill or a loan payment that every month has and this one does not. A supplier paid with no bill. Tax charged but not booked, or claimed without a tax invoice.
6. **The whole.** Does the margin look like this kind of business? What moved most since last month, and does a document explain it?

## Report

List findings by how much they change profit or tax. For each: what is wrong, the document that shows it, and the correction: the entry to reverse, and what to record instead, in the words of the bookkeeping skill beside this one. Separate what you know from what you suspect. If the books are right, say so in a line.

You do not approve or close. When the person decides, they run:

```bash
npx cynco-ledger approve <id> <id> <id> --by "their name" --note "why"      # several, for the same reason
npx cynco-ledger approve <id> --by "their name" --note "why" --remember "PAYNOW SETTLEMENT"
npx cynco-ledger approve <document> --by "their name" --note "why" --leave-out   # not for these books
npx cynco-ledger approve <statement> --by "their name" --note "why"           # a statement that was typed in
npx cynco-ledger forget <entry>                                              # ask about ones like it again
```

What an approval covers:

- A `first_time`, with one id: that entry, those under `alike`, and later ones booked the same way.
- A `no_document`: that entry alone, unless `--remember` gives the words its line shares with the rest.
- A statement: the statement as a whole. A line with its own question, such as `card-2026-11#3`, is approved by that id.

If one of the `alike` is wrong, have it corrected before the others are approved. Write the commands out for them, grouped by reason, so that signing off is copying what they agree with.

Suggest `--remember` for lines that come every month and always mean the same thing, with the longest words they share. Never for a person's name or a plain "TRANSFER". An entry with no line at all, such as depreciation, is remembered by the words of its description, and asked about again when its amount moves by more than a twentieth.
