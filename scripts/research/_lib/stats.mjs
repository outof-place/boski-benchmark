/**
 * Small, dependency-free statistics for published numbers: type-7 quantiles
 * (R's default, same as NumPy's "linear"), Wilson score intervals for shares,
 * and a seeded percentile bootstrap so every interval is reproducible.
 */

/** z for a two-sided 95% interval. */
export const Z95 = 1.959963984540054;

/** Quantile of an ascending-sorted array, Hyndman & Fan type 7. */
export function quantile(sorted, p) {
  if (!sorted.length) return null;
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

const ascending = (values) => values.filter((v) => Number.isFinite(v)).toSorted((a, b) => a - b);

export function median(values) {
  return quantile(ascending(values), 0.5);
}

/** [p25, p75] */
export function iqr(values) {
  const sorted = ascending(values);
  return sorted.length ? [quantile(sorted, 0.25), quantile(sorted, 0.75)] : null;
}

/** Wilson score interval for k successes out of n. */
export function wilson(k, n, z = Z95) {
  if (!n) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  // The bounds are exactly 0 and 1 at the extremes; floats land a hair inside.
  return [k === 0 ? 0 : Math.max(0, centre - half), k === n ? 1 : Math.min(1, centre + half)];
}

/**
 * Difference of two independent proportions p1 − p2 with Newcombe's hybrid
 * score interval (method 10), built from the two Wilson intervals.
 */
export function newcombe(k1, n1, k2, n2, digits = 4) {
  const w1 = wilson(k1, n1);
  const w2 = wilson(k2, n2);
  if (!w1 || !w2) return null;
  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const d = p1 - p2;
  const lo = d - Math.sqrt((p1 - w1[0]) ** 2 + (w2[1] - p2) ** 2);
  const hi = d + Math.sqrt((w1[1] - p1) ** 2 + (p2 - w2[0]) ** 2);
  const round = (x) => Number(x.toFixed(digits));
  return { value: round(d), ci: [round(lo), round(hi)] };
}

/** Share with its Wilson interval; value and bounds rounded for publishing. */
export function share(k, n, digits = 4) {
  const ci = wilson(k, n);
  const round = (x) => Number(x.toFixed(digits));
  return { k, n, value: n ? round(k / n) : null, ci: ci ? [round(ci[0]), round(ci[1])] : null };
}

/** mulberry32: tiny seeded PRNG, uniform in [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher-Yates; returns a new array. */
export function shuffle(items, seed) {
  const random = rng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Percentile bootstrap interval of `statistic` over `values`. */
export function bootstrap(values, statistic, { iterations = 2000, seed = 1, alpha = 0.05 } = {}) {
  if (!values.length) return null;
  const random = rng(seed);
  const stats = [];
  const sample = Array.from({ length: values.length });
  for (let b = 0; b < iterations; b++) {
    for (let i = 0; i < values.length; i++) sample[i] = values[Math.floor(random() * values.length)];
    const s = statistic(sample);
    if (Number.isFinite(s)) stats.push(s);
  }
  stats.sort((a, b) => a - b);
  return [quantile(stats, alpha / 2), quantile(stats, 1 - alpha / 2)];
}
