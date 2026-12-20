// Rovo actions. The same keys are listed under rovo:agent (chat), rovo:skill and
// rovo:mcp (Claude, Cursor and other MCP clients), so one implementation serves all.
// In chat and MCP the calling model does the reading; these tools fetch, rank,
// ask and record, and never return anything the caller couldn't open.

import { relativeAge } from "./core/expertise";
import { keywords } from "./core/text";
import * as A from "./lib/atlassian";
import { cloudIdOf, type FnContext } from "./lib/context";
import { type AnswerRow, type AskRow, num, q, type QuestionRow } from "./lib/db";
import { askNamedOrBest, captureAnswer, createQuestion, getQuestion, lookup, rankFor } from "./lib/pipeline";
import { getSettings } from "./lib/settings";
import { teamsOf } from "./lib/twg";

interface ActionContext {
  cloudId?: string;
  jira?: { issueKey?: string | number; url?: string };
  confluence?: { contentId?: string };
}

type Payload = Record<string, unknown> & { context?: ActionContext };

function who(ctx: FnContext | undefined): string {
  const id = ctx?.principal?.accountId ?? ctx?.accountId;
  if (!id) throw new Error("No signed-in user in this context.");
  return id;
}

function issueFromContext(p: Payload): string | undefined {
  const explicit = typeof p.workItem === "string" ? p.workItem.trim() : undefined;
  if (explicit && /^[A-Z][A-Z0-9_]+-\d+$/i.test(explicit)) return explicit.toUpperCase();
  const url = p.context?.jira?.url;
  const m = typeof url === "string" ? /browse\/([A-Z][A-Z0-9_]+-\d+)/i.exec(url) : null;
  if (m) return m[1].toUpperCase();
  const k = p.context?.jira?.issueKey;
  return typeof k === "string" && k.includes("-") ? k : undefined;
}

const channelOf = (p: Payload) => (p.context ? "chat" : "mcp") as "chat" | "mcp";
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** GET — what the team already wrote down about a question. */
export async function findAnswer(payload: Payload, ctx: FnContext) {
  const me = who(ctx);
  const question = str(payload.question);
  if (!question) return { error: "Pass the question in plain words." };
  const r = await lookup(question, me);
  return {
    question,
    capturedAnswers: r.answers.map((a) => ({
      question: a.title,
      answer: a.text,
      answeredBy: a.answeredBy ?? null,
      answeredWhen: a.answeredAt ? relativeAge(a.answeredAt, new Date()) : null,
      link: a.url ?? null,
    })),
    sources: r.sources.map((s) => ({ kind: s.kind, title: s.title, link: s.url ?? null, excerpt: s.text.slice(0, 600) })),
    hiddenBecauseYouCannotOpenThem: r.hidden,
    guidance:
      r.answers.length + r.sources.length === 0
        ? "Nothing written covers this. Offer to ask the person most likely to know (who-knows, then ask-expert)."
        : "Answer only from these sources and cite them. If they do not settle the question, offer to ask the person most likely to know.",
  };
}

/** GET — who most likely knows, with the evidence. */
export async function whoKnows(payload: Payload, ctx: FnContext) {
  const me = who(ctx);
  const topic = str(payload.question) || str(payload.topic);
  if (!topic) return { error: "Pass the question or topic." };
  const { ranking, graph } = await rankFor(topic, me, (payload.context?.cloudId ?? cloudIdOf(ctx)));
  const top = ranking.ranked.slice(0, 3);
  const teams = await Promise.all(top.map((c) => teamsOf(c.accountId).then((t) => t.data.map((x) => x.name)).catch(() => [] as string[])));
  return {
    topic,
    keywords: keywords(topic),
    people: top.map((c, i) => ({
      accountId: c.accountId,
      name: c.displayName ?? null,
      teams: teams[i],
      openQuestionsThisWeek: c.load,
      why: c.reasons.slice(0, 3),
      evidence: c.contributions.slice(0, 3).map((k) => ({ title: k.title, link: k.url ?? null, role: k.role, source: k.source })),
    })),
    skipped: ranking.skipped.slice(0, 3).map((c) => ({ name: c.displayName ?? null, reason: c.skipped })),
    teamworkGraph: graph,
  };
}

