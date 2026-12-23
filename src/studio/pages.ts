/** The studio's pages. Each reads through the same public API your app uses. */
import type { Db } from "../db.ts";
import { LedgerError } from "../errors.ts";
import type { Check } from "../check.ts";
import type { EvidenceItem, Finding, StatementSummary } from "../evidence.ts";
import type { Buckets, DocumentStatus, Party } from "../documents.ts";
import { createLedger, type Book, type BookSummary, type Entry, type Ledger } from "../ledger.ts";
import type { Events } from "../recipe.ts";
import type { ReportLine } from "../reports.ts";
import type { DocumentKind } from "../trade.ts";
import { html, type Html } from "./html.ts";
import { parsePeriod, type Period } from "./period.ts";
import { STYLE } from "./style.ts";

export type Response =
  | { status: 200 | 400 | 404; body: string }
  | { status: 302; location: string };

const link = (...parts: string[]) => `/${parts.map(encodeURIComponent).join("/")}`;

/** "-1234.50" as an accountant writes it: "(1,234.50)". */
export function figure(amount: string): string {
  const [whole = "", fraction] = amount.replace("-", "").split(".");
  const text = whole.replace(/\B(?=(\d{3})+$)/g, ",") + (fraction === undefined ? "" : `.${fraction}`);
  return amount.startsWith("-") ? `(${text})` : text;
}

