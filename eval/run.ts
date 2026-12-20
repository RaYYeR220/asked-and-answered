// Offline evaluation of the shipped expert-finding ranker on public Apache Jira history.
//
//   node eval/fetch.ts    # once: download + cache raw data (eval/data/raw/, gitignored)
//   node eval/run.ts      # replay every question, write eval/results/expert-routing.json + .questions.csv
//   node eval/render.ts   # render eval/results/expert-routing.md from the JSON
//
// The ranker is imported from app/src/core, never reimplemented, and its evidence is
// built the way app/src/lib/pipeline.ts buildEvidence() builds it for Jira work items.
// For every question we rebuild exactly what was knowable at the moment it was asked:
// only issues created before it are indexed, and each one's assignee, resolution,
// comments and `updated` time are replayed from its changelog as of that instant.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Bm25Index } from "../app/src/core/text.ts";
import { type Evidence, type RankOptions, type Role, type Touch, DEFAULT_ROLE_WEIGHTS, rankExperts } from "../app/src/core/expertise.ts";
import * as C from "./lib/config.ts";
import { assigneeAt, type Issue, loadProject, type ProjectData, resolutionAt, updatedAt } from "./lib/jira.ts";
import { bootstrap, hitAt, type Metrics, metrics, type Rank, sample } from "./lib/stats.ts";

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();

// ---------------------------------------------------------------- methods

const METHODS = [
  {
    id: "ours",
    group: "ours",
    label: "OURS",
    description:
      "rankExperts() with shipped defaults on evidence built like app/src/lib/pipeline.ts buildEvidence() (Jira path): current assignee as resolver (if resolved) or assignee, at = resolution date or last update; reporter at created; one commenter touch per comment; relevance = BM25 re-scored over the retrieved pool with the summary counted twice. Asker excluded; people with no activity in the 180 days before the question passed as inactive.",
  },
  { id: "jiraDefault", group: "baseline", label: "A · Jira default assignee", description: "Lead of the issue's first component that has a lead, else the project lead (what Jira's default assignee does). One guess. Generous: uses the issue's final components and today's leads; when the asker is excluded and is that lead, falls through to the next lead." },
  { id: "mostActive", group: "baseline", label: "B · Most active resolver", description: "People ranked by how many issues they had resolved (as assignee) in the history window before the question; asker excluded." },
  { id: "similarIssues", group: "baseline", label: "C · Similar issues' assignees", description: "Walk the same top-30 BM25 hits in order and take each hit's assignee as of the question time; dedupe; asker excluded." },
  { id: "ours_noInactive", group: "ablation", label: "OURS without inactive filter", description: "OURS, no `inactive` option." },
  { id: "ours_noRecency", group: "ablation", label: "OURS without recency decay", description: "OURS with halfLifeDays = 1e9 (age no longer matters)." },
  { id: "ours_assigneeOnly", group: "ablation", label: "OURS, assignee/resolver touches only", description: "OURS with commenter and reporter touches removed from the evidence." },
  { id: "ours_perPersonComments", group: "ablation", label: "OURS, one commenter touch per person", description: "Adapter variant: one commenter touch per person per item (their latest comment) instead of one per comment." },
  { id: "ours_globalRelevance", group: "ablation", label: "OURS, retrieval-index relevance", description: "Adapter variant: relevance = the BM25 score from the full-history index (summary once) instead of the pool re-score." },
] as const;
type MethodId = (typeof METHODS)[number]["id"];
const METHOD_IDS = METHODS.map((m) => m.id) as MethodId[];
const BASELINES: MethodId[] = ["jiraDefault", "mostActive", "similarIssues"];
const VARIANTS: MethodId[] = ["ours_noInactive", "ours_noRecency", "ours_assigneeOnly", "ours_perPersonComments", "ours_globalRelevance"];

