import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addedAgentEnvironment, HostChildBackend, parseProviderKeys } from "./child-backend";
import { setAddedAgents, type AddedAgent } from "../src/features/sessions/model/addedAgents";
import { REMOTE_PROVIDERS } from "../src/features/connections/model/protocol";
import { addAccount } from "./accounts";

const hidden = "OpenCode reported an error. Its details are hidden, because the stored keys could not be checked.";

const example: AddedAgent = { id: "acp-example", name: "Example", command: "example", env: [], args: [] };

it("only forwards the safe environment and explicit settings, respecting Windows name casing", () => {
  const safe = [
    "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LANGUAGE", "LC_TIME", "TZ", "TMPDIR", "TERM",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  ];
  const windows = [
    "SystemRoot", "SystemDrive", "windir", "PATHEXT", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles",
    "ProgramFiles(x86)", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "ComSpec", "USERNAME",
  ];
  const blocked = ["Monocode_control", "CLUPILER_TEST", "SSH_AUTH_SOCK", "NODE_OPTIONS", "OP_SERVICE_ACCOUNT_TOKEN"];
  const source = Object.fromEntries([...safe, ...windows, ...blocked, "OTHER", "LC_SERVICE_TOKEN", "EXPLICIT"].map(key => [key, "set"]));
  const agent = {
    ...example, env: [...blocked, "EXPLICIT", "ABSENT"],
    vars: { ...Object.fromEntries(blocked.map(key => [key, "fixed"])), LANG: "fixed", NEW: "set" },
  };
  const env = addedAgentEnvironment(agent, source, "linux");
  expect(Object.keys(env).sort()).toEqual([...safe, "EXPLICIT", "NEW"].sort());
  expect(env.LANG).toBe("fixed");
  const win = addedAgentEnvironment({ ...agent, vars: { Path: "fixed" } }, source, "win32");
  expect(Object.keys(win)).toEqual(expect.arrayContaining(windows));
  expect(win.Path).toBe("fixed");
  expect(win).not.toHaveProperty("PATH");
  expect(Object.keys(win).filter(name => blocked.includes(name))).toEqual([]);
});

