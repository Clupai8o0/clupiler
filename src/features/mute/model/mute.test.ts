// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import {
  feedMuted,
  isMuted,
  resetMute,
  setMuted,
  subscribeMuted,
} from "./mute";

beforeEach(() => {
  localStorage.clear();
  resetMute();
});

it("does not treat an unknown chat as muted", () => {
  expect(isMuted("nobody")).toBe(false);
});

it("mutes and unmutes at once, before the write finishes", async () => {
  const write = vi.fn(() => new Promise<void>(() => {}));
  void setMuted("a", true, write);
  expect(isMuted("a")).toBe(true);
  expect(write).toHaveBeenCalledWith("a", true);
  void setMuted("a", false, write);
  expect(isMuted("a")).toBe(false);
});

it("tells each subscriber once per change", async () => {
  const listener = vi.fn();
  const stop = subscribeMuted(listener);
  await setMuted("a", true, async () => {});
  await setMuted("a", true, async () => {});
  feedMuted([{ id: "a", muted: true }, { id: "b" }]);
  expect(listener).toHaveBeenCalledTimes(1);
  stop();
  await setMuted("a", false, async () => {});
  expect(listener).toHaveBeenCalledTimes(1);
});

it("is fed by session summaries", () => {
  feedMuted([{ id: "a", muted: true }, { id: "b", muted: true }]);
  feedMuted([{ id: "a" }]);
  expect(isMuted("a")).toBe(false);
  expect(isMuted("b")).toBe(true);
});

it("ignores a stale summary while a write is pending", async () => {
  let done!: () => void;
  const writing = setMuted(
    "a",
    true,
    () => new Promise<void>((resolve) => (done = resolve)),
  );
  feedMuted([{ id: "a", muted: false }]);
  expect(isMuted("a")).toBe(true);
  done();
  await writing;
});

it("goes back when the write fails", async () => {
  await expect(
    setMuted("a", true, async () => {
      throw new Error("disk");
    }),
  ).rejects.toThrow("disk");
  expect(isMuted("a")).toBe(false);
});

it("survives a restart", async () => {
  await setMuted("a", true, async () => {});
  resetMute();
  expect(isMuted("a")).toBe(true);
});

it("keeps a fresh mute when an older list read arrives after the save", async () => {
  await setMuted("a", true, async () => {});
  feedMuted([{ id: "a", muted: false }]);
  expect(isMuted("a")).toBe(true);
});

it("keeps another window's fresh mute against this window's older list read", () => {
  localStorage.setItem("monocode.mutedChats", JSON.stringify(["a"]));
  localStorage.setItem("monocode.mutedChats.changed", JSON.stringify({ a: Date.now() }));
  window.dispatchEvent(new StorageEvent("storage", { key: "monocode.mutedChats" }));
  feedMuted([{ id: "a", muted: false }]);
  expect(isMuted("a")).toBe(true);
});

it("takes the stored flag again once the change is no longer fresh", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await setMuted("a", true, async () => {});
    vi.setSystemTime(Date.now() + 6_000);
    feedMuted([{ id: "a", muted: false }]);
    expect(isMuted("a")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("costs a row nothing: one storage listener for all rows, and no storage read per ask", async () => {
  await setMuted("a", true, async () => {});
  const listen = vi.spyOn(window, "addEventListener");
  const get = vi.spyOn(Storage.prototype, "getItem");
  try {
    const stops = Array.from({ length: 50 }, () => subscribeMuted(() => {}));
    for (let row = 0; row < 50; row++) {
      isMuted("a");
    }
    expect(listen.mock.calls.filter(([type]) => type === "storage").length).toBeLessThanOrEqual(1);
    expect(get.mock.calls.filter(([key]) => key === "monocode.mutedChats").length).toBe(0);
    stops.forEach((stop) => stop());
  } finally {
    listen.mockRestore();
    get.mockRestore();
  }
});

it("keeps a chat another window muted a moment ago, before this window heard of it", async () => {
  expect(isMuted("x")).toBe(false);
  // The other window's write is in storage; its storage event has not arrived.
  localStorage.setItem("monocode.mutedChats", JSON.stringify(["x"]));
  await setMuted("y", true, async () => {});
  expect(JSON.parse(localStorage.getItem("monocode.mutedChats") ?? "[]").sort()).toEqual(["x", "y"]);
  expect(isMuted("x")).toBe(true);
});

it("a failed mute does not undo the same mute made in another window meanwhile", async () => {
  let fail: (error: Error) => void = () => {};
  const mine = setMuted("x", true, () => new Promise<void>((_, reject) => {
    fail = reject;
  }));
  // The other window muted the same chat, and its save worked.
  localStorage.setItem("monocode.mutedChats", JSON.stringify(["x"]));
  localStorage.setItem("monocode.mutedChats.changed", JSON.stringify({ x: Date.now() + 1 }));
  fail(new Error("no"));
  await expect(mine).rejects.toThrow("no");
  expect(isMuted("x")).toBe(true);
  expect(JSON.parse(localStorage.getItem("monocode.mutedChats") ?? "[]")).toEqual(["x"]);
});

it("puts the mute back when an unmute right after it fails", async () => {
  let tick = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => (tick += 10));
  try {
    let fail: (error: Error) => void = () => {};
    const first = setMuted("a", true, async () => {});
    const second = setMuted("a", false, () => new Promise<void>((_, reject) => {
      fail = reject;
    }));
    await first;
    fail(new Error("no"));
    await expect(second).rejects.toThrow("no");
    expect(isMuted("a")).toBe(true);
  } finally {
    clock.mockRestore();
  }
});
