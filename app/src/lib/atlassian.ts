import api, { route } from "@forge/api";
import { type AdfNode, stripHtml, toPlain } from "./adf";

// Thin REST helpers. Everything runs as the app; anything shown to a person is
// filtered through that person's own permissions first (see canSee* below).

export class HttpError extends Error {
  constructor(
    public status: number,
    public body: string,
    where: string,
  ) {
    super(`${where} → HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

async function json<T>(res: { ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<unknown> }, where: string): Promise<T> {
  if (!res.ok) throw new HttpError(res.status, await res.text(), where);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Reads as a person (their own permissions) or, when no person is given, as the app. */
export type As = string | undefined;
const reader = (as: As) => (as ? api.asUser(as) : api.asApp());

// ---------------------------------------------------------------- Jira

export interface JiraUser {
  accountId: string;
  displayName?: string;
  active?: boolean;
  accountType?: string;
}

export interface JiraComment {
  id: string;
  author?: JiraUser;
  body?: unknown;
  created?: string;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    description?: unknown;
    assignee?: JiraUser | null;
    reporter?: JiraUser | null;
    creator?: JiraUser | null;
    status?: { name?: string; statusCategory?: { key?: string } };
    resolution?: { name?: string } | null;
    resolutiondate?: string | null;
    created?: string;
    updated?: string;
    project?: { key?: string; name?: string };
    comment?: { comments?: JiraComment[]; total?: number };
  };
}

export async function getSiteUrl(): Promise<string> {
  const info = await json<{ baseUrl: string }>(await api.asApp().requestJira(route`/rest/api/3/serverInfo`), "serverInfo");
  return info.baseUrl.replace(/\/$/, "");
}

export async function searchIssues(jql: string, fields: string[], maxResults = 25, as?: As): Promise<JiraIssue[]> {
  const res = await reader(as).requestJira(route`/rest/api/3/search/jql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jql, fields, maxResults }),
  });
  const data = await json<{ issues?: JiraIssue[] }>(res, "search/jql");
  return data.issues ?? [];
}

export async function getIssue(key: string, fields = ["summary", "description", "status", "project", "reporter", "assignee"]): Promise<JiraIssue> {
  return json<JiraIssue>(await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=${fields.join(",")}`), `issue ${key}`);
}

export async function getComments(key: string, max = 50): Promise<JiraComment[]> {
  const data = await json<{ comments?: JiraComment[] }>(
    await api.asApp().requestJira(route`/rest/api/3/issue/${key}/comment?maxResults=${max}&orderBy=-created`),
    `comments ${key}`,
  );
  return data.comments ?? [];
}

export async function addComment(key: string, body: AdfNode): Promise<JiraComment> {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ body }),
  });
  return json<JiraComment>(res, `add comment ${key}`);
}

export async function createIssue(input: { projectKey: string; summary: string; description: AdfNode; reporter?: string; labels?: string[] }): Promise<{ id: string; key: string }> {
  const types = await json<{ issueTypes?: Array<{ id: string; name: string; subtask?: boolean }> }>(
    await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${input.projectKey}/issuetypes`),
    "createmeta",
  );
  const list = (types.issueTypes ?? []).filter((t) => !t.subtask);
  const preferred = ["Question", "Task", "Request", "Story"];
  const type = preferred.map((p) => list.find((t) => t.name.toLowerCase() === p.toLowerCase())).find(Boolean) ?? list[0];
  if (!type) throw new Error(`No issue types available in ${input.projectKey}`);
  const fields: Record<string, unknown> = {
    project: { key: input.projectKey },
    issuetype: { id: type.id },
    summary: input.summary.slice(0, 250),
    description: input.description,
    labels: input.labels ?? ["asked-and-answered"],
  };
  const body = JSON.stringify({ fields: input.reporter ? { ...fields, reporter: { accountId: input.reporter } } : fields });
  let res = await api.asApp().requestJira(route`/rest/api/3/issue`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  if (!res.ok && input.reporter) {
    // Reporter may not be settable on this screen; retry without it.
    res = await api.asApp().requestJira(route`/rest/api/3/issue`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  }
  return json<{ id: string; key: string }>(res, "create issue");
}

/** Move a work item to the first transition whose target status is in the Done category. */
export async function transitionToDone(key: string): Promise<boolean> {
  const data = await json<{ transitions?: Array<{ id: string; to?: { statusCategory?: { key?: string } } }> }>(
    await api.asApp().requestJira(route`/rest/api/3/issue/${key}/transitions`),
    "transitions",
  );
  const t = (data.transitions ?? []).find((x) => x.to?.statusCategory?.key === "done");
  if (!t) return false;
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/transitions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transition: { id: t.id } }),
  });
  return res.ok;
}

