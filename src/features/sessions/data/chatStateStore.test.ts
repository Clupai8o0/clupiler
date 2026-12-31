// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../model/session";
import type { PersistedRuntime, QueuedMessage } from "../runtime/runtimeTypes";
import {
  DRAFT_SAVE_MS,
  RETRY_MS,
  chatStateSaved,
  flushChatState,
  forgetDraft,
  forgetRuntime,
  loadSavedChatState,
  moveDraft,
  refreshSavedChatState,
  resetSavedChatState,
  saveDraft,
  saveRuntime,
  savedDraft,
  savedRuntime,
  setChatStateBackend,
  type ChatStateBackend,
} from "./chatStateStore";

const OLD_KEY = "monocode.sessionRuntime.v1:";

type DraftRow = { text: string; attachmentsJson: string };

/** A database that answers when told to, so write order can be seen. */
/** The database refuses a row larger than this, as the real one does. */
const ROW_LIMIT = 1024 * 1024;

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function fakeBackend() {
  const runtimes = new Map<string, string>();
  const drafts = new Map<string, DraftRow>();
  const files = new Map<string, string>();
  const calls: string[] = [];
  let held: (() => void)[] | undefined;
  let failStore = false;
  let failWrites = 0;
  const maybeFail = () => {
    if (failWrites > 0) {
      failWrites -= 1;
      throw new Error("disk full");
    }
  };
  const gate = () =>
    held
      ? new Promise<void>((resolve) => {
          held!.push(resolve);
        })
      : Promise.resolve();
  const backend: ChatStateBackend = {
    loadAll: async () => ({
      runtimes: Object.fromEntries(runtimes),
      drafts: Object.fromEntries(drafts),
    }),
    loadOne: async (key) => ({
      ...(runtimes.has(key) ? { runtime: runtimes.get(key)! } : {}),
      ...(drafts.has(key) ? { draft: drafts.get(key)! } : {}),
    }),
    setRuntime: async (sessionId, stateJson) => {
      calls.push(`setRuntime ${sessionId}`);
      await gate();
      maybeFail();
      if (stateJson.length > ROW_LIMIT) throw new Error("row too large");
      runtimes.set(sessionId, stateJson);
    },
    removeRuntime: async (sessionId) => {
      calls.push(`removeRuntime ${sessionId}`);
      await gate();
      maybeFail();
      runtimes.delete(sessionId);
    },
    setDraft: async (key, text, attachmentsJson) => {
      calls.push(`setDraft ${key}`);
      await gate();
      maybeFail();
      if (attachmentsJson.length > ROW_LIMIT) throw new Error("row too large");
      drafts.set(key, { text, attachmentsJson });
    },
    removeDraft: async (key) => {
      calls.push(`removeDraft ${key}`);
      await gate();
      maybeFail();
      drafts.delete(key);
    },
    storeAttachment: async (key, name, data) => {
      calls.push(`storeAttachment ${key} ${name}`);
      if (failStore) throw new Error("no room");
      const path = `/data/chat-attachments/${key}/${files.size}-${name}`;
      files.set(path, data);
      return path;
    },
  };
  return {
    backend,
    runtimes,
    drafts,
    files,
    calls,
    hold: () => {
      held = [];
    },
    /** Lets every held write through, and the ones they wake. */
    release: async () => {
      while (held?.length) {
        held.shift()!();
        await Promise.resolve();
        await Promise.resolve();
      }
      held = undefined;
    },
    releaseOne: () => held?.shift()?.(),
    failStore: () => {
      failStore = true;
    },
    /** The next `count` writes or removals fail. */
    failWrites: (count = 1) => {
      failWrites = count;
    },
  };
}

const image = (id: string, extra: Partial<Attachment> = {}): Attachment => ({
  id,
  name: `${id}.png`,
  mimeType: "image/png",
  kind: "image",
  size: 4,
  data: "QUJDRA==",
  previewUrl: `blob:${id}`,
  ...extra,
});

