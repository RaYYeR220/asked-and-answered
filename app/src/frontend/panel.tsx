import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, { Box, Button, ButtonGroup, Heading, Inline, SectionMessage, Spinner, Stack, Text, TextArea, useProductContext } from "@forge/react";
import { realtime } from "@forge/bridge";
import { AnswerBlock, call, cardStyle, type Hydrated, Journey, StatusLozenge, WhyCard } from "./shared";

type PanelData = { me?: string; issueKey: string; questions: Hydrated[] };

function Panel() {
  const ctx = useProductContext();
  const issueKey = (ctx?.extension as { issue?: { key?: string } } | undefined)?.issue?.key;
  const [data, setData] = useState<PanelData | null>(null);
  const [draft, setDraft] = useState("");
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!issueKey) return;
    setData(await call<PanelData>("panel", { issueKey }));
  }, [issueKey]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let sub: { unsubscribe: () => Promise<void> } | undefined;
    realtime
      .subscribeGlobal("asked-and-answered", () => void load())
      .then((s) => (sub = s))
      .catch(() => undefined);
    // Fallback polling while something is in flight.
    const timer = setInterval(() => {
      if (data?.questions.some((q) => q.status === "searching")) void load();
    }, 4000);
    return () => {
      clearInterval(timer);
      void sub?.unsubscribe();
    };
  }, [load, data]);

  const act = async (fn: string, payload: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ error?: string }>(fn, payload);
      if (r?.error) setError(r.error);
      await load();
      return r;
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <Spinner label="Loading" />;
  const latest = data.questions[0];
  const myAsk = latest?.asks.find((a) => a.status === "pending" && a.expert === data.me);

  return (
    <Stack space="space.200">
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}

      {latest ? (
        <Stack space="space.150">
          <Inline spread="space-between" alignBlock="center">
            <Heading size="xsmall">{latest.text.length > 90 ? `${latest.text.slice(0, 90)}…` : latest.text}</Heading>
            <StatusLozenge status={latest.status} />
          </Inline>
          <Journey q={latest} />
          {latest.progress ? <Text color="color.text.subtle">{latest.progress}</Text> : null}
          {latest.status === "asking" ? <WhyCard q={latest} /> : null}
          <AnswerBlock q={latest} />

          {myAsk ? (
            <Box xcss={cardStyle}>
              <Stack space="space.100">
                <Text weight="semibold">You were asked this. A sentence is enough; it gets saved and credited to you.</Text>
                <TextArea value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" />
                <ButtonGroup>
                  <Button appearance="primary" isDisabled={busy || answer.trim().length < 2} onClick={() => act("answer", { questionId: latest.id, text: answer }).then(() => setAnswer(""))}>
                    Send answer
                  </Button>
                  <Button isDisabled={busy} onClick={() => act("notMe", { questionId: latest.id })}>
                    Not me, ask someone else
                  </Button>
                </ButtonGroup>
              </Stack>
            </Box>
          ) : null}

          {(latest.status === "answered_docs" || latest.status === "answered_reuse") && latest.asker === data.me ? (
            <Button isDisabled={busy} onClick={() => act("escalate", { questionId: latest.id })}>
              Not enough? Ask a person
            </Button>
          ) : null}
        </Stack>
      ) : null}

      <Stack space="space.100">
        <Text weight="semibold">{latest ? "Ask another question" : "Have a question about this work item?"}</Text>
        <Text size="small" color="color.text.subtle">
          I check what your team already wrote first. If nothing settles it, I ask the one colleague most likely to know, and save their answer.
        </Text>
        <TextArea value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="e.g. Can we promise Okta SSO to this customer by March?" />
        <Inline>
          <Button appearance={latest ? "default" : "primary"} isDisabled={busy || draft.trim().length < 8} onClick={() => act("ask", { issueKey, text: draft }).then(() => setDraft(""))}>
            Ask
          </Button>
        </Inline>
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>,
);
