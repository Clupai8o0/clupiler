import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_PROJECT_PREFIX } from "../../projects/model/recents";
import type { Session } from "../model/session";
import {
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
} from "./chatOwnership";
import {
  dismissRefusals,
  handOverRefusals,
  isRelayedAction,
  keepRefusal,
  keptRefusals,
  ownersCopy,
  resetRefusals,
  subscribeLateProblems,
  relayToOwner,
  runRelayedAction,
  showsOwnersCopy,
  viewerShell,
  writeInOwner,
} from "./viewedChat";

function baseSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "c1",
    cwd: "/tmp/project",
    harness: "cursor",
    model: "",
    modelSettings: {},
    runtimeMode: "supervised",
    title: "Title",
    blocks: [{ id: "user", role: "user", text: "hi" }],
    ...overrides,
  };
}

function fakeBackend(
  action: ChatOwnerBackend["action"] = vi.fn(async () => "ok"),
): ChatOwnerBackend {
  return {
    claim: vi.fn(async (ids: string[]): Promise<ChatOwnerClaim[]> =>
      ids.map((chatId) => ({ chatId, owner: "other", mine: false })),
    ),
    release: vi.fn(async () => undefined),
    publish: vi.fn(async () => 1),
    action,
    take: vi.fn(async () => []),
    reply: vi.fn(async () => undefined),
    watched: vi.fn(async () => ({})),
    listen: vi.fn(async () => () => undefined),
  };
}

beforeEach(() => {
  resetChatOwnership();
});

afterEach(() => {
  resetChatOwnership();
});

describe("viewerShell", () => {
  it("returns the same object when the chat is idle with nothing pending", () => {
    const session = baseSession();
    expect(viewerShell(session)).toBe(session);
  });

  it("returns a copy with runtime fields cleared when the chat looks busy or queued", () => {
    const session = baseSession({
      busy: true,
      queuedMessages: [{ id: "q1", text: "wait", attachments: [] }],
      queueStatus: "active",
      usageLimit: { resetsAt: 0 },
      jobs: [],
      pendingQuestion: {
        requestId: 1,
        questions: [],
      },
      pendingSwitch: {
        from: "cursor",
        fromModel: "",
        fromSettings: {},
      },
    });
    const shell = viewerShell(session);
    expect(shell).not.toBe(session);
    expect(shell.id).toBe(session.id);
    expect(shell.title).toBe(session.title);
    expect(shell.blocks).toBe(session.blocks);
    expect(shell.busy).toBe(false);
    expect(shell.queuedMessages).toBeUndefined();
    expect(shell.queueStatus).toBeUndefined();
    expect(shell.usageLimit).toBeUndefined();
    expect(shell.jobs).toBeUndefined();
    expect(shell.pendingQuestion).toBeUndefined();
    expect(shell.pendingSwitch).toBeUndefined();
  });
});

describe("showsOwnersCopy", () => {
  it("shows the other window's copy of a chat that window runs", () => {
    expect(showsOwnersCopy(true, "/tmp/project")).toBe(true);
    expect(showsOwnersCopy(false, "/tmp/project")).toBe(false);
  });

  it("shows a chat on another machine from its engine, in every window", () => {
    expect(showsOwnersCopy(true, `${REMOTE_PROJECT_PREFIX}env-1/home/me/project`)).toBe(false);
  });
});

describe("isRelayedAction", () => {
  it("is true for a known handler with argument list", () => {
    expect(isRelayedAction({ name: "onStop", args: [] })).toBe(true);
  });

  it("is false for an unknown handler name", () => {
    expect(isRelayedAction({ name: "onUnknown", args: [] })).toBe(false);
  });

  it("is false when args are missing or not an array", () => {
    expect(isRelayedAction({ name: "onStop" })).toBe(false);
    expect(isRelayedAction({ name: "onStop", args: "no" })).toBe(false);
  });

  it("is false for null and non-objects", () => {
    expect(isRelayedAction(null)).toBe(false);
    expect(isRelayedAction("onStop")).toBe(false);
  });
});

describe("relayToOwner", () => {
  it("sends the action through the backend and resolves with its answer", async () => {
    const action = vi.fn(async (_chatId: string, payload: unknown) => payload);
    const backend = fakeBackend(action);
    setChatOwnerBackend(backend);
    await claimChats(["c1"]);

    await expect(relayToOwner("c1", "onStop", [])).resolves.toEqual({
      name: "onStop",
      args: [],
    });
    expect(action).toHaveBeenCalledWith("c1", { name: "onStop", args: [] });
  });
});

