// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string, scheme: string) => `about:blank#${scheme}/${encodeURIComponent(path)}`,
}));
vi.mock("../../../platform/tauri/trackpadZoom", () => ({ claimTrackpadMagnify: () => () => {} }));

import { gitCommentFacet } from "../../files/editor/editorGit";
import { CodeMirrorEditor } from "../../files/ui/FileEditor";
import { HtmlPreview } from "../../files/ui/HtmlPreview";
import { FilePane } from "../../files/ui/FilePane";
import { AttachmentChip } from "../../sessions/ui/AttachmentChip";
import { PlanPreview } from "../../sessions/ui/PlanPreview";
import { resetSavedChatState, setChatStateBackend } from "../../sessions/data/chatStateStore";
import { addTrayNote, trayNotes } from "../model/noteTray";
import { TranscriptVisibility } from "../../sessions/ui/transcriptVisibility";
import { ReviewChatProvider } from "./ReviewChat";

let container: HTMLDivElement;
let root: Root;
let chat = 0;
let chatId = "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  (window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } })
    .happyDOM.settings.disableIframePageLoading = true;
  localStorage.clear();
  resetSavedChatState();
  setChatStateBackend({
    loadAll: async () => ({ runtimes: {}, drafts: {} }),
    loadOne: async () => ({}),
    setRuntime: async () => undefined,
    removeRuntime: async () => undefined,
    setDraft: async () => undefined,
    removeDraft: async () => undefined,
    storeAttachment: async () => "",
  });
  invoke.mockReset().mockImplementation(async (command: string) =>
    command === "file_preview_open"
      ? { id: "page-1", urlPath: "file-preview/page-1/index.html", localAssets: true }
      : undefined,
  );
  chatId = `source-chat-${++chat}`;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const session = () => ({ id: chatId, harness: "claude" as const, model: "claude:opus", cwd: "/repo" });

async function render(view: ReactNode, known = true) {
  await act(async () =>
    root.render(known ? createElement(ReviewChatProvider, { session: session(), children: view }) : view),
  );
  await act(async () => { await Promise.resolve(); });
}

const find = <T extends Element = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector);
const click = async (selector: string) => {
  await act(async () => find<HTMLElement>(selector)!.click());
};
const key = async (name: string, target: EventTarget = window) => {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
};

