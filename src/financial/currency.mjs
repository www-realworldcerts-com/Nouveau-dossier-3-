/**
 * A currency code as settlement uses it: three upper-case letters, or '' when
 * the value names no currency.
 *
 * One definition, because the same code keys a settlement group, prices a
 * batch and decides whether an owner account can receive a payout. A blank or
 * malformed value must mean "no currency" everywhere rather than becoming a
 * wildcard in one of those checks.
 */
export function normalizeCurrency(value) {
  const code = String(value ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : '';
}
