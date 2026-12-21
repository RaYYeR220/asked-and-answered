import React, { useCallback, useEffect, useMemo, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  DonutChart,
  DynamicTable,
  EmptyState,
  Heading,
  HorizontalBarChart,
  Inline,
  Label,
  Link,
  Lozenge,
  Pressable,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  TextArea,
  Textfield,
  Toggle,
  User,
  xcss,
} from "@forge/react";
import { call, cardStyle, QuestionCard, StatusLozenge, subscribeChanges, useDraft } from "./shared";

type Overview = {
  site: string;
  viewer?: string;
  totals: {
    asked: number;
    fromDocs: number;
    reused: number;
    byPeople: number;
    waiting: number;
    unanswered: number;
    searching: number;
    interruptionsAvoided: number;
    medianPersonAnswerMs: number | null;
    waitAvoidedMs: number | null;
    reuseOfCaptured: number;
  };
  recent: Array<{ id: string; text: string; status: string; channel: string; issueKey: string | null; link: string | null; when: string; isDemo: boolean }>;
  answers: Array<{ id: string; question: string; answer: string; by: string | null; byId: string | null; pageUrl: string | null; reuse: number; verified: string; due: boolean }>;
  experts: Array<{ accountId: string; name: string | null; total: number; answered: number; pending: number }>;
  gaps: Array<{ term: string; count: number; example: string }>;
  waitingOnMe: Array<{ questionId: string; text: string; issueKey: string | null; link: string | null; when: string }>;
};

type SettingsData = {
  settings: { questionsProjectKey?: string; answersSpaceId?: string; answersSpaceKey?: string; loadCap: number; askTimeoutHours: number; verifyAfterDays: number; useLlm: boolean; maxAsks: number };
  projects: Array<{ key: string; name: string }>;
  spaces: Array<{ id: string; key: string; name: string }>;
  demo: null | { projectKey: string; issueKeys: string[]; pageIds: string[]; people: Array<{ name: string; topic: string }>; script: string[] };
  isAdmin?: boolean;
};

const kpi = xcss({
  borderColor: "color.border",
  borderStyle: "solid",
  borderWidth: "border.width",
  borderRadius: "radius.large",
  padding: "space.200",
  minWidth: "180px",
});

const CHANNEL: Record<string, string> = {
  mention: "@mention",
  assignment: "Assigned",
  workflow: "Workflow",
  chat: "Rovo chat",
  mcp: "MCP",
  panel: "Panel",
  automation: "Automation",
};

function duration(ms: number | null): string {
  if (!ms) return "—";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 6) / 10;
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}

function Kpi({ label, value, hint }: { label: string; value: string | number; hint: string }) {
  return (
    <Box xcss={kpi}>
      <Stack space="space.050">
        <Text size="small" color="color.text.subtle">
          {label}
        </Text>
        <Heading size="large">{String(value)}</Heading>
        <Text size="small" color="color.text.subtlest">
          {hint}
        </Text>
      </Stack>
    </Box>
  );
}

