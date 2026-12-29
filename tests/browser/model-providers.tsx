import { createRoot } from "react-dom/client";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { useState } from "react";
import type { ModelProvider } from "../../src/integrations/harness/providers/opencode/opencodeProviders";
import type { ProvidersApi } from "../../src/features/providers/model/modelProviders";
import { ModelProvidersPage } from "../../src/features/providers/ui/ModelProvidersPage";
import { ModelPicker } from "../../src/features/sessions/ui/ModelPicker";
import { setHarnessModels } from "../../src/features/sessions/model/models";
import {
  markHarnessAvailabilityProbed,
  setHarnessAvailability,
} from "../../src/integrations/harness/core/availabilityState";
import { PageHeader } from "../../src/features/settings/ui/settingsControls";
import "../../src/styles/index.css";

// The real Providers page and model menu over a made-up OpenCode.
const params = new URLSearchParams(location.search);
const count = Number(params.get("models") ?? 0);
mockWindows("main");
mockIPC(
  (command) => {
    if (command === "plugin:dialog|ask") {
      return true;
    }
    throw new Error(`${command} is not part of this fixture`);
  },
  { shouldMockEvents: true },
);

const key = { id: "key", kind: "key" as const, label: "API key", fields: [] };
const browser = {
  id: "0",
  kind: "browser" as const,
  label: "Sign in with GitHub",
  fields: [
    {
      key: "where",
      label: "GitHub account",
      required: true,
      when: [],
      options: [
        { value: "github.com", label: "GitHub.com" },
        { value: "enterprise", label: "Company server" },
      ],
    },
  ],
};
const provider = (id: string, name: string, more: Partial<ModelProvider> = {}) => ({
  id,
  name,
  connected: false,
  needsSignIn: false,
  canDisconnect: false,
  methods: [key],
  ...more,
}) as ModelProvider;

const providers = [
  provider("opencode", "OpenCode Zen", { connected: true, how: "builtin" as never }),
  provider("groq", "Groq", { connected: true, how: "key", canDisconnect: true }),
  provider("anthropic", "Anthropic", {
    connected: true,
    how: "environment",
    variable: "ANTHROPIC_API_KEY",
  }),
  provider("openai", "OpenAI", {
    connected: true,
    how: "account",
    needsSignIn: true,
    canDisconnect: true,
  }),
  provider("openrouter", "OpenRouter"),
  provider("google", "Google"),
  provider("github-copilot", "GitHub Copilot", { methods: [browser, key] }),
  provider("deepseek", "DeepSeek"),
  provider("mistral", "Mistral"),
  provider("xai", "xAI"),
  ...Array.from({ length: 140 }, (_, index) => provider(`other-${index}`, `Other ${index}`)),
];
let endpoints = [
  {
    id: "gpu-box",
    name: "GPU box",
    url: "http://gpu-box.local:8000/v1",
    models: ["qwen4-coder-80b"],
  },
];

const api: ProvidersApi = {
  list: async () => providers.map((entry) => ({ ...entry })),
  endpoints: async () => endpoints,
  connectKey: async (entry, _method, typed) => {
    if (typed === "bad") {
      throw new Error("Groq turned that key down.");
    }
    Object.assign(providers.find(({ id }) => id === entry.id)!, {
      connected: true,
      how: "key",
      canDisconnect: true,
    });
  },
  connectTool: async () => undefined,
  signIn: async () => ({
    url: "",
    instructions: "Enter code: WXYZ-1234",
    needsCode: false,
    finish: () => new Promise(() => undefined),
    cancel: async () => undefined,
  }),
  disconnect: async () => false,
  saveEndpoint: async (endpoint) => {
    endpoints = [...endpoints.filter(({ id }) => id !== endpoint.id), endpoint];
  },
  removeEndpoint: async (id) => {
    endpoints = endpoints.filter((entry) => entry.id !== id);
  },
  close: async () => undefined,
};

setHarnessAvailability({ claude: true, opencode: true } as never);
markHarnessAvailabilityProbed();
setHarnessModels(
  "opencode",
  Array.from({ length: Math.max(count, 40) }, (_, index) => {
    const from = ["groq", "anthropic", "gpu-box", "openrouter"][index % 4]!;
    return {
      id: `opencode:${from}/model-${index}`,
      harness: "opencode" as const,
      name: `Model ${index}`,
      nativeId: `${from}/model-${index}`,
      provider: { id: from, name: from },
    };
  }),
);

function Menu() {
  const [model, setModel] = useState("opencode:groq/model-0");
  return (
    <div className="fixed bottom-6 left-6">
      <ModelPicker
        harness="opencode"
        model={model}
        values={{}}
        onChange={(_harness: string, next: string) => setModel(next)}
        onSettingsChange={() => undefined}
      />
    </div>
  );
}

const readModels = async (url: string) => {
  if (url.includes("11434")) {
    return { status: 200, models: ["llama3.2:3b", "qwen4:8b", "nomic-embed-text"] };
  }
  throw new Error("refused");
};
const open = async () => api;

createRoot(document.getElementById("root")!).render(
  count > 0 ? (
    <div className="h-screen bg-background-base text-content">
      <Menu />
    </div>
  ) : (
    <div className="h-screen overflow-y-auto bg-background-base text-content">
      <div className="mx-auto w-full max-w-3xl px-8 py-8">
        <PageHeader
          title="Providers"
          description="Connect the companies and servers your models come from."
        />
        <ModelProvidersPage open={open} readModels={readModels} />
      </div>
    </div>
  ),
);
