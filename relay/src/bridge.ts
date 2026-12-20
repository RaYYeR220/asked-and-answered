// Signed calls from the relay to the Forge web trigger `a2a-bridge`.

import { type A2ATask, assertTask, isRecord } from "./a2a.ts";
import type { BridgeTarget } from "./bridge-config.ts";
import { SIGNATURE_HEADER, signRequest } from "./sign.ts";

export type BridgeRequest =
  | { op: "send"; cloudId: string; message: Record<string, unknown> }
  | { op: "get"; cloudId: string; taskId: string }
  | { op: "cancel"; cloudId: string; taskId: string };

export interface BridgeReply {
  task: A2ATask;
  /** Increases whenever status or artifacts change. */
  version: number | string | undefined;
}

export class BridgeCallError extends Error {
  /** HTTP status from the web trigger; 0 for network failures and timeouts. */
  readonly status: number;
  /** `error.code` from the web trigger, or a relay-side code. */
  readonly code: string;
  readonly upstreamMessage: string | undefined;
  constructor(status: number, code: string, upstreamMessage?: string) {
    super(`bridge call failed: ${code}${status ? ` (HTTP ${status})` : ""}`);
    this.name = "BridgeCallError";
    this.status = status;
    this.code = code;
    this.upstreamMessage = upstreamMessage;
  }
}

export interface CallBridgeOptions {
  fetch: typeof fetch;
  timeoutMs: number;
  signal?: AbortSignal;
  now: () => number;
}

export async function callBridge(
  target: BridgeTarget,
  request: BridgeRequest,
  options: CallBridgeOptions,
): Promise<BridgeReply> {
  const rawBody = JSON.stringify(request);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await options.fetch(target.url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        [SIGNATURE_HEADER]: signRequest(target.secret, rawBody, options.now()),
      },
      body: rawBody,
      redirect: "error",
      signal,
    });
  } catch {
    throw new BridgeCallError(0, timeout.aborted ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE");
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new BridgeCallError(response.status, "UPSTREAM_UNREADABLE");
  }
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const error = isRecord(body) && isRecord(body.error) ? body.error : {};
    const code = typeof error.code === "string" && error.code !== "" ? error.code : `HTTP_${response.status}`;
    const message = typeof error.message === "string" ? error.message : undefined;
    throw new BridgeCallError(response.status, code, message);
  }

  if (!isRecord(body)) {
    throw new BridgeCallError(response.status, "INVALID_AGENT_RESPONSE", `body is ${text === "" ? "empty" : typeof body} (${text.length} chars)`);
  }
  let task: A2ATask;
  try {
    task = assertTask(body.task);
  } catch (e) {
    // Shape only, never content: which check failed and which top-level keys came back.
    throw new BridgeCallError(response.status, "INVALID_AGENT_RESPONSE", `${(e as Error).message}; keys=${Object.keys(body).join(",")}`);
  }
  const version =
    typeof body.version === "number" || typeof body.version === "string" ? body.version : undefined;
  return { task, version };
}
