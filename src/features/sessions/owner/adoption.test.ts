import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../model/session";
import {
  ADOPT_OPEN_WAIT_MS,
  ADOPT_READ_TRIES,
  adoptChat,
  chatWasSaved,
  movedChatUnread,
  unsentChatTypedIn,
  type AdoptionHost,
} from "./adoption";
import {
  adoptsChat,
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  syncOpenChats,
  viewsChat,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
} from "./chatOwnership";

type Handler = (payload: unknown) => void;

/** The app core, with one chat another window runs until it lets it go. */
function core(state: unknown) {
  const handlers = new Map<string, Set<Handler>>();
  let owner: string | undefined = "window-2";
  const backend: ChatOwnerBackend = {
    claim: async (ids): Promise<ChatOwnerClaim[]> =>
      ids.map((chatId) =>
        owner
          ? { chatId, owner, mine: false, state }
          : { chatId, owner: "me", mine: true },
      ),
    release: async () => undefined,
    publish: async () => 1,
    action: async () => undefined,
    take: async () => [],
    reply: async () => undefined,
    watched: async () => ({}),
    listen: async (event, handler) => {
      const set = handlers.get(event) ?? new Set<Handler>();
      set.add(handler);
      handlers.set(event, set);
      return () => {
        set.delete(handler);
      };
    },
  };
  return {
    backend,
    letGo(chatId: string) {
      owner = undefined;
      for (const handler of handlers.get("chat_owner_changed") ?? []) {
        handler({ chatId, owner: null });
      }
    },
  };
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function chat(id: string, over: Partial<Session> = {}): Session {
  return { id, title: id, blocks: [], busy: false, ...over } as Session;
}

/** A chat this window was just given: still "another window's" until placed. */
async function given(state: unknown = undefined) {
  const app = core(state);
  setChatOwnerBackend(app.backend);
  await claimChats(["b"]);
  app.letGo("b");
  await settle();
  expect(adoptsChat("b")).toBe(true);
  return app;
}

function host(over: Partial<AdoptionHost> = {}): AdoptionHost & {
  place: ReturnType<typeof vi.fn>;
} {
  return {
    isOpen: () => true,
    isOpening: () => false,
    read: async () => chat("b", { title: "saved" }),
    wait: async () => undefined,
    ...over,
    place: vi.fn(over.place),
  };
}

beforeEach(() => resetChatOwnership());
afterEach(() => resetChatOwnership());

describe("taking a chat over", () => {
  it("puts the saved copy in, and only then is the chat this window's", async () => {
    await given();
    const seen: boolean[] = [];
    const h = host({ place: () => seen.push(viewsChat("b")) });
    await adoptChat("b", h);
    expect(h.place).toHaveBeenCalledWith("b", expect.objectContaining({ title: "saved" }), true);
    // Still another window's while the copy went in: nothing acted on the shell.
    expect(seen).toEqual([true]);
    expect(viewsChat("b")).toBe(false);
    expect(adoptsChat("b")).toBe(false);
  });

  it("reads again when the first read finds nothing", async () => {
    await given();
    const read = vi
      .fn<AdoptionHost["read"]>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("database is locked"))
      .mockResolvedValueOnce(chat("b", { title: "third" }));
    const h = host({ read });
    await adoptChat("b", h);
    expect(read).toHaveBeenCalledTimes(3);
    expect(h.place).toHaveBeenCalledWith("b", expect.objectContaining({ title: "third" }), true);
  });

  it("goes on from the last copy the old owner sent for a chat that was never saved", async () => {
    const queued = [{ id: "q1", text: "next", attachments: [] }];
    await given(chat("b", { title: "last sent", busy: true, queuedMessages: queued }));
    const read = vi.fn<AdoptionHost["read"]>().mockResolvedValue(null);
    const h = host({ read });
    await adoptChat("b", h);
    expect(read).toHaveBeenCalledTimes(ADOPT_READ_TRIES);
    // Not busy here: the turn belonged to the window that is gone.
    expect(h.place).toHaveBeenCalledWith(
      "b",
      // Its queue is kept: there is no saved row that could hold a newer one.
      expect.objectContaining({ title: "last sent", busy: false, queuedMessages: queued }),
      false,
    );
    expect(viewsChat("b")).toBe(false);
  });

  it("places nothing for a chat closed here while it was read", async () => {
    await given();
    const h = host({
      read: async () => {
        syncOpenChats([]);
        return chat("b");
      },
    });
    await adoptChat("b", h);
    expect(h.place).not.toHaveBeenCalled();
  });

  it("waits for a chat that is still being opened here", async () => {
    await given();
    let polls = 0;
    const h = host({
      isOpen: () => polls >= 3,
      isOpening: () => true,
      wait: async () => {
        polls += 1;
      },
    });
    await adoptChat("b", h);
    expect(polls).toBe(3);
    expect(h.place).toHaveBeenCalledTimes(1);
  });

  it("waits for an open that takes longer than usual, and places the chat then", async () => {
    await given();
    let waited = 0;
    const h = host({
      isOpen: () => waited >= ADOPT_OPEN_WAIT_MS * 5,
      isOpening: () => true,
      wait: async (ms) => {
        waited += ms;
      },
    });
    await adoptChat("b", h);
    expect(h.place).toHaveBeenCalledTimes(1);
    expect(viewsChat("b")).toBe(false);
  });

  it("closes a chat its owner deleted, and saves nothing back", async () => {
    await given(chat("b", { title: "last sent" }));
    const close = vi.fn();
    const read = vi.fn<AdoptionHost["read"]>().mockResolvedValue(null);
    const h = host({ read, gone: async () => true, close });
    await adoptChat("b", h);
    expect(close).toHaveBeenCalledWith("b");
    expect(h.place).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not take a read that failed for a deleted chat, nor run the chat from the old copy", async () => {
    // The copy the old owner sent may show a queue that window sent since.
    const queued = [{ id: "q1", text: "sent already", attachments: [] }];
    await given(chat("b", { title: "last sent", queuedMessages: queued }));
    const close = vi.fn();
    const gone = vi.fn(async () => true);
    const read = vi.fn<AdoptionHost["read"]>().mockRejectedValue(new Error("database is locked"));
    const h = host({ read, gone, close });
    await expect(adoptChat("b", h)).rejects.toThrow("could not be read");
    expect(read).toHaveBeenCalledTimes(ADOPT_READ_TRIES);
    expect(gone).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(h.place).not.toHaveBeenCalled();
    // Still being taken over: whoever called tries again.
    expect(adoptsChat("b")).toBe(true);
  });

  it("stops an older takeover once a newer one of the same chat has started", async () => {
    await given();
    let goOn: () => void = () => undefined;
    const firstRead = vi.fn<AdoptionHost["read"]>().mockResolvedValue(null);
    const first = host({
      read: firstRead,
      wait: () => new Promise<void>((done) => (goOn = done)),
    });
    const older = adoptChat("b", first);
    await settle();
    expect(firstRead).toHaveBeenCalledTimes(1);
    let answer: (session: Session) => void = () => undefined;
    const second = host({
      read: () => new Promise<Session>((done) => (answer = done)),
    });
    const newer = adoptChat("b", second);
    await settle();
    // The older one wakes up: it reads nothing more, as its read would drop
    // what the newer one is about to put in.
    goOn();
    await older;
    expect(firstRead).toHaveBeenCalledTimes(1);
    expect(first.place).not.toHaveBeenCalled();
    answer(chat("b", { title: "saved" }));
    await newer;
    expect(second.place).toHaveBeenCalledWith("b", expect.objectContaining({ title: "saved" }), true);
    expect(adoptsChat("b")).toBe(false);
  });

  it("goes on from this window's own blank copy of a chat that was never saved nor sent", async () => {
    // Typed into and never sent in the other window: no saved chat, and not
    // deleted. What is saved beside it (the typed text) must stay.
    await given();
    const close = vi.fn();
    const blank = chat("b", { title: "blank here" });
    const h = host({ read: async () => null, gone: async () => false, close, blank: () => blank });
    await adoptChat("b", h);
    expect(close).not.toHaveBeenCalled();
    expect(h.place).toHaveBeenCalledWith("b", expect.objectContaining({ title: "blank here" }), false);
    expect(viewsChat("b")).toBe(false);
  });

  it("tells a chat that was never saved from one that was, by the last copy sent", async () => {
    const saves = (session: Session) => session.blocks.length > 0;
    const written = chat("b", { blocks: [{ id: "u", role: "user", text: "hi" }] });
    // Nothing sent over yet: the copy kept here decides.
    expect(chatWasSaved("b", undefined, saves)).toBe(false);
    expect(chatWasSaved("b", chat("b", { blocks: [] }), saves)).toBe(false);
    expect(chatWasSaved("b", written, saves)).toBe(true);
    // The owner's last copy is newer than the copy kept here.
    await given(chat("b", { blocks: [] }));
    expect(chatWasSaved("b", written, saves)).toBe(false);
  });

  it("keeps a chat with nothing sent when something is typed into it here", async () => {
    const drafted = chat("b", {
      blocks: [{ id: "d", role: "user", text: "later", draft: true }],
    });
    const sent = chat("b", { blocks: [{ id: "u", role: "user", text: "hi" }] });
    expect(unsentChatTypedIn("b", drafted, true)).toBe(true);
    expect(unsentChatTypedIn("b", chat("b", { blocks: [] }), true)).toBe(true);
    // A notice the app put in is not a message that was sent.
    const noticed = chat("b", {
      blocks: [{ id: "n", role: "system", text: "not here" }, ...drafted.blocks],
    });
    expect(unsentChatTypedIn("b", noticed, true)).toBe(true);
    // Nothing typed here, a message that was sent, or no copy at all: a
    // chat with no saved record was deleted.
    expect(unsentChatTypedIn("b", drafted, false)).toBe(false);
    expect(unsentChatTypedIn("b", sent, true)).toBe(false);
    expect(unsentChatTypedIn("b", undefined, true)).toBe(false);
    // The owner's last copy is newer than the copy kept here.
    await given(sent);
    expect(unsentChatTypedIn("b", drafted, true)).toBe(false);
  });

  it("runs nothing when there is neither a saved chat nor a copy the owner sent", async () => {
    await given();
    const h = host({ read: async () => null });
    await expect(adoptChat("b", h)).rejects.toThrow("could not be read");
    expect(h.place).not.toHaveBeenCalled();
    expect(viewsChat("b")).toBe(true);
    expect(adoptsChat("b")).toBe(true);
  });

  it("leaves a chat that is neither open nor opening", async () => {
    await given();
    const h = host({ isOpen: () => false });
    await adoptChat("b", h);
    expect(h.place).not.toHaveBeenCalled();
  });
});

describe("movedChatUnread", () => {
  it("keeps a chat another window ran closed until what that window saved is read", () => {
    expect(movedChatUnread(true, undefined)).toBe(true);
    expect(movedChatUnread(true, { ok: false })).toBe(true);
    expect(movedChatUnread(true, { ok: true })).toBe(false);
  });

  it("does not ask for the read of a chat nobody else ran", () => {
    expect(movedChatUnread(false, undefined)).toBe(false);
    expect(movedChatUnread(false, { ok: false })).toBe(false);
  });
});
