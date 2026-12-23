/**
 * Money is a decimal string outside the ledger ("120.00") and a whole number
 * of the currency's smallest unit inside it (12000n). It is never a float.
 */

/** ISO 4217 currencies that do not have two decimals. */
const DECIMALS: Readonly<Record<string, number>> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0,
  RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4,
};

export const decimalsOf = (currency: string): number => DECIMALS[currency] ?? 2;

/** The largest amount one line or entry holds, in smallest units. */
export const MAX_AMOUNT = 10n ** 17n;

const AMOUNT = /^(\d+)(?:\.(\d+))?$/;

export type ParsedMoney = { ok: true; value: bigint } | { ok: false; message: string };

/** Reads "120.00". Refuses anything it would have to round or guess at. */
export function parseMoney(input: unknown, decimals: number): ParsedMoney {
  const example = decimals === 0 ? '"120"' : `"120.${"0".repeat(decimals)}"`;
  if (typeof input !== "string") {
    return { ok: false, message: `must be a string such as ${example}, not a ${input === null ? "null" : typeof input}.` };
  }
  const match = AMOUNT.exec(input);
  if (!match) {
    return { ok: false, message: `"${input}" is not an amount. Write it like ${example}: no sign, comma or currency.` };
  }
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) {
    return { ok: false, message: `"${input}" has more than ${decimals} decimals. Round it first, so the rounding is your choice.` };
  }
  const value = BigInt((match[1] ?? "") + fraction.padEnd(decimals, "0"));
  if (value > MAX_AMOUNT) return { ok: false, message: `"${input}" is larger than the ledger can hold.` };
  return { ok: true, value };
}

export function formatMoney(value: bigint, decimals: number): string {
  const digits = (value < 0n ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const text = decimals === 0 ? whole : `${whole}.${digits.slice(-decimals)}`;
  return value < 0n ? `-${text}` : text;
}

/**
 * The amount for a whole number of the currency's smallest unit, which is how
 * most apps and payment providers store money.
 *
 *   fromMinorUnits(12000, "MYR") // "120.00"
 *   fromMinorUnits(12000, "JPY") // "12000"
 */
export function fromMinorUnits(amount: number | bigint, currency: string): string {
  if (typeof amount === "number" && !Number.isSafeInteger(amount)) {
    throw new TypeError(`${amount} is not a whole number of the currency's smallest unit.`);
  }
  return formatMoney(BigInt(amount), decimalsOf(currency));
}