export async function getUsers(accountIds: string[]): Promise<Map<string, JiraUser>> {
  const out = new Map<string, JiraUser>();
  const ids = Array.from(new Set(accountIds.filter(Boolean)));
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const params = new URLSearchParams({ maxResults: "50" });
    for (const id of chunk) params.append("accountId", id);
    const res = await api.asApp().requestJira(route`/rest/api/3/user/bulk?${params}`);
    if (!res.ok) {
      console.warn(JSON.stringify({ event: "users_lookup_failed", status: res.status }));
      continue;
    }
    const data = (await res.json()) as { values?: JiraUser[] };
    for (const u of data.values ?? []) out.set(u.accountId, u);
  }
  // The bulk endpoint can leave some accounts out (or omit their type), and an app account that is ranked as an
  // expert would be asked like a person: look the stragglers up one by one (bounded).
  const missing = ids.filter((id) => !out.get(id)?.accountType).slice(0, 20);
  for (const id of missing) {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${id}`);
    if (!res.ok) continue;
    const u = (await res.json()) as JiraUser;
    if (u?.accountId) out.set(u.accountId, u);
  }
  return out;
}

export async function listProjects(): Promise<Array<{ key: string; name: string; id: string }>> {
  const data = await json<{ values?: Array<{ key: string; name: string; id: string }> }>(
    await api.asApp().requestJira(route`/rest/api/3/project/search?maxResults=100&orderBy=name`),
    "projects",
  );
  return data.values ?? [];
}

/** Which of these issues (by id) can this person open? Asks Jira as that person; fails closed. */
export async function canSeeIssues(accountId: string, issueIds: string[]): Promise<Set<string>> {
  const ids = issueIds.filter((x) => /^\d+$/.test(x));
  if (ids.length === 0) return new Set();
  try {
    const visible = await searchIssues(`id in (${ids.join(",")})`, ["summary"], ids.length, accountId);
    return new Set(visible.map((i) => i.id));
  } catch (e) {
    console.warn(JSON.stringify({ event: "access_check_failed", kind: "jira", message: (e as Error).message.slice(0, 160) }));
    return new Set();
  }
}

// ---------------------------------------------------------------- Confluence

export interface PageHit {
  id: string;
  title: string;
  excerpt: string;
  url: string;
  lastModified?: string;
  spaceKey?: string;
  createdBy?: JiraUser;
  createdAt?: string;
  lastModifiedBy?: JiraUser;
}

type CqlResult = {
  content?: {
    id: string;
    type: string;
    title: string;
    _links?: { webui?: string };
    space?: { key?: string };
    history?: { createdBy?: JiraUser; createdDate?: string; lastUpdated?: { by?: JiraUser; when?: string } };
  };
  title?: string;
  excerpt?: string;
  url?: string;
  lastModified?: string;
};

export async function searchPages(cql: string, limit = 10, as?: As): Promise<PageHit[]> {
  const params = new URLSearchParams({
    cql,
    limit: String(limit),
    expand: "content.history,content.history.lastUpdated,content.space",
  });
  const res = await reader(as).requestConfluence(route`/wiki/rest/api/search?${params}`);
  const data = await json<{ results?: CqlResult[]; _links?: { base?: string } }>(res, "cql search");
  const base = data._links?.base ?? "";
  return (data.results ?? [])
    .filter((r) => r.content?.id && (r.content.type === "page" || r.content.type === "blogpost"))
    .map((r) => ({
      id: r.content!.id,
      title: r.content!.title ?? r.title ?? "",
      excerpt: stripHtml(r.excerpt ?? ""),
      url: `${base}${r.content!._links?.webui ?? r.url ?? ""}`,
      lastModified: r.lastModified ?? r.content!.history?.lastUpdated?.when,
      spaceKey: r.content!.space?.key,
      createdBy: r.content!.history?.createdBy,
      createdAt: r.content!.history?.createdDate,
      lastModifiedBy: r.content!.history?.lastUpdated?.by,
    }));
}

export async function getPageText(id: string, maxChars = 6000, as?: As): Promise<string> {
  const res = await reader(as).requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage`);
  if (!res.ok) return "";
  const data = (await res.json()) as { body?: { storage?: { value?: string } } };
  return stripHtml(data.body?.storage?.value ?? "").slice(0, maxChars);
}

export async function listSpaces(): Promise<Array<{ id: string; key: string; name: string }>> {
  const data = await json<{ results?: Array<{ id: string; key: string; name: string; type?: string }> }>(
    await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=100&type=global&status=current`),
    "spaces",
  );
  return (data.results ?? []).map((s) => ({ id: s.id, key: s.key, name: s.name }));
}

export async function createSpace(key: string, name: string, description: string): Promise<{ id: string; key: string }> {
  const res = await api.asApp().requestConfluence(route`/wiki/rest/api/space`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, name, description: { plain: { value: description, representation: "plain" } } }),
  });
  const s = await json<{ id: number | string; key: string }>(res, "create space");
  return { id: String(s.id), key: s.key };
}

export async function createPage(input: { spaceId: string; title: string; storage: string; parentId?: string }): Promise<{ id: string; url: string }> {
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      spaceId: input.spaceId,
      status: "current",
      title: input.title,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      body: { representation: "storage", value: input.storage },
    }),
  });
  const p = await json<{ id: string; _links?: { base?: string; webui?: string } }>(res, "create page");
  return { id: p.id, url: `${p._links?.base ?? ""}${p._links?.webui ?? ""}` };
}

export async function updatePage(id: string, title: string, storage: string): Promise<void> {
  const cur = await json<{ version?: { number?: number } }>(await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${id}`), "get page");
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, status: "current", title, body: { representation: "storage", value: storage }, version: { number: (cur.version?.number ?? 1) + 1 } }),
  });
  await json(res, "update page");
}

