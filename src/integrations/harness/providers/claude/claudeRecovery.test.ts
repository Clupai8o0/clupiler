import { beforeEach, expect, it, vi } from "vitest";
vi.hoisted(() => Object.defineProperty(process, "platform", { value: "darwin" }));
import {
  claude, emit, events, flush, input, providerEvents, result, start, watcher, wire,
} from "./claudeSession.testkit";

const slow = "Claude is taking longer than usual to start. This Mac is busy or low on memory. Still waiting…";
const killed = "macOS stopped Claude, most likely to free up memory.";
const carryOn = "Continue from where you left off.";
const exhausted = "Claude lost its connection 5 times in a row. Check the internet connection, then send “continue” to carry on.";
const retry = (attempt: number, error_status: number | null = null) =>
  emit({ type: "system", subtype: "api_retry", attempt, max_retries: 10, error_status });
const prompts = () => wire.sent.filter((f) => f.type === "user").map((f) => f.message.content[0].text);
const statuses = () => [...events, ...providerEvents].flatMap((e) =>
  e.type === "status" && e.key === "claude-connection" ? [e.text] : [],
);

function send() {
  const onTurnResult = vi.fn();
  const onAccepted = vi.fn();
  const turn = claude.sendClaudeTurn({ ...input(), text: "hello", onTurnResult, onAccepted });
  return { turn, onTurnResult, onAccepted };
}

function acknowledge() {
  emit({
    type: "control_response",
    response: { subtype: "success", request_id: wire.sent.at(-1)!.request_id, response: {} },
  });
}

function assistant(text: string, fields = {}) {
  emit({
    type: "assistant",
    message: { model: "claude", content: [{ type: "text", text }] },
    ...fields,
  });
}

function giveUp(api_error?: string, error = "server_error", fields = {}) {
  const text = "API Error: " + (api_error ?? error);
  emit({
    type: "assistant", is_api_error_message: true, error, api_error,
    message: { model: "<synthetic>", content: [{ type: "text", text }] },
  });
  result({ is_error: true, terminal_reason: "api_error", result: text, ...fields });
}

beforeEach(() => {
  vi.useFakeTimers();
});

