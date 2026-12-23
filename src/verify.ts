/**
 * Checks the books from the outside, trusting nothing the ledger promised
 * when it wrote them: a restored backup, a disabled trigger or a hand edit
 * would show here.
 */
import { text, textOrNull, type Db } from "./db.ts";
import { PROTECTIONS } from "./schema.ts";

export interface Verification {
  ok: boolean;
  /** How many entries were checked. */
  entries: number;
  /** At most 100. */
  problems: { book: string | null; entryId: string | null; message: string }[];
}

const CHECKS = `
  with sums as (
    select entry_id, count(*) as n, sum(debit) as debit, sum(credit) as credit
    from cynco_ledger.lines group by entry_id
  )
  select e.book_id, e.id::text as entry_id, 'Debits, credits and lines do not match what was written.' as message
  from cynco_ledger.entries e left join sums s on s.entry_id = e.id
  where s.n is distinct from e.line_count or s.debit is distinct from e.total or s.credit is distinct from e.total
  union all
  select l.book_id, l.entry_id::text, 'A line belongs to a different book, or to no entry or account.'
  from cynco_ledger.lines l
  left join cynco_ledger.entries e on e.id = l.entry_id and e.book_id = l.book_id
  left join cynco_ledger.accounts a on a.id = l.account_id and a.book_id = l.book_id
  where e.id is null or a.id is null
  union all
  select l.book_id, l.entry_id::text, 'Something is owed here with no invoice or bill behind it.'
  from cynco_ledger.lines l
  join cynco_ledger.entries e on e.id = l.entry_id left join cynco_ledger.documents d on d.id = e.document_id
  where (l.account_id in ('receivable', 'sales_tax_not_due') and d.kind is distinct from 'invoice')
     or (l.account_id in ('payable', 'purchase_tax_not_due') and d.kind is distinct from 'bill')
  union all
  select e.book_id, e.id::text, 'This entry changes its invoice or bill by a different amount than the books.'
  from cynco_ledger.entries e
  join cynco_ledger.documents d on d.id = e.document_id join cynco_ledger.books b on b.id = e.book_id
  where d.currency = b.currency and e.owed is distinct from (
    select coalesce(sum(case d.kind when 'invoice' then l.debit - l.credit else l.credit - l.debit end), 0)
    from cynco_ledger.lines l where l.entry_id = e.id and l.account_id in ('receivable', 'payable')
  )
  union all
  select r.book_id, r.id::text, 'This reversal does not cancel the entry it reverses.'
  from cynco_ledger.entries r
  where r.reverses is not null and exists (
    select 1 from cynco_ledger.lines l where l.entry_id in (r.id, r.reverses)
    group by l.account_id having sum(l.debit) <> sum(l.credit)
  )
  union all
  select v.book_id, null, 'What the entries explain of "' || v.key || '" is not what the ledger has counted.'
  from cynco_ledger.evidence v
  where v.explained <> (
    select coalesce(sum(c.amount), 0) from cynco_ledger.citations c join cynco_ledger.entries e on e.id = c.entry_id
    where c.evidence_id = v.id and not exists (select 1 from cynco_ledger.entries r where r.reverses = e.id)
  )
  union all
  select s.book_id, null, 'The lines of statement "' || s.id || '" do not take its opening balance to its closing one.'
  from cynco_ledger.statements s
  where s.closing <> s.opening + coalesce((select sum(v.amount) from cynco_ledger.evidence v where v.book_id = s.book_id and v.statement_id = s.id), 0)
  limit 100`;

export async function verify(db: Db): Promise<Verification> {
  const { rows: triggers } = await db.query(
    `select t.tgname::text as name from pg_trigger t
     join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'cynco_ledger' and not t.tgisinternal and t.tgenabled in ('O', 'A')`,
  );
  const active = new Set(triggers.map((row) => text(row, "name")));
  const off = PROTECTIONS.filter((name) => !active.has(name)).map((name) => ({
    book: null,
    entryId: null,
    message: `The protection "${name}" is switched off or missing.`,
  }));
  const { rows: faults } = await db.query(CHECKS);
  const { rows: count } = await db.query("select count(*)::text as n from cynco_ledger.entries");
  const problems = [
    ...off,
    ...faults.map((row) => ({ book: textOrNull(row, "book_id"), entryId: textOrNull(row, "entry_id"), message: text(row, "message") })),
  ].slice(0, 100);
  return { ok: problems.length === 0, entries: Number(text(count[0], "n")), problems };
}
