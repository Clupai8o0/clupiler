// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../model/session";
import type { PersistedRuntime, QueuedMessage } from "../runtime/runtimeTypes";
import {
  DRAFT_SAVE_MS,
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
function fakeBackend() {
  const runtimes = new Map<string, string>();
  const drafts = new Map<string, DraftRow>();
  const files = new Map<string, string>();
  const calls: string[] = [];
  let held: (() => void)[] | undefined;
  let failStore = false;
  let failNextSet = false;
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
      if (failNextSet) {
        failNextSet = false;
        throw new Error("disk full");
      }
      runtimes.set(sessionId, stateJson);
    },
    removeRuntime: async (sessionId) => {
      calls.push(`removeRuntime ${sessionId}`);
      await gate();
      runtimes.delete(sessionId);
    },
    setDraft: async (key, text, attachmentsJson) => {
      calls.push(`setDraft ${key}`);
      await gate();
      drafts.set(key, { text, attachmentsJson });
    },
    removeDraft: async (key) => {
      calls.push(`removeDraft ${key}`);
      await gate();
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
    failNextSet: () => {
      failNextSet = true;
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

  it("drops the bytes of a file that already has a path, and never the path", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    saveRuntime(
      state("s1", {
        queue: [message("q1", [image("picked", { path: "/Users/me/picked.png", copyFromPath: true })])],
      }),
    );
    await chatStateSaved("s1");
    const saved = row(db, "s1").queue[0].attachments[0];
    expect(saved.path).toBe("/Users/me/picked.png");
    expect(saved).not.toHaveProperty("data");
    expect(saved).not.toHaveProperty("copyFromPath");
    expect(db.calls.some((call) => call.startsWith("storeAttachment"))).toBe(false);
  });

  it("keeps the picture in the row when its file cannot be written", async () => {
    const db = fakeBackend();
    db.failStore();
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveRuntime(state("s1", { queue: [message("q1", [image("pasted")])] }));
    await chatStateSaved("s1");
    expect(row(db, "s1").queue[0].attachments[0].data).toBe("QUJDRA==");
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

  it("keeps saving after a write fails", async () => {
    const db = fakeBackend();
    setChatStateBackend(db.backend);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.failNextSet();
    saveRuntime(state("s1", { phase: "running" }));
    await chatStateSaved("s1");
    expect(spy).toHaveBeenCalled();
    expect(savedRuntime("s1")?.phase).toBe("running");
    saveRuntime(state("s1", { phase: "idle" }));
    await chatStateSaved("s1");
    expect(row(db, "s1").phase).toBe("idle");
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
    db.failNextSet();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    localStorage.setItem(`${OLD_KEY}old`, JSON.stringify(state("old", { phase: "failed" })));
    await loadSavedChatState();
    await chatStateSaved();
    expect(localStorage.getItem(`${OLD_KEY}old`)).not.toBeNull();
    spy.mockRestore();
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
