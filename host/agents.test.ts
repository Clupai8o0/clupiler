import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteProvider } from "../src/features/connections/model/protocol";
import { addedAgents, MAX_ADDED_AGENTS, setAddedAgents } from "../src/features/sessions/model/addedAgents";
import { HostAgents } from "./agents";

const directories: string[] = [];
const agent = { id: "acp-example", name: "Example", command: process.execPath, args: ["--sample"], env: ["COLOR"] };

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "host-agents-"));
  directories.push(directory);
  const available: RemoteProvider[] = ["codex"];
  const unavailable = { claude: "Not installed" };
  const store = new HostAgents(directory, available, unavailable);
  store.changed = vi.fn();
  return { directory, file: join(directory, "agents.json"), available, unavailable, store };
}

afterEach(() => {
  setAddedAgents([]);
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("serializes changes to a private list and updates both live tables without disturbing built-ins", async () => {
  const { directory, file, available, unavailable, store } = setup();
  expect(await store.list()).toEqual({ agents: [], unavailable: {} });
  const missing = { ...agent, id: "acp-missing", command: join(directory, "missing") };
  const [first, second] = await Promise.all([
    store.save({ ...agent, name: " Example ", env: ["COLOR", "COLOR"], ignored: true }),
    store.save(missing),
  ]);
  expect(first).toEqual({ agents: [agent], unavailable: {} });
  expect(second).toEqual({ agents: [agent, missing], unavailable: { [missing.id]: expect.stringContaining("installed") } });
  expect(addedAgents()).toEqual(second.agents);
  expect(available).toEqual(["codex", agent.id]);
  expect(unavailable).toEqual({ claude: "Not installed", ...second.unavailable });
  expect(readdirSync(directory)).toEqual(["agents.json"]);
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, agents: second.agents });
  setAddedAgents([]);
  const restarted: RemoteProvider[] = [];
  expect(await new HostAgents(directory, restarted, {}).list()).toEqual(second);
  expect(restarted).toEqual([agent.id]);
  expect(addedAgents()).toEqual(second.agents);
  await store.save({ ...missing, command: process.execPath });
  expect(available).toEqual(["codex", agent.id, missing.id]);
  expect(unavailable).toEqual({ claude: "Not installed" });
  await store.save(missing);
  expect(available).toEqual(["codex", agent.id]);
  await store.remove(missing.id);
  expect(unavailable).toEqual({ claude: "Not installed" });
  expect(await store.remove(agent.id)).toEqual({ agents: [], unavailable: {} });
  expect(available).toEqual(["codex"]);
  expect(addedAgents()).toEqual([]);
  expect(store.changed).toHaveBeenCalledTimes(7);
});

it.each([
  "{damaged",
  JSON.stringify({ version: 2, agents: [] }),
  JSON.stringify({ version: 1, agents: [agent, agent] }),
  JSON.stringify({ version: 1, agents: [agent, { ...agent, id: "codex" }] }),
  JSON.stringify({ version: 1, agents: [agent, { ...agent, id: "acp-bad", command: "./bad" }] }),
])("refuses to replace a damaged list (case %#)", async contents => {
  const { file, store, available } = setup();
  await store.save(agent);
  writeFileSync(file, contents);
  await expect(store.list()).rejects.toThrow("Couldn't read agents.json");
  await expect(store.save(agent)).rejects.toThrow("Couldn't read agents.json");
  await expect(store.remove(agent.id)).rejects.toThrow("Couldn't read agents.json");
  expect(readFileSync(file, "utf8")).toBe(contents);
  expect(addedAgents()).toEqual([]);
  expect(available).toEqual(["codex"]);
});

it("validates on write and allows an edit at the limit", async () => {
  const { file, store } = setup();
  await expect(store.save({ ...agent, id: "claude" })).rejects.toThrow();
  await expect(store.save({ ...agent, env: ["monocode_test"] })).rejects.toThrow();
  await expect(store.remove("codex")).rejects.toThrow();
  const agents = Array.from({ length: MAX_ADDED_AGENTS }, (_, i) => ({ ...agent, id: `acp-${i}` }));
  writeFileSync(file, JSON.stringify({ version: 1, agents }));
  await expect(store.save(agent)).rejects.toThrow("50");
  const edited = { ...agents[0], name: "Changed" };
  expect((await store.save(edited)).agents[0]).toEqual(edited);
  writeFileSync(file, JSON.stringify({ version: 1, agents: [...agents, agent] }));
  await expect(store.list()).rejects.toThrow("Couldn't read agents.json");
});

it("rechecks the program on refresh and finishes pending edits before shutdown", async () => {
  const { file, directory, available, store } = setup();
  const command = join(directory, "new.cjs");
  await store.save({ ...agent, command });
  expect(available).toEqual(["codex"]);
  writeFileSync(command, "", { mode: 0o700 });
  expect((await store.list()).unavailable).toEqual({});
  expect(available).toEqual(["codex", agent.id]);
  const removal = store.remove(agent.id);
  await store.close();
  expect(JSON.parse(readFileSync(file, "utf8")).agents).toEqual([]);
  await removal;
  await expect(store.save(agent)).rejects.toThrow("stopping");
});
