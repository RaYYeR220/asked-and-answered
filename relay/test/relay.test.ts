import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBridgeConfigStore } from "../src/bridge-config.ts";
import type { RelayConfig } from "../src/config.ts";
import { createFitVerifier } from "../src/fit.ts";
import { createRelayHandler } from "../src/relay.ts";
import { verifySignature } from "../src/sign.ts";
import { abortableSleep } from "../src/stream.ts";
import {
  APP_ID,
  CLOUD_ID,
  json,
  listen,
  makeFit,
  makeKeys,
  OTHER_APP_ID,
  parseSse,
  readRaw,
  type TestKeys,
  type TestServer,
  task,
} from "./helpers.ts";

const SYSTEM_TOKEN = "sys-token-do-not-log-7f3a";
const SECRET_A = "a".repeat(64);
const SECRET_B = "b".repeat(64);
const USER_TEXT = "How do we rotate the staging database credentials?";

type Json = Record<string, any>;

interface BridgeCall {
  body: Json;
  signature: string | undefined;
}

// Fake Forge storage API: POST /forge/storage/kvs/v1/get
const storage = {
  value: null as Json | null,
  calls: [] as { authorization: string | undefined; body: Json }[],
};

// Fake Forge web trigger.
const bridge = {
  secret: SECRET_A,
  calls: [] as BridgeCall[],
  respond: (_body: Json): { status: number; body: unknown } => ({ status: 500, body: {} }),
};

const userMessage = (contextId?: string) => ({
  role: "ROLE_USER",
  parts: [
    { text: USER_TEXT },
    { data: { userAccountId: "22222", agentAccountId: "11111", invocationType: "ISSUE_ASSIGNMENT", issue: { id: "21930", fields: { key: "AA-1" } } } },
  ],
  messageId: "a198b5e2-342b-4159-b9e0-c063ba627a4c",
  ...(contextId ? { contextId } : {}),
});

