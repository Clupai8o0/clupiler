// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocalEngineEnvironment } from "../features/connections/model/localFolder";
import { remoteSessionFor, rememberRemoteSession } from "../features/connections/model/connections";
import { rememberRemoteProject } from "../features/connections/model/remoteProjects";
import { openProjectSettings } from "../features/projects/model/projectSettingsOpen";
import { loadRecents, rememberProject } from "../features/projects/model/recents";
import { newSession } from "../features/sessions/model/session";
import { newTab } from "../features/workspace/model/layout";

vi.mock("../features/workspace/ui/PaneTree", () => ({ PaneTree: () => null }));

const project = "/tmp/project";
const engineProject = `remote://mac${project}`;
let root: Root;

/** A folder with one Mac chat and one chat started on a phone, on screen. */
async function open() {
  const { default: App } = await import("./App");
  const mac = newSession("codex", project);
  mac.blocks.push({ id: "prompt", role: "user", text: "Hello" });
  const phone = newSession("claude", engineProject);
  rememberRemoteSession(phone.id, "host-chat");
  localStorage.setItem(`monocode.remote-history.v2:${engineProject}`, JSON.stringify([
    { id: "host-chat", title: "Onboarding flow", harness: "claude", projectId: "p", startedOn: "phone", updatedAt: 1, revision: 1, status: "idle" },
  ]));
  const other = newSession("codex", "/tmp/other");
  other.blocks.push({ id: "prompt", role: "user", text: "Hello" });
  const tabs = [mac, phone, other].map((session) => newTab(session.id));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(App, {
    windowTransfer: {
      sessions: [mac, phone, other], tabs, activeTabId: tabs[1].id, projectCwd: engineProject, dirtyFileIds: [],
    },
  })));
  return { tabs, phone };
}

const shown = () =>
  [...document.querySelectorAll<HTMLElement>("[data-title-tab-id]")].map((tab) => tab.dataset.titleTabId);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockWindows("main");
  mockIPC(() => new Promise(() => {}), { shouldMockEvents: true });
  setLocalEngineEnvironment("mac");
  rememberProject(project);
  rememberRemoteProject("mac", { id: "p", cwd: project, name: "project", createdAt: 1 });
});

afterEach(async () => {
  await act(async () => root.unmount());
  await new Promise((resolve) => setTimeout(resolve, 0));
  document.body.replaceChildren();
  setLocalEngineEnvironment(undefined);
  localStorage.clear();
  clearMocks();
  vi.unstubAllGlobals();
});

it("keeps the folder's tabs in place around a chat started on a phone", async () => {
  const { tabs } = await open();
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
  const marks = () => [...document.querySelectorAll("[data-title-tab-id] [data-started-on=phone]")]
    .map((mark) => mark.closest<HTMLElement>("[data-title-tab-id]")!.dataset.titleTabId);
  expect(marks()).toEqual([tabs[1].id]);

  const macTab = document.querySelector<HTMLButtonElement>(`[data-title-tab-id="${tabs[0].id}"] [data-title-tab] button`)
    ?? document.querySelector<HTMLButtonElement>(`[data-title-tab-id="${tabs[0].id}"] button`)!;
  await act(async () => macTab.click());
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
  expect(loadRecents().map((recent) => recent.path)).toEqual([project]);
}, 30_000);

it("closes a phone chat's tab with its project, and lets go of the chat", async () => {
  const { tabs, phone } = await open();
  await act(async () => openProjectSettings(project));
  const archive = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>('[data-setting-id="project-archive"] button');
    expect(found).not.toBeNull();
    return found!;
  }, 10_000);
  await act(async () => archive.click());
  await vi.waitFor(() => expect(remoteSessionFor(phone.id)).toBeUndefined());
  expect(shown()).not.toContain(tabs[1].id);
}, 30_000);
