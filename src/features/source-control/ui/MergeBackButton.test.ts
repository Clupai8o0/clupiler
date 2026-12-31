// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MergeResult, MergeStatus } from "../model/worktreeMerge";
import { blockedMergeMessage, MergeBackButton } from "./MergeBackButton";
import { MergeConflictCard } from "./MergeConflictCard";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

let container: HTMLDivElement;
let root: Root;

const status = (extra: Partial<MergeStatus> = {}): MergeStatus => ({
  branch: "mc/fix-login",
  target: "main",
  ahead: 0,
  behind: 0,
  dirty: false,
  targetCheckout: "/repo",
  targetDirty: false,
  ...extra,
});

const result = (extra: Partial<MergeResult>): MergeResult => ({
  status: "merged",
  commit: null,
  conflicts: [],
  reason: null,
  removed: false,
  ...extra,
});

type Props = Parameters<typeof MergeBackButton>[0];

async function render(props: Partial<Props> = {}) {
  await act(async () => {
    root.render(
      createElement(MergeBackButton, {
        cwd: "/repo",
        worktreeCwd: "/repo-worktrees/fix-login",
        branch: "mc/fix-login",
        target: "main",
        onMergeBack: vi.fn(async () => result({})),
        ...props,
      }),
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
}

const button = (text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((el) =>
    el.textContent?.includes(text),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("blockedMergeMessage", () => {
  it("removes only a leading Cannot merge prefix", () => {
    expect(blockedMergeMessage("Cannot merge: files changed.")).toBe(
      "Can’t merge yet: files changed.",
    );
    expect(blockedMergeMessage("Git: Cannot merge: files changed.")).toBe(
      "Can’t merge yet: Git: Cannot merge: files changed.",
    );
    expect(blockedMergeMessage(null)).toBe(
      "Can’t merge yet: the merge was blocked",
    );
  });
});

describe("MergeBackButton", () => {
  it("is hidden when the branch has no commits and no changes", async () => {
    invoke.mockResolvedValue(status());
    await render();
    expect(invoke).toHaveBeenCalledWith("git_worktree_merge_status", {
      cwd: "/repo",
      path: "/repo-worktrees/fix-login",
      target: "main",
    });
    expect(container.innerHTML).toBe("");
  });

  it("is hidden outside a chat's own mc/ worktree", async () => {
    invoke.mockResolvedValue(status({ ahead: 2 }));
    await render({ branch: "feature/x" });
    expect(container.innerHTML).toBe("");
    await render({ target: undefined });
    expect(container.innerHTML).toBe("");
    await render({ worktreeCwd: undefined });
    expect(container.innerHTML).toBe("");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows the target with commits and uncommitted changes", async () => {
    invoke.mockResolvedValue(status({ ahead: 3, dirty: true }));
    await render();
    const merge = button("Merge into main")!;
    expect(merge).toBeDefined();
    expect(merge.querySelector("[data-merge-work]")?.textContent).toBe(
      "3 commits · uncommitted changes",
    );
  });

  it("shows uncommitted changes alone", async () => {
    invoke.mockResolvedValue(status({ dirty: true }));
    await render();
    expect(container.querySelector("[data-merge-work]")?.textContent).toBe(
      "uncommitted changes",
    );
  });

  it("reloads the status when a turn ends", async () => {
    invoke.mockResolvedValue(status());
    await render({ busy: true });
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValue(status({ ahead: 1 }));
    await render({ busy: false });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-merge-work]")?.textContent).toBe(
      "1 commit",
    );
  });

  it("shows a success line after merging", async () => {
    invoke.mockResolvedValue(status({ ahead: 1 }));
    const onMergeBack = vi.fn(async () =>
      result({ status: "merged", removed: true }),
    );
    await render({ onMergeBack });
    await act(async () => {
      button("Merge into main")!.click();
    });
    expect(onMergeBack).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector("[data-merge-result='merged']")?.textContent,
    ).toBe("Merged into main · worktree removed");
  });

  it("waits for a running turn to end before showing the merged notice", async () => {
    invoke.mockResolvedValue(status({ ahead: 1 }));
    let finishMerge!: (value: MergeResult) => void;
    const onMergeBack = vi.fn(
      () =>
        new Promise<MergeResult>((resolve) => {
          finishMerge = resolve;
        }),
    );
    await render({ busy: false, onMergeBack });
    await render({ busy: true, onMergeBack });

    act(() => {
      button("Merge into main")!.click();
    });
    expect(onMergeBack).toHaveBeenCalledTimes(1);
    const waiting = button("Waiting for the turn to end…")!;
    expect(waiting).toBeDefined();
    expect(waiting.disabled).toBe(true);
    expect(container.querySelector("[data-merge-result='merged']")).toBeNull();

    await act(async () => {
      finishMerge(result({ status: "merged", removed: true }));
    });
    expect(container.querySelector("button")).toBeNull();
    expect(
      container.querySelector("[data-merge-result='merged']")?.textContent,
    ).toBe("Merged into main · worktree removed");
  });

  it("lists conflicting files and asks the agent to fix them", async () => {
    invoke.mockResolvedValue(status({ ahead: 1 }));
    const conflicts = ["src/a.ts", "src/b.ts"];
    const onAskAgentToFix = vi.fn();
    await render({
      onMergeBack: vi.fn(async () => result({ status: "conflict", conflicts })),
      onAskAgentToFix,
    });
    await act(async () => {
      button("Merge into main")!.click();
    });
    const card = container.querySelector("[data-merge-conflict]")!;
    expect(card.textContent).toContain(
      "Merging into main would conflict in 2 files",
    );
    expect(
      [...card.querySelectorAll("li")].map((li) => li.textContent),
    ).toEqual(conflicts);
    act(() => button("Ask the agent to fix")!.click());
    expect(onAskAgentToFix).toHaveBeenCalledWith(conflicts);
    expect(container.querySelector("[data-merge-conflict]")).toBeNull();
  });

  it("shows why a merge was blocked", async () => {
    invoke.mockResolvedValue(status({ ahead: 1 }));
    await render({
      onMergeBack: vi.fn(async () =>
        result({ status: "blocked", reason: "main has uncommitted changes" }),
      ),
    });
    await act(async () => {
      button("Merge into main")!.click();
    });
    expect(container.textContent).toContain(
      "Can’t merge yet: main has uncommitted changes",
    );
  });

  it.each([
    { ids: ["b"], label: "Ask that chat to commit" },
    { ids: ["b", "c"], label: "Ask those chats to commit" },
  ])("offers $label without retrying the merge", async ({ ids, label }) => {
    invoke.mockResolvedValue(status({ dirty: true }));
    const onAskChatsToCommit = vi.fn();
    const onMergeBack = vi.fn(async () =>
      result({
        status: "blocked",
        reason: "Cannot merge: files changed.",
        askChats: ids,
      }),
    );
    await render({ onMergeBack, onAskChatsToCommit });
    await act(async () => {
      button("Merge into main")!.click();
    });
    const notice = container.querySelector("[role='status']")!;
    expect(notice.textContent).toContain("Can’t merge yet: files changed.");
    const [ask, dismiss] = notice.querySelectorAll("button");
    expect(ask.hasAttribute("data-ask-chats-to-commit")).toBe(true);
    expect(ask.textContent).toBe(label);
    expect(dismiss.textContent).toBe("Dismiss");
    act(() => ask.click());
    expect(onAskChatsToCommit).toHaveBeenCalledExactlyOnceWith(ids);
    expect(onMergeBack).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      "Asked. Merge again once the work is committed.",
    );
    expect(container.textContent).not.toContain("files changed.");
    expect(container.querySelector("[data-ask-chats-to-commit]")).toBeNull();
    act(() => button("Dismiss")!.click());
    expect(container.querySelector("[role='status']")).toBeNull();
  });

  it("keeps the refusal when no chat could take the request", async () => {
    invoke.mockResolvedValue(status({ dirty: true }));
    const onAskChatsToCommit = vi.fn(() => 0);
    await render({
      onMergeBack: async () =>
        result({
          status: "blocked",
          reason: "Cannot merge: files changed.",
          askChats: ["b"],
        }),
      onAskChatsToCommit,
    });
    await act(async () => {
      button("Merge into main")!.click();
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>("[data-ask-chats-to-commit]")!
        .click(),
    );
    expect(onAskChatsToCommit).toHaveBeenCalledExactlyOnceWith(["b"]);
    expect(container.textContent).not.toContain("Asked.");
    expect(container.textContent).toContain("Can’t merge yet: files changed.");
    expect(container.textContent).toContain("That chat is busy or closed now.");
    expect(container.querySelector("[data-ask-chats-to-commit]")).toBeNull();
  });

  it.each([
    { sent: 1, text: "Asked. Merge again once the work is committed." },
    { sent: 0, text: "That chat is busy or closed now." },
  ])("waits for a slow send before saying $text", async ({ sent, text }) => {
    invoke.mockResolvedValue(status({ dirty: true }));
    let settle!: (count: number) => void;
    const onAskChatsToCommit = vi.fn(
      () => new Promise<number>((resolve) => (settle = resolve)),
    );
    await render({
      onMergeBack: async () =>
        result({
          status: "blocked",
          reason: "Cannot merge: files changed.",
          askChats: ["b"],
        }),
      onAskChatsToCommit,
    });
    await act(async () => {
      button("Merge into main")!.click();
    });
    const ask = () =>
      container.querySelector<HTMLButtonElement>("[data-ask-chats-to-commit]");
    act(() => ask()!.click());
    expect(container.textContent).not.toContain("Asked.");
    expect(ask()!.disabled).toBe(true);
    act(() => ask()!.click());
    expect(onAskChatsToCommit).toHaveBeenCalledTimes(1);
    await act(async () => settle(sent));
    expect(container.textContent).toContain(text);
  });

  it.each([
    { missing: "recipient", askChats: [], send: vi.fn() },
    { missing: "sender", askChats: ["b"], send: undefined },
  ])("hides the button without a $missing", async ({ askChats, send }) => {
    invoke.mockResolvedValue(status({ dirty: true }));
    await render({
      onMergeBack: async () => result({ status: "blocked", askChats }),
      onAskChatsToCommit: send,
    });
    await act(async () => {
      button("Merge into main")!.click();
    });
    expect(button("Dismiss")).toBeDefined();
    expect(container.querySelector("[data-ask-chats-to-commit]")).toBeNull();
  });

  it("shows a thrown error in plain words", async () => {
    invoke.mockResolvedValue(status({ ahead: 1 }));
    await render({
      onMergeBack: vi.fn(async () => {
        throw new Error("git is not installed");
      }),
    });
    await act(async () => {
      button("Merge into main")!.click();
    });
    expect(container.textContent).toContain(
      "Couldn’t merge: git is not installed",
    );
  });
});

describe("MergeConflictCard", () => {
  it("lists the files and dismisses", () => {
    const onDismiss = vi.fn();
    act(() =>
      root.render(
        createElement(MergeConflictCard, {
          target: "main",
          conflicts: ["README.md"],
          onDismiss,
        }),
      ),
    );
    expect(container.textContent).toContain(
      "Merging into main would conflict in 1 file",
    );
    expect(container.textContent).toContain("Nothing was changed.");
    expect(container.querySelector("li")?.textContent).toBe("README.md");
    expect(button("Ask the agent to fix")).toBeUndefined();
    act(() => button("Dismiss")!.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
