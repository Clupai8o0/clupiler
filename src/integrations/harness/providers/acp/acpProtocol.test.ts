import { describe, expect, it } from "vitest";
import type { Attachment } from "../../../../features/sessions/model/session";
import {
  acpPrompt, askMode, capabilities, configChange, fileUri, modelsFromSession, readOptions,
  isSignedOut, missingSession, signInMethods, safeDetail,
} from "./acpProtocol";

const id = "acp-paper";
const select = (id: string, category: string, values: string[]) => ({
  id, category, type: "select", name: id, currentValue: values[0],
  options: values.map((value) => ({ value, name: value })),
});
const hello = capabilities({ agentCapabilities: {
  promptCapabilities: { image: true }, sessionCapabilities: { resume: {} }, loadSession: true,
} });

describe("added agent protocol", () => {
  it("reads only advertised features, including an empty resume capability", () => {
    expect(hello).toMatchObject({ images: true, resume: true, load: true });
    expect(capabilities({ agentCapabilities: {
      promptCapabilities: { image: "false" }, sessionCapabilities: { resume: null },
    } })).toEqual({ images: false, resume: false, load: false });
  });

  it("flattens grouped models, prefers config and maps the real setting ids", () => {
    const setup = {
      models: { availableModels: [{ modelId: "ignored" }] },
      configOptions: [
        { ...select("engine", "model", ["b"]), options: [
          { group: "labs", name: "Labs", options: [{ value: "a" }, { value: "b", name: "Bee" }] },
        ] },
        select("depth", "thought_level", ["low", "high"]),
        select("style", "mode", ["chat", "architect"]),
        select("pace", "speed", ["normal", "fast"]),
        { id: "voice", name: "Speak", type: "boolean", currentValue: true },
        select("theme", "other", ["light", "dark"]),
        { ...select("future", "other", ["x"]), type: "future" },
        select("empty", "other", []),
      ],
    };
    const models = modelsFromSession(id, hello, setup);
    expect(models.map((m) => m.id)).toEqual(["acp-paper:b", "acp-paper:a"]);
    expect(models[0]).toMatchObject({
      harness: id, nativeId: "b", name: "Bee", provider: { id: "labs", name: "Labs" },
      can: ["images", "plan"],
    });
    expect(models[1].settings).toMatchObject([
      { id: "effort", label: "Reasoning", value: "low" },
      { id: "fast", kind: "toggle", value: "false" },
      { id: "voice", kind: "toggle", value: "true" },
      { id: "theme", kind: "select" },
    ]);
    const state = readOptions(setup);
    expect(configChange(state, "fast", "true")).toEqual({ configId: "pace", value: "fast" });
    expect(configChange(state, "effort", "high")).toEqual({ configId: "depth", value: "high" });
    expect(configChange(state, "voice", "false")).toEqual({ configId: "voice", type: "boolean", value: false });
    expect(configChange(state, "effort", "low")).toBeUndefined();
    expect(configChange(state, "effort", "max")).toBeUndefined();
    expect(configChange(state, "style", "chat")).toBeUndefined();
    expect(configChange(readOptions({ configOptions: [] }, state), "fast", "true")).toBeUndefined();
  });

  it("keeps the active legacy model inside the cap and recognizes plan by name", () => {
    const models = modelsFromSession(id, capabilities({}), {
      models: { currentModelId: "m605", availableModels: Array.from({ length: 606 }, (_, i) => ({ modelId: "m" + i })) },
      modes: { currentModeId: "run", availableModes: [{ id: "think", name: "Plan" }] },
    });
    expect(models).toHaveLength(600);
    expect(models[0]).toMatchObject({ nativeId: "m605", can: ["plan"] });
    const [fallback] = modelsFromSession(id, capabilities({}), {});
    expect(fallback).toMatchObject({ id: "acp-paper:default", name: "Default" });
    expect(fallback).not.toHaveProperty("nativeId");
  });

  // Modes as these agents describe them today.
  it.each([
    ["approve", { auto: "Automatically approve tool calls", approve: "Ask before every tool call",
      smart_approve: "Ask only for sensitive tool calls", chat: "Chat only, no tool calls" }],
    ["default", { plan: "Analyze only, do not modify files or execute commands",
      default: "Require approval for file edits or shell commands", yolo: "Automatically approve all tools" }],
    ["read-only", { "read-only": "Requires approval to edit files and run commands.",
      auto: "Edits the workspace freely. Asks before using the network without approval." }],
    ["default", { default: "Standard behavior, prompts for dangerous operations", acceptEdits: "Auto-accept file edits",
      dontAsk: "Don't prompt for permissions, deny if not pre-approved", bypassPermissions: "Bypass all permission checks" }],
    [undefined, { agent: "Default agent", ask: "Answers questions about the code" }],
    [undefined, { default: "Never asks for approval" }],
    [undefined, { plan: "Asks before it changes anything" }],
  ])("finds the mode that asks first: %s", (expected, modes) => {
    const choices = Object.entries(modes).map(([value, description]) => ({ value, label: value, description }));
    expect(askMode({ current: choices[0].value, choices })).toBe(expected);
  });

  it.each([
    ["Ask only before tool calls that write files", "Edits everything"],
    ["Asks before every edit; does not run shell commands", "Edits everything"],
  ])("settles for a mode that asks about some things: %s", (some, all) => {
    const choices = [
      { value: "free", label: "Free", description: all },
      { value: "some", label: "Some", description: some },
    ];
    expect(askMode({ current: "free", choices })).toBe("some");
    // One that asks about everything still comes first.
    choices.push({ value: "each", label: "Each", description: "Asks for permission every time" });
    expect(askMode({ current: "free", choices })).toBe("each");
  });

  it("never takes a mode that says it won't ask", () => {
    const choices = ["Never asks for permission", "Edits without asking before a change", "Automatically confirms"]
      .map((description, at) => ({ value: "m" + at, label: "Mode", description }));
    expect(askMode({ current: "m0", choices })).toBeUndefined();
  });

  it("leaves the agent's own choice of company to the agent", () => {
    const [model] = modelsFromSession(id, hello, { configOptions: [
      select("engine", "model", ["a"]), select("provider", "other", ["one", "two"]), select("theme", "other", ["light"]),
    ] });
    expect(model.settings?.map((setting) => setting.id)).toEqual(["theme"]);
  });

  it("links paths without interpreting path punctuation as URI syntax", () => {
    expect(fileUri("/tmp/日本 a#?%.txt")).toBe("file:///tmp/%E6%97%A5%E6%9C%AC%20a%23%3F%25.txt");
    expect(fileUri("C:\\a b\\é.png")).toBe("file:///C:/a%20b/%C3%A9.png");
    expect(fileUri("\\\\nas\\share\\a b")).toBe("file://nas/share/a%20b");
    const picture: Attachment = { id: "image", kind: "image", mimeType: "image/png", name: "pic", data: "AA==", size: 1 };
    expect(acpPrompt("Paper", true, "look", [picture])[1]).toEqual({ type: "image", mimeType: "image/png", data: "AA==" });
    expect(acpPrompt("Paper", false, "look", [{ ...picture, path: "/pic" }])[1])
      .toMatchObject({ type: "resource_link", uri: "file:///pic" });
    expect(() => acpPrompt("Paper", false, "look", [picture])).toThrow("Paper can't read images.");
  });

  it("distinguishes missing sessions from temporary errors and auth errors", () => {
    expect(missingSession({ code: -32002 })).toBe(true);
    expect(missingSession({ code: -32602, message: "Invalid params" })).toBe(true);
    expect(missingSession({ code: -32603, message: "Internal error" })).toBe(false);
    expect(missingSession({ code: -32002, data: { path: "missing.txt" } })).toBe(false);
    expect(missingSession({ code: -32002, message: "File not found" })).toBe(false);
    expect(missingSession({ code: -32002, message: "Session file not found" })).toBe(true);
    expect(missingSession(new Error("Unknown session"))).toBe(true);
    expect(missingSession(new Error("session/load timed out"))).toBe(false);
    expect(isSignedOut({ code: -32000 })).toBe(true);
    expect(isSignedOut(new Error("Please log in first"))).toBe(true);
    expect(isSignedOut(new Error("failed to open authentication log"))).toBe(false);
    expect(safeDetail("Failed. OTHER_VAR=sample token=sample")).toBe("Failed. [hidden] [hidden]");
    expect(safeDetail("clientSecret=sample private_value=sample token\x1b[0m=sample")).not.toContain("sample");
    expect(safeDetail("Invalid API key provided: sample")).not.toContain("sample");
    expect(safeDetail("Sign-in failed: token is sample")).toBe("Sign-in failed: [hidden]");
    expect(safeDetail("Your token is expired")).toBe("Your token is expired");
    expect(safeDetail("Failed. " + "word ".repeat(100)).length).toBeLessThanOrEqual(300);
  });

  it("returns just the sign-in method a person can see", () => {
    expect(signInMethods({ authMethods: [
      { type: "terminal", id: "cli", name: "Login", args: ["private"], description: "Run login" },
      { id: "web", name: "Browser" }, { type: "env", id: "env", name: "Variable" },
      { type: "unknown", id: "next", name: "Next" },
    ] })).toEqual([
      { kind: "terminal", id: "cli", name: "Login", description: "Run login" },
      { kind: "agent", id: "web", name: "Browser" },
      { kind: "env", id: "env", name: "Variable" },
    ]);
  });
});
