/**
 * Books from one JSON file: statements, documents, and the entries that
 * explain them. It is how an agent, or a person, keeps books without writing
 * code. Everything in it is tried and each part answers for itself, so one
 * run says everything to fix. Applying the file again writes only what is new.
 */
import type { BillLine, InvoiceLine, Party, TaxDue } from "./documents.ts";
import type { EntryInput } from "./entry.ts";
import { problem } from "./entry.ts";
import { closest, LedgerError, type Problem } from "./errors.ts";
import type { Cite, EvidenceKind, Finding, NewEvidence, NewStatement, StatementLine } from "./evidence.ts";
import type { Book, Recorded } from "./ledger.ts";
import { decimalsOf, formatMoney, parseMoney } from "./money.ts";
import type { Account, AccountType, Events } from "./recipe.ts";

export interface Outcome {
  /** Where in the file: `entries[3]`. */
  at: string;
  /** What it is: `bill SD-7840`. */
  what: string;
  /** `same` was already in the books. */
  result: "written" | "same" | "refused";
  problems: readonly Problem[];
  attention: readonly Finding[];
}

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads one object of the file, noting every field that is missing, mistyped or unknown. */
class Reader {
  readonly #fields: Fields;
  readonly #path: string;
  readonly #problems: Problem[];
  readonly #known = new Set<string>();

