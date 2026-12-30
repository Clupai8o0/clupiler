import { createRoot } from "react-dom/client";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { AddedAgentsPage } from "../../src/features/addedAgents/ui/AddedAgentsPage";
import type { RegistryAgent } from "../../src/features/addedAgents/model/agentsApi";
import { PageHeader } from "../../src/features/settings/ui/settingsControls";
import { setAddedAgents, type AddedAgent } from "../../src/features/sessions/model/addedAgents";
import { setHarnessModels } from "../../src/features/sessions/model/models";
import "../../src/styles/index.css";

// The real "More agents" page over a made-up computer. Nothing here starts an agent.
const entry = (id: string, name: string, description: string, more: Partial<RegistryAgent> = {}) => ({
  id,
  name,
  description,
  version: "1.4.0",
  repository: `https://example.com/${id}`,
  license: "Apache-2.0",
  kind: "npx" as const,
  package: `${id}@1.4.0`,
  args: ["--acp"],
  vars: {},
  installable: true,
  ...more,
});
const registry: RegistryAgent[] = [
  entry("gemini", "Gemini CLI", "Google's official CLI for Gemini"),
  entry("github-copilot-cli", "GitHub Copilot", "GitHub's AI pair programmer"),
  entry("qwen-code", "Qwen Code", "Alibaba's Qwen coding assistant"),
  entry("kimi-code", "Kimi Code", "Moonshot AI's coding agent", { kind: "binary", package: undefined }),
  entry("cline", "Cline", "Autonomous coding agent that can edit files, run commands and use a browser, with your approval at each step"),
  entry("goose", "goose", "A local, extensible, open source AI agent that automates engineering tasks", { kind: "binary", package: undefined }),
  entry("claude-acp", "Claude Agent", "ACP wrapper for Anthropic's Claude"),
  entry("junie", "Junie", "AI coding agent by JetBrains", { kind: "binary", package: undefined, installable: false, reason: "The list gives no checksum for it" }),
  ...Array.from({ length: 38 }, (_, at) => entry(`other-${at}`, `Other ${at}`, "Another agent")),
];
let agents: AddedAgent[] = new URLSearchParams(location.search).has("empty")
  ? []
  : [
      { id: "acp-gemini-cli", name: "Gemini CLI", command: "npx", args: ["-y", "gemini@1.3.2", "--acp"], env: ["GEMINI_API_KEY"], registry: { id: "gemini", version: "1.3.2" } },
      { id: "acp-house-agent", name: "House agent", command: "/Users/me/bin/house-agent", args: ["--acp"], env: [] },
    ];

mockWindows("main");
mockIPC(
  (command, payload) => {
    const input = payload as { agent: AddedAgent; id: string; commands: string[] };
    switch (command) {
      case "agents_list":
        return agents;
      case "agents_save":
        agents = [...agents.filter(({ id }) => id !== input.agent.id), input.agent];
        return agents;
      case "agents_remove":
        agents = agents.filter(({ id }) => id !== input.id);
        return agents;
      case "agents_check":
        return input.commands.map((name) =>
          ["kimi", "npx", "uvx", "copilot"].includes(name) ? `/opt/homebrew/bin/${name}` : null,
        );
      case "agents_registry":
        return { at: 1_798_000_000_000, agents: registry };
      case "plugin:dialog|ask":
        return true;
      default:
        throw new Error(`${command} is not part of this fixture`);
    }
  },
  { shouldMockEvents: true },
);

setAddedAgents(agents);
if (agents.length > 0) {
  setHarnessModels("acp-gemini-cli", ["Pro", "Flash", "Flash Lite"].map((name) => ({
    id: `acp-gemini-cli:${name}`,
    harness: "acp-gemini-cli" as const,
    name,
    nativeId: name,
  })));
}

createRoot(document.getElementById("root")!).render(
  <div className="h-screen overflow-y-auto bg-background-base text-content">
    <div className="mx-auto w-full max-w-3xl px-8 py-8">
      <PageHeader title="More agents" description="Add any coding agent that isn't built in." />
      <AddedAgentsPage />
    </div>
  </div>,
);
