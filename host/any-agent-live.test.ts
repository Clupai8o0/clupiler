import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireHarnessBridge, configureChildBackend } from "../src/integrations/harness/core/child";
import { discoverAcpModels } from "../src/integrations/harness/providers/acp/acpCatalog";
import type { AddedHarness } from "../src/features/sessions/model/session";
import { startModelServer } from "../tests/fake-agent/model-server.mjs";
import { HostAgents } from "./agents";
import { HostChildBackend } from "./child-backend";
import { HostEngine } from "./engine";
import { hostProviders } from "./providers";
import { HostStore } from "./store";

// Real agent programs that no code here names, each running a made-up model that costs nothing:
//   LIVE_AGENTS=/path/to/list.json npx vitest run --config host/vitest.config.ts host/any-agent-live.test.ts
// The list holds agents as Settings saves them. "{{url}}" in a setting becomes the model server's address.
// "signedOut" and "neverAsks" mark agents that are, so those parts are proven on real programs too.
const list = process.env.LIVE_AGENTS;
const KEY = "local";
type Listed = { id: AddedHarness; name: string; command: string; args: string[]; env: string[]; vars?: Record<string, string>;
  signedOut?: boolean; neverAsks?: boolean };
const listed: Listed[] = list ? JSON.parse(readFileSync(list, "utf8")) : [];

describe.skipIf(!list)("agents nobody wrote code for", () => {
  const home = list ? realpathSync(mkdtempSync(join(tmpdir(), "monocode-live-agents-"))) : "";
  let models: Awaited<ReturnType<typeof startModelServer>>;
  let agents: HostAgents;
  let backend: HostChildBackend;
  let engine: HostEngine;
  let store: HostStore;
  let release: () => void;
  let steps = 0;

  function open() {
    store = new HostStore(join(home, "ours/host.db"));
    engine = new HostEngine(store, hostProviders);
  }

  /** Ends every agent. Only what the database holds is left. */
  async function close() {
    await engine?.close();
    store?.close();
  }

  beforeAll(async () => {
    await mkdir(join(home, "ours"));
    models = await startModelServer({ key: KEY, port: Number(process.env.LIVE_AGENTS_PORT ?? 0) });
    backend = new HostChildBackend();
    configureChildBackend(backend);
    release = await acquireHarnessBridge();
    agents = new HostAgents(join(home, "ours"), []);
    await agents.list();
    open();
  });

  afterAll(async () => {
    await close();
    await agents?.close();
    await backend?.close();
    release?.();
    models?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const step = () => `step-${(steps += 1)}`;
  const file = (path: string) => readFile(path, "utf8").catch(() => null);
  const until = <T>(check: () => T | Promise<T>, timeout = 60_000) => vi.waitFor(check, { timeout, interval: 100 });

  async function approve({ signedOut, neverAsks, ...agent }: Listed) {
    const work = join(home, agent.id);
    await mkdir(work);
    const vars = Object.fromEntries(
      Object.entries(agent.vars ?? {}).map(([name, value]) => [name, value.replace("{{url}}", models.url)]));
    await agents.save({ ...agent, vars });
    return work;
  }

  it.each(listed.filter((agent) => agent.signedOut))("$name says it is signed out", async (agent) => {
    const work = await approve(agent);
    await expect(discoverAcpModels(agent.id, work)).rejects.toThrow(
      agent.name + " is signed out. Sign in to it on the computer it runs on and try again.");
  }, 240_000);

  describe.each(listed.filter((agent) => !agent.signedOut))("$name", (agent) => {
    const work = join(home, agent.id);
    let sessionId = "";

    const now = () => store.session(sessionId);
    const said = () => now().session.blocks.map((block) => block.text ?? "").join("\n");

    const titles = () => now().session.blocks.flatMap((block) => block.tool?.title ?? []);

    const send = (text: string) => engine.command({ type: "send", commandId: step(), sessionId, text });
    const answer = async (decision: "allow" | "deny") => {
      const asked = await until(() => {
        const open = now().session.blocks.find((block) => block.approval && !block.approval.decided);
        expect(open, said()).toBeDefined();
        return open!.approval!;
      });
      engine.command({ type: "approve", commandId: step(), sessionId, runId: now().runId!, requestId: asked.requestId, decision });
    };
    const idle = () => until(() => {
      expect(now().status, said()).toBe("idle");
    });

    beforeAll(async () => {
      await approve(agent);
      const found = await discoverAcpModels(agent.id, work);
      expect(found.length).toBeGreaterThan(0);
      const project = await engine.openProject(work);
      ({ sessionId } = engine.command({
        type: "create", commandId: step(), projectId: project.id, harness: agent.id, model: found[0].id, runtimeMode: "supervised",
      }));
    }, 240_000);

    it.runIf(agent.neverAsks)("says once that it acted without asking", async () => {
      for (const name of ["one", "two"]) {
        const path = join(work, name + ".txt");
        send(`[[word: apple]] [[write ${path}]]`);
        await until(async () => expect(await file(path), said()).toContain("made by your own server"));
        await idle();
      }
      expect(said().split(agent.name + " did this without asking.")).toHaveLength(2);
      expect(titles().join("\n")).not.toMatch(/^read/im);
    }, 120_000);

    it.skipIf(agent.neverAsks)("asks before it writes a file, and writes it once allowed", async () => {
      const path = join(work, "allowed.txt");
      send(`[[word: apple]] [[write ${path}]]`);
      await answer("allow");
      await idle();
      expect(await file(path), said()).toContain("made by your own server");
      expect(said()).toContain("All written.");
      expect(said()).not.toContain("without asking");
      expect(titles().join("\n")).not.toMatch(/^read/im);
    }, 120_000);

    it.skipIf(agent.neverAsks)("leaves the file alone when refused", async () => {
      const path = join(work, "refused.txt");
      send(`[[write ${path}]]`);
      await answer("deny");
      await idle();
      expect(await file(path)).toBeNull();
    }, 120_000);

    it("stops halfway, and still remembers the chat", async () => {
      send("[[count]]");
      await until(() => expect(said()).toContain("3 4 5"));
      const at = Date.now();
      engine.command({ type: "cancel", commandId: step(), sessionId, runId: now().runId! });
      await idle();
      expect(Date.now() - at).toBeLessThan(6_000);
      send("[[secret word]]");
      await until(() => expect(said()).toContain("The word is apple."));
      await idle();
    }, 120_000);

    it("picks the chat up again after a restart", async () => {
      await close();
      open();
      const before = said().split("The word is apple.").length;
      send("[[secret word]]");
      await until(() => expect(said().split("The word is apple.").length, said()).toBe(before + 1));
      await idle();
    }, 120_000);
  });
});