async function write(text: string) {
  const area = find<HTMLTextAreaElement>("[data-note-box] textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    area.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const wheres = () => trayNotes(chatId).map((note) => note.where);

async function select(element: Element) {
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 50, 12));
  const range = document.createRange();
  range.selectNodeContents(element);
  await act(async () => {
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

const plan = "# Ship it\n\nFirst change the **parser** so it reads rows.\n";

describe("plan notes", () => {
  it("notes the text selected on the plan card", async () => {
    await render(createElement(PlanPreview, { text: plan }));
    await select(find("p")!);
    await click("[data-plan-note]");
    await write("Which parser?");
    expect(wheres()).toEqual([
      { kind: "plan", title: "Ship it", line: 3, quote: "First change the parser so it reads rows." },
    ]);
    expect(trayNotes(chatId)[0].body).toBe("Which parser?");
  });

  it("cuts a long selection to 600 characters", async () => {
    await render(createElement(PlanPreview, { text: plan }));
    find("p")!.textContent = "x".repeat(700);
    await select(find("p")!);
    await click("[data-plan-note]");
    await write("Long");
    const where = wheres()[0];
    expect(where.kind === "plan" && where.quote).toBe(`${"x".repeat(599)}…`);
  });

  it("offers nothing without a chat", async () => {
    await render(createElement(PlanPreview, { text: plan }), false);
    await select(find("p")!);
    expect(find("[data-plan-note]")).toBeNull();
  });

  const planTab = (visible: boolean, sessions: unknown[]) => {
    const noop = () => {};
    return createElement(FilePane, {
      pane: {
        id: "pane",
        activeFileId: "tab",
        files: [{ id: "tab", path: "Plan", cwd: "/repo", plan: { sessionId: chatId, blockId: "b", title: "Ship it" } }],
      },
      focused: true,
      visible,
      dirtyFileIds: new Set<string>(),
      fileErrorCounts: new Map<string, number>(),
      sessions: sessions as never,
      onFocus: noop, onSelectFile: noop, onCloseFile: noop, onCloseOtherFiles: noop,
      onDirtyChange: noop, onErrorCountChange: noop, onReorderFiles: noop,
      onOpenFile: noop, onUpdatePlan: noop, onBuildPlan: noop,
    });
  };

  it("notes the formatted plan in the plan tab, for the plan's own chat", async () => {
    await render(planTab(true, [{ ...session(), blocks: [{ id: "b", role: "plan", text: plan }] }]), false);
    await select(find("[data-markdown-view-active] p")!);
    await click("[data-plan-note]");
    await write("From the tab");
    expect(wheres()).toMatchObject([{ kind: "plan", title: "Ship it", line: 3 }]);
  });

  it("closes the note box when the plan tab is hidden", async () => {
    const sessions = [{ ...session(), blocks: [{ id: "b", role: "plan", text: plan }] }];
    await render(planTab(true, sessions), false);
    await select(find("[data-markdown-view-active] p")!);
    await click("[data-plan-note]");
    expect(find("[data-note-box]")).not.toBeNull();
    await render(planTab(false, sessions), false);
    expect(find("[data-note-box]")).toBeNull();
    expect(find("[data-plan-note]")).toBeNull();
  });

  it("closes the menu and the note box when the plan card's chat is hidden", async () => {
    const card = (visible: boolean) =>
      createElement(TranscriptVisibility.Provider, { value: visible }, createElement(PlanPreview, { text: plan }));
    await render(card(true));
    await select(find("p")!);
    expect(find("[data-plan-note]")).not.toBeNull();
    await render(card(false));
    expect(find("[data-plan-note]")).toBeNull();

    await render(card(true));
    await select(find("p")!);
    await click("[data-plan-note]");
    expect(find("[data-note-box]")).not.toBeNull();
    await render(card(false));
    expect(find("[data-note-box]")).toBeNull();
  });

  it("takes a selection that ends at the start of the buttons below, as a triple click does", async () => {
    await render(createElement(PlanPreview, { text: plan, onOpen: () => {} }));
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 50, 12));
    const summary = find("p")!;
    const buttons = find('[title="Open in pane"]')!.parentElement!;
    const range = document.createRange();
    range.setStart(summary.firstChild!, 0);
    range.setEnd(buttons, 0);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await click("[data-plan-note]");
    await write("Whole summary");
    expect(wheres()).toMatchObject([{ kind: "plan", quote: "First change the parser so it reads rows." }]);

    // Text picked outside the plan is still not a plan note.
    range.setEnd(buttons, buttons.childNodes.length);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(find("[data-plan-note]")).toBeNull();
  });

  it("offers a note on a selection across two paragraphs, which a browser writes two ways", async () => {
    const { PlanNotes } = await import("./PlanNotes");
    await render(
      createElement(PlanNotes, {
        markdown: "# Ship it\n\nFirst part.\n\nSecond part.\n",
        children: [createElement("p", { key: 1 }, "First part."), createElement("p", { key: 2 }, "Second part.")],
      }),
    );
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 50, 12));
    // The selection's own text has a blank line between paragraphs; a range's has not.
    vi.spyOn(Selection.prototype, "toString").mockReturnValue("First part.\n\nSecond part.");
    vi.spyOn(Range.prototype, "toString").mockReturnValue("First part.\nSecond part.");
    const paragraphs = document.querySelectorAll("p");
    const range = document.createRange();
    range.setStart(paragraphs[0].firstChild!, 0);
    range.setEnd(paragraphs[1].firstChild!, 12);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await click("[data-plan-note]");
    await write("Both");
    expect(wheres()).toMatchObject([{ kind: "plan", quote: "First part.\n\nSecond part." }]);
  });

  it("offers a note on a selection across a code block, whose hidden label a range reads and a selection does not", async () => {
    const { PlanNotes } = await import("./PlanNotes");
    await render(
      createElement(PlanNotes, {
        markdown: "# Ship it\n\nBefore.\n\n```\nplain\n```\n\nAfter.\n",
        children: [
          createElement("p", { key: 1 }, "Before."),
          createElement("pre", { key: 2 }, "plain"),
          createElement("p", { key: 3 }, "After."),
        ],
      }),
    );
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 50, 12));
    vi.spyOn(Selection.prototype, "toString").mockReturnValue("Before.\n\nplain\nAfter.");
    vi.spyOn(Range.prototype, "toString").mockReturnValue("Before.textplainAfter.");
    const paragraphs = document.querySelectorAll("p");
    const range = document.createRange();
    range.setStart(paragraphs[0].firstChild!, 0);
    range.setEnd(paragraphs[1].firstChild!, 6);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(find("[data-plan-note]")).not.toBeNull();
  });

  it("offers nothing on a second plan card with the same words, when the selection is in the first", async () => {
    await render(
      createElement("div", null,
        createElement(PlanPreview, { text: plan }),
        createElement(PlanPreview, { text: plan }),
      ),
    );
    await select(document.querySelectorAll("p")[1]);
    expect(document.querySelectorAll("[data-plan-note]")).toHaveLength(1);
  });

  it("files a note under Plan when the heading has no words", async () => {
    await render(createElement(PlanPreview, { text: "# ![Flow](flow.png)\n\nFirst change the parser.\n" }));
    await select(find("p")!);
    await click("[data-plan-note]");
    await write("Which one?");
    expect(wheres()).toMatchObject([{ kind: "plan", title: "Plan" }]);
  });
});

