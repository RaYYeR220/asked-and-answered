// Turns cached raw Jira JSON into compact issue records whose state can be
// replayed "as of" any instant: who was assigned, whether it was resolved and
// by whom, which comments existed. Person ids are Jira user keys and never
// leave this process.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { RAW_DIR } from "./config.ts";

interface RawUser {
  key?: string;
  name?: string;
  displayName?: string;
}
interface RawComment {
  author?: RawUser | null;
  created: string;
}
interface RawItem {
  field: string;
  from: string | null;
  to: string | null;
  fromString: string | null;
  toString: string | null;
}
interface RawHistory {
  created: string;
  items: RawItem[];
}
interface RawIssue {
  key: string;
  fields: {
    summary: string;
    description: string | null;
    assignee: RawUser | null;
    reporter: RawUser | null;
    created: string;
    resolutiondate: string | null;
    resolution: { name: string } | null;
    components: Array<{ id: string; name: string }>;
    comment?: { total: number; comments: RawComment[] };
  };
  changelog?: { total: number; histories: RawHistory[] };
}

export interface Issue {
  key: string;
  created: number;
  /** Summary and description as they were when the issue was filed (undone via the changelog). */
  summary: string;
  description: string;
  reporter: string | null;
  /** Final state, used only for the oracle and for baseline A's components. */
  assignee: string | null;
  resolution: string | null;
  components: string[];
  /** Assignee history: who was assigned from `from` on. First entry starts at `created`. */
  assigneeSpans: Array<{ from: number; who: string | null }>;
  /** Resolution set (true) or cleared (false) at `at`. */
  resolutionEvents: Array<{ at: number; resolved: boolean }>;
  /** Non-bot comments, oldest first. */
  comments: Array<{ author: string; at: number }>;
  /** Every instant the issue's `updated` field moved (changelog entries and all comments, bots included), sorted. */
  updates: number[];
}

export interface ProjectData {
  key: string;
  issues: Issue[];
  projectLead: string | null;
  /** component id -> lead key, only components that have a lead. */
  componentLeads: Map<string, string>;
  bots: Set<string>;
  fetchedAt: string | null;
  rawTotal: number;
}

/** Jira timestamps look like 2025-06-01T07:59:52.959+0000; make them strict ISO first. */
export function parseJiraDate(s: string): number {
  const t = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(t)) throw new Error(`bad date ${s}`);
  return t;
}

/**
 * Automation accounts (CI, GitHub/Gerrit mirrors). Atlassian Cloud marks these as
 * app accounts and the product never asks them; Apache Jira has no such flag, so
 * we match the well-known ones by name.
 */
const BOT_RE = /\bbot\b|^hudson$|jenkins|^hadoopqa$|^genericqa$|^hiveqa$|^asf ?git(hub)?\b|^jira$|^jiraadmin$|automation|^flinkbot$|^githubbot$|^jirabot$/i;
export function isBot(u: RawUser | null | undefined): boolean {
  if (!u) return false;
  return [u.key, u.name, u.displayName].some((s) => !!s && BOT_RE.test(s));
}

function readGz<T>(file: string): T {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")) as T;
}

export function loadProject(key: string): ProjectData {
  const dir = path.join(RAW_DIR, key);
  const manifestFile = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestFile)) throw new Error(`no cached data for ${key}: run "node eval/fetch.ts" first`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { pages: string[]; fetchedAt?: string; total: number };

  const project = readGz<{ lead?: RawUser }>(path.join(dir, "project.json.gz"));
  const components = readGz<Array<{ id: string; lead?: RawUser }>>(path.join(dir, "components.json.gz"));
  const componentLeads = new Map<string, string>();
  for (const c of components) if (c.lead?.key) componentLeads.set(c.id, c.lead.key);

  const bots = new Set<string>();
  const byKey = new Map<string, Issue>();
  for (const page of manifest.pages) {
    const data = readGz<{ issues: RawIssue[] }>(path.join(dir, page));
    for (const raw of data.issues) {
      if (byKey.has(raw.key)) continue; // pages can overlap if the result set shifted between requests
      byKey.set(raw.key, normalize(raw, dir, bots));
    }
  }
  const issues = [...byKey.values()].sort((a, b) => a.created - b.created || a.key.localeCompare(b.key));
  // Changelog assignee values are bare user keys; drop the bots found anywhere in the project.
  for (const issue of issues) for (const s of issue.assigneeSpans) if (s.who && bots.has(s.who)) s.who = null;
  return {
    key,
    issues,
    projectLead: project.lead?.key ?? null,
    componentLeads,
    bots,
    fetchedAt: manifest.fetchedAt ?? null,
    rawTotal: manifest.total,
  };
}

