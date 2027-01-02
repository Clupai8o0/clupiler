// @vitest-environment happy-dom
import { rememberSentKeys } from "../model/sentKeys";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionPane, type SessionPaneProps } from "./SessionPane";
import {
  clearComposerDraft, getComposerDraft, getComposerStash, setComposerAttachments, setComposerDraft, setComposerMcpTags,
} from "../model/draftCache";
import { getMonoTranscriptPage } from "../data/sessionStore";

vi.mock("../hooks/useFileDrop", () => ({ useFileDrop: () => false }));
vi.mock("../../connections/ui/RemoteSession", () => ({
  RemoteSession: ({ render }: { render: (props: { remoteSession: boolean }) => ReactNode }) =>
    render({ remoteSession: true }),
}));
vi.mock("../data/sessionStore", async (original) => ({
  ...(await original<typeof import("../data/sessionStore")>()),
  getMonoTranscriptPage: vi.fn(),
}));
vi.mock("../../orchestration/model/orchestration", async (original) => {
  const runs: unknown[] = [];
  return {
    ...(await original<typeof import("../../orchestration/model/orchestration")>()),
    orchestrator: { subscribe: () => () => {}, snapshot: () => runs, hydrate: async () => {} },
  };
});
vi.mock("../../projectHome/ui/ReadyCard", () => ({ ReadyCard: () => null }));
vi.mock("../../monos/model/mono", async (original) => ({
  ...(await original<typeof import("../../monos/model/mono")>()),
  monoForSession: (id: string) => id === "mono"
    ? { id, sessionId: id, name: "Captain", mascot: "cat", color: "#6ba", projects: [] }
    : undefined,
}));

let container: HTMLDivElement;
let root: Root;
const submit = vi.fn();
const noop = () => {};
const file = {
  id: "file", name: "note.txt", kind: "file" as const,
  path: "/tmp/note.txt", mimeType: "text/plain", size: 12,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  submit.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  for (const id of ["chat", "other", "mono"]) clearComposerDraft(id);
  vi.unstubAllGlobals();
});

async function openChat(id = "chat", session: Partial<SessionPaneProps["session"]> = {}, remote = false) {
  await act(async () => root.render(
    <SessionPane
      key={id}
      session={{
        id, title: "Chat", cwd: remote ? "remote://host/repo" : "/repo", harness: "claude", model: "",
        modelSettings: {}, runtimeMode: "supervised",
        blocks: [
          { id: "a", role: "user", text: "/mono first" },
          { id: "b", role: "assistant", text: "ok" },
          { id: "c", role: "user", text: "second", attachments: [file], providerTurnId: "turn" },
        ],
        ...session,
      }}
      visible focused composerFocused inSplit={false} recents={[]}
      editLastTurnLocked={remote}
      onFocus={noop} onClose={noop} onCwdChange={noop} onBranchChange={noop}
      onWorkspaceModeChange={noop} onWorktreeBaseChange={noop} onModelChange={noop}
      onModelSettingsChange={noop} onRuntimeModeChange={noop} onSubmit={submit}
      onSaveDraft={noop} onRemoveDraft={noop} onStop={noop} onCompactContext={() => false}
      onPlaceSessionInFolder={noop} onDeleteQueuedMessage={noop} onEditQueuedMessage={noop}
      onQueuedMessageEditingChange={noop} onSteerQueuedMessage={noop} onResumeQueue={noop}
      onUsageLimitResume={noop} onUsageLimitResumeAtReset={noop} onUsageLimitDismiss={noop}
      onApproval={noop} onQuestionReply={noop} onOpenFile={noop} onOpenDiff={noop}
      onOpenPlan={noop} onBuildPlan={noop} onNewTerminal={noop}
    />,
  ));
  return container.querySelector<HTMLTextAreaElement>("textarea.composer-field, textarea[aria-label='Message Captain']")!;
}

