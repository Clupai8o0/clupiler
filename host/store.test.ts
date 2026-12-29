import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HostStore } from "./store";
import { HostEngine } from "./engine";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "monocode-cli-store-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "host.db");
  return { directory, path };
}

it("migrates legacy projects and omits nullable metadata in every read", () => {
  const { path } = setup();
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, name TEXT NOT NULL)");
  legacy.prepare("INSERT INTO projects VALUES (?, ?, ?)").run("old", "/old", "old");
  legacy.close();
  const store = new HostStore(path);
  cleanups.push(() => store.close());
  const expected = { id: "old", cwd: "/old", name: "old" };
  expect(store.project("old")).toEqual(expected);
  expect(store.projects()).toEqual([expected]);
  expect(store.addProject("/old", "renamed", "cli")).toEqual(expected);
});

it("keeps the first origin and timestamp on reopening and after restart", () => {
  const { path } = setup();
  const first = new HostStore(path);
  let original;
  try {
    const before = Date.now();
    original = first.addProject("/demo", "demo", "cli");
    expect(original).toMatchObject({ origin: "cli", name: "demo" });
    expect(original.createdAt).toBeGreaterThanOrEqual(before);
    expect(first.addProject("/demo", "changed")).toEqual(original);
    expect(first.project(original.id)).toEqual(original);
    expect(first.projects()).toEqual([original]);
  } finally {
    first.close();
  }
  const second = new HostStore(path);
  cleanups.push(() => second.close());
  expect(second.projects()).toEqual([original]);
});

it("wakes a watch once for a new project, keeping known projects quiet", async () => {
  const { path, directory } = setup();
  const store = new HostStore(path);
  cleanups.push(() => store.close());
  const engine = new HostEngine(store, {});
  cleanups.push(() => engine.close());
  const signal = new AbortController().signal;
  const initial = await engine.watch({ known: {}, timeoutMs: 1 }, signal);
  const waiting = engine.watch({
    known: {}, bootId: initial.bootId, listRevision: initial.listRevision, timeoutMs: 1_000,
  }, signal);
  const project = await engine.openProject(directory, "cli");
  expect(project.origin).toBe("cli");
  const woke = await waiting;
  expect(woke.timedOut).toBe(false);
  expect(woke.listRevision).toBe(initial.listRevision + 1);
  await engine.openProject(directory);
  const quiet = await engine.watch({
    known: {}, bootId: woke.bootId, listRevision: woke.listRevision, timeoutMs: 1,
  }, signal);
  expect(quiet.timedOut).toBe(true);
  expect(quiet.listRevision).toBe(woke.listRevision);
});

it("marks earlier phone chats once, on a computer with a window of its own", () => {
  const { path } = setup();
  const first = new HostStore(path);
  const folder = first.addProject("/demo", "demo");
  const cli = first.addProject("/cli", "cli", "cli");
  first.windowProject("/window", "window");
  first.usePhoneCode(first.addPhoneCode(["chat"]).secret, "key", "Phone");
  const paired = Date.now();
  const add = (id: string, projectId: string, createdAt: number, session = {}) =>
    first.save({
      projectId, revision: 1, status: "idle", createdAt, updatedAt: createdAt,
      session: { id, cwd: "/demo", title: id, harness: "codex", model: "m", blocks: [], ...session },
    } as never, {});
  add("phone", folder.id, paired + 1);
  add("before", folder.id, paired - 60_000);
  add("cli", cli.id, paired + 1);
  add("agent", folder.id, paired + 1, { startedBy: "phone" });
  add("worker", folder.id, paired + 1, { orchestrationLeadId: "phone" });
  add("odd", folder.id, "9" as never);
  first.db.exec("UPDATE sessions SET summary='' WHERE id='phone'");
  // Deeper than SQLite reads, though not than JavaScript does.
  add("deep", folder.id, paired + 1, { note: JSON.parse("[".repeat(1_500) + "]".repeat(1_500)) });
  first.db.exec("DELETE FROM metadata WHERE key='phoneChatsMarked'");
  first.close();

  const second = new HostStore(path);
  const marks = (store: HostStore) =>
    store.sessions().filter((value) => value.startedOn).map((value) => value.session.id);
  expect(marks(second)).toEqual(["phone"]);
  expect(second.summaries(folder.id).filter((row) => row.startedOn).map((row) => row.id)).toEqual(["phone"]);
  second.save({ ...second.session("before"), revision: 2, createdAt: paired + 5 }, {});
  second.close();

  const third = new HostStore(path);
  cleanups.push(() => third.close());
  expect(marks(third)).toEqual(["phone"]);
  // An older build saved the row again, without the mark.
  third.db.exec("UPDATE sessions SET summary=json_remove(summary, '$.startedOn') WHERE id='phone'");
  const marked = () => third.summaries(folder.id).filter((row) => row.startedOn).map((row) => row.id);
  expect(marked()).toEqual([]);
  for (const value of third.sessions()) third.restorePhoneMark(value);
  expect(marked()).toEqual(["phone"]);
});

it("leaves chats alone on a machine without a window, such as a hub", () => {
  const { path } = setup();
  const first = new HostStore(path);
  const folder = first.addProject("/demo", "demo");
  first.usePhoneCode(first.addPhoneCode(["chat"]).secret, "key", "Phone");
  const at = Date.now() + 1;
  first.save({
    projectId: folder.id, revision: 1, status: "idle", createdAt: at, updatedAt: at,
    session: { id: "chat", cwd: "/demo", title: "chat", harness: "codex", model: "m", blocks: [] },
  } as never, {});
  first.db.exec("DELETE FROM metadata WHERE key='phoneChatsMarked'");
  first.close();
  const second = new HostStore(path);
  cleanups.push(() => second.close());
  expect(second.session("chat").startedOn).toBeUndefined();
});
