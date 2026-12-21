import React from "react";
import { Box, Inline, Link, Lozenge, Pressable, ProgressTracker, Stack, Text, User, xcss } from "@forge/react";
import { invoke } from "@forge/bridge";

export type Hydrated = {
  id: string;
  text: string;
  asker: string;
  channel: string;
  status: string;
  progress: string | null;
  issueKey: string | null;
  createdAt: string | null;
  resolvedAt: string | null;
  version: number;
  events: Array<{ kind: string; at: string | null; detail?: any }>;
  asks: Array<{ expert: string; expertName: string | null; status: string; askedAt: string | null; respondedAt: string | null; why: string[]; backups: Array<{ accountId?: string; name?: string; reasons?: string[] }> }>;
  answer: null | { id: string; text: string; by: string | null; byName: string | null; origin: string; pageUrl: string | null; sources: Array<{ title?: string; url?: string; kind?: string }>; verifiedAt: string | null };
};

export const STATUS: Record<string, { label: string; appearance: "default" | "inprogress" | "moved" | "new" | "removed" | "success" }> = {
  searching: { label: "Looking it up", appearance: "inprogress" },
  answered_docs: { label: "Answered from docs", appearance: "success" },
  answered_reuse: { label: "Answered before", appearance: "success" },
  asking: { label: "Waiting on a colleague", appearance: "moved" },
  answered_person: { label: "Answered & saved", appearance: "success" },
  unanswered: { label: "No one found", appearance: "removed" },
  cancelled: { label: "Cancelled", appearance: "default" },
  failed: { label: "Failed", appearance: "removed" },
};

export const StatusLozenge = ({ status }: { status: string }) => {
  const s = STATUS[status] ?? { label: status, appearance: "default" as const };
  return <Lozenge appearance={s.appearance}>{s.label}</Lozenge>;
};

const card = xcss({
  borderColor: "color.border",
  borderStyle: "solid",
  borderWidth: "border.width",
  borderRadius: "radius.large",
  padding: "space.200",
});

const quoteBox = xcss({
  borderLeftColor: "color.border.success",
  borderLeftStyle: "solid",
  borderLeftWidth: "border.width.outline",
  paddingInlineStart: "space.150",
  paddingBlock: "space.050",
});

export function Journey({ q }: { q: Hydrated }) {
  const searched = q.events.some((e) => e.kind === "searched");
  const routed = q.asks.length > 0;
  const done = ["answered_docs", "answered_reuse", "answered_person"].includes(q.status);
  const fromWritten = q.status === "answered_docs" || q.status === "answered_reuse";
  const items = [
    { id: "asked", label: "Asked", percentageComplete: 100, status: "visited" as const },
    { id: "searched", label: "Checked what's written", percentageComplete: searched ? 100 : 40, status: searched ? ("visited" as const) : ("current" as const) },
    fromWritten
      ? { id: "found", label: q.status === "answered_reuse" ? "Found an earlier answer" : "Found it written down", percentageComplete: 100, status: "visited" as const }
      : {
          id: "person",
          label: routed ? `Asked ${q.asks[q.asks.length - 1]?.expertName ?? "a colleague"}` : "Find who knows",
          percentageComplete: routed ? (done ? 100 : 50) : 0,
          status: routed ? (done ? ("visited" as const) : ("current" as const)) : ("unvisited" as const),
        },
    { id: "saved", label: fromWritten ? "Answered" : "Answered & saved", percentageComplete: done ? 100 : 0, status: done ? ("visited" as const) : ("unvisited" as const) },
  ];
  return <ProgressTracker items={items} label="Question progress" />;
}

export function AnswerBlock({ q }: { q: Hydrated }) {
  if (!q.answer) return null;
  const a = q.answer;
  return (
    <Stack space="space.100">
      <Box xcss={quoteBox}>
        <Text>{a.text}</Text>
      </Box>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {a.by ? (
          <>
            <Text size="small" color="color.text.subtlest">
              Answered by
            </Text>
            <User accountId={a.by} />
          </>
        ) : (
          <Text size="small" color="color.text.subtlest">
            From what the team already wrote
          </Text>
        )}
        {a.pageUrl ? (
          <Link href={a.pageUrl} openNewTab>
            Saved in Confluence
          </Link>
        ) : null}
      </Inline>
      {a.sources?.filter((s) => s.title && s.url).length ? (
        <Inline space="space.100" shouldWrap>
          <Text size="small" color="color.text.subtlest">
            Sources:
          </Text>
          {a.sources
            .filter((s) => s.title && s.url)
            .slice(0, 4)
            .map((s, i) => (
              <Link key={i} href={s.url!} openNewTab>
                {s.title!}
              </Link>
            ))}
        </Inline>
      ) : null}
    </Stack>
  );
}

