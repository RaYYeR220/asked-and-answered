// Backend for the UI Kit surfaces (issue panel, global page, Confluence byline).

import Resolver from "@forge/resolver";
import api, { route } from "@forge/api";
import { kvs } from "@forge/kvs";
import { relativeAge } from "./core/expertise";
import { tokenize } from "./core/text";
import * as A from "./lib/atlassian";
import { doc, para, text } from "./lib/adf";
import { type AnswerRow, type AskRow, type EventRow, num, q, type QuestionRow, run } from "./lib/db";
import { asksOf, captureAnswer, createQuestion, escalateToPerson, eventsOf, getAnswer, getQuestion, notMe } from "./lib/pipeline";
import { getSettings, saveSettings } from "./lib/settings";
import { enqueueRun } from "./lib/queue";

const resolver = new Resolver();

type Ctx = { accountId?: string; cloudId?: string; extension?: Record<string, any> };
const me = (ctx: Ctx) => {
  if (!ctx.accountId) throw new Error("Sign in to use Asked & Answered.");
  return ctx.accountId;
};
async function requireAdmin(ctx: Ctx): Promise<string> {
  const id = me(ctx);
  if (!(await A.isSiteAdmin(id))) throw new Error("Only site admins can change Asked & Answered settings or sample data.");
  return id;
}

/** Can this person see the question: they asked it, were asked it, or can open its work item. */
async function canView(question: QuestionRow, viewer: string): Promise<boolean> {
  if (question.asker === viewer) return true;
  if ((await asksOf(question.id)).some((a) => a.expert === viewer)) return true;
  if (!question.issue_key) return false;
  return (await A.canSeeKeys(viewer, [question.issue_key]).catch(() => new Set<string>())).has(question.issue_key);
}

const iso = (ms: number | null | undefined) => (ms ? new Date(num(ms)).toISOString() : null);

async function hydrate(question: QuestionRow) {
  const [events, asks, answer] = await Promise.all([
    eventsOf(question.id),
    asksOf(question.id),
    question.answer_id ? getAnswer(question.answer_id) : Promise.resolve(undefined),
  ]);
  return {
    id: question.id,
    text: question.text,
    asker: question.asker,
    channel: question.channel,
    status: question.status,
    progress: question.progress,
    issueKey: question.issue_key,
    createdAt: iso(question.created_at),
    resolvedAt: iso(question.resolved_at),
    version: num(question.version),
    events: events.map((e: EventRow) => ({ kind: e.kind, at: iso(e.at), detail: safe(e.detail) })),
    asks: asks.map((a: AskRow) => ({
      expert: a.expert,
      expertName: a.expert_name,
      status: a.status,
      askedAt: iso(a.asked_at),
      respondedAt: iso(a.responded_at),
      why: (safe(a.reasons) as { reasons?: string[] } | undefined)?.reasons ?? [],
      backups: (safe(a.reasons) as { backups?: unknown[] } | undefined)?.backups ?? [],
    })),
    answer: answer
      ? {
          id: answer.id,
          text: answer.answer_text,
          by: answer.answered_by,
          byName: answer.answered_by_name,
          origin: answer.origin,
          pageUrl: answer.page_url,
          sources: safe(answer.sources) ?? [],
          verifiedAt: iso(answer.verified_at),
        }
      : null,
  };
}

