// @vitest-environment happy-dom
import { act, createElement, Fragment, Profiler, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrchestrationSidebarAgents } from "../../orchestration/ui/OrchestrationSidebarAgents";
import type { SessionSummary } from "../data/sessionStore";
import { setRowStatuses } from "../model/rowStatus";
import { groupStartedSessions } from "../model/sessionListHelpers";
import { SessionCard } from "./SessionCard";
import { StartedTree } from "./StartedTree";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  setRowStatuses(new Map());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const summary = (id: string): SessionSummary => ({
  id,
  cwd: "/repo",
  harness: "claude",
  model: "claude:sonnet-5",
  runtimeMode: "auto",
  title: `Chat ${id}`,
  createdAt: 1,
  updatedAt: 1,
});

const select = () => {};

const card = (id: string, props: Partial<ComponentProps<typeof SessionCard>> = {}) =>
  createElement(SessionCard, {
    key: id,
    session: summary(id),
    isActive: false,
    isSelected: false,
    busy: false,
    done: false,
    linkedUpdate: false,
    needsApproval: false,
    now: 1,
    onSelect: select,
    ...props,
  });

const pointer = (element: Element, type: "pointerover" | "pointerout") =>
  act(() => {
    element.dispatchEvent(new PointerEvent(type, { bubbles: true }));
  });

const peek = (id: string) => document.querySelector(`[data-session-preview="${id}"]`);

const styles = {
  dense: { dense: true },
  compact: { compact: true },
  comfortable: {},
};

describe("the peek on every row", () => {
  for (const [name, props] of Object.entries(styles)) {
    it(`opens on hover of a ${name} row, and not while its menu is open`, () => {
      act(() => root.render(card("a", props)));
      const row = host.querySelector('[data-session-card="a"]')!;
      expect(row.hasAttribute("title")).toBe(false);
      pointer(row, "pointerover");
      expect(peek("a")).not.toBeNull();

      act(() => root.render(card("a", { ...props, menuOpen: true })));
      expect(peek("a")).toBeNull();
      pointer(row, "pointerout");
      pointer(row, "pointerover");
      expect(peek("a")).toBeNull();

      act(() => root.render(card("a", props)));
      expect(peek("a")).toBeNull();
    });
  }

  const workers = (menuOpen: boolean) =>
    createElement(OrchestrationSidebarAgents, {
      leadId: "lead",
      menuOpen,
      summary: {
        status: "running",
        live: true,
        tasks: [
          { sessionId: "w1", title: "Worker one", harness: "claude", model: "claude:sonnet-5", status: "running" },
        ],
      },
    });

  it("opens on hover of a worker row, and not while the lead's menu is open", () => {
    act(() => root.render(workers(false)));
    const row = host.querySelector('[aria-label="Agent details: Worker one"]')!;
    pointer(row, "pointerover");
    expect(peek("w1")?.textContent).toContain("Worker one");
    expect(peek("w1")?.textContent).toContain("Working");
    act(() => root.render(workers(true)));
    expect(peek("w1")).toBeNull();
    pointer(row, "pointerout");
    pointer(row, "pointerover");
    expect(peek("w1")).toBeNull();
  });
});

describe("the status line", () => {
  it("shows only while the chat works or waits on you", () => {
    setRowStatuses(new Map([["a", "Run tests"]]));
    const line = () => host.querySelector("[data-session-status]")?.textContent;
    for (const props of Object.values(styles)) {
      act(() => root.render(card("a", props)));
      expect(line()).toBeUndefined();
      act(() => root.render(card("a", { ...props, busy: true })));
      expect(line()).toBe("Run tests");
      act(() => root.render(card("a", { ...props, needsApproval: true })));
      expect(line()).toBe("Run tests");
    }
  });

  it("renders only the changed card out of 200", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `s${i}`);
    const renders: string[] = [];
    setRowStatuses(new Map(ids.map((id) => [id, "Working"])));
    act(() =>
      root.render(
        createElement(
          Fragment,
          null,
          ids.map((id) =>
            createElement(
              Profiler,
              { key: id, id, onRender: (changed: string) => renders.push(changed) },
              card(id, { busy: true, dense: true }),
            ),
          ),
        ),
      ),
    );
    renders.length = 0;
    act(() => setRowStatuses(new Map(ids.map((id) => [id, id === "s7" ? "Run tests" : "Working"]))));
    expect([...new Set(renders)]).toEqual(["s7"]);
  });
});

describe("the started tree", () => {
  const ids = ["top", "app-top-a", "app-app-top-a-b"];
  const tree = (rail: boolean, busy: string | null) =>
    createElement(StartedTree, {
      node: groupStartedSessions(ids.map(summary)).roots.get("top")!,
      rail,
      fresh: new Set<string>(),
      inPlay: (id: string) => id === busy,
      inView: () => false,
      renderRow: (session: SessionSummary, options: object) => card(session.id, { dense: rail, ...options }),
    });

  for (const rail of [true, false]) {
    it(`draws three levels and opens every parent of the busy one (${rail ? "rail" : "indent"})`, () => {
      act(() => root.render(tree(rail, null)));
      expect(host.querySelectorAll("[data-session-card]")).toHaveLength(1);
      act(() => root.render(tree(rail, ids[2]!)));
      expect(host.querySelectorAll("[data-session-card]")).toHaveLength(3);
      const middle = host.querySelector(`[data-started-sessions="${ids[1]}"]`);
      expect(middle?.querySelector(`[data-session-card="${ids[2]}"]`)).not.toBeNull();
      expect(host.querySelector(`[data-started-sessions="top"]`)?.contains(middle)).toBe(true);
    });
  }
});