const message = (id: string, attachments: Attachment[] = []): QueuedMessage =>
  ({ id, text: id, attachments }) as QueuedMessage;

const state = (sessionId: string, extra: Partial<PersistedRuntime> = {}): PersistedRuntime => ({
  sessionId,
  phase: "idle",
  queue: [],
  queuePaused: false,
  ...extra,
});

const row = (db: ReturnType<typeof fakeBackend>, sessionId: string) =>
  JSON.parse(db.runtimes.get(sessionId)!) as PersistedRuntime;

beforeEach(() => {
  localStorage.clear();
  resetSavedChatState();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a chat's runtime state", () => {
  it("is readable at once and reaches the database", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveRuntime(state("s1", { phase: "running", queue: [message("q1")] }));
    expect(savedRuntime("s1")?.phase).toBe("running");
    expect(db.runtimes.has("s1")).toBe(false);
    await chatStateSaved("s1");
    expect(row(db, "s1").queue.map((m) => m.id)).toEqual(["q1"]);
    expect(localStorage.getItem(`${OLD_KEY}s1`)).toBeNull();
  });

  it("works with no database: kept for this run only", async () => {
    saveRuntime(state("s1", { phase: "running" }));
    expect(savedRuntime("s1")?.phase).toBe("running");
    await chatStateSaved("s1");
    forgetRuntime("s1");
    expect(savedRuntime("s1")).toBeUndefined();
  });

  it("saves no image data in the row: pictures go to files", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    const pasted = image("pasted");
    saveRuntime(
      state("s1", {
        phase: "failed",
        queue: [message("q1", [pasted])],
        turn: { request: message("t1", [pasted]) } as PersistedRuntime["turn"],
        failure: { request: message("f1", [image("other")]) } as PersistedRuntime["failure"],
      }),
    );
    await chatStateSaved("s1");
    const text = db.runtimes.get("s1")!;
    expect(text).not.toContain("QUJDRA==");
    expect(text).not.toContain("blob:");
    const saved = row(db, "s1");
    const path = saved.queue[0].attachments[0].path!;
    expect(db.files.get(path)).toBe("QUJDRA==");
    expect(saved.queue[0].attachments[0]).not.toHaveProperty("data");
    expect(saved.queue[0].attachments[0]).not.toHaveProperty("previewUrl");
    // The same picture in the queue and in the turn is one file.
    expect(saved.turn!.request.attachments[0].path).toBe(path);
    expect(saved.failure!.request.attachments[0].path).not.toBe(path);
    expect(db.calls.filter((call) => call.startsWith("storeAttachment"))).toHaveLength(2);
    // This run still has the bytes for sending and for the thumbnail.
    expect(savedRuntime("s1")!.queue[0].attachments[0].data).toBe("QUJDRA==");
  });

  it("stores a picture once however often the state is saved", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    const pasted = image("pasted");
    saveRuntime(state("s1", { queue: [message("q1", [pasted])] }));
    await chatStateSaved("s1");
    saveRuntime(state("s1", { queue: [message("q1", [pasted]), message("q2")] }));
    await chatStateSaved("s1");
    expect(db.calls.filter((call) => call.startsWith("storeAttachment"))).toHaveLength(1);
    expect(row(db, "s1").queue[0].attachments[0].path).toMatch(/pasted\.png$/);
  });

  it("keeps its own copy of a picked picture, and never loses the path", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    const picked = image("picked", { path: "/tmp/monocode-attachments/picked.png", copyFromPath: true });
    saveRuntime(state("s1", { queue: [message("q1", [picked])] }));
    await chatStateSaved("s1");
    const saved = row(db, "s1").queue[0].attachments[0];
    expect(saved.path).toBe("/tmp/monocode-attachments/picked.png");
    expect(saved).not.toHaveProperty("data");
    expect(saved).not.toHaveProperty("copyFromPath");
    // The first path can be a temporary file: the bytes are in the app's own file too.
    expect(db.files.get(saved.dataPath!)).toBe("QUJDRA==");
    // Read back from a row, it is not stored again.
    saveRuntime(state("s1", { queue: [message("q1", [{ ...saved, data: "QUJDRA==" }])] }));
    await chatStateSaved("s1");
    expect(db.calls.filter((call) => call.startsWith("storeAttachment"))).toHaveLength(1);
  });

  it("keeps a small picture in the row when its file cannot be written", async () => {
    const db = fakeBackend();
    db.failStore();
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveRuntime(state("s1", { queue: [message("q1", [image("pasted")])] }));
    await chatStateSaved("s1");
    expect(row(db, "s1").queue[0].attachments[0].data).toBe("QUJDRA==");
    expect(spy).toHaveBeenCalled();
  });

  it("gives up a big picture whose file cannot be written, not the text beside it", async () => {
    const db = fakeBackend();
    db.failStore();
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const big = image("big", { data: "A".repeat(ROW_LIMIT + 4) });
    saveRuntime(state("s1", { queue: [message("queued text", [big])] }));
    saveDraft("s1", { text: "typed text", attachments: [big] });
    await flushChatState();
    expect(row(db, "s1").queue[0].text).toBe("queued text");
    expect(row(db, "s1").queue[0].attachments[0]).not.toHaveProperty("data");
    expect(db.drafts.get("s1")?.text).toBe("typed text");
    expect(spy).toHaveBeenCalled();
  });

  it("writes in order and skips states that were replaced while one was being written", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    db.hold();
    saveRuntime(state("s1", { phase: "starting" }));
    await Promise.resolve();
    saveRuntime(state("s1", { phase: "running" }));
    saveRuntime(state("s1", { phase: "stopping" }));
    saveRuntime(state("s1", { phase: "idle" }));
    await db.release();
    await chatStateSaved("s1");
    // Four saves, at most two writes: the one under way and the newest.
    expect(db.calls.length).toBeLessThanOrEqual(2);
    expect(db.calls.every((call) => call === "setRuntime s1")).toBe(true);
    expect(row(db, "s1").phase).toBe("idle");
  });

  it("stays gone once forgotten, even with a write on its way", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    db.hold();
    saveRuntime(state("s1", { phase: "running" }));
    await Promise.resolve();
    saveRuntime(state("s1", { phase: "idle" }));
    forgetRuntime("s1");
    expect(savedRuntime("s1")).toBeUndefined();
    await db.release();
    await chatStateSaved("s1");
    expect(db.runtimes.has("s1")).toBe(false);
    expect(db.calls.at(-1)).toBe("removeRuntime s1");
  });

  it("tries a failed write again, and a re-read does not undo it meanwhile", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.failWrites();
    saveRuntime(state("s1", { phase: "running" }));
    await chatStateSaved("s1");
    expect(spy).toHaveBeenCalled();
    expect(db.runtimes.has("s1")).toBe(false);
    // The database has nothing, but this window knows more than it.
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")?.phase).toBe("running");
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await chatStateSaved("s1");
    expect(row(db, "s1").phase).toBe("running");
  });

  it("tries a failed removal again: a finished turn does not come back", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveRuntime(state("s1", { phase: "running" }));
    saveDraft("s1", { text: "sent", attachments: [] });
    await flushChatState();
    db.failWrites(2);
    forgetRuntime("s1");
    forgetDraft("s1");
    await chatStateSaved("s1");
    expect(db.runtimes.has("s1")).toBe(true);
    expect(db.drafts.has("s1")).toBe(true);
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")).toBeUndefined();
    expect(savedDraft("s1")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await chatStateSaved("s1");
    expect(db.runtimes.has("s1")).toBe(false);
    expect(db.drafts.has("s1")).toBe(false);
  });

  it("writes the newest state at once after a failure, without waiting for the retry", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.failWrites();
    saveRuntime(state("s1", { phase: "running" }));
    await chatStateSaved("s1");
    saveRuntime(state("s1", { phase: "idle" }));
    await chatStateSaved("s1");
    expect(row(db, "s1").phase).toBe("idle");
    await vi.advanceTimersByTimeAsync(RETRY_MS * 4);
    expect(db.calls.filter((call) => call === "setRuntime s1")).toHaveLength(2);
  });

  it("gives up at once on what the database can never take, so quit is not held up", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveDraft("not a key/..", { text: "typed", attachments: [] });
    saveDraft("s1", { text: "x".repeat(2 * 1024 * 1024 + 1), attachments: [] });
    saveRuntime(state("also not a key!", { phase: "running" }));
    await expect(flushChatState()).resolves.toBeUndefined();
    expect(db.calls).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(3);
    // Still readable in this window, and reported once, not on every key.
    expect(savedDraft("not a key/..")?.text).toBe("typed");
    saveDraft("not a key/..", { text: "typed more", attachments: [] });
    await flushChatState();
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("says so when quitting could not save everything", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.failWrites(2);
    saveRuntime(state("s1", { phase: "running" }));
    await chatStateSaved("s1");
    // Quit tries once more right away, and reports what is still unsaved.
    await expect(flushChatState()).rejects.toThrow();
    await expect(flushChatState()).resolves.toBeUndefined();
    expect(row(db, "s1").phase).toBe("running");
  });

  it("waits only for the chat asked about", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveRuntime(state("s1"));
    await chatStateSaved("s1");
    db.hold();
    saveRuntime(state("s2"));
    // Would never come back if it waited for the other chat's held write.
    await chatStateSaved("s1");
    let done = false;
    void chatStateSaved("s2").then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    await db.release();
    await chatStateSaved("s2");
    expect(db.runtimes.has("s2")).toBe(true);
  });
});

