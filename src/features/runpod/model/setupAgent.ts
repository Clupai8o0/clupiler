import type { loadOperatorPolicy } from "../../agent-app/data/operatorPolicyStore";
import { operatorProject } from "../../agent-app/model/operatorPolicy";
import type { loadRoleCatalogs, windowPickForRole, windowProjectClient } from "../../orchestration/model/modelAvailability";
import type { autoAccountPick } from "../../providers/model/autoAccount";
import type { selectedProviderAccountId, supportsProviderAccounts } from "../../providers/model/providerAccounts";
import type { defaultSessionChoice, preferredModelId } from "../../sessions/model/models";
import type { Session } from "../../sessions/model/session";
import type { RunpodChatRequest } from "./setupChat";

export type RunpodSetupAgentDeps = {
  loadOperatorPolicy: typeof loadOperatorPolicy;
  windowProjectClient: typeof windowProjectClient;
  loadRoleCatalogs: typeof loadRoleCatalogs;
  windowPickForRole: typeof windowPickForRole;
  defaultSessionChoice: typeof defaultSessionChoice;
  preferredModelId: typeof preferredModelId;
  supportsProviderAccounts: typeof supportsProviderAccounts;
  autoAccountPick: typeof autoAccountPick;
  selectedProviderAccountId: typeof selectedProviderAccountId;
  homeDir: () => Promise<string>;
};

export async function chooseRunpodSetupAgent(
  request: RunpodChatRequest & { projectCwd: string; projects: string[] },
  deps: RunpodSetupAgentDeps,
): Promise<Pick<Session, "cwd" | "harness" | "model" | "providerAccountId" | "accountPick">> {
  const policy = await deps.loadOperatorPolicy({ fresh: true });
  let cwd: string | undefined;
  for (const path of new Set([request.projectCwd, ...request.projects])) {
    if (!operatorProject(policy, path).operator) {
      continue;
    }
    const client = await deps.windowProjectClient(policy, path).catch(() => true);
    if (!client) {
      cwd = path;
      break;
    }
  }
  cwd ??= await deps.homeDir();

  let choice;
  if (request.harness) {
    choice = { harness: request.harness, model: request.model ?? deps.preferredModelId(request.harness) };
  } else {
    await deps.loadRoleCatalogs(policy, cwd);
    choice = deps.windowPickForRole(policy, cwd, false, "lead").pick
      ?? deps.defaultSessionChoice(cwd);
  }
  const { harness, model } = choice;
  const account = deps.supportsProviderAccounts(harness)
    ? deps.autoAccountPick(harness, "lead", [], cwd)
    : null;
  const providerAccountId = deps.supportsProviderAccounts(harness)
    ? account?.id ?? deps.selectedProviderAccountId(harness, cwd)
    : undefined;
  return {
    cwd,
    harness,
    model,
    ...(providerAccountId ? { providerAccountId } : {}),
    ...(account ? { accountPick: { chip: account.chip, reason: account.reason } } : {}),
  };
}
