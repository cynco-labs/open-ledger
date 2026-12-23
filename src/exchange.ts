/** Exchange rates. A rate is what one unit of the other currency is worth. */

/** A rate as an exact fraction, never a float. */
export interface Rate {
  numerator: bigint;
  denominator: bigint;
}

export const RATE_EXAMPLE = '"4.4512"';

/** Reads "4.4512". */
export function parseRate(input: unknown): Rate | null {
  const match = typeof input === "string" ? /^(\d{1,9})(?:\.(\d{1,10}))?$/.exec(input) : null;
  if (!match) return null;
  const fraction = match[2] ?? "";
  const numerator = BigInt((match[1] ?? "") + fraction);
  return numerator === 0n ? null : { numerator, denominator: 10n ** BigInt(fraction.length) };
}

/** Divides to the nearest whole number, halves away from zero. */
export function divide(a: bigint, b: bigint): bigint {
  const [top, bottom] = b < 0n ? [-a, -b] : [a, b];
  const size = top < 0n ? -top : top;
  const result = (2n * size + bottom) / (2n * bottom);
  return top < 0n ? -result : result;
}

/** An amount in one currency's smallest units, in another's. */
export const convert = (amount: bigint, rate: Rate, from: number, to: number): bigint =>
  divide(amount * rate.numerator * 10n ** BigInt(to), rate.denominator * 10n ** BigInt(from));
