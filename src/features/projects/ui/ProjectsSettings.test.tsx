// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { pickFolders } from "../../../platform/tauri/fs";
import { loadOperatorPolicy, saveOperatorPolicy } from "../../agent-app/data/operatorPolicyStore";
import type { OperatorPolicy } from "../../agent-app/model/operatorPolicy";
import * as availability from "../../orchestration/model/modelAvailability";
import {
  loadProjectProviderSettings,
  setProjectChatsUseWorktrees,
  setProjectFullAccess,
} from "../../sessions/model/projectProviders";
import {
  loadTabGroupColors,
  loadTabGroupCustomColors,
  loadTabGroupLabels,
  loadTabGroupMascots,
  notifyTabGroupLogosChanged,
  saveTabGroupLabel,
  saveTabGroupLogo,
} from "../../workspace/model/tabGroups";
import { loadProjectGroupAssignments, loadProjectGroups, saveProjectGroups } from "../model/projectGroups";
import { loadPinnedProjects, toggleProjectPin } from "../model/recents";
import { ProjectsSettings, type ProjectsSettingsProps } from "./ProjectsSettings";

const store = vi.hoisted(() => ({
  policy: { version: 1, clientFolders: [], projects: {} } as OperatorPolicy,
  listeners: new Set<() => void>(),
}));

vi.mock("../../agent-app/data/operatorPolicyStore", () => ({
  loadOperatorPolicy: vi.fn(async () => store.policy),
  saveOperatorPolicy: vi.fn(async (next: OperatorPolicy, from: OperatorPolicy) => {
    if (store.policy !== from) return false;
    store.policy = next;
    for (const listener of store.listeners) listener();
    return true;
  }),
  subscribeOperatorPolicy: (listener: () => void) => {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => path,
}));
vi.mock("../../../platform/tauri/fs", async (original) => ({
  ...(await original<typeof import("../../../platform/tauri/fs")>()),
  pickFolders: vi.fn(async () => []),
}));
vi.mock("../../settings/model/sounds", () => ({ playCue: vi.fn() }));
vi.mock("../model/projectData", () => ({ projectSessionCount: async () => 0 }));

const alpha = "/Users/me/code/alpha";
const beta = "/Users/me/code/beta";
const folder = "/Users/me/clients";
const client = `${folder}/acorn`;
const onProjectChange = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
    clear: () => data.clear(),
  });
  store.policy = { version: 1, clientFolders: [], projects: {} };
  store.listeners.clear();
  vi.clearAllMocks();
  vi.mocked(pickFolders).mockReset();
  vi.mocked(invoke).mockImplementation(async (command, args) =>
    command === "operator_path_canonical" && args && "path" in args ? args.path : undefined,
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(project: string | null = null, props: Partial<ProjectsSettingsProps> = {}) {
  await act(async () =>
    root.render(
      <ProjectsSettings cwd={alpha} project={project} onProjectChange={onProjectChange} {...props} />,
    ),
  );
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent) === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}

function checked(label: string) {
  return button(label).getAttribute("aria-checked") === "true";
}

async function click(label: string) {
  await act(async () => button(label).click());
}

function input(label: string) {
  return document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
}

