---
name: ask-around
description: Get an answer to a question about how this organisation works (decisions, conventions, customer commitments, systems) by checking what colleagues already wrote down and, when nothing settles it, asking the one colleague most likely to know. Use when the answer is not in the code or the current page and guessing would be risky.
allowed-tools: find-answer who-knows ask-expert question-status
license: MIT
---

# Ask around

Use this skill when a question depends on knowledge that lives in the team rather than in the material in front of you: why something was decided, what was promised to a customer, which convention applies, who owns a system.

## Steps

1. **Check what's written.** Call `find-answer` with the question in plain words.
   - `capturedAnswers` are answers colleagues gave before. Prefer them, and credit the person and date.
   - `sources` are Confluence pages and Jira work items the user can open. Answer only from them and cite each one.
2. **If nothing settles it, find the person.** Call `who-knows` with the same question. Read `why` and `evidence` for the top person; skip anyone listed under `skipped`.
3. **Ask one person, with consent.** Tell the user who you would ask and why in one line. Only after they agree, call `ask-expert` with `expertAccountId`, the first `why` line, and, if relevant, `workItem`.
4. **Close the loop.** Share the work item link returned by `ask-expert`. Later, `question-status` shows the answer once it arrives; it is also saved to Confluence, credited to the person who answered.

## Rules

- Never answer from general knowledge when the question is about this organisation.
- Never ask more than one person at a time.
- Never repeat information from sources the tools did not return; they are already filtered to what the user can open.
