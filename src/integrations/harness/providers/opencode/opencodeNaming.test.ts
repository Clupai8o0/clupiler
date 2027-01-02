import { beforeEach, expect, it, vi } from "vitest";

const { runPrompt } = vi.hoisted(() => ({ runPrompt: vi.fn() }));
vi.mock("./opencodeText", () => ({ runOpenCodeTextPrompt: runPrompt }));
vi.mock("../../core/availability", () => ({ isHarnessAvailable: () => true }));
vi.mock("../../../../platform/tauri/fs", () => ({
  gitStagedContext: async () => ({ branch: "b", summary: "s", patch: "p" }),
  gitRangeContext: async () => ({ base: "main", head: "b", commitSummary: "s", diffSummary: "d", diffPatch: "p" }),
}));

const { generateHarnessBranchName, generateHarnessTitle, registerHarness } = await import("../../core/registry");
const { generateCommitMessage, generatePrContent } = await import("../../core/textHarness");
const { generateOpenCodeBranchName, generateOpenCodeCommitMessage, generateOpenCodePrContent } = await import("./opencodeGit");
const { generateOpenCodeSessionTitle } = await import("./opencodeTitle");

const mine = "opencode:clupiler-runpod/My-Model";

beforeEach(() => {
  runPrompt.mockReset();
  runPrompt.mockResolvedValue("fix-the-menu");
  registerHarness({
    id: "opencode",
    live: false,
    generateTitle: generateOpenCodeSessionTitle,
    generateBranchName: generateOpenCodeBranchName,
    generateCommitMessage: generateOpenCodeCommitMessage,
    generatePrContent: generateOpenCodePrContent,
  } as unknown as Parameters<typeof registerHarness>[0]);
});

it("names a session with the session's own model", async () => {
  await generateHarnessTitle("opencode", { sessionId: "s", cwd: "/repo", message: "Fix the menu", model: mine });
  expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ model: mine }));
});

it("names a branch with the session's own model", async () => {
  await generateHarnessBranchName("opencode", "/repo", "Fix the menu", mine);
  expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ model: mine }));
});

it("does not ask OpenCode for another agent's model", async () => {
  await generateHarnessBranchName("opencode", "/repo", "Fix the menu", "codex:gpt-5.4");
  expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ model: undefined }));
});

it("writes commit messages and pull requests with the open chat's own model", async () => {
  runPrompt.mockResolvedValue('{"subject":"Fix the menu","body":""}');
  await generateCommitMessage("/repo", "opencode", undefined, undefined, mine);
  await generatePrContent("/repo", "opencode", mine);
  expect(runPrompt.mock.calls.map(([input]) => input.model)).toEqual([mine, mine]);
});

it("does not ask OpenCode to write with another agent's model", async () => {
  runPrompt.mockResolvedValue('{"subject":"Fix the menu","body":""}');
  await generateCommitMessage("/repo", "opencode", undefined, undefined, "codex:gpt-5.4");
  await generatePrContent("/repo", "opencode", "codex:gpt-5.4");
  expect(runPrompt.mock.calls.map(([input]) => input.model)).toEqual([undefined, undefined]);
});
