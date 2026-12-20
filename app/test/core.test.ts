import { describe, expect, it } from "vitest";
import { Bm25Index, keywords, rerank, stem, tokenize, tokenOverlap } from "../src/core/text";
import { type Evidence, rankExperts, relativeAge } from "../src/core/expertise";

const now = new Date("2026-12-20T12:00:00Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();

describe("text", () => {
  it("stems common suffixes without mangling short words", () => {
    expect(stem("deploys")).toBe("deploy");
    expect(stem("deploying")).toBe("deploy");
    expect(stem("policies")).toBe("policy");
    expect(stem("sso")).toBe("sso");
    expect(stem("processes")).toBe(stem("process"));
    expect(stem("statuses")).toBe(stem("status"));
    expect(stem("indexes")).toBe(stem("index"));
    expect(stem("fixes")).toBe(stem("fix"));
    expect(stem("releases")).toBe(stem("release"));
  });

  it("tokenizes, drops stopwords and urls", () => {
    expect(tokenize("Why do we pin Postgres 14? See https://x.y/z")).toEqual(["pin", "postgre", "14", "see"]);
  });

  it("keeps version-like tokens", () => {
    expect(tokenize("upgrade to node 24.22.1")).toContain("24.22.1");
  });

  it("extracts distinct keywords, rarest-looking first", () => {
    const k = keywords("Can we promise SAML SSO with Okta to Globex by March?");
    expect(k).toContain("saml");
    expect(k).toContain("okta");
    expect(k).not.toContain("can");
    expect(k.length).toBeLessThanOrEqual(6);
  });

  it("ranks the matching document first with BM25", () => {
    const idx = new Bm25Index();
    idx.add("a", "Postgres 14 pinned because logical replication breaks on 15 in our CDC pipeline");
    idx.add("b", "Marketing calendar for Q1 launches");
    idx.add("c", "Upgrade Redis cluster to version 7");
    const hits = idx.search("why is postgres pinned to 14");
    expect(hits[0].id).toBe("a");
    expect(hits.find((h) => h.id === "b")).toBeUndefined();
  });

  it("reranks a small candidate set", () => {
    const out = rerank("okta saml", [
      { id: "1", text: "billing export" },
      { id: "2", text: "SAML SSO setup with Okta for enterprise customers" },
    ]);
    expect(out[0].id).toBe("2");
  });

  it("measures token overlap for duplicate questions", () => {
    expect(tokenOverlap("Do we support SAML SSO with Okta?", "Is SAML SSO with Okta supported?")).toBeGreaterThan(0.5);
    expect(tokenOverlap("Do we support SAML SSO with Okta?", "What is the refund policy?")).toBe(0);
  });
});

describe("rankExperts", () => {
  const ev = (over: Partial<Evidence>): Evidence => ({
    id: "X-1",
    kind: "work-item",
    title: "t",
    relevance: 1,
    touches: [],
    source: "jira",
    ...over,
  });

  it("prefers the person who resolved the most relevant work", () => {
    const r = rankExperts(
      [
        ev({ id: "SUP-1", title: "SSO with Okta", relevance: 10, touches: [{ accountId: "priya", role: "resolver", at: daysAgo(30) }, { accountId: "sam", role: "reporter", at: daysAgo(40) }] }),
        ev({ id: "SUP-2", title: "Billing", relevance: 2, touches: [{ accountId: "sam", role: "resolver", at: daysAgo(5) }] }),
      ],
      { now },
    );
    expect(r.ranked[0].accountId).toBe("priya");
    expect(r.ranked[0].reasons[0]).toContain("resolved SUP-1");
  });

  it("does not double-count one person's roles on one item", () => {
    const r = rankExperts(
      [
        ev({ id: "A", relevance: 5, touches: [{ accountId: "u1", role: "resolver" }, { accountId: "u1", role: "reporter" }, { accountId: "u1", role: "commenter" }] }),
        ev({ id: "B", relevance: 5, touches: [{ accountId: "u2", role: "resolver" }] }),
      ],
      { now },
    );
    const u1 = r.ranked.find((c) => c.accountId === "u1")!;
    const u2 = r.ranked.find((c) => c.accountId === "u2")!;
    expect(u1.score).toBeLessThan(u2.score * 1.2);
  });

  it("counts many comments by one person on one item as one discussion", () => {
    const comments = Array.from({ length: 12 }, (_, i) => ({ accountId: "chatty", role: "commenter" as const, at: daysAgo(i + 1) }));
    const r = rankExperts(
      [
        ev({ id: "A", relevance: 5, touches: [...comments, { accountId: "chatty", role: "reporter" }] }),
        ev({ id: "B", relevance: 5, touches: [{ accountId: "fixer", role: "resolver", at: daysAgo(2) }] }),
      ],
      { now },
    );
    expect(r.ranked[0].accountId).toBe("fixer");
  });

  it("decays old expertise but keeps a floor", () => {
    const r = rankExperts(
      [
        ev({ id: "OLD", relevance: 5, touches: [{ accountId: "old", role: "resolver", at: daysAgo(1500) }] }),
        ev({ id: "NEW", relevance: 5, touches: [{ accountId: "new", role: "resolver", at: daysAgo(10) }] }),
      ],
      { now },
    );
    expect(r.ranked.map((c) => c.accountId)).toEqual(["new", "old"]);
    expect(r.ranked[1].score).toBeGreaterThan(0.3);
  });

  it("skips the asker and inactive accounts, with the reason", () => {
    const r = rankExperts(
      [ev({ relevance: 5, touches: [{ accountId: "asker", role: "resolver" }, { accountId: "gone", role: "resolver" }, { accountId: "ok", role: "commenter" }] })],
      { now, exclude: ["asker"], inactive: ["gone"] },
    );
    expect(r.ranked.map((c) => c.accountId)).toEqual(["ok"]);
    expect(r.skipped.map((s) => [s.accountId, s.skipped])).toEqual(
      expect.arrayContaining([
        ["asker", "excluded"],
        ["gone", "inactive"],
      ]),
    );
  });

  it("moves overloaded experts behind everyone else, unless nobody else qualifies", () => {
    const evidence = [ev({ relevance: 5, touches: [{ accountId: "busy", role: "resolver" }, { accountId: "free", role: "commenter" }] })];
    const r = rankExperts(evidence, { now, load: new Map([["busy", 5]]), loadCap: 5 });
    expect(r.ranked[0].accountId).toBe("free");
    expect(r.skipped.find((s) => s.accountId === "busy")?.skipped).toBe("overloaded");

    const only = rankExperts([ev({ relevance: 5, touches: [{ accountId: "busy", role: "resolver" }] })], { now, load: new Map([["busy", 9]]), loadCap: 5 });
    expect(only.ranked[0].accountId).toBe("busy");
  });

  it("limits evidence to the top-N items", () => {
    const many: Evidence[] = Array.from({ length: 50 }, (_, i) => ev({ id: `W-${i}`, relevance: 1, touches: [{ accountId: "prolific", role: "commenter" }] }));
    many.push(ev({ id: "HIT", relevance: 40, touches: [{ accountId: "expert", role: "resolver" }] }));
    const r = rankExperts(many, { now, maxEvidence: 5 });
    expect(r.ranked[0].accountId).toBe("expert");
  });

  it("formats relative ages", () => {
    expect(relativeAge(daysAgo(0.2), now)).toBe("today");
    expect(relativeAge(daysAgo(21), now)).toBe("3 weeks ago");
    expect(relativeAge(daysAgo(200), now)).toBe("7 months ago");
  });
});
