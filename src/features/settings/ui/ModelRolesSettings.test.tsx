// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorPolicy } from "../../agent-app/model/operatorPolicy";
import { saveOperatorPolicy } from "../../agent-app/data/operatorPolicyStore";
import { DEFAULT_ROUTING } from "../../orchestration/model/routingPolicy";
import { clearFeatureSwitchTestOverride, forceAllFeaturesOn } from "../../switches/model/featureSwitches";
import { ModelRolesSettings, ProjectModelRoles } from "./ModelRolesSettings";

const store = vi.hoisted(() => ({
  policy: null as OperatorPolicy | null,
  fail: null as Error | null,
  listeners: new Set<() => void>(),
}));

vi.mock("../../agent-app/data/operatorPolicyStore", () => ({
  loadOperatorPolicy: vi.fn(async () => store.policy),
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

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: (id: string) => id === "claude" || id === "codex",
  hasProbedHarnessAvailability: () => true,
  getHarnessAvailabilitySnapshot: () => 0,
  subscribeHarnessAvailability: () => () => {},
  probeHarnessAvailability: async () => {},
  harnessUnavailableHint: () => "",
}));

vi.mock("../../sessions/model/models", () => ({
  modelsFor: (harness: string) => {
    if (harness === "claude") {
      return [
        { id: "claude:opus-5-5", harness: "claude", name: "Claude Opus 5.5" },
        { id: "claude:sonnet-5", harness: "claude", name: "Claude Sonnet 5" },
      ];
    }
    if (harness === "codex") {
      return [{ id: "codex:gpt-5.4", harness: "codex", name: "GPT-5.4" }];
    }
    return [];
  },
}));

let container: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(onOpenProjects?: () => void) {
  await act(async () => root.render(createElement(ModelRolesSettings, { onOpenProjects })));
  await flush();
}

async function renderProject(project: string) {
  await act(async () => root.render(createElement(ProjectModelRoles, { project })));
  await flush();
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent) === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}

function lastSaved(): OperatorPolicy {
  const calls = vi.mocked(saveOperatorPolicy).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]![0];
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.policy = {
    version: 1,
    clientFolders: [],
    projects: {},
    models: {
      lead: [
        { harness: "claude", model: "claude:opus-5-5", weight: 60 },
        { harness: "codex", model: "codex:gpt-5.4", weight: 55 },
      ],
    },
  };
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

const heldCursor = { ...DEFAULT_ROUTING, reserve: { cursor: { keep: 50 } } };

