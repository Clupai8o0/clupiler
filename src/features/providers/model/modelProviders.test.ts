import { describe, expect, it } from "vitest";
import type { ModelProvider } from "../../../integrations/harness/providers/opencode/opencodeProviders";
import {
  chatModels,
  howConnected,
  providersToAdd,
  sameAddress,
  takenIds,
} from "./modelProviders";

function provider(id: string, name: string, connected = false): ModelProvider {
  return { id, name, connected, canDisconnect: false, needsSignIn: false, methods: [] };
}

describe("providersToAdd", () => {
  it("offers popular providers in order and counts only the other unconnected ones", () => {
    const providers = [
      provider("groq", "Groq"),
      provider("openai", "OpenAI"),
      provider("anthropic", "Anthropic", true),
      provider("cloud", "Cloud"),
      provider("openrouter", "OpenRouter"),
      provider("lab", "Lab", true),
      provider("google", "Google"),
      provider("other", "Other"),
    ];
    const { shown, more } = providersToAdd(providers, "  ");
    expect(shown.map((entry) => entry.id)).toEqual(["openrouter", "openai", "google", "groq"]);
    expect(more).toBe(2);
  });

  it("ranks name and id prefixes ahead of substrings, alphabetically within each group", () => {
    const providers = [
      provider("my-lab", "Beta"),
      provider("unrelated", "Other"),
      provider("central", "Lab Central", true),
      provider("alpha", "Alpha Labs"),
      provider("lab-west", "West"),
    ];
    const { shown, more } = providersToAdd(providers, " LaB ");
    expect(shown.map((entry) => entry.name)).toEqual(["Lab Central", "West", "Alpha Labs", "Beta"]);
    expect(more).toBe(0);
  });

  it("shows the best 40 results and counts only matches beyond the limit", () => {
    const matches = Array.from({ length: 43 }, (_, i) => provider(String(i), `Lab ${100 + i}`));
    const results = providersToAdd([provider("other", "Other"), ...matches.slice().reverse()], "lab");
    expect(results.shown).toEqual(matches.slice(0, 40));
    expect(results.more).toBe(3);
  });
});

it("recognizes a local server under either loopback name but distinguishes ports and paths", () => {
  const url = "http://127.0.0.1:11434/v1";
  expect(sameAddress("http://LOCALHOST:11434/v1/", url)).toBe(true);
  expect(sameAddress(url, "http://localhost:1234/v1")).toBe(false);
  expect(sameAddress(url, "http://localhost:11434/v2")).toBe(false);
});

it("keeps chat models in server order and skips embedding models", () => {
  expect(chatModels([
    "text-embedding-3-small",
    "llama3.2:3b",
    "nomic-embed-text",
    "gemma3",
    "mxbai-embed-large",
  ])).toEqual(["llama3.2:3b", "gemma3"]);
});

it("reserves ids for connected providers, unused providers and saved servers", () => {
  const providers = [provider("groq", "Groq", true), provider("google", "Google")];
  const endpoint = { id: "gpu", name: "Lab", url: "http://gpu:8000/v1", models: ["gemma3"] };
  expect(takenIds(providers, [endpoint]).sort()).toEqual(["google", "gpu", "groq"]);
});

it("names the environment variable when known and still explains the key source without it", () => {
  const groq: ModelProvider = { ...provider("groq", "Groq", true), how: "environment" };
  expect(howConnected({ ...groq, variable: "GROQ_API_KEY" })).toBe("Key from GROQ_API_KEY");
  expect(howConnected(groq)).toBe("Key from this computer");
});