it("waits for a slow initialize, clearing the single warning at 20 seconds", async () => {
  wire.ack = false;
  const { turn } = send();
  await vi.advanceTimersByTimeAsync(4999);
  expect(statuses()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(statuses()).toEqual([slow]);
  await vi.advanceTimersByTimeAsync(15000);
  acknowledge();
  await flush();
  expect(statuses()).toEqual([slow, ""]);
  expect(wire.spawns).toHaveLength(1);
  expect(prompts()).toEqual(["hello"]);
  expect(events.some((e) => e.type === "session.error")).toBe(false);
  result();
  await turn;
});

it("starts again with a fresh id after 60 seconds and sends exactly once", async () => {
  wire.ack = false;
  const { turn, onAccepted } = send();
  await vi.advanceTimersByTimeAsync(59999);
  expect(wire.spawns).toHaveLength(1);
  wire.ack = true;
  await vi.advanceTimersByTimeAsync(1);
  expect(wire.spawns).toHaveLength(2);
  expect(wire.spawns[1].at(-2)).toBe("--session-id");
  expect(wire.spawns[1].at(-1)).not.toBe(wire.spawns[0].at(-1));
  expect(prompts()).toEqual(["hello"]);
  expect(onAccepted).toHaveBeenCalledOnce();
  expect(statuses().at(-1)).toBe("");
  result();
  await turn;
});

it("surfaces the plain error after two initialization deadlines", async () => {
  wire.ack = false;
  const { turn } = send();
  await vi.advanceTimersByTimeAsync(120000);
  await expect(turn).rejects.toThrow(
    "Claude did not start within 60 seconds, twice. This Mac is busy or low on memory. Close something, then press Retry.",
  );
  expect(wire.spawns).toHaveLength(2);
  expect(prompts()).toEqual([]);
});

it("retries a pre-initialize death once with the original resume id", async () => {
  claude.bindClaudeSession("s", "existing", "/repo");
  wire.ack = false;
  const { turn } = send();
  await flush();
  wire.exit(1);
  await flush();
  expect(wire.spawns).toHaveLength(2);
  expect(wire.spawns[1]).toEqual(wire.spawns[0]);
  expect(wire.spawns[1].slice(-2)).toEqual(["--resume", "existing"]);
  expect(events.some((e) => e.type === "session.ended")).toBe(false);
  wire.exit(137);
  await expect(turn).rejects.toThrow(killed);
  expect(prompts()).toEqual([]);
});

it.each(["cancelClaudeTurn", "stopClaudeSession"] as const)("ends startup immediately on %s", async (stop) => {
  wire.ack = false;
  const { turn } = send();
  const settled = vi.fn();
  void turn.then(settled, () => {});
  await vi.advanceTimersByTimeAsync(6000);
  await claude[stop]("s");
  await flush();
  expect(settled).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(120000);
  expect(wire.spawns).toHaveLength(1);
  expect(prompts()).toEqual([]);
});

it("honours the runtime abort signal before acceptance", async () => {
  wire.ack = false;
  const controller = new AbortController();
  const turn = claude.sendClaudeTurn({ ...input(), text: "hello", signal: controller.signal });
  const settled = vi.fn();
  void turn.then(settled, () => {});
  await flush();
  controller.abort();
  await flush();
  expect(settled).toHaveBeenCalledOnce();
  expect(prompts()).toEqual([]);
});

it("does not launch if the session stops while resolving the executable", async () => {
  const binary = Promise.withResolvers<{ path: string }>();
  claude.setClaudeBinaryResolver(() => binary.promise);
  try {
    const { turn } = send();
    await flush();
    await claude.stopClaudeSession("s");
    binary.resolve({ path: "/fake/claude" });
    await flush();
    expect(wire.spawns).toEqual([]);
    await turn;
  } finally {
    claude.setClaudeBinaryResolver(async () => ({ path: "/fake/claude" }));
  }
});

it("reports only repeated CLI retries and one recovery per drop", async () => {
  const { turn } = await start();
  retry(1);
  assistant("first");
  expect(statuses()).toEqual([]);
  retry(3);
  retry(4, 529);
  assistant("working");
  assistant("done");
  retry(2);
  result();
  await turn;
  expect(statuses()).toEqual([
    "Connection to Claude dropped. Reconnecting (try 3 of 10)…",
    "Claude's servers are busy (529). Trying again (try 4 of 10)…",
    "Reconnected to Claude.",
    "Connection to Claude dropped. Reconnecting (try 2 of 10)…",
    "Reconnected to Claude.",
  ]);
});

it("continues in the same turn after sleep and counts both result costs once", async () => {
  const { turn, onAccepted, onTurnResult } = send();
  await flush();
  assistant("partial");
  giveUp("computer_slept", "server_error", { total_cost_usd: 2 });
  expect(statuses()).toEqual([
    "The Mac went to sleep and Claude lost its connection. Carrying on (try 1 of 5)…",
  ]);
  await vi.advanceTimersByTimeAsync(1999);
  expect(prompts()).toEqual(["hello"]);
  expect(onTurnResult).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(prompts()).toEqual(["hello", carryOn]);
  expect(wire.spawns).toHaveLength(1);
  assistant("finished");
  result({ total_cost_usd: 5 });
  await turn;
  expect(events.filter((e) => e.type === "turn.metrics").map((e) => e.costUsd)).toEqual([2, 3]);
  expect(JSON.stringify(events)).not.toContain("API Error");
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
  expect(onAccepted).toHaveBeenCalledOnce();
});

it("allows all five delayed continues and fails if the fifth also drops", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  for (const [index, delay] of [2, 10, 30, 60, 120].entries()) {
    giveUp();
    await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
    expect(prompts()).toHaveLength(index + 1);
    expect(onTurnResult).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(prompts()).toHaveLength(index + 2);
    assistant("ignored", { parent_tool_use_id: "nested" });
    assistant("interrupted", { is_aborted: true });
  }
  giveUp();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: exhausted });
  expect(events.filter((e) => e.type === "session.error")).toEqual([{ type: "session.error", message: exhausted }]);
  expect(events.filter((e) => e.type === "session.ended")).toEqual([]);
});

