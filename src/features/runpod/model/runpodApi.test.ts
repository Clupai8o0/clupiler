import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import {
  runpodAgentExtend, runpodAgentStart, runpodAnswerAsk, runpodAgentAsk,
  runpodBill, runpodChatUse, runpodEndpoint, runpodStop, runpodStopAll, runpodSaveKey, runpodWatch,
  runpodDropQuote, runpodPicture, runpodPictureResult, runpodTold,
} from "./runpodApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("keeps chat-bound agent requests and window approvals distinct at the command boundary", async () => {
  await runpodAgentStart("card", "chat");
  await runpodAgentExtend("run", 60, 6, "chat");
  await runpodAnswerAsk("ask", false);
  await runpodAgentAsk("chat", { kind: "budget", amountUsd: 10.5 });
  await runpodAgentAsk("chat", { kind: "delete", volumeId: "volume" });
  await runpodAgentAsk("chat", { kind: "forget" });
  await runpodSaveKey("rpa_test");
  await runpodTold("run", true);
  await runpodDropQuote("card");
  const request = { prompt: "A wren", width: 768, height: 1024, count: 2, seed: 0, folder: "art", name: "bird" };
  await runpodPicture("run", request, "/project/checkout");
  await runpodPictureResult("run", "job");
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["runpod_agent_start", { quoteId: "card", chat: "chat" }],
    ["runpod_agent_extend", { runId: "run", addMinutes: 60, limitUsd: 6, chat: "chat" }],
    ["runpod_answer_ask", { askId: "ask", yes: false }],
    ["runpod_agent_ask", { chat: "chat", kind: "budget", amountUsd: 10.5 }],
    ["runpod_agent_ask", { chat: "chat", kind: "delete", volumeId: "volume" }],
    ["runpod_agent_ask", { chat: "chat", kind: "forget" }],
    ["runpod_save_key", { key: "rpa_test" }],
    ["runpod_told", { runId: "run", done: true }],
    ["runpod_drop_quote", { quoteId: "card" }],
    ["runpod_picture", { runId: "run", request, root: "/project/checkout" }],
    ["runpod_picture_result", { runId: "run", job: "job" }],
  ]);
});

it("targets each command and watches one run or all of them", async () => {
  vi.mocked(invoke).mockClear();
  await runpodWatch(true);
  await runpodWatch(false, "one");
  await runpodEndpoint("one");
  await runpodChatUse("one");
  await runpodBill("two");
  await runpodStop("two");
  await runpodStopAll();
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["runpod_watch", { on: true }],
    ["runpod_watch", { on: false, runId: "one" }],
    ["runpod_endpoint", { runId: "one" }],
    ["runpod_chat_use", { runId: "one" }],
    ["runpod_bill", { runId: "two" }],
    ["runpod_stop", { runId: "two" }],
    ["runpod_stop_all"],
  ]);
});
