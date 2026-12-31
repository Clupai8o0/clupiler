// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatSessionTitle } from "../../features/sessions/model/session";
import { LIST_PAGE_SIZE } from "../../shared/lib/listWindow";
import { Sidebar } from "./Sidebar";
import { useLocalEngineSessions } from "../../features/connections/model/localEngineSessions";

vi.mock("../../features/connections/model/localEngineSessions", () => ({
  useLocalEngineSessions: vi.fn(() => ({ sessions: [], loaded: true, pending: false })),
}));

vi.mock("../../features/source-control/hooks/useProjectDiffStats", () => ({
  useProjectDiffStats: vi.fn(() => null),
}));
vi.mock("../../features/source-control/hooks/useGitFileStatuses", () => ({
  useGitFileStatuses: () => ({ files: new Map(), dirs: new Map() }),
}));
vi.mock("./SidebarUpdate", () => ({ SidebarUpdateFooter: () => null }));
vi.mock("../../features/files/ui/FileTree", () => ({
  FileTree: ({ cwd, rootLabel }: { cwd: string; rootLabel?: string }) =>
    createElement("div", { "data-explorer-cwd": cwd }, rootLabel),
}));
vi.mock("../../platform/tauri/clipboard", () => ({
  copyText: vi.fn().mockResolvedValue(undefined),
}));

type RecordedObserver = {
  instance: IntersectionObserver;
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  targets: Element[];
  disconnected: boolean;
};

let container: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof Sidebar>;
let observers: RecordedObserver[];

function makeSessions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `session-${index + 1}`,
    cwd: "/workspace/project",
    harness: "codex" as const,
    model: "",
    runtimeMode: "supervised" as const,
    title: formatSessionTitle("codex", `Conversation ${index + 1}`),
    createdAt: 10_000 - index,
    updatedAt: 10_000 - index,
  }));
}

function render() {
  root.render(createElement(Sidebar, props));
}

function renderedSessionIds() {
  return Array.from(
    container.querySelectorAll<HTMLElement>("[data-session-card]"),
    (el) => el.getAttribute("data-session-card"),
  );
}

function activeObserver() {
  return observers.findLast((observer) => !observer.disconnected);
}

function triggerSentinel(isIntersecting = true) {
  const current = activeObserver();
  expect(current).toBeDefined();
  const target = current!.targets[0]!;
  act(() => {
    current!.callback(
      [{ isIntersecting, target } as IntersectionObserverEntry],
      current!.instance,
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
    clear: () => stored.clear(),
  });

  observers = [];
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly thresholds: ReadonlyArray<number>;
    private record: RecordedObserver;

    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "0px";
      this.thresholds = Array.isArray(options?.threshold)
        ? options.threshold
        : [options?.threshold ?? 0];
      this.record = {
        instance: this,
        callback,
        options,
        targets: [],
        disconnected: false,
      };
      observers.push(this.record);
    }

    observe(target: Element) {
      this.record.targets.push(target);
    }

    unobserve(target: Element) {
      this.record.targets = this.record.targets.filter((el) => el !== target);
    }

    disconnect() {
      this.record.disconnected = true;
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

  props = {
    cwd: "/workspace/project",
    open: true,
    sessions: makeSessions(50),
    busySessionIds: new Set(),
    approvalSessionIds: new Set(),
    activeSessionId: "session-1",
    status: "idle",
    pending: false,
    tab: "sessions",
    filesSearchOpen: false,
    onSelectSession: vi.fn(),
    onOpenFile: vi.fn(),
    onTabChange: vi.fn(),
    onFilesSearchOpenChange: vi.fn(),
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Sidebar session list window", () => {
  it("marks idle shell work as waiting until its last job ends, unless input takes priority", async () => {
    const remote = { ...makeSessions(1)[0], id: "host", projectId: "p", revision: 1, status: "idle" as const };
    const show = async (background?: number, needsInput = false, waiting?: true) => {
      props = { ...props, sessions: [], waitingSessionIds: new Set() };
      vi.mocked(useLocalEngineSessions).mockReturnValue({
        key: "remote://host/project", loaded: true, pending: false, sessions: [{
          ...remote, background, needsInput, ...(waiting && { waiting }),
        }],
      });
      await act(async () => render());
      const card = container.querySelector('[data-session-card="host"]');
      expect(card).not.toBeNull();
      return card;
    };
    expect((await show(1, false, true))!.getAttribute("data-session-waiting")).toBe("true");
    expect((await show(1, false, true))!.getAttribute("data-session-working")).toBeNull();
    expect((await show(1, false))!.getAttribute("data-session-working")).toBe("true");
    for (const card of [await show(1, true, true), await show()]) {
      expect(card!.getAttribute("data-session-waiting")).toBeNull();
      expect(card!.getAttribute("data-session-working")).toBeNull();
    }
  });

  it("renders the first window of 50 sessions and grows when the sentinel intersects", () => {
    act(render);

    expect(renderedSessionIds()).toEqual(
      Array.from({ length: LIST_PAGE_SIZE }, (_, i) => `session-${i + 1}`),
    );
    expect(
      container.querySelector(`[data-session-card="session-${LIST_PAGE_SIZE + 1}"]`),
    ).toBeNull();

    const observer = activeObserver();
    expect(observer).toBeDefined();
    expect(observer?.options?.rootMargin).toBe("240px");
    expect(observer?.options?.root).toBe(
      container.querySelector(".sidebar-session-scroll"),
    );
    expect(observer?.targets).toHaveLength(1);

    // Non-intersecting entries leave the current window untouched.
    triggerSentinel(false);
    expect(renderedSessionIds()).toHaveLength(LIST_PAGE_SIZE);

    // Intersecting the sentinel grows the window to cover the remaining sessions.
    triggerSentinel(true);
    expect(renderedSessionIds()).toEqual(
      Array.from({ length: 50 }, (_, i) => `session-${i + 1}`),
    );
    expect(activeObserver()).toBeUndefined();
  });

  it("always renders the active session even when it falls outside the initial window", () => {
    props = { ...props, activeSessionId: "session-45" };
    act(render);

    expect(renderedSessionIds()).toHaveLength(45);
    expect(
      container.querySelector('[data-session-card="session-45"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-session-select="session-45"]')
        ?.getAttribute("aria-current"),
    ).toBe("true");
    expect(
      container.querySelector('[data-session-card="session-46"]'),
    ).toBeNull();

    // The remaining tail still loads when the sentinel triggers.
    triggerSentinel(true);
    expect(renderedSessionIds()).toHaveLength(50);
    expect(
      container.querySelector('[data-session-card="session-50"]'),
    ).not.toBeNull();
  });
});
