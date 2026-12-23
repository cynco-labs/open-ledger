/**
 * The shop pack: a business that sells online and is paid through a payment
 * provider such as Stripe.
 *
 * Money a customer pays sits in `clearing` until the provider pays it out.
 * When every order, fee, refund and payout is recorded, `clearing` equals the
 * balance the provider shows you. If it does not, something is missing.
 */
import { credit, debit, defineEvent, definePack } from "./recipe.ts";
import { tradeAccounts } from "./trade.ts";

const taxWithinTotal = ({ total, tax }: { total: bigint; tax: bigint }) =>
  tax > total ? { field: "tax", message: "`tax` is larger than `total`. `total` is the full amount, tax included." } : undefined;

export const shop = definePack({
  accounts: [
    { id: "bank", code: "1000", name: "Bank", type: "asset", statements: true },
    { id: "clearing", code: "1100", name: "Payment provider balance", type: "asset", statements: true },
    { id: "owner_capital", code: "3000", name: "Owner's capital", type: "equity" },
    { id: "sales", code: "4000", name: "Sales", type: "income" },
    { id: "shipping_income", code: "4100", name: "Shipping charged to customers", type: "income" },
    { id: "refunds", code: "4900", name: "Refunds", type: "income" },
    { id: "cost_of_goods", code: "5000", name: "Cost of goods", type: "expense" },
    { id: "shipping_costs", code: "5100", name: "Shipping costs", type: "expense" },
    { id: "payment_fees", code: "6000", name: "Payment fees", type: "expense" },
    { id: "marketing", code: "6100", name: "Marketing", type: "expense" },
    { id: "software", code: "6200", name: "Software", type: "expense" },
    { id: "rent", code: "6300", name: "Rent", type: "expense" },
    { id: "wages", code: "6400", name: "Wages", type: "expense" },
    { id: "utilities", code: "6500", name: "Utilities", type: "expense" },
    { id: "professional_fees", code: "6600", name: "Professional fees", type: "expense" },
    { id: "other_expenses", code: "6900", name: "Other expenses", type: "expense" },
    ...tradeAccounts,
  ],
  events: {
    "order.paid": defineEvent({
      when: "A customer pays for an order. `total` is everything they paid, including tax and shipping.",
      fields: { total: "money", tax: "money?", shipping: "money?" },
      check: ({ total, tax, shipping }) =>
        tax + shipping > total
          ? { field: "total", message: "`tax` and `shipping` add up to more than `total`. `total` is everything the customer paid." }
          : undefined,
      entry: ({ id, total, tax, shipping }) => ({
        description: `Order ${id}`,
        lines: [
          debit("clearing", total),
          credit("sales", total - tax - shipping),
          credit("shipping_income", shipping),
          credit("sales_tax", tax),
        ],
      }),
    }),
    "refund.issued": defineEvent({
      when: "You refund a customer, in full or in part. `total` is what they get back, including `tax`.",
      fields: { total: "money", tax: "money?" },
      check: taxWithinTotal,
      entry: ({ id, total, tax }) => ({
        description: `Refund ${id}`,
        lines: [debit("refunds", total - tax), debit("sales_tax", tax), credit("clearing", total)],
      }),
    }),
    "fee.charged": defineEvent({
      when: "The payment provider takes its fee.",
      fields: { amount: "money" },
      entry: ({ id, amount }) => ({
        description: `Payment fee ${id}`,
        lines: [debit("payment_fees", amount), credit("clearing", amount)],
      }),
    }),
    "payout.received": defineEvent({
      when: "The payment provider pays money into your bank.",
      fields: { amount: "money" },
      entry: ({ id, amount }) => ({
        description: `Payout ${id}`,
        lines: [debit("bank", amount), credit("clearing", amount)],
      }),
    }),
    "expense.paid": defineEvent({
      when: "You pay for something from the bank. `account` is the kind of expense, such as `software`.",
      fields: { amount: "money", account: "expense", note: "text?" },
      entry: ({ id, amount, account, note }) => ({
        description: note ?? `Expense ${id}`,
        lines: [debit(account, amount), credit("bank", amount)],
      }),
    }),
    "tax.paid": defineEvent({
      when: "You pay the tax office from the bank. `amount` is what you paid; `claimed` is the tax on your own purchases you took off first.",
      fields: { amount: "money", claimed: "money?" },
      entry: ({ id, amount, claimed }) => ({
        description: `Sales tax payment ${id}`,
        lines: [debit("sales_tax", amount + claimed), credit("bank", amount), credit("purchase_tax", claimed)],
      }),
    }),
    "owner.invested": defineEvent({
      when: "The owner puts their own money into the business.",
      fields: { amount: "money" },
      entry: ({ amount }) => ({
        description: "Owner put money in",
        lines: [debit("bank", amount), credit("owner_capital", amount)],
      }),
    }),
    "owner.withdrew": defineEvent({
      when: "The owner takes money out for themselves. This is not a salary.",
      fields: { amount: "money" },
      entry: ({ amount }) => ({
        description: "Owner took money out",
        lines: [debit("owner_capital", amount), credit("bank", amount)],
      }),
    }),
  },
});
