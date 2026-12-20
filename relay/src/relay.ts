// HTTP entry point: Jira's A2A JSON-RPC in, signed web trigger calls out.
// The relay keeps no task state; every answer comes from the Forge app.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type A2ATask,
  ErrorCode,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcResponse,
  RpcError,
  isRecord,
  isTerminalState,
  rpcError,
  rpcResult,
  sseErrorEvent,
  sseEvent,
  taskNotCancelable,
  taskNotFound,
  unsupportedOperation,
} from "./a2a.ts";
import { BridgeCallError, type BridgeReply, type BridgeRequest, callBridge } from "./bridge.ts";
import { BridgeConfigError, type BridgeConfigStore, createBridgeConfigStore } from "./bridge-config.ts";
import { ConfigError, type RelayConfig, loadConfig } from "./config.ts";
import { AuthError, type FitVerifier, type Invocation, createFitVerifier } from "./fit.ts";
import { type LogFields, type Logger, consoleLogger } from "./log.ts";
import { abortableSleep, pumpTaskStream } from "./stream.ts";

export interface RelayDeps {
  config: RelayConfig;
  verifyFit: FitVerifier;
  bridgeConfig: BridgeConfigStore;
  fetch: typeof fetch;
  log: Logger;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export type RelayHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const SETUP_TEXT =
  "Asked & Answered is still finishing setup on this site. Try again in a minute. " +
  "If this keeps happening, ask a Jira admin to upgrade or reinstall the app.";
const UNAVAILABLE_TEXT = "The agent is temporarily unavailable. Try again shortly.";

class PayloadTooLargeError extends Error {}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const declared = Number(header(req, "content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new PayloadTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size <= limit) chunks.push(buffer);
  }
  if (size > limit) throw new PayloadTooLargeError();
  if (size === 0) {
    // Some hosts hand over a pre-read body instead of the stream.
    try {
      const preRead: unknown = (req as IncomingMessage & { body?: unknown }).body;
      if (typeof preRead === "string") return preRead;
      if (Buffer.isBuffer(preRead)) return preRead.toString("utf8");
      if (preRead !== undefined && preRead !== null) return JSON.stringify(preRead);
    } catch {
      return "";
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

const isValidId = (value: unknown): value is JsonRpcId =>
  value === null || typeof value === "string" || (typeof value === "number" && Number.isInteger(value));

/** Maps any failure on the way to the web trigger onto an A2A JSON-RPC error. */
function toRpcError(error: unknown, taskId: string | undefined): RpcError {
  if (error instanceof RpcError) return error;
  if (error instanceof BridgeConfigError) {
    return new RpcError(
      ErrorCode.INTERNAL_ERROR,
      error.kind === "not_configured" ? SETUP_TEXT : UNAVAILABLE_TEXT,
    );
  }
  if (error instanceof BridgeCallError) {
    switch (error.code) {
      case "TASK_NOT_FOUND":
        return taskNotFound(taskId);
      case "TASK_NOT_CANCELABLE":
        return taskNotCancelable(taskId);
      case "UNSUPPORTED_OPERATION":
        return unsupportedOperation(error.upstreamMessage ?? "Unsupported operation", taskId);
      case "CONTENT_TYPE_NOT_SUPPORTED":
        return new RpcError(
          ErrorCode.CONTENT_TYPE_NOT_SUPPORTED,
          error.upstreamMessage ?? "Content type not supported",
          "CONTENT_TYPE_NOT_SUPPORTED",
        );
      case "INVALID_PARAMS":
        return new RpcError(ErrorCode.INVALID_PARAMS, error.upstreamMessage ?? "Invalid params");
      default:
        break;
    }
    if (error.status === 404) return taskNotFound(taskId);
    if (error.status === 409) return taskNotCancelable(taskId);
    if (error.status === 400 || error.status === 422) {
      return new RpcError(ErrorCode.INVALID_PARAMS, error.upstreamMessage ?? "Invalid params");
    }
    if (error.code === "INVALID_AGENT_RESPONSE") {
      return new RpcError(ErrorCode.INVALID_AGENT_RESPONSE, "The agent returned an invalid response.", "INVALID_AGENT_RESPONSE");
    }
  }
  return new RpcError(ErrorCode.INTERNAL_ERROR, UNAVAILABLE_TEXT);
}

function failureFields(error: unknown): LogFields {
  if (error instanceof BridgeCallError)
    return {
      failure: error.code,
      upstreamStatus: error.status,
      ...(error.code === "INVALID_AGENT_RESPONSE" && error.upstreamMessage ? { detail: error.upstreamMessage.slice(0, 200) } : {}),
    };
  if (error instanceof BridgeConfigError) return { failure: `config_${error.kind}`, upstreamStatus: error.status };
  if (error instanceof RpcError) return { failure: `rpc_${error.code}` };
  return { failure: error instanceof Error ? error.name : "unknown" };
}

export function createRelayHandler(deps: RelayDeps): RelayHandler {
  const { config, log } = deps;

  return async function relay(req, res) {
    const started = deps.now();
    const path = new URL(req.url ?? "/", "http://relay.invalid").pathname;
    const httpMethod = (req.method ?? "GET").toUpperCase();

    if (httpMethod === "GET" || httpMethod === "HEAD") {
      if (path === "/healthz" || path.endsWith("/healthz")) {
        if (httpMethod === "HEAD") {
          res.writeHead(200, { "cache-control": "no-store" });
          res.end();
          return;
        }
        sendJson(res, 200, { status: "ok" });
        return;
      }
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
      return;
    }
    if (httpMethod !== "POST") {
      sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Use POST" } }, { allow: "GET, HEAD, POST" });
      return;
    }

    // 1. Authenticate the caller before looking at the body.
    let invocation: Invocation;
    try {
      invocation = await deps.verifyFit(header(req, "authorization"));
    } catch (error) {
      const reason = error instanceof AuthError ? error.reason : "invalid_token";
      log("warn", "auth_rejected", { reason, path, ms: deps.now() - started });
      if (reason === "jwks_unavailable") {
        sendJson(res, 503, { error: { code: "AUTH_UNAVAILABLE", message: "Token keys unavailable" } }, { "retry-after": "5" });
      } else {
        sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Invalid Forge invocation token" } }, {
          "www-authenticate": 'Bearer error="invalid_token"',
        });
      }
      return;
    }
    const systemToken = header(req, "x-forge-oauth-system");

    // 2. Parse the JSON-RPC envelope.
    let raw: string;
    try {
      raw = await readBody(req, config.maxBodyBytes);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, rpcError(null, { code: ErrorCode.INVALID_REQUEST, message: "Request body too large" }));
        return;
      }
      throw error;
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      sendJson(res, 400, rpcError(null, { code: ErrorCode.PARSE_ERROR, message: "Parse error" }));
      return;
    }
    if (Array.isArray(envelope)) {
      sendJson(res, 200, rpcError(null, { code: ErrorCode.INVALID_REQUEST, message: "Batch requests are not supported" }));
      return;
    }
    if (
      !isRecord(envelope) ||
      envelope.jsonrpc !== "2.0" ||
      typeof envelope.method !== "string" ||
      envelope.method === "" ||
      ("id" in envelope && !isValidId(envelope.id))
    ) {
      const id = isRecord(envelope) && isValidId(envelope.id) ? envelope.id : null;
      sendJson(res, 200, rpcError(id, { code: ErrorCode.INVALID_REQUEST, message: "Invalid Request" }));
      return;
    }
    const id: JsonRpcId = isValidId(envelope.id) ? envelope.id : null;
    const rpcMethod = envelope.method;
    const params = envelope.params ?? {};

    const baseFields: LogFields = {
      method: rpcMethod,
      cloudId: invocation.cloudId,
      env: invocation.environmentType,
    };
    const finish = (level: "info" | "warn", event: string, fields: LogFields) =>
      log(level, event, { ...baseFields, ...fields, ms: deps.now() - started });
    const replyJson = (body: JsonRpcResponse, fields: LogFields = {}) => {
      sendJson(res, 200, body);
      finish("error" in body ? "warn" : "info", "rpc", fields);
    };
    const replyError = (error: RpcError | JsonRpcErrorObject, fields: LogFields = {}) =>
      replyJson(rpcError(id, error instanceof RpcError ? error.toJson() : error), { code: error.code, ...fields });

    if (!isRecord(params)) {
      replyError({ code: ErrorCode.INVALID_PARAMS, message: "params must be an object" });
      return;
    }

    const forward = async (request: BridgeRequest, signal?: AbortSignal, timeoutMs = config.forwardTimeoutMs) => {
      const lookup = await deps.bridgeConfig.get(invocation, systemToken);
      const call = (target: typeof lookup.target) =>
        callBridge(target, request, {
          fetch: deps.fetch,
          timeoutMs,
          now: deps.now,
          ...(signal ? { signal } : {}),
        });
      try {
        return await call(lookup.target);
      } catch (error) {
        // A cached secret may have been rotated: re-read it once.
        if (lookup.cached && error instanceof BridgeCallError && (error.status === 401 || error.status === 403)) {
          deps.bridgeConfig.invalidate(invocation);
          const fresh = await deps.bridgeConfig.get(invocation, systemToken);
          return await call(fresh.target);
        }
        throw error;
      }
    };

    const streamTask = async (initial: BridgeReply) => {
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders();
      const write = (chunk: string) => {
        if (!res.writableEnded && !res.destroyed) res.write(chunk);
      };
      const deadline = started + config.streamBudgetMs;
      const taskId = initial.task.id;
      const outcome = await pumpTaskStream({
        initial,
        poll: (signal) =>
          forward(
            { op: "get", cloudId: invocation.cloudId, taskId },
            signal,
            Math.max(1000, Math.min(config.forwardTimeoutMs, deadline - deps.now())),
          ),
        emit: (result) => write(sseEvent(rpcResult(id, result))),
        emitError: (error) => write(sseErrorEvent(rpcError(id, error))),
        signal: controller.signal,
        intervalMs: config.pollIntervalMs,
        deadline,
        now: deps.now,
        sleep: deps.sleep,
      });
      if (!res.writableEnded) res.end();
      finish(outcome.outcome === "upstream_error" ? "warn" : "info", "stream", {
        taskId,
        outcome: outcome.outcome,
        state: outcome.lastState,
        events: outcome.events,
        polls: outcome.polls,
      });
    };

    const requireTaskId = (): string | undefined => {
      const taskId = params.id;
      if (typeof taskId === "string" && taskId !== "") return taskId;
      replyError({ code: ErrorCode.INVALID_PARAMS, message: "params.id is required" });
      return undefined;
    };

    try {
      switch (rpcMethod) {
        case "SendMessage":
        case "SendStreamingMessage": {
          const message = params.message;
          if (!isRecord(message) || !Array.isArray(message.parts)) {
            replyError({ code: ErrorCode.INVALID_PARAMS, message: "params.message with parts is required" });
            return;
          }
          let reply: BridgeReply;
          try {
            reply = await forward({ op: "send", cloudId: invocation.cloudId, message });
          } catch (error) {
            if (error instanceof BridgeConfigError && error.kind === "not_configured") {
              // Answer with a direct Message: Jira shows it and tracks no task.
              const contextId = typeof message.contextId === "string" ? message.contextId : randomUUID();
              const notice = {
                message: { role: "ROLE_AGENT", parts: [{ text: SETUP_TEXT }], messageId: randomUUID(), contextId },
              };
              if (rpcMethod === "SendStreamingMessage") {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" });
                res.end(sseEvent(rpcResult(id, notice)));
                finish("warn", "rpc", { outcome: "setup_notice", failure: "config_not_configured" });
              } else {
                replyJson(rpcResult(id, notice), { outcome: "setup_notice", failure: "config_not_configured" });
              }
              return;
            }
            replyError(toRpcError(error, undefined), failureFields(error));
            return;
          }
          if (rpcMethod === "SendMessage") {
            replyJson(rpcResult(id, { task: reply.task }), { taskId: reply.task.id, state: reply.task.status.state });
            return;
          }
          await streamTask(reply);
          return;
        }

        case "GetTask":
        case "CancelTask": {
          const taskId = requireTaskId();
          if (!taskId) return;
          const op = rpcMethod === "GetTask" ? "get" : "cancel";
          let task: A2ATask;
          try {
            ({ task } = await forward({ op, cloudId: invocation.cloudId, taskId }));
          } catch (error) {
            replyError(toRpcError(error, taskId), { taskId, ...failureFields(error) });
            return;
          }
          replyJson(rpcResult(id, task), { taskId, state: task.status.state });
          return;
        }

        case "SubscribeToTask": {
          const taskId = requireTaskId();
          if (!taskId) return;
          let reply: BridgeReply;
          try {
            reply = await forward({ op: "get", cloudId: invocation.cloudId, taskId });
          } catch (error) {
            replyError(toRpcError(error, taskId), { taskId, ...failureFields(error) });
            return;
          }
          if (isTerminalState(reply.task.status.state)) {
            replyError(unsupportedOperation("Task is in a terminal state and cannot be subscribed to.", taskId), {
              taskId,
              state: reply.task.status.state,
            });
            return;
          }
          await streamTask(reply);
          return;
        }

        default:
          replyError({ code: ErrorCode.METHOD_NOT_FOUND, message: "Method not found" });
          return;
      }
    } catch (error) {
      log("error", "relay_failure", { ...baseFields, ...failureFields(error), ms: deps.now() - started });
      if (!res.headersSent) {
        sendJson(res, 200, rpcError(id, { code: ErrorCode.INTERNAL_ERROR, message: UNAVAILABLE_TEXT }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
}

/** Builds the production handler from environment variables. */
export function createRelayFromEnv(env: NodeJS.ProcessEnv = process.env, log: Logger = consoleLogger): RelayHandler {
  let config: RelayConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : "invalid configuration";
    log("error", "config_invalid", { message });
    return async (req, res) => {
      const path = new URL(req.url ?? "/", "http://relay.invalid").pathname;
      if (path.endsWith("/healthz")) sendJson(res, 503, { status: "misconfigured" });
      else sendJson(res, 500, { error: { code: "RELAY_MISCONFIGURED", message: "Relay is not configured" } });
    };
  }
  const boundFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
  return createRelayHandler({
    config,
    verifyFit: createFitVerifier({
      appIds: config.appIds,
      jwksUrl: config.jwksUrl,
      maxTokenAgeSeconds: config.fitMaxAgeSeconds,
      clockToleranceSeconds: config.fitClockToleranceSeconds,
      defaultStorageApiBaseUrl: config.defaultStorageApiBaseUrl,
      allowInsecureUrls: config.allowInsecureUrls,
    }),
    bridgeConfig: createBridgeConfigStore({
      fetch: boundFetch,
      key: config.bridgeConfigKey,
      ttlMs: config.bridgeConfigCacheTtlMs,
      timeoutMs: config.storageTimeoutMs,
      now: Date.now,
      allowInsecureUrls: config.allowInsecureUrls,
      allowedHostSuffixes: config.allowedBridgeHostSuffixes,
    }),
    fetch: boundFetch,
    log,
    now: Date.now,
    sleep: abortableSleep,
  });
}
