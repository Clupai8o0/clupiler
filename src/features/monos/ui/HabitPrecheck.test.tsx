// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approvePrecheck, precheckState } from "../model/habitPrecheck";
import { newHabit, type Habit } from "../model/monoHabits";
import { HabitPage } from "./HabitPage";
import { NewHabitPage } from "./NewHabitPage";
import { habitActions, useHabits } from "./MonoHabits";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  invoke: (...args: unknown[]) => invoke(...args),
}));

let root: Root;
let container: HTMLDivElement;
let stored: Habit[];
const monoId = "reviewer";
const label = "Check first (optional)";
const warning = "This check was changed outside the app.";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  stored = [];
  invoke.mockReset().mockImplementation(async (command, args) => {
    if (command === "mono_read") return { text: JSON.stringify(stored), hash: "1" };
    if (command !== "mono_save") throw new Error(command);
    stored = JSON.parse(args.text);
    return "2";
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function fill(name: string, text: string) {
  const field = container.querySelector(`[aria-label="${name}"]`)!;
  const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === text);
  await act(async () => button!.click());
}

function Details() {
  const habit = useHabits(monoId, "idle")?.[0];
  return habit ? (
    <HabitPage
      monoId={monoId} habit={habit} color="#fff" cwd="/home"
      onBack={vi.fn()} onRunNow={vi.fn()} onToggle={vi.fn()} onRemove={vi.fn()}
    />
  ) : null;
}

async function show(precheck: string) {
  stored = [newHabit({
    name: "Watch CI", instructions: "Check builds.", precheck,
    schedule: { scheduleKind: "daily", time: "09:00", minute: 0, dayOfWeek: 1 },
  }, Date.now())];
  await act(async () => root.render(<Details />));
  return stored[0];
}

it("creates a habit and approves exactly the command entered", async () => {
  const created = vi.fn();
  act(() => root.render(<NewHabitPage monoId={monoId} onBack={vi.fn()} onCreated={created} />));
  expect(container.textContent).toContain(label);
  expect(container.textContent).toContain("A shell command. The habit runs only when it succeeds.");
  fill("Name", "Watch CI");
  fill("What it does", "Check builds.");
  fill(label, "  test -f ready");
  await click("Create");
  expect(created).toHaveBeenCalledOnce();
  expect(stored[0].precheck).toBe("  test -f ready");
  expect(precheckState(monoId, stored[0])).toBe("approved");
  expect(precheckState(monoId, { ...stored[0], precheck: "test -f ready" })).toBe("unapproved");
});

it("shows an outside edit in full, approves it locally, and removes it and its approval", async () => {
  const habit = await show("exit 1\nexit 2");
  expect(container.querySelector("code")?.textContent).toBe(habit.precheck);
  expect(container.textContent).toContain(warning);
  await click("Approve");
  expect(precheckState(monoId, habit)).toBe("approved");
  expect(container.textContent).not.toContain(warning);
  expect(invoke.mock.calls.some(([command]) => command === "mono_save")).toBe(false);
  await click("Remove");
  expect(stored[0].precheck).toBeUndefined();
  expect(precheckState(monoId, habit)).toBe("unapproved");
  expect(container.querySelector("code")).toBeNull();
});

it("edits just the check and approves the replacement", async () => {
  const habit = await show("exit 1");
  await click("Edit");
  fill(label, "exit 0");
  stored[0] = { ...habit, name: "New name" };
  await click("Save");
  expect(stored[0]).toMatchObject({ precheck: "exit 0", name: "New name" });
  expect(precheckState(monoId, stored[0])).toBe("approved");
  expect(container.textContent).not.toContain(warning);
});

it("does not overwrite a new check loaded while the editor was open", async () => {
  const habit = await show("exit 1");
  await click("Edit");
  fill(label, "exit 0");
  stored[0] = { ...habit, precheck: "exit 2" };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await click("Save");
  expect(stored[0].precheck).toBe("exit 2");
  expect(precheckState(monoId, stored[0])).toBe("unapproved");
  expect(container.textContent).toContain("The check changed");
});

it("removes an unapproved command without approving it first", async () => {
  const habit = await show("exit 1");
  await click("Remove");
  expect(stored[0].precheck).toBeUndefined();
  expect(precheckState(monoId, habit)).toBe("unapproved");
});

it.each(["check", "habit"])("revokes first if removing the %s loses its save reply", async (target) => {
  const habit = await show("exit 1");
  await click("Approve");
  const save = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command, args) => {
    const result = await save(command, args);
    if (command === "mono_save") throw "lost reply";
    return result;
  });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    if (target === "check") await click("Remove");
    else await act(async () => habitActions(monoId).remove(habit.id));
    expect(stored[0]?.precheck).toBeUndefined();
    expect(precheckState(monoId, habit)).toBe("unapproved");
  } finally {
    warning.mockRestore();
  }
});

it("retires a focused Approve button when the command is replaced", async () => {
  const habit = await show("exit 1");
  const button = [...container.querySelectorAll("button")].find((node) => node.textContent === "Approve")!;
  button.focus();
  stored[0] = { ...habit, precheck: "exit 2" };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(button.isConnected).toBe(false);
  expect(precheckState(monoId, stored[0])).toBe("unapproved");
});

it("does not replace a newer approval when the displayed check is stale", async () => {
  const habit = await show("exit 1");
  stored[0] = { ...habit, precheck: "exit 2" };
  act(() => { approvePrecheck(monoId, stored[0]); });
  await click("Approve");
  expect(precheckState(monoId, stored[0])).toBe("approved");
  expect(precheckState(monoId, habit)).toBe("unapproved");
  expect(container.textContent).toContain("The check changed");
});

it("forgets the approval when the person removes the entire habit", async () => {
  const habit = await show("exit 1");
  act(() => { approvePrecheck(monoId, habit); });
  await act(async () => habitActions(monoId).remove(habit.id));
  expect(stored).toEqual([]);
  expect(precheckState(monoId, habit)).toBe("unapproved");
});
