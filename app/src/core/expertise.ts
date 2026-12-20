// Expert inference: who most likely knows the answer to a question, given the
// work and documents that match it and the people who touched them.
//
// Pure functions, no Forge imports: the same code ranks people inside the app
// and in the offline evaluation (eval/), so the published numbers describe the
// shipped ranking, not a lookalike.

export type Role =
  | "resolver" // closed/fixed the matching work item
  | "assignee" // currently assigned, not (yet) resolved
  | "author" // created the matching page / wrote the captured answer
  | "editor" // edited the matching page
  | "owner" // owns the page or the team space
  | "commenter" // discussed the matching item
  | "reporter"; // filed the matching item

export const DEFAULT_ROLE_WEIGHTS: Record<Role, number> = {
  resolver: 1.0,
  author: 0.9,
  assignee: 0.75,
  owner: 0.6,
  editor: 0.55,
  commenter: 0.45,
  reporter: 0.25,
};

export interface Touch {
  accountId: string;
  displayName?: string;
  role: Role;
  /** When this person touched the item (ISO). Falls back to the item's updatedAt. */
  at?: string;
}

export interface Evidence {
  id: string; // e.g. "SUP-42" or "page:12345"
  kind: "work-item" | "page" | "answer";
  title: string;
  url?: string;
  /** Search relevance, any positive scale. Normalised against the best hit. */
  relevance: number;
  updatedAt?: string;
  touches: Touch[];
  /** Where the evidence came from, shown to users so they can judge it. */
  source: "teamwork-graph" | "jira" | "confluence" | "answers";
}

export interface RankOptions {
  now: Date;
  /** Expertise half-life. Old work still counts, but less. */
  halfLifeDays?: number;
  /** Only the top-N evidence items contribute (keeps prolific people from winning on volume). */
  maxEvidence?: number;
  /** People who must not be asked (the asker, the agent itself). */
  exclude?: Iterable<string>;
  /** Deactivated accounts or people with no recent activity. */
  inactive?: Iterable<string>;
  /** Open asks per person this week. */
  load?: Map<string, number>;
  /** At or above this many open asks a person is skipped unless nobody else qualifies. */
  loadCap?: number;
  roleWeights?: Partial<Record<Role, number>>;
}

export interface Contribution {
  evidenceId: string;
  title: string;
  url?: string;
  kind: Evidence["kind"];
  source: Evidence["source"];
  role: Role;
  at?: string;
  points: number;
}

export interface Candidate {
  accountId: string;
  displayName?: string;
  score: number;
  load: number;
  contributions: Contribution[];
  /** Human-readable, most important first. */
  reasons: string[];
  skipped?: "excluded" | "inactive" | "overloaded";
}

export interface Ranking {
  ranked: Candidate[];
  skipped: Candidate[];
}

const DAY = 86_400_000;

function ageDays(at: string | undefined, now: Date): number | undefined {
  if (!at) return undefined;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return undefined;
  return Math.max(0, (now.getTime() - t) / DAY);
}

/** 1.0 for fresh work, decaying toward a 0.35 floor. */
function recencyFactor(days: number | undefined, halfLife: number): number {
  if (days === undefined) return 0.6;
  return 0.35 + 0.65 * Math.pow(0.5, days / halfLife);
}

export function relativeAge(at: string | undefined, now: Date): string {
  const d = ageDays(at, now);
  if (d === undefined) return "";
  if (d < 1) return "today";
  if (d < 2) return "yesterday";
  if (d < 14) return `${Math.round(d)} days ago`;
  if (d < 60) return `${Math.round(d / 7)} weeks ago`;
  if (d < 730) return `${Math.round(d / 30)} months ago`;
  return `${Math.round(d / 365)} years ago`;
}

const ROLE_VERB: Record<Role, [string, string]> = {
  resolver: ["resolved", "resolved"],
  assignee: ["is working on", "is working on"],
  author: ["wrote", "wrote"],
  editor: ["edited", "edited"],
  owner: ["owns", "owns"],
  commenter: ["discussed", "discussed"],
  reporter: ["reported", "reported"],
};