describe("reading saved state at start", () => {
  it("has every chat's state ready before the first window draws", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "running", queue: [message("q1")] })));
    setChatStateBackend(db.backend);
    expect(savedRuntime("s1")).toBeUndefined();
    await loadSavedChatState();
    expect(savedRuntime("s1")?.queue[0].id).toBe("q1");
  });

  it("ignores a row for another chat, a row with no queue and broken JSON", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("other")));
    db.runtimes.set("s2", JSON.stringify({ sessionId: "s2", phase: "idle" }));
    db.runtimes.set("s3", "{");
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await loadSavedChatState();
    expect(savedRuntime("s1")).toBeUndefined();
    expect(savedRuntime("s2")).toBeUndefined();
    expect(savedRuntime("s3")).toBeUndefined();
    expect(spy).toHaveBeenCalled();
  });

  it("moves state an older build left in the browser store, pictures included", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    localStorage.setItem(
      `${OLD_KEY}old`,
      JSON.stringify(state("old", { phase: "failed", queue: [message("q1", [image("pasted")])] })),
    );
    localStorage.setItem(`${OLD_KEY}broken`, "{");
    localStorage.setItem("monocode.other", "kept");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await loadSavedChatState();
    expect(savedRuntime("old")?.phase).toBe("failed");
    await chatStateSaved();
    expect(db.runtimes.get("old")).not.toContain("QUJDRA==");
    expect(row(db, "old").queue[0].attachments[0].path).toBeDefined();
    expect(localStorage.getItem(`${OLD_KEY}old`)).toBeNull();
    expect(localStorage.getItem(`${OLD_KEY}broken`)).toBeNull();
    expect(localStorage.getItem("monocode.other")).toBe("kept");
    spy.mockRestore();
  });

  it("lets the database win over a browser-store copy of the same chat", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "idle" })));
    setChatStateBackend(db.backend);
    localStorage.setItem(`${OLD_KEY}s1`, JSON.stringify(state("s1", { phase: "running" })));
    await loadSavedChatState();
    expect(savedRuntime("s1")?.phase).toBe("idle");
    await chatStateSaved();
    expect(localStorage.getItem(`${OLD_KEY}s1`)).toBeNull();
    expect(db.calls.some((call) => call.startsWith("setRuntime"))).toBe(false);
  });

  it("keeps the browser-store copy when it could not be moved", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    vi.useFakeTimers();
    db.failWrites();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    localStorage.setItem(`${OLD_KEY}old`, JSON.stringify(state("old", { phase: "failed" })));
    await loadSavedChatState();
    await chatStateSaved();
    expect(localStorage.getItem(`${OLD_KEY}old`)).not.toBeNull();
    // Opening the chat re-reads it: the state is not in the database yet and must stay.
    await refreshSavedChatState("old");
    expect(savedRuntime("old")?.phase).toBe("failed");
    // The move is tried again, and only then is the old copy removed.
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await chatStateSaved();
    expect(row(db, "old").phase).toBe("failed");
    expect(localStorage.getItem(`${OLD_KEY}old`)).toBeNull();
    spy.mockRestore();
  });

  it("drops the browser-store copy of a state that is forgotten before it was moved", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    db.hold();
    localStorage.setItem(`${OLD_KEY}old`, JSON.stringify(state("old", { phase: "failed" })));
    await loadSavedChatState();
    forgetRuntime("old");
    expect(localStorage.getItem(`${OLD_KEY}old`)).toBeNull();
    await db.release();
    await chatStateSaved();
    expect(db.runtimes.has("old")).toBe(false);
  });

  it("re-reads one chat when a window opens it, unless this window is saving it", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    await loadSavedChatState();
    // Another window saved since this one started.
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "failed" })));
    db.drafts.set("s1", { text: "typed elsewhere", attachmentsJson: "[]" });
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")?.phase).toBe("failed");
    expect(savedDraft("s1")?.text).toBe("typed elsewhere");
    // A row another window removed is gone here too.
    db.runtimes.delete("s1");
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")).toBeUndefined();
    // What this window is writing is newer than the database.
    db.hold();
    saveRuntime(state("s2", { phase: "running" }));
    await Promise.resolve();
    const refreshed = refreshSavedChatState("s2");
    await db.release();
    await refreshed;
    expect(savedRuntime("s2")?.phase).toBe("running");
  });

  it("does not wait for typing to pause before a chat opens", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    db.drafts.set("s1", { text: "older", attachmentsJson: "[]" });
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "failed" })));
    setChatStateBackend(db.backend);
    saveDraft("s1", { text: "typing", attachments: [] });
    await refreshSavedChatState("s1");
    // No timer ran: the typed text is still waiting, and it won over the older row.
    expect(db.calls).toEqual([]);
    expect(savedDraft("s1")?.text).toBe("typing");
    expect(savedRuntime("s1")?.phase).toBe("failed");
  });
});

