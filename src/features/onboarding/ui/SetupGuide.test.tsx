// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OPEN_CONNECTIONS_EVENT, OPEN_REMOTE_PROJECT_EVENT } from "../../connections/model/connections";
import { OPEN_MODEL_PROVIDERS_EVENT } from "../../providers/model/modelProviders";
import { OPEN_ADDED_AGENTS_EVENT, setAddedAgents } from "../../sessions/model/addedAgents";
import { registerContinueHost } from "../../sessions/model/continueHost";
import { consumeQuoteRequest } from "../../sessions/model/quoteDraft";
import type { HarnessId } from "../../sessions/model/session";
import { EmptySession } from "../../sessions/ui/EmptySession";
import { endOnboarding, ONBOARDING_KEY, showOnboarding, useOnboarding, type SetupAgent } from "../model/onboarding";
import SetupGuide from "./SetupGuide";

const fake = vi.hoisted(() => ({
  windows: false,
  installed: new Map<HarnessId, SetupAgent["signIn"]>(),
  probe: vi.fn(async (_options?: { force?: boolean }) => {}),
  health: vi.fn(async (_options?: unknown) => {}),
  login: vi.fn(async (_id: string, _account: string) => {}),
  copy: vi.fn(async () => {}),
  open: vi.fn(async () => {}),
}));
vi.mock("../../../integrations/harness/core/availability", async (original) => ({
  ...await original<typeof import("../../../integrations/harness/core/availability")>(),
  isHarnessAvailable: (id: HarnessId) => fake.installed.has(id),
  probeHarnessAvailability: fake.probe,
}));
vi.mock("../../../integrations/harness/core/registry", () => ({ isLiveHarness: () => true }));
vi.mock("../../../integrations/harness/core/auth", () => ({
  loginHarness: fake.login, LOGIN_OPENING_MS: 5000, reopenHarnessLogin: vi.fn(),
}));
vi.mock("../../accountHealth/model/healthStore", () => ({
  accountSignIn: (id: HarnessId) => ({ signIn: fake.installed.get(id) }),
  useHealthIssues: () => [],
  recheckHealth: fake.health,
}));
vi.mock("../../../platform/tauri/platform", async (original) => ({
  ...await original<typeof import("../../../platform/tauri/platform")>(),
  get IS_WIN() { return fake.windows; },
}));
vi.mock("../../../platform/tauri/clipboard", () => ({ copyText: fake.copy }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: fake.open }));
vi.mock("../../terminal/ui/TerminalGridBackground", () => ({ TerminalGridBackground: () => <canvas /> }));
vi.mock("../../projectHome/ui/ProjectHomeSections", () => ({ ProjectHomeSections: () => <div>Project home</div> }));

let root: Root;
let container: HTMLDivElement;
let starters: HTMLDivElement;
const choose = vi.fn();
const pick = vi.fn();
const prompt = vi.fn();
const add = vi.fn(async () => true);
const actions = { sessionId: "chat", selected: "claude" as const, onChoose: choose, onPrompt: prompt, onPickProject: pick };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  showOnboarding();
  fake.installed.clear();
  fake.windows = false;
  vi.clearAllMocks();
  container = document.createElement("div");
  starters = document.createElement("div");
  document.body.append(container, starters);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  starters.remove();
  endOnboarding("skipped");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(project: string | null = null) {
  await act(async () => root.render(
    <SetupGuide {...actions} cwd={project ? "/demo" : "~"} project={project}
      starters={starters} addToTerminal={project ? add : null} />,
  ));
}

function button(label: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === label)!;
}

it("offers the three installs first, copies exactly one command and allows folder first", async () => {
  await render();
  expect([...container.querySelectorAll("code")].map((el) => el.textContent)).toEqual([
    "curl -fsSL https://claude.ai/install.sh | bash",
    "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    "curl https://cursor.com/install -fsS | bash",
  ]);
  expect(button("Open in terminal")).toBeUndefined();
  await act(async () => button("Copy").click());
  expect(fake.copy).toHaveBeenCalledWith("curl -fsSL https://claude.ai/install.sh | bash");
  const remote = vi.fn();
  window.addEventListener(OPEN_REMOTE_PROJECT_EVENT, remote, { once: true });
  act(() => button("On another machine…").click());
  expect(remote).toHaveBeenCalledOnce();
  act(() => button("Open folder…").click());
  expect(pick).toHaveBeenCalledOnce();
  await render("demo");
  expect(starters.textContent).toBe("");
  act(() => button("More agents").click());
  expect(container.textContent).toContain("curl -fsSL https://antigravity.google/cli/install.sh | bash");
  await act(async () => button("Open in terminal").click());
  expect(add).toHaveBeenCalledWith("curl -fsSL https://claude.ai/install.sh | bash");
  expect(prompt).not.toHaveBeenCalled();
});

