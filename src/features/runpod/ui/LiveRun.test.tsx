// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { button, click, container, quote, root, run, setup } from "./runpodTest";
import * as api from "../model/runpodApi";
import { LiveRun } from "./LiveRun";

const onOpenChat = vi.fn();

function live(item: api.RunpodRun, menuProblem: string | null = null, unsure = false) {
  act(() => root.render(<LiveRun run={item} now={3000} spent={item.spentUsd} unsure={unsure}
    menuProblem={menuProblem} onOpenChat={onOpenChat} />));
}

it.each([
  ["storage", "Making storage"], ["downloading", "Downloading the model 50%"],
  ["waitingGpu", "Waiting for a GPU"], ["queued", "In Runpod's queue"], ["starting", "Getting the machine ready"],
  ["loading", "Loading the model"], ["ready", "Ready"], ["stopping", "Turning off"],
] as const)("shows the %s stage", (phase, line) => {
  live({ ...run, phase, progress: phase === "downloading" ? 0.5 : null });
  expect(container.querySelectorAll("[aria-live]")).toHaveLength(1);
  expect(container.querySelector('[aria-live="polite"]')?.closest("h2")?.textContent).toBe(line);
  expect(container.querySelector("[data-runpod-stop]")).toBeTruthy();
});

it("shows the download of a temporary run on the GPU itself", () => {
  const temporary = { ...run, phase: "loading" as const, quote: { ...quote, setup: { ...setup, temporary: true } } };
  live({ ...temporary, progress: 0.34 });
  expect(container.querySelector("h2")?.textContent).toBe("Downloading the model 34%");
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Downloading the model");
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Downloading");
  live({ ...temporary, progress: null });
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Loading");
});

it("keeps how long each step took once the model is ready", () => {
  live({ ...run, phase: "ready", readyAt: 3000, steps: [
    { step: "waitingGpu", at: 2000 }, { step: "starting", at: 2060 }, { step: "loading", at: 2300 }, { step: "ready", at: 2425 },
  ] });
  const took = [...container.querySelectorAll(".runpod-timings li")].map((item) => item.textContent);
  expect(took.slice(-3)).toEqual([
    "Waiting for a GPU1 min 0 s", "Starting4 min 0 s", "Loading2 min 5 s",
  ]);
});

it("shows live readings and connection problems in plain words", () => {
  live(run);
  for (const phrase of ["Pick it in the model menu under OpenCode", "42 tokens per second", "2 running",
    "1 waiting", "90% in use", "80% memory", "Conversation memory 40%"]) {
    expect(container.textContent).toContain(phrase);
  }
  live({ ...run, live: { ...run.live, linked: false } }, "OpenCode is missing.");
  expect(container.textContent).toContain("Reconnecting");
  expect(container.textContent).toContain("OpenCode is missing.");
});

it("shows Turning off immediately, including before the next reading", async () => {
  live(run);
  let acknowledge!: () => void;
  vi.mocked(api.runpodStop).mockReturnValueOnce(new Promise((resolve) => { acknowledge = resolve; }));
  act(() => button("Stop now").click());
  expect(api.runpodStop).toHaveBeenCalledExactlyOnceWith(run.id);
  expect(container.querySelector("[aria-live]")?.textContent).toBe("Turning off");
  await act(async () => acknowledge());
  live(run);
  expect(button("Stop now").disabled).toBe(true);
  live({ ...run, phase: "stopped", stopReason: "quiet" });
  expect(container.textContent).toContain("Turned off after 20 min without use");
  expect(container.querySelector("[data-runpod-stop]")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps Stop available after a refusal and does not quote a replacement", async () => {
  live({ ...run, phase: "noStock" });
  vi.mocked(api.runpodStop).mockRejectedValueOnce("Could not stop the run.");
  await click("Try 2x H200 instead");
  await click("Stop, then see the cost of 2x H200");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not stop the run.");
  expect(onOpenChat).not.toHaveBeenCalled();
  expect(api.runpodQuote).not.toHaveBeenCalled();
  expect(button("Stop now").disabled).toBe(false);
});

it("gates the queue and stops before quoting an alternative", async () => {
  const soldOut = { ...run, phase: "noStock" } as const;
  live(soldOut);
  expect(container.textContent).toContain("Sold out right now");
  expect(container.querySelector("[data-runpod-queue]")).toBeNull();
  expect(container.textContent).toContain("The queue is offered after the first download");
  await click("Try again");
  expect(api.runpodRetryGpu).toHaveBeenCalledWith(run.id);
  live({ ...soldOut, selfStopProven: true });
  await click("Wait in Runpod's queue");
  expect(api.runpodQueue).toHaveBeenCalledWith(run.id);
  await click("Try 2x H200 instead");
  expect(api.runpodStop).not.toHaveBeenCalled();
  await click("Stop, then see the cost of 2x H200");
  expect(api.runpodStop).toHaveBeenCalledBefore(vi.mocked(api.runpodQuote));
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 1, quote.chat);
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith(quote.chat);
  expect(api.runpodStart).not.toHaveBeenCalled();
});

it("keeps failure logs collapsed and offers to check the cost again", async () => {
  live({ ...run, phase: "failed", note: "It ran out of memory.", log: "tail" });
  expect(container.textContent).toContain("It didn't work");
  expect(container.textContent).toContain("It ran out of memory.");
  expect(container.querySelector("details")?.open).toBe(false);
  expect(container.querySelector("pre")?.textContent).toBe("tail");
  await click("See cost again");
  expect(api.runpodQuote).toHaveBeenCalledWith(setup, 0, quote.chat);
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith(quote.chat);
});

it("skips actions that would put prices outside a chat", () => {
  const orphan = { ...run, quote: { ...quote, chat: null } };
  live({ ...orphan, phase: "noStock" });
  expect(container.textContent).not.toContain("Try 2x H200 instead");
  expect(button("Try again")).toBeTruthy();
  live({ ...orphan, phase: "failed" });
  expect(container.querySelector("[data-runpod-quote]")).toBeNull();
});

it("opens the quote's chat only after the new price succeeds", async () => {
  live({ ...run, chat: "different", phase: "failed" });
  vi.mocked(api.runpodQuote).mockRejectedValueOnce(new Error("No network."));
  await click("See cost again");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("No network.");
  expect(onOpenChat).not.toHaveBeenCalled();
  await click("See cost again");
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith(quote.chat);
});

it("shows no running time while no GPU is on", () => {
  for (const phase of ["noStock", "queued"] as const) {
    live({ ...run, phase, offAt: null, offWhy: null });
    expect(container.textContent).toContain("No GPU is on");
    expect(container.textContent).not.toContain("On for");
    expect(container.textContent).not.toContain("Turns off");
  }
  live({ ...run, phase: "queued", offAt: null, offWhy: null, note: "Runpod has not said whether you are in the queue." });
  expect(container.textContent).toContain("has not said");
  expect(container.textContent).not.toContain("No GPU is on");
  // Runpod can't be read, so nobody knows.
  live({ ...run, phase: "queued", offAt: null, offWhy: null }, null, true);
  expect(container.textContent).not.toContain("No GPU is on");
});
