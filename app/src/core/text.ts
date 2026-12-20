// Text utilities shared by the Forge app and the offline evaluation:
// a small tokenizer, a light English stemmer and an in-memory BM25 ranker.

const STOPWORDS = new Set(
  `a about above after again against all am an and any are aren't as at be because been before being below
  between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each
  few for from further had hadn't has hasn't have haven't having he her here hers herself him himself his how
  i if in into is isn't it it's its itself let's me more most mustn't my myself no nor not of off on once only
  or other ought our ours ourselves out over own same shan't she should shouldn't so some such than that the
  their theirs them themselves then there these they this those through to too under until up very was wasn't
  we were weren't what when where which while who whom why with won't would wouldn't you your yours yourself
  yourselves anyone anybody someone somebody know knows does anything something thing things get got use used
  using want wants need needs please thanks thank hi hello hey also just like still ever one two way ways
  question ask asking asked answer tell us our we're i'm i've should could would may might will shall`
    .split(/\s+/)
    .filter(Boolean),
);

/** Very light suffix stripping so "deploys"/"deployed"/"deploying" meet. */
export function stem(word: string): string {
  if (word.length <= 4) return word;
  // Words that merely end in s ("process", "status", "analysis") keep it.
  if (/(ss|us|is)$/.test(word)) return word;
  const rules: Array<[RegExp, string]> = [
    [/ies$/, "y"],
    [/(ss|us)es$/, "$1"],
    [/(x|ch|sh|z)es$/, "$1"],
    [/([^aeiou])es$/, "$1e"],
    [/ing$/, ""],
    [/edly$/, ""],
    [/ed$/, ""],
    [/ly$/, ""],
    [/ment$/, ""],
    [/s$/, ""],
  ];
  for (const [re, rep] of rules) {
    if (re.test(word)) {
      const out = word.replace(re, rep);
      return out.length >= 3 ? out : word;
    }
  }
  return word;
}

/** Lowercase, split on anything that is not a letter/digit, drop stopwords, stem. */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const raw = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[`*_>#~|[\](){}"“”‘’]/g, " ")
    .split(/[^\p{L}\p{N}.+]+/u);
  const out: string[] = [];
  for (let w of raw) {
    w = w.replace(/^[.+]+|[.+]+$/g, "");
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    if (/^\d+$/.test(w) && w.length < 2) continue;
    out.push(stem(w));
  }
  return out;
}

/**
 * Distinct search keywords for a product search (JQL `text ~`, CQL `siteSearch ~`).
 * Keeps original surface forms (not stems) because the product search does its own analysis.
 */
export function keywords(text: string, max = 6): string[] {
  const seen = new Set<string>();
  const words = (text || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}.+]+/u)
    .map((w) => w.replace(/^[.+]+|[.+]+$/g, ""))
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  // Prefer rarer-looking words first: longer words and words with digits/symbols.
  const scored = words.map((w, i) => ({ w, s: w.length + (/\d/.test(w) ? 4 : 0) + (/[.+]/.test(w) ? 2 : 0) - i * 0.01 }));
  scored.sort((a, b) => b.s - a.s);
  const out: string[] = [];
  for (const { w } of scored) {
    const k = stem(w);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

export interface Bm25Hit {
  id: string;
  score: number;
}

/** Okapi BM25 over an in-memory corpus. Fine for a few hundred thousand short docs. */
export class Bm25Index {
  private readonly k1: number;
  private readonly b: number;
  private docs: string[] = [];
  private lengths: number[] = [];
  private postings = new Map<string, Array<[number, number]>>(); // term -> [docIdx, tf]
  private totalLength = 0;

  constructor(opts: { k1?: number; b?: number } = {}) {
    this.k1 = opts.k1 ?? 1.2;
    this.b = opts.b ?? 0.75;
  }

  get size(): number {
    return this.docs.length;
  }

  add(id: string, text: string): void {
    const idx = this.docs.length;
    const tokens = tokenize(text);
    this.docs.push(id);
    this.lengths.push(tokens.length);
    this.totalLength += tokens.length;
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const [term, n] of tf) {
      let list = this.postings.get(term);
      if (!list) {
        list = [];
        this.postings.set(term, list);
      }
      list.push([idx, n]);
    }
  }

  search(query: string, k = 20): Bm25Hit[] {
    const n = this.docs.length;
    if (n === 0) return [];
    const avgdl = this.totalLength / n || 1;
    const scores = new Map<number, number>();
    const terms = Array.from(new Set(tokenize(query)));
    for (const term of terms) {
      const list = this.postings.get(term);
      if (!list) continue;
      const df = list.length;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const [idx, tf] of list) {
        const dl = this.lengths[idx];
        const s = idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + (this.b * dl) / avgdl)));
        scores.set(idx, (scores.get(idx) ?? 0) + s);
      }
    }
    return Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, k)
      .map(([idx, score]) => ({ id: this.docs[idx], score }));
  }
}

/** Rank a small candidate set (e.g. the top-50 results of a product search) against a query. */
export function rerank<T extends { id: string; text: string }>(query: string, items: T[], k = items.length): Array<T & { score: number }> {
  const index = new Bm25Index();
  for (const it of items) index.add(it.id, it.text);
  const byId = new Map(items.map((it) => [it.id, it] as const));
  return index
    .search(query, k)
    .map((h) => ({ ...(byId.get(h.id) as T), score: h.score }));
}

/** Jaccard similarity of token sets: cheap duplicate-question signal. */
export function tokenOverlap(a: string, b: string): number {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}