it("offers both other ways in until an agent is ready, and takes an added agent as one", async () => {
  await render("demo");
  const opened = vi.fn();
  for (const name of [OPEN_MODEL_PROVIDERS_EVENT, OPEN_ADDED_AGENTS_EVENT])
    window.addEventListener(name, () => opened(name), { once: true });
  act(() => button("an API key or a local model").click());
  act(() => button("Add it yourself").click());
  expect(opened.mock.calls.flat()).toEqual([OPEN_MODEL_PROVIDERS_EVENT, OPEN_ADDED_AGENTS_EVENT]);
  try {
    setAddedAgents([{ id: "acp-kimi-code", name: "Kimi Code", command: "kimi", args: ["acp"], env: [] }]);
    fake.installed.set("acp-kimi-code", "unknown");
    await render("demo");
    expect(choose).toHaveBeenCalledWith("acp-kimi-code", expect.any(String));
    act(() => root.render(null));
    // Not in a private project, whatever else is installed.
    const stop = registerContinueHost({ client: () => true, outText: vi.fn(), canContinue: vi.fn(), continueTo: vi.fn() });
    choose.mockClear();
    await render("demo");
    expect(choose).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Kimi Code");
    stop();
  } finally {
    setAddedAgents([]);
  }
});

it("opens provider pages on Windows except for the documented PowerShell install", async () => {
  fake.windows = true;
  await render("demo");
  expect(container.querySelector("code")).toBeNull();
  expect(button("Open in terminal")).toBeUndefined();
  expect(button("Copy")).toBeUndefined();
  await act(async () => container.querySelector("a")!.click());
  expect(fake.open).toHaveBeenCalledWith("https://claude.com/product/claude-code");
  act(() => button("More agents").click());
  expect([...container.querySelectorAll("code")].map((node) => node.textContent)).toEqual([
    "irm https://static.devin.ai/cli/setup.ps1 | iex",
  ]);
});

it("checks the checkout before choosing an installed agent", async () => {
  const client = vi.fn((_cwd, sessionId) => sessionId === "chat");
  const stop = registerContinueHost({ client, outText: vi.fn(), canContinue: vi.fn(), continueTo: vi.fn() });
  try {
    fake.installed.set("cursor", "in");
    await render("demo");
    expect(client).toHaveBeenCalledWith("/demo", "chat");
    expect(choose).not.toHaveBeenCalled();
    expect(starters.textContent).toBe("");
    expect(container.textContent).not.toContain("Cursor");
  } finally {
    stop();
  }
});

it("does not offer starters for a removed account", async () => {
  fake.installed.set("claude", "unknown");
  await act(async () => root.render(
    <SetupGuide {...actions} accountId="gone" cwd="/demo" project="demo" starters={starters} addToTerminal={add} />,
  ));
  expect(container.textContent).toContain("Choose another account");
  expect(button("Sign in")).toBeUndefined();
  expect(starters.textContent).toBe("");
});

it("asks before a switch that would clear attachments", async () => {
  fake.installed.set("fx", "unknown");
  await render("demo");
  expect(choose).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Switching removes attachments");
  act(() => button("Use fx").click());
  expect(choose).toHaveBeenCalledWith("fx", expect.any(String));
});

it("shows the manual sign-in command when browser login isn't available", async () => {
  fake.installed.set("antigravity", "out");
  await render("demo");
  expect(container.textContent).toContain("Signed out");
  expect(container.querySelector("code")?.textContent).toBe("agy");
  expect(button("Sign in")).toBeUndefined();
  expect(starters.textContent).toBe("");
});

it("keeps sign-in available when unconfirmed, without calling it ready", async () => {
  fake.installed.set("claude", "unknown");
  await render("demo");
  expect(container.querySelector("[aria-live]")?.textContent).toBe("Claude Code is installed");
  expect(button("Sign in")).toBeDefined();
  expect(starters.textContent).toContain("Explain this project");
  act(() => button("More agents").click());
  expect(container.textContent).toContain("Installed");
  expect(container.textContent).not.toContain("Ready");
});