// Parameter sensitivity (selected on the dev window, reported on the test window).
const SWEEP = {
  halfLifeDays: [30, 90, 180, 365, 730, 1e9],
  maxEvidence: [5, 10, 20, 30],
  commenter: [0, 0.1, 0.2, 0.45, 0.7],
  reporter: [0, 0.25, 0.5],
};
interface SweepConfig {
  halfLifeDays: number;
  maxEvidence: number;
  commenter: number;
  reporter: number;
}
const SWEEP_CONFIGS: SweepConfig[] = [];
for (const halfLifeDays of SWEEP.halfLifeDays)
  for (const maxEvidence of SWEEP.maxEvidence)
    for (const commenter of SWEEP.commenter)
      for (const reporter of SWEEP.reporter) SWEEP_CONFIGS.push({ halfLifeDays, maxEvidence, commenter, reporter });
const isDefaultConfig = (c: SweepConfig) =>
  c.halfLifeDays === 180 && c.maxEvidence === 30 && c.commenter === DEFAULT_ROLE_WEIGHTS.commenter && c.reporter === DEFAULT_ROLE_WEIGHTS.reporter;

// ---------------------------------------------------------------- per-question record

interface MethodResult {
  /** Asker excluded (primary slice). */
  excl: Rank;
  coveredExcl: boolean;
  /** Asker allowed (all-issues slice, plain assignee prediction). */
  incl: Rank;
  coveredIncl: boolean;
}

interface QuestionRow {
  project: string;
  key: string;
  created: number;
  window: "dev" | "test";
  selfAssigned: boolean;
  hits: number;
  evidenceTouches: number;
  oracleInEvidence: boolean;
  oracleSeenBefore: boolean;
  oracleActive180d: boolean;
  results: Record<MethodId, MethodResult>;
  /** Diagnostic only: OURS fed each hit's FINAL state (future assignees/comments leak in). */
  leakyRank: Rank;
  oracleInLeakyEvidence: boolean;
  /** Oracle rank per sweep config (asker excluded); only for non-self-assigned questions. */
  sweep?: Rank[];
}

// ---------------------------------------------------------------- helpers

function rankOf(list: string[], oracle: string): Rank {
  const i = list.indexOf(oracle);
  return i < 0 ? 0 : i + 1;
}

class ActivityIndex {
  private events = new Map<string, number[]>();
  add(who: string | null, at: number): void {
    if (!who) return;
    const list = this.events.get(who) ?? [];
    list.push(at);
    this.events.set(who, list);
  }
  finish(): void {
    for (const list of this.events.values()) list.sort((a, b) => a - b);
  }
  /** Any event in [from, to). */
  active(who: string, from: number, to: number): boolean {
    const list = this.events.get(who);
    if (!list) return false;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] < from) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length && list[lo] < to;
  }
}

function buildActivity(issues: Issue[]): ActivityIndex {
  const a = new ActivityIndex();
  for (const i of issues) {
    a.add(i.reporter, i.created);
    for (const s of i.assigneeSpans) a.add(s.who, s.from);
    for (const c of i.comments) a.add(c.author, c.at);
    for (const e of i.resolutionEvents) if (e.resolved) a.add(assigneeAt(i, e.at + 1).who, e.at);
  }
  a.finish();
  return a;
}

const docText = (i: Issue) => `${i.summary}\n${i.description}`;
const queryText = (i: Issue) => `${i.summary}\n${i.description.slice(0, C.DESC_CHARS)}`;

/**
 * Touches for one matching issue as they read at instant `now`, mirroring pipeline.ts:
 * the current assignee is the resolver if the item is done (at = resolution date) and the
 * assignee otherwise (at = last update); the reporter at creation; commenters per comment.
 */
function touchesAt(issue: Issue, now: number, comments: "each" | "perPerson"): Touch[] {
  const touches: Touch[] = [];
  const res = resolutionAt(issue, now);
  const current = assigneeAt(issue, now).who;
  if (current) touches.push({ accountId: current, role: res.resolved ? "resolver" : "assignee", at: iso(res.resolved ? res.at : updatedAt(issue, now)) });
  if (issue.reporter) touches.push({ accountId: issue.reporter, role: "reporter", at: iso(issue.created) });
  if (comments === "each") {
    for (const c of issue.comments) if (c.at < now) touches.push({ accountId: c.author, role: "commenter", at: iso(c.at) });
  } else {
    const latest = new Map<string, number>();
    for (const c of issue.comments) if (c.at < now) latest.set(c.author, c.at);
    for (const [who, at] of latest) touches.push({ accountId: who, role: "commenter", at: iso(at) });
  }
  return touches;
}

