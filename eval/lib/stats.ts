// Seeded randomness, ranking metrics and a stratified paired bootstrap.

/** mulberry32: small, fast, deterministic. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic sample of k items without replacement, returned in original order. */
export function sample<T>(items: T[], k: number, seed: number): T[] {
  if (items.length <= k) return items;
  const r = rng(seed);
  const idx = items.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx
    .slice(0, k)
    .sort((a, b) => a - b)
    .map((i) => items[i]);
}

/** 1-based rank of the oracle in a method's list, 0 if absent. */
export type Rank = number;

export interface Metrics {
  n: number;
  hit1: number;
  hit3: number;
  mrr10: number;
  coverage: number;
}

export function hitAt(rank: Rank, k: number): number {
  return rank > 0 && rank <= k ? 1 : 0;
}
export function rr10(rank: Rank): number {
  return rank > 0 && rank <= 10 ? 1 / rank : 0;
}

export function metrics(rows: Array<{ rank: Rank; covered: boolean }>): Metrics {
  const n = rows.length;
  if (n === 0) return { n: 0, hit1: 0, hit3: 0, mrr10: 0, coverage: 0 };
  let h1 = 0;
  let h3 = 0;
  let mrr = 0;
  let cov = 0;
  for (const r of rows) {
    h1 += hitAt(r.rank, 1);
    h3 += hitAt(r.rank, 3);
    mrr += rr10(r.rank);
    cov += r.covered ? 1 : 0;
  }
  return { n, hit1: h1 / n, hit3: h3 / n, mrr10: mrr / n, coverage: cov / n };
}

export interface Interval {
  mean: number;
  lo: number;
  hi: number;
}

function percentile(sorted: number[], p: number): number {
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/**
 * Paired bootstrap, stratified by stratum (project): each resample redraws questions
 * with replacement inside every project, keeping each project's n. `values[m][i]` is
 * method m's per-question score on question i; every statistic sees the same resample.
 */
export function bootstrap(
  strata: string[],
  values: Record<string, number[]>,
  diffs: Array<[string, string]>,
  resamples: number,
  seed: number,
): { methods: Record<string, Interval>; diffs: Record<string, Interval & { pNotBetter: number }> } {
  const r = rng(seed);
  const groups = new Map<string, number[]>();
  strata.forEach((s, i) => {
    const g = groups.get(s) ?? [];
    g.push(i);
    groups.set(s, g);
  });
  const names = Object.keys(values);
  const dist: Record<string, number[]> = Object.fromEntries(names.map((m) => [m, []]));
  const diffDist: Record<string, number[]> = Object.fromEntries(diffs.map(([a, b]) => [`${a} - ${b}`, []]));
  const n = strata.length;
  for (let b = 0; b < resamples; b++) {
    const sums: Record<string, number> = Object.fromEntries(names.map((m) => [m, 0]));
    for (const idx of groups.values()) {
      for (let j = 0; j < idx.length; j++) {
        const i = idx[Math.floor(r() * idx.length)];
        for (const m of names) sums[m] += values[m][i];
      }
    }
    for (const m of names) dist[m].push(sums[m] / n);
    for (const [a, c] of diffs) diffDist[`${a} - ${c}`].push((sums[a] - sums[c]) / n);
  }
  const summarize = (xs: number[], point: number): Interval => {
    const s = [...xs].sort((a, b) => a - b);
    return { mean: point, lo: percentile(s, 0.025), hi: percentile(s, 0.975) };
  };
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
  const methods = Object.fromEntries(names.map((m) => [m, summarize(dist[m], mean(values[m]))]));
  const outDiffs = Object.fromEntries(
    diffs.map(([a, c]) => {
      const key = `${a} - ${c}`;
      const point = mean(values[a]) - mean(values[c]);
      return [key, { ...summarize(diffDist[key], point), pNotBetter: diffDist[key].filter((d) => d <= 0).length / resamples }];
    }),
  );
  return { methods, diffs: outDiffs };
}
