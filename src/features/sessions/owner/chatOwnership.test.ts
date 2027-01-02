import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_CLAIM_RETRY_MS,
  CHAT_CLAIM_SLOW_RETRY_MS,
  CHAT_LISTEN_WAIT_MS,
  CHAT_PUBLISH_DELAY_MS,
  adoptsChat,
  chatOwnershipVersion,
  claimChats,
  finishAdoption,
  publishChat,
  resetChatOwnership,
  sendToOwner,
  setChatOwnerBackend,
  setChatOwnerHost,
  keepMovedChat,
  subscribeAdopted,
  subscribeChatOwnership,
  subscribeViewedChat,
  syncOpenChats,
  takeMovedChat,
  viewedChatState,
  viewsChat,
  watchesChat,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
  type ChatOwnerRequest,
  runsChat,
} from "./chatOwnership";

type Event =
  | "chat_owner_changed"
  | "chat_owner_viewers"
  | "chat_owner_view"
  | "chat_owner_request";

/** A stand-in for the app core: the test says who owns what. */
function fakeBackend() {
  const handlers = new Map<Event, Set<(payload: unknown) => void>>();
  const owners = new Map<string, string>();
  const states = new Map<string, unknown>();
  const queue: ChatOwnerRequest[] = [];
  const backend = {
    claim: vi.fn(async (ids: string[]): Promise<ChatOwnerClaim[]> =>
      ids.map((chatId) => {
        const owner = owners.get(chatId) ?? "me";
        return owner === "me"
          ? { chatId, owner, mine: true }
          : { chatId, owner, mine: false, state: states.get(chatId) };
      }),
    ),
    release: vi.fn(async (_ids: string[]) => undefined),
    publish: vi.fn(async (_chatId: string, _state: unknown) => 1),
    action: vi.fn(async (_chatId: string, _action: unknown): Promise<unknown> => "done"),
    take: vi.fn(async () => queue.splice(0)),
    reply: vi.fn(
      async (_id: number, _result: unknown, _error: string | undefined) => undefined,
    ),
    watched: vi.fn(async (): Promise<Record<string, number>> => ({})),
    listen: vi.fn(async (event: Event, handler: (payload: unknown) => void) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => {
        set.delete(handler);
      };
    }),
  } satisfies ChatOwnerBackend;
  return {
    backend,
    owners,
    states,
    queue,
    emit(event: Event, payload: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
    listeners: (event: Event) => handlers.get(event)?.size ?? 0,
  };
}

/** Lets promise chains started by an event or a call run to their end. */
async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

beforeEach(() => {
  resetChatOwnership();
});

afterEach(() => {
  vi.useRealTimers();
  resetChatOwnership();
});

describe("without the app core", () => {
  it("treats every chat as this window's own", async () => {
    expect(await claimChats(["a", "b"])).toEqual(new Set());
    expect(viewsChat("a")).toBe(false);
    syncOpenChats(["a", "b"]);
    publishChat("a");
    await settle();
    expect(viewsChat("b")).toBe(false);
    expect(watchesChat("a")).toBe(false);
  });

  it("refuses to send an action to an owner", async () => {
    await expect(sendToOwner("a", { name: "onStop", args: [] })).rejects.toThrow();
  });
});

describe("claiming chats", () => {
  it("says which of the chats another window runs, and keeps what that window last sent", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    core.states.set("b", { id: "b", title: "From the owner" });
    setChatOwnerBackend(core.backend);
    const changed = vi.fn();
    subscribeChatOwnership(changed);
    const before = chatOwnershipVersion();

    const viewed = await claimChats(["a", "b"]);

    expect(core.backend.claim).toHaveBeenCalledWith(["a", "b"]);
    expect(viewed).toEqual(new Set(["b"]));
    expect(viewsChat("a")).toBe(false);
    expect(viewsChat("b")).toBe(true);
    // Run here, shown here, and neither for a chat this window never asked for.
    expect(runsChat("a")).toBe(true);
    expect(runsChat("b")).toBe(false);
    expect(runsChat("c")).toBe(false);
    expect(viewedChatState("b")).toEqual({ id: "b", title: "From the owner" });
    expect(viewedChatState("a")).toBeUndefined();
    expect(changed).toHaveBeenCalled();
    expect(chatOwnershipVersion()).not.toBe(before);
  });

  it("asks nothing for an empty list", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    expect(await claimChats([])).toEqual(new Set());
    expect(core.backend.claim).not.toHaveBeenCalled();
  });

  it("keeps the chats as this window's own when the claim fails", async () => {
    const core = fakeBackend();
    core.backend.claim.mockRejectedValueOnce(new Error("no such command"));
    setChatOwnerBackend(core.backend);
    expect(await claimChats(["a"])).toEqual(new Set());
    expect(viewsChat("a")).toBe(false);
  });

  it("listens for each event once, however often the backend is used", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await claimChats(["a"]);
    await claimChats(["b"]);
    await settle();
    expect(core.listeners("chat_owner_changed")).toBe(1);
    expect(core.listeners("chat_owner_viewers")).toBe(1);
    expect(core.listeners("chat_owner_view")).toBe(1);
    expect(core.listeners("chat_owner_request")).toBe(1);
  });
});