function describe(c: Candidate, now: Date): string[] {
  const byRole = new Map<Role, Contribution[]>();
  for (const k of c.contributions) {
    const list = byRole.get(k.role) ?? [];
    list.push(k);
    byRole.set(k.role, list);
  }
  const lines: Array<{ points: number; text: string }> = [];
  for (const [role, list] of byRole) {
    list.sort((a, b) => b.points - a.points);
    const top = list[0];
    const when = relativeAge(top.at, now);
    const what = top.kind === "page" ? "page" : top.kind === "answer" ? "answer" : "work item";
    const label = top.kind === "work-item" ? `${top.evidenceId} “${top.title}”` : `“${top.title}”`;
    const verb = ROLE_VERB[role][0];
    const text =
      list.length === 1
        ? `${verb} ${label}${when ? ` (${when})` : ""}`
        : `${verb} ${list.length} related ${what}s, most relevant ${label}${when ? ` (${when})` : ""}`;
    lines.push({ points: list.reduce((s, x) => s + x.points, 0), text });
  }
  lines.sort((a, b) => b.points - a.points);
  return lines.map((l) => l.text);
}

export function rankExperts(evidence: Evidence[], opts: RankOptions): Ranking {
  const now = opts.now;
  const halfLife = opts.halfLifeDays ?? 180;
  const maxEvidence = opts.maxEvidence ?? 30;
  const weights = { ...DEFAULT_ROLE_WEIGHTS, ...(opts.roleWeights ?? {}) };
  const exclude = new Set(opts.exclude ?? []);
  const inactive = new Set(opts.inactive ?? []);
  const load = opts.load ?? new Map<string, number>();
  const loadCap = opts.loadCap ?? 5;

  const top = [...evidence].filter((e) => e.relevance > 0).sort((a, b) => b.relevance - a.relevance).slice(0, maxEvidence);
  const best = top[0]?.relevance ?? 1;

  const people = new Map<string, Candidate>();
  for (const e of top) {
    const rel = e.relevance / best;
    // One person may appear in several roles on the same item: count the strongest
    // role fully and the others at a quarter, so a reporter who also resolved is not double-counted.
    const perPerson = new Map<string, Touch[]>();
    for (const t of e.touches) {
      if (!t.accountId) continue;
      const list = perPerson.get(t.accountId) ?? [];
      list.push(t);
      perPerson.set(t.accountId, list);
    }
    for (const [accountId, all] of perPerson) {
      // At most one touch per role per item (ten comments on one ticket are still one discussion), latest kept.
      const byRole = new Map<Role, Touch>();
      for (const t of all) {
        const prev = byRole.get(t.role);
        if (!prev || Date.parse(t.at ?? "") > Date.parse(prev.at ?? "")) byRole.set(t.role, t);
      }
      const touches = Array.from(byRole.values());
      touches.sort((a, b) => weights[b.role] - weights[a.role]);
      touches.forEach((t, i) => {
        const days = ageDays(t.at ?? e.updatedAt, now);
        const points = rel * weights[t.role] * recencyFactor(days, halfLife) * (i === 0 ? 1 : 0.25);
        let c = people.get(accountId);
        if (!c) {
          c = { accountId, displayName: t.displayName, score: 0, load: load.get(accountId) ?? 0, contributions: [], reasons: [] };
          people.set(accountId, c);
        }
        if (!c.displayName && t.displayName) c.displayName = t.displayName;
        c.score += points;
        c.contributions.push({
          evidenceId: e.id,
          title: e.title,
          url: e.url,
          kind: e.kind,
          source: e.source,
          role: t.role,
          at: t.at ?? e.updatedAt,
          points,
        });
      });
    }
  }

  const ranked: Candidate[] = [];
  const skipped: Candidate[] = [];
  for (const c of people.values()) {
    c.contributions.sort((a, b) => b.points - a.points);
    c.reasons = describe(c, now);
    if (exclude.has(c.accountId)) skipped.push({ ...c, skipped: "excluded" });
    else if (inactive.has(c.accountId)) skipped.push({ ...c, skipped: "inactive" });
    else ranked.push(c);
  }
  ranked.sort((a, b) => b.score - a.score);

  // Load balancing: people at the cap drop behind everyone below it, so the same
  // "human search engine" is not interrupted for every question.
  const fresh = ranked.filter((c) => c.load < loadCap);
  const busy = ranked.filter((c) => c.load >= loadCap).map((c) => ({ ...c, skipped: "overloaded" as const }));
  skipped.push(...busy);
  skipped.sort((a, b) => b.score - a.score);
  return { ranked: fresh.length > 0 ? fresh : busy.map(({ skipped: _s, ...c }) => c), skipped: fresh.length > 0 ? skipped : skipped.filter((s) => s.skipped !== "overloaded") };
}
