// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OPEN_CONNECTIONS_EVENT, OPEN_REMOTE_PROJECT_EVENT } from "../../connections/model/connections";
import { OPEN_MODEL_PROVIDERS_EVENT } from "../../providers/model/modelProviders";
import { OPEN_ADDED_AGENTS_EVENT, setAddedAgents } from "../../sessions/model/addedAgents";
import { registerContinueHost } from "../../sessions/model/continueHost";
import { ADD_TO_CHAT_EVENT, consumeQuoteRequest } from "../../sessions/model/quoteDraft";
import type { HarnessId } from "../../sessions/model/session";
import { loadProjectProviderSettings, setProjectDefaultModel, setProjectProviderHidden } from "../../sessions/model/projectProviders";
import { endOnboarding, ONBOARDING_KEY, showOnboarding, useOnboarding, type SetupAgent } from "../model/onboarding";
import SetupSentence from "./SetupSentence";
import type { ComponentProps } from "react";
import type { TerminalView } from "../../terminal/ui/TerminalView";

const fake = vi.hoisted(() => ({
  windows: false, calm: true, enabled: false, permission: "prompt",
  notify: vi.fn(), settings: vi.fn(), request: vi.fn(),
  shell: { id: "", cwd: "" },
  meta: undefined as ComponentProps<typeof TerminalView>["onMetaChange"],
  insert: vi.fn(async (_id: string, _text: string, _folder: string) => true),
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
  get IS_MAC() { return !fake.windows; },
  get IS_WIN() { return fake.windows; },
}));
vi.mock("../../../platform/tauri/clipboard", () => ({ copyText: fake.copy }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: fake.open }));
vi.mock("../../terminal/model/terminalInsert", () => ({ insertIntoTerminal: fake.insert }));
vi.mock("../../terminal/ui/TerminalView", () => ({
  TerminalView: ({ id, cwd, onMetaChange }: ComponentProps<typeof TerminalView>) => {
    fake.shell = { id, cwd };
    fake.meta = onMetaChange;
    return <textarea />;
  },
}));
vi.mock("../../notifications/model/notifications", () => ({
  cachedNotificationPermission: () => fake.permission,
  probeNotificationPermission: async () => fake.permission,
  requestNotificationPermission: fake.notify,
  openNotificationSettings: fake.settings,
  saveNotificationsEnabled: (enabled: boolean) => { fake.enabled = enabled; },
  loadNotificationsEnabled: () => fake.enabled,
}));
vi.mock("../../connections/model/connections", () => ({
  OPEN_CONNECTIONS_EVENT: "settings", OPEN_REMOTE_PROJECT_EVENT: "remote",
  remoteRequest: fake.request, useRemoteMachines: () => ({ machines: [{ id: "other" }] }),
}));
vi.mock("../../phones/ui/ConnectPhoneDialog", () => ({
  ConnectPhoneDialog: ({ onConnected, onClose, others }: { onConnected: () => void; onClose: () => void; others: boolean }) =>
    <button onClick={() => { onConnected(); onClose(); }}>{others ? "Connect all" : "Connect"}</button>,
}));

const choose = vi.fn(), mode = vi.fn(), pick = vi.fn(), focus = vi.fn(), prompt = vi.fn();
const base = { sessionId: "chat", selected: "claude" as const, open: true, cwd: "/demo",
  onChoose: choose, onRuntimeModeChange: mode, onPickProject: pick, onFocusComposer: focus };
let root: Root, container: HTMLDivElement;
const screen = () => document.querySelector<HTMLElement>("[data-setup-sentence]")!;
const reel = () => screen().querySelector<HTMLElement>(".reel")!;
const go = () => screen().querySelector<HTMLButtonElement>("[data-setup-go]")!;
const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!;
const click = (name?: string) => act(async () => {
  (name ? button(name) : go()).click();
  if (name === "Install" || name === "Sign in") await import("./SetupTerminal");
});
const key = (key: string, target = reel()) => act(() => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});
const result = () => JSON.parse(localStorage.getItem(ONBOARDING_KEY)!);