describe("a chat another window ran in between", () => {
  it("says so once to whoever reads the chat next", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    core.backend.claim.mockResolvedValueOnce([
      { chatId: "a", owner: "me", mine: true, moved: true },
      { chatId: "b", owner: "me", mine: true },
    ]);
    await claimChats(["a", "b"]);
    expect(takeMovedChat("b")).toBe(false);
    expect(takeMovedChat("a")).toBe(true);
    expect(takeMovedChat("a")).toBe(false);
  });

  it("still says so after the chat was let go, when what was saved could not be read", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    core.backend.claim.mockResolvedValueOnce([
      { chatId: "a", owner: "me", mine: true, moved: true },
    ]);
    syncOpenChats(["a"]);
    await settle();
    expect(takeMovedChat("a")).toBe(true);
    // The open was refused: the chat is let go, and the word is kept.
    keepMovedChat("a");
    syncOpenChats([]);
    expect(takeMovedChat("a")).toBe(true);
    expect(takeMovedChat("a")).toBe(false);
  });

  it("reads a chat again that was let go while another window ran it", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    core.backend.claim.mockResolvedValueOnce([{ chatId: "a", owner: "other", mine: false }]);
    syncOpenChats(["a"]);
    await settle();
    expect(viewsChat("a")).toBe(true);
    // Closed here. The app core may count it as this window's by the next
    // open and say "not moved": what is kept here is old all the same.
    syncOpenChats([]);
    core.backend.claim.mockResolvedValueOnce([{ chatId: "a", owner: "me", mine: true }]);
    await claimChats(["a"]);
    expect(takeMovedChat("a")).toBe(true);
    expect(takeMovedChat("a")).toBe(false);
  });

  it("does not read a chat again that it took over after watching it", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    core.backend.claim.mockResolvedValueOnce([{ chatId: "a", owner: "other", mine: false }]);
    syncOpenChats(["a"]);
    await settle();
    // Closed and shown again while another window's, then taken over.
    syncOpenChats([]);
    core.backend.claim.mockResolvedValueOnce([{ chatId: "a", owner: "other", mine: false }]);
    syncOpenChats(["a"]);
    await settle();
    core.backend.claim.mockResolvedValue([{ chatId: "a", owner: "me", mine: true }]);
    core.emit("chat_owner_changed", { chatId: "a", owner: null });
    await vi.waitFor(() => expect(adoptsChat("a")).toBe(true));
    finishAdoption("a");
    // What it holds from here on is its own: a later open drops nothing.
    expect(takeMovedChat("a")).toBe(false);
  });

  it("forgets it when the chat is closed here: what is kept then is new", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    core.backend.claim.mockResolvedValueOnce([
      { chatId: "a", owner: "me", mine: true, moved: true },
    ]);
    syncOpenChats(["a"]);
    await settle();
    syncOpenChats([]);
    expect(takeMovedChat("a")).toBe(false);
  });

  it("claims again when the owner let go before the answer to the claim came", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const adopted = vi.fn();
    subscribeAdopted(adopted);
    let answer: (claims: ChatOwnerClaim[]) => void = () => {};
    core.backend.claim.mockImplementationOnce(
      () => new Promise<ChatOwnerClaim[]>((resolve) => (answer = resolve)),
    );
    const claimed = claimChats(["b"]);
    await settle();
    // The owner lets go, and word of it overtakes the answer.
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    expect(core.backend.claim).toHaveBeenCalledTimes(1);
    answer([{ chatId: "b", owner: "window-2", mine: false }]);
    expect(await claimed).toEqual(new Set(["b"]));
    await settle();
    // Nobody runs it now, so this window asks again and takes it over.
    expect(core.backend.claim).toHaveBeenCalledTimes(2);
    expect(adopted).toHaveBeenCalledWith("b");
    expect(adoptsChat("b")).toBe(true);
  });

  it("does the same for a claim made in the background", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    let answer: (claims: ChatOwnerClaim[]) => void = () => {};
    core.backend.claim.mockImplementationOnce(
      () => new Promise<ChatOwnerClaim[]>((resolve) => (answer = resolve)),
    );
    syncOpenChats(["b"]);
    await settle();
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    answer([{ chatId: "b", owner: "window-2", mine: false }]);
    await settle();
    expect(core.backend.claim).toHaveBeenCalledTimes(2);
    expect(adoptsChat("b")).toBe(true);
  });
});

