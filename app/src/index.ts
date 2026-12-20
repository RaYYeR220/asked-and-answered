// Forge function handlers. Every surface (Jira remote agent, Rovo agent actions,
// Rovo MCP tools, issue panel, global page, triggers) calls the same pipeline.

import type { WebTriggerRequest, WebTriggerResponse } from "@forge/api";
import { kvs } from "@forge/kvs";
import { ensureBridgeConfig, parseInvocation, questionFrom, renderTask, verifySignature, BRIDGE_KEY, type A2AMessage } from "./lib/a2a";
import * as A from "./lib/atlassian";
import { ensureSchema, run } from "./lib/db";
import { enqueueRun } from "./lib/queue";
import { cloudIdOf, type FnContext } from "./lib/context";
import { type Channel, createQuestion, getQuestion, getQuestionByTask, housekeeping, onComment, runQuestion } from "./lib/pipeline";

export { resolverHandler } from "./resolvers";
export { findAnswer, whoKnows, askExpert, questionStatus, myPendingAsks, answerQuestion } from "./actions";


// ------------------------------------------------------------------ async pipeline

export async function pipelineConsumer(event: { body: { questionId: string; cloudId?: string | null; graphAs?: string | null } }, ctx?: FnContext): Promise<void> {
  const { questionId, cloudId, graphAs } = event.body;
  await runQuestion(questionId, { cloudId: cloudId ?? cloudIdOf(ctx), graphAs: graphAs ?? undefined });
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
  if (!config?.secret || !verifySignature(config.secret, header(req, "x-aa-signature"), req.body ?? "")) {
    return reply(401, { error: { code: "UNAUTHORIZED", message: "bad signature" } });
  }
  let input: { op?: string; cloudId?: string; message?: A2AMessage; taskId?: string };
  try {
    input = JSON.parse(req.body || "{}");
  } catch {
    return reply(400, { error: { code: "BAD_REQUEST", message: "invalid JSON" } });
  }
  const siteUrl = await A.getSiteUrl().catch(() => "");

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
      contextId: input.message.contextId ?? crypto.randomUUID(),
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
  await onComment({ issueKey, commentId: c.id, authorId: c.author?.accountId, authorType: c.author?.accountType, body: c.body });
}

export async function onLifecycle(): Promise<void> {
  await ensureSchema();
  await ensureBridgeConfig();
}

export async function hourly(): Promise<void> {
  await ensureBridgeConfig().catch(() => undefined);
  await housekeeping();
}
