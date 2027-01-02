import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenCodeConfigFiles } from "../../core/child";

type Child = typeof import("../../core/child");
type Request = Parameters<Child["harnessHttp"]>[0];
type PickRequest = Parameters<Child["harnessHttpPick"]>[0];
type Reply = Awaited<ReturnType<Child["harnessHttp"]>>;

const local = "http://127.0.0.1:4096";
const service = { url: "http://127.0.0.1:4097", password: "test-password" };
const copilot = "github-copilot";
const oauth = "/api/integration/github-copilot/connect/oauth";
const attempt = oauth + "/attempt_1";
const label = "Login with GitHub Copilot";
const prompts = [
  {
    type: "select",
    key: "deploymentType",
    message: "Select GitHub deployment type",
    options: [
      { label: "GitHub.com", value: "github.com", hint: "Public" },
      { label: "GitHub Enterprise", value: "enterprise" },
    ],
  },
  {
    type: "text",
    key: "enterpriseUrl",
    message: "Enter your GitHub Enterprise URL",
    placeholder: "company.ghe.com",
    when: { key: "deploymentType", op: "eq", value: "enterprise" },
  },
];
const catalog = [
  { id: "groq", name: "Groq", env: ["GROQ_API_KEY"] },
  { id: copilot, name: "GitHub Copilot", env: [] },
  { id: "opencode", name: "OpenCode", env: [] },
];
const endpoint = { id: "lab", name: "Lab", url: "http://gpu.local/v1", models: ["mini"] };
const empty = { status: 204, body: "" };

class FakeOpenCode {
  files: OpenCodeConfigFiles = { json: '{"theme":"dark"}', jsonc: null };
  keys = new Map<string, string>();
  /** Version 2 gives every stored key a name of its own. */
  names = new Map<string, string>();
  env = false;
  needsAuth = false;
  url = "https://github.com/login/device";
  mode = "auto";
  outcome = "complete";
  polls = 0;
  /** Looks at the provider list that still come back empty after a start. */
  starting = 0;
  interrupt?: () => void;
  stdout?: (line: string) => void;
  child?: string;

  // v1 reloads keys on dispose, but reads the settings file only on startup.
  loadedKeys = new Map<string, string>();
  loadedSettings: string[] = [];

  constructor(readonly v2: boolean) {}

  reply(data: unknown, status = 200, keep?: string[]): Reply {
    return { status, body: JSON.stringify(this.v2 ? { data } : data, keep) };
  }

  settings() {
    return [this.files.json, this.files.jsonc].flatMap((text) =>
      Object.keys(JSON.parse(text ?? "{}").provider ?? {}));
  }

  credential(id: string) {
    return this.names.get(id) ?? "cred_" + id;
  }

  live() {
    const keys = this.v2 ? this.keys : this.loadedKeys;
    const settings = this.v2 ? this.settings() : this.loadedSettings;
    return [...new Set(["opencode", ...keys.keys(), ...settings, ...(this.env ? ["groq"] : [])])];
  }

  pick({ url, keep }: PickRequest) {
    const path = new URL(url).pathname;
    if (!this.v2 && path === "/provider") {
      const groq = this.env && !this.loadedKeys.has("groq") ? "env" : "api";
      const all = [
        ...catalog.map((item) => ({
          ...item, source: item.id === "groq" ? groq : "custom", key: this.loadedKeys.get(item.id),
        })),
        ...this.loadedSettings.map((id) => ({ id, name: id, env: [], source: "config" })),
      ];
      return this.reply({ all, connected: this.live(), default: {} }, 200, keep);
    }
    if (this.v2 && path === "/api/credential") {
      const credentials = Array.from(this.keys, ([integrationID, key]) => ({
        id: this.credential(integrationID), integrationID, value: { type: "key", key },
      }));
      return this.reply(credentials, 200, keep);
    }
    throw new Error("Unexpected pick " + path);
  }

