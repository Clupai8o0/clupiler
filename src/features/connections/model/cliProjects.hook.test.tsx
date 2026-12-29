// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCliEngineProjects } from "./cliProjects";
import { remoteRequest, useRemoteMachines } from "./connections";
import { LOCAL_ENGINE_MACHINE_ID } from "./localEngine";
import { holdMachineLink, type LinkState } from "./machineLink";
import type { HostProject, RemoteMachine } from "./protocol";
import { loadRecents } from "../../projects/model/recents";

vi.mock("./connections", () => ({
  remoteRequest: vi.fn(),
  useRemoteMachines: vi.fn(),
}));
vi.mock("./machineLink", () => ({ holdMachineLink: vi.fn() }));

const machine: RemoteMachine = {
  id: LOCAL_ENGINE_MACHINE_ID,
  name: "This Mac",
  endpoint: "http://localhost",
  environmentId: "local-env",
};
const project: HostProject = {
  id: "p1", name: "demo", cwd: "/code/demo", origin: "cli",
};
let root: Root;
let container: HTMLDivElement;
let listChanged: () => void;
let linkOnline: boolean;
let stateChanged: (state: LinkState) => void;
const unlist = vi.fn();
const unstate = vi.fn();
const release = vi.fn();

let chats: ReturnType<typeof useCliEngineProjects>;

function Probe({ onAdd }: { onAdd: () => void }) {
  chats = useCliEngineProjects(onAdd);
  return null;
}

const projectReads = () =>
  vi.mocked(remoteRequest).mock.calls.filter(([, method]) => method === "projects.list").length;