function safe(s: string | null | undefined): any {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ issue panel

resolver.define("panel", async ({ context }) => {
  const viewer = me(context as Ctx);
  const issueKey = String((context as Ctx).extension?.issue?.key ?? "");
  if (!issueKey || !(await A.canSeeKeys(viewer, [issueKey])).has(issueKey)) return { me: viewer, issueKey, questions: [] };
  const rows = await q<QuestionRow>("SELECT * FROM questions WHERE issue_key = ? OR context_key = ? ORDER BY created_at DESC LIMIT 5", issueKey, issueKey);
  return { me: (context as Ctx).accountId, issueKey, questions: await Promise.all(rows.map(hydrate)) };
});

resolver.define("ask", async ({ payload, context }) => {
  const ctx = context as Ctx;
  const text = String(payload.text ?? "").trim();
  if (text.length < 8) return { error: "Write the question in a sentence." };
  // From the issue panel the work item comes from the product context; from the global page there is none.
  const issueKey = ctx.extension?.issue?.key ? String(ctx.extension.issue.key) : undefined;
  const question = await createQuestion({ text, asker: me(ctx), channel: "panel", issueKey, cloudId: ctx.cloudId });
  await enqueueRun(question.id, ctx.cloudId, me(ctx));
  return { id: question.id };
});

resolver.define("answer", async ({ payload, context }) => {
  const by = me(context as Ctx);
  const question = await getQuestion(String(payload.questionId));
  const textValue = String(payload.text ?? "").trim();
  if (!question || question.status !== "asking" || !textValue) return { error: "This question is not waiting for an answer." };
  const pending = (await asksOf(question.id)).filter((a) => a.status === "pending");
  // The person asked can always answer; anyone else needs to be able to open the work item (as they would to comment).
  if (!pending.some((a) => a.expert === by) && !(await canView(question, by))) return { error: "You can't answer a question on a work item you can't open." };
  for (const a of pending) await run("UPDATE asks SET status = ?, responded_at = ? WHERE id = ?", a.expert === by ? "answered" : "superseded", Date.now(), a.id);
  const saved = await captureAnswer(question, { text: textValue, by, wasAsked: pending.some((a) => a.expert === by) }, await getSettings());
  return { ok: Boolean(saved), pageUrl: saved?.page_url ?? null };
});

resolver.define("escalate", async ({ payload, context }) => {
  const question = await getQuestion(String(payload.questionId));
  if (!question || question.asker !== me(context as Ctx)) return { error: "Only the person who asked can escalate." };
  const q2 = await escalateToPerson(question.id, (context as Ctx).cloudId);
  return { status: q2?.status };
});

resolver.define("notMe", async ({ payload, context }) => {
  const q2 = await notMe(String(payload.questionId), me(context as Ctx), payload.suggested ? String(payload.suggested) : undefined);
  return { status: q2?.status };
});

// ------------------------------------------------------------------ global page

resolver.define("overview", async ({ context }) => {
  const viewer = (context as Ctx).accountId;
  const site = await A.getSiteUrl().catch(() => "");
  const [counts, recent, answers, load, mine, lat] = await Promise.all([
    q<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM questions GROUP BY status"),
    q<QuestionRow>("SELECT * FROM questions ORDER BY created_at DESC LIMIT 25"),
    q<AnswerRow>("SELECT * FROM answers WHERE origin = 'person' ORDER BY created_at DESC LIMIT 50"),
    q<{ expert: string; expert_name: string | null; total: number; answered: number; pending: number }>(
      `SELECT expert, MAX(expert_name) AS expert_name, COUNT(*) AS total,
              SUM(CASE WHEN status = 'answered' THEN 1 ELSE 0 END) AS answered,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
       FROM asks WHERE asked_at > ? GROUP BY expert ORDER BY total DESC LIMIT 10`,
      Date.now() - 30 * 86_400_000,
    ),
    viewer
      ? q<AskRow & { text: string; issue_key: string | null }>(
          `SELECT a.*, q.text, q.issue_key FROM asks a JOIN questions q ON q.id = a.question_id WHERE a.expert = ? AND a.status = 'pending' ORDER BY a.asked_at DESC LIMIT 10`,
          viewer,
        )
      : Promise.resolve([]),
    q<{ ms: number }>("SELECT resolved_at - created_at AS ms FROM questions WHERE status = 'answered_person' AND resolved_at IS NOT NULL ORDER BY ms LIMIT 500"),
  ]);
  // Show question texts and answers only where the viewer asked, was asked, or can open the work item.
  const viewerId = viewer ?? "";
  const keys = [...recent.map((r) => r.issue_key), ...answers.map((a) => a.question_id)].filter(Boolean) as string[];
  const answerHome = new Map<string, string | null>();
  for (const a of answers) if (a.question_id) answerHome.set(a.id, (await getQuestion(a.question_id))?.issue_key ?? null);
  const visibleKeys = viewerId
    ? await A.canSeeKeys(viewerId, [...recent.map((r) => r.issue_key ?? ""), ...Array.from(answerHome.values()).map((k) => k ?? "")].filter(Boolean)).catch(() => new Set<string>())
    : new Set<string>();
  void keys;
  const askedOf = viewerId ? new Set((await q<{ question_id: string }>("SELECT question_id FROM asks WHERE expert = ?", viewerId)).map((r) => r.question_id)) : new Set<string>();
  const recentVisible = recent.filter((r) => r.asker === viewerId || askedOf.has(r.id) || (r.issue_key && visibleKeys.has(r.issue_key)));
  const answersVisible = answers.filter((a) => {
    const home = answerHome.get(a.id);
    return a.answered_by === viewerId || (home && visibleKeys.has(home));
  });
  const by = Object.fromEntries(counts.map((c) => [c.status, num(c.n)]));
  const reuseTotal = answersVisible.reduce((s, a) => s + num(a.reuse_count), 0) + (by.answered_reuse ?? 0) * 0;
  const latencies = lat.map((r) => num(r.ms)).filter((x) => x > 0);
  const median = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null;

  // Topics people keep asking humans about: frequent terms in person-answered questions.
  const freq = new Map<string, { n: number; example: string }>();
  for (const a of answersVisible) {
    for (const t of new Set(tokenize(a.question_text))) {
      if (t.length < 4) continue;
      const cur = freq.get(t) ?? { n: 0, example: a.question_text };
      cur.n++;
      freq.set(t, cur);
    }
  }
  const gaps = Array.from(freq.entries())
    .filter(([, v]) => v.n >= 2)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 6)
    .map(([term, v]) => ({ term, count: v.n, example: v.example }));

  const now = new Date();
  return {
    site,
    viewer,
    totals: {
      asked: Object.entries(by).filter(([s]) => !["cancelled", "failed"].includes(s)).reduce((s, [, n]) => s + n, 0),
      fromDocs: by.answered_docs ?? 0,
      reused: by.answered_reuse ?? 0,
      byPeople: by.answered_person ?? 0,
      waiting: by.asking ?? 0,
      unanswered: by.unanswered ?? 0,
      searching: by.searching ?? 0,
      interruptionsAvoided: (by.answered_docs ?? 0) + (by.answered_reuse ?? 0),
      medianPersonAnswerMs: median,
      waitAvoidedMs: median ? median * (by.answered_reuse ?? 0) : null,
      reuseOfCaptured: reuseTotal,
    },
    recent: recentVisible.map((r) => ({
      id: r.id,
      text: r.text,
      status: r.status,
      channel: r.channel,
      issueKey: r.issue_key,
      link: r.issue_key ? `${site}/browse/${r.issue_key}` : null,
      when: relativeAge(new Date(num(r.created_at)).toISOString(), now),
      isDemo: num(r.is_demo) === 1,
    })),
    answers: answersVisible.map((a) => ({
      id: a.id,
      question: a.question_text,
      answer: a.answer_text,
      by: a.answered_by_name,
      byId: a.answered_by,
      pageUrl: a.page_url,
      reuse: num(a.reuse_count),
      verified: relativeAge(new Date(num(a.verified_at)).toISOString(), now),
      due: a.verify_due_at ? num(a.verify_due_at) < Date.now() : false,
    })),
    experts: load.map((l) => ({ accountId: l.expert, name: l.expert_name, total: num(l.total), answered: num(l.answered), pending: num(l.pending) })),
    gaps,
    waitingOnMe: mine.map((m) => ({
      questionId: m.question_id,
      text: m.text,
      issueKey: m.issue_key,
      link: m.issue_key ? `${site}/browse/${m.issue_key}` : null,
      when: relativeAge(new Date(num(m.asked_at)).toISOString(), now),
    })),
  };
});