describe("ModelRolesSettings", () => {
  it("holds no plan back until one is added", async () => {
    await render();
    expect(container.querySelector('input[aria-label^="Keep "]')).toBeNull();
    expect([...container.querySelectorAll('select[aria-label="Add to reserve"] option')].map((node) => node.textContent))
      .toContain("Cursor");
  });

  it("restores Cursor reserve to 50 when cleared and blurred", async () => {
    store.policy = { ...store.policy!, routing: heldCursor };
    await render();
    const keep = container.querySelector<HTMLInputElement>('input[aria-label="Keep Cursor in reserve"]')!;
    act(() => keep.focus());
    setInputValue(keep, "");
    expect(keep.value).toBe("");
    act(() => keep.blur());
    await flush();
    expect(keep.value).toBe("50");
    expect(saveOperatorPolicy).not.toHaveBeenCalled();
  });

  it("leaves agents that are switched off out of the reserve list", async () => {
    store.policy = {
      ...store.policy!,
      routing: { burn: { enabled: true, hours: 36, minLeft: 10 }, pace: true, reserve: { hermes: { keep: 20 } } },
    };
    const listed = () => ({
      add: [...container.querySelectorAll('select[aria-label="Add to reserve"] option')].map((node) => node.textContent),
      kept: !!container.querySelector('input[aria-label="Keep Hermes Agent in reserve"]'),
    });
    try {
      forceAllFeaturesOn(true);
      await render();
      expect(listed().kept).toBe(true);
      expect(listed().add).toContain("Devin");
      act(() => root.render(null));
      forceAllFeaturesOn(false);
      await render();
      expect(listed().kept).toBe(false);
      expect(listed().add).not.toContain("Devin");
      expect(listed().add).toContain("Codex");
      // Switched off is not removed: its reserve is still in the file.
      expect(saveOperatorPolicy).not.toHaveBeenCalled();
    } finally {
      clearFeatureSwitchTestOverride();
    }
  });

  it("saves clamped usage numbers only on Enter or blur", async () => {
    await render();
    const hours = container.querySelector<HTMLInputElement>('input[aria-label="Hours before reset"]')!;
    act(() => hours.focus());
    setInputValue(hours, "4");
    setInputValue(hours, "400");
    expect(saveOperatorPolicy).not.toHaveBeenCalled();
    act(() => { hours.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    expect(lastSaved().routing?.burn.hours).toBe(336);
    const left = container.querySelector<HTMLInputElement>('input[aria-label="Minimum percent left"]')!;
    act(() => left.focus());
    setInputValue(left, "32.6");
    expect(saveOperatorPolicy).toHaveBeenCalledTimes(1);
    act(() => left.blur());
    await flush();
    expect(lastSaved().routing?.burn.minLeft).toBe(33);
  });

  it("keeps a usage setting another window saved a moment ago", async () => {
    await render();
    const routing = { burn: { enabled: false, hours: 12, minLeft: 20 }, pace: true, reserve: {} };
    store.policy = { ...store.policy!, routing };
    await act(async () => button("Balance by pace").click());
    await flush();
    expect(lastSaved().routing).toMatchObject({ ...routing, pace: false });
  });

  it("edits plan usage and the reserve list, and shows why a model comes first", async () => {
    localStorage.setItem("monocode.smoke.accounts", JSON.stringify({
      "codex:default": { plan: "Pro", usedPercent: 57, resetsAt: "+14h", windowMinutes: 10_080 },
    }));
    store.policy = { ...store.policy!, routing: heldCursor };
    try {
      await render();
      const control = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
      expect(container.textContent).toContain("Using up first");
      expect(control("Lead models").textContent).toContain("Codex first: 43% left, resets in 14h");
      await act(async () => control("Use up a plan before it resets").click());
      await act(async () => control("Balance by pace").click());
      await act(async () => control("Remove Cursor from reserve").click());
      await flush();
      expect(lastSaved().routing).toMatchObject({ burn: { enabled: false }, pace: false, reserve: {} });
      expect(lastSaved().projects).toEqual({});
      setSelectValue(container.querySelector('select[aria-label="Add to reserve"]')!, "codex");
      await flush();
      const keep = container.querySelector<HTMLInputElement>('input[aria-label="Keep Codex in reserve"]')!;
      act(() => keep.focus());
      setInputValue(keep, "43");
      act(() => keep.blur());
      await flush();
      expect(lastSaved().routing?.reserve).toEqual({ codex: { keep: 43 } });
      expect(container.textContent).toContain("In reserve");
    } finally {
      localStorage.clear();
    }
  });

  it("saves the new table when a weight changes and updates rank badges", async () => {
    await render();

    const weightInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Weight for GPT-5.4 as Lead"]',
    )!;
    expect(weightInput).not.toBeNull();
    expect(weightInput.value).toBe("55");

    setInputValue(weightInput, "80");
    await flush();

    expect(lastSaved().models?.lead).toEqual([
      { harness: "claude", model: "claude:opus-5-5", weight: 60 },
      { harness: "codex", model: "codex:gpt-5.4", weight: 80 },
    ]);

    const leadList = container.querySelector('[aria-label="Lead models"]')!;
    const rows = [...leadList.querySelectorAll("li")];
    expect(rows[0]!.textContent).toContain("Claude Opus 5.5");
    expect(rows[0]!.textContent).toContain("2nd");
    expect(rows[1]!.textContent).toContain("GPT-5.4");
    expect(rows[1]!.textContent).toContain("1st");
  });

  it("reorders rows when Move up is clicked", async () => {
    await render();

    const leadList = container.querySelector('[aria-label="Lead models"]')!;
    const moveUpButtons = [
      ...leadList.querySelectorAll<HTMLButtonElement>('button[aria-label="Move up"]'),
    ];
    expect(moveUpButtons[0]!.disabled).toBe(true);
    expect(moveUpButtons[1]!.disabled).toBe(false);

    await act(async () => moveUpButtons[1]!.click());
    await flush();

    expect(lastSaved().models?.lead).toEqual([
      { harness: "codex", model: "codex:gpt-5.4", weight: 55 },
      { harness: "claude", model: "claude:opus-5-5", weight: 60 },
    ]);
  });

  it("adds a model at weight 50 from the role select", async () => {
    await render();

    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Add a model to Lead"]',
    )!;
    setSelectValue(select, "claude\u0000claude:sonnet-5");
    await flush();

    expect(lastSaved().models?.lead).toEqual([
      { harness: "claude", model: "claude:opus-5-5", weight: 60 },
      { harness: "codex", model: "codex:gpt-5.4", weight: 55 },
      { harness: "claude", model: "claude:sonnet-5", weight: 50 },
    ]);
  });

  it("hides the plan numbers while using a plan up first is off", async () => {
    await render();
    const hours = () => container.querySelector('input[aria-label="Hours before reset"]');
    expect(hours()).not.toBeNull();
    await act(async () => button("Use up a plan before it resets").click());
    await flush();
    expect(hours()).toBeNull();
    expect(container.querySelector('input[aria-label="Minimum percent left"]')).toBeNull();
    expect(lastSaved().routing?.burn).toMatchObject({ enabled: false, hours: 36, minLeft: 10 });
  });

  it("links to the projects page, where one project gets its own lists", async () => {
    const onOpenProjects = vi.fn();
    await render(onOpenProjects);
    await act(async () => button("Pick a project").click());
    expect(onOpenProjects).toHaveBeenCalledOnce();
  });

  it("shows Default for unstored roles and copies defaults in on first edit", async () => {
    store.policy = { version: 1, clientFolders: [], projects: {} };
    await render();

    expect(container.textContent).toContain("Default");
    const weightInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Weight for Claude Opus 5.5 as Lead"]',
    )!;
    setInputValue(weightInput, "75");
    await flush();

    expect(lastSaved().models?.lead).toEqual([
      { harness: "claude", model: "claude:opus-5-5", weight: 75 },
      { harness: "codex", model: "codex:gpt-5.4", weight: 55 },
    ]);
  });

  it("shows an error alert when saving fails", async () => {
    store.fail = new Error("disk full");
    await render();

    const weightInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Weight for GPT-5.4 as Lead"]',
    )!;
    setInputValue(weightInput, "70");
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not save: disk full",
    );
  });
});

