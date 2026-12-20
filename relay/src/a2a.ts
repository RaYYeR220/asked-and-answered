// A2A 1.0 JSON-RPC wire shapes used by Jira's remote-agent connector.
// Only the subset the relay touches is modelled; everything else passes through untouched.

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown[];
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcErrorObject };

export interface A2ATaskStatus {
  state: string;
  message?: unknown;
  timestamp?: string;
  [key: string]: unknown;
}

export interface A2AArtifact {
  artifactId: string;
  [key: string]: unknown;
}

export interface A2ATask {
  id: string;
  contextId: string;
  status: A2ATaskStatus;
  artifacts?: A2AArtifact[];
  [key: string]: unknown;
}

export const ErrorCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
} as const;

const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const A2A_ERROR_DOMAIN = "a2a-protocol.org";

/** A JSON-RPC error with an optional A2A 1.0 `google.rpc.ErrorInfo` detail. */
export class RpcError extends Error {
  readonly code: number;
  readonly reason: string | undefined;
  readonly metadata: Record<string, string> | undefined;

  constructor(
    code: number,
    message: string,
    reason?: string,
    metadata?: Record<string, string>,
  ) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.reason = reason;
    this.metadata = metadata;
  }

  toJson(): JsonRpcErrorObject {
    if (!this.reason) return { code: this.code, message: this.message };
    return {
      code: this.code,
      message: this.message,
      data: [
        {
          "@type": ERROR_INFO_TYPE,
          reason: this.reason,
          domain: A2A_ERROR_DOMAIN,
          ...(this.metadata ? { metadata: this.metadata } : {}),
        },
      ],
    };
  }
}

export const taskNotFound = (taskId: string | undefined): RpcError =>
  new RpcError(
    ErrorCode.TASK_NOT_FOUND,
    "Task not found",
    "TASK_NOT_FOUND",
    taskId ? { taskId } : undefined,
  );

export const taskNotCancelable = (taskId: string | undefined): RpcError =>
  new RpcError(
    ErrorCode.TASK_NOT_CANCELABLE,
    "Task cannot be canceled",
    "TASK_NOT_CANCELABLE",
    taskId ? { taskId } : undefined,
  );

export const unsupportedOperation = (message: string, taskId?: string): RpcError =>
  new RpcError(
    ErrorCode.UNSUPPORTED_OPERATION,
    message,
    "UNSUPPORTED_OPERATION",
    taskId ? { taskId } : undefined,
  );

export const TERMINAL_STATES: ReadonlySet<string> = new Set([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
]);

/**
 * States after which an SSE stream closes: terminal states plus INPUT_REQUIRED
 * (the user's reply arrives as a new SendStreamingMessage). AUTH_REQUIRED keeps
 * the stream open, matching the reference A2A server.
 */
export const STREAM_END_STATES: ReadonlySet<string> = new Set([
  ...TERMINAL_STATES,
  "TASK_STATE_INPUT_REQUIRED",
]);

export const isTerminalState = (state: string): boolean => TERMINAL_STATES.has(state);
export const endsStream = (state: string): boolean => STREAM_END_STATES.has(state);

export const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  result,
});

export const rpcError = (id: JsonRpcId, error: JsonRpcErrorObject): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error,
});

/** One SSE event carrying a JSON-RPC response (JSON.stringify never emits raw newlines). */
export const sseEvent = (payload: JsonRpcResponse): string =>
  `data: ${JSON.stringify(payload)}\n\n`;

/** An SSE error event, as the reference A2A server emits for failures after the stream opened. */
export const sseErrorEvent = (payload: JsonRpcResponse): string =>
  `event: error\ndata: ${JSON.stringify(payload)}\n\n`;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validates the minimum Task shape Jira needs; throws on anything else. */
export function assertTask(value: unknown): A2ATask {
  if (!isRecord(value)) throw new TypeError("task is not an object");
  if (typeof value.id !== "string" || value.id === "") throw new TypeError("task.id missing");
  if (typeof value.contextId !== "string" || value.contextId === "")
    throw new TypeError("task.contextId missing");
  if (!isRecord(value.status) || typeof value.status.state !== "string")
    throw new TypeError("task.status.state missing");
  if (value.artifacts !== undefined) {
    if (!Array.isArray(value.artifacts)) throw new TypeError("task.artifacts is not an array");
    for (const artifact of value.artifacts) {
      if (!isRecord(artifact) || typeof artifact.artifactId !== "string")
        throw new TypeError("artifact.artifactId missing");
    }
  }
  return value as A2ATask;
}
