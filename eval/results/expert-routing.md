# Asked & Answered — expert-routing offline evaluation

_Rendered by `eval/render.ts` from `expert-routing.json` (generated 2026-12-20T11:14:15.399Z). Ranker code: `app/src/core/expertise.ts` blob `4fc2959809cd`, `app/src/core/text.ts` blob `882ecc60115d` at commit `4c79c85e1aae`._

## Headline

On **356 real questions** from KAFKA, FLINK, IMPALA (Apache Jira issues filed 2025-06-01 – 2025-12-01 and fixed by someone other than the person who filed them), the shipped ranker puts the person who actually fixed it in its top 3 **23.3%** of the time, versus 16.9% for the best baseline (C · Similar issues' assignees). Paired difference: **+6.5 pp (+3.1 pp … +10.4 pp)** (95% bootstrap CI). At top 1 the difference is +3.1 pp (+0.3 pp … +6.2 pp).

Only 44.1% of these questions have the right person anywhere in the evidence (top 30 matching issues), so that is the ceiling for any ranker over this evidence; OURS reaches 52.9% of that ceiling at top 3.

## Primary slice, pooled

Test window, assignee ≠ reporter, asker excluded from every method. The headline.

| Method | hit@1 (95% CI) | hit@3 (95% CI) | MRR@10 (95% CI) | coverage | n |
|---|---:|---:|---:|---:|---:|
| OURS | 12.4% (9.0%–15.7%) | 23.3% (19.1%–27.2%) | 0.192 (0.159–0.222) | 100.0% | 356 |
| A · Jira default assignee | 0.0% (0.0%–0.0%) | 0.0% (0.0%–0.0%) | 0.000 (0.000–0.000) | 98.9% | 356 |
| B · Most active resolver | 5.3% (3.1%–7.6%) | 10.4% (7.6%–13.5%) | 0.093 (0.071–0.117) | 100.0% | 356 |
| C · Similar issues' assignees | 9.3% (6.2%–12.4%) | 16.9% (12.9%–20.5%) | 0.149 (0.118–0.178) | 100.0% | 356 |
| OURS without inactive filter | 12.6% (9.3%–16.0%) | 22.2% (18.0%–26.1%) | 0.190 (0.156–0.221) | 100.0% | 356 |
| OURS without recency decay | 11.0% (7.9%–14.0%) | 19.1% (15.2%–23.0%) | 0.170 (0.138–0.201) | 100.0% | 356 |
| OURS, assignee/resolver touches only | 14.6% (11.0%–18.0%) | 23.0% (18.8%–27.0%) | 0.198 (0.162–0.230) | 100.0% | 356 |
| OURS, one commenter touch per person | 12.4% (9.0%–15.7%) | 23.3% (19.1%–27.2%) | 0.192 (0.159–0.222) | 100.0% | 356 |
| OURS, retrieval-index relevance | 10.7% (7.6%–13.8%) | 23.6% (19.4%–27.8%) | 0.186 (0.153–0.215) | 100.0% | 356 |

Paired differences on the same questions (stratified bootstrap by project, 95% CI):

| Comparison | Δ hit@1 | Δ hit@3 | Δ MRR@10 |
|---|---:|---:|---:|
| OURS − A · Jira default assignee | +12.4 pp (+9.0 pp … +15.7 pp) | +23.3 pp (+19.1 pp … +27.2 pp) | +0.192 (+0.159 … +0.222) |
| OURS − B · Most active resolver | +7.0 pp (+3.1 pp … +11.0 pp) | +12.9 pp (+8.4 pp … +17.4 pp) | +0.098 (+0.061 … +0.132) |
| OURS − C · Similar issues' assignees | +3.1 pp (+0.3 pp … +6.2 pp) | +6.5 pp (+3.1 pp … +10.4 pp) | +0.043 (+0.020 … +0.067) |
| OURS without inactive filter − OURS | +0.3 pp (+0.0 pp … +0.8 pp) | −1.1 pp (−2.5 pp … +0.0 pp) | −0.002 (−0.007 … +0.005) |
| OURS without recency decay − OURS | −1.4 pp (−3.4 pp … +0.6 pp) | −4.2 pp (−6.7 pp … −1.7 pp) | −0.022 (−0.035 … −0.008) |
| OURS, assignee/resolver touches only − OURS | +2.2 pp (+0.0 pp … +4.2 pp) | −0.3 pp (−2.8 pp … +2.0 pp) | +0.006 (−0.008 … +0.022) |
| OURS, one commenter touch per person − OURS | +0.0 pp (+0.0 pp … +0.0 pp) | +0.0 pp (+0.0 pp … +0.0 pp) | +0.000 (+0.000 … +0.000) |
| OURS, retrieval-index relevance − OURS | −1.7 pp (−3.7 pp … +0.0 pp) | +0.3 pp (−1.7 pp … +2.5 pp) | −0.006 (−0.017 … +0.006) |

## Primary slice, per project

| Method | KAFKA hit@1 / hit@3 / MRR | FLINK hit@1 / hit@3 / MRR | IMPALA hit@1 / hit@3 / MRR |
|---|---:|---:|---:|
| OURS | 6.7% / 15.2% / 0.124 | 10.6% / 15.9% / 0.147 | 31.7% / 61.7% / 0.474 |
| A · Jira default assignee | 0.0% / 0.0% / 0.000 | 0.0% / 0.0% / 0.000 | 0.0% / 0.0% / 0.000 |
| B · Most active resolver | 3.7% / 5.5% / 0.056 | 0.0% / 3.0% / 0.028 | 21.7% / 40.0% / 0.340 |
| C · Similar issues' assignees | 6.1% / 12.2% / 0.105 | 8.3% / 11.4% / 0.111 | 20.0% / 41.7% / 0.354 |
| OURS without inactive filter | 6.7% / 13.4% / 0.119 | 11.4% / 15.9% / 0.150 | 31.7% / 60.0% / 0.470 |
| OURS without recency decay | 4.9% / 12.8% / 0.101 | 9.1% / 12.1% / 0.123 | 31.7% / 51.7% / 0.461 |
| OURS, assignee/resolver touches only | 8.5% / 15.9% / 0.132 | 11.4% / 13.6% / 0.136 | 38.3% / 63.3% / 0.514 |
| OURS, one commenter touch per person | 6.7% / 15.2% / 0.124 | 10.6% / 15.9% / 0.147 | 31.7% / 61.7% / 0.474 |
| OURS, retrieval-index relevance | 6.1% / 16.5% / 0.127 | 6.8% / 15.9% / 0.129 | 31.7% / 60.0% / 0.469 |

n per project: KAFKA 164, FLINK 132, IMPALA 60.

## Sanity checks

Primary slice. *Oracle in evidence*: the person who fixed it appears (any role) on one of the top-30 matching issues as of question time, the ceiling for OURS. *Seen before*: any activity in the history before the question. *Active 180d*: activity in the 180 days before.

| Project | n | oracle in evidence | oracle seen before | oracle active 180d | touches / question |
|---|---:|---:|---:|---:|---:|
| KAFKA | 164 | 37.2% | 87.2% | 83.5% | 116 |
| FLINK | 132 | 36.4% | 77.3% | 72.7% | 129 |
| IMPALA | 60 | 80.0% | 96.7% | 95.0% | 91 |
| pooled | 356 | 44.1% | 85.1% | 81.5% | 117 |

Share of all Fixed/Done test issues that were filed and fixed by the same person (excluded from the primary slice): KAFKA 54.9%, FLINK 72.4%, IMPALA 73.6%; pooled 66.7%.

Time-leakage guards: 0 BM25 hits created at/after their question, 0 evidence touches timestamped at/after their question (the run aborts if either is non-zero).

Why the replay matters: feeding OURS each matching issue's *final* state (assignee, resolution, comments as of the download) instead of its state at question time would report hit@1 16.3%, hit@3 27.2% and an oracle-in-evidence rate of 50.6% on the same questions, versus 12.4%, 23.3% and 44.1% with the leak-free replay.

Data per project:

| Project | issues indexed (history + test window) | components with a lead | distinct component leads | bot accounts dropped | fetched |
|---|---:|---:|---:|---:|---:|
| KAFKA | 5988 | 14 | 7 | 1 | 2026-12-20 |
| FLINK | 10885 | 0 | 0 | 1 | 2026-12-20 |
| IMPALA | 3251 | 3 | 3 | 1 | 2026-12-20 |

## Other slices (pooled)

### all

Test window, every Fixed/Done issue, asker NOT excluded (plain assignee prediction; most Apache issues are filed and fixed by the same person).

| Method | hit@1 | hit@3 | MRR@10 | coverage | n |
|---|---:|---:|---:|---:|---:|
| OURS | 28.1% | 42.1% | 0.371 | 100.0% | 1070 |
| A · Jira default assignee | 0.3% | 0.3% | 0.003 | 100.0% | 1070 |
| B · Most active resolver | 3.4% | 12.2% | 0.101 | 100.0% | 1070 |
| C · Similar issues' assignees | 20.7% | 33.7% | 0.290 | 100.0% | 1070 |
| OURS without inactive filter | 27.9% | 41.7% | 0.367 | 100.0% | 1070 |
| OURS without recency decay | 24.6% | 37.7% | 0.335 | 100.0% | 1070 |
| OURS, assignee/resolver touches only | 28.0% | 39.7% | 0.356 | 100.0% | 1070 |
| OURS, one commenter touch per person | 28.1% | 42.1% | 0.371 | 100.0% | 1070 |
| OURS, retrieval-index relevance | 25.1% | 41.3% | 0.351 | 100.0% | 1070 |

Per project hit@3 (OURS / best of A–C): KAFKA 33.0% / 30.5% (C); FLINK 38.2% / 26.3% (C); IMPALA 64.8% / 54.6% (C). Oracle in evidence: 64.8%.

### allAskerExcluded

Test window, every Fixed/Done issue, asker excluded: self-assigned issues are unwinnable by construction.

| Method | hit@1 | hit@3 | MRR@10 | coverage | n |
|---|---:|---:|---:|---:|---:|
| OURS | 4.1% | 7.8% | 0.064 | 100.0% | 1070 |
| A · Jira default assignee | 0.0% | 0.0% | 0.000 | 99.3% | 1070 |
| B · Most active resolver | 1.8% | 3.5% | 0.031 | 100.0% | 1070 |
| C · Similar issues' assignees | 3.1% | 5.6% | 0.050 | 100.0% | 1070 |
| OURS without inactive filter | 4.2% | 7.4% | 0.063 | 100.0% | 1070 |
| OURS without recency decay | 3.6% | 6.4% | 0.057 | 100.0% | 1070 |
| OURS, assignee/resolver touches only | 4.9% | 7.7% | 0.066 | 100.0% | 1070 |
| OURS, one commenter touch per person | 4.1% | 7.8% | 0.064 | 100.0% | 1070 |
| OURS, retrieval-index relevance | 3.6% | 7.9% | 0.062 | 100.0% | 1070 |

Per project hit@3 (OURS / best of A–C): KAFKA 6.9% / 5.5% (C); FLINK 4.4% / 3.1% (C); IMPALA 16.3% / 11.0% (C). Oracle in evidence: 64.8%.

### devPrimary

Replication on the 6 months before S (also the window used to pick suggested parameters).

| Method | hit@1 | hit@3 | MRR@10 | coverage | n |
|---|---:|---:|---:|---:|---:|
| OURS | 12.9% | 22.5% | 0.197 | 100.0% | 604 |
| A · Jira default assignee | 0.2% | 0.2% | 0.002 | 97.8% | 604 |
| B · Most active resolver | 7.0% | 18.9% | 0.142 | 100.0% | 604 |
| C · Similar issues' assignees | 10.8% | 19.9% | 0.167 | 100.0% | 604 |
| OURS without inactive filter | 12.9% | 22.4% | 0.194 | 100.0% | 604 |
| OURS without recency decay | 10.6% | 20.0% | 0.173 | 100.0% | 604 |
| OURS, assignee/resolver touches only | 12.9% | 23.7% | 0.198 | 100.0% | 604 |
| OURS, one commenter touch per person | 12.9% | 22.5% | 0.197 | 100.0% | 604 |
| OURS, retrieval-index relevance | 11.6% | 22.8% | 0.192 | 100.0% | 604 |

Paired differences on this window (same bootstrap): A · Jira default assignee: Δ hit@1 +12.7 pp (+10.3 pp … +15.6 pp), Δ hit@3 +22.4 pp (+19.0 pp … +25.5 pp); B · Most active resolver: Δ hit@1 +6.0 pp (+3.0 pp … +9.1 pp), Δ hit@3 +3.6 pp (+0.0 pp … +7.3 pp); C · Similar issues' assignees: Δ hit@1 +2.2 pp (−0.3 pp … +4.5 pp), Δ hit@3 +2.6 pp (−0.2 pp … +5.3 pp).

Per project hit@3 (OURS / best of A–C): KAFKA 18.4% / 20.6% (B); FLINK 18.3% / 15.7% (C); IMPALA 47.1% / 42.5% (C). Oracle in evidence: 47.4%.

## Parameter sensitivity

Sensitivity of rankExperts() options. Ranked on the dev window (6 months before S), then read off the test window, so test numbers for the chosen row are not tuned on test. 360 configurations of `rankExperts()` options, evidence held fixed.

| Configuration | dev hit@1 | dev hit@3 | test hit@1 | test hit@3 | test Δ hit@1 vs default | test Δ hit@3 vs default |
|---|---:|---:|---:|---:|---:|---:|
| Shipped default: halfLife 180 d, maxEvidence 30, commenter 0.45, reporter 0.25 | 12.9% | 22.5% | 12.4% | 23.3% | — | — |
| Best on dev by hit@3: halfLife 180 d, maxEvidence 30, commenter 0, reporter 0 | 12.9% | 23.7% | 14.6% | 23.0% | +2.2 pp (+0.0 pp … +4.2 pp) | −0.3 pp (−2.8 pp … +2.0 pp) |
| Best on dev by hit@1: halfLife 90 d, maxEvidence 30, commenter 0.2, reporter 0.25 | 13.6% | 23.2% | 13.8% | 22.5% | +1.4 pp (−0.3 pp … +3.4 pp) | −0.8 pp (−2.5 pp … +0.8 pp) |

One knob at a time (others at the shipped default):

| halfLifeDays | dev hit@1 | dev hit@3 | test hit@1 | test hit@3 |
|---|---:|---:|---:|---:|
| 30 | 13.2% | 21.9% | 13.2% | 21.6% |
| 90 | 12.9% | 22.8% | 13.5% | 23.6% |
| 180 | 12.9% | 22.5% | 12.4% | 23.3% |
| 365 | 12.1% | 22.0% | 12.6% | 22.5% |
| 730 | 11.8% | 21.7% | 12.1% | 21.9% |
| ∞ | 10.6% | 20.0% | 11.0% | 19.1% |

| maxEvidence | dev hit@1 | dev hit@3 | test hit@1 | test hit@3 |
|---|---:|---:|---:|---:|
| 5 | 9.3% | 17.4% | 11.8% | 19.7% |
| 10 | 12.4% | 20.0% | 11.8% | 21.6% |
| 20 | 11.8% | 21.4% | 14.3% | 22.2% |
| 30 | 12.9% | 22.5% | 12.4% | 23.3% |

| commenter | dev hit@1 | dev hit@3 | test hit@1 | test hit@3 |
|---|---:|---:|---:|---:|
| 0 | 12.6% | 23.2% | 13.2% | 22.5% |
| 0.1 | 12.6% | 23.3% | 13.2% | 22.2% |
| 0.2 | 12.3% | 23.2% | 12.9% | 23.0% |
| 0.45 | 12.9% | 22.5% | 12.4% | 23.3% |
| 0.7 | 12.1% | 21.4% | 11.2% | 21.6% |

| reporter | dev hit@1 | dev hit@3 | test hit@1 | test hit@3 |
|---|---:|---:|---:|---:|
| 0 | 12.7% | 23.3% | 13.5% | 24.2% |
| 0.25 | 12.9% | 22.5% | 12.4% | 23.3% |
| 0.5 | 12.3% | 22.4% | 12.4% | 23.0% |

## Setup

- Source: https://issues.apache.org/jira (public, anonymous REST API v2). Projects: KAFKA, FLINK, IMPALA.
- History: issues created from 2022-06-01; split S = 2025-06-01; test questions created 2025-06-01 – 2025-12-01; dev window 2024-12-01 – 2025-06-01.
- question: Issues created in [split, testEnd) with resolution in {Fixed, Done} and a non-empty assignee.
- oracle: The question issue's final assignee.
- asker: The question issue's reporter.
- queryText: summary + first 500 characters of description, both as originally filed (edits undone via changelog)
- index: Bm25Index from app/src/core/text.ts over summary + description (as filed) of every issue created in [historyStart, question time); built incrementally in time order.
- retrieval: The product retrieves candidates with Jira JQL text search (6 keywords OR'd, ORDER BY updated DESC, 40 results) and then re-scores them with BM25. Offline, the top 30 issues by BM25 over the whole visible history stand in for that search (Jira's search index cannot be replayed as of a past date).
- evidence: Built like app/src/lib/pipeline.ts buildEvidence(): each retrieved issue becomes Evidence{kind:'work-item', source:'jira', relevance: BM25 over the retrieved pool (summary twice + description) for the question text, updatedAt: last update before the question}; touches replayed as of question time: current assignee as resolver if resolved (at = resolution time) else assignee (at = last update); reporter (at = created); one commenter touch per comment before the question. Bot/CI accounts are dropped (the product drops app accounts).
- inactive: People with no activity (reported, was assigned, resolved, commented) in the 180 days before the question.
- Seed 20251201; bootstrap {"resamples":1000,"stratifiedBy":"project","paired":true,"interval":"percentile 95%"}.
- Runtime: Node v24.13.0 on win32.

Methods:

- **OURS** (ours): rankExperts() with shipped defaults on evidence built like app/src/lib/pipeline.ts buildEvidence() (Jira path): current assignee as resolver (if resolved) or assignee, at = resolution date or last update; reporter at created; one commenter touch per comment; relevance = BM25 re-scored over the retrieved pool with the summary counted twice. Asker excluded; people with no activity in the 180 days before the question passed as inactive.
- **A · Jira default assignee** (baseline): Lead of the issue's first component that has a lead, else the project lead (what Jira's default assignee does). One guess. Generous: uses the issue's final components and today's leads; when the asker is excluded and is that lead, falls through to the next lead.
- **B · Most active resolver** (baseline): People ranked by how many issues they had resolved (as assignee) in the history window before the question; asker excluded.
- **C · Similar issues' assignees** (baseline): Walk the same top-30 BM25 hits in order and take each hit's assignee as of the question time; dedupe; asker excluded.
- **OURS without inactive filter** (ablation): OURS, no `inactive` option.
- **OURS without recency decay** (ablation): OURS with halfLifeDays = 1e9 (age no longer matters).
- **OURS, assignee/resolver touches only** (ablation): OURS with commenter and reporter touches removed from the evidence.
- **OURS, one commenter touch per person** (ablation): Adapter variant: one commenter touch per person per item (their latest comment) instead of one per comment.
- **OURS, retrieval-index relevance** (ablation): Adapter variant: relevance = the BM25 score from the full-history index (summary once) instead of the pool re-score.

