import { addedAgent, agentStart } from "../../../../features/sessions/model/addedAgents";
import type { AgentModel } from "../../../../features/sessions/model/models";
import type { AddedHarness } from "../../../../features/sessions/model/session";
import { noteModes, SESSION_MS, withAcpProbe } from "./acpAgent";
import { AgentError, capabilities, modelsFromSession, readOptions } from "./acpProtocol";

export function discoverAcpModels(id: AddedHarness, cwd?: string): Promise<AgentModel[]> {
  const asked = addedAgent(id);
  const start = agentStart(id);
  return withAcpProbe(id, cwd, async (client, hello, folder) => {
    const setup = await client.request("session/new", { cwd: folder, mcpServers: [] }, SESSION_MS);
    // These would be the models of the command it had before.
    if (addedAgent(id) !== asked) {
      throw new AgentError("This agent changed. Try again.");
    }
    noteModes(start, readOptions(setup));
    return modelsFromSession(id, capabilities(hello), setup);
  });
}