describe("ProjectModelRoles", () => {
  const project = "/Users/me/projects/monocode";

  it("saves a project's own list and leaves the usual lists alone", async () => {
    const usual = structuredClone(store.policy!.models);
    await renderProject(project);
    expect(container.textContent).toContain("Usual list: Claude Opus 5.5, GPT-5.4");

    await act(async () => button("Change Lead for this project").click());
    await flush();
    expect(lastSaved().models).toEqual(usual);
    expect(lastSaved().projects[project]?.models?.lead).toEqual([
      { harness: "claude", model: "claude:opus-5-5", weight: 60 },
      { harness: "codex", model: "codex:gpt-5.4", weight: 55 },
    ]);

    setInputValue(
      container.querySelector<HTMLInputElement>('input[aria-label="Weight for Claude Opus 5.5 as Lead"]')!,
      "90",
    );
    await flush();
    expect(lastSaved().models).toEqual(usual);
    expect(lastSaved().projects[project]?.models?.lead?.[0]?.weight).toBe(90);

    // Going back to the usual list leaves no rule behind for the project.
    await act(async () => button("Use the usual list for Lead").click());
    await flush();
    expect(lastSaved().models).toEqual(usual);
    expect(lastSaved().projects[project]).toBeUndefined();
  });

  it("keeps the project's other options when its lists change", async () => {
    store.policy = {
      version: 1,
      clientFolders: [],
      projects: { [project]: { client: true, verifyCommand: "npm test" } },
    };
    await renderProject(project);
    await act(async () => button("Change Lead for this project").click());
    await flush();
    expect(lastSaved().projects[project]).toMatchObject({ client: true, verifyCommand: "npm test" });
    await act(async () => button("Use the usual list for Lead").click());
    await flush();
    expect(lastSaved().projects[project]).toEqual({ client: true, verifyCommand: "npm test" });
  });
});
