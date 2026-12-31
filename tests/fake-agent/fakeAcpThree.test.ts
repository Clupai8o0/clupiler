// The fake stands in for fx, Hermes Agent and DeepSeek in the real app: this is their wire contract.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEEPSEEK_ACP_ARGS,
  deepseekConfigOptions,
  deepseekSessionId,
  modelsFromDeepSeekSession,
} from "../../src/integrations/harness/providers/deepseek/deepseekProtocol";
import {
  eventsFromAcpUpdate as fxEvents,
  modelFromFxStatusOutput,
  modelsFromFxOutput,
  readConfigOptions,
  sessionIdFromResult,
} from "../../src/integrations/harness/providers/fx/fxProtocol";
import { eventsFromAcpUpdate as grokEvents } from "../../src/integrations/harness/providers/grok/grokProtocol";
import {
  hermesCurrentModelId,
  hermesSessionId,
  modelsFromHermesSession,
} from "../../src/integrations/harness/providers/hermes/hermesProtocol";

type Flavor = "fx" | "hermes" | "deepseek";
type Frame = Record<string, any>;

const BIN: Record<Flavor, string> = {
  fx: fileURLToPath(new URL("./bin/fx", import.meta.url)),
  hermes: fileURLToPath(new URL("./bin/hermes", import.meta.url)),
  deepseek: fileURLToPath(new URL("./bin/dsh", import.meta.url)),
};
const ARGS: Record<Flavor, string[]> = {
  fx: ["acp", "--model", "fake/fake-model"],
  hermes: ["acp"],
  deepseek: DEEPSEEK_ACP_ARGS,
};
const INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "monocode", version: "0.1.0" },
};

const children: ChildProcessWithoutNullStreams[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  }));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sandbox() {
  const cwd = await mkdtemp(join(tmpdir(), "monocode-fake-acp3-"));
  directories.push(cwd);
  return { cwd, home: join(cwd, "home") };
}

async function cli(flavor: Flavor, args: string[]) {
  const box = await sandbox();
  return spawnSync(BIN[flavor], args, {
    cwd: box.cwd,
    env: { ...process.env, FAKE_AGENT_HOME: box.home },
    encoding: "utf8",
    timeout: 5000,
  });
}