it("rechecks the same account after login, with a way to reopen the browser", async () => {
  fake.installed.set("claude", "out");
  let finish!: () => void;
  fake.login.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
  await render();
  act(() => button("Sign in").click());
  expect(fake.login).toHaveBeenCalledWith("claude", "default");
  expect(container.textContent).toContain("Browser didn’t open?");
  await act(async () => finish());
  expect(fake.health).toHaveBeenCalledWith({ force: true, login: { harness: "claude", accountId: "default" } });
});

it("checks on focus every five seconds only in the expanded step, and on demand", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(50);
  fake.installed.set("claude", "out");
  await render();
  fake.probe.mockClear();
  const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  await focus();
  clock.mockReturnValue(5049);
  await focus();
  expect(fake.probe).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(5050);
  await focus();
  expect(fake.probe).toHaveBeenCalledTimes(2);
  await act(async () => button("Check again").click());
  expect(fake.probe).toHaveBeenCalledTimes(3);
  expect(fake.probe).toHaveBeenLastCalledWith({ force: true });
  expect(fake.health).toHaveBeenLastCalledWith({ force: true, login: { harness: "claude", accountId: "default" } });
  fake.installed.set("claude", "in");
  await render();
  clock.mockReturnValue(12000);
  await focus();
  expect(fake.probe).toHaveBeenCalledTimes(3);
});

it("advances keyboard focus only when the completed step owned it", async () => {
  fake.installed.set("claude", "out");
  await render();
  button("Sign in").focus();
  fake.installed.set("claude", "in");
  await render();
  expect(document.activeElement).toBe(button("Open folder…"));
  await render("demo");
  expect(document.activeElement).toBe(button("Explain this project"));
  fake.installed.set("claude", "out");
  await render("demo");
  button("Skip setup").focus();
  fake.installed.set("claude", "in");
  await render("demo");
  expect(document.activeElement).toBe(button("Skip setup"));
});

it("uses the available agent and offers editable draft lines and the phone settings link", async () => {
  fake.installed.set("claude", "out").set("codex", "in");
  await render("demo");
  expect(choose).toHaveBeenCalledWith("codex", expect.any(String));
  expect(container.querySelector("[aria-live]")?.textContent).toBe("Codex is ready");
  for (const label of ["Explain this project", "Find something to fix", "How do I run it?"]) {
    act(() => button(label).click());
  }
  expect(prompt.mock.calls.map(([line]) => line)).toEqual([
    "Explain what this project does and how it is laid out. Don't change anything.",
    "Look for one small bug or rough edge worth fixing. Tell me what you found before you change anything.",
    "Work out how to run this project and its tests, and tell me the commands. Don't change anything.",
  ]);
  const text = prompt.mock.calls[0][0];
  const request = { id: 1, text, mode: "line" as const };
  expect(consumeQuoteRequest("", null, request).draft).toBe(text);
  expect(consumeQuoteRequest("My draft", null, request).draft).toBe(`My draft\n${text}`);
  const phones = vi.fn();
  window.addEventListener(OPEN_CONNECTIONS_EVENT, phones, { once: true });
  act(() => button("Connect your phone").click());
  expect(phones.mock.calls[0][0].detail).toBe("mobile-access");
});

it.each(["~", "/demo"])("restores the ordinary empty pane on skip in %s", async (cwd) => {
  fake.installed.set("claude", "in");
  function Pane() {
    const active = useOnboarding();
    return <EmptySession cwd={cwd} composer={<textarea />} setup={active ? { ...actions, addToTerminal: null } : undefined} />;
  }
  await act(async () => {
    root.render(<Pane />);
    await import("./SetupGuide");
  });
  expect(container.querySelector("canvas")).toBeNull();
  expect(container.textContent).not.toContain("Project home");
  const composer = container.querySelector("textarea")!;
  expect(!!composer.closest("[hidden]")).toBe(cwd === "~");
  if (cwd !== "~") expect(composer.compareDocumentPosition(button("Explain this project")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => button("Skip setup").click());
  expect(container.querySelector("[data-setup-guide]")).toBeNull();
  expect(container.querySelector("canvas")).not.toBeNull();
  expect(container.querySelector("textarea")).toBe(composer);
  expect(composer.closest("[hidden]")).toBeNull();
  if (cwd !== "~") expect(container.textContent).toContain("Project home");
  expect(JSON.parse(localStorage.getItem(ONBOARDING_KEY)!)).toEqual({ state: "done", reason: "skipped" });
});
