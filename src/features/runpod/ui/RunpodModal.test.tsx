// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  button, click, comfyUrl, container, host, modalButton, pictureRun, quote, readyPictures, render, root,
  run, second, third, update,
} from "./runpodTest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { powerTimer } from "../../power/model/powerTimers";
import * as api from "../model/runpodApi";
import { minimiseRunpodProgress, openRunId, openRunpodProgress } from "../model/runpodProgressView";
import { startRunpod } from "../model/runpodStore";
import { RunpodAskCard } from "./RunpodAskCard";
import { RunpodChip } from "./RunpodChip";

it("starts once without a footer and only floats for a live run", () => {
  render({ quotes: [quote] }, host(true));
  expect(container.querySelector("[data-runpod-pill]")).toBeNull();
  act(() => vi.advanceTimersByTime(1999));
  expect(startRunpod).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(startRunpod).toHaveBeenCalledOnce();
  update({ runs: [run] });
  expect(container.querySelector("[data-runpod-pill]")?.textContent).toBe("GPU $1.24 · 18 min left");
  act(() => root.render(host(false)));
  expect(container.childElementCount).toBe(0);
  act(() => root.render(host(true)));
  update({ past: [{ ...run, phase: "stopped" }] });
  expect(container.childElementCount).toBe(0);
});

it("opens only the local ComfyUI page from the ready run", async () => {
  const warning = "Pictures you make there go away with the GPU. Save the ones you want.";
  render({ runs: [{ ...pictureRun, localUrl: comfyUrl }] }, host(false));
  const check = (surface: Element) => {
    expect(surface.textContent).toContain(readyPictures);
    expect(surface.textContent).toContain(warning);
    expect(surface.textContent).toContain("1 waiting");
    expect(surface.textContent).not.toMatch(/OpenCode|model menu|tokens|Conversation memory|Use this model/i);
    expect(surface.querySelector("[data-runpod-comfy]")?.textContent).toBe("Open ComfyUI");
  };
  act(openRunpodProgress);
  check(document.querySelector("[data-runpod-modal]")!);
  expect(openUrl).not.toHaveBeenCalled();
  await act(async () => modalButton("Open ComfyUI").click());
  expect(openUrl).toHaveBeenCalledExactlyOnceWith(comfyUrl);
  const next = "http://127.0.0.1:9123";
  update({ runs: [{ ...pictureRun, localUrl: next }] }, "Old model menu error");
  await act(async () => modalButton("Open ComfyUI").click());
  expect(openUrl).toHaveBeenLastCalledWith(next);
  for (const localUrl of [null, "https://example.com", "http://127.0.0.1:9123/v1"]) {
    update({ runs: [{ ...pictureRun, localUrl }] });
    expect(modalButton("Open ComfyUI").disabled).toBe(true);
  }
  update({ runs: [{ ...pictureRun, phase: "loading", localUrl: next }] });
  expect(document.querySelector("[data-runpod-comfy]")).toBeNull();
  expect(document.body.textContent).toContain("Starting ComfyUI");
  expect(openUrl).toHaveBeenCalledTimes(2);
});

