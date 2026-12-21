# Asked & Answered

**Every question gets asked of a person once. After that, it's written down.**

Sales has a customer on the line asking whether Okta SSO with role mapping can be promised by March. Rovo searches Confluence and finds nothing, because nobody ever wrote it down. So the question goes into a Slack channel with 40 people, three engineers stop what they're doing, and the answer disappears into a thread. Next month someone asks again.

Asked & Answered is a Forge app for Jira and Confluence that closes that loop:

1. **It checks what's written first.** Answers colleagues gave before, Confluence pages and Jira work items, searched as the person asking, so they only ever see what they could open themselves. If something settles it, they get the answer with sources, and nobody is interrupted.
2. **If nothing settles it, it asks one person, not a channel.** It works out who actually knows from the work itself: who resolved related work items, wrote the pages and discussed the topic, read through the Teamwork Graph. It skips people who are overloaded or inactive, and asks the best match on a Jira work item, with the evidence for why them.
3. **It writes the answer down.** The reply is turned into a clean Confluence page, credited to the person who answered, linked to the work item and dated for re-checking.
4. **Nobody asks twice.** The next person with the same question gets that answer instantly, with "Max answered this 3 weeks ago", from the agent, from Rovo chat, or from their coding assistant over MCP.

People spend about **5.3 hours a week waiting for information from colleagues**, and **42% of what a person knows in their role is known only to them** (Panopto / YouGov survey of 1,001 US knowledge workers, 2018). Search tools can only find the other 58%. Asked & Answered goes and gets the 42%, once.

| Nothing written settles it: one person is asked, with the reason | The answer becomes a Confluence page with a live byline |
|---|---|
| ![Question routed to the colleague who resolved the related work](docs/img/routed.jpg) | ![Captured answer in Confluence, credited and reused](docs/img/confluence-answer.jpg) |
| **The next person asks in their own words and gets it in seconds** | **Assign the agent on any work item; it runs in the agent session** |
| ![Earlier answer reused with credit](docs/img/reuse.jpg) | ![Assignable agent asking the right person on a Jira work item](docs/img/jira-agent.jpg) |

## Measured on real work

On public Apache Jira history, the shipped ranker <!-- eval:tagline -->named the person who actually knew in its top 3 for **23.3%** of 356 real questions: **1.4×** the “look at similar tickets” approach (16.9%) and **2.2×** “ask whoever is most active” (10.4%).<!-- /eval:tagline -->

<!-- eval:table -->
| Method (same questions) | Right person first | In top 3 | MRR@10 |
|---|---:|---:|---:|
| **Asked & Answered** (shipped ranker) | **12.4%** | **23.3%** | **0.192** |
| Similar tickets' assignees | 9.3% | 16.9% | 0.149 |
| Most active resolver | 5.3% | 10.4% | 0.093 |
| Jira default assignee (component/project lead) | 0.0% | 0.0% | 0.000 |
<!-- /eval:table -->

<!-- eval:detail -->356 questions from KAFKA, FLINK, IMPALA (public Apache Jira, filed 2025-06-01 – 2025-12-01 and fixed by someone other than the person who filed them; the ranker only sees history from before each question). Top-3 difference vs similar tickets: +6.5 pp (95% CI +3.1 pp … +10.4 pp). Only 44.1% of questions have the right person anywhere in the matching history, so that is the ceiling for any ranker on this evidence. On the earlier six months (604 questions) the margin is smaller: 22.5% vs 19.9% top-3.<!-- /eval:detail -->

The evaluation imports the same `app/src/core` code the app runs, replays history as of each question's date (no leakage), and reports bootstrap confidence intervals and ablations. Method, commands and caveats: [`eval/README.md`](eval/README.md); full tables: [`eval/results/expert-routing.md`](eval/results/expert-routing.md). The numbers above are rendered from `eval/results/expert-routing.json` by `node scripts/render-docs.mjs`.

## Where it works

| Surface | How people use it | Forge module |
|---|---|---|
| Jira work item | Assign a question to **Asked & Answered**, or @mention it in a comment. It reports progress in the agent panel and posts the outcome. | `rovo:agentConnector` (A2A 1.0, remote agent) |
| Jira work item panel | Ask about the work item; the person asked answers in one click ("Send answer" / "Not me"). Live progress. | `jira:issuePanel`, Forge Realtime |
| Rovo chat | Ask in plain words. The agent checks what's written, names who knows and why, and asks them only after you agree. | `rovo:agent` + 6 `action`s, `rovo:skill` |
| Claude Code, Cursor, any MCP client | Coding agents ask the organisation instead of guessing ("why is Postgres pinned to 14?"). | `rovo:mcp` + open-source [`skill/asked-and-answered/SKILL.md`](skill/asked-and-answered/SKILL.md) |
| Confluence | Captured answers carry who answered, when it was last confirmed, and how often it was reused. The person who answered can confirm "still true" in one click. | `confluence:contentBylineItem` |
| Asked & Answered page in Jira | Questions waiting on you, every question and answer, who the team relies on, and topics people keep asking by hand ("write these down"). | `jira:globalPage` |

Background work runs on Forge: an async queue for the question pipeline (up to 5 minutes per run), a Jira comment trigger to capture replies, and an hourly job that re-routes unanswered asks and asks people to re-confirm old answers.

