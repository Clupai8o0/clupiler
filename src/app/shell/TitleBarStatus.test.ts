// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TitleBar, type Tab } from "./TitleBar";

vi.mock("./WindowControls", () => ({ WindowControls: () => null }));

let container: HTMLDivElement;
let root: Root;

function tab(id: string, overrides: Partial<Tab> = {}): Tab {
  return {
    id,
    project: "project",
    title: id,
    more: [],
    sessionCount: 1,
    harnesses: ["codex"],
    busyHarnesses: [],
    waitingHarnesses: [],
    doneHarnesses: [],
    files: [],
    ...overrides,
  };
}

function render(tabs: Tab[]) {
  act(() =>
    root.render(
      createElement(TitleBar, {
        tabs,
        activeId: "active",
        cwd: "/project",
        onToggleSidebar: vi.fn(),
        onSelect: vi.fn(),
        onClose: vi.fn(),
        onCloseMany: vi.fn(),
        onReorder: vi.fn(),
      }),
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

describe("title tab response status", () => {
  it("shows a teal completion check until the response is seen", () => {
    render([tab("done", { doneHarnesses: ["codex"] }), tab("active")]);

    const doneTab = container.querySelector('[data-title-tab-id="done"]')!;
    expect(
      doneTab.querySelector('[data-harness-status="done"]'),
    ).not.toBeNull();
    const mark = (id: string) =>
      container.querySelector(
        `[data-title-tab-id="${id}"] [data-harness-status]`,
      )!;
    expect(mark("done").querySelector("svg.text-teal-400")).not.toBeNull();
    // The check sits beside the provider's mark, not in its place.
    expect(mark("done").firstElementChild?.outerHTML).toBe(
      mark("active").firstElementChild?.outerHTML,
    );
    expect(
      doneTab.querySelector("button")?.getAttribute("aria-label"),
    ).toContain("Response complete");

    render([tab("done"), tab("active")]);
    expect(
      container.querySelector(
        '[data-title-tab-id="done"] [data-harness-status="idle"]',
      ),
    ).not.toBeNull();
  });

  it("keeps the loading indicator ahead of completion for the same provider", () => {
    render([
      tab("working", {
        busyHarnesses: ["codex"],
        doneHarnesses: ["codex"],
      }),
      tab("active"),
    ]);

    expect(
      container.querySelector(
        '[data-title-tab-id="working"] [data-harness-status="busy"]',
      ),
    ).not.toBeNull();
  });

  it("keeps the provider's mark beside the loading indicator", () => {
    const mark = (id: string) =>
      container.querySelector(
        `[data-title-tab-id="${id}"] [data-harness-status]`,
      )!;
    render([tab("working", { busyHarnesses: ["codex"] }), tab("active")]);

    expect(mark("working").textContent).toContain("⠋");
    expect(mark("working").firstElementChild?.outerHTML).toBe(
      mark("active").firstElementChild?.outerHTML,
    );
  });

  it("shows one spinner however many providers are working", () => {
    render([
      tab("working", {
        harnesses: ["codex", "claude", "cursor", "grok"],
        busyHarnesses: ["codex", "claude"],
      }),
      tab("active"),
    ]);

    const marks = Array.from(
      container.querySelectorAll(
        '[data-title-tab-id="working"] [data-harness-status]',
      ),
      (el) => el.textContent,
    );
    expect(marks).toEqual(["", "⠋", ""]);
  });

  it("shows a waiting mark after the done check when only shell work remains", () => {
    render([
      tab("waiting", { harnesses: ["codex"], waitingHarnesses: ["codex"] }),
      tab("active"),
    ]);
    expect(
      container.querySelector('[data-title-tab-id="waiting"] [data-harness-status="waiting"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-title-tab-id="waiting"] [data-harness-status="busy"]'),
    ).toBeNull();
  });

  it("keeps the spinner ahead of waiting and completion for the same provider", () => {
    render([
      tab("mixed", {
        harnesses: ["codex"],
        busyHarnesses: ["codex"],
        waitingHarnesses: ["codex"],
        doneHarnesses: ["codex"],
      }),
      tab("active"),
    ]);
    expect(
      container.querySelector('[data-title-tab-id="mixed"] [data-harness-status="busy"]'),
    ).not.toBeNull();
  });

  it("shows a finished provider beside one still working", () => {
    render([
      tab("mixed", {
        harnesses: ["codex", "claude"],
        busyHarnesses: ["codex"],
        doneHarnesses: ["claude"],
      }),
      tab("active"),
    ]);

    const [working, finished] = container.querySelectorAll(
      '[data-title-tab-id="mixed"] [data-harness-status]',
    );
    expect(working!.textContent).toBe("⠋");
    expect(working!.querySelector("svg.text-teal-400")).toBeNull();
    expect(finished!.querySelector("svg.text-teal-400")).not.toBeNull();
  });
});

it.each([true, false])(
  "offers a separate session sidebar toggle when the project rail is %s",
  (projectRailOpen) => {
    const onToggleSidebar = vi.fn();
    const onToggleSessionSidebar = vi.fn();
    act(() =>
      root.render(
        createElement(TitleBar, {
          tabs: [tab("active")],
          activeId: "active",
          cwd: "/project",
          projectRailOpen,
          sessionSidebarOpen: false,
          onToggleSidebar,
          onToggleSessionSidebar,
          onSelect: vi.fn(),
          onClose: vi.fn(),
          onCloseMany: vi.fn(),
          onReorder: vi.fn(),
        }),
      ),
    );

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Toggle Session Sidebar"]',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(onToggleSessionSidebar).toHaveBeenCalledOnce();
    expect(onToggleSidebar).not.toHaveBeenCalled();
  },
);
