import { describe, expect, it } from "vitest";
import { rowHidden, snoozeNeeds, snoozeState } from "./snooze";

const record = { sessionId: "a", dueAt: 1_000, firedAt: null, cwd: "/p" };
const quiet = { needs: undefined, working: false };

describe("snoozeState", () => {
  it("is none without a reminder", () => {
    expect(snoozeState(undefined, 500)).toBe("none");
  });

  it("is snoozed until the due time, then back", () => {
    expect(snoozeState(record, 999)).toBe("snoozed");
    expect(snoozeState(record, 1_000)).toBe("back");
    expect(snoozeState(record, 1_001)).toBe("back");
  });

  it("is back once fired, whatever the clock says", () => {
    expect(snoozeState({ ...record, firedAt: 1_000 }, 999)).toBe("back");
  });
});

describe("rowHidden", () => {
  it("hides only a snoozed, quiet, idle chat", () => {
    expect(rowHidden(record, 999, quiet)).toBe(true);
    expect(rowHidden(record, 999, { needs: "approval", working: false })).toBe(false);
    expect(rowHidden(record, 999, { needs: "failed", working: false })).toBe(false);
    expect(rowHidden(record, 999, { needs: "limit", working: false })).toBe(false);
    expect(rowHidden(record, 999, { needs: undefined, working: true })).toBe(false);
    expect(rowHidden(record, 1_000, quiet)).toBe(false);
    expect(rowHidden(undefined, 999, quiet)).toBe(false);
  });
});

describe("snoozeNeeds", () => {
  it("gives no item before the time", () => {
    expect(snoozeNeeds([record], 999)).toEqual([]);
  });

  it("keys a back chat by its due time, using the reminder's own folder", () => {
    // A chat no window has loaded has only the reminder to go on.
    expect(snoozeNeeds([record], 1_000)).toEqual([
      { key: "a|snooze|1000", sessionId: "a", projectPath: "/p", kind: "snooze" },
    ]);
    expect(snoozeNeeds([{ ...record, dueAt: 2_000 }], 2_000)[0]!.key).toBe("a|snooze|2000");
  });
});
