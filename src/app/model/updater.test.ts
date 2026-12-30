import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  announce: vi.fn(),
  ask: vi.fn(),
  invoke: vi.fn(),
  check: vi.fn(),
  downloadAndInstall: vi.fn(),
  getVersion: vi.fn(),
  message: vi.fn(),
  relaunch: vi.fn(),
  remember: vi.fn(),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: mocks.getVersion,
  getBundleType: vi.fn().mockResolvedValue("appimage"),
  BundleType: { Nsis: "nsis", Msi: "msi", Deb: "deb", Rpm: "rpm", AppImage: "appimage", App: "app" },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: mocks.ask,
  message: mocks.message,
}));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("../../features/settings/model/sounds", () => ({ announceUpdateAvailable: mocks.announce }));
vi.mock("./updateNotice", () => ({ rememberInstalledUpdate: mocks.remember }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  mocks.getVersion.mockResolvedValue("0.1.22");
  mocks.relaunch.mockResolvedValue(undefined);
  mocks.message.mockResolvedValue(undefined);
  mocks.ask.mockResolvedValue(true);
  chatsRunning(0);
});

/** What the quit check counts as running, in every window and in the engine. */
function chatsRunning(count: number | Error) {
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command !== "quit_busy_count") return undefined;
    if (count instanceof Error) throw count;
    return count;
  });
}

const restarts = () =>
  mocks.invoke.mock.calls.filter(([command]) => command === "restart_for_update");

async function updaterWithPendingUpdate() {
  const update = {
    version: "0.1.23",
    downloadAndInstall: mocks.downloadAndInstall,
  };
  mocks.check.mockResolvedValue(update);
  const updater = await import("./updater");
  await updater.probeForUpdate();
  return updater;
}

describe("installPendingUpdate", () => {
  it("records a successful installation, then restarts through the quit check", async () => {
    mocks.downloadAndInstall.mockResolvedValue(undefined);
    const updater = await updaterWithPendingUpdate();

    await updater.installPendingUpdate();

    expect(mocks.remember).toHaveBeenCalledWith("0.1.23");
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(restarts()).toEqual([["restart_for_update", { agreed: false }]]);
    const restartOrder = mocks.invoke.mock.invocationCallOrder[
      mocks.invoke.mock.calls.findIndex(([command]) => command === "restart_for_update")
    ]!;
    expect(mocks.remember.mock.invocationCallOrder[0]).toBeLessThan(restartOrder);
    // A plain relaunch cannot be held back, and skips the save a quit does.
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });

  it("does not download or restart before the answer while chats are running", async () => {
    mocks.downloadAndInstall.mockResolvedValue(undefined);
    chatsRunning(2);
    let answer!: (confirmed: boolean) => void;
    mocks.ask.mockReturnValue(new Promise<boolean>((resolve) => {
      answer = resolve;
    }));
    const updater = await updaterWithPendingUpdate();

    const installing = updater.installPendingUpdate();
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledOnce());
    expect(mocks.ask.mock.calls[0]?.[0]).toContain("2 chats are still running");
    expect(mocks.ask.mock.calls[0]?.[1]).toMatchObject({ kind: "warning", okLabel: "Update and restart" });
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(restarts()).toEqual([]);
    expect(mocks.relaunch).not.toHaveBeenCalled();

    answer(true);
    await installing;
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
    // Already answered: the restart saves every window and does not ask twice.
    expect(restarts()).toEqual([["restart_for_update", { agreed: true }]]);
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });

  it("leaves the update waiting when the answer is no", async () => {
    chatsRunning(1);
    mocks.ask.mockResolvedValue(false);
    const updater = await updaterWithPendingUpdate();
    const seen: string[] = [];

    const result = await updater.installPendingUpdate((snapshot) => seen.push(snapshot.phase));

    expect(result).toMatchObject({ phase: "available", availableVersion: "0.1.23" });
    expect(seen.at(-1)).toBe("available");
    expect(seen).not.toContain("downloading");
    expect(mocks.ask.mock.calls[0]?.[0]).toContain("1 chat is still running");
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
    expect(mocks.remember).not.toHaveBeenCalled();
    expect(restarts()).toEqual([]);

    // Still there for a later try.
    mocks.ask.mockResolvedValue(true);
    mocks.downloadAndInstall.mockResolvedValue(undefined);
    await updater.installPendingUpdate();
    expect(mocks.downloadAndInstall).toHaveBeenCalledOnce();
  });

  it("asks when the count cannot be read", async () => {
    chatsRunning(new Error("no answer"));
    mocks.ask.mockResolvedValue(false);
    const updater = await updaterWithPendingUpdate();

    await updater.installPendingUpdate();

    expect(mocks.ask).toHaveBeenCalledOnce();
    expect(mocks.downloadAndInstall).not.toHaveBeenCalled();
  });

  it("does not record or restart after installation fails", async () => {
    mocks.downloadAndInstall.mockRejectedValue(new Error("install failed"));
    const updater = await updaterWithPendingUpdate();

    const result = await updater.installPendingUpdate();

    expect(result.phase).toBe("error");
    expect(mocks.remember).not.toHaveBeenCalled();
    expect(restarts()).toEqual([]);
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });

  it("does not record when no update is pending", async () => {
    const updater = await import("./updater");

    expect((await updater.installPendingUpdate()).phase).toBe("idle");
    expect(mocks.remember).not.toHaveBeenCalled();
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(restarts()).toEqual([]);
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });
});