it.each(["assistant", "tool result"])("resets the count on a real %s", async (progress) => {
  const { turn } = await start();
  giveUp("connection_failed");
  await vi.advanceTimersByTimeAsync(2000);
  if (progress === "assistant") {
    assistant("progress");
  } else {
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", content: "ok" }] } });
  }
  giveUp("request_timeout", "overloaded");
  expect(statuses().at(-1)).toBe("Claude lost its connection. Carrying on (try 1 of 5)…");
  await vi.advanceTimersByTimeAsync(2000);
  expect(prompts()).toEqual(["hello", carryOn, carryOn]);
  result();
  await turn;
});

it.each(["cancelClaudeTurn", "stopClaudeSession", "forgetClaudeSession"] as const)(
  "cancels a pending continue on %s", async (stop) => {
    const { turn, onTurnResult } = send();
    await flush();
    giveUp();
    await claude[stop]("s");
    await turn;
    expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
    await vi.advanceTimersByTimeAsync(120000);
    expect(prompts()).toEqual(["hello"]);
  },
);

it("uses a steer instead of a pending continue", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  await claude.steerClaudeTurn({ ...input(), text: "check the logs" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(prompts()).toEqual(["hello", "check the logs"]);
  expect(onTurnResult).not.toHaveBeenCalled();
  result();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
});

it("does not strand the turn if a replacement steer cannot be written", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  wire.rejectUser = true;
  await expect(claude.steerClaudeTurn({ ...input(), text: "steer" })).rejects.toThrow("write failed");
  await vi.advanceTimersByTimeAsync(1000);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: "write failed" });
  await expect(turn).rejects.toThrow("write failed");
});

it("interrupts a background wake during backoff instead of sending another continue", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  assistant("job finished");
  await claude.cancelClaudeTurn("s");
  expect(wire.sent.at(-1)?.request?.subtype).toBe("interrupt");
  expect(onTurnResult).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3000);
  expect(prompts()).toEqual(["hello"]);
  result({ subtype: "error_during_execution", errors: ["Interrupted by user"] });
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

it("does not continue over a queued prompt or on a later, unrelated API error", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp(undefined, "server_error", { queued_turn_count: 1 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(prompts()).toEqual(["hello"]);
  expect(onTurnResult).not.toHaveBeenCalled();
  result({ is_error: true, terminal_reason: "api_error", result: "Bad request" });
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: "Bad request" });
});

it("cancels the continue on a non-restartable exit during backoff", async () => {
  const { turn } = await start();
  giveUp();
  wire.exit(null);
  await expect(turn).rejects.toThrow("Claude stopped unexpectedly.");
  await vi.advanceTimersByTimeAsync(3000);
  expect(prompts()).toEqual(["hello"]);
});

it("keeps the original usage-limit transcript and result", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
  giveUp(undefined, "rate_limit");
  await turn;
  expect(events).toContainEqual({ type: "message.delta", text: "API Error: rate_limit" });
  expect(events).toContainEqual({ type: "usage.limited" });
  expect(events.some((e) => e.type === "session.error")).toBe(false);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
  expect(statuses()).toEqual([]);
});

it("does not reclassify a rate_limit diagnostic with no rate window as a crash", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp(undefined, "rate_limit");
  await turn;
  expect(events.filter((e) => e.type === "session.error" || e.type === "message.delta"))
    .toEqual([{ type: "message.delta", text: "API Error: rate_limit" }]);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
});

it("never continues an API failure while compacting", async () => {
  const turn = claude.compactClaudeContext(input());
  await flush();
  giveUp();
  await expect(turn).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(3000);
  expect(prompts()).toEqual(["/compact"]);
  expect(events).toContainEqual({ type: "session.error", message: "API Error: server_error" });
});

it("fails an auth error exactly once, without a duplicate synthetic message", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp(undefined, "authentication_failed");
  await turn;
  const error = "API Error: authentication_failed";
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error });
  expect(events.filter((e) => e.type === "session.error" || e.type === "message.delta"))
    .toEqual([{ type: "session.error", message: error }]);
  expect(statuses()).toEqual([]);
});

