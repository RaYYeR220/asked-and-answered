// Renders eval/results/expert-routing.md from eval/results/expert-routing.json.
// Every number in the Markdown comes from the JSON; nothing is typed by hand.
//
//   node eval/render.ts

import fs from "node:fs";
import path from "node:path";
import { RESULTS_DIR } from "./lib/config.ts";

interface Metrics {
  n: number;
  hit1: number;
  hit3: number;
  mrr10: number;
  coverage: number;
}
interface Interval {
  mean: number;
  lo: number;
  hi: number;
  pNotBetter?: number;
}
interface Sanity {
  n: number;
  selfAssigned: number;
  oracleInEvidence: number;
  oracleSeenBefore: number;
  oracleActive180d: number;
  meanHits: number;
  meanEvidenceTouches: number;
}
interface Slice {
  description: string;
  perProject: Record<string, Record<string, Metrics>>;
  pooled: Record<string, Metrics>;
  sanity: { perProject: Record<string, Sanity>; pooled: Sanity };
}
interface SweepScore {
  n: number;
  hit1: number;
  hit3: number;
  mrr10: number;
}
interface SweepEntry {
  config: Record<string, number>;
  dev: SweepScore;
  test: SweepScore;
  testDiffVsDefault?: { hit1: Interval; hit3: Interval };
}
interface Results {
  title: string;
  generatedAt: string;
  runtime: { node: string; platform: string };
  code: { head: string | null; coreUncommittedChanges: boolean | null; coreFiles: Array<{ path: string; gitBlob: string | null; sha256: string }> };
  data: { source: string; projects: Record<string, { fetchedAt: string; issuesInHistoryAndTestRange: number; componentsWithLead: number; distinctComponentLeads: number; botAccountsDropped: number }> };
  setup: Record<string, unknown> & { projects: string[]; split: string; testEnd: string; historyStart: string; devStart: string; topK: number; seed: number };
  methods: Array<{ id: string; group: string; label: string; description: string }>;
  leakageChecks: { hitsNotBefore: number; touchesNotBefore: number; naiveFinalStateDemo: { hit1: number; hit3: number; mrr10: number; oracleInEvidence: number } };
  results: Record<"primary" | "all" | "allAskerExcluded" | "devPrimary", Slice>;
  bootstrap: { devReplication: { hit1: Record<string, Interval>; hit3: Record<string, Interval> }; bestBaseline: string; hit1: { methods: Record<string, Interval>; diffs: Record<string, Interval> }; hit3: { methods: Record<string, Interval>; diffs: Record<string, Interval> }; mrr10: { methods: Record<string, Interval>; diffs: Record<string, Interval> } };
  sweep: {
    note: string;
    grid: Record<string, number[]>;
    configsTried: number;
    default: SweepEntry;
    bestOnDev: SweepEntry;
    bestOnDevByHit1: SweepEntry;
    marginal: Record<string, Array<{ value: number; dev: SweepScore; test: SweepScore }>>;
  };
}