  constructor(value: unknown, path: string, problems: Problem[]) {
    this.#fields = isFields(value) ? value : {};
    this.#path = path;
    this.#problems = problems;
    if (!isFields(value)) problems.push(problem(path || "file", "invalid", `${path ? `\`${path}\`` : "This"} must be an object.`));
  }

  #at = (name: string): string => (this.#path ? `${this.#path}.${name}` : name);

  #read(name: string): unknown {
    this.#known.add(name);
    const value = this.#fields[name];
    return value === null ? undefined : value;
  }

  text(name: string): string {
    const value = this.#read(name);
    if (typeof value === "string") return value;
    const hint = typeof value === "number" ? ` Write it in quotes: "${value}".` : "";
    this.#problems.push(problem(this.#at(name), value === undefined ? "required" : "invalid_text", `\`${name}\` ${value === undefined ? "is required" : "must be text"}.${hint}`));
    return "";
  }

  /** An object holding `name` when the file does, to spread into an input. */
  maybe<K extends string>(...names: K[]): { [N in K]?: string } {
    const out: { [N in K]?: string } = {};
    for (const name of names) if (this.#read(name) !== undefined) out[name] = this.text(name);
    return out;
  }

  flag<K extends string>(name: K): { [N in K]?: boolean } {
    const value = this.#read(name);
    const out: { [N in K]?: boolean } = {};
    if (typeof value === "boolean") out[name] = value;
    else if (value !== undefined) this.#problems.push(problem(this.#at(name), "invalid_flag", `\`${name}\` must be true or false.`));
    return out;
  }

  one<const T extends string>(name: string, choices: readonly T[]): T | undefined {
    const value = this.#read(name);
    const found = choices.find((choice) => choice === value);
    if (found === undefined) this.#problems.push(problem(this.#at(name), "invalid_choice", `\`${name}\` must be one of ${choices.map((c) => `"${c}"`).join(", ")}.`, closest(String(value ?? ""), choices)));
    return found;
  }

  each<T>(name: string, read: (item: unknown, path: string) => T): T[] {
    const value = this.#read(name);
    if (Array.isArray(value)) return value.map((item: unknown, i) => read(item, `${this.#at(name)}[${i}]`));
    this.#problems.push(problem(this.#at(name), "required", `\`${name}\` must be a list.`));
    return [];
  }

  has(name: string): boolean {
    return this.#read(name) !== undefined;
  }

  /** An object of texts by names of the writer's own, such as rates by currency. */
  texts(name: string): Record<string, string> {
    const value = this.#read(name);
    const out: Record<string, string> = {};
    if (!isFields(value)) this.#problems.push(problem(this.#at(name), "required", `\`${name}\` must be an object.`));
    else {
      for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string") out[key] = item;
        else this.#problems.push(problem(`${this.#at(name)}.${key}`, "invalid_text", `\`${key}\` must be text, in quotes.`));
      }
    }
    return out;
  }

  object(name: string): Reader {
    return new Reader(this.#read(name), this.#at(name), this.#problems);
  }

  /** Call last: a field nobody asked for is a slip, and says so. */
  done(): void {
    for (const name of Object.keys(this.#fields)) {
      if (!this.#known.has(name)) this.#problems.push(problem(this.#at(name), "unknown_field", `\`${name}\` means nothing here.`, closest(name, this.#known)));
    }
  }
}

function read<T>(value: unknown, build: (from: Reader, problems: Problem[]) => T): T {
  const problems: Problem[] = [];
  const reader = new Reader(value, "", problems);
  const built = build(reader, problems);
  reader.done();
  if (problems.length > 0) throw new LedgerError("invalid", problems);
  return built;
}

function nested<T>(problems: Problem[], build: (from: Reader) => T): (value: unknown, path: string) => T {
  return (value, path) => {
    const reader = new Reader(value, path, problems);
    const built = build(reader);
    reader.done();
    return built;
  };
}

const asText = (problems: Problem[]) => (value: unknown, path: string): string => {
  if (typeof value !== "string") problems.push(problem(path, "invalid_text", `\`${path}\` must be text, in quotes.`));
  return typeof value === "string" ? value : "";
};

function evidence(from: Reader, problems: Problem[]): { evidence?: Cite[] } {
  if (!from.has("evidence")) return {};
  return {
    evidence: from.each("evidence", (item, path): Cite =>
      typeof item === "string" ? item : nested(problems, (f) => ({ id: f.text("id"), amount: f.text("amount") }))(item, path),
    ),
  };
}

const TYPES: readonly AccountType[] = ["asset", "liability", "equity", "income", "expense"];
const KINDS: readonly EvidenceKind[] = ["invoice", "bill", "receipt", "payslip", "credit_note", "other"];
const TAX_DUE: readonly TaxDue[] = ["on_invoice", "on_payment"];

const readAccount = (value: unknown): Account =>
  read(value, (f, problems) => {
    const account = { id: f.text("id"), code: f.text("code"), name: f.text("name"), type: f.one("type", TYPES) ?? "asset", ...f.maybe("currency"), ...f.flag("statements") };
    if ((account.type === "asset" || account.type === "liability") && account.statements === undefined) {
      problems.push(problem("statements", "required", "`statements` must say whether someone sends statements of it, as a bank does: true or false."));
    }
    return account;
  });

const readStatement = (value: unknown): NewStatement =>
  read(value, (f, problems) => {
    const head = { id: f.text("id"), account: f.text("account"), from: f.text("from"), to: f.text("to"), ...f.maybe("opening", "closing", "file", "source") };
    if (f.has("columns")) {
      const c = f.object("columns");
      const columns = { date: c.text("date"), description: c.text("description"), ...c.maybe("in", "out", "amount", "balance", "dates") };
      c.done();
      return { ...head, columns };
    }
    if (!f.has("lines")) return head;
    return {
      ...head,
      lines: f.each("lines", nested(problems, (l): StatementLine => ({ date: l.text("date"), description: l.text("description"), ...l.maybe("in", "out", "balance") }))),
    };
  });

const readDocument = (value: unknown): NewEvidence =>
  read(value, (f, problems) => ({
    id: f.text("id"),
    kind: f.one("kind", KINDS) ?? "other",
    date: f.text("date"),
    ...f.maybe("file", "source", "number", "party", "total", "currency", "description"),
    ...(f.has("lines") ? { lines: f.each("lines", asText(problems)) } : {}),
  }));

const WHAT = [
  "entry", "invoice", "bill", "invoice_payment", "bill_payment", "invoice_refund", "bill_refund", "invoice_credit", "bill_credit",
  "invoice_write_off", "invoice_tax_due", "bill_tax_due", "payroll", "transfer", "revaluation", "reversal",
] as const;

/** Pay, from the figures a payslip or payroll report prints, to the entry it makes. */
async function payroll(book: Book<Events>, pay: Payroll): Promise<Recorded> {
  const decimals = decimalsOf((await book.summary()).currency);
  const problems: Problem[] = [];
  const amount = (path: string, value: string | undefined): bigint => {
    const parsed = value === undefined ? { ok: true as const, value: 0n } : parseMoney(value, decimals);
    if (parsed.ok) return parsed.value;
    problems.push(problem(path, "invalid_amount", `\`${path}\` ${parsed.message}`));
    return 0n;
  };
  const [gross, net] = [amount("gross", pay.gross), amount("net", pay.net)];
  const share = (side: "withheld" | "employer") => ({ pension: amount(`${side}.pension`, pay[side].pension), security: amount(`${side}.social_security`, pay[side].social_security) });
  const [withheld, employer, tax] = [share("withheld"), share("employer"), amount("withheld.tax", pay.withheld.tax)];
  const show = (value: bigint) => formatMoney(value, decimals);
  const kept = withheld.pension + withheld.security + tax;
  if (problems.length === 0 && gross - kept !== net) {
    problems.push(problem("net", "does_not_add_up", `Gross pay of ${show(gross)} less ${show(kept)} withheld is ${show(gross - kept)}, not ${show(net)}. Give each figure as the payslip prints it.`));
  }
  if (problems.length > 0) throw new LedgerError("invalid", problems);
  const sides: [string, "debit" | "credit", bigint][] = [
    ["wages", "debit", gross],
    ["payroll_contributions", "debit", employer.pension + employer.security],
    ["pension_payable", "credit", withheld.pension + employer.pension],
    ["social_security_payable", "credit", withheld.security + employer.security],
    ["payroll_tax_payable", "credit", tax],
    [pay.account ?? "bank", "credit", net],
  ];
  const lines = sides.filter(([, , value]) => value !== 0n).map(([account, side, value]) => (side === "debit" ? { account, debit: show(value) } : { account, credit: show(value) }));
  return book.post({ key: pay.id, date: pay.date, description: pay.description, lines, ...(pay.evidence ? { evidence: pay.evidence } : {}) });
}

interface Payroll {
  id: string;
  date: string;
  description: string;
  gross: string;
  net: string;
  withheld: { pension?: string; social_security?: string; tax?: string };
  employer: { pension?: string; social_security?: string };
  /** Where the net pay comes from. The default is the bank. */
  account?: string;
  evidence?: Cite[];
}

/** What an item of `entries` is and how to write it. */
function plan(book: Book<Events>, value: unknown): () => Promise<Recorded> {
  return read(value, (f, problems): (() => Promise<Recorded>) => {
    const type = f.one("type", WHAT);
    const cited = () => evidence(f, problems);
    const side = (name: string) => {
      const from = f.object(name);
      const built = { account: from.text("account"), amount: from.text("amount") };
      from.done();
      return built;
    };
    const party = (name: string): Party => {
      const from = f.object(name);
      const built = { id: from.text("id"), name: from.text("name") };
      from.done();
      return built;
    };
    const taxed = () => {
      const due = f.has("taxDue") ? f.one("taxDue", TAX_DUE) : undefined;
      return due === undefined ? {} : { taxDue: due };
    };
    const sold = () => f.each("lines", nested(problems, (l): InvoiceLine => ({ net: l.text("net"), ...l.maybe("tax", "account") })));
    const bought = () => f.each("lines", nested(problems, (l): BillLine => ({ net: l.text("net"), account: l.text("account"), ...l.maybe("tax"), ...l.flag("claimTax") })));
    const payment = () => ({ id: f.text("id"), date: f.text("date"), amount: f.text("amount"), ...f.maybe("account", "rate", "bookAmount", "fee", "feeAccount"), ...cited() });
    switch (type) {
      case "entry": {
        const lines = f.each("lines", nested(problems, (l): EntryInput["lines"][number] => {
          const account = l.text("account");
          const foreign = l.maybe("foreign");
          return l.has("credit") && !l.has("debit") ? { account, credit: l.text("credit"), ...foreign } : { account, debit: l.text("debit"), ...foreign };
        }));
        const input: EntryInput = { key: f.text("id"), date: f.text("date"), description: f.text("description"), lines, ...cited() };
        return () => book.post(input);
      }
      case "invoice": {
        const input = { id: f.text("id"), date: f.text("date"), due: f.text("due"), customer: party("customer"), lines: sold(), ...taxed(), ...f.maybe("currency", "rate"), ...cited() };
        return () => book.invoices.create(input);
      }
      case "bill": {
        const input = { id: f.text("id"), date: f.text("date"), due: f.text("due"), supplier: party("supplier"), lines: bought(), ...taxed(), ...f.maybe("currency", "rate"), ...cited() };
        return () => book.bills.create(input);
      }
      case "invoice_payment": {
        const [invoice, input] = [f.text("invoice"), payment()];
        return () => book.invoices.pay(invoice, input);
      }
      case "bill_payment": {
        const [bill, input] = [f.text("bill"), payment()];
        return () => book.bills.pay(bill, input);
      }
      case "invoice_refund": {
        const [invoice, input] = [f.text("invoice"), payment()];
        return () => book.invoices.refund(invoice, input);
      }
      case "bill_refund": {
        const [bill, input] = [f.text("bill"), payment()];
        return () => book.bills.refund(bill, input);
      }
      case "invoice_write_off": {
        const [invoice, input] = [f.text("invoice"), { id: f.text("id"), date: f.text("date"), reason: f.text("reason"), ...cited() }];
        return () => book.invoices.writeOff(invoice, input);
      }
      case "invoice_tax_due": {
        const [invoice, input] = [f.text("invoice"), { id: f.text("id"), date: f.text("date"), ...cited() }];
        return () => book.invoices.makeTaxDue(invoice, input);
      }
      case "bill_tax_due": {
        const [bill, input] = [f.text("bill"), { id: f.text("id"), date: f.text("date"), ...cited() }];
        return () => book.bills.makeTaxDue(bill, input);
      }
      case "payroll": {
        const [withheld, employer] = [f.object("withheld"), f.object("employer")];
        const input: Payroll = {
          id: f.text("id"), date: f.text("date"), description: f.text("description"), gross: f.text("gross"), net: f.text("net"),
          withheld: withheld.maybe("pension", "social_security", "tax"), employer: employer.maybe("pension", "social_security"), ...f.maybe("account"), ...cited(),
        };
        withheld.done();
        employer.done();
        return () => payroll(book, input);
      }
      case "revaluation": {
        const date = f.text("date");
        const rates = f.texts("rates");
        return async () => ({ entryId: "", created: (await book.revalue({ date, rates })).created });
      }
      case "invoice_credit": {
        const [invoice, input] = [f.text("invoice"), { id: f.text("id"), date: f.text("date"), lines: sold(), ...cited() }];
        return () => book.invoices.credit(invoice, input);
      }
      case "bill_credit": {
        const [bill, input] = [f.text("bill"), { id: f.text("id"), date: f.text("date"), lines: bought(), ...cited() }];
        return () => book.bills.credit(bill, input);
      }
      case "transfer": {
        const input = { id: f.text("id"), date: f.text("date"), from: side("from"), to: side("to"), ...f.maybe("bookAmount"), ...cited() };
        return () => book.transfer(input);
      }
      case "reversal": {
        const [entry, options] = [f.text("entry"), { reason: f.text("reason"), ...f.maybe("date") }];
        return () => book.reverse(entry, options);
      }
      case undefined:
        return async () => ({ entryId: "", created: false });
    }
  });
}

const PARTS = ["accounts", "statements", "documents", "entries"] as const;

/** Applies a file's accounts, statements, documents and entries, in that order. */
export async function applyBatch(book: Book<Events>, file: unknown): Promise<Outcome[]> {
  if (!isFields(file)) throw new LedgerError("invalid", [problem("file", "invalid", "The file must hold one JSON object.")]);
  for (const name of Object.keys(file)) {
    if (name !== "book" && !PARTS.some((part) => part === name)) {
      throw new LedgerError("invalid", [problem(name, "unknown_field", `The file has no part called "${name}". Its parts are "book", ${PARTS.map((p) => `"${p}"`).join(", ")}.`, closest(name, PARTS))]);
    }
  }
  const outcomes: Outcome[] = [];
  const part = async (name: (typeof PARTS)[number], write: (item: unknown) => Promise<{ created: boolean; attention: readonly Finding[] }>) => {
    const items: unknown = file[name] ?? [];
    if (!Array.isArray(items)) throw new LedgerError("invalid", [problem(name, "invalid", `\`${name}\` must be a list.`)]);
    for (const [i, item] of items.entries()) {
      const field = (key: string): string => (isFields(item) && typeof item[key] === "string" ? item[key] : "");
      const what = [name === "entries" ? field("type").replace("_", " ") || "entry" : name.slice(0, -1), field("id") || field("entry")].filter(Boolean).join(" ");
      const about = { at: `${name}[${i}]`, what };
      try {
        const { created, attention } = await write(item);
        outcomes.push({ ...about, result: created ? "written" : "same", problems: [], attention });
      } catch (error) {
        if (!(error instanceof LedgerError)) throw error;
        // Applied before and reversed since: the file still says what happened, and it is done.
        if (error.problems.length === 1 && error.problems[0]?.code === "reversed") {
          outcomes.push({ ...about, result: "same", problems: [], attention: [] });
          continue;
        }
        outcomes.push({ ...about, result: "refused", problems: error.problems, attention: [] });
      }
    }
  };
  const before = new Set((await book.accounts()).map((account) => account.id));
  await part("accounts", async (item) => {
    const account = readAccount(item);
    await book.addAccount(account);
    return { created: !before.has(account.id), attention: [] };
  });
  await part("statements", async (item) => {
    const { created, findings } = await book.evidence.addStatement(readStatement(item));
    return { created, attention: findings };
  });
  await part("documents", async (item) => {
    const { created, findings } = await book.evidence.addDocument(readDocument(item));
    return { created, attention: findings };
  });
  await part("entries", async (item) => {
    const { created, attention = [] } = await plan(book, item)();
    return { created, attention };
  });
  return outcomes;
}
