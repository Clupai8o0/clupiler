import {
  dropOpenCodeProviderModels,
  reloadOpenCodeCatalog,
} from "../../../integrations/harness/providers/opencode/opencodeCatalog";
import type { OwnEndpoint } from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import type {
  ModelProvider,
  OpenCodeProviders,
} from "../../../integrations/harness/providers/opencode/opencodeProviders";
import { savePickerProviderVisible } from "../../sessions/model/models";

/** What Settings, Providers shows: who serves the models OpenCode runs. */

export type ProvidersApi = Pick<
  OpenCodeProviders,
  | "list"
  | "endpoints"
  | "connectKey"
  | "connectTool"
  | "signIn"
  | "disconnect"
  | "saveEndpoint"
  | "removeEndpoint"
  | "close"
>;

/** Asks the app to open this page. */
export const OPEN_MODEL_PROVIDERS_EVENT = "monocode:open-model-providers";

/** Shown before anyone searches, in this order. */
const POPULAR = [
  "openrouter",
  "anthropic",
  "openai",
  "google",
  "github-copilot",
  "groq",
  "deepseek",
  "mistral",
  "xai",
];

const MAX_MATCHES = 40;

/** Programs that serve models on this computer, each at its own fixed address. */
export const LOCAL_APPS = [
  { id: "ollama", name: "Ollama", url: "http://127.0.0.1:11434/v1" },
  // Not "lmstudio": OpenCode knows that id and would add models of its own.
  { id: "lm-studio", name: "LM Studio", url: "http://127.0.0.1:1234/v1" },
] as const;

export type LocalApp = (typeof LOCAL_APPS)[number];

/** Models that can hold a chat; an embedding model can't. */
export function chatModels(ids: readonly string[]): string[] {
  return ids.filter((id) => !/(^|[-_/.:])embed/i.test(id));
}

/** `localhost` and `127.0.0.1` are the same place. */
export function sameAddress(left: string, right: string): boolean {
  const plain = (url: string) =>
    url.toLowerCase().replace("//localhost", "//127.0.0.1").replace(/\/+$/, "");
  return plain(left) === plain(right);
}

/** The providers to offer: the well-known ones, or what the search finds. */
export function providersToAdd(
  providers: readonly ModelProvider[],
  query: string,
): { shown: ModelProvider[]; more: number } {
  const words = query.trim().toLowerCase();
  if (!words) {
    const offered = providers.filter((provider) => !provider.connected);
    const shown = POPULAR.flatMap(
      (id) => offered.find((provider) => provider.id === id) ?? [],
    );
    return { shown, more: offered.length - shown.length };
  }
  const rank = (provider: ModelProvider) => {
    const name = provider.name.toLowerCase();
    if (name.startsWith(words) || provider.id.startsWith(words)) {
      return 0;
    }
    return name.includes(words) || provider.id.includes(words) ? 1 : 2;
  };
  const found = providers
    .filter((provider) => rank(provider) < 2)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return {
    shown: found.slice(0, MAX_MATCHES),
    more: Math.max(0, found.length - MAX_MATCHES),
  };
}

export function howConnected(provider: ModelProvider): string {
  switch (provider.how) {
    case "key":
      return "API key";
    case "account":
      return "Signed in";
    case "tool":
      return "Signed in through another program";
    case "environment":
      return provider.variable ? `Key from ${provider.variable}` : "Key from this computer";
    case "settings":
      return "Set up in your OpenCode settings";
    default:
      return "Free models, no key needed";
  }
}

export function modelCount(count: number, loading: boolean): string {
  if (count === 0) {
    return loading ? "loading models…" : "no models";
  }
  return `${count} ${count === 1 ? "model" : "models"}`;
}

/** Every id that is spoken for, so a new server never takes one of them. */
export function takenIds(
  providers: readonly ModelProvider[],
  endpoints: readonly OwnEndpoint[],
): string[] {
  return [...providers, ...endpoints].map((entry) => entry.id);
}

/** Bring the model menu in line after a provider was added. */
export async function showNewModels(): Promise<void> {
  savePickerProviderVisible("opencode", true);
  await reloadOpenCodeCatalog();
}

/** Take a provider that is gone out of the model menu. */
export async function dropModels(providerId: string): Promise<void> {
  dropOpenCodeProviderModels(providerId);
  await reloadOpenCodeCatalog();
}
