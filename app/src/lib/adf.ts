// Minimal Atlassian Document Format builders and a plain-text extractor.

export type AdfNode = { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: AdfNode[] };

export const text = (t: string, marks?: unknown[]): AdfNode => ({ type: "text", text: t, ...(marks ? { marks } : {}) });
export const strong = (t: string): AdfNode => text(t, [{ type: "strong" }]);
export const em = (t: string): AdfNode => text(t, [{ type: "em" }]);
export const link = (t: string, href: string): AdfNode => text(t, [{ type: "link", attrs: { href } }]);
export const mention = (accountId: string, name?: string): AdfNode => ({
  type: "mention",
  attrs: { id: accountId, text: name ? `@${name}` : "@user" },
});
export const para = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
export const quote = (...content: AdfNode[]): AdfNode => ({ type: "blockquote", content });
export const bullets = (items: AdfNode[][]): AdfNode => ({
  type: "bulletList",
  content: items.map((c) => ({ type: "listItem", content: [para(...c)] })),
});
export const doc = (...content: AdfNode[]): AdfNode => ({ type: "doc", attrs: { version: 1 } as never, content } as AdfNode);

/** Paragraphs from plain text (blank line = new paragraph). */
export function paragraphs(plain: string): AdfNode[] {
  return plain
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => para(text(p)));
}

/** Flatten ADF (or a string) to plain text. Mentions become "@Name". */
export function toPlain(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  const n = node as AdfNode;
  if (n.type === "text") return n.text ?? "";
  if (n.type === "mention") return String(n.attrs?.text ?? "@user");
  if (n.type === "hardBreak") return "\n";
  if (n.type === "inlineCard" || n.type === "blockCard") return String((n.attrs as { url?: string })?.url ?? "");
  const inner = (n.content ?? []).map(toPlain).join("");
  const block = ["paragraph", "heading", "listItem", "blockquote", "codeBlock", "panel", "tableRow"].includes(n.type);
  return block ? `${inner}\n` : inner;
}

/** Account ids mentioned anywhere in an ADF document. */
export function mentionedIds(node: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object") return;
    const n = x as AdfNode;
    if (n.type === "mention" && n.attrs?.id) out.push(String(n.attrs.id));
    (n.content ?? []).forEach(walk);
  };
  walk(node);
  return out;
}

/** Escape text for Confluence storage format (XHTML). */
export function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Strip Confluence storage/HTML to readable text. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|h\d|li|tr|br)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}
