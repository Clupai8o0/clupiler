// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  operatorProject,
  type OperatorPolicy,
} from "../../features/agent-app/model/operatorPolicy";
import { saveOperatorPolicy } from "../../features/agent-app/data/operatorPolicyStore";
import {
  clearProjectProviders,
  projectChatsUseWorktrees,
} from "../../features/sessions/model/projectProviders";
import { OPEN_PROJECT_SETTINGS_EVENT } from "../../features/projects/model/projectSettingsOpen";
import { invoke } from "@tauri-apps/api/core";
import { useProjectMenu } from "./useProjectMenu";

const store = vi.hoisted(() => ({
  policy: null as OperatorPolicy | null,
  fail: null as Error | null,
  listeners: new Set<() => void>(),
}));

vi.mock("../../features/agent-app/data/operatorPolicyStore", () => ({
  loadOperatorPolicy: vi.fn(async () => store.policy),
  // The dialog's availability reads the usage settings; defaults are enough here.
  cachedRoutingSettings: () => ({ burn: { enabled: true, hours: 36, minLeft: 10 }, pace: true, reserve: { cursor: { keep: 50 } } }),
  saveOperatorPolicy: vi.fn(async (next: OperatorPolicy) => {
    if (store.fail) {
      throw store.fail;
    }
    store.policy = next;
    for (const listener of store.listeners) {
      listener();
    }
    return true;
  }),
  subscribeOperatorPolicy: (listener: () => void) => {
    store.listeners.add(listener);
    return () => {
      store.listeners.delete(listener);
    };
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (_command: string, args?: { path?: string }) => args?.path),
  convertFileSrc: (path: string) => path,
}));
vi.mock("../../platform/tauri/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/tauri/fs")>()),
  listExternalEditors: vi.fn(async () => []),
  revealPath: vi.fn(async () => undefined),
  openInExternalEditor: vi.fn(async () => undefined),
}));

const CLIENT_FOLDER = "/Users/me/work/acme";
const CLIENT_APP = "/Users/me/work/acme/app";
const PERSONAL_APP = "/Users/me/projects/notes";

let container: HTMLDivElement;
let root: Root;
let menu: ReturnType<typeof useProjectMenu>;

function Harness() {
  menu = useProjectMenu({ railOptions: false });
  return menu.element;
}

function policy(projects: OperatorPolicy["projects"] = {}): OperatorPolicy {
  return { version: 1, clientFolders: [CLIENT_FOLDER], projects };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openMenu(path: string) {
  await act(async () => root.render(createElement(Harness)));
  await flush();
  await act(async () => menu.open(path, 20, 20));
  await flush();
}

function item(label: string): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"], [role="menuitemcheckbox"]',
    ),
  ].find(
    (button) =>
      button.getAttribute("aria-label") === label ||
      button.textContent === label,
  );
  expect(found, `menu item ${label}`).toBeDefined();
  return found!;
}

function lastSaved(): OperatorPolicy {
  const calls = vi.mocked(saveOperatorPolicy).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]![0];
}

function verifyInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>("#operator-verify-command")!;
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickSave() {
  const save = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Check command"] button',
    ),
  ].find((button) => button.textContent === "Save")!;
  await act(async () => save.click());
  await flush();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.policy = policy();
  store.fail = null;
  store.listeners.clear();
  vi.mocked(saveOperatorPolicy).mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("project menu access items", () => {
  it("opens the project's own page in Settings", async () => {
    const opened: string[] = [];
    const listen = (event: Event) =>
      opened.push((event as CustomEvent<string>).detail);
    window.addEventListener(OPEN_PROJECT_SETTINGS_EVENT, listen);
    try {
      await openMenu(PERSONAL_APP);
      await act(async () => item("Project settings…").click());
    } finally {
      window.removeEventListener(OPEN_PROJECT_SETTINGS_EVENT, listen);
    }
    expect(opened).toEqual([PERSONAL_APP]);
  });

  it("shows a project under a client folder as a client project", async () => {
    await openMenu(CLIENT_APP);
    const client = item("Private project");
    expect(client.getAttribute("role")).toBe("menuitemcheckbox");
    expect(client.getAttribute("aria-checked")).toBe("true");
    expect(client.getAttribute("aria-description")).toBe(
      "Other projects can't see its chats, and only Claude Code, Codex and Antigravity run here.",
    );
    expect(item("Let chats run other chats").getAttribute("aria-checked")).toBe("true");
  });

  it.each([CLIENT_APP, CLIENT_APP.toUpperCase()])("turns off inherited client status for %s", async (path) => {
    await openMenu(path);
    await act(async () => item("Private project").click());
    await flush();
    const saved = lastSaved();
    expect(saved.projects[path]?.client).toBe(false);
    expect(operatorProject(saved, path).client).toBe(false);
    // The menu closes once the save lands.
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("removes the rule when a project outside client folders is turned off", async () => {
    store.policy = policy({ [PERSONAL_APP]: { client: true } });
    await openMenu(PERSONAL_APP);
    expect(item("Private project").getAttribute("aria-checked")).toBe("true");
    await act(async () => item("Private project").click());
    await flush();
    expect(lastSaved().projects[PERSONAL_APP]?.client).toBeUndefined();
    expect(operatorProject(lastSaved(), PERSONAL_APP).client).toBe(false);
  });

  it("turns a personal project into a client project", async () => {
    await openMenu(PERSONAL_APP);
    expect(item("Private project").getAttribute("aria-checked")).toBe("false");
    await act(async () => item("Private project").click());
    await flush();
    expect(lastSaved().projects[PERSONAL_APP]?.client).toBe(true);
  });

  it("switches worktrees per chat off and on for one project", async () => {
    clearProjectProviders(PERSONAL_APP);
    await openMenu(PERSONAL_APP);
    expect(item("Own copy of the code per chat").getAttribute("aria-checked")).toBe("true");
    await act(async () => item("Own copy of the code per chat").click());
    expect(projectChatsUseWorktrees(PERSONAL_APP)).toBe(false);
    expect(projectChatsUseWorktrees(CLIENT_APP)).toBe(true);
    // The menu stays open and shows the new state.
    expect(item("Own copy of the code per chat").getAttribute("aria-checked")).toBe("false");
    await act(async () => item("Own copy of the code per chat").click());
    expect(projectChatsUseWorktrees(PERSONAL_APP)).toBe(true);
  });

  it("switches Operator off, and back on by removing the field", async () => {
    await openMenu(PERSONAL_APP);
    await act(async () => item("Let chats run other chats").click());
    await flush();
    expect(lastSaved().projects[PERSONAL_APP]?.operator).toBe(false);

    await act(async () => menu.open(PERSONAL_APP, 20, 20));
    await flush();
    expect(item("Let chats run other chats").getAttribute("aria-checked")).toBe("false");
    await act(async () => item("Let chats run other chats").click());
    await flush();
    expect(lastSaved().projects[PERSONAL_APP]?.operator).toBeUndefined();
  });

  it("keeps the menu open and shows the error when a save fails", async () => {
    store.fail = new Error("disk full");
    await openMenu(PERSONAL_APP);
    await act(async () => item("Let chats run other chats").click());
    await flush();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "disk full",
    );
  });
});

describe("verify command popover", () => {
  it("saves the trimmed command", async () => {
    await openMenu(PERSONAL_APP);
    await act(async () => item("Check command…").click());
    expect(document.querySelector('[aria-label="Check command"]')).not.toBeNull();
    expect(verifyInput().placeholder).toBe("npm test");
    typeInto(verifyInput(), "  npm run check  ");
    await clickSave();
    expect(lastSaved().projects[PERSONAL_APP]?.verifyCommand).toBe(
      "npm run check",
    );
    expect(document.querySelector('[aria-label="Check command"]')).toBeNull();
  });

  it("removes the command when saved empty", async () => {
    store.policy = policy({ [PERSONAL_APP]: { verifyCommand: "npm test" } });
    await openMenu(PERSONAL_APP);
    await act(async () => item("Check command…").click());
    expect(verifyInput().value).toBe("npm test");
    typeInto(verifyInput(), "   ");
    await clickSave();
    expect(operatorProject(lastSaved(), PERSONAL_APP).verifyCommand).toBeUndefined();
  });

  it("refuses a command over 2000 characters", async () => {
    await openMenu(PERSONAL_APP);
    await act(async () => item("Check command…").click());
    typeInto(verifyInput(), "x".repeat(2001));
    await clickSave();
    expect(saveOperatorPolicy).not.toHaveBeenCalled();
    expect(
      document.querySelector('[aria-label="Check command"] [role="alert"]')
        ?.textContent,
    ).toContain("2,000");
  });

  it("closes on Escape without saving", async () => {
    await openMenu(PERSONAL_APP);
    await act(async () => item("Check command…").click());
    typeInto(verifyInput(), "npm test");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.querySelector('[aria-label="Check command"]')).toBeNull();
    expect(saveOperatorPolicy).not.toHaveBeenCalled();
  });
});

describe("What can run here dialog", () => {
  it("lists the item right after Verify command… and opens the dialog", async () => {
    await openMenu(CLIENT_APP);
    const labels = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"], [role="menuitemcheckbox"]',
      ),
    ].map((button) => button.getAttribute("aria-label") ?? button.textContent);
    const verifyIdx = labels.indexOf("Check command…");
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(labels[verifyIdx + 1]).toBe("What can run here…");

    await act(async () => item("What can run here…").click());
    await flush();

    const dialog = document.querySelector("[data-project-models-dialog]");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("What can run here");
    expect(dialog?.textContent).toContain(
      "Private project: only Claude Code, Codex and Antigravity can run here.",
    );

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.querySelector("[data-project-models-dialog]")).toBeNull();
  });

  it("lists nothing until it knows whether the project is private", async () => {
    await openMenu(PERSONAL_APP);
    const answers: (() => void)[] = [];
    const rest = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) =>
      command === "operator_path_canonical"
        ? new Promise<string>((resolve) => {
            answers.push(() => resolve((args as { path: string }).path));
          })
        : rest(command, args));
    try {
      await act(async () => item("What can run here…").click());
      const dialog = document.querySelector("[data-project-models-dialog]")!;
      expect(dialog.textContent).toContain("Checking what this project allows…");
      expect(dialog.querySelector("section")).toBeNull();

      await act(async () => answers.splice(0).forEach((answer) => answer()));
      await flush();
      expect(dialog.textContent).not.toContain("Checking");
      expect(dialog.querySelector("section")).not.toBeNull();
    } finally {
      vi.mocked(invoke).mockImplementation(rest);
    }
  });
});
