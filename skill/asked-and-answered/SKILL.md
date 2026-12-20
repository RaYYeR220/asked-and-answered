---
name: asked-and-answered
description: Ask your organisation instead of guessing. When a task depends on how this company works (why something was decided, what was promised to a customer, which internal convention applies, who owns a system) and the code or docs in front of you don't say, check what colleagues already wrote in Jira and Confluence, and if nothing settles it, ask the one colleague most likely to know through Asked & Answered. Requires the Asked & Answered MCP server.
license: MIT
compatibility: Any MCP client (Claude Code, Cursor, VS Code, Windsurf) connected to the Asked & Answered Rovo MCP server.
metadata:
  mcp-server: https://mcp.atlassian.com/forge/{appId}
---

# Asked & Answered for coding agents

Coding agents are good at code and bad at company context. When you hit a question the repository cannot answer, do not invent a plausible answer. Ask the organisation.

## When to use

Use this skill when the next step depends on an internal fact you cannot verify locally, for example:

- "Why is Postgres pinned to 14 in this service?"
- "Is the 600 requests/minute API limit a contract with customers or just a default?"
- "Which team owns the billing exporter, and who should review this change?"
- "Did we promise Okta SSO with role mapping to an enterprise customer?"

Do not use it for questions the code, tests, or public documentation already answer.

## Tools

| Tool | Use it to |
|---|---|
| `find-answer` | Search answers colleagues already gave, Confluence pages and Jira work items. Results are already filtered to what the signed-in user can open. |
| `who-knows` | Rank the colleagues most likely to know, with the evidence (work they resolved, pages they wrote). Overloaded and inactive people are skipped. |
| `ask-expert` | Ask one colleague on a Jira work item. Their answer is posted there and saved to Confluence, credited to them. |
| `question-status` | See whether a question you asked has been answered. |
| `my-pending-asks` / `answer-question` | Questions waiting on the signed-in user, and a way to answer them. |

## Workflow

1. Call `find-answer` with the question in one plain sentence.
   - If `capturedAnswers` or `sources` settle it, use them and cite the links in your reply or commit message. If a colleague answered before, name them and say when.
2. If nothing settles it, call `who-knows`. Tell the user who you would ask and why, in one line.
3. Only after the user agrees, call `ask-expert` with the `expertAccountId` from `who-knows`, and `workItem` if the task has a Jira key.
4. Keep working on the parts of the task that don't depend on the answer. Check back with `question-status`. Never block silently.

## Rules

- Never ask more than one person at a time, and never ask without the user's consent.
- Never present general industry practice as this organisation's answer.
- Quote only what the tools return; they respect the user's Jira and Confluence permissions.

## Setup

```bash
# Claude Code
claude mcp add --transport http asked-and-answered https://mcp.atlassian.com/forge/{appId}
# then run /mcp and sign in with your Atlassian account
```

A site admin must first turn the tools on: **admin.atlassian.com → Apps → Sites → your site → Connected apps → Asked & Answered → Tools → Expose tools to MCP-compatible apps → Enable**.

Copy this folder into `~/.claude/skills/` (or your agent's skills directory) to make the workflow available in every project.
