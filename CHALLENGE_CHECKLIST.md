# Codegeist 2026 checklist

Each judging criterion and requirement, mapped to where it can be checked.

## Requirements

| Requirement | Evidence |
|---|---|
| Built on Forge | `app/manifest.yml` (app `1ea62b57-d4ed-4b2a-bb8d-a8d22431f6ad`) |
| Integrates Atlassian products and platform capabilities | Jira (work items, comments, triggers, panel, global page, remote agent), Confluence (search, pages, byline), Rovo (agent, actions, skill, MCP), Teamwork Graph (curated queries) |
| Installation link for judges | In the Devpost submission; steps in [JUDGES.md](JUDGES.md) |
| Category | Apps for Business Teams: support, sales, legal and HR get answers that live in engineering and product heads, without pulling a whole team into a thread |

## Criteria

| Criterion | What to look at |
|---|---|
| **Technological implementation** | One pipeline behind six surfaces (`app/src/lib/pipeline.ts`); searches run as the asker (offline impersonation); Forge SQL, KVS, async queue, triggers, scheduled housekeeping, Realtime; Forge LLM via forced tool calls with deterministic fallback; Teamwork Graph reads with per-evidence source labels; a stateless A2A relay with FIT verification and signed forwarding (`relay/`, 51 tests); 26 app unit tests |
| **Design** | A complete loop with both sides served: the asker (panel, global page, Rovo chat, MCP, Jira agent), the person asked (one-click answer or "Not me", capped load), the team (Confluence answers with confirmation dates, "Write these down", who gets asked). Native UI Kit with live progress |
| **Potential impact** | 5.3 hours a week waiting on colleagues and 42% of role knowledge held by one person (Panopto/YouGov 2018). Every question reaches a person at most once; everything after is written down and credited. Routing measured on 356 real questions: [eval/results](eval/results/expert-routing.md) |
| **Innovation** | Search tools stop at what's written. Asked & Answered knows when nothing is written, picks one person from the work itself (resolved, wrote, discussed, with recency and load), asks with the evidence, and turns the reply into documentation, so the organisation's memory grows with each question |
| **Presentation** | Demo video (in the submission), [README](README.md), this checklist, [CLAIMS.md](CLAIMS.md) |

## Bonus: Best Agents (Rovo / assignable)

| What the bonus names | Where |
|---|---|
| `rovo:agentConnector` (assignable agent) | `app/manifest.yml`, `app/src/lib/a2a.ts`, `relay/`; assign or @mention **Asked & Answered** on any work item |
| `rovo:agent` | **Asked & Answered Chat**, prompt in `app/prompts/agent-prompt.txt` |
| Reusable `rovo:skill` + `rovo:action`s other agents can invoke | `app/skills/ask-around/SKILL.md` with six actions (`find-answer`, `who-knows`, `ask-expert`, `question-status`, `my-pending-asks`, `answer-question`) |

Also built (not claimed as the bonus): `rovo:mcp` exposing the same six tools with an open-source [SKILL.md](skill/asked-and-answered/SKILL.md) for third-party agents, and Teamwork Graph reads.