describe("keeping the claims in step with the open chats", () => {
  it("claims only the chats it has not asked about, and lets go of the ones that left", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);

    syncOpenChats(["a", "b"]);
    await settle();
    expect(core.backend.claim).toHaveBeenCalledTimes(1);
    expect(core.backend.claim).toHaveBeenLastCalledWith(["a", "b"]);
    expect(viewsChat("b")).toBe(true);

    syncOpenChats(["a", "b", "c"]);
    await settle();
    expect(core.backend.claim).toHaveBeenCalledTimes(2);
    expect(core.backend.claim).toHaveBeenLastCalledWith(["c"]);

    syncOpenChats(["a"]);
    await settle();
    expect(core.backend.release).toHaveBeenCalledTimes(1);
    expect(new Set(core.backend.release.mock.calls[0][0])).toEqual(new Set(["b", "c"]));
    expect(viewsChat("b")).toBe(false);
    expect(viewedChatState("b")).toBeUndefined();
  });

  it("does not claim a chat twice while the first claim is on its way", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    syncOpenChats(["a"]);
    syncOpenChats(["a"]);
    await claimChats(["a"]);
    await settle();
    syncOpenChats(["a"]);
    await settle();
    // One from the first sync, one from the explicit claim. None from the
    // second and third sync.
    expect(core.backend.claim).toHaveBeenCalledTimes(2);
    expect(core.backend.release).not.toHaveBeenCalled();
  });

  it("lets go at once of a chat closed while its claim was on its way", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await settle();
    let answer: (claims: ChatOwnerClaim[]) => void = () => undefined;
    core.backend.claim.mockImplementationOnce(
      () => new Promise<ChatOwnerClaim[]>((resolve) => (answer = resolve)),
    );
    syncOpenChats(["a"]);
    syncOpenChats([]);
    expect(core.backend.release).not.toHaveBeenCalled();
    answer([{ chatId: "a", owner: "me", mine: true }]);
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["a"]);
    // Nothing holds it: opening it again asks again.
    core.backend.claim.mockClear();
    syncOpenChats(["a"]);
    await settle();
    expect(core.backend.claim).toHaveBeenCalledWith(["a"]);
  });

  it("counts chats claimed by hand as open, so a later sync can let them go", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await claimChats(["a", "b"]);
    syncOpenChats(["a"]);
    await settle();
    expect(core.backend.claim).toHaveBeenCalledTimes(1);
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
  });
});

