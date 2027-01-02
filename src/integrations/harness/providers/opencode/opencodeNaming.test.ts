import { beforeEach, expect, it, vi } from "vitest";

const { runPrompt } = vi.hoisted(() => ({ runPrompt: vi.fn() }));
vi.mock("./opencodeText", () => ({ runOpenCodeTextPrompt: runPrompt }));

const { generateHarnessBranchName, generateHarnessTitle, registerHarness } = await import("../../core/registry");
const { generateOpenCodeBranchName } = await import("./opencodeGit");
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
