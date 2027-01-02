import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import {
  runpodAgentExtend, runpodAgentStart, runpodAnswerAsk, runpodClearBudget,
  runpodDropQuote, runpodSetBudget, runpodTold,
} from "./runpodApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("keeps chat-bound agent requests and window approvals distinct at the command boundary", async () => {
  await runpodAgentStart("card", "chat");
  await runpodAgentExtend("run", 60, 6, "chat");
  await runpodAnswerAsk("ask", false);
  await runpodSetBudget(10.5);
  await runpodClearBudget();
  await runpodTold("run", true);
  await runpodDropQuote("card");
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["runpod_agent_start", { quoteId: "card", chat: "chat" }],
    ["runpod_agent_extend", { runId: "run", addMinutes: 60, limitUsd: 6, chat: "chat" }],
    ["runpod_answer_ask", { askId: "ask", yes: false }],
    ["runpod_set_budget", { amountUsd: 10.5 }],
    ["runpod_clear_budget"],
    ["runpod_told", { runId: "run", done: true }],
    ["runpod_drop_quote", { quoteId: "card" }],
  ]);
});
