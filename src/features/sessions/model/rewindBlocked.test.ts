import { describe, expect, it, vi } from "vitest";
import {
  askEachOnce,
  BlockedByChats,
  blockingChatIds,
  chatsToAsk,
  commitRequest,
  countAccepted,
  nameBlockingChats,
  nameRewindBlockers,
} from "./rewindBlocked";

const refusal =
  "Cannot rewind: files in this folder changed while another chat was working here (b.txt). " +
  "Commit or move those changes first. [chats:s1,s2]";

const titles: Record<string, string> = { s1: "Fix login", s2: "Tidy tests" };
const titleOf = (id: string) => titles[id];

describe("blockingChatIds", () => {
  it("keeps the first occurrence of each id in marker order", () => {
    expect(blockingChatIds("Wait. [chats:s-2,s1,s-2,s_3,s1]")).toEqual([
      "s-2",
      "s1",
      "s_3",
    ]);
  });

  it("requires a complete trailing marker", () => {
    expect(blockingChatIds("No marker")).toEqual([]);
    expect(blockingChatIds("odd [chats:s1] text")).toEqual([]);
    expect(blockingChatIds("Wait. [chats:s1,]")).toEqual([]);
  });
});

describe("chatsToAsk", () => {
  it("keeps only open, idle chats in the refusal's order", () => {
    const sessions = [
      { id: "s1" },
      { id: "busy", busy: true },
      { id: "archived", archived: true },
      { id: "settling", runtimeBusy: true },
      { id: "removed", worktreeRemoved: true },
      { id: "s2", busy: false },
    ];
    expect(
      chatsToAsk(
        ["s2", "busy", "unknown", "archived", "settling", "removed", "s1"],
        sessions,
      ),
    ).toEqual(["s2", "s1"]);
  });
});

describe("commitRequest", () => {
  it("asks for the chat's finished work before a merge", () => {
    expect(commitRequest("merge")).toBe(
      "Another chat that shares this folder wants to merge the branch, and it is blocked because this chat has uncommitted changes here. Commit the changes you have finished, staging only the files this chat changed. If something is not ready to commit, say which files and why instead.",
    );
  });

  it("asks for the chat's finished work before a rewind", () => {
    expect(commitRequest("rewind")).toBe(
      "Another chat that shares this folder wants to rewind its code, and it is blocked because this chat has uncommitted changes here. Commit the changes you have finished, staging only the files this chat changed. If something is not ready to commit, say which files and why instead.",
    );
  });
});

describe("nameBlockingChats", () => {
  it("names the chat blocking a merge", () => {
    expect(nameBlockingChats("Cannot merge. [chats:s1]", titleOf)).toBe(
      'Cannot merge. Working here: "Fix login".',
    );
  });

  it("keeps both chats in the supplied order", () => {
    expect(nameBlockingChats("Wait. [chats:s2,s1]", titleOf)).toBe(
      'Wait. Working here: "Tidy tests", "Fix login".',
    );
  });

  it("describes a chat with no known title", () => {
    expect(nameBlockingChats("Wait. [chats:gone]", titleOf)).toBe(
      "Wait. Working here: a chat that is no longer open.",
    );
  });

  it("leaves a reason without a marker unchanged", () => {
    const reason = "Resolve unmerged files before merging.";
    expect(nameBlockingChats(reason, titleOf)).toBe(reason);
  });
});

describe("nameRewindBlockers", () => {
  it("names the chats the checkpoint store listed, in its order", () => {
    const error = nameRewindBlockers(new Error(refusal), titleOf);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(BlockedByChats);
    expect(error).toMatchObject({ chatIds: ["s1", "s2"] });
    expect(error.message).toBe(
      "Cannot rewind: files in this folder changed while another chat was working here (b.txt). " +
        'Commit or move those changes first. Working here: "Fix login", "Tidy tests".',
    );
  });

  it("retains unknown ids and removes repeats for undo too", () => {
    const error = nameRewindBlockers(
      "Cannot undo the rewind: wait. [chats:gone,s1,gone]",
      titleOf,
    );
    expect(error).toBeInstanceOf(BlockedByChats);
    expect(error).toMatchObject({ chatIds: ["gone", "s1"] });
  });

  it("accepts the plain string a Tauri command rejects with", () => {
    expect(nameRewindBlockers(refusal, titleOf).message).toContain(
      'Working here: "Fix login", "Tidy tests".',
    );
  });

  it("says so once when a blocking chat is no longer open", () => {
    const message = nameRewindBlockers(
      refusal.replace("s1,s2", "gone,s2,missing"),
      titleOf,
    ).message;
    expect(message).toContain(
      'Working here: "Tidy tests", a chat that is no longer open.',
    );
    expect(message).not.toContain("[chats:");
  });

  it("falls back to an untitled chat's placeholder, never an id", () => {
    const message = nameRewindBlockers(refusal.replace("s1,s2", "s3"), (id) =>
      id === "s3" ? "  " : undefined,
    ).message;
    expect(message).toContain('Working here: "Untitled chat".');
    expect(message).not.toContain("s3");
  });

  it("leaves every other failure as it is", () => {
    const other = new Error(
      "Cannot rewind while this chat has an active turn.",
    );
    expect(nameRewindBlockers(other, titleOf)).toBe(other);
    expect(nameRewindBlockers("plain failure", titleOf).message).toBe(
      "plain failure",
    );
    // A marker in the middle of a message is not the store's refusal.
    expect(nameRewindBlockers("odd [chats:s1] text", titleOf).message).toBe(
      "odd [chats:s1] text",
    );
  });
});

describe("countAccepted", () => {
  it("counts at once when every answer is already known", () => {
    expect(countAccepted([true, false, true])).toBe(2);
    expect(countAccepted([])).toBe(0);
  });

  it("waits for a slow answer, and a failed send counts as not sent", async () => {
    const counted = countAccepted([
      true,
      Promise.resolve(false),
      Promise.resolve(true),
      Promise.reject(new Error("offline")),
    ]);
    expect(counted).toBeInstanceOf(Promise);
    expect(await counted).toBe(2);
  });
});

describe("askEachOnce", () => {
  it("sends to each chat and counts the ones that took it", () => {
    const send = vi.fn((id: string) => id !== "b");
    expect(askEachOnce(["a", "b", "c"], new Set(), send)).toBe(2);
    expect(send.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c"]);
  });

  it("does not ask a chat again while its first request is still being sent", async () => {
    const pending = new Set<string>();
    let settle!: (accepted: boolean) => void;
    const send = vi.fn(
      (): boolean | Promise<boolean> =>
        new Promise<boolean>((resolve) => (settle = resolve)),
    );
    const first = askEachOnce(["a"], pending, send);
    // A second panel asks the same chat before the first send has answered.
    expect(askEachOnce(["a"], pending, send)).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    settle(true);
    expect(await first).toBe(1);
    expect(pending.size).toBe(0);
  });

  it("frees the chat when the send fails", async () => {
    const pending = new Set<string>();
    const first = askEachOnce(["a"], pending, () =>
      Promise.reject(new Error("offline")),
    );
    expect(await first).toBe(0);
    expect(pending.size).toBe(0);
  });
});
