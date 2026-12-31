import { readFileSync, existsSync, writeFileSync, statSync, readdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { orchestrationFixture, git } from "./orchestration.testkit";
import { parseCommand } from "./engine";
import { setAddedAgents } from "../src/features/sessions/model/addedAgents";
import type { SendTurnInput } from "../src/integrations/harness/core/types";

const acpHostProvider = vi.hoisted(() => vi.fn());
vi.mock("../src/integrations/harness/providers/acp/acpAdapter", () => ({ acpHostProvider }));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.unstubAllEnvs();
});

describe("host orchestration", () => {
  it.each(["delegate", "sessions.start"])("runs a worker with an agent added after the engine started through %s", async (action) => {
    const f = await orchestrationFixture();
    cleanups.push(async () => {
      await f.close();
      setAddedAgents([]);
      acpHostProvider.mockReset();
    });
    const harness = "acp-worker";
    setAddedAgents([{ id: harness, name: "Worker", command: "worker", args: [], env: [] }]);
    f.engine.control.refreshAvailability(["claude", harness]);
    const send = vi.fn(async (input: SendTurnInput) => {
      input.onEvent({ type: "message.delta", text: "Checked." });
    });
    acpHostProvider.mockReturnValue({ send, bind: vi.fn(), stop: async () => {}, cancel: async () => {} });
    const lead = f.create(action === "delegate");
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    if (action === "sessions.start") {
      const start = { prompt: "Check", harness, role: "worker" };
      const started = await f.call(lead, action, start, "app") as { id: string };
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: started.id })));
      await expect(f.call(lead, action, { ...start, role: "lead" }, "app")).rejects.toThrow("Worker can't lead other agents");
      return;
    }
    await f.call(lead, "delegate", { title: "Check", harness, model: "acp-worker:default", files: ["file.txt"], prompt: "Check" });
    await vi.waitFor(() => {
      expect(f.engine.control.orchestrator.run(lead)?.tasks[0]?.status).toBe("completed");
    }, { timeout: 10_000 });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ model: "acp-worker:default" }));
    expect(acpHostProvider).toHaveBeenCalledTimes(1);
  });

  it.each([null, [], { maxWorkers: 0 }, { maxWorkers: 5 }, { maxWorkers: 1.5 }, { allowedHarnesses: ["wat"] }, { allowedHarnesses: [] }])("validates orchestration settings %j", (orchestrate) => {
    expect(() => parseCommand({ type: "create", commandId: "c", projectId: "p", harness: "claude", model: "claude:sonnet-5", runtimeMode: "full-access", orchestrate })).toThrow("Invalid orchestration settings");
  });

  it.each([false, true])("integrates a full fake-agent run, preserving the lead index and HEAD (TCP=%s)", async (tcp) => {
    const f = await orchestrationFixture(tcp);
    cleanups.push(() => f.close());
    const lead = f.create(true);
    const head = git(f.cwd, "rev-parse", "HEAD");
    const index = readFileSync(join(f.cwd, ".git/index"));
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    // Over TCP the JSON reply drops an undefined key, so check the value, not the key.
    const listed = await f.call(lead, "list") as { run: { status: string; cli?: string } };
    expect(listed.run.status).toBe("active");
    expect(listed.run.cli).toBeUndefined();
    for (const path of ["one.txt", "two.txt"]) {
      await f.call(lead, "delegate", { title: path, harness: "claude", model: "claude:sonnet-5", files: [path], prompt: `[[fake:edit path=${path}]]` });
    }
    await vi.waitFor(() => {
      expect(f.engine.control.orchestrator.run(lead)?.tasks.map((task) => task.status)).toEqual(["completed", "completed"]);
    }, { timeout: 10_000 });
    await f.call(lead, "wait", { timeoutSeconds: 0.1 });
    const tasks = f.engine.control.orchestrator.run(lead)!.tasks;
    expect(existsSync(join(f.cwd, "one.txt"))).toBe(false);
    for (const task of tasks) {
      expect(task.workspace?.checkoutCwd).toBe(join(f.directory, "worktrees", lead, task.id));
      expect(await f.call(lead, "review", { taskId: task.id })).toMatchObject({ integrated: true, cleaned: true });
      expect(existsSync(task.workspace!.checkoutCwd)).toBe(false);
    }
    expect(await f.call(lead, "finish")).toEqual({ finished: true });
    expect(readFileSync(join(f.cwd, "one.txt"), "utf8")).toBe("Written by fake-agent.\n");
    expect(readFileSync(join(f.cwd, "two.txt"), "utf8")).toBe("Written by fake-agent.\n");
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(f.cwd, ".git/index"))).toEqual(index);
    expect(statSync(join(f.directory, "orchestration", `${lead}.json`)).mode & 0o777).toBe(0o600);
    // A finished run, with its checks, reviews and dispatches, is still a run after a restart.
    const saved = JSON.parse(readFileSync(join(f.directory, "orchestration", `${lead}.json`), "utf8"));
    expect(saved.dispatches.length).toBeGreaterThan(0);
    await f.restart();
    expect(f.engine.control.orchestrator.run(lead)?.status).toBe("finished");
    expect(readdirSync(join(f.directory, "orchestration")).filter((name) => name.includes(".damaged-"))).toEqual([]);
  });

  it("reloads active runs with interrupted tasks and retained worktrees", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    await f.call(lead, "delegate", { title: "long", harness: "claude", model: "claude:sonnet-5", files: ["long.txt"], prompt: "[[fake:hang]]" });
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.tasks[0].workspace).toBeDefined());
    await f.restart();
    const run = f.engine.control.orchestrator.run(lead)!;
    expect(run.status).toBe("paused");
    expect(run.tasks[0].status).toBe("interrupted");
    expect(existsSync(run.tasks[0].workspace!.checkoutCwd)).toBe(true);
    expect(run.tasks[0].recoveryPrompt).toContain("retained worker checkout");
    f.send(lead, "[[fake:hang]] resume this run");
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.status).toBe("active"));
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.tasks[0].status).toBe("running"));
  });

  it("sets a damaged run file aside and still loads every other run", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const leads = [f.create(true), f.create(true, f.project("second")), f.create(true, f.project("third"))];
    for (const lead of leads) {
      f.send(lead, "[[fake:hang]] coordinate");
      await f.running(lead);
    }
    const [first, broken, last] = leads;
    const folder = join(f.directory, "orchestration");
    const run = (lead: string) => f.engine.control.orchestrator.run(lead);
    await vi.waitFor(() => leads.forEach((lead) => expect(existsSync(join(folder, `${lead}.json`))).toBe(true)));
    // Startup must finish: restart() waits for the engine to load its runs.
    await f.restart(() => writeFileSync(join(folder, `${broken}.json`), "{ not a run"));
    expect(run(first)?.status).toBe("paused");
    expect(run(last)?.status).toBe("paused");
    expect(run(broken)).toBeFalsy();
    // The file is kept under a new name, with what was in it.
    const kept = () => readdirSync(folder).filter((name) => name.startsWith(`${broken}.json.damaged-`));
    expect(kept()).toHaveLength(1);
    expect(readFileSync(join(folder, kept()[0]), "utf8")).toBe("{ not a run");
    expect(existsSync(join(folder, `${broken}.json`))).toBe(false);
    // Its chat says so once and names the file; the other chats say nothing.
    const errors = (lead: string) => f.engine.session(lead)!.session.blocks
      .filter((block) => block.role === "system" && block.notice === "error");
    expect(errors(broken)).toHaveLength(1);
    expect(errors(broken)[0].text).toContain(kept()[0]);
    expect(errors(first)).toHaveLength(0);
    expect(errors(last)).toHaveLength(0);
    await f.restart();
    expect(errors(broken)).toHaveLength(1);
    expect(kept()).toHaveLength(1);
    expect(run(first)?.status).toBe("paused");
  });

  it("sets aside a run file that is not a run this version knows", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    const folder = join(f.directory, "orchestration");
    const unknown = JSON.stringify({ version: 99, leadId: lead, tasks: [] });
    await f.restart(() => writeFileSync(join(folder, `${lead}.json`), unknown));
    const kept = readdirSync(folder).filter((name) => name.startsWith(`${lead}.json.damaged-`));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(folder, kept[0]), "utf8")).toBe(unknown);
    expect(f.engine.control.orchestrator.run(lead)).toBeFalsy();
  });

  it.each([
    ["an empty place", () => [null]],
    ["a task with no id or chat", () => [{ title: "half a task", status: "running" }]],
    ["a task whose dependencies are not a list", (task: object) => [{ ...task, dependsOn: null }]],
    ["a task whose files are not a list", (task: object) => [{ ...task, files: "a.txt" }]],
    ["a task whose check result is not a result", (task: object) => [{ ...task, verify: true }]],
    ["a task whose review is not a review", (task: object) => [{ ...task, review: "fine" }]],
  ])("sets aside a run file with the right header and tasks it cannot read: %s", async (_name, damage) => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    const folder = join(f.directory, "orchestration");
    const path = join(folder, `${lead}.json`);
    await f.call(lead, "delegate", { title: "long", harness: "claude", model: "claude:sonnet-5", files: ["long.txt"], prompt: "[[fake:hang]]" });
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.tasks[0].workspace).toBeDefined());
    let broken = "";
    await f.restart(() => {
      // A real saved run, damaged in one place only.
      const saved = JSON.parse(readFileSync(path, "utf8"));
      broken = JSON.stringify({ ...saved, tasks: damage(saved.tasks[0]) });
      writeFileSync(path, broken);
    });
    const kept = readdirSync(folder).filter((name) => name.startsWith(`${lead}.json.damaged-`));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(folder, kept[0]), "utf8")).toBe(broken);
    expect(existsSync(path)).toBe(false);
    expect(f.engine.control.orchestrator.run(lead)).toBeFalsy();
    // The chat is not stuck: the next message runs.
    f.send(lead, "[[fake:hang]] again");
    await f.running(lead);
  });

  it("leaves a run file it cannot open in place, and never starts a new run over it", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    const other = f.create(true, f.project("other"));
    for (const id of [lead, other]) {
      f.send(id, "[[fake:hang]] coordinate");
      await f.running(id);
    }
    const run = (id: string) => f.engine.control.orchestrator.run(id);
    await f.call(lead, "delegate", { title: "long", harness: "claude", model: "claude:sonnet-5", files: ["long.txt"], prompt: "[[fake:hang]]" });
    await vi.waitFor(() => expect(run(lead)?.tasks[0].workspace).toBeDefined());
    const task = run(lead)!.tasks[0].id;
    const folder = join(f.directory, "orchestration");
    const path = join(folder, `${lead}.json`);
    let saved = "";
    await f.restart(() => {
      saved = readFileSync(path, "utf8");
      chmodSync(path, 0o000);
    });
    cleanups.push(async () => { if (existsSync(path)) chmodSync(path, 0o600); });
    // The engine still started, with the other run, and renamed nothing.
    expect(run(other)?.status).toBe("paused");
    expect(run(lead)).toBeFalsy();
    expect(readdirSync(folder).filter((name) => name.includes("damaged"))).toEqual([]);
    const errors = () => f.engine.session(lead)!.session.blocks
      .filter((block) => block.role === "system" && block.notice === "error");
    expect(errors()).toHaveLength(1);
    expect(errors()[0].text).toContain(`${lead}.json`);
    // A message while it still cannot be opened fails, and writes nothing.
    f.send(lead, "[[fake:hang]] carry on");
    await vi.waitFor(() => expect(errors().length).toBeGreaterThan(1));
    expect(run(lead)).toBeFalsy();
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe(saved);
    // Readable again: the next message loads the old run and resumes it.
    await vi.waitFor(() => expect(f.engine.session(lead)!.status).not.toBe("running"));
    f.send(lead, "[[fake:hang]] resume this run");
    await vi.waitFor(() => expect(run(lead)?.status).toBe("active"));
    expect(run(lead)!.tasks[0].id).toBe(task);
  });

  it("refuses deletion of an idle lead while its run still owns the checkout", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    await f.engine.stopSession(lead);
    expect(() => f.engine.deleteSession(lead)).toThrow("Stop orchestration");
  });

  it("pauses retained workers when the owner cancels their lead", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    await f.call(lead, "delegate", { title: "long", harness: "claude", model: "claude:sonnet-5", files: ["long.txt"], prompt: "[[fake:hang]]" });
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.tasks[0].workspace).toBeDefined());
    const worker = f.engine.control.orchestrator.run(lead)!.tasks[0].sessionId;
    await f.running(worker);
    await f.engine.stopSession(lead);
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.tasks[0].status).toBe("interrupted"));
    expect(f.engine.control.orchestrator.run(lead)?.status).toBe("paused");
    expect(f.engine.session(worker)?.status).toBe("idle");
    expect(f.engine.session(lead)?.status).toBe("idle");
  });

  it("pauses after an initial lead provider failure", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:crash]]");
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.status).toBe("paused"));
    expect(f.engine.session(lead)?.status).toBe("idle");
  });

  it("only resumes a paused run on an owner send, never on an Operator send or compact", async () => {
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:hang]] coordinate");
    await f.running(lead);
    await f.engine.stopSession(lead);
    const source = f.create();
    await expect(f.call(source, "sessions.send", { sessionId: lead, prompt: "resume" }, "app")).rejects.toThrow("Resume or stop orchestration");
    expect(() => f.engine.command({ type: "compact", commandId: "compact-paused", sessionId: lead })).toThrow("Resume or stop orchestration");
    expect(f.engine.control.orchestrator.run(lead)?.status).toBe("paused");
  });

  it("retains undelivered worker results after an automatic lead continuation fails", async () => {
    vi.stubEnv("FAKE_AGENT_SCENARIO", "crash");
    const f = await orchestrationFixture();
    cleanups.push(() => f.close());
    const lead = f.create(true);
    f.send(lead, "[[fake:reply]] coordinate");
    await f.running(lead);
    await vi.waitFor(() => expect(f.engine.session(lead)?.status).toBe("idle"));
    await f.call(lead, "delegate", { title: "edit", harness: "claude", model: "claude:sonnet-5", files: ["one.txt"], prompt: "[[fake:edit path=one.txt]]" });
    await vi.waitFor(() => expect(f.engine.control.orchestrator.run(lead)?.status).toBe("paused"), { timeout: 5000 });
    expect(f.engine.control.orchestrator.run(lead)?.tasks[0]).toMatchObject({ status: "completed", delivered: false });
  });
});
