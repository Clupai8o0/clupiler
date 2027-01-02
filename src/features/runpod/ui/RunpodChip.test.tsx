// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { button, click, container, host, quote, render, root, run, trouble, update } from "./runpodTest";
import { powerTimer } from "../../power/model/powerTimers";
import { openRunId } from "../model/runpodProgressView";
import { RunpodAskCard } from "./RunpodAskCard";
import { RunpodChip } from "./RunpodChip";

it("opens the chat for a cost card, hides it on expiry and opens progress for a run", async () => {
  const open = vi.fn();
  render({}, <RunpodChip variant="inset" onOpenChat={open} />);
  expect(container.childElementCount).toBe(0);
  update({ quotes: [quote] });
  expect(button("Runpod cost ready").title).toBe("Open the chat to start it");
  await click("Runpod cost ready");
  expect(open).toHaveBeenCalledWith(quote.chat);
  expect(open).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-runpod-chip]")?.classList.contains("inset")).toBe(true);
  act(() => vi.advanceTimersByTime(1_800_000));
  expect(container.childElementCount).toBe(0);
  update({ runs: [run] });
  expect(container.textContent).toBe("GPU $1.24 · 18 min left");
  expect(powerTimer).toHaveBeenCalledWith(expect.any(Function), 15_000, "clock");
  act(() => vi.advanceTimersByTime(60_000));
  expect(container.textContent).toBe("GPU $1.30 · 17 min left");
  update({ runs: [{ ...run, phase: "noStock" }] });
  expect(container.textContent).toBe("GPU sold out");
  update({ runs: [{ ...run, phase: "storage", since: 3000 }] });
  expect(container.textContent).toContain("GPU · making storage");
  update({ runs: [{ ...run, id: "new", phase: "starting", since: 3000, spentUsd: 0.1 }] });
  expect(container.textContent).toContain("GPU · starting, about");
  update({ runs: [{ ...run, phase: "downloading", progress: 0.42, since: 3000 }] });
  expect(container.textContent).toContain("GPU 42% · downloading, about");
  const chip = container.querySelector<HTMLButtonElement>("[data-runpod-chip]")!;
  expect(chip.title).toContain("$1.24 of $15.00");
  act(() => chip.click());
  expect(openRunId()).toBe(run.id);
  expect(open).toHaveBeenCalledTimes(1);
  update({ past: [{ ...run, phase: "failed" }] });
  expect(container.childElementCount).toBe(0);
});


it("changes the destination as quotes expire and ignores cards without a chat", async () => {
  const open = vi.fn();
  const orphan = { ...quote, chat: null, expiresAt: 7000 };
  render({ quotes: [orphan] }, <RunpodChip onOpenChat={open} />);
  expect(container.childElementCount).toBe(0);
  update({ quotes: [orphan, { ...quote, id: "first", chat: "first", expiresAt: 3002 }, quote] });
  await click("Runpod cost ready");
  expect(open).toHaveBeenLastCalledWith("first");
  act(() => vi.advanceTimersByTime(2000));
  await click("Runpod cost ready");
  expect(open).toHaveBeenLastCalledWith(quote.chat);
  act(() => vi.advanceTimersByTime(1_798_000));
  expect(container.childElementCount).toBe(0);
  act(() => root.render(<RunpodAskCard chat="setup-chat" />));
  expect(button("Start").disabled).toBe(true);
  expect(container.textContent).toContain("This price is old");
});

it("says what is wrong when Runpod can't be read, in the footer and without one", async () => {
  const text = "Clupiler's Runpod file is damaged. Check runpod.io for running pods.";
  render({}, <RunpodChip onOpenChat={vi.fn()} />);
  trouble({ error: text });
  await click("Runpod problem");
  expect(document.querySelector("[data-runpod-trouble]")?.textContent).toContain(text);
  update({});
  trouble({ error: text });
  expect(document.querySelector("[data-runpod-trouble]")).toBeNull();
  act(() => root.render(host(true)));
  expect(container.querySelector("[data-runpod-pill]")?.textContent).toBe("Runpod problem");
  act(() => root.render(host(false)));
  expect(container.childElementCount).toBe(0);
});

it("shows a menu problem that belongs to no run, but not over a cost card", () => {
  render({}, <RunpodChip onOpenChat={vi.fn()} />);
  trouble({ menuProblems: new Map([["run-1", "no OpenCode"]]) });
  expect(container.childElementCount).toBe(0);
  trouble({ menuProblems: new Map([["remove:runpod-1", "busy"]]) });
  expect(button("Runpod problem").title).toBe("Couldn't tidy the model menu. busy");
  update({ quotes: [quote] });
  expect(button("Runpod cost ready")).toBeTruthy();
});