const r = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, "expert-routing.json"), "utf8")) as Results;
const label = Object.fromEntries(r.methods.map((m) => [m.id, m.label]));
const projects = r.setup.projects;

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const pp = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(100 * x).toFixed(1)} pp`;
const ci = (i: Interval) => `${pct(i.mean)} (${pct(i.lo)}–${pct(i.hi)})`;
const ciDiff = (i: Interval) => `${pp(i.mean)} (${pp(i.lo)} … ${pp(i.hi)})`;
const dec = (x: number) => x.toFixed(3);
const sdec = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(3)}`;
const ciDec = (i: Interval) => `${dec(i.mean)} (${dec(i.lo)}–${dec(i.hi)})`;
const ciDiffDec = (i: Interval) => `${sdec(i.mean)} (${sdec(i.lo)} … ${sdec(i.hi)})`;
const num = (x: number) => (x >= 1e8 ? "∞" : String(x));
const date = (s: string) => s.slice(0, 10);
const table = (head: string[], rows: string[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map((_, i) => (i === 0 ? "---" : "---:")).join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");

const out: string[] = [];
const P = r.results.primary;
const best = r.bootstrap.bestBaseline;
const pooled = P.pooled;
const dHit3 = r.bootstrap.hit3.diffs[`ours - ${best}`];
const dHit1 = r.bootstrap.hit1.diffs[`ours - ${best}`];

out.push(`# ${r.title}`);
out.push("");
out.push(
  `_Rendered by \`eval/render.ts\` from \`expert-routing.json\` (generated ${r.generatedAt}). Ranker code: ${r.code.coreFiles.map((f) => `\`${f.path}\` blob \`${(f.gitBlob ?? f.sha256).slice(0, 12)}\``).join(", ")}${r.code.head ? ` at commit \`${r.code.head.slice(0, 12)}\`` : ""}${r.code.coreUncommittedChanges ? " (uncommitted at run time)" : ""}._`,
);
out.push("");
out.push("## Headline");
out.push("");
out.push(
  `On **${pooled.ours.n} real questions** from ${projects.join(", ")} (Apache Jira issues filed ${date(r.setup.split)} – ${date(r.setup.testEnd)} and fixed by someone other than the person who filed them), ` +
    `the shipped ranker puts the person who actually fixed it in its top 3 **${pct(pooled.ours.hit3)}** of the time, versus ${pct(pooled[best].hit3)} for the best baseline (${label[best]}). ` +
    `Paired difference: **${ciDiff(dHit3)}** (95% bootstrap CI). At top 1 the difference is ${ciDiff(dHit1)}.`,
);
out.push("");
out.push(
  `Only ${pct(P.sanity.pooled.oracleInEvidence)} of these questions have the right person anywhere in the evidence (top ${r.setup.topK} matching issues), so that is the ceiling for any ranker over this evidence; ` +
    `OURS reaches ${pct(pooled.ours.hit3 / P.sanity.pooled.oracleInEvidence)} of that ceiling at top 3.`,
);
out.push("");

out.push("## Primary slice, pooled");
out.push("");
out.push(P.description);
out.push("");
const order = r.methods.map((m) => m.id);
out.push(
  table(
    ["Method", "hit@1 (95% CI)", "hit@3 (95% CI)", "MRR@10 (95% CI)", "coverage", "n"],
    order.map((m) => [label[m], ci(r.bootstrap.hit1.methods[m]), ci(r.bootstrap.hit3.methods[m]), ciDec(r.bootstrap.mrr10.methods[m]), pct(pooled[m].coverage), String(pooled[m].n)]),
  ),
);
out.push("");
out.push("Paired differences on the same questions (stratified bootstrap by project, 95% CI):");
out.push("");
out.push(
  table(
    ["Comparison", "Δ hit@1", "Δ hit@3", "Δ MRR@10"],
    Object.keys(r.bootstrap.hit3.diffs).map((k) => {
      const [a, b] = k.split(" - ");
      return [`${label[a]} − ${label[b]}`, ciDiff(r.bootstrap.hit1.diffs[k]), ciDiff(r.bootstrap.hit3.diffs[k]), ciDiffDec(r.bootstrap.mrr10.diffs[k])];
    }),
  ),
);
out.push("");

out.push("## Primary slice, per project");
out.push("");
out.push(
  table(
    ["Method", ...projects.map((p) => `${p} hit@1 / hit@3 / MRR`)],
    order.map((m) => [label[m], ...projects.map((p) => {
      const x = P.perProject[p][m];
      return `${pct(x.hit1)} / ${pct(x.hit3)} / ${x.mrr10.toFixed(3)}`;
    })]),
  ),
);
out.push("");
out.push(`n per project: ${projects.map((p) => `${p} ${P.perProject[p].ours.n}`).join(", ")}.`);
out.push("");

out.push("## Sanity checks");
out.push("");
const sanityRows = (s: Slice) =>
  [...projects.map((p) => [p, s.sanity.perProject[p]] as const), ["pooled", s.sanity.pooled] as const].map(([name, x]) => [
    name,
    String(x.n),
    pct(x.oracleInEvidence),
    pct(x.oracleSeenBefore),
    pct(x.oracleActive180d),
    x.meanEvidenceTouches.toFixed(0),
  ]);
out.push("Primary slice. *Oracle in evidence*: the person who fixed it appears (any role) on one of the top-30 matching issues as of question time, the ceiling for OURS. *Seen before*: any activity in the history before the question. *Active 180d*: activity in the 180 days before.");
out.push("");
out.push(table(["Project", "n", "oracle in evidence", "oracle seen before", "oracle active 180d", "touches / question"], sanityRows(P)));
out.push("");
const all = r.results.all;
out.push(
  `Share of all Fixed/Done test issues that were filed and fixed by the same person (excluded from the primary slice): ${projects.map((p) => `${p} ${pct(all.sanity.perProject[p].selfAssigned)}`).join(", ")}; pooled ${pct(all.sanity.pooled.selfAssigned)}.`,
);
out.push("");
out.push(
  `Time-leakage guards: ${r.leakageChecks.hitsNotBefore} BM25 hits created at/after their question, ${r.leakageChecks.touchesNotBefore} evidence touches timestamped at/after their question (the run aborts if either is non-zero).`,
);
out.push("");
const naive = r.leakageChecks.naiveFinalStateDemo;
out.push(
  `Why the replay matters: feeding OURS each matching issue's *final* state (assignee, resolution, comments as of the download) instead of its state at question time would report hit@1 ${pct(naive.hit1)}, hit@3 ${pct(naive.hit3)} and an oracle-in-evidence rate of ${pct(naive.oracleInEvidence)} on the same questions, versus ${pct(pooled.ours.hit1)}, ${pct(pooled.ours.hit3)} and ${pct(P.sanity.pooled.oracleInEvidence)} with the leak-free replay.`,
);
out.push("");
out.push("Data per project:");
out.push("");
out.push(
  table(
    ["Project", "issues indexed (history + test window)", "components with a lead", "distinct component leads", "bot accounts dropped", "fetched"],
    projects.map((p) => {
      const d = r.data.projects[p];
      return [p, String(d.issuesInHistoryAndTestRange), String(d.componentsWithLead), String(d.distinctComponentLeads), String(d.botAccountsDropped), date(d.fetchedAt)];
    }),
  ),
);
out.push("");

