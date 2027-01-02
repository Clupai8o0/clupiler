// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { MonoComposer } from "../../monos/ui/MonoComposer";
import { QuickComposer } from "../../quick-composer/ui/QuickComposer";
import { clearComposerDraft, getComposerDraft } from "../model/draftCache";
import { hideKeys } from "../../../shared/lib/pastedKeys";
import { Composer } from "./Composer";
import { MessageQueue } from "./MessageQueue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../quick-composer/ui/useQuickPickerMotion", () => ({ useQuickPickerMotion: () => {} }));
vi.mock("../../quick-composer/ui/QuickWorkspaceControls", () => ({ QuickWorkspaceControls: () => null }));
vi.mock("../../quick-composer/ui/QuickModelSelector", () => ({ QuickModelSelector: () => null }));
vi.mock("../../quick-composer/model/quickComposer", async (actual) => ({
  ...(await actual<object>()),
  loadQuickProjects: () => ["/repo"],
  initialQuickChoice: () => ({ harness: "codex", model: "test" }),
  resolveQuickModel: () => ({ harness: "codex", id: "test", name: "Test" }),
}));

const key = "sk-" + "Ab9d".repeat(8);
const marker = "[key hidden ····Ab9d]";
const onSubmit = vi.fn();
const onDraftChange = vi.fn();
const onSaveDraft = vi.fn();
const onBtwCommand = vi.fn();
let toggleEdit: () => void;
let root: Root;
let box: HTMLDivElement;
let field: HTMLTextAreaElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearComposerDraft("chat");
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "write_attachment") return "/tmp/pasted-text.txt";
    if (command === "quick_composer_submit") {
      onSubmit((args as { request: { prompt: string } }).request.prompt);
    }
    return [];
  });
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});