resolver.define("question", async ({ payload, context }) => {
  const question = await getQuestion(String(payload.id));
  if (!question || !(await canView(question, me(context as Ctx)))) return null;
  return hydrate(question);
});

// ------------------------------------------------------------------ settings

resolver.define("settings", async ({ context }) => {
  const isAdmin = await A.isSiteAdmin(me(context as Ctx)).catch(() => false);
  const [settings, projects, spaces, demo] = await Promise.all([
    getSettings(),
    A.listProjects().catch(() => []),
    A.listSpaces().catch(() => []),
    kvs.get<DemoState>("demo"),
  ]);
  return { settings, projects, spaces, demo: demo ?? null, isAdmin };
});

resolver.define("saveSettings", async ({ payload, context }) => {
  await requireAdmin(context as Ctx);
  const patch = payload as Record<string, unknown>;
  return saveSettings({
    questionsProjectKey: typeof patch.questionsProjectKey === "string" ? patch.questionsProjectKey : undefined,
    answersSpaceId: typeof patch.answersSpaceId === "string" ? patch.answersSpaceId : undefined,
    answersSpaceKey: typeof patch.answersSpaceKey === "string" ? patch.answersSpaceKey : undefined,
    loadCap: Number(patch.loadCap),
    askTimeoutHours: Number(patch.askTimeoutHours),
    verifyAfterDays: Number(patch.verifyAfterDays),
    useLlm: patch.useLlm !== false,
    maxAsks: Number(patch.maxAsks),
  });
});