describe("a chat another window runs", () => {
  // The app core tells the owner about a new viewer before it answers the
  // viewer's claim, so the owner's copy can get here first.
  function heldClaim(core: ReturnType<typeof fakeBackend>) {
    let answer!: (claims: ChatOwnerClaim[]) => void;
    core.backend.claim.mockImplementationOnce(
      () => new Promise<ChatOwnerClaim[]>((resolve) => { answer = resolve; }),
    );
    return (claims: ChatOwnerClaim[]) => answer(claims);
  }

  it("keeps the owner's copy when it comes before the answer to the claim", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await settle();
    const answer = heldClaim(core);
    const claimed = claimChats(["b"]);
    core.emit("chat_owner_view", { chatId: "b", state: { id: "b", n: 1 } });
    expect(viewedChatState("b")).toBeUndefined();
    answer([{ chatId: "b", owner: "window-2", mine: false }]);
    expect(await claimed).toEqual(new Set(["b"]));
    expect(viewedChatState("b")).toEqual({ id: "b", n: 1 });
  });

  it("keeps an early copy for a chat opened in a tab, and prefers it to the older one in the answer", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await settle();
    const answer = heldClaim(core);
    syncOpenChats(["b"]);
    core.emit("chat_owner_view", { chatId: "b", state: { id: "b", n: 2 } });
    answer([{ chatId: "b", owner: "window-2", mine: false, state: { id: "b", n: 1 } }]);
    await settle();
    expect(viewsChat("b")).toBe(true);
    expect(viewedChatState("b")).toEqual({ id: "b", n: 2 });
  });

  it("drops an early copy of a chat that turns out to be this window's, or was never asked for", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await settle();
    const answer = heldClaim(core);
    const claimed = claimChats(["a"]);
    core.emit("chat_owner_view", { chatId: "a", state: { id: "a" } });
    core.emit("chat_owner_view", { chatId: "z", state: { id: "z" } });
    answer([{ chatId: "a", owner: "me", mine: true }]);
    await claimed;
    expect(viewedChatState("a")).toBeUndefined();
    // Another window takes it later: the stale early copy must not come back.
    core.owners.set("a", "window-2");
    core.owners.set("z", "window-2");
    await claimChats(["a", "z"]);
    expect(viewedChatState("a")).toBeUndefined();
    expect(viewedChatState("z")).toBeUndefined();
  });

  function slowListen(core: ReturnType<typeof fakeBackend>) {
    let hear!: () => void;
    const ready = new Promise<void>((resolve) => { hear = resolve; });
    const listen = core.backend.listen.getMockImplementation()!;
    core.backend.listen.mockImplementation(async (event, handler) => {
      await ready;
      return listen(event, handler);
    });
    return () => hear();
  }

  it("asks for its chats only once it hears the app core, so the owner's first copy is not missed", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    core.owners.set("c", "window-2");
    const hear = slowListen(core);
    setChatOwnerBackend(core.backend);
    const claimed = claimChats(["b"], true);
    syncOpenChats(["b", "c"]);
    await settle();
    expect(core.backend.claim).not.toHaveBeenCalled();
    hear();
    expect(await claimed).toEqual(new Set(["b"]));
    await settle();
    expect(core.backend.claim).toHaveBeenCalledWith(["b"], true);
    expect(core.backend.claim).toHaveBeenCalledWith(["c"]);
    core.emit("chat_owner_view", { chatId: "b", state: { id: "b" } });
    core.emit("chat_owner_view", { chatId: "c", state: { id: "c" } });
    expect(viewedChatState("b")).toEqual({ id: "b" });
    expect(viewedChatState("c")).toEqual({ id: "c" });
  });

  it("does not ask a core that was replaced while this window was starting to hear it", async () => {
    const old = fakeBackend();
    const hear = slowListen(old);
    setChatOwnerBackend(old.backend);
    const claimed = claimChats(["a"]);
    setChatOwnerBackend(fakeBackend().backend);
    hear();
    await claimed;
    await settle();
    expect(old.backend.claim).not.toHaveBeenCalled();
  });

  it("lets a chat go after asking for it, when it is closed before this window hears the core", async () => {
    const core = fakeBackend();
    const hear = slowListen(core);
    setChatOwnerBackend(core.backend);
    const order: string[] = [];
    core.backend.claim.mockImplementation(async (ids: string[]) => {
      order.push("claim");
      return ids.map((chatId) => ({ chatId, owner: "me", mine: true }));
    });
    core.backend.release.mockImplementation(async () => {
      order.push("release");
      return undefined;
    });
    const claimed = claimChats(["a"]);
    syncOpenChats([]);
    hear();
    await claimed;
    await settle();
    expect(order).toEqual(["claim", "release"]);
  });

  it("drops an early copy when its sender lets the chat go before the claim is answered", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-3");
    setChatOwnerBackend(core.backend);
    await settle();
    const answer = heldClaim(core);
    const claimed = claimChats(["b"]);
    core.emit("chat_owner_view", { chatId: "b", state: { id: "b", from: "window-2" } });
    core.emit("chat_owner_changed", { chatId: "b" });
    answer([{ chatId: "b", owner: "window-3", mine: false }]);
    await claimed;
    await settle();
    expect(viewsChat("b")).toBe(true);
    expect(viewedChatState("b")).toBeUndefined();
  });

  it("keeps the newest copy when two claims for one chat are answered after it", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await settle();
    const first = heldClaim(core);
    const one = claimChats(["b"]);
    const second = heldClaim(core);
    const two = claimChats(["b"]);
    const third = heldClaim(core);
    const three = claimChats(["b"]);
    core.emit("chat_owner_view", { chatId: "b", state: { id: "b", n: 3 } });
    first([{ chatId: "b", owner: "window-2", mine: false, state: { id: "b", n: 1 } }]);
    await one;
    expect(viewedChatState("b")).toEqual({ id: "b", n: 3 });
    second([{ chatId: "b", owner: "window-2", mine: false, state: { id: "b", n: 2 } }]);
    await two;
    expect(viewedChatState("b")).toEqual({ id: "b", n: 3 });
    // One that comes between two answers is newer than the later answer too.
    core.emit("chat_owner_view", { chatId: "b", state: { id: "b", n: 5 } });
    third([{ chatId: "b", owner: "window-2", mine: false, state: { id: "b", n: 4 } }]);
    await three;
    expect(viewedChatState("b")).toEqual({ id: "b", n: 5 });
  });

  it("still asks for its chats when hearing the app core takes too long", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    slowListen(core);
    setChatOwnerBackend(core.backend);
    const claimed = claimChats(["b"], true);
    await vi.advanceTimersByTimeAsync(CHAT_LISTEN_WAIT_MS - 1);
    expect(core.backend.claim).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await claimed).toEqual(new Set(["b"]));
  });

  it("takes each state the owner sends and tells whoever shows the chat", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    const shown = vi.fn();
    const other = vi.fn();
    const stop = subscribeViewedChat("b", shown);
    subscribeViewedChat("z", other);

    core.emit("chat_owner_view", { chatId: "b", state: { n: 1 } });
    expect(viewedChatState("b")).toEqual({ n: 1 });
    expect(shown).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();

    stop();
    core.emit("chat_owner_view", { chatId: "b", state: { n: 2 } });
    expect(viewedChatState("b")).toEqual({ n: 2 });
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("ignores a state for a chat this window runs itself", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await claimChats(["a"]);
    core.emit("chat_owner_view", { chatId: "a", state: { n: 1 } });
    expect(viewedChatState("a")).toBeUndefined();
  });

  it("sends an action to the owner and hands back its answer", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    core.backend.action.mockResolvedValueOnce(true);
    await expect(sendToOwner("b", { name: "onSubmit", args: ["hi", []] })).resolves.toBe(true);
    expect(core.backend.action).toHaveBeenCalledWith("b", {
      name: "onSubmit",
      args: ["hi", []],
    });
    core.backend.action.mockRejectedValueOnce(new Error("That window was closed."));
    await expect(sendToOwner("b", { name: "onStop", args: [] })).rejects.toThrow(
      "That window was closed.",
    );
  });

  it("takes the chat over when its owner lets it go", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    core.states.set("b", { n: 1 });
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    const adopted = vi.fn();
    const changed = vi.fn();
    subscribeAdopted(adopted);
    subscribeChatOwnership(changed);

    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();

    expect(core.backend.claim).toHaveBeenLastCalledWith(["b"]);
    expect(adopted).toHaveBeenCalledTimes(1);
    expect(adopted).toHaveBeenCalledWith("b");
    // The copy here is old: until the fresh one is in, the chat still counts
    // as another window's, so nothing in this window runs it.
    expect(viewsChat("b")).toBe(true);
    expect(adoptsChat("b")).toBe(true);
    expect(viewedChatState("b")).toEqual({ n: 1 });
    expect(changed).not.toHaveBeenCalled();
    await expect(sendToOwner("b", { name: "onStop", args: [] })).rejects.toThrow(
      "This chat is moving to this window.",
    );

    finishAdoption("b");
    expect(viewsChat("b")).toBe(false);
    expect(adoptsChat("b")).toBe(false);
    expect(viewedChatState("b")).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("is told only once when its owner lets it go twice", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    const adopted = vi.fn();
    subscribeAdopted(adopted);
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    expect(adopted).toHaveBeenCalledTimes(1);
  });

  it("asks again when the claim for a chat let go fails", async () => {
    vi.useFakeTimers();
    try {
      const core = fakeBackend();
      core.owners.set("b", "window-2");
      setChatOwnerBackend(core.backend);
      await claimChats(["b"]);
      const adopted = vi.fn();
      subscribeAdopted(adopted);
      core.owners.delete("b");
      core.backend.claim.mockRejectedValueOnce(new Error("busy"));
      core.emit("chat_owner_changed", { chatId: "b", owner: null });
      await settle();
      expect(adopted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(CHAT_CLAIM_RETRY_MS);
      expect(adopted).toHaveBeenCalledWith("b");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps asking, and never makes itself owner, while the owner list does not answer", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    const adopted = vi.fn();
    subscribeAdopted(adopted);
    core.owners.delete("b");
    core.backend.claim.mockRejectedValue(new Error("no answer"));
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await vi.advanceTimersByTimeAsync(CHAT_CLAIM_RETRY_MS * 2 + CHAT_CLAIM_SLOW_RETRY_MS * 3);
    // Two windows that each decided this for themselves would both run it.
    expect(adopted).not.toHaveBeenCalled();
    expect(adoptsChat("b")).toBe(false);
    expect(viewsChat("b")).toBe(true);
    core.backend.claim.mockImplementation(async (ids: string[]) =>
      ids.map((chatId) => ({ chatId, owner: "me", mine: true })),
    );
    await vi.advanceTimersByTimeAsync(CHAT_CLAIM_SLOW_RETRY_MS);
    expect(adopted).toHaveBeenCalledWith("b");
  });

  it("asks again when the next owner let go before the answer naming it came", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    const adopted = vi.fn();
    subscribeAdopted(adopted);
    let answer: (claims: ChatOwnerClaim[]) => void = () => undefined;
    core.backend.claim.mockImplementationOnce(
      () => new Promise<ChatOwnerClaim[]>((resolve) => (answer = resolve)),
    );
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    // A third window took it and let it go while the answer was on its way.
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    answer([{ chatId: "b", owner: "window-3", mine: false }]);
    await settle();
    expect(adopted).toHaveBeenCalledWith("b");
  });

  it("tells whoever starts listening about a chat it was already given", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    expect(adoptsChat("b")).toBe(true);
    const adopted = vi.fn();
    subscribeAdopted(adopted);
    expect(adopted).toHaveBeenCalledWith("b");
  });

  it("lets go of what a reloaded window no longer has open with its first claim", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await claimChats(["a"], true);
    expect(core.backend.claim).toHaveBeenLastCalledWith(["a"], true);
    await claimChats([], true);
    expect(core.backend.claim).toHaveBeenLastCalledWith([], true);
  });

  it("reads who is watching again once a claim comes back as its own", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    setChatOwnerHost({ deliver: () => undefined, state: () => ({ n: 1 }) });
    await settle();
    // The count arrived before the claim's answer and was dropped.
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 1 });
    expect(watchesChat("a")).toBe(false);
    core.backend.watched.mockResolvedValue({ a: 1 });
    await claimChats(["a"]);
    await settle();
    expect(watchesChat("a")).toBe(true);
    expect(core.backend.publish).toHaveBeenCalledWith("a", { n: 1 });
  });

  it("does what was asked in order within a chat, each chat on its own", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await claimChats(["a", "b"]);
    const order: string[] = [];
    let slow: () => void = () => undefined;
    setChatOwnerHost({
      deliver: async (chatId, action) => {
        const step = `${chatId}:${String(action)}`;
        if (step === "a:1") await new Promise<void>((resolve) => (slow = resolve));
        order.push(step);
      },
      state: () => undefined,
      urgent: (action) => action === "stop",
    });
    await settle();
    core.queue.push(
      { id: 1, chatId: "a", action: "1", from: "w" },
      { id: 2, chatId: "a", action: "2", from: "w" },
      { id: 3, chatId: "b", action: "1", from: "w" },
      { id: 4, chatId: "a", action: "stop", from: "w" },
    );
    core.emit("chat_owner_request", {});
    await settle();
    expect([...order].sort()).toEqual(["a:stop", "b:1"]);
    slow();
    await settle();
    expect(order.slice(2)).toEqual(["a:1", "a:2"]);
  });

  it("drops what was asked of a chat it let go since, though it holds the chat again", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    await claimChats(["a"]);
    const order: string[] = [];
    let slow: () => void = () => undefined;
    setChatOwnerHost({
      deliver: async (chatId, action) => {
        if (action === "1") await new Promise<void>((resolve) => (slow = resolve));
        order.push(`${chatId}:${String(action)}`);
      },
      state: () => undefined,
    });
    await settle();
    core.queue.push(
      { id: 1, chatId: "a", action: "1", from: "w" },
      { id: 2, chatId: "a", action: "2", from: "w" },
    );
    core.emit("chat_owner_request", {});
    await settle();
    // Let go and opened again while the first is still being done: the
    // window that asked was told no for the second when the chat was let go.
    syncOpenChats([]);
    await claimChats(["a"]);
    slow();
    await settle();
    expect(order).toEqual(["a:1"]);
  });

  it("keeps watching when another window took the chat first", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    const adopted = vi.fn();
    subscribeAdopted(adopted);

    core.owners.set("b", "window-3");
    core.states.set("b", { n: 7 });
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();

    expect(viewsChat("b")).toBe(true);
    expect(viewedChatState("b")).toEqual({ n: 7 });
    expect(adopted).not.toHaveBeenCalled();
  });

  it("does not claim a chat it no longer shows when the owner lets it go", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    syncOpenChats(["b"]);
    await settle();
    syncOpenChats([]);
    await settle();
    core.backend.claim.mockClear();
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    expect(core.backend.claim).not.toHaveBeenCalled();
  });
});

