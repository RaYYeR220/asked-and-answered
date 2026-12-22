# Claims and evidence

Every public statement about Asked & Answered, tagged by how it is backed:

- **VERIFIED-LIVE**: observed on a live Atlassian Cloud site running the production build.
- **REPRODUCIBLE**: a script or test in this repository produces it.
- **MODELED**: a calculation from stated assumptions.
- **NOT CLAIMED**: things we deliberately do not claim.

## Product behaviour

| Claim | Tier | Evidence |
|---|---|---|
| A question answered by an existing Confluence page is answered with sources and nobody is contacted | VERIFIED-LIVE | Sample question 1 in [JUDGES.md](JUDGES.md); `answered_docs` path in `app/src/lib/pipeline.ts` |
| When nothing written settles it, one colleague is asked on a Jira work item, with the evidence for why them | VERIFIED-LIVE | Sample question 2; `askExpert` |
| A reply in the work item is written up and saved to Confluence, credited to the person who answered | VERIFIED-LIVE | Sample step 3; `onComment` → `captureAnswer` |
| A repeat question is answered instantly from the saved answer, with attribution | VERIFIED-LIVE | Sample question 4; `answered_reuse` path |
| The Jira remote agent (assign or @mention) works end to end through the A2A relay, with streamed progress | VERIFIED-LIVE | Agent session on a work item; relay logs show `SendStreamingMessage` → `TASK_STATE_COMPLETED` |
| Installation link: installs the production app on a second, clean site (Jira + Confluence) and the app opens with its settings and sample-data loader | VERIFIED-LIVE | Installation link in the submission, 22 Dec 2026 |
| Rovo chat: the agent answers from what's written, names who knows with evidence, and asks only after the user agrees | VERIFIED-LIVE | **Asked & Answered Chat** in Rovo (e.g. "Who knows how our webhook retries work after a 429?" → names the webhooks owner, "Shall I ask him?") |
| MCP: a coding assistant (Claude Code) calls `find-answer` and gets the answer with its Confluence source | VERIFIED-LIVE | `rovo:mcp` via `https://mcp.atlassian.com/forge/<appId>` after the admin enables tools |
| Searches run as the person asking; results they could not open are never shown | REPRODUCIBLE (code) | `searchWritten` (identity required), `visibleTo`, `reader(as)` with `allowImpersonation` scopes |
| Colleagues are only asked on work items they can open | REPRODUCIBLE (code) | `canOpenIssue` |
| Experts at their weekly cap are skipped while anyone else qualifies | REPRODUCIBLE | `rankExperts` load test in `app/test/core.test.ts` |
| Forge LLM failures fall back to deterministic behaviour and say so | REPRODUCIBLE | `app/src/lib/llm.ts`; `lexicalJudge` tests in `app/test/a2a.test.ts` |
| The relay stores nothing and only forwards signed, FIT-verified calls | REPRODUCIBLE | `relay/` tests (`npm test`, 51 tests) |

## Evaluation

| Claim | Tier | Evidence |
|---|---|---|
| <!-- eval:tagline -->named the person who actually knew in its top 3 for **23.3%** of 356 real questions: **1.4×** the “look at similar tickets” approach (16.9%) and **2.2×** “ask whoever is most active” (10.4%).<!-- /eval:tagline --> | REPRODUCIBLE | `node eval/fetch.ts && node eval/run.ts && node eval/render.ts`; [results](eval/results/expert-routing.md) |
| <!-- eval:detail -->356 questions from KAFKA, FLINK, IMPALA (public Apache Jira, filed 2025-06-01 – 2025-12-01 and fixed by someone other than the person who filed them; the ranker only sees history from before each question). Top-3 difference vs similar tickets: +6.5 pp (95% CI +3.1 pp … +10.4 pp). Only 44.1% of questions have the right person anywhere in the matching history, so that is the ceiling for any ranker on this evidence. On the earlier six months (604 questions) the margin is smaller: 22.5% vs 19.9% top-3.<!-- /eval:detail --> | REPRODUCIBLE | same |
| The ranker evaluated is the shipped one | REPRODUCIBLE | `eval/run.ts` imports `app/src/core`; the results JSON records the git blob of each core file |
| No time leakage | REPRODUCIBLE | the harness aborts if any evidence is dated at or after its question |

## Context figures

| Claim | Tier | Source |
|---|---|---|
| Knowledge workers spend about 5.3 hours a week waiting for information from colleagues; 42% of role knowledge is unique to the individual | Cited | Panopto / YouGov, *Workplace Knowledge and Productivity Report*, 2018 (1,001 US employees) |
| "Waiting avoided" on the overview | MODELED | repeat questions answered from saved answers × the median time colleagues took to reply on this site |

## NOT CLAIMED

- That the evaluation measures answer quality. It measures routing: whether the person who fixed a bug is ranked near the top. Fixing a bug is a stand-in for knowing the answer.
- That the margin holds everywhere. It is modest (+6.5 pp top-3 on the test window) and smaller on the earlier window; Apache projects are open-source communities, not companies.
- That every evidence item comes from the Teamwork Graph. Graph reads are Preview; when they return nothing (for example, items created minutes ago), the app uses the Jira and Confluence APIs and labels each piece of evidence with its source.
- A Marketplace listing. The app is distributed by installation link.
- That the relay could not see message content. It does: it forwards A2A messages between Jira and the app over TLS. It does not store or log them.
