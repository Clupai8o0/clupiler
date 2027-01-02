// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const agent = vi.hoisted(() => ({ run: vi.fn(), can: vi.fn() }));
vi.mock("../../files/editor/syntaxTokens", () => ({
  highlightDiffFile: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("../../../integrations/harness/core/registry", async (original) => ({
  ...(await original<object>()),
  canRunHarnessTextPrompt: agent.can,
  runHarnessTextPrompt: agent.run,
}));

import {
  resetSavedChatState,
  setChatStateBackend,
} from "../../sessions/data/chatStateStore";
import { loadDiffHide, saveDiffHide } from "../../settings/model/settings";
import { buildUnifiedFile } from "../../source-control/model/unifiedDiff";
import { UnifiedDiffView } from "../../source-control/ui/UnifiedDiffView";
import { resetGuides } from "../model/guideRun";
import { addTrayNote, trayNotes, viewedFiles } from "../model/noteTray";
import { ReviewChatProvider } from "./ReviewChat";

let container: HTMLDivElement;
let root: Root;
let chat = 0;
let chatId = "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  resetGuides();
  agent.can.mockReturnValue(true);
  agent.run.mockReset();
  chatId = `chat-${++chat}`;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function model(id: string, after = "beta\n") {
  const diff = buildUnifiedFile("alpha\n", after);
  return { id, path: `/repo/${id}`, label: id, additions: diff.additions, deletions: diff.deletions, blocks: diff.blocks };
}

const three = () => [model("a.ts"), model("a.test.ts"), model("package-lock.json")];
const eight = () => Array.from({ length: 8 }, (_, index) => model(`f${index}.ts`));

type Options = { chat?: boolean; visible?: boolean; focusPath?: string; totals?: { additions: number; deletions: number } };

async function render(files: ReturnType<typeof model>[], { chat: known = true, ...props }: Options = {}) {
  const view = createElement(UnifiedDiffView, { files, ...props });
  const session = { id: chatId, harness: "claude" as const, model: "claude:opus", cwd: "/repo" };
  await act(async () =>
    root.render(known ? createElement(ReviewChatProvider, { session, children: view }) : view),
  );
}

const find = <T extends Element = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector);
const click = async (selector: string) => {
  const element = find<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  await act(async () => element!.click());
};
const shownFiles = () => [...container.querySelectorAll("[data-diff-file-id]")].map((row) => row.getAttribute("data-diff-file-id"));
const toggle = (id: string) => find(`[aria-label="Collapse ${id}"], [aria-label="Expand ${id}"]`)!;
const text = () => container.textContent ?? "";

async function type(value: string) {
  const area = find<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const button = (label: string) => [...document.querySelectorAll("button")].find((entry) => entry.textContent === label);
const press = async (label: string) => {
  expect(button(label), label).toBeDefined();
  await act(async () => button(label)!.click());
};

describe("viewed ticks", () => {
  it("folds a ticked file, counts it, saves it for the chat, and unfolds it when unticked", async () => {
    await render(three());
    expect(text()).not.toContain("viewed");
    await click('[data-diff-viewed="/repo/a.ts"]');
    expect(find('[data-diff-viewed="/repo/a.ts"]')!.getAttribute("aria-pressed")).toBe("true");
    expect(find('[aria-label="Viewed a.ts"]')).not.toBeNull();
    expect(toggle("a.ts").getAttribute("aria-expanded")).toBe("false");
    expect(text()).toContain("1/3 viewed");
    expect(Object.keys(viewedFiles(chatId))).toEqual(["/repo/a.ts"]);
    await click('[data-diff-viewed="/repo/a.ts"]');
    expect(toggle("a.ts").getAttribute("aria-expanded")).toBe("true");
    expect(viewedFiles(chatId)).toEqual({});
  });

  it("shows a saved tick folded on the next look, and not once the file's diff changed", async () => {
    await render(three());
    await click('[data-diff-viewed="/repo/a.ts"]');
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(three());
    expect(toggle("a.ts").getAttribute("aria-expanded")).toBe("false");
    const saved = viewedFiles(chatId);
    await render([model("a.ts", "gamma\n")]);
    expect(find('[data-diff-viewed="/repo/a.ts"]')!.getAttribute("aria-pressed")).toBe("false");
    expect(toggle("a.ts").getAttribute("aria-expanded")).toBe("true");
    expect(viewedFiles(chatId)).toBe(saved);
  });

  it("ticks without a chat, saving nothing, and offers no guide", async () => {
    await render(eight(), { chat: false });
    await click('[data-diff-viewed="/repo/f0.ts"]');
    expect(text()).toContain("1/8 viewed");
    expect(viewedFiles(chatId)).toEqual({});
    expect(find("[data-reading-guide]")).toBeNull();
  });
});

describe("hiding tests and generated files", () => {
  it("leaves them out of the list and totals, remembers it, and shows them again", async () => {
    await render(three(), { totals: { additions: 30, deletions: 30 } });
    expect(text()).toContain("3 files");
    await click("[data-diff-hide]");
    await click('input[aria-label="Tests"]');
    await click('input[aria-label="Generated files"]');
    expect(loadDiffHide()).toEqual({ tests: true, generated: true });
    expect(shownFiles()).toEqual(["a.ts"]);
    expect(text()).toContain("1 file+1");
    expect(text()).not.toContain("+30");
    expect(find("[data-diff-hidden-count]")!.textContent).toBe("2 hidden");
    await click("[data-diff-hidden-count]");
    expect(shownFiles()).toHaveLength(3);
    expect(loadDiffHide()).toEqual({ tests: false, generated: false });
    expect(text()).toContain("+30");
  });

  it("never hides the focused file", async () => {
    saveDiffHide({ tests: true, generated: true });
    await render(three(), { focusPath: "/repo/a.test.ts" });
    expect(shownFiles()).toEqual(["a.ts", "a.test.ts"]);
  });
});

describe("reading guide", () => {
  it("is not offered for a small diff or an agent that cannot answer", async () => {
    await render(three());
    expect(find("[data-reading-guide]")).toBeNull();
    agent.can.mockReturnValue(false);
    await render(eight());
    expect(find("[data-reading-guide]")).toBeNull();
  });

  it("stops a guide that is being written when the button is clicked again", async () => {
    agent.run.mockReturnValue(new Promise<string>(() => {}));
    await render(eight());
    await click("[data-reading-guide]");
    const { signal } = agent.run.mock.calls[0][0];
    await click("[data-reading-guide]");
    expect(signal.aborted).toBe(true);
    expect(find("[data-reading-guide]")!.textContent).toBe("Reading guide");
    expect(agent.run).toHaveBeenCalledTimes(1);
  });

  it("asks only when clicked, says it is writing, then lists files that jump and unfold", async () => {
    let answer!: (reply: string) => void;
    agent.run.mockReturnValue(new Promise<string>((resolve) => (answer = resolve)));
    await render(eight());
    expect(agent.run).not.toHaveBeenCalled();
    await click("[data-reading-guide]");
    expect(find("[data-reading-guide]")!.textContent).toBe("Writing… Stop");
    const input = agent.run.mock.calls[0][0];
    expect(input).toMatchObject({ harness: "claude", cwd: "/repo", intent: "plan", ephemeral: true, timeoutMs: 120_000 });
    expect(input.signal).toBeInstanceOf(AbortSignal);
    expect(input).not.toHaveProperty("sessionId");
    expect(input.prompt).toContain("f7.ts (+1 -1)");
    await act(async () => answer(JSON.stringify([{ path: "f7.ts", why: "start here" }])));
    const rows = [...document.querySelectorAll("[data-guide-row]")];
    expect(rows[0].getAttribute("data-guide-row")).toBe("/repo/f7.ts");
    expect(rows[0].textContent).toContain("start here");
    expect(rows).toHaveLength(8);
    await click('[title="Collapse all files"]');
    await click('[data-guide-row="/repo/f7.ts"]');
    expect(toggle("f7.ts").getAttribute("aria-expanded")).toBe("true");
    await render([...eight(), model("new.ts")]);
    expect(text()).toContain("1 file added since this guide");
    await press("Close");
    expect(find("[data-reading-guide-panel]")).toBeNull();
  });

  it("shows why it failed and asks again", async () => {
    agent.run.mockRejectedValue(new Error("agent is not connected yet"));
    await render(eight());
    await click("[data-reading-guide]");
    expect(find<HTMLElement>("[data-reading-guide-panel]")!.textContent).toContain("agent is not connected yet");
    await press("Try again");
    expect(agent.run).toHaveBeenCalledTimes(2);
  });
});

describe("a line comment", () => {
  const gutter = '[aria-label^="Comment on line 1"]';

  it("becomes a note in the chat's tray and marks the line", async () => {
    await render([model("a.ts")]);
    await click(gutter);
    await type("why this?");
    await press("Add note");
    expect(find('[role="dialog"]')).toBeNull();
    expect(trayNotes(chatId)[0]).toMatchObject({
      body: "why this?",
      where: { kind: "diff", path: "/repo/a.ts", line: 1, side: "del", quote: "alpha" },
    });
    expect(find('[aria-label="Comment on line 1 (1 note)"]')).not.toBeNull();
    expect(find(".diff-review-line.has-note")).not.toBeNull();
  });

  it("closes its box when the diff is hidden, so it is not left open behind another tab", async () => {
    await render([model("a.ts")]);
    await click(gutter);
    expect(find("[data-note-box]")).not.toBeNull();
    await render([model("a.ts")], { visible: false });
    expect(find("[data-note-box]")).toBeNull();
  });

  it("is out of the page in the same pass that hides the diff, before the message box looks for it", async () => {
    const files = [model("a.ts")];
    const seen: boolean[] = [];
    // Stands for the message box: its focus effect runs in that pass and is not run again.
    function Probe({ visible }: { visible: boolean }) {
      useEffect(() => {
        seen.push(!!document.querySelector("[data-note-box]"));
      }, [visible]);
      return null;
    }
    const session = { id: chatId, harness: "claude" as const, model: "claude:opus", cwd: "/repo" };
    const tree = (visible: boolean) => createElement(ReviewChatProvider, {
      session,
      children: [
        createElement(UnifiedDiffView, { key: "view", files, visible }),
        createElement(Probe, { key: "probe", visible }),
      ],
    });
    await act(async () => root.render(tree(true)));
    await click(gutter);
    expect(find("[data-note-box]")).not.toBeNull();
    await act(async () => root.render(tree(false)));
    expect(seen.at(-1)).toBe(false);
  });

  it("can still go to the message box", async () => {
    const heard = vi.fn();
    window.addEventListener("monocode:add-to-chat", heard);
    await render([model("a.ts")]);
    await click(gutter);
    await type("look");
    await press("Put in message box");
    window.removeEventListener("monocode:add-to-chat", heard);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(trayNotes(chatId)).toEqual([]);
  });

  it("keeps the text and says so when the tray is full", async () => {
    for (let index = 0; index < 200; index += 1) {
      addTrayNote(chatId, { kind: "preview", path: "x" }, "n");
    }
    await render([model("a.ts")]);
    await click(gutter);
    await type("one more");
    await press("Add note");
    expect(find('[role="dialog"]')!.textContent).toContain("The notes tray is full");
    expect(find<HTMLTextAreaElement>("textarea")!.value).toBe("one more");
  });

  it("goes to the message box as before when no chat is known", async () => {
    await render([model("a.ts")], { chat: false });
    await click(gutter);
    expect(button("Add to chat")).toBeDefined();
    expect(button("Add note")).toBeUndefined();
  });
});
