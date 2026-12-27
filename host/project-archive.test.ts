import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { HostEngine } from "./engine";
import { createHostRpc } from "./server";
import { HostStore, type HostDevice } from "./store";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
});

function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "phone-archive-")));
  const cwd = join(root, "yap");
  mkdirSync(cwd);
  const store = new HostStore(join(root, "host.db"));
  let finish: (() => void) | undefined;
  const stop = vi.fn(async () => { finish?.(); });
  const provider = { send: () => new Promise<void>(resolve => { finish = resolve; }),
    stop, cancel: stop, bind() {}, approve() {}, answer() {} };
  let engine = new HostEngine(store, { codex: provider });
  let rpc = createHostRpc(engine, ["codex"]);
  const restart = async () => {
    await engine.close();
    engine = new HostEngine(store, { codex: provider });
    rpc = createHostRpc(engine, ["codex"]);
  };
  cleanup.push(async () => {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const as = (device: () => HostDevice | undefined) => async (method: string, params: unknown = {}) => {
    const { body, status } = await rpc({ version: 1, environmentId: store.environmentId, method, params },
      { device }, new AbortController().signal);
    const { result, error } = JSON.parse(body);
    if (error) throw Object.assign(new Error(error), { status });
    return result;
  };
  const phone = store.usePhoneCode(store.addPhoneCode(["chat"]).secret, "key", "Phone")!;
  const call = as(() => store.phone({ id: phone.id }));
  const window = as(() => ({ id: "window", name: "Window" }));
  const archive = (projectId: string, commandId = "a") => call("projects.archive", { projectId, commandId });
  const poll = (nodeId = "mac", timeoutMs = 0) => window("node.commands", { nodeId, timeoutMs });
  const ack = (commandId: string, error?: string) => window("node.ack", {
    nodeId: "mac", commandId, receipt: { accepted: !error, error },
  });
  const chat = (projectId: string, commandId = "new") => window("commands.dispatch", {
    type: "create", projectId, commandId, harness: "codex", model: "m", runtimeMode: "supervised",
  });
  return { root, cwd, store, phone, call, window, archive, restart, poll, ack, chat, stop };
}

const look = (cwd: string) => ({ cwd, color: "#abcdef", sprite: "0123456789abcdef" });
const empty = { nodeId: "mac", name: "Laptop", here: true, projects: [], sessions: [] };
function shared(cwd: string, status = "idle") {
  const projectId = encodeURIComponent(cwd);
  const summary = { id: "chat", projectId, title: "Old chat", harness: "claude", cwd, status, updatedAt: 1 };
  return { ...empty, projects: [{ id: projectId, cwd, name: "yap" }], looks: [look(cwd)],
    sessions: [{ summary, contentKey: "old" }] };
}

it("requires chat and only takes ids, with identical no-ops for hidden, client and missing rows", async () => {
  const { store, phone, cwd, root, call, archive, window } = setup();
  const { id } = await window("projects.open", { cwd });
  const client = join(root, "Documents/projects/upwork/acme");
  mkdirSync(client, { recursive: true });
  const privateRow = await window("projects.open", { cwd: client });
  store.setPhoneRights(phone.id, ["edit"]);
  await expect(archive(id)).rejects.toMatchObject({ status: 403 });
  store.setPhoneRights(phone.id, ["chat"]);
  for (const bad of [{ projectId: cwd, commandId: "a" }, { projectId: id }, { projectId: [id], commandId: "a" },
    { projectId: id, commandId: "a", path: cwd }, { projectId: id, commandId: "a", purgeData: true }]) {
    await expect(call("projects.archive", bad)).rejects.toMatchObject({ status: 400 });
  }
  store.setHiddenFolders([cwd]);
  const absent = await archive("unknown");
  expect(absent).toEqual({ ok: true });
  expect(await archive(id, "b")).toEqual(absent);
  expect(await archive(privateRow.id, "c")).toEqual(absent);
  store.setHiddenFolders([]);
  store.setPhoneRights(phone.id, ["clients", "chat"]);
  expect(await call("projects.list")).toHaveLength(2);
});

it("persists engine-only removal without a publisher, keeps data, and accepts new activity but not a replay", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { cwd, store, call, archive, window, restart, chat } = setup();
  const { id } = await window("projects.open", { cwd });
  const { sessionId } = await chat(id);
  writeFileSync(join(cwd, "note"), "kept");
  const before = await call("chats.list");
  expect(await archive(id)).toEqual({ ok: true });
  expect(await archive(id, "again")).toEqual({ ok: true });
  expect(await call("chats.list")).toMatchObject({ projects: [], ids: [], chats: [] });
  expect((await call("chats.list")).listRevision).toBeGreaterThan(before.listRevision);
  expect(store.session(sessionId).projectId).toBe(id);
  expect(readFileSync(join(cwd, "note"), "utf8")).toBe("kept");
  expect(await window("projects.list")).toHaveLength(1);
  await restart();
  await window("node.publish", { ...empty, looks: [] });
  expect(await call("projects.list")).toEqual([]);
  vi.setSystemTime(Date.now() + 100);
  await chat(id, "newer");
  expect(await archive(id)).toEqual({ ok: true });
  expect((await call("chats.list")).ids).toContain(sessionId);
  await archive(id, "another");
  vi.setSystemTime(Date.now() + 100);
  await window("projects.open", { cwd });
  expect(await call("projects.list")).toHaveLength(1);
});

it("keeps an archived CLI project out of a window's first automatic rail import", async () => {
  const { cwd, call, archive, window, restart } = setup();
  const { id } = await window("projects.open", { cwd, origin: "cli" });
  await archive(id);
  await restart();
  expect(await window("projects.list")).toMatchObject([{ id, origin: "cli", offRail: true }]);
  await window("node.publish", { ...empty, looks: [], seen: [id] });
  expect(await call("projects.list")).toEqual([]);
});

