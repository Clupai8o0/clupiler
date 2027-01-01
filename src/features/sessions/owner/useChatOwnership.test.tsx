// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { floatingMonoSession } from "../../monos/model/floatingMono";
import {
  CHAT_PUBLISH_DELAY_MS,
  finishAdoption,
  heldChatsChanged,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
  type ChatOwnerRequest,
  viewsChat,
} from "./chatOwnership";
import {
  ADOPT_READ_DELAY_MS,
  ADOPT_RETRY_MS,
  useChatOwnership,
  type ChatOwnershipHost,
} from "./useChatOwnership";

vi.mock("./chatOwnershipTauri", () => ({
  installChatOwnership: vi.fn(),
}));

type Event =
  | "chat_owner_changed"
  | "chat_owner_viewers"
  | "chat_owner_view"
  | "chat_owner_request";

function fakeBackend() {
  const handlers = new Map<Event, Set<(payload: unknown) => void>>();
  const owners = new Map<string, string>();
  const queue: ChatOwnerRequest[] = [];
  const backend = {
    claim: vi.fn(async (ids: string[]): Promise<ChatOwnerClaim[]> =>
      ids.map((chatId) => {
        const owner = owners.get(chatId) ?? "me";
        return owner === "me"
          ? { chatId, owner, mine: true }
          : { chatId, owner, mine: false };
      }),
    ),
    release: vi.fn(async (_ids: string[]) => undefined),
    publish: vi.fn(async (_chatId: string, _state: unknown) => 1),
    action: vi.fn(async () => undefined),
    take: vi.fn(async () => queue.splice(0)),
    reply: vi.fn(async () => undefined),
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
    queue,
    emit(event: Event, payload: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
  };
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    cwd: "/tmp/project",
    harness: "cursor",
    model: "",
    modelSettings: {},
    runtimeMode: "supervised",
    title: id,
    blocks: [{ id: "user", role: "user", text: "hi" }],
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;
let store: SessionStateStore | undefined;

// The window's chats live in a store; the first render makes it and a later
// one changes it, the way the app does.
// One component for every render, so a later render changes the hook's
// chats instead of mounting it again.
function Tree(props: { sessions: Session[]; held: SessionStateStore; host: ChatOwnershipHost }) {
  useChatOwnership(props.sessions, props.held, props.host);
  return null;
}

function renderOwnership(sessions: Session[], host: ChatOwnershipHost) {
  const held = (store ??= new SessionStateStore(sessions));
  act(() => {
    held.setState(sessions);
    root.render(<Tree sessions={sessions} held={held} host={host} />);
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetChatOwnership();
  store = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetChatOwnership();
});

describe("useChatOwnership", () => {
  it("claims the open chats after render", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    const claimed = core.backend.claim.mock.calls.flatMap((call) => call[0] as string[]);
    expect(claimed).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("releases a chat closed in this window", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    core.backend.release.mockClear();
    renderOwnership([session("a")], host);
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
  });

  it("keeps a chat that still runs here after its tab is closed", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const running = new Set(["b"]);
    const listeners = new Set<() => void>();
    const released = vi.fn();
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
      released,
      running: () => running,
      watchRunning: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    core.backend.release.mockClear();
    renderOwnership([session("a")], host);
    await settle();
    expect(core.backend.release).not.toHaveBeenCalled();
    expect(released).not.toHaveBeenCalled();

    // Its agent is gone: now another window may take it, and what this
    // window still holds of it is dropped.
    running.clear();
    for (const listener of [...listeners]) listener();
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
    expect(released).toHaveBeenCalledTimes(1);
    expect(released).toHaveBeenCalledWith("b");
  });

  it("lets a closed chat go only once its last save is in", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    let saved: () => void = () => {};
    const released = vi.fn(() => new Promise<void>((done) => (saved = done)));
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
      released,
    };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    core.backend.release.mockClear();
    renderOwnership([session("a")], host);
    await settle();
    expect(released).toHaveBeenCalledWith("b");
    // Still this window's: another window that took it now would read the
    // chat before this save, and the save would then be refused.
    expect(core.backend.release).not.toHaveBeenCalled();
    // Another change to the list does not let it go early either.
    renderOwnership([session("a"), session("c")], host);
    await settle();
    expect(core.backend.release).not.toHaveBeenCalled();
    expect(released).toHaveBeenCalledTimes(1);

    saved();
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
  });

  it("keeps a closed chat when asking for its save changes the held list", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    let saved: () => void = () => {};
    let changed: () => void = () => {};
    const letGo = vi.fn();
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
      watchRunning: (listener) => {
        changed = listener;
        return () => {};
      },
      // Dropping the chat's runtime tells the hook at once, inside the call.
      released: () => {
        changed();
        return new Promise<void>((done) => (saved = done));
      },
      letGo,
    };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    core.backend.release.mockClear();
    renderOwnership([session("a")], host);
    await settle();
    expect(core.backend.release).not.toHaveBeenCalled();
    expect(letGo).not.toHaveBeenCalled();
    saved();
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
    expect(letGo).toHaveBeenCalledWith("b");
  });

  it("saves a chat again when it is closed, opened and closed before the first save lands", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const saves: (() => void)[] = [];
    const released = vi.fn(() => new Promise<void>((done) => saves.push(done)));
    const host: ChatOwnershipHost = { handlers: {}, update: vi.fn(), adopt: vi.fn(), released };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    renderOwnership([session("a")], host);
    await settle();
    renderOwnership([session("a"), session("b")], host);
    await settle();
    renderOwnership([session("a")], host);
    await settle();
    expect(released).toHaveBeenCalledTimes(2);
    core.backend.release.mockClear();
    // The first close's save says nothing about what the second one wrote.
    saves[0]();
    await settle();
    expect(core.backend.release).not.toHaveBeenCalled();
    saves[1]();
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
  });

  it("loads a chat it holds unloaded when another window shows it", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const onStop = vi.fn();
    const held = new Set(["b"]);
    let sessions = [session("a")];
    const host: ChatOwnershipHost = {
      handlers: { onStop },
      update: vi.fn(),
      adopt: vi.fn(),
      running: () => held,
      load: vi.fn(async () => {
        sessions = [session("a"), session("b")];
        renderOwnership(sessions, host);
      }),
    };
    renderOwnership(sessions, host);
    await settle();
    // Its tab is closed here and its agent still works: held, not loaded.
    core.emit("chat_owner_viewers", { chatId: "b", viewers: 1 });
    await settle();
    expect(host.load).toHaveBeenCalledWith("b");
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS);
    expect(core.backend.publish).toHaveBeenCalledWith("b", expect.objectContaining({ id: "b" }));
  });

  it("keeps a chat opened again while its last save was landing", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    let saved: () => void = () => {};
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
      released: () => new Promise<void>((done) => (saved = done)),
    };
    renderOwnership([session("a"), session("b")], host);
    await settle();
    renderOwnership([session("a")], host);
    await settle();
    renderOwnership([session("a"), session("b")], host);
    await settle();
    core.backend.release.mockClear();
    saved();
    await settle();
    expect(core.backend.release).not.toHaveBeenCalled();
  });

  it("lets go of a chat whose opening failed", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const opening = new Set(["b"]);
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
      running: () => opening,
    };
    renderOwnership([session("a")], host);
    await settle();
    expect(core.backend.claim).toHaveBeenCalledWith(["a", "b"]);
    core.backend.release.mockClear();
    // The read found nothing: the mark is taken off and the hook is told.
    opening.clear();
    heldChatsChanged();
    await settle();
    expect(core.backend.release).toHaveBeenCalledWith(["b"]);
  });

  it("turns a chat another window runs into a shell after claim", async () => {
    const core = fakeBackend();
    core.owners.set("b", "other");
    setChatOwnerBackend(core.backend);
    const a = session("a");
    const busyB = session("b", { busy: true, title: "busy" });
    let open: Session[] = [a, busyB];
    const update = vi.fn((change: (sessions: Session[]) => Session[]) => {
      open = change(open);
    });
    const host: ChatOwnershipHost = {
      handlers: {},
      update,
      adopt: vi.fn(),
    };
    renderOwnership(open, host);
    await settle();
    expect(update).toHaveBeenCalled();
    const result = update.mock.calls[update.mock.calls.length - 1][0]([a, busyB]);
    expect(result[0]).toBe(a);
    expect(result[1].id).toBe("b");
    expect(result[1].busy).toBe(false);
  });

  it("runs this window's handler when another window asks", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const onStop = vi.fn();
    const host: ChatOwnershipHost = {
      handlers: { onStop },
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([session("a")], host);
    await settle();
    core.backend.take.mockResolvedValueOnce([
      { id: 1, chatId: "a", action: { name: "onStop", args: [] }, from: "second" },
    ]);
    core.emit("chat_owner_request", {});
    await settle();
    expect(onStop).toHaveBeenCalledWith("a");
    expect(core.backend.reply).toHaveBeenCalledWith(1, null, undefined);
  });

  it("takes nothing more from another window once its last save has started", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const onSaveDraft = vi.fn(() => true);
    let closing = false;
    const host: ChatOwnershipHost = {
      handlers: { onSaveDraft },
      update: vi.fn(),
      adopt: vi.fn(),
      closing: () => closing,
    };
    renderOwnership([session("a")], host);
    await settle();
    closing = true;
    core.backend.take.mockResolvedValueOnce([
      { id: 1, chatId: "a", action: { name: "onSaveDraft", args: ["typed", []] }, from: "second" },
    ]);
    core.emit("chat_owner_request", {});
    await settle();
    // Saying yes would lose it: the save that is being written is without it.
    expect(onSaveDraft).not.toHaveBeenCalled();
    expect(core.backend.reply).toHaveBeenCalledWith(1, undefined, "That window is closing.");
  });

  it("refuses an action for a chat this window does not have", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const host: ChatOwnershipHost = {
      handlers: { onStop: vi.fn() },
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([session("a")], host);
    await settle();
    core.backend.take.mockResolvedValueOnce([
      { id: 1, chatId: "zzz", action: { name: "onStop", args: [] }, from: "second" },
    ]);
    core.emit("chat_owner_request", {});
    await settle();
    expect(core.backend.reply).toHaveBeenCalledWith(
      1,
      undefined,
      "That window no longer has this chat.",
    );
  });

  it("sends a watched chat when it changes, not when nobody watches", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const a = session("a");
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([a], host);
    await settle();
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 1 });
    await settle();
    expect(core.backend.publish).toHaveBeenCalledTimes(1);
    expect(core.backend.publish).toHaveBeenCalledWith("a", floatingMonoSession(a));

    core.backend.publish.mockClear();
    const a2 = { ...a, title: "new" };
    renderOwnership([a2], host);
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS);
    expect(core.backend.publish).toHaveBeenCalledTimes(1);
    expect(core.backend.publish).toHaveBeenCalledWith("a", floatingMonoSession(a2));

    core.backend.publish.mockClear();
    core.emit("chat_owner_viewers", { chatId: "a", viewers: 0 });
    await settle();
    const a3 = { ...a2, title: "alone" };
    renderOwnership([a3], host);
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS * 2);
    expect(core.backend.publish).not.toHaveBeenCalled();
  });

  it("does not publish when no window is watching", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const a = session("a");
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([a], host);
    await settle();
    renderOwnership([{ ...a, title: "changed" }], host);
    await vi.advanceTimersByTimeAsync(CHAT_PUBLISH_DELAY_MS * 2);
    expect(core.backend.publish).not.toHaveBeenCalled();
  });

  it("adopts a viewed chat after the owner lets go and the delay passes", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    core.owners.set("b", "other");
    setChatOwnerBackend(core.backend);
    const adopt = vi.fn((chatId: string) => finishAdoption(chatId));
    const host: ChatOwnershipHost = {
      handlers: {},
      update: vi.fn(),
      adopt,
    };
    renderOwnership([session("b")], host);
    await settle();
    expect(viewsChat("b")).toBe(true);

    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    expect(adopt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(ADOPT_READ_DELAY_MS);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(viewsChat("b")).toBe(false);
  });

  it("keeps a chat it is taking over shown as another window's until it is read", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    core.owners.set("b", "other");
    setChatOwnerBackend(core.backend);
    let done: () => void = () => undefined;
    const adopt = vi.fn(
      (chatId: string) =>
        new Promise<void>((resolve) => {
          done = () => {
            finishAdoption(chatId);
            resolve();
          };
        }),
    );
    const host: ChatOwnershipHost = { handlers: {}, update: vi.fn(), adopt };
    renderOwnership([session("b")], host);
    await settle();
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    // Given to this window, not read yet: still not run here.
    expect(viewsChat("b")).toBe(true);
    await vi.advanceTimersByTimeAsync(ADOPT_READ_DELAY_MS);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(viewsChat("b")).toBe(true);
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(viewsChat("b")).toBe(false);
  });

  it("does not run a chat whose takeover ended without its fresh copy", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    core.owners.set("b", "other");
    setChatOwnerBackend(core.backend);
    // The open was slow, or the chat was closed: nothing was put in.
    const adopt = vi.fn(async () => undefined);
    renderOwnership([session("b")], { handlers: {}, update: vi.fn(), adopt });
    await settle();
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    await vi.advanceTimersByTimeAsync(ADOPT_READ_DELAY_MS);
    expect(adopt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ADOPT_RETRY_MS * 2);
    expect(viewsChat("b")).toBe(true);
  });

  it("tries a takeover that failed again, and runs nothing until it works", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const core = fakeBackend();
    core.owners.set("b", "other");
    setChatOwnerBackend(core.backend);
    let fail = true;
    const adopt = vi.fn(async (chatId: string) => {
      if (fail) throw new Error("not read");
      finishAdoption(chatId);
    });
    renderOwnership([session("b")], { handlers: {}, update: vi.fn(), adopt });
    await settle();
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    await vi.advanceTimersByTimeAsync(ADOPT_READ_DELAY_MS);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(viewsChat("b")).toBe(true);
    fail = false;
    await vi.advanceTimersByTimeAsync(ADOPT_RETRY_MS);
    expect(adopt).toHaveBeenCalledTimes(2);
    expect(viewsChat("b")).toBe(false);
    errors.mockRestore();
  });

  it("takes over a chat handed to it before it was listening", async () => {
    vi.useFakeTimers();
    const core = fakeBackend();
    core.owners.set("b", "other");
    setChatOwnerBackend(core.backend);
    // The window's first claim, made before the hook mounts.
    const { claimChats } = await import("./chatOwnership");
    await claimChats(["b"], true);
    core.owners.delete("b");
    core.emit("chat_owner_changed", { chatId: "b", owner: null });
    await settle();
    const adopt = vi.fn((chatId: string) => finishAdoption(chatId));
    renderOwnership([session("b")], { handlers: {}, update: vi.fn(), adopt });
    await settle();
    await vi.advanceTimersByTimeAsync(ADOPT_READ_DELAY_MS);
    expect(adopt).toHaveBeenCalledWith("b");
    expect(viewsChat("b")).toBe(false);
  });

  it("lets a Stop pass a slower action on the same chat", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    let sent: () => void = () => undefined;
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => (sent = () => resolve(true))));
    const onStop = vi.fn();
    const host: ChatOwnershipHost = {
      handlers: { onSubmit, onStop },
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([session("a")], host);
    await settle();
    core.backend.take.mockResolvedValueOnce([
      { id: 1, chatId: "a", action: { name: "onSubmit", args: ["hi"] }, from: "second" },
      { id: 2, chatId: "a", action: { name: "onStop", args: [] }, from: "second" },
    ]);
    core.emit("chat_owner_request", {});
    await settle();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledWith("a");
    expect(core.backend.reply).toHaveBeenCalledWith(2, null, undefined);
    sent();
    await settle();
    expect(core.backend.reply).toHaveBeenCalledWith(1, true, undefined);
  });

  it("stops answering owner requests after unmount", async () => {
    const core = fakeBackend();
    setChatOwnerBackend(core.backend);
    const host: ChatOwnershipHost = {
      handlers: { onStop: vi.fn() },
      update: vi.fn(),
      adopt: vi.fn(),
    };
    renderOwnership([session("a")], host);
    await settle();
    core.backend.take.mockClear();
    act(() => {
      root.unmount();
    });
    core.emit("chat_owner_request", {});
    await settle();
    expect(core.backend.take).not.toHaveBeenCalled();
  });
});