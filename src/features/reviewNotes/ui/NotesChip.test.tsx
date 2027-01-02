// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSavedChatState } from "../../sessions/data/chatStateStore";
import { resetComposerDrafts } from "../../sessions/model/draftCache";
import { addTrayNote, trayNotes } from "../model/noteTray";
import { NotesChip } from "./NotesChip";
import { resetHeldNotes } from "../model/heldNotes";

let root: Root;
let box: HTMLDivElement;
const onSend = vi.fn(() => true);
const onPutInBox = vi.fn(() => true);
const onDone = vi.fn();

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

function render(willGo = true) {
  act(() => root.render(
    <NotesChip chatId="chat" willGo={willGo} shown canSend onSend={onSend}
      onPutInBox={onPutInBox} onDone={onDone} />,
  ));
}

function add(body: string, quote?: string) {
  let id = "";
  act(() => {
    id = addTrayNote("chat", quote
      ? { kind: "diff", path: "src/a.ts", line: 3, side: "add", quote }
      : { kind: "preview", path: "a.html" }, body)!.id;
  });
  return id;
}

const chip = () => document.querySelector<HTMLElement>("[data-notes-chip]");
const tray = () => document.querySelector<HTMLElement>("[data-notes-tray]");
const row = (id: string) => document.querySelector<HTMLElement>(`[data-note-row="${id}"]`)!;
const named = (name: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
const buttonSaying = (text: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent === text)!;
const click = (el: HTMLElement) => act(() => el.click());
const open = () => click(chip()!.querySelector("button")!);

function key(el: Element, name: string, extra: KeyboardEventInit = {}) {
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...extra }));
  });
}

function fill(field: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("NotesChip", () => {
  it("is hidden for an empty tray and counts notes as they are added", () => {
    render();
    expect(chip()).toBeNull();
    add("one");
    expect(chip()!.textContent).toContain("1 note · sent with your next message");
    add("two");
    expect(chip()!.textContent).toContain("2 notes · sent with your next message");
  });

  it("only counts when the notes would not go with the next message", () => {
    add("one");
    render(false);
    expect(chip()!.textContent).toBe("1 note");
  });

  it("holds the notes back and lets them go again", () => {
    add("one");
    render();
    click(named("Hold notes back"));
    expect(chip()!.textContent).toContain("1 note · held");
    click(named("Send notes with the next message"));
    expect(chip()!.textContent).toContain("sent with your next message");
  });
});

describe("NotesTray", () => {
  it("lists each note with its number, place, one quoted line and text", () => {
    const first = add("make it shorter", "const a = 1;\nconst b = 2;");
    const second = add("second");
    render();
    open();
    expect(tray()!.getAttribute("role")).toBe("dialog");
    expect(tray()!.getAttribute("aria-label")).toBe("Review notes");
    expect(row(first).textContent).toContain("1.");
    expect(row(first).textContent).toContain("`src/a.ts:3`");
    expect(row(first).textContent).toContain("const a = 1;");
    expect(row(first).textContent).not.toContain("const b = 2;");
    expect(row(second).textContent).toContain("2.");
    expect(row(second).textContent).toContain("second");
  });

  it("closes on Escape and gives focus back to the chip", () => {
    add("one");
    render();
    open();
    key(tray()!, "Escape");
    expect(tray()).toBeNull();
    expect(document.activeElement).toBe(chip()!.querySelector("button"));
  });

  it("edits in place: Enter saves, Shift+Enter does not, Escape cancels", () => {
    const id = add("old");
    render();
    open();
    click(named("Edit note 1"));
    let field = row(id).querySelector("textarea")!;
    fill(field, "new");
    key(field, "Enter", { shiftKey: true });
    expect(trayNotes("chat")[0].body).toBe("old");
    key(field, "Enter");
    expect(trayNotes("chat")[0].body).toBe("new");
    expect(row(id).querySelector("textarea")).toBeNull();

    click(row(id).querySelector<HTMLElement>("[data-note-text]")!);
    field = row(id).querySelector("textarea")!;
    fill(field, "dropped");
    key(field, "Escape");
    expect(tray()).not.toBeNull();
    expect(row(id).querySelector("textarea")).toBeNull();
    expect(trayNotes("chat")[0].body).toBe("new");
  });

  it("deletes a note saved empty, and by its Delete button", () => {
    const first = add("one");
    add("two");
    add("three");
    render();
    open();
    click(named("Edit note 1"));
    const field = row(first).querySelector("textarea")!;
    fill(field, "  ");
    key(field, "Enter");
    expect(trayNotes("chat").map((note) => note.body)).toEqual(["two", "three"]);
    click(named("Delete note 1"));
    expect(trayNotes("chat").map((note) => note.body)).toEqual(["three"]);
  });

  it("keeps the edited text and says so when it is too long to save", () => {
    const id = add("old");
    render();
    open();
    click(named("Edit note 1"));
    const field = row(id).querySelector("textarea")!;
    const long = "a".repeat(8_001);
    fill(field, long);
    key(field, "Enter");
    expect(row(id).querySelector("textarea")!.value).toBe(long);
    expect(tray()!.querySelector('[role="alert"]')!.textContent).toContain("too long to save");
    expect(trayNotes("chat")[0].body).toBe("old");
    click(buttonSaying("Send notes"));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("saves an open edit before sending, and stays open when the send is refused", () => {
    const id = add("old");
    render();
    open();
    click(named("Edit note 1"));
    fill(row(id).querySelector("textarea")!, "new");
    onSend.mockReturnValueOnce(false);
    click(document.querySelector<HTMLElement>("[data-notes-send]")!);
    expect(onSend.mock.calls[0]).toEqual([[expect.objectContaining({ body: "new" })]]);
    expect(tray()!.querySelector('[role="alert"]')).not.toBeNull();
    click(document.querySelector<HTMLElement>("[data-notes-send]")!);
    expect(tray()).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the open edit empties the last note", () => {
    const id = add("only");
    render();
    open();
    click(named("Edit note 1"));
    fill(row(id).querySelector("textarea")!, "  ");
    click(document.querySelector<HTMLElement>("[data-notes-send]")!);
    expect(trayNotes("chat")).toEqual([]);
    expect(onSend).not.toHaveBeenCalled();
    expect(tray()).toBeNull();
  });

  it("asks once in place before deleting all, and resets when focus moves away", () => {
    add("one");
    add("two");
    add("three");
    render();
    open();
    click(buttonSaying("Delete all"));
    const armed = buttonSaying("Delete 3 notes?");
    expect(document.activeElement).toBe(armed);
    act(() => named("Edit note 1").focus());
    expect(buttonSaying("Delete all")).toBeDefined();
    expect(trayNotes("chat")).toHaveLength(3);
    click(buttonSaying("Delete all"));
    click(buttonSaying("Delete 3 notes?"));
    expect(trayNotes("chat")).toHaveLength(0);
    expect(chip()).toBeNull();
    expect(tray()).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("opens fifty notes in under 100 ms", () => {
    for (let i = 0; i < 50; i += 1) {
      add(`note ${i}`, "const quoted = true;");
    }
    render();
    const started = performance.now();
    open();
    expect(performance.now() - started).toBeLessThan(100);
    expect(document.querySelectorAll("[data-note-row]")).toHaveLength(50);
  });
});
