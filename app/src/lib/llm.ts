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

/** One forced tool call: the model must answer through `schema`, so the result is structured, not prose. */
async function structured<T>(system: string, user: string, maxTokens: number, name: string, description: string, schema: Record<string, unknown>): Promise<T | undefined> {
  const res = await chat({
    model: MODEL,
    max_completion_tokens: maxTokens,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    tools: [{ type: "function", function: { name, description, parameters: schema } }],
    tool_choice: { type: "function", function: { name } },
  });
  const msg = res.choices?.[0]?.message;
  const call = msg?.tool_calls?.[0];
  if (call) {
    const args = call.function.arguments as unknown;
    if (args && typeof args === "object") return args as T;
    if (typeof args === "string") return parseJson<T>(args);
  }
  const c = msg?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => String((p as { text?: string }).text ?? "")).join("") : "";
  return parseJson<T>(text);
}

const JUDGE_SYSTEM = `You decide whether a question is already answered by the team's own material.
You get a question and numbered sources (Confluence pages, Jira work items, answers colleagues gave earlier).
Rules:
- "answered": one or more sources directly answer the question. Write the answer in 1-3 plain sentences using only the sources.
- "partial": sources are related and useful but do not settle the question.
- "none": nothing relevant.
- Never invent facts. Quote the single most decisive sentence verbatim in "quote".
Record your decision with the record_verdict tool. "sources" are the bracketed source numbers.`;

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
      const parsed = await structured<{ verdict?: string; answer?: string; sources?: Array<string | number>; quote?: string }>(
        JUDGE_SYSTEM,
        `Question: ${question}\n\nSources:\n${listing}`,
        500,
        "record_verdict",
        "Record whether the sources answer the question.",
        {
          type: "object",
          properties: {
            verdict: { type: "string", enum: ["answered", "partial", "none"] },
            answer: { type: "string", description: "1-3 sentences, only from the sources; empty unless verdict is answered." },
            sources: { type: "array", items: { type: "integer" }, description: "Numbers of the sources used, e.g. [1, 3]." },
            quote: { type: "string", description: "The single most decisive sentence, verbatim." },
          },
          required: ["verdict", "sources"],
        },
      );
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
      return { ...lexicalJudge(question, candidates), note: "model reply was not usable" };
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
Record the entry with the record_entry tool.`;

export async function writeUp(question: string, reply: string, useLlm: boolean): Promise<WriteUp> {
  const fallback: WriteUp = { title: question.trim().slice(0, 120), answer: reply.trim(), method: "verbatim" };
  if (!useLlm) return fallback;
  try {
    const parsed = await structured<{ title?: string; answer?: string }>(
      WRITEUP_SYSTEM,
      `Question: ${question}\n\nReply: ${reply}`,
      400,
      "record_entry",
      "Record the knowledge-base entry.",
      {
        type: "object",
        properties: {
          title: { type: "string", description: "The question as a clear, searchable question, max 90 characters." },
          answer: { type: "string", description: "The answer in 1-4 sentences, in the colleague's voice." },
        },
        required: ["title", "answer"],
      },
    );
    if (parsed?.title && parsed.answer) return { title: parsed.title.trim().slice(0, 120), answer: parsed.answer.trim(), method: "llm" };
    return fallback;
  } catch {
    return fallback;
  }
}
