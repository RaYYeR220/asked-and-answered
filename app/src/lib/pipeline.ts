import { publishGlobal } from "@forge/realtime";
import { type Candidate as Expert, type Evidence, rankExperts, relativeAge } from "../core/expertise";
import { Bm25Index, keywords, tokenize } from "../core/text";
import * as A from "./atlassian";
import { bullets, doc, link, mention, mentionedIds, para, paragraphs, quote, strong, text, type AdfNode, xml } from "./adf";
import { type AnswerRow, type AskRow, type EventRow, num, q, type QuestionRow, type QuestionStatus, run } from "./db";
import { type Candidate, judge, writeUp } from "./llm";
import { getSettings, type Settings } from "./settings";
import * as G from "./twg";

/** The app's own display name in Jira and Confluence (its account is never an expert). */
const APP_NAME = "Asked & Answered";

// ------------------------------------------------------------------ basics

export const uuid = (): string =>
  "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });

export type Channel = "mention" | "assignment" | "workflow" | "chat" | "mcp" | "panel" | "automation";

export interface AskInput {
  text: string;
  asker: string;
  channel: Channel;
  /** Work item the question lives on (mention/assignment/panel). */
  issueKey?: string;
  /** Work item the question is about, if different. */
  contextKey?: string;
  taskId?: string;
  contextId?: string;
  isDemo?: boolean;
  cloudId?: string;
}

export interface Trace {
  kind: string;
  detail?: Record<string, unknown>;
}

const now = () => Date.now();

export async function getQuestion(id: string): Promise<QuestionRow | undefined> {
  return (await q<QuestionRow>("SELECT * FROM questions WHERE id = ?", id))[0];
}

export async function getQuestionByTask(taskId: string): Promise<QuestionRow | undefined> {
  return (await q<QuestionRow>("SELECT * FROM questions WHERE task_id = ?", taskId))[0];
}

export async function getAnswer(id: string): Promise<AnswerRow | undefined> {
  return (await q<AnswerRow>("SELECT * FROM answers WHERE id = ?", id))[0];
}

export async function eventsOf(questionId: string): Promise<EventRow[]> {
  return q<EventRow>("SELECT * FROM events WHERE question_id = ? ORDER BY id", questionId);
}

export async function asksOf(questionId: string): Promise<AskRow[]> {
  return q<AskRow>("SELECT * FROM asks WHERE question_id = ? ORDER BY asked_at", questionId);
}

/** Platform logs get an allowlist only: ids, stages, counts and statuses, never names, titles or text. */
const TRACE_KEYS = ["channel", "issueKey", "answers", "pages", "workItems", "visible", "hidden", "verdict", "method", "rank", "writeUp", "wasAsked", "pageId", "answerId", "source"];
function traceFields(detail?: Record<string, unknown>): Record<string, unknown> {
  if (!detail) return {};
  const out: Record<string, unknown> = {};
  for (const k of TRACE_KEYS) if (k in detail) out[k] = detail[k];
  const graph = detail.graph as { used?: number; failed?: number } | undefined;
  if (graph) out.graph = { used: graph.used ?? 0, failed: graph.failed ?? 0 };
  if (typeof detail.message === "string") {
    // Status only; the full message stays in the question's own event history (SQL), never in platform logs.
    out.status = /HTTP (\d{3})/.exec(detail.message)?.[1] ?? "error";
  }
  return out;
}

async function log(questionId: string, kind: string, detail?: Record<string, unknown>): Promise<void> {
  console.log(JSON.stringify({ event: "question", questionId, kind, ...traceFields(detail) }));
  await run("INSERT INTO events (question_id, kind, detail, at) VALUES (?, ?, ?, ?)", questionId, kind, detail ? JSON.stringify(detail) : null, now());
}

async function setState(id: string, status: QuestionStatus, progress: string, extra: Partial<Pick<QuestionRow, "answer_id" | "issue_key" | "created_issue">> = {}): Promise<void> {
  const terminal = !["searching", "asking"].includes(status);
  await run(
    `UPDATE questions SET status = ?, progress = ?, version = version + 1, updated_at = ?,
       answer_id = COALESCE(?, answer_id), issue_key = COALESCE(?, issue_key), created_issue = COALESCE(?, created_issue),
       resolved_at = CASE WHEN ? THEN ? ELSE resolved_at END
     WHERE id = ?`,
    status,
    progress,
    now(),
    extra.answer_id ?? null,
    extra.issue_key ?? null,
    extra.created_issue ?? null,
    terminal && status !== "asking" ? 1 : 0,
    now(),
    id,
  );
  await notify(id, status);
}

async function progress(id: string, line: string, kind: string, detail?: Record<string, unknown>): Promise<void> {
  await run("UPDATE questions SET progress = ?, version = version + 1, updated_at = ? WHERE id = ?", line, now(), id);
  await log(id, kind, { line, ...(detail ?? {}) });
  await notify(id, "searching");
}

async function notify(id: string, status: string): Promise<void> {
  try {
    await publishGlobal("asked-and-answered", { id, status, at: now() });
  } catch {
    // Realtime is a nicety for open panels; the state itself is in SQL.
  }
}

export async function createQuestion(input: AskInput): Promise<QuestionRow> {
  const id = uuid();
  // While sample data is loaded, questions are tagged as sample and removed with it.
  const { kvs } = await import("@forge/kvs");
  if (input.isDemo === undefined) input.isDemo = Boolean(await kvs.get("demo"));
  const t = now();
  await run(
    `INSERT INTO questions (id, text, asker, channel, issue_key, context_key, status, progress, task_id, context_id, is_demo, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'searching', ?, ?, ?, ?, ?, ?)`,
    id,
    input.text.trim().slice(0, 4000),
    input.asker,
    input.channel,
    input.issueKey ?? null,
    input.contextKey ?? input.issueKey ?? null,
    "Checking what the team has already written down…",
    input.taskId ?? null,
    input.contextId ?? null,
    input.isDemo ? 1 : 0,
    t,
    t,
  );
  await log(id, "asked", { channel: input.channel, issueKey: input.issueKey ?? null });
  return (await getQuestion(id)) as QuestionRow;
}

// ------------------------------------------------------------------ search