async function launch(flavor: Flavor, env: Record<string, string> = {}) {
  const box = await sandbox();
  const child = spawn(BIN[flavor], ARGS[flavor], {
    cwd: box.cwd,
    env: { ...process.env, FAKE_AGENT_HOME: box.home, FAKE_AGENT_SPEED: "0.05", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const frames: Frame[] = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      frames.push(JSON.parse(line));
    } catch {
      frames.push({ invalid: line });
    }
  });
  let nextId = 0;
  const write = (frame: Frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  async function wait<T>(get: () => T | undefined | false, timeout = 3000): Promise<T> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = get();
      if (found !== undefined && found !== false) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out (${flavor}): ${JSON.stringify(frames)}; stderr=${stderr}`);
  }
  const answer = (id: number) => frames.find((frame) => frame.id === id && !frame.method);
  /** Sends a request and returns its id without waiting. */
  function ask(method: string, params: Frame = {}) {
    const id = ++nextId;
    write({ id, method, params });
    return id;
  }
  async function rpc(method: string, params: Frame = {}) {
    const id = ask(method, params);
    return wait(() => answer(id));
  }
  const notify = (method: string, params: Frame = {}) => write({ method, params });
  const updates = () => frames.filter((frame) => frame.method === "session/update").map((frame) => frame.params);
  const text = (events: (params: unknown) => { type: string; text?: string }[]) =>
    updates().flatMap(events).flatMap((event) => event.type === "message.delta" ? [event.text] : []).join("");
  return { child, cwd: box.cwd, frames, ask, rpc, notify, wait, answer, updates, text };
}

const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: "text", text }] });

describe("fake fx, Hermes and DeepSeek: what the app runs before a chat", () => {
  it.each([
    ["fx", /fake-fx 0\.0\.1/],
    ["hermes", /hermes.*0\.0\.1/i],
    ["deepseek", /0\.0\.1/],
  ] as const)("%s --version prints a version the app accepts", async (flavor, shape) => {
    const done = await cli(flavor, ["--version"]);
    expect(done.status).toBe(0);
    expect(done.stdout).toMatch(shape);
  });

  it("carries the marks the app looks for in the files themselves", async () => {
    // The app reads the configured file, not the script it starts.
    expect(await readFile(BIN.fx, "utf8")).toMatch(/vercel-labs\/fx|fx acp/);
    expect((await readFile(BIN.deepseek, "utf8")).slice(0, 16 * 1024)).toContain("@deepseek-ai/dsh");
  });

  it("lists fx models and its current model as JSON the app can read", async () => {
    const listed = await cli("fx", ["models", "--json"]);
    expect(listed.status).toBe(0);
    expect(() => JSON.parse(listed.stdout)).not.toThrow();
    expect(modelsFromFxOutput(listed.stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "fx:fake/fake-model", name: "Fake fx" })]),
    );
    const status = await cli("fx", ["status", "--json"]);
    expect(status.status).toBe(0);
    expect(modelFromFxStatusOutput(status.stdout)).toMatchObject({ id: "fx:fake/fake-model" });
  });
});

describe("fake fx over ACP", () => {
  it("opens a chat, takes the model, settings and mode, and answers a message", async () => {
    const fx = await launch("fx");
    expect((await fx.rpc("initialize", INITIALIZE)).result).toBeTruthy();
    const opened = (await fx.rpc("session/new", { cwd: fx.cwd, mcpServers: [] })).result;
    const sessionId = sessionIdFromResult(opened)!;
    expect(sessionId).toBeTruthy();
    const model = readConfigOptions((opened as { configOptions?: unknown }).configOptions).find((option) => option.id === "model");
    expect(model).toBeTruthy();
    expect((await fx.rpc("session/set_config_option", { sessionId, configId: "model", value: "fake/fake-model" })).error)
      .toBeUndefined();
    expect((await fx.rpc("session/set_mode", { sessionId, modeId: "code" })).error).toBeUndefined();
    expect((await fx.rpc("session/set_mode", { sessionId, modeId: "ask" })).error).toBeUndefined();
    const done = await fx.rpc("session/prompt", prompt(sessionId, "hello"));
    expect(done.error).toBeUndefined();
    expect(fx.text(fxEvents)).toContain("Fake fx reply.");
    expect(fx.text(fxEvents)).toContain("You said: hello");
  });

  it("resumes a chat by its id alone, and loads it with the folder", async () => {
    const fx = await launch("fx");
    await fx.rpc("initialize", INITIALIZE);
    const resumed = await fx.rpc("session/resume", { sessionId: "ses-earlier" });
    expect(resumed.error).toBeUndefined();
    const loaded = await fx.rpc("session/load", { sessionId: "ses-earlier", cwd: fx.cwd, mcpServers: [] });
    expect(loaded.error).toBeUndefined();
    const done = await fx.rpc("session/prompt", prompt("ses-earlier", "[[fake:say text=\"back\"]]"));
    expect(done.error).toBeUndefined();
    expect(fx.text(fxEvents)).toBe("back");
  });

  it("takes the next message right after a cancel, even when the old one never answers", async () => {
    // fx sends its cancel and moves on without waiting for the old message's answer.
    const fx = await launch("fx");
    await fx.rpc("initialize", INITIALIZE);
    const sessionId = sessionIdFromResult((await fx.rpc("session/new", { cwd: fx.cwd, mcpServers: [] })).result)!;
    const deaf = fx.ask("session/prompt", prompt(sessionId, "[[fake:deaf]]"));
    await fx.wait(() => fx.text(fxEvents).includes("Waiting for interrupt."));
    fx.notify("session/cancel", { sessionId });
    const next = await fx.rpc("session/prompt", prompt(sessionId, "[[fake:say text=\"after the cancel\"]]"));
    expect(next.error).toBeUndefined();
    expect(fx.text(fxEvents)).toContain("after the cancel");
    expect(fx.answer(deaf)).toBeUndefined();
  });

  it("reports a usage limit as an error reply with limit wording", async () => {
    const fx = await launch("fx");
    await fx.rpc("initialize", INITIALIZE);
    const sessionId = sessionIdFromResult((await fx.rpc("session/new", { cwd: fx.cwd, mcpServers: [] })).result)!;
    const done = await fx.rpc("session/prompt", prompt(sessionId, "[[fake:limit]]"));
    expect(String(done.error?.message)).toMatch(/usage limit|quota/i);
  });
});

describe("fake Hermes over ACP", () => {
  it("offers its models when a chat opens, and takes a model and a mode", async () => {
    const hermes = await launch("hermes");
    await hermes.rpc("initialize", INITIALIZE);
    const opened = (await hermes.rpc("session/new", { cwd: hermes.cwd, mcpServers: [] })).result;
    const sessionId = hermesSessionId(opened)!;
    expect(sessionId).toBeTruthy();
    expect(hermesCurrentModelId(opened)).toBe("fake-model");
    expect(modelsFromHermesSession(opened)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "hermes:fake-model", name: "Fake Hermes" })]),
    );
    expect((await hermes.rpc("session/set_model", { sessionId, modelId: "fake-model" })).error).toBeUndefined();
    for (const modeId of ["default", "accept_edits", "dont_ask"]) {
      expect((await hermes.rpc("session/set_mode", { sessionId, modeId })).error).toBeUndefined();
    }
    const done = await hermes.rpc("session/prompt", prompt(sessionId, "hello"));
    expect(done.error).toBeUndefined();
    expect(hermes.text(grokEvents)).toContain("Fake hermes reply.");
    const loaded = await hermes.rpc("session/load", { sessionId, cwd: hermes.cwd, mcpServers: [] });
    expect(loaded.error).toBeUndefined();
    expect(hermesCurrentModelId(loaded.result)).toBe("fake-model");
  });

  it("takes a second message mid-turn as a steer: answered at once, and the first keeps running", async () => {
    const hermes = await launch("hermes");
    await hermes.rpc("initialize", INITIALIZE);
    const sessionId = hermesSessionId((await hermes.rpc("session/new", { cwd: hermes.cwd, mcpServers: [] })).result)!;
    const first = hermes.ask("session/prompt", prompt(sessionId, "[[fake:long secs=20]] first"));
    await hermes.wait(() => hermes.text(grokEvents).includes("Streaming step 1."));
    const steer = await hermes.rpc("session/prompt", prompt(sessionId, "also do this"));
    expect(steer.error).toBeUndefined();
    expect(hermes.answer(first)).toBeUndefined();
    // The running turn shows it took the steer.
    await hermes.wait(() => hermes.text(grokEvents).includes("Steer received: also do this"));
    await hermes.wait(() => hermes.answer(first), 5000);
    expect(hermes.answer(first)!.error).toBeUndefined();
    expect(hermes.text(grokEvents)).toContain("Long stream completed.");
  });

  it("takes the next message right after a cancel, even when the old one never answers", async () => {
    const hermes = await launch("hermes");
    await hermes.rpc("initialize", INITIALIZE);
    const sessionId = hermesSessionId((await hermes.rpc("session/new", { cwd: hermes.cwd, mcpServers: [] })).result)!;
    const deaf = hermes.ask("session/prompt", prompt(sessionId, "[[fake:deaf]]"));
    await hermes.wait(() => hermes.text(grokEvents).includes("Waiting for interrupt."));
    hermes.notify("session/cancel", { sessionId });
    const next = await hermes.rpc("session/prompt", prompt(sessionId, "[[fake:say text=\"after the cancel\"]]"));
    expect(next.error).toBeUndefined();
    expect(hermes.text(grokEvents)).toContain("after the cancel");
    expect(hermes.answer(deaf)).toBeUndefined();
  });
});

describe("fake DeepSeek over ACP", () => {
  it("offers its models and effort as settings, and answers each change with the settings", async () => {
    const dsh = await launch("deepseek");
    await dsh.rpc("initialize", INITIALIZE);
    const opened = (await dsh.rpc("session/new", { cwd: dsh.cwd, mcpServers: [] })).result;
    const sessionId = deepseekSessionId(opened)!;
    expect(sessionId).toBeTruthy();
    expect(modelsFromDeepSeekSession(opened).map((model) => model.id)).toEqual(expect.arrayContaining([
      "deepseek:deepseek-official/deepseek-flash",
      "deepseek:deepseek-official/deepseek-v4-pro",
    ]));
    const options = deepseekConfigOptions(opened);
    expect(options.map((option) => option.id)).toEqual(expect.arrayContaining(["model", "reasoning_effort"]));
    const raw = (opened.configOptions as Frame[]).find((option) => option.id === "reasoning_effort")!;
    expect(JSON.stringify(raw)).toMatch(/"off".*"low".*"high".*"max"/s);
    const effort = await dsh.rpc("session/set_config_option", { sessionId, configId: "reasoning_effort", value: "max" });
    expect(effort.error).toBeUndefined();
    expect(deepseekConfigOptions(effort.result).map((option) => option.id)).toContain("model");
    const done = await dsh.rpc("session/prompt", prompt(sessionId, "hello"));
    expect(done.result).toMatchObject({ stopReason: "end_turn" });
    expect(dsh.text(grokEvents)).toContain("Fake deepseek reply.");
  });

  it("resumes a chat with its folder, and answers a cancelled message as cancelled", async () => {
    const dsh = await launch("deepseek");
    await dsh.rpc("initialize", INITIALIZE);
    const resumed = await dsh.rpc("session/resume", { sessionId: "ses-earlier", cwd: dsh.cwd, mcpServers: [] });
    expect(resumed.error).toBeUndefined();
    expect(deepseekConfigOptions(resumed.result).map((option) => option.id)).toContain("model");
    const hang = dsh.ask("session/prompt", prompt("ses-earlier", "[[fake:hang]]"));
    await dsh.wait(() => dsh.text(grokEvents).includes("Waiting for interrupt."));
    dsh.notify("session/cancel", { sessionId: "ses-earlier" });
    const cancelled = await dsh.wait(() => dsh.answer(hang));
    expect(cancelled.result).toMatchObject({ stopReason: "cancelled" });
    const next = await dsh.rpc("session/prompt", prompt("ses-earlier", "[[fake:say text=\"next\"]]"));
    expect(next.result).toMatchObject({ stopReason: "end_turn" });
  });

  it("keeps a deaf message open after a cancel, so the app has to kill it", async () => {
    const dsh = await launch("deepseek");
    await dsh.rpc("initialize", INITIALIZE);
    const sessionId = deepseekSessionId((await dsh.rpc("session/new", { cwd: dsh.cwd, mcpServers: [] })).result)!;
    const deaf = dsh.ask("session/prompt", prompt(sessionId, "[[fake:deaf]]"));
    await dsh.wait(() => dsh.text(grokEvents).includes("Waiting for interrupt."));
    dsh.notify("session/cancel", { sessionId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(dsh.answer(deaf)).toBeUndefined();
    expect(dsh.child.exitCode).toBeNull();
  });
});
