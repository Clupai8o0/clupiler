// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../sessions/data/sessionStore";
import { parseSmokeScript } from "../../../platform/smoke/validate";
import { resetArchiveUndo, shownArchived } from "../model/archiveUndo";
import { setCloseState } from "../model/closeState";
import { SidebarSettle } from "./SidebarSettle";

vi.mock("../../sessions/data/sessionStore", () => ({
  peekSession: vi.fn(async () => null),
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