afterEach(() => {
  act(() => root.unmount());
  box.remove();
  clearComposerDraft("chat");
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render(which: string, sessionId = "chat", enabled = true) {
  const props = { sessionId, onSubmit, onDraftChange: (value: string) => onDraftChange(value), enabled };
  await act(async () => root.render(
    which === "Mono" ? <MonoComposer {...props} name="Captain" /> :
    which === "quick" ? <QuickComposer onShown={() => {}} /> :
    <Composer
      {...props} harness="codex" model="" runtimeMode="supervised"
      executionCwd="/repo" hideTopBar focused={false} onFocus={vi.fn()}
      canSaveDraft onSaveDraft={onSaveDraft} onBtwCommand={onBtwCommand}
      editLastTurnSupported lastTurnRecall={{ text: "Original", attachments: [] }}
      onRecallLastTurnReady={(recall) => { toggleEdit = recall; }}
      onCwdChange={vi.fn()} onModelChange={vi.fn()} onRuntimeModeChange={vi.fn()}
    />,
  ));
  field = box.querySelector("textarea:not([readonly])")!;
}

function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function paste(text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files: [], items: [], getData: (kind: string) => kind === "text/plain" ? text : "" },
  });
  act(() => { field.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
}

async function enter() {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

async function click(label: string) {
  const button = [...box.querySelectorAll("button")].find(
    (item) => item.textContent === label || item.getAttribute("aria-label") === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

describe.each(["main", "Mono", "quick"])("%s composer", (which) => {
  it("replaces the selection before saving and only sends the marker", async () => {
    await render(which);
    type("use this here");
    field.setSelectionRange(4, 8);
    paste(key);
    expect(field.value).toBe("use " + marker + " here");
    expect(field.selectionStart).toBe(4 + marker.length);
    if (which === "main") {
      expect(box.querySelector(".composer-highlight .text-accent")?.textContent).toBe(marker);
    }
    expect(box.textContent).toContain("A key was hidden before it reached the agent.");
    if (which !== "quick") {
      expect(onDraftChange).toHaveBeenLastCalledWith(field.value);
      expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
    }
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe("use " + marker + " here");
    expect(box.textContent).not.toContain("Undo");
  });

  it("restores only in memory for one message", async () => {
    await render(which);
    paste(key);
    await click("Undo");
    expect(field.value).toBe(key);
    type(key + " please");
    expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
    if (which === "Mono") expect(getComposerDraft("chat")).toBe(marker + " please");
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe(key + " please");
    type(key);
    await enter();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("blocks repeated Enter and honours both explicit actions", async () => {
    await render(which);
    type(key);
    expect(box.textContent).not.toContain("Hide and send");
    await enter();
    await enter();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(box.textContent).toContain("This message has what looks like a key.");
    await click("Hide and send");
    expect(onSubmit.mock.calls[0][0]).toBe(marker);
    type(key);
    await enter();
    await click("Send as is");
    expect(onSubmit.mock.calls[1][0]).toBe(key);
    expect(field.value).toBe("");
  });

  it("does not let Undo approve another key or a stale confirmation", async () => {
    await render(which);
    paste(key);
    await click("Undo");
    type(key + " " + key + "2");
    await enter();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(box.textContent).toContain("Hide and send");
    type(key + "3");
    if (box.textContent!.includes("Send as is")) await click("Send as is");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("discards Undo when dismissed", async () => {
    await render(which);
    paste(key);
    await click("Dismiss key notice");
    expect(box.textContent).not.toContain("Undo");
    expect(field.value).toBe(marker);
  });

  it("keeps edits around an undone marker and retires approval on clear", async () => {
    await render(which);
    paste("use " + key + " here");
    type("please use " + marker + " there");
    await click("Undo");
    expect(field.value).toBe("please use " + key + " there");
    type("");
    type(key);
    await enter();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("recognises keys that span the clipboard and the caret", async () => {
    await render(which);
    type("API_KEY=");
    paste(key.slice(3));
    expect(field.value).toBe("API_KEY=" + marker);
    expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key.slice(3)));
    await click("Undo");
    await enter();
    expect(onSubmit.mock.calls[0][0]).toBe("API_KEY=" + key.slice(3));
  });

  it("never restores a removed paste over an older matching marker", async () => {
    await render(which);
    paste(key);
    type(marker + " ");
    paste("sk-XYZ" + key.slice(3));
    type(marker + " ");
    if (box.textContent!.includes("Undo")) await click("Undo");
    expect(field.value).toBe(marker + " ");
  });
});

it.each(["main", "Mono"])("retires Undo in a hidden %s chat", async (which) => {
  await render(which);
  paste(key);
  await render(which, "chat", false);
  await render(which);
  expect(box.textContent).not.toContain("Undo");
  expect(field.value).toBe(marker);
});

it.each(["main", "Mono"])("keeps a restored key out of the %s draft during a switch", async (which) => {
  await render(which);
  paste(key);
  await click("Undo");
  type(key + " still editing");
  await render(which, "chat", false);
  await render(which);
  expect(field.value).toBe(marker + " still editing");
  expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
});

it.each(["main", "Mono"])("keeps only the masked draft when %s rejects a send", async (which) => {
  await render(which);
  paste(key);
  await click("Undo");
  onSubmit.mockReturnValueOnce(false);
  await enter();
  expect(onSubmit.mock.calls[0][0]).toBe(key);
  expect(field.value).toBe(marker);
  expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
  await enter();
  expect(onSubmit.mock.calls[1][0]).toBe(marker);
});

it("re-hides an undone key when Quick closes", async () => {
  await render("quick");
  paste(key);
  await click("Undo");
  await click("Close composer");
  expect(field.value).toBe(marker);
});

it("tracks restored keys across programmatic edits in Quick", async () => {
  await render("quick");
  paste(key);
  await click("Undo");
  field.setSelectionRange(0, 0);
  paste(key + " ");
  type(marker + " " + key + " more");
  await click("Close composer");
  expect(field.value).toBe(marker + " " + marker + " more");
});

it("keeps one marker after deleting one of two identical restored keys", async () => {
  await render("main");
  paste(key + " " + key);
  await click("Undo");
  type(key);
  await render("main", "chat", false);
  expect(field.value).toBe(marker);
});

it("keeps both remaining keys masked when the first of three is removed", async () => {
  await render("main");
  paste(key.replace("Ab9d", "Y6gX") + " " + key + " " + key);
  await click("Undo");
  type(key + " " + key);
  expect(onDraftChange).toHaveBeenLastCalledWith(marker + " " + marker);
});

it("does not restore into a literal marker from the same paste", async () => {
  await render("main");
  paste(marker + " " + key);
  type(marker + " ");
  if (box.textContent!.includes("Undo")) await click("Undo");
  expect(field.value).toBe(marker + " ");
});

it("stashes an undone key as its marker and asks again before it is sent", async () => {
  await render("main");
  paste(key);
  await click("Undo");
  expect(field.value).toBe(key);
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  });
  expect(field.value).toBe("");
  expect(box.textContent).toContain("Stashed: " + marker);
  expect(box.textContent).not.toContain(key);
  await click("Restore");
  expect(field.value).toBe(marker);
  expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
  type(key);
  await enter();
  expect(onSubmit).not.toHaveBeenCalled();
});

it("stashes an undone key as its marker when it has lost its word boundary", async () => {
  await render("main");
  type("Bearer");
  paste(key);
  await click("Undo");
  expect(field.value).toBe("Bearer " + key);
  // The person closes the gap again: only the known place finds the key.
  type("Bearer" + key);
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  });
  expect(box.textContent).toContain("Stashed: Bearer" + marker);
  expect(box.textContent).not.toContain(key);
  await click("Restore");
  expect(field.value).toBe("Bearer" + marker);
});

it("keeps a pasted key apart from the word it was pasted against", async () => {
  await render("main");
  type("Please explain this");
  act(() => field.setSelectionRange(0, 0));
  paste(key);
  expect(field.value).toBe(marker + "Please explain this");
  await click("Undo");
  expect(field.value).toBe(key + " Please explain this");
  type(key + " Please explain this!");
  expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
});

it.each(["main", "Mono"])("sends an undone key once, with the word after it, in %s", async (which) => {
  await render(which);
  type("Please explain this");
  act(() => field.setSelectionRange(0, 0));
  paste(key);
  await click("Undo");
  await enter();
  expect(onSubmit).toHaveBeenCalledOnce();
  expect(onSubmit.mock.calls[0][0]).toBe(key + " Please explain this");
});

it.each(["main", "Mono"])("hides an undone key without the word typed against it in %s", async (which) => {
  await render(which);
  type("Please explain this");
  act(() => field.setSelectionRange(0, 0));
  paste(key);
  await click("Undo");
  // The space Undo put in is taken out again, and another key is typed.
  const other = "sk-" + "Zx7q".repeat(8);
  type(key + "Please explain this " + other);
  await enter();
  await click("Hide and send");
  expect(onSubmit.mock.calls[0][0]).toBe(marker + "Please explain this [key hidden ····Zx7q]");
});

it.each(["main", "Mono"])("hides a whole key block written around an undone key in %s", async (which) => {
  await render(which);
  paste(key);
  await click("Undo");
  const other = "sk-" + "Zx7q".repeat(8);
  const dashes = "-".repeat(5);
  // Typed after it, then in front of it, so the undone key keeps its place.
  const after = `${key} ${other}\n${dashes}END PRIVATE KEY${dashes} done`;
  type(after);
  type(`${dashes}BEGIN PRIVATE KEY${dashes}\n${after}`);
  await enter();
  await click("Hide and send");
  const sent = onSubmit.mock.calls[0][0];
  expect(sent).not.toContain(key);
  expect(sent).not.toContain(other);
  expect(sent).toMatch(/ done$/);
});

it.each(["main", "Mono"])("sets an undone key apart from the word it touches, in the box and when sent, in %s", async (which) => {
  await render(which);
  type("Bearer");
  paste(key);
  expect(field.value).toBe("Bearer" + marker);
  await click("Undo");
  expect(field.value).toBe("Bearer " + key);
  // Closed up again by hand, it is still sent in a form any later scan finds.
  type("Bearer" + key);
  await enter();
  const sent = onSubmit.mock.calls[0][0];
  expect(sent).toBe("Bearer " + key);
  expect(hideKeys(sent).text).toBe("Bearer " + marker);
});

it("hides every key when two undone keys are joined and a third is typed", async () => {
  await render("main");
  paste(key);
  await click("Undo");
  type(key + " ");
  act(() => field.setSelectionRange(field.value.length, field.value.length));
  const second = "sk-" + "Zx7q".repeat(8);
  paste(second);
  await click("Undo");
  const third = "sk-" + "Mn4p".repeat(8);
  type(key + "-" + second + " " + third);
  await enter();
  await click("Hide and send");
  const sent = onSubmit.mock.calls[0][0];
  for (const secret of [key, second, third]) expect(sent).not.toContain(secret);
});

it("keeps the text after an unfinished key block pasted in front of it", async () => {
  await render("main");
  type("\n\nMy notes stay here.");
  act(() => field.setSelectionRange(0, 0));
  paste("-----BEGIN PRIVATE KEY-----\n" + "Ab9d".repeat(12));
  expect(field.value).toContain("[key hidden");
  expect(field.value.endsWith("\n\nMy notes stay here.")).toBe(true);
  expect(field.value).not.toContain("Ab9dAb9d");
});

it("hides a key pasted into a queued message being edited", async () => {
  const onEdit = vi.fn();
  await act(async () => root.render(
    <MessageQueue
      messages={[{ id: "q1", text: "later", attachments: [] } as never]}
      onDelete={vi.fn()} onEdit={onEdit} onSteer={vi.fn()} onMove={vi.fn()}
    />,
  ));
  await click("Edit queued message");
  field = box.querySelector("textarea")!;
  act(() => field.setSelectionRange(field.value.length, field.value.length));
  paste(" " + key);
  expect(field.value).toBe("later " + marker);
  await click("Save queued message");
  expect(JSON.stringify(onEdit.mock.calls)).not.toContain(key);
});

it("retires Undo if a copy of the marker is pasted", async () => {
  await render("main");
  paste(key);
  field.setSelectionRange(0, 0);
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files: [], items: [], getData: () => marker },
  });
  act(() => { field.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(false);
  type(marker + marker);
  type(marker);
  expect(box.textContent).not.toContain("Undo");
});

it("checks the caret again when a large file is pasted as text", async () => {
  await render("main");
  const tail = "\n" + "x".repeat(32768);
  paste(key.slice(3) + tail);
  await act(async () => {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("write_attachment", expect.anything()));
  });
  type("API_KEY=");
  await click("Paste as text instead");
  expect(field.value.slice(0, 50)).toBe(("API_KEY=" + marker + tail).slice(0, 50));
  expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key.slice(3)));
});

