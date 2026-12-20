// Turns a polled task (op=get) into an A2A 1.0 event stream:
//   { task }                 first, exactly once
//   { artifactUpdate }       for each artifact that is new or changed since the last event
//   { statusUpdate }         when the status (state or message) changed
// Nothing is emitted while `version` stays the same. The stream ends on a terminal or
// INPUT_REQUIRED state, when the budget runs out, or when the client disconnects.

import { type A2ATask, type JsonRpcErrorObject, endsStream, taskNotFound } from "./a2a.ts";
import { BridgeCallError, type BridgeReply } from "./bridge.ts";

export type StreamOutcome = "final" | "deadline" | "client_closed" | "upstream_error" | "task_not_found";

export interface PumpOptions {
  initial: BridgeReply;
  poll: (signal: AbortSignal) => Promise<BridgeReply>;
  emit: (result: Record<string, unknown>) => void;
  emitError: (error: JsonRpcErrorObject) => void;
  signal: AbortSignal;
  intervalMs: number;
  /** Epoch ms after which no new poll starts. */
  deadline: number;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  maxConsecutiveFailures?: number;
}

export interface PumpResult {
  outcome: StreamOutcome;
  events: number;
  polls: number;
  lastState: string;
}

/** Sleeps for `ms`, resolving early (never rejecting) if `signal` aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

// Status identity ignores the timestamp, so a re-stamped but otherwise identical
// status does not show up in Jira twice.
const statusKey = (task: A2ATask): string => {
  const { timestamp: _timestamp, ...rest } = task.status;
  return JSON.stringify(rest);
};

const versionKey = (reply: BridgeReply): string =>
  reply.version === undefined
    ? `fingerprint:${JSON.stringify([reply.task.status, reply.task.artifacts ?? []])}`
    : `version:${String(reply.version)}`;

export async function pumpTaskStream(options: PumpOptions): Promise<PumpResult> {
  const maxFailures = options.maxConsecutiveFailures ?? 3;
  let events = 0;
  let polls = 0;
  const emit = (result: Record<string, unknown>) => {
    events += 1;
    options.emit(result);
  };

  let task = options.initial.task;
  let version = versionKey(options.initial);
  let status = statusKey(task);
  const artifacts = new Map<string, string>();
  for (const artifact of task.artifacts ?? []) artifacts.set(artifact.artifactId, JSON.stringify(artifact));

  emit({ task });
  const result = (outcome: StreamOutcome): PumpResult => ({ outcome, events, polls, lastState: task.status.state });
  if (endsStream(task.status.state)) return result("final");

  let failures = 0;
  for (;;) {
    if (options.signal.aborted) return result("client_closed");
    if (options.now() + options.intervalMs >= options.deadline) return result("deadline");
    await options.sleep(options.intervalMs, options.signal);
    if (options.signal.aborted) return result("client_closed");

    let reply: BridgeReply;
    try {
      polls += 1;
      reply = await options.poll(options.signal);
    } catch (error) {
      if (options.signal.aborted) return result("client_closed");
      if (error instanceof BridgeCallError && (error.code === "TASK_NOT_FOUND" || error.status === 404)) {
        options.emitError(taskNotFound(task.id).toJson());
        return result("task_not_found");
      }
      failures += 1;
      // Close quietly: Jira falls back to GetTask, which reports the real state.
      if (failures >= maxFailures) return result("upstream_error");
      continue;
    }
    failures = 0;
    if (options.signal.aborted) return result("client_closed");

    const nextVersion = versionKey(reply);
    if (nextVersion === version) continue;
    version = nextVersion;
    task = reply.task;

    for (const artifact of task.artifacts ?? []) {
      const serialized = JSON.stringify(artifact);
      if (artifacts.get(artifact.artifactId) === serialized) continue;
      artifacts.set(artifact.artifactId, serialized);
      emit({
        artifactUpdate: {
          taskId: task.id,
          contextId: task.contextId,
          artifact,
          append: false,
          lastChunk: true,
        },
      });
    }

    const nextStatus = statusKey(task);
    if (nextStatus !== status) {
      status = nextStatus;
      emit({ statusUpdate: { taskId: task.id, contextId: task.contextId, status: task.status } });
    }

    if (endsStream(task.status.state)) return result("final");
  }
}
