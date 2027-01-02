// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addTrayNote, trayNotes } from "../../reviewNotes/model/noteTray";
import { formatReviewNotes } from "../../reviewNotes/model/reviewNotes";
import { resetHeldNotes } from "../../reviewNotes/model/heldNotes";
import { resetSavedChatState } from "../data/chatStateStore";
import { resetComposerDrafts } from "../model/draftCache";
import { Composer } from "./Composer";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));

type Props = Partial<ComponentProps<typeof Composer>>;

const onSubmit = vi.fn();
const onBtwCommand = vi.fn();
const onStop = vi.fn();
let recallEdit: () => void;
let root: Root;
let box: HTMLDivElement;
let field: HTMLTextAreaElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetSavedChatState();
  resetComposerDrafts();
  resetHeldNotes();
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});

afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render(extra: Props = {}) {
  await act(async () => root.render(
    <Composer
      sessionId="chat" harness="codex" model="" runtimeMode="supervised"
      executionCwd="/repo" hideTopBar focused={false} onFocus={vi.fn()}
      onSubmit={onSubmit} onStop={onStop} onBtwCommand={onBtwCommand}
      editLastTurnSupported lastTurnRecall={{ text: "Original", attachments: [] }}
      onRecallLastTurnReady={(recall) => { recallEdit = recall; }}
      onCwdChange={vi.fn()} onModelChange={vi.fn()} onRuntimeModeChange={vi.fn()}
      {...extra}
    />,
  ));
  field = box.querySelector("textarea:not([readonly])")!;
}

function add(body: string) {
  act(() => {
    addTrayNote("chat", { kind: "preview", path: "a.html" }, body);
  });
}

const block = () => formatReviewNotes(trayNotes("chat"));

function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function enter() {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}

const send = () => box.querySelector<HTMLButtonElement>('[aria-label="Send"]');
const click = (el: Element) => act(async () => (el as HTMLElement).click());

