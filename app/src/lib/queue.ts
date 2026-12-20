import { Queue } from "@forge/events";

const pipelineQueue = new Queue({ key: "pipeline" });

/** Run the question pipeline in the background (up to 15 minutes per run). */
export async function enqueueRun(questionId: string, cloudId?: string, graphAs?: string): Promise<void> {
  await pipelineQueue.push({ body: { questionId, cloudId: cloudId ?? null, graphAs: graphAs ?? null } });
}
