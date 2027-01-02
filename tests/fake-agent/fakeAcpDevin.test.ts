// The fake stands in for Devin in the real app: this is its wire contract.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  devinApiKeyFromCredentials,
  devinAuthMethodId,
  devinAuthenticateParams,
  devinCredentialsPathFromStatus,
  devinEventsFromUpdate,
  devinModelChoices,
  devinSessionMissing,
} from "../../src/integrations/harness/providers/devin/devinProtocol";

type Frame = Record<string, any>;

const BIN = fileURLToPath(new URL("./bin/devin", import.meta.url));
const FAKE_KEY = "fake-devin-key";
const INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    session: { configOptions: { boolean: {} } },
  },
  clientInfo: { name: "monocode", version: "0.1.0" },
  _meta: { "cognition.ai/subagentSupport": true },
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
  const cwd = await mkdtemp(join(tmpdir(), "monocode-fake-devin-"));
  directories.push(cwd);
  return { cwd, home: join(cwd, "home") };
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const box = await sandbox();
  const done = spawnSync(BIN, args, {
    cwd: box.cwd,
    env: { ...process.env, FAKE_AGENT_HOME: box.home, ...env },
    encoding: "utf8",
    timeout: 5000,
  });
  return { ...box, done };
}

async function launch(env: Record<string, string> = {}, args: string[] = ["acp"]) {
  const box = await sandbox();
  const child = spawn(BIN, args, {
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
    throw new Error(`Timed out (devin): ${JSON.stringify(frames)}; stderr=${stderr}`);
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
  const text = () =>
    updates().flatMap(devinEventsFromUpdate).flatMap((event) => event.type === "message.delta" ? [event.text] : []).join("");
  /** Opens a chat the way the app does: initialize, authenticate, session/new. */
  async function open() {
    const init = (await rpc("initialize", INITIALIZE)).result;
    await rpc("authenticate", devinAuthenticateParams(devinAuthMethodId(init), FAKE_KEY));
    const opened = (await rpc("session/new", { cwd: box.cwd, mcpServers: [] })).result;
    return { opened, sessionId: String(opened.sessionId) };
  }
  return { child, cwd: box.cwd, home: box.home, frames, ask, rpc, notify, wait, answer, updates, text, open };
}

const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: "text", text }] });

describe("fake Devin: what the app runs before a chat", () => {
  it("prints a version the app accepts", async () => {
    const { done } = await cli(["--version"]);
    expect(done.status).toBe(0);
    expect(done.stdout).toMatch(/devin/i);
    expect(done.stdout).toMatch(/\b0\.0\.1\b/);
  });

  it("answers `auth status` with a made-up login file, so this Mac's real one is never read", async () => {
    // The app reads the reported file first and sends its key in `authenticate`.
    const { done, home } = await cli(["auth", "status"]);
    expect(done.status).toBe(0);
    const path = devinCredentialsPathFromStatus(done.stdout);
    expect(path).toBeTruthy();
    expect(path!.startsWith(home)).toBe(true);
    expect(path!.startsWith(join(homedir(), ".config"))).toBe(false);
    expect(path!.startsWith(join(homedir(), ".local"))).toBe(false);
    expect(devinApiKeyFromCredentials(await readFile(path!, "utf8"))).toBe(FAKE_KEY);
    // Nothing else about the machine is printed.
    expect(done.stdout).not.toContain(homedir() + "/.");
  });
});

