/** No one customer (billing account) counts for more than this share of counted paid USD. */
export const CUSTOMER_CAP = 0.25;
/**
 * The most any one customer may count for, so that no customer is over `cap` of the counted total (water-filling:
 * customers under the limit count in full, those over it count as exactly the limit). Infinity when nobody is over.
 * With fewer than 1/cap customers no positive limit satisfies that; then every customer counts as the smallest one.
 */
export function customerLimit(spend: number[], cap = CUSTOMER_CAP): number {
  const s = spend.filter(x => x > 0).sort((a, b) => a - b), n = s.length;
  let prefix = s.reduce((a, x) => a + x, 0);
  if (!n || s[n - 1] <= cap * prefix) return Infinity;
  for (let k = n - 1; k >= 0; k--) {
    // Customers k..n-1 are limited to c, 0..k-1 count in full: c must lie in [s[k-1], s[k]] and be <= cap * counted.
    prefix -= s[k];
    const limited = n - k, room = 1 - cap * limited, lo = k ? s[k - 1] : 0;
    const c = room <= 0 ? s[k] : Math.min(s[k], cap * prefix / room);
    if (c > 0 && c >= lo) return c;
  }
  return s[0];
}