const page = (title: string, header: Html, main: Html): string =>
  `<!doctype html>${
    html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>`.text + STYLE
  }</style></head><body>${html`<header>${header}</header><main>${main}</main></body></html>`.text}`;

const message = (status: 400 | 404, title: string, detail: string): Response => ({
  status,
  body: page(title, html`<div class="top"><a href="/">All books</a></div><h1>${title}</h1>`, html`<p>${detail}</p>`),
});

export async function respond(db: Db, address: URL): Promise<Response> {
  const ledger = createLedger({ db, pack: { accounts: [], events: {} } });
  try {
    const [bookId, section, item, ...rest] = address.pathname.split("/").slice(1).map(decodeURIComponent);
    if (!bookId) return await index(ledger, address);
    if (rest.length > 0) return message(404, "Page not found", "There is nothing at this address.");
    const book = ledger.book(bookId);
    return await bookPage(book, await book.summary(), section ?? "", item, address);
  } catch (error) {
    if (error instanceof LedgerError) return message(error.code === "not_found" ? 404 : 400, "That did not work", error.message);
    if (error instanceof URIError) return message(400, "That did not work", "The address is not valid.");
    throw error;
  }
}

async function index(ledger: Ledger<Events>, address: URL): Promise<Response> {
  const search = address.searchParams.get("q")?.trim() ?? "";
  const after = address.searchParams.get("after");
  const { books, nextCursor } = await ledger.books({ ...(search ? { search } : {}), ...(after === null ? {} : { cursor: after }) });
  const [only] = books;
  // With one book there is nothing to choose, unless the list was asked for.
  if (only && books.length === 1 && address.search === "") return { status: 302, location: link(only.id) };
  const list = books.length
    ? html`<table><thead><tr><th>Book</th><th>Id</th><th>Currency</th><th>Closed through</th></tr></thead>
        <tbody class="lined">${books.map(
          (b) => html`<tr><td><a href="${link(b.id)}">${b.name}</a></td><td class="soft">${b.id}</td><td>${b.currency}</td><td class="d">${b.closedThrough ?? "—"}</td></tr>`,
        )}</tbody></table>`
    : search
      ? html`<p>No book has “${search}” in its name or id.</p>`
      : html`<p>No books yet. Open one for each business in your app:</p>
          <pre>await ledger.openBook({ id: "your-customer-id", name: "Their business", currency: "MYR" });</pre>`;
  const more = nextCursor !== null && html`<p class="more"><a href="/?${new URLSearchParams({ ...(search ? { q: search } : {}), after: nextCursor }).toString()}">More books →</a></p>`;
  const form = (books.length > 0 || search) && html`<form><input name="q" type="search" value="${search}" placeholder="Name or id" aria-label="Find a book"><button>Find</button></form>`;
  return { status: 200, body: page("Books", html`<h1>Books</h1>`, html`${form}<div class="scroll">${list}</div>${more}`) };
}

async function bookPage(book: Book<Events>, summary: BookSummary, section: string, item: string | undefined, address: URL): Promise<Response> {
  const latest = await book.latestDate();
  const key = address.searchParams.get("period") ?? latest?.slice(0, 7) ?? "";
  const period = latest === null ? null : parsePeriod(key);
  if (latest === null) return { status: 200, body: frame(summary, null, "", "No entries yet", emptyBook(summary)) };
  if (!period) return message(400, "Unknown period", "A period is a month such as 2026-12, or a year such as 2026.");

  const after = address.searchParams.get("after") ?? undefined;
  const show = (title: string, main: Html): Response => ({ status: 200, body: frame(summary, period, section, title, main) });
  if (section === "" && item === undefined) return show(period.label, await reports(book, summary, period));
  if (section === "journal" && item === undefined) return show(`Journal, ${period.label}`, await journal(book, summary, period, after));
  if (section === "trial-balance" && item === undefined) return show(`Trial balance at ${period.to}`, await trial(book, summary, period));
  if (section === "owed" && item === undefined) return show(`Who owes what at ${period.to}`, await owedPage(book, summary, period));
  if (section === "evidence" && item === undefined) return show(`Evidence at ${period.to}`, await evidencePage(book, summary, period));
  if (section === "statement" && item !== undefined) {
    const statement = (await book.evidence.statements()).find((s) => s.id === item);
    if (!statement) return message(404, "Statement not found", "This book has no such statement.");
    const { items, nextCursor } = await book.evidence.list({ statement: item, limit: 200, ...(after === undefined ? {} : { cursor: after }) });
    return show(`Statement ${item}`, statementPage(statement, items, nextCursor, summary, period));
  }
  if (section === "seen" && item !== undefined) {
    const found = await book.evidence.get(item);
    return found ? show(found.number ?? found.id, seenPage(found, summary, period)) : message(404, "Evidence not found", "This book has no such statement line or document.");
  }
  if ((section === "customer" || section === "supplier") && item !== undefined) {
    const page = await documentsOf(book, section, item, after);
    const name = page.items[0]?.party.name;
    return name === undefined ? message(404, "Nobody found", `This book has no ${section} "${item}".`) : show(name, partyPage(page, summary, period, section));
  }
  if ((section === "invoice" || section === "bill") && item !== undefined) {
    const found = await documentOf(book, section, item);
    const title = `${section === "invoice" ? "Invoice" : "Bill"} ${item}`;
    return found ? show(title, documentPage(found, summary, period)) : message(404, `${title} not found`, `This book has no such ${section}.`);
  }
  if (section === "account" && item !== undefined) {
    const history = await book.history(item, { from: period.from, to: period.to, limit: 100, ...(after === undefined ? {} : { cursor: after }) });
    return show(`${history.account.name}, ${period.label}`, accountPage(history, summary, period, after !== undefined));
  }
  if (section === "entry" && item !== undefined) {
    const entry = await book.entry(item);
    return entry ? show(entry.description, entryPage(entry, summary, period)) : message(404, "Entry not found", "This book has no such entry.");
  }
  return message(404, "Page not found", "There is nothing at this address.");
}

function frame(book: BookSummary, period: Period | null, section: string, title: string, main: Html): string {
  const tab = (name: string, label: string) =>
    period && html`<a href="${link(book.id, ...(name ? [name] : []))}?period=${period.key}"${section === name && html` aria-current="page"`}>${label}</a>`;
  // What is not about a period leads back to the reports.
  const dated = ["", "journal", "trial-balance", "owed", "evidence", "account"].includes(section);
  const at = (key: string, label: string) => html`<a href="${dated ? "" : link(book.id)}?period=${key}">${label}</a>`;
  const year = period?.key.slice(0, 4) ?? "";
  const nav =
    period &&
    html`<nav aria-label="Book"><div>${tab("", "Reports")}${tab("journal", "Journal")}${tab("trial-balance", "Trial balance")}${tab("owed", "Who owes what")}${tab("evidence", "Evidence")}</div>
      <div class="soft">${at(period.previous, `← ${parsePeriod(period.previous)?.label ?? ""}`)}${
        period.key === year ? at(`${year}-12`, "By month") : at(year, `All of ${year}`)
      }${at(period.next, `${parsePeriod(period.next)?.label ?? ""} →`)}</div></nav>`;
  return page(
    `${title} · ${book.name}`,
    html`<div class="top"><span><a href="/?q=">All books</a> / <a href="${link(book.id)}">${book.name}</a></span>
      <span>${book.currency}${book.closedThrough !== null && ` · closed through ${book.closedThrough}`}</span></div><h1>${title}</h1>${nav}`,
    main,
  );
}

const emptyBook = (book: BookSummary) => html`<p>Record something from your app and its reports appear here:</p>
<pre>const book = ledger.book(${JSON.stringify(book.id)});
await book.record("order.paid", { id: order.id, date: "2026-12-23", total: "120.00" });</pre>`;

const accountLink = (book: BookSummary, account: string, name: string, period: Period) =>
  html`<a href="${link(book.id, "account", account)}?period=${period.key}">${name}</a>`;

async function reports(book: Book<Events>, summary: BookSummary, period: Period): Promise<Html> {
  const before = parsePeriod(period.previous);
  const [now, was, sheet] = [
    await book.profitAndLoss(period),
    before && (await book.profitAndLoss(before)),
    await book.balanceSheet({ asOf: period.to }),
  ];
  const rows = (lines: readonly ReportLine[], old: readonly ReportLine[]) => {
    const all = new Map([...old, ...lines].map((l) => [l.account, l]));
    const amount = (from: readonly ReportLine[], account: string) => figureOrDash(from.find((l) => l.account === account)?.amount);
    return [...all.values()]
      .sort((a, b) => (a.code < b.code ? -1 : 1))
      .map(
        (l) => html`<tr><td>${accountLink(summary, l.account, l.name, period)}</td><td class="n">${amount(lines, l.account)}</td><td class="n was">${amount(old, l.account)}</td></tr>`,
      );
  };
  const total = (label: string, amount: string, old: string | undefined) =>
    html`<tr class="total"><td>${label}</td><td class="n"><span>${figure(amount)}</span></td><td class="n was"><span>${figureOrDash(old)}</span></td></tr>`;
  const group = (label: string, columns: number) => html`<tr class="group"><th colspan="${columns}" scope="rowgroup">${label}</th></tr>`;
  const plain = (lines: readonly ReportLine[]) =>
    lines.map((l) => html`<tr><td>${accountLink(summary, l.account, l.name, period)}</td><td class="n">${figure(l.amount)}</td></tr>`);
  const sum = (label: string, amount: string) => html`<tr class="total"><td>${label}</td><td class="n"><span>${figure(amount)}</span></td></tr>`;

  return html`<h2>Profit and loss</h2><div class="scroll"><table>
    <thead><tr><th></th><th class="n">${period.label}</th><th class="n">${before?.label}</th></tr></thead><tbody>
    ${group("Income", 3)}${rows(now.income, was?.income ?? [])}${total("Total income", now.totalIncome, was?.totalIncome)}
    ${group("Expenses", 3)}${rows(now.expenses, was?.expenses ?? [])}${total("Total expenses", now.totalExpenses, was?.totalExpenses)}
    <tr class="grand"><td>${now.profit.startsWith("-") ? "Loss" : "Profit"}</td><td class="n"><span>${figure(now.profit)}</span></td><td class="n was"><span>${figureOrDash(was?.profit)}</span></td></tr>
    </tbody></table></div>
    <h2>Balance sheet at ${period.to}</h2><div class="scroll"><table><tbody>
    ${group("What the business owns", 2)}${plain(sheet.assets)}
    <tr class="grand"><td>Total assets</td><td class="n"><span>${figure(sheet.totalAssets)}</span></td></tr>
    ${group("What it owes", 2)}${plain(sheet.liabilities)}${sum("Total liabilities", sheet.totalLiabilities)}
    ${group("What belongs to the owner", 2)}${plain(sheet.equity)}
    <tr><td>Profit kept in the business</td><td class="n">${figure(sheet.retainedEarnings)}</td></tr>${sum("Total equity", sheet.totalEquity)}
    <tr class="grand"><td>Total liabilities and equity</td><td class="n"><span>${figure(sheet.totalLiabilitiesAndEquity)}</span></td></tr>
    </tbody></table></div>`;
}

const figureOrDash = (amount: string | null | undefined) => (amount === null || amount === undefined ? "—" : figure(amount));
const figureOrBlank = (amount: string | null) => (amount === null ? "" : figure(amount));

const moreLink = (cursor: string | null, period: Period) =>
  cursor !== null && html`<p class="more"><a href="?${new URLSearchParams({ period: period.key, after: cursor }).toString()}">More →</a></p>`;

const entryLink = (book: BookSummary, id: string, label: string, period: Period) =>
  html`<a href="${link(book.id, "entry", id)}?period=${period.key}">${label}</a>`;

async function journal(book: Book<Events>, summary: BookSummary, period: Period, after: string | undefined): Promise<Html> {
  const { entries, nextCursor } = await book.entries({ from: period.from, to: period.to, limit: 100, ...(after === undefined ? {} : { cursor: after }) });
  if (entries.length === 0) return html`<p>Nothing was recorded in ${period.label}.</p>`;
  return html`<div class="scroll"><table><thead><tr><th>Date</th><th>Entry</th><th class="n">Debit</th><th class="n">Credit</th></tr></thead>
    ${entries.map(
      (e) => html`<tbody class="lined"><tr><td class="d">${e.date}</td><td>${entryLink(summary, e.id, e.description, period)}${e.reversedBy !== null && html` <span class="soft">(reversed)</span>`}</td><td></td><td></td></tr></tbody>
        <tbody>${e.lines.map((l) => html`<tr><td></td><td class="soft">${accountLink(summary, l.account, l.name, period)}</td><td class="n">${figureOrBlank(l.debit)}</td><td class="n">${figureOrBlank(l.credit)}</td></tr>`)}</tbody>`,
    )}</table></div>${moreLink(nextCursor, period)}`;
}

async function trial(book: Book<Events>, summary: BookSummary, period: Period): Promise<Html> {
  const { rows, totalDebit, totalCredit } = await book.trialBalance({ asOf: period.to });
  return html`<div class="scroll"><table><thead><tr><th>Code</th><th>Account</th><th class="n">Debit</th><th class="n">Credit</th></tr></thead><tbody>
    ${rows.map((r) => html`<tr><td class="d soft">${r.code}</td><td>${accountLink(summary, r.account, r.name, period)}</td><td class="n">${figureOrBlank(r.debit)}</td><td class="n">${figureOrBlank(r.credit)}</td></tr>`)}
    <tr class="grand"><td></td><td>Total</td><td class="n"><span>${figure(totalDebit)}</span></td><td class="n"><span>${figure(totalCredit)}</span></td></tr></tbody></table></div>`;
}

function accountPage(history: Awaited<ReturnType<Book<Events>["history"]>>, book: BookSummary, period: Period, later: boolean): Html {
  const { account, opening, lines, closing, foreign, nextCursor } = history;
  // An account in another currency shows its own balance beside the book's.
  const own = (amount: string | undefined) => foreign && html`<td class="n">${amount === undefined ? "" : figure(amount)}</td>`;
  const balance = (label: string, amount: string, inOwn: string | undefined) =>
    html`<tr class="total"><td></td><td>${label}</td>${foreign && html`<td></td>`}${own(inOwn)}<td></td><td></td><td class="n">${figure(amount)}</td></tr>`;
  return html`<p class="soft">${account.code} · ${account.type} · called <code>${account.id}</code> in your code</p>
    <div class="scroll"><table><thead><tr><th>Date</th><th>Entry</th>${foreign && html`<th class="n">${foreign.currency}</th><th class="n">${foreign.currency} balance</th>`}<th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr></thead><tbody>
    ${!later && balance("Opening balance", opening, foreign?.opening)}
    ${lines.map((l) => html`<tr><td class="d">${l.date}</td><td>${entryLink(book, l.entryId, l.description, period)}</td>${own(l.foreign?.amount)}${own(l.foreign?.balance)}<td class="n">${figureOrBlank(l.debit)}</td><td class="n">${figureOrBlank(l.credit)}</td><td class="n">${figure(l.balance)}</td></tr>`)}
    ${nextCursor === null && balance("Closing balance", closing, foreign?.closing)}</tbody></table></div>${moreLink(nextCursor, period)}`;
}

function entryPage(entry: Entry, book: BookSummary, period: Period): Html {
  return html`<p>${entry.date}${entry.event ? html` · from <code>${entry.event.name}</code> with your id <code>${entry.event.id}</code>` : entry.reverses === null && " · posted by hand"}</p>
    ${entry.document !== null && html`<p>Part of ${documentLink(book, entry.document.kind, entry.document.id, `${entry.document.kind} ${entry.document.id}`, period)}.</p>`}
    ${entry.reverses !== null && html`<p>Cancels ${entryLink(book, entry.reverses, "an earlier entry", period)}.</p>`}
    ${entry.reversedBy !== null && html`<p>Cancelled by ${entryLink(book, entry.reversedBy, "a later entry", period)}.</p>`}
    <div class="scroll"><table><thead><tr><th>Account</th><th class="n">Debit</th><th class="n">Credit</th></tr></thead><tbody>
    ${entry.lines.map((l) => html`<tr><td>${accountLink(book, l.account, l.name, period)}${l.foreign && html` <span class="soft">${l.foreign.currency} ${figure(l.foreign.amount)}</span>`}</td><td class="n">${figureOrBlank(l.debit)}</td><td class="n">${figureOrBlank(l.credit)}</td></tr>`)}</tbody></table></div>
    ${entry.evidence.length > 0 && html`<h2>What it rests on</h2><div class="scroll"><table><tbody>${entry.evidence.map((c) => html`<tr><td>${seenLink(book, c.id, c.id, period)}</td><td class="n">${c.currency === book.currency ? "" : `${c.currency} `}${figure(c.amount)}</td></tr>`)}</tbody></table></div>`}
    <p class="soft">Entry ${entry.id}</p>`;
}

const seenLink = (book: BookSummary, id: string, label: string, period: Period) => html`<a href="${link(book.id, "seen", id)}?period=${period.key}">${label}</a>`;

/** The one page a reviewer needs: what disagrees, what waits for them, and what has been seen. */
async function evidencePage(book: Book<Events>, summary: BookSummary, period: Period): Promise<Html> {
  const check = await book.check({ through: period.to });
  const statements = await book.evidence.statements({ to: period.to });
  const { counts } = check;
  if (counts.lines + counts.documents === 0 && check.attention.length === 0) {
    return html`<p>No statements or documents yet. Add a bank statement and the ledger checks every entry against it:</p>
      <pre>await book.evidence.addStatement({ id: "bank-${period.to.slice(0, 7)}", account: "bank", file: "statement.pdf", from: "…", to: "…" });</pre>`;
  }
  const findings = (title: string, list: readonly Finding[]) =>
    list.length > 0 &&
    html`<h2>${title} <span class="soft">${list.length}</span></h2><table><tbody class="lined">${list.map(
      (f) => html`<tr><td class="d">${f.date ?? ""}</td><td>${f.message}<br><span class="soft">${f.fix}</span></td>
        <td class="d">${f.entry !== undefined ? entryLink(summary, f.entry, "Entry", period) : f.evidence !== undefined && (statements.some((s) => s.id === f.evidence) ? html`<a href="${link(book.id, "statement", f.evidence)}?period=${period.key}">Statement</a>` : seenLink(summary, f.evidence, "Evidence", period))}</td></tr>`,
    )}</tbody></table>`;
  return html`<p>${verdict(check)}</p>
    <p class="soft">${counts.linesExplained} of ${counts.lines} statement lines and ${counts.documentsExplained} of ${counts.documents} documents are in the books.</p>
    ${findings("To fix", check.problems)}${findings("For a person to decide", check.attention)}
    ${statements.length > 0 && html`<h2>Statements</h2><div class="scroll"><table><thead><tr><th>Statement</th><th>Account</th><th>From</th><th>To</th><th class="n">Lines in the books</th><th class="n">Closes at</th></tr></thead><tbody>
      ${statements.map((s) => html`<tr><td><a href="${link(summary.id, "statement", s.id)}?period=${period.key}">${s.id}</a></td><td>${accountLink(summary, s.account, s.account, period)}</td><td class="d">${s.from}</td><td class="d">${s.to}</td><td class="n">${s.explained} of ${s.lines}</td><td class="n">${figure(s.closing)}</td></tr>`)}</tbody></table></div>`}
    ${await documentsSeen(book, summary, period)}`;
}

const verdict = ({ ready, problems, attention }: Check): Html =>
  ready
    ? html`<strong>Ready to close.</strong> Every amount seen is in the books, and every amount booked was seen.`
    : html`<strong class="bad">Not ready to close.</strong> ${problems.length > 0 && `${problems.length} to fix`}${problems.length > 0 && attention.length > 0 && ", "}${attention.length > 0 && `${attention.length} for a person to decide`}.`;

async function documentsSeen(book: Book<Events>, summary: BookSummary, period: Period): Promise<Html | false> {
  const { items, nextCursor } = await book.evidence.list({ kind: "document", from: period.from, to: period.to, limit: 200 });
  return (
    items.length > 0 &&
    html`<h2>Documents of ${period.label}</h2><div class="scroll"><table><thead><tr><th>Date</th><th>Document</th><th>With</th><th></th><th class="n">Total</th></tr></thead><tbody>
      ${items.map((d) => html`<tr><td class="d">${d.date}</td><td>${seenLink(summary, d.id, d.number ?? d.id, period)}</td><td>${d.party ?? ""}</td><td class="soft">${standing(d)}</td><td class="n">${seenAmount(d, summary)}</td></tr>`)}
      </tbody></table></div>${nextCursor !== null && html`<p class="soft">Only the first 200 are shown.</p>`}`
  );
}

const seenAmount = (e: EvidenceItem, book: BookSummary) => (e.amount === null ? "—" : `${e.currency === book.currency ? "" : `${e.currency} `}${figure(e.amount)}`);

function standing(e: EvidenceItem): string {
  if (e.copyOf !== null) return `Copy of ${e.copyOf}`;
  if (e.left === null || e.amount === null) return "";
  if (!/[1-9]/.test(e.left)) return "In the books";
  if (e.approvals.length > 0) return `Accepted by ${e.approvals.at(-1)?.by ?? ""}`;
  return e.left === e.amount ? "Not in the books" : `${figure(e.left)} not in the books`;
}

function statementPage(s: StatementSummary, items: readonly EvidenceItem[], cursor: string | null, book: BookSummary, period: Period): Html {
  return html`<p>${accountLink(book, s.account, s.account, period)} · ${s.from} to ${s.to} · opens at ${figure(s.opening)}, closes at ${figure(s.closing)}</p><p class="soft">From ${s.source}</p>
    <div class="scroll"><table><thead><tr><th>Date</th><th>Line</th><th class="n">In</th><th class="n">Out</th><th>In the books as</th></tr></thead><tbody>
    ${items.map((l) => html`<tr><td class="d">${l.date}</td><td>${seenLink(book, l.id, l.description, period)}</td><td class="n">${l.direction === "in" && figure(l.amount ?? "")}</td><td class="n">${l.direction === "out" && figure(l.amount ?? "")}</td>
      <td>${l.citedBy.length === 0 ? html`<span class="bad">Nothing yet</span>` : l.citedBy.map((c, i) => html`${i > 0 && ", "}${entryLink(book, c.entryId, c.description, period)}`)}</td></tr>`)}</tbody></table></div>${moreLink(cursor, period)}`;
}

function seenPage(e: EvidenceItem, book: BookSummary, period: Period): Html {
  const where = e.statement === null ? html`From ${e.source}` : html`Line of <a href="${link(book.id, "statement", e.statement)}?period=${period.key}">${e.statement}</a>, from ${e.source}`;
  return html`<p>${e.date} · ${e.kind === "line" ? e.description : [e.kind.replace("_", " "), e.party, e.description].filter(Boolean).join(" · ")}</p><p class="soft">${where} · called <code>${e.id}</code></p>
    <div class="scroll"><table><tbody>
    <tr><td>${e.kind === "line" ? (e.direction === "in" ? "Money in" : "Money out") : "Total"}</td><td class="n">${seenAmount(e, book)}</td></tr>
    ${e.citedBy.map((c) => html`<tr><td>${c.date} ${entryLink(book, c.entryId, c.description, period)}</td><td class="n">${figure(`-${c.amount}`)}</td></tr>`)}
    ${e.left !== null && html`<tr class="grand"><td>Not in the books</td><td class="n"><span>${figure(e.left)}</span></td></tr>`}</tbody></table></div>
    ${e.copyOf !== null && html`<p>A copy of ${seenLink(book, e.copyOf, e.copyOf, period)}, so nothing can cite it.</p>`}
    ${e.findings.length > 0 && html`<h2>What the ledger noticed</h2>${e.findings.map((f) => html`<p>${f.message} <span class="soft">${f.fix}</span></p>`)}`}
    ${e.approvals.length > 0 && html`<h2>Who has looked at it</h2>${e.approvals.map((a) => html`<p>${a.by}, ${a.at.slice(0, 10)}: ${a.note}</p>`)}`}`;
}

const documentLink = (book: BookSummary, kind: DocumentKind, id: string, label: string, period: Period) =>
  html`<a href="${link(book.id, kind, id)}?period=${period.key}">${label}</a>`;

async function owedPage(book: Book<Events>, summary: BookSummary, period: Period): Promise<Html> {
  const asOf = { asOf: period.to };
  const invoices = await book.invoices.aging(asOf);
  const bills = await book.bills.aging(asOf);
  const cells = (b: Buckets) => [b.notDue, b.days1to30, b.days31to60, b.days61to90, b.over90, b.total].map((a) => html`<td class="n"><span>${/[1-9]/.test(a) ? figure(a) : "—"}</span></td>`);
  const table = (kind: "customer" | "supplier", rows: readonly { party: Party; buckets: Buckets }[], totals: Buckets) =>
    rows.length === 0
      ? html`<p>Nothing.</p>`
      : html`<div class="scroll"><table><thead><tr><th>${kind === "customer" ? "Customer" : "Supplier"}</th><th class="n">Not due</th><th class="n">1–30 days late</th><th class="n">31–60</th><th class="n">61–90</th><th class="n">Over 90</th><th class="n">Total</th></tr></thead><tbody>
          ${rows.map(({ party, buckets }) => html`<tr><td><a href="${link(summary.id, kind, party.id)}?period=${period.key}">${party.name}</a></td>${cells(buckets)}</tr>`)}
          <tr class="total"><td>Total</td>${cells(totals)}</tr></tbody></table></div>`;
  return html`<p class="soft">In ${summary.currency}, as the books carry it</p><h2>Customers owe you</h2>${table("customer", invoices.rows.map((r) => ({ party: r.customer, buckets: r })), invoices.totals)}
    <h2>You owe suppliers</h2>${table("supplier", bills.rows.map((r) => ({ party: r.supplier, buckets: r })), bills.totals)}`;
}

interface Listed {
  kind: DocumentKind;
  party: Party;
  id: string;
  date: string;
  due: string;
  currency: string;
  status: DocumentStatus;
  total: string;
  credited: string;
  paid: string;
  writtenOff: string;
  outstanding: string;
  carriedAt: string;
  taxNotDue: string;
}

async function documentsOf(book: Book<Events>, side: "customer" | "supplier", party: string, after: string | undefined): Promise<{ items: Listed[]; nextCursor: string | null }> {
  const query = { party, limit: 100, ...(after === undefined ? {} : { cursor: after }) };
  if (side === "customer") {
    const { items, nextCursor } = await book.invoices.list(query);
    return { items: items.map((i) => ({ ...i, kind: "invoice", party: i.customer })), nextCursor };
  }
  const { items, nextCursor } = await book.bills.list(query);
  return { items: items.map((b) => ({ ...b, kind: "bill", party: b.supplier })), nextCursor };
}

async function documentOf(book: Book<Events>, kind: DocumentKind, id: string): Promise<(Listed & { history: Entry[] }) | null> {
  if (kind === "invoice") {
    const invoice = await book.invoices.get(id);
    return invoice && { ...invoice, kind, party: invoice.customer };
  }
  const bill = await book.bills.get(id);
  return bill && { ...bill, kind, party: bill.supplier };
}

const STATUS: Readonly<Record<DocumentStatus, string>> = {
  open: "Open", paid: "Paid", credited: "Credited", overpaid: "Overpaid", written_off: "Written off", void: "Void",
};

function partyPage({ items, nextCursor }: { items: readonly Listed[]; nextCursor: string | null }, book: BookSummary, period: Period, side: "customer" | "supplier"): Html {
  return html`<p class="soft">Every ${side === "customer" ? "invoice" : "bill"}, as it stands now</p>
    <div class="scroll"><table><thead><tr><th>${side === "customer" ? "Invoice" : "Bill"}</th><th>Date</th><th>Due</th><th>Status</th><th class="n">Total</th><th class="n">Still owed</th></tr></thead><tbody>
    ${items.map((d) => html`<tr><td>${documentLink(book, d.kind, d.id, d.id, period)}</td><td class="d">${d.date}</td><td class="d">${d.due}</td><td>${STATUS[d.status]}</td><td class="n">${priced(d.total, d, book)}</td><td class="n">${priced(d.outstanding, d, book)}</td></tr>`)}
    </tbody></table></div>${moreLink(nextCursor, period)}`;
}

/** A document's figure, naming its currency when it is not the book's. */
const priced = (amount: string, { currency }: Listed, book: BookSummary) => (currency === book.currency ? figure(amount) : `${currency} ${figure(amount)}`);

function documentPage(d: Listed & { history: Entry[] }, book: BookSummary, period: Period): Html {
  const row = (label: string, amount: string) => /[1-9]/.test(amount) && html`<tr><td>${label}</td><td class="n">${figure(`-${amount}`)}</td></tr>`;
  return html`<p><a href="${link(book.id, d.kind === "invoice" ? "customer" : "supplier", d.party.id)}?period=${period.key}">${d.party.name}</a> · dated ${d.date} · due ${d.due} · ${STATUS[d.status]}</p>
    <div class="scroll"><table><tbody>
    <tr><td>Total</td><td class="n">${priced(d.total, d, book)}</td></tr>${d.status === "void" ? row("Voided", d.total) : ""}${row("Credit notes", d.credited)}${row("Paid", d.paid)}${row("Written off", d.writtenOff)}
    <tr class="grand"><td>Still owed</td><td class="n"><span>${priced(d.outstanding, d, book)}</span></td></tr></tbody></table></div>
    ${d.currency !== book.currency && /[1-9]/.test(d.outstanding) && html`<p>The books carry it at ${book.currency} ${figure(d.carriedAt)}.</p>`}
    ${/[1-9]/.test(d.taxNotDue) && html`<p>${book.currency} ${figure(d.taxNotDue)} of its tax is not due until it is paid.</p>`}
    <h2>What happened</h2><div class="scroll"><table><thead><tr><th>Date</th><th>Entry</th></tr></thead><tbody>
    ${d.history.map((e) => html`<tr><td class="d">${e.date}</td><td>${entryLink(book, e.id, e.description, period)}${e.reversedBy !== null && html` <span class="soft">(reversed)</span>`}</td></tr>`)}</tbody></table></div>`;
}