// ------------------------------------------------------------------ Confluence byline

resolver.define("answerForPage", async ({ payload, context }) => {
  const pageId = String(payload.pageId ?? (context as Ctx).extension?.content?.id ?? "");
  // A reuse adds its own row pointing at the same page: the byline describes the captured answer (who answered, how
  // often it was reused), so prefer the person's row.
  const rows = await q<AnswerRow>("SELECT * FROM answers WHERE page_id = ? ORDER BY created_at DESC LIMIT 20", pageId);
  const a = rows.find((r) => r.origin === "person") ?? rows[0];
  if (!a) return null;
  const now = new Date();
  return {
    id: a.id,
    by: a.answered_by_name,
    byId: a.answered_by,
    verified: relativeAge(new Date(num(a.verified_at)).toISOString(), now),
    due: a.verify_due_at ? num(a.verify_due_at) < Date.now() : false,
    reuse: num(a.reuse_count),
    canConfirm: (context as Ctx).accountId === a.answered_by,
  };
});

resolver.define("stillTrue", async ({ payload, context }) => {
  const a = await getAnswer(String(payload.answerId));
  if (!a || a.answered_by !== (context as Ctx).accountId) return { error: "Only the person who answered can re-confirm." };
  const settings = await getSettings();
  const t = Date.now();
  await run("UPDATE answers SET verified_at = ?, verify_due_at = ?, verify_requested_at = NULL WHERE id = ?", t, t + settings.verifyAfterDays * 86_400_000, a.id);
  return { ok: true };
});

// ------------------------------------------------------------------ sample data

interface DemoState {
  loadedAt: number;
  projectKey: string;
  issueKeys: string[];
  spaceId?: string;
  spaceKey?: string;
  pageIds: string[];
  people: Array<{ accountId: string; name: string; topic: string }>;
  script: string[];
}

const TOPICS = [
  {
    topic: "SSO",
    items: [
      "SAML SSO: Okta app integration returns invalid audience",
      "Enterprise SSO: map Okta groups to workspace roles",
      "SSO login loop for customers on Azure AD with SCIM provisioning",
    ],
  },
  {
    topic: "data retention",
    items: ["GDPR export misses attachments older than 2 years", "Retention job deletes audit logs before the 400-day policy", "Customer data deletion request takes 31 days, policy says 30"],
  },
  {
    topic: "webhooks",
    items: ["Webhook retries stop after 3 attempts on 429", "Signed webhook payloads: rotate HMAC secret without downtime", "Webhook delivery delays during EU peak hours"],
  },
];

const PAGES = [
  {
    title: "Public API rate limits",
    body: "<p>The public REST API allows <strong>600 requests per minute per API token</strong>, with bursts up to 100 requests per second. Responses above the limit return HTTP 429 with a <code>Retry-After</code> header. Enterprise plans can request 3,000 requests per minute through Support.</p>",
  },
  {
    title: "Release train and code freeze",
    body: "<p>We ship to production every Tuesday and Thursday. Code freeze starts at 12:00 UTC the day before a release; hotfixes need approval from the on-call engineering manager.</p>",
  },
];

