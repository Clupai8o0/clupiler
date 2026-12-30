// Real-endpoint test: drives the adapter against the installed dsh over stdio.
// Skipped unless DSH_REAL=1. It spends a little DeepSeek credit.
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HarnessEvent } from "../../core/types";

const BIN = process.env.DSH_BIN ?? "";
const REAL = process.env.DSH_REAL === "1" && existsSync(BIN);

const live = vi.hoisted(() => ({
  children: new Map<string, import("node:child_process").ChildProcess>(),
  listeners: new Map<string, (line: string) => void>(),
  exits: new Map<string, (code: number | null) => void>(),
  sent: [] as { key: string; method?: string; id?: number }[],
  spawnCount: 0,
}));

vi.mock("../../core/child", async () => {
  const { spawn } = await import("node:child_process");
  const readline = await import("node:readline");
  return {
    resolveDeepSeekBinary: async () => ({ path: BIN }),
    spawnChild: async (
      id: string,
      command: string,
      args: string[],
      cwd: string,
    ) => {
      const child = spawn(command, args, { cwd });
      live.children.set(id, child);
      live.spawnCount += 1;
      readline
        .createInterface({ input: child.stdout })
        .on("line", (line) => live.listeners.get(id)?.(line));
      child.on("exit", (code) => live.exits.get(id)?.(code));
    },
    killChild: async (id: string) => {
      const child = live.children.get(id);
      live.children.delete(id);
      if (!child || child.exitCode !== null) return;
      // Like the app, wait for the exit so it can't reach the next process.
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await gone;
    },
    writeChild: async (id: string, line: string) => {
      const child = live.children.get(id);
      if (!child) throw new Error(`no child for ${id}`);
      const message = JSON.parse(line) as { method?: string; id?: number };
      live.sent.push({ key: id, method: message.method, id: message.id });
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(line + "\n", (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    },
    watchChild: (
      id: string,
      onLine: (line: string) => void,
      onExit?: (code: number | null) => void,
    ) => {
      live.listeners.set(id, onLine);
      if (onExit) live.exits.set(id, onExit);
    },
    unwatchChild: (id: string) => {
      live.listeners.delete(id);
      live.exits.delete(id);
    },
  };
});
vi.mock("../../../../platform/tauri/fs", () => ({ homeDir: async () => homedir() }));

const deepseek = await import("./deepseek");

const sentMethods = () => live.sent.map((entry) => entry.method);
const waitFor = (predicate: () => boolean) =>
  vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 30_000, interval: 50 });

describe.skipIf(!REAL)("DeepSeek real ACP endpoint", () => {
  it(
    "runs a turn, remembers it, and resumes after the process is gone",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "dsh-real-"));
      const events: HarnessEvent[] = [];
      const turn = async (text: string) => {
        events.length = 0;
        await deepseek.sendDeepSeekTurn({
          sessionId: "real-thread",
          cwd,
          model: "deepseek:deepseek-official/deepseek-flash",
          modelSettings: { effort: "off" },
          text,
          runtimeMode: "supervised",
          onEvent: (event) => events.push(event),
        });
        expect(events).toContainEqual({ type: "message.completed" });
        return JSON.stringify(events);
      };
      await turn("Remember the word PELICAN. Reply with only OK.");
      expect(live.spawnCount).toBe(1);
      expect(sentMethods()).toContain("session/set_config_option");

      expect(await turn("Which word? Reply with it only.")).toMatch(/PEL/i);
      expect(live.spawnCount).toBe(1);

      // Stop mid-turn, then send at once: dsh must take the next message.
      const stopped = turn("Count slowly from 1 to 300, one per line.").catch(() => undefined);
      const before = sentMethods().filter((method) => method === "session/prompt").length;
      await waitFor(() => sentMethods().filter((method) => method === "session/prompt").length > before);
      await deepseek.cancelDeepSeekTurn("real-thread");
      await stopped;
      expect(await turn("Which word? Reply with it only.")).toMatch(/PEL/i);
      expect(live.spawnCount).toBe(1);

      await deepseek.stopDeepSeekSession("real-thread");
      expect(await turn("Which word? Reply with it only.")).toMatch(/PEL/i);
      expect(live.spawnCount).toBe(2);
      expect(sentMethods()).toContain("session/resume");
      await deepseek.forgetDeepSeekSession("real-thread");
    },
    180_000,
  );
});
