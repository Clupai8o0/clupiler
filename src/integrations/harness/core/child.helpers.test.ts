import { describe, expect, it } from "vitest";
import { isAppHelperChild } from "./child";

const id = "0d7f2f0e-6a55-4d0e-9a3c-0f4f8f3f2a11";

describe("the app's own processes", () => {
  it.each([
    `monocode-claude-probe-${id}`,
    `monocode-codex-probe-${id}`,
    `monocode-cursor-probe-${id}`,
    `monocode-grok-probe-${id}`,
    `monocode-deepseek-probe-${id}`,
    `monocode-devin-probe-${id}`,
    `monocode-hermes-probe-${id}`,
    `monocode-antigravity-probe-${id}`,
    `monocode-pi-probe-${id}`,
    `monocode-omp-probe-${id}`,
    `monocode-agent-probe-${id}`,
    "monocode-text",
    "monocode-claude-text",
    "monocode-codex-text",
    "monocode-grok-text",
    "monocode-opencode-text",
    "monocode-pi-text",
    "monocode-omp-text",
    `monocode-devin-text-${id}`,
    `monocode-pi-skills-${id}`,
    `monocode-omp-skills-${id}`,
    "monocode-opencode-providers-1",
    "monocode-codex-usage",
    `monocode-codex-store-${id}`,
    "monocode-provider-login-main-claude",
    "monocode-provider-login-main-codex-account-2",
  ])("exempts %s", (key) => {
    expect(isAppHelperChild(key)).toBe(true);
  });

  it.each([id, `${id}#0`, `${id}#${id}`, "chat#monocode-text", "agent-probe#1"])(
    "counts the chat agent %s",
    (key) => {
      expect(isAppHelperChild(key)).toBe(false);
    },
  );
});
