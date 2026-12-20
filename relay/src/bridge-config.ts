// Reads the per-installation bridge config ({ url, secret }) from the app's own Forge KVS,
// using the app system token Forge forwards in `x-forge-oauth-system`.

import { isAllowedUrl } from "./config.ts";
import type { Invocation } from "./fit.ts";

export interface BridgeTarget {
  url: string;
  secret: string;
}

export type BridgeConfigFailure = "not_configured" | "missing_system_token" | "invalid" | "unavailable";

export class BridgeConfigError extends Error {
  readonly kind: BridgeConfigFailure;
  readonly status: number | undefined;
  constructor(kind: BridgeConfigFailure, status?: number) {
    super(`bridge config ${kind}${status ? ` (HTTP ${status})` : ""}`);
    this.name = "BridgeConfigError";
    this.kind = kind;
    this.status = status;
  }
}

export interface BridgeConfigStoreOptions {
  fetch: typeof fetch;
  key: string;
  ttlMs: number;
  timeoutMs: number;
  now: () => number;
  allowInsecureUrls: boolean;
  allowedHostSuffixes: string[];
  maxEntries?: number;
}

export interface BridgeConfigLookup {
  target: BridgeTarget;
  cached: boolean;
}

export interface BridgeConfigStore {
  get(invocation: Invocation, systemToken: string | undefined): Promise<BridgeConfigLookup>;
  invalidate(invocation: Invocation): void;
}

// Entries are keyed by app, installation and site, and only served to requests whose FIT
// was validated for that same triple.
const cacheKey = (invocation: Invocation): string =>
  `${invocation.appId}|${invocation.installationId ?? "-"}|${invocation.cloudId}`;

function parseTarget(body: unknown, options: BridgeConfigStoreOptions): BridgeTarget {
  const outer = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  let value: unknown = "value" in outer ? outer.value : undefined;
  if (value === undefined || value === null) throw new BridgeConfigError("not_configured");
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new BridgeConfigError("invalid");
    }
  }
  const candidate = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const { url, secret } = candidate;
  if (typeof url !== "string" || typeof secret !== "string" || secret.length < 16) {
    throw new BridgeConfigError("invalid");
  }
  if (!isAllowedUrl(url, { allowInsecure: options.allowInsecureUrls, hostSuffixes: options.allowedHostSuffixes })) {
    throw new BridgeConfigError("invalid");
  }
  return { url, secret };
}

export function createBridgeConfigStore(options: BridgeConfigStoreOptions): BridgeConfigStore {
  const cache = new Map<string, { target: BridgeTarget; expiresAt: number }>();
  const maxEntries = options.maxEntries ?? 1000;

  return {
    async get(invocation, systemToken) {
      const key = cacheKey(invocation);
      const hit = cache.get(key);
      if (hit && hit.expiresAt > options.now()) return { target: hit.target, cached: true };
      if (hit) cache.delete(key);
      if (!systemToken) throw new BridgeConfigError("missing_system_token");

      let response: Response;
      try {
        response = await options.fetch(`${invocation.storageApiBaseUrl}/kvs/v1/get`, {
          method: "POST",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${systemToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ key: options.key }),
          redirect: "error",
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch {
        throw new BridgeConfigError("unavailable");
      }
      if (response.status === 404) {
        await response.body?.cancel();
        throw new BridgeConfigError("not_configured", 404);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new BridgeConfigError("unavailable", response.status);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new BridgeConfigError("invalid", response.status);
      }
      const target = parseTarget(body, options);
      if (options.ttlMs > 0) {
        if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, { target, expiresAt: options.now() + options.ttlMs });
      }
      return { target, cached: false };
    },
    invalidate(invocation) {
      cache.delete(cacheKey(invocation));
    },
  };
}
