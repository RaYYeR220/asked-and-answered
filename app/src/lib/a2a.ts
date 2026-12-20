import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { webTrigger } from "@forge/api";
import { kvs } from "@forge/kvs";
import type { AskRow, QuestionRow } from "./db";
import { num } from "./db";
import { asksOf, getAnswer } from "./pipeline";

// Maps questions to A2A 1.0 Tasks for the Jira remote-agent bridge (see docs/a2a-bridge.md).

export const BRIDGE_KEY = "a2a-bridge";
export const WEBTRIGGER_KEY = "a2a-bridge";

export async function ensureBridgeConfig(): Promise<{ url: string; secret: string }> {
  const existing = await kvs.get<{ url: string; secret: string }>(BRIDGE_KEY);
  const url = await webTrigger.getUrl(WEBTRIGGER_KEY);
  if (existing?.secret && existing.url === url) return existing;
  const next = { url, secret: existing?.secret ?? randomBytes(32).toString("hex") };
  await kvs.set(BRIDGE_KEY, next);
  return next;
}

export function sign(secret: string, ts: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
}

/** Verifies `x-aa-signature: t=<ms>,v1=<hex>` (5-minute window). */
export function verifySignature(secret: string, header: string | undefined, rawBody: string, nowMs = Date.now()): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.trim().split("=") as [string, string]));
  const ts = Number(parts.t);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 5 * 60_000 || !parts.v1) return false;
  const expected = Buffer.from(sign(secret, ts, rawBody), "hex");
  const given = Buffer.from(parts.v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ---------- invocation parsing ----------

export interface A2APart {
  text?: string;
  data?: Record<string, unknown>;
  kind?: string;
}

export interface A2AMessage {
  role?: string;
  parts?: A2APart[];
  messageId?: string;
  contextId?: string;
  taskId?: string;
}

export interface Invocation {
  invocationType?: string;
  userAccountId?: string;
  agentAccountId?: string;
  issueKey?: string;
  issueId?: string;
  summary?: string;
  description?: string;
  commentId?: string;
  commentBody?: string;
  text: string;
}

export function parseInvocation(message: A2AMessage): Invocation {
  const parts = message.parts ?? [];
  const textPart = parts.map((p) => p.text).filter(Boolean).join("\n");
  const data = (parts.find((p) => p.data)?.data ?? {}) as Record<string, any>;
  const issue = data.issue ?? {};
  const fields = issue.fields ?? {};
  return {
    invocationType: data.invocationType,
    userAccountId: data.userAccountId,
    agentAccountId: data.agentAccountId,
    issueKey: fields.key ?? issue.key,
    issueId: issue.id,
    summary: fields.summary,
    description: fields.description,
    commentId: data.comment?.id,
    commentBody: data.comment?.body,
    text: textPart,
  };
}

/** The question a person meant, depending on how they reached the agent. */
export function questionFrom(inv: Invocation): string {
  if (inv.invocationType === "ISSUE_COMMENT_MENTION" && inv.commentBody) {
    // Drop the @mention of this agent (its display name has spaces and an ampersand); keep the rest.
    const stripped = inv.commentBody
      .replace(/@\s*Asked\s*(&|and)\s*Answered[\s,:.-]*/giu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return stripped || inv.commentBody.trim();
  }
  if (inv.invocationType && inv.summary) {
    return [inv.summary, inv.description].filter(Boolean).join("\n\n").trim();
  }
  return inv.text.trim();
}

// ---------- task rendering ----------

const STATE: Record<string, string> = {
  searching: "TASK_STATE_WORKING",
  answered_docs: "TASK_STATE_COMPLETED",
  answered_reuse: "TASK_STATE_COMPLETED",
  asking: "TASK_STATE_COMPLETED",
  answered_person: "TASK_STATE_COMPLETED",
  unanswered: "TASK_STATE_COMPLETED",
  cancelled: "TASK_STATE_CANCELED",
  failed: "TASK_STATE_FAILED",
};

export async function renderTask(question: QuestionRow, siteUrl: string) {
  const taskId = question.task_id || question.id;
  const contextId = question.context_id || question.id;
  const artifacts: Array<{ artifactId: string; name: string; parts: Array<{ text: string }> }> = [];
  let message = question.progress ?? "";

  if (question.answer_id) {
    const a = await getAnswer(question.answer_id);
    if (a) {
      const sources = safeJson<Array<{ title?: string; url?: string; kind?: string }>>(a.sources) ?? [];
      const srcLines = sources.filter((s) => s.title).map((s) => (s.url ? `- [${s.title}](${s.url})` : `- ${s.title}`));
      const credit = a.answered_by_name ? `\n\n_Answered by ${a.answered_by_name}${a.page_url ? ` · [saved in Confluence](${a.page_url})` : ""}_` : "";
      message = `${question.progress ?? ""}\n\n> ${a.answer_text.replace(/\n/g, "\n> ")}${credit}${srcLines.length ? `\n\n**Sources**\n${srcLines.join("\n")}` : ""}`;
      artifacts.push({ artifactId: `answer-${a.id}`, name: "Answer", parts: [{ text: a.answer_text }] });
    }
  }
  if (question.status === "asking") {
    const asks = await asksOf(question.id);
    const current = asks.filter((x) => x.status === "pending").slice(-1)[0];
    if (current) artifacts.push({ artifactId: `routing-${question.id}`, name: "Why this person", parts: [{ text: routingMarkdown(current, question, siteUrl) }] });
  }
  return {
    id: taskId,
    contextId,
    status: {
      state: STATE[question.status] ?? "TASK_STATE_WORKING",
      message: { role: "ROLE_AGENT", parts: [{ text: message.trim() }], messageId: `${taskId}-v${num(question.version)}`, taskId, contextId },
      timestamp: new Date(num(question.updated_at)).toISOString(),
    },
    ...(artifacts.length ? { artifacts } : {}),
  };
}

function routingMarkdown(ask: AskRow, question: QuestionRow, siteUrl: string): string {
  const info = safeJson<{ reasons?: string[]; backups?: Array<{ name?: string; reasons?: string[] }> }>(ask.reasons) ?? {};
  const lines = [`**Asked ${ask.expert_name ?? "the most likely expert"}**${question.issue_key ? ` on [${question.issue_key}](${siteUrl}/browse/${question.issue_key})` : ""} because they:`];
  for (const r of info.reasons ?? []) lines.push(`- ${r}`);
  if (info.backups?.length) {
    lines.push("", "If they can't help, next in line:");
    for (const b of info.backups) lines.push(`- ${b.name ?? "a colleague"}: ${(b.reasons ?? []).slice(0, 1).join("")}`);
  }
  return lines.join("\n");
}

function safeJson<T>(s: string | null | undefined): T | undefined {
  if (!s) return undefined;
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
}
