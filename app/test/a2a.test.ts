import { describe, expect, it, vi } from "vitest";

vi.mock("@forge/api", () => ({ webTrigger: { getUrl: vi.fn() }, default: {}, route: () => ({}) }));
vi.mock("@forge/kvs", () => ({ kvs: { get: vi.fn(), set: vi.fn() } }));
vi.mock("@forge/sql", () => ({ sql: {}, migrationRunner: {} }));
vi.mock("@forge/realtime", () => ({ publishGlobal: vi.fn() }));
vi.mock("@forge/llm", () => ({ chat: vi.fn() }));

const { parseInvocation, questionFrom, sign, verifySignature } = await import("../src/lib/a2a");
const { lexicalJudge } = await import("../src/lib/llm");
const { toPlain, mentionedIds } = await import("../src/lib/adf");

describe("A2A bridge signature", () => {
  const secret = "a".repeat(64);
  const body = JSON.stringify({ op: "get", taskId: "t1" });

  it("accepts a fresh, correct signature", () => {
    const ts = Date.now();
    expect(verifySignature(secret, `t=${ts},v1=${sign(secret, ts, body)}`, body)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const ts = Date.now();
    expect(verifySignature(secret, `t=${ts},v1=${sign(secret, ts, body)}`, body.replace("t1", "t2"))).toBe(false);
  });

  it("rejects stale or missing signatures", () => {
    const ts = Date.now() - 6 * 60_000;
    expect(verifySignature(secret, `t=${ts},v1=${sign(secret, ts, body)}`, body)).toBe(false);
    expect(verifySignature(secret, undefined, body)).toBe(false);
    expect(verifySignature(secret, "garbage", body)).toBe(false);
  });
});

describe("invocation parsing", () => {
  const mentionMessage = {
    role: "ROLE_USER",
    parts: [
      { text: 'You have been mentioned in a comment on a work item "QA checkout flow updates".' },
      {
        data: {
          userAccountId: "u-asker",
          agentAccountId: "u-agent",
          invocationType: "ISSUE_COMMENT_MENTION",
          issue: { id: "21930", fields: { key: "AW26-11", summary: "QA checkout flow updates", description: "..." } },
          comment: { id: "91283", body: "@Asked & Answered can we promise Okta SSO to Globex by March?" },
        },
      },
    ],
  };

  it("reads the work item, user and comment", () => {
    const inv = parseInvocation(mentionMessage);
    expect(inv).toMatchObject({ invocationType: "ISSUE_COMMENT_MENTION", userAccountId: "u-asker", issueKey: "AW26-11", commentId: "91283" });
  });

  it("uses the comment (without the @mention) as the question", () => {
    expect(questionFrom(parseInvocation(mentionMessage))).toBe("can we promise Okta SSO to Globex by March?");
  });

  it("uses summary + description for an assignment", () => {
    const inv = parseInvocation({
      parts: [{ text: "assigned" }, { data: { invocationType: "ISSUE_ASSIGNMENT", userAccountId: "u", issue: { id: "1", fields: { key: "Q-1", summary: "Why is Postgres pinned to 14?", description: "Ops wants to upgrade." } } } }],
    });
    expect(questionFrom(inv)).toBe("Why is Postgres pinned to 14?\n\nOps wants to upgrade.");
  });

  it("uses the chat text when there is no data part", () => {
    expect(questionFrom(parseInvocation({ parts: [{ text: "Who owns the billing exporter?" }] }))).toBe("Who owns the billing exporter?");
  });
});

describe("lexical fallback judge", () => {
  it("only treats a near-duplicate captured answer as answered", () => {
    const v = lexicalJudge("Do we support Okta SSO with group to role mapping?", [
      { id: "answer:1", kind: "answer", title: "Do we support Okta SSO with group-to-role mapping?", text: "Yes, since v4.2." },
      { id: "page:9", kind: "page", title: "SSO overview", text: "General SSO notes" },
    ]);
    expect(v.verdict).toBe("answered");
    expect(v.sourceIds).toEqual(["answer:1"]);
  });

  it("never claims a page answers the question without the model", () => {
    const v = lexicalJudge("What is the public API rate limit?", [{ id: "page:1", kind: "page", title: "Public API rate limits", text: "600 requests per minute" }]);
    expect(v.verdict).not.toBe("answered");
  });
});

describe("ADF helpers", () => {
  const adf = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: "u1", text: "@Priya" } }, { type: "text", text: " not me, ask " }, { type: "mention", attrs: { id: "u2", text: "@Sam" } }] }],
  };
  it("flattens to text and finds mentions", () => {
    expect(toPlain(adf).trim()).toBe("@Priya not me, ask @Sam");
    expect(mentionedIds(adf)).toEqual(["u1", "u2"]);
  });
});

describe("ADF document", async () => {
  const { doc, para, text } = await import("../src/lib/adf");
  it("puts version at the top level", () => {
    expect(doc(para(text("hi")))).toEqual({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] });
  });
});