describe("a slow re-read", () => {
  it("does not undo what this window saved while it was reading", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "failed" })));
    db.drafts.set("s1", { text: "older text", attachmentsJson: "[]" });
    let answer: (() => void) | undefined;
    const read = db.backend.loadOne;
    db.backend.loadOne = async (key) => {
      const rows = await read(key);
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return rows;
    };
    setChatStateBackend(db.backend);
    const refreshed = refreshSavedChatState("s1");
    await Promise.resolve();
    await Promise.resolve();
    saveRuntime(state("s1", { phase: "running" }));
    saveDraft("s1", { text: "newer text", attachments: [] });
    answer!();
    await refreshed;
    expect(savedRuntime("s1")?.phase).toBe("running");
    expect(savedDraft("s1")?.text).toBe("newer text");
  });
});

describe("a re-read that crosses a write", () => {
  it("does not put the older row back when the write lands first", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "failed" })));
    db.drafts.set("s1", { text: "older text", attachmentsJson: "[]" });
    setChatStateBackend(db.backend);
    await loadSavedChatState();
    // The read takes the rows as they are now and answers only when told to.
    let answer: (() => void) | undefined;
    const read = db.backend.loadOne;
    db.backend.loadOne = async (key) => {
      const rows = await read(key);
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return rows;
    };
    saveDraft("s1", { text: "newer text", attachments: [] });
    const refreshed = refreshSavedChatState("s1");
    await flushChatState();
    expect(db.drafts.get("s1")?.text).toBe("newer text");
    expect(answer).toBeDefined();
    answer!();
    await refreshed;
    expect(savedDraft("s1")?.text).toBe("newer text");
    expect(savedRuntime("s1")?.phase).toBe("failed");
  });

  it("still re-reads the table this window is not writing", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "failed" })));
    setChatStateBackend(db.backend);
    await loadSavedChatState();
    saveDraft("s1", { text: "typing", attachments: [] });
    // Another window finished the turn meanwhile.
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "idle" })));
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")?.phase).toBe("idle");
    expect(savedDraft("s1")?.text).toBe("typing");
  });
});