/** pipeline.ts re-scores the retrieved pool with a fresh BM25 index, summary counted twice. */
function poolRelevance(pool: Issue[], query: string): Map<string, number> {
  const rel = new Bm25Index();
  for (const i of pool) rel.add(i.key, `${i.summary} ${i.summary} ${i.description}`);
  return new Map(rel.search(query, 40).map((h) => [h.id, h.score] as const));
}

function buildEvidence(pool: Issue[], relevance: (i: Issue, k: number) => number, now: number, comments: "each" | "perPerson"): Evidence[] {
  const out: Evidence[] = [];
  pool.forEach((issue, k) => {
    const score = relevance(issue, k);
    if (score <= 0) return;
    out.push({ id: issue.key, kind: "work-item", title: issue.summary, relevance: score, updatedAt: iso(updatedAt(issue, now)), touches: touchesAt(issue, now, comments), source: "jira" });
  });
  return out;
}

const withoutRoles = (ev: Evidence[], drop: Role[]): Evidence[] => ev.map((e) => ({ ...e, touches: e.touches.filter((t) => !drop.includes(t.role)) }));

function oursList(ev: Evidence[], opts: RankOptions): string[] {
  return rankExperts(ev, opts).ranked.map((c) => c.accountId);
}

// ---------------------------------------------------------------- per-project replay

interface Leakage {
  hitsNotBefore: number;
  touchesNotBefore: number;
}

