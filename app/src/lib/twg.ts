import api from "@forge/api";
import type { Role, Touch } from "../core/expertise";

// Teamwork Graph reads (Preview). Curated queries only; every call runs as the
// person who asked, so the graph only ever returns what that person can see.
// Failures and empty results are reported, never papered over: callers fall back
// to the Jira/Confluence REST view and label the evidence accordingly.

export interface TwgResult<T> {
  ok: boolean;
  data: T;
  note?: string;
}

const userAri = (accountId: string) => `ari:cloud:identity::user/${accountId}`;
export const accountIdFromAri = (ari: string | undefined): string | undefined => {
  if (!ari) return undefined;
  const m = /user\/([^/]+)$/.exec(ari);
  return m ? m[1] : undefined;
};

async function call<T>(query: string, variables: Record<string, unknown>, operationName: string, asUserId?: string): Promise<TwgResult<T | undefined>> {
  try {
    const client = asUserId ? api.asUser(asUserId) : api.asUser();
    const res = await client.requestTeamworkGraph(query, variables, operationName);
    if (!res.ok) return { ok: false, data: undefined, note: `HTTP ${res.status}` };
    const body = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> };
    if (body.errors?.length) return { ok: false, data: body.data, note: body.errors.map((e) => e.message).join("; ").slice(0, 200) };
    return { ok: true, data: body.data };
  } catch (e) {
    return { ok: false, data: undefined, note: (e as Error).message.slice(0, 200) };
  }
}

type Conn<N> = { edges?: Array<{ node?: N | null } | null> | null };
type UserNode = { __typename?: string; id?: string; accountId?: string; name?: string; displayName?: string };

function users(conn: Conn<UserNode> | undefined): Array<{ accountId: string; displayName?: string }> {
  const out: Array<{ accountId: string; displayName?: string }> = [];
  for (const e of conn?.edges ?? []) {
    const n = e?.node;
    const id = n?.accountId ?? accountIdFromAri(n?.id);
    if (id) out.push({ accountId: id, displayName: n?.name ?? n?.displayName });
  }
  return out;
}

const USER_FIELDS = `__typename ... on AtlassianUser { id name }`;

/** Creator, owners and contributors of a Confluence page, as roles for expert ranking. */
export async function pagePeople(pageAri: string, asUserId?: string): Promise<TwgResult<Touch[]>> {
  const query = `query askedanswered_pagePeople($id: ID!) {
    creator: confluencePageCreator(id: $id, first: 1) { edges { node { ${USER_FIELDS} } } }
    owners: confluencePageOwners(id: $id, first: 10) { edges { node { ${USER_FIELDS} } } }
    contributors: confluencePageContributors(id: $id, first: 25) { edges { node { ${USER_FIELDS} } } }
  }`;
  const r = await call<{ creator?: Conn<UserNode>; owners?: Conn<UserNode>; contributors?: Conn<UserNode> }>(query, { id: pageAri }, "askedanswered_pagePeople", asUserId);
  const touches: Touch[] = [];
  const add = (list: Array<{ accountId: string; displayName?: string }>, role: Role) =>
    list.forEach((u) => touches.push({ accountId: u.accountId, displayName: u.displayName, role }));
  add(users(r.data?.creator), "author");
  add(users(r.data?.owners), "owner");
  add(users(r.data?.contributors), "editor");
  return { ok: r.ok && touches.length > 0, data: touches, note: r.ok ? (touches.length ? undefined : "empty") : r.note };
}

type CommentNode = { __typename?: string; createdAt?: string; created?: string; author?: UserNode; creator?: UserNode };

/** People who commented on a work item in the last year. */
export async function workItemCommenters(issueAri: string, asUserId?: string): Promise<TwgResult<Touch[]>> {
  const query = `query askedanswered_itemComments($id: ID!) {
    comments: jiraWorkItemComments(id: $id, since: "P365D", first: 25) {
      edges { node { __typename ... on JiraWorkItemComment { createdAt author { ${USER_FIELDS} } } } }
    }
  }`;
  const r = await call<{ comments?: Conn<CommentNode> }>(query, { id: issueAri }, "askedanswered_itemComments", asUserId);
  const touches: Touch[] = [];
  for (const e of r.data?.comments?.edges ?? []) {
    if (!e?.node) continue;
    const a = e.node?.author ?? e.node?.creator;
    const id = a?.accountId ?? accountIdFromAri(a?.id);
    if (id) touches.push({ accountId: id, displayName: a?.name ?? a?.displayName, role: "commenter", at: e.node?.createdAt ?? e.node?.created });
  }
  return { ok: r.ok && touches.length > 0, data: touches, note: r.ok ? (touches.length ? undefined : "empty") : r.note };
}

type TeamNode = { __typename?: string; id?: string; displayName?: string; name?: string };

/** Teams a person belongs to (shown next to a routed expert, and used when nobody qualifies). */
export async function teamsOf(accountId: string, asUserId?: string): Promise<TwgResult<Array<{ id: string; name: string }>>> {
  const query = `query askedanswered_userTeams($userId: ID!) {
    teams: atlassianUserInTeams(userId: $userId, first: 5) { edges { node { __typename ... on AtlassianTeam { id displayName } } } }
  }`;
  const r = await call<{ teams?: Conn<TeamNode> }>(query, { userId: userAri(accountId) }, "askedanswered_userTeams", asUserId);
  const out = (r.data?.teams?.edges ?? [])
    .map((e) => ({ id: e?.node?.id ?? "", name: e?.node?.displayName ?? e?.node?.name ?? "" }))
    .filter((t) => t.id && t.name);
  return { ok: r.ok, data: out, note: r.note };
}

export const pageAri = (cloudId: string, pageId: string) => `ari:cloud:confluence:${cloudId}:page/${pageId}`;
export const issueAri = (cloudId: string, issueId: string) => `ari:cloud:jira:${cloudId}:issue/${issueId}`;
