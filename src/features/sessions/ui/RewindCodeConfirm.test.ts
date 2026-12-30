// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameRewindBlockers } from "../model/rewindBlocked";
import type { Block } from "../model/session";
import type { TurnSummary } from "../model/turnHistory";
import { RewindCodeAction, UndoRewindAction } from "./RewindCodeConfirm";
import { TurnToolsContext, type TurnTools } from "./useSessionTurns";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let container: HTMLDivElement;
let root: Root;

const summary = (rewindable = true): TurnSummary => ({
  turnId: "turn-1",
  startedAt: 1,
  finishedAt: 2,
  cwd: "/repo",
  head: "abc",
  files: 1,
  additions: 1,
  deletions: 0,
  error: null,
  active: false,
  rewindable,
});

const message = (extra: Partial<Block> = {}): Block => ({
  id: "msg-1",
  role: "user",
  text: "Fix it",
  checkpointTurnId: "turn-1",
  ...extra,
});

function render(
  block: Block,
  tools: Partial<TurnTools>,
  Action = RewindCodeAction,
) {
  const value: TurnTools = {
    sessionId: "chat-1",
    busy: false,
    turns: new Map([["turn-1", summary()]]),
    onRewindCode: vi.fn(async () => undefined),
    ...tools,
  };
  act(() => {
    root.render(
      createElement(
        TurnToolsContext.Provider,
        { value },
        createElement(Action, { block }),
      ),
    );
  });
  return value;
}

