// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionPane, type SessionPaneProps } from "./SessionPane";
import { clearComposerDraft } from "../model/draftCache";

const probes = vi.hoisted(() => ({
  pick: vi.fn(),
  composer: vi.fn(),
  transcript: vi.fn(),
  runs: [],
}));
vi.mock("./Composer", () => ({
  Composer: (props: { children?: ReactNode }) => {
    probes.composer(props);
    return createElement("div", null, props.children, createElement("textarea"));
  },
}));
vi.mock("../../projectHome/ui/ProjectHomeSections", () => ({ ProjectHomeSections: () => null }));
vi.mock("../../runpod/ui/RunpodStripSlot", () => ({
  RunpodStripSlot: ({ chat }: { chat: string }) => createElement("div", { "data-test-runpod": chat }),
}));
vi.mock("../../connections/ui/RemoteSession", () => ({
  RemoteSession: ({ render }: { render: (props: { remoteSession: boolean }) => ReactNode }) => render({ remoteSession: true }),
}));
vi.mock("../../terminal/ui/TerminalGridBackground", () => ({ TerminalGridBackground: () => null }));
vi.mock("../../projectHome/ui/ReadyCard", () => ({
  ReadyCard: () => createElement("div", { "data-test-ready-card": "" }),
}));
vi.mock("../../checklist/ui/ChecklistPane", () => ({
  ChecklistPane: () => createElement("div", { "data-test-checklist": "" }),
}));
vi.mock("../hooks/useFileDrop", () => ({ useFileDrop: () => false }));
vi.mock("../model/attachments", async (original) => ({
  ...(await original<typeof import("../model/attachments")>()),
  pickAttachments: probes.pick,
}));
vi.mock("./AgentTranscript", () => ({
  AgentTranscript: (props: { onAddToChat: (text: string) => void }) => {
    probes.transcript(props);
    return createElement(
      "button",
      { onClick: () => props.onAddToChat("Selected response") },
      "Quote response",
    );
  },
}));
vi.mock("../../orchestration/model/orchestration", async (original) => ({
  ...(await original<
    typeof import("../../orchestration/model/orchestration")
  >()),
  orchestrator: {
    subscribe: () => () => {},
    snapshot: () => probes.runs,
    hydrate: async () => {},
  },
}));
vi.mock("../../monos/model/mono", async (original) => ({
  ...(await original<typeof import("../../monos/model/mono")>()),
  monoForSession: (id: string) => id !== "chat" ? undefined : ({
    id: "mono",
    sessionId: "chat",
    name: "Captain",
    mascot: "cat",
    color: "#6ba",
    projects: [],
  }),
}));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  localStorage.clear();
  probes.transcript.mockClear();
  clearComposerDraft("chat");
  probes.pick.mockReset().mockResolvedValue([
    {
      id: "file",
      name: "note.txt",
      kind: "file",
      mimeType: "text/plain",
      size: 12,
      path: "/tmp/note.txt",
    },
  ]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearComposerDraft("chat");
  vi.unstubAllGlobals();
});
const noop = () => {};
function props(): SessionPaneProps {
  return {
    session: {
      id: "chat",
      title: "Chat",
      cwd: "/repo",
      harness: "codex",
      model: "",
      modelSettings: {},
      runtimeMode: "supervised",
      blocks: [{ id: "user", role: "user", text: "Hello" }],
      checklist: [{ text: "One", done: false }],
    },
    visible: true,
    focused: true,
    inSplit: false,
    composerFocused: false,
    recents: [],
    onFocus: noop,
    onClose: noop,
    onCwdChange: noop,
    onBranchChange: noop,
    onWorkspaceModeChange: noop,
    onWorktreeBaseChange: noop,
    onModelChange: noop,
    onModelSettingsChange: noop,
    onRuntimeModeChange: noop,
    onSubmit: noop,
    onSaveDraft: noop,
    onRemoveDraft: noop,
    onStop: noop,
    onCompactContext: () => false,
    onPlaceSessionInFolder: noop,
    onDeleteQueuedMessage: noop,
    onEditQueuedMessage: noop,
    onQueuedMessageEditingChange: noop,
    onSteerQueuedMessage: noop,
    onResumeQueue: noop,
    onUsageLimitResume: noop,
    onUsageLimitResumeAtReset: noop,
    onUsageLimitDismiss: noop,
    onApproval: noop,
    onQuestionReply: noop,
    onOpenFile: noop,
    onOpenDiff: noop,
    onOpenPlan: noop,
    onBuildPlan: noop,
    onNewTerminal: noop,
    onChecklistToggle: noop,
  };
}
function render(pane: SessionPaneProps) {
  act(() => root.render(createElement(SessionPane, pane)));
}