it("continues a provider-started turn on the same child but never restarts it on exit", async () => {
  claude.watchClaudeSession("s", watcher);
  const { turn } = await start();
  result();
  await turn;
  assistant("follow up");
  giveUp();
  await vi.advanceTimersByTimeAsync(2000);
  expect(prompts()).toEqual(["hello", carryOn]);
  expect(watcher.turnEnded).not.toHaveBeenCalled();
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(wire.spawns).toHaveLength(1);
  expect(watcher.turnEnded).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: killed });
});

it("resumes an accepted turn after SIGKILL without ending it or resending the prompt", async () => {
  const { turn, onAccepted, onTurnResult } = send();
  await flush();
  emit({ type: "system", subtype: "init", session_id: "real-id" });
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(2999);
  expect(statuses()).toEqual([killed + " Restarting it (try 1 of 2)…"]);
  expect(wire.spawns).toHaveLength(1);
  expect(claude.hasClaudeLiveWork("s")).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(wire.spawns[1].slice(-2)).toEqual(["--resume", "real-id"]);
  expect(prompts()).toEqual(["hello", carryOn]);
  expect(onTurnResult).not.toHaveBeenCalled();
  expect(events.some((e) => e.type === "session.ended")).toBe(false);
  result();
  await turn;
  expect(onAccepted).toHaveBeenCalledOnce();
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
});

it("stops after two restarts without progress", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  for (let i = 1; i <= 2; i++) {
    wire.exit(137);
    await vi.advanceTimersByTimeAsync(3000);
    expect(wire.spawns).toHaveLength(i + 1);
  }
  wire.exit(137);
  await expect(turn).rejects.toThrow(killed);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: killed });
});

it("honours reduced access while waiting for a replacement process", async () => {
  const turn = claude.sendClaudeTurn({
    ...input({ runtimeMode: "full-access" }), text: "hello",
  });
  await flush();
  expect(wire.spawns[0]).toContain("bypassPermissions");
  wire.exit(137);
  await claude.applyClaudeSettings(input({ runtimeMode: "supervised" }));
  await vi.advanceTimersByTimeAsync(3000);
  expect(wire.spawns[1]).not.toContain("bypassPermissions");
  emit({
    type: "control_request", request_id: "reduced",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo ok" } },
  });
  const request = events.find((e) => e.type === "approval.requested");
  expect(request).toBeDefined();
  claude.respondClaudeApproval("s", request!.requestId, "deny");
  await flush();
  result();
  await turn;
});

it("does not let half-written text reset the restart count", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  for (let i = 0; i < 3; i++) {
    emit({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } },
    });
    wire.exit(137);
    if (i < 2) await vi.advanceTimersByTimeAsync(3000);
  }
  await expect(turn).rejects.toThrow(killed);
  expect(wire.spawns).toHaveLength(3);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: killed });
});

it("carries on with the interrupted work after a background wake finishes", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  assistant("job finished");
  await vi.advanceTimersByTimeAsync(5000);
  expect(prompts()).toEqual(["hello"]);
  result();
  expect(onTurnResult).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(prompts()).toEqual(["hello", carryOn]);
  assistant("all done");
  result();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
});

it.each([
  { type: "system", subtype: "init", session_id: "x" },
  { type: "stream_event", event: { type: "message_start", message: {} } },
])("holds the continue from the moment a background wake starts ($type)", async (frame) => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  emit(frame);
  await vi.advanceTimersByTimeAsync(5000);
  expect(prompts()).toEqual(["hello"]);
  await claude.cancelClaudeTurn("s");
  expect(wire.sent.at(-1)?.request?.subtype).toBe("interrupt");
  result({ subtype: "error_during_execution", errors: ["Interrupted by user"] });
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

it("takes back its status line when stopped or out of tries", async () => {
  const first = send();
  await flush();
  giveUp();
  expect(statuses().at(-1)).toContain("Carrying on");
  await claude.cancelClaudeTurn("s");
  await first.turn;
  expect(statuses().at(-1)).toBe("");

  const second = send();
  await flush();
  wire.exit(137);
  expect(statuses().at(-1)).toContain("Restarting it");
  await claude.stopClaudeSession("s");
  await second.turn;
  expect(statuses().at(-1)).toBe("");
});

it("restarts when the continue cannot be written because Claude was killed", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  wire.rejectUser = true;
  await vi.advanceTimersByTimeAsync(2000);
  wire.rejectUser = false;
  wire.exit(137);
  expect(statuses().at(-1)).toContain("Restarting it");
  await vi.advanceTimersByTimeAsync(3000);
  expect(prompts()).toEqual(["hello", carryOn]);
  expect(onTurnResult).not.toHaveBeenCalled();
  result();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
});

