// Fills the numbers in README.md, CLAIMS.md and JUDGES.md from eval/results/expert-routing.json.
// Every figure between <!-- eval:NAME --> and <!-- /eval:NAME --> markers is generated, never typed.
// Usage: node scripts/render-docs.mjs [--check]   (--check fails if a file would change)

import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const j = JSON.parse(read("eval/results/expert-routing.json"));

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const pp = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(1)} pp`;
const ratio = (a, b) => (b > 0 ? `${(a / b).toFixed(1)}×` : "∞");

const P = j.results.primary.pooled;
const D = j.results.devPrimary.pooled;
const n = P.ours.n;
const projects = Object.keys(j.results.primary.perProject);
const diffC = { hit3: j.bootstrap.hit3.diffs["ours - similarIssues"] };
const reach = j.results.primary.sanity.pooled.oracleInEvidence;
const blocks = {
  tagline: `named the person who actually knew in its top 3 for **${pct(P.ours.hit3)}** of ${n} real questions: **${ratio(P.ours.hit3, P.similarIssues.hit3)}** the “look at similar tickets” approach (${pct(P.similarIssues.hit3)}) and **${ratio(P.ours.hit3, P.mostActive.hit3)}** “ask whoever is most active” (${pct(P.mostActive.hit3)}).`,
  table: [
    "| Method (same questions) | Right person first | In top 3 | MRR@10 |",
    "|---|---:|---:|---:|",
    `| **Asked & Answered** (shipped ranker) | **${pct(P.ours.hit1)}** | **${pct(P.ours.hit3)}** | **${P.ours.mrr10.toFixed(3)}** |`,
    `| Similar tickets' assignees | ${pct(P.similarIssues.hit1)} | ${pct(P.similarIssues.hit3)} | ${P.similarIssues.mrr10.toFixed(3)} |`,
    `| Most active resolver | ${pct(P.mostActive.hit1)} | ${pct(P.mostActive.hit3)} | ${P.mostActive.mrr10.toFixed(3)} |`,
    `| Jira default assignee (component/project lead) | ${pct(P.jiraDefault.hit1)} | ${pct(P.jiraDefault.hit3)} | ${P.jiraDefault.mrr10.toFixed(3)} |`,
  ].join("\n"),
  detail: [
    `${n} questions from ${projects.join(", ")} (public Apache Jira, filed ${j.setup.split.slice(0, 10)} – ${j.setup.testEnd.slice(0, 10)} and fixed by someone other than the person who filed them; the ranker only sees history from before each question).`,
    diffC?.hit3 ? `Top-3 difference vs similar tickets: ${pp(diffC.hit3.mean)} (95% CI ${pp(diffC.hit3.lo)} … ${pp(diffC.hit3.hi)}).` : "",
    reach ? `Only ${pct(reach)} of questions have the right person anywhere in the matching history, so that is the ceiling for any ranker on this evidence.` : "",
    `On the earlier six months (${D.ours.n} questions) the margin is smaller: ${pct(D.ours.hit3)} vs ${pct(D.similarIssues.hit3)} top-3.`,
  ]
    .filter(Boolean)
    .join(" "),
};

const files = ["README.md", "CLAIMS.md", "JUDGES.md"];
let changed = false;
for (const f of files) {
  let text;
  try {
    text = read(f);
  } catch {
    continue;
  }
  const next = text.replace(/<!-- eval:(\w+) -->[\s\S]*?<!-- \/eval:\1 -->/g, (all, name) =>
    blocks[name] ? `<!-- eval:${name} -->${blocks[name].includes("\n") ? `\n${blocks[name]}\n` : blocks[name]}<!-- /eval:${name} -->` : all,
  );
  if (next !== text) {
    changed = true;
    if (!process.argv.includes("--check")) writeFileSync(new URL(f, root), next);
    console.log(`${process.argv.includes("--check") ? "would update" : "updated"} ${f}`);
  }
}
if (process.argv.includes("--check") && changed) process.exit(1);