## Architecture

```mermaid
flowchart LR
  subgraph Atlassian["Atlassian Cloud (Forge)"]
    J[Jira work item<br/>assign / @mention] -->|A2A JSON-RPC| E[(Forge endpoint)]
    P[Issue panel / global page] --> R[Resolvers]
    C[Rovo chat] --> A[Actions]
    M[MCP clients] -->|mcp.atlassian.com/forge| A
    WT[Web trigger a2a-bridge] --> Q[[Async queue]]
    R --> Q
    A --> PL
    Q --> PL[Pipeline<br/>search as asker → judge → rank → ask → capture]
    T[Comment trigger] --> Q
    PL --> SQL[(Forge SQL)]
    PL --> KVS[(Forge KVS)]
    PL --> LLM[Forge LLM<br/>Claude, hosted by Atlassian]
    PL --> TWG[Teamwork Graph<br/>read as asker]
    PL --> JR[Jira + Confluence REST]
    PL --> RT[Forge Realtime]
  end
  E --> RL[Relay on Vercel<br/>stateless A2A bridge]
  RL -->|reads bridge config| KVS
  RL -->|signed POST| WT
```

- **One pipeline, every surface.** The Jira agent, the issue panel, Rovo chat, MCP tools and triggers all call the same functions in `app/src/lib/pipeline.ts`.
- **The relay holds nothing.** Jira only talks to remote agents over A2A, so a small service on Vercel (`relay/`) verifies the Forge Invocation Token, reads the installation's web trigger URL and secret from that installation's own Forge storage, signs the request, and translates the reply. Tasks, questions and answers live in Forge SQL. Protocol details: [`docs/a2a-bridge.md`](docs/a2a-bridge.md).
- **Expert ranking is pure code** (`app/src/core/expertise.ts`): role weights (resolved > wrote > assigned > owns > edited > discussed > reported), recency decay with a floor, one touch per role per item, top-30 evidence, and load balancing so the same person isn't asked every time.

## Trust

- **Searches run as the person asking** (Forge offline impersonation), so every source they see is one they could open. Captured answers inherit the permissions of their Confluence page or the question's work item. Anything that can't be verified is hidden.
- **Only people who can open the work item are asked there**, checked with Jira's "users with browse permission" search before mentioning anyone.
- **The model never sees more than it needs, and never leaves Atlassian.** Forge LLM (Claude, hosted by Atlassian) is used for two narrow jobs: deciding whether found sources answer the question, and turning a quick reply into a clean entry. Both have deterministic fallbacks, and the app says which path it took.
- **Consent before asking.** In Rovo chat and MCP, the agent names the person and asks the user before contacting anyone; asking is a confirmed `CREATE` action.
- **Logs carry ids, stages and counts only**, never names or question text.

More in [`SECURITY.md`](SECURITY.md).

## Try it

- **Judges and reviewers:** [`JUDGES.md`](JUDGES.md) is a 10-minute path with sample data and exact steps.
- **What is real and what isn't:** [`CLAIMS.md`](CLAIMS.md).

## Repository

| Path | What |
|---|---|
| `app/` | The Forge app: `manifest.yml`, backend (`src/lib`, `src/actions.ts`, `src/resolvers.ts`), UI Kit frontends (`src/frontend`), shared ranking core (`src/core`), Rovo skill (`skills/ask-around`) and agent prompt |
| `relay/` | Stateless A2A relay for the Jira remote agent (Vercel) |
| `eval/` | Offline evaluation of the expert ranker on Apache Jira |
| `skill/` | Open-source SKILL.md for coding agents using the MCP tools |
| `docs/` | Protocol notes |

### Develop

```bash
# Forge app (Node ≥ 22.23 or ≥ 24.22 for the Forge CLI)
cd app && npm install
npm test                      # unit tests (ranking, text, A2A mapping, signatures)
npx @forge/cli deploy -e development
npx @forge/cli install -e development --site <your-site>.atlassian.net --product Jira

# Relay
cd relay && npm install && npm test
FORGE_APP_ID=<app id> vercel deploy --prod

# Evaluation (Node ≥ 22.18, no install)
node eval/fetch.ts && node eval/run.ts && node eval/render.ts
node scripts/render-docs.mjs   # refresh the numbers in this README
```

Environment: `RELAY_BASE_URL` (Forge variable; the relay's https origin) and `FORGE_APP_ID` (relay env; comma-separated app ids).

## Honest limits

- **The evaluation measures routing, not answers.** "Who fixed the bug" stands in for "who can answer the question", on open-source projects rather than a company. It shows the ranking beats simple alternatives on real history; it doesn't show what share of questions a team will answer.
- **The margin is modest.** +6.5 pp top-3 over "similar tickets" on the test window, smaller on the earlier window. The bigger effect in practice is the loop itself: the second asker never waits.
- **Teamwork Graph reads are Preview** and new data appears in the graph after a few minutes; until then the app falls back to the Jira and Confluence APIs and labels each piece of evidence with its source.
- **The assignable agent needs the relay to be reachable.** If it isn't, the panel, Rovo chat and MCP paths still work.

## License

MIT
