// The fake stands in for Pi and OMP in the real app: this is its wire contract.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OMP_FLAVOR, PI_FLAVOR } from "../../src/integrations/harness/providers/pi/piFlavor";
import {
  agentEndWillRetry,
  assistantDeltaFromEvent,
  buildPiPrompt,
  buildPiSpawnArgs,
  buildPiSteer,
  contextFromSessionStats,
  forkMessagesFromRpcData,
  modelsFromRpcData,
  parsePiVersion,
  parseRpcResponse,
  providerSessionIdFromState,
  turnErrorFromEvent,
} from "../../src/integrations/harness/providers/pi/piProtocol";

type Frame = Record<string, any>;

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

const FLAVORS = [
  { id: "pi", flavor: PI_FLAVOR, name: "Fake Pi", resume: "--session" },
  { id: "omp", flavor: OMP_FLAVOR, name: "Fake omp", resume: "--resume" },
] as const;

describe.each(FLAVORS)("the fake $id", ({ id, flavor, name, resume }) => {
  const BIN = fileURLToPath(new URL(`./bin/${id}`, import.meta.url));

  async function sandbox() {
    const cwd = await mkdtemp(join(tmpdir(), `monocode-fake-${id}-`));
    directories.push(cwd);
    return { cwd, home: join(cwd, "home") };
  }

  async function cli(args: string[]) {
    const box = await sandbox();
    return spawnSync(BIN, args, {
      cwd: box.cwd,
      env: { ...process.env, FAKE_AGENT_HOME: box.home },
      encoding: "utf8",
      timeout: 5000,
    });
  }

  async function launch(
    env: Record<string, string> = {},
    args: string[] = ["--mode", "rpc"],
    box?: { cwd: string; home: string },
  ) {
    const place = box ?? (await sandbox());
    const child = spawn(BIN, args, {
      cwd: place.cwd,
      env: { ...process.env, FAKE_AGENT_HOME: place.home, FAKE_AGENT_SPEED: "0.05", ...env },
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
    async function wait<T>(get: () => T | undefined | false, timeout = 3000): Promise<T> {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const found = get();
        if (found !== undefined && found !== false) return found;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Timed out (${id}): ${JSON.stringify(frames)}; stderr=${stderr}`);
    }
    /** The reply to a request, read the way the adapter reads it. */
    const answer = (requestId: string) =>
      frames.map((frame) => parseRpcResponse(frame)).find((reply) => reply?.id === requestId);
    /** Sends a request and returns its id without waiting. */
    function ask(frame: Frame) {
      const requestId = `mc_${++nextId}`;
      child.stdin.write(JSON.stringify({ ...frame, id: requestId }) + "\n");
      return requestId;
    }
    async function rpc(frame: Frame) {
      const requestId = ask(frame);
      return wait(() => answer(requestId));
    }
    const events = () => frames.filter((frame) => frame.type !== "response");
    const text = () =>
      events().flatMap((frame) => {
        const delta = assistantDeltaFromEvent(frame);
        return delta?.kind === "text" ? [delta.text] : [];
      }).join("");
    const ends = () => events().filter((frame) => agentEndWillRetry(frame) === false);
    const prompt = (message: string) => ask(buildPiPrompt({ text: message, attachments: [] }));
    return { ...place, child, frames, wait, answer, ask, rpc, events, text, ends, prompt, stderr: () => stderr };
  }

  it("prints a version and help the app accepts", async () => {
    const version = await cli(["--version"]);
    expect(version.status).toBe(0);
    expect(parsePiVersion(version.stdout)).toMatch(/^\d+\.\d+\.\d+$/);
    const help = await cli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--mode");
    expect(help.stdout).toContain("rpc");
    if (id === "pi") expect(help.stdout).toContain("pi-coding-agent");
  });

  it("opens a chat, lists its model, and takes the settings", async () => {
    const agent = await launch();
    const state = await agent.rpc({ type: "get_state" });
    expect(state.success).toBe(true);
    expect(providerSessionIdFromState(state.data)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(state.data.model).toMatchObject({ provider: "fake", id: "fake-model" });
    expect(state.data.model.contextWindow).toBeGreaterThan(0);

    const models = modelsFromRpcData(flavor, (await agent.rpc({ type: "get_available_models" })).data);
    expect(models.map((model) => [model.id, model.name])).toEqual([[`${id}:fake/fake-model`, name]]);

    expect((await agent.rpc({ type: "set_model", provider: "fake", modelId: "fake-model" })).data.contextWindow)
      .toBeGreaterThan(0);
    expect((await agent.rpc({ type: "set_thinking_level", level: "high" })).success).toBe(true);
    expect((await agent.rpc({ type: "set_fast_mode", enabled: true })).data.enabled).toBe(true);
    const commands = await agent.rpc({ type: id === "pi" ? "get_commands" : "get_available_commands" });
    expect(Array.isArray(commands.data.commands)).toBe(true);
    const unknown = await agent.rpc({ type: "no_such_command" });
    expect(unknown.success).toBe(false);
    expect(unknown.error).toBeTruthy();
  });

  it("answers a message and reports usage and context", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("hello");
    expect((await agent.wait(() => agent.answer(turn))).success).toBe(true);
    await agent.wait(() => agent.ends().length === 1);
    expect(agent.text()).toContain(`Fake ${id} reply.`);
    expect(agent.text()).toContain("You said: hello");
    const done = agent.events().find((frame) => frame.type === "message_end");
    expect(done?.message.role).toBe("assistant");
    expect(done?.message.usage.totalTokens).toBeGreaterThan(0);
    expect(turnErrorFromEvent(done!)).toBeNull();
    // The reply comes before the end frame, and the end frame is the last one.
    expect(agent.events().at(-1)?.type).toBe("agent_end");
    const stats = await agent.rpc({ type: "get_session_stats" });
    expect(contextFromSessionStats(stats.data)?.window).toBeGreaterThan(0);
  });

  it("takes the flags of the app's other processes", async () => {
    const agent = await launch({}, [
      "--mode", "rpc", "--no-session", "--no-extensions", ...flavor.isolateFlags, "--model", "fake/fake-model",
    ]);
    expect((await agent.rpc({ type: "get_state" })).success).toBe(true);
    expect((await agent.rpc({ type: "new_session" })).success).toBe(true);
    const turn = agent.prompt("Name this chat. Do not call tools.");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.ends().length === 1);
    const last = await agent.rpc({ type: "get_last_assistant_text" });
    expect(last.data.text).toContain(`Fake ${id} reply.`);
  });

  it("resumes a chat by the flag the app passes, and keeps its id", async () => {
    const first = await launch();
    const sessionId = providerSessionIdFromState((await first.rpc({ type: "get_state" })).data)!;
    const turn = first.prompt("remember me");
    await first.wait(() => first.answer(turn));
    await first.wait(() => first.ends().length === 1);
    first.child.kill();
    await once(first.child, "close");

    const args = buildPiSpawnArgs(flavor, { resume: sessionId });
    expect(args).toEqual(["--mode", "rpc", resume, sessionId]);
    const second = await launch({}, args, first);
    const state = await second.rpc({ type: "get_state" });
    expect(providerSessionIdFromState(state.data)).toBe(sessionId);
    const forks = forkMessagesFromRpcData((await second.rpc({ type: "get_fork_messages" })).data);
    expect(forks.map((entry) => entry.text)).toEqual(["remember me"]);
    expect((await second.rpc({ type: "fork", entryId: forks[0].entryId })).data.cancelled).toBe(false);
  });

  it("refuses a session it is told is gone", async () => {
    const agent = await launch({ FAKE_PI_MISSING: "ses-gone" }, ["--mode", "rpc", resume, "ses-gone"]);
    const state = await agent.rpc({ type: "get_state" });
    expect(state.success).toBe(false);
    expect(state.error).toMatch(/not found/i);
  });

  it("does not start a memory hold over an active turn", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    agent.prompt("[[fake:long secs=30]]");
    await agent.wait(() => agent.text().includes("Streaming step 1"));
    const second = agent.prompt("[[fake:memory mb=1]]");
    expect((await agent.wait(() => agent.answer(second))).success).toBe(false);
    expect((await agent.rpc({ type: "abort" })).success).toBe(true);
    await agent.wait(() => agent.ends().length === 1);
    expect(agent.text()).not.toContain("Holding");
  });

  it("keeps a memory hold cancellable when a second prompt arrives", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    agent.prompt("[[fake:memory mb=1]]");
    await agent.wait(() => agent.text().includes("Holding 1 MB"));
    for (const text of ["second prompt", "[[fake:memory mb=0]]"]) {
      const second = agent.prompt(text);
      expect((await agent.wait(() => agent.answer(second))).success).toBe(false);
    }
    expect((await agent.rpc({ type: "abort" })).success).toBe(true);
    await agent.wait(() => agent.ends().length === 1);
    expect(agent.text()).not.toContain("Memory released");
  });

  it("plays the memory scenario", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("[[fake:memory mb=1 secs=0]]");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.ends().length === 1);
    expect(agent.text().trim()).toBe("Holding 1 MB\nMemory released");
  });

  it("stops a hung turn on abort, and answers the next message", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("[[fake:hang]]");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.text().includes("Waiting for interrupt."));
    expect(agent.ends()).toHaveLength(0);
    expect((await agent.rpc({ type: "abort" })).success).toBe(true);
    await agent.wait(() => agent.ends().length === 1);

    const next = agent.prompt("again");
    await agent.wait(() => agent.answer(next));
    await agent.wait(() => agent.ends().length === 2);
    expect(agent.text()).toContain("You said: again");
  });

  it("a deaf turn never answers abort", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("[[fake:deaf]]");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.text().includes("Waiting for interrupt."));
    const abort = agent.ask({ type: "abort" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(agent.answer(abort)).toBeUndefined();
    expect(agent.ends()).toHaveLength(0);
    expect(agent.child.exitCode).toBeNull();
  });

  it("takes a steer while it works, in the same turn", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("[[fake:hang]]");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.text().includes("Waiting for interrupt."));
    const steer = await agent.rpc(buildPiSteer({ text: "go left", attachments: [] }));
    expect(steer.success).toBe(true);
    await agent.wait(() => agent.text().includes("Steered: go left"));
    expect(agent.ends()).toHaveLength(0);
    await agent.rpc({ type: "abort" });
    await agent.wait(() => agent.ends().length === 1);
  });

  it("dies mid-turn when told to crash", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    // Listen before the prompt: the process may be gone before its answer is read.
    const closed = once(agent.child, "close");
    const turn = agent.prompt("[[fake:crash]]");
    const [code] = await closed;
    expect(agent.answer(turn)?.success).toBe(true);
    expect(code).toBe(1);
    expect(agent.text()).toContain("Before crash.");
    expect(agent.ends()).toHaveLength(0);
  });

  it("reports a usage limit as the turn's error", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("[[fake:limit]]");
    expect((await agent.wait(() => agent.answer(turn))).success).toBe(true);
    await agent.wait(() => agent.ends().length === 1);
    const done = agent.events().find((frame) => frame.type === "message_end");
    expect(turnErrorFromEvent(done!)).toMatch(/usage limit/i);
  });

  it("compacts on request", async () => {
    const agent = await launch();
    await agent.rpc({ type: "get_state" });
    const compact = await agent.rpc({ type: "compact" });
    expect(compact.success).toBe(true);
    expect(compact.data.estimatedTokensAfter).toBeGreaterThan(0);
  });

  it("a slow start holds the first answer back", async () => {
    const agent = await launch({ FAKE_AGENT_SCENARIO: "slow-start secs=6" });
    const started = Date.now();
    const state = await agent.rpc({ type: "get_state" });
    expect(state.success).toBe(true);
    // 6 s at speed 0.05 is 300 ms.
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    const turn = agent.prompt("hello");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.ends().length === 1);
    expect(agent.text()).toContain("You said: hello");
  });

  it("logs frames only when asked, and never the environment", async () => {
    const box = await sandbox();
    const log = join(box.cwd, "log.jsonl");
    const agent = await launch({ FAKE_AGENT_LOG: log, FAKE_TEST_SECRET: "s3cret-value-123" }, undefined, box);
    await agent.rpc({ type: "get_state" });
    const turn = agent.prompt("hello");
    await agent.wait(() => agent.answer(turn));
    await agent.wait(() => agent.ends().length === 1);
    const written = await readFile(log, "utf8");
    expect(written).toContain("get_state");
    expect(written).not.toContain("s3cret-value-123");
    expect(agent.stderr()).not.toContain("s3cret-value-123");
  });
});