function Home() {
  const [data, setData] = useState<Overview | null>(null);
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const draft = useDraft(8);
  const [focus, setFocus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "error" | "success"; text: string } | null>(null);

  const load = useCallback(async () => {
    setData(await call<Overview>("overview"));
  }, []);
  const loadSettings = useCallback(async () => {
    setSettings(await call<SettingsData>("settings"));
  }, []);

  useEffect(() => {
    void load();
    void loadSettings();
    let stop: (() => void) | undefined;
    void subscribeChanges(() => void load()).then((f) => (stop = f));
    return () => stop?.();
  }, [load, loadSettings]);

  const act = async (fn: string, payload: Record<string, unknown> = {}, ok?: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await call<{ error?: string }>(fn, payload);
      if (r && (r as { error?: string }).error) setNotice({ kind: "error", text: (r as { error: string }).error });
      else if (ok) setNotice({ kind: "success", text: ok });
      await Promise.all([load(), loadSettings()]);
      return r;
    } catch (e) {
      setNotice({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <Spinner label="Loading" size="large" />;
  const t = data.totals;
  const outcomes = [
    { type: "From what's written", value: t.fromDocs },
    { type: "Answered before", value: t.reused },
    { type: "Asked a colleague", value: t.byPeople },
    { type: "Waiting", value: t.waiting },
    { type: "Nobody found", value: t.unanswered },
  ].filter((o) => o.value > 0);

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text color="color.text.subtle">
          Questions get answered from what your team already wrote. When nothing is written, the one colleague who knows is asked, once, and their answer is saved for everyone.
        </Text>
      </Stack>

      {notice ? (
        <SectionMessage appearance={notice.kind === "error" ? "error" : "success"}>
          <Text>{notice.text}</Text>
        </SectionMessage>
      ) : null}

      <Box xcss={cardStyle}>
        <Stack space="space.100">
          <Text weight="semibold">Ask a question</Text>
          <TextArea key={`draft-${draft.key}`} defaultValue="" onChange={draft.onChange} placeholder="e.g. Can we promise Okta SSO with role mapping to an enterprise customer by March?" />
          <Inline space="space.100" alignBlock="center">
            <Button appearance="primary" isDisabled={busy || !draft.ok} onClick={() =>
                act("ask", { text: draft.get() }).then((r) => {
                  draft.reset();
                  const id = (r as { id?: string } | undefined)?.id;
                  if (id) setFocus(id);
                })
              }>
              Ask
            </Button>
            <Text size="small" color="color.text.subtlest">
              Also works by @mentioning or assigning Asked &amp; Answered on any work item, in Rovo chat, or from your coding assistant over MCP.
            </Text>
          </Inline>
        </Stack>
      </Box>

      {focus ? <QuestionCard id={focus} site={data.site} onClose={() => setFocus(null)} /> : null}

      <Tabs id="aa-tabs">
        <TabList>
          <Tab>Overview</Tab>
          <Tab>Waiting on me{data.waitingOnMe.length ? ` (${data.waitingOnMe.length})` : ""}</Tab>
          <Tab>Questions</Tab>
          <Tab>Answers</Tab>
          <Tab>Settings</Tab>
        </TabList>

        <TabPanel>
          <Box paddingBlock="space.200">
            <Stack space="space.300">
              <Inline space="space.200" shouldWrap>
                <Kpi label="Questions asked" value={t.asked} hint={`${t.waiting} waiting on a colleague`} />
                <Kpi label="Nobody interrupted" value={t.interruptionsAvoided} hint="answered from docs or an earlier answer" />
                <Kpi label="Answered by colleagues" value={t.byPeople} hint={`median reply ${duration(t.medianPersonAnswerMs)}`} />
                <Kpi label="Waiting avoided" value={duration(t.waitAvoidedMs)} hint="repeat questions × median reply time" />
              </Inline>
              <Inline space="space.400" shouldWrap>
                <Box xcss={xcss({ width: "420px" })}>
                  {outcomes.length ? (
                    <DonutChart data={outcomes} colorAccessor="type" valueAccessor="value" labelAccessor="type" title="How questions got answered" />
                  ) : (
                    <EmptyState header="No questions yet" description="Ask one above, or load the sample data in Settings." />
                  )}
                </Box>
                <Box xcss={xcss({ width: "460px" })}>
                  {data.experts.length ? (
                    <HorizontalBarChart
                      data={data.experts.map((e) => ({ name: e.name ?? "colleague", asks: e.total }))}
                      xAccessor="name"
                      yAccessor="asks"
                      title="Who gets asked (30 days)"
                      subtitle="The people your team relies on. Capped per week so no one becomes the help desk."
                    />
                  ) : null}
                </Box>
              </Inline>
              {data.gaps.length ? (
                <Stack space="space.100">
                  <Heading size="small">Write these down</Heading>
                  <Text size="small" color="color.text.subtle">
                    Topics colleagues keep answering by hand. A page on each would save the next interruption.
                  </Text>
                  {data.gaps.map((g) => (
                    <Inline key={g.term} space="space.100" alignBlock="center">
                      <Lozenge appearance="new">{`${g.count}×`}</Lozenge>
                      <Text weight="semibold">{g.term}</Text>
                      <Text size="small" color="color.text.subtlest">
                        e.g. “{g.example.slice(0, 90)}”
                      </Text>
                    </Inline>
                  ))}
                </Stack>
              ) : null}
            </Stack>
          </Box>
        </TabPanel>

        <TabPanel>
          <Box paddingBlock="space.200">
            {data.waitingOnMe.length ? (
              <Stack space="space.200">
                {data.waitingOnMe.map((w) => (
                  <Box key={w.questionId} xcss={cardStyle}>
                    <Stack space="space.100">
                      <Inline spread="space-between">
                        <Text weight="semibold">{w.text}</Text>
                        <Text size="small" color="color.text.subtlest">
                          {w.when}
                        </Text>
                      </Inline>
                      {w.link ? (
                        <Link href={w.link} openNewTab>
                          {w.issueKey ?? "Open work item"}
                        </Link>
                      ) : null}
                      <AnswerBox questionId={w.questionId} busy={busy} act={act} />
                    </Stack>
                  </Box>
                ))}
              </Stack>
            ) : (
              <EmptyState header="Nothing waiting on you" description="When a colleague's question needs what only you know, it shows up here." />
            )}
          </Box>
        </TabPanel>

        <TabPanel>
          <Box paddingBlock="space.200">
            <DynamicTable
              head={{ cells: [{ key: "q", content: "Question" }, { key: "s", content: "Status" }, { key: "c", content: "Asked via" }, { key: "w", content: "Work item" }, { key: "t", content: "When" }] }}
              rows={data.recent.map((r) => ({
                key: r.id,
                cells: [
                  {
                    key: "q",
                    content: (
                      <Pressable onClick={() => setFocus(r.id)}>
                        <Text>{r.text.length > 110 ? `${r.text.slice(0, 110)}…` : r.text}</Text>
                      </Pressable>
                    ),
                  },
                  { key: "s", content: <StatusLozenge status={r.status} /> },
                  { key: "c", content: <Text>{CHANNEL[r.channel] ?? r.channel}</Text> },
                  { key: "w", content: r.link ? <Link href={r.link} openNewTab>{r.issueKey ?? ""}</Link> : <Text>—</Text> },
                  { key: "t", content: <Text>{r.when}</Text> },
                ],
              }))}
              emptyView={<Text>No questions yet.</Text>}
              rowsPerPage={15}
            />
          </Box>
        </TabPanel>

        <TabPanel>
          <Box paddingBlock="space.200">
            <DynamicTable
              head={{ cells: [{ key: "q", content: "Question" }, { key: "a", content: "Answer" }, { key: "b", content: "Answered by" }, { key: "v", content: "Confirmed" }, { key: "r", content: "Reused" }] }}
              rows={data.answers.map((a) => ({
                key: a.id,
                cells: [
                  { key: "q", content: a.pageUrl ? <Link href={a.pageUrl} openNewTab>{a.question}</Link> : <Text>{a.question}</Text> },
                  { key: "a", content: <Text>{a.answer.length > 140 ? `${a.answer.slice(0, 140)}…` : a.answer}</Text> },
                  { key: "b", content: a.byId ? <User accountId={a.byId} /> : <Text>{a.by ?? "—"}</Text> },
                  { key: "v", content: a.due ? <Lozenge appearance="moved">re-check due</Lozenge> : <Text>{a.verified}</Text> },
                  { key: "r", content: <Text>{`${a.reuse}×`}</Text> },
                ],
              }))}
              emptyView={<Text>Answers colleagues give are saved here and in Confluence.</Text>}
              rowsPerPage={15}
            />
          </Box>
        </TabPanel>

        <TabPanel>
          <Box paddingBlock="space.200">{settings ? <SettingsTab s={settings} busy={busy} act={act} /> : <Spinner />}</Box>
        </TabPanel>
      </Tabs>
    </Stack>
  );
}

function AnswerBox({ questionId, busy, act }: { questionId: string; busy: boolean; act: (fn: string, p?: Record<string, unknown>, ok?: string) => Promise<unknown> }) {
  const reply = useDraft(2);
  return (
    <>
      <TextArea key={`reply-${reply.key}`} defaultValue="" onChange={reply.onChange} placeholder="A sentence is enough" />
      <ButtonGroup>
        <Button appearance="primary" isDisabled={busy || !reply.ok} onClick={() => act("answer", { questionId, text: reply.get() }, "Thanks. Saved and credited to you.").then(reply.reset)}>
          Send answer
        </Button>
        <Button isDisabled={busy} onClick={() => act("notMe", { questionId }, "Passed on to the next colleague.")}>
          Not me
        </Button>
      </ButtonGroup>
    </>
  );
}

function SettingsTab({ s, busy, act }: { s: SettingsData; busy: boolean; act: (fn: string, p?: Record<string, unknown>, ok?: string) => Promise<unknown> }) {
  // Inputs are uncontrolled (default values + a remount key): UI Kit can echo onChange for controlled props,
  // and an echo that flips a toggle would re-render forever.
  const [form, setForm] = useState(s.settings);
  const formKey = JSON.stringify(s.settings);
  useEffect(() => setForm(s.settings), [formKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const update = (patch: Partial<SettingsData["settings"]>) => setForm((cur) => ({ ...cur, ...patch }));
  const projectOptions = useMemo(() => s.projects.map((p) => ({ label: `${p.name} (${p.key})`, value: p.key })), [s.projects]);
  const spaceOptions = useMemo(() => s.spaces.map((p) => ({ label: `${p.name} (${p.key})`, value: p.id })), [s.spaces]);
  const numberFrom = (e: unknown) => Number((e as { target?: { value?: unknown } })?.target?.value);
  return (
    <Stack space="space.300" key={formKey}>
      {!s.isAdmin ? (
        <SectionMessage appearance="information">
          <Text>Only site admins can change these settings or load sample data.</Text>
        </SectionMessage>
      ) : null}
      <Stack space="space.150">
        <Heading size="small">Where things live</Heading>
        <Stack space="space.050">
          <Label labelFor="project">Jira space for questions asked outside a work item</Label>
          <Select
            inputId="project"
            options={projectOptions}
            defaultValue={projectOptions.find((o) => o.value === s.settings.questionsProjectKey)}
            onChange={(o: { value: string } | null) => update({ questionsProjectKey: o?.value })}
          />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="space">Confluence space for saved answers (default: a new “Answers” space)</Label>
          <Select
            inputId="space"
            options={spaceOptions}
            defaultValue={spaceOptions.find((o) => o.value === s.settings.answersSpaceId)}
            onChange={(o: { value: string; label: string } | null) => update({ answersSpaceId: o?.value, answersSpaceKey: s.spaces.find((x) => x.id === o?.value)?.key })}
          />
        </Stack>
      </Stack>

      <Stack space="space.150">
        <Heading size="small">Being considerate</Heading>
        <Inline space="space.300" shouldWrap>
          <Stack space="space.050">
            <Label labelFor="cap">Max open questions per person per week</Label>
            <Textfield id="cap" type="number" defaultValue={String(s.settings.loadCap)} onChange={(e) => update({ loadCap: numberFrom(e) })} />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="timeout">Ask the next person after (hours)</Label>
            <Textfield id="timeout" type="number" defaultValue={String(s.settings.askTimeoutHours)} onChange={(e) => update({ askTimeoutHours: numberFrom(e) })} />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="verify">Ask to re-confirm answers after (days)</Label>
            <Textfield id="verify" type="number" defaultValue={String(s.settings.verifyAfterDays)} onChange={(e) => update({ verifyAfterDays: numberFrom(e) })} />
          </Stack>
        </Inline>
        <Inline space="space.100" alignBlock="center">
          <Toggle id="llm" defaultChecked={s.settings.useLlm} onChange={() => setForm((cur) => ({ ...cur, useLlm: !cur.useLlm }))} />
          <Label labelFor="llm">Use Forge LLM (Claude, hosted by Atlassian) to check documents and write up answers</Label>
        </Inline>
        <Inline>
          <Button appearance="primary" isDisabled={busy || !s.isAdmin} onClick={() => act("saveSettings", form as unknown as Record<string, unknown>, "Settings saved.")}>
            Save settings
          </Button>
        </Inline>
      </Stack>

      <Stack space="space.150">
        <Heading size="small">Sample data</Heading>
        {s.demo ? (
          <Stack space="space.100">
            <Text>
              Loaded {s.demo.issueKeys.length} resolved work items in {s.demo.projectKey} and {s.demo.pageIds.length} Confluence pages. Each topic was worked on by a real person on this site:
            </Text>
            {s.demo.people.map((p) => (
              <Text key={p.topic}>
                • {p.topic}: {p.name}
              </Text>
            ))}
            <Text weight="semibold">Try asking, in order:</Text>
            {s.demo.script.map((line, i) => (
              <Text key={i}>
                {i + 1}. “{line}”
              </Text>
            ))}
            <Inline>
              <Button appearance="danger" isDisabled={busy || !s.isAdmin} onClick={() => act("removeDemo", {}, "Sample data removed.")}>
                Remove sample data
              </Button>
            </Inline>
          </Stack>
        ) : (
          <Stack space="space.100">
            <Text>
              Creates nine resolved work items assigned to three real people on this site, two Confluence pages, and a short script to try. Everything is labelled and removed with one click.
            </Text>
            <Inline>
              <Button isDisabled={busy || !s.isAdmin} onClick={() => act("loadDemo", { projectKey: form.questionsProjectKey }, "Sample data loaded. Try the questions below.")}>
                Load sample data
              </Button>
            </Inline>
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <Home />
  </React.StrictMode>,
);
