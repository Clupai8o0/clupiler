import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import {
  runpodAgentExtend, runpodAgentStart, runpodAnswerAsk, runpodClearBudget,
  runpodBill, runpodChatUse, runpodEndpoint, runpodStop, runpodStopAll, runpodTogether, runpodWatch,
  runpodDropQuote, runpodPicture, runpodPictureResult, runpodSetBudget, runpodTold,
} from "./runpodApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("keeps chat-bound agent requests and window approvals distinct at the command boundary", async () => {
  await runpodAgentStart("card", "chat");
  await runpodAgentExtend("run", 60, 6, "chat");
  await runpodAnswerAsk("run", "ask", false);
  await runpodSetBudget(10.5);
  await runpodClearBudget();
  await runpodTold("run", true);
  await runpodDropQuote("card");
  const request = { prompt: "A wren", width: 768, height: 1024, count: 2, seed: 0, folder: "art", name: "bird" };
  await runpodPicture("run", request, "/project/checkout");
  await runpodPictureResult("run", "job");
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["runpod_agent_start", { quoteId: "card", chat: "chat" }],
    ["runpod_agent_extend", { runId: "run", addMinutes: 60, limitUsd: 6, chat: "chat" }],
    ["runpod_answer_ask", { runId: "run", askId: "ask", yes: false }],
    ["runpod_set_budget", { amountUsd: 10.5 }],
    ["runpod_clear_budget"],
    ["runpod_told", { runId: "run", done: true }],
    ["runpod_drop_quote", { quoteId: "card" }],
    ["runpod_picture", { runId: "run", request, root: "/project/checkout" }],
    ["runpod_picture_result", { runId: "run", job: "job" }],
  ]);
});

it("targets each command and only watches everything on the page", async () => {
  vi.mocked(invoke).mockClear();
  await runpodTogether(24.25);
  await runpodWatch(true);
  await runpodWatch(false, "one");
  await runpodEndpoint("one");
  await runpodChatUse("one");
  await runpodBill("two");
  await runpodStop("two");
  await runpodStopAll();
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["runpod_together", { limitUsd: 24.25 }],
    ["runpod_watch", { on: true }],
    ["runpod_watch", { on: false, runId: "one" }],
    ["runpod_endpoint", { runId: "one" }],
    ["runpod_chat_use", { runId: "one" }],
    ["runpod_bill", { runId: "two" }],
    ["runpod_stop", { runId: "two" }],
    ["runpod_stop_all"],
  ]);
});