describe("fake Devin over ACP", () => {
  it("offers Devin's sign-in method and takes a key", async () => {
    const devin = await launch();
    const init = (await devin.rpc("initialize", INITIALIZE)).result;
    expect(devinAuthMethodId(init)).toBe("devin-browser");
    expect(init.authMethods).toEqual([expect.objectContaining({ id: "devin-browser" })]);
    const signedIn = await devin.rpc("authenticate", devinAuthenticateParams("devin-browser", FAKE_KEY));
    expect(signedIn.error).toBeUndefined();
    const noKey = await devin.rpc("authenticate", devinAuthenticateParams("devin-browser", null));
    expect(noKey.error).toBeUndefined();
  });

  it("never writes the key it was given to its log", async () => {
    const box = await sandbox();
    const log = join(box.cwd, "fake.log");
    await writeFile(log, "");
    const devin = await launch({ FAKE_AGENT_LOG: log });
    const init = (await devin.rpc("initialize", INITIALIZE)).result;
    const secret = "real-looking-key-4f9a2c";
    await devin.rpc("authenticate", devinAuthenticateParams(devinAuthMethodId(init), secret));
    const { sessionId } = { sessionId: String((await devin.rpc("session/new", { cwd: devin.cwd, mcpServers: [] })).result.sessionId) };
    await devin.rpc("session/prompt", prompt(sessionId, "hello"));
    const logged = await readFile(log, "utf8");
    // The log is in use: it has the other frames.
    expect(logged).toContain("session/new");
    expect(logged).toContain("authenticate");
    expect(logged).not.toContain(secret);
  });

  it("opens a chat, takes the model and each mode, and answers a message", async () => {
    const devin = await launch();
    const { opened, sessionId } = await devin.open();
    expect(sessionId).toBeTruthy();
    expect(devinModelChoices(opened)).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "fake-model", label: "Fake Devin" })]),
    );
    const model = await devin.rpc("session/set_config_option", { sessionId, configId: "model", value: "fake-model" });
    expect(model.error).toBeUndefined();
    expect(devinModelChoices(model.result).map((choice) => choice.value)).toContain("fake-model");
    for (const modeId of ["plan", "bypass", "smart", "accept-edits"]) {
      expect((await devin.rpc("session/set_mode", { sessionId, modeId })).error).toBeUndefined();
    }
    const done = await devin.rpc("session/prompt", prompt(sessionId, "hello"));
    expect(done.result).toMatchObject({ stopReason: "end_turn" });
    expect(devin.text()).toContain("Fake devin reply.");
    expect(devin.text()).toContain("You said: hello");
  });

  it("starts with a config file in front of `acp`, as Supervised chats do", async () => {
    const box = await sandbox();
    const config = join(box.cwd, "supervised.json");
    await writeFile(config, JSON.stringify({ permissions: { ask: ["Write(**)"] } }));
    const devin = await launch({}, ["--config", config, "acp"]);
    const { sessionId } = await devin.open();
    const done = await devin.rpc("session/prompt", prompt(sessionId, "[[fake:say text=\"supervised\"]]"));
    expect(done.result).toMatchObject({ stopReason: "end_turn" });
    expect(devin.text()).toBe("supervised");
  });

  it("loads an earlier chat by id and folder, with nothing replayed", async () => {
    const devin = await launch();
    const init = (await devin.rpc("initialize", INITIALIZE)).result;
    await devin.rpc("authenticate", devinAuthenticateParams(devinAuthMethodId(init), FAKE_KEY));
    const loaded = await devin.rpc("session/load", { sessionId: "ses-earlier", cwd: devin.cwd, mcpServers: [] });
    expect(loaded.error).toBeUndefined();
    expect(devinModelChoices(loaded.result).map((choice) => choice.value)).toContain("fake-model");
    const done = await devin.rpc("session/prompt", prompt("ses-earlier", "[[fake:say text=\"back\"]]"));
    expect(done.result).toMatchObject({ stopReason: "end_turn" });
    expect(devin.text()).toBe("back");
  });

  it("says a chat it was told to forget is not found, in words the app reads as gone", async () => {
    // `FAKE_DEVIN_MISSING` names chat ids the fake no longer has.
    const devin = await launch({ FAKE_DEVIN_MISSING: "ses-gone" });
    const init = (await devin.rpc("initialize", INITIALIZE)).result;
    await devin.rpc("authenticate", devinAuthenticateParams(devinAuthMethodId(init), FAKE_KEY));
    const gone = await devin.rpc("session/load", { sessionId: "ses-gone", cwd: devin.cwd, mcpServers: [] });
    expect(gone.error).toBeTruthy();
    expect(devinSessionMissing(new Error(String(gone.error.message)))).toBe(true);
    const fresh = await devin.rpc("session/new", { cwd: devin.cwd, mcpServers: [] });
    expect(fresh.error).toBeUndefined();
  });

  it("takes the next message right after a cancel, even when the old one never answers", async () => {
    // Devin's adapter sends its cancel and moves on without waiting for the old message's answer.
    const devin = await launch();
    const { sessionId } = await devin.open();
    const deaf = devin.ask("session/prompt", prompt(sessionId, "[[fake:deaf]]"));
    await devin.wait(() => devin.text().includes("Waiting for interrupt."));
    devin.notify("session/cancel", { sessionId });
    const next = await devin.rpc("session/prompt", prompt(sessionId, "[[fake:say text=\"after the cancel\"]]"));
    expect(next.error).toBeUndefined();
    expect(devin.text()).toContain("after the cancel");
    expect(devin.answer(deaf)).toBeUndefined();
  });

  it("stops a memory hold when its session is deleted", async () => {
    const devin = await launch();
    const { sessionId } = await devin.open();
    const turn = devin.ask("session/prompt", prompt(sessionId, "[[fake:memory mb=1]]"));
    await devin.wait(() => devin.text().includes("Holding 1 MB"));
    await devin.rpc("session/delete", { sessionId });
    const cancelled = await devin.wait(() => devin.answer(turn));
    expect(cancelled.result.stopReason).toBe("cancelled");
    expect(devin.text()).not.toContain("Memory released");
  });

  it("answers a cancelled message that listens as cancelled", async () => {
    const devin = await launch();
    const { sessionId } = await devin.open();
    const hang = devin.ask("session/prompt", prompt(sessionId, "[[fake:hang]]"));
    await devin.wait(() => devin.text().includes("Waiting for interrupt."));
    devin.notify("session/cancel", { sessionId });
    const cancelled = await devin.wait(() => devin.answer(hang));
    expect(cancelled.error).toBeUndefined();
    expect(cancelled.result).toMatchObject({ stopReason: "cancelled" });
  });

  it("reports a usage limit as an error reply with limit wording", async () => {
    const devin = await launch();
    const { sessionId } = await devin.open();
    const done = await devin.rpc("session/prompt", prompt(sessionId, "[[fake:limit]]"));
    expect(String(done.error?.message)).toMatch(/usage limit|quota/i);
  });

  it("takes `/compact` as a message and ends it with no reply text", async () => {
    // The app compacts Devin by sending `/compact` as an ordinary message.
    const devin = await launch();
    const { sessionId } = await devin.open();
    const done = await devin.rpc("session/prompt", prompt(sessionId, "/compact"));
    expect(done.result).toMatchObject({ stopReason: "end_turn" });
    expect(devin.text()).toBe("");
    const next = await devin.rpc("session/prompt", prompt(sessionId, "[[fake:say text=\"after compaction\"]]"));
    expect(next.result).toMatchObject({ stopReason: "end_turn" });
    expect(devin.text()).toBe("after compaction");
  });
});