describe("a window that reads no rows at start", () => {
  it("gets a chat's typed text when it shows the chat, and sees what another window did since", async () => {
    const db = fakeBackend();
    db.drafts.set("floating:s1", { text: "kept", attachmentsJson: "[]" });
    setChatStateBackend(db.backend);
    expect(savedDraft("floating:s1")).toBeUndefined();
    await refreshSavedChatState("floating:s1");
    expect(savedDraft("floating:s1")?.text).toBe("kept");
    // Another window sent it.
    db.drafts.delete("floating:s1");
    await refreshSavedChatState("floating:s1");
    expect(savedDraft("floating:s1")).toBeUndefined();
    expect(db.calls).toEqual([]);
  });
});

describe("what a re-read reports", () => {
  it("says when the typed text was replaced, and when the database did not answer", async () => {
    const db = fakeBackend();
    db.drafts.set("s1", { text: "typed", attachmentsJson: "[]" });
    setChatStateBackend(db.backend);
    expect(await refreshSavedChatState("s1")).toEqual({ ok: true, draftChanged: true });
    expect(await refreshSavedChatState("s1")).toEqual({ ok: true, draftChanged: false });
    // Another window sent it.
    db.drafts.delete("s1");
    expect(await refreshSavedChatState("s1")).toEqual({ ok: true, draftChanged: true });
    // Text this window has not saved yet is not replaced, so nothing changed.
    saveDraft("s1", { text: "mine", attachments: [] });
    db.drafts.set("s1", { text: "theirs", attachmentsJson: "[]" });
    expect(await refreshSavedChatState("s1")).toEqual({ ok: true, draftChanged: false });
    expect(savedDraft("s1")?.text).toBe("mine");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.backend.loadOne = async () => {
      throw new Error("busy");
    };
    expect(await refreshSavedChatState("s2")).toEqual({ ok: false, draftChanged: false });
    spy.mockRestore();
  });
});