const trigger = () =>
  container.querySelector<HTMLButtonElement>("[data-rewind-code]");
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) => el.textContent === label,
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("UndoRewindAction", () => {
  const entry = { turnId: "turn-1", undoId: "r1", createdAt: 1, files: 1 };
  const undo = () =>
    container.querySelector<HTMLButtonElement>("[data-undo-rewind-later]");
  const show = (tools: Partial<TurnTools> = {}) =>
    render(
      message(),
      {
        rewinds: new Map([[entry.turnId, entry]]),
        onUndoRewind: vi.fn(async () => undefined),
        ...tools,
      },
      UndoRewindAction,
    );

  it("hides when this turn has no rewind or there is no handler", () => {
    show();
    expect(undo()).not.toBeNull();
    show({ rewinds: new Map([["other", { ...entry, turnId: "other" }]]) });
    expect(undo()).toBeNull();
    show({ rewinds: undefined });
    expect(undo()).toBeNull();
    show({ onUndoRewind: undefined });
    expect(undo()).toBeNull();
  });

  it("undoes the listed rewind in one click and disables while running", async () => {
    let finish!: () => void;
    const onUndoRewind = vi.fn(
      () => new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    show({ onUndoRewind, turns: null });
    const el = undo()!;
    expect(el.title).toBe("Undo the rewind to here");
    expect(el.getAttribute("aria-label")).toBe(el.title);
    await act(async () => el.click());
    expect(el.disabled).toBe(true);
    expect(onUndoRewind).toHaveBeenCalledExactlyOnceWith("r1");
    expect(document.querySelector("[data-rewind-confirm]")).toBeNull();
    await act(async () => finish());
    expect(el.disabled).toBe(false);
  });

  it("disables undo with a reason during a turn", () => {
    const tools = show({ busy: true });
    expect(undo()!.disabled).toBe(true);
    expect(undo()!.title).toBe("Wait for the agent to finish this turn");
    act(() => undo()!.click());
    expect(tools.onUndoRewind).not.toHaveBeenCalled();
  });

  it("shows a changed-file refusal inline only for that rewind", async () => {
    const reason =
      "Cannot undo this rewind: files changed since it (a.txt). Commit them first, then undo again.";
    show({ onUndoRewind: vi.fn().mockRejectedValue(reason) });
    await act(async () => undo()!.click());
    // Said once: the reason already starts with "Cannot undo this rewind".
    expect(container.querySelector("[role='alert']")?.textContent).toBe(
      "Couldn’t undo the rewind: files changed since it (a.txt). Commit them first, then undo again.",
    );
    expect(container.querySelector("[data-ask-chats-to-commit]")).toBeNull();
    expect(undo()!.disabled).toBe(false);
    show({ rewinds: new Map([[entry.turnId, { ...entry, undoId: "r2" }]]) });
    expect(container.querySelector("[role='alert']")).toBeNull();
  });

  it("can ask the blocking chat to commit after a shared-folder refusal", async () => {
    const error = nameRewindBlockers("Cannot undo. [chats:b]", () => "Edit B");
    const tools = show({
      onUndoRewind: vi.fn().mockRejectedValue(error),
      getChatsToAsk: (ids) => ids,
      onAskChatsToCommit: vi.fn(),
    });
    await act(async () => undo()!.click());
    act(() => button("Ask that chat to commit")!.click());
    expect(tools.onAskChatsToCommit).toHaveBeenCalledExactlyOnceWith(["b"]);
    expect(container.textContent).toContain(
      "Asked. Undo again once the work is committed.",
    );
  });
});

describe("RewindCodeAction", () => {
  it("is hidden on a message without a checkpoint turn", () => {
    render(message({ checkpointTurnId: undefined }), {});
    expect(trigger()).toBeNull();
  });

  it("is hidden when the turn cannot be rewound or the pane has no handler", () => {
    render(message(), { turns: new Map([["turn-1", summary(false)]]) });
    expect(trigger()).toBeNull();
    render(message(), { onRewindCode: undefined });
    expect(trigger()).toBeNull();
    render(message(), { turns: null });
    expect(trigger()).toBeNull();
  });

  it("is disabled with a reason while the chat is busy", () => {
    render(message(), { busy: true });
    const el = trigger()!;
    expect(el.disabled).toBe(true);
    expect(el.title).toBe("Wait for the agent to finish this turn");
  });

  it("asks first, then rewinds to before this message", async () => {
    const tools = render(message(), {});
    expect(trigger()!.getAttribute("aria-label")).toBe("Rewind code to here");
    act(() => trigger()!.click());
    expect(document.body.textContent).toContain(
      "Put the files back to how they were before this message? Later changes are saved, so you can undo.",
    );
    await act(async () => {
      button("Rewind")!.click();
    });
    expect(tools.onRewindCode).toHaveBeenCalledWith("msg-1");
    expect(document.querySelector("[data-rewind-confirm]")).toBeNull();
  });

  it("shows the refusal inline and stays open", async () => {
    render(message(), {
      onRewindCode: vi.fn(async () => {
        throw new Error("Another chat is mid-turn in this folder");
      }),
    });
    act(() => trigger()!.click());
    await act(async () => {
      button("Rewind")!.click();
    });
    const alert = document.querySelector(
      "[data-rewind-confirm] [role='alert']",
    );
    expect(alert?.textContent).toBe("Another chat is mid-turn in this folder");
    act(() => button("Cancel")!.click());
    expect(document.querySelector("[data-rewind-confirm]")).toBeNull();
  });

  it("asks only the available chat, then lets the person retry", async () => {
    const error = nameRewindBlockers("Cannot rewind. [chats:b,c]", (id) => id);
    const tools = render(message(), {
      onRewindCode: vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValue(undefined),
      getChatsToAsk: vi.fn(() => ["b"]),
      onAskChatsToCommit: vi.fn(),
    });
    act(() => trigger()!.click());
    await act(async () => {
      button("Rewind")!.click();
    });
    expect(tools.getChatsToAsk).toHaveBeenCalledWith(["b", "c"]);
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      error.message,
    );
    const ask = button("Ask that chat to commit")!;
    expect(ask.hasAttribute("data-ask-chats-to-commit")).toBe(true);
    act(() => ask.click());
    expect(tools.onAskChatsToCommit).toHaveBeenCalledExactlyOnceWith(["b"]);
    expect(tools.onRewindCode).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[role='alert']")).toBeNull();
    expect(document.querySelector("[data-ask-chats-to-commit]")).toBeNull();
    expect(document.body.textContent).toContain(
      "Asked. Rewind again once the work is committed.",
    );
    await act(async () => {
      button("Rewind")!.click();
    });
    expect(tools.onRewindCode).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-rewind-confirm]")).toBeNull();
  });

  it("keeps a busy chat's refusal text only", async () => {
    const error = nameRewindBlockers("Wait. [chats:b]", () => "Edit file B");
    render(message(), {
      onRewindCode: vi.fn().mockRejectedValue(error),
      getChatsToAsk: () => [],
      onAskChatsToCommit: vi.fn(),
    });
    act(() => trigger()!.click());
    await act(async () => {
      button("Rewind")!.click();
    });
    expect(document.querySelector("[role='alert']")?.textContent).toBe(
      error.message,
    );
    expect(document.querySelector("[data-ask-chats-to-commit]")).toBeNull();
  });
});
