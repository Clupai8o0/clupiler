// @vitest-environment happy-dom
import { ask } from "@tauri-apps/plugin-dialog";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acpSignInMethods,
  signInAcpAgent,
} from "../../../integrations/harness/providers/acp/acpAgent";
import { useRemoteMachines } from "../../connections/model/connections";
import { readAddedAgent, setAddedAgents, type AddedAgent } from "../../sessions/model/addedAgents";
import { addedAgentsChanged, engineBehind, readAgentModels } from "../model/addedAgentsSync";
import {
  installAgent,
  loadRegistry,
  macAgents,
  machineAgents,
  type RegistryAgent,
} from "../model/agentsApi";
import { AddedAgentsPage } from "./AddedAgentsPage";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("../../../integrations/harness/providers/acp/acpAgent", () => ({
  acpSignInMethods: vi.fn(),
  signInAcpAgent: vi.fn(),
}));
vi.mock("../../connections/model/connections", () => ({ useRemoteMachines: vi.fn() }));
vi.mock("../model/addedAgentsSync", () => ({
  addedAgentsChanged: vi.fn(async () => {}),
  engineBehind: vi.fn(() => false),
  subscribeEngineBehind: () => () => {},
  readAgentModels: vi.fn(),
}));
vi.mock("../model/agentsApi", () => ({
  installAgent: vi.fn(),
  loadRegistry: vi.fn(),
  macAgents: { list: vi.fn(), save: vi.fn(), remove: vi.fn(), check: vi.fn() },
  machineAgents: vi.fn(),
}));

const mac = vi.mocked(macAgents);
const kimi = readAddedAgent({ id: "acp-kimi", name: "Kimi", command: "kimi", args: ["acp"], env: [] });
const entry = (id: string, name: string, more: Partial<RegistryAgent> = {}): RegistryAgent => ({
  id,
  name,
  version: "2.0.0",
  description: `${name} does things`,
  kind: "npx",
  package: `${id}@2.0.0`,
  args: ["--acp"],
  vars: {},
  installable: true,
  ...more,
});
const LIST = [
  entry("gemini", "Gemini CLI"),
  entry("goose", "goose", { kind: "binary", package: undefined }),
  entry("claude-acp", "Claude Agent"),
  entry("no-sum", "Nosum", { installable: false, reason: "The list gives no checksum for it" }),
];

let mine: AddedAgent[];
let container: HTMLDivElement;
let root: Root;

const text = () => container.textContent ?? "";
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === name,
  );
const press = (name: string) => act(async () => button(name)!.click());
const type = (label: string, value: string) =>
  act(async () => {
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${label}"]`,
    ) ?? [...container.querySelectorAll("label")]
      .find((entry) => entry.textContent === label)!
      .parentElement!.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const show = () => act(async () => root.render(createElement(AddedAgentsPage)));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mine = [];
  const reply = async () => ({ agents: [...mine], unavailable: {} });
  mac.list.mockImplementation(reply);
  mac.save.mockImplementation(async (agent) => {
    mine = [...mine.filter(({ id }) => id !== agent.id), agent];
    return reply();
  });
  mac.remove.mockImplementation(async (id) => {
    mine = mine.filter((agent) => agent.id !== id);
    return reply();
  });
  mac.check.mockImplementation(async (commands) =>
    commands.map((command) => (["kimi", "npx"].includes(command) ? `/bin/${command}` : null)),
  );
  vi.mocked(useRemoteMachines).mockReturnValue({ machines: [] } as never);
  vi.mocked(loadRegistry).mockResolvedValue({ at: 1, agents: LIST });
  vi.mocked(addedAgentsChanged).mockResolvedValue(undefined);
  vi.mocked(readAgentModels).mockResolvedValue(3);
  vi.mocked(acpSignInMethods).mockResolvedValue([]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setAddedAgents([]);
  vi.unstubAllGlobals();
});