const picture = { id: "i", name: "shot.png", mimeType: "image/png", kind: "image" as const, size: 4, previewUrl: "blob:shot" };

async function openPicture(path?: string, known = true) {
  await render(createElement(AttachmentChip, { attachment: { ...picture, path } }), known);
  await click('[aria-label="Open shot.png full screen"]');
}

describe("picture notes", () => {
  it("pins a note at a point measured on the picture", async () => {
    await openPicture("/tmp/shot.png");
    await click("[data-image-note]");
    expect(document.body.textContent).toContain("Click the picture to pin the note, or press Enter for no pin");
    const image = find<HTMLImageElement>('[role="dialog"] img')!;
    Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } });
    // A wide box: the square picture sits in the middle of it.
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 200));
    await act(async () => {
      image.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 150, clientY: 150 }));
    });
    await write("This button");
    expect(wheres()).toEqual([{ kind: "image", path: "/tmp/shot.png", point: { x: 0.25, y: 0.75 } }]);
    expect(find("[data-image-pin]")!.textContent).toBe("1");
  });

  it("adds an unpinned note with Enter, under the picture's name", async () => {
    await openPicture();
    await click("[data-image-note]");
    await key("Enter");
    await write("All of it");
    expect(wheres()).toEqual([{ kind: "image", path: "shot.png", point: null }]);
    expect(find("[data-image-pin]")).toBeNull();
  });

  it("leaves pin mode, then the note box, with Escape before closing", async () => {
    await openPicture();
    await click("[data-image-note]");
    await key("Escape");
    expect(find("[data-image-zoom]")).not.toBeNull();
    expect(document.body.textContent).not.toContain("press Enter for no pin");
    await click("[data-image-note]");
    await key("Enter");
    await key("Escape");
    expect(find("[data-note-box]")).toBeNull();
    expect(find("[data-image-zoom]")).not.toBeNull();
    await key("Escape");
    expect(find("[data-image-zoom]")).toBeNull();
  });

  it("says when the tray is full and keeps the text", async () => {
    for (let i = 0; i < 200; i += 1) {
      addTrayNote(chatId, { kind: "preview", path: "a.html" }, "x");
    }
    await openPicture();
    await click("[data-image-note]");
    await key("Enter");
    await write("One more");
    expect(find('[data-note-box] [role="alert"]')!.textContent).toBe("The notes tray is full");
    expect(find<HTMLTextAreaElement>("[data-note-box] textarea")!.value).toBe("One more");
  });

  it("offers nothing without a chat", async () => {
    await openPicture(undefined, false);
    expect(find("[data-image-note]")).toBeNull();
  });
});

const preview = () =>
  createElement(HtmlPreview, {
    source: "<h1>Hi</h1>", path: "/repo/docs/page.html", cwd: "/repo",
    active: true, full: false, onFullChange: () => {},
  });

describe("preview page notes", () => {
  it("notes the whole page by its path in the chat's folder", async () => {
    await render(preview());
    await click("[data-preview-note]");
    await write("Too wide");
    expect(wheres()).toEqual([{ kind: "preview", path: "docs/page.html" }]);
  });

  it("notes one problem with its text", async () => {
    await render(preview());
    const frame = find<HTMLIFrameElement>("iframe")!;
    // Page loading is disabled, so happy-dom can leave contentWindow empty.
    if (!frame.contentWindow) {
      Object.defineProperty(frame, "contentWindow", { value: {} });
    }
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "monocode:preview-problem", kind: "script", url: "", detail: "boom" },
          source: frame.contentWindow,
        }),
      );
    });
    await click("button[aria-expanded]");
    await click('[data-preview-problem-note]');
    await write("Fix this");
    const [where] = wheres();
    expect(where).toMatchObject({ kind: "preview", path: "docs/page.html" });
    expect(where.kind === "preview" && where.quote).toContain("boom");
  });

  it("offers nothing without a chat", async () => {
    await render(preview(), false);
    expect(find("[data-preview-note]")).toBeNull();
  });
});