/** CREATE — ask one person, on a work item, and track it until they answer. */
export async function askExpert(payload: Payload, ctx: FnContext) {
  const me = who(ctx);
  const question = str(payload.question);
  if (!question) return { error: "Pass the question in plain words." };
  const issueKey = issueFromContext(payload);
  const expertId = str(payload.expertAccountId) || undefined;
  if (issueKey) {
    // Only ask on a work item the caller can open, and only someone who can open it too.
    if (!(await A.canSeeKeys(me, [issueKey])).has(issueKey)) return { error: `You can't open ${issueKey}, so I can't ask there.` };
    if (expertId && !(await A.canSeeKeys(expertId, [issueKey])).has(issueKey)) return { error: `That colleague can't open ${issueKey}. Ask without a work item and I'll open a question for them.` };
  }
  const q0 = await createQuestion({ text: question, asker: me, channel: channelOf(payload), issueKey, cloudId: (payload.context?.cloudId ?? cloudIdOf(ctx)) });
  const result = await askNamedOrBest(q0, expertId, payload.context?.cloudId ?? cloudIdOf(ctx), str(payload.why) || undefined);
  const asks = await q<AskRow>("SELECT * FROM asks WHERE question_id = ? ORDER BY asked_at DESC LIMIT 1", result.id);
  const site = await A.getSiteUrl().catch(() => "");
  return {
    status: result.status,
    message: result.progress,
    askedPerson: asks[0] ? { name: asks[0].expert_name, accountId: asks[0].expert } : null,
    workItem: result.issue_key ? { key: result.issue_key, link: `${site}/browse/${result.issue_key}` } : null,
    questionId: result.id,
  };
}

/** GET — where my questions stand. */
export async function questionStatus(payload: Payload, ctx: FnContext) {
  const me = who(ctx);
  const id = str(payload.questionId);
  const rows = id
    ? await q<QuestionRow>("SELECT * FROM questions WHERE id = ? AND asker = ?", id, me)
    : await q<QuestionRow>("SELECT * FROM questions WHERE asker = ? ORDER BY created_at DESC LIMIT 5", me);
  const site = await A.getSiteUrl().catch(() => "");
  const out = [];
  for (const r of rows) {
    const answer = r.answer_id ? (await q<AnswerRow>("SELECT * FROM answers WHERE id = ?", r.answer_id))[0] : undefined;
    out.push({
      questionId: r.id,
      question: r.text,
      status: r.status,
      message: r.progress,
      askedWhen: relativeAge(new Date(num(r.created_at)).toISOString(), new Date()),
      workItem: r.issue_key ? `${site}/browse/${r.issue_key}` : null,
      answer: answer ? { text: answer.answer_text, by: answer.answered_by_name, link: answer.page_url } : null,
    });
  }
  return { questions: out };
}

/** GET — questions colleagues are waiting on me for. */
export async function myPendingAsks(_payload: Payload, ctx: FnContext) {
  const me = who(ctx);
  const asks = await q<AskRow & { text: string; issue_key: string | null; asker: string }>(
    `SELECT a.*, q.text, q.issue_key, q.asker FROM asks a JOIN questions q ON q.id = a.question_id
     WHERE a.expert = ? AND a.status = 'pending' ORDER BY a.asked_at DESC LIMIT 10`,
    me,
  );
  const site = await A.getSiteUrl().catch(() => "");
  const users = await A.getUsers(asks.map((a) => a.asker)).catch(() => new Map());
  return {
    waitingOnYou: asks.map((a) => ({
      questionId: a.question_id,
      question: a.text,
      askedBy: users.get(a.asker)?.displayName ?? null,
      askedWhen: relativeAge(new Date(num(a.asked_at)).toISOString(), new Date()),
      whyYou: (JSON.parse(a.reasons ?? "{}") as { reasons?: string[] }).reasons ?? [],
      workItem: a.issue_key ? `${site}/browse/${a.issue_key}` : null,
    })),
  };
}

/** UPDATE — answer a question; the answer is written up in Confluence and credited. */
export async function answerQuestion(payload: Payload, ctx: FnContext) {
  const me = who(ctx);
  const answer = str(payload.answer);
  const id = str(payload.questionId);
  if (!answer || !id) return { error: "Pass questionId and the answer." };
  const question = await getQuestion(id);
  if (!question) return { error: "No such question." };
  if (question.status !== "asking") return { error: `That question is already ${question.status.replace("_", " ")}.` };
  const pending = await q<AskRow>("SELECT * FROM asks WHERE question_id = ? AND status = 'pending'", id);
  const wasAsked = pending.some((a) => a.expert === me);
  if (!wasAsked && !(question.issue_key && (await A.canSeeKeys(me, [question.issue_key])).has(question.issue_key))) {
    return { error: "You weren't asked this and can't open its work item." };
  }
  for (const a of pending) await q("UPDATE asks SET status = ?, responded_at = ? WHERE id = ?", a.expert === me ? "answered" : "superseded", Date.now(), a.id);
  const saved = await captureAnswer(question, { text: answer, by: me, wasAsked }, await getSettings());
  return { saved: Boolean(saved), confluencePage: saved?.page_url ?? null, message: "Thanks. The asker has the answer and it's saved, credited to you." };
}