it("shows the Ready card and checklist pane in a Mono chat", () => {
  render(props());
  expect(container.querySelector("[data-test-ready-card]")).not.toBeNull();
  expect(container.querySelector("[data-test-checklist]")).not.toBeNull();
});

it("shows the cache timer by the Mono controls even without a context reading", () => {
  const pane = props();
  pane.monoComposerUsage = false;
  pane.session.blocks = [{
    id: "u", role: "user", text: "Hi", startedAt: Date.now() - 70_000,
    durationMs: 1_000, turnMetrics: { cacheReadTokens: 10 },
  }];
  render(pane);
  expect(container.querySelector("[data-cache-timer]")?.textContent).toBe("cache ~4 min");
});

it("does not restore a cleared Runpod seed after the pane remounts", () => {
  const pane = props();
  const id = crypto.randomUUID();
  pane.session = { ...pane.session, id, blocks: [], composerSeed: "/runpod " };
  pane.inSplit = true;
  try {
    render(pane);
    const composer = probes.composer.mock.lastCall![0];
    expect(composer.initialDraft).toBe("/runpod ");
    act(() => {
      composer.onDraftChange(composer.initialDraft);
      composer.onDraftChange("");
      root.render(null);
    });
    render(pane);
    expect(probes.composer.mock.lastCall![0].initialDraft).toBeFalsy();
  } finally {
    clearComposerDraft(id);
  }
});

it("keeps the docked split input and Ready card when focus changes", () => {
  const pane = props();
  pane.session = { ...pane.session, id: "split", blocks: [] };
  pane.inSplit = true;
  render(pane);
  const input = container.querySelector("textarea")!;
  expect(input.closest("[data-session-composer]")).not.toBeNull();
  expect(container.querySelector("[data-test-ready-card]")).not.toBeNull();
  render({ ...pane, focused: false });
  expect(container.querySelector("textarea")).toBe(input);
  render(pane);
  expect(container.querySelector("textarea")).toBe(input);
  expect(container.querySelector("[data-test-ready-card]")).not.toBeNull();
});

it.each(["split", "chat"])("only mounts Runpod above a visible local chat's composer (%s)", async (id) => {
  const pane = props();
  pane.session = { ...pane.session, id };
  await act(async () => root.render(createElement(SessionPane, pane)));
  const slot = container.querySelector("[data-test-runpod]");
  expect(slot?.getAttribute("data-test-runpod")).toBe(id);
  expect(slot!.compareDocumentPosition(container.querySelector("textarea")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => root.render(createElement(SessionPane, { ...pane, visible: false })));
  expect(container.querySelector("[data-test-runpod]")).toBeNull();
  await act(async () => root.render(createElement(SessionPane, {
    ...pane, session: { ...pane.session, cwd: "remote://host/repo" },
  })));
  expect(container.querySelector("textarea")).not.toBeNull();
  expect(container.querySelector("[data-test-runpod]")).toBeNull();
});

it.each(["split", "chat"])("shows the goals between the running jobs and the input (%s)", (id) => {
  const pane = props();
  pane.session = {
    ...pane.session,
    id,
    jobs: [{ id: "job", kind: "agent", description: "Map the code", startedAt: Date.now() }],
    progress: { goals: [{ text: "Plan", estMs: 300_000, spentMs: 0 }], current: 0 },
  };
  render(pane);
  const order = [...container.querySelectorAll("[data-jobs-strip], [data-progress-bar], textarea")]
    .map((el) => el.hasAttribute("data-jobs-strip") ? "jobs" : el.tagName === "TEXTAREA" ? "input" : "goals");
  expect(order).toEqual(["jobs", "goals", "input"]);
});