  integrations() {
    return catalog.map(({ id, name, env }) => ({
      id,
      name,
      methods: id === copilot
        ? [{ type: "oauth", id: "github", label, form: prompts }]
        : [{ type: "key", label: "API key" }, { type: "env", names: env }],
      connections: [
        ...(this.keys.has(id) ? [{
          type: "credential", id: this.credential(id), label: "x", method: id === copilot ? "oauth" : "key",
          status: this.needsAuth ? { status: "needs_auth" } : undefined,
        }] : []),
        ...(this.env && id === "groq" ? [{ type: "env", name: env[0] }] : []),
      ],
    }));
  }

  async request({ method, url, body }: Request): Promise<Reply> {
    const path = new URL(url).pathname;
    if (this.v2 !== path.startsWith("/api/")) {
      throw new Error("Wrong API version for " + path);
    }
    const data = body ? JSON.parse(body) : undefined;
    const start = { url: this.url, instructions: "Open GitHub" };
    const route = method + " " + path;
    if (route === "GET /provider/auth") {
      return this.reply({ [copilot]: [{ type: "oauth", label, prompts }] });
    }
    if (route === "GET /api/integration") {
      return this.reply(this.starting-- > 0 ? [] : this.integrations());
    }
    if (route === "GET /api/provider") {
      return this.reply(this.live().map((id) => ({ id, name: id })));
    }
    if (route === "POST /instance/dispose") {
      this.loadedKeys = new Map(this.keys);
      return this.reply(true);
    }
    if (route.startsWith("PUT /auth/") || route === "POST /api/integration/groq/connect/key") {
      if (data.key === "bad-key") {
        return this.reply({ message: `Rejected "${data.key}" (key: ${data.key})` }, 400);
      }
      this.keys.set(this.v2 ? "groq" : path.slice("/auth/".length), data.key);
      return this.v2 ? empty : this.reply(true);
    }
    if (route === "POST /api/credential") {
      if (data.value.key === "bad-key") {
        return this.reply({ message: "Rejected" }, 400);
      }
      this.keys.set(data.integrationID, data.value.key);
      this.names.set(data.integrationID, `cred_${data.integrationID}_${this.names.size + 1}_${data.value.key}`);
      return empty;
    }
    if (route.startsWith("DELETE /auth/") || route.startsWith("DELETE /api/credential/")) {
      const name = path.slice(path.lastIndexOf("/") + 1);
      this.keys.delete(this.v2 ? [...this.keys.keys()].find((id) => this.credential(id) === name) ?? "" : name);
      return this.v2 ? empty : this.reply(true);
    }
    if (route === "POST /provider/github-copilot/oauth/authorize") {
      return this.reply({ ...start, method: this.mode });
    }
    if (route === "POST " + oauth) {
      return this.reply({ ...start, attemptID: "attempt_1", mode: this.mode });
    }
    if (route === "POST " + attempt + "/complete" || route === "DELETE " + attempt) {
      return empty;
    }
    if (route === "POST /provider/github-copilot/oauth/callback" || route === "GET " + attempt) {
      if (this.v2 && this.polls++ === 0) {
        return this.reply({ status: "pending" });
      }
      if (!this.v2 && this.outcome === "pending") {
        return new Promise((_, reject) => {
          this.interrupt = () => reject(new Error("Server stopped"));
        });
      }
      if (this.outcome === "complete") {
        this.keys.set(copilot, "oauth-token");
        return this.reply(this.v2 ? { status: "complete" } : true);
      }
      if (this.outcome === "expired") {
        return this.v2 ? this.reply({ status: "expired" }) : this.reply({ message: "Sign-in expired" }, 408);
      }
      const message = "Access denied";
      return this.v2 ? this.reply({ status: "failed", message }) : this.reply({ message }, 400);
    }
    throw new Error("Unexpected request " + route);
  }
}