describe("a row written without a picture's bytes", () => {
  it("does not replace the picture still held in memory when the chat is opened again", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    db.failStore();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const big = image("big", { data: "A".repeat(300 * 1024) });
    saveDraft("s1", { text: "look", attachments: [big] });
    await flushChatState();
    expect(db.drafts.get("s1")?.attachmentsJson).not.toContain("AAAA");
    await refreshSavedChatState("s1");
    expect(savedDraft("s1")?.attachments[0]?.data?.length).toBe(300 * 1024);
    // Removing the picture makes the row whole again, and re-reads go on.
    saveDraft("s1", { text: "look", attachments: [] });
    await flushChatState();
    db.drafts.set("s1", { text: "from another window", attachmentsJson: "[]" });
    await refreshSavedChatState("s1");
    expect(savedDraft("s1")?.text).toBe("from another window");
    spy.mockRestore();
  });
});

describe("a row written without a picture's bytes, then changed by another window", () => {
  it("gives way: typed text another window sent is not offered again", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    db.failStore();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveDraft("s1", { text: "look", attachments: [image("big", { data: "A".repeat(300 * 1024) })] });
    await flushChatState();
    // Another window sent the message, which removes the row.
    db.drafts.delete("s1");
    expect(await refreshSavedChatState("s1")).toEqual({ ok: true, draftChanged: true });
    expect(savedDraft("s1")).toBeUndefined();
    spy.mockRestore();
  });

  it("gives way for a queue too, and keeps its picture while the row is its own", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    db.failStore();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const big = image("big", { data: "A".repeat(300 * 1024) });
    saveRuntime(state("s1", { queue: [message("queued", [big])] }));
    await flushChatState();
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")?.queue[0]?.attachments?.[0]?.data?.length).toBe(300 * 1024);
    // Another window sent the queued message.
    db.runtimes.set("s1", JSON.stringify(state("s1", { queue: [] })));
    await refreshSavedChatState("s1");
    expect(savedRuntime("s1")?.queue).toEqual([]);
    spy.mockRestore();
  });
});

