import { describe, expect, it, vi } from "vitest";
import type { updateAutomationRun } from "./automations";
import { saveAutomationRunResult } from "./automationRunResult";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

type Update = typeof updateAutomationRun;

function saved(): Awaited<ReturnType<Update>> {
  return { id: "run-1" } as Awaited<ReturnType<Update>>;
}

describe("saving how an automation run ended", () => {
  it("saves once and shows nothing when the save works", async () => {
    const update = vi.fn<Update>().mockResolvedValue(saved());
    const show = vi.fn();
    await saveAutomationRunResult("run-1", "succeeded", { sessionId: "chat-1" }, { update, show });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("run-1", "succeeded", { sessionId: "chat-1" });
    expect(show).not.toHaveBeenCalled();
  });

  it("tries the save once more when the first try fails, and shows nothing when that works", async () => {
    const update = vi
      .fn<Update>()
      .mockRejectedValueOnce(new Error("database is locked"))
      .mockResolvedValueOnce(saved());
    const show = vi.fn();
    await saveAutomationRunResult("run-1", "failed", { error: "agent crashed" }, { update, show });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith("run-1", "failed", { error: "agent crashed" });
    expect(show).not.toHaveBeenCalled();
  });

  it("shows what happened, once, when both tries fail, and does not throw", async () => {
    const update = vi.fn<Update>().mockRejectedValue(new Error("database is locked"));
    const show = vi.fn();
    await expect(
      saveAutomationRunResult("run-1", "succeeded", { sessionId: "chat-1" }, { update, show }),
    ).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(1);
    const message = String(show.mock.calls[0][0]);
    expect(message).toContain("succeeded");
    expect(message).toContain("could not be saved");
    expect(message).toContain("database is locked");
    expect(message).toContain("may still show as running");
  });

  it("names the error even when it is not an Error object", async () => {
    const update = vi.fn<Update>().mockRejectedValue("store unavailable");
    const show = vi.fn();
    await saveAutomationRunResult("run-1", "cancelled", {}, { update, show });
    expect(String(show.mock.calls[0][0])).toContain("store unavailable");
    expect(String(show.mock.calls[0][0])).toContain("cancelled");
  });

  it("still does not throw when showing the message fails", async () => {
    const update = vi.fn<Update>().mockRejectedValue(new Error("database is locked"));
    const show = vi.fn(() => {
      throw new Error("chat is gone");
    });
    await expect(
      saveAutomationRunResult("run-1", "failed", {}, { update, show }),
    ).resolves.toBeUndefined();
  });
});
