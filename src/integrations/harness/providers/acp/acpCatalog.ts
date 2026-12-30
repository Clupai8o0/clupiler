import type { AgentModel } from "../../../../features/sessions/model/models";
import type { AddedHarness } from "../../../../features/sessions/model/session";
import { withAcpProbe } from "./acpAgent";
import { capabilities, modelsFromSession } from "./acpProtocol";

export function discoverAcpModels(id: AddedHarness, cwd?: string): Promise<AgentModel[]>
{
  return withAcpProbe(id, cwd, async (client, hello, folder) => {
    const setup = await client.request("session/new", { cwd: folder, mcpServers: [] }, 20_000);
    return modelsFromSession(id, capabilities(hello), setup);
  });
}
