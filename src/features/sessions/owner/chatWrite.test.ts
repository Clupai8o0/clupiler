import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRemoteSessionActions } from "../../connections/model/remoteSessionActions";
import {
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
} from "./chatOwnership";
import {
  acceptance,
  chatAsRun,
  chatsAsRun,
  chatWrite,
  elsewhereActions,
  ownerTook,
  sentFromOutside,
  tookRequest,
} from "./chatWrite";
import { isRelayedAction, subscribeLateProblems } from "./viewedChat";

// Another window runs every chat claimed through this backend.
function owned(
  action: ChatOwnerBackend["action"] = vi.fn(async () => true),
  state?: unknown,
): ChatOwnerBackend {
  return {
    claim: async (ids) => ids.map((chatId) => ({ chatId, owner: "other", mine: false, state })),
    release: async () => undefined,
    publish: async () => 1,
    action,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async () => () => undefined,
  };
}

async function watch(action?: ChatOwnerBackend["action"], state?: unknown) {
  setChatOwnerBackend(owned(action, state));
  await claimChats(["c1"]);
}

beforeEach(() => resetChatOwnership());
afterEach(() => resetChatOwnership());

describe("elsewhereActions", () => {
  it("is nothing for a chat this window runs itself", () => {
    expect(elsewhereActions("c1")).toBeUndefined();
  });

  it("uses the open pane's actions when the chat has one", async () => {
    await watch();
    const pane = {
      buildPlan: vi.fn(),
      submit: vi.fn(() => true),
      saveDraft: vi.fn(() => true),
      stop: vi.fn(),
      compact: vi.fn(() => true),
      approve: vi.fn(),
      answer: vi.fn(),
    };
    const unregister = registerRemoteSessionActions("c1", pane);
    try {
      expect(elsewhereActions("c1")).toBe(pane);
    } finally {
      unregister();
    }
  });

  it("passes by a pane that only watches, so the owner's answer is the one told", async () => {
    const action = vi.fn<ChatOwnerBackend["action"]>(async () => false);
    await watch(action);
    const pane = {
      watching: true as const,
      buildPlan: vi.fn(),
      submit: vi.fn(() => true),
      saveDraft: vi.fn(() => true),
      stop: vi.fn(),
      compact: vi.fn(() => true),
      approve: vi.fn(),
      answer: vi.fn(),
    };
    const unregister = registerRemoteSessionActions("c1", pane);
    try {
      await expect(elsewhereActions("c1")!.submit("hello", [], { appRequestId: "r1" })).resolves.toBe(false);
      expect(pane.submit).not.toHaveBeenCalled();
      expect(action).toHaveBeenCalledWith("c1", { name: "onSend", args: ["hello", [], { appRequestId: "r1" }] });
    } finally {
      unregister();
    }
  });

  it("sends a message to the owner without a pane and answers what the owner answered", async () => {
    const action = vi.fn<ChatOwnerBackend["action"]>(async () => true);
    await watch(action);
    const options = { appRequestId: "r1", followsUp: true };
    await expect(elsewhereActions("c1")!.submit("hello", [], options)).resolves.toBe(true);
    expect(action).toHaveBeenCalledWith("c1", { name: "onSend", args: ["hello", [], options] });

    action.mockResolvedValueOnce(false);
    await expect(elsewhereActions("c1")!.submit("again", [])).resolves.toBe(false);
  });

  it("says no when the owner cannot be reached", async () => {
    await watch(vi.fn(async () => Promise.reject(new Error("That window no longer has this chat."))));
    await expect(elsewhereActions("c1")!.submit("hello", [])).resolves.toBe(false);
    await expect(elsewhereActions("c1")!.saveDraft("draft", [])).resolves.toBe(false);
  });

  it("refuses a message whose options hold a callback, which cannot cross windows", async () => {
    const action = vi.fn(async () => true);
    await watch(action);
    const sent = elsewhereActions("c1")!.submit("hello", [], { onSettled: () => undefined } as never);
    await expect(Promise.resolve(sent)).resolves.toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it("passes a draft, Stop, compaction, an approval and an answer to the owner", async () => {
    const action = vi.fn<ChatOwnerBackend["action"]>(async () => true);
    await watch(action);
    const actions = elsewhereActions("c1")!;
    await expect(actions.saveDraft("draft", [])).resolves.toBe(true);
    await expect(actions.saveDraft("draft", [], "r2")).resolves.toBe(true);
    await actions.stop();
    expect(actions.compact()).toBe(true);
    actions.approve(4, "deny");
    actions.answer(5, { kind: "skipped" });
    await Promise.resolve();
    expect(action.mock.calls.map(([, sent]) => sent)).toEqual([
      { name: "onSaveDraft", args: ["draft", []] },
      { name: "onSaveDraft", args: ["draft", [], "r2"] },
      { name: "onStop", args: [] },
      { name: "onCompactContext", args: [] },
      { name: "onApproval", args: [4, "deny"] },
      { name: "onQuestionReply", args: [5, { kind: "skipped" }] },
    ]);
  });

  it("shows words typed as an answer when the owner does not take them", async () => {
    const said: string[] = [];
    const stop = subscribeLateProblems((problem) => said.push(problem));
    const action = vi.fn<ChatOwnerBackend["action"]>(async () => false);
    await watch(action);
    const typed = { kind: "answered" as const, answers: {}, custom: { q1: "my words" } };
    try {
      elsewhereActions("c1")!.answer(5, typed);
      await vi.waitFor(() => expect(said).toHaveLength(1));
      expect(said[0]).toContain("“my words”");
      action.mockRejectedValueOnce(new Error("The other window is still working on this. It may still go through."));
      elsewhereActions("c1")!.answer(5, typed);
      await vi.waitFor(() => expect(said).toHaveLength(2));
      expect(said[1]).toContain("may still go through: “my words”");
      action.mockRejectedValueOnce(new Error("closing"));
      elsewhereActions("c1")!.answer(5, typed);
      await vi.waitFor(() => expect(said).toHaveLength(3));
      expect(said[2]).toContain("“my words”. closing");
      // A picked option is one click to pick again: nothing to keep.
      elsewhereActions("c1")!.answer(5, { kind: "answered", answers: { q1: ["a"] } });
      elsewhereActions("c1")!.answer(5, { kind: "skipped" });
      await Promise.resolve();
      await Promise.resolve();
      expect(said).toHaveLength(3);
    } finally {
      stop();
    }
  });

  it("tells a sender that reports each outcome what the owner said, a late answer as itself", async () => {
    const action = vi.fn<ChatOwnerBackend["action"]>(async () => true);
    await watch(action);
    await expect(ownerTook("c1", "hello", [], { appRequestId: "all-1-c1" })).resolves.toBe(true);
    expect(action).toHaveBeenCalledWith("c1", { name: "onSend", args: ["hello", [], { appRequestId: "all-1-c1" }] });
    action.mockResolvedValueOnce(false);
    await expect(ownerTook("c1", "hello", [], {})).resolves.toBe(false);
    action.mockRejectedValueOnce(new Error("The other window is still working on this. It may still go through."));
    await expect(ownerTook("c1", "hello", [], {})).rejects.toThrow("may still go through");
  });

  it("tells a caller that waits when Stop cannot reach the owner", async () => {
    await watch(vi.fn(async () => Promise.reject(new Error("closing"))));
    await expect(elsewhereActions("c1")!.stop()).rejects.toThrow("closing");
  });
});

describe("the owner's side of a send", () => {
  it("takes onSend as an action another window may ask for", () => {
    expect(isRelayedAction({ name: "onSend", args: ["hello", []] })).toBe(true);
  });
});

describe("sentFromOutside", () => {
  it("takes a plain message with its options", () => {
    const options = { appRequestId: "r1", followsUp: true };
    expect(sentFromOutside("hello", [], options)).toEqual({ text: "hello", attachments: [], options });
    // Nothing crosses windows as undefined: it arrives as null.
    expect(sentFromOutside("hello", [], null)).toEqual({ text: "hello", attachments: [], options: {} });
  });

  it("takes nothing that is not a message", () => {
    expect(sentFromOutside(undefined, [], {})).toBeUndefined();
    expect(sentFromOutside("hello", "file", {})).toBeUndefined();
    expect(sentFromOutside("hello", [], "options")).toBeUndefined();
    expect(sentFromOutside("hello", [], [])).toBeUndefined();
  });

  it("takes files only as the app makes them", () => {
    const file = { id: "a1", name: "a.png", mimeType: "image/png", kind: "image", size: 3, data: "AAAA" };
    expect(sentFromOutside("hello", [file], {})?.attachments).toEqual([file]);
    expect(sentFromOutside("hello", [null], {})).toBeUndefined();
    expect(sentFromOutside("hello", ["a.png"], {})).toBeUndefined();
    expect(sentFromOutside("hello", [[file]], {})).toBeUndefined();
    expect(sentFromOutside("hello", [{ ...file, kind: "folder" }], {})).toBeUndefined();
    expect(sentFromOutside("hello", [{ ...file, size: "3" }], {})).toBeUndefined();
    expect(sentFromOutside("hello", [{ ...file, size: -1 }], {})).toBeUndefined();
    expect(sentFromOutside("hello", [{ ...file, size: Infinity }], {})).toBeUndefined();
    expect(sentFromOutside("hello", [{ ...file, path: 7 }], {})).toBeUndefined();
    expect(sentFromOutside("hello", [{ ...file, copyFromPath: "yes" }], {})).toBeUndefined();
    expect(sentFromOutside("hello", [file, { name: "b.png" }], {})).toBeUndefined();
  });

  it.each(["resendEdited", "managed", "continuation", "awaited", "resumeFromLimit", "runtimeTurn", "projectLocationReady", "onSettled", "onResendRejected"])(
    "refuses %s, which only the window running the chat may set",
    (key) => {
      expect(sentFromOutside("hello", [], { [key]: true })).toBeUndefined();
    },
  );

  it("refuses a Mono bubble, a Mono report and an Operator retry from another window", () => {
    expect(sentFromOutside("hello", [], { monoBubble: { id: "m1" } })).toBeUndefined();
    expect(sentFromOutside("hello", [], { monoSessionCompletion: {} })).toBeUndefined();
    expect(sentFromOutside("hello", [], { orchestrationRetry: {} })).toBeUndefined();
  });
});

describe("tookRequest", () => {
  const chat = {
    id: "c1",
    blocks: [{ appRequestId: "sent" }],
    queuedMessages: [{ id: "queued" }],
  } as never;

  it("knows a request the chat sent or queued already", () => {
    expect(tookRequest(chat, "sent")).toBe(true);
    expect(tookRequest(chat, "queued")).toBe(true);
    expect(tookRequest(chat, "new")).toBe(false);
    expect(tookRequest(chat, undefined)).toBe(false);
  });
});

describe("acceptance", () => {
  it("keeps the owner's promise and makes a pane's answer yes or no", async () => {
    const later = Promise.resolve(true);
    expect(acceptance(later)).toBe(later);
    expect(acceptance(true)).toBe(true);
    expect(acceptance(undefined)).toBe(false);
  });
});

describe("chatWrite", () => {
  it("runs the write here when this window runs the chat", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(owned(action));
    const here = vi.fn(() => "done");
    await expect(chatWrite("c1", "onModelChange", ["codex", "gpt"], here)).resolves.toBe("done");
    expect(action).not.toHaveBeenCalled();
  });

  it("passes the write to the owner when this window only watches the chat", async () => {
    const action = vi.fn(async () => null as unknown);
    await watch(action);
    const here = vi.fn();
    await chatWrite("c1", "onModelChange", ["codex", "gpt"], here);
    expect(here).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledWith("c1", { name: "onModelChange", args: ["codex", "gpt"] });
  });

  it("fails with the owner's words when the owner refuses", async () => {
    await watch(vi.fn(async () => Promise.reject(new Error("That window no longer has this chat."))));
    await expect(chatWrite("c1", "onStop", [], vi.fn())).rejects.toThrow(
      "That window no longer has this chat.",
    );
  });
});

describe("chatsAsRun", () => {
  const mine = { id: "c1", title: "mine", blocks: [] } as never;
  const other = { id: "c2", title: "other", blocks: [] } as never;

  it("keeps this window's own chats and swaps a watched one for the owner's copy", async () => {
    expect(chatsAsRun([mine, other])).toEqual([mine, other]);
    await watch(undefined, { id: "c1", title: "theirs", busy: true, blocks: [] });
    expect(chatsAsRun([mine, other])).toEqual([
      expect.objectContaining({ title: "theirs", busy: true }), other,
    ]);
  });

  it("leaves out a watched chat whose owner has sent no copy", async () => {
    await watch();
    expect(chatsAsRun([mine, other])).toEqual([other]);
  });
});

describe("chatAsRun", () => {
  const mine = { id: "c1", title: "mine", blocks: [] } as never;

  it("is this window's own chat when it runs it", async () => {
    expect(await chatAsRun("c1", mine)).toBe(mine);
  });

  it("is the copy the owner sent when another window runs it", async () => {
    await watch(undefined, { id: "c1", title: "theirs", busy: true, blocks: [] });
    expect(await chatAsRun("c1", mine)).toEqual(
      expect.objectContaining({ title: "theirs", busy: true }),
    );
  });

  it("is nothing when the owner has sent no copy in time", async () => {
    await watch();
    expect(await chatAsRun("c1", mine, 60)).toBeUndefined();
  });
});
