import { migrationRunner, sql } from "@forge/sql";

// Timestamps are stored as epoch milliseconds (BIGINT) to avoid time-zone and
// DATETIME formatting surprises across the MySQL-compatible engine.

const MIGRATIONS: Array<[string, string]> = [
  [
    "v1_questions",
    `CREATE TABLE IF NOT EXISTS questions (
      id VARCHAR(36) PRIMARY KEY,
      text TEXT NOT NULL,
      asker VARCHAR(128) NOT NULL,
      channel VARCHAR(24) NOT NULL,
      issue_key VARCHAR(40) NULL,
      context_key VARCHAR(40) NULL,
      status VARCHAR(24) NOT NULL,
      progress TEXT NULL,
      answer_id VARCHAR(36) NULL,
      task_id VARCHAR(64) NULL,
      context_id VARCHAR(64) NULL,
      created_issue TINYINT NOT NULL DEFAULT 0,
      version INT NOT NULL DEFAULT 1,
      is_demo TINYINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      resolved_at BIGINT NULL
    )`,
  ],
  ["v1_questions_task", "CREATE INDEX idx_questions_task ON questions (task_id)"],
  ["v1_questions_issue", "CREATE INDEX idx_questions_issue ON questions (issue_key, status)"],
  [
    "v1_asks",
    `CREATE TABLE IF NOT EXISTS asks (
      id VARCHAR(36) PRIMARY KEY,
      question_id VARCHAR(36) NOT NULL,
      expert VARCHAR(128) NOT NULL,
      expert_name VARCHAR(255) NULL,
      rank_pos INT NOT NULL,
      score DOUBLE NOT NULL DEFAULT 0,
      reasons TEXT NULL,
      status VARCHAR(16) NOT NULL,
      comment_id VARCHAR(40) NULL,
      asked_at BIGINT NOT NULL,
      responded_at BIGINT NULL
    )`,
  ],
  ["v1_asks_question", "CREATE INDEX idx_asks_question ON asks (question_id)"],
  ["v1_asks_expert", "CREATE INDEX idx_asks_expert ON asks (expert, status, asked_at)"],
  [
    "v1_answers",
    `CREATE TABLE IF NOT EXISTS answers (
      id VARCHAR(36) PRIMARY KEY,
      question_id VARCHAR(36) NULL,
      question_text TEXT NOT NULL,
      answer_text TEXT NOT NULL,
      answered_by VARCHAR(128) NULL,
      answered_by_name VARCHAR(255) NULL,
      origin VARCHAR(16) NOT NULL,
      sources TEXT NULL,
      page_id VARCHAR(40) NULL,
      page_url TEXT NULL,
      reuse_count INT NOT NULL DEFAULT 0,
      verified_at BIGINT NOT NULL,
      verify_due_at BIGINT NULL,
      verify_requested_at BIGINT NULL,
      is_demo TINYINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
  ],
  [
    "v1_events",
    `CREATE TABLE IF NOT EXISTS events (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      question_id VARCHAR(36) NOT NULL,
      kind VARCHAR(32) NOT NULL,
      detail TEXT NULL,
      at BIGINT NOT NULL
    )`,
  ],
  ["v1_events_question", "CREATE INDEX idx_events_question ON events (question_id, id)"],
];

let migrated: Promise<void> | undefined;

/** Idempotent; safe to call at the start of every function. */
export function ensureSchema(): Promise<void> {
  if (!migrated) {
    migrated = (async () => {
      let runner = migrationRunner;
      for (const [name, stmt] of MIGRATIONS) runner = runner.enqueue(name, stmt);
      await runner.run();
    })().catch((e) => {
      migrated = undefined;
      throw e;
    });
  }
  return migrated;
}

export async function q<T = Record<string, unknown>>(query: string, ...params: unknown[]): Promise<T[]> {
  await ensureSchema();
  const res = await sql.prepare<T>(query).bindParams(...params).execute();
  return (res.rows as T[]) ?? [];
}

export async function run(query: string, ...params: unknown[]): Promise<number> {
  await ensureSchema();
  const res = await sql.prepare(query).bindParams(...params).execute();
  return (res.rows as unknown as { affectedRows?: number })?.affectedRows ?? 0;
}

// ---------- row types ----------

export type QuestionStatus =
  | "searching" // looking through what's written
  | "answered_docs" // answered from Confluence/Jira, nobody interrupted
  | "answered_reuse" // answered from a previously captured answer
  | "asking" // waiting for a person
  | "answered_person" // a person answered, answer captured
  | "unanswered" // nobody found / nobody replied
  | "cancelled"
  | "failed";

export interface QuestionRow {
  id: string;
  text: string;
  asker: string;
  channel: string;
  issue_key: string | null;
  context_key: string | null;
  status: QuestionStatus;
  progress: string | null;
  answer_id: string | null;
  task_id: string | null;
  context_id: string | null;
  created_issue: number;
  version: number;
  is_demo: number;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

export interface AskRow {
  id: string;
  question_id: string;
  expert: string;
  expert_name: string | null;
  rank_pos: number;
  score: number;
  reasons: string | null;
  status: "pending" | "answered" | "declined" | "timed_out" | "redirected" | "superseded";
  comment_id: string | null;
  asked_at: number;
  responded_at: number | null;
}

export interface AnswerRow {
  id: string;
  question_id: string | null;
  question_text: string;
  answer_text: string;
  answered_by: string | null;
  answered_by_name: string | null;
  origin: "person" | "docs";
  sources: string | null;
  page_id: string | null;
  page_url: string | null;
  reuse_count: number;
  verified_at: number;
  verify_due_at: number | null;
  verify_requested_at: number | null;
  is_demo: number;
  created_at: number;
}

export interface EventRow {
  id: number;
  question_id: string;
  kind: string;
  detail: string | null;
  at: number;
}

export const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));