it("opens the full run and minimises on Escape, backdrop and button without stopping", async () => {
  const openChat = vi.fn();
  render({ runs: [run] }, host(true, openChat));
  const modal = () => document.querySelector('[role="dialog"]');
  button("GPU $1.24 · 18 min left").focus();
  await click("GPU $1.24 · 18 min left");
  expect(modal()?.textContent).toContain("Stop now");
  expect(document.activeElement).toBe(modalButton("Minimise"));
  modalButton("Open chat").focus();
  const tab = (shiftKey: boolean) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
  };
  tab(true);
  expect(document.activeElement).toBe(modalButton("Stop now"));
  tab(false);
  expect(document.activeElement).toBe(modalButton("Open chat"));
  expect(modal()?.textContent).toContain("42 tokens per second");
  expect(container.querySelector("[data-runpod-pill]")).toBeNull();
  expect(modal()?.textContent).toContain("Need longer? Say so in the chat.");
  expect(modal()?.querySelector("input")).toBeNull();
  expect(modal()?.textContent).not.toMatch(/Add time|Runpod page/);
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
  expect(modal()).toBeNull();
  expect(container.querySelector("[data-runpod-pill]")).toBeTruthy();
  expect(document.activeElement).toBe(button("GPU $1.24 · 18 min left"));
  act(openRunpodProgress);
  act(() => { document.querySelector(".modal-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(modal()).toBeNull();
  act(openRunpodProgress);
  act(() => modalButton("Minimise").click());
  expect(modal()).toBeNull();
  act(openRunpodProgress);
  act(() => modalButton("Open chat").click());
  expect(openChat).toHaveBeenCalledExactlyOnceWith(run.chat);
  expect(modal()).toBeNull();
  expect(api.runpodStop).not.toHaveBeenCalled();
});

it("follows the next run and closes when the last one ends, with no leftover clock", () => {
  render({ runs: [run] }, host(false));
  act(openRunpodProgress);
  expect(document.querySelector("[data-runpod-modal]")).toBeTruthy();
  update({ runs: [{ ...run, id: "another" }] });
  expect(openRunId()).toBe("another");
  update({ runs: [] });
  expect(openRunId()).toBeNull();
  act(() => vi.advanceTimersByTime(2000));
  expect(vi.getTimerCount()).toBe(0);
});

it("omits Open chat when the selected run has no chat", () => {
  render({ runs: [{ ...run, chat: null }, second] }, host(false));
  act(openRunpodProgress);
  expect(document.querySelector("[data-runpod-open-chat]")).toBeNull();
  act(() => openRunpodProgress(second.id));
  expect(document.querySelector("[data-runpod-open-chat]")?.textContent).toBe("Open chat");
});

it("keeps the other tabs and counts only live runs if the selected one fails", async () => {
  render({ runs: [run, second, third] }, host(false));
  await act(async () => openRunpodProgress());
  update({ runs: [second, third], past: [{ ...run, phase: "failed" }] });
  expect(modalButton("See cost again")).toBeTruthy();
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false, run.id);
  act(() => modalButton("Stop all").click());
  expect(document.body.textContent).toContain("Turn off all 2 runs?");
  act(() => modalButton("Cancel").click());
  modalButton("Stop all").focus();
  update({ runs: [second], past: [{ ...run, phase: "failed" }] });
  expect(document.activeElement).toBe(modalButton("Minimise"));
  act(() => document.querySelector<HTMLButtonElement>('[data-runpod-tab="two"]')!.click());
  expect(openRunId()).toBe(second.id);
  expect(api.runpodWatch).toHaveBeenLastCalledWith(true, second.id);
});

it("keeps a refused alternative price visible after shutdown and retries without stopping twice", async () => {
  const open = vi.fn();
  render({ runs: [{ ...run, phase: "noStock" }] }, host(false, open));
  act(openRunpodProgress);
  let refuse!: (cause: Error) => void;
  vi.mocked(api.runpodQuote).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
  act(() => modalButton("Try 2x H200 instead").click());
  await act(async () => modalButton("Stop, then see the cost of 2x H200").click());
  update({ past: [{ ...run, phase: "stopped", stopReason: "user" }] });
  await act(async () => refuse(new Error("Price unavailable.")));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Price unavailable.");
  expect(open).not.toHaveBeenCalled();
  await act(async () => modalButton("Check the price again").click());
  expect(api.runpodStop).toHaveBeenCalledExactlyOnceWith(run.id);
  expect(api.runpodQuote).toHaveBeenCalledTimes(2);
  expect(api.runpodQuote).toHaveBeenLastCalledWith(quote.setup, 1, quote.chat);
  expect(open).toHaveBeenCalledExactlyOnceWith(quote.chat);
  expect(openRunId()).toBeNull();
});

it.each(["refusal", "success", "other run ends"])("keeps the remaining tab during a late price check (%s)", async (outcome) => {
  const open = vi.fn();
  render({ runs: [{ ...run, phase: "noStock" }, second] }, host(false, open));
  act(openRunpodProgress);
  let finish!: () => void;
  vi.mocked(api.runpodQuote).mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => outcome === "success" ? resolve(quote) : reject(new Error("No price."));
  }));
  act(() => modalButton("Try 2x H200 instead").click());
  await act(async () => modalButton("Stop, then see the cost of 2x H200").click());
  const tab = document.querySelector<HTMLButtonElement>('[data-runpod-tab="two"]')!;
  tab.focus();
  act(() => tab.click());
  update({ runs: outcome === "other run ends" ? [] : [second], past: [{ ...run, phase: "stopped" }] });
  await act(async () => finish());
  expect(openRunId()).toBe(outcome === "other run ends" ? run.id : second.id);
  expect(open).not.toHaveBeenCalled();
  if (outcome === "refusal") {
    const first = modalButton("Open chat");
    first.focus();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(modalButton("Open ComfyUI"));
    act(() => document.querySelector<HTMLButtonElement>('[data-runpod-tab="run1"]')!.click());
  } else {
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(document.activeElement).toBe(modalButton("Minimise"));
  }
  if (outcome !== "success") {
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("No price.");
    await act(async () => modalButton("Check the price again").click());
    expect(open).toHaveBeenCalledExactlyOnceWith(quote.chat);
  }
});