it.each(["window", "rail", "remote"])("waits for the right %s to archive once, then follows a Mac restore", async mode => {
  const { root, cwd, call, archive, window, poll, ack, restart } = setup();
  const alias = join(root, "link");
  symlinkSync(cwd, alias);
  if (mode === "rail") await window("projects.open", { cwd });
  const publication = mode === "rail" ? { ...empty, looks: [look(alias)] } : { ...shared(alias), here: mode === "window" };
  await window("node.publish", publication);
  const [{ id }] = await call("projects.list");
  const pending = poll("mac", 1000);
  let answered = false;
  const requests = Promise.all([archive(id), archive(id), archive(id, "other-tap")])
    .then(results => { answered = true; return results; });
  const { commands } = await pending;
  expect(commands).toEqual([{ commandId: expect.any(String), type: "archiveProject",
    projectId: encodeURIComponent(alias), expiresAfterPollMs: expect.any(Number) }]);
  expect((await poll("other")).commands).toEqual([]);
  await setImmediate();
  expect(answered).toBe(false);
  expect(await call("projects.list")).toHaveLength(1);
  await ack(commands[0].commandId);
  expect(await requests).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  expect(await archive(id, "second")).toEqual({ ok: true });
  expect((await poll()).commands).toEqual([]);
  expect(await call("projects.list")).toEqual([]);
  await restart();
  expect(await call("projects.list")).toEqual([]);
  await window("node.publish", { ...empty, here: publication.here, looks: [] });
  await window("node.publish", publication);
  expect(await call("projects.list")).toMatchObject([{ id }]);
});

it("propagates a live window refusal, and leaves an offline rail unchanged across restart", async () => {
  const { cwd, call, archive, window, poll, ack, restart } = setup();
  await window("projects.open", { cwd });
  await window("node.publish", { ...empty, looks: [look(cwd)] });
  const [project] = await call("projects.list");
  const request = poll("mac", 1000);
  const result = archive(project.id);
  await ack((await request).commands[0].commandId, "A chat is still running in this project");
  await expect(result).rejects.toThrow("A chat is still running in this project");
  await restart();
  await expect(archive(project.id, "offline")).rejects.toThrow(`Open MonoCode on ${project.machine.name} to archive this project`);
  expect(await call("projects.list")).toHaveLength(1);
  expect((await poll()).commands).toEqual([]);
});

it("measures a delivered archive's deadline from the start of the window's long poll", async () => {
  const { cwd, call, archive, window, poll, ack } = setup();
  await window("node.publish", { ...shared(cwd), here: false });
  const [project] = await call("projects.list");
  vi.useFakeTimers();
  const waiting = poll("mac", 25_000);
  await vi.advanceTimersByTimeAsync(10_000);
  vi.setSystemTime(Date.now() + 20_000);
  const refusal = expect(archive(project.id)).rejects.toThrow("Open MonoCode on Laptop");
  const [command] = (await waiting).commands;
  await vi.advanceTimersByTimeAsync(15_000);
  await refusal;
  expect(command.expiresAfterPollMs).toBe(25_000);
  await expect(ack(command.commandId)).rejects.toThrow("Unknown node command");
  expect(await call("projects.list")).toHaveLength(1);
});

it("does not queue an archive for a missing window or let a late poll claim it", async () => {
  const { cwd, call, archive, window, poll } = setup();
  await window("node.publish", { ...shared(cwd), here: false });
  const [project] = await call("projects.list");
  vi.useFakeTimers();
  const refusal = expect(archive(project.id)).rejects.toThrow("Open MonoCode on Laptop to archive this project");
  await vi.advanceTimersByTimeAsync(16_000);
  await refusal;
  expect((await poll()).commands).toEqual([]);
  expect(await call("projects.list")).toHaveLength(1);
});

it("checks a phone's rights and hidden folders again before the window receives a request", async () => {
  const { cwd, store, call, archive, window, poll } = setup();
  await window("node.publish", { ...shared(cwd), here: false });
  const [{ id }] = await call("projects.list");
  const refusal = expect(archive(id)).rejects.toThrow();
  await setImmediate();
  store.setHiddenFolders([cwd]);
  expect((await poll()).commands).toEqual([]);
  await refusal;
  store.setHiddenFolders([]);
  expect(await call("projects.list")).toHaveLength(1);
});

it("never uses a command id twice for different projects", async () => {
  const { cwd, root, call, archive, window } = setup();
  const first = await window("projects.open", { cwd });
  const second = await window("projects.open", { cwd: root });
  await archive(first.id);
  await expect(archive(second.id)).rejects.toThrow("Command ID already used");
  expect(await call("projects.list")).toMatchObject([{ id: second.id }]);
});

it.each(["engine", "window", "remote"])("leaves a running %s chat alone", async mode => {
  const { cwd, store, call, archive, window, poll, chat, stop } = setup();
  if (mode === "engine") {
    const { id } = await window("projects.open", { cwd });
    const { sessionId } = await chat(id);
    await window("commands.dispatch", { type: "send", commandId: "send", sessionId, text: "wait" });
    expect(store.session(sessionId).status).toBe("running");
  } else {
    await window("node.publish", { ...shared(cwd, "running"), here: mode === "window" });
  }
  const [project] = await call("projects.list");
  await expect(archive(project.id)).rejects.toThrow("A chat is still running in this project");
  expect((await poll()).commands).toEqual([]);
  expect((await call("chats.list")).chats[0].status).toBe("running");
  expect(stop).not.toHaveBeenCalled();
});
