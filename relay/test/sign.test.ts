import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { computeSignature, signRequest, verifySignature } from "../scripts/sign.ts";

const SECRET = "9f2c1e7a5b3d4c6e8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6";
const BODY = '{"op":"get","cloudId":"c-1","taskId":"t-1"}';
const T = 1_700_000_000_000;

describe("HMAC signature", () => {
  it("matches an independently computed vector (openssl dgst -sha256 -hmac)", () => {
    // printf '%s' '1700000000000.{"op":"get","cloudId":"c-1","taskId":"t-1"}' | openssl dgst -sha256 -hmac "$SECRET"
    assert.equal(
      computeSignature(SECRET, T, BODY),
      "bb864e06f93cc134c74ffd401efb5bb3438ce84d57ee7216669a565e2dd8c22a",
    );
    assert.equal(signRequest(SECRET, BODY, T), `t=${T},v1=bb864e06f93cc134c74ffd401efb5bb3438ce84d57ee7216669a565e2dd8c22a`);
  });

  it("agrees with a reference implementation on random inputs, including non-ASCII bodies", () => {
    const reference = (secret: string, t: number, body: string) =>
      createHmac("sha256", Buffer.from(secret, "utf8")).update(Buffer.from(`${t}.${body}`, "utf8")).digest("hex");
    for (let i = 0; i < 50; i += 1) {
      const secret = randomBytes(32).toString("hex");
      const body = JSON.stringify({ op: "send", text: `Привет ✓ ${randomBytes(8).toString("base64")}`, i });
      const t = T + i * 977;
      assert.equal(computeSignature(secret, t, body), reference(secret, t, body));
    }
  });

  it("verifies a fresh signature", () => {
    const header = signRequest(SECRET, BODY, T);
    assert.deepEqual(verifySignature(SECRET, BODY, header, { nowMs: T + 1000 }), { ok: true, timestampMs: T });
  });

  it("rejects a tampered body, a wrong secret, stale or future timestamps and malformed headers", () => {
    const header = signRequest(SECRET, BODY, T);
    assert.deepEqual(verifySignature(SECRET, `${BODY} `, header, { nowMs: T }), { ok: false, reason: "mismatch" });
    assert.deepEqual(verifySignature(`${SECRET}0`, BODY, header, { nowMs: T }), { ok: false, reason: "mismatch" });
    assert.deepEqual(verifySignature(SECRET, BODY, header, { nowMs: T + 5 * 60 * 1000 + 1 }), {
      ok: false,
      reason: "stale",
    });
    assert.deepEqual(verifySignature(SECRET, BODY, header, { nowMs: T - 5 * 60 * 1000 - 1 }), {
      ok: false,
      reason: "stale",
    });
    assert.deepEqual(verifySignature(SECRET, BODY, undefined), { ok: false, reason: "missing" });
    assert.deepEqual(verifySignature(SECRET, BODY, "v1=abc"), { ok: false, reason: "malformed" });
    assert.deepEqual(verifySignature(SECRET, BODY, `t=${T}`), { ok: false, reason: "malformed" });
    assert.deepEqual(verifySignature(SECRET, BODY, `t=${T},v1=${"A".repeat(64)}`), { ok: false, reason: "malformed" });
  });

  it("accepts any of several v1 values (secret rotation)", () => {
    const good = computeSignature(SECRET, T, BODY);
    const header = `t=${T},v1=${"0".repeat(64)},v1=${good}`;
    assert.equal(verifySignature(SECRET, BODY, header, { nowMs: T }).ok, true);
  });
});
