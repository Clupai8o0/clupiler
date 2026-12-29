// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { railFolders, setLocalEngineEnvironment, setRailFolder } from "../features/connections/model/localFolder";
import { remoteSessionFor, rememberRemoteSession } from "../features/connections/model/connections";
import { rememberRemoteProject, remoteProjectKey } from "../features/connections/model/remoteProjects";
import { openProjectSettings } from "../features/projects/model/projectSettingsOpen";
import { loadRecents, rememberProject } from "../features/projects/model/recents";
import { setProjectFullAccess } from "../features/sessions/model/projectProviders";
import { getComposerDraft, setComposerDraft } from "../features/sessions/model/draftCache";
import { newSession, type Session } from "../features/sessions/model/session";
import { leafIds, newTab } from "../features/workspace/model/layout";

type Pane = {
  visible: boolean;
  layout: unknown;
  sessions: Session[];
  editorPanes: { files: { path: string; cwd: string }[] }[];
  onOpenDiff: (path: string, session?: undefined, kind?: undefined, pin?: boolean, options?: { exact: boolean }) => void;
};
const panes = vi.hoisted(() => ({ latest: undefined as unknown }));
vi.mock("../features/workspace/ui/PaneTree", () => ({
  PaneTree: (props: Pane) => {
    if (props.visible) panes.latest = props;
    return null;
  },
}));
const engineChats = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../features/connections/model/localEngineSessions", () => ({
  useLocalEngineSessions: () => ({
    sessions: engineChats.list, loaded: true, pending: false, key: "remote://mac/tmp/project",
  }),
}));

const project = "/tmp/project";
const engineProject = `remote://mac${project}`;
let root: Root;

/** A folder with one Mac chat and one chat started on a phone, on screen. */
async function open(folder = project, second?: Session) {
  const { default: App } = await import("./App");
  const mac = newSession("codex", folder);
  mac.blocks.push({ id: "prompt", role: "user", text: "Hello" });
  const phone = newSession("claude", engineProject);
  rememberRemoteSession(phone.id, "host-chat");
  engineChats.list = [
    { id: "host-chat", title: "Onboarding flow", harness: "claude", projectId: "p", startedOn: "phone", updatedAt: 2, revision: 1, status: "idle" },
    ...(second ? [{ id: "second-chat", title: "Second flow", harness: "claude", projectId: "p", startedOn: "phone", updatedAt: 1, revision: 1, status: "idle" }] : []),
  ];
  localStorage.setItem(`monocode.remote-history.v2:${engineProject}`, JSON.stringify(engineChats.list));
  const other = newSession("codex", "/tmp/other");
  other.blocks.push({ id: "prompt", role: "user", text: "Hello" });
  const sessions = [mac, phone, ...(second ? [second] : []), other];
  const tabs = sessions.map((session) => newTab(session.id));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(App, {
    windowTransfer: {
      sessions, tabs, activeTabId: tabs[1].id, projectCwd: engineProject, dirtyFileIds: [],
    },
  })));
  return { tabs, phone, mac };
}

async function archive(folder: string) {
  await act(async () => openProjectSettings(folder));
  const button = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>('[data-setting-id="project-archive"] button');
    expect(found).not.toBeNull();
    return found!;
  }, 10_000);
  await act(async () => button.click());
}

/** The chat in the pane on screen. */
const onScreen = () => {
  const pane = panes.latest as Pane;
  const [id] = leafIds(pane.layout as Parameters<typeof leafIds>[0]);
  return pane.sessions.find((session) => session.id === id);
};

const press = (key: string, more: KeyboardEventInit = {}) => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, metaKey: true, ...more }));
});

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
  railFolders.clear();
  localStorage.clear();
  clearMocks();
  vi.unstubAllGlobals();
});

it("keeps the folder's tabs in place around a chat started on a phone", async () => {
  const { tabs, phone, mac } = await open();
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
  const marks = () => [...document.querySelectorAll("[data-title-tab-id] [data-started-on=phone]")]
    .map((mark) => mark.closest<HTMLElement>("[data-title-tab-id]")!.dataset.titleTabId);
  expect(marks()).toEqual([tabs[1].id]);

  const macTab = document.querySelector<HTMLButtonElement>(`[data-title-tab-id="${tabs[0].id}"] [data-title-tab] button`)
    ?? document.querySelector<HTMLButtonElement>(`[data-title-tab-id="${tabs[0].id}"] button`)!;
  await act(async () => macTab.click());
  expect(onScreen()?.id).toBe(mac.id);
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
  expect(loadRecents().map((recent) => recent.path)).toEqual([project]);
}, 30_000);

it("closes a phone chat's tab with its project, and lets go of the chat", async () => {
  const { tabs, phone } = await open();
  await archive(project);
  await vi.waitFor(() => expect(remoteSessionFor(phone.id)).toBeUndefined());
  expect(shown()).not.toContain(tabs[1].id);
}, 30_000);

it("closes it too when the folder was opened through a symlink", async () => {
  const link = "/tmp/link";
  localStorage.removeItem("monocode.recentProjects");
  rememberProject(link);
  railFolders.set(remoteProjectKey("mac", project), link);
  const { tabs, phone } = await open(link);
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
  await archive(link);
  await vi.waitFor(() => expect(remoteSessionFor(phone.id)).toBeUndefined());
  expect(shown()).not.toContain(tabs[1].id);
}, 30_000);

