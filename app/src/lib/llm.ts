import { chat } from "@forge/llm";
import { tokenOverlap } from "../core/text";

// Two narrow jobs for Forge LLM (Claude, hosted by Atlassian, no data leaves the
// platform). Both have deterministic fallbacks so the app still works, and says
// so, when the model is switched off or over its hourly quota.

const MODEL = "claude-haiku-5-5";

export interface Candidate {
  id: string;
  kind: "page" | "work-item" | "answer";
  title: string;
  text: string;
  url?: string;
  /** For captured answers: who answered and when (ISO). */
  answeredBy?: string;
  answeredAt?: string;
  bm25?: number;
}

export interface Verdict {
  verdict: "answered" | "partial" | "none";
  answer?: string;
  sourceIds: string[];
  quote?: string;
  method: "llm" | "lexical";
  note?: string;
}

function parseJson<T>(raw: string): T | undefined {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try {
    return JSON.parse(m[0]) as T;
  } catch {
    return undefined;
  }
}

async function complete(system: string, user: string, maxTokens: number): Promise<string> {
  const res = await chat({
    model: MODEL,
    max_completion_tokens: maxTokens,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });
  const c = res.choices?.[0]?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => ("text" in (p as object) ? String((p as { text?: string }).text ?? "") : "")).join("");
  return "";
}

const JUDGE_SYSTEM = `You decide whether a question is already answered by the team's own material.
You get a question and numbered sources (Confluence pages, Jira work items, answers colleagues gave earlier).
Rules:
- "answered": one or more sources directly answer the question. Write the answer in 1-3 plain sentences using only the sources.
- "partial": sources are related and useful but do not settle the question.
- "none": nothing relevant.
- Never invent facts. Quote the single most decisive sentence verbatim in "quote".
Reply with JSON only: {"verdict":"answered|partial|none","answer":"...","sources":[ids],"quote":"..."}`;

export async function judge(question: string, candidates: Candidate[], useLlm: boolean): Promise<Verdict> {
  if (candidates.length === 0) return { verdict: "none", sourceIds: [], method: "lexical" };
  if (useLlm) {
    try {
      const listing = candidates
        .slice(0, 8)
        .map((c, i) => {
          const who = c.kind === "answer" && c.answeredBy ? ` (answered by ${c.answeredBy}${c.answeredAt ? `, ${c.answeredAt.slice(0, 10)}` : ""})` : "";
          return `[${i + 1}] id=${c.id} ${c.kind}${who}: ${c.title}\n${c.text.slice(0, 1500)}`;
        })
        .join("\n\n");
      const raw = await complete(JUDGE_SYSTEM, `Question: ${question}\n\nSources:\n${listing}`, 400);
      const parsed = parseJson<{ verdict?: string; answer?: string; sources?: Array<string | number>; quote?: string }>(raw);
      if (parsed?.verdict === "answered" || parsed?.verdict === "partial" || parsed?.verdict === "none") {
        const ids = (parsed.sources ?? [])
          .map((s) => {
            const n = typeof s === "number" ? s : Number(s);
            if (Number.isInteger(n) && n >= 1 && n <= candidates.length) return candidates[n - 1].id;
            return candidates.find((c) => c.id === String(s))?.id;
          })
          .filter((x): x is string => Boolean(x));
        return { verdict: parsed.verdict, answer: parsed.answer?.trim(), sourceIds: ids, quote: parsed.quote?.trim(), method: "llm" };
      }
      return { ...lexicalJudge(question, candidates), note: "model reply was not valid JSON" };
    } catch (e) {
      return { ...lexicalJudge(question, candidates), note: `Forge LLM unavailable: ${(e as Error).message.slice(0, 120)}` };
    }
  }
  return lexicalJudge(question, candidates);
}

/** Conservative fallback: only a near-duplicate of an earlier captured question counts as answered. */
export function lexicalJudge(question: string, candidates: Candidate[]): Verdict {
  const best = candidates
    .filter((c) => c.kind === "answer")
    .map((c) => ({ c, s: tokenOverlap(question, c.title) }))
    .sort((a, b) => b.s - a.s)[0];
  if (best && best.s >= 0.6) {
    return { verdict: "answered", answer: best.c.text, sourceIds: [best.c.id], method: "lexical" };
  }
  const related = candidates.filter((c) => tokenOverlap(question, `${c.title} ${c.text.slice(0, 400)}`) >= 0.15).map((c) => c.id);
  return { verdict: related.length ? "partial" : "none", sourceIds: related.slice(0, 3), method: "lexical" };
}

export interface WriteUp {
  title: string;
  answer: string;
  method: "llm" | "verbatim";
}

const WRITEUP_SYSTEM = `You turn a colleague's quick reply into a short knowledge-base entry.
Keep their meaning exactly; do not add facts. Fix typos, drop greetings and chit-chat.
"title": the question rephrased as a clear, searchable question (max 90 chars).
"answer": the answer in 1-4 sentences, in the colleague's voice.
Reply with JSON only: {"title":"...","answer":"..."}`;

export async function writeUp(question: string, reply: string, useLlm: boolean): Promise<WriteUp> {
  const fallback: WriteUp = { title: question.trim().slice(0, 120), answer: reply.trim(), method: "verbatim" };
  if (!useLlm) return fallback;
  try {
    const raw = await complete(WRITEUP_SYSTEM, `Question: ${question}\n\nReply: ${reply}`, 300);
    const parsed = parseJson<{ title?: string; answer?: string }>(raw);
    if (parsed?.title && parsed.answer) return { title: parsed.title.trim().slice(0, 120), answer: parsed.answer.trim(), method: "llm" };
    return fallback;
  } catch {
    return fallback;
  }
}