it.each([true, false])("checks the caret and keeps Undo for a masked file (convert first: %s)", async (convert) => {
  await render("main");
  const tail = "\n" + "x".repeat(32768);
  paste(key.slice(3) + "\n" + key + tail);
  await act(async () => {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("write_attachment", expect.anything()));
  });
  type("API_KEY=");
  if (convert) await click("Paste as text instead");
  await click("Undo");
  expect(field.value.slice(0, 80)).toBe(("API_KEY=" + key.slice(3) + "\n" + key + tail).slice(0, 80));
  expect(onDraftChange.mock.lastCall?.[0].slice(0, 80))
    .toBe(("API_KEY=" + marker + "\n" + marker + tail).slice(0, 80));
});

it("keeps Undo when transferring a masked file to the textarea", async () => {
  await render("main");
  paste(key + "\n" + "x".repeat(32768));
  await act(async () => {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("write_attachment", expect.anything()));
  });
  await click("Paste as text instead");
  expect(field.value.startsWith(marker)).toBe(true);
  await click("Undo");
  expect(field.value.startsWith(key)).toBe(true);
});

it.each(["main", "quick"])("masks a restored standalone value saved with /draft in %s", async (which) => {
  await render(which);
  paste("API_KEY=" + key.slice(3));
  await click("Undo");
  type("/draft " + key.slice(3));
  await enter();
  expect((which === "main" ? onSaveDraft : onSubmit).mock.calls[0][0]).toBe(marker);
});

