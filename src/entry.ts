/** Turns what the caller sent into an entry, or into a list of what to fix. */
import { isDate } from "./dates.ts";
import { closest, type Problem } from "./errors.ts";
import { decimalsOf, formatMoney, MAX_AMOUNT, parseMoney } from "./money.ts";
import type { Cite } from "./evidence.ts";
import type { Account, EventRecipe, Line } from "./recipe.ts";
import { KEPT } from "./trade.ts";

export interface EntryInput {
  /** Your own id for this entry. Posting it twice is safe. */
  key: string;
  /** YYYY-MM-DD. */
  date: string;
  description: string;
  /**
   * Each line is a debit or a credit, as a decimal string. On an account kept
   * in another currency, `foreign` is the same amount in that currency.
   */
  lines: readonly (({ account: string; debit: string } | { account: string; credit: string }) & { foreign?: string })[];
  /** The statement lines and documents it rests on. */
  evidence?: readonly Cite[];
}

export interface Draft {
  key: string;
  date: string;
  description: string;
  event: string | null;
  eventId: string | null;
  lines: Line[];
  /** How it changes its invoice or bill, in that document's own currency. */
  owed?: { amount: bigint; tax: bigint; currency: string };
  evidence?: readonly Cite[] | undefined;
}

export type Drafted = { ok: true; draft: Draft } | { ok: false; problems: Problem[] };

export interface Chart {
  currency: string;
  decimals: number;
  accounts: ReadonlyMap<string, Account>;
}

const MAX_LINES = 500;
const MAX_ID = 200;

export const problem = (path: string, code: string, message: string, suggestions: string[] = []): Problem => ({
  path,
  code,
  message: suggestions.length ? `${message} Did you mean ${suggestions.map((s) => `"${s}"`).join(" or ")}?` : message,
  ...(suggestions.length ? { suggestions } : {}),
});

export function headerProblems(idField: string, id: unknown, date: unknown): Problem[] {
  const problems: Problem[] = [];
  if (typeof id !== "string" || !id.trim() || id.length > MAX_ID) {
    problems.push(problem(idField, "invalid_id", `\`${idField}\` must be your own id for this, 1 to ${MAX_ID} characters.`));
  }
  if (!isDate(date)) problems.push(problem("date", "invalid_date", "`date` must be a real date written YYYY-MM-DD."));
  return problems;
}

function accountProblem(path: string, id: string, { accounts }: Chart): Problem | undefined {
  if (accounts.has(id)) return undefined;
  return problem(path, "unknown_account", `This book has no account "${id}".`, closest(id, accounts.keys()));
}

/** The rules every entry obeys, whoever wrote its lines. */
export function lineProblems(lines: readonly Line[], chart: Chart): Problem[] {
  const problems: Problem[] = [];
  let debits = 0n;
  let credits = 0n;
  for (const [i, line] of lines.entries()) {
    const unknown = accountProblem(`lines[${i}].account`, line.account, chart);
    if (unknown) problems.push(unknown);
    if (line.debit < 0n || line.credit < 0n || line.debit > 0n === line.credit > 0n) {
      problems.push(problem(`lines[${i}]`, "invalid_line", "A line is a debit or a credit, and more than zero."));
    }
    const currency = chart.accounts.get(line.account)?.currency;
    if (currency !== undefined && line.foreign === undefined) {
      problems.push(problem(`lines[${i}].foreign`, "required", `"${line.account}" is kept in ${currency}, so this needs the amount in ${currency} too, as \`foreign\`.`));
    } else if (currency === undefined && line.foreign !== undefined && !unknown) {
      problems.push(problem(`lines[${i}].foreign`, "unknown_field", `"${line.account}" is kept in ${chart.currency}, so leave out \`foreign\`.`));
    }
    debits += line.debit;
    credits += line.credit;
  }
  if (lines.length < 2) problems.push(problem("lines", "too_few_lines", "An entry needs at least two lines."));
  if (lines.length > MAX_LINES) problems.push(problem("lines", "too_many_lines", `An entry holds at most ${MAX_LINES} lines.`));
  if (debits > MAX_AMOUNT || credits > MAX_AMOUNT) {
    problems.push(problem("lines", "too_large", "The entry is larger than the ledger can hold."));
  }
  if (problems.length === 0 && debits !== credits) {
    const money = (value: bigint) => formatMoney(value, chart.decimals);
    const [short, gap] = debits > credits ? ["credits", debits - credits] : ["debits", credits - debits];
    problems.push(
      problem("lines", "unbalanced", `Debits are ${money(debits)} and credits are ${money(credits)}: ${short} are short by ${money(gap)}.`),
    );
  }
  return problems;
}

/** Accounts only invoices and bills may write to. */
function keptProblems(lines: readonly Line[]): Problem[] {
  return lines.flatMap(({ account }, i) => {
    if (account === "exchange_adjustments") {
      return [problem(`lines[${i}].account`, "kept_account", 'Only `book.revalue` writes to "exchange_adjustments".')];
    }
    const kind = KEPT.get(account);
    if (!kind) return [];
    return [problem(`lines[${i}].account`, "kept_account", `Only ${kind}s write to "${account}", so that it always equals what they add up to. Use \`book.${kind}s\`.`)];
  });
}