describe("More agents", () => {
  it("adds a program found here, only after showing the exact command", async () => {
    await show();
    expect(text()).toContain("Already on this computer");
    await press("Add Kimi Code");
    expect(text()).toContain("kimi acp");
    expect(text()).toContain("Found at /bin/kimi");
    expect(text()).toContain("It runs as you");
    expect(mac.save).not.toHaveBeenCalled();
    await press("Add");
    expect(mac.save.mock.calls[0]![0]).toMatchObject({
      id: "acp-kimi-code",
      name: "Kimi Code",
      command: "kimi",
      args: ["acp"],
      env: [],
    });
    expect(addedAgentsChanged).toHaveBeenCalledWith(mine);
    expect(readAgentModels).toHaveBeenCalledWith("acp-kimi-code");
    expect(text()).not.toContain("Already on this computer");
    expect(button("Remove Kimi Code")).toBeDefined();
  });

  it("keeps an agent another window added under the same name while the form was open", async () => {
    await show();
    await press("Add Kimi Code");
    const other = { id: "acp-kimi-code" as const, name: "Kimi Code", command: "/opt/kimi", args: [], env: [] };
    mine = [other];
    await press("Add");
    expect(mine.map(({ id }) => id)).toEqual(["acp-kimi-code", "acp-kimi-code-2"]);
    expect(mine[0]).toBe(other);
  });

  it("adds one from the public list with its exact version", async () => {
    await show();
    await press("Add Gemini CLI");
    expect(text()).toContain("npx -y gemini@2.0.0 --acp");
    expect(text()).toContain("Version 2.0.0");
    await press("Add");
    expect(mine[0]).toMatchObject({ registry: { id: "gemini", version: "2.0.0" } });
    expect(button("Add Gemini CLI")).toBeUndefined();
  });

  it("downloads before it can show a command, and runs nothing", async () => {
    vi.mocked(installAgent).mockResolvedValue({
      command: "/data/goose",
      args: ["acp"],
      vars: {},
      version: "2.0.0",
    });
    mac.check.mockImplementation(async (commands) =>
      commands.map((command) => (command === "/data/goose" ? command : null)),
    );
    await show();
    await press("Add goose");
    expect(text()).toContain("Nothing runs yet");
    await press("Download");
    expect(text()).toContain("/data/goose acp");
    expect(mac.save).not.toHaveBeenCalled();
    await press("Add");
    expect(mine[0]).toMatchObject({ command: "/data/goose" });
  });

  it("says why an entry can't be added", async () => {
    await show();
    await type("Search agents", "claude");
    expect(text()).toContain("Built in");
    await type("Search agents", "nosum");
    expect(text()).toContain("The list gives no checksum for it");
    expect(button("Add Nosum")).toBeUndefined();
    await type("Search agents", "zzz");
    expect(text()).toContain("No agent called “zzz”");
  });

  it("takes a typed command, and goes back to it from the approval", async () => {
    await show();
    await press("Add a command");
    await type("Name", "Mine");
    await type("Command", "npx | sh");
    await press("Next");
    expect(text()).toContain("One program only");
    await type("Command", "nope --acp");
    await press("Next");
    expect(text()).toContain("“nope” isn't on this computer");
    expect(button("Add")!.disabled).toBe(true);
    await press("Cancel");
    await type("Command", "npx my-agent");
    await type("Variables it may read", "MY_KEY, OTHER");
    await press("Next");
    expect(text()).toContain("It can read these variables: MY_KEY, OTHER");
    await press("Add");
    expect(mine[0]).toMatchObject({ id: "acp-mine", args: ["my-agent"], env: ["MY_KEY", "OTHER"] });
  });

  it("offers the sign-in when the first start says so, then asks for the models again", async () => {
    mine = [kimi];
    setAddedAgents(mine);
    vi.mocked(readAgentModels).mockRejectedValueOnce(
      new Error("Kimi is signed out. Sign in and try again."),
    );
    await show();
    await press("Change Kimi");
    await press("Next");
    await press("Save");
    expect(text()).toContain("Kimi is signed out");
    vi.mocked(signInAcpAgent).mockResolvedValue(undefined as never);
    await press("Sign in");
    expect(signInAcpAgent).toHaveBeenCalledWith("acp-kimi", undefined);
    expect(text()).not.toContain("signed out");
  });

  it("says when phone and background chats don't follow the last change yet", async () => {
    await show();
    expect(text()).not.toContain("before your last change");
    vi.mocked(engineBehind).mockReturnValue(true);
    await show();
    vi.mocked(engineBehind).mockReturnValue(false);
    expect(text()).toContain("Phone and background chats still use the list from before your last change.");
  });

  it("keeps the agent when a start fails, with the reason and a retry", async () => {
    vi.mocked(readAgentModels).mockRejectedValueOnce(new Error("Kimi Code did not start."));
    await show();
    await press("Add Kimi Code");
    await press("Add");
    expect(text()).toContain("Kimi Code did not start.");
    expect(button("Sign in")).toBeUndefined();
    await press("Try again");
    expect(text()).not.toContain("did not start");
  });

  it("removes only after a yes", async () => {
    mine = [kimi];
    setAddedAgents(mine);
    await show();
    vi.mocked(ask).mockResolvedValueOnce(false);
    await press("Remove Kimi");
    expect(mac.remove).not.toHaveBeenCalled();
    vi.mocked(ask).mockResolvedValueOnce(true);
    await press("Remove Kimi");
    expect(mac.remove).toHaveBeenCalledWith("acp-kimi");
    expect(text()).toContain("None yet");
    expect(addedAgentsChanged).toHaveBeenLastCalledWith([]);
  });

  it("offers a newer version as a change to approve, never by itself", async () => {
    mine = [
      readAddedAgent({
        ...kimi,
        id: "acp-gemini-cli",
        name: "My Gemini",
        command: "npx",
        args: ["-y", "gemini@1.0.0", "--acp"],
        env: ["GEMINI_API_KEY"],
        registry: { id: "gemini", version: "1.0.0" },
      }),
    ];
    setAddedAgents(mine);
    await show();
    await press("Update My Gemini to 2.0.0");
    expect(mac.save).not.toHaveBeenCalled();
    expect(text()).toContain("npx -y gemini@2.0.0 --acp");
    await press("Update");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      id: "acp-gemini-cli",
      name: "My Gemini",
      env: ["GEMINI_API_KEY"],
      registry: { version: "2.0.0" },
    });
  });

  it("says when the list or the public list can't be read, and reads it again", async () => {
    mac.list.mockRejectedValueOnce(new Error("agents.json can't be read"));
    await show();
    expect(text()).toContain("agents.json can't be read");
    vi.mocked(loadRegistry).mockRejectedValueOnce(new Error("No internet"));
    await press("Try again");
    expect(text()).toContain("No internet");
    await press("Try again");
    expect(loadRegistry).toHaveBeenLastCalledWith(true);
    expect(button("Add Gemini CLI")).toBeDefined();
  });

  it("changes another computer's list without touching this one", async () => {
    const box = {
      list: vi.fn(async () => ({ agents: [kimi], unavailable: { "acp-kimi": "It isn't installed." } })),
      save: vi.fn(async () => ({ agents: [kimi], unavailable: {} })),
      remove: vi.fn(async () => ({ agents: [], unavailable: {} })),
      check: vi.fn(async (commands: string[]) => commands.map(() => null)),
    };
    vi.mocked(machineAgents).mockReturnValue(box);
    vi.mocked(useRemoteMachines).mockReturnValue({
      machines: [{ id: "box", name: "Studio" }],
    } as never);
    await show();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!.click(),
    );
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      entry.textContent?.includes("Studio"),
    )!;
    await act(async () => option.click());
    expect(machineAgents).toHaveBeenCalledWith("box");
    expect(text()).toContain("It isn't installed.");
    await type("Search agents", "goose");
    expect(text()).toContain("Install it there first");
    vi.mocked(ask).mockResolvedValue(true);
    await press("Remove Kimi");
    expect(box.remove).toHaveBeenCalledWith("acp-kimi");
    expect(addedAgentsChanged).not.toHaveBeenCalled();
    expect(readAgentModels).not.toHaveBeenCalled();
  });
});