let server: FakeOpenCode;
const harnessHttp = vi.fn((input: Request) => server.request(input));
const harnessHttpPick = vi.fn(async (input: PickRequest) => server.pick(input));
const spawnChild = vi.fn(async (id: string) => {
  expect(server.child).toBeUndefined();
  server.child = id;
  server.loadedSettings = server.settings();
  server.loadedKeys = new Map(server.keys);
  server.stdout?.("opencode server listening on " + local);
});
const killChild = vi.fn(async (id: string) => {
  if (id === server.child) {
    server.child = undefined;
    server.interrupt?.();
  }
});
const writeOpenCodeConfig = vi.fn<Child["writeOpenCodeConfig"]>(async (file, expected, text) => {
  if (server.files[file] !== expected) {
    return false;
  }
  server.files[file] = text;
  return true;
});

const freeHarnessPort = vi.fn(async () => 4096);

vi.mock("../../../../platform/tauri/fs", () => ({ homeDir: async () => "/home/test" }));
vi.mock("./opencodeService", () => ({ resolveOpenCodeV2Service: async () => service }));
vi.mock("../../core/child", () => ({
  execChild: async () => server.v2 ? "opencode 2.0.15" : "opencode 1.14.19",
  freeHarnessPort,
  harnessHttp,
  harnessHttpPick,
  killChild,
  readOpenCodeConfig: async () => ({ ...server.files }),
  resolveOpenCodeBinary: async () => ({ path: "/fake/opencode" }),
  spawnChild,
  unwatchChild: () => {},
  watchChild: (_id: string, stdout: (line: string) => void) => {
    server.stdout = stdout;
  },
  writeOpenCodeConfig,
}));

const { fieldsToAsk, OpenCodeProviders } = await import("./opencodeProviders");

function sent(method: string, path: string) {
  return harnessHttp.mock.calls
    .filter(([input]) => input.method === method && new URL(input.url).pathname === path)
    .map(([input]) => input.body ? JSON.parse(input.body) : undefined);
}