function type(label: string, value: string) {
  const field = input(label);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function key(label: string, key: string) {
  await act(async () => {
    input(label).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function publish(policy: OperatorPolicy) {
  await act(async () => {
    store.policy = policy;
    for (const listener of store.listeners) listener();
  });
}

describe("Projects settings list", () => {
  it("keeps the private switch separate from the open button and opens by path", async () => {
    saveTabGroupLabel(alpha, "My app");
    await render();
    expect(container.querySelector("button button")).toBeNull();
    expect(button("Open My app").textContent).toContain("~/code/alpha");
    await click("Private: My app");
    expect(store.policy.projects[alpha]).toEqual({ client: true });
    expect(checked("Private: My app")).toBe(true);
    expect(onProjectChange).not.toHaveBeenCalled();
    await click("Open My app");
    expect(onProjectChange).toHaveBeenCalledWith(alpha);
  });

  it("sorts pins first then by opened time, showing only relevant badges", async () => {
    toggleProjectPin(client);
    setProjectFullAccess(alpha, false);
    setProjectChatsUseWorktrees(alpha, false);
    store.policy.projects = { [alpha]: { operator: false }, [beta]: { operator: false, client: true } };
    await render(null, {
      recents: [
        { path: alpha, openedAt: 3 },
        { path: beta, openedAt: 5 },
        { path: client, openedAt: 1 },
      ],
    });
    const names = [...container.querySelectorAll('[aria-label^="Open "]')].map((node) =>
      node.getAttribute("aria-label"),
    );
    expect(names).toEqual(["Open acorn", "Open beta", "Open alpha"]);
    expect(button("Open acorn").textContent).toContain("Pinned");
    for (const badge of ["Asks first", "Works in folder"]) {
      expect(button("Open alpha").textContent).toContain(badge);
      expect(button("Open beta").textContent).not.toContain(badge);
    }
    for (const name of ["alpha", "beta"]) {
      expect(button(`Open ${name}`).textContent).toContain("Kept to itself");
    }
    expect(button("Open acorn").textContent).not.toContain("Kept to itself");
  });

  it("filters more than eight projects by name or path and clears with Escape", async () => {
    await render(null, { cwd: "" });
    expect(container.textContent).toContain("Open a project and it will show up here.");
    const recents = Array.from({ length: 8 }, (_, index) => ({
      path: `/data/team${index}/app${index}`,
      openedAt: index,
    }));
    await render(null, { recents, cwd: "" });
    expect(input("Find a project")).toBeNull();
    act(() => saveTabGroupLabel(alpha, "Volcano"));
    await render(null, { recents });
    type("Find a project", "VOLC");
    expect(button("Open Volcano")).toBeDefined();
    expect(container.textContent).not.toContain("app6");
    type("Find a project", "team6/");
    expect(button("Open app6")).toBeDefined();
    expect(container.textContent).not.toContain("Volcano");
    type("Find a project", "nothing");
    expect(container.textContent).toContain("No project matches.");
    await key("Find a project", "Escape");
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(9);
  });

  it("deduplicates picked folders and handles remove, cancellation and picker errors", async () => {
    await render(null, { cwd: client });
    expect(container.textContent).toContain("No private folders.");
    vi.mocked(pickFolders).mockResolvedValueOnce([folder, folder + "/"]);
    await click("Add folder…");
    expect(store.policy.clientFolders).toEqual([folder]);
    expect(checked("Private: acorn")).toBe(true);
    vi.mocked(pickFolders).mockResolvedValueOnce([folder]).mockResolvedValueOnce([]);
    await click("Add folder…");
    await click("Add folder…");
    expect(saveOperatorPolicy).toHaveBeenCalledTimes(1);
    await click("Remove ~/clients");
    expect(store.policy.clientFolders).toEqual([]);
    expect(checked("Private: acorn")).toBe(false);
    vi.mocked(pickFolders).mockRejectedValueOnce(new Error("denied"));
    await click("Add folder…");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not open the folder picker: denied",
    );
  });
});

describe("Projects that are not listed", () => {
  it("still reaches a closed project that has its own rule", async () => {
    store.policy.projects = { [beta]: { client: true }, [alpha]: { verifyCommand: "make" } };
    await render();
    const group = [...container.querySelectorAll("section")].find((node) =>
      node.querySelector("h2")?.textContent === "Not in your list")!;
    expect(group.textContent).toContain("~/code/beta");
    expect(group.textContent).not.toContain("~/code/alpha");
    expect(checked("Private: beta")).toBe(true);
    await click("Private: beta");
    expect(store.policy.projects[beta]).toBeUndefined();
    expect(container.textContent).not.toContain("Not in your list");
  });
});

describe("Project policy", () => {
  it("explains inherited privacy, keeps chat control editable, and drops the override when privacy is restored", async () => {
    store.policy.clientFolders = [folder];
    await render(client);
    expect(container.textContent).toContain("On because it is inside ~/clients.");
    expect(checked("Let chats run other chats")).toBe(true);
    expect(container.textContent).toContain("in this project only, because it is private");
    await click("Let chats run other chats");
    expect(store.policy.projects[client]).toEqual({ operator: false });
    expect(checked("Private project")).toBe(true);
    await click("Let chats run other chats");
    expect(store.policy.projects[client]).toBeUndefined();
    await click("Private project");
    expect(store.policy.projects[client]).toEqual({ client: false });
    expect(container.textContent).not.toContain("On because");
    expect(container.textContent).toContain("Private projects stay out of reach.");
    expect(checked("Let chats run other chats")).toBe(true);
    await click("Private project");
    expect(store.policy.projects[client]).toBeUndefined();
    expect(checked("Private project")).toBe(true);
    await publish({ ...store.policy, projects: { [client]: { client: true } } });
    expect(container.textContent).not.toContain("On because");
  });

  it("checks the real path again after saving an exception for a linked folder", async () => {
    store.policy.clientFolders = [folder];
    vi.mocked(invoke).mockImplementation(async (_, args) =>
      args && "path" in args ? (args.path === alpha ? client : args.path) : folder,
    );
    await render(alpha);
    expect(checked("Private project")).toBe(true);
    expect(container.textContent).toContain("On because it is inside ~/clients.");
    await click("Private project");
    // The folder it links to is the one that was private.
    expect(store.policy.projects).toEqual({ [client]: { client: false } });
    expect(checked("Private project")).toBe(false);
    await click("Private project");
    expect(store.policy.projects).toEqual({});
    expect(checked("Private project")).toBe(true);
  });

  it("shows and changes what the folder a project links to decides", async () => {
    vi.mocked(invoke).mockImplementation(async (_, args) =>
      args && "path" in args ? (args.path === alpha ? beta : args.path) : undefined,
    );
    store.policy.projects[beta] = { operator: false, verifyCommand: "make check" };
    await render(alpha);
    expect(checked("Let chats run other chats")).toBe(false);
    expect(input("Check command").value).toBe("make check");
    await click("Let chats run other chats");
    expect(checked("Let chats run other chats")).toBe(true);
    expect(store.policy.projects).toEqual({ [beta]: { verifyCommand: "make check" } });
    type("Check command", "");
    await click("Save");
    expect(input("Check command").value).toBe("");
    expect(store.policy.projects[beta]).toEqual({ verifyCommand: "make check" });
  });

  it("ignores late checks for an earlier project or policy and keeps the sync answer on rejection", async () => {
    const oldPath = deferred<boolean>();
    const oldPolicy = deferred<boolean>();
    vi.spyOn(availability, "windowProjectClient")
      .mockReturnValueOnce(oldPath.promise)
      .mockReturnValueOnce(oldPolicy.promise)
      .mockRejectedValueOnce(new Error("unavailable"));
    await render(alpha);
    await render(beta);
    await act(async () => oldPath.resolve(true));
    // Still being checked: no switch, rather than one that says "not private".
    expect(container.querySelector("#setting-project-private button")).toBeNull();
    await publish({ ...store.policy, projects: { [beta]: { client: true } } });
    await act(async () => oldPolicy.resolve(false));
    expect(checked("Private project")).toBe(true);
  });

  it("never shows a private project as open when the rules can't be read", async () => {
    vi.mocked(loadOperatorPolicy).mockRejectedValueOnce(new Error("unreadable policy"));
    await render();
    const row = container.querySelector(`[role="group"][aria-label="${alpha}"]`)!;
    expect(row.textContent).toContain("Can't tell");
    expect(row.querySelector("button")).toBeNull();
    await publish({ ...store.policy, projects: { [alpha]: { client: true } } });
    expect(checked("Private: alpha")).toBe(true);
  });

  it("shows no policy switch on a failed load, then recovers on a store update", async () => {
    vi.mocked(loadOperatorPolicy).mockRejectedValueOnce(new Error("unreadable policy"));
    await render(alpha);
    for (const id of ["project-private", "project-operator"]) {
      const row = container.querySelector(`#setting-${id}`)!;
      expect(row.querySelector("button")).toBeNull();
      expect(row.querySelector('[role="status"]')?.textContent).toBe("Can't tell");
    }
    expect(input("Check command").disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("unreadable policy");
    await publish(store.policy);
    expect(button("Private project").disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("serializes two quick toggles and keeps the first edit across navigation", async () => {
    const pending = deferred<void>();
    vi.mocked(saveOperatorPolicy).mockImplementationOnce(async (next) => {
      await pending.promise;
      store.policy = next;
      return true;
    });
    await render(null, { recents: [{ path: beta, openedAt: 2 }] });
    await act(async () => {
      button("Private: alpha").click();
      button("Private: beta").click();
    });
    expect(saveOperatorPolicy).toHaveBeenCalledTimes(1);
    await render(beta);
    await act(async () => pending.resolve());
    expect(saveOperatorPolicy).toHaveBeenCalledTimes(2);
    expect(store.policy.projects).toEqual({ [alpha]: { client: true }, [beta]: { client: true } });
    expect(checked("Private project")).toBe(true);
  });

  it("shows a failed save and builds the next edit on the last stored policy", async () => {
    vi.mocked(saveOperatorPolicy).mockRejectedValueOnce(new Error("disk full"));
    await render(alpha);
    await act(async () => {
      button("Private project").click();
      button("Let chats run other chats").click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not save: disk full");
    expect(checked("Private project")).toBe(false);
    expect(checked("Let chats run other chats")).toBe(false);
    expect(store.policy.projects[alpha]).toEqual({ operator: false });
    await click("Private project");
    expect(store.policy.projects[alpha]).toEqual({ operator: false, client: true });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps changes published while a privacy edit was resolving a path", async () => {
    await render(alpha);
    const realPath = deferred<string>();
    vi.mocked(invoke).mockImplementationOnce(() => realPath.promise);
    await click("Private project");
    expect(store.policy.projects).toEqual({});
    await publish({ ...store.policy, projects: { [alpha]: { verifyCommand: "make" } } });
    await act(async () => realPath.resolve(alpha));
    expect(store.policy.projects[alpha]).toEqual({ client: true, verifyCommand: "make" });
  });
});

describe("Project detail", () => {
  it("saves a trimmed check command with Enter or Save, rejects long commands and clears the rule", async () => {
    await render(alpha);
    expect(container.textContent).not.toContain("Save");
    type("Check command", "  npm test ");
    await key("Check command", "Enter");
    expect(store.policy.projects[alpha]).toEqual({ verifyCommand: "npm test" });
    expect(input("Check command").value).toBe("npm test");
    expect(container.textContent).not.toContain("Save");
    type("Check command", "x".repeat(2001));
    await key("Check command", "Enter");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("2,000");
    expect(button("Save").disabled).toBe(true);
    expect(saveOperatorPolicy).toHaveBeenCalledTimes(1);
    await key("Check command", "Escape");
    expect(input("Check command").value).toBe("npm test");
    type("Check command", " ");
    await click("Save");
    expect(store.policy.projects[alpha]).toBeUndefined();
  });

  it("keeps Escape local to inputs, restores saved values and discards drafts on a project switch", async () => {
    store.policy.projects[alpha] = { verifyCommand: "make" };
    await render(alpha);
    const close = vi.fn();
    window.addEventListener("keydown", close);
    try {
      for (const label of ["Check command", "Name"]) {
        type(label, "discard");
        await key(label, "Escape");
        expect(input(label).value).toBe(label === "Name" ? "alpha" : "make");
        type(label, "unsaved");
      }
      expect(close).not.toHaveBeenCalled();
      await render(beta);
      expect(input("Name").value).toBe("beta");
      expect(input("Check command").value).toBe("");
      expect(saveOperatorPolicy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", close);
    }
  });

  it("stores new chat options, reacts to outside changes and explains what a remote project can't do", async () => {
    await render(alpha, { children: <h2>Extra settings</h2> });
    expect([...container.querySelectorAll("h2")].map((node) => node.textContent)).toEqual([
      "Privacy and access",
      "New chats",
      "Extra settings",
      "Look",
      "Manage",
    ]);
    await click("Full access for new chats");
    await click("Own copy of the code per chat");
    expect(loadProjectProviderSettings(alpha)).toEqual({ askForApprovals: true, stayInFolder: true });
    act(() => setProjectFullAccess(alpha, true));
    expect(checked("Full access for new chats")).toBe(true);
    expect(container.querySelector("#setting-project-delete")).toBeNull();
    expect(container.querySelector("#setting-project-archive")).toBeNull();
    const remote = "remote://host/code/other";
    act(() => setProjectChatsUseWorktrees(remote, false));
    await render(remote);
    for (const id of ["project-own-copy", "project-folder"]) {
      const row = container.querySelector(`#setting-${id}`)!;
      expect(row.textContent).toContain("on another machine");
      expect(row.querySelector("button")).toBeNull();
    }
    await render(null, { cwd: remote });
    expect(button("Open other").textContent).not.toContain("Works in folder");
  });

  it("renames on Enter and blur, restores the folder name and refreshes external appearance and pins", async () => {
    await render(alpha);
    type("Name", "  Toolbox ");
    await key("Name", "Enter");
    expect(loadTabGroupLabels()[alpha]).toBe("Toolbox");
    expect(container.querySelector("h1")?.textContent).toBe("Toolbox");
    input("Name").focus();
    type("Name", "");
    act(() => input("Name").blur());
    expect(loadTabGroupLabels()[alpha]).toBeUndefined();
    expect(container.querySelector("h1")?.textContent).toBe("alpha");
    await click("Keep at the top");
    expect(loadPinnedProjects()).toEqual([alpha]);
    act(() => {
      toggleProjectPin(alpha);
      saveTabGroupLabel(alpha, "Renamed");
      saveTabGroupLogo(alpha, "/icons/alpha.png");
      notifyTabGroupLogosChanged();
    });
    expect(checked("Keep at the top")).toBe(false);
    expect(input("Name").value).toBe("Renamed");
    expect(container.querySelector("header img")?.getAttribute("src")).toContain("/icons/alpha.png");
    await click("Remove picture");
    expect(container.querySelector("header img")).toBeNull();
  });

  it("follows a name, color or picture another window saved", async () => {
    await render(alpha);
    // Another window's write reaches this one as a storage event alone.
    const saveElsewhere = (key: string, value: string) =>
      act(() => {
        localStorage.setItem(key, JSON.stringify({ [alpha]: value }));
        window.dispatchEvent(new StorageEvent("storage", { key }));
      });
    saveElsewhere("monocode:tab-group:labels", "Elsewhere");
    expect(container.querySelector("h1")?.textContent).toBe("Elsewhere");
    saveElsewhere("monocode:tab-group:mascots", "frog");
    expect(button("Mascot frog").getAttribute("aria-pressed")).toBe("true");
    act(() => {
      localStorage.setItem("monocode.projectGroups", '[{"id":"tools","name":"Tools","collapsed":false}]');
      localStorage.setItem("monocode.projectGroupAssignments", JSON.stringify({ [alpha]: "tools" }));
      window.dispatchEvent(new StorageEvent("storage", { key: "monocode.projectGroupAssignments" }));
    });
    expect(container.querySelector("#setting-project-group")?.textContent).toContain("Tools");
    saveElsewhere("monocode:tab-group:logos", "/icons/alpha.png");
    expect(container.querySelector("header img")?.getAttribute("src")).toContain("/icons/alpha.png");
  });

  it("changes mascots, palette and custom color", async () => {
    await render(alpha);
    await click("Mascot frog");
    expect(loadTabGroupMascots()[alpha]).toBe("frog");
    expect(button("Mascot frog").getAttribute("aria-pressed")).toBe("true");
    await click("Color 3");
    expect(loadTabGroupColors()[alpha]).toBe(2);
    await click("Custom color");
    expect(document.activeElement).toBe(input("Hex color"));
    type("Hex color", "#345678");
    expect(loadTabGroupCustomColors()[alpha]).toBe("#345678");
    await key("Hex color", "Escape");
    expect(input("Hex color")).toBeNull();
    expect(document.activeElement).toBe(button("Custom color"));
  });

  it("assigns existing and new groups and supports clearing the assignment", async () => {
    saveProjectGroups([{ id: "tools", name: "Tools", collapsed: false }]);
    await render(alpha);
    await click("Group: No group");
    await click("Tools");
    expect(loadProjectGroupAssignments()[alpha]).toBe("tools");
    await click("Group: Tools");
    const options = document.querySelector('[role="listbox"]')!;
    expect(document.activeElement).toBe(options);
    for (const key of ["ArrowDown", "Enter"]) {
      await act(async () => {
        options.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    }
    const created = loadProjectGroups()[1];
    expect(created.name).toBe("New group");
    expect(loadProjectGroupAssignments()[alpha]).toBe(created.id);
    await click("Group: New group");
    await click("No group");
    expect(loadProjectGroupAssignments()[alpha]).toBeUndefined();
  });

  it("archives immediately and deletes only after confirmation, then returns to the list", async () => {
    const archive = vi.fn();
    const remove = vi.fn();
    await render(beta, { onArchiveProject: archive, onDeleteProject: remove });
    await click("Archive");
    expect(archive).toHaveBeenCalledWith(beta);
    expect(onProjectChange).toHaveBeenCalledWith(null);
    expect(archive.mock.invocationCallOrder[0]).toBeLessThan(onProjectChange.mock.invocationCallOrder[0]);
    onProjectChange.mockClear();
    await click("Delete…");
    expect(remove).not.toHaveBeenCalled();
    await click("Cancel");
    expect(onProjectChange).not.toHaveBeenCalled();
    await click("Delete…");
    await click("Delete");
    expect(remove).toHaveBeenCalledWith(beta);
    expect(onProjectChange).toHaveBeenCalledWith(null);
    expect(remove.mock.invocationCallOrder[0]).toBeLessThan(onProjectChange.mock.invocationCallOrder[0]);
  });
});
