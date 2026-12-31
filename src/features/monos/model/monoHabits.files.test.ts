// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Habit } from "./monoHabits";

/** The Mono's folder: file name to text. The hash is a save counter. */
const files = new Map<string, string>();
let version = 0;
let failBackup = false;

vi.mock("./monoFiles", async (original) => {
  const actual = await original<typeof import("./monoFiles")>();
  return {
    ...actual,
    readAgentFile: vi.fn(async (_monoId: string, path: string) => ({
      text: files.get(path) ?? null,
      hash: String(version),
    })),
    writeAgentFile: vi.fn(
      async (_monoId: string, path: string, text: string, expectedHash?: string) => {
        if (path === "habits.backup.json") {
          if (failBackup) throw new Error("disk full");
          files.set(path, text);
          return "backup";
        }
        if (expectedHash !== undefined && expectedHash !== String(version)) {
          throw new actual.MonoFileConflict();
        }
        files.set(path, text);
        return String(++version);
      },
    ),
  };
});

const { loadHabits, updateHabits } = await import("./monoHabits");
const { writeAgentFile } = await import("./monoFiles");

const habit = (patch: Partial<Habit> = {}): Habit => ({
  id: "h1",
  name: "Morning CI check",
  instructions: "Check CI on main.",
  schedule: { scheduleKind: "daily", time: "09:00", minute: 0, dayOfWeek: 1 },
  enabled: true,
  createdAt: 1,
  nextRunAt: 2,
  ...patch,
});

const pause = (habits: Habit[]) => ({
  habits: habits.map((entry) => ({ ...entry, enabled: false })),
  result: undefined,
});

const backups = () =>
  vi.mocked(writeAgentFile).mock.calls.filter(([, path]) => path === "habits.backup.json");

beforeEach(() => {
  files.clear();
  version = 0;
  failBackup = false;
  vi.clearAllMocks();
});

it("keeps entries it could not read when it saves, after the ones it changed", async () => {
  const unreadable = { id: "old", title: "from an older build" };
  files.set("habits.json", JSON.stringify([unreadable, habit(), "junk"]));
  await updateHabits("keep", pause);
  const saved = JSON.parse(files.get("habits.json")!) as unknown[];
  expect(saved).toEqual([habit({ enabled: false }), unreadable, "junk"]);
  // Reading again still shows only what can be read.
  expect(await loadHabits("keep")).toEqual([habit({ enabled: false })]);
});

it("backs the file up as it was read before the first save over unreadable entries, once", async () => {
  const original = JSON.stringify([habit(), { broken: true }]);
  files.set("habits.json", original);
  await updateHabits("once", pause);
  expect(files.get("habits.backup.json")).toBe(original);
  const calls = vi.mocked(writeAgentFile).mock.calls.map(([, path]) => path);
  expect(calls).toEqual(["habits.backup.json", "habits.json"]);
  await updateHabits("once", pause);
  expect(backups()).toHaveLength(1);
});

it("never backs up a file it could read in full", async () => {
  files.set("habits.json", JSON.stringify([habit()]));
  await updateHabits("clean", pause);
  expect(backups()).toHaveLength(0);
  expect(files.has("habits.backup.json")).toBe(false);
});

it("backs up a file that is not a list before a save replaces it", async () => {
  files.set("habits.json", "{ this is not a list");
  await updateHabits("broken", () => ({ habits: [habit()], result: undefined }));
  expect(files.get("habits.backup.json")).toBe("{ this is not a list");
  expect(JSON.parse(files.get("habits.json")!)).toEqual([habit()]);
});

it("does not replace a file that is not a list when the backup fails", async () => {
  files.set("habits.json", '{"habits": []}');
  failBackup = true;
  await expect(
    updateHabits("blocked", () => ({ habits: [habit()], result: undefined })),
  ).rejects.toThrow("disk full");
  expect(files.get("habits.json")).toBe('{"habits": []}');
});

it("still refuses a strict update over unreadable entries and writes nothing", async () => {
  const original = JSON.stringify([habit(), { broken: true }]);
  files.set("habits.json", original);
  await expect(updateHabits("strict", pause, { strict: true })).rejects.toThrow(
    "Could not read every habit",
  );
  expect(files.get("habits.json")).toBe(original);
  expect(vi.mocked(writeAgentFile)).not.toHaveBeenCalled();
});