it("finishes a pending watch before minimising and skips a superseded reopen", async () => {
  let finish!: () => void;
  vi.mocked(api.runpodWatch).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  render({ runs: [run, second] }, host(false));
  act(openRunpodProgress);
  act(minimiseRunpodProgress);
  act(openRunpodProgress);
  act(() => openRunpodProgress(second.id));
  expect(vi.mocked(api.runpodWatch).mock.calls).toEqual([[true, run.id], [true, second.id]]);
  await act(async () => finish());
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false, run.id);
  act(minimiseRunpodProgress);
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false, second.id);
});

it("resumes fast readings when a run reopens before its previous watch ends", async () => {
  render({ runs: [run] }, host(false));
  await act(async () => openRunpodProgress());
  let finish!: () => void;
  vi.mocked(api.runpodWatch).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(minimiseRunpodProgress);
  act(openRunpodProgress);
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false, run.id);
  await act(async () => finish());
  expect(api.runpodWatch).toHaveBeenLastCalledWith(true, run.id);
});

it("watches the selected run and shows one accessible bar with stage times", async () => {
  const starting: api.RunpodRun = {
    ...run, phase: "starting", since: 2970,
    steps: [{ step: "downloading", at: 2850 }, { step: "waitingGpu", at: 2922 }, { step: "starting", at: 2970 }],
  };
  render({ runs: [starting] }, host(false));
  await act(async () => openRunpodProgress());
  const modal = document.querySelector("[data-runpod-modal]")!;
  expect(modal.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
  const bar = modal.querySelector('[role="progressbar"]')!;
  expect(bar.getAttribute("aria-valuetext")).toContain("Getting the machine ready");
  expect(bar.getAttribute("aria-valuetext")).toContain("estimated");
  expect(bar.querySelectorAll("[data-estimated]")).toHaveLength(1);
  expect(bar.childElementCount).toBe(4);
  expect(modal.textContent).toContain("1 min 12 s");
  expect(modal.textContent).toContain("Spent $1.24");
  expect(api.runpodWatch).toHaveBeenCalledExactlyOnceWith(true, run.id);
  act(minimiseRunpodProgress);
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false, run.id);
});

