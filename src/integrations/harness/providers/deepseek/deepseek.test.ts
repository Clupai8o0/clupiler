import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, SendTurnInput } from "../../core/types";

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
const wire = vi.hoisted(() => ({
  sent: [] as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown }[],
  line: (_line: string) => {},
  resume: "ok" as "ok" | "gone",
  failWrites: false,
}));

vi.mock("../../core/child", () => ({
  resolveDeepSeekBinary: async () => ({ path: "/bin/dsh" }),
  spawnChild: async () => {},
  killChild: async () => {},
  unwatchChild: () => {},
  watchChild: (_id: string, onLine: (line: string) => void) => {
    wire.line = onLine;
  },
  writeChild: async (_id: string, line: string) => {
    if (wire.failWrites) throw new Error("gone");
    const message = JSON.parse(line) as Message;
    wire.sent.push(message);
    const reply = (body: object) =>
      queueMicrotask(() => wire.line(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body })));
    if (message.method === "initialize") reply({ result: {} });
    if (message.method === "session/resume" && wire.resume === "gone")
      reply({ error: { code: -32602, message: "unknown session" } });
    else if (message.method === "session/new" || message.method === "session/resume")
      reply({
        result: {
          sessionId: message.method === "session/new" ? "new" : "old",
          configOptions: [{ id: "model", currentValue: '["d","flash"]', options: [{ value: '["d","flash"]', name: "Flash" }] }],
        },
      });
  },
}));

const deepseek = await import("./deepseek");
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const prompts = () => wire.sent.filter((message) => message.method === "session/prompt");
const finish = (id?: number) =>
  wire.line(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
const askPermission = (id: number, title: string) =>
  wire.line(JSON.stringify({
    jsonrpc: "2.0", id, method: "session/request_permission",
    params: {
      sessionId: "new",
      toolCall: { toolCallId: "t", title, kind: "other" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  }));

function input(events: HarnessEvent[], extra: Partial<SendTurnInput> = {}): SendTurnInput {
  return {
    sessionId: "s", cwd: "/tmp", model: "deepseek:d/flash", text: "hi",
    runtimeMode: "supervised", onEvent: (event) => events.push(event), ...extra,
  };
}

describe("DeepSeek session", () => {
  beforeEach(async () => {
    wire.failWrites = false;
    wire.resume = "ok";
    await deepseek.forgetDeepSeekSession("s");
    wire.sent.length = 0;
  });

  it("keeps the running turn's permissions while a full-access turn waits", async () => {
    const first: HarnessEvent[] = [];
    const second: HarnessEvent[] = [];
    const one = deepseek.sendDeepSeekTurn(input(first));
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const two = deepseek.sendDeepSeekTurn(input(second, { runtimeMode: "full-access" }));
    await flush();
    askPermission(90, "bash");
    await vi.waitFor(() => expect(first.some((e) => e.type === "approval.requested")).toBe(true));
    expect(second).toEqual([]);
    deepseek.respondDeepSeekApproval("s", 90, "deny");
    finish(prompts()[0].id);
    await one;
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    askPermission(91, "bash");
    await vi.waitFor(() =>
      expect(wire.sent.find((message) => message.id === 91 && message.result)).toMatchObject({
        result: { outcome: { optionId: "allow" } },
      }));
    finish(prompts()[1].id);
    await two;
  });

  it("allows a read while planning even when dsh calls it other", async () => {
    const turn = deepseek.sendDeepSeekTurn(input([], { intent: "plan" }));
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    askPermission(92, "read");
    await vi.waitFor(() =>
      expect(wire.sent.find((message) => message.id === 92 && message.result)).toMatchObject({
        result: { outcome: { optionId: "allow" } },
      }));
    finish(prompts()[0].id);
    await turn;
  });

  it("does not send a turn that was cancelled while it waited", async () => {
    const abort = new AbortController();
    const one = deepseek.sendDeepSeekTurn(input([]));
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const two = deepseek.sendDeepSeekTurn(input([], { signal: abort.signal }));
    abort.abort();
    finish(prompts()[0].id);
    await Promise.all([one, two]);
    expect(prompts()).toHaveLength(1);
  });

  it("says so when the chosen model is not offered", async () => {
    await expect(deepseek.sendDeepSeekTurn(input([], { model: "deepseek:d/missing" })))
      .rejects.toThrow("does not offer the model");
    expect(prompts()).toHaveLength(0);
  });

  it("starts a new conversation only when dsh says the old one is gone", async () => {
    wire.resume = "gone";
    deepseek.bindDeepSeekSession("s", "old", "/tmp");
    const turn = deepseek.sendDeepSeekTurn(input([]));
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    expect(prompts()[0].params?.sessionId).toBe("new");
    finish(prompts()[0].id);
    await turn;
  });

  it("stops quietly while an approval is open", async () => {
    const events: HarnessEvent[] = [];
    const turn = deepseek.sendDeepSeekTurn(input(events)).catch(() => undefined);
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    askPermission(93, "bash");
    await vi.waitFor(() => expect(events.some((e) => e.type === "approval.requested")).toBe(true));
    wire.failWrites = true;
    await deepseek.stopDeepSeekSession("s");
    await turn;
    await flush();
  });
});