it("warns and keeps unreadable entries when their backup fails, then retries", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const unreadable = [null, false, { old: ["draft"] }];
  files.set("habits.json", JSON.stringify([...unreadable, habit()]));
  failBackup = true;
  try {
    await updateHabits("retry", pause);
    expect(warn).toHaveBeenCalledOnce();
    const saved = files.get("habits.json")!;
    expect(JSON.parse(saved)).toEqual([habit({ enabled: false }), ...unreadable]);
    failBackup = false;
    await updateHabits("retry", pause);
    expect(files.get("habits.backup.json")).toBe(saved);
  } finally {
    warn.mockRestore();
  }
});

it("backs up changed unreadable content even for the same Mono", async () => {
  files.set("habits.json", "[null]");
  await updateHabits("changed", pause);
  files.set("habits.json", "[false]");
  await updateHabits("changed", pause);
  expect(files.get("habits.backup.json")).toBe("[false]");
  files.set("habits.json", "false");
  failBackup = true;
  await expect(updateHabits("changed", pause)).rejects.toThrow("disk full");
  expect(files.get("habits.json")).toBe("false");
});

it("rejects invalid JSON in strict mode without a backup or save", async () => {
  files.set("habits.json", "{");
  const strict = { strict: true };
  await expect(loadHabits("bad", strict)).rejects.toThrow("Could not read every habit");
  await expect(updateHabits("bad", pause, strict)).rejects.toThrow("Could not read every habit");
  expect(vi.mocked(writeAgentFile)).not.toHaveBeenCalled();
});

it("keeps simultaneous results for one Mono and backs up the original once", async () => {
  files.set("habits.json", "[null]");
  await Promise.all(["a", "b", "c", "d"].map((id) =>
    updateHabits("together", (habits) => ({
      habits: [...habits, habit({ id })],
      result: undefined,
    })),
  ));
  expect((await loadHabits("together")).map((entry) => entry.id)).toEqual(["a", "b", "c", "d"]);
  expect(backups()).toHaveLength(1);
  expect(files.get("habits.backup.json")).toBe("[null]");
});

it("backs up a damaged file again when another window replaced its backup", async () => {
  const { readAgentFile } = await import("./monoFiles");
  files.set("habits.json", "{broken");
  await updateHabits("replaced", pause);
  files.set("habits.backup.json", "another file");
  files.set("habits.json", "{broken");
  vi.mocked(readAgentFile).mockResolvedValueOnce({
    text: "{broken", hash: String(version), backedUpHabits: "another file",
  });
  failBackup = true;
  await expect(updateHabits("replaced", pause)).rejects.toThrow("disk full");
  expect(files.get("habits.json")).toBe("{broken");
});

it("waits for another window's save before reading the file to back up", async () => {
  files.set("habits.json", "old damage");
  const locks = {
    request: async (_key: string, save: () => Promise<void>) => {
      // The other writer finishes before handing over the lock.
      files.set("habits.json", JSON.stringify([habit()]));
      files.set("habits.backup.json", "recovered by the other window");
      await save();
    },
  };
  vi.stubGlobal("navigator", { locks });
  try {
    await updateHabits("shared", pause);
    expect(files.get("habits.backup.json")).toBe("recovered by the other window");
    expect(await loadHabits("shared")).toEqual([habit({ enabled: false })]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("retains the exact JSON of unreadable entries, including large numbers and duplicate keys", async () => {
  const old = '{"x":9007199254740993, "x":[1e400, ' + JSON.stringify('",]},') + ']}';
  files.set("habits.json", `[ ${old}, ${JSON.stringify(habit())}, -0 ]`);
  await updateHabits("lossless", pause);
  const saved = files.get("habits.json")!;
  expect(saved).toContain(old);
  expect(saved.trimEnd()).toMatch(/-0\s*\]$/);
  expect(await loadHabits("lossless")).toEqual([habit({ enabled: false })]);
  await updateHabits("lossless", pause);
  expect(backups()).toHaveLength(1);
});

it("keeps the original backup when another window already made it in this app run", async () => {
  const { readAgentFile } = await import("./monoFiles");
  const text = JSON.stringify([habit(), null]);
  files.set("habits.json", text);
  files.set("habits.backup.json", "[null]");
  vi.mocked(readAgentFile).mockResolvedValueOnce({ text, hash: "0", backedUpHabits: "[null]" });
  await updateHabits("backed-up", pause);
  expect(backups()).toHaveLength(0);
  expect(files.get("habits.backup.json")).toBe("[null]");
});
