import { Queue } from "@forge/events";

const pipelineQueue = new Queue({ key: "pipeline" });

/** Run the question pipeline in the background (up to 15 minutes per run). */
export async function enqueueRun(questionId: string, cloudId?: string, graphAs?: string): Promise<void> {
  await pipelineQueue.push({ body: { questionId, cloudId: cloudId ?? null, graphAs: graphAs ?? null } });
}

/** Handle a new Jira comment in the background. */
export async function enqueueComment(job: { issueKey: string; commentId: string; authorId?: string; authorType?: string; body: unknown }): Promise<void> {
  await pipelineQueue.push({ body: { kind: "comment", ...job } as Record<string, unknown> });
}