it("ends a stopped turn whose continue could not be written", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  wire.rejectUser = true;
  await vi.advanceTimersByTimeAsync(2000);
  await claude.cancelClaudeTurn("s");
  await vi.advanceTimersByTimeAsync(1000);
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

it("stays interrupted when a wake finishes well after Stop", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  assistant("job finished");
  await claude.cancelClaudeTurn("s");
  result();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

it("gives way to a prompt queued behind a failed wake", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp();
  assistant("job finished");
  giveUp(undefined, "server_error", { queued_turn_count: 1 });
  assistant("queued answer");
  result();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
  await vi.advanceTimersByTimeAsync(10000);
  expect(prompts()).toEqual(["hello"]);
});

it("does not carry a usage limit over to the replacement", async () => {
  const { turn } = await start();
  emit({
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 4102444800 },
  });
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  giveUp();
  expect(events.some((e) => e.type === "usage.limited")).toBe(false);
  expect(statuses().at(-1)).toContain("Carrying on");
  await vi.advanceTimersByTimeAsync(2000);
  result();
  await turn;
});

it("still opens a new conversation if the second start finds the old one gone", async () => {
  claude.bindClaudeSession("s", "existing", "/repo");
  wire.ack = false;
  const { turn } = send();
  await flush();
  wire.exit(1);
  await flush();
  expect(wire.spawns).toHaveLength(2);
  wire.ack = true;
  wire.stderr("No conversation found with session ID: existing");
  wire.exit(1);
  await flush();
  expect(wire.spawns).toHaveLength(3);
  expect(wire.spawns[2]).not.toContain("--resume");
  expect(prompts()).toEqual(["hello"]);
  result();
  await turn;
});

it("does not lend a habit's app access to a background wake", async () => {
  const turn = claude.sendClaudeTurn({ ...input(), text: "habit", habitAppCli: "/app/bin app" });
  await flush();
  const ask = (request_id: string) => emit({
    type: "control_request", request_id,
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "/app/bin app chats.recent" } },
  });
  giveUp();
  emit({ type: "system", subtype: "init", session_id: "x" });
  ask("wake");
  const asked = events.filter((e) => e.type === "approval.requested");
  expect(asked).toHaveLength(1);
  claude.respondClaudeApproval("s", asked[0].requestId, "deny");
  await flush();
  result();
  await vi.advanceTimersByTimeAsync(2000);
  ask("habit");
  await flush();
  expect(events.filter((e) => e.type === "approval.requested")).toHaveLength(1);
  result();
  await turn;
});

it("restarts for a prompt that joined a turn Claude had started itself", async () => {
  const first = await start();
  claude.watchClaudeSession("s", watcher);
  result();
  await first.turn;
  emit({ type: "system", subtype: "init", session_id: "x" });
  assistant("working by myself");
  const { turn } = send();
  await flush();
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(wire.spawns).toHaveLength(2);
  result();
  await turn;
});

it("restarts in the original folder when the folder changes in between", async () => {
  const { turn } = await start();
  wire.exit(137);
  await claude.applyClaudeSettings(input({ cwd: "/other" }));
  await vi.advanceTimersByTimeAsync(3000);
  expect(wire.locations[1][0]).toBe("/repo");
  result();
  await turn;
  const next = claude.sendClaudeTurn({ ...input({ cwd: "/other" }), text: "again" });
  await flush();
  expect(wire.locations.at(-1)![0]).toBe("/other");
  result();
  await next;
});

