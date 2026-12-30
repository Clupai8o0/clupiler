import type { HostProvider } from "../../../../../host/providers";
import { subscribeAddedAgents } from "../../../../features/sessions/model/addedAgents";
import { setHarnessModels } from "../../../../features/sessions/model/models";
import type { AddedHarness } from "../../../../features/sessions/model/session";
import type { HarnessAdapter } from "../../core/registry";
import { TurnNotReadyError } from "../../core/types";
import { AcpChat } from "./acpAgent";
import { discoverAcpModels } from "./acpCatalog";

export { acpSignInMethods, signInAcpAgent } from "./acpAgent";

export function acpAdapter(id: AddedHarness): HarnessAdapter {
  const chats = new Map<string, AcpChat>();
  // There is one adapter for each agent, for as long as the app runs.
  subscribeAddedAgents(() => {
    for (const open of chats.values()) {
      open.followApproval();
    }
  });
  function chat(thread: string) {
    let current = chats.get(thread);
    if (!current) {
      current = new AcpChat(id);
      chats.set(thread, current);
    }
    return current;
  }
  return {
    id,
    live: true,
    canSteer: false,
    sendTurn: (input) => chat(input.sessionId).send(input),
    async steerTurn() { throw new TurnNotReadyError("Wait for the current reply to finish."); },
    async cancelTurn(thread) { chats.get(thread)?.cancel(); },
    respondApproval: (thread, request, decision) => chats.get(thread)?.respond(request, decision),
    bindSession: (thread, providerId, cwd) => chat(thread).bind(providerId, cwd),
    async stopSession(thread) { await chats.get(thread)?.stop(); },
    async forgetSession(thread) {
      const current = chats.get(thread);
      chats.delete(thread);
      await current?.stop();
    },
    async refreshCatalog() { setHarnessModels(id, await discoverAcpModels(id)); },
  };
}

export function acpHostProvider(id: AddedHarness): HostProvider {
  const adapter = acpAdapter(id);
  return {
    send: adapter.sendTurn,
    cancel: adapter.cancelTurn,
    stop: adapter.forgetSession,
    bind: adapter.bindSession,
    approve: adapter.respondApproval,
    answer() { throw new Error("This provider does not support questions"); },
  };
}
