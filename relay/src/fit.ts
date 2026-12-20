// Forge Invocation Token (FIT) validation.
//
// The validation rules (RS256 only, a `kid`, issuer `forge/invocation-token`, required
// exp/iat/nbf/jti claims, a 25-second maximum token age, and an `app.id` claim that must
// equal a trusted app id) follow the Forge Remote reference implementation used by
// atlassian-labs/explore-forge-remote-agent (Apache-2.0).

import * as jose from "jose";
import { isAllowedUrl } from "./config.ts";

export const FIT_ISSUER = "forge/invocation-token";
const FIT_ALGORITHM = "RS256";

/** What the relay needs from a validated FIT. */
export interface Invocation {
  appId: string;
  cloudId: string;
  installationId: string | undefined;
  environmentType: string | undefined;
  storageApiBaseUrl: string;
}

export type AuthFailureReason =
  | "missing_bearer"
  | "malformed_token"
  | "unsupported_algorithm"
  | "missing_kid"
  | "isolated_cloud_unsupported"
  | "invalid_token"
  | "expired"
  | "untrusted_app"
  | "missing_cloud_id"
  | "invalid_storage_url"
  | "jwks_unavailable";

export class AuthError extends Error {
  readonly reason: AuthFailureReason;
  constructor(reason: AuthFailureReason) {
    super(`Forge invocation token rejected: ${reason}`);
    this.name = "AuthError";
    this.reason = reason;
  }
}

export interface FitVerifierOptions {
  appIds: string[];
  /** Inject a key set (tests). Defaults to the remote JWKS at `jwksUrl`. */
  jwks?: jose.JWTVerifyGetKey;
  jwksUrl?: string;
  maxTokenAgeSeconds?: number;
  clockToleranceSeconds?: number;
  defaultStorageApiBaseUrl: string;
  allowInsecureUrls?: boolean;
  currentDate?: () => Date;
}

export type FitVerifier = (authorization: string | undefined) => Promise<Invocation>;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const SITE_ARI = /^ari:cloud:(?:jira|confluence)::site\/([0-9a-f-]{36})$/i;

function cloudIdFrom(payload: jose.JWTPayload): string | undefined {
  const context = record(payload.context);
  const direct = text(context.cloudId);
  if (direct) return direct;
  const installation = record(record(payload.app).installation);
  if (Array.isArray(installation.contexts)) {
    for (const entry of installation.contexts) {
      const id = text(record(entry).cloudId);
      if (id) return id;
    }
  }
  const ari = text(context.contextId) ?? text(context.siteId);
  return ari ? SITE_ARI.exec(ari)?.[1] : undefined;
}

export function createFitVerifier(options: FitVerifierOptions): FitVerifier {
  const appIds = new Set(options.appIds);
  if (appIds.size === 0) throw new TypeError("at least one trusted app id is required");
  const allowInsecure = options.allowInsecureUrls === true;
  let keys = options.jwks;
  const keyStore = (): jose.JWTVerifyGetKey => {
    if (!keys) {
      const url = options.jwksUrl ?? "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json";
      if (!isAllowedUrl(url, { allowInsecure })) throw new TypeError("JWKS URL must use https");
      keys = jose.createRemoteJWKSet(new URL(url), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
    }
    return keys;
  };

  return async (authorization) => {
    const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)\s*$/i.exec(authorization ?? "");
    const token = match?.[1];
    if (!token) throw new AuthError("missing_bearer");

    let header: jose.ProtectedHeaderParameters;
    let unverified: jose.JWTPayload;
    try {
      header = jose.decodeProtectedHeader(token);
      unverified = jose.decodeJwt(token);
    } catch {
      throw new AuthError("malformed_token");
    }
    if (header.alg !== FIT_ALGORITHM) throw new AuthError("unsupported_algorithm");
    if (typeof header.kid !== "string" || header.kid === "") throw new AuthError("missing_kid");
    // Isolated Cloud FITs are signed by a different JWKS and use different storage hosts.
    if (unverified.icLabel !== undefined) throw new AuthError("isolated_cloud_unsupported");

    let payload: jose.JWTPayload;
    try {
      ({ payload } = await jose.jwtVerify(token, keyStore(), {
        algorithms: [FIT_ALGORITHM],
        issuer: FIT_ISSUER,
        audience: [...appIds],
        requiredClaims: ["exp", "iat", "nbf", "jti"],
        maxTokenAge: options.maxTokenAgeSeconds ?? 25,
        clockTolerance: options.clockToleranceSeconds ?? 5,
        ...(options.currentDate ? { currentDate: options.currentDate() } : {}),
      }));
    } catch (error) {
      if (error instanceof jose.errors.JWTExpired) throw new AuthError("expired");
      // A network failure, timeout or unreadable JWKS response is an infrastructure problem,
      // not a bad token: the base JOSEError class is what the remote key set throws for those.
      if (
        !(error instanceof jose.errors.JOSEError) ||
        error.constructor === jose.errors.JOSEError ||
        error instanceof jose.errors.JWKSTimeout
      ) {
        throw new AuthError("jwks_unavailable");
      }
      throw new AuthError("invalid_token");
    }

    // The audience matched a trusted id; the app.id claim must name that same app.
    const app = record(payload.app);
    const appId = text(app.id);
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!appId || !appIds.has(appId) || !audiences.includes(appId)) throw new AuthError("untrusted_app");

    const cloudId = cloudIdFrom(payload);
    if (!cloudId) throw new AuthError("missing_cloud_id");

    const storageApiBaseUrl = text(app.storageApiBaseUrl) ?? options.defaultStorageApiBaseUrl;
    if (!isAllowedUrl(storageApiBaseUrl, { allowInsecure })) throw new AuthError("invalid_storage_url");

    return {
      appId,
      cloudId,
      installationId: text(app.installationId) ?? text(record(app.installation).id),
      environmentType: text(record(app.environment).type),
      storageApiBaseUrl: storageApiBaseUrl.replace(/\/+$/, ""),
    };
  };
}
