import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonRpcErrorObject } from "../src/a2a.ts";
import { BridgeCallError, type BridgeReply } from "../src/bridge.ts";
import { pumpTaskStream } from "../src/stream.ts";
import { task } from "./helpers.ts";

type Step = BridgeReply | Error;

function harness(initial: BridgeReply, steps: Step[], options: { intervalMs?: number; budgetMs?: number } = {}) {
  let clock = 0;
  const emitted: Record<string, unknown>[] = [];
  const errors: JsonRpcErrorObject[] = [];
  const controller = new AbortController();
  const intervalMs = options.intervalMs ?? 1500;
  let lastReply = initial;
  const run = pumpTaskStream({
    initial,
    poll: async () => {
      const step = steps.shift();
      if (step === undefined) return lastReply; // nothing new: same version again
      if (step instanceof Error) throw step;
      lastReply = step;
      return step;
    },
    emit: (result) => emitted.push(result),
    emitError: (error) => errors.push(error),
    signal: controller.signal,
    intervalMs,
    deadline: options.budgetMs ?? 270_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { run, emitted, errors, controller };
}

const reply = (t: ReturnType<typeof task>, version?: number): BridgeReply => ({ task: t, version });

describe("pumpTaskStream", () => {
  it("emits the task first, then one statusUpdate per changed version, and stops on a terminal state", async () => {
    const working = reply(task("t1", "TASK_STATE_WORKING", "Reading the issue"), 1);
    const { run, emitted } = harness(working, [
      reply(task("t1", "TASK_STATE_WORKING", "Reading the issue"), 1),
      reply(task("t1", "TASK_STATE_WORKING", "Reading the issue"), 1),
      reply(task("t1", "TASK_STATE_WORKING", "Searching Confluence"), 2),
      reply(task("t1", "TASK_STATE_WORKING", "Searching Confluence"), 2),
      reply(task("t1", "TASK_STATE_COMPLETED", "Answered"), 3),
    ]);
    const result = await run;
    assert.equal(result.outcome, "final");
    assert.equal(result.polls, 5);
    assert.deepEqual(
      emitted.map((event) => Object.keys(event)[0]),
      ["task", "statusUpdate", "statusUpdate"],
    );
    const last = emitted[2] as { statusUpdate: { taskId: string; contextId: string; status: { state: string } } };
    assert.equal(last.statusUpdate.taskId, "t1");
    assert.equal(last.statusUpdate.contextId, "ctx-t1");
    assert.equal(last.statusUpdate.status.state, "TASK_STATE_COMPLETED");
  });

  it("does not repeat a status whose only change is the timestamp", async () => {
    const first = task("t2", "TASK_STATE_WORKING", "Working");
    const restamped = { ...first, status: { ...first.status, timestamp: "2030-01-01T00:00:00.000Z" } };
    const { run, emitted } = harness(reply(first, 1), [reply(restamped, 2), reply(task("t2", "TASK_STATE_FAILED", "Boom"), 3)]);
    await run;
    assert.deepEqual(
      emitted.map((event) => Object.keys(event)[0]),
      ["task", "statusUpdate"],
    );
  });

  it("emits artifactUpdate for new or changed artifacts before the status update", async () => {
    const artifactA = { artifactId: "answer", name: "Answer", parts: [{ text: "v1" }] };
    const artifactA2 = { ...artifactA, parts: [{ text: "v2" }] };
    const { run, emitted } = harness(reply(task("t3", "TASK_STATE_WORKING", "Drafting"), 1), [
      reply(task("t3", "TASK_STATE_WORKING", "Drafting", { artifacts: [artifactA] }), 2),
      reply(task("t3", "TASK_STATE_COMPLETED", "Done", { artifacts: [artifactA2] }), 3),
    ]);
    await run;
    assert.deepEqual(
      emitted.map((event) => Object.keys(event)[0]),
      ["task", "artifactUpdate", "artifactUpdate", "statusUpdate"],
    );
    const update = emitted[2] as { artifactUpdate: Record<string, unknown> };
    assert.deepEqual(update.artifactUpdate, {
      taskId: "t3",
      contextId: "ctx-t3",
      artifact: artifactA2,
      append: false,
      lastChunk: true,
    });
  });

  it("closes immediately when the first task is already terminal or waiting for input", async () => {
    for (const state of ["TASK_STATE_COMPLETED", "TASK_STATE_REJECTED", "TASK_STATE_INPUT_REQUIRED"]) {
      const { run, emitted } = harness(reply(task("t4", state, "x"), 1), []);
      const result = await run;
      assert.equal(result.outcome, "final");
      assert.equal(result.polls, 0);
      assert.equal(emitted.length, 1);
    }
  });

  it("keeps an AUTH_REQUIRED task open", async () => {
    const { run, emitted } = harness(reply(task("t5", "TASK_STATE_AUTH_REQUIRED", "Sign in"), 1), [
      reply(task("t5", "TASK_STATE_COMPLETED", "Done"), 2),
    ]);
    assert.equal((await run).outcome, "final");
    assert.equal(emitted.length, 2);
  });

  it("stops at the budget without a terminal state", async () => {
    const { run, emitted } = harness(reply(task("t6", "TASK_STATE_WORKING", "Working"), 1), [], {
      intervalMs: 1500,
      budgetMs: 10_000,
    });
    const result = await run;
    assert.equal(result.outcome, "deadline");
    assert.equal(result.polls, 6);
    assert.equal(emitted.length, 1);
  });

  it("closes quietly after three consecutive upstream failures, but tolerates a single one", async () => {
    const failure = () => new BridgeCallError(502, "HTTP_502");
    const recovered = harness(reply(task("t7", "TASK_STATE_WORKING", "Working"), 1), [
      failure(),
      reply(task("t7", "TASK_STATE_COMPLETED", "Done"), 2),
    ]);
    assert.equal((await recovered.run).outcome, "final");

    const broken = harness(reply(task("t8", "TASK_STATE_WORKING", "Working"), 1), [failure(), failure(), failure()]);
    const result = await broken.run;
    assert.equal(result.outcome, "upstream_error");
    assert.equal(broken.errors.length, 0);
  });

  it("emits a task-not-found error event when the task disappears", async () => {
    const { run, errors } = harness(reply(task("t9", "TASK_STATE_WORKING", "Working"), 1), [
      new BridgeCallError(404, "TASK_NOT_FOUND"),
    ]);
    assert.equal((await run).outcome, "task_not_found");
    assert.equal(errors[0]?.code, -32001);
  });

  it("falls back to a content fingerprint when the web trigger sends no version", async () => {
    const { run, emitted } = harness(reply(task("t10", "TASK_STATE_WORKING", "One")), [
      reply(task("t10", "TASK_STATE_WORKING", "One")),
      reply(task("t10", "TASK_STATE_COMPLETED", "Two")),
    ]);
    await run;
    assert.deepEqual(
      emitted.map((event) => Object.keys(event)[0]),
      ["task", "statusUpdate"],
    );
  });

  it("stops polling once the client disconnects", async () => {
    const h = harness(reply(task("t11", "TASK_STATE_WORKING", "Working"), 1), []);
    h.controller.abort();
    const result = await h.run;
    assert.equal(result.outcome, "client_closed");
  });
});