describe("Composer review notes", () => {
  it("sends the notes under the typed text and then empties the tray", async () => {
    await render();
    add("shorter");
    const expected = `Fix it\n\n${block()}`;
    type("Fix it");
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe(expected);
    expect(trayNotes("chat")).toHaveLength(0);
    expect(field.value).toBe("");
    expect(box.querySelector("[data-notes-chip]")).toBeNull();
  });

  it("sends the notes with a message for the Operator or for Runpod", async () => {
    await render();
    for (const word of ["/operator", "/runpod"]) {
      onSubmit.mockClear();
      add("shorter");
      const expected = `${word} fix it\n\n${block()}`;
      type(`${word} fix it`);
      await enter();
      expect(onSubmit.mock.calls[0][0]).toBe(expected);
      expect(trayNotes("chat")).toHaveLength(0);
    }
  });

  it("leaves the focus in an open note box when the agent's turn ends", async () => {
    await render({ focused: true, busy: true });
    // The note box of a plan, picture or diff: drawn outside the composer.
    const noteBox = document.createElement("div");
    noteBox.setAttribute("data-note-box", "");
    const note = document.createElement("textarea");
    noteBox.append(note);
    document.body.append(noteBox);
    note.focus();
    expect(document.activeElement).toBe(note);

    await render({ focused: true, busy: false });
    expect(document.activeElement).toBe(note);
    noteBox.remove();
  });

  it("enables Send for notes alone and sends them", async () => {
    await render();
    expect(send()!.disabled).toBe(true);
    add("shorter");
    expect(send()!.disabled).toBe(false);
    const expected = block();
    await click(send()!);
    expect(onSubmit.mock.calls[0][0]).toBe(expected);
    expect(trayNotes("chat")).toHaveLength(0);
  });

  it("keeps Stop on the button while busy, and Enter still queues the notes", async () => {
    await render({ busy: true });
    add("shorter");
    expect(box.querySelector('[aria-label="Stop"]')).not.toBeNull();
    const expected = block();
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe(expected);
  });

  it("removes only the notes that went", async () => {
    onSubmit.mockImplementationOnce(() => {
      addTrayNote("chat", { kind: "preview", path: "a.html" }, "late");
      return true;
    });
    await render();
    add("early");
    type("Go");
    await enter();
    expect(trayNotes("chat").map((note) => note.body)).toEqual(["late"]);
  });

  it("keeps the notes and gives back only the typed text when refused", async () => {
    onSubmit.mockReturnValueOnce(false);
    await render();
    add("shorter");
    type("Fix it");
    await enter();
    expect(field.value).toBe("Fix it");
    expect(trayNotes("chat")).toHaveLength(1);
    const expected = `Fix it\n\n${block()}`;
    await enter();
    expect(onSubmit.mock.calls[1][0]).toBe(expected);
  });

  it("leaves held notes behind", async () => {
    await render();
    add("shorter");
    await click(box.querySelector('[aria-label="Hold notes back"]')!);
    expect(send()!.disabled).toBe(true);
    type("Hello");
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe("Hello");
    expect(trayNotes("chat")).toHaveLength(1);
  });

  it("does not add notes to a slash command, a shell command or a side question", async () => {
    await render();
    add("shorter");
    for (const text of ["/review this", "!ls"]) {
      type(text);
      // Escape drops the command picker so Enter sends.
      act(() => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await click(send()!);
      expect(onSubmit.mock.calls[onSubmit.mock.calls.length - 1][0]).toBe(text);
    }
    // Typing `/btw ` moves the text into the side question at once.
    type("/btw why");
    expect(onBtwCommand.mock.calls[0][0]).toBe("why");
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(trayNotes("chat")).toHaveLength(1);
  });

  it("does not add notes to an edit of an earlier message", async () => {
    await render();
    add("shorter");
    act(() => recallEdit());
    expect(box.querySelector("[data-notes-chip]")!.textContent).toBe("1 note");
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe("Original");
    expect(trayNotes("chat")).toHaveLength(1);
  });

  it("has no notes chip on a side question box", async () => {
    await render({ textOnly: true });
    add("shorter");
    expect(box.querySelector("[data-notes-chip]")).toBeNull();
    type("Why");
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe("Why");
  });

  it("Send notes sends the notes and leaves the typed text", async () => {
    await render();
    add("shorter");
    type("half typed");
    const expected = block();
    await click(box.querySelector("[data-notes-chip] button")!);
    await click(document.querySelector("[data-notes-send]")!);
    expect(onSubmit).toHaveBeenCalledWith(expected, [], { intent: "default" });
    expect(field.value).toBe("half typed");
    expect(trayNotes("chat")).toHaveLength(0);
  });

  it("Send notes takes an attached inbox item with it", async () => {
    const inboxCard = {
      provider: "github", kind: "issue", identifier: "#7", title: "Fix it",
      url: "https://example.test/7", source: "repo", labels: [], prompt: "Work on issue 7",
    } as NonNullable<Props["inboxCard"]>;
    await render({ inboxCard });
    add("shorter");
    const expected = `Work on issue 7\n\n${block()}`;
    await click(box.querySelector("[data-notes-chip] button")!);
    await click(document.querySelector("[data-notes-send]")!);
    expect(onSubmit).toHaveBeenCalledWith(expected, [], { intent: "default" });
  });

  it("Send notes keeps them when refused", async () => {
    onSubmit.mockReturnValueOnce(false);
    await render();
    add("shorter");
    await click(box.querySelector("[data-notes-chip] button")!);
    await click(document.querySelector("[data-notes-send]")!);
    expect(trayNotes("chat")).toHaveLength(1);
    expect(document.querySelector("[data-notes-tray]")).not.toBeNull();
  });

  it("Put in message box appends the notes to the text and empties the tray", async () => {
    await render();
    add("shorter");
    type("Typed");
    const expected = `Typed\n\n${block()}`;
    await click(box.querySelector("[data-notes-chip] button")!);
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Put in message box")!);
    expect(field.value).toBe(expected);
    expect(trayNotes("chat")).toHaveLength(0);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
  });
});
