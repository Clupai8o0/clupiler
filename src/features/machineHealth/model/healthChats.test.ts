// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { registerBuiltinHarnesses } from "../../../integrations/harness";
import { asleepSessions, markAsleep, resetAsleep } from "../../../integrations/harness/core/asleep";
import { harnessLabel, newSession } from "../../sessions/model/session";
import { healthChats } from "./healthChats";
import type { SleepChatDeps } from "./sleepChat";

afterEach(resetAsleep);

it("uses Sleep eligibility but keeps an asleep chat measured", () => {
  registerBuiltinHarnesses();
  const ids = ["working", "idle", "asleep", "engine", "remote", "shared", "switching"];
  const sessions = ids.map((id) => ({
    ...newSession("claude", "/repo"), id, title: harnessLabel("claude") + " · " + id,
  }));
  const deps: SleepChatDeps = {
    harnessOf: (id) => id === "switching" ? undefined : id === "shared" ? "opencode" : "claude",
    isEngineChat: (id) => id === "engine",
    cwdOf: (id) => id === "remote" ? "remote://host/project" : "/repo",
    isWorking: (id) => id === "working",
    stop: vi.fn(),
  };
  markAsleep("asleep");
  const chats = healthChats(sessions, deps, asleepSessions());
  expect(chats.map((chat) => chat.title)).toEqual(ids);
  expect(chats.map((chat) => chat.measured)).toEqual([true, true, true, false, false, false, false]);
  expect(chats.slice(0, 3).map((chat) => chat.state)).toEqual(["working", "idle", "asleep"]);
});