async function key(field: HTMLTextAreaElement, key: string, ctrlKey = false) {
  const event = new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true });
  await act(async () => { field.dispatchEvent(event); });
  return event.defaultPrevented;
}

async function type(field: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each(["chat", "mono"])("steps through Claude prompts and back to empty in %s", async (id) => {
  const field = await openChat(id);
  await key(field, "ArrowUp");
  expect(field.value).toBe("second");
  await key(field, "ArrowUp");
  expect(field.value).toBe("first");
  await key(field, "ArrowDown");
  expect(field.value).toBe("second");
  await key(field, "ArrowDown");
  expect(field.value).toBe("");
  expect(submit).not.toHaveBeenCalled();
});

it("keeps the recall caret in place through a streaming update", async () => {
  const field = await openChat();
  await key(field, "ArrowUp");
  await openChat("chat", { busy: true });
  expect(field.selectionStart).toBe(0);
  await key(field, "ArrowUp");
  expect(field.value).toBe("first");
});

it("recalls in a locked, busy remote chat with a queue and leaves edited text alone", async () => {
  const field = await openChat("chat", {
    busy: true,
    queuedMessages: [{ id: "next", text: "later", attachments: [] }],
  }, true);
  await key(field, "ArrowUp");
  expect(field.value).toBe("second");
  field.setSelectionRange(2, 2);
  expect(await key(field, "ArrowUp")).toBe(false);
  expect(await key(field, "ArrowDown")).toBe(false);
  await type(field, "changed");
  await type(field, "second");
  expect(await key(field, "ArrowDown")).toBe(false);
  field.setSelectionRange(0, 0);
  expect(await key(field, "ArrowUp")).toBe(false);
  expect(field.value).toBe("second");
});

it("includes earlier prompts loaded into a Mono transcript", async () => {
  vi.mocked(getMonoTranscriptPage).mockResolvedValueOnce({
    blocks: [{ id: "old", role: "user", text: "older page" }],
    before: null,
    hasNewer: true,
  });
  const field = await openChat("mono", { monoTranscript: { before: 20, firstBlockId: "a" } });
  await act(async () => {
    container.querySelector(".agent-transcript")!.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
  });
  expect(container.textContent).toContain("older page");
  for (let i = 0; i < 3; i++) await key(field, "ArrowUp");
  expect(field.value).toBe("older page");
});

it("sends a recall as new text, while Edit still resends the turn with its file", async () => {
  const field = await openChat("chat", { harness: "codex" });
  await key(field, "ArrowUp");
  expect(container.querySelector("[data-composer-editing]")).toBeNull();
  await key(field, "Enter");
  expect(submit).toHaveBeenCalledWith("chat", "second", [], { intent: "default" });
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit and resend"]')!.click());
  expect(container.querySelector("[data-composer-editing]")).not.toBeNull();
  await key(field, "Enter");
  expect(submit).toHaveBeenLastCalledWith("chat", "second", [file], expect.objectContaining({ resendEdited: true }));
});

it("leaves recall when Edit brings back the same prompt", async () => {
  const field = await openChat("chat", { harness: "codex" });
  await key(field, "ArrowUp");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit and resend"]')!.click());
  field.setSelectionRange(field.value.length, field.value.length);
  expect(await key(field, "ArrowDown")).toBe(false);
  expect(field.value).toBe("second");
  expect(container.querySelector("[data-composer-editing]")).not.toBeNull();
});

it.each([false, true])("shows the rejected edit and chip before another edit (remount %s)", async (remount) => {
  const field = await openChat("chat", { harness: "codex" });
  await type(field, "/stash later");
  await key(field, "Enter");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit and resend"]')!.click());
  await key(field, "Enter");
  expect(field.value).toBe("later");
  if (remount) await openChat("other");
  const visible = remount ? await openChat("chat", { harness: "codex" }) : field;
  await act(async () => submit.mock.calls[0][3].onResendRejected({ providerRewound: false }));
  expect(visible.value).toBe("second");
  expect(container.textContent).toContain("Stashed: later");
  expect(getComposerStash("chat")).toBe("later");
  expect(container.querySelector("[data-composer-editing]")).not.toBeNull();
});

it.each(["chat", "mono"])("recalls a key sent on purpose as its marker in %s", async (id) => {
  const sent = "sk-" + "Ab9d".repeat(8);
  const field = await openChat(id, { blocks: [
    { id: "a", role: "user", text: "first" },
    { id: "b", role: "user", text: "use " + sent },
    { id: "c", role: "user", text: "Bearer" + sent },
  ] });
  // What the message box keeps when such a key is sent on purpose.
  rememberSentKeys("Bearer" + sent, "Bearer[key hidden ····Ab9d]");
  await key(field, "ArrowUp");
  expect(field.value).toBe("Bearer[key hidden ····Ab9d]");
  await key(field, "ArrowUp");
  expect(field.value).toBe("use [key hidden ····Ab9d]");
  await key(field, "ArrowUp");
  expect(field.value).toBe("first");
  await key(field, "ArrowDown");
  expect(field.value).toBe("use [key hidden ····Ab9d]");
});

it("steps past a prompt with Windows newlines", async () => {
  const field = await openChat("chat", { blocks: [
    { id: "a", role: "user", text: "first" },
    { id: "b", role: "user", text: "line one\r\nline two" },
  ] });
  await key(field, "ArrowUp");
  expect(field.value).toBe("line one\nline two");
  await key(field, "ArrowUp");
  expect(field.value).toBe("first");
});

it("keeps a newer stash and draft if an edited resend fails after remount", async () => {
  const field = await openChat("chat", { harness: "codex" });
  await type(field, "/stash old");
  await key(field, "Enter");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit and resend"]')!.click());
  await key(field, "Enter");
  const reject = submit.mock.calls[0][3].onResendRejected;
  await openChat("other");
  const fresh = await openChat("chat", { harness: "codex" });
  await type(fresh, "new stash");
  await key(fresh, "s", true);
  await type(fresh, "new draft");
  await act(async () => reject({ providerRewound: false }));
  expect(getComposerStash("chat")).toBe("new stash");
  expect(getComposerDraft("chat")).toBe("new draft");
});

it("keeps indentation when stashing code after a newline", async () => {
  const field = await openChat();
  await type(field, "/stash\n  a\n    b");
  await key(field, "Enter");
  await key(field, "s", true);
  expect(field.value).toBe("  a\n    b");
});

it("stashes locally, swaps with Ctrl+S, restores with /stash and leaves files in place", async () => {
  setComposerAttachments("chat", [file]);
  const field = await openChat();
  await type(field, "/stash a thought");
  await key(field, "Enter");
  expect(field.value).toBe("");
  expect(container.textContent).toContain("Stashed: a thought");
  await type(field, "something else");
  expect(await key(field, "s", true)).toBe(true);
  expect(field.value).toBe("a thought");
  expect(container.textContent).toContain("Stashed: something else");
  await type(field, "/stash");
  await key(field, "Enter");
  expect(field.value).toBe("something else");
  expect(container.textContent).not.toContain("Stashed:");
  expect(submit).not.toHaveBeenCalled();
  await key(field, "Enter");
  expect(submit).toHaveBeenCalledWith("chat", "something else", [expect.objectContaining({ id: file.id })], { intent: "default" });
});

it("offers /stash only where it runs as a local command", async () => {
  const field = await openChat();
  await type(field, "/sta");
  expect(container.querySelector("[data-skill-picker]")?.textContent).toContain("/stash");
  await type(field, "text /sta");
  expect(container.querySelector("[data-skill-picker]")?.textContent ?? "").not.toContain("/stash");
});

it("keeps /stash available while a worktree is missing", async () => {
  const field = await openChat("chat", { worktreeRemoved: true });
  await type(field, "/stash later");
  expect(container.querySelector<HTMLButtonElement>("button.composer-send")?.disabled).toBe(false);
  await key(field, "Enter");
  expect(field.value).toBe("");
  expect(container.textContent).toContain("Stashed: later");
  expect(submit).not.toHaveBeenCalled();
});

it("blocks repeated Enter on the focused Send button after a swap", async () => {
  const field = await openChat("chat", { busy: true });
  await type(field, "private");
  await key(field, "s", true);
  await type(field, "new message");
  const send = container.querySelector<HTMLButtonElement>("button.composer-send")!;
  await act(async () => {
    send.focus();
    send.click();
  });
  const repeat = new KeyboardEvent("keydown", {
    key: "Enter", repeat: true, bubbles: true, cancelable: true,
  });
  await act(async () => {
    if (send.dispatchEvent(repeat)) send.click();
  });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(field.value).toBe("private");
});

it("keeps text in the box when it is too large to stash", async () => {
  const field = await openChat();
  const length = 2 * 1024 * 1024 + 1;
  await type(field, "x".repeat(length));
  await key(field, "s", true);
  expect(field.value.length).toBe(length);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("too long to stash");
  expect(submit).not.toHaveBeenCalled();
});

it("keeps a stash per chat through remount, Restore swaps and Discard keeps the draft", async () => {
  const first = await openChat();
  const text = "a".repeat(41);
  await type(first, text);
  await key(first, "s", true);
  await openChat("other");
  expect(container.textContent).not.toContain("Stashed:");
  const field = await openChat();
  expect(container.textContent).toContain(`Stashed: ${text.slice(0, 40)}…`);
  await type(field, "another draft");
  const click = (label: string) => act(async () => {
    [...container.querySelectorAll("button")].find((button) => button.textContent === label)!.click();
  });
  await click("Restore");
  expect(field.value).toBe(text);
  expect(container.textContent).toContain("Stashed: another draft");
  await click("Discard");
  expect(field.value).toBe(text);
  expect(container.textContent).not.toContain("Stashed:");
});

it("keeps a picked MCP server with its stashed text when changing chats", async () => {
  setComposerDraft("chat", "@mcp/docs find it");
  setComposerMcpTags("chat", [{
    token: "@mcp/docs",
    server: { provider: "claude", name: "docs", scope: "user", configPath: "/docs", transport: "stdio" },
  }]);
  await key(await openChat(), "s", true);
  await openChat("other");
  const field = await openChat();
  await key(field, "s", true);
  await key(field, "Enter");
  expect(submit.mock.calls[0][1]).toContain('Use the configured server "docs" (claude)');
});

it("brings the stash back only after an accepted send", async () => {
  const field = await openChat();
  await type(field, "held");
  await key(field, "s", true);
  await type(field, "send first");
  submit.mockReturnValueOnce(false);
  await key(field, "Enter");
  expect(field.value).toBe("send first");
  expect(container.textContent).toContain("Stashed: held");
  await key(field, "Enter");
  expect(field.value).toBe("held");
  expect(getComposerDraft("chat")).toBe("held");
  expect(container.textContent).not.toContain("Stashed:");
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true }));
  });
  expect(submit).toHaveBeenCalledTimes(2);
  expect(field.value).toBe("held");
});

it("has the next draft ready when the first send remounts the box", async () => {
  const field = await openChat();
  await type(field, "/stash first thought");
  await key(field, "Enter");
  await type(field, "first send");
  let atSend: string | undefined;
  submit.mockImplementationOnce(() => { atSend = getComposerDraft("chat"); });
  await key(field, "Enter");
  expect(atSend).toBe("first thought");
  await openChat("other");
  const fresh = await openChat();
  expect(fresh.value).toBe("first thought");
  expect(container.textContent).not.toContain("Stashed:");
  await key(fresh, "s", true);
  expect(fresh.value).toBe("");
  await key(fresh, "s", true);
  expect(fresh.value).toBe("first thought");
});
