// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  click, container, host, idle, modalButton, pictureRun, readyPictures, render, run, second, showStrip, third, update,
} from "./runpodTest";
import { powerTimer } from "../../power/model/powerTimers";
import * as api from "../model/runpodApi";
import { openRunId } from "../model/runpodProgressView";
import { runpodView } from "../model/runpodStore";
import { RunpodStripSlot } from "./RunpodStripSlot";

it("shows picture readiness on the chip and chat strip with no token speed", async () => {
  render({ runs: [pictureRun] }, host(true));
  const chip = container.querySelector<HTMLButtonElement>("[data-runpod-chip]")!;
  expect(chip.title).toContain(readyPictures);
  expect(chip.textContent).toContain(readyPictures);
  await showStrip("setup-chat");
  expect(container.textContent).toContain(readyPictures);
  expect(container.textContent).toContain("$1.24 of $1.50");
  expect(container.textContent).not.toContain("tokens per second");
});

it("loads the strip only for the right chat and samples the latest progress on one clock", async () => {
  const downloading = { ...run, phase: "downloading" as const, progress: 0.42, since: 3000 };
  render({ runs: [downloading] }, <RunpodStripSlot chat="unrelated" />);
  expect(container.childElementCount).toBe(0);
  expect(powerTimer).not.toHaveBeenCalled();
  await showStrip("setup-chat");
  expect(container.textContent).toContain("Downloading the model 42%");
  expect(container.textContent).toContain("about 48 min left");
  expect(container.textContent).toContain("$1.24 of $15.00");
  expect(container.textContent).toContain("off in 37 min");
  expect(powerTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 1000, "clock");
  update({ runs: [{ ...downloading, progress: 0.52 }] });
  update({ runs: [run] });
  expect(container.textContent).toContain("42%");
  act(() => vi.advanceTimersByTime(1000));
  expect(container.textContent).toContain("model is ready");
  expect(container.textContent).toContain("42 tokens per second");
  expect(container.textContent).toContain("off in 18 min");
  act(() => container.querySelector("button")!.click());
  expect(openRunId()).toBe(run.id);
  await showStrip("other");
  expect(container.childElementCount).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a failure until closed and remembers the close only for that run", async () => {
  const failed = { ...run, id: "failed1", phase: "failed" as const, note: "Out of memory." };
  render({ past: [failed] }, null);
  await showStrip("setup-chat");
  expect(container.textContent).toContain("Out of memory.");
  expect(vi.getTimerCount()).toBe(0);
  await click("Close Runpod notice");
  await showStrip("another");
  await showStrip("setup-chat");
  expect(container.childElementCount).toBe(0);
  update({ past: [{ ...failed, id: "failed2" }] });
  expect(container.textContent).toContain("Out of memory.");
  expect(api.runpodStop).not.toHaveBeenCalled();
});

it("opens a failure from its chat to check the price again without watching a finished run", async () => {
  const failed = { ...run, id: "failed3", phase: "failed" as const, note: "Out of memory." };
  const open = vi.fn();
  render({ past: [failed] }, <><RunpodStripSlot chat="setup-chat" />{host(true, open)}</>);
  await act(async () => vi.dynamicImportSettled());
  await click("model · Out of memory.");
  expect(openRunId()).toBe(failed.id);
  expect(api.runpodWatch).not.toHaveBeenCalled();
  expect(document.querySelector("[data-runpod-stop]")).toBeNull();
  await act(async () => modalButton("See cost again").click());
  expect(api.runpodQuote).toHaveBeenCalledExactlyOnceWith(failed.quote.setup, 0, failed.chat);
  expect(openRunId()).toBeNull();
  expect(open).toHaveBeenCalledExactlyOnceWith(failed.chat);
});

it("does not open a replacement run from another chat during a pending strip update", async () => {
  render({ runs: [run] }, null);
  await showStrip("setup-chat");
  const trigger = container.querySelector("button")!;
  act(() => {
    vi.mocked(runpodView).mockReturnValue({
      snapshot: { ...idle, runs: [{ ...run, id: "new", chat: "other" }] }, error: null, menuProblems: new Map(),
    });
    trigger.click();
  });
  expect(openRunId()).toBeNull();
});

it("pauses the strip while hidden and drops the clock on failure", async () => {
  render({ runs: [run] }, null);
  await showStrip("setup-chat");
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(container.textContent).toContain("model is ready");
    update({ past: [{ ...run, phase: "failed", note: "No GPU" }] });
    act(() => vi.advanceTimersByTime(1000));
    expect(container.textContent).toContain("No GPU");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    hidden.mockRestore();
  }
});

it("keeps the stopped cost for just an hour even if another chat starts a run", async () => {
  const ended = { ...run, id: "ended", phase: "stopped" as const, stopReason: "limit" as const, endedAt: 3000 };
  render({ runs: [{ ...run, chat: "other" }], past: [ended] }, null);
  await showStrip("setup-chat");
  expect(container.textContent).toContain("Reached the limit");
  expect(container.textContent).toContain("$1.24");
  expect(powerTimer).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(3_599_000));
  expect(container.childElementCount).toBe(1);
  act(() => vi.advanceTimersByTime(1000));
  expect(container.childElementCount).toBe(0);
});

it("counts the hour from shutdown even if the chat and footer were hidden", async () => {
  const ended = { ...run, id: "off-screen", phase: "stopped" as const, endedAt: 3000 };
  render({ past: [ended] }, host(true));
  act(() => vi.advanceTimersByTime(3_601_000));
  await showStrip("setup-chat");
  expect(container.childElementCount).toBe(0);
});

it("shows the two newest runs in the starting chat with a shortcut to the rest", async () => {
  const runs = [run, second, third, { ...third, id: "other", chat: "elsewhere" }];
  render({ runs }, null);
  await showStrip("setup-chat");
  const rows = container.querySelectorAll<HTMLElement>("[data-runpod-strip]");
  expect([...rows].map((row) => row.dataset.runpodStrip)).toEqual(["three", "two"]);
  expect(rows[0].textContent).toContain("Writer");
  await act(async () => rows[1].querySelector("button")!.click());
  expect(openRunId()).toBe("two");
  await click("and 1 more");
  expect(openRunId()).toBe("run1");
  update({ runs: [run] });
  expect(container.querySelectorAll("[data-runpod-strip]")).toHaveLength(1);
});