it("uses one clock relative to the snapshot and releases it on minimise", async () => {
  render({ runs: [run] }, host(false));
  expect(powerTimer).not.toHaveBeenCalled();
  expect(api.runpodWatch).not.toHaveBeenCalled();
  await act(async () => openRunpodProgress());
  const modal = document.querySelector("[data-runpod-modal]")!;
  expect(powerTimer).toHaveBeenCalledWith(expect.any(Function), 1000, "clock");
  expect(modal.textContent).toContain("Spent $1.24 of $15.00");
  expect(modal.textContent).toContain("On for 42 min");
  expect(modal.textContent).toContain("Turns off in 18 min if unused");
  act(() => vi.advanceTimersByTime(60_000));
  expect(modal.textContent).toContain("On for 43 min");
  expect(modal.textContent).toContain("Turns off in 17 min if unused");
  expect(modal.textContent).toContain("Spent $1.30");
  update({ runs: [run], now: 3058 });
  expect(modal.textContent).toContain("Spent $1.30");
  expect(powerTimer).toHaveBeenCalledTimes(1);
  act(minimiseRunpodProgress);
  expect(api.runpodWatch).toHaveBeenLastCalledWith(false, run.id);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])("sums the hourly rate, watches the selected tab and confirms Stop all once (pill %s)", async (pill) => {
  render({ runs: [run, second] }, <>{!pill && <RunpodChip onOpenChat={vi.fn()} />}{host(pill)}</>);
  const chip = container.querySelector<HTMLButtonElement>("[data-runpod-chip]")!;
  expect(chip.textContent).toContain("2 models on");
  expect(chip.textContent).toContain("$4.40");
  expect(chip.textContent).toContain("5 min");
  await act(async () => chip.click());
  const tabs = document.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  expect(tabs).toHaveLength(2);
  expect(tabs[0].getAttribute("aria-selected")).toBe("true");
  expect(document.body.textContent).toContain("Spent $1.24 of $15.00");
  act(() => tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(document.activeElement).toBe(tabs[1]);
  expect(openRunId()).toBe("two");
  expect(api.runpodWatch).toHaveBeenCalledWith(false, "run1");
  expect(api.runpodWatch).toHaveBeenLastCalledWith(true, "two");
  expect(modalButton("Open ComfyUI")).toBeTruthy();
  expect(document.body.textContent).toContain("Spent $0.25 of $1.50");
  act(() => tabs[0].click());
  expect(openRunId()).toBe("run1");
  act(() => modalButton("Stop all").click());
  expect(api.runpodStopAll).not.toHaveBeenCalled();
  act(() => modalButton("Cancel").click());
  act(() => modalButton("Stop all").click());
  await act(async () => document.querySelector<HTMLButtonElement>("[data-runpod-stop-all-confirm]")!.click());
  expect(api.runpodStopAll).toHaveBeenCalledOnce();
  expect(api.runpodStop).not.toHaveBeenCalled();
  update({ runs: [second] });
  expect(openRunId()).toBe("two");
  expect(document.querySelector('[role="tablist"]')).toBeNull();
  update({ runs: [] });
  expect(document.querySelector("[data-runpod-modal]")).toBeNull();
});

it("opens the newly started run by card and advances to the next surviving tab", async () => {
  render({ runs: [run], quotes: [second.quote] }, <><RunpodAskCard chat="setup-chat" />{host(false)}</>);
  act(() => vi.advanceTimersByTime(500));
  await click("Start");
  update({ runs: [run, second, third] });
  expect(openRunId()).toBe("two");
  update({ runs: [run, third] });
  expect(openRunId()).toBe("three");
});

it("clears a Stop all confirmation when the set of runs changes", () => {
  render({ runs: [run, second] }, host(true));
  act(() => openRunpodProgress(second.id));
  act(() => modalButton("Stop all").click());
  expect(document.querySelector("[data-runpod-stop-all-confirm]")).toBeTruthy();
  update({ runs: [run, second, third] });
  expect(document.querySelector("[data-runpod-stop-all-confirm]")).toBeNull();
  expect(api.runpodStopAll).not.toHaveBeenCalled();
});
