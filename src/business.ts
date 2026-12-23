/**
 * The business pack: one chart of accounts for books kept from statements and
 * documents, such as by an accounting firm. It has no events: entries,
 * invoices and bills cite their evidence instead.
 *
 * Keeping one chart for every client is what lets their books be compared.
 * Add an account of your own only for what has no place here.
 */
import { definePack } from "./recipe.ts";
import { tradeAccounts } from "./trade.ts";

export const business = definePack({
  accounts: [
    { id: "bank", code: "1000", name: "Bank", type: "asset", statements: true },
    { id: "cash", code: "1050", name: "Cash in hand", type: "asset" },
    { id: "money_in_transit", code: "1060", name: "Between our own accounts", type: "asset" },
    { id: "card_provider", code: "1100", name: "Held by card and payment providers", type: "asset", statements: true },
    { id: "deposits_paid", code: "1400", name: "Deposits paid", type: "asset" },
    { id: "prepayments", code: "1410", name: "Paid in advance", type: "asset" },
    { id: "stock", code: "1500", name: "Stock", type: "asset" },
    { id: "equipment", code: "1600", name: "Equipment", type: "asset" },
    { id: "accumulated_depreciation", code: "1690", name: "Accumulated depreciation", type: "asset" },
    { id: "suspense", code: "1900", name: "Waiting for an explanation", type: "asset" },
    { id: "accruals", code: "2200", name: "Accrued costs", type: "liability" },
    { id: "payroll_payable", code: "2300", name: "Wages owed", type: "liability" },
    { id: "pension_payable", code: "2310", name: "Pension contributions owed", type: "liability" },
    { id: "social_security_payable", code: "2320", name: "Social security owed", type: "liability" },
    { id: "payroll_tax_payable", code: "2330", name: "Tax withheld from wages", type: "liability" },
    { id: "income_tax_payable", code: "2400", name: "Income tax payable", type: "liability" },
    { id: "customer_deposits", code: "2500", name: "Deposits from customers", type: "liability" },
    { id: "credit_card", code: "2600", name: "Credit card", type: "liability", statements: true },
    { id: "loans", code: "2700", name: "Loans", type: "liability" },
    { id: "hire_purchase", code: "2710", name: "Hire purchase and leases", type: "liability" },
    { id: "owner_account", code: "2800", name: "Owed to directors and owners", type: "liability" },
    { id: "share_capital", code: "3000", name: "Share capital", type: "equity" },
    { id: "retained_profits", code: "3100", name: "Profits brought forward", type: "equity" },
    { id: "dividends", code: "3200", name: "Dividends and drawings", type: "equity" },
    { id: "opening_balances", code: "3900", name: "Opening balances", type: "equity" },
    { id: "sales", code: "4000", name: "Sales", type: "income" },
    { id: "refunds", code: "4100", name: "Refunds and returns", type: "income" },
    { id: "interest_income", code: "4500", name: "Interest received", type: "income" },
    { id: "other_income", code: "4900", name: "Other income", type: "income" },
    { id: "cost_of_goods", code: "5000", name: "Cost of goods", type: "expense" },
    { id: "subcontractors", code: "5100", name: "Subcontractors", type: "expense" },
    { id: "wages", code: "6000", name: "Wages and salaries", type: "expense" },
    { id: "payroll_contributions", code: "6010", name: "Employer's payroll contributions", type: "expense" },
    { id: "rent", code: "6100", name: "Rent", type: "expense" },
    { id: "utilities", code: "6110", name: "Utilities", type: "expense" },
    { id: "cleaning_and_repairs", code: "6120", name: "Cleaning and repairs", type: "expense" },
    { id: "insurance", code: "6130", name: "Insurance", type: "expense" },
    { id: "software", code: "6200", name: "Software and subscriptions", type: "expense" },
    { id: "telephone_and_internet", code: "6210", name: "Telephone and internet", type: "expense" },
    { id: "office_costs", code: "6220", name: "Office costs", type: "expense" },
    { id: "marketing", code: "6300", name: "Marketing", type: "expense" },
    { id: "travel", code: "6400", name: "Travel and transport", type: "expense" },
    { id: "meals_and_entertainment", code: "6410", name: "Meals and entertainment", type: "expense" },
    { id: "professional_fees", code: "6500", name: "Professional fees", type: "expense" },
    { id: "bank_charges", code: "6600", name: "Bank charges", type: "expense" },
    { id: "payment_fees", code: "6610", name: "Card and payment fees", type: "expense" },
    { id: "interest_expense", code: "6620", name: "Interest paid", type: "expense" },
    { id: "depreciation", code: "6800", name: "Depreciation", type: "expense" },
    { id: "taxes_and_licences", code: "6810", name: "Licences and duties", type: "expense" },
    { id: "income_tax", code: "6900", name: "Income tax", type: "expense" },
    { id: "other_expenses", code: "6990", name: "Other expenses", type: "expense" },
    ...tradeAccounts,
  ],
  events: {},
});
