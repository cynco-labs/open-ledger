/** HTML whose every inserted value is escaped, unless it is Html itself. */
export class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

type Insert = Html | string | number | null | undefined | false | readonly Insert[];

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function show(value: Insert): string {
  if (value instanceof Html) return value.text;
  if (value === null || value === undefined || value === false) return "";
  if (typeof value === "string" || typeof value === "number") return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
  return value.map(show).join("");
}

export const html = (strings: TemplateStringsArray, ...values: Insert[]): Html =>
  new Html(strings.reduce((out, part, i) => out + show(values[i - 1]) + part));