function App(props: ComponentProps<typeof SetupSentence>) {
  return useOnboarding() ? <SetupSentence {...props} /> : null;
}
const render = (props: Partial<ComponentProps<typeof SetupSentence>> = {}) =>
  act(async () => { root.render(<App {...base} {...props} />); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: fake.calm, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  localStorage.clear();
  showOnboarding();
  fake.installed.clear();
  fake.windows = fake.enabled = false;
  fake.permission = "prompt";
  fake.calm = true;
  fake.request.mockResolvedValue({ phones: [], state: "off" });
  vi.clearAllMocks();
  container = document.createElement("div");
  container.id = "root";
  document.body.append(container);
  root = createRoot(container);
  window.addEventListener(ADD_TO_CHAT_EVENT, prompt);
});

afterEach(() => {
  act(() => root.unmount());
  window.removeEventListener(ADD_TO_CHAT_EVENT, prompt);
  container.remove();
  endOnboarding("skipped");
  setAddedAgents([]);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function wall() {
  await click("Next");
  await click("Next");
  await click("Next");
  key("ArrowDown");
  await click("Next");
  key("ArrowUp");
  await click("Next");
  await click("Next");
  expect(screen().dataset.part).toBe("wall");
}

it("waits for the first probe before offering commands or links", async () => {
  let finish!: () => void;
  fake.probe.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await render();
  expect(reel().dataset.word).toBe("Looking…");
  expect(go().disabled).toBe(true);
  expect(screen().querySelector(".links")).toBeNull();
  await act(async () => finish());
  expect(reel().dataset.word).toBe("Claude Code");
  expect(go().textContent).toBe("Install");
});

it("draws the entrance to rest, sweeps once and cancels frames when hidden", async () => {
  fake.installed.set("claude", "in");
  fake.calm = false;
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const clearRect = vi.fn();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
    setTransform: vi.fn(), clearRect, measureText: () => ({}), save: vi.fn(), restore: vi.fn(),
    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  await render();
  for (let i = 0; i < 120; i++) {
    const next = [...frames.values()];
    frames.clear();
    next.forEach(draw => draw(performance.now() + 16.7 * i));
  }
  expect(clearRect.mock.calls.length).toBeGreaterThan(1);
  expect(frames.size).toBe(0);
  await click();
  expect(screen().querySelector(".hole")).not.toBeNull();
  act(() => vi.advanceTimersByTime(640));
  expect(screen().dataset.part).toBe("folder");
  await render({ open: false });
  expect(frames.size).toBe(0);
});

it("carries the selected agent through the folder picker and Settings and drafts only on Start", async () => {
  fake.installed.set("claude", "out").set("codex", "in");
  await render({ cwd: "~" });
  expect(container.inert).toBe(true);
  expect(reel().dataset.word).toBe("Codex");
  expect(document.activeElement).toBe(reel());
  await click("Next");
  const remote = vi.fn();
  window.addEventListener(OPEN_REMOTE_PROJECT_EVENT, remote, { once: true });
  await click("On another computer…");
  expect(remote).toHaveBeenCalledOnce();
  await click("Choose");
  expect(pick).toHaveBeenCalledOnce();
  act(() => setProjectDefaultModel("/demo", "codex", "codex:test"));
  await render({ open: false });
  expect(screen()).toBeNull();
  expect(container.inert).toBe(false);
  await render({ sessionId: "second" });
  expect(reel().dataset.word).toBe("demo");
  key("Enter");
  expect(pick).toHaveBeenCalledTimes(2);
  await click("Next");
  expect(reel().dataset.word).toBe("ask first");
  expect(mode).not.toHaveBeenCalled();
  await click();
  // A phone paired two steps later can start work, so the mode is already set.
  expect(mode).toHaveBeenCalledExactlyOnceWith("supervised");
  expect(loadProjectProviderSettings("/demo").askForApprovals).toBe(true);
  fake.enabled = true;
  key("ArrowDown");
  await click();
  expect(fake.enabled).toBe(false);
  key("ArrowUp");
  expect(reel().dataset.word).toBe("this Mac only");
  await click();
  await click();
  expect(screen().textContent).toContain("All set.");
  expect(choose).not.toHaveBeenCalled();
  expect(prompt).not.toHaveBeenCalled();
  mode.mockClear();
  await click("Start");
  expect(mode).toHaveBeenCalledWith("supervised");
  expect(choose).toHaveBeenCalledWith("codex", "codex:test");
  expect(mode.mock.invocationCallOrder[0]).toBeLessThan(choose.mock.invocationCallOrder[0]);
  expect(loadProjectProviderSettings("/demo").askForApprovals).toBe(true);
  expect(result().reason).toBe("finished");
  expect(screen()).toBeNull();
  expect(focus).toHaveBeenCalledOnce();
  const request = prompt.mock.calls[0][0].detail;
  expect(request).toEqual({ sessionId: "second", mode: "line", text: "Explain what this project does and how it is laid out. Don't change anything." });
  expect(consumeQuoteRequest("My draft", null, { ...request, id: 1 }).draft).toBe("My draft\n" + request.text);
});

it("edits a wall word and applies the changed mode on skip, with no prompt", async () => {
  fake.installed.set("claude", "in");
  await render();
  await wall();
  act(() => screen().querySelector<HTMLButtonElement>('[data-word="ask first"]')!.click());
  key("ArrowUp");
  expect(screen().textContent).toContain("afford to lose");
  key("ArrowDown");
  await click("Done");
  act(() => screen().querySelector<HTMLButtonElement>(".line")!.click());
  await click("Skip setup");
  expect(mode).toHaveBeenCalledWith("supervised");
  expect(prompt).not.toHaveBeenCalled();
  expect(result().reason).toBe("skipped");
});

it("offers the first three installs in order and types one command without running it", async () => {
  await render({ cwd: "~" });
  for (const name of ["Claude Code", "Codex", "Cursor"]) {
    expect(reel().dataset.word).toBe(name);
    if (name !== "Cursor") key("ArrowDown");
  }
  key("ArrowUp");
  key("ArrowUp");
  await click("Install");
  const command = "curl -fsSL https://claude.ai/install.sh | bash";
  expect(fake.insert).toHaveBeenCalledExactlyOnceWith(fake.shell.id, command, fake.shell.cwd);
  // A shortcut can open Settings behind the terminal. The install keeps its shell.
  await render({ cwd: "~", open: false });
  expect(screen().querySelector("textarea")).not.toBeNull();
  await render({ cwd: "~" });
  expect(fake.insert).toHaveBeenCalledOnce();
  await click("Copy");
  expect(fake.copy).toHaveBeenCalledWith(command);
  key("Escape", screen().querySelector("textarea")!);
  expect(button("Done")).toBeDefined();
  fake.probe.mockClear();
  await act(async () => {
    fake.meta!({ foreground: "bash" });
    fake.meta!({ foreground: null });
    fake.meta!({ foreground: null });
  });
  expect(fake.probe).toHaveBeenCalledExactlyOnceWith({ force: true });
  await click("Done");
  expect(fake.probe).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(go());
  await click();
  expect(fake.insert.mock.calls[0][0]).not.toBe(fake.insert.mock.calls[1][0]);
  await act(async () => { key("Escape", button("Done")); });
  expect(screen().querySelector('[role="dialog"]')).toBeNull();
});

it("provides manual sign-in and the copy fallback, closing only after real improvement", async () => {
  fake.installed.set("antigravity", "out");
  fake.insert.mockResolvedValueOnce(false);
  await render();
  await click("Sign in");
  expect(screen().querySelector("code")?.textContent).toBe("agy");
  expect(screen().textContent).toContain("Couldn't type it.");
  vi.useFakeTimers();
  fake.installed.set("antigravity", "in");
  await render();
  act(() => vi.advanceTimersByTime(599));
  expect(button("Done")).toBeDefined();
  act(() => vi.advanceTimersByTime(1));
  expect(button("Done")).toBeUndefined();
  expect(reel().dataset.state).toBe("in");
});

it("uses the Windows page or documented PowerShell install without a shell", async () => {
  fake.windows = true;
  await render();
  expect(container.inert).toBeFalsy();
  await click("Install");
  expect(button("Copy")).toBeUndefined();
  await act(async () => screen().querySelector("a")!.click());
  expect(fake.open).toHaveBeenCalledWith("https://claude.com/product/claude-code");
  await click("Done");
  for (let i = 0; i < 15 && reel().dataset.word !== "Devin"; i++) key("ArrowDown");
  await click("Install");
  await click("Copy");
  expect(fake.copy).toHaveBeenCalledWith("irm https://static.devin.ai/cli/setup.ps1 | iex");
  expect(fake.insert).not.toHaveBeenCalled();
});

it("keeps the picked id through new arrivals and falls back when it is hidden", async () => {
  fake.installed.set("codex", "in");
  await render();
  key("ArrowDown");
  expect(reel().dataset.word).toBe("Claude Code");
  setAddedAgents([{ id: "acp-kimi-code", name: "Kimi Code", command: "kimi", args: ["acp"], env: [] }]);
  await render();
  expect(reel().dataset.word).toBe("Claude Code");
  act(() => setProjectProviderHidden("/demo", "claude", true));
  expect(reel().dataset.word).toBe("Codex");
  key("ArrowUp");
  expect(reel().dataset.word).toBe("Kimi Code");
  const add = vi.fn();
  window.addEventListener(OPEN_ADDED_AGENTS_EVENT, add, { once: true });
  await click("Set up");
  expect(add).toHaveBeenCalledOnce();
});

it("offers both routes into Settings and keeps hidden agents out of a private checkout", async () => {
  fake.installed.set("cursor", "in");
  const client = vi.fn((_cwd, id) => id === "chat");
  const stop = registerContinueHost({ client, outText: vi.fn(), canContinue: vi.fn(), continueTo: vi.fn() });
  try {
    await render();
    expect(client).toHaveBeenCalledWith("/demo", "chat");
    expect(reel().dataset.word).not.toBe("Cursor");
    const opened = vi.fn();
    for (const name of [OPEN_MODEL_PROVIDERS_EVENT, OPEN_ADDED_AGENTS_EVENT]) {
      window.addEventListener(name, () => opened(name), { once: true });
    }
    await click("Use an API key or a local model");
    await click("Add another agent");
    expect(opened.mock.calls.flat()).toEqual([OPEN_MODEL_PROVIDERS_EVENT, OPEN_ADDED_AGENTS_EVENT]);
  } finally {
    stop();
  }
});

it("does not allow a removed account to start a job", async () => {
  fake.installed.set("claude", "unknown");
  await render({ accountId: "gone" });
  expect(go().disabled).toBe(true);
  expect(reel().dataset.state).toBe("blocked");
  expect(button("Sign in")).toBeUndefined();
  await click("Do this later");
  await click("Skip setup");
  expect(choose).not.toHaveBeenCalled();
});

it("does not switch to fx over an attachment or draft a job for it", async () => {
  fake.installed.set("fx", "unknown");
  await render();
  container.innerHTML = '<div data-session-drop="chat"><div data-composer-attachments></div></div>';
  await wall();
  expect(screen().textContent).toContain("Nearly all set.");
  await click("Start");
  expect(choose).not.toHaveBeenCalled();
  expect(prompt).not.toHaveBeenCalled();
});

it("takes an added agent with unknown sign-in as usable but striped", async () => {
  setAddedAgents([{ id: "acp-kimi-code", name: "Kimi Code", command: "kimi", args: ["acp"], env: [] }]);
  fake.installed.set("acp-kimi-code", "unknown");
  await render();
  expect(reel().dataset.state).toBe("unknown");
  expect(screen().textContent).toContain("can't tell");
  await wall();
  await click("Start");
  expect(choose).toHaveBeenCalledWith("acp-kimi-code", expect.any(String));
});

it("rechecks the same account after login, with a way to reopen the browser", async () => {
  fake.installed.set("claude", "out");
  let finish!: () => void;
  fake.login.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await render();
  await click("Sign in");
  expect(fake.login).toHaveBeenCalledWith("claude", "default");
  expect(screen().textContent).toContain("Browser didn’t open?");
  expect(go().getAttribute("aria-disabled")).toBe("true");
  await click("Waiting…");
  expect(fake.login).toHaveBeenCalledOnce();
  await act(async () => finish());
  expect(fake.health).toHaveBeenCalledWith({ force: true, login: { harness: "claude", accountId: "default" } });
  expect(reel().dataset.state).toBe("out");
});

it("offers sign-in for unknown health and reports login failure", async () => {
  fake.installed.set("claude", "unknown");
  fake.login.mockRejectedValueOnce(new Error("cancelled"));
  await render();
  expect(go().textContent).toBe("Next");
  await click("Sign in");
  expect(screen().textContent).toContain("Sign-in failed. Try again.");
});

it("throttles focus checks to five seconds, retries failures, and stops while hidden", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(50);
  fake.installed.set("claude", "out");
  fake.probe.mockRejectedValueOnce(new Error("failed"));
  await render();
  expect(screen().querySelector('[role="alert"]')).not.toBeNull();
  await click("Couldn't check. Try again");
  expect(fake.probe).toHaveBeenLastCalledWith({ force: true });
  fake.probe.mockClear();
  const refocus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  await refocus();
  clock.mockReturnValue(5049);
  await refocus();
  expect(fake.probe).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(5050);
  await refocus();
  expect(fake.probe).toHaveBeenCalledTimes(2);
  await render({ open: false });
  clock.mockReturnValue(11000);
  await refocus();
  expect(fake.probe).toHaveBeenCalledTimes(2);
});

it("keeps refused alerts striped, opens settings and checks again on focus", async () => {
  fake.installed.set("claude", "in");
  fake.notify.mockResolvedValueOnce("denied");
  fake.settings.mockResolvedValueOnce(undefined);
  await render();
  await click(); await click(); await click();
  await click("Allow");
  expect(reel().dataset.state).toBe("ask");
  await click("macOS said no. Allow it in System Settings.");
  expect(fake.settings).toHaveBeenCalledOnce();
  fake.permission = "granted";
  fake.enabled = true;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(reel().dataset.state).toBe("ready");
});

it("polls phones every three seconds only while visible, with a way past an unreachable host", async () => {
  vi.useFakeTimers();
  fake.installed.set("claude", "in");
  fake.request.mockRejectedValue(new Error("not connected"));
  await render();
  await click(); await click(); await click();
  await click("Do this later");
  expect(go().textContent).toBe("Later");
  expect(fake.request).toHaveBeenCalledExactlyOnceWith("local-engine", "phones.get", {});
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fake.request).toHaveBeenCalledTimes(2);
  await render({ open: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fake.request).toHaveBeenCalledTimes(2);
});

it("routes an empty relay to Settings and pairs only after the host confirms", async () => {
  fake.installed.set("claude", "in");
  const settings = vi.fn();
  window.addEventListener(OPEN_CONNECTIONS_EVENT, settings, { once: true });
  await render();
  await click(); await click(); await click();
  await click("Do this later");
  await click("Set up");
  expect(settings.mock.calls[0][0].detail).toBe("mobile-access");
  await render({ open: false });
  fake.request.mockResolvedValue({ phones: [], relay: "server", state: "off" });
  await render();
  await click("Pair");
  expect(fake.request).toHaveBeenCalledWith("local-engine", "phones.setup", { off: false });
  expect(reel().dataset.state).toBe("ask");
  fake.request.mockResolvedValue({ phones: [{ name: "iPhone" }], relay: "server", state: "connected" });
  await click("Connect all");
  expect(reel().dataset.state).toBe("ready");
  expect(document.activeElement).toBe(go());
});

it("shows why pairing failed, and never opens a code on another step", async () => {
  fake.installed.set("claude", "in");
  let answer!: (error?: Error) => void;
  fake.request.mockImplementation((_id, method) => method === "phones.setup"
    ? new Promise((resolve, reject) => {
      answer = error => error ? reject(error) : resolve({ phones: [], relay: "server", state: "connected" });
    })
    : Promise.resolve({ phones: [], relay: "server", state: "off" }));
  await render();
  await click(); await click(); await click();
  await click("Do this later");
  await click("Pair");
  expect(go().textContent).toBe("Connecting…");
  await act(async () => answer(new Error("The relay refused.")));
  expect(screen().querySelector('[role="alert"]')?.textContent).toBe("Pairing didn't start. The relay refused.");
  await click("Pair");
  await click("Do this later");
  expect(screen().dataset.part).toBe("job");
  await act(async () => answer());
  expect(button("Connect all")).toBeUndefined();
});

it("says it is still checking until the phones first answer", async () => {
  fake.installed.set("claude", "in");
  fake.request.mockReturnValue(new Promise(() => {}));
  await render();
  await click(); await click(); await click();
  await click("Do this later");
  expect(go().disabled).toBe(true);
  expect(screen().textContent).toContain("Checking if a phone can connect");
  expect(button("Do this later")).toBeDefined();
});

it("orders the agents by the sign-ins its own check found", async () => {
  fake.installed.set("claude", "unknown").set("codex", "unknown");
  let finish!: () => void;
  fake.health.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await render();
  fake.installed.set("claude", "out").set("codex", "in");
  await act(async () => finish());
  expect(reel().dataset.word).toBe("Codex");
});
