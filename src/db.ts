/**
 * The one thing the ledger asks of your database: run a query. A `pg` Pool,
 * a `pg` client inside a transaction and PGlite all fit as they are. For
 * Drizzle, see `@cynco/ledger/drizzle`.
 */
export interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/**
 * Reads a column. Every column the ledger selects is cast to text, because
 * drivers disagree on what a bigint or a date becomes in JavaScript.
 */
export function text(row: unknown, column: string): string {
  const value = textOrNull(row, column);
  if (value === null) throw new TypeError(`Expected "${column}" to have a value.`);
  return value;
}

export function textOrNull(row: unknown, column: string): string | null {
  if (typeof row !== "object" || row === null) throw new TypeError("Expected a database row.");
  const value: unknown = Reflect.get(row, column);
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new TypeError(`Expected "${column}" to be text.`);
  return value;
}

/** Reads a column holding a JSON array, sent as text. */
export function list(row: unknown, column: string): unknown[] {
  const value: unknown = JSON.parse(textOrNull(row, column) ?? "[]");
  if (!Array.isArray(value)) throw new TypeError(`Expected "${column}" to be a list.`);
  return value;
}

/** The SQLSTATE of a database error, looking through ORM wrappers. */
export function sqlState(error: unknown): string | undefined {
  for (let e = error; e instanceof Error; e = e.cause) {
    if ("code" in e && typeof e.code === "string") return e.code;
  }
  return undefined;
}
