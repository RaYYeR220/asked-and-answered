// Request signing between the relay and the Forge web trigger.
//
// Header:  x-aa-signature: t=<unix ms>,v1=<hex>
// v1 = lowercase hex of HMAC-SHA256(key = secret, message = `${t}.${rawBody}`)
//   - `secret` is used exactly as stored in KVS (its UTF-8 bytes; a hex string is NOT decoded first).
//   - `rawBody` is the exact request body string, byte for byte (verify before JSON.parse).
//   - The receiver rejects timestamps more than 5 minutes away from its clock, in either direction.
//
// This file depends only on node:crypto so it can be copied verbatim into the Forge app.

import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-aa-signature";
export const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

export function computeSignature(secret: string, timestampMs: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestampMs}.${rawBody}`, "utf8").digest("hex");
}

/** Returns the value for the `x-aa-signature` header. */
export function signRequest(secret: string, rawBody: string, timestampMs: number = Date.now()): string {
  return `t=${timestampMs},v1=${computeSignature(secret, timestampMs, rawBody)}`;
}

export type SignatureCheck =
  | { ok: true; timestampMs: number }
  | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

export interface VerifySignatureOptions {
  nowMs?: number;
  toleranceMs?: number;
}

export function verifySignature(
  secret: string,
  rawBody: string,
  header: string | null | undefined,
  options: VerifySignatureOptions = {},
): SignatureCheck {
  if (!header) return { ok: false, reason: "missing" };
  let timestampMs: number | undefined;
  const candidates: string[] = [];
  for (const piece of header.split(",")) {
    const separator = piece.indexOf("=");
    if (separator <= 0) return { ok: false, reason: "malformed" };
    const name = piece.slice(0, separator).trim();
    const value = piece.slice(separator + 1).trim();
    if (name === "t") {
      if (!/^\d{1,16}$/.test(value)) return { ok: false, reason: "malformed" };
      timestampMs = Number(value);
    } else if (name === "v1") {
      if (!/^[0-9a-f]{64}$/.test(value)) return { ok: false, reason: "malformed" };
      candidates.push(value);
    }
  }
  if (timestampMs === undefined || candidates.length === 0) return { ok: false, reason: "malformed" };

  const nowMs = options.nowMs ?? Date.now();
  const toleranceMs = options.toleranceMs ?? SIGNATURE_TOLERANCE_MS;
  if (Math.abs(nowMs - timestampMs) > toleranceMs) return { ok: false, reason: "stale" };

  const expected = Buffer.from(computeSignature(secret, timestampMs, rawBody), "hex");
  for (const candidate of candidates) {
    const given = Buffer.from(candidate, "hex");
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return { ok: true, timestampMs };
    }
  }
  return { ok: false, reason: "mismatch" };
}
