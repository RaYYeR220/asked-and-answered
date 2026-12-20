import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { ConfigError, normaliseAppId, parseAppIds } from "../src/config.ts";
import { AuthError, createFitVerifier, type FitVerifier } from "../src/fit.ts";
import {
  APP_ID,
  APP_UUID,
  CLOUD_ID,
  makeFit,
  makeKeys,
  OTHER_APP_ID,
  OTHER_APP_UUID,
  type TestKeys,
} from "./helpers.ts";

const DEFAULT_STORAGE = "https://api.atlassian.com/forge/storage";

async function rejects(verify: FitVerifier, authorization: string | undefined, reason: string) {
  await assert.rejects(verify(authorization), (error: unknown) => {
    assert.ok(error instanceof AuthError, `expected AuthError, got ${String(error)}`);
    assert.equal(error.reason, reason);
    return true;
  });
}

describe("FORGE_APP_ID parsing", () => {
  it("accepts bare UUIDs and ARIs, comma separated", () => {
    assert.equal(normaliseAppId(APP_UUID), APP_ID);
    assert.equal(normaliseAppId(` ${APP_ID} `), APP_ID);
    assert.deepEqual(parseAppIds(`${APP_UUID}, ${OTHER_APP_ID}`), [APP_ID, OTHER_APP_ID]);
  });

  it("rejects empty and malformed values", () => {
    assert.throws(() => parseAppIds(""), ConfigError);
    assert.throws(() => parseAppIds("not-an-app"), ConfigError);
  });
});

describe("FIT validation", () => {
  let keys: TestKeys;
  let otherKeys: TestKeys;
  let verify: FitVerifier;

  before(async () => {
    keys = await makeKeys();
    otherKeys = await makeKeys();
    verify = createFitVerifier({
      appIds: [APP_ID, OTHER_APP_ID],
      jwks: keys.jwks,
      defaultStorageApiBaseUrl: DEFAULT_STORAGE,
    });
  });

  it("accepts a valid token and extracts the invocation", async () => {
    const invocation = await verify(`Bearer ${await makeFit(keys, { storageApiBaseUrl: "https://api.atlassian.com/forge/storage/" })}`);
    assert.deepEqual(invocation, {
      appId: APP_ID,
      cloudId: CLOUD_ID,
      installationId: "ari:cloud:ecosystem::installation/0a3a7799-53ae-4a5b-9e7e-03338980abb5",
      environmentType: "DEVELOPMENT",
      storageApiBaseUrl: "https://api.atlassian.com/forge/storage",
    });
  });

  it("accepts the second configured app id (development + production)", async () => {
    const invocation = await verify(`Bearer ${await makeFit(keys, { appId: OTHER_APP_ID })}`);
    assert.equal(invocation.appId, OTHER_APP_ID);
  });

  it("falls back to installation contexts for the cloud id and to the default storage URL", async () => {
    const invocation = await verify(`Bearer ${await makeFit(keys, { cloudId: null, storageApiBaseUrl: null })}`);
    assert.equal(invocation.cloudId, CLOUD_ID);
    assert.equal(invocation.storageApiBaseUrl, DEFAULT_STORAGE);
  });

  it("rejects a missing or non-bearer authorization header", async () => {
    await rejects(verify, undefined, "missing_bearer");
    await rejects(verify, "Basic dXNlcjpwYXNz", "missing_bearer");
    await rejects(verify, "Bearer not.a.jwt", "malformed_token");
  });

  it("rejects a token for an app that is not configured", async () => {
    const strangerId = "ari:cloud:ecosystem::app/11111111-2222-4333-8444-555555555555";
    await rejects(verify, `Bearer ${await makeFit(keys, { appId: strangerId })}`, "invalid_token");
  });

  it("rejects when app.id does not match the audience", async () => {
    const token = await makeFit(keys, { appId: OTHER_APP_ID, audience: APP_ID });
    await rejects(verify, `Bearer ${token}`, "untrusted_app");
  });

  it("rejects a wrong issuer, a foreign signing key, HS256 and a missing kid", async () => {
    await rejects(verify, `Bearer ${await makeFit(keys, { issuer: "someone-else" })}`, "invalid_token");
    await rejects(verify, `Bearer ${await makeFit(otherKeys)}`, "invalid_token");
    await rejects(verify, `Bearer ${await makeFit(keys, { alg: "HS256" })}`, "unsupported_algorithm");
    await rejects(verify, `Bearer ${await makeFit(keys, { kid: null })}`, "missing_kid");
  });

  it("rejects expired tokens and tokens older than 25 s even if exp is later", async () => {
    const now = Math.floor(Date.now() / 1000);
    await rejects(verify, `Bearer ${await makeFit(keys, { iat: now - 120 })}`, "expired");
    await rejects(verify, `Bearer ${await makeFit(keys, { iat: now - 60, lifetimeSeconds: 600 })}`, "expired");
  });

  it("requires a jti", async () => {
    await rejects(verify, `Bearer ${await makeFit(keys, { omitJti: true })}`, "invalid_token");
  });

  it("rejects Isolated Cloud tokens and tokens without a cloud id", async () => {
    await rejects(verify, `Bearer ${await makeFit(keys, { extra: { icLabel: "orange" } })}`, "isolated_cloud_unsupported");
    const noCloud = await makeFit(keys, { cloudId: null, noInstallationContexts: true });
    await rejects(verify, `Bearer ${noCloud}`, "missing_cloud_id");
  });

  it("rejects a non-https storage URL", async () => {
    await rejects(verify, `Bearer ${await makeFit(keys, { storageApiBaseUrl: "http://evil.example/storage" })}`, "invalid_storage_url");
  });

  it("reports an unreachable JWKS as an infrastructure failure, not a bad token", async () => {
    const verifyRemote = createFitVerifier({
      appIds: [APP_ID],
      jwksUrl: "https://127.0.0.1:1/.well-known/jwks.json",
      defaultStorageApiBaseUrl: DEFAULT_STORAGE,
    });
    await rejects(verifyRemote, `Bearer ${await makeFit(keys)}`, "jwks_unavailable");
  });
});
