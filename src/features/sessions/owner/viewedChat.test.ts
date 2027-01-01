import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../model/session";
import {
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
} from "./chatOwnership";
import {
  isRelayedAction,
  relayToOwner,
  runRelayedAction,
  viewerShell,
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