interface Found {
  /** Account the Jira/Confluence searches ran as. Results are trusted as visible only to this person. */
  searchedAs: string;
  candidates: Candidate[];
  issues: A.JiraIssue[];
  pages: A.PageHit[];
  answers: AnswerRow[];
}

type Searchable = Pick<QuestionRow, "text" | "issue_key"> & { id?: string; asker: string };

async function searchWritten(question: Searchable, _settings?: Settings): Promise<Found> {
  if (!question.asker) throw new Error("searchWritten needs the asking person's account (searches run as them)");
  const words = keywords(question.text, 6);
  const found: Found = { searchedAs: question.asker, candidates: [], issues: [], pages: [], answers: [] };

  // 1. Answers colleagues already gave (our own store, BM25 over the question text).
  const answers = await q<AnswerRow>("SELECT * FROM answers WHERE origin = 'person' ORDER BY created_at DESC LIMIT 500");
  if (answers.length) {
    const idx = new Bm25Index();
    for (const a of answers) idx.add(a.id, `${a.question_text} ${a.question_text} ${a.answer_text}`);
    const hits = idx.search(question.text, 3).filter((h) => h.score > 1.5);
    for (const h of hits) {
      const a = answers.find((x) => x.id === h.id)!;
      found.answers.push(a);
      found.candidates.push({
        id: `answer:${a.id}`,
        kind: "answer",
        title: a.question_text,
        text: a.answer_text,
        url: a.page_url ?? undefined,
        answeredBy: a.answered_by_name ?? undefined,
        answeredAt: new Date(num(a.verified_at)).toISOString(),
        bm25: h.score,
      });
    }
  }
  if (words.length === 0) return found;

  // 2. Confluence: a precise query (every keyword) first, then Confluence's own relevance ranking for recall.
  //    Searches run as the person asking, so results are exactly what they could open themselves.
  const phrase = A.quoteTerm(words.join(" "));
  try {
    const [precise, ranked] = await Promise.all([
      A.searchPages(`text ~ "${phrase}" AND type in (page, blogpost)`, 8, question.asker).catch(() => []),
      A.searchPages(`siteSearch ~ "${phrase}" AND type in (page, blogpost)`, 12, question.asker),
    ]);
    const seen = new Set<string>();
    found.pages = [...precise, ...ranked].filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true))).slice(0, 14);
  } catch (e) {
    if (question.id) await log(question.id, "source_error", { source: "confluence", message: (e as Error).message.slice(0, 200) });
  }

  // 3. Jira work items: every keyword first, then any keyword; reranked locally with BM25.
  const anyTerm = words.map((w) => `text ~ "${A.quoteTerm(w)}"`).join(" OR ");
  const exclude = question.issue_key ? ` AND key != "${A.quoteTerm(question.issue_key)}"` : "";
  // "labels not in" alone would drop every unlabelled work item; keep those, skip only our own question items.
  const notOurs = ` AND (labels is EMPTY OR labels not in ("asked-and-answered"))`;
  const fields = ["summary", "description", "assignee", "reporter", "creator", "status", "resolution", "resolutiondate", "created", "updated", "project", "comment"];
  try {
    const [precise, broad] = await Promise.all([
      A.searchIssues(`text ~ "${phrase}"${exclude}${notOurs} ORDER BY updated DESC`, fields, 20, question.asker).catch(() => []),
      A.searchIssues(`(${anyTerm})${exclude}${notOurs} ORDER BY updated DESC`, fields, 40, question.asker),
    ]);
    const seen = new Set<string>();
    found.issues = [...precise, ...broad].filter((i) => (seen.has(i.key) ? false : (seen.add(i.key), true))).slice(0, 50);
  } catch (e) {
    if (question.id) await log(question.id, "source_error", { source: "jira", message: (e as Error).message.slice(0, 200) });
  }

  // Rank pages + issues together with BM25 so the judge sees the best few.
  const pool: Array<{ id: string; text: string; c: Candidate }> = [];
  for (const p of found.pages) {
    pool.push({ id: `page:${p.id}`, text: `${p.title} ${p.title} ${p.excerpt}`, c: { id: `page:${p.id}`, kind: "page", title: p.title, text: p.excerpt, url: p.url } });
  }
  for (const i of found.issues) {
    const desc = A.commentText({ id: "", body: i.fields.description });
    const lastComments = (i.fields.comment?.comments ?? []).slice(-3).map(A.commentText).join("\n");
    const body = `${desc}\n${lastComments}`.trim();
    pool.push({ id: `issue:${i.key}`, text: `${i.fields.summary ?? ""} ${i.fields.summary ?? ""} ${body}`, c: { id: `issue:${i.key}`, kind: "work-item", title: `${i.key} ${i.fields.summary ?? ""}`, text: body } });
  }
  const idx = new Bm25Index();
  pool.forEach((p) => idx.add(p.id, p.text));
  const ranked = idx.search(question.text, 12);
  for (const h of ranked) {
    const c = pool.find((p) => p.id === h.id)!.c;
    found.candidates.push({ ...c, bm25: h.score });
  }
  // Search excerpts are a line or two; the reader needs the page itself. Fetch the top pages' text (as the asker).
  const topPages = found.candidates.filter((c) => c.kind === "page").slice(0, 4);
  await Promise.all(
    topPages.map(async (c) => {
      const body = await A.getPageText(c.id.slice("page:".length), 4000, question.asker).catch(() => "");
      if (body) c.text = body;
    }),
  );
  return found;
}

