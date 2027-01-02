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