out.push("## Other slices (pooled)");
out.push("");
for (const s of ["all", "allAskerExcluded", "devPrimary"] as const) {
  const sl = r.results[s];
  out.push(`### ${s}`);
  out.push("");
  out.push(sl.description);
  out.push("");
  out.push(
    table(
      ["Method", "hit@1", "hit@3", "MRR@10", "coverage", "n"],
      order.map((m) => [label[m], pct(sl.pooled[m].hit1), pct(sl.pooled[m].hit3), sl.pooled[m].mrr10.toFixed(3), pct(sl.pooled[m].coverage), String(sl.pooled[m].n)]),
    ),
  );
  out.push("");
  if (s === "devPrimary") {
    const dv = r.bootstrap.devReplication;
    out.push(
      `Paired differences on this window (same bootstrap): ${Object.keys(dv.hit3)
        .map((k) => `${label[k.split(" - ")[1]]}: Δ hit@1 ${ciDiff(dv.hit1[k])}, Δ hit@3 ${ciDiff(dv.hit3[k])}`)
        .join("; ")}.`,
    );
    out.push("");
  }
  out.push(`Per project hit@3 (OURS / best of A–C): ${projects.map((p) => {
    const pp_ = sl.perProject[p];
    const b = ["jiraDefault", "mostActive", "similarIssues"].sort((x, y) => pp_[y].hit3 - pp_[x].hit3)[0];
    return `${p} ${pct(pp_.ours.hit3)} / ${pct(pp_[b].hit3)} (${label[b].split(" ·")[0]})`;
  }).join("; ")}. Oracle in evidence: ${pct(sl.sanity.pooled.oracleInEvidence)}.`);
  out.push("");
}

out.push("## Parameter sensitivity");
out.push("");
out.push(`${r.sweep.note} ${r.sweep.configsTried} configurations of \`rankExperts()\` options, evidence held fixed.`);
out.push("");
const cfg = (c: Record<string, number>) => `halfLife ${num(c.halfLifeDays)} d, maxEvidence ${c.maxEvidence}, commenter ${c.commenter}, reporter ${c.reporter}`;
const sw = r.sweep;
out.push(
  table(
    ["Configuration", "dev hit@1", "dev hit@3", "test hit@1", "test hit@3", "test Δ hit@1 vs default", "test Δ hit@3 vs default"],
    [
      ["Shipped default", sw.default],
      ["Best on dev by hit@3", sw.bestOnDev],
      ["Best on dev by hit@1", sw.bestOnDevByHit1],
    ].map(([name, e]) => {
      const x = e as SweepEntry;
      return [
        `${name}: ${cfg(x.config)}`,
        pct(x.dev.hit1),
        pct(x.dev.hit3),
        pct(x.test.hit1),
        pct(x.test.hit3),
        x.testDiffVsDefault ? ciDiff(x.testDiffVsDefault.hit1) : "—",
        x.testDiffVsDefault ? ciDiff(x.testDiffVsDefault.hit3) : "—",
      ];
    }),
  ),
);
out.push("");
out.push("One knob at a time (others at the shipped default):");
out.push("");
for (const [k, list] of Object.entries(sw.marginal)) {
  out.push(
    table(
      [k, "dev hit@1", "dev hit@3", "test hit@1", "test hit@3"],
      list.map((e) => [num(e.value), pct(e.dev.hit1), pct(e.dev.hit3), pct(e.test.hit1), pct(e.test.hit3)]),
    ),
  );
  out.push("");
}

out.push("## Setup");
out.push("");
out.push(
  `- Source: ${r.data.source}. Projects: ${projects.join(", ")}.\n` +
    `- History: issues created from ${date(r.setup.historyStart)}; split S = ${date(r.setup.split)}; test questions created ${date(r.setup.split)} – ${date(r.setup.testEnd)}; dev window ${date(r.setup.devStart)} – ${date(r.setup.split)}.\n` +
    ["question", "oracle", "asker", "queryText", "index", "retrieval", "evidence", "inactive"].map((k) => `- ${k}: ${String(r.setup[k])}`).join("\n") +
    `\n- Seed ${r.setup.seed}; bootstrap ${JSON.stringify(r.setup.bootstrap)}.\n- Runtime: Node ${r.runtime.node} on ${r.runtime.platform}.`,
);
out.push("");
out.push("Methods:");
out.push("");
for (const m of r.methods) out.push(`- **${m.label}** (${m.group}): ${m.description}`);
out.push("");

fs.writeFileSync(path.join(RESULTS_DIR, "expert-routing.md"), `${out.join("\n")}\n`);
console.log("wrote eval/results/expert-routing.md");