/** Drop everything the asker could not open themselves. Fails closed. */
async function visibleTo(asker: string, found: Found, siteUrl: string): Promise<Candidate[]> {
  const out: Candidate[] = [];
  // Searches run as the asker are visible by construction; anything else is checked item by item.
  const trusted = found.searchedAs === asker;
  const visibleKeys = trusted
    ? new Set<string>()
    : await A.canSeeKeys(asker, found.candidates.filter((c) => c.kind === "work-item").map((c) => c.id.slice("issue:".length)));
  for (const c of found.candidates) {
    if (c.kind === "work-item") {
      const key = c.id.slice("issue:".length);
      if (trusted || visibleKeys.has(key)) out.push({ ...c, url: `${siteUrl}/browse/${key}` });
    } else if (c.kind === "page") {
      if (trusted || (await A.canSeePage(asker, c.id.slice("page:".length)))) out.push(c);
    } else {
      // Captured answers carry the ACL of their Confluence page, else of the question's work item. Unknown → hidden.
      const a = found.answers.find((x) => `answer:${x.id}` === c.id);
      if (!a) continue;
      if (a.page_id) {
        if (await A.canSeePage(asker, a.page_id).catch(() => false)) out.push(c);
      } else if (a.question_id) {
        const home = await getQuestion(a.question_id);
        if (home?.issue_key && (await A.canOpenIssue(asker, home.issue_key))) out.push(c);
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ routing

/** Graph reads per ranking. Background runs can afford more than interactive calls (25 s limit). */
const GRAPH_BUDGET = { background: 18, interactive: 6 };

async function buildEvidence(question: Searchable, found: Found, cloudId: string | undefined, asUserId: string | undefined, budget = GRAPH_BUDGET.background): Promise<{ evidence: Evidence[]; graph: { used: number; failed: number; notes: string[] } }> {
  const evidence: Evidence[] = [];
  const graph = { used: 0, failed: 0, notes: [] as string[] };
  const rel = new Bm25Index();
  for (const p of found.pages) rel.add(`page:${p.id}`, `${p.title} ${p.title} ${p.excerpt}`);
  for (const i of found.issues) rel.add(`issue:${i.key}`, `${i.fields.summary ?? ""} ${i.fields.summary ?? ""} ${A.commentText({ id: "", body: i.fields.description })}`);
  for (const a of found.answers) rel.add(`answer:${a.id}`, `${a.question_text} ${a.answer_text}`);
  const scores = new Map(rel.search(question.text, 40).map((h) => [h.id, h.score] as const));

  for (const p of found.pages.slice(0, 10)) {
    const score = scores.get(`page:${p.id}`) ?? 0;
    if (score <= 0) continue;
    let touches: Evidence["touches"] = [];
    let source: Evidence["source"] = "confluence";
    if (cloudId && graph.used + graph.failed < budget) {
      const r = await G.pagePeople(G.pageAri(cloudId, p.id), asUserId).catch((e: Error) => ({ ok: false, data: [], note: e.message.slice(0, 80) }));
      if (r.ok) {
        touches = r.data.map((t) => ({ ...t, at: t.at ?? p.lastModified }));
        source = "teamwork-graph";
        graph.used++;
      } else {
        graph.failed++;
        if (r.note && graph.notes.length < 3) graph.notes.push(r.note);
      }
    }
    if (touches.length === 0) {
      if (p.createdBy?.accountId) touches.push({ accountId: p.createdBy.accountId, displayName: p.createdBy.displayName, role: "author", at: p.createdAt });
      if (p.lastModifiedBy?.accountId) touches.push({ accountId: p.lastModifiedBy.accountId, displayName: p.lastModifiedBy.displayName, role: "editor", at: p.lastModified });
    }
    evidence.push({ id: `page:${p.id}`, kind: "page", title: p.title, url: p.url, relevance: score, updatedAt: p.lastModified, touches, source });
  }

  for (const i of found.issues) {
    const score = scores.get(`issue:${i.key}`) ?? 0;
    if (score <= 0) continue;
    const f = i.fields;
    const done = f.status?.statusCategory?.key === "done" || Boolean(f.resolutiondate);
    const touches: Evidence["touches"] = [];
    if (f.assignee?.accountId) touches.push({ accountId: f.assignee.accountId, displayName: f.assignee.displayName, role: done ? "resolver" : "assignee", at: f.resolutiondate ?? f.updated });
    if (f.reporter?.accountId) touches.push({ accountId: f.reporter.accountId, displayName: f.reporter.displayName, role: "reporter", at: f.created });
    let source: Evidence["source"] = "jira";
    let commenters: Evidence["touches"] = [];
    if (cloudId && graph.used + graph.failed < budget) {
      const r = await G.workItemCommenters(G.issueAri(cloudId, i.id), asUserId).catch((e: Error) => ({ ok: false, data: [], note: e.message.slice(0, 80) }));
      if (r.ok) {
        commenters = r.data;
        source = "teamwork-graph";
        graph.used++;
      } else {
        graph.failed++;
        if (r.note && graph.notes.length < 3) graph.notes.push(r.note);
      }
    }
    if (commenters.length === 0) {
      commenters = (f.comment?.comments ?? [])
        .filter((c) => c.author?.accountId && c.author.accountType !== "app")
        .map((c) => ({ accountId: c.author!.accountId, displayName: c.author!.displayName, role: "commenter" as const, at: c.created }));
    }
    touches.push(...commenters);
    evidence.push({ id: i.key, kind: "work-item", title: f.summary ?? i.key, relevance: score, updatedAt: f.updated, touches, source });
  }

  for (const a of found.answers) {
    const score = scores.get(`answer:${a.id}`) ?? 0;
    if (score <= 0 || !a.answered_by) continue;
    evidence.push({
      id: `answer:${a.id}`,
      kind: "answer",
      title: a.question_text,
      url: a.page_url ?? undefined,
      relevance: score,
      updatedAt: new Date(num(a.verified_at)).toISOString(),
      touches: [{ accountId: a.answered_by, displayName: a.answered_by_name ?? undefined, role: "author", at: new Date(num(a.verified_at)).toISOString() }],
      source: "answers",
    });
  }
  return { evidence, graph };
}

async function rank(question: Searchable & { asker: string }, found: Found, settings: Settings, cloudId: string | undefined, asUserId: string | undefined, alreadyAsked: string[], budget = GRAPH_BUDGET.background) {
  const { evidence, graph } = await buildEvidence(question, found, cloudId, asUserId, budget);
  const people = Array.from(new Set(evidence.flatMap((e) => e.touches.map((t) => t.accountId))));
  const users = await A.getUsers(people).catch(() => new Map<string, A.JiraUser>());
  // Only skip people we positively know are deactivated or not human (apps, customers). Unknown is not inactive.
  // This app's own account authors the sample pages and every captured answer page, so it always shows up as an
  // "author": it is never a person to ask, whatever the user lookup returned.
  const touchName = new Map(evidence.flatMap((e) => e.touches.map((t) => [t.accountId, t.displayName] as const)));
  const inactive = people.filter((p) => {
    const u = users.get(p);
    if ((u?.displayName ?? touchName.get(p)) === APP_NAME) return true;
    return Boolean(u && (u.active === false || (u.accountType && u.accountType !== "atlassian")));
  });
  const weekAgo = now() - 7 * 86_400_000;
  const loadRows = await q<{ expert: string; n: number }>(
    "SELECT expert, COUNT(*) AS n FROM asks WHERE status = 'pending' AND asked_at > ? GROUP BY expert",
    weekAgo,
  );
  const load = new Map(loadRows.map((r) => [r.expert, num(r.n)] as const));
  const ranking = rankExperts(evidence, {
    now: new Date(),
    exclude: [question.asker, ...alreadyAsked],
    inactive,
    load,
    loadCap: settings.loadCap,
  });
  for (const c of [...ranking.ranked, ...ranking.skipped]) {
    if (!c.displayName) c.displayName = users.get(c.accountId)?.displayName;
  }
  return { ranking, evidence, graph };
}

// ------------------------------------------------------------------ the run

export interface RunOptions {
  cloudId?: string;
  /** Account to run Teamwork Graph reads as (the asker, when there is a user context or impersonation). */
  graphAs?: string;
}

/** Search → answer from what's written, or route to the one person who knows. */
export async function runQuestion(id: string, opts: RunOptions = {}): Promise<QuestionRow> {
  const question = await getQuestion(id);
  if (!question || question.status !== "searching") return question as QuestionRow;
  const settings = await getSettings();
  const siteUrl = await A.getSiteUrl().catch(() => "");

  try {
    await progress(id, "Checking answers colleagues already gave, then Confluence and Jira…", "searching");
    const found = await searchWritten(question, settings);
    const visible = await visibleTo(question.asker, found, siteUrl);
    await log(id, "searched", {
      answers: found.answers.length,
      pages: found.pages.length,
      workItems: found.issues.length,
      visible: visible.length,
      hidden: found.candidates.length - visible.length,
    });

    let partialIds: string[] = [];
    if (visible.length) {
      await progress(id, `Reading the ${Math.min(visible.length, 8)} most relevant sources…`, "judging", {
        source: visible.slice(0, 8).map((c) => `${c.id}:${c.text.length}`).join(","),
      });
      const verdict = await judge(question.text, visible, settings.useLlm);
      if (verdict.verdict === "partial") partialIds = verdict.sourceIds;
      await log(id, "judged", { verdict: verdict.verdict, method: verdict.method, sources: verdict.sourceIds, note: verdict.note });
      if (verdict.verdict === "answered" && verdict.answer && verdict.sourceIds.length) {
        return await answerFromWritten(question, verdict.answer, verdict.sourceIds, visible, verdict.quote);
      }
    }

    // Nothing written settles it: find the person.
    await progress(id, "Nothing written settles this. Working out who knows…", "routing");
    const { ranking, graph } = await rank(question, found, settings, opts.cloudId, opts.graphAs ?? question.asker, []);
    await log(id, "ranked", {
      graph,
      top: ranking.ranked.slice(0, 5).map((c) => ({ accountId: c.accountId, name: c.displayName, score: round(c.score), reasons: c.reasons.slice(0, 3), load: c.load })),
      skipped: ranking.skipped.slice(0, 5).map((c) => ({ accountId: c.accountId, name: c.displayName, why: c.skipped })),
    });
    // "Already checked" shows what the reader judged related, else only strong lexical matches, so the expert sees signal, not noise.
    const best = Math.max(0, ...visible.map((c) => c.bm25 ?? 0));
    const related = (partialIds.length ? visible.filter((c) => partialIds.includes(c.id)) : visible.filter((c) => (c.bm25 ?? 0) >= best * 0.5)).slice(0, 3);
    if (ranking.ranked.length === 0) {
      await setState(id, "unanswered", "Nobody in the work or documents I can see has touched this topic, so I could not pick someone to ask.");
      return (await getQuestion(id)) as QuestionRow;
    }
    return await askExpert(question, ranking.ranked, 1, related, siteUrl, settings);
  } catch (e) {
    const where = ((e as Error).stack ?? "").split("\n").slice(1, 4).map((l) => l.trim().replace(/^at /, "")).join(" < ");
    console.warn(JSON.stringify({ event: "question_failed", questionId: id, where: where.slice(0, 300) }));
    await log(id, "failed", { message: (e as Error).message.slice(0, 500) });
    await setState(id, "failed", `Something went wrong while working on this: ${(e as Error).message.slice(0, 200)}`);
    return (await getQuestion(id)) as QuestionRow;
  }
}

const round = (n: number) => Math.round(n * 100) / 100;

async function answerFromWritten(question: QuestionRow, answer: string, sourceIds: string[], visible: Candidate[], quoteLine?: string): Promise<QuestionRow> {
  const sources = sourceIds.map((sid) => visible.find((c) => c.id === sid)).filter((c): c is Candidate => Boolean(c));
  const reused = sources.find((s) => s.kind === "answer");
  const t = now();
  const answerId = uuid();
  if (reused) {
    const prior = await getAnswer(reused.id.slice("answer:".length));
    if (prior) await run("UPDATE answers SET reuse_count = reuse_count + 1 WHERE id = ?", prior.id);
    await run(
      `INSERT INTO answers (id, question_id, question_text, answer_text, answered_by, answered_by_name, origin, sources, page_id, page_url, reuse_count, verified_at, is_demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'docs', ?, ?, ?, 0, ?, ?, ?)`,
      answerId,
      question.id,
      question.text,
      answer,
      prior?.answered_by ?? null,
      prior?.answered_by_name ?? null,
      JSON.stringify(sources.map(({ id, kind, title, url }) => ({ id, kind, title, url }))),
      prior?.page_id ?? null,
      prior?.page_url ?? null,
      num(prior?.verified_at ?? t),
      question.is_demo,
      t,
    );
    const who = prior?.answered_by_name ? `${prior.answered_by_name} answered this ${relativeAge(new Date(num(prior.verified_at)).toISOString(), new Date())}` : "This was answered before";
    await log(question.id, "answered_reuse", { answerId: prior?.id, by: prior?.answered_by ?? null });
    await setState(question.id, "answered_reuse", `${who}. Nobody had to be asked again.`, { answer_id: answerId });
  } else {
    await run(
      `INSERT INTO answers (id, question_id, question_text, answer_text, answered_by, answered_by_name, origin, sources, reuse_count, verified_at, is_demo, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, 'docs', ?, 0, ?, ?, ?)`,
      answerId,
      question.id,
      question.text,
      answer,
      JSON.stringify(sources.map(({ id, kind, title, url }) => ({ id, kind, title, url, quote: quoteLine ?? null }))),
      t,
      question.is_demo,
      t,
    );
    await log(question.id, "answered_docs", { sources: sourceIds });
    await setState(question.id, "answered_docs", "Answered from what the team already wrote down. Nobody was interrupted.", { answer_id: answerId });
  }
  const q2 = (await getQuestion(question.id)) as QuestionRow;
  if (q2.issue_key && q2.channel !== "chat" && q2.channel !== "mcp") {
    await A.addComment(q2.issue_key, answerComment(q2, answer, sources, reused)).catch(() => undefined);
  }
  return q2;
}

function answerComment(question: QuestionRow, answer: string, sources: Candidate[], reused?: Candidate): AdfNode {
  const lead = reused
    ? [mention(question.asker), text(` this was answered before${reused.answeredBy ? ` by ${reused.answeredBy}` : ""}, so nobody had to be asked again:`)]
    : [mention(question.asker), text(" this is already written down, so nobody had to be interrupted:")];
  return doc(
    para(...lead),
    quote(...paragraphs(answer)),
    para(strong("Sources: ")),
    bullets(sources.map((s) => [s.url ? link(s.title, s.url) : text(s.title)])),
    para(text("Not what you needed? Reply here with "), strong("ask a person"), text(" and I'll find someone.")),
  );
}

// ------------------------------------------------------------------ asking a person

async function ensureHome(question: QuestionRow, settings: Settings): Promise<string | undefined> {
  if (question.issue_key) return question.issue_key;
  let project = settings.questionsProjectKey;
  if (!project) project = (await A.listProjects())[0]?.key;
  if (!project) return undefined;
  const created = await A.createIssue({
    projectKey: project,
    summary: question.text.replace(/\s+/g, " ").slice(0, 200),
    description: doc(
      para(strong("Question: "), text(question.text)),
      para(text("Asked through "), strong(CHANNEL_LABEL[question.channel as Channel] ?? "Asked & Answered"), text(" by "), mention(question.asker), text(".")),
      para(em("Asked & Answered keeps this work item as the question's home: the expert's reply here is captured to Confluence.")),
    ),
    reporter: question.asker,
    labels: ["asked-and-answered", ...(question.is_demo ? ["asked-and-answered-demo"] : [])],
  });
  await run("UPDATE questions SET issue_key = ?, created_issue = 1 WHERE id = ?", created.key, question.id);
  await log(question.id, "home_created", { issueKey: created.key });
  return created.key;
}

/** Where a question came from, as said on its home work item. */
const CHANNEL_LABEL: Record<Channel, string> = {
  mcp: "a coding assistant (MCP)",
  chat: "Rovo chat",
  panel: "Asked & Answered in Jira",
  mention: "an @mention in Jira",
  assignment: "the Jira agent",
  workflow: "a Jira workflow",
  automation: "Jira automation",
};

function em(t: string): AdfNode {
  return text(t, [{ type: "em" }]);
}

/** Candidates in preference order; only people who can open the question's work item are asked. */
async function askExpert(question: QuestionRow, candidates: Expert[], rankPos: number, related: Candidate[], siteUrl: string, settings: Settings): Promise<QuestionRow> {
  const issueKey = await ensureHome(question, settings);
  if (!issueKey) {
    await setState(question.id, "unanswered", "I know who to ask but have no Jira space to ask them in. An admin can pick one in Asked & Answered settings.");
    return (await getQuestion(question.id)) as QuestionRow;
  }
  const reachable: Expert[] = [];
  const unreachable: string[] = [];
  for (const c of candidates.slice(0, 8)) {
    if (await A.canOpenIssue(c.accountId, issueKey)) reachable.push(c);
    else unreachable.push(c.displayName ?? c.accountId);
    if (reachable.length >= 3) break;
  }
  if (unreachable.length) await log(question.id, "skipped_no_access", { issueKey, people: unreachable });
  const expert = reachable[0];
  const backups = reachable.slice(1, 3);
  if (!expert) {
    await setState(question.id, "unanswered", `The people most likely to know can't open ${issueKey}, so I didn't ask them there. Ask from Rovo chat or the Asked & Answered page and I'll open a question they can see.`);
    return (await getQuestion(question.id)) as QuestionRow;
  }
  const why = expert.reasons.slice(0, 2).join("; ");
  const body = doc(
    para(mention(expert.accountId, expert.displayName), text(" quick question from "), mention(question.asker), text(":")),
    quote(...paragraphs(question.text)),
    para(text("I'm asking you because you "), text(why || "worked on related items"), text(". Nobody has written this down yet, and I didn't want to ask the whole team.")),
    ...(related.length
      ? [para(strong("Already checked (doesn't settle it): ")), bullets(related.map((r) => [r.url ? link(r.title, r.url) : text(r.title)]))]
      : []),
    para(text("A one-line reply here is enough. I'll write it up in Confluence and credit you, so you won't get this question again. Not you? Reply "), strong("not me"), text(" (and @mention whoever knows).")),
  );
  const comment = await A.addComment(issueKey, body);
  const askId = uuid();
  await run(
    `INSERT INTO asks (id, question_id, expert, expert_name, rank_pos, score, reasons, status, comment_id, asked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    askId,
    question.id,
    expert.accountId,
    expert.displayName ?? null,
    rankPos,
    expert.score,
    JSON.stringify({ reasons: expert.reasons.slice(0, 4), contributions: expert.contributions.slice(0, 5), backups: backups.map((b) => ({ accountId: b.accountId, name: b.displayName, reasons: b.reasons.slice(0, 2) })) }),
    comment.id,
    now(),
  );
  await log(question.id, "asked_expert", { accountId: expert.accountId, name: expert.displayName, rank: rankPos, issueKey, why });
  await setState(question.id, "asking", `Nothing written settles this, so I asked ${expert.displayName ?? "the person most likely to know"} on ${issueKey}. Their answer will be posted there and saved to Confluence.`, { issue_key: issueKey });
  return (await getQuestion(question.id)) as QuestionRow;
}

// ------------------------------------------------------------------ capturing the answer

/** Called for every new comment. Returns true when the comment answered a pending question. */
export async function onComment(input: { issueKey: string; commentId: string; authorId?: string; authorType?: string; body: unknown; appAccountIds?: string[] }): Promise<boolean> {
  if (!input.authorId || input.authorType === "app" || input.appAccountIds?.includes(input.authorId)) return false;
  const open = await q<QuestionRow>("SELECT * FROM questions WHERE issue_key = ? AND status = 'asking' ORDER BY created_at DESC LIMIT 1", input.issueKey);
  const question = open[0];
  if (!question) return onFollowUp({ issueKey: input.issueKey, authorId: input.authorId, body: input.body });
  const plain = A.commentText({ id: input.commentId, body: input.body });
  if (!plain || plain.length < 2) return false;
  const pending = (await asksOf(question.id)).filter((a) => a.status === "pending");
  const settings = await getSettings();

  // "not me" → redirect: to whoever they @mentioned, else the next-best person.
  if (/^\s*(@\S+\s+)?not\s+me\b/i.test(plain)) {
    for (const a of pending.filter((p) => p.expert === input.authorId)) {
      await run("UPDATE asks SET status = 'redirected', responded_at = ? WHERE id = ?", now(), a.id);
    }
    const suggested = mentionedIds(input.body).find((m) => m !== input.authorId && m !== question.asker);
    await log(question.id, "redirected", { by: input.authorId, to: suggested ?? null });
    return await askNext(question, settings, suggested);
  }

  const expertAsk = pending.find((a) => a.expert === input.authorId);
  for (const a of pending) {
    await run("UPDATE asks SET status = ?, responded_at = ? WHERE id = ?", a.expert === input.authorId ? "answered" : "superseded", now(), a.id);
  }
  await captureAnswer(question, { text: plain, by: input.authorId, commentId: input.commentId, wasAsked: Boolean(expertAsk) }, settings);
  return true;
}

async function askNext(question: QuestionRow, settings: Settings, suggested?: string): Promise<boolean> {
  const asked = (await asksOf(question.id)).map((a) => a.expert);
  if (asked.length >= settings.maxAsks && !suggested) {
    await setState(question.id, "unanswered", `I asked ${asked.length} people and none of them had the answer. Try asking in your team's channel.`);
    return false;
  }
  const siteUrl = await A.getSiteUrl().catch(() => "");
  if (suggested) {
    const users = await A.getUsers([suggested]);
    const u = users.get(suggested);
    const expert: Expert = { accountId: suggested, displayName: u?.displayName, score: 0, load: 0, contributions: [], reasons: ["were suggested by the colleague I asked first"] };
    await setState(question.id, "searching", "Following the suggestion…");
    return Boolean(await askExpert((await getQuestion(question.id))!, [expert], asked.length + 1, [], siteUrl, settings));
  }
  await setState(question.id, "searching", "Looking for the next person who might know…");
  const fresh = (await getQuestion(question.id))!;
  const found = await searchWritten(fresh, settings);
  const { ranking } = await rank(fresh, found, settings, undefined, undefined, asked);
  const next = ranking.ranked[0];
  if (!next) {
    await setState(question.id, "unanswered", "Nobody else in the related work looks likely to know this.");
    return false;
  }
  await askExpert(fresh, ranking.ranked, asked.length + 1, [], siteUrl, settings);
  return true;
}

export async function captureAnswer(question: QuestionRow, reply: { text: string; by: string; commentId?: string; wasAsked: boolean }, settings: Settings): Promise<AnswerRow | undefined> {
  const users = await A.getUsers([reply.by, question.asker]).catch(() => new Map<string, A.JiraUser>());
  const byName = users.get(reply.by)?.displayName ?? "a colleague";
  const askerName = users.get(question.asker)?.displayName ?? "a colleague";
  const w = await writeUp(question.text, reply.text, settings.useLlm);
  const t = now();
  const answerId = uuid();
  const siteUrl = await A.getSiteUrl().catch(() => "");
  const issueUrl = question.issue_key ? `${siteUrl}/browse/${question.issue_key}` : "";

  let page: { id: string; url: string } | undefined;
  try {
    const spaceId = settings.answersSpaceId ?? (await ensureAnswersSpace());
    if (spaceId) {
      page = await createPageWithFreeTitle(spaceId, w.title, answerPageStorage(w, byName, askerName, reply.text, issueUrl, question.issue_key, t, settings));
      await A.addLabels(page.id, ["asked-and-answered", ...(question.is_demo ? ["asked-and-answered-demo"] : [])]).catch(() => undefined);
    }
  } catch (e) {
    await log(question.id, "capture_error", { message: (e as Error).message.slice(0, 300) });
  }

  await run(
    `INSERT INTO answers (id, question_id, question_text, answer_text, answered_by, answered_by_name, origin, sources, page_id, page_url, reuse_count, verified_at, verify_due_at, is_demo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'person', ?, ?, ?, 0, ?, ?, ?, ?)`,
    answerId,
    question.id,
    w.title,
    w.answer,
    reply.by,
    byName,
    JSON.stringify([{ id: question.issue_key ? `issue:${question.issue_key}` : null, kind: "comment", commentId: reply.commentId ?? null, raw: reply.text.slice(0, 2000), writeUp: w.method }]),
    page?.id ?? null,
    page?.url ?? null,
    t,
    t + settings.verifyAfterDays * 86_400_000,
    question.is_demo,
    t,
  );
  await log(question.id, "captured", { by: reply.by, pageId: page?.id ?? null, writeUp: w.method, wasAsked: reply.wasAsked });
  await setState(question.id, "answered_person", `${byName} answered${page ? " and it's saved to Confluence" : ""}. Next time anyone asks, they get this instantly.`, { answer_id: answerId });

  if (question.issue_key) {
    await A.addComment(
      question.issue_key,
      doc(
        reply.by === question.asker
          ? para(text("Got it, "), mention(reply.by, byName), text(". Here's the answer as saved:"))
          : para(text("Thanks "), mention(reply.by, byName), text("! "), mention(question.asker, askerName), text(", here's your answer:")),
        quote(...paragraphs(w.answer)),
        page
          ? para(text("Saved to Confluence as "), link(w.title, page.url), text(`, credited to ${byName}. Anyone who asks this again gets it straight away.`))
          : para(text("Saved to the team's answers, credited to "), text(byName), text(".")),
      ),
    ).catch(() => undefined);
    if (question.created_issue) await A.transitionToDone(question.issue_key).catch(() => false);
  }
  return getAnswer(answerId);
}

/** Confluence titles are unique per space: use the clean question, and only disambiguate on a clash. */
async function createPageWithFreeTitle(spaceId: string, title: string, storage: string): Promise<{ id: string; url: string }> {
  const clean = title.replace(/[\r\n]+/g, " ").trim().slice(0, 180);
  const stamp = new Date().toISOString().slice(0, 10);
  const candidates = [clean, `${clean} (${stamp})`, `${clean} (${stamp}, ${Date.now() % 10000})`];
  let last: unknown;
  for (const candidate of candidates) {
    try {
      return await A.createPage({ spaceId, title: candidate, storage });
    } catch (e) {
      last = e;
      if (!(e instanceof A.HttpError) || e.status !== 400 || !/title/i.test(e.body)) throw e;
    }
  }
  throw last;
}

function answerPageStorage(w: { title: string; answer: string }, byName: string, askerName: string, raw: string, issueUrl: string, issueKey: string | null, t: number, settings: Settings): string {
  const date = new Date(t).toISOString().slice(0, 10);
  const due = new Date(t + settings.verifyAfterDays * 86_400_000).toISOString().slice(0, 10);
  return [
    `<ac:structured-macro ac:name="info"><ac:rich-text-body><p><strong>Answered by ${xml(byName)}</strong> on ${date}, asked by ${xml(askerName)}${
      issueKey ? ` on <a href="${xml(issueUrl)}">${xml(issueKey)}</a>` : ""
    }. Re-check due ${due}.</p></ac:rich-text-body></ac:structured-macro>`,
    `<h2>Question</h2><p>${xml(w.title)}</p>`,
    `<h2>Answer</h2>${w.answer
      .split(/\n{2,}/)
      .map((p) => `<p>${xml(p.trim())}</p>`)
      .join("")}`,
    `<h3>Original reply</h3><blockquote><p>${xml(raw.slice(0, 2000))}</p></blockquote>`,
    `<p><em>Captured by Asked &amp; Answered. If this stops being true, reply on the work item or ask the question again.</em></p>`,
  ].join("");
}

async function ensureAnswersSpace(): Promise<string | undefined> {
  const { kvs } = await import("@forge/kvs");
  const cached = await kvs.get<{ id: string; key: string }>("answers-space");
  if (cached?.id) return cached.id;
  const spaces = await A.listSpaces().catch(() => []);
  const existing = spaces.find((s) => s.key === "ANSWERS");
  const space = existing ?? (await A.createSpace("ANSWERS", "Answers", "Questions colleagues answered once, so nobody has to ask twice. Maintained by Asked & Answered.").catch(() => undefined));
  if (!space) return undefined;
  await kvs.set("answers-space", { id: space.id, key: space.key });
  return space.id;
}

// ------------------------------------------------------------------ housekeeping

/** Hourly: re-route stale asks, then ask experts to re-confirm old answers. */
export async function housekeeping(): Promise<{ rerouted: number; verifyRequests: number }> {
  const settings = await getSettings();
  const cutoff = now() - settings.askTimeoutHours * 3_600_000;
  const stale = await q<AskRow>("SELECT * FROM asks WHERE status = 'pending' AND asked_at < ? LIMIT 20", cutoff);
  let rerouted = 0;
  for (const a of stale) {
    await run("UPDATE asks SET status = 'timed_out', responded_at = ? WHERE id = ?", now(), a.id);
    const question = await getQuestion(a.question_id);
    if (question?.status === "asking") {
      await log(question.id, "timed_out", { accountId: a.expert });
      if (await askNext(question, settings)) rerouted++;
    }
  }
  const due = await q<AnswerRow>(
    "SELECT * FROM answers WHERE origin = 'person' AND verify_due_at IS NOT NULL AND verify_due_at < ? AND verify_requested_at IS NULL LIMIT 20",
    now(),
  );
  let verifyRequests = 0;
  for (const a of due) {
    const question = a.question_id ? await getQuestion(a.question_id) : undefined;
    if (question?.issue_key && a.answered_by) {
      await A.addComment(
        question.issue_key,
        doc(
          para(mention(a.answered_by, a.answered_by_name ?? undefined), text(` you answered this ${relativeAge(new Date(num(a.verified_at)).toISOString(), new Date())}. Is it still true?`)),
          quote(...paragraphs(a.answer_text)),
          para(text("Reply "), strong("still true"), text(" or post the update, and I'll refresh the Confluence page.")),
        ),
      ).catch(() => undefined);
      verifyRequests++;
    }
    await run("UPDATE answers SET verify_requested_at = ? WHERE id = ?", now(), a.id);
  }
  return { rerouted, verifyRequests };
}

export function tokensOf(s: string): number {
  return tokenize(s).length;
}

// ------------------------------------------------------------------ entry points for chat, MCP and the panel

export interface LookupResult {
  answers: Candidate[];
  sources: Candidate[];
  hidden: number;
}

/** What's written about a question, filtered to what this person can open. No LLM: the caller reads. */
export async function lookup(text: string, asker: string): Promise<LookupResult> {
  const siteUrl = await A.getSiteUrl().catch(() => "");
  const found = await searchWritten({ text, issue_key: null, asker });
  const visible = await visibleTo(asker, found, siteUrl);
  return {
    answers: visible.filter((c) => c.kind === "answer"),
    sources: visible.filter((c) => c.kind !== "answer").slice(0, 6),
    hidden: found.candidates.length - visible.length,
  };
}

/** Ranked people for a topic, excluding the person asking. */
export async function rankFor(text: string, asker: string, cloudId?: string) {
  const settings = await getSettings();
  const found = await searchWritten({ text, issue_key: null, asker });
  const { ranking, graph } = await rank({ text, issue_key: null, asker }, found, settings, cloudId, asker, [], GRAPH_BUDGET.interactive);
  return { ranking, graph };
}

/** Skip the document check (the person already saw it) and ask a named or the best-placed colleague. */
export async function askNamedOrBest(question: QuestionRow, expertId: string | undefined, cloudId?: string, why?: string): Promise<QuestionRow> {
  const settings = await getSettings();
  const siteUrl = await A.getSiteUrl().catch(() => "");
  const found = await searchWritten(question);
  if (expertId) {
    // The person was already chosen (usually from who-knows): no second ranking pass inside the 25 s window.
    const u = (await A.getUsers([expertId])).get(expertId);
    const chosen: Expert = { accountId: expertId, displayName: u?.displayName, score: 0, load: 0, contributions: [], reasons: [why?.trim() || "were named as the person most likely to know"] };
    await log(question.id, "ranked", { named: { accountId: expertId, name: u?.displayName, why: why ?? null } });
    const related = (await visibleTo(question.asker, found, siteUrl)).slice(0, 3);
    return askExpert(question, [chosen], 1, related, siteUrl, settings);
  }
  const { ranking, graph } = await rank(question, found, settings, cloudId, question.asker, [], GRAPH_BUDGET.interactive);
  await log(question.id, "ranked", {
    graph,
    top: ranking.ranked.slice(0, 5).map((c) => ({ accountId: c.accountId, name: c.displayName, score: round(c.score), reasons: c.reasons.slice(0, 3), load: c.load })),
    skipped: ranking.skipped.slice(0, 5).map((c) => ({ accountId: c.accountId, name: c.displayName, why: c.skipped })),
  });
  let expert = expertId ? ranking.ranked.find((c) => c.accountId === expertId) : ranking.ranked[0];
  if (expertId && !expert) {
    const u = (await A.getUsers([expertId])).get(expertId);
    expert = { accountId: expertId, displayName: u?.displayName, score: 0, load: 0, contributions: [], reasons: ["were picked by the person asking"] };
  }
  if (!expert) {
    await setState(question.id, "unanswered", "Nobody in the work or documents I can see has touched this topic, so I could not pick someone to ask.");
    return (await getQuestion(question.id)) as QuestionRow;
  }
  const related = (await visibleTo(question.asker, found, siteUrl)).slice(0, 3);
  // A colleague the user named is asked or nobody is; otherwise the ranked list, best first.
  return askExpert(question, expertId ? [expert] : ranking.ranked, 1, related, siteUrl, settings);
}

/** "Ask a person" after a written answer did not help. */
export async function escalateToPerson(questionId: string, cloudId?: string): Promise<QuestionRow | undefined> {
  const question = await getQuestion(questionId);
  if (!question || !["answered_docs", "answered_reuse", "unanswered"].includes(question.status)) return question;
  await log(question.id, "escalated", {});
  await setState(question.id, "searching", "Finding the person most likely to know…");
  return askNamedOrBest((await getQuestion(questionId))!, undefined, cloudId);
}

/** Follow-ups on a question's work item that are not answers to a pending ask. */
export async function onFollowUp(input: { issueKey: string; authorId: string; body: unknown }): Promise<boolean> {
  const plain = A.commentText({ id: "", body: input.body }).toLowerCase();
  const rows = await q<QuestionRow>("SELECT * FROM questions WHERE issue_key = ? ORDER BY created_at DESC LIMIT 1", input.issueKey);
  const question = rows[0];
  if (!question) return false;
  // The asker wants a human after a written answer.
  if (input.authorId === question.asker && /\bask (a|the) (person|human|expert)\b/.test(plain)) {
    await escalateToPerson(question.id);
    return true;
  }
  // The expert re-confirms (or updates) an answer they gave.
  const answer = question.answer_id ? await getAnswer(question.answer_id) : undefined;
  if (answer && answer.answered_by === input.authorId && answer.verify_requested_at) {
    const settings = await getSettings();
    const t = now();
    if (/\bstill (true|correct|valid)\b|^\s*(yes|yep|still)\b/.test(plain)) {
      await run("UPDATE answers SET verified_at = ?, verify_due_at = ?, verify_requested_at = NULL WHERE id = ?", t, t + settings.verifyAfterDays * 86_400_000, answer.id);
      await log(question.id, "reverified", { by: input.authorId });
    } else {
      const raw = A.commentText({ id: "", body: input.body });
      const w = await writeUp(question.text, raw, settings.useLlm);
      await run(
        "UPDATE answers SET answer_text = ?, verified_at = ?, verify_due_at = ?, verify_requested_at = NULL WHERE id = ?",
        w.answer,
        t,
        t + settings.verifyAfterDays * 86_400_000,
        answer.id,
      );
      if (answer.page_id) {
        const users = await A.getUsers([input.authorId, question.asker]).catch(() => new Map<string, A.JiraUser>());
        const siteUrl = await A.getSiteUrl().catch(() => "");
        await A.updatePage(
          answer.page_id,
          answer.question_text.slice(0, 180),
          answerPageStorage(
            { title: answer.question_text, answer: w.answer },
            users.get(input.authorId)?.displayName ?? "a colleague",
            users.get(question.asker)?.displayName ?? "a colleague",
            raw,
            `${siteUrl}/browse/${question.issue_key}`,
            question.issue_key,
            t,
            settings,
          ),
        ).catch(() => undefined);
      }
      await log(question.id, "updated_answer", { by: input.authorId });
    }
    return true;
  }
  return false;
}


/** The asked person says it isn't them: hand over to whoever they name, else the next-best colleague. */
export async function notMe(questionId: string, by: string, suggested?: string): Promise<QuestionRow | undefined> {
  const question = await getQuestion(questionId);
  if (!question || question.status !== "asking") return question;
  const mine = (await asksOf(question.id)).filter((x) => x.status === "pending" && x.expert === by);
  if (mine.length === 0) return question; // only the person asked can pass it on
  for (const a of mine) {
    await run("UPDATE asks SET status = 'redirected', responded_at = ? WHERE id = ?", now(), a.id);
  }
  await log(question.id, "redirected", { by, to: suggested ?? null });
  await askNext(question, await getSettings(), suggested && suggested !== question.asker ? suggested : undefined);
  return getQuestion(questionId);
}
