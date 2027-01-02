// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { peekSession, type SessionSummary } from "../../sessions/data/sessionStore";
import { parseSmokeScript } from "../../../platform/smoke/validate";
import { offerArchiveUndo, paintArchive, resetArchiveUndo, shownArchived } from "../model/archiveUndo";
import { requestCloseState, setCloseState } from "../model/closeState";
import { forgetCleanupRows, freshCleanupCandidate } from "../model/cleanupRows";
import { SidebarSettle } from "./SidebarSettle";

vi.mock("../../sessions/data/sessionStore", () => ({
  peekSession: vi.fn(async () => null),
}));

vi.mock("../model/closeState", async (original) => ({
  ...(await original<typeof import("../model/closeState")>()),
  requestCloseState: vi.fn(),
}));

vi.mock("../model/cleanupRows", () => ({
  freshCleanupCandidate: vi.fn(async (chat: unknown) => chat),
  forgetCleanupRows: vi.fn(),
  restoreCleanupRows: vi.fn(),
}));

function session(id: string): SessionSummary {
  return {
    id,
    cwd: "/project",
    harness: "claude",
    model: "m",
    runtimeMode: "supervised",
    title: "Chat " + id,
    createdAt: 1,
    updatedAt: 1,
  };
}

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetArchiveUndo();
  document.body.replaceChildren();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  resetArchiveUndo();
});

it("settles a row and the toast undo brings it back", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  let resolveArchive: (value: boolean) => void = () => {};
  const archive = vi.fn((_id: string, archived: boolean) => {
    if (!archived) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      resolveArchive = resolve;
    });
  });
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [session("a")],
      busyIds: new Set<string>(),
      onArchive: archive,
    }));
  });
  const section = document.querySelector("[data-settled-section]");
  expect(section?.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector("[data-settled-row='a']")).toBeNull();
  expect(section?.textContent).toContain("1");

  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-toggle]")!.click();
  });
  expect(document.querySelector("[data-settled-row='a']")).not.toBeNull();

  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-settle='a']")!.click();
  });
  expect(shownArchived("a", false)).toBe(true);
  expect(archive).toHaveBeenCalledWith("a", true, { quiet: true, saved: null });

  await act(async () => {
    resolveArchive(true);
    await Promise.resolve();
  });
  const toast = document.querySelector("[data-archive-undo]");
  expect(toast?.textContent).toContain("Archived 1 chat");
  expect(toast?.textContent).toContain("Undo");

  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-archive-undo-button]")!.click();
  });
  expect(archive).toHaveBeenCalledWith("a", false);
  expect(shownArchived("a", false)).toBe(false);
  expect(document.querySelector("[data-archive-undo]")).toBeNull();
});

function settledIds() {
  return [...document.querySelectorAll("[data-settled-row]")].map((row) => row.getAttribute("data-settled-row"));
}

async function open() {
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-toggle]")!.click();
  });
}

it("leaves out the chat being read, a pinned chat and a paused lead", async () => {
  for (const id of ["a", "reading", "pinned", "lead"]) {
    setCloseState(id, 1, { kind: "safe", detail: "" });
  }
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [
        session("a"),
        session("reading"),
        { ...session("pinned"), pinned: true },
        { ...session("lead"), orchestration: { status: "paused" } } as SessionSummary,
      ],
      busyIds: new Set<string>(),
      activeSessionId: "reading",
    }));
  });
  await open();
  expect(settledIds()).toEqual(["a"]);
});

it("asks for a close line only where a chat could be settled", async () => {
  vi.mocked(requestCloseState).mockClear();
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [
        { ...session("idle"), updatedAt: 5 },
        { ...session("archived"), updatedAt: 5, archived: true },
        { ...session("pinned"), updatedAt: 5, pinned: true },
        { ...session("busy"), updatedAt: 5 },
      ],
      busyIds: new Set(["busy"]),
    }));
  });
  expect(vi.mocked(requestCloseState).mock.calls.map(([id]) => id)).toEqual(["idle"]);
});

