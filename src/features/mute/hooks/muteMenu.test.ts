// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { isMuted, resetMute, setMuted } from "../model/mute";
import { muteMenu } from "./muteMenu";

const { invoke, remoteRequest, message } = vi.hoisted(() => ({
  invoke: vi.fn(async () => {}),
  remoteRequest: vi.fn(),
  message: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message }));
vi.mock("../../connections/model/connections", () => ({
  remoteRequest,
  remoteSessionFor: () => undefined,
}));

beforeEach(() => {
  localStorage.clear();
  resetMute();
  vi.clearAllMocks();
});

const here = () => undefined;

it("offers Unmute only when every picked chat is muted", async () => {
  expect(muteMenu(["a", "b"], here, () => {}).item.label).toBe("Mute");
  await setMuted("a", true);
  expect(muteMenu(["a", "b"], here, () => {}).item.label).toBe("Mute");
  await setMuted("b", true);
  expect(muteMenu(["a", "b"], here, () => {}).item.label).toBe("Unmute");
});

it("mutes every picked chat kept here", () => {
  muteMenu(["a", "b"], here, () => {}).pick();
  expect([isMuted("a"), isMuted("b")]).toEqual([true, true]);
  expect(invoke).toHaveBeenCalledWith("session_set_muted", { sessionId: "a", muted: true });
});

it("sends a chat kept elsewhere to its machine, and goes back if that fails", async () => {
  remoteRequest.mockRejectedValueOnce(new Error("offline"));
  const target = () => ({ machine: { id: "m" }, hostProject: { projectId: "p" } });
  muteMenu(["a"], target, () => {}).pick();
  expect(remoteRequest).toHaveBeenCalledWith("m", "sessions.update", { projectId: "p", sessionId: "a", muted: true });
  await vi.waitFor(() => expect(message).toHaveBeenCalled());
  expect(isMuted("a")).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});