function evaluateProject(p: ProjectData, leak: Leakage): QuestionRow[] {
  const inRange = p.issues.filter((i) => i.created >= C.ms(C.HISTORY_START) && i.created < C.ms(C.TEST_END));
  const activity = buildActivity(inRange);
  const isQuestion = (i: Issue) => !!i.assignee && !!i.resolution && C.ORACLE_RESOLUTIONS.includes(i.resolution);
  const inWindow = (i: Issue, from: string, to: string) => i.created >= C.ms(from) && i.created < C.ms(to);
  const test = sample(inRange.filter((i) => isQuestion(i) && inWindow(i, C.SPLIT, C.TEST_END)), C.MAX_QUESTIONS_PER_PROJECT, C.SEED);
  const dev = sample(inRange.filter((i) => isQuestion(i) && inWindow(i, C.DEV_START, C.SPLIT)), C.MAX_QUESTIONS_PER_PROJECT, C.SEED + 1);
  const questions = [...dev.map((q) => ({ q, window: "dev" as const })), ...test.map((q) => ({ q, window: "test" as const }))].sort(
    (a, b) => a.q.created - b.q.created || a.q.key.localeCompare(b.q.key),
  );

  const index = new Bm25Index();
  const byKey = new Map(inRange.map((i) => [i.key, i] as const));
  let next = 0;
  const rows: QuestionRow[] = [];

  for (const { q, window } of questions) {
    const now = q.created;
    while (next < inRange.length && inRange[next].created < now) {
      index.add(inRange[next].key, docText(inRange[next]));
      next++;
    }
    const oracle = q.assignee as string;
    const asker = q.reporter;
    const nowDate = new Date(now);
    const hits = index.search(queryText(q), C.TOP_K);
    const hitIssues = hits.map((h) => byKey.get(h.id) as Issue);
    for (const h of hitIssues) if (h.created >= now) leak.hitsNotBefore++;

    const query = queryText(q);
    const pool = poolRelevance(hitIssues, query);
    const poolScore = (i: Issue) => pool.get(i.key) ?? 0;
    const globalScore = (_i: Issue, k: number) => hits[k].score;
    const evidence = buildEvidence(hitIssues, poolScore, now, "each");
    const evidencePerPerson = buildEvidence(hitIssues, poolScore, now, "perPerson");
    const evidenceGlobalRel = buildEvidence(hitIssues, globalScore, now, "each");
    for (const ev of [evidence, evidencePerPerson, evidenceGlobalRel])
      for (const e of ev) {
        if (Date.parse(e.updatedAt as string) >= now) leak.touchesNotBefore++;
        for (const t of e.touches) if (Date.parse(t.at as string) >= now) leak.touchesNotBefore++;
      }

    const people = new Set<string>();
    for (const e of evidence) for (const t of e.touches) people.add(t.accountId);
    const inactive = [...people].filter((who) => who !== asker && !activity.active(who, now - C.INACTIVE_MS, now));
    const exclude = asker ? [asker] : [];

    // Baseline A: Jira default assignee.
    const compLead = q.components.map((c) => p.componentLeads.get(c)).find((x): x is string => !!x) ?? null;
    const aChain = [compLead, p.projectLead].filter((x): x is string => !!x);
    const aIncl = aChain.slice(0, 1);
    const aExcl = aChain.filter((x) => x !== asker).slice(0, 1);

    // Baseline B: most resolved issues before the question.
    const counts = new Map<string, number>();
    for (let k = 0; k < next; k++) {
      const r = resolutionAt(inRange[k], now);
      if (r.resolved && r.resolver) counts.set(r.resolver, (counts.get(r.resolver) ?? 0) + 1);
    }
    const bIncl = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([who]) => who);
    const bExcl = bIncl.filter((x) => x !== asker);

    // Baseline C: assignees of similar issues, in hit order.
    const cIncl: string[] = [];
    for (const h of hitIssues) {
      const who = assigneeAt(h, now).who;
      if (who && !cIncl.includes(who)) cIncl.push(who);
    }
    const cExcl = cIncl.filter((x) => x !== asker);

    const base: RankOptions = { now: nowDate, inactive };
    const lists: Record<MethodId, { excl: string[]; incl: string[] }> = {
      ours: { excl: oursList(evidence, { ...base, exclude }), incl: oursList(evidence, base) },
      jiraDefault: { excl: aExcl, incl: aIncl },
      mostActive: { excl: bExcl, incl: bIncl },
      similarIssues: { excl: cExcl, incl: cIncl },
      ours_noInactive: { excl: oursList(evidence, { now: nowDate, exclude }), incl: oursList(evidence, { now: nowDate }) },
      ours_noRecency: { excl: oursList(evidence, { ...base, exclude, halfLifeDays: 1e9 }), incl: oursList(evidence, { ...base, halfLifeDays: 1e9 }) },
      ours_assigneeOnly: (() => {
        const ev = withoutRoles(evidence, ["commenter", "reporter"]);
        return { excl: oursList(ev, { ...base, exclude }), incl: oursList(ev, base) };
      })(),
      ours_perPersonComments: { excl: oursList(evidencePerPerson, { ...base, exclude }), incl: oursList(evidencePerPerson, base) },
      ours_globalRelevance: { excl: oursList(evidenceGlobalRel, { ...base, exclude }), incl: oursList(evidenceGlobalRel, base) },
    };
    // Diagnostic: what a naive evaluation that skips the as-of replay would report.
    const evidenceLeaky = buildEvidence(hitIssues, poolScore, Number.POSITIVE_INFINITY, "each");
    const leakyList = oursList(evidenceLeaky, { ...base, exclude });

    const results = Object.fromEntries(
      METHOD_IDS.map((m) => [
        m,
        { excl: rankOf(lists[m].excl, oracle), coveredExcl: lists[m].excl.length > 0, incl: rankOf(lists[m].incl, oracle), coveredIncl: lists[m].incl.length > 0 },
      ]),
    ) as Record<MethodId, MethodResult>;

    const selfAssigned = oracle === asker;
    const row: QuestionRow = {
      project: p.key,
      key: q.key,
      created: now,
      window,
      selfAssigned,
      hits: evidence.length,
      evidenceTouches: evidence.reduce((s, e) => s + e.touches.length, 0),
      oracleInEvidence: evidence.some((e) => e.touches.some((t) => t.accountId === oracle)),
      oracleSeenBefore: activity.active(oracle, -Infinity, now),
      oracleActive180d: activity.active(oracle, now - C.INACTIVE_MS, now),
      results,
      leakyRank: rankOf(leakyList, oracle),
      oracleInLeakyEvidence: evidenceLeaky.some((e) => e.touches.some((t) => t.accountId === oracle)),
    };
    if (!selfAssigned) {
      row.sweep = SWEEP_CONFIGS.map((cfg) =>
        rankOf(
          oursList(evidence, {
            ...base,
            exclude,
            halfLifeDays: cfg.halfLifeDays,
            maxEvidence: cfg.maxEvidence,
            roleWeights: { commenter: cfg.commenter, reporter: cfg.reporter },
          }),
          oracle,
        ),
      );
    }
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------- aggregation

type SliceName = "primary" | "all" | "allAskerExcluded" | "devPrimary";
const SLICES: Record<SliceName, { window: "dev" | "test"; filter: (r: QuestionRow) => boolean; mode: "excl" | "incl"; description: string }> = {
  primary: { window: "test", filter: (r) => !r.selfAssigned, mode: "excl", description: "Test window, assignee ≠ reporter, asker excluded from every method. The headline." },
  all: { window: "test", filter: () => true, mode: "incl", description: "Test window, every Fixed/Done issue, asker NOT excluded (plain assignee prediction; most Apache issues are filed and fixed by the same person)." },
  allAskerExcluded: { window: "test", filter: () => true, mode: "excl", description: "Test window, every Fixed/Done issue, asker excluded: self-assigned issues are unwinnable by construction." },
  devPrimary: { window: "dev", filter: (r) => !r.selfAssigned, mode: "excl", description: "Replication on the 6 months before S (also the window used to pick suggested parameters)." },
};

function sliceRows(rows: QuestionRow[], s: SliceName): QuestionRow[] {
  const def = SLICES[s];
  return rows.filter((r) => r.window === def.window && def.filter(r));
}

function methodMetrics(rows: QuestionRow[], m: MethodId, mode: "excl" | "incl"): Metrics {
  return metrics(rows.map((r) => ({ rank: r.results[m][mode], covered: mode === "excl" ? r.results[m].coveredExcl : r.results[m].coveredIncl })));
}

function sanity(rows: QuestionRow[]) {
  const n = rows.length;
  const share = (f: (r: QuestionRow) => boolean) => (n ? rows.filter(f).length / n : 0);
  const avg = (f: (r: QuestionRow) => number) => (n ? rows.reduce((s, r) => s + f(r), 0) / n : 0);
  return {
    n,
    selfAssigned: share((r) => r.selfAssigned),
    oracleInEvidence: share((r) => r.oracleInEvidence),
    oracleSeenBefore: share((r) => r.oracleSeenBefore),
    oracleActive180d: share((r) => r.oracleActive180d),
    meanHits: avg((r) => r.hits),
    meanEvidenceTouches: avg((r) => r.evidenceTouches),
  };
}

function gitInfo() {
  const git = (...a: string[]) => {
    try {
      return execFileSync("git", a, { cwd: C.REPO_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const coreDir = path.join(C.REPO_DIR, "app", "src", "core");
  const files = fs
    .readdirSync(coreDir)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => {
      const rel = `app/src/core/${f}`;
      return {
        path: rel,
        gitBlob: git("hash-object", rel),
        sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(coreDir, f))).digest("hex"),
      };
    });
  const status = git("status", "--porcelain", "--", "app/src/core");
  return {
    head: git("rev-parse", "HEAD"),
    lastCommitTouchingCore: git("log", "-1", "--format=%H", "--", "app/src/core") || null,
    coreTree: git("rev-parse", "HEAD:app/src/core"),
    coreUncommittedChanges: status === null ? null : status.length > 0,
    coreFiles: files,
  };
}

// ---------------------------------------------------------------- main

const started = Date.now();
const leak: Leakage = { hitsNotBefore: 0, touchesNotBefore: 0 };
const allRows: QuestionRow[] = [];
const dataInfo: Record<string, unknown> = {};
for (const key of C.PROJECTS) {
  const t0 = Date.now();
  const p = loadProject(key);
  const inRange = p.issues.filter((i) => i.created >= C.ms(C.HISTORY_START) && i.created < C.ms(C.TEST_END));
  const rows = evaluateProject(p, leak);
  allRows.push(...rows);
  dataInfo[key] = {
    fetchedAt: p.fetchedAt,
    issuesFetched: p.issues.length,
    issuesInHistoryAndTestRange: inRange.length,
    componentsWithLead: p.componentLeads.size,
    distinctComponentLeads: new Set(p.componentLeads.values()).size,
    projectLeadKnown: !!p.projectLead,
    botAccountsDropped: p.bots.size,
  };
  const t = rows.filter((r) => r.window === "test");
  console.log(`${key}: ${p.issues.length} issues, ${t.length} test questions (${t.filter((r) => !r.selfAssigned).length} not self-assigned), ${rows.length - t.length} dev, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
if (leak.hitsNotBefore || leak.touchesNotBefore) throw new Error(`time leakage detected: ${JSON.stringify(leak)}`);

const results: Record<string, unknown> = {};
for (const s of Object.keys(SLICES) as SliceName[]) {
  const rows = sliceRows(allRows, s);
  const mode = SLICES[s].mode;
  const perProject: Record<string, Record<string, Metrics>> = {};
  for (const key of C.PROJECTS) {
    const pr = rows.filter((r) => r.project === key);
    perProject[key] = Object.fromEntries(METHOD_IDS.map((m) => [m, methodMetrics(pr, m, mode)]));
  }
  results[s] = {
    description: SLICES[s].description,
    perProject,
    pooled: Object.fromEntries(METHOD_IDS.map((m) => [m, methodMetrics(rows, m, mode)])),
    sanity: { perProject: Object.fromEntries(C.PROJECTS.map((k) => [k, sanity(rows.filter((r) => r.project === k))])), pooled: sanity(rows) },
  };
}

// Bootstrap on the primary slice, stratified by project, same resamples for every statistic.
const primary = sliceRows(allRows, "primary");
const strata = primary.map((r) => r.project);
const perQ = (f: (rank: Rank) => number) => Object.fromEntries(METHOD_IDS.map((m) => [m, primary.map((r) => f(r.results[m].excl))]));
const pooledPrimary = (results.primary as { pooled: Record<MethodId, Metrics> }).pooled;
const bestBaseline = [...BASELINES].sort((a, b) => pooledPrimary[b].hit3 - pooledPrimary[a].hit3 || pooledPrimary[b].mrr10 - pooledPrimary[a].mrr10)[0];
const diffPairs: Array<[string, string]> = [...BASELINES.map((b): [string, string] => ["ours", b]), ...VARIANTS.map((v): [string, string] => [v, "ours"])];
const bsHit3 = bootstrap(strata, perQ((r) => hitAt(r, 3)), diffPairs, C.BOOTSTRAP_RESAMPLES, C.SEED);
const bsHit1 = bootstrap(strata, perQ((r) => hitAt(r, 1)), diffPairs, C.BOOTSTRAP_RESAMPLES, C.SEED);
const bsMrr = bootstrap(strata, perQ((r) => (r > 0 && r <= 10 ? 1 / r : 0)), diffPairs, C.BOOTSTRAP_RESAMPLES, C.SEED);
// Same comparison on the independent dev window (replication).
const devPrimary = sliceRows(allRows, "devPrimary");
const devPerQ = (f: (rank: Rank) => number) => Object.fromEntries(METHOD_IDS.map((m) => [m, devPrimary.map((r) => f(r.results[m].excl))]));
const devStrata = devPrimary.map((r) => r.project);
const baselinePairs: Array<[string, string]> = BASELINES.map((b) => ["ours", b]);
const bsDev = {
  hit1: bootstrap(devStrata, devPerQ((r) => hitAt(r, 1)), baselinePairs, C.BOOTSTRAP_RESAMPLES, C.SEED).diffs,
  hit3: bootstrap(devStrata, devPerQ((r) => hitAt(r, 3)), baselinePairs, C.BOOTSTRAP_RESAMPLES, C.SEED).diffs,
};

// Parameter sensitivity: choose on dev (primary-style questions), report on test.
const sweepScore = (rows: QuestionRow[], i: number) => {
  const m = metrics(rows.map((r) => ({ rank: (r.sweep as Rank[])[i], covered: true })));
  return { n: m.n, hit1: m.hit1, hit3: m.hit3, mrr10: m.mrr10 };
};
const devRows = sliceRows(allRows, "devPrimary");
const scored = SWEEP_CONFIGS.map((cfg, i) => ({ config: cfg, dev: sweepScore(devRows, i), test: sweepScore(primary, i) }));
const byDev = [...scored].sort((a, b) => b.dev.hit3 - a.dev.hit3 || b.dev.mrr10 - a.dev.mrr10 || b.dev.hit1 - a.dev.hit1);
const byDevHit1 = [...scored].sort((a, b) => b.dev.hit1 - a.dev.hit1 || b.dev.mrr10 - a.dev.mrr10 || b.dev.hit3 - a.dev.hit3);
const defaultIdx = SWEEP_CONFIGS.findIndex(isDefaultConfig);
const defaultEntry = scored[defaultIdx];
// Is the dev-selected config better than the shipped default on the (untouched) test window?
const sweepBootstrap = (chosen: (typeof scored)[number]) => {
  const i = scored.indexOf(chosen);
  const per = (f: (r: Rank) => number) => ({ chosen: primary.map((r) => f((r.sweep as Rank[])[i])), default: primary.map((r) => f((r.sweep as Rank[])[defaultIdx])) });
  return {
    hit1: bootstrap(strata, per((r) => hitAt(r, 1)), [["chosen", "default"]], C.BOOTSTRAP_RESAMPLES, C.SEED).diffs["chosen - default"],
    hit3: bootstrap(strata, per((r) => hitAt(r, 3)), [["chosen", "default"]], C.BOOTSTRAP_RESAMPLES, C.SEED).diffs["chosen - default"],
  };
};

const out = {
  title: "Asked & Answered — expert-routing offline evaluation",
  generatedAt: new Date().toISOString(),
  runtimeSeconds: Math.round((Date.now() - started) / 1000),
  runtime: { node: process.version, platform: process.platform },
  code: gitInfo(),
  data: {
    source: `${C.JIRA_BASE} (public, anonymous REST API v2)`,
    note: "Person identifiers are used only in memory; this file and the CSV contain aggregates and public issue keys only.",
    projects: dataInfo,
  },
  setup: {
    projects: C.PROJECTS,
    historyStart: C.HISTORY_START,
    split: C.SPLIT,
    testEnd: C.TEST_END,
    devStart: C.DEV_START,
    question: `Issues created in [split, testEnd) with resolution in {${C.ORACLE_RESOLUTIONS.join(", ")}} and a non-empty assignee.`,
    oracle: "The question issue's final assignee.",
    asker: "The question issue's reporter.",
    queryText: `summary + first ${C.DESC_CHARS} characters of description, both as originally filed (edits undone via changelog)`,
    index: "Bm25Index from app/src/core/text.ts over summary + description (as filed) of every issue created in [historyStart, question time); built incrementally in time order.",
    topK: C.TOP_K,
    retrieval:
      "The product retrieves candidates with Jira JQL text search (6 keywords OR'd, ORDER BY updated DESC, 40 results) and then re-scores them with BM25. Offline, the top 30 issues by BM25 over the whole visible history stand in for that search (Jira's search index cannot be replayed as of a past date).",
    evidence:
      "Built like app/src/lib/pipeline.ts buildEvidence(): each retrieved issue becomes Evidence{kind:'work-item', source:'jira', relevance: BM25 over the retrieved pool (summary twice + description) for the question text, updatedAt: last update before the question}; touches replayed as of question time: current assignee as resolver if resolved (at = resolution time) else assignee (at = last update); reporter (at = created); one commenter touch per comment before the question. Bot/CI accounts are dropped (the product drops app accounts).",
    inactive: `People with no activity (reported, was assigned, resolved, commented) in the ${C.INACTIVE_DAYS} days before the question.`,
    maxQuestionsPerProject: C.MAX_QUESTIONS_PER_PROJECT,
    seed: C.SEED,
    bootstrap: { resamples: C.BOOTSTRAP_RESAMPLES, stratifiedBy: "project", paired: true, interval: "percentile 95%" },
  },
  methods: METHODS,
  leakageChecks: {
    ...leak,
    description: "Counts of BM25 hits created at/after the question and of evidence touches timestamped at/after it. Must be 0; the run aborts otherwise.",
    naiveFinalStateDemo: (() => {
      const m = metrics(primary.map((r) => ({ rank: r.leakyRank, covered: true })));
      return {
        description: "Same questions and hits, but each hit's FINAL assignee/resolution/comments are used instead of the as-of replay (i.e. future information leaks in). Shows how much a naive offline evaluation would overstate OURS.",
        slice: "primary",
        hit1: m.hit1,
        hit3: m.hit3,
        mrr10: m.mrr10,
        oracleInEvidence: primary.filter((r) => r.oracleInLeakyEvidence).length / (primary.length || 1),
      };
    })(),
  },
  results,
  bootstrap: {
    slice: "primary",
    bestBaseline,
    hit3: bsHit3,
    hit1: bsHit1,
    mrr10: bsMrr,
    devReplication: { slice: "devPrimary", ...bsDev },
  },
  sweep: {
    note: "Sensitivity of rankExperts() options. Ranked on the dev window (6 months before S), then read off the test window, so test numbers for the chosen row are not tuned on test.",
    grid: SWEEP,
    configsTried: SWEEP_CONFIGS.length,
    default: defaultEntry,
    bestOnDev: { ...byDev[0], testDiffVsDefault: sweepBootstrap(byDev[0]) },
    bestOnDevByHit1: { ...byDevHit1[0], testDiffVsDefault: sweepBootstrap(byDevHit1[0]) },
    top10OnDev: byDev.slice(0, 10),
    top10OnDevByHit1: byDevHit1.slice(0, 10),
    marginal: Object.fromEntries(
      (["halfLifeDays", "maxEvidence", "commenter", "reporter"] as const).map((k) => [
        k,
        SWEEP[k].map((v) => {
          // Vary one knob, keep the others at the shipped defaults.
          const s = scored.find((x) => x.config[k] === v && (Object.keys(x.config) as Array<keyof SweepConfig>).every((o) => o === k || x.config[o] === defaultEntry.config[o]));
          return { value: v, dev: s?.dev, test: s?.test };
        }),
      ]),
    ),
  },
};

fs.mkdirSync(C.RESULTS_DIR, { recursive: true });
fs.writeFileSync(path.join(C.RESULTS_DIR, "expert-routing.json"), `${JSON.stringify(out, null, 2)}\n`);

const csvHead = ["project", "issue", "created", "window", "self_assigned", "oracle_in_evidence", "oracle_seen_before", "oracle_active_180d", ...METHOD_IDS.map((m) => `rank_${m}`), ...METHOD_IDS.map((m) => `rank_${m}_asker_allowed`)];
const csv = [csvHead.join(",")];
for (const r of allRows) {
  const b = (x: boolean) => (x ? 1 : 0);
  csv.push(
    [
      r.project,
      r.key,
      iso(r.created).slice(0, 10),
      r.window,
      b(r.selfAssigned),
      b(r.oracleInEvidence),
      b(r.oracleSeenBefore),
      b(r.oracleActive180d),
      ...METHOD_IDS.map((m) => r.results[m].excl || ""),
      ...METHOD_IDS.map((m) => r.results[m].incl || ""),
    ].join(","),
  );
}
fs.writeFileSync(path.join(C.RESULTS_DIR, "expert-routing.questions.csv"), `${csv.join("\n")}\n`);

const pm = pooledPrimary;
console.log(`\nprimary slice, pooled (n=${pm.ours.n}):`);
for (const m of METHODS) console.log(`  ${m.label.padEnd(40)} hit@1 ${pm[m.id].hit1.toFixed(3)}  hit@3 ${pm[m.id].hit3.toFixed(3)}  mrr@10 ${pm[m.id].mrr10.toFixed(3)}  cov ${pm[m.id].coverage.toFixed(2)}`);
console.log(`best baseline: ${bestBaseline}; diff hit@3 ${JSON.stringify(bsHit3.diffs[`ours - ${bestBaseline}`])}`);
console.log(`wrote eval/results/expert-routing.json and expert-routing.questions.csv in ${((Date.now() - started) / 1000).toFixed(0)}s`);
