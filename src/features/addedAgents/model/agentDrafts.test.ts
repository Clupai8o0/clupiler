import { describe, expect, it } from "vitest";
import { readAddedAgent } from "../../sessions/model/addedAgents";
import { entriesToShow, missingProgram, registryDraft } from "./agentDrafts";
import type { RegistryAgent } from "./agentsApi";
import { BUILT_IN_ENTRIES, foundAgents, KNOWN_AGENTS } from "./knownAgents";

const entry = (id: string, more: Partial<RegistryAgent> = {}): RegistryAgent => ({
  id,
  name: id,
  version: "1.2.3",
  description: "An agent",
  kind: "npx",
  package: `${id}@1.2.3`,
  args: ["--acp"],
  vars: {},
  installable: true,
  ...more,
});

describe("the public list", () => {
  const many = [
    entry("zeta", { description: "Works with gemini" }),
    entry("gemini", { name: "Gemini CLI" }),
    entry("goose"),
    ...Array.from({ length: 20 }, (_, at) => entry(`other-${at}`)),
  ];

  it("starts with the well-known ones and says how many more there are", () => {
    const { shown, more } = entriesToShow(many, " ");
    expect(shown.map(({ id }) => id)).toEqual(["gemini", "goose"]);
    expect(more).toBe(21);
  });

  it("puts a match in the name first, and stops at twelve", () => {
    expect(entriesToShow(many, "GEMINI").shown.map(({ id }) => id)).toEqual(["gemini", "zeta"]);
    const { shown, more } = entriesToShow(many, "other");
    expect(shown).toHaveLength(12);
    expect(more).toBe(8);
    expect(entriesToShow(many, "nothing like it")).toEqual({ shown: [], more: 0 });
  });
});

describe("a registry agent's command", () => {
  it("runs one exact version through npx or uvx", () => {
    expect(registryDraft(entry("one", { vars: { MODE: "acp" } }), undefined)).toEqual({
      name: "one",
      command: "npx",
      args: ["-y", "one@1.2.3", "--acp"],
      env: [],
      vars: { MODE: "acp" },
      registry: { id: "one", version: "1.2.3" },
    });
    expect(registryDraft(entry("two", { kind: "uvx", package: "two==1.2.3", args: [] }), undefined))
      .toMatchObject({ command: "uvx", args: ["two==1.2.3"] });
  });

  it("has no command for a download until it is there", () => {
    const binary = entry("bin", { kind: "binary", package: undefined });
    expect(registryDraft(binary, undefined)).toBeNull();
    expect(registryDraft(binary, undefined, {
      command: "/data/agents/bin/1.2.4/bin",
      args: ["acp"],
      vars: {},
      version: "1.2.4",
    })).toEqual({
      name: "bin",
      command: "/data/agents/bin/1.2.4/bin",
      args: ["acp"],
      env: [],
      registry: { id: "bin", version: "1.2.4" },
    });
  });

  it("keeps the id, name and variables of the one it updates", () => {
    const old = readAddedAgent({
      id: "acp-mine",
      name: "Mine",
      command: "npx",
      args: ["-y", "one@1.0.0"],
      env: ["ONE_KEY"],
      registry: { id: "one", version: "1.0.0" },
    });
    expect(registryDraft(entry("one"), old)).toMatchObject({
      id: "acp-mine",
      name: "Mine",
      env: ["ONE_KEY"],
      registry: { id: "one", version: "1.2.3" },
    });
  });

  it("says what to install when its runner is missing", () => {
    expect(missingProgram("npx")).toContain("Node.js");
    expect(missingProgram("uvx")).toContain("needs uv");
    expect(missingProgram("nope")).toContain("“nope” isn't on this computer");
  });
});

describe("programs already on a computer", () => {
  const paths = KNOWN_AGENTS.map(({ command }) =>
    command === "kimi" || command === "goose" ? `/bin/${command}` : null,
  );

  it("offers the ones that are there and not added yet", () => {
    expect(foundAgents(paths, []).map(({ command }) => command)).toEqual(["goose", "kimi"]);
    const added = readAddedAgent({ id: "acp-k", name: "K", command: "/opt/KIMI.exe", args: [], env: [] });
    expect(foundAgents(paths, [added]).map(({ command }) => command)).toEqual(["goose"]);
    expect(foundAgents([], [])).toEqual([]);
  });

  it("never offers a program the app already runs its own way", () => {
    const builtIn = ["claude", "codex", "opencode", "cursor-agent", "devin", "grok", "pi", "agy"];
    expect(KNOWN_AGENTS.filter(({ command }) => builtIn.includes(command))).toEqual([]);
    expect(BUILT_IN_ENTRIES["claude-acp"]).toBe("claude");
  });
});