export function draftEntry(input: EntryInput, chart: Chart): Drafted {
  const problems = headerProblems("key", input.key, input.date);
  if (typeof input.description !== "string" || !input.description.trim()) {
    problems.push(problem("description", "invalid_description", "`description` must say what this entry is for."));
  }
  const lines = input.lines.map((line, i): Line => {
    const read = (field: "debit" | "credit" | "foreign", decimals = chart.decimals): bigint | undefined => {
      const amount: unknown = Reflect.get(line, field);
      if (amount === undefined) return undefined;
      const parsed = parseMoney(amount, decimals);
      if (parsed.ok) return parsed.value;
      problems.push(problem(`lines[${i}].${field}`, "invalid_amount", `\`${field}\` ${parsed.message}`));
      return 0n;
    };
    const currency = chart.accounts.get(line.account)?.currency;
    const foreign = read("foreign", currency === undefined ? undefined : decimalsOf(currency));
    return { account: line.account, debit: read("debit") ?? 0n, credit: read("credit") ?? 0n, ...(foreign === undefined ? {} : { foreign }) };
  });
  // Amounts that could not be read would only repeat themselves as line faults.
  if (problems.length === 0) problems.push(...lineProblems(lines, chart), ...keptProblems(lines));
  if (problems.length > 0) return { ok: false, problems };
  const { key, date, description, evidence } = input;
  return { ok: true, draft: { key: `entry:${key}`, date, description, event: null, eventId: null, lines, evidence } };
}

export function draftEvent(name: string, recipe: EventRecipe, input: object, chart: Chart): Drafted {
  const sent = new Map<string, unknown>(Object.entries(input).filter(([, value]) => value !== undefined));
  const id = sent.get("id");
  const date = sent.get("date");
  const problems = headerProblems("id", id, date);
  const values: Record<string, bigint | string | undefined> = {};

  for (const [field, kind] of Object.entries(recipe.fields)) {
    const value = sent.get(field);
    if (value === undefined && kind.endsWith("?")) {
      values[field] = kind === "money?" ? 0n : undefined;
    } else if (value === undefined) {
      problems.push(problem(field, "required", `\`${field}\` is required.`));
    } else if (kind === "money" || kind === "money?") {
      const parsed = parseMoney(value, chart.decimals);
      if (!parsed.ok) problems.push(problem(field, "invalid_amount", `\`${field}\` ${parsed.message}`));
      else if (kind === "money" && parsed.value === 0n) {
        problems.push(problem(field, "zero_amount", `\`${field}\` is zero, so no money moved and there is nothing to record.`));
      } else values[field] = parsed.value;
    } else if (typeof value !== "string" || !value.trim()) {
      problems.push(problem(field, "invalid_text", `\`${field}\` must be text.`));
    } else {
      values[field] = value;
      if (kind === "expense" && chart.accounts.get(value)?.type !== "expense") {
        const expenses = [...chart.accounts.values()].filter((a) => a.type === "expense").map((a) => a.id);
        const near = closest(value, expenses);
        const choices = near.length || !expenses.length ? "" : ` Choose one of ${expenses.map((id) => `"${id}"`).join(", ")}, or add your own.`;
        problems.push(problem(field, "not_an_expense", `"${value}" is not an expense account in this book.${choices}`, near));
      }
    }
  }
  const known = ["id", "date", "evidence", ...Object.keys(recipe.fields)];
  for (const field of sent.keys()) {
    if (!known.includes(field)) {
      problems.push(problem(field, "unknown_field", `"${name}" does not take \`${field}\`.`, closest(field, known)));
    }
  }
  if (problems.length > 0 || typeof id !== "string" || typeof date !== "string") return { ok: false, problems };

  const checked = { ...values, id, date };
  const refusal = recipe.check?.(checked);
  if (refusal) return { ok: false, problems: [problem(refusal.field, "invalid_event", refusal.message)] };

  const entry = recipe.entry(checked);
  const lines = entry.lines.filter((line) => line.debit !== 0n || line.credit !== 0n);
  const faults = [...lineProblems(lines, chart), ...keptProblems(lines)];
  if (faults.length > 0) return { ok: false, problems: faults };
  return {
    ok: true,
    draft: { key: `event:${name}:${id}`, date, description: entry.description, event: name, eventId: id, lines, evidence: evidenceOf(sent.get("evidence")) },
  };
}

/** What an event cites, checked in full when it is written. */
const evidenceOf = (value: unknown): readonly Cite[] | undefined => (Array.isArray(value) ? value : value === undefined ? undefined : [String(value)]);

/** Lines in a form two entries can be compared by, whatever their order. */
export const lineSet = (lines: readonly Line[]): string =>
  lines.map((l) => `${l.account} ${l.debit} ${l.credit} ${l.foreign ?? ""}`).sort().join("\n");

/** An entry for something the ledger knows how to record itself. */
export function draftLines(what: { id: string; date: string; event: string; description: string; evidence?: readonly Cite[] | undefined }, lines: Line[], chart: Chart): Drafted {
  const { id, date, event, description, evidence } = what;
  const problems = headerProblems("id", id, date);
  if (problems.length === 0) problems.push(...lineProblems(lines, chart), ...keptProblems(lines));
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, draft: { key: `event:${event}:${id}`, date, description, event, eventId: id, lines, evidence } };
}
