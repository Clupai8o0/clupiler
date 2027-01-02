// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  loadReminderSessionsCollapsed,
  saveReminderSessionsCollapsed,
} from "../../sessions/model/sessionFolders";

describe("the Snoozed group", () => {
  beforeEach(() => localStorage.clear());

  it("is closed until the user opens it", () => {
    expect(loadReminderSessionsCollapsed("/p")).toBe(true);
    saveReminderSessionsCollapsed("/p", false);
    expect(loadReminderSessionsCollapsed("/p")).toBe(false);
    saveReminderSessionsCollapsed("/p", true);
    expect(loadReminderSessionsCollapsed("/p")).toBe(true);
  });
});
