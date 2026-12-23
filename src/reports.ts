/** Financial statements, worked out from account balances. Pure. */
import { formatMoney } from "./money.ts";
import { growsByDebit, type Account, type AccountType } from "./recipe.ts";

/** An account and its balance: debits less credits. */
export interface Balance extends Account {
  balance: bigint;
}

export interface ReportLine {
  account: string;
  code: string;
  name: string;
  amount: string;
}

export interface TrialBalance {
  asOf: string;
  currency: string;
  rows: { account: string; code: string; name: string; debit: string | null; credit: string | null }[];
  totalDebit: string;
  totalCredit: string;
}

export interface ProfitAndLoss {
  from: string;
  to: string;
  currency: string;
  income: ReportLine[];
  totalIncome: string;
  expenses: ReportLine[];
  totalExpenses: string;
  /** Negative for a loss. */
  profit: string;
}

export interface BalanceSheet {
  asOf: string;
  currency: string;
  assets: ReportLine[];
  totalAssets: string;
  liabilities: ReportLine[];
  totalLiabilities: string;
  equity: ReportLine[];
  /** All profit and loss up to `asOf`. It is part of `totalEquity`. */
  retainedEarnings: string;
  totalEquity: string;
  /** Always equal to `totalAssets`. */
  totalLiabilitiesAndEquity: string;
}

/** Accounts of one type and their total, on the side that type grows. */
function section(balances: readonly Balance[], type: AccountType, decimals: number) {
  const sign = growsByDebit(type) ? 1n : -1n;
  let total = 0n;
  const lines: ReportLine[] = [];
  for (const row of balances) {
    if (row.type !== type || row.balance === 0n) continue;
    const amount = row.balance * sign;
    total += amount;
    lines.push({ account: row.id, code: row.code, name: row.name, amount: formatMoney(amount, decimals) });
  }
  return { lines, total };
}

export function trialBalance(balances: readonly Balance[], decimals: number) {
  let debits = 0n;
  let credits = 0n;
  const rows: TrialBalance["rows"] = [];
  for (const { id, code, name, balance } of balances) {
    if (balance === 0n) continue;
    if (balance > 0n) debits += balance;
    else credits -= balance;
    rows.push({
      account: id,
      code,
      name,
      debit: balance > 0n ? formatMoney(balance, decimals) : null,
      credit: balance < 0n ? formatMoney(-balance, decimals) : null,
    });
  }
  return { rows, totalDebit: formatMoney(debits, decimals), totalCredit: formatMoney(credits, decimals) };
}

export function profitAndLoss(balances: readonly Balance[], decimals: number) {
  const income = section(balances, "income", decimals);
  const expenses = section(balances, "expense", decimals);
  return {
    income: income.lines,
    totalIncome: formatMoney(income.total, decimals),
    expenses: expenses.lines,
    totalExpenses: formatMoney(expenses.total, decimals),
    profit: formatMoney(income.total - expenses.total, decimals),
  };
}

export function balanceSheet(balances: readonly Balance[], decimals: number) {
  const assets = section(balances, "asset", decimals);
  const liabilities = section(balances, "liability", decimals);
  const equity = section(balances, "equity", decimals);
  const earned = section(balances, "income", decimals).total - section(balances, "expense", decimals).total;
  return {
    assets: assets.lines,
    totalAssets: formatMoney(assets.total, decimals),
    liabilities: liabilities.lines,
    totalLiabilities: formatMoney(liabilities.total, decimals),
    equity: equity.lines,
    retainedEarnings: formatMoney(earned, decimals),
    totalEquity: formatMoney(equity.total + earned, decimals),
    totalLiabilitiesAndEquity: formatMoney(liabilities.total + equity.total + earned, decimals),
  };
}
