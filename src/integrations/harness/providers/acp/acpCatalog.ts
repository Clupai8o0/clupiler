import type { AgentModel } from "../../../../features/sessions/model/models";
import type { AddedHarness } from "../../../../features/sessions/model/session";
import { noteModes, SESSION_MS, withAcpProbe } from "./acpAgent";
import { capabilities, modelsFromSession, readOptions } from "./acpProtocol";

export function discoverAcpModels(id: AddedHarness, cwd?: string): Promise<AgentModel[]> {
  return withAcpProbe(id, cwd, async (client, hello, folder) => {
    const setup = await client.request("session/new", { cwd: folder, mcpServers: [] }, SESSION_MS);
    noteModes(id, readOptions(setup));
    return modelsFromSession(id, capabilities(hello), setup);
  });
}
