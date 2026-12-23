/**
 * The tables, and the rules Postgres itself enforces so that no code path,
 * including your own SQL, can break the books:
 *
 *   - every entry balances and keeps exactly the lines it was written with;
 *   - entries and lines are never changed or deleted, only reversed;
 *   - nothing is written into a closed period;
 *   - a line's account always belongs to the same book as its entry;
 *   - what customers owe and suppliers are owed always has an invoice or a
 *     bill behind it;
 *   - money kept in another currency always says how much of it there is;
 *   - a bank statement line, or a document with a total, is never explained
 *     by more than it holds;
 *   - an entry that moves an account with a statement for that day moves it
 *     by exactly the statement lines it cites;
 *   - statements, evidence, citations and approvals are never changed, and
 *     evidence is taken back only while nothing rests on it.
 */
const MIGRATIONS: readonly { name: string; sql: string }[] = [
  {
    name: "0001_ledger",
    sql: `
create table cynco_ledger.books (
  id text primary key check (id <> ''),
  name text not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  closed_through date,
  created_at timestamptz not null default now()
);

create table cynco_ledger.accounts (
  book_id text not null references cynco_ledger.books (id),
  id text not null,
  code text not null,
  name text not null,
  type text not null check (type in ('asset', 'liability', 'equity', 'income', 'expense')),
  primary key (book_id, id),
  unique (book_id, code)
);

create table cynco_ledger.entries (
  id uuid primary key default gen_random_uuid(),
  position bigint generated always as identity,
  book_id text not null references cynco_ledger.books (id),
  key text not null,
  date date not null,
  description text not null check (description <> ''),
  event text,
  event_id text,
  reverses uuid unique,
  total bigint not null check (total > 0),
  line_count int not null check (line_count >= 2),
  created_at timestamptz not null default now(),
  unique (book_id, key),
  unique (book_id, id),
  foreign key (book_id, reverses) references cynco_ledger.entries (book_id, id)
);
create index entries_by_date on cynco_ledger.entries (book_id, date, position);

create table cynco_ledger.lines (
  entry_id uuid not null,
  line_no int not null,
  book_id text not null,
  account_id text not null,
  debit bigint not null default 0 check (debit >= 0),
  credit bigint not null default 0 check (credit >= 0),
  primary key (entry_id, line_no),
  check ((debit > 0) <> (credit > 0)),
  foreign key (book_id, entry_id) references cynco_ledger.entries (book_id, id),
  foreign key (book_id, account_id) references cynco_ledger.accounts (book_id, id)
);
create index lines_by_account on cynco_ledger.lines (book_id, account_id);

create table cynco_ledger.closings (
  position bigint generated always as identity primary key,
  book_id text not null references cynco_ledger.books (id),
  closed_through date,
  reason text,
  created_at timestamptz not null default now()
);

create function cynco_ledger.check_entry(entry uuid) returns void language plpgsql as $fn$
declare
  e record;
  l record;
begin
  select total, line_count into e from cynco_ledger.entries where id = entry;
  select count(*) as n, coalesce(sum(debit), 0) as debit, coalesce(sum(credit), 0) as credit
    into l from cynco_ledger.lines where entry_id = entry;
  if l.n <> e.line_count or l.debit <> e.total or l.credit <> e.total then
    raise exception 'Ledger entry % does not balance or is missing lines.', entry using errcode = 'CL002';
  end if;
end $fn$;

create function cynco_ledger.on_entry_written() returns trigger language plpgsql as $fn$
begin
  perform cynco_ledger.check_entry(new.id);
  return null;
end $fn$;
create constraint trigger entry_balances after insert on cynco_ledger.entries
  deferrable initially deferred for each row execute function cynco_ledger.on_entry_written();

create function cynco_ledger.on_lines_written() returns trigger language plpgsql as $fn$
begin
  perform cynco_ledger.check_entry(w.entry_id) from (select distinct entry_id from written) w;
  return null;
end $fn$;
create trigger lines_balance after insert on cynco_ledger.lines
  referencing new table as written for each statement execute function cynco_ledger.on_lines_written();

create function cynco_ledger.refuse_change() returns trigger language plpgsql as $fn$
begin
  raise exception 'Ledger history cannot be changed. Reverse the entry instead.' using errcode = 'CL003';
end $fn$;
create trigger entries_are_permanent before update or delete on cynco_ledger.entries
  for each row execute function cynco_ledger.refuse_change();
create trigger lines_are_permanent before update or delete on cynco_ledger.lines
  for each row execute function cynco_ledger.refuse_change();
create trigger closings_are_permanent before update or delete on cynco_ledger.closings
  for each row execute function cynco_ledger.refuse_change();
create trigger entries_keep before truncate on cynco_ledger.entries
  for each statement execute function cynco_ledger.refuse_change();
create trigger lines_keep before truncate on cynco_ledger.lines
  for each statement execute function cynco_ledger.refuse_change();
create trigger closings_keep before truncate on cynco_ledger.closings
  for each statement execute function cynco_ledger.refuse_change();
create trigger account_type_is_permanent before update of id, book_id, type on cynco_ledger.accounts
  for each row when (old.id <> new.id or old.book_id <> new.book_id or old.type <> new.type)
  execute function cynco_ledger.refuse_change();
create trigger book_currency_is_permanent before update of id, currency on cynco_ledger.books
  for each row when (old.id <> new.id or old.currency <> new.currency)
  execute function cynco_ledger.refuse_change();

-- "for share" makes a close wait for posts already in flight, and a post wait
-- for a close, so an entry can never slip into a period as it closes.
create function cynco_ledger.refuse_closed_period() returns trigger language plpgsql as $fn$
declare
  closed date;
begin
  select closed_through into closed from cynco_ledger.books where id = new.book_id for share;
  if new.date <= closed then
    raise exception 'The books are closed through %.', closed using errcode = 'CL001';
  end if;
  return new;
end $fn$;
create trigger entries_in_open_period before insert on cynco_ledger.entries
  for each row execute function cynco_ledger.refuse_closed_period();
`,
  },
  {
    // `changes` lets two writers notice each other: see `#insert` in ledger.ts.
    name: "0002_invoices_and_bills",
    sql: `
create table cynco_ledger.documents (
  id uuid primary key default gen_random_uuid(),
  position bigint generated always as identity,
  book_id text not null references cynco_ledger.books (id),
  kind text not null check (kind in ('invoice', 'bill')),
  number text not null check (number <> ''),
  party_id text not null check (party_id <> ''),
  party_name text not null,
  date date not null,
  due date not null check (due >= date),
  tax_due text check (tax_due in ('on_invoice', 'on_payment')),
  changes bigint not null default 0,
  unique (book_id, kind, number),
  unique (book_id, id)
);
create index documents_by_due on cynco_ledger.documents (book_id, kind, due, position);

alter table cynco_ledger.entries add column document_id uuid,
  add foreign key (book_id, document_id) references cynco_ledger.documents (book_id, id);
create index entries_by_document on cynco_ledger.entries (document_id) where document_id is not null;

create trigger documents_are_permanent before update on cynco_ledger.documents
  for each row when (to_jsonb(old) - 'changes' is distinct from to_jsonb(new) - 'changes')
  execute function cynco_ledger.refuse_change();
create trigger documents_stay before delete on cynco_ledger.documents
  for each row execute function cynco_ledger.refuse_change();
create trigger documents_keep before truncate on cynco_ledger.documents
  for each statement execute function cynco_ledger.refuse_change();

create function cynco_ledger.refuse_undocumented() returns trigger language plpgsql as $fn$
begin
  if exists (
    select 1 from written w
    join cynco_ledger.entries e on e.id = w.entry_id
    left join cynco_ledger.documents d on d.id = e.document_id
    where (w.account_id in ('receivable', 'sales_tax_not_due') and d.kind is distinct from 'invoice')
       or (w.account_id in ('payable', 'purchase_tax_not_due') and d.kind is distinct from 'bill')
  ) then
    raise exception 'Only an invoice or a bill can write to this account.' using errcode = 'CL004';
  end if;
  return null;
end $fn$;
create trigger owed_has_a_document after insert on cynco_ledger.lines
  referencing new table as written for each statement execute function cynco_ledger.refuse_undocumented();
`,
  },
  {
    // `owed` and `owed_tax` are how an entry changes its document, in the
    // document's own currency. Lines are always in the book's.
    name: "0003_foreign_currency",
    sql: `
alter table cynco_ledger.accounts add column currency text check (currency ~ '^[A-Z]{3}$'),
  add check (currency is null or type in ('asset', 'liability'));
alter table cynco_ledger.lines add column foreign_amount bigint check (foreign_amount >= 0);
alter table cynco_ledger.documents add column currency text check (currency ~ '^[A-Z]{3}$'),
  add column rate numeric check (rate > 0);
alter table cynco_ledger.entries add column owed bigint, add column owed_tax bigint;

alter table cynco_ledger.documents disable trigger documents_are_permanent;
update cynco_ledger.documents d set currency = b.currency from cynco_ledger.books b where b.id = d.book_id;
alter table cynco_ledger.documents enable trigger documents_are_permanent;
alter table cynco_ledger.entries disable trigger entries_are_permanent;
update cynco_ledger.entries e set owed = s.owed, owed_tax = s.tax
from (
  select l.entry_id,
         sum(case when l.account_id in ('receivable', 'payable') then case d.kind when 'invoice' then l.debit - l.credit else l.credit - l.debit end else 0 end) as owed,
         sum(case when l.account_id in ('sales_tax', 'sales_tax_not_due', 'purchase_tax', 'purchase_tax_not_due') then case d.kind when 'invoice' then l.credit - l.debit else l.debit - l.credit end else 0 end) as tax
  from cynco_ledger.lines l
  join cynco_ledger.entries x on x.id = l.entry_id join cynco_ledger.documents d on d.id = x.document_id
  group by l.entry_id
) s where s.entry_id = e.id;
alter table cynco_ledger.entries enable trigger entries_are_permanent;

alter table cynco_ledger.documents alter column currency set not null;
alter table cynco_ledger.entries
  add check ((document_id is null) = (owed is null) and (document_id is null) = (owed_tax is null));

create trigger account_currency_is_permanent before update of currency on cynco_ledger.accounts
  for each row when (old.currency is distinct from new.currency) execute function cynco_ledger.refuse_change();

create function cynco_ledger.refuse_unclear_currency() returns trigger language plpgsql as $fn$
begin
  if exists (
    select 1 from written w
    join cynco_ledger.accounts a on a.book_id = w.book_id and a.id = w.account_id
    join cynco_ledger.books b on b.id = w.book_id
    where (a.currency is not null and a.currency <> b.currency) <> (w.foreign_amount is not null)
  ) then
    raise exception 'A line on an account kept in another currency, and only such a line, needs a foreign_amount.' using errcode = 'CL005';
  end if;
  return null;
end $fn$;
create trigger foreign_money_is_counted after insert on cynco_ledger.lines
  referencing new table as written for each statement execute function cynco_ledger.refuse_unclear_currency();
`,
  },
  {
    // Evidence is what was seen outside the books: the lines of a bank or
    // card statement, and documents such as bills and receipts. A line's
    // amount is signed like the ledger's, debit positive, in its account's
    // currency; a document's is its total. `explained` is kept by the
    // triggers below from the citations of entries that are not reversed.
    name: "0004_evidence",
    sql: `
alter table cynco_ledger.books add column evidence_required boolean not null default false;
create trigger evidence_stays_required before update on cynco_ledger.books
  for each row when (old.evidence_required and not new.evidence_required) execute function cynco_ledger.refuse_change();
-- Whether someone outside sends statements of it, so that it has to agree with them.
alter table cynco_ledger.accounts add column statements boolean not null default false;
create trigger statements_stay_expected before update on cynco_ledger.accounts
  for each row when (old.statements and not new.statements) execute function cynco_ledger.refuse_change();

create table cynco_ledger.statements (
  book_id text not null references cynco_ledger.books (id),
  id text not null check (id <> '' and strpos(id, '#') = 0),
  account_id text not null,
  source text not null check (source <> ''),
  digest text not null,
  date_from date not null,
  date_to date not null check (date_to >= date_from),
  opening bigint not null,
  closing bigint not null,
  -- What a person should see about it as a whole.
  findings jsonb not null default '[]',
  created_at timestamptz not null default now(),
  primary key (book_id, id),
  foreign key (book_id, account_id) references cynco_ledger.accounts (book_id, id)
);
create index statements_by_account on cynco_ledger.statements (book_id, account_id, date_from);

create table cynco_ledger.evidence (
  id uuid primary key default gen_random_uuid(),
  position bigint generated always as identity,
  book_id text not null references cynco_ledger.books (id),
  key text not null check (key <> ''),
  kind text not null check (kind in ('line', 'invoice', 'bill', 'receipt', 'payslip', 'credit_note', 'other')),
  statement_id text,
  line_no int,
  date date not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  amount bigint,
  explained bigint not null default 0,
  -- The amounts a document lists that make up its total.
  parts jsonb not null default '[]',
  number text,
  party text,
  description text not null default '',
  source text not null check (source <> ''),
  digest text,
  fingerprint text,
  same_as uuid,
  findings jsonb not null default '[]',
  created_at timestamptz not null default now(),
  unique (book_id, key),
  unique (book_id, id),
  check ((kind = 'line') = (statement_id is not null)),
  check (kind <> 'line' or (line_no is not null and amount is not null and amount <> 0)),
  check (kind = 'line' or amount is null or amount >= 0),
  foreign key (book_id, statement_id) references cynco_ledger.statements (book_id, id),
  foreign key (book_id, same_as) references cynco_ledger.evidence (book_id, id)
);
create index evidence_by_date on cynco_ledger.evidence (book_id, date, position);
create index evidence_by_fingerprint on cynco_ledger.evidence (book_id, fingerprint) where fingerprint is not null;
create index evidence_by_digest on cynco_ledger.evidence (book_id, digest) where digest is not null;
create index evidence_by_statement on cynco_ledger.evidence (book_id, statement_id, line_no) where statement_id is not null;

create table cynco_ledger.citations (
  entry_id uuid not null,
  evidence_id uuid not null,
  book_id text not null,
  -- Zero for a document an entry only refers to.
  amount bigint not null,
  primary key (entry_id, evidence_id),
  foreign key (book_id, entry_id) references cynco_ledger.entries (book_id, id),
  foreign key (book_id, evidence_id) references cynco_ledger.evidence (book_id, id)
);
create index citations_by_evidence on cynco_ledger.citations (evidence_id);

-- A person's word on what the ledger cannot judge. With a pattern, it also
-- covers later entries booked the same way, for the same kind of line or
-- document.
create table cynco_ledger.approvals (
  position bigint generated always as identity primary key,
  book_id text not null references cynco_ledger.books (id),
  entry_id uuid,
  evidence_id uuid,
  statement_id text,
  -- How many documents the entry cited when a person saw it. One cited since was not seen.
  documents bigint not null default 0,
  -- Whether it was already reversed then, as an accrual is from the start.
  reversed boolean not null default false,
  approved_by text not null check (approved_by <> ''),
  note text not null check (note <> ''),
  pattern text check (pattern <> ''),
  -- It does not belong in these books.
  leave_out boolean not null default false,
  created_at timestamptz not null default now(),
  check (num_nonnulls(entry_id, evidence_id, statement_id) = 1),
  check (pattern is null or entry_id is not null),
  check (not leave_out or evidence_id is not null),
  foreign key (book_id, entry_id) references cynco_ledger.entries (book_id, id),
  foreign key (book_id, evidence_id) references cynco_ledger.evidence (book_id, id),
  foreign key (book_id, statement_id) references cynco_ledger.statements (book_id, id)
);
create index approvals_by_entry on cynco_ledger.approvals (entry_id) where entry_id is not null;
create index approvals_by_evidence on cynco_ledger.approvals (evidence_id) where evidence_id is not null;
create index approvals_by_statement on cynco_ledger.approvals (book_id, statement_id) where statement_id is not null;
create index approvals_by_pattern on cynco_ledger.approvals (book_id) where pattern is not null;

create function cynco_ledger.documents_of(entry uuid) returns bigint language sql stable as $fn$
  select count(*) from cynco_ledger.citations c join cynco_ledger.evidence v on v.id = c.evidence_id where c.entry_id = entry and v.kind <> 'line'
$fn$;
create function cynco_ledger.note_seen() returns trigger language plpgsql as $fn$
begin
  new.documents := case when new.entry_id is null then 0 else cynco_ledger.documents_of(new.entry_id) end;
  new.reversed := exists (select 1 from cynco_ledger.entries r where r.reverses = new.entry_id);
  return new;
end $fn$;
create trigger approvals_say_what_was_seen before insert on cynco_ledger.approvals
  for each row execute function cynco_ledger.note_seen();

-- Evidence never changes. It can be taken back only while no entry in the
-- books cites it, which the foreign keys see to, and leaves a record behind.
create table cynco_ledger.removals (
  position bigint generated always as identity primary key,
  book_id text not null,
  removed jsonb not null,
  removed_at timestamptz not null default now()
);
create function cynco_ledger.on_evidence_removed() returns trigger language plpgsql as $fn$
begin
  insert into cynco_ledger.removals (book_id, removed) values (old.book_id, to_jsonb(old));
  return null;
end $fn$;
create trigger removals_are_permanent before update or delete on cynco_ledger.removals
  for each row execute function cynco_ledger.refuse_change();
create trigger removals_keep before truncate on cynco_ledger.removals
  for each statement execute function cynco_ledger.refuse_change();
create trigger statement_removals_are_kept after delete on cynco_ledger.statements
  for each row execute function cynco_ledger.on_evidence_removed();
create trigger evidence_removals_are_kept after delete on cynco_ledger.evidence
  for each row execute function cynco_ledger.on_evidence_removed();
create trigger citation_removals_are_kept after delete on cynco_ledger.citations
  for each row execute function cynco_ledger.on_evidence_removed();
create trigger approval_removals_are_kept after delete on cynco_ledger.approvals
  for each row execute function cynco_ledger.on_evidence_removed();
create trigger statements_are_permanent before update on cynco_ledger.statements
  for each row execute function cynco_ledger.refuse_change();
create trigger statements_keep before truncate on cynco_ledger.statements
  for each statement execute function cynco_ledger.refuse_change();
create trigger evidence_is_permanent before update on cynco_ledger.evidence
  for each row when ((to_jsonb(old) - 'explained') is distinct from (to_jsonb(new) - 'explained'))
  execute function cynco_ledger.refuse_change();
-- Only the triggers on citations and reversals count what is explained.
create trigger evidence_is_counted_by_the_ledger before update on cynco_ledger.evidence
  for each row when (old.explained <> new.explained and pg_trigger_depth() = 0) execute function cynco_ledger.refuse_change();
create trigger evidence_starts_unexplained before insert on cynco_ledger.evidence
  for each row when (new.explained <> 0) execute function cynco_ledger.refuse_change();
create trigger evidence_keep before truncate on cynco_ledger.evidence
  for each statement execute function cynco_ledger.refuse_change();
create trigger citations_are_permanent before update on cynco_ledger.citations
  for each row execute function cynco_ledger.refuse_change();
-- What a reversed entry cited can go, with evidence that is taken back.
create function cynco_ledger.refuse_live_citation() returns trigger language plpgsql as $fn$
begin
  if exists (select 1 from cynco_ledger.entries r where r.reverses = old.entry_id) then return old; end if;
  raise exception 'An entry in the books rests on this. Reverse the entry instead.' using errcode = 'CL003';
end $fn$;
create trigger live_citations_stay before delete on cynco_ledger.citations
  for each row execute function cynco_ledger.refuse_live_citation();
create trigger citations_keep before truncate on cynco_ledger.citations
  for each statement execute function cynco_ledger.refuse_change();
-- A person's word on a statement goes with it. The one that replaces it is asked about again.
create function cynco_ledger.refuse_lost_approval() returns trigger language plpgsql as $fn$
begin
  if old.statement_id is not null or exists (select 1 from cynco_ledger.evidence v where v.id = old.evidence_id and v.kind = 'line') then return old; end if;
  raise exception 'What a person said cannot be taken back.' using errcode = 'CL003';
end $fn$;
create trigger approvals_are_permanent before delete on cynco_ledger.approvals
  for each row execute function cynco_ledger.refuse_lost_approval();
-- A pattern can be forgotten. What was said cannot be changed.
create trigger approvals_do_not_change before update on cynco_ledger.approvals
  for each row when (new.pattern is not null or (to_jsonb(old) - 'pattern') is distinct from (to_jsonb(new) - 'pattern'))
  execute function cynco_ledger.refuse_change();
create trigger approvals_keep before truncate on cynco_ledger.approvals
  for each statement execute function cynco_ledger.refuse_change();

-- Two statements of one account never cover the same day.
create function cynco_ledger.refuse_overlap() returns trigger language plpgsql as $fn$
begin
  perform 1 from cynco_ledger.accounts where book_id = new.book_id and id = new.account_id for no key update;
  if exists (
    select 1 from cynco_ledger.statements s
    where s.book_id = new.book_id and s.account_id = new.account_id and s.id <> new.id
      and s.date_from <= new.date_to and new.date_from <= s.date_to
  ) then
    raise exception 'Another statement of this account covers some of the same days.' using errcode = 'CL006';
  end if;
  return new;
end $fn$;
create trigger statements_do_not_overlap before insert on cynco_ledger.statements
  for each row execute function cynco_ledger.refuse_overlap();

-- A statement's lines take its opening balance to its closing one, however
-- they are written.
create function cynco_ledger.on_lines_changed() returns trigger language plpgsql as $fn$
begin
  if exists (
    select 1 from cynco_ledger.statements s
    where (s.book_id, s.id) in (select book_id, statement_id from changed where statement_id is not null)
      and s.closing <> s.opening + coalesce((select sum(v.amount) from cynco_ledger.evidence v where v.book_id = s.book_id and v.statement_id = s.id), 0)
  ) then
    raise exception 'The lines of this statement do not take its opening balance to its closing one.' using errcode = 'CL006';
  end if;
  return null;
end $fn$;
-- Takes back a statement with its lines, or a document. How many rows went.
create function cynco_ledger.remove_evidence(book text, evidence text) returns bigint language plpgsql as $fn$
declare
  gone bigint;
begin
  delete from cynco_ledger.approvals a where a.book_id = book
    and (a.statement_id = evidence or a.evidence_id in (select v.id from cynco_ledger.evidence v where v.book_id = book and v.statement_id = evidence));
  delete from cynco_ledger.citations c
    using cynco_ledger.evidence v, cynco_ledger.entries r
    where v.id = c.evidence_id and r.reverses = c.entry_id and v.book_id = book and (v.statement_id = evidence or (v.key = evidence and v.kind <> 'line'));
  -- Together, as a statement never stands without its lines.
  with lines as (
    delete from cynco_ledger.evidence v where v.book_id = book and (v.statement_id = evidence or (v.key = evidence and v.kind <> 'line')) returning 1
  ), statement as (
    delete from cynco_ledger.statements s where s.book_id = book and s.id = evidence returning 1
  )
  select (select count(*) from lines) + (select count(*) from statement) into gone;
  return gone;
end $fn$;
create trigger lines_reach_the_closing_balance after insert on cynco_ledger.evidence
  referencing new table as changed for each statement execute function cynco_ledger.on_lines_changed();
create trigger lines_are_not_taken_out after delete on cynco_ledger.evidence
  referencing old table as changed for each statement execute function cynco_ledger.on_lines_changed();
create function cynco_ledger.on_statements_added() returns trigger language plpgsql as $fn$
begin
  if exists (
    select 1 from added s
    where s.closing <> s.opening + coalesce((select sum(v.amount) from cynco_ledger.evidence v where v.book_id = s.book_id and v.statement_id = s.id), 0)
  ) then
    raise exception 'A statement is written together with its lines, which take its opening balance to its closing one.' using errcode = 'CL006';
  end if;
  return null;
end $fn$;
create trigger statements_come_with_their_lines after insert on cynco_ledger.statements
  referencing new table as added for each statement execute function cynco_ledger.on_statements_added();

-- Finds the document a new one is a copy of: the same file saying the same,
-- as a scan can hold many receipts, or the same number and total from what
-- may be the same party. One writer
-- at a time in each book, or two copies sent at once would both be originals.
create function cynco_ledger.party_code(party text) returns text language sql immutable as $fn$
  select nullif(left(regexp_replace(upper(coalesce(party, '')), '[^[:alnum:]]', '', 'g'), 8), '')
$fn$;
create function cynco_ledger.note_copy() returns trigger language plpgsql as $fn$
begin
  perform pg_advisory_xact_lock(hashtextextended('cynco_ledger.documents:' || new.book_id, 0));
  new.same_as := (
    select o.id from cynco_ledger.evidence o
    where o.book_id = new.book_id and o.kind <> 'line' and o.same_as is null and o.key <> new.key
      and ((o.digest = new.digest and o.amount is not distinct from new.amount and o.number is not distinct from new.number and o.date = new.date)
        or (o.fingerprint = new.fingerprint
            and coalesce(cynco_ledger.party_code(o.party) = cynco_ledger.party_code(new.party), true)))
    order by o.position limit 1
  );
  return new;
end $fn$;
-- Whether a document stays out of the books: what a person said last, or else whether it is a copy.
create function cynco_ledger.stays_out(evidence uuid, copy boolean) returns boolean language sql stable as $fn$
  select coalesce((select a.leave_out from cynco_ledger.approvals a where a.evidence_id = evidence order by a.position desc limit 1), copy)
$fn$;
create trigger copies_are_noted before insert on cynco_ledger.evidence
  for each row when (new.kind <> 'line') execute function cynco_ledger.note_copy();

-- Counting a citation updates its evidence row, which also makes a second
-- writer wait, so two entries can never both take the last of a line.
create function cynco_ledger.on_citations_written() returns trigger language plpgsql as $fn$
begin
  -- A reversal of the entry waits for this, or this sees it.
  perform 1 from cynco_ledger.entries e where e.id in (select entry_id from written) order by e.id for update;
  if exists (select 1 from cynco_ledger.entries r where r.reverses is not null and r.reverses in (select entry_id from written)) then
    raise exception 'A reversed entry explains nothing.' using errcode = 'CL009';
  end if;
  if exists (
    select 1 from written w
    where w.amount <> 0
      and (select v.kind <> 'line' from cynco_ledger.evidence v where v.id = w.evidence_id)
      and (select e.date <= (select b.closed_through from cynco_ledger.books b where b.id = e.book_id) from cynco_ledger.entries e where e.id = w.entry_id)
  ) then
    raise exception 'This entry is in a closed period, so it takes no more documents.' using errcode = 'CL001';
  end if;
  -- Always in the same order, so two entries citing the same lines cannot block each other.
  perform 1 from cynco_ledger.evidence v where v.id in (select evidence_id from written) order by v.id for no key update;
  update cynco_ledger.evidence v set explained = v.explained + s.amount
  from (select evidence_id, sum(amount) as amount from written group by evidence_id) s
  where v.id = s.evidence_id;
  if exists (
    select 1 from cynco_ledger.evidence v join (select distinct evidence_id from written) w on w.evidence_id = v.id
    where (v.kind <> 'line' and cynco_ledger.stays_out(v.id, v.same_as is not null))
       or (v.amount is not null and (sign(v.explained) * sign(v.amount) < 0 or abs(v.explained) > abs(v.amount)))
       or (v.amount is null and v.explained < 0)
  ) then
    raise exception 'This evidence is a copy, was left out, or is already explained by other entries.' using errcode = 'CL007';
  end if;
  return null;
end $fn$;
create trigger evidence_is_explained_once after insert on cynco_ledger.citations
  referencing new table as written for each statement execute function cynco_ledger.on_citations_written();

-- A reversal gives back what its entry explained.
create function cynco_ledger.on_reversal_written() returns trigger language plpgsql as $fn$
begin
  perform 1 from cynco_ledger.evidence v where v.id in (select evidence_id from cynco_ledger.citations where entry_id = new.reverses) order by v.id for no key update;
  update cynco_ledger.evidence v set explained = v.explained - c.amount
  from cynco_ledger.citations c
  where c.entry_id = new.reverses and v.id = c.evidence_id;
  return null;
end $fn$;
create trigger reversals_release_evidence after insert on cynco_ledger.entries
  for each row when (new.reverses is not null) execute function cynco_ledger.on_reversal_written();

-- How an entry moves an account, in that account's own currency.
create function cynco_ledger.movement(entry uuid) returns table (account_id text, amount bigint) language sql stable as $fn$
  select l.account_id, sum(case when a.currency is null or a.currency = b.currency then l.debit - l.credit
                                when l.debit > 0 then l.foreign_amount else -l.foreign_amount end)::bigint
  from cynco_ledger.lines l
  join cynco_ledger.accounts a on a.book_id = l.book_id and a.id = l.account_id
  join cynco_ledger.books b on b.id = l.book_id
  where l.entry_id = entry group by l.account_id
$fn$;

-- An entry moves an account on a day a statement of it covers, or that it
-- cites a line of, by exactly the lines it cites. Reversals are exempt:
-- they give their lines back.
create function cynco_ledger.check_evidence(entry uuid) returns void language plpgsql as $fn$
declare
  e record;
begin
  select id, book_id, date, reverses into e from cynco_ledger.entries where id = entry;
  if e.reverses is not null then return; end if;
  if exists (
    with moved as (select * from cynco_ledger.movement(e.id)),
    cited as (
      select s.account_id, sum(c.amount) as amount
      from cynco_ledger.citations c
      join cynco_ledger.evidence v on v.id = c.evidence_id
      join cynco_ledger.statements s on s.book_id = v.book_id and s.id = v.statement_id
      where c.entry_id = e.id group by s.account_id
    ), kept as (
      select s.account_id from cynco_ledger.statements s
      where s.book_id = e.book_id and e.date between s.date_from and s.date_to
      union select account_id from cited
    )
    select 1 from kept k left join moved m on m.account_id = k.account_id left join cited c on c.account_id = k.account_id
    where coalesce(m.amount, 0) <> coalesce(c.amount, 0)
  ) then
    raise exception 'Ledger entry % does not move its statement accounts by the lines it cites.', entry using errcode = 'CL008';
  end if;
end $fn$;

create function cynco_ledger.on_entry_evidenced() returns trigger language plpgsql as $fn$
begin
  perform cynco_ledger.check_evidence(new.id);
  return null;
end $fn$;
create constraint trigger entry_matches_evidence after insert on cynco_ledger.entries
  deferrable initially deferred for each row execute function cynco_ledger.on_entry_evidenced();

create function cynco_ledger.on_citation_evidenced() returns trigger language plpgsql as $fn$
begin
  perform cynco_ledger.check_evidence(new.entry_id);
  return null;
end $fn$;
create constraint trigger citation_matches_entry after insert on cynco_ledger.citations
  deferrable initially deferred for each row execute function cynco_ledger.on_citation_evidenced();
`,
  },
];

/** The triggers that protect the books, by name, as `verify` expects them. */
export const PROTECTIONS: readonly string[] = MIGRATIONS.flatMap(({ sql }) =>
  [...sql.matchAll(/create (?:constraint )?trigger (\w+)/g)].map((match) => match[1] ?? ""),
);

/** Raised by the database when an entry lands in a closed period. */
export const CLOSED_PERIOD = "CL001";

const step = ({ name, sql }: { name: string; sql: string }) => `
if not exists (select 1 from cynco_ledger.migrations where name = '${name}') then
${sql}
insert into cynco_ledger.migrations (name) values ('${name}');
end if;
`;

/**
 * Everything as one statement: it applies whole or not at all, skips what is
 * already applied, and is safe to run from several servers at once.
 */
export const migrationSql = (): string => `do $migrate$
begin
perform pg_advisory_xact_lock(hashtext('cynco_ledger.migrate'));
create schema if not exists cynco_ledger;
create table if not exists cynco_ledger.migrations (
  name text primary key,
  applied_at timestamptz not null default now()
);
${MIGRATIONS.map(step).join("")}
end
$migrate$;
`;
