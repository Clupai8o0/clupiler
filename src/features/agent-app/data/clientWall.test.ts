import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseOperatorPolicy, type OperatorPolicy } from "../model/operatorPolicy";
import { clientToday, createClientWall, type ChatPlace } from "./clientWall";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  error: vi.fn(),
  real: new Map<string, string>(),
  canonical: vi.fn(),
  project: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, { path }: { path: string }) =>
    command === "operator_worktree_project" ? mocks.project(path) : mocks.canonical(path)),
}));
vi.mock("./operatorPolicyStore", () => ({ loadOperatorPolicy: mocks.load, operatorPolicyError: mocks.error }));

const policy = parseOperatorPolicy({ clientFolders: ["/work/clients"] });
const wall = (place?: ChatPlace, cached: OperatorPolicy | null = policy) =>
  createClientWall({ policy: () => cached, place: () => place });

describe("client wall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.real.clear();
    mocks.canonical.mockImplementation((path: string) => mocks.real.get(path) ?? path);
    mocks.load.mockReset().mockResolvedValue(policy);
    mocks.error.mockReturnValue(undefined);
    mocks.project.mockResolvedValue(null);
  });

  it("checks all habit folders against one fresh policy per run", async () => {
    const folders = ["/mono", "/work/own", "/work/clients/acme"];
    mocks.load.mockResolvedValueOnce(parseOperatorPolicy(null));
    expect(await clientToday(folders)).toBe(false);
    expect(await clientToday(folders)).toBe(true);
    expect(mocks.load.mock.calls).toEqual([[{ fresh: true }], [{ fresh: true }]]);
    expect(await clientToday(["/work/clients/mono", "/work/own"])).toBe(true);
  });

  it("recognizes a client through a habit folder's symlink or worktree project", async () => {
    mocks.real.set("/shortcut", "/work/clients/acme");
    expect(await clientToday(["/mono", "/shortcut"])).toBe(true);
    mocks.project.mockImplementation(async (path: string) => path === "/tree" ? "/shortcut" : null);
    expect(await clientToday(["/mono", "/tree"])).toBe(true);
    await expect(clientToday(["/mono", "/work/own"])).resolves.toBe(false);
  });

  it("rejects habit checks on a failed read, even when the store returns a policy", async () => {
    mocks.load.mockRejectedValueOnce(new Error("broken policy"));
    await expect(clientToday(["/mono"])).rejects.toThrow("broken policy");
    mocks.error.mockReturnValue({ path: "operator-policy.json", message: "permission denied" });
    await expect(clientToday(["/mono"])).rejects.toThrow("permission denied");
  });

  it("rejects a habit check if a worktree's project cannot be read", async () => {
    mocks.project.mockRejectedValue(new Error("Could not read /tree/.git"));
    await expect(clientToday(["/tree"])).rejects.toThrow("Could not read /tree/.git");
  });

  it("rejects a habit check if a linked path cannot be resolved", async () => {
    mocks.canonical.mockRejectedValue(new Error("Path lookup failed"));
    await expect(clientToday(["/shortcut"])).rejects.toThrow("Path lookup failed");
  });

  it("lets the allowed agents through without reading the policy", async () => {
    mocks.load.mockRejectedValue(new Error("broken policy"));
    await wall().check("claude", "/work/clients/acme");
    await wall().check("codex", "/work/clients/acme");
    await wall().check("antigravity", "/work/clients/acme");
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("keeps every other agent out of a client project, and out of nothing else", async () => {
    await expect(wall().check("grok", "/work/clients/acme")).rejects.toThrow(
      "Grok Build is not allowed in a client project. Use Claude Code, Codex or Antigravity here.",
    );
    for (const other of ["opencode", "cursor", "acp-antigravity", "acp-qwen", "unknown"]) {
      await expect(wall().check(other as "opencode", "/work/clients/acme")).rejects.toThrow(/client project/);
    }
    await wall().check("grok", "/work/own");
    expect(mocks.load).toHaveBeenCalledWith({ fresh: true });
  });

  it("follows a linked path to the client folder it really is", async () => {
    mocks.real.set("/home/shortcut", "/work/clients/acme");
    await expect(wall().check("grok", "/home/shortcut")).rejects.toThrow(/client project/);
  });

  it("walls a worktree by its project, from the chat or from git", async () => {
    const tree = "/trees/acme-fix";
    await expect(wall({ cwd: "/work/clients/acme", worktreeCwd: tree }).check("grok", tree, "chat")).rejects.toThrow(/client project/);
    mocks.project.mockResolvedValue("/work/clients/acme");
    await expect(wall().check("grok", tree)).rejects.toThrow(/client project/);
    // Opened as a project of its own, the chat does not know whose worktree it is.
    await expect(wall({ cwd: tree }).check("grok", tree, "chat")).rejects.toThrow(/client project/);
    mocks.project.mockResolvedValue("/work/own");
    await wall().check("grok", tree);
  });

  it("refuses outside agents when a worktree's project cannot be read", async () => {
    mocks.project.mockRejectedValue(new Error("Could not read /trees/x/.git"));
    await expect(wall().check("grok", "/trees/x")).rejects.toThrow("Could not read");
  });

  it("walls a chat working in a folder other than its own", async () => {
    await expect(wall({ cwd: "/work/own" }).check("grok", "/work/clients/acme", "chat")).rejects.toThrow(/client project/);
  });

  it("refuses outside agents when the policy cannot be read", async () => {
    mocks.load.mockRejectedValue(new Error("broken policy"));
    await expect(wall().check("grok", "/work/own")).rejects.toThrow("broken policy");
  });

  it("has something to check for every agent but the allowed ones", () => {
    expect(["claude", "codex", "antigravity", "grok", "acp-antigravity"].map((harness) => wall().limits(harness as "grok")))
      .toEqual([false, false, false, true, true]);
  });

  it("answers defaults from the policy in memory", () => {
    expect(wall().blocks("grok", "/work/clients/acme")).toBe(true);
    expect(wall().blocks("codex", "/work/clients/acme")).toBe(false);
    expect(wall().blocks("grok", "/work/own")).toBe(false);
    expect(wall(undefined, null).blocks("grok", "/work/clients/acme")).toBe(false);
  });
});
