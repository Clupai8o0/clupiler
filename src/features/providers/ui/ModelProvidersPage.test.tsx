// @vitest-environment happy-dom
import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { readEndpointModels } from "../../../integrations/harness/core/child";
import {
  dropOpenCodeProviderModels,
  reloadOpenCodeCatalog,
} from "../../../integrations/harness/providers/opencode/opencodeCatalog";
import type {
  ModelProvider,
  SignInAttempt,
  SignInMethod,
} from "../../../integrations/harness/providers/opencode/opencodeProviders";
import type { ProvidersApi } from "../model/modelProviders";
import { ModelProvidersPage } from "./ModelProvidersPage";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("../../../integrations/harness/providers/opencode/opencodeCatalog", () => ({
  refreshOpenCodeCatalog: vi.fn(async () => {}),
  reloadOpenCodeCatalog: vi.fn(async () => {}),
  dropOpenCodeProviderModels: vi.fn(),
}));
const installed = vi.hoisted(() => ({ opencode: true }));
vi.mock("../../../integrations/harness/core/availability", () => ({
  CLI: { opencode: { page: "https://opencode.ai" } },
  harnessUnavailableHint: () => "OpenCode CLI not found.",
  getHarnessAvailabilitySnapshot: () => 0,
  subscribeHarnessAvailability: () => () => {},
  isHarnessAvailable: () => installed.opencode,
  probeHarnessAvailability: async () => {},
}));
vi.mock("../../sessions/model/models", () => ({
  getModelSnapshot: () => 0,
  subscribeModels: () => () => {},
  modelsFor: () => [],
  savePickerProviderVisible: vi.fn(),
}));

const keyMethod: SignInMethod = { id: "key", kind: "key", label: "API key", fields: [] };
const groq: ModelProvider = {
  id: "groq",
  name: "Groq",
  connected: false,
  canDisconnect: false,
  needsSignIn: false,
  methods: [keyMethod],
};
const connectedGroq: ModelProvider = { ...groq, connected: true, how: "key", canDisconnect: true };
const copilot: ModelProvider = {
  ...groq,
  id: "github-copilot",
  name: "GitHub Copilot",
  methods: [{ id: "oauth", kind: "browser", label: "Sign in", fields: [] }],
};

const api = {
  list: vi.fn<ProvidersApi["list"]>(),
  endpoints: vi.fn<ProvidersApi["endpoints"]>(),
  connectKey: vi.fn<ProvidersApi["connectKey"]>(),
  connectTool: vi.fn<ProvidersApi["connectTool"]>(),
  signIn: vi.fn<ProvidersApi["signIn"]>(),
  disconnect: vi.fn<ProvidersApi["disconnect"]>(),
  saveEndpoint: vi.fn<ProvidersApi["saveEndpoint"]>(),
  removeEndpoint: vi.fn<ProvidersApi["removeEndpoint"]>(),
  close: vi.fn<ProvidersApi["close"]>(),
} satisfies ProvidersApi;
const open = vi.fn<() => Promise<ProvidersApi>>();
const readModels = vi.fn<typeof readEndpointModels>();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  open.mockResolvedValue(api);
  api.list.mockResolvedValue([groq]);
  api.endpoints.mockResolvedValue([]);
  api.connectKey.mockResolvedValue(undefined);
  api.saveEndpoint.mockResolvedValue(undefined);
  api.close.mockResolvedValue(undefined);
  readModels.mockRejectedValue(new Error("Connection refused"));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(createElement(ModelProvidersPage, { open, readModels })));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function findButton(label: string) {
  return [...container.querySelectorAll("button")].find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent) === label,
  );
}

