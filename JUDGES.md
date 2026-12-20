# Review in 10 minutes

Everything below works on a fresh Atlassian Cloud site with Rovo (the Codegeist demo sites qualify). You need to be a site admin to install.

## 1. Install (2 minutes)

1. Open the installation link from the Devpost submission and install **Asked & Answered** on your site, for **Jira** (required) and **Confluence** (connect it when asked). The install dialog sometimes keeps spinning after the app is installed; refresh the page if it does.
2. In Jira, open **Apps → Asked & Answered**. You should see the overview with zero questions.

## 2. Load the sample (1 minute)

1. Go to the **Settings** tab, pick a Jira space for questions (any software or service space works), and click **Save settings**.
2. Click **Load sample data**. It creates nine resolved work items assigned to three real people on your site (SSO, data retention, webhooks), two Confluence pages, and shows a three-question script. Everything it creates is labelled `asked-and-answered-demo` and is removed by **Remove sample data**.

## 3. The loop (5 minutes)

Ask these on the **Asked & Answered** page, in this order. Each takes 5 to 15 seconds; the **Questions** tab and the counters update live.

| # | Ask | What you should see |
|---|---|---|
| 1 | *What is the rate limit on our public API?* | **Answered from docs.** The answer quotes the sample page "Public API rate limits" (600 requests per minute per token) and links it. Nobody is contacted. |
| 2 | *Can we promise Okta SAML SSO with group-to-role mapping to an enterprise customer by March?* | **Asked a colleague.** Nothing written settles it, so a work item is opened in your questions space and the person who resolved the SSO work is @mentioned with why ("resolved 3 related work items, most relevant … Enterprise SSO: map Okta groups to workspace roles") and what was already checked. |
| 3 | Open that work item and **reply in a comment** with any answer, e.g. *"Yes, Okta SAML is GA and role mapping shipped in 4.2; SP-initiated login only until Q2."* | Within ~30 seconds the reply is written up and saved as a Confluence page in an **Answers** space, credited to you, with a link posted back on the work item. (You can answer as yourself: in the demo you play the expert.) |
| 4 | *Do we support SSO with Okta groups mapped to roles for enterprise customers?* | **Answered before.** The saved answer comes back instantly, credited to whoever answered in step 3, with the Confluence link. Nobody is asked again. |

Then look at:

- The **Overview** tab: how questions got answered, who gets asked, and the "Write these down" list.
- The work item from step 2: the **Asked & Answered** panel shows the question's journey, why that person was asked, and (for the person asked) a one-click **Send answer** / **Not me** box.
- The Confluence answer page: the **Asked & Answered** byline shows who answered, when it was confirmed, and how often it was reused.

## 4. The agents (2 minutes)

**Jira agent (assignable remote agent).** Create a work item whose summary is a question, e.g. *"Do webhook deliveries retry after a 429, and how many times?"*. Click **Agents** on the work item and pick **Asked & Answered** (or assign it to the agent). The agent session streams its progress ("Checking what the team has already written down…", "Working out who knows…") and finishes by asking the webhooks owner in a comment. @mentioning **Asked & Answered** in a comment works the same way.

**Rovo chat.** Open Rovo chat, choose **Asked & Answered Chat** (enable it under *Browse agents* if it isn't listed), and ask *"Who knows how our webhook retries work?"*. It answers from what's written, names the person who knows and why, and only asks them after you confirm.

**MCP (optional, for Claude Code / Cursor).** An admin first enables the tools: **admin.atlassian.com → Apps → Sites → your site → Connected apps → Asked & Answered → Tools → Expose tools to MCP-compatible apps → Enable**. Then:

```bash
claude mcp add --transport http asked-and-answered https://mcp.atlassian.com/forge/1ea62b57-d4ed-4b2a-bb8d-a8d22431f6ad
```

Run `/mcp`, sign in, and ask your coding assistant something only your team knows. The tools are `find-answer`, `who-knows`, `ask-expert`, `question-status`, `my-pending-asks` and `answer-question`; the matching open-source skill is in [`skill/asked-and-answered`](skill/asked-and-answered/SKILL.md).

## What to check in the code

| Claim | Where |
|---|---|
| One pipeline for every surface | `app/src/lib/pipeline.ts` (`runQuestion`, `askNamedOrBest`, `captureAnswer`, `onComment`, `housekeeping`) |
| Searches run as the person asking | `searchWritten` passes the asker to `searchIssues` / `searchPages` (`app/src/lib/atlassian.ts`, `reader(as)`), with `allowImpersonation` scopes in `app/manifest.yml` |
| Only people who can open the work item are asked | `askExpert` → `canOpenIssue` |
| Expert ranking | `app/src/core/expertise.ts` and its tests in `app/test/core.test.ts` |
| Teamwork Graph reads | `app/src/lib/twg.ts` (page creator/owners/contributors, work item commenters, teams), used in `buildEvidence` with a REST fallback and a per-item source label |
| Forge LLM with deterministic fallback | `app/src/lib/llm.ts` (forced tool calls, `lexicalJudge`, verbatim write-up) |
| Remote agent over A2A | `app/src/lib/a2a.ts`, `app/src/index.ts` (`a2aBridge`), `relay/` and [`docs/a2a-bridge.md`](docs/a2a-bridge.md) |
| Evaluation | `eval/` ([results](eval/results/expert-routing.md)); the README numbers are rendered from `eval/results/expert-routing.json` |

Tests: `cd app && npm test` (unit tests for ranking, text, A2A mapping, signatures) and `cd relay && npm test` (FIT validation, signing, JSON-RPC routing, SSE streaming).

## If something looks off

- **Rovo agent not listed:** Rovo chat → Browse agents → enable *Asked & Answered Chat*.
- **MCP client sees no tools:** the admin toggle above is off by default on every site.
- **A question says "nobody found":** the question matched nothing anybody worked on. Use one of the sample questions, or ask about something that exists on your site.
- **Teamwork Graph:** items created minutes ago may not be in the graph yet; the app falls back to Jira and Confluence data and keeps working.