it("joins the strip once the folder's symlink is known", async () => {
  const link = "/tmp/link";
  localStorage.removeItem("monocode.recentProjects");
  rememberProject(link);
  const { tabs } = await open(link);
  // From another project's tab to the phone chat's, before the link is known.
  await press("]", { shiftKey: true });
  await act(async () => setRailFolder(remoteProjectKey("mac", project), link));
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
  await press("1");
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
}, 30_000);

it("steps between a phone chat and a Mac chat inside one tab", async () => {
  const { tabs, phone, mac } = await open();
  // With only the phone chat's tab open, no tab may be added or switched to.
  await act(async () => document.querySelector<HTMLButtonElement>(
    `[data-title-tab-id="${tabs[0].id}"] button[aria-label^="Close"]`)!.click());
  expect(shown()).toEqual([tabs[1].id]);
  expect(onScreen()?.id).toBe(phone.id);

  await vi.waitFor(() => {
    const list = document.querySelector("[data-session-list]")?.textContent;
    expect(list).toContain("Onboarding flow");
    expect(list).toContain("New session");
  }, 10_000);
  setComposerDraft(phone.id, "half a thought");
  await press("ArrowDown");
  await vi.waitFor(() => expect(onScreen()?.id).toBe(mac.id), 10_000);
  expect(document.querySelector("[data-title-tab-id] [data-started-on=phone]")).toBeNull();
  expect(shown()).toEqual([tabs[1].id]);
  expect(remoteSessionFor(phone.id)).toBeUndefined();

  await press("ArrowUp");
  await vi.waitFor(() => expect(remoteSessionFor(onScreen()!.id)).toBe("host-chat"), 10_000);
  expect(onScreen()?.cwd).toBe(engineProject);
  expect(getComposerDraft(onScreen()!.id)).toBe("half a thought");
  expect(shown()).toEqual([tabs[1].id]);
}, 30_000);

it("trades places when stepping to a phone chat that has its own tab", async () => {
  const second = newSession("claude", engineProject);
  rememberRemoteSession(second.id, "second-chat");
  const { tabs, phone } = await open(project, second);
  await vi.waitFor(() => {
    const list = document.querySelector("[data-session-list]")?.textContent;
    expect(list).toContain("Onboarding flow");
    expect(list).toContain("Second flow");
  }, 10_000);
  await press("ArrowDown");
  await vi.waitFor(() => expect(remoteSessionFor(onScreen()!.id)).toBe("second-chat"), 10_000);
  expect(onScreen()?.id).toBe(second.id);
  expect(remoteSessionFor(phone.id)).toBe("host-chat");
  // The two chats swapped tabs: none was added and none shows twice.
  expect(shown()).toEqual(tabs.slice(0, 3).map((tab) => tab.id));
  await press("ArrowUp");
  await vi.waitFor(() => expect(onScreen()?.id).toBe(phone.id), 10_000);
}, 30_000);

it("keeps each phone chat's unsent message when stepping between them", async () => {
  const second = newSession("claude", engineProject);
  rememberRemoteSession(second.id, "second-chat");
  const { tabs, phone } = await open(project, second);
  await act(async () => document.querySelector<HTMLButtonElement>(
    `[data-title-tab-id="${tabs[2].id}"] button[aria-label^="Close"]`)!.click());
  await vi.waitFor(() =>
    expect(document.querySelector("[data-session-list]")?.textContent).toContain("Second flow"), 10_000);
  setComposerDraft(phone.id, "for the first");
  await press("ArrowDown");
  await vi.waitFor(() => expect(remoteSessionFor(onScreen()!.id)).toBe("second-chat"), 10_000);
  expect(getComposerDraft(onScreen()!.id)).toBeUndefined();
  setComposerDraft(onScreen()!.id, "for the second");
  await press("ArrowUp");
  await vi.waitFor(() => expect(remoteSessionFor(onScreen()!.id)).toBe("host-chat"), 10_000);
  expect(getComposerDraft(onScreen()!.id)).toBe("for the first");
  await press("ArrowDown");
  await vi.waitFor(() => expect(remoteSessionFor(onScreen()!.id)).toBe("second-chat"), 10_000);
  expect(getComposerDraft(onScreen()!.id)).toBe("for the second");
}, 40_000);

it("leaves a blank chat of the folder's own after closing every tab", async () => {
  setProjectFullAccess(project, false);
  const { tabs, phone } = await open();
  phone.runtimeMode = "full-access";
  await press("w", { shiftKey: true });
  await vi.waitFor(() => expect(remoteSessionFor(phone.id)).toBeUndefined());
  expect(shown()).toEqual([tabs[1].id]);
  expect(onScreen()).toMatchObject({ cwd: project, blocks: [] });
  expect(onScreen()?.worktreeCwd).toBeUndefined();
  // The phone chat's full access ends with it.
  expect(onScreen()?.runtimeMode).toBe("supervised");
}, 30_000);

it("opens a phone chat's changed file against the folder its path names", async () => {
  const { tabs } = await open();
  await act(async () => (panes.latest as Pane).onOpenDiff(
    `${engineProject}/a.ts`, undefined, undefined, true, { exact: true }));
  const [file] = (panes.latest as Pane).editorPanes.flatMap((pane) => pane.files);
  expect(file.cwd).toBe(engineProject);
  expect(shown()).toEqual([tabs[0].id, tabs[1].id]);
}, 30_000);