describe("a state the database refused for good", () => {
  it("stays in memory when the chat is opened again", async () => {
    const db = fakeBackend();
    db.drafts.set("s1", { text: "older text", attachmentsJson: "[]" });
    setChatStateBackend(db.backend);
    await loadSavedChatState();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const huge = "x".repeat(2 * 1024 * 1024 + 1);
    saveDraft("s1", { text: huge, attachments: [] });
    await flushChatState();
    await refreshSavedChatState("s1");
    expect(savedDraft("s1")?.text.length).toBe(huge.length);
    // Once something the database takes is written, it is read again as usual.
    saveDraft("s1", { text: "short", attachments: [] });
    await flushChatState();
    db.drafts.set("s1", { text: "from another window", attachmentsJson: "[]" });
    await refreshSavedChatState("s1");
    expect(savedDraft("s1")?.text).toBe("from another window");
    spy.mockRestore();
  });
});

describe("a change to one table during a re-read", () => {
  it("does not stop the other table from being read again", async () => {
    const db = fakeBackend();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "failed" })));
    setChatStateBackend(db.backend);
    await loadSavedChatState();
    db.runtimes.set("s1", JSON.stringify(state("s1", { phase: "idle" })));
    let answer: (() => void) | undefined;
    const read = db.backend.loadOne;
    db.backend.loadOne = async (key) => {
      const rows = await read(key);
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return rows;
    };
    const refreshed = refreshSavedChatState("s1");
    await Promise.resolve();
    await Promise.resolve();
    saveDraft("s1", { text: "typing", attachments: [] });
    answer!();
    await refreshed;
    expect(savedRuntime("s1")?.phase).toBe("idle");
    expect(savedDraft("s1")?.text).toBe("typing");
  });
});

