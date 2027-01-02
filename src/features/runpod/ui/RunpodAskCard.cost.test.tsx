// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { button, click, container, host, pictureQuote, quote, render, run, setup, showStrip, update } from "./runpodTest";
import * as api from "../model/runpodApi";
import { openRunId } from "../model/runpodProgressView";
import { RunpodAskCard } from "./RunpodAskCard";
import { RunpodStripSlot } from "./RunpodStripSlot";

it("keeps the composer focused, shows only its own cost, and protects replacement cards for 500 ms", async () => {
  const other = { ...quote, id: "other", chat: "elsewhere", limitUsd: 100 };
  const own = { ...quote, setup: { ...setup, temporary: true } };
  const node = <><RunpodStripSlot chat="setup-chat" /><textarea /></>;
  render({ quotes: [other, { ...quote, chat: null }] }, node);
  expect(container.querySelector("button")).toBeNull();
  const composer = container.querySelector("textarea")!;
  composer.focus();
  update({ quotes: [other, own] });
  await act(async () => vi.dynamicImportSettled());
  const card = container.querySelector("[data-runpod-cost]")!;
  expect(document.activeElement).toBe(composer);
  for (const line of [
    "Run model for up to $15.00?", "About $11.00 for up to 3 h · ready in 35 to 60 min",
    "2x RTX PRO 6000 · turns off after 20 min without use", "Tight fit.",
  ]) {
    expect(card.textContent).toContain(line);
  }
  expect(card.textContent).not.toMatch(/\$100\.00|a month|See all details|Change|Save setup/);
  expect(card.querySelectorAll("button")).toHaveLength(2);
  for (const control of card.querySelectorAll("button")) {
    expect(control.type).toBe("button");
    expect(control.disabled).toBe(true);
  }
  act(() => vi.advanceTimersByTime(499));
  await click("Start");
  expect(api.runpodStart).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(button("Start").disabled).toBe(false);
  act(() => { composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(api.runpodStart).not.toHaveBeenCalled();
  update({ quotes: [{ ...quote, id: "replacement" }] });
  expect(container.textContent).toContain("Keeps the model stored for $22.50 a month until you delete it");
  await click("Start");
  await click("No");
  expect(api.runpodStart).not.toHaveBeenCalled();
  expect(api.runpodDropQuote).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  await click("No");
  expect(api.runpodDropQuote).toHaveBeenCalledExactlyOnceWith("replacement");
});

it("starts from the chat only once and opens progress when the matching snapshot arrives", async () => {
  render({ quotes: [quote] }, <><RunpodStripSlot chat="setup-chat" />{host(false)}</>);
  await act(async () => vi.dynamicImportSettled());
  act(() => vi.advanceTimersByTime(500));
  const start = button("Start");
  await act(async () => { start.click(); start.click(); });
  expect(api.runpodStart).toHaveBeenCalledExactlyOnceWith("card1");
  expect(document.querySelector("[data-runpod-modal]")).toBeNull();
  update({ runs: [{ ...run, phase: "starting" }] });
  expect(document.querySelector("[data-runpod-modal]")?.textContent).toContain("Stop now");
  expect(openRunId()).toBe(run.id);
  await act(async () => vi.dynamicImportSettled());
});

it("uses the picture model name and skips charges for temporary or existing storage", () => {
  render({ quotes: [pictureQuote] }, <RunpodAskCard chat="setup-chat" />);
  expect(container.textContent).toContain("Make pictures with Z-Image-Turbo for up to $1.50?");
  expect(container.textContent).not.toContain("a month");
  update({ quotes: [{ ...quote, volumeId: "there" }] });
  expect(container.textContent).not.toContain("a month");
});

it("checks the price again after refusal and opens progress even if the event comes first", async () => {
  const other = { ...quote, id: "else", chat: null, limitUsd: 25 };
  render({ quotes: [other, quote] }, <><RunpodStripSlot chat="setup-chat" />{host(false)}</>);
  await act(async () => vi.dynamicImportSettled());
  act(() => vi.advanceTimersByTime(500));
  expect(api.runpodWatch).not.toHaveBeenCalled();
  vi.mocked(api.runpodStart).mockRejectedValueOnce("The price went up.");
  await click("Start");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("The price went up.");
  await click("Check the price again");
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith(setup, 0, quote.chat);
  const fresh = { ...quote, id: "fresh" };
  update({ quotes: [other, fresh] });
  expect(button("Start").disabled).toBe(true);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(api.runpodStart).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(500));
  let finish!: () => void;
  vi.mocked(api.runpodStart).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(() => button("Start").click());
  update({ quotes: [other], runs: [{ ...run, quote: fresh }] });
  await act(async () => finish());
  expect(openRunId()).toBe(run.id);
  expect(container.querySelector("[data-runpod-cost]")).toBeNull();
  expect(api.runpodStart).toHaveBeenLastCalledWith("fresh");
  await act(async () => vi.dynamicImportSettled());
});

it("keeps chat prices for 30 minutes and offers a new price at expiry", async () => {
  render({ quotes: [{ ...quote, gpuIndex: 1 }] });
  await showStrip("setup-chat");
  act(() => vi.advanceTimersByTime(1_799_999));
  expect(button("Start").disabled).toBe(false);
  act(() => vi.advanceTimersByTime(1));
  expect(button("Start").disabled).toBe(true);
  await click("Check the price again");
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith(setup, 1, quote.chat);
});

it("checks expiry at the click even if the browser delayed the timer", async () => {
  render({ quotes: [quote] }, <RunpodAskCard chat="setup-chat" />);
  act(() => vi.advanceTimersByTime(500));
  vi.setSystemTime(Date.now() + 1_801_000);
  await click("Start");
  expect(api.runpodStart).not.toHaveBeenCalled();
});

it("checks the shared limit again when a sold-out run can be replaced", () => {
  const runs = [{ ...run, phase: "noStock" as const, pods: [] }];
  const state = { runs, quotes: [quote], together: { usedUsd: 15, limitUsd: 15, leftUsd: 0 } };
  render(state, <RunpodAskCard chat="setup-chat" />);
  act(() => vi.advanceTimersByTime(500));
  expect(button("Start").disabled).toBe(false);
  update({ ...state, together: { ...state.together, limitUsd: 14 } });
  expect(button("Start").disabled).toBe(true);
  expect(container.textContent).toContain("This would go over the limit for all GPUs together.");
  update({ ...state, runs: [run] });
  expect(container.querySelector("[data-runpod-start]")).toBeNull();
  expect(container.querySelector("[data-runpod-cost] [data-runpod-already-on]")).toBeTruthy();
});
