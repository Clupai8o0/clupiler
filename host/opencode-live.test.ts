import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireHarnessBridge, configureChildBackend } from "../src/integrations/harness/core/child";
import { discoverOpenCodeModels } from "../src/integrations/harness/providers/opencode/opencodeCatalog";
import { OpenCodeProviders } from "../src/integrations/harness/providers/opencode/opencodeProviders";
import { startModelServer } from "../tests/fake-agent/model-server.mjs";
import { HostChildBackend } from "./child-backend";
import { HostEngine } from "./engine";
import { hostProviders } from "./providers";
import { HostStore } from "./store";

// The Providers page against a real OpenCode, in a throwaway home folder:
//   LIVE_OPENCODE=/path/to/opencode npx vitest run --config host/vitest.config.ts host/opencode-live.test.ts
// Add LIVE_OLLAMA_MODEL=name to also run a chat on a real local model.
const binary = process.env.LIVE_OPENCODE;
const ollamaModel = process.env.LIVE_OLLAMA_MODEL;
const KEY = "zq7-fixture-endpoint-key-81";
const home = binary ? realpathSync(mkdtempSync(join(tmpdir(), "monocode-live-opencode-"))) : "";

vi.mock("../src/platform/tauri/fs", async (original) => ({
  ...(await original<object>()),
  homeDir: async () => home,
}));

/** The parts only the desktop app has, in plain Node. */
class WindowBackend extends HostChildBackend {
  async invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const file = (name: unknown) => join(home, ".config/opencode", `opencode.${String(name)}`);
    const read = (name: unknown) => readFile(file(name), "utf8").catch(() => null);
    if (command === "opencode_config_read") {
      return { json: await read("json"), jsonc: await read("jsonc") } as T;
    }
    if (command === "opencode_config_write") {
      if ((await read(args.file)) !== args.expected) {
        return false as T;
      }
      await mkdir(dirname(file(args.file)), { recursive: true });
      await writeFile(file(args.file), String(args.text));
      return true as T;
    }
    if (command === "harness_http_pick") {
      const keep = args.keep as string[];
      const reply = await fetch(String(args.url), { headers: args.headers as Record<string, string> });
      const pick = (value: unknown): unknown =>
        Array.isArray(value)
          ? value.map(pick)
          : value && typeof value === "object"
            ? Object.fromEntries(
                Object.entries(value).flatMap(([name, item]) => (keep.includes(name) ? [[name, pick(item)]] : [])),
              )
            : value;
      return { status: reply.status, body: JSON.stringify(pick(await reply.json())) } as T;
    }
    return super.invoke<T>(command, args);
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const at = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return typeof at === "object" && at ? at.port : 0;
}

function filesHolding(text: string, folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? filesHolding(text, path) : readFileSync(path).includes(text) ? [path] : [];
  });
}

