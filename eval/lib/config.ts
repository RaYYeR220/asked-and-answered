// Every knob of the evaluation lives here so a rerun is the same experiment.

import path from "node:path";

export const EVAL_DIR = path.resolve(import.meta.dirname, "..");
export const REPO_DIR = path.resolve(EVAL_DIR, "..");
export const RAW_DIR = path.join(EVAL_DIR, "data", "raw");
export const RESULTS_DIR = path.join(EVAL_DIR, "results");

export const JIRA_BASE = "https://issues.apache.org/jira";
/** Generic, no personal or product data. */
export const USER_AGENT = "expert-routing-eval/1.0 (read-only offline evaluation script)";

/**
 * Three long-lived Apache projects that still track work in Jira.
 * KAFKA has real component leads; IMPALA has a few; FLINK has none, so the
 * Jira default assignee there is always the project lead (reported, not hidden).
 */
export const PROJECTS = ["KAFKA", "FLINK", "IMPALA"] as const;

const DAY = 86_400_000;

/** Split date S. Test questions are created in [S, S + 6 months). */
export const SPLIT = "2025-06-01T00:00:00.000Z";
export const TEST_END = "2025-12-01T00:00:00.000Z";
/** Training history starts 3 years before S. */
export const HISTORY_START = "2022-06-01T00:00:00.000Z";
/** Dev window used only to pick suggested parameters: the 6 months before S. */
export const DEV_START = "2024-12-01T00:00:00.000Z";

/** JQL date bounds, padded by a day on each side; exact bounds are applied in code. */
export const FETCH_FROM = "2022-05-31";
export const FETCH_TO = "2025-12-02";

export const TOP_K = 30;
export const DESC_CHARS = 500;
export const INACTIVE_DAYS = 180;
export const INACTIVE_MS = INACTIVE_DAYS * DAY;
export const MAX_QUESTIONS_PER_PROJECT = 1000;
export const SEED = 20251201;
export const BOOTSTRAP_RESAMPLES = 1000;
export const ORACLE_RESOLUTIONS = ["Fixed", "Done"];

export const PAGE_SIZE = 200;
export const REQUEST_GAP_MS = 400;

export const ms = (iso: string): number => Date.parse(iso);
