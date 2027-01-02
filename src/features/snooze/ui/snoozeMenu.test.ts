// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnoozePicker } from "./SnoozePicker";
import { runSnoozeChoice, SMOKE_SNOOZE_KEY, snoozeChoices, snoozeMenuItems } from "./snoozeMenu";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

const labels = () => snoozeChoices(new Date(2027, 0, 2, 10)).map((item) => item.id);

describe("the Snooze entry", () => {
  it("is off for a chat kept on another machine or by the engine, which has no snooze to save", () => {
    const local = (id: string) => id !== "elsewhere";
    expect(snoozeMenuItems([], ["here"], true, true, local).snooze.disabled).toBe(false);
    expect(snoozeMenuItems([], ["elsewhere"], true, true, local).snooze.disabled).toBe(true);
    expect(snoozeMenuItems([], ["here", "elsewhere"], true, true, local).snooze.disabled).toBe(true);
  });
});

describe("snooze choices", () => {
  it("offers the presets and a picked time, and no short one in a normal run", () => {
    expect(labels()).toEqual([
      "reminder:1h",
      "reminder:3h",
      "reminder:evening",
      "reminder:tomorrow",
      "reminder:next-week",
      "reminder:pick",
    ]);
    const set = vi.fn();
    runSnoozeChoice("reminder:smoke", ["a"], set);
    expect(set).not.toHaveBeenCalled();
  });

  it("offers a short snooze only when the smoke run asks for one", () => {
    localStorage.setItem(SMOKE_SNOOZE_KEY, "5");
    expect(labels()).toContain("reminder:smoke");
    const set = vi.fn();
    const before = Date.now();
    runSnoozeChoice("reminder:smoke", ["a"], set);
    expect(set.mock.calls[0]![1]).toBeGreaterThanOrEqual(before + 5_000);
    expect(set.mock.calls[0]![1]).toBeLessThan(before + 10_000);
  });

  it("asks for a time and snoozes until the one picked", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(SnoozePicker)));
    const set = vi.fn();
    await act(async () => runSnoozeChoice("reminder:pick", ["a", "b"], set));
    const input = document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    const form = input.closest("form")!;
    const submit = () =>
      act(async () => void form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const type = (value: string) =>
      act(async () => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("2001-01-01T09:00");
    await submit();
    expect(set).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Choose a time in the future.");
    await type("2099-03-04T09:30");
    await submit();
    expect(set).toHaveBeenCalledExactlyOnceWith(["a", "b"], new Date(2099, 2, 4, 9, 30).getTime());
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
    act(() => root.unmount());
    container.remove();
  });
});