function normalize(raw: RawIssue, dir: string, bots: Set<string>): Issue {
  const f = raw.fields;
  const created = parseJiraDate(f.created);
  const userKey = (u: RawUser | null | undefined): string | null => {
    if (!u?.key) return null;
    if (isBot(u)) {
      bots.add(u.key);
      return null;
    }
    return u.key;
  };

  let histories = raw.changelog?.histories ?? [];
  if (raw.changelog && raw.changelog.total > histories.length) {
    const file = path.join(dir, `changelog-${raw.key}.json.gz`);
    if (fs.existsSync(file)) histories = readGz<RawIssue>(file).changelog?.histories ?? histories;
  }
  histories = [...histories].sort((a, b) => parseJiraDate(a.created) - parseJiraDate(b.created));

  let summary = f.summary ?? "";
  let description = f.description ?? "";
  let sawSummary = false;
  let sawDescription = false;
  let initialAssignee: string | null | undefined;
  const assigneeChanges: Array<{ from: number; who: string | null }> = [];
  const resolutionEvents: Issue["resolutionEvents"] = [];
  for (const h of histories) {
    const at = parseJiraDate(h.created);
    for (const it of h.items) {
      if (it.field === "summary" && !sawSummary) {
        sawSummary = true;
        summary = it.fromString ?? "";
      } else if (it.field === "description" && !sawDescription) {
        sawDescription = true;
        description = it.fromString ?? "";
      } else if (it.field === "assignee") {
        if (initialAssignee === undefined) initialAssignee = it.from;
        assigneeChanges.push({ from: at, who: it.to });
      } else if (it.field === "resolution") {
        resolutionEvents.push({ at, resolved: it.to !== null });
      }
    }
  }
  const finalAssignee = userKey(f.assignee);
  const assigneeSpans = [{ from: created, who: initialAssignee === undefined ? finalAssignee : initialAssignee }, ...assigneeChanges];
  // Issues imported from other trackers can be resolved without a changelog entry.
  if (resolutionEvents.length === 0 && f.resolution && f.resolutiondate) {
    resolutionEvents.push({ at: parseJiraDate(f.resolutiondate), resolved: true });
  }

  let rawComments = f.comment?.comments ?? [];
  if (f.comment && f.comment.total > rawComments.length) {
    const file = path.join(dir, `comments-${raw.key}.json.gz`);
    if (fs.existsSync(file)) rawComments = readGz<{ comments: RawComment[] }>(file).comments;
  }
  const comments: Issue["comments"] = [];
  const updates = histories.map((h) => parseJiraDate(h.created));
  for (const c of rawComments) {
    const at = parseJiraDate(c.created);
    updates.push(at);
    const author = userKey(c.author);
    if (author) comments.push({ author, at });
  }
  comments.sort((a, b) => a.at - b.at);
  updates.sort((a, b) => a - b);

  return {
    key: raw.key,
    created,
    summary,
    description,
    reporter: userKey(f.reporter),
    assignee: finalAssignee,
    resolution: f.resolution?.name ?? null,
    components: (f.components ?? []).map((c) => c.id),
    assigneeSpans,
    resolutionEvents,
    comments,
    updates,
  };
}

/** The issue's `updated` timestamp as it read at instant t (last change strictly before t). */
export function updatedAt(issue: Issue, t: number): number {
  let last = issue.created;
  for (const u of issue.updates) {
    if (u < t) last = u;
    else break;
  }
  return last;
}

/** Who was assigned at instant t (strictly before t), and since when. */
export function assigneeAt(issue: Issue, t: number): { who: string | null; since: number } {
  let cur = issue.assigneeSpans[0];
  for (const s of issue.assigneeSpans) {
    if (s.from < t) cur = s;
    else break;
  }
  return { who: cur.who, since: cur.from };
}

/** Whether the issue was resolved at instant t, and if so when it was (last) resolved and by whom. */
export function resolutionAt(issue: Issue, t: number): { resolved: false } | { resolved: true; at: number; resolver: string | null } {
  let state: { resolved: boolean; at: number } = { resolved: false, at: issue.created };
  for (const e of issue.resolutionEvents) {
    if (e.at < t) state = e;
    else break;
  }
  if (!state.resolved) return { resolved: false };
  // The resolver is whoever was assigned when the resolution was set (same-instant changes included).
  return { resolved: true, at: state.at, resolver: assigneeAt(issue, state.at + 1).who };
}
