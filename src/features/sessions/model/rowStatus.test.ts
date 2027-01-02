import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveAgent } from "./liveAgents";
import { publishProjectWork } from "./projectWork";
import { rowStatus, setRowStatuses, subscribeRowStatus } from "./rowStatus";

afterEach(() => {
  publishProjectWork([]);
  setRowStatuses(new Map());
});

const map = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("row status", () => {
  it("tells only the listeners of the id that changed", () => {
    setRowStatuses(map({ a: "Reading", b: "Writing" }));
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeRowStatus("a", a);
    const offB = subscribeRowStatus("b", b);
    setRowStatuses(map({ a: "Editing", b: "Writing" }));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    expect(rowStatus("a")).toBe("Editing");
    offA();
    offB();
  });

  it("tells nobody when the text is unchanged", () => {
    setRowStatuses(map({ a: "Reading" }));
    const a = vi.fn();
    const off = subscribeRowStatus("a", a);
    setRowStatuses(map({ a: "Reading" }));
    expect(a).not.toHaveBeenCalled();
    off();
  });

  it("tells a removed id's listeners once", () => {
    setRowStatuses(map({ a: "Reading" }));
    const a = vi.fn();
    const off = subscribeRowStatus("a", a);
    setRowStatuses(map({}));
    setRowStatuses(map({}));
    expect(a).toHaveBeenCalledTimes(1);
    expect(rowStatus("a")).toBeUndefined();
    off();
  });

  it("is fed by the published activity, leaving out finished chats", () => {
    const agent = (id: string, patch: Partial<LiveAgent> = {}): LiveAgent => ({
      id,
      cwd: "/repo",
      title: id,
      harness: "claude",
      activity: "Run tests",
      needsApproval: false,
      done: false,
      ...patch,
    });
    publishProjectWork([agent("a"), agent("b", { done: true, activity: "Done" })]);
    expect(rowStatus("a")).toBe("Run tests");
    expect(rowStatus("b")).toBeUndefined();
    publishProjectWork([]);
    expect(rowStatus("a")).toBeUndefined();
  });
});
