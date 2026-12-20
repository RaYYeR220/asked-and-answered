// Downloads the raw Apache Jira data the evaluation needs and caches it under
// eval/data/raw/<PROJECT>/ (gzipped JSON, exactly as the API returned it).
//
//   node eval/fetch.ts                      # all projects in lib/config.ts
//   node eval/fetch.ts --projects KAFKA     # one project
//   node eval/fetch.ts --refresh            # ignore the cache and download again
//
// Anonymous, read-only, sequential, ~400 ms between requests, backoff on 429/5xx.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { FETCH_FROM, FETCH_TO, JIRA_BASE, PAGE_SIZE, PROJECTS, RAW_DIR, REQUEST_GAP_MS, USER_AGENT } from "./lib/config.ts";

const args = process.argv.slice(2);
const refresh = args.includes("--refresh");
const pIdx = args.indexOf("--projects");
const projects: string[] = pIdx >= 0 ? args[pIdx + 1].split(",").map((s) => s.trim().toUpperCase()) : [...PROJECTS];

const SEARCH_FIELDS = [
  "summary",
  "description",
  "assignee",
  "reporter",
  "created",
  "resolutiondate",
  "resolution",
  "components",
  "comment",
  "status",
  "issuetype",
].join(",");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastRequest = 0;
let requests = 0;

const MAX_ATTEMPTS = 8;

async function getText(url: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const wait = lastRequest + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    requests++;
    let reason: string;
    let retryAfterMs = 0;
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(180_000),
      });
      if (res.ok) return await res.text();
      const body = await res.text().catch(() => "");
      if (res.status !== 429 && res.status < 500) throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 300)}`);
      reason = `HTTP ${res.status}`;
      retryAfterMs = (Number(res.headers.get("retry-after")) || 0) * 1000;
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.startsWith("HTTP ")) throw err; // non-retryable status
      reason = msg; // network error or timeout
    }
    if (attempt >= MAX_ATTEMPTS) throw new Error(`giving up on ${url}: ${reason}`);
    const backoff = Math.max(retryAfterMs, Math.min(60_000, 2_000 * 2 ** (attempt - 1)));
    console.warn(`  retry ${attempt}/${MAX_ATTEMPTS - 1} in ${backoff} ms (${reason})`);
    await sleep(backoff);
  }
}

function save(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync(text));
}

function load<T>(file: string): T {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")) as T;
}

interface SearchPage {
  startAt: number;
  maxResults: number;
  total: number;
  issues: Array<{
    key: string;
    fields: { comment?: { total: number; comments: unknown[] } };
    changelog?: { total: number; histories: unknown[] };
  }>;
}

async function fetchProject(key: string): Promise<void> {
  const dir = path.join(RAW_DIR, key);
  fs.mkdirSync(dir, { recursive: true });
  console.log(`\n== ${key}`);
  const requestsBefore = requests;

  for (const [name, url] of [
    ["project", `${JIRA_BASE}/rest/api/2/project/${key}`],
    ["components", `${JIRA_BASE}/rest/api/2/project/${key}/components`],
  ] as const) {
    const file = path.join(dir, `${name}.json.gz`);
    if (refresh || !fs.existsSync(file)) save(file, await getText(url));
  }

  const jql = `project = ${key} AND created >= "${FETCH_FROM}" AND created < "${FETCH_TO}" ORDER BY created ASC, key ASC`;
  const base = `${JIRA_BASE}/rest/api/2/search?jql=${encodeURIComponent(jql)}&fields=${SEARCH_FIELDS}&expand=changelog&maxResults=${PAGE_SIZE}`;
  let startAt = 0;
  let total = Infinity;
  const pages: string[] = [];
  while (startAt < total) {
    const name = `search-${String(startAt).padStart(6, "0")}.json.gz`;
    const file = path.join(dir, name);
    let page: SearchPage;
    if (!refresh && fs.existsSync(file)) {
      page = load<SearchPage>(file);
    } else {
      const text = await getText(`${base}&startAt=${startAt}`);
      page = JSON.parse(text) as SearchPage;
      save(file, text);
    }
    pages.push(name);
    total = page.total;
    process.stdout.write(`  ${Math.min(startAt + page.issues.length, total)}/${total}\r`);
    if (page.issues.length === 0) break;
    startAt += page.issues.length;

    // Search results normally carry every comment and history entry; fetch the rest if not.
    for (const issue of page.issues) {
      const c = issue.fields.comment;
      if (c && c.total > c.comments.length) {
        const f = path.join(dir, `comments-${issue.key}.json.gz`);
        if (refresh || !fs.existsSync(f)) save(f, await getText(`${JIRA_BASE}/rest/api/2/issue/${issue.key}/comment?maxResults=5000`));
      }
      const h = issue.changelog;
      if (h && h.total > h.histories.length) {
        const f = path.join(dir, `changelog-${issue.key}.json.gz`);
        if (refresh || !fs.existsSync(f)) save(f, await getText(`${JIRA_BASE}/rest/api/2/issue/${issue.key}?fields=summary&expand=changelog`));
      }
    }
  }
  const manifestFile = path.join(dir, "manifest.json");
  const previous = fs.existsSync(manifestFile) ? (JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { fetchedAt?: string }) : {};
  const fetchedAt = requests > requestsBefore || !previous.fetchedAt ? new Date().toISOString() : previous.fetchedAt;
  fs.writeFileSync(
    manifestFile,
    JSON.stringify({ project: key, jql, fields: SEARCH_FIELDS, expand: "changelog", pageSize: PAGE_SIZE, total, pages, fetchedAt }, null, 2),
  );
  console.log(`\n  ${key}: ${total} issues in ${pages.length} pages`);
}

for (const p of projects) await fetchProject(p);
console.log(`\ndone, ${requests} HTTP requests`);