describe("a chat's typed text", () => {
  it("is readable at once and saved a moment after the last key", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("s1", { text: "h", attachments: [] });
    saveDraft("s1", { text: "he", attachments: [] });
    saveDraft("s1", { text: "hello", attachments: [] });
    expect(savedDraft("s1")?.text).toBe("hello");
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_MS - 1);
    expect(db.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await chatStateSaved("s1");
    expect(db.calls).toEqual(["setDraft s1"]);
    expect(db.drafts.get("s1")?.text).toBe("hello");
  });

  it("is saved at once when asked, as quit does", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("s1", { text: "about to quit", attachments: [] });
    saveDraft("host-chat:abc", { text: "other chat", attachments: [] });
    await flushChatState();
    expect(db.drafts.get("s1")?.text).toBe("about to quit");
    expect(db.drafts.get("host-chat:abc")?.text).toBe("other chat");
  });

  it("saves attached pictures as files, never in the row", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("s1", { text: "look", attachments: [image("pasted")] });
    await flushChatState();
    const saved = db.drafts.get("s1")!;
    expect(saved.attachmentsJson).not.toContain("QUJDRA==");
    expect(saved.attachmentsJson).not.toContain("blob:");
    const [file] = JSON.parse(saved.attachmentsJson) as Attachment[];
    expect(db.files.get(file.path!)).toBe("QUJDRA==");
    expect(savedDraft("s1")?.attachments[0].data).toBe("QUJDRA==");
  });

  it("is removed when emptied or forgotten, and a waiting save is dropped", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("s1", { text: "hello", attachments: [] });
    await flushChatState();
    saveDraft("s1", { text: "", attachments: [] });
    expect(savedDraft("s1")).toBeUndefined();
    await flushChatState();
    expect(db.drafts.has("s1")).toBe(false);
    saveDraft("s2", { text: "sent before it was saved", attachments: [] });
    forgetDraft("s2");
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_MS * 2);
    await flushChatState();
    expect(db.drafts.has("s2")).toBe(false);
    expect(db.calls.includes("setDraft s2")).toBe(false);
  });

  it("follows the chat to its new id", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("blank", { text: "typed first", attachments: [] });
    await flushChatState();
    moveDraft("blank", "real");
    expect(savedDraft("blank")).toBeUndefined();
    expect(savedDraft("real")?.text).toBe("typed first");
    await flushChatState();
    expect(db.drafts.has("blank")).toBe(false);
    expect(db.drafts.get("real")?.text).toBe("typed first");
  });

  it("writes the new id before the old one is removed: a crash between loses nothing", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("blank", { text: "typed first", attachments: [] });
    await flushChatState();
    db.calls.length = 0;
    db.hold();
    moveDraft("blank", "real");
    await tick();
    expect(db.calls).toEqual(["setDraft real"]);
    expect(db.drafts.get("blank")?.text).toBe("typed first");
    await db.release();
    await chatStateSaved();
    expect(db.calls).toEqual(["setDraft real", "removeDraft blank"]);
    expect(db.drafts.has("blank")).toBe(false);
  });

  it("keeps the old row when the new one could not be written", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveDraft("blank", { text: "typed first", attachments: [] });
    await flushChatState();
    db.failWrites();
    moveDraft("blank", "real");
    await chatStateSaved();
    expect(db.drafts.get("blank")?.text).toBe("typed first");
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await chatStateSaved();
    expect(db.drafts.get("real")?.text).toBe("typed first");
    expect(db.drafts.has("blank")).toBe(false);
  });

  it("moves text that was not saved yet without writing it under the old id", async () => {
    vi.useFakeTimers();
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveDraft("blank", { text: "just typed", attachments: [] });
    moveDraft("blank", "real");
    await vi.advanceTimersByTimeAsync(DRAFT_SAVE_MS * 2);
    await flushChatState();
    expect(db.calls.includes("setDraft blank")).toBe(false);
    expect(db.drafts.get("real")?.text).toBe("just typed");
    expect(db.drafts.has("blank")).toBe(false);
  });

  it("is back after a restart, pictures by their file", async () => {
    const db = fakeBackend();
    db.drafts.set("s1", {
      text: "unsent",
      attachmentsJson: JSON.stringify([image("kept", { data: undefined, previewUrl: undefined, path: "/data/kept.png" })]),
    });
    db.drafts.set("s2", { text: "broken files", attachmentsJson: "{" });
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await loadSavedChatState();
    expect(savedDraft("s1")?.text).toBe("unsent");
    expect(savedDraft("s1")?.attachments[0].path).toBe("/data/kept.png");
    // Text is worth more than a broken attachment list.
    expect(savedDraft("s2")).toEqual({ text: "broken files", attachments: [] });
    spy.mockRestore();
  });
});