it("stops Settle all when Undo is pressed, and counts only what stayed archived", async () => {
  for (const id of ["a", "b", "c"]) {
    setCloseState(id, 1, { kind: "safe", detail: "" });
  }
  const waiting = new Map<string, (value: boolean) => void>();
  const archive = vi.fn((id: string, archived: boolean) => {
    if (!archived) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      waiting.set(id, resolve);
    });
  });
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [session("a"), session("b"), session("c")],
      busyIds: new Set<string>(),
      onArchive: archive,
    }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-all]")!.click();
  });
  await act(async () => {
    waiting.get("a")!(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector("[data-archive-undo]")?.textContent).toContain("Archived 1 chat");
  expect(vi.mocked(forgetCleanupRows)).toHaveBeenCalledWith(["a"]);
  // b is on its way when Undo is pressed: a comes back, c is never tried.
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-archive-undo-button]")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    waiting.get("b")!(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(archive).toHaveBeenCalledWith("a", false);
  expect(archive.mock.calls.some(([id]) => id === "c")).toBe(false);
  expect(shownArchived("a", false)).toBe(false);
  expect(shownArchived("c", false)).toBe(false);
  expect(document.querySelector("[data-archive-undo]")?.textContent).toContain("Archived 1 chat");
});

it("puts a refused chat back and says why under its row", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  const archive = vi.fn(async () => false);
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [session("a")],
      busyIds: new Set<string>(),
      onArchive: archive,
    }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-settle='a']")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(shownArchived("a", false)).toBe(false);
  expect(document.querySelector("[data-settled-row='a']")?.textContent).toContain("The app did not archive it.");
  expect(document.querySelector("[data-archive-undo]")).toBeNull();
});

it("shows the Undo on another tab, where the Settled section is hidden", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [session("a")],
      busyIds: new Set<string>(),
      showSettled: false,
    }));
  });
  expect(document.querySelector("[data-settled-section]")).toBeNull();
  await act(async () => {
    offerArchiveUndo([{ id: "a" }]);
  });
  expect(document.querySelector("[data-archive-undo]")?.textContent).toContain("Archived 1 chat");
});

it("keeps a snoozed chat out of Settled", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  setCloseState("b", 1, { kind: "safe", detail: "" });
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [session("a"), session("b")],
      busyIds: new Set<string>(),
      snoozedIds: new Set(["b"]),
    }));
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-toggle]")!.click();
  });
  expect(document.querySelector("[data-settled-row='a']")).not.toBeNull();
  expect(document.querySelector("[data-settled-row='b']")).toBeNull();
});

it("parses the settle undo smoke script", () => {
  const raw = JSON.parse(readFileSync("tests/smoke/settle-undo.json", "utf8"));
  const script = parseSmokeScript(raw);
  expect(script.name).toBe("settle-undo");
  const selectors = script.steps.flatMap((step) => "selector" in step && step.selector ? [step.selector] : []);
  expect(selectors).toContain("[data-settled-settle]");
  expect(selectors).toContain("[data-archive-undo-button]");
  expect(selectors).toContain("[aria-label^=\"Archive \"]");
  const peeks = script.steps.filter((step) => step.do === "measure" && step.action.do === "hover");
  expect(peeks.map((step) => "name" in step && step.name)).toEqual(["peek-open", "peek-open-worker"]);
  expect(script.steps.some((step) => step.do === "snapshot" && "name" in step && String(step.name).includes("may-fail"))).toBe(false);
});

it("a second Undo press leaves a chat archived meanwhile as it is", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  const archive = vi.fn((_id: string, archived: boolean) =>
    archived ? Promise.resolve(true) : new Promise<boolean>(() => {}));
  await act(async () => {
    root.render(createElement(SidebarSettle, {
      sessions: [session("a"), session("b")],
      busyIds: new Set<string>(),
      onArchive: archive,
    }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-settle='a']")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-archive-undo-button]")!.click();
  });
  // b is archived while a is still coming back.
  await act(async () => {
    paintArchive(["b"], true);
    offerArchiveUndo([{ id: "b" }]);
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-archive-undo-button]")!.click();
  });
  expect(shownArchived("b", false)).toBe(true);
});

it("checks a chat again after reading its saved record", async () => {
  setCloseState("w", 1, { kind: "safe", detail: "" });
  const chat = { ...session("w"), worktreeCwd: "/wt/w" };
  let read: (saved: unknown) => void = () => {};
  vi.mocked(peekSession).mockImplementationOnce(() => new Promise((resolve) => {
    read = resolve as (saved: unknown) => void;
  }));
  const archive = vi.fn(async () => true);
  const props = { sessions: [chat], busyIds: new Set<string>(), onArchive: archive };
  await act(async () => {
    root.render(createElement(SidebarSettle, props));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-settle='w']")!.click();
  });
  // The person opens the chat while its record is being read.
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, activeSessionId: "w" }));
  });
  await act(async () => {
    read({ worktreeCwd: "/wt/w" });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(archive).not.toHaveBeenCalled();
  expect(shownArchived("w", false)).toBe(false);
});