beforeEach(() => {
  linkOnline = false;
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  vi.mocked(useRemoteMachines).mockReturnValue({ machines: [machine], loaded: true });
  vi.mocked(remoteRequest).mockResolvedValue([]);
  vi.mocked(holdMachineLink).mockReturnValue({
    link: {
      state: () => ({ online: linkOnline, legacy: false }),
      onListChange: (cb: () => void) => { listChanged = cb; return unlist; },
      onState: (cb: (state: LinkState) => void) => { stateChanged = cb; return unstate; },
    } as unknown as ReturnType<typeof holdMachineLink>["link"],
    release,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("loads initially and adds each new CLI project once on list changes", async () => {
  const onAdd = vi.fn();
  await act(async () => root.render(createElement(Probe, { onAdd })));
  expect(useRemoteMachines).toHaveBeenCalledWith(true);
  expect(holdMachineLink).toHaveBeenCalledWith(machine.id);
  expect(remoteRequest).toHaveBeenCalledWith(machine.id, "projects.list", {});
  vi.mocked(remoteRequest).mockResolvedValue([project]);
  await act(async () => listChanged());
  await act(async () => listChanged());
  // One rail entry, as the local folder (bug 5), added once.
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(loadRecents().map((recent) => recent.path)).toEqual([project.cwd]);
});

it("reads again when coming online, using the latest callback without resubscribing", async () => {
  const first = vi.fn();
  const latest = vi.fn();
  await act(async () => root.render(createElement(Probe, { onAdd: first })));
  await act(async () => root.render(createElement(Probe, { onAdd: latest })));
  vi.mocked(remoteRequest).mockResolvedValue([project]);
  await act(async () => stateChanged({ online: true, legacy: false }));
  await act(async () => stateChanged({ online: true, legacy: false }));
  expect(projectReads()).toBe(2);
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
  expect(holdMachineLink).toHaveBeenCalledTimes(1);
});

it("coalesces changes during a read and retries even if that read fails", async () => {
  let fail!: (reason: Error) => void;
  vi.mocked(remoteRequest).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const onAdd = vi.fn();
  await act(async () => root.render(createElement(Probe, { onAdd })));
  await act(async () => { listChanged(); listChanged(); });
  expect(projectReads()).toBe(1);
  vi.mocked(remoteRequest).mockResolvedValue([project]);
  await act(async () => fail(new Error("offline")));
  expect(projectReads()).toBe(2);
  expect(onAdd).toHaveBeenCalledTimes(1);
});

it("releases its listeners and ignores a reply after unmount", async () => {
  let finish!: (projects: HostProject[]) => void;
  vi.mocked(remoteRequest).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const onAdd = vi.fn();
  await act(async () => root.render(createElement(Probe, { onAdd })));
  act(() => root.unmount());
  root = createRoot(container);
  await act(async () => finish([project]));
  expect(onAdd).not.toHaveBeenCalled();
  expect(unlist).toHaveBeenCalledTimes(1);
  expect(unstate).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
});

it("ignores other machines", async () => {
  vi.mocked(useRemoteMachines).mockReturnValue({
    machines: [{ ...machine, id: "other" }], loaded: true,
  });
  await act(async () => root.render(createElement(Probe, { onAdd: vi.fn() })));
  expect(holdMachineLink).not.toHaveBeenCalled();
  expect(remoteRequest).not.toHaveBeenCalled();
});

it("returns the engine's own chats, asks only for changed ones, and forgets them on unmount", async () => {
  const machineOf = (id: string) => ({ id, name: id, online: true });
  const row = {
    id: "c1", projectId: "p1", title: "From phone", harness: "codex", status: "running", revision: 1,
    updatedAt: 1,
  };
  let answer = {
    projects: [
      { ...project, machine: machineOf("local-env") },
      { id: "node:x:p1", name: "demo", cwd: project.cwd, machine: machineOf("other-mac") },
    ],
    ids: ["c1", "node:x:c9"],
    chats: [row, { ...row, id: "node:x:c9", projectId: "node:x:p1" }],
  };
  vi.mocked(remoteRequest).mockImplementation(async (_machine, method) =>
    method === "chats.list" ? answer : [project]);
  await act(async () => root.render(createElement(Probe, { onAdd: vi.fn() })));
  expect(chats).toEqual([
    { id: "c1", project: "remote://local-env/code/demo", cwd: project.cwd, title: "From phone", harness: "codex", state: "running" },
  ]);

  const before = chats;
  answer = { ...answer, chats: [] };
  await act(async () => listChanged());
  expect(remoteRequest).toHaveBeenLastCalledWith(machine.id, "chats.list", { known: { c1: 1, "node:x:c9": 1 } });
  expect(chats).toBe(before);

  answer = { ...answer, chats: [{ ...row, revision: 2, status: "idle" }] };
  await act(async () => listChanged());
  expect(chats).toMatchObject([{ id: "c1", state: "idle" }]);
  answer = { ...answer, ids: [], chats: [] };
  await act(async () => listChanged());
  expect(chats).toEqual([]);
});

it("stops showing background work when the engine is out of reach", async () => {
  let answer = Promise.resolve({
    projects: [{ ...project, machine: { id: "local-env", name: "Mac", online: true } }], ids: ["c1"],
    chats: [{ id: "c1", projectId: "p1", title: "Reviews", harness: "codex", status: "idle", revision: 1, updatedAt: 1, background: 2 }],
  });
  vi.mocked(remoteRequest).mockImplementation(async (_machine, method) => method === "chats.list" ? answer : [project]);
  await act(async () => root.render(createElement(Probe, { onAdd: vi.fn() })));
  await act(async () => { linkOnline = true; stateChanged({ online: true, legacy: false }); });
  expect(chats).toMatchObject([{ id: "c1", background: 2 }]);
  await act(async () => { linkOnline = false; stateChanged({ online: false, legacy: false }); });
  expect(chats[0]).not.toHaveProperty("background");
  await act(async () => listChanged());
  expect(chats[0]).not.toHaveProperty("background");
  answer = answer.then(value => ({ ...value, chats: [{ ...value.chats[0], background: 1 }] }));
  await act(async () => { linkOnline = true; stateChanged({ online: true, legacy: false }); });
  expect(chats).toMatchObject([{ id: "c1", background: 1 }]);
});

it("tries a failed chat read again while the link works", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(holdMachineLink).mockReturnValue({
      link: {
        state: () => ({ online: true, legacy: false }), onListChange: () => unlist, onState: () => unstate,
      } as unknown as ReturnType<typeof holdMachineLink>["link"],
      release,
    });
    let reads = 0;
    vi.mocked(remoteRequest).mockImplementation(async (_machine, method) => {
      if (method !== "chats.list") return [project];
      if (++reads === 1) throw new Error("lost");
      return { projects: [], ids: [], chats: [] };
    });
    await act(async () => root.render(createElement(Probe, { onAdd: vi.fn() })));
    expect(reads).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(reads).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(reads).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});