resolver.define("loadDemo", async ({ payload, context }) => {
  const viewer = await requireAdmin(context as Ctx);
  const existing = await kvs.get<DemoState>("demo");
  if (existing) return { error: "Sample data is already loaded. Remove it first." };
  const settings = await getSettings();
  const projects = await A.listProjects();
  const projectKey = String(payload.projectKey ?? settings.questionsProjectKey ?? projects[0]?.key ?? "");
  if (!projectKey) return { error: "No Jira space available." };

  // Real people from this site, other than the person loading the sample.
  const res = await api.asApp().requestJira(route`/rest/api/3/user/assignable/search?project=${projectKey}&maxResults=50`);
  // People only: skip service and integration accounts that some sites expose as regular users.
  const looksLikeService = (name = "") => /\bbot\b|-bot\b|bot$|^oneatlassian|automation|integration|^config|^provision|^system|service account/i.test(name);
  const users = ((await res.json()) as A.JiraUser[]).filter(
    (u) => u.accountType === "atlassian" && u.active !== false && u.accountId !== viewer && !looksLikeService(u.displayName) && /\s/.test(u.displayName ?? ""),
  );
  if (users.length < 3) return { error: `Need at least three other people who can be assigned in ${projectKey}.` };
  const people = TOPICS.map((t, i) => ({ accountId: users[i].accountId, name: users[i].displayName ?? "colleague", topic: t.topic }));

  const issueKeys: string[] = [];
  for (const [i, t] of TOPICS.entries()) {
    for (const summary of t.items) {
      const created = await A.createIssue({
        projectKey,
        summary,
        description: doc(para(text(`Sample work item for Asked & Answered (${t.topic}).`))),
        labels: ["asked-and-answered-demo"],
      });
      issueKeys.push(created.key);
      await api.asApp().requestJira(route`/rest/api/3/issue/${created.key}/assignee`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: people[i].accountId }),
      });
      await A.transitionToDone(created.key).catch(() => false);
    }
  }

  let spaceId: string | undefined;
  let spaceKey: string | undefined;
  const pageIds: string[] = [];
  try {
    const spaces = await A.listSpaces();
    const sample = spaces.find((s) => s.key === "AASAMPLE") ?? (await A.createSpace("AASAMPLE", "Engineering handbook (sample)", "Sample pages for trying Asked & Answered."));
    spaceId = sample.id;
    spaceKey = sample.key;
    for (const p of PAGES) {
      try {
        const page = await A.createPage({ spaceId, title: p.title, storage: p.body });
        pageIds.push(page.id);
        await A.addLabels(page.id, ["asked-and-answered-demo"]).catch(() => undefined);
      } catch {
        // Loaded before on this site: reuse the existing page instead of failing on the duplicate title.
        const existing = await A.searchPages(`space = "${A.quoteTerm(spaceKey)}" AND title = "${A.quoteTerm(p.title)}"`, 1).catch(() => []);
        if (existing[0]) pageIds.push(existing[0].id);
      }
    }
  } catch {
    // Confluence may be unavailable on this site; the Jira half of the sample still works.
  }

  const state: DemoState = {
    loadedAt: Date.now(),
    projectKey,
    issueKeys,
    spaceId,
    spaceKey,
    pageIds,
    people,
    script: [
      "What is the rate limit on our public API?",
      `Can we promise Okta SAML SSO with group-to-role mapping to an enterprise customer by March?`,
      `Do we support SSO with Okta groups mapped to roles for enterprise customers?`,
    ],
  };
  await kvs.set("demo", state);
  if (!settings.questionsProjectKey) await saveSettings({ questionsProjectKey: projectKey });
  return state;
});

resolver.define("removeDemo", async ({ context }) => {
  await requireAdmin(context as Ctx);
  const state = await kvs.get<DemoState>("demo");
  // Delete only what this app recorded creating: the sample work items and question work items it opened while the sample was loaded.
  const keys = new Set(state?.issueKeys ?? []);
  for (const r of await q<{ issue_key: string | null }>("SELECT issue_key FROM questions WHERE is_demo = 1 AND created_issue = 1")) if (r.issue_key) keys.add(r.issue_key);
  for (const key of keys) await api.asApp().requestJira(route`/rest/api/3/issue/${key}`, { method: "DELETE" }).catch(() => undefined);
  for (const id of state?.pageIds ?? []) await A.deletePage(id).catch(() => undefined);
  const demoAnswers = await q<AnswerRow>("SELECT * FROM answers WHERE is_demo = 1");
  for (const a of demoAnswers) if (a.page_id) await A.deletePage(a.page_id).catch(() => undefined);
  const ids = (await q<{ id: string }>("SELECT id FROM questions WHERE is_demo = 1")).map((r) => r.id);
  for (const id of ids) {
    await run("DELETE FROM events WHERE question_id = ?", id);
    await run("DELETE FROM asks WHERE question_id = ?", id);
  }
  await run("DELETE FROM answers WHERE is_demo = 1");
  await run("DELETE FROM questions WHERE is_demo = 1");
  await kvs.delete("demo");
  return { removed: { workItems: keys.size, pages: (state?.pageIds.length ?? 0) + demoAnswers.filter((a) => a.page_id).length, questions: ids.length } };
});

export const resolverHandler = resolver.getDefinitions();
