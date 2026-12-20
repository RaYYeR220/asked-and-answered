export const FORGE_JWKS_URL = "https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json";
export const DEFAULT_STORAGE_API_BASE_URL = "https://api.atlassian.com/forge/storage";
export const BRIDGE_CONFIG_KEY = "a2a-bridge";

export interface RelayConfig {
  /** Trusted Forge app ids, as ARIs (`ari:cloud:ecosystem::app/<uuid>`). */
  appIds: string[];
  jwksUrl: string;
  /** Used when a FIT carries no `app.storageApiBaseUrl`. */
  defaultStorageApiBaseUrl: string;
  /** KVS key the Forge app writes `{ url, secret }` under. */
  bridgeConfigKey: string;
  /** Web trigger hosts must end with one of these (`*` allows any host). */
  allowedBridgeHostSuffixes: string[];
  pollIntervalMs: number;
  /** How long an SSE stream may stay open before it closes and Jira falls back to GetTask. */
  streamBudgetMs: number;
  forwardTimeoutMs: number;
  storageTimeoutMs: number;
  bridgeConfigCacheTtlMs: number;
  maxBodyBytes: number;
  /** Seconds a FIT is accepted after issue; matches Forge's own 25 s token lifetime. */
  fitMaxAgeSeconds: number;
  fitClockToleranceSeconds: number;
  /** Permit http:// URLs for JWKS, storage and web trigger. Local testing only. */
  allowInsecureUrls: boolean;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const APP_ARI = /^ari:cloud:ecosystem::app\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Accepts a bare app UUID or the full ARI and returns the ARI. */
export function normaliseAppId(value: string): string {
  const trimmed = value.trim();
  if (UUID.test(trimmed)) return `ari:cloud:ecosystem::app/${trimmed.toLowerCase()}`;
  const match = APP_ARI.exec(trimmed);
  if (match?.[1]) return `ari:cloud:ecosystem::app/${match[1].toLowerCase()}`;
  throw new ConfigError(`FORGE_APP_ID entry is not a Forge app id: "${trimmed}"`);
}

export function parseAppIds(value: string | undefined): string[] {
  const ids = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(normaliseAppId);
  if (ids.length === 0) throw new ConfigError("FORGE_APP_ID is required");
  return [...new Set(ids)];
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) throw new ConfigError(`${name} must be an integer >= ${min}`);
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const suffixes = (env.BRIDGE_ALLOWED_HOST_SUFFIXES ?? ".atlassian-dev.net,.atlassian.net,.atlassian.com,.atlassian.app")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return {
    appIds: parseAppIds(env.FORGE_APP_ID),
    jwksUrl: env.FORGE_JWKS_URL?.trim() || FORGE_JWKS_URL,
    defaultStorageApiBaseUrl: DEFAULT_STORAGE_API_BASE_URL,
    bridgeConfigKey: BRIDGE_CONFIG_KEY,
    allowedBridgeHostSuffixes: suffixes,
    pollIntervalMs: intFromEnv(env, "POLL_INTERVAL_MS", 1500, 250),
    streamBudgetMs: intFromEnv(env, "STREAM_BUDGET_MS", 270_000, 1000),
    forwardTimeoutMs: intFromEnv(env, "FORWARD_TIMEOUT_MS", 30_000, 1000),
    storageTimeoutMs: intFromEnv(env, "STORAGE_TIMEOUT_MS", 10_000, 1000),
    bridgeConfigCacheTtlMs: Math.min(intFromEnv(env, "BRIDGE_CONFIG_TTL_MS", 60_000, 0), 60_000),
    maxBodyBytes: 1024 * 1024,
    fitMaxAgeSeconds: 25,
    fitClockToleranceSeconds: 5,
    allowInsecureUrls: env.RELAY_ALLOW_INSECURE_URLS === "1" && env.VERCEL_ENV !== "production",
  };
}

/** True when `url` is https (or http with allowInsecure) and its host passes the suffix list. */
export function isAllowedUrl(
  url: string,
  { allowInsecure, hostSuffixes }: { allowInsecure: boolean; hostSuffixes?: string[] },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol !== "https:" && !(allowInsecure && parsed.protocol === "http:")) return false;
  if (!hostSuffixes || hostSuffixes.includes("*")) return true;
  const host = parsed.hostname.toLowerCase();
  return hostSuffixes.some((suffix) =>
    suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix || host.endsWith(`.${suffix}`),
  );
}