it("masks an undone key before moving it to a side draft", async () => {
  await render("main");
  paste(key);
  await click("Undo");
  type("/btw " + key);
  expect(onBtwCommand).toHaveBeenCalledWith(marker, { draft: true });
});

it("only hides the password when an undone database address loses focus", async () => {
  await render("main");
  paste("data redis://a:a@alpha");
  await click("Undo");
  await render("main", "chat", false);
  expect(field.value).toBe("data redis://a:[key hidden]@alpha");
});

it.each(["main", "Mono"])("resumes saving new text after an undone key is replaced in %s", async (which) => {
  await render(which);
  paste(key);
  await click("Undo");
  type("plain text instead");
  expect(onDraftChange).toHaveBeenLastCalledWith("plain text instead");
});

it("drops a large paste's Undo when an edit is cancelled", async () => {
  await render("main");
  act(() => toggleEdit());
  paste(key + "\n" + "x".repeat(32768));
  await act(async () => {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("write_attachment", expect.anything()));
  });
  expect(box.textContent).toContain("Undo");
  act(() => toggleEdit());
  expect(box.textContent).not.toContain("Undo");
});

it("drops a pasted key's Undo when the last message is opened for editing", async () => {
  await render("main");
  paste(key);
  expect(box.textContent).toContain("Undo");
  act(() => toggleEdit());
  expect(field.value).toBe("Original");
  expect(box.textContent).not.toContain("Undo");
});

it("decides file size before masking and writes only masked bytes, even on Undo", async () => {
  await render("main");
  const tail = "\n" + "x".repeat(32768 - key.length - 1);
  paste(key + tail);
  await act(async () => {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("write_attachment", expect.anything()));
  });
  const write = vi.mocked(invoke).mock.calls.find(([command]) => command === "write_attachment");
  const bytes = (write?.[1] as { data: string }).data;
  expect(new TextDecoder().decode(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)))).toBe(marker + tail);
  expect(box.querySelector("[data-large-paste] code")?.textContent).toBe(marker);
  await click("Undo");
  expect(field.value).toBe(key + tail);
  expect(box.querySelector("[data-large-paste]")).toBeNull();
  expect(onDraftChange).not.toHaveBeenCalledWith(expect.stringContaining(key));
  expect(onDraftChange).toHaveBeenLastCalledWith(marker + tail);
  await enter();
  expect(onSubmit.mock.calls[0].slice(0, 2)).toEqual([key + tail, []]);
});