it("runs only the approved command and arguments under the guard, without grants, provider keys or engine secrets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-environment-"));
  const file = join(directory, "example.cjs");
  writeFileSync(file, `
    if (process.argv[2] !== "approved") { process.exit(1); }
    console.log(JSON.stringify(Object.keys(process.env)));
    const result = { modelId: process.env.MODEL, path: process.env.HOME + "/localhost/file",
      message: process.env.EXPLICIT, extra: process.env.LC_API_TOKEN ?? "none", endpoint: process.env.HTTP_PROXY,
      proxy: process.env.ALL_PROXY, credential: decodeURIComponent(new URL(process.env.ALL_PROXY).password),
      original: process.env.ALL_PROXY.split("@")[0].split(":").pop(),
      output: { error: "missing" } };
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { message: process.env.MODEL } }));
    console.error(process.env.EXPLICIT);
    console.error(JSON.stringify({ level: "error", id: process.env.EXPLICIT, status: 401 }));
    process.stdin.once("data", () => process.exit(0));
  `, { mode: 0o700 });
  const sessionEnv = vi.fn(() => ({ SESSION_KEY: "unused" }));
  const secrets = vi.fn(async () => ({ env: { ENGINE_KEY: "unused" }, errors: {} }));
  const backend = new HostChildBackend({}, directory, sessionEnv, { openrouter: "unused", deepseek: "unused" }, secrets);
  const lines: string[] = [];
  const diagnostics: string[] = [];
  const exit = vi.fn();
  await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  await backend.listen<{ line: string }>("harness-stderr", ({ payload }) => diagnostics.push(payload.line));
  await backend.listen("harness-exit", exit);
  vi.stubEnv("MONOCODE_SMOKE", "1");
  vi.stubEnv("MONOCODE_FAKE_AGENTS", directory);
  vi.stubEnv("HOME", directory);
  vi.stubEnv("NO_PROXY", "localhost");
  vi.stubEnv("HTTPS_PROXY", "http://localhost:80");
  vi.stubEnv("ALL_PROXY", "http://example:example=part%2Dhidden@proxy.invalid:80");
  vi.stubEnv("LC_API_TOKEN", "inherited-extra");
  vi.stubEnv("NODE_V8_COVERAGE", join(directory, "coverage"));
  for (const name of ["CLUPILER_TEST", "MONOCODE_CONTROL_TOKEN", "UNRELATED", "EXPLICIT", "SSH_AUTH_SOCK"]) {
    vi.stubEnv(name, "inherited");
  }
  const request = { sessionId: "added", agent: example.id, cwd: directory, command: "unapproved", args: ["unexpected"] };
  const explicit = process.platform === "win32" ? "Explicit" : "EXPLICIT";
  setAddedAgents([{ ...example, command: file, args: ["approved"], env: [explicit, "HOME"],
    vars: { FIXED: "set", MODEL: "example-model", HTTP_PROXY: "http://localhost:8080" } }]);
  try {
    expect(await backend.invoke("harness_resolve_agent", request)).toEqual({ path: file });
    await expect(backend.invoke("harness_exec", { binaryProvider: example.id, command: file, args: ["--version"] }))
      .rejects.toThrow();
    await expect(backend.invoke("harness_spawn", { ...request, binaryProvider: example.id })).rejects.toThrow();
    const pid = await backend.invoke<number>("harness_spawn_agent", request);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(lines.length).toBe(3));
    const names: string[] = JSON.parse(lines[0]);
    const { result } = JSON.parse(lines[1]);
    expect(result.path === directory + "/localhost/file").toBe(true);
    expect(result.modelId === "example-model").toBe(true);
    expect(result.message === "[redacted]").toBe(true);
    expect(result.extra).toBe("none");
    expect(result.endpoint === "http://localhost:8080").toBe(true);
    expect(result.proxy === "[redacted]").toBe(true);
    expect(result.credential === "[redacted]").toBe(true);
    expect(result.original === "[redacted]").toBe(true);
    expect(JSON.parse(lines[2]).error.message === "[redacted]").toBe(true);
    expect(names.map(name => name.toUpperCase())).toEqual(expect.arrayContaining(["PATH", "EXPLICIT", "FIXED"]));
    expect(names).not.toContain("NODE_V8_COVERAGE");
    expect(names.filter(name => /^(MONOCODE_|CLUPILER_|SESSION_KEY|ENGINE_KEY|OPENROUTER_API_KEY|DEEPSEEK_API_KEY|UNRELATED|SSH_AUTH_SOCK)/i.test(name))).toEqual([]);
    expect(sessionEnv).not.toHaveBeenCalled();
    expect(secrets).not.toHaveBeenCalled();
    setAddedAgents([]);
    await backend.invoke("harness_write", { sessionId: request.sessionId, line: "done" });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith({ payload: { sessionId: request.sessionId, pid, code: 0 } }));
    expect(diagnostics).toEqual(["[redacted]", '{"level":"error","id":"[redacted]","status":401}']);
    for (const command of ["harness_spawn_agent", "harness_resolve_agent"]) {
      await expect(backend.invoke(command, request)).rejects.toThrow("This agent isn't on this computer's list. Add it in Settings → More agents.");
    }
  } finally {
    setAddedAgents([]);
    vi.unstubAllEnvs();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("masks a key given to an added agent in its command or its settings", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-arguments-"));
  const file = join(directory, "example.cjs");
  writeFileSync(file, `
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { said: [...process.argv.slice(2), process.env.SAMPLE_API_KEY, process.env.MODEL] } }));
    process.stdin.once("data", () => process.exit(0));
  `, { mode: 0o700 });
  const backend = new HostChildBackend({}, directory);
  const lines: string[] = [];
  await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  setAddedAgents([{
    ...example, command: file, env: [], vars: { SAMPLE_API_KEY: "sample-in-settings", MODEL: "example-model" },
    args: ["--api-key", "sample-argument", "--token=sample-inline", "--model", "example-model", "--key", "--verbose"],
  }]);
  try {
    await backend.invoke("harness_spawn_agent", { sessionId: "added", agent: example.id, cwd: directory });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(JSON.parse(lines[0]).result.said).toEqual([
      "--api-key", "[redacted]", "--token=[redacted]", "--model", "example-model", "--key", "--verbose", "[redacted]", "example-model",
    ]);
  } finally {
    setAddedAgents([]);
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("finds a named variable that only the person's shell sets, and hides its value", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-shell-"));
  const file = join(directory, "example.cjs");
  const shell = join(directory, "shell");
  const calls = join(directory, "calls");
  writeFileSync(file, `
    console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [process.env.ONLY_IN_SHELL?.length ?? 0, process.env.ONLY_IN_SHELL ?? "",
      process.env.FROM_ENGINE ?? "", process.env.OTHER_IN_SHELL ?? "none"] }));
    process.stdin.once("data", () => process.exit(0));
  `, { mode: 0o700 });
  writeFileSync(shell, `#!/bin/sh
echo "$@ [$MONOCODE_CLI_CREDENTIAL$OP_SERVICE_ACCOUNT_TOKEN]" >> "${calls}"
echo "Welcome back"
echo "ONLY_IN_SHELL=made-up-shell-key"
echo "FROM_ENGINE=wrong"
echo "OTHER_IN_SHELL=wrong"
`, { mode: 0o700 });
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("FROM_ENGINE", "engine");
  // The engine's own keys stay out of the person's start-up files.
  vi.stubEnv("MONOCODE_CLI_CREDENTIAL", "made-up-one");
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "made-up-two");
  const backend = new HostChildBackend({}, directory);
  const lines: string[] = [];
  await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  const start = async (env: string[]) => {
    setAddedAgents([{ ...example, command: file, args: [], env }]);
    const count = lines.length;
    await backend.invoke("harness_spawn_agent", { sessionId: "added", agent: example.id, cwd: directory });
    await vi.waitFor(() => expect(lines).toHaveLength(count + 1));
    return JSON.parse(lines[count]).result;
  };
  try {
    // Nothing is missing, so the shell isn't started at all.
    expect(await start(["FROM_ENGINE"])).toEqual([0, "", "engine", "none"]);
    expect(existsSync(calls)).toBe(false);
    expect(await start(["ONLY_IN_SHELL", "FROM_ENGINE"])).toEqual([17, "[redacted]", "engine", "none"]);
    expect(readFileSync(calls, "utf8")).toBe("-lic printenv []\n");
  } finally {
    setAddedAgents([]);
    vi.unstubAllEnvs();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("gives DeepSeek's key from the engine's own environment to no other agent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-deepseek-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(file, 'console.log(String("DEEPSEEK_API_KEY" in process.env)); setInterval(() => {}, 1000);');
  vi.stubEnv("DEEPSEEK_API_KEY", "fixture-deepseek");
  const backend = new HostChildBackend({ cursor: file }, directory);
  const lines: string[] = [];
  await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  try {
    await backend.invoke("harness_spawn", { binaryProvider: "cursor", command: file, args: [], cwd: directory, sessionId: "other" });
    await vi.waitFor(() => expect(lines).toEqual(["false"]));
  } finally {
    vi.unstubAllEnvs();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("masks DeepSeek's own key in what it prints", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-deepseek-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(file, 'console.log("key " + process.env.DEEPSEEK_API_KEY); setInterval(() => {}, 1000);');
  const backend = new HostChildBackend({ deepseek: file }, directory, undefined, { deepseek: "fixture-deepseek" });
  const lines: string[] = [];
  await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  try {
    await backend.invoke("harness_spawn", { binaryProvider: "deepseek", command: file, args: [], cwd: directory, sessionId: "ds" });
    await vi.waitFor(() => expect(lines).toEqual(["key [redacted]"]));
  } finally {
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("resolves agy with ACP args for configured and discovered launchers", async () => {
  const fake = resolve("tests/fake-agent/bin");
  vi.stubEnv("MONOCODE_SMOKE", "test");
  vi.stubEnv("MONOCODE_FAKE_AGENTS", fake);
  try {
    for (const binaries of [{}, { antigravity: join(fake, "agy") }]) {
      const backend = new HostChildBackend(binaries);
      try {
        expect(await backend.invoke("harness_resolve_antigravity")).toEqual({
          path: join(fake, "agy"), args: ["acp"],
        });
      } finally {
        await backend.close();
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([true, false, undefined, "true"])("sets effort auto only for an explicit true flag (%s)", async (effortAuto) => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-child-effort-"));
  const file = join(directory, "environment.cjs");
  writeFileSync(file, 'console.log(JSON.stringify(Object.entries(process.env).filter(([key]) => key.toUpperCase() === "MONOCODE_EFFORT_AUTO"))); setInterval(() => {}, 1000);');
  const backend = new HostChildBackend({}, directory, () => ({ MONOCODE_EFFORT_AUTO: "session-inherited", Monocode_Effort_Auto: "mixed-case-inherited" }));
  const lines: string[] = [];
  const unlisten = await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  vi.stubEnv("MONOCODE_EFFORT_AUTO", "parent-inherited");
  try {
    await backend.invoke("harness_spawn", { sessionId: "effort", command: file, args: [], cwd: directory, effortAuto });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(JSON.parse(lines[0])).toEqual(effortAuto === true ? [["MONOCODE_EFFORT_AUTO", "1"]] : []);
    expect(process.env.MONOCODE_EFFORT_AUTO).toBe("parent-inherited");
  } finally {
    vi.unstubAllEnvs();
    unlisten();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["claude", "codex"] as const)("spawns %s using its named login and removes inherited credentials", async (provider) => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-child-account-"));
  const file = join(directory, "environment.cjs");
  addAccount(directory, { id: "work", provider, home: directory });
  const backend = new HostChildBackend({}, directory);
  const lines: string[] = [];
  const unlisten = await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  const credentials = provider === "claude"
    ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]
    : ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"];
  writeFileSync(file, `console.log(JSON.stringify({
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    credentials: ${JSON.stringify(credentials)}.map(key => key in process.env)
  })); setInterval(() => {}, 1000);`);
  for (const key of credentials) {
    vi.stubEnv(key, "inherited-test-secret");
  }
  try {
    const args = { sessionId: "named", command: file, args: [], cwd: directory, binaryProvider: provider };
    await backend.invoke("harness_spawn", { ...args, account: { provider, id: "work" } });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const env = JSON.parse(lines[0]);
    expect(env[provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]).toBe(directory);
    if (provider === "claude") {
      expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(directory);
    }
    expect(env.credentials).toEqual(credentials.map(() => false));
    for (const key of credentials) {
      expect(process.env[key]).toBe("inherited-test-secret");
    }
    await expect(backend.invoke("harness_spawn", { ...args, account: { provider, id: "missing" } }))
      .rejects.toThrow('Unknown account "missing" on this host');
    await expect(backend.invoke("harness_spawn", { ...args, account: { provider: provider === "claude" ? "codex" : "claude", id: "work" } }))
      .rejects.toThrow(/provider/);
  } finally {
    vi.unstubAllEnvs();
    unlisten();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps provider, account and session settings ahead of conflicting secrets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-child-secret-"));
  const file = join(directory, "environment.cjs");
  addAccount(directory, { id: "work", provider: "codex", home: directory });
  const backend = new HostChildBackend({}, directory, () => ({ SESSION_KEY: "session" }), { openrouter: "provider" },
    async () => ({
      env: {
        CODEX_HOME: "ignored", OPENAI_API_KEY: "ignored", OPENROUTER_API_KEY: "ignored",
        SESSION_KEY: "ignored", DEPLOY_KEY: "resolved",
      },
      errors: {},
    }));
  const lines: string[] = [];
  await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  writeFileSync(file, `
    const env = process.env;
    console.log(JSON.stringify([
      env.DEPLOY_KEY === "resolved", env.SESSION_KEY === "session",
      env.CODEX_HOME === ${JSON.stringify(directory)}, !env.OPENAI_API_KEY, !env.OPENROUTER_API_KEY,
      !env.OP_SERVICE_ACCOUNT_TOKEN, !env.MONOCODE_OP_TOKEN_FILE, !env.MONOCODE_OP_BIN,
    ]));
  `);
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "parent-token");
  vi.stubEnv("MONOCODE_OP_TOKEN_FILE", "private-path");
  vi.stubEnv("MONOCODE_OP_BIN", "private-bin");
  try {
    await backend.invoke("harness_spawn", {
      sessionId: "named", command: file, args: [], cwd: directory,
      binaryProvider: "codex", account: { provider: "codex", id: "work" },
    });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(JSON.parse(lines[0])).toEqual(Array(8).fill(true));
  } finally {
    vi.unstubAllEnvs();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("passes each private key only to its own agent, for catalog and session commands", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-provider-env-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(file, 'console.log([process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY].join("|"));');
  const backend = new HostChildBackend({ opencode: file, fx: file, deepseek: file }, directory, undefined, { openrouter: "fixture", deepseek: "ds" });
  const lines: string[] = [];
  const unlisten = await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
  try {
    for (const [binaryProvider, expected] of [["opencode", "fixture|"], ["fx", "|"], ["deepseek", "|ds"]]) {
      const args = { binaryProvider, command: file, cwd: directory };
      const output = await backend.invoke<string>("harness_exec", { ...args, args: ["--version"] });
      expect(output.trim()).toBe(expected);
      await backend.invoke("harness_spawn", { ...args, sessionId: binaryProvider, args: [] });
      // What OpenCode prints is masked, so its key shows as set without showing.
      await vi.waitFor(() => expect(lines).toEqual([expected.replace("fixture", "[redacted]")]));
      lines.length = 0;
      expect("OPENROUTER_API_KEY" in process.env).toBe(false);
      expect("DEEPSEEK_API_KEY" in process.env).toBe(false);
    }
  } finally {
    vi.unstubAllEnvs();
    unlisten();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("masks credentials from the OpenCode child's data folder on stdout and its server port", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-opencode-child-"));
  const file = join(directory, "opencode.cjs");
  const data = join(directory, "data");
  const backend = new HostChildBackend({}, directory, () => ({ XDG_DATA_HOME: data }), { openrouter: "fixture-router" });
  const lines: string[] = [];
  const unlisten = await backend.listen<{ line: string }>("harness-stdout", ({ payload }) => lines.push(payload.line));
  try {
    vi.stubEnv("XDG_DATA_HOME", directory);
    vi.stubEnv("XDG_CONFIG_HOME", directory);
    mkdirSync(join(directory, "opencode"));
    writeFileSync(join(directory, "opencode", "opencode.json"), '{"provider":{"local":{"name":"Home"}}}');
    expect(await backend.invoke("opencode_state")).toMatchObject({ names: { local: "Home" } });
    mkdirSync(join(data, "opencode"), { recursive: true });
    writeFileSync(join(data, "opencode", "auth.json"), JSON.stringify({
      local: { type: "api", key: "fixture-credential" },
      second: { type: "api", key: "x.y" },
      numeric: { type: "api", key: "1" },
    }));
    writeFileSync(file, `
      const path = require("node:path").join(process.env.XDG_DATA_HOME, "opencode", "auth.json");
      const { local, second } = require(path);
      const server = require("node:http").createServer((req, res) => {
        if (req.url === "/denied") {
          res.writeHead(401);
          res.end("abcfixture-credential-next fixture-credential abc abc1 _abc éabc xy");
          return;
        }
        if (req.url === "/rotated") {
          res.end(JSON.stringify({ error: "fixture-credential fixture-credential-next fixture-third fixture-refresh" }));
          return;
        }
        if (req.url === "/ordinary") {
          res.end(JSON.stringify({ text: 'show "error" and "retry" in a snippet' }));
          return;
        }
        const text = [local.key, second.key, process.env.OPENROUTER_API_KEY, "xay"].join(" ");
        res.end(JSON.stringify({ text, providerID: "local-x.y", modelID: "fixture-router-small" }));
      });
      server.listen(Number(process.argv[3].slice(7)), "127.0.0.1", () => {
        console.log("opencode server listening on http://127.0.0.1:" + server.address().port);
        console.log(local.key);
        console.log('[authentication failed for "' + local.key + '": invalid]');
        console.log('["' + local.key + '": 401]');
      });
    `);
    const port = await backend.invoke<number>("harness_free_port");
    await backend.invoke("harness_spawn", {
      sessionId: "opencode", binaryProvider: "opencode", command: file, cwd: directory,
      args: ["serve", `--port=${port}`],
    });
    await vi.waitFor(() => expect(lines).toEqual([
      `opencode server listening on http://127.0.0.1:${port}`, "[redacted]",
      '[authentication failed for "[redacted]": invalid]',
      '["[redacted]": 401]',
    ]));
    const ordinary = JSON.stringify({ text: 'show "error" and "retry" in a snippet' });
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await backend.invoke("harness_http", { url: `http://127.0.0.1:${port}/ordinary`, method: "GET" }))
        .toEqual({ status: 200, body: ordinary });
      expect(await backend.invoke("harness_http", { url: `http://127.0.0.1:${port}/`, method: "GET" })).toEqual({
        status: 200,
        body: '{"text":"[redacted] [redacted] [redacted] xay","providerID":"local-x.y","modelID":"fixture-router-small"}',
      });
      expect(parse.mock.calls.some(([text]) => text === ordinary || text.startsWith('{"text":"fixture-'))).toBe(false);
    } finally {
      parse.mockRestore();
    }
    writeFileSync(join(data, "opencode", "auth.json"), JSON.stringify({
      local: { type: "api", key: "fixture-credential-next" },
      oauth: { type: "oauth", access: "abc", refresh: "xy" },
    }));
    expect(await backend.invoke("harness_http", { url: `http://127.0.0.1:${port}/denied`, method: "GET" }))
      .toEqual({ status: 401, body: "abc[redacted] [redacted] [redacted] abc1 _abc éabc xy" });
    const auth = join(data, "opencode", "auth.json");
    const rotated = () => backend.invoke("harness_http", { url: `http://127.0.0.1:${port}/rotated`, method: "GET" });
    vi.stubEnv("XDG_DATA_HOME", data);
    writeFileSync(auth, JSON.stringify({ oauth: { type: "oauth", access: "fixture-refresh" } }));
    await backend.invoke("opencode_state");
    writeFileSync(auth, JSON.stringify({ local: { type: "api", key: "fixture-third" } }));
    const masked = { status: 200, body: '{"error":"[redacted] [redacted] [redacted] [redacted]"}' };
    expect(await rotated()).toEqual(masked);
    rmSync(auth);
    expect(await rotated()).toEqual(masked);
    writeFileSync(auth, "[]");
    expect(await rotated()).toEqual({ status: 200, body: JSON.stringify({ error: hidden }) });
  } finally {
    vi.unstubAllEnvs();
    unlisten();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reads the keys the app sends, ignoring blank ones", () => {
  expect(parseProviderKeys('{"openrouter":null,"deepseek":" key "}')).toEqual({ deepseek: "key" });
  expect(parseProviderKeys('{"openrouter":"or","deepseek":" "}')).toEqual({ openrouter: "or" });
});

it("resolves every provider and runs only allowed provider commands", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-catalog-test-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(file, "console.log(JSON.stringify(process.argv.slice(2)))");
  const backend = new HostChildBackend(
    Object.fromEntries(REMOTE_PROVIDERS.map((provider) => [provider, file])),
  );
  try {
    for (const provider of REMOTE_PROVIDERS) {
      const resolved = await backend.invoke<{ path: string; args?: string[] }>(
        `harness_resolve_${provider}`,
      );
      expect(resolved.path).toBe(file);
      if (provider === "antigravity")
        expect(resolved.args).toEqual(
          process.platform === "linux" ? ["--uid="] : [],
        );
    }
    const output = await backend.invoke<string>("harness_exec", {
      command: file,
      args: ["models", "--json"],
      binaryProvider: "fx",
      cwd: directory,
    });
    expect(JSON.parse(output)).toEqual(["models", "--json"]);
    const cleanupArgs = [
      "--no-auto-update",
      "sessions",
      "delete",
      "550e8400-e29b-41d4-a716-446655440000",
    ];
    const cleanupOutput = await backend.invoke<string>("harness_exec", {
      command: file,
      args: cleanupArgs,
      binaryProvider: "grok",
      cwd: directory,
    });
    expect(JSON.parse(cleanupOutput)).toEqual(cleanupArgs);
    await expect(
      backend.invoke("harness_exec", {
        command: file,
        args: ["-e", "console.log('unsafe')"],
        binaryProvider: "fx",
      }),
    ).rejects.toThrow("Unsupported headless catalog command");
    for (const args of [
      ["service", "status"],
      ["service", "start"],
      ["service", "get", "password"],
    ]) {
      const serviceOutput = await backend.invoke<string>("harness_exec", {
        command: file,
        args,
        binaryProvider: "opencode",
        cwd: directory,
      });
      expect(JSON.parse(serviceOutput)).toEqual(args);
    }
    for (const [provider, args] of [
      ["fx", ["service", "start"]],
      ["opencode", ["service", "stop"]],
      ["opencode", ["service get", "password"]],
      ["opencode", ["service", "get", "password", "--json"]],
      ["opencode", ["models --json"]],
      ["cursor", cleanupArgs],
      ["grok", ["--no-auto-update", "sessions", "delete", "--all"]],
      ["grok", ["--no-auto-update", "sessions", "delete", "../sessions"]],
      ["grok", [...cleanupArgs, "--all"]],
    ] as const) {
      await expect(
        backend.invoke("harness_exec", {
          command: file,
          args,
          binaryProvider: provider,
        }),
      ).rejects.toThrow("Unsupported headless catalog command");
    }
    writeFileSync(join(directory, "note.txt"), "host-owned transcript");
    expect(
      await backend.invoke("harness_read_text_file", {
        path: join(directory, "note.txt"),
      }),
    ).toBe("host-owned transcript");
    const transcript = "x".repeat(1024 * 1024 + 1);
    writeFileSync(join(directory, "large-transcript.txt"), transcript);
    expect(
      await backend.invoke("harness_read_text_file", {
        path: join(directory, "large-transcript.txt"),
      }),
    ).toBe(transcript);
  } finally {
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("bridges OpenCode HTTP and event streams on loopback", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/event") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write('data: {"type":"ready"}\n\n');
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"ok":true}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No server address");
  const backend = new HostChildBackend();
  const events: string[] = [];
  const unlisten = await backend.listen<{ data: string }>(
    "harness-sse",
    ({ payload }) => events.push(payload.data),
  );
  try {
    const base = `http://127.0.0.1:${address.port}`;
    expect(
      await backend.invoke("harness_http", { url: base, method: "GET" }),
    ).toEqual({ status: 200, body: '{"ok":true}' });
    await backend.invoke("harness_sse_open", {
      sessionId: "fixture",
      url: `${base}/event`,
    });
    await vi.waitFor(() => expect(events).toEqual(['{"type":"ready"}']));
    await backend.invoke("harness_sse_close", { sessionId: "fixture" });
    await expect(
      backend.invoke("harness_http", {
        url: "https://example.com/",
        method: "GET",
      }),
    ).rejects.toThrow("localhost");
  } finally {
    unlisten();
    await backend.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("refreshes v2 credentials only for errors and delivers masked frames in order", async () => {
  const key = 'long"\\key';
  const frame = {
    providerID: key, sessionID: "abc", messageID: "abc", partID: "abc", _tag: "abc",
    error: { status: { abc: [key, "abc east"] }, responseBody: JSON.stringify([key]) },
  };
  const clean = '{ "error": null, "text": "abc" }';
  const unchanged = '{ "error": {"providerID":"abc", "abc": 1} }';
  const ordinary = [
    '{"type":"ready"}', clean, '{"error":false,"note":"retry"}', '{"error":[],"text":"error"}',
    JSON.stringify({ text: 'code with "error": {"type":"retry"}' }),
  ];
  const retry = { type: "session.status", properties: { status: { type: "retry", message: "rotated" } } };
  const rotated = [{ error: [key, "rotated", "third-key"].join(" ") }];
  const failed = {
    sessionID: "s", text: "ok", other: "rotated fixture-partial fixture-router",
    error: { name: "APIError", code: "AUTH", message: "private" },
    data: [{ type: "error", id: "i", detail: ["private"] }, retry],
  };
  const requests: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/api/event") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const item of [
        ...ordinary, JSON.stringify(frame).replace('"error":', '"error":\n '), clean,
        JSON.stringify(retry), JSON.stringify(rotated), unchanged, JSON.stringify(failed), 'broken "retry"',
        "[".repeat(10_000) + JSON.stringify(retry) + "]".repeat(10_000), clean,
      ]) {
        response.write(`data: ${item.replaceAll("\n", "\ndata: ")}\n\n`);
      }
      response.end();
      return;
    }
    requests.push(`${request.url} ${request.headers.authorization}`);
    if (requests.length === 5) {
      response.end(JSON.stringify({ data: [{}, { value: { key: "fixture-partial" } }] }));
      return;
    }
    if (requests.length > 5) {
      response.writeHead(503);
    }
    const value = { key: [key, "rotated", "third-key"][requests.length - 1] ?? key, access: "abc", metadata: { region: "east" } };
    response.end(JSON.stringify({ data: [{ value }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const backend = new HostChildBackend({}, undefined, undefined, { openrouter: "fixture-router" });
  const events: string[] = [];
  const unlisten = await backend.listen<{ data: string }>("harness-sse", ({ payload }) => events.push(payload.data));
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("No server address");
    }
    await backend.invoke("harness_sse_open", {
      sessionId: "fixture", url: `http://127.0.0.1:${address.port}/api/event`,
      headers: { Authorization: "Bearer fixture" },
    });
    await vi.waitFor(() => expect(events).toHaveLength(ordinary.length + 9));
    expect(requests).toEqual(Array(7).fill("/api/credential Bearer fixture"));
    expect(events).toEqual([
      ...ordinary,
      JSON.stringify({
        ...frame, error: { status: { abc: ["[redacted]", "[redacted] east"] }, responseBody: '["[redacted]"]' },
      }),
      clean,
      JSON.stringify({ type: "session.status", properties: { status: { type: "retry", message: "[redacted]" } } }),
      '[{"error":"[redacted] [redacted] [redacted]"}]', unchanged,
      JSON.stringify({
        ...failed, other: "[redacted] [redacted] [redacted]", error: { ...failed.error, message: hidden },
        data: [{ type: "error", id: "i", detail: [hidden] },
          { type: "session.status", properties: { status: { type: "retry", message: hidden } } }],
      }),
      hidden, hidden, clean,
    ]);
  } finally {
    unlisten();
    await backend.close();
    server.close();
  }
});

it("hides every HTTP failure detail when credentials are unknown and leaves fine replies untouched", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-bad-auth-"));
  const backend = new HostChildBackend();
  const fine = ' { "text": "retry", "error": null } ';
  const failure = { id: "i", name: "APIError", code: "AUTH", type: "failure", text: "private", data: ["private", 2] };
  const get = () => backend.invoke("harness_http", { url: "http://127.0.0.1:47600/path", method: "GET" });
  vi.stubEnv("XDG_DATA_HOME", directory);
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response("missing auth", { status: 401 }))
    .mockResolvedValueOnce(new Response(fine))
    .mockResolvedValueOnce(new Response(JSON.stringify(failure), { status: 400 }))
    .mockResolvedValueOnce(new Response("private", { status: 500 }))
    .mockResolvedValueOnce(new Response('{"type":"error","message":"private"}')));
  try {
    expect(await get()).toEqual({ status: 401, body: "missing auth" });
    mkdirSync(join(directory, "opencode"));
    writeFileSync(join(directory, "opencode", "auth.json"), "{");
    expect(await get()).toEqual({ status: 200, body: fine });
    expect(await get()).toEqual({ status: 400, body: JSON.stringify({ ...failure, text: hidden, data: [hidden, 2] }) });
    expect(await get()).toEqual({ status: 500, body: hidden });
    expect(await get()).toEqual({ status: 200, body: JSON.stringify({ type: "error", message: hidden }) });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await backend.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("runs the resolved Claude version fallback in headless mode", async () => {
  const backend = new HostChildBackend({ claude: process.execPath });
  try {
    const version = await backend.invoke<string>("harness_exec", {
      command: process.execPath,
      args: ["--version"],
      binaryProvider: "claude",
      cwd: process.cwd(),
    });
    expect(version.trim()).toBe(process.version);
    await expect(
      backend.invoke("harness_exec", {
        command: process.execPath,
        args: ["-e", "console.log('unsafe')"],
        binaryProvider: "claude",
      }),
    ).rejects.toThrow("Unsupported headless catalog command");
  } finally {
    await backend.close();
  }
});

it.each([false, true])("stops a provider tree (ignores SIGTERM: %s)", async (stubborn) => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-provider-tree-"));
  const file = join(directory, "provider.cjs");
  writeFileSync(
    file,
    `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', ${JSON.stringify(`${stubborn ? "process.on('SIGTERM', () => {});" : ""} console.log('ready'); setInterval(() => {}, 1000)`)}], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.once('data', () => console.log(JSON.stringify({ child: child.pid })));
setInterval(() => {}, 1000);
`,
  );
  const backend = new HostChildBackend();
  let descendant: number | undefined;
  const stopListening = await backend.listen<{ line: string }>(
    "harness-stdout",
    ({ payload }) => {
      descendant = JSON.parse(payload.line).child;
    },
  );
  try {
    await backend.invoke("harness_spawn", {
      sessionId: "tree",
      command: file,
      args: [],
      cwd: directory,
    });
    await vi.waitFor(() => expect(descendant).toBeTruthy());
    await backend.kill("tree");
    await vi.waitFor(
      () => expect(() => process.kill(descendant!, 0)).toThrow(),
      { timeout: 5000 },
    );
  } finally {
    stopListening();
    await backend.close();
    if (descendant) {
      try {
        process.kill(descendant, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

it.skipIf(process.platform === "win32")("reports 137 when SIGKILL ends the provider", async () => {
  const guard = spawn(process.execPath, [
    resolve("build/host/provider-guard.mjs"), process.execPath, "-e",
    'process.kill(process.pid, "SIGKILL")',
  ], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  try {
    const code = await new Promise((resolve, reject) => {
      guard.once("error", reject);
      guard.once("close", resolve);
    });
    expect(code).toBe(137);
  } finally {
    guard.stdio[3]?.destroy();
    guard.kill("SIGKILL");
  }
});

it("ends a provider that crashed, though something it started still holds its output", async () => {
  const provider = `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { stdio: ["ignore", "inherit", "inherit"] });
    process.stdout.write("last words " + child.pid + "\\n", () => process.exit(3));`;
  const guard = spawn(process.execPath, [resolve("build/host/provider-guard.mjs"), process.execPath, "-e", provider], {
    stdio: ["pipe", "pipe", "ignore", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let said = "";
  let code: number | null | undefined;
  guard.stdout!.on("data", (data) => { said += data; });
  guard.once("close", (value) => { code = value; });
  try {
    await vi.waitFor(() => expect(code).toBe(3), { timeout: 8_000 });
    const left = Number(/last words (\d+)/.exec(said)?.[1]);
    expect(left).toBeGreaterThan(0);
    if (process.platform !== "win32") {
      expect(() => process.kill(left, 0)).toThrow();
    }
  } finally {
    guard.stdio[3]?.destroy();
    guard.kill("SIGKILL");
  }
}, 10_000);

it("stops a provider tree when its host pipe closes unexpectedly", async () => {
  const directory = mkdtempSync(join(tmpdir(), "monocode-provider-crash-"));
  const treeFile = join(directory, "tree.json");
  const providerFile = join(directory, "provider.cjs");
  writeFileSync(
    providerFile,
    `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(treeFile)}, JSON.stringify({ provider: process.pid, descendant: descendant.pid }));
setInterval(() => {}, 1000);
`,
  );
  const guard = spawn(
    process.execPath,
    [resolve("build/host/provider-guard.mjs"), process.execPath, providerFile],
    {
      cwd: directory,
      stdio: ["pipe", "ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );
  let guardClosed = false;
  guard.once("close", () => {
    guardClosed = true;
  });
  let tree: { provider: number; descendant: number } | undefined;
  try {
    await vi.waitFor(() => expect(existsSync(treeFile)).toBe(true));
    tree = JSON.parse(readFileSync(treeFile, "utf8"));
    guard.stdio[3]?.destroy();
    await vi.waitFor(
      () => {
        expect(() => process.kill(tree!.provider, 0)).toThrow();
        expect(() => process.kill(tree!.descendant, 0)).toThrow();
      },
      { timeout: 5_000 },
    );
    // The guard's cwd keeps this directory locked on Windows until it exits.
    await vi.waitFor(() => expect(guardClosed).toBe(true), { timeout: 5_000 });
  } finally {
    guard.stdio[3]?.destroy();
    guard.kill("SIGKILL");
    for (const pid of [tree?.provider, tree?.descendant]) {
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
    }
    await vi.waitFor(() => expect(guardClosed).toBe(true), { timeout: 5_000 });
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 10_000);
