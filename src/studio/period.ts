/** The month or year a page of reports covers. */
export interface Period {
  /** `2026-12` or `2026`, as it appears in the address. */
  key: string;
  label: string;
  from: string;
  to: string;
  previous: string;
  next: string;
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");

export function parsePeriod(key: string): Period | null {
  const match = /^(\d{4})(?:-(0[1-9]|1[0-2]))?$/.exec(key);
  const year = Number(match?.[1]);
  if (!match || year < 2 || year > 9998) return null;
  const y = (n: number) => pad(n, 4);
  if (match[2] === undefined) {
    return { key, label: y(year), from: `${y(year)}-01-01`, to: `${y(year)}-12-31`, previous: y(year - 1), next: y(year + 1) };
  }
  const month = Number(match[2]);
  const at = (months: number) => {
    const total = year * 12 + (month - 1) + months;
    return `${y(Math.floor(total / 12))}-${pad((total % 12) + 1, 2)}`;
  };
  const start = new Date(`${key}-01T00:00:00Z`);
  const days = new Date(Date.parse(`${at(1)}-01T00:00:00Z`) - 86_400_000).getUTCDate();
  return {
    key,
    label: start.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }),
    from: `${key}-01`,
    to: `${key}-${pad(days, 2)}`,
    previous: at(-1),
    next: at(1),
  };
}