describe("relay", () => {
  let keys: TestKeys;
  let platform: TestServer;
  let webTrigger: TestServer;
  let relay: TestServer;
  let logs: string[];

  const startRelay = async (overrides: Partial<RelayConfig> = {}) => {
    const config: RelayConfig = {
      appIds: [APP_ID, OTHER_APP_ID],
      jwksUrl: "https://unused.invalid/jwks.json",
      defaultStorageApiBaseUrl: "https://api.atlassian.com/forge/storage",
      bridgeConfigKey: "a2a-bridge",
      allowedBridgeHostSuffixes: ["127.0.0.1"],
      pollIntervalMs: 20,
      streamBudgetMs: 3000,
      forwardTimeoutMs: 2000,
      storageTimeoutMs: 2000,
      bridgeConfigCacheTtlMs: 60_000,
      maxBodyBytes: 64 * 1024,
      fitMaxAgeSeconds: 25,
      fitClockToleranceSeconds: 5,
      allowInsecureUrls: true,
      ...overrides,
    };
    const boundFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
    logs = [];
    relay = await listen(
      createRelayHandler({
        config,
        verifyFit: createFitVerifier({
          appIds: config.appIds,
          jwks: keys.jwks,
          defaultStorageApiBaseUrl: config.defaultStorageApiBaseUrl,
          allowInsecureUrls: true,
        }),
        bridgeConfig: createBridgeConfigStore({
          fetch: boundFetch,
          key: config.bridgeConfigKey,
          ttlMs: config.bridgeConfigCacheTtlMs,
          timeoutMs: config.storageTimeoutMs,
          now: Date.now,
          allowInsecureUrls: true,
          allowedHostSuffixes: config.allowedBridgeHostSuffixes,
        }),
        fetch: boundFetch,
        log: (level, event, fields) => logs.push(JSON.stringify({ level, event, ...fields })),
        now: Date.now,
        sleep: abortableSleep,
      }),
    );
  };

  const fit = (options: Parameters<typeof makeFit>[1] = {}) =>
    makeFit(keys, { storageApiBaseUrl: `${platform.url}/forge/storage`, ...options });

  const post = async (
    body: unknown,
    options: { token?: string | null; system?: string | null; path?: string; signal?: AbortSignal } = {},
  ) => {
    const token = options.token === undefined ? await fit() : options.token;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (options.system !== null) headers["x-forge-oauth-system"] = options.system ?? SYSTEM_TOKEN;
    return fetch(`${relay.url}${options.path ?? "/a2a/json-rpc"}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  };

  const rpc = async (method: string, params: unknown, id: string | number = "req-1") => {
    const response = await post({ jsonrpc: "2.0", id, method, params });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    return (await response.json()) as Json;
  };

  before(async () => {
    keys = await makeKeys();
    platform = await listen(async (req, res) => {
      const raw = await readRaw(req);
      if (req.method !== "POST" || req.url !== "/forge/storage/kvs/v1/get") return json(res, 404, {});
      const body = JSON.parse(raw) as Json;
      storage.calls.push({ authorization: req.headers.authorization, body });
      if (req.headers.authorization !== `Bearer ${SYSTEM_TOKEN}`) return json(res, 401, { code: "UNAUTHORIZED" });
      if (body.key !== "a2a-bridge" || storage.value === null) return json(res, 404, { code: "NOT_FOUND", message: "missing" });
      return json(res, 200, { key: body.key, value: storage.value, createdAt: 1, updatedAt: 2 });
    });
    webTrigger = await listen(async (req, res) => {
      const raw = await readRaw(req);
      const signature = req.headers["x-aa-signature"] as string | undefined;
      const body = JSON.parse(raw) as Json;
      bridge.calls.push({ body, signature });
      if (!verifySignature(bridge.secret, raw, signature).ok) {
        return json(res, 401, { error: { code: "BAD_SIGNATURE", message: "bad signature" } });
      }
      const reply = bridge.respond(body);
      json(res, reply.status, reply.body);
    });
  });

  after(async () => {
    await platform.close();
    await webTrigger.close();
  });

  beforeEach(async () => {
    storage.value = { url: `${webTrigger.url}/x1/hook`, secret: SECRET_A };
    storage.calls = [];
    bridge.secret = SECRET_A;
    bridge.calls = [];
    bridge.respond = (body) => {
      if (body.op === "send") return { status: 200, body: { task: task("t-1", "TASK_STATE_WORKING", "On it"), version: 1 } };
      if (body.taskId !== "t-1") return { status: 404, body: { error: { code: "TASK_NOT_FOUND", message: "no such task" } } };
      if (body.op === "cancel") return { status: 200, body: { task: task("t-1", "TASK_STATE_CANCELED", "Canceled"), version: 2 } };
      return { status: 200, body: { task: task("t-1", "TASK_STATE_WORKING", "On it"), version: 1 } };
    };
    await startRelay();
  });

  afterEach(async () => {
    await relay.close();
    const joined = logs.join("\n");
    assert.ok(!joined.includes(SYSTEM_TOKEN), "logs must not contain the system token");
    assert.ok(!joined.includes(SECRET_A) && !joined.includes(SECRET_B), "logs must not contain the bridge secret");
    assert.ok(!joined.includes(USER_TEXT), "logs must not contain message text");
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(joined), "logs must not contain a JWT");
  });

  describe("HTTP surface", () => {
    it("answers GET /healthz without auth and 404/405 elsewhere", async () => {
      const health = await fetch(`${relay.url}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok" });
      assert.equal((await fetch(`${relay.url}/nope`)).status, 404);
      assert.equal((await fetch(`${relay.url}/a2a/json-rpc`, { method: "PUT" })).status, 405);
    });

    it("rejects missing, foreign and stale tokens with 401 before touching storage", async () => {
      const body = { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "t-1" } };
      assert.equal((await post(body, { token: null })).status, 401);
      const stranger = await fit({ appId: "ari:cloud:ecosystem::app/11111111-2222-4333-8444-555555555555" });
      assert.equal((await post(body, { token: stranger })).status, 401);
      const stale = await fit({ iat: Math.floor(Date.now() / 1000) - 600 });
      const response = await post(body, { token: stale });
      assert.equal(response.status, 401);
      assert.match(response.headers.get("www-authenticate") ?? "", /invalid_token/);
      assert.equal(storage.calls.length, 0);
      assert.equal(bridge.calls.length, 0);
    });

    it("routes POST on /a2a/json-rpc, /a2a and /", async () => {
      for (const path of ["/a2a/json-rpc", "/a2a", "/"]) {
        const response = await post({ jsonrpc: "2.0", id: path, method: "GetTask", params: { id: "t-1" } }, { path });
        const body = (await response.json()) as Json;
        assert.equal(body.id, path);
        assert.equal(body.result.id, "t-1");
      }
    });
  });

  describe("JSON-RPC envelope", () => {
    it("returns -32601 for unknown methods and passes the id through", async () => {
      const body = await rpc("ListTasks", {}, 42);
      assert.deepEqual(body, { jsonrpc: "2.0", id: 42, error: { code: -32601, message: "Method not found" } });
      assert.equal(bridge.calls.length, 0);
    });

    it("returns -32700 for unparseable bodies, -32600 for bad envelopes and batches, -32602 for bad params", async () => {
      const parse = await post("{not json");
      assert.equal(parse.status, 400);
      assert.equal(((await parse.json()) as Json).error.code, -32700);

      const batch = await post([{ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "t-1" } }]);
      assert.equal(((await batch.json()) as Json).error.code, -32600);

      const version = await post({ jsonrpc: "1.0", id: 1, method: "GetTask", params: { id: "t-1" } });
      assert.equal(((await version.json()) as Json).error.code, -32600);

      assert.equal((await rpc("GetTask", {})).error.code, -32602);
      assert.equal((await rpc("SendMessage", { message: { role: "ROLE_USER" } })).error.code, -32602);
      assert.equal((await rpc("GetTask", ["t-1"])).error.code, -32602);
    });
  });

  describe("SendMessage / GetTask / CancelTask", () => {
    it("forwards SendMessage as a signed op=send and returns { task }", async () => {
      const message = userMessage();
      const body = await rpc("SendMessage", { message }, "03fbd406");
      assert.equal(body.id, "03fbd406");
      assert.equal(body.result.task.id, "t-1");
      assert.equal(body.result.task.status.state, "TASK_STATE_WORKING");
      assert.equal(bridge.calls.length, 1);
      assert.deepEqual(bridge.calls[0]?.body, { op: "send", cloudId: CLOUD_ID, message });
      assert.match(bridge.calls[0]?.signature ?? "", /^t=\d+,v1=[0-9a-f]{64}$/);
      assert.equal(storage.calls[0]?.authorization, `Bearer ${SYSTEM_TOKEN}`);
      assert.deepEqual(storage.calls[0]?.body, { key: "a2a-bridge" });
    });

    it("returns GetTask and CancelTask results as a bare Task", async () => {
      const got = await rpc("GetTask", { id: "t-1", historyLength: 0 });
      assert.equal(got.result.id, "t-1");
      assert.equal(got.result.task, undefined);
      assert.deepEqual(bridge.calls.at(-1)?.body, { op: "get", cloudId: CLOUD_ID, taskId: "t-1" });

      const canceled = await rpc("CancelTask", { id: "t-1" });
      assert.equal(canceled.result.status.state, "TASK_STATE_CANCELED");
      assert.deepEqual(bridge.calls.at(-1)?.body, { op: "cancel", cloudId: CLOUD_ID, taskId: "t-1" });
    });

    it("maps TASK_NOT_FOUND to -32001 with A2A ErrorInfo details", async () => {
      const body = await rpc("GetTask", { id: "missing" });
      assert.deepEqual(body.error, {
        code: -32001,
        message: "Task not found",
        data: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "TASK_NOT_FOUND",
            domain: "a2a-protocol.org",
            metadata: { taskId: "missing" },
          },
        ],
      });
    });

    it("maps TASK_NOT_CANCELABLE to -32002 and other upstream failures to -32603", async () => {
      bridge.respond = (b) =>
        b.op === "cancel"
          ? { status: 409, body: { error: { code: "TASK_NOT_CANCELABLE", message: "done already" } } }
          : { status: 500, body: { error: { code: "BOOM", message: "internal detail" } } };
      const cancel = await rpc("CancelTask", { id: "t-1" });
      assert.equal(cancel.error.code, -32002);
      assert.equal(cancel.error.data[0].reason, "TASK_NOT_CANCELABLE");
      const get = await rpc("GetTask", { id: "t-1" });
      assert.equal(get.error.code, -32603);
      assert.ok(!JSON.stringify(get).includes("internal detail"));
    });

    it("rejects a malformed task from the web trigger with -32006", async () => {
      bridge.respond = () => ({ status: 200, body: { task: { id: "t-1", status: { state: "TASK_STATE_WORKING" } }, version: 1 } });
      assert.equal((await rpc("GetTask", { id: "t-1" })).error.code, -32006);
    });
  });

  describe("bridge config", () => {
    it("reads KVS once per installation within the cache window", async () => {
      await rpc("GetTask", { id: "t-1" });
      await rpc("GetTask", { id: "t-1" });
      assert.equal(storage.calls.length, 1);
      const otherInstallation = await fit({ installationId: "ari:cloud:ecosystem::installation/other" });
      await post({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "t-1" } }, { token: otherInstallation });
      assert.equal(storage.calls.length, 2);
    });

    it("re-reads KVS once when a cached secret is rejected (rotation)", async () => {
      await rpc("GetTask", { id: "t-1" });
      bridge.secret = SECRET_B;
      storage.value = { url: `${webTrigger.url}/x1/hook`, secret: SECRET_B };
      const body = await rpc("GetTask", { id: "t-1" });
      assert.equal(body.result.id, "t-1");
      assert.equal(storage.calls.length, 2);
    });

    it("answers SendMessage with a setup notice Message when the app has not written its config", async () => {
      storage.value = null;
      const body = await rpc("SendMessage", { message: userMessage("ctx-existing") });
      assert.equal(body.result.task, undefined);
      assert.equal(body.result.message.role, "ROLE_AGENT");
      assert.equal(body.result.message.contextId, "ctx-existing");
      assert.match(body.result.message.parts[0].text, /setup/);
      assert.equal((await rpc("GetTask", { id: "t-1" })).error.code, -32603);
      assert.equal(bridge.calls.length, 0);

      const streamed = await post({ jsonrpc: "2.0", id: "s", method: "SendStreamingMessage", params: { message: userMessage() } });
      assert.equal(streamed.headers.get("content-type"), "text/event-stream");
      const events = parseSse(await streamed.text());
      assert.equal(events.length, 1);
      const notice = (events[0]?.data as Json).result.message;
      assert.equal(notice.role, "ROLE_AGENT");
      assert.equal(typeof notice.contextId, "string");
    });

    it("fails closed without the x-forge-oauth-system header", async () => {
      const response = await post({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "t-1" } }, { system: null });
      assert.equal(((await response.json()) as Json).error.code, -32603);
      assert.equal(storage.calls.length, 0);
    });

    it("refuses a web trigger URL outside the allowed hosts", async () => {
      storage.value = { url: "https://example.com/x1/hook", secret: SECRET_A };
      assert.equal((await rpc("GetTask", { id: "t-1" })).error.code, -32603);
      assert.equal(bridge.calls.length, 0);
    });
  });

  describe("SendStreamingMessage (SSE)", () => {
    const script = (replies: { state: string; text: string; version: number; artifacts?: Json[] }[]) => {
      const queue = [...replies];
      let last = queue[0];
      bridge.respond = (body) => {
        if (body.op === "send") {
          const first = replies[0]!;
          return { status: 200, body: { task: task("t-1", first.state, first.text), version: first.version } };
        }
        last = queue.shift() ?? last;
        const extra = last?.artifacts ? { artifacts: last.artifacts } : {};
        return { status: 200, body: { task: task("t-1", last!.state, last!.text, extra), version: last!.version } };
      };
    };

    const stream = async (method: string, params: unknown, id: string | number = "s-1") => {
      const response = await post({ jsonrpc: "2.0", id, method, params });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      return parseSse(await response.text());
    };

    it("emits the Task, then status updates only when version changes, and closes on a terminal state", async () => {
      const answer = { artifactId: "answer", name: "Answer", parts: [{ text: "Use the vault rotate job." }] };
      script([
        { state: "TASK_STATE_WORKING", text: "Reading AA-1", version: 1 },
        { state: "TASK_STATE_WORKING", text: "Reading AA-1", version: 1 },
        { state: "TASK_STATE_WORKING", text: "Searching Confluence", version: 2 },
        { state: "TASK_STATE_WORKING", text: "Searching Confluence", version: 2 },
        { state: "TASK_STATE_WORKING", text: "Searching Confluence", version: 3, artifacts: [answer] },
        { state: "TASK_STATE_COMPLETED", text: "Answered", version: 4, artifacts: [answer] },
      ]);
      const events = await stream("SendStreamingMessage", { message: userMessage() });
      assert.ok(events.every((event) => event.event === "message"));
      const results = events.map((event) => (event.data as Json).result as Json);
      assert.deepEqual(
        results.map((result) => Object.keys(result)[0]),
        ["task", "statusUpdate", "artifactUpdate", "statusUpdate"],
      );
      assert.ok(events.every((event) => (event.data as Json).id === "s-1" && (event.data as Json).jsonrpc === "2.0"));
      assert.equal(results[0]?.task.id, "t-1");
      assert.equal(results[1]?.statusUpdate.status.message.parts[0].text, "Searching Confluence");
      assert.deepEqual(results[2]?.artifactUpdate.artifact, answer);
      assert.equal(results[3]?.statusUpdate.status.state, "TASK_STATE_COMPLETED");
      // The scripted get queue replays every entry, including the one send returned.
      assert.equal(bridge.calls.filter((call) => call.body.op === "get").length, 6);
    });

    it("sends a single Task event when the first reply is already terminal", async () => {
      script([{ state: "TASK_STATE_COMPLETED", text: "Answered right away", version: 1 }]);
      const events = await stream("SendStreamingMessage", { message: userMessage() });
      assert.equal(events.length, 1);
      assert.equal(bridge.calls.filter((call) => call.body.op === "get").length, 0);
    });

    it("closes at the stream budget when the task stays active", async () => {
      await relay.close();
      await startRelay({ streamBudgetMs: 300 });
      script([{ state: "TASK_STATE_WORKING", text: "Thinking", version: 1 }]);
      const started = Date.now();
      const events = await stream("SendStreamingMessage", { message: userMessage() });
      assert.ok(Date.now() - started < 1500);
      assert.equal(events.length, 1);
      assert.ok(logs.some((line) => line.includes('"outcome":"deadline"')));
    });

    it("answers with a plain JSON-RPC error when the initial send fails", async () => {
      bridge.respond = () => ({ status: 503, body: { error: { code: "UNAVAILABLE", message: "down" } } });
      const response = await post({ jsonrpc: "2.0", id: 9, method: "SendStreamingMessage", params: { message: userMessage() } });
      assert.match(response.headers.get("content-type") ?? "", /application\/json/);
      assert.equal(((await response.json()) as Json).error.code, -32603);
    });

    it("stops polling when Jira disconnects", async () => {
      script([{ state: "TASK_STATE_WORKING", text: "Thinking", version: 1 }]);
      const controller = new AbortController();
      const response = await post(
        { jsonrpc: "2.0", id: 1, method: "SendStreamingMessage", params: { message: userMessage() } },
        { signal: controller.signal },
      );
      const reader = response.body!.getReader();
      await reader.read();
      await delay(100);
      controller.abort();
      await delay(100);
      const pollsAtClose = bridge.calls.length;
      await delay(250);
      assert.equal(bridge.calls.length, pollsAtClose);
    });
  });

  describe("SubscribeToTask", () => {
    it("streams from the current task state", async () => {
      let polls = 0;
      bridge.respond = () => {
        polls += 1;
        return polls < 3
          ? { status: 200, body: { task: task("t-1", "TASK_STATE_WORKING", "Still going"), version: 5 } }
          : { status: 200, body: { task: task("t-1", "TASK_STATE_COMPLETED", "Done"), version: 6 } };
      };
      const response = await post({ jsonrpc: "2.0", id: "sub", method: "SubscribeToTask", params: { id: "t-1" } });
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      const results = parseSse(await response.text()).map((event) => (event.data as Json).result as Json);
      assert.deepEqual(
        results.map((result) => Object.keys(result)[0]),
        ["task", "statusUpdate"],
      );
    });

    it("returns -32004 for a terminal task and -32001 for an unknown one", async () => {
      bridge.respond = (b) =>
        b.taskId === "t-1"
          ? { status: 200, body: { task: task("t-1", "TASK_STATE_COMPLETED", "Done"), version: 2 } }
          : { status: 404, body: { error: { code: "TASK_NOT_FOUND", message: "nope" } } };
      const terminal = await rpc("SubscribeToTask", { id: "t-1" });
      assert.equal(terminal.error.code, -32004);
      assert.equal(terminal.error.data[0].reason, "UNSUPPORTED_OPERATION");
      assert.equal((await rpc("SubscribeToTask", { id: "t-x" })).error.code, -32001);
    });
  });
});
