// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { ask, button, click, container, quote, render, run, second, setup, showStrip, third, update } from "./runpodTest";
import { openUrl } from "@tauri-apps/plugin-opener";
import * as api from "../model/runpodApi";
import { tellRunpodChat } from "../model/runpodNotices";
import { RunpodAskCard } from "./RunpodAskCard";

const key: api.RunpodAsk = { ...ask, kind: "key", runId: "", limitUsd: 0, addMinutes: 0 };
const volume = { id: "v1", name: "model-files", monthUsd: 22.5, models: ["org/Writer@abc", "owner/model"] };

function typeKey(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("takes the first key only in the asking chat, retaining focus and text across snapshots", async () => {
  const state = { hasKey: false, asks: [key] };
  render(state);
  await showStrip("other");
  expect(container.childElementCount).toBe(0);
  await showStrip(key.chat);
  const input = container.querySelector<HTMLInputElement>("[data-runpod-key-input]")!;
  expect(input.type).toBe("password");
  expect(input.autocomplete).toBe("off");
  expect(input.getAttribute("spellcheck")).toBe("false");
  expect(container.querySelector("label")?.htmlFor).toBe(input.id);
  expect(container.querySelector("label")?.textContent).toBe("Add your Runpod key");
  expect(container.textContent).toContain("Kept in your Mac's Keychain. Agents never see it.");
  expect(input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(true);
  input.focus();
  typeKey(input, " test_key ");
  const enter = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await act(async () => { enter(); });
  expect(api.runpodSaveKey).not.toHaveBeenCalled();
  expect([...container.querySelectorAll("button")].every((item) => item.disabled)).toBe(true);
  act(() => vi.advanceTimersByTime(500));
  update({ ...state, rev: 2, asks: [{ ...key }], quotes: [{ ...quote, chat: key.chat }] });
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe(" test_key ");
  act(() => vi.advanceTimersByTime(500));
  expect(button("Save").hasAttribute("data-runpod-key-save")).toBe(true);
  expect(button("Save").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false);
  await click("Get a key");
  expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://www.runpod.io/console/user/settings");
  vi.mocked(api.runpodSaveKey).mockRejectedValueOnce("Check this key.");
  await click("Save");
  expect(api.runpodSaveKey).toHaveBeenCalledExactlyOnceWith("test_key");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Check this key.");
  expect(tellRunpodChat).not.toHaveBeenCalled();
  typeKey(input, " better_key ");
  await act(async () => { expect(enter()).toBe(false); });
  expect(api.runpodSaveKey).toHaveBeenLastCalledWith("better_key");
  expect(input.value).toBe("");
  expect(container.querySelector("[data-runpod-key-input]")).toBeNull();
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  expect(tellRunpodChat).toHaveBeenCalledExactlyOnceWith(key.chat, "The Runpod key is saved. Carry on.");
});

it("clears the old field on replacement and declines without saving", async () => {
  render({ asks: [key] }, <RunpodAskCard chat={key.chat} />);
  expect(container.textContent).toContain("Replace your Runpod key");
  act(() => vi.advanceTimersByTime(500));
  const input = container.querySelector("input")!;
  typeKey(input, "  ");
  expect(button("Save").disabled).toBe(true);
  typeKey(input, "old");
  update({ asks: [{ ...key, id: "replacement" }] });
  expect(container.querySelector("input")!.value).toBe("");
  await click("Not now");
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  await click("Not now");
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith("replacement", false);
  expect(api.runpodSaveKey).not.toHaveBeenCalled();
  expect(tellRunpodChat).not.toHaveBeenCalled();
});

const choices = [
  {
    kind: "budget", title: "Let agents spend up to $50.25 without asking?",
    detail: "For every chat, until it is used up. Say so in a chat to turn it off.",
    yes: "Yes, up to $50.25", no: "No", notice: "You can spend up to $50.25 on Runpod now. Carry on.",
  },
  {
    kind: "together", title: "Raise the limit for all GPUs together to $50.25?", detail: "It is $40.00 now.",
    yes: "Raise to $50.25", no: "No", notice: "The limit for all GPUs together is $50.25 now. Carry on.",
  },
  {
    kind: "delete", title: "Delete model-files?",
    detail: "org/Writer, owner/model · saves $22.50 a month. It is downloaded again next time.",
    yes: "Delete", no: "Keep", notice: "model-files is deleted.",
  },
  {
    kind: "forget", title: "Forget the Runpod key on this Mac?", detail: "",
    yes: "Forget", no: "Keep", notice: "The Runpod key is gone from this Mac.",
  },
] as const;

it.each(choices)("guards $kind and only tells the chat after a successful yes", async ({ kind, title, detail, yes, no, notice }) => {
  const item = { ...key, kind, limitUsd: 50.25, volume: kind === "delete" ? volume : null };
  render({ asks: [item] }, <RunpodAskCard chat={item.chat} />);
  const card = container.querySelector("[data-runpod-ask]")!;
  expect(card.getAttribute("data-runpod-ask-kind")).toBe(kind);
  expect(card.querySelector("h3")?.textContent).toBe(title);
  expect(card.querySelector(".runpod-muted")?.textContent ?? "").toBe(detail);
  expect(button(yes).disabled).toBe(true);
  expect(button(no).disabled).toBe(true);
  act(() => vi.advanceTimersByTime(500));
  await click(no);
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith(item.id, false);
  expect(tellRunpodChat).not.toHaveBeenCalled();
  update({ asks: [{ ...item, id: "next" }] });
  await click(yes);
  expect(api.runpodAnswerAsk).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(500));
  vi.mocked(api.runpodAnswerAsk).mockRejectedValueOnce(new Error("Try later."));
  await click(yes);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Try later.");
  expect(tellRunpodChat).not.toHaveBeenCalled();
  await click(yes);
  expect(api.runpodAnswerAsk).toHaveBeenLastCalledWith("next", true);
  expect(tellRunpodChat).toHaveBeenCalledExactlyOnceWith(item.chat, notice);
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
});

it("does not offer a delete without a known volume", () => {
  render({ asks: [{ ...key, kind: "delete" }] }, <RunpodAskCard chat={key.chat} />);
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
});

it("protects the next card when a click or snapshot moves it under the pointer", async () => {
  const remove = { ...key, kind: "delete" as const, volume, id: "delete" };
  const keep = { ...key, kind: "forget" as const, id: "forget" };
  render({ asks: [remove, keep] }, <RunpodAskCard chat={key.chat} />);
  act(() => vi.advanceTimersByTime(500));
  expect(button("Forget").disabled).toBe(false);
  await click("Delete");
  await click("Forget");
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith(remove.id, true);
  act(() => vi.advanceTimersByTime(500));
  expect(button("Forget").disabled).toBe(false);
  update({ quotes: [{ ...quote, chat: key.chat }], asks: [keep] });
  act(() => vi.advanceTimersByTime(500));
  update({ asks: [keep] });
  expect(button("Forget").disabled).toBe(true);
  act(() => vi.advanceTimersByTime(500));
  expect(button("Forget").disabled).toBe(false);
});

it("rearms when a stopping run hides its extension before the request is removed", () => {
  const asks = [ask, { ...key, kind: "forget" as const, id: "forget" }];
  render({ runs: [run], asks }, <RunpodAskCard chat={ask.chat} />);
  act(() => vi.advanceTimersByTime(500));
  expect(button("Forget").disabled).toBe(false);
  update({ runs: [{ ...run, stopWanted: "user" }], asks });
  expect(container.querySelectorAll("[data-runpod-ask]")).toHaveLength(1);
  expect(button("Forget").disabled).toBe(true);
});

it("shows the request only to the chat asking, accepts or declines by id and never applies it twice", async () => {
  render({ runs: [run], asks: [ask] }, null);
  await showStrip("setup-chat");
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
  await showStrip("asking");
  expect(container.textContent).toContain("Give model 1 h more, up to $20.00?");
  await click("Give 1 h more");
  await click("No");
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  const yes = button("Give 1 h more");
  await act(async () => { yes.click(); yes.click(); });
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith(ask.id, true);
  expect(tellRunpodChat).not.toHaveBeenCalled();
  update({ runs: [run], asks: [{ ...ask, id: "raise", addMinutes: 0 }] });
  act(() => vi.advanceTimersByTime(500));
  expect(button("Raise to $20.00")).toBeTruthy();
  await click("No");
  expect(api.runpodAnswerAsk).toHaveBeenLastCalledWith("raise", false);
});

it("drops stale and expired asks and checks the clock again on click", async () => {
  render({ runs: [run], asks: [ask] }, null);
  await showStrip("asking");
  act(() => vi.advanceTimersByTime(1_799_999));
  expect(button("Give 1 h more").disabled).toBe(false);
  act(() => vi.advanceTimersByTime(1));
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
  update({ runs: [run], asks: [{ ...ask, id: "new" }] });
  act(() => vi.advanceTimersByTime(500));
  vi.setSystemTime(Date.now() + 1_800_000);
  await click("Give 1 h more");
  expect(api.runpodAnswerAsk).not.toHaveBeenCalled();
  update({ runs: [{ ...run, id: "other" }], asks: [ask] });
  expect(container.querySelector("[data-runpod-ask]")).toBeNull();
});

it("answers each run's own request in the same chat", async () => {
  render({ runs: [run, second], asks: [ask, { ...ask, id: "ask2", runId: second.id }] }, null);
  await showStrip("asking");
  act(() => vi.advanceTimersByTime(500));
  const yes = container.querySelectorAll<HTMLButtonElement>("[data-runpod-yes]");
  expect(yes).toHaveLength(2);
  await act(async () => yes[1].click());
  expect(api.runpodAnswerAsk).toHaveBeenCalledExactlyOnceWith("ask2", true);
});

it("names the owner on requests for two models with the same name", async () => {
  const other = { ...third, quote: { ...third.quote, setup: { ...setup, model: "other/model" } } };
  render({ runs: [run, other], asks: [ask, { ...ask, id: "ask2", runId: other.id }] }, null);
  await showStrip("asking");
  const cards = container.querySelectorAll("[data-runpod-ask]");
  expect(cards[0].textContent).toContain("owner/model");
  expect(cards[1].textContent).toContain("other/model");
});