async function editor(value: string, original: string | null, known = true, active = true) {
  vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 0, right: 0, top: 0, bottom: 0 });
  await render(
    createElement(CodeMirrorEditor, {
      path: "/repo/src/a.ts", commentPath: "src/a.ts", value,
      showDiff: original !== null, gitOriginal: original, active,
      onDirtyChange: () => {}, onErrorCountChange: () => {},
      onSave: async () => {}, canAutosave: () => false,
    }),
    known,
  );
  return EditorView.findFromDOM(find<HTMLElement>(".cm-editor")!)!;
}

async function selectLines(view: EditorView, from: number, to: number) {
  // Focused, happy-dom reports the selection back in the middle of the update.
  view.contentDOM.blur();
  await act(async () => {
    view.dispatch({ selection: { anchor: view.state.doc.line(from).from, head: view.state.doc.line(to).to } });
  });
}

describe("editor notes", () => {
  it("notes the selected lines, at most five", async () => {
    const view = await editor("1\n2\n3\n4\n5\n6\n7\n", null);
    await selectLines(view, 2, 7);
    await click("[data-editor-note]");
    await write("Why");
    expect(wheres()).toEqual([
      { kind: "diff", path: "src/a.ts", line: 2, side: "context", quote: "2\n3\n4\n5\n6" },
    ]);
  });

  it("marks an added line in the git diff", async () => {
    const view = await editor("a\nnew\nc\n", "a\nold\nc\n");
    await selectLines(view, 2, 2);
    await click("[data-editor-note]");
    await write("Added");
    expect(wheres()).toEqual([{ kind: "diff", path: "src/a.ts", line: 2, side: "add", quote: "new" }]);
  });

  it("notes a deleted line with its old number", async () => {
    await editor("a\nc\n", "a\nold\nc\n");
    await select(find(".cm-gitDeletedLine")!);
    await click("[data-editor-note]");
    await write("Keep it");
    expect(wheres()).toEqual([{ kind: "diff", path: "src/a.ts", line: 2, side: "del", quote: "old" }]);
  });

  it("closes the diff gutter's comment box and the note box when the editor's tab is hidden", async () => {
    const view = await editor("a\nnew\nc\n", "a\nold\nc\n");
    await act(async () => {
      view.state.facet(gitCommentFacet)!({
        line: { kind: "add", text: "new", oldNumber: null, newNumber: 2 },
        anchor: new DOMRect(10, 10, 20, 12),
      });
    });
    expect(find("[data-note-box]")).not.toBeNull();
    await editor("a\nnew\nc\n", "a\nold\nc\n", true, false);
    expect(find("[data-note-box]")).toBeNull();

    const again = await editor("a\nnew\nc\n", "a\nold\nc\n");
    expect(find("[data-note-box]")).toBeNull();
    await selectLines(again, 2, 2);
    await click("[data-editor-note]");
    expect(find("[data-note-box]")).not.toBeNull();
    await editor("a\nnew\nc\n", "a\nold\nc\n", true, false);
    expect(find("[data-note-box]")).toBeNull();
  });

  it("marks a selection as added only when every line in it is", async () => {
    const view = await editor("a\nnew\nc\n", "a\nold\nc\n");
    await selectLines(view, 2, 3);
    await click("[data-editor-note]");
    await write("Mixed");
    expect(wheres()).toEqual([{ kind: "diff", path: "src/a.ts", line: 2, side: "context", quote: "new\nc" }]);
  });

  it("leaves out a deleted line the selection only touches the start of", async () => {
    await editor("a\nc\n", "a\nold one\nold two\nc\n");
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 50, 12));
    const lines = [...document.querySelectorAll(".cm-gitDeletedLine")];
    expect(lines).toHaveLength(2);
    const range = document.createRange();
    range.setStart(lines[0], 0);
    range.setEnd(lines[1], 0);
    await act(async () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await click("[data-editor-note]");
    await write("Just this");
    expect(wheres()).toEqual([{ kind: "diff", path: "src/a.ts", line: 2, side: "del", quote: "old one" }]);
  });

  it("offers nothing without a chat", async () => {
    const view = await editor("a\n", null, false);
    await selectLines(view, 1, 1);
    expect(find("[data-editor-note]")).toBeNull();
    expect(document.body.textContent).toContain("Add to chat");
  });
});