describe.skipIf(!binary)("the Providers page on a real OpenCode", () => {
  let models: Awaited<ReturnType<typeof startModelServer>>;
  let backend: WindowBackend;
  let engine: HostEngine;
  let store: HostStore;
  let providers: OpenCodeProviders;
  let release: () => void;
  let turns = 0;

  beforeAll(async () => {
    await mkdir(join(home, "work"));
    await mkdir(join(home, "ours"));
    for (const name of Object.keys(process.env)) {
      if (/^(XDG_|OPENCODE)|_API_KEY$|_TOKEN$/.test(name)) {
        delete process.env[name];
      }
    }
    process.env.HOME = home;
    const service = (...args: string[]) => execFileSync(binary!, ["service", ...args], { cwd: home });
    if (/v2\./.test(String(execFileSync(binary!, ["--version"], { cwd: home })))) {
      // Its service has one fixed port, which another copy may hold.
      service("set", "port", String(await freePort()));
    }
    models = await startModelServer({ key: KEY });
    backend = new WindowBackend({ opencode: binary! });
    configureChildBackend(backend);
    release = await acquireHarnessBridge();
    store = new HostStore(join(home, "ours/host.db"));
    engine = new HostEngine(store, hostProviders);
    providers = await OpenCodeProviders.open();
  });

  afterAll(async () => {
    await providers?.close();
    await engine?.close();
    await backend?.close();
    release?.();
    store?.close();
    models?.close();
    if (providers?.generation === "v2") {
      execFileSync(binary!, ["service", "stop"], { cwd: home });
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const served = async () => new Set((await discoverOpenCodeModels(home)).map((model) => model.provider?.id));
  const entry = async (id: string) => (await providers.list()).find((provider) => provider.id === id);

  async function turn(model: string, text: string, timeout: number) {
    turns += 1;
    const project = await engine.openProject(join(home, "work"));
    const { sessionId } = engine.command({
      type: "create",
      commandId: `create-${turns}`,
      projectId: project.id,
      harness: "opencode",
      model: `opencode:${model}`,
      runtimeMode: "full-access",
    });
    engine.command({ type: "send", commandId: `send-${turns}`, sessionId, text });
    await vi.waitFor(() => {
      const { status, session } = store.session(sessionId);
      expect(session.blocks.length).toBeGreaterThan(1);
      expect(["idle", "error", "failed"]).toContain(status);
    }, { timeout, interval: 200 });
    return store.session(sessionId).session;
  }

  it("shows a provider's models once its key is in, and drops them with the key", async () => {
    const groq = (await entry("groq"))!;
    expect(groq.connected).toBe(false);
    expect((await served()).has("groq")).toBe(false);
    await providers.connectKey(groq, groq.methods.find((method) => method.kind === "key")!, "gsk-fixture-key-000000");
    expect(await entry("groq")).toMatchObject({ connected: true, how: "key", canDisconnect: true });
    expect((await served()).has("groq")).toBe(true);
    expect(await providers.disconnect("groq")).toBe(true);
    expect((await entry("groq"))!.connected).toBe(false);
    expect((await served()).has("groq")).toBe(false);
    // A fresh OpenCode 1 sets itself up first, and answers nothing meanwhile.
  }, 180_000);

  it("edits a file with a model from a server of your own", async () => {
    await providers.saveEndpoint({ id: "my-box", name: "My box", url: models.url, models: ["small-1"] }, KEY);
    const mine = (await discoverOpenCodeModels(home)).filter((model) => model.provider?.id === "my-box");
    expect(mine.map((model) => model.provider?.name)).toEqual(["My box"]);
    const session = await turn("my-box/small-1", `[[write ${join(home, "work/made.txt")}]]`, 45_000);
    expect(session.blocks.at(-1)?.text).toContain("All written.");
    expect(readFileSync(join(home, "work/made.txt"), "utf8")).toBe("made by your own server\n");
    expect([...models.keysSeen]).toEqual([KEY]);
  }, 60_000);

  it("keeps a refused key out of the chat and out of everything we store", async () => {
    const wrong = "wr0ng-fixture-endpoint-key-55";
    await providers.saveEndpoint({ id: "my-box", name: "My box", url: models.url, models: ["small-1"] }, wrong);
    const session = await turn("my-box/small-1", "Hello", 45_000);
    expect([...models.keysSeen]).toContain(wrong);
    expect(session.blocks.at(-1)).toMatchObject({ notice: "error", text: "Incorrect API key provided: [redacted]" });
    expect(JSON.stringify(session)).not.toContain(wrong);
    expect(filesHolding(wrong, join(home, "ours"))).toEqual([]);
    expect(filesHolding(KEY, join(home, "ours"))).toEqual([]);
  }, 60_000);

  it("forgets a server of your own, its key and its models", async () => {
    await providers.removeEndpoint("my-box");
    expect(await providers.endpoints()).toEqual([]);
    expect((await served()).has("my-box")).toBe(false);
  }, 60_000);

  it.skipIf(!ollamaModel)("edits a file with a model running in Ollama", async () => {
    await providers.saveEndpoint({ id: "ollama", name: "Ollama", url: "http://127.0.0.1:11434/v1", models: [ollamaModel!] });
    const session = await turn(
      `ollama/${ollamaModel}`,
      `Use the write tool to create the file ${join(home, "work/hello.txt")} with the content: hello`,
      240_000,
    );
    expect(existsSync(join(home, "work/hello.txt")), JSON.stringify(session.blocks.at(-1))).toBe(true);
  }, 260_000);
});
