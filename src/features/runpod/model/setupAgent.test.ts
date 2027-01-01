import { describe, expect, it, vi } from "vitest";
import { EMPTY_OPERATOR_POLICY, withProjectRule } from "../../agent-app/model/operatorPolicy";
import { supportsProviderAccounts } from "../../providers/model/providerAccounts";
import { chooseRunpodSetupAgent, type RunpodSetupAgentDeps } from "./setupAgent";

function deps(overrides: Partial<RunpodSetupAgentDeps> = {}): RunpodSetupAgentDeps {
  return {
    loadOperatorPolicy: vi.fn(async () => EMPTY_OPERATOR_POLICY),
    windowProjectClient: vi.fn(async () => false),
    loadRoleCatalogs: vi.fn(async () => {}),
    windowPickForRole: vi.fn(() => ({
      pick: { harness: "codex" as const, model: "role-model", weight: 1 }, skipped: [],
    })),
    defaultSessionChoice: vi.fn(() => ({ harness: "claude" as const, model: "fallback-model" })),
    preferredModelId: vi.fn(() => "preferred-model"),
    supportsProviderAccounts,
    autoAccountPick: vi.fn(() => ({ id: "auto-login", chip: "Auto lead", reason: "Most usage left" })),
    selectedProviderAccountId: vi.fn(() => "selected-login"),
    homeDir: vi.fn(async () => "/home/user"),
    ...overrides,
  };
}

const request = { projectCwd: "/current", projects: ["/first", "/second"] };

describe("Runpod setup agent", () => {
  it("loads a fresh policy and catalogs before Auto picks a lead in the current project", async () => {
    const d = deps();
    expect(await chooseRunpodSetupAgent(request, d)).toEqual({
      cwd: "/current", harness: "codex", model: "role-model", providerAccountId: "auto-login",
      accountPick: { chip: "Auto lead", reason: "Most usage left" },
    });
    expect(d.loadOperatorPolicy).toHaveBeenCalledWith({ fresh: true });
    expect(d.loadRoleCatalogs).toHaveBeenCalledWith(EMPTY_OPERATOR_POLICY, "/current");
    expect(d.windowPickForRole).toHaveBeenCalledWith(EMPTY_OPERATOR_POLICY, "/current", false, "lead");
    expect(vi.mocked(d.loadRoleCatalogs).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(d.windowPickForRole).mock.invocationCallOrder[0]);
    expect(d.autoAccountPick).toHaveBeenCalledWith("codex", "lead", [], "/current");
    expect(d.defaultSessionChoice).not.toHaveBeenCalled();
    expect(d.homeDir).not.toHaveBeenCalled();
  });

  it("uses the normal session choice when the lead list has no pick", async () => {
    const d = deps({ windowPickForRole: vi.fn(() => ({ skipped: [] })), autoAccountPick: vi.fn(() => null) });
    expect(await chooseRunpodSetupAgent(request, d)).toEqual({
      cwd: "/current", harness: "claude", model: "fallback-model", providerAccountId: "selected-login",
    });
    expect(d.defaultSessionChoice).toHaveBeenCalledWith("/current");
    expect(d.selectedProviderAccountId).toHaveBeenCalledWith("claude", "/current");
  });

  it("keeps a named agent with its preferred model and chosen login", async () => {
    const d = deps({ autoAccountPick: vi.fn(() => null) });
    expect(await chooseRunpodSetupAgent({ ...request, harness: "codex" }, d)).toEqual({
      cwd: "/current", harness: "codex", model: "preferred-model", providerAccountId: "selected-login",
    });
    expect(d.preferredModelId).toHaveBeenCalledWith("codex");
    expect(d.autoAccountPick).toHaveBeenCalledWith("codex", "lead", [], "/current");
    expect(d.loadRoleCatalogs).not.toHaveBeenCalled();
    expect(d.windowPickForRole).not.toHaveBeenCalled();
    expect(d.defaultSessionChoice).not.toHaveBeenCalled();
  });

  it("uses the requested model with a named agent and still picks its account", async () => {
    const d = deps();
    expect(await chooseRunpodSetupAgent({ ...request, harness: "codex", model: "mine" }, d)).toEqual({
      cwd: "/current", harness: "codex", model: "mine", providerAccountId: "auto-login",
      accountPick: { chip: "Auto lead", reason: "Most usage left" },
    });
    expect(d.preferredModelId).not.toHaveBeenCalled();
    expect(d.autoAccountPick).toHaveBeenCalledWith("codex", "lead", [], "/current");
  });

  it("leaves the model to Auto when there is no named agent", async () => {
    expect(await chooseRunpodSetupAgent({ ...request, model: "mine" }, deps()))
      .toMatchObject({ harness: "codex", model: "role-model" });
  });

  it("omits login selection for agents without provider accounts", async () => {
    const d = deps();
    expect(await chooseRunpodSetupAgent({ ...request, harness: "cursor" }, d)).toEqual({
      cwd: "/current", harness: "cursor", model: "preferred-model",
    });
    expect(d.autoAccountPick).not.toHaveBeenCalled();
    expect(d.selectedProviderAccountId).not.toHaveBeenCalled();
  });

  it("skips client projects and takes the first personal project on the rail", async () => {
    const d = deps({ windowProjectClient: vi.fn(async (_, path) => path !== "/second") });
    expect(await chooseRunpodSetupAgent(request, d)).toMatchObject({ cwd: "/second" });
    expect(vi.mocked(d.windowProjectClient).mock.calls.map(([, path]) => path))
      .toEqual(["/current", "/first", "/second"]);
    expect(d.windowPickForRole).toHaveBeenCalledWith(EMPTY_OPERATOR_POLICY, "/second", false, "lead");
  });

  it("skips projects where the Operator is off, since the chat could do nothing there", async () => {
    const policy = withProjectRule(EMPTY_OPERATOR_POLICY, "/current", { operator: false });
    const d = deps({ loadOperatorPolicy: vi.fn(async () => policy) });
    expect(await chooseRunpodSetupAgent(request, d)).toMatchObject({ cwd: "/first" });
  });

  it("treats a failed privacy check as client", async () => {
    const d = deps({ windowProjectClient: vi.fn(async (_, path) => {
      if (path === "/current") throw new Error("Cannot follow the link");
      return false;
    }) });
    expect(await chooseRunpodSetupAgent(request, d)).toMatchObject({ cwd: "/first" });
    expect(d.autoAccountPick).toHaveBeenCalledWith("codex", "lead", [], "/first");
  });

  it("uses the home folder when no project is safe", async () => {
    const d = deps({ windowProjectClient: vi.fn(async () => true) });
    expect(await chooseRunpodSetupAgent(request, d)).toMatchObject({ cwd: "/home/user" });
    expect(d.homeDir).toHaveBeenCalledOnce();
    expect(d.loadRoleCatalogs).toHaveBeenCalledWith(EMPTY_OPERATOR_POLICY, "/home/user");
  });

  it("refuses to choose when policy cannot be read", async () => {
    const d = deps({ loadOperatorPolicy: vi.fn(async () => { throw new Error("Invalid policy"); }) });
    await expect(chooseRunpodSetupAgent(request, d)).rejects.toThrow("Invalid policy");
    expect(d.windowProjectClient).not.toHaveBeenCalled();
    expect(d.windowPickForRole).not.toHaveBeenCalled();
  });
});
