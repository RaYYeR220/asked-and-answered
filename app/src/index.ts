// Forge function handlers. Every surface (Jira remote agent, Rovo agent actions,
// Rovo MCP tools, issue panel, global page, triggers) calls the same pipeline.

import type { WebTriggerRequest, WebTriggerResponse } from "@forge/api";
import { kvs } from "@forge/kvs";
import { ensureBridgeConfig, parseInvocation, questionFrom, renderTask, verifySignature, BRIDGE_KEY, type A2AMessage } from "./lib/a2a";
import * as A from "./lib/atlassian";
import { ensureSchema, run } from "./lib/db";
import { enqueueComment, enqueueRun } from "./lib/queue";
import { cloudIdOf, type FnContext } from "./lib/context";
import { type Channel, createQuestion, getQuestion, getQuestionByTask, housekeeping, onComment, runQuestion } from "./lib/pipeline";

export { resolverHandler } from "./resolvers";
export { findAnswer, whoKnows, askExpert, questionStatus, myPendingAsks, answerQuestion } from "./actions";


// ------------------------------------------------------------------ async pipeline

type Job =
  | { kind?: "run"; questionId: string; cloudId?: string | null; graphAs?: string | null }
  | { kind: "comment"; issueKey: string; commentId: string; authorId?: string; authorType?: string; body: unknown };

export async function pipelineConsumer(event: { body: Job }, ctx?: FnContext): Promise<void> {
  const job = event.body;
  console.log(JSON.stringify({ event: "job", kind: job.kind ?? "run", id: "questionId" in job ? job.questionId : job.issueKey }));
  if (job.kind === "comment") {
    await onComment({ issueKey: job.issueKey, commentId: job.commentId, authorId: job.authorId, authorType: job.authorType, body: job.body });
    return;
  }
  await runQuestion(job.questionId, { cloudId: job.cloudId ?? cloudIdOf(ctx), graphAs: job.graphAs ?? undefined });
}

// ------------------------------------------------------------------ A2A bridge web trigger

const reply = (statusCode: number, body: unknown): WebTriggerResponse => ({
  statusCode,
  headers: { "Content-Type": ["application/json"] },
  body: JSON.stringify(body),
});

const header = (req: WebTriggerRequest, name: string): string | undefined => {
  const key = Object.keys(req.headers ?? {}).find((k) => k.toLowerCase() === name);
  return key ? req.headers[key]?.[0] : undefined;
};

export async function a2aBridge(req: WebTriggerRequest, ctx?: FnContext): Promise<WebTriggerResponse> {
  const config = await kvs.get<{ url: string; secret: string }>(BRIDGE_KEY);
  const signature = header(req, "x-aa-signature");
  // DEV_HARNESS_SECRET is set only in the development environment, for driving the bridge from a test script.
  const harness = process.env.DEV_HARNESS_SECRET;
  const signedByRelay = Boolean(config?.secret && verifySignature(config.secret, signature, req.body ?? ""));
  const signedByHarness = Boolean(harness && harness.length >= 32 && verifySignature(harness, signature, req.body ?? ""));
  if (!signedByRelay && !signedByHarness) {
    return reply(401, { error: { code: "UNAUTHORIZED", message: "bad signature" } });
  }
  let input: { op?: string; cloudId?: string; message?: A2AMessage; taskId?: string };
  try {
    input = JSON.parse(req.body || "{}");
  } catch {
    return reply(400, { error: { code: "BAD_REQUEST", message: "invalid JSON" } });
  }
  const siteUrl = await A.getSiteUrl().catch(() => "");
  console.log(JSON.stringify({ event: "a2a_bridge", op: input.op ?? null, hasMessage: Boolean(input.message), taskId: input.taskId ?? null }));

  if (input.op === "send" && input.message) {
    const inv = parseInvocation(input.message);
    const text = questionFrom(inv);
    if (!inv.userAccountId || !text) return reply(400, { error: { code: "BAD_REQUEST", message: "no question or user" } });
    const channel: Channel =
      inv.invocationType === "ISSUE_COMMENT_MENTION"
        ? "mention"
        : inv.invocationType === "ISSUE_ASSIGNMENT"
          ? "assignment"
          : inv.invocationType === "ISSUE_WORKFLOW_ASSIGNMENT"
            ? "workflow"
            : inv.invocationType === "AUTOMATION"
              ? "automation"
              : inv.invocationType
                ? "panel"
                : "chat";
    const taskId = crypto.randomUUID();
    const question = await createQuestion({
      text,
      asker: inv.userAccountId,
      channel,
      issueKey: inv.issueKey,
      taskId,
      contextId: input.message.contextId || crypto.randomUUID(),
      cloudId: input.cloudId ?? cloudIdOf(ctx),
    });
    await enqueueRun(question.id, input.cloudId ?? cloudIdOf(ctx), inv.userAccountId);
    return reply(200, { task: await renderTask(question, siteUrl), version: question.version });
  }

  if ((input.op === "get" || input.op === "cancel") && input.taskId) {
    let question = await getQuestionByTask(input.taskId);
    if (!question) return reply(404, { error: { code: "TASK_NOT_FOUND", message: "unknown task" } });
    if (input.op === "cancel" && question.status !== "searching") {
      return reply(409, { error: { code: "TASK_NOT_CANCELABLE", message: "task already finished" } });
    }
    if (input.op === "cancel") {
      await run("UPDATE questions SET status = 'cancelled', progress = 'Cancelled.', version = version + 1, updated_at = ? WHERE id = ?", Date.now(), question.id);
      question = (await getQuestion(question.id))!;
    }
    return reply(200, { task: await renderTask(question, siteUrl), version: question.version });
  }
  return reply(400, { error: { code: "BAD_REQUEST", message: "unknown op" } });
}

// ------------------------------------------------------------------ product triggers

interface CommentEvent {
  issue?: { id?: string; key?: string };
  comment?: { id?: string; author?: { accountId?: string; accountType?: string }; body?: unknown };
  atlassianId?: string;
}

export async function onIssueCommented(event: CommentEvent): Promise<void> {
  const issueKey = event.issue?.key;
  const c = event.comment;
  if (!issueKey || !c?.id) return;
  if (!c.author?.accountId || c.author.accountType === "app") return;
  // Capturing an answer writes a Confluence page and may call the model: do it in the queue (300 s budget).
  await enqueueComment({ issueKey, commentId: c.id, authorId: c.author.accountId, authorType: c.author.accountType, body: c.body });
}

export async function onLifecycle(): Promise<void> {
  await ensureSchema();
  await ensureBridgeConfig();
}

export async function hourly(): Promise<void> {
  await ensureBridgeConfig().catch(() => undefined);
  await housekeeping();
}
