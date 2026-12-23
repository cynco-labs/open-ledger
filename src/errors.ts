/** One thing wrong with a request, written for the developer who sent it. */
export interface Problem {
  /** The field at fault, such as `tax` or `lines[1].account`. */
  path: string;
  code: string;
  message: string;
  /** What the caller probably meant, closest first. */
  suggestions?: string[];
}

export type LedgerErrorCode =
  /** The request is wrong. `problems` lists everything to fix. */
  | "invalid"
  /** The same key was already used for something different. */
  | "conflict"
  /** The date falls in a closed period. */
  | "period_closed"
  /** No such book or entry. */
  | "not_found"
  /** The books cannot close yet: `problems` lists what is open, as `check` does. */
  | "not_ready";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;
  readonly problems: readonly Problem[];

  constructor(code: LedgerErrorCode, problems: readonly Problem[]) {
    super(problems.map((p) => p.message).join(" "));
    this.name = "LedgerError";
    this.code = code;
    this.problems = problems;
  }
}

export const fail = (code: LedgerErrorCode, path: string, message: string): LedgerError =>
  new LedgerError(code, [{ path, code, message }]);

/** Recorded before and taken back since. "reversed" says it is the very same, so a file applied again can pass over it. */
export const undone = (what: string, how: string, differs: readonly string[]): LedgerError =>
  new LedgerError("conflict", [{ path: "id", code: differs.length === 0 ? "reversed" : "conflict", message: `${what} was recorded and later ${how}. Record the correction under a new id.` }]);

/** The number of single-letter edits between two words. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const swap = (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, swap));
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** Up to three of `options` that look like `word`. */
export function closest(word: string, options: Iterable<string>): string[] {
  const wanted = word.toLowerCase();
  return [...options]
    .map((option) => {
      const name = option.toLowerCase();
      const contains = wanted.length > 2 && (name.includes(wanted) || wanted.includes(name));
      return { option, score: contains ? 1 : distance(wanted, name) };
    })
    .filter(({ score }) => score <= Math.max(2, Math.floor(wanted.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map(({ option }) => option);
}