describe("a chat this window runs that another window shows", () => {
  it("sends the chat at once when a window starts showing it", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    setChatOwnerHost({
      deliver: () => undefined,
      state: (chatId) => ({ id: chatId, n: 1 }),
    });
    await claimChats(["a"]);
    await settle();
    core.backend.publish.mockClear();

    core.emit("chat_owner_viewers", { chatId: "a", viewers: 1 });
    await settle();

    expect(watchesChat("a")).toBe(true);
    expect(core.backend.publish).toHaveBeenCalledTimes(1);
    expect(core.backend.publish).toHaveBeenCalledWith("a", { id: "a", n: 1 });
  });

  it("sends nothing once the last window stops showing it", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    setChatOwnerHost({ deliver: () => undefined, state: () => ({ n: 1 }) });
    await claimChats(["a"]);
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 1 });
    await settle();
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 0 });
    await settle();
    core.backend.publish.mockClear();
    vi.useFakeTimers();

    publishChat("a");
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS * 3);

    expect(watchesChat("a")).toBe(false);
    expect(core.backend.publish).not.toHaveBeenCalled();
  });

  it("sends many quick changes as one, with the chat as it is when it goes", async () => {
    const core = fakeBackend();
    let n = 1;
    setChatOwnerBackend(core.backend);
    setChatOwnerHost({ deliver: () => undefined, state: () => ({ n }) });
    await claimChats(["a"]);
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 1 });
    await settle();
    core.backend.publish.mockClear();
    vi.useFakeTimers();

    publishChat("a");
    n = 2;
    publishChat("a");
    n = 3;
    publishChat("a");
    expect(core.backend.publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS);

    expect(core.backend.publish).toHaveBeenCalledTimes(1);
    expect(core.backend.publish).toHaveBeenCalledWith("a", { n: 3 });
  });

  it("waits for a slow send to finish before the next, and then sends the newest", async () => {
    const core = fakeBackend();
    let n = 1;
    setChatOwnerBackend(core.backend);
    setChatOwnerHost({ deliver: () => undefined, state: () => ({ n }) });
    await claimChats(["a"]);
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 1 });
    await settle();
    core.backend.publish.mockClear();
    vi.useFakeTimers();
    let finish: (count: number) => void = () => undefined;
    core.backend.publish.mockImplementationOnce(
      () => new Promise<number>((resolve) => (finish = resolve)),
    );

    publishChat("a");
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS);
    expect(core.backend.publish).toHaveBeenCalledTimes(1);
    n = 2;
    publishChat("a");
    n = 3;
    publishChat("a");
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS * 5);
    expect(core.backend.publish).toHaveBeenCalledTimes(1);

    finish(1);
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS * 2);
    expect(core.backend.publish).toHaveBeenCalledTimes(2);
    expect(core.backend.publish).toHaveBeenLastCalledWith("a", { n: 3 });
  });

  it("learns who was already watching when the host is set", async () => {
    const core = fakeBackend();
    core.backend.watched.mockResolvedValue({ a: 2 });
    setChatOwnerBackend(core.backend);
    await claimChats(["a"]);

    setChatOwnerHost({ deliver: () => undefined, state: () => ({ n: 9 }) });
    await settle();

    expect(watchesChat("a")).toBe(true);
    expect(core.backend.publish).toHaveBeenCalledWith("a", { n: 9 });
  });

  it("does what a watching window asks and sends the answer back", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const deliver = vi.fn(async (_chatId: string, action: unknown) => {
      if ((action as { name: string }).name === "onStop") throw new Error("Nothing to stop.");
      return true;
    });
    setChatOwnerHost({ deliver, state: () => undefined });
    await settle();
    core.backend.reply.mockClear();

    core.queue.push(
      { id: 1, chatId: "a", action: { name: "onSubmit", args: ["hi"] }, from: "window-2" },
      { id: 2, chatId: "a", action: { name: "onStop", args: [] }, from: "window-2" },
    );
    core.emit("chat_owner_request", {});
    await settle();

    expect(deliver).toHaveBeenNthCalledWith(1, "a", { name: "onSubmit", args: ["hi"] });
    expect(deliver).toHaveBeenNthCalledWith(2, "a", { name: "onStop", args: [] });
    expect(core.backend.reply).toHaveBeenNthCalledWith(1, 1, true, undefined);
    expect(core.backend.reply).toHaveBeenNthCalledWith(2, 2, undefined, "Nothing to stop.");
  });

  it("answers with null when the action gives nothing back", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    setChatOwnerHost({ deliver: () => undefined, state: () => undefined });
    await settle();
    core.queue.push({ id: 5, chatId: "a", action: { name: "onStop", args: [] }, from: "w" });
    core.emit("chat_owner_request", {});
    await settle();
    // The app core needs a result or an error: a bare `undefined` is neither.
    expect(core.backend.reply).toHaveBeenCalledWith(5, null, undefined);
  });

  it("takes a request that arrives while it is busy with another", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    let finish: () => void = () => undefined;
    const deliver = vi
      .fn<(chatId: string, action: unknown) => unknown>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
      .mockImplementation(() => true);
    setChatOwnerHost({ deliver, state: () => undefined });
    await settle();

    core.queue.push({ id: 1, chatId: "a", action: { name: "one" }, from: "w" });
    core.emit("chat_owner_request", {});
    await settle();
    core.queue.push({ id: 2, chatId: "a", action: { name: "two" }, from: "w" });
    core.emit("chat_owner_request", {});
    await settle();
    expect(deliver).toHaveBeenCalledTimes(1);

    finish();
    await settle();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(core.backend.reply).toHaveBeenCalledWith(2, true, undefined);
  });

  it("takes what was asked before the host was set", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    core.queue.push({ id: 3, chatId: "a", action: { name: "early" }, from: "w" });
    core.emit("chat_owner_request", {});
    await settle();
    // Nothing can do the work yet, so it is left with the app core.
    expect(core.backend.take).not.toHaveBeenCalled();

    const deliver = vi.fn(() => true);
    setChatOwnerHost({ deliver, state: () => undefined });
    await settle();
    expect(deliver).toHaveBeenCalledWith("a", { name: "early" });
    expect(core.backend.reply).toHaveBeenCalledWith(3, true, undefined);
  });
});

describe("starting over", () => {
  it("forgets everything and stops listening", async () => {
    const core = fakeBackend();
    core.owners.set("b", "window-2");
    setChatOwnerBackend(core.backend);
    await claimChats(["b"]);
    await settle();
    resetChatOwnership();
    expect(viewsChat("b")).toBe(false);
    expect(core.listeners("chat_owner_view")).toBe(0);
  });
});
