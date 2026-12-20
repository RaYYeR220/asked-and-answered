import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as jose from "jose";

export const APP_UUID = "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const APP_ID = `ari:cloud:ecosystem::app/${APP_UUID}`;
export const OTHER_APP_UUID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const OTHER_APP_ID = `ari:cloud:ecosystem::app/${OTHER_APP_UUID}`;
export const CLOUD_ID = "d0d52620-3203-4cfa-8db5-f2587155f0dd";
export const KID = "forge-test-key";

export interface TestKeys {
  privateKey: Awaited<ReturnType<typeof jose.generateKeyPair>>["privateKey"];
  jwks: jose.JWTVerifyGetKey;
  jwksDocument: { keys: jose.JWK[] };
}

export async function makeKeys(kid = KID): Promise<TestKeys> {
  const { privateKey, publicKey } = await jose.generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await jose.exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  const jwksDocument = { keys: [jwk] };
  return { privateKey, jwks: jose.createLocalJWKSet(jwksDocument), jwksDocument };
}

export interface FitOptions {
  appId?: string;
  audience?: string | string[];
  issuer?: string;
  kid?: string | null;
  alg?: string;
  iat?: number;
  lifetimeSeconds?: number;
  storageApiBaseUrl?: string | null;
  cloudId?: string | null;
  installationId?: string;
  extra?: Record<string, unknown>;
  omitJti?: boolean;
  noInstallationContexts?: boolean;
}

/** A FIT shaped like the ones Forge sends for a rovo:agentConnector endpoint. */
export async function makeFit(keys: TestKeys, options: FitOptions = {}): Promise<string> {
  const appId = options.appId ?? APP_ID;
  const iat = options.iat ?? Math.floor(Date.now() / 1000);
  const installationId = options.installationId ?? "ari:cloud:ecosystem::installation/0a3a7799-53ae-4a5b-9e7e-03338980abb5";
  const app: Record<string, unknown> = {
    id: appId,
    appVersion: "2.0.0",
    installationId,
    apiBaseUrl: `https://api.atlassian.com/ex/jira/${CLOUD_ID}`,
    tenantApiBaseUrl: `https://example.atlassian.net/gateway/api/ex/jira/${CLOUD_ID}`,
    installation: {
      id: installationId,
      contexts: options.noInstallationContexts
        ? []
        : [{ name: "jira", cloudId: CLOUD_ID, apiBaseUrl: `https://api.atlassian.com/ex/jira/${CLOUD_ID}` }],
    },
    environment: { type: "DEVELOPMENT", id: "ari:cloud:ecosystem::environment/x/y" },
    module: { type: "core:endpoint", key: "a2a-json-rpc" },
  };
  if (options.storageApiBaseUrl !== null) {
    app.storageApiBaseUrl = options.storageApiBaseUrl ?? "https://api.atlassian.com/forge/storage";
  }
  const claims: Record<string, unknown> = {
    app,
    context: options.cloudId === null ? {} : { cloudId: options.cloudId ?? CLOUD_ID },
    ...options.extra,
  };
  const header: jose.JWTHeaderParameters = { alg: options.alg ?? "RS256" };
  if (options.kid !== null) header.kid = options.kid ?? KID;
  let jwt = new jose.SignJWT(claims)
    .setProtectedHeader(header)
    .setIssuer(options.issuer ?? "forge/invocation-token")
    .setAudience(options.audience ?? appId)
    .setIssuedAt(iat)
    .setNotBefore(iat)
    .setExpirationTime(iat + (options.lifetimeSeconds ?? 25));
  if (!options.omitJti) jwt = jwt.setJti(randomUUID());
  if ((options.alg ?? "RS256") === "HS256") {
    return jwt.sign(new TextEncoder().encode("not-the-forge-key-but-long-enough-for-hs256"));
  }
  return jwt.sign(keys.privateKey);
}

export interface TestServer {
  url: string;
  close: () => Promise<void>;
}

export async function listen(handler: RequestListener): Promise<TestServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function readRaw(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export interface SseEvent {
  event: string;
  data: unknown;
}

export function parseSse(text: string): SseEvent[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      return { event, data: JSON.parse(data.join("\n")) };
    });
}

export function task(id: string, state: string, text?: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    contextId: `ctx-${id}`,
    status: {
      state,
      ...(text
        ? {
            message: {
              role: "ROLE_AGENT",
              parts: [{ text }],
              messageId: `m-${id}-${Buffer.from(text).toString("hex").slice(0, 24)}`,
              taskId: id,
              contextId: `ctx-${id}`,
            },
          }
        : {}),
      timestamp: new Date().toISOString(),
    },
    ...extra,
  };
}