it("carries on with Settle all when the list moves to another project", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  setCloseState("b", 1, { kind: "safe", detail: "" });
  const waiting = new Map<string, (value: boolean) => void>();
  const archive = vi.fn((id: string) => new Promise<boolean>((resolve) => {
    waiting.set(id, resolve);
  }));
  const props = { busyIds: new Set<string>(), onArchive: archive };
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [session("a"), session("b")] }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-all]")!.click();
  });
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [session("other")] }));
  });
  await act(async () => {
    waiting.get("a")!(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(archive.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
});

it("reads a chat's own project again once the list has moved away from it", async () => {
  for (const id of ["a", "gone", "c"]) {
    setCloseState(id, 1, { kind: "safe", detail: "" });
  }
  // "gone" was deleted or changed meanwhile: its project no longer offers it.
  vi.mocked(freshCleanupCandidate).mockImplementation(
    async (chat) => (chat.id === "gone" ? undefined : chat),
  );
  const waiting = new Map<string, (value: boolean) => void>();
  const archive = vi.fn((id: string) => new Promise<boolean>((resolve) => {
    waiting.set(id, resolve);
  }));
  const props = { busyIds: new Set<string>(), onArchive: archive };
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [session("a"), session("gone"), session("c")] }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-all]")!.click();
  });
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [session("other")] }));
  });
  await act(async () => {
    waiting.get("a")!(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(archive.mock.calls.map(([id]) => id)).toEqual(["a", "c"]);
  expect(shownArchived("gone", false)).toBe(false);
});

it("stops when Undo is pressed while a chat's project is read again", async () => {
  setCloseState("a", 1, { kind: "safe", detail: "" });
  setCloseState("b", 1, { kind: "safe", detail: "" });
  let read: () => void = () => {};
  let held = false;
  vi.mocked(freshCleanupCandidate).mockImplementation((chat) => {
    if (chat.id !== "b" || held) {
      return Promise.resolve(chat);
    }
    held = true;
    return new Promise((resolve) => {
      read = () => resolve(chat);
    });
  });
  const waiting = new Map<string, (value: boolean) => void>();
  const archive = vi.fn((id: string, archived: boolean) => (archived
    ? new Promise<boolean>((resolve) => {
        waiting.set(id, resolve);
      })
    : Promise.resolve(true)));
  const props = { busyIds: new Set<string>(), onArchive: archive };
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [session("a"), session("b")] }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-all]")!.click();
  });
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [session("other")] }));
  });
  await act(async () => {
    waiting.get("a")!(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(held).toBe(true);
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-archive-undo-button]")!.click();
  });
  await act(async () => {
    read();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  vi.mocked(freshCleanupCandidate).mockImplementation(async (chat) => chat);
  expect(archive.mock.calls.filter(([, archived]) => archived).map(([id]) => id)).toEqual(["a"]);
  expect(shownArchived("b", false)).toBe(false);
});

it("leaves a refused chat as the person set it when the batch ends", async () => {
  setCloseState("w", 1, { kind: "safe", detail: "" });
  setCloseState("b", 1, { kind: "safe", detail: "" });
  // No saved record for its folder: refused.
  const refused = { ...session("w"), worktreeCwd: "/wt/w" };
  let finish: (value: boolean) => void = () => {};
  const archive = vi.fn((_id: string) => new Promise<boolean>((resolve) => {
    finish = resolve;
  }));
  const props = { busyIds: new Set<string>(), onArchive: archive };
  await act(async () => {
    root.render(createElement(SidebarSettle, { ...props, sessions: [refused, session("b")] }));
  });
  await open();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-settled-all]")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(shownArchived("w", false)).toBe(false);
  // The person archives it by hand while the rest of the batch runs.
  paintArchive(["w"], true);
  await act(async () => {
    finish(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(archive.mock.calls.map(([id]) => id)).toEqual(["b"]);
  expect(shownArchived("w", false)).toBe(true);
});