export function WhyCard({ q }: { q: Hydrated }) {
  const current = [...q.asks].reverse().find((a) => a.status === "pending") ?? q.asks[q.asks.length - 1];
  if (!current) return null;
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center">
          <Text weight="semibold">Asked</Text>
          <User accountId={current.expert} />
          <Text color="color.text.subtle">because they</Text>
        </Inline>
        <Stack space="space.050">
          {current.why.slice(0, 3).map((w, i) => (
            <Text key={i} size="small">
              • {w}
            </Text>
          ))}
        </Stack>
        {current.backups?.length ? (
          <Text size="small" color="color.text.subtlest">
            Next in line: {current.backups.map((b) => b.name ?? "a colleague").join(", ")}
          </Text>
        ) : null}
      </Stack>
    </Box>
  );
}

export const cardStyle = card;


/** Call a resolver and return its body (we never request invocation metadata). */
export async function call<T = Record<string, unknown>>(fn: string, payload?: Record<string, unknown>): Promise<T> {
  return (await invoke<T>(fn, payload)) as T;
}

/**
 * Re-run `onEvent` when the backend publishes a change, at most once per `minGapMs`.
 * Errors from the channel are ignored (the views also refresh on their own actions).
 */
export async function subscribeChanges(onEvent: () => void, minGapMs = 2500): Promise<() => void> {
  const { realtime } = await import("@forge/bridge");
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    last = Date.now();
    timer = undefined;
    onEvent();
  };
  try {
    const sub = await realtime.subscribeGlobal("asked-and-answered", (_payload, error) => {
      if (error) return;
      const wait = last + minGapMs - Date.now();
      if (wait <= 0) fire();
      else if (!timer) timer = setTimeout(fire, wait);
    });
    return () => {
      if (timer) clearTimeout(timer);
      void sub.unsubscribe();
    };
  } catch {
    return () => undefined;
  }
}

/**
 * Text input state that does not re-render on every keystroke. UI Kit renders remotely, so a controlled
 * TextArea can drop characters while the round trip catches up; we keep the text in a ref and only
 * re-render when the "long enough" flag flips or the field is reset.
 */
export function useDraft(min = 1) {
  const value = React.useRef("");
  const [key, setKey] = React.useState(0);
  const [ok, setOk] = React.useState(false);
  return {
    key,
    ok,
    get: () => value.current,
    onChange: (e: unknown) => {
      value.current = String((e as { target?: { value?: unknown } })?.target?.value ?? "");
      const next = value.current.trim().length >= min;
      setOk((prev) => (prev === next ? prev : next));
    },
    reset: () => {
      value.current = "";
      setOk(false);
      setKey((k) => k + 1);
    },
  };
}

/** One question, live: journey, why this person, and the answer when it arrives. */
export function QuestionCard({ id, site, onClose }: { id: string; site?: string; onClose?: () => void }) {
  const [q, setQ] = React.useState<Hydrated | null>(null);
  const load = React.useCallback(async () => setQ(await call<Hydrated | null>("question", { id })), [id]);
  React.useEffect(() => {
    void load();
    let stop: (() => void) | undefined;
    void subscribeChanges(() => void load()).then((f) => (stop = f));
    return () => stop?.();
  }, [load]);
  const searching = q?.status === "searching";
  React.useEffect(() => {
    if (!searching) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [searching, load]);
  if (!q) return null;
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="start">
          <Text weight="semibold">{q.text}</Text>
          <Inline space="space.100" alignBlock="center">
            <StatusLozenge status={q.status} />
          </Inline>
        </Inline>
        <Journey q={q} />
        {q.progress ? <Text color="color.text.subtle">{q.progress}</Text> : null}
        {q.status === "asking" ? <WhyCard q={q} /> : null}
        <AnswerBlock q={q} />
        <Inline space="space.150" alignBlock="center">
          {q.issueKey && site ? (
            <Link href={`${site}/browse/${q.issueKey}`} openNewTab>
              {`Open ${q.issueKey}`}
            </Link>
          ) : null}
          {onClose ? (
            <Pressable onClick={onClose}>
              <Text size="small" color="color.text.subtlest">
                Close
              </Text>
            </Pressable>
          ) : null}
        </Inline>
      </Stack>
    </Box>
  );
}