describe.each(["v1", "v2"])("OpenCode %s providers", (version) => {
  const v2 = version === "v2";
  let page: InstanceType<typeof OpenCodeProviders>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    server = new FakeOpenCode(v2);
    page = await OpenCodeProviders.open();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await page.close();
    if (v2) {
      expect(spawnChild).not.toHaveBeenCalled();
      expect(killChild).not.toHaveBeenCalled();
      for (const [input] of [...harnessHttp.mock.calls, ...harnessHttpPick.mock.calls]) {
        expect(new URL(input.url).origin).toBe(service.url);
        expect(input.headers?.Authorization).toBe("Basic " + btoa("opencode:test-password"));
      }
    }
    // A fresh OpenCode 1 answers nothing while it sets itself up.
    for (const [input] of [...harnessHttp.mock.calls, ...harnessHttpPick.mock.calls]) {
      expect(input.timeoutMs).toBeGreaterThanOrEqual(120_000);
    }
    // Both replies can contain every stored key. Even a failed read must use the filtered GET.
    expect(sent("GET", "/provider")).toEqual([]);
    expect(sent("GET", "/api/credential")).toEqual([]);
    for (const [{ keep }] of harnessHttpPick.mock.calls) {
      if (v2) {
        expect(keep).toEqual(["data", "id", "integrationID"]);
      } else {
        expect([
          ["all", "connected", "id", "name", "env", "source"],
          ["connected"],
        ]).toContainEqual(keep);
      }
    }
  });

  async function provider(id: string) {
    const found = (await page.list()).find((item) => item.id === id);
    expect(found, id).toBeDefined();
    return found!;
  }

  it("shows which connections can be removed, need sign-in or come from the environment", async () => {
    server.env = true;
    server.keys.set(copilot, "oauth-token");
    server.needsAuth = true;
    expect(await page.list()).toMatchObject([
      {
        id: copilot, connected: true, how: "account", canDisconnect: true, needsSignIn: v2,
        methods: [{ id: v2 ? "github" : "0", kind: "browser", label }],
      },
      {
        id: "groq", connected: true, how: "environment", variable: "GROQ_API_KEY",
        canDisconnect: false, needsSignIn: false,
        methods: [{ id: "key", kind: "key", label: "API key", fields: [] }],
      },
      { id: "opencode", connected: true, how: "built-in", canDisconnect: false, needsSignIn: false },
    ]);
  });

  it.runIf(v2)("waits for a server that has just started to know its providers", async () => {
    server.starting = 3;
    const listed = page.list();
    await vi.runAllTimersAsync();
    expect((await listed).map((item) => item.id)).toEqual([copilot, "groq", "opencode"]);
  });

  it.each([false, true])("connects and forgets only Groq's key (environment fallback: %s)", async (env) => {
    server.keys.set(copilot, "other-token");
    const groq = await provider("groq");
    expect(groq).toMatchObject({ connected: false, canDisconnect: false });
    await page.connectKey(groq, groq.methods[0], "  my-key  ");
    expect(server.keys.get("groq")).toBe("my-key");
    expect(await provider("groq")).toMatchObject({ connected: true, how: "key", canDisconnect: true });

    server.env = env;
    const result = expect(page.disconnect("groq")).resolves.toBe(!env);
    await vi.runAllTimersAsync();
    await result;
    expect([...server.keys]).toEqual([[copilot, "other-token"]]);
    expect(await provider("groq")).toMatchObject({ connected: env, canDisconnect: false });
    if (v2) {
      expect(harnessHttpPick).toHaveBeenCalledOnce();
    } else {
      expect(harnessHttpPick.mock.calls.map(([input]) => input.keep)).toContainEqual(["connected"]);
    }
  });

  it("keeps the error explanation but hides every copy of a rejected key", async () => {
    const groq = await provider("groq");
    await expect(page.connectKey(groq, groq.methods[0], " bad-key ")).rejects.toThrow(
      /^Rejected (?!.*bad-key)/,
    );
  });

  it.each(["auto", "code"])("signs in with Copilot in %s mode, sending only visible answers", async (mode) => {
    const github = await provider(copilot);
    const method = github.methods[0];
    const enterprise = { deploymentType: "enterprise", enterpriseUrl: "company.ghe.com" };
    const personal = { ...enterprise, deploymentType: "github.com" };
    expect(fieldsToAsk(method, enterprise)).toMatchObject([
      { key: "deploymentType", label: prompts[0].message, required: true, options: prompts[0].options },
      { key: "enterpriseUrl", label: prompts[1].message, placeholder: "company.ghe.com" },
    ]);
    expect(fieldsToAsk(method, personal).map((field) => field.key)).toEqual(["deploymentType"]);

    const needsCode = mode === "code";
    server.mode = mode;
    if (needsCode) {
      server.url = "http://127.0.0.1:8080/login";
    }
    const login = await page.signIn(github, method, needsCode ? enterprise : personal);
    expect(login).toMatchObject({ needsCode, url: server.url, instructions: "Open GitHub" });
    const answers = needsCode ? enterprise : { deploymentType: "github.com" };
    expect(sent("POST", v2 ? oauth : "/provider/github-copilot/oauth/authorize")).toEqual([
      v2 ? { methodID: "github", answer: answers } : { method: 0, inputs: answers },
    ]);

    const done = login.finish(needsCode ? " 1234 " : undefined);
    await vi.runAllTimersAsync();
    await done;
    if (v2) {
      expect(sent("POST", attempt + "/complete")).toEqual(needsCode ? [{ code: "1234" }] : []);
      expect(server.polls).toBe(2);
    } else {
      expect(sent("POST", "/provider/github-copilot/oauth/callback")).toEqual([
        needsCode ? { method: 0, code: "1234" } : { method: 0 },
      ]);
    }
    expect(await provider(copilot)).toMatchObject({ connected: true, how: "account" });
  });

  it.each([
    ["failed", "Access denied"],
    ["expired", v2 ? "took too long" : "Sign-in expired"],
  ])("reports when sign-in has %s without connecting the account", async (outcome, message) => {
    server.outcome = outcome;
    const github = await provider(copilot);
    const login = await page.signIn(github, github.methods[0]);
    const result = expect(login.finish()).rejects.toThrow(message);
    await vi.runAllTimersAsync();
    await result;
    expect((await provider(copilot)).connected).toBe(false);
  });

  it("cancels a pending browser sign-in without leaving a callback or poll running", async () => {
    server.outcome = "pending";
    const github = await provider(copilot);
    const login = await page.signIn(github, github.methods[0]);
    const result = expect(login.finish()).rejects.toThrow(v2 ? /cancelled/i : /stopped/i);
    await vi.advanceTimersByTimeAsync(0);
    await login.cancel();
    await vi.runAllTimersAsync();
    await result;
    if (v2) {
      expect(sent("DELETE", attempt)).toHaveLength(1);
      expect(server.polls).toBe(1);
    } else {
      expect(killChild).toHaveBeenCalledOnce();
    }
    expect(server.keys.has(copilot)).toBe(false);
  });

  it.each([
    ["a public host", "http://login.example/device"],
    ["localhost as the username", "http://localhost:8080@login.example/device"],
  ])(
    "refuses HTTP sign-in with %s",
    async (_, url) => {
      server.url = url;
      const github = await provider(copilot);
      await expect(page.signIn(github, github.methods[0])).rejects.toThrow(/sign-in address/);
    },
  );

  it("saves, keeps and clears an endpoint key, then removes the server and its new key", async () => {
    server.keys.set("groq", "keep-me");
    await page.list();
    await page.saveEndpoint(endpoint, " lab-key ");
    expect(await page.endpoints()).toEqual([endpoint]);
    expect(await provider("lab")).toMatchObject({ how: "settings", canDisconnect: false });
    expect(server.keys.get("lab")).toBe("lab-key");
    expect(server.files.json).not.toContain("lab-key");
    if (v2) {
      expect(sent("POST", "/api/credential")).toEqual([{
        integrationID: "lab", label: "Lab", value: { type: "key", key: "lab-key" }, activate: true,
      }]);
    } else {
      expect(sent("PUT", "/auth/lab")).toEqual([{ type: "api", key: "lab-key" }]);
    }

    const renamed = { ...endpoint, name: "Desk" };
    await page.saveEndpoint(renamed, undefined);
    expect(await page.endpoints()).toEqual([renamed]);
    expect(server.keys.get("lab")).toBe("lab-key");
    await page.saveEndpoint(renamed, "");
    expect(server.keys.has("lab")).toBe(false);
    expect((await provider("lab")).connected).toBe(true);

    await page.saveEndpoint(renamed, "replacement");
    await page.removeEndpoint("lab");
    expect(await page.endpoints()).toEqual([]);
    expect((await page.list()).map((item) => item.id)).not.toContain("lab");
    expect([...server.keys]).toEqual([["groq", "keep-me"]]);
    expect(JSON.parse(server.files.json!)).toEqual({ theme: "dark" });
  });

  it("leaves an entry and its key alone when it was swapped during the removal", async () => {
    await page.list();
    await page.saveEndpoint(endpoint, "lab-key");
    const swapped = { ...endpoint, url: "http://theirs.local/v1" };
    const mine = (entry: { url: string }) => entry.url === endpoint.url;
    writeOpenCodeConfig.mockImplementationOnce(async () => {
      server.files.json = server.files.json!.replace(endpoint.url, swapped.url);
      return false;
    });
    await expect(page.removeEndpoint("lab", mine)).rejects.toThrow("changed while");
    expect(await page.endpoints()).toEqual([swapped]);
    expect(server.keys.get("lab")).toBe("lab-key");
  });

  it("drops the old key before a changed address is written, and keeps it while the address stays", async () => {
    await page.list();
    await page.saveEndpoint(endpoint, "old-key");
    const moved = { ...endpoint, url: "http://other.local/v1" };
    const held: (string | undefined)[] = [];
    writeOpenCodeConfig.mockImplementationOnce(async (file, _expected, text) => {
      held.push(server.keys.get("lab"));
      server.files[file] = text;
      return true;
    });
    await page.saveEndpoint(moved, "new-key", endpoint);
    expect(held).toEqual([undefined]);
    expect(server.keys.get("lab")).toBe("new-key");

    await expect(page.saveEndpoint(moved, "bad-key", moved)).rejects.toThrow("Rejected");
    expect(server.keys.get("lab")).toBe("new-key");
    await page.saveEndpoint(moved, "newest-key", moved);
    expect(server.keys.get("lab")).toBe("newest-key");
  });

  it("takes a second try from the same form after the key was refused", async () => {
    await page.list();
    await page.saveEndpoint(endpoint, "old-key");
    const moved = { ...endpoint, url: "http://other.local/v1" };
    await expect(page.saveEndpoint(moved, "bad-key", endpoint)).rejects.toThrow("Rejected");
    const again = { ...moved, name: "Desk" };
    await page.saveEndpoint(again, "good-key", endpoint);
    expect(await page.endpoints()).toEqual([again]);
    expect(server.keys.get("lab")).toBe("good-key");
  });

  it("refuses a form that is behind the settings file, and loses nothing", async () => {
    await page.list();
    await page.saveEndpoint(endpoint, "lab-key");
    server.files.json = server.files.json!.replace("gpu.local", "elsewhere.local");
    const files = { ...server.files };
    const mine = { ...endpoint, url: "http://mine.local/v1" };
    for (const key of [undefined, "", "new-key"]) {
      await expect(page.saveEndpoint(mine, key, endpoint)).rejects.toThrow("Lab was changed somewhere else");
    }
    expect(server.files).toEqual(files);
    expect(server.keys.get("lab")).toBe("lab-key");
  });

  it("changes the settings file that wins, and clears both on removal", async () => {
    await page.list();
    const holding = (baseURL: string) => JSON.stringify({
      provider: { lab: { npm: "@ai-sdk/openai-compatible", name: "Lab", options: { baseURL }, models: { mini: {} } } },
    });
    server.files = { json: holding("http://old.local/v1"), jsonc: holding(endpoint.url) };
    expect(await page.endpoints()).toEqual([endpoint]);
    const moved = { ...endpoint, url: "http://other.local/v1" };
    await page.saveEndpoint(moved, undefined, endpoint);
    expect(await page.endpoints()).toEqual([moved]);
    expect(server.files.json).toBe(holding("http://old.local/v1"));

    await page.removeEndpoint("lab");
    expect(await page.endpoints()).toEqual([]);
    expect(server.settings()).toEqual([]);
  });

  it.runIf(!v2)("starts nothing when the page closes while it looks for a port", async () => {
    let found: ((port: number) => void) | undefined;
    freeHarnessPort.mockImplementationOnce(() => new Promise<number>((resolve) => {
      found = resolve;
    }));
    const listed = expect(page.list()).rejects.toThrow("closed");
    await vi.waitFor(() => expect(found).toBeDefined());
    const closing = page.close();
    found!(4096);
    await closing;
    await listed;
    expect(spawnChild).not.toHaveBeenCalled();
  });

  it.runIf(!v2)("gives each page a server of its own name", async () => {
    await page.list();
    await page.close();
    page = await OpenCodeProviders.open();
    await page.list();
    const [first, second] = spawnChild.mock.calls.map(([id]) => id);
    expect(second).not.toBe(first);
    expect(server.child).toBe(second);
  });

  it("keeps concurrent settings changes on retry and restarts only its own server", async () => {
    await page.list();
    const fresh = '{ "theme": "light", "plugin": ["other"] }\n';
    writeOpenCodeConfig.mockImplementationOnce(async () => {
      server.files.json = fresh;
      return false;
    });
    await page.saveEndpoint(endpoint);
    expect(writeOpenCodeConfig.mock.calls.map(([, expected]) => expected)).toEqual([
      '{"theme":"dark"}', fresh,
    ]);
    expect(JSON.parse(server.files.json!)).toMatchObject(JSON.parse(fresh));
    expect(await page.endpoints()).toEqual([endpoint]);
    expect((await provider("lab")).connected).toBe(true);
    if (!v2) {
      expect(spawnChild).toHaveBeenCalledTimes(2);
      expect(killChild).toHaveBeenCalledOnce();
      expect(server.child).toBeDefined();
    }
    await page.close();
    expect(server.child).toBeUndefined();
  });
});