it("starts again when the first write fails before the exit is reported", async () => {
  wire.ack = false;
  wire.rejectControl = true;
  const { turn } = send();
  await flush();
  wire.rejectControl = false;
  wire.ack = true;
  wire.exit(137);
  await flush();
  expect(wire.spawns).toHaveLength(2);
  expect(prompts()).toEqual(["hello"]);
  result();
  await turn;
});

it("withdraws the dead process's pending approval and restarts the count after progress", async () => {
  const { turn } = await start();
  emit({
    type: "control_request",
    request_id: "old",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo ok" } },
  });
  const request = events.find((e) => e.type === "approval.requested");
  expect(request).toBeDefined();
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(events).toContainEqual({ type: "approval.resolved", requestId: request!.requestId, decision: "cancelled" });
  assistant("progress");
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(statuses().at(-1)).toBe(killed + " Restarting it (try 1 of 2)…");
  result();
  await turn;
});

it("counts a second SIGKILL during restart against the same budget", async () => {
  const { turn } = await start();
  wire.ack = false;
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  wire.ack = true;
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(wire.spawns).toHaveLength(3);
  expect(prompts()).toEqual(["hello", carryOn]);
  result();
  await turn;
});

it("stops during the replacement child's initialize", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  wire.ack = false;
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  await claude.cancelClaudeTurn("s");
  await turn;
  acknowledge();
  await vi.advanceTimersByTimeAsync(120000);
  expect(prompts()).toEqual(["hello"]);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

it("does not let a zero-turn startup failure finish the interrupted turn as a success", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  wire.ack = false;
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  result({ num_turns: 0, is_error: true, terminal_reason: "api_error", result: "Sign in" });
  wire.exit(1);
  await expect(turn).rejects.toThrow("Claude stopped unexpectedly (exit code 1).");
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({
    status: "failed", error: "Claude stopped unexpectedly (exit code 1).",
  });
  expect(prompts()).toEqual(["hello"]);
});

it("delivers a steer to the resumed child in place of the continue", async () => {
  const { turn } = await start();
  wire.exit(137);
  const steer = claude.steerClaudeTurn({ ...input(), text: "do this first" });
  await vi.advanceTimersByTimeAsync(3000);
  await steer;
  expect(prompts()).toEqual(["hello", "do this first"]);
  result();
  await turn;
});

it("cancels a pending restart immediately", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  wire.exit(137);
  await claude.cancelClaudeTurn("s");
  await turn;
  await vi.advanceTimersByTimeAsync(3000);
  expect(wire.spawns).toHaveLength(1);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

const allText = (at: number) => wire.sent.filter((f) => f.type === "user").at(at)!
  .message.content.map((block: { text?: string; type: string }) => block.text ?? block.type);
const unseen = "The messages below may not have reached you. If you have not handled them yet, do that too:";

it("brings a prompt no reply followed to the replacement, images included", async () => {
  const turn = claude.sendClaudeTurn({
    ...input(), text: "hello",
    attachments: [{ id: "i", kind: "image", name: "a.png", mimeType: "image/png", data: "AAAA" } as never],
  });
  await flush();
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn, unseen, ...allText(0)]);
  expect(allText(0)).toContain("image");
  assistant("on it", {});
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn]);
  result();
  await turn;
});

it("brings a steer the reply under way could not have seen, but not one a later reply followed", async () => {
  const { turn } = await start();
  const reply = (id: string) => emit({ type: "assistant", message: { id, model: "claude", content: [{ type: "text", text: id }] } });
  emit({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } });
  await claude.steerClaudeTurn({ ...input(), text: "also this" });
  reply("m1");
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn, unseen, "also this"]);
  reply("m2");
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn]);
  result();
  await turn;
});

