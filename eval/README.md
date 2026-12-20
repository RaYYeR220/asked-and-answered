# Expert-routing evaluation

Does Asked & Answered pick the right person? This folder answers that offline, on public
history, with the ranking code the app ships. Nothing here reimplements the ranker:
`run.ts` imports `rankExperts()` from `app/src/core/expertise.ts` and `Bm25Index` from
`app/src/core/text.ts`, and builds evidence the way `app/src/lib/pipeline.ts` does.

Results: [`results/expert-routing.md`](results/expert-routing.md) (rendered from
[`results/expert-routing.json`](results/expert-routing.json)); per-question outcomes in
[`results/expert-routing.questions.csv`](results/expert-routing.questions.csv).

## Run it

Node 22.18+ or 24 (TypeScript runs directly via Node's type stripping, no install needed).
From the repository root:

```sh
node eval/fetch.ts    # download + cache Apache Jira data to eval/data/raw/ (a few minutes, ~30 MB gzipped)
node eval/run.ts      # replay every question (~40 s), write results/expert-routing.json + .questions.csv
node eval/render.ts   # render results/expert-routing.md from the JSON
```

`npm --prefix eval run all` does the same. `fetch.ts` reuses the cache (pass `--refresh`
to download again, `--projects KAFKA` for one project). Type-check with
`node app/node_modules/typescript/bin/tsc -p eval` after `npm install` in `app/`.

The pipeline is deterministic: a second `run.ts` on the same cache produces the same JSON
apart from `generatedAt`, `runtimeSeconds` and the git fields. Every knob is in
[`lib/config.ts`](lib/config.ts).

## What is measured

**Data.** Three long-lived Apache projects that still track work in Jira: KAFKA, FLINK and
IMPALA, read through the public, anonymous REST API (`/rest/api/2/search` with
`expand=changelog` and the `comment` field, plus `/project/{key}` and
`/project/{key}/components` for leads). Requests are sequential, 400 ms apart, retried with
backoff on 429/5xx, with a generic User-Agent.

**Questions.** Split date S = 2025-06-01. Every issue created in the 6 months after S that
was resolved Fixed or Done and has an assignee is a question. The question text is its
summary plus the first 500 characters of its description. The reporter is the asker; the
assignee is the oracle, the person who actually knew how to fix it. The **primary slice**
drops issues the reporter fixed themselves (someone asking a question is not the person
who knows the answer). The 6 months before S are a second, independent **dev** window used
to replicate the result and to choose any suggested parameter change.

**No peeking at the future.** History is every issue created in the 3 years before S, plus
test-window issues created before the question. For each question the harness indexes only
issues created before it, and replays each one's assignee, resolution, comments and
`updated` time from its changelog as of that instant. Summaries and descriptions are taken
as originally filed (later edits undone). The run aborts if any retrieved issue or evidence
timestamp is not strictly before its question. The report also shows what a naive
evaluation that used each issue's final state would claim, to make the size of that leak
visible.

**Evidence and ranking (OURS).** The top 30 issues by BM25 over the visible history stand in
for the app's Jira search. Each becomes `Evidence` exactly as `buildEvidence()` builds it:
the current assignee as `resolver` (if resolved) or `assignee`, the reporter, one
`commenter` touch per comment, and relevance from a BM25 re-score of the retrieved pool with
the summary counted twice. `rankExperts()` runs with its shipped defaults, the asker in
`exclude`, and as `inactive` everyone with no activity (reported, assigned, resolved,
commented) in the 180 days before the question. CI and GitHub-mirror bot accounts are
dropped, as the app drops app accounts.

**Baselines** (same questions, same retrieved issues where relevant):

- **A · Jira default assignee**: the lead of the issue's first component that has one, else
  the project lead. One guess. Deliberately generous: it uses the issue's final components
  and today's leads.
- **B · Most active resolver**: people ranked by issues resolved before the question.
- **C · Similar issues' assignees**: walk the same BM25 hits in order and take each hit's
  assignee, the "look at similar tickets" habit.

**Ablations** of OURS: no inactive filter; no recency decay; assignee/resolver touches only;
one commenter touch per person instead of per comment; relevance from the full-history
index instead of the pool re-score. A parameter sweep over `halfLifeDays`, `maxEvidence`
and the commenter/reporter weights is ranked on the dev window and read off the test
window, so the suggested settings are not tuned on the numbers they are reported with.

**Metrics.** hit@1 (the person the app would ask is the right one), hit@3, MRR@10, coverage
(the method names anyone at all) and n, per project and pooled. 95% confidence intervals come
from a paired bootstrap (1,000 resamples, fixed seed) that redraws questions within each
project, so every method and every difference is measured on the same resamples.

Sanity checks in the report: how often the oracle appears anywhere in the evidence (the
ceiling for any ranker over this evidence), how often they had any history before the
question, and the share of self-fixed issues.

## Honest limits

- **The assignee is a proxy for "who can answer".** In open source the assignee is often a
  volunteer who picked the ticket up, sometimes a newcomer taking a starter task a
  committer filed. They know the answer after the fix, not necessarily before. This lowers
  every method's absolute numbers; the comparison between methods is what carries over.
- **Apache is not a company.** Most fixed issues are filed and fixed by the same person
  (two thirds pooled), there is no org chart, and committers comment on almost everything as
  reviewers, which makes "who discussed this" noisier than inside a team. Component leads
  are largely honorary, which is why baseline A scores near zero here; in a company Jira
  with maintained component leads it would do better. FLINK has no component leads at all,
  so A is always the project lead there.
- **Retrieval is a stand-in.** The app finds candidates with Jira's JQL text search (and
  Confluence, Teamwork Graph and captured answers). Jira's search index cannot be replayed
  as of a past date, so BM25 over the visible history is used instead, Jira issues only.
  The index covers summary and description, not comment text, because comments added later
  cannot be indexed without leaking.
- **`inactive` is approximated.** The app passes deactivated and app accounts; offline,
  "no activity in these three projects in the last 180 days" stands in, so someone active
  elsewhere can look inactive.
- **Small n.** A few hundred primary questions per window; confidence intervals are a few
  points wide. Read differences through their intervals.
- **Snapshot.** Results depend on the cached download (fetch date in the JSON). Issues
  edited, moved or deleted upstream later can shift numbers slightly on a fresh fetch.

## Privacy

Jira user keys are used only in memory to compare people. Nothing under `results/` contains
a person's name, key or email: only aggregates, public issue keys and ranks. The raw cache
(`data/raw/`) is gitignored and can be deleted and re-downloaded at any time.

## Files

| File | Role |
|---|---|
| `fetch.ts` | Downloads and caches raw Jira JSON |
| `run.ts` | The harness: replay, rank, baselines, ablations, sweep, bootstrap |
| `render.ts` | Writes `results/expert-routing.md` from the JSON |
| `lib/config.ts` | Projects, dates, seed, sizes |
| `lib/jira.ts` | Raw JSON → issue records with as-of replay helpers |
| `lib/stats.ts` | Seeded RNG, metrics, stratified paired bootstrap |