function button(label: string) {
  const found = findButton(label);
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

function input(label: string) {
  const field = [...container.querySelectorAll("label")].find((node) => node.textContent === label);
  expect(field?.control, `input ${label}`).toBeInstanceOf(HTMLInputElement);
  return field!.control as HTMLInputElement;
}

function type(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(field: HTMLInputElement) {
  await act(async () => {
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    // Happy DOM leaves the browser's default Enter action to the caller.
    if (field.dispatchEvent(enter)) {
      field.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    }
  });
}

describe("connecting with a key", () => {
  it("masks the key, connects on Enter and removes the secret when the list refreshes", async () => {
    await render();
    await click("Connect Groq");
    const key = input("API key");
    expect(key.type).toBe("password");
    expect(button("Connect").disabled).toBe(true);
    const secret = "groq-test-secret";
    type(key, secret);
    expect(button("Connect").disabled).toBe(false);

    api.list.mockResolvedValue([connectedGroq]);
    await pressEnter(key);
    expect(api.connectKey).toHaveBeenCalledWith(groq, keyMethod, secret, {});
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(reloadOpenCodeCatalog).toHaveBeenCalledOnce();
    expect(findButton("Disconnect Groq")).toBeDefined();
    expect(container.querySelector("form")).toBeNull();
    expect(document.body.innerHTML).not.toContain(secret);
    for (const field of document.body.querySelectorAll("input")) {
      expect(field.value).not.toContain(secret);
    }
  });

  it("says why a first key takes long, and stops saying it once it is in", async () => {
    const saving = deferred<void>();
    api.connectKey.mockReturnValueOnce(saving.promise);
    await render();
    await click("Connect Groq");
    type(input("API key"), "groq-test-secret");
    vi.useFakeTimers();
    try {
      await click("Connect");
      act(() => void vi.advanceTimersByTime(7_900));
      expect(container.querySelector('[role="status"]')).toBeNull();
      act(() => void vi.advanceTimersByTime(200));
      expect(container.querySelector('[role="status"]')?.textContent).toContain("it sets itself up");
      await act(async () => saving.reject(new Error("Groq refused that key")));
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Groq refused that key");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a rejected key editable beside the error", async () => {
    api.connectKey.mockRejectedValueOnce(new Error("Groq refused that key"));
    await render();
    await click("Connect Groq");
    type(input("API key"), "mistyped-key");
    await click("Connect");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Groq refused that key");
    expect(input("API key").value).toBe("mistyped-key");
    expect(button("Connect").disabled).toBe(false);
  });

  it("requires a team name only while the account is a team account", async () => {
    const method: SignInMethod = {
      ...keyMethod,
      fields: [
        { key: "account", label: "Account", required: true, when: [] },
        {
          key: "team",
          label: "Team name",
          required: true,
          when: [{ key: "account", is: true, value: "team" }],
        },
      ],
    };
    api.list.mockResolvedValue([{ ...groq, methods: [method] }]);
    await render();
    await click("Connect Groq");
    type(input("API key"), "test-key");
    const account = input("Account");
    type(account, "personal");
    expect(container.querySelector("form")?.textContent).not.toContain("Team name");
    expect(button("Connect").disabled).toBe(false);
    type(account, "team");
    expect(button("Connect").disabled).toBe(true);
    type(input("Team name"), "North");
    expect(button("Connect").disabled).toBe(false);
    type(account, "personal");
    expect(container.querySelector("form")?.textContent).not.toContain("Team name");
  });
});

async function startBrowserSignIn(mode: "auto" | "code") {
  const completion = deferred<void>();
  const attempt: SignInAttempt = {
    url: "https://example.com/login",
    instructions: "Confirm device ABCD",
    needsCode: mode === "code",
    finish: vi.fn(() => completion.promise),
    cancel: vi.fn(async () => {}),
  };
  api.list.mockResolvedValue([copilot]);
  api.signIn.mockResolvedValue(attempt);
  await render();
  await click("Connect GitHub Copilot");
  await click("Sign in with your browser");
  return { attempt, completion };
}

describe("browser sign-in", () => {
  it("opens the provider page and shows instructions until automatic sign-in finishes", async () => {
    const { attempt, completion } = await startBrowserSignIn("auto");
    expect(openUrl).toHaveBeenCalledWith(attempt.url);
    expect(container.querySelector("form")?.textContent).toContain(attempt.instructions);
    expect(attempt.finish).toHaveBeenCalledOnce();
    await act(async () => completion.resolve());
    expect(container.querySelector("form")).toBeNull();
    expect(attempt.cancel).not.toHaveBeenCalled();
  });

  it("waits for the code and passes it to the pending sign-in", async () => {
    const { attempt, completion } = await startBrowserSignIn("code");
    expect(attempt.finish).not.toHaveBeenCalled();
    expect(button("Connect").disabled).toBe(true);
    type(input("Code"), "123456");
    await click("Connect");
    expect(attempt.finish).toHaveBeenCalledWith("123456");
    await act(async () => completion.resolve());
    expect(container.querySelector("form")).toBeNull();
  });

  it("keeps the form open for retry when a cancelled sign-in rejects", async () => {
    const { attempt, completion } = await startBrowserSignIn("auto");
    await click("Cancel");
    expect(attempt.cancel).toHaveBeenCalledOnce();
    expect(button("Sign in with your browser").disabled).toBe(false);

    // OpenCode's polling finish() rejects once it notices the cancellation.
    await act(async () => completion.reject(new Error("Sign-in cancelled.")));
    expect.soft(findButton("Sign in with your browser"), "Cancel should leave a retry button").toBeDefined();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(reloadOpenCodeCatalog).not.toHaveBeenCalled();
  });

  it("cancels an unfinished sign-in when the page closes", async () => {
    const { attempt } = await startBrowserSignIn("code");
    act(() => root.render(null));
    expect(attempt.cancel).toHaveBeenCalledOnce();
  });
});

describe("connected providers", () => {
  it("honors Keep and explains which key still connects Groq after a confirmed disconnect", async () => {
    api.list.mockResolvedValue([connectedGroq]);
    vi.mocked(ask).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await render();
    await click("Disconnect Groq");
    expect(ask).toHaveBeenCalledWith(
      expect.stringContaining("Groq"),
      expect.objectContaining({ okLabel: "Disconnect", cancelLabel: "Keep" }),
    );
    expect(api.disconnect).not.toHaveBeenCalled();
    expect(api.list).toHaveBeenCalledOnce();
    expect(button("Disconnect Groq").disabled).toBe(false);

    api.disconnect.mockResolvedValue(false);
    api.list.mockResolvedValue([
      { ...groq, connected: true, how: "environment", variable: "GROQ_API_KEY" },
    ]);
    await click("Disconnect Groq");
    expect(ask).toHaveBeenCalledTimes(2);
    expect(api.disconnect).toHaveBeenCalledWith("groq");
    const note = container.querySelector('[data-setting-id="connected-providers"] [role="alert"]');
    expect(note?.textContent).toMatch(/still connected.*GROQ_API_KEY/i);
    expect(findButton("Disconnect Groq")).toBeUndefined();
    expect(dropOpenCodeProviderModels).not.toHaveBeenCalled();
  });

  it("leaves settings connections alone and offers Sign in for a signed-out account", async () => {
    api.list.mockResolvedValue([
      { ...groq, connected: true, how: "settings" },
      { ...copilot, connected: true, how: "account", canDisconnect: true, needsSignIn: true },
    ]);
    await render();
    expect(container.textContent).toContain("Set up in your OpenCode settings");
    expect(findButton("Disconnect Groq")).toBeUndefined();
    expect(button("Sign in to GitHub Copilot again").textContent).toBe("Sign in");
    await click("Sign in to GitHub Copilot again");
    expect(button("Sign in with your browser").disabled).toBe(false);
  });
});

describe("own server", () => {
  const lab = { id: "gpu-box-8000-2", name: "Lab", url: "http://lab:8000/v1", models: ["gemma3"] };

  it("tries /v1 first and saves discovered models without taking a provider or server id", async () => {
    api.list.mockResolvedValue([{ ...groq, id: "gpu-box-8000", name: "GPU Box" }]);
    api.endpoints.mockResolvedValue([lab]);
    await render();
    await click("Add a server");
    type(input("Address"), "gpu-box:8000");
    const models = ["gemma3", "llama3.2:3b"];
    readModels.mockClear().mockResolvedValue({ status: 200, models });
    await click("Add");
    const url = "http://gpu-box:8000/v1";
    expect(readModels.mock.calls.map(([at]) => at)).toEqual([url]);
    expect(api.saveEndpoint).toHaveBeenCalledOnce();
    const [saved] = api.saveEndpoint.mock.calls[0]!;
    expect(saved).toMatchObject({ url, models, id: expect.stringMatching(/\S/) });
    expect(["gpu-box-8000", lab.id]).not.toContain(saved.id);
    expect(container.querySelector("form")).toBeNull();
  });

  it("keeps the stored key when renaming a server with the key box empty", async () => {
    api.endpoints.mockResolvedValue([lab]);
    await render();
    await click("Change Lab");
    expect(input("API key").value).toBe("");
    type(input("Name"), "Workshop");
    await click("Save");
    expect(api.saveEndpoint).toHaveBeenCalledWith({ ...lab, name: "Workshop" }, undefined, lab);
  });

  it("requires fresh consent for both actions before sending a key over public HTTP", async () => {
    await render();
    await click("Add a server");
    const address = input("Address");
    type(address, "http://models.example.com/v1");
    type(input("API key"), "private-key");
    function expectBlocked(blocked: boolean) {
      expect(button("Add").disabled).toBe(blocked);
      expect(button("Get models").disabled).toBe(blocked);
    }
    expectBlocked(true);
    const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(consent.checked).toBe(false);
    act(() => consent.click());
    expectBlocked(false);
    type(address, "http://other.example.com/v1");
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    expectBlocked(true);
  });

  it("asks for a missing key when model discovery returns 401", async () => {
    await render();
    await click("Add a server");
    type(input("Address"), "https://models.example.com/v1");
    readModels.mockResolvedValue({ status: 401, models: [] });
    await click("Get models");
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/wants a key/i);
    expect(input("API key").disabled).toBe(false);
    expect(api.saveEndpoint).not.toHaveBeenCalled();
  });
});

describe("local apps", () => {
  it("adds only Ollama chat models, recognizes localhost and reports LM Studio offline", async () => {
    const ollama = "http://127.0.0.1:11434/v1";
    readModels.mockImplementation(async (url) => {
      if (url === ollama) {
        return { status: 200, models: ["llama3.2:3b", "nomic-embed-text"] };
      }
      throw new Error("Connection refused");
    });
    await render();
    const local = container.querySelector('[data-setting-id="local-models"]')!;
    expect(readModels).toHaveBeenCalledWith("http://127.0.0.1:1234/v1");
    expect(local.textContent).toMatch(/LM Studio\s*Not running/);
    expect(findButton("Add LM Studio")).toBeUndefined();
    const endpoint = { id: "ollama", name: "Ollama", url: ollama, models: ["llama3.2:3b"] };
    api.endpoints.mockResolvedValue([
      { ...endpoint, id: "home", name: "Home", url: "http://localhost:11434/v1" },
    ]);
    await click("Add Ollama");
    expect(api.saveEndpoint).toHaveBeenCalledWith(endpoint, undefined, undefined);
    expect(local.textContent).toMatch(/Ollama\s*Added/);
    expect(findButton("Add Ollama")).toBeUndefined();
  });

  it("checks again on focus only while the page is open", async () => {
    await render();
    readModels.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(readModels).toHaveBeenCalledTimes(2);
    act(() => root.render(null));
    readModels.mockClear();
    window.dispatchEvent(new Event("focus"));
    expect(readModels).not.toHaveBeenCalled();
  });
});

it("shows popular choices first, finds a provider by name and suggests an address for no match", async () => {
  api.list.mockResolvedValue([
    { ...groq, id: "xyz", name: "North Cloud" },
    groq,
    copilot,
    { ...groq, id: "abc", name: "South Lab" },
  ]);
  await render();
  const list = container.querySelector('[data-setting-id="add-provider"]')!;
  expect(list.textContent).toContain("Groq");
  expect(list.textContent).toContain("GitHub Copilot");
  expect(list.textContent).toContain("2 more");
  expect(list.textContent).not.toContain("North Cloud");
  const search = list.querySelector<HTMLInputElement>('input[aria-label="Search providers"]')!;
  type(search, "north");
  expect(button("Connect North Cloud").disabled).toBe(false);
  expect(list.textContent).not.toContain("Groq");
  type(search, "elsewhere");
  expect(list.textContent).toMatch(/No provider.*elsewhere.*add its address/i);
  expect(button("Add a server").disabled).toBe(false);
});

describe("opening and closing the page", () => {
  it("says why the first look at OpenCode takes long", async () => {
    vi.useFakeTimers();
    try {
      open.mockReturnValueOnce(new Promise(() => {}));
      await render();
      expect(container.querySelector('[role="status"]')).toBeNull();
      act(() => void vi.advanceTimersByTime(8_100));
      expect(container.querySelector('[role="status"]')?.textContent).toContain("it sets itself up");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the open error, retries and closes the recovered API on unmount", async () => {
    open.mockRejectedValueOnce(new Error("OpenCode took too long"));
    await render();
    expect(container.textContent).toContain("OpenCode took too long");
    await click("Try again");
    expect(open).toHaveBeenCalledTimes(2);
    expect(button("Connect Groq").disabled).toBe(false);
    expect(api.close).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(api.close).toHaveBeenCalledOnce();
  });

  it("says what OpenCode is and where to get it when it isn't installed", async () => {
    installed.opencode = false;
    try {
      open.mockRejectedValueOnce(new Error("spawn failed"));
      await render();
      expect(container.textContent).toContain("OpenCode is a free agent");
      expect(container.textContent).not.toContain("spawn failed");
      vi.mocked(openUrl).mockResolvedValue(undefined);
      await click("Get OpenCode");
      expect(openUrl).toHaveBeenCalledWith("https://opencode.ai");
    } finally {
      installed.opencode = true;
    }
  });

  it("closes an API that arrives after unmount without querying providers", async () => {
    const opening = deferred<ProvidersApi>();
    open.mockReturnValueOnce(opening.promise);
    await render();
    act(() => root.render(null));
    await act(async () => opening.resolve(api));
    expect(api.close).toHaveBeenCalledOnce();
    expect(api.list).not.toHaveBeenCalled();
    expect(readModels).not.toHaveBeenCalled();
  });
});
