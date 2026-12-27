// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { ask } from "@tauri-apps/plugin-dialog";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession } from "../features/sessions/model/session";
import { newFileTab, newTab } from "../features/workspace/model/layout";
import { openProjectSettings } from "../features/projects/model/projectSettingsOpen";
import { loadArchivedProjects } from "../features/projects/model/recents";

vi.mock("@tauri-apps/plugin-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/plugin-dialog")>()),
  ask: vi.fn(),
}));
vi.mock("../features/workspace/ui/PaneTree", () => ({ PaneTree: () => null }));

const project = "/tmp/project";
let root: Root;

async function open(unsaved: boolean) {
  const { default: App } = await import("./App");
  const session = newSession("codex", project);
  session.blocks.push({ id: "prompt", role: "user", text: "Hello" });
  const file = newFileTab(`${project}/notes.md`, project);
  const tab = {
    ...newTab(session.id),
    editorPanes: [{ id: "pane", files: [file], activeFileId: file.id }],
  };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(App, {
    windowTransfer: {
      sessions: [session], tabs: [tab], activeTabId: tab.id, projectCwd: project,
      dirtyFileIds: unsaved ? [file.id] : [],
    },
  })));
}

/** Presses Archive on the project's own page in Settings. */
async function archive() {
  await act(async () => openProjectSettings(project));
  const button = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>(
      '[data-setting-id="project-archive"] button',
    );
    expect(found).not.toBeNull();
    return found!;
  }, 10_000);
  await act(async () => button.click());
}

const archived = () => loadArchivedProjects().map((entry) => entry.path);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockWindows("main");
  mockIPC(() => new Promise(() => {}), { shouldMockEvents: true });
});

afterEach(async () => {
  await act(async () => root.unmount());
  // The harness bridge unregisters its Tauri listeners on the next tick.
  await new Promise((resolve) => setTimeout(resolve, 0));
  document.body.replaceChildren();
  localStorage.clear();
  clearMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { answer: false, after: [] },
  { answer: true, after: [project] },
])("asks before archiving a project with unsaved files ($answer)", async ({ answer, after }) => {
  vi.mocked(ask).mockResolvedValue(answer);
  await open(true);
  await archive();
  expect(ask).toHaveBeenCalledExactlyOnceWith(
    "Archive this project with unsaved files?",
    { title: "MonoCode", kind: "warning" },
  );
  expect(archived()).toEqual(after);
}, 30_000);

it("archives without asking when everything is saved", async () => {
  await open(false);
  await archive();
  expect(ask).not.toHaveBeenCalled();
  expect(archived()).toEqual([project]);
}, 30_000);
