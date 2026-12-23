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
 *   - money kept in another currency always says how much of it there is.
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