export async function addLabels(pageId: string, labels: string[]): Promise<void> {
  await api.asApp().requestConfluence(route`/wiki/rest/api/content/${pageId}/label`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(labels.map((name) => ({ prefix: "global", name }))),
  });
}

export async function deletePage(pageId: string): Promise<void> {
  await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, { method: "DELETE" });
}

/** Can this person read this page? Asks Confluence as that person; fails closed. */
export async function canSeePage(accountId: string, pageId: string): Promise<boolean> {
  try {
    const res = await api.asUser(accountId).requestConfluence(route`/wiki/api/v2/pages/${pageId}`);
    return res.ok;
  } catch (e) {
    console.warn(JSON.stringify({ event: "access_check_failed", kind: "confluence", message: (e as Error).message.slice(0, 160) }));
    return false;
  }
}

export function commentText(c: JiraComment): string {
  return toPlain(c.body).trim();
}

/** Escape a phrase for use inside a CQL/JQL double-quoted string. */
export function quoteTerm(s: string): string {
  return s.replace(/["\\]/g, " ").trim();
}

/** Issue ids for keys (as the app), so permission checks can run in one call. */
export async function idsForKeys(keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = Array.from(new Set(keys.filter((k) => /^[A-Z][A-Z0-9_]+-\d+$/i.test(k))));
  for (let i = 0; i < uniq.length; i += 50) {
    const chunk = uniq.slice(i, i + 50);
    const issues = await searchIssues(`key in (${chunk.map((k) => `"${quoteTerm(k)}"`).join(",")})`, ["summary"], 50).catch(() => []);
    for (const it of issues) out.set(it.key, it.id);
  }
  return out;
}

/** Can this person open these work items (by key)? Asks Jira as that person; fails closed. */
export async function canSeeKeys(accountId: string, keys: string[]): Promise<Set<string>> {
  const uniq = Array.from(new Set(keys.filter((k) => /^[A-Z][A-Z0-9_]+-\d+$/i.test(k))));
  if (uniq.length === 0) return new Set();
  try {
    const visible = await searchIssues(`key in (${uniq.map((k) => `"${quoteTerm(k)}"`).join(",")})`, ["summary"], uniq.length, accountId);
    return new Set(visible.map((i) => i.key));
  } catch (e) {
    console.warn(JSON.stringify({ event: "access_check_failed", kind: "jira", message: (e as Error).message.slice(0, 160) }));
    return new Set();
  }
}

/** Jira site administrators (global ADMINISTER). Fails closed. Uses the caller's own permissions when there is a user context. */
export async function isSiteAdmin(accountId: string, asCaller = true): Promise<boolean> {
  if (asCaller) {
    try {
      const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
      if (res.ok) {
        const data = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
        return data.permissions?.ADMINISTER?.havePermission === true;
      }
      console.warn(`isSiteAdmin: mypermissions HTTP ${res.status}`);
    } catch (e) {
      console.warn(`isSiteAdmin: mypermissions failed: ${(e as Error).message}`);
    }
  }
  try {
    const res = await api.asUser(accountId).requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
    if (!res.ok) return false;
    const data = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
    return data.permissions?.ADMINISTER?.havePermission === true;
  } catch {
    return false;
  }
}

/**
 * Can this colleague open this work item? First asks Jira as that person (offline impersonation);
 * if impersonation is unavailable for them, falls back to "can be assigned to it", which implies browse
 * permission (a stricter test, so it can only err on the side of not asking). Fails closed.
 */
export async function canOpenIssue(accountId: string, issueKey: string): Promise<boolean> {
  try {
    const res = await api.asUser(accountId).requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
    if (res.ok) return true;
    if (res.status === 403 || res.status === 404) return false;
  } catch {
    // impersonation not available for this person; try the app-side check below
  }
  try {
    const params = new URLSearchParams({ issueKey, accountId, maxResults: "5" });
    const res = await api.asApp().requestJira(route`/rest/api/3/user/assignable/search?${params}`);
    if (!res.ok) {
      console.warn(JSON.stringify({ event: "access_check_failed", kind: "assignable", status: res.status }));
      return false;
    }
    const users = (await res.json()) as JiraUser[];
    return users.some((u) => u.accountId === accountId);
  } catch (e) {
    console.warn(JSON.stringify({ event: "access_check_failed", kind: "assignable", message: (e as Error).message.slice(0, 120) }));
    return false;
  }
}
