import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { readAppUsage, readProcesses } from "./processes";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("reads owned processes and the app separately, without a smoke build", async () => {
  const processes = [{ pid: 21, sessionId: "chat" }];
  const app = { memoryBytes: 1234, cpuPercent: 3.5 };
  vi.mocked(invoke).mockResolvedValueOnce(processes).mockResolvedValueOnce(app).mockResolvedValueOnce(null);
  expect(await readProcesses()).toBe(processes);
  expect(await readAppUsage()).toEqual(app);
  expect(await readAppUsage()).toBeNull();
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["resource_processes"], ["resource_app_usage"], ["resource_app_usage"],
  ]);
});
