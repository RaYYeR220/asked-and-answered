import React, { useEffect, useState } from "react";
import ForgeReconciler, { Button, Inline, Lozenge, Spinner, Stack, Text, User, useProductContext } from "@forge/react";
import { call } from "./shared";

type Info = null | { id: string; by: string | null; byId: string | null; verified: string; due: boolean; reuse: number; canConfirm: boolean };

function Byline() {
  const ctx = useProductContext();
  const pageId = (ctx?.extension as { content?: { id?: string } } | undefined)?.content?.id;
  const [info, setInfo] = useState<Info | undefined>(undefined);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (pageId) void call<Info>("answerForPage", { pageId }).then(setInfo);
  }, [pageId]);

  if (info === undefined) return <Spinner size="small" />;
  if (info === null) return <Text>This page wasn't captured by Asked &amp; Answered.</Text>;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Text>Answered by</Text>
        {info.byId ? <User accountId={info.byId} /> : <Text>{info.by ?? "a colleague"}</Text>}
      </Inline>
      <Inline space="space.100" alignBlock="center">
        {info.due && !done ? <Lozenge appearance="moved">re-check due</Lozenge> : <Lozenge appearance="success">confirmed {done ? "just now" : info.verified}</Lozenge>}
        <Text size="small">reused {info.reuse}×</Text>
      </Inline>
      {info.canConfirm && !done ? (
        <Button appearance="primary" onClick={() => call("stillTrue", { answerId: info.id }).then(() => setDone(true))}>
          Still true
        </Button>
      ) : null}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Byline />
  </React.StrictMode>,
);
