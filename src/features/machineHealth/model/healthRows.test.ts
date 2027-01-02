import { describe, expect, it } from "vitest";
import {
  chatIdOfChild,
  healthRows,
  memoryByChat,
  type HealthChat,
  type HealthProcess,
} from "./healthRows";

const GB = 1024 ** 3;

function proc(sessionId: string, memoryBytes: number, cpuPercent = 0, agent = true): HealthProcess {
  return { pid: Math.round(memoryBytes / 1000) + 1, identity: "x", sessionId, command: "agent", cpuPercent, memoryBytes, agent };
}

function chat(id: string, state: HealthChat["state"], measured = true): HealthChat {
  return { id, title: `Chat ${id}`, state, measured };
}

describe("chatIdOfChild", () => {
  it("reads the chat from a child key that carries a suffix", () => {
    expect(chatIdOfChild("abc")).toBe("abc");
    expect(chatIdOfChild("abc#2")).toBe("abc");
    expect(chatIdOfChild("abc#6f1c-uuid")).toBe("abc");
  });
});

describe("memoryByChat", () => {
  it("sums every process of a chat, suffixed children too, and leaves helpers out", () => {
    const sums = memoryByChat(
      [proc("a", GB), proc("a", GB, 0, false), proc("a#1", GB), proc("monocode-claude-text", GB), proc("b", 5)],
      ["a", "b"],
    );
    expect(sums).toEqual({ a: 3 * GB, b: 5 });
  });
});

describe("healthRows", () => {
  it("gives one row per chat with its summed memory and CPU, heaviest first", () => {
    const rows = healthRows(
      [proc("a", GB, 10), proc("a", GB, 5, false), proc("b#1", 3 * GB, 40)],
      [chat("a", "idle"), chat("b", "working")],
    );
    expect(rows.map((row) => [row.kind, row.id, row.memoryBytes, row.cpuPercent, row.processes])).toEqual([
      ["chat", "b", 3 * GB, 40, 1],
      ["chat", "a", 2 * GB, 15, 2],
    ]);
    expect(rows[0].title).toBe("Chat b");
  });

  it("offers Sleep on an idle chat with a process, and Stop and sleep on a working one", () => {
    const rows = healthRows(
      [proc("a", GB), proc("b", GB)],
      [chat("a", "idle"), chat("b", "working"), chat("c", "idle")],
    );
    const by = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(by.a.action).toBe("sleep");
    expect(by.b.action).toBe("stop-and-sleep");
    // Nothing runs for it: there is nothing to put to sleep.
    expect(by.c.action).toBeNull();
    expect(by.c.memoryBytes).toBe(0);
  });

  it("shows an asleep chat with no memory and nothing to press", () => {
    const [row] = healthRows([], [chat("a", "asleep")]);
    expect(row).toMatchObject({ id: "a", state: "asleep", memoryBytes: 0, cpuPercent: 0, processes: 0, action: null });
  });

  it("lists a chat that cannot be measured last among the chats, with no numbers and no button", () => {
    const rows = healthRows([proc("a", 5)], [chat("engine", "working", false), chat("a", "idle")]);
    expect(rows.map((row) => row.id)).toEqual(["a", "engine"]);
    expect(rows[1]).toMatchObject({ state: "not measured", memoryBytes: null, cpuPercent: null, action: null });
  });

  it("sums processes of no open chat in one helpers row after the chats, then the app itself", () => {
    const rows = healthRows(
      [proc("a", GB), proc("monocode-claude-text", 2 * GB, 3), proc("gone-chat", GB, 1)],
      [chat("a", "idle")],
      { memoryBytes: 4 * GB, cpuPercent: 7 },
    );
    expect(rows.map((row) => [row.kind, row.memoryBytes, row.cpuPercent, row.processes, row.action])).toEqual([
      ["chat", GB, 0, 1, "sleep"],
      ["helpers", 3 * GB, 4, 2, null],
      ["app", 4 * GB, 7, 0, null],
    ]);
  });

  it("leaves the helpers row out when nothing else runs", () => {
    expect(healthRows([proc("a", GB)], [chat("a", "idle")]).map((row) => row.kind)).toEqual(["chat"]);
  });

  it("keeps chats of equal weight in the order they were given", () => {
    const rows = healthRows([], [chat("b", "idle"), chat("a", "idle"), chat("c", "asleep")]);
    expect(rows.map((row) => row.id)).toEqual(["b", "a", "c"]);
  });
});
