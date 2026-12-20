import { kvs } from "@forge/kvs";

export interface Settings {
  /** Jira space (project) where questions asked outside a work item get a home. */
  questionsProjectKey?: string;
  /** Confluence space where captured answers are written. */
  answersSpaceId?: string;
  answersSpaceKey?: string;
  /** Skip an expert once they have this many unanswered asks this week. */
  loadCap: number;
  /** Ask the next expert when nobody replied within this many hours. */
  askTimeoutHours: number;
  /** Ask the original expert to re-confirm an answer after this many days. */
  verifyAfterDays: number;
  /** Use Forge LLM (Claude, hosted by Atlassian) to judge documents and write up answers. */
  useLlm: boolean;
  /** Maximum experts asked in sequence for one question. */
  maxAsks: number;
}

export const DEFAULT_SETTINGS: Settings = {
  loadCap: 5,
  askTimeoutHours: 24,
  verifyAfterDays: 90,
  useLlm: true,
  maxAsks: 3,
};

const KEY = "settings";

export async function getSettings(): Promise<Settings> {
  const stored = (await kvs.get<Partial<Settings>>(KEY)) ?? {};
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  next.loadCap = clamp(next.loadCap, 1, 50);
  next.askTimeoutHours = clamp(next.askTimeoutHours, 1, 24 * 14);
  next.verifyAfterDays = clamp(next.verifyAfterDays, 7, 730);
  next.maxAsks = clamp(next.maxAsks, 1, 5);
  await kvs.set(KEY, next);
  return next;
}

function clamp(n: unknown, lo: number, hi: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? n : lo;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}