describe("runRelayedAction", () => {
  it.each(["onSend", "onMoveQueuedMessage"])("checks the hub's approved folder again before %s", async (name) => {
    const owner = baseSession({ worktreeCwd: "/work/new" });
    const action = { name, args: ["q"], expectedPaths: { cwd: owner.cwd, worktreeCwd: owner.worktreeCwd } };
    const handler = vi.fn(() => true);
    const deliver = (chat: Session) => runRelayedAction(owner.id, action, true, { [name]: handler }, chat);
    await expect(deliver({ ...owner, worktreeCwd: "/private" })).rejects.toThrow("Open it on the Mac");
    await expect(deliver({ ...owner, ephemeral: true })).rejects.toThrow("Open it on the Mac");
    expect(handler).not.toHaveBeenCalled();
    await expect(deliver(owner)).resolves.toBe(true);
    expect(handler).toHaveBeenCalledExactlyOnceWith(owner.id, "q");
  });

  it("calls the handler with the chat id first and passes through boolean results", async () => {
    const onStop = vi.fn(() => true);
    await expect(
      runRelayedAction("c1", { name: "onStop", args: [] }, true, { onStop }),
    ).resolves.toBe(true);
    expect(onStop).toHaveBeenCalledWith("c1");
  });

  it("answers null when the handler returns something that is not a boolean", async () => {
    expect(
      await runRelayedAction("c1", { name: "onStop", args: [] }, true, {
        onStop: () => undefined,
      }),
    ).toBeNull();
    expect(
      await runRelayedAction("c1", { name: "onStop", args: [] }, true, {
        onStop: () => ({ ok: true }),
      }),
    ).toBeNull();
    expect(
      await runRelayedAction("c1", { name: "onStop", args: [] }, true, {
        onStop: () => 1,
      }),
    ).toBeNull();
  });

  it("waits for a handler that returns a promise", async () => {
    const onStop = vi.fn(async () => false);
    await expect(
      runRelayedAction("c1", { name: "onStop", args: [] }, true, { onStop }),
    ).resolves.toBe(false);
  });

  it("does not run an edit of the last message for another window", async () => {
    // That window may not have seen the newest turn: the edit would cut it.
    const onSubmit = vi.fn(() => true);
    await expect(
      runRelayedAction(
        "c1",
        { name: "onSubmit", args: ["again", [], { resendEdited: true }] },
        true,
        { onSubmit },
      ),
    ).rejects.toThrow("edited in the window that runs this chat");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('rejects with "Unknown chat action." for a name not on the list', async () => {
    const onStop = vi.fn();
    await expect(
      runRelayedAction("c1", { name: "nope", args: [] }, true, { onStop }),
    ).rejects.toThrow("Unknown chat action.");
    expect(onStop).not.toHaveBeenCalled();
  });

  it('rejects with "That window no longer has this chat." when held is false', async () => {
    const onStop = vi.fn();
    await expect(
      runRelayedAction("c1", { name: "onStop", args: [] }, false, { onStop }),
    ).rejects.toThrow("That window no longer has this chat.");
    expect(onStop).not.toHaveBeenCalled();
  });

  it('rejects with "That is not available for this chat." when the handler is missing or not a function', async () => {
    await expect(
      runRelayedAction("c1", { name: "onStop", args: [] }, true, {}),
    ).rejects.toThrow("That is not available for this chat.");
    await expect(
      runRelayedAction("c1", { name: "onStop", args: [] }, true, {
        onStop: "nope",
      }),
    ).rejects.toThrow("That is not available for this chat.");
  });
});
describe("ownersCopy", () => {
  const owned = (state?: unknown): ChatOwnerBackend => ({
    claim: async (ids) => ids.map((chatId) => ({ chatId, owner: "other", mine: false, state })),
    release: async () => undefined,
    publish: async () => 1,
    action: async () => undefined,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async () => () => undefined,
  });

  it("answers the copy the window that runs the chat sent", async () => {
    resetChatOwnership();
    setChatOwnerBackend(owned({ id: "c1", title: "never saved", blocks: [] }));
    await claimChats(["c1"]);
    expect(await ownersCopy("c1")).toEqual(expect.objectContaining({ title: "never saved" }));
    resetChatOwnership();
  });

  it("gives up after a moment when nothing was sent, and at once for a chat this window runs", async () => {
    resetChatOwnership();
    expect(await ownersCopy("c1")).toBeUndefined();
    setChatOwnerBackend(owned());
    await claimChats(["c1"]);
    expect(await ownersCopy("c1", 100)).toBeUndefined();
    resetChatOwnership();
  });
});

describe("writeInOwner", () => {
  const owned = (action: ChatOwnerBackend["action"]): ChatOwnerBackend => ({
    claim: async (ids) => ids.map((chatId) => ({ chatId, owner: "other", mine: false })),
    release: async () => undefined,
    publish: async () => 1,
    action,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async () => () => undefined,
  });
  afterEach(() => resetChatOwnership());

  it("leaves the write to the caller when no other window runs the chat", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(owned(action));
    expect(await writeInOwner("c1", "onHandback", ["/w", { at: 1 }], () => false)).toBe("here");
    expect(action).not.toHaveBeenCalled();
  });

  it("passes a handback card and a Mono report to the window that runs the chat", async () => {
    const action = vi.fn(async () => true);
    setChatOwnerBackend(owned(action));
    expect(await writeInOwner("c1", "onHandback", ["/w", { at: 1 }], async () => true)).toBe(
      "there",
    );
    expect(await writeInOwner("m1", "onMonoReport", [{ id: "r1" }], () => true)).toBe("there");
    expect(action).toHaveBeenCalledWith("c1", { name: "onHandback", args: ["/w", { at: 1 }] });
    expect(action).toHaveBeenCalledWith("m1", { name: "onMonoReport", args: [{ id: "r1" }] });
  });

  it("asks again later when the owner refused, did not take it or could not be reached", async () => {
    setChatOwnerBackend(owned(async () => false));
    expect(await writeInOwner("c1", "onHandback", [], () => true)).toBe("later");
    setChatOwnerBackend(owned(async () => null));
    expect(await writeInOwner("c1", "onHandback", [], () => true)).toBe("later");
    setChatOwnerBackend(
      owned(async () => {
        throw new Error("That window is closing.");
      }),
    );
    expect(await writeInOwner("c1", "onMonoReport", [], () => true)).toBe("later");
  });

  it("is run by the owner like a pane button, with the chat id first", async () => {
    const onHandback = vi.fn(() => true);
    expect(isRelayedAction({ name: "onHandback", args: [] })).toBe(true);
    expect(isRelayedAction({ name: "onMonoReport", args: [] })).toBe(true);
    await expect(
      runRelayedAction("c1", { name: "onHandback", args: ["/w", { at: 1 }] }, true, { onHandback }),
    ).resolves.toBe(true);
    expect(onHandback).toHaveBeenCalledWith("c1", "/w", { at: 1 });
  });
});

describe("refusals kept by chat", () => {
  const backend = (mine: boolean): ChatOwnerBackend => ({
    claim: async (ids) => ids.map((chatId) => ({ chatId, owner: mine ? "me" : "other", mine })),
    release: async () => undefined,
    publish: async () => 1,
    action: async () => undefined,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async () => () => undefined,
  });
  beforeEach(() => {
    resetChatOwnership();
    resetRefusals();
  });
  afterEach(() => {
    resetChatOwnership();
    resetRefusals();
  });

  it("keeps each one once, by chat, until they are dismissed", async () => {
    setChatOwnerBackend(backend(false));
    await claimChats(["c1"]);
    keepRefusal("c1", "first");
    keepRefusal("c1", "second");
    keepRefusal("c1", "first");
    expect(keptRefusals("c1")).toEqual(["first", "second"]);
    expect(keptRefusals("c2")).toEqual([]);
    dismissRefusals("c1");
    expect(keptRefusals("c1")).toEqual([]);
  });

  it("says them in a dialog once this window runs the chat, and only then", async () => {
    const late = vi.fn();
    const stop = subscribeLateProblems(late);
    setChatOwnerBackend(backend(false));
    await claimChats(["c1"]);
    keepRefusal("c1", "first");
    keepRefusal("c1", "second");
    handOverRefusals();
    expect(late).not.toHaveBeenCalled();
    // Its tab is closed here, and later the chat is opened as this window's.
    resetChatOwnership();
    handOverRefusals();
    expect(late).not.toHaveBeenCalled();
    setChatOwnerBackend(backend(true));
    await claimChats(["c1"]);
    handOverRefusals();
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith("first\n\nsecond");
    expect(keptRefusals("c1")).toEqual([]);
    stop();
  });
});
