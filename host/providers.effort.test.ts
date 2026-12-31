import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ texts: [] as string[] }));
const record = vi.hoisted(() => async (input: { text: string }) => {
  calls.texts.push(input.text);
});
vi.mock("../src/integrations/harness/providers/claude/claude", async (original) => ({
  ...(await original<object>()), sendClaudeTurn: record, steerClaudeTurn: record,
}));
vi.mock("../src/integrations/harness/providers/codex/codex", async (original) => ({
  ...(await original<object>()), sendCodexTurn: record, steerCodexTurn: record,
}));
vi.mock("../src/integrations/harness/providers/cursor/cursor", async (original) => ({
  ...(await original<object>()), sendCursorTurn: record, steerCursorTurn: record,
}));

const { hostProviders } = await import("./providers");

const input = (text: string, ephemeral?: boolean) =>
  ({ sessionId: "s1", text, ephemeral }) as never;

it.each(["claude", "codex"] as const)("keeps a %s turn from stopping for more effort", async (harness) => {
  const provider = hostProviders[harness];
  calls.texts.length = 0;
  await provider.send(input("Build it"));
  await provider.steer!(input("And the tests"));
  await provider.send(input("/compact"));
  await provider.send(input("Name this chat", true));
  expect(calls.texts[0]).toMatch(/^Build it\n\n<monocode_effort>\n[^]*do the whole task in it/);
  expect(calls.texts[1]).toMatch(/^And the tests\n\n<monocode_effort>\n/);
  expect(calls.texts.slice(2)).toEqual(["/compact", "Name this chat"]);
});

it("leaves an agent without the effort hook alone", async () => {
  calls.texts.length = 0;
  await hostProviders.cursor.send(input("Build it"));
  await hostProviders.cursor.steer!(input("And the tests"));
  expect(calls.texts).toEqual(["Build it", "And the tests"]);
});