it("brings a steer sent before the reply to the prompt had started, or after a tool result", async () => {
  const { turn } = await start();
  const started = (id: string) => emit({ type: "stream_event", event: { type: "message_start", message: { id } } });
  const reply = (id: string) => emit({ type: "assistant", message: { id, model: "claude", content: [{ type: "text", text: id }] } });
  await claude.steerClaudeTurn({ ...input(), text: "also this" });
  started("m1");
  reply("m1");
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn, unseen, "also this"]);
  started("m2");
  reply("m2");
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } });
  await claude.steerClaudeTurn({ ...input(), text: "and that" });
  started("m3");
  reply("m3");
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn, unseen, "and that"]);
  result();
  await turn;
});

it("does not bring a steer the replacement has already replied to", async () => {
  const { turn } = await start();
  wire.exit(137);
  const steer = claude.steerClaudeTurn({ ...input(), text: "do this first" });
  await vi.advanceTimersByTimeAsync(3000);
  await steer;
  emit({ type: "assistant", message: { id: "m1", model: "claude", content: [{ type: "text", text: "both done" }] } });
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn]);
  result();
  await turn;
});

it("brings a steer sent while a queued message waited for its reply", async () => {
  const { turn } = await start();
  const reply = (id: string) => emit({ type: "assistant", message: { id, model: "claude", content: [{ type: "text", text: id }] } });
  reply("m1");
  await claude.steerClaudeTurn({ ...input(), text: "queued" });
  result({ queued_turn_count: 1 });
  await claude.steerClaudeTurn({ ...input(), text: "and that" });
  reply("m2");
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  expect(allText(-1)).toEqual([carryOn, unseen, "and that"]);
  result();
  await turn;
});

it("puts a lost prompt behind the steer that takes the continue's place", async () => {
  const { turn } = await start();
  wire.exit(137);
  const steer = claude.steerClaudeTurn({ ...input(), text: "do this first" });
  await vi.advanceTimersByTimeAsync(3000);
  await steer;
  expect(allText(-1)).toEqual(["do this first", unseen, "hello"]);
  result();
  await turn;
});

it("does not repeat the prompt after a dropped connection, which loses nothing", async () => {
  const { turn } = await start();
  giveUp();
  await vi.advanceTimersByTimeAsync(2000);
  expect(allText(-1)).toEqual([carryOn]);
  result();
  await turn;
});

it("stops restarting a turn that is killed again after every bit of progress", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  for (let i = 0; i < 6; i++) {
    assistant("progress " + i);
    wire.exit(137);
    if (i < 5) await vi.advanceTimersByTimeAsync(3000);
  }
  await expect(turn).rejects.toThrow(killed);
  expect(wire.spawns).toHaveLength(6);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "failed", error: killed });
});

it("stops continuing a turn whose connection drops after every bit of progress", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  for (let i = 0; i < 21; i++) {
    assistant("progress " + i);
    giveUp();
    if (i < 20) await vi.advanceTimersByTimeAsync(2000);
  }
  await turn;
  expect(prompts()).toHaveLength(21);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({
    status: "failed",
    error: "Claude keeps losing its connection. Check the internet connection, then send “continue” to carry on.",
  });
});

it("says it goes on with the queued message instead of reporting a failure", async () => {
  const { turn, onTurnResult } = send();
  await flush();
  giveUp(undefined, "server_error", { queued_turn_count: 1 });
  expect(events.some((e) => e.type === "session.error")).toBe(false);
  expect(statuses().at(-1)).toBe("Claude lost its connection. Going on with your next message…");
  assistant("queued answer");
  expect(statuses().at(-1)).toBe("Reconnected to Claude.");
  result();
  await turn;
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "completed" });
});

it("says in plain words why a killed Claude did not come back", async () => {
  const { turn } = send();
  await flush();
  wire.ack = false;
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(63000);
  await expect(turn).rejects.toThrow(
    "Claude was stopped and did not start again within 60 seconds. This Mac is busy or low on memory. Close something, then send “continue” to carry on.",
  );
});

it("keeps the reason it was stopped for when its conversation is gone", async () => {
  const { turn } = send();
  await flush();
  wire.ack = false;
  wire.exit(137);
  await vi.advanceTimersByTimeAsync(3000);
  wire.stderr("No conversation found with session ID: " + wire.spawns[1].at(-1));
  wire.exit(1);
  await expect(turn).rejects.toThrow(killed);
});
