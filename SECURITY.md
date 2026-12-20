# Security and permissions

Asked & Answered reads a team's work to decide who to ask, so the permission model is the core of the design, not an add-on.

## Who sees what

| Concern | How it is handled |
|---|---|
| A person sees a source they could not open | Jira and Confluence searches run **as the person asking** (Forge offline impersonation, `allowImpersonation` on read scopes). `searchWritten` refuses to run without that identity, and `visibleTo` trusts results only when they were fetched as the same person; anything else is checked item by item or hidden. |
| A saved answer leaks | Answers people gave carry the permissions of their Confluence page, or of the question's work item when there is no page. Unknown means hidden. Derived "answered from docs" records are never reused as sources. |
| Someone is asked on a work item they can't open | Before mentioning anyone, `canOpenIssue` asks Jira as that person; if impersonation isn't available for them, it requires that they can be assigned to the work item (which implies browse access). Otherwise they are skipped. |
| Answering, escalating or passing on someone else's question | The person asked can answer; anyone else must be able to open the work item. Only the asker can escalate; only the person asked can say "not me". |
| Admin actions | Settings and sample data require Jira's Administer permission, checked as the caller. Removing sample data deletes only what the app recorded creating. |
| Teamwork Graph | Read with curated queries as the asker; every row is permission-filtered by Atlassian. Failures fall back to the REST view and are labelled. |

## Data flow

- All state (questions, asks, answers, settings) is in the installation's Forge SQL and Key-Value Store.
- Model calls use **Forge LLM** (hosted by Atlassian). The model sees the question and the sources the asker can open, or the expert's reply. Nothing is sent to third-party AI services.
- **The relay** (`relay/`, Vercel) exists only because Jira reaches remote agents over A2A. It:
  - verifies every call's Forge Invocation Token (RS256, Forge JWKS, issuer, audience = our app id, `app.id` claim, ≤ 25 s old);
  - reads the installation's own web trigger URL and secret with the app system token Forge forwards (that token only opens this app's storage for this installation);
  - forwards with an HMAC-SHA256 signature (`x-aa-signature`, 5-minute window) that the web trigger verifies on the raw body;
  - stores nothing, and logs only method, site id, task id, outcome and latency.

## Logging

Platform logs carry an allowlist of fields: ids, stages, counts, verdicts and HTTP statuses. No names, titles, question or answer text, and no tokens.

## Reporting

Please open an issue in this repository, or use GitHub's private vulnerability reporting.
