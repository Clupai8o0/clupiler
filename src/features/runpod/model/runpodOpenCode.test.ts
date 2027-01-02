import { describe, expect, it, vi } from "vitest";
import { LEGACY_PROVIDER, rentedRun, runpodMarks, savedRunpodModels } from "./runpodEntries";
import type { OwnEndpoint } from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import { removeByHand, removeRunpodModel, syncRunpodModel, type RunpodEndpointInfo, type RunpodOpenCodeDeps } from "./runpodOpenCode";

const ID = "clupiler-runpod-org-model-1234";
const info: RunpodEndpointInfo = {
  id: ID, runId: "run1", name: "Runpod",
  url: "http://127.0.0.1:43117/v1",
  key: "run-key",
  model: "deepseek",
  contextTokens: 131072,
  images: true,
  mine: true,
};
const wanted: OwnEndpoint = {
  id: ID,
  name: "Runpod",
  url: info.url,
  models: ["deepseek"],
  limits: { deepseek: { context: 131072, output: 32000 } },
  images: { deepseek: true },
};

function fixture(start: string | null = null, current: OwnEndpoint[] = [], endpoint: RunpodEndpointInfo | null = info) {
  const marks = new Map<string, string>();
  if (start) {
    marks.set(ID, start);
  }
  const log: string[] = [];
  const step = (name: string) => vi.fn(async () => void log.push(name));
  const api = {
    endpoints: vi.fn(async () => current),
    saveEndpoint: step("save"),
    removeEndpoint: step("remove"),
    close: step("close"),
  };
  const deps: RunpodOpenCodeDeps = {
    endpoint: vi.fn(async (runId: string) => endpoint && { ...endpoint, runId }),
    saved: vi.fn(async (id: string) => current.find((item) => item.id === id) ?? null),
    listed: vi.fn(async () => true),
    open: vi.fn(async () => api),
    showNewModels: step("show"),
    dropModels: step("drop"),
    added: {
      get: (id) => marks.get(id) ?? null,
      set: (id, value) => { if (value) marks.set(id, value); else marks.delete(id); },
    },
  };
  return { api, deps, log, added: () => marks.get(ID) ?? null };
}

describe("the rented model in OpenCode", () => {
  it("is added once per run, with its key and limits", async () => {
    const current: OwnEndpoint[] = [];
    const f = fixture(null, current);
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    current.push(wanted);
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(wanted, "run-key", undefined);
    expect(f.log).toEqual(["save", "close", "show"]);
    expect(f.deps.showNewModels).toHaveBeenCalledWith(ID, "deepseek");
    await syncRunpodModel("run1", f.deps);
    expect(f.deps.open).toHaveBeenCalledTimes(1);
  });

  it("comes back when something took it out while the model is on", async () => {
    const f = fixture("run1", []);
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(wanted, "run-key", undefined);
    expect(f.log).toEqual(["save", "close", "show"]);
    expect(f.added()).toBe("run1");
    // Left to the window that added it.
    const other = fixture("run1", [], { ...info, key: "", mine: false });
    expect(await syncRunpodModel("run1", other.deps)).toEqual({ later: true });
    expect(other.deps.open).not.toHaveBeenCalled();
  });

  it("stays out for the rest of the run when the user removes it", async () => {
    const f = fixture("run1", []);
    const remove = vi.fn(async () => {});
    await removeByHand("my-server", remove, f.deps.added);
    expect(f.added()).toBe("run1");
    await expect(removeByHand(ID, async () => Promise.reject(new Error("no")), f.deps.added)).rejects.toThrow("no");
    expect(f.added()).toBe("run1");
    await removeByHand(ID, remove, f.deps.added);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    expect(f.deps.open).not.toHaveBeenCalled();
    await syncRunpodModel("run2", f.deps);
    expect(f.log).toEqual(["save", "close", "show"]);
    expect(f.added()).toBe("run2");
  });

  it("is changed by one window at a time", async () => {
    const request = vi.fn((_name: string, work: () => Promise<unknown>) => work());
    vi.stubGlobal("navigator", { locks: { request } });
    try {
      const f = fixture("run1", [wanted]);
      await syncRunpodModel("run1", f.deps);
      await removeByHand(ID, async () => {}, f.deps.added);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(request.mock.calls.map(([name]) => name)).toEqual(Array(2).fill(`monocode:runpod:opencode:${ID}`));
  });

  it("is not put over an entry of another kind, or one put back meanwhile", async () => {
    const other = fixture("run1", []);
    vi.mocked(other.deps.saved).mockResolvedValue("other");
    expect(await syncRunpodModel("run1", other.deps)).toBeUndefined();
    expect(other.deps.open).not.toHaveBeenCalled();
    const back = fixture("run1", [wanted]);
    vi.mocked(back.deps.saved).mockResolvedValueOnce(null);
    expect(await syncRunpodModel("run1", back.deps)).toBeUndefined();
    expect(back.log).toEqual(["close"]);
    expect(back.added()).toBe("run1");
    // Removed by hand in another window meanwhile.
    const removed = fixture("run1", []);
    removed.api.endpoints.mockImplementationOnce(async () => {
      removed.deps.added.set(ID, "off:run1");
      return [];
    });
    expect(await syncRunpodModel("run1", removed.deps)).toBeUndefined();
    expect(removed.log).toEqual(["close"]);
    expect(removed.added()).toBe("off:run1");
  });

  it("gets a menu that missed it up to date, without touching the settings", async () => {
    for (const mine of [true, false]) {
      // The address was changed by hand: still ours, and left as it is.
      const f = fixture("run1", [{ ...wanted, url: "http://127.0.0.1:43118/v1" }], { ...info, mine });
      vi.mocked(f.deps.listed).mockResolvedValueOnce(false);
      expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
      expect(f.deps.showNewModels).toHaveBeenCalledWith(ID, "deepseek");
      await syncRunpodModel("run1", f.deps);
      expect(f.log).toEqual(["show"]);
      expect(f.deps.open).not.toHaveBeenCalled();
    }
  });

  it("is tried again when the menu did not get it", async () => {
    const f = fixture();
    vi.mocked(f.deps.showNewModels).mockRejectedValueOnce(new Error("not listed"));
    expect(await syncRunpodModel("run1", f.deps)).toEqual({ problem: "not listed" });
    expect(f.added()).toBe("adding:run1");
    expect(await syncRunpodModel("run1", f.deps)).toBeUndefined();
    expect(f.added()).toBe("run1");
  });

  it("says whose model it is when two share a name, and still knows it as its own", async () => {
    const named = { ...wanted, name: "Runpod (alice)" };
    const f = fixture(null, [], { ...info, name: named.name });
    await syncRunpodModel("run1", f.deps);
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(named, "run-key", undefined);
    const off = fixture("run1", [named], null);
    await removeRunpodModel(ID, "run1", off.deps);
    expect(off.api.removeEndpoint).toHaveBeenCalledWith(ID, expect.any(Function));
  });

  it("gets the new key on a new run, though the address is the same", async () => {
    const f = fixture("run1", [wanted]);
    await syncRunpodModel("run2", f.deps);
    expect(f.api.saveEndpoint).toHaveBeenCalledWith(wanted, "run-key", wanted);
    expect(f.added()).toBe("run2");
  });

  it("is removed when the pod is off, also after a crash in the middle of adding", async () => {
    for (const before of ["run1", "adding:run1"]) {
      const f = fixture(before, [], null);
      await removeRunpodModel(ID, "run1", f.deps);
      expect(f.api.removeEndpoint).toHaveBeenCalledWith(ID, expect.any(Function));
      expect(f.log).toEqual(["remove", "close", "drop"]);
      expect(f.added()).toBeNull();
    }
  });

  it("never starts OpenCode when there is nothing to do", async () => {
    const off = fixture();
    await removeRunpodModel(ID, "run1", off.deps);
    const other = fixture(null, [], { ...info, mine: false });
    expect(await syncRunpodModel("run1", other.deps)).toEqual({ later: true });
    expect(off.deps.open).not.toHaveBeenCalled();
    expect(other.deps.open).not.toHaveBeenCalled();
    expect(other.added()).toBeNull();
  });

  it("leaves a provider with the same name alone unless this app added it", async () => {
    const theirs = { ...wanted, url: "https://my-server.example/v1" };
    const f = fixture(null, [theirs]);
    expect(await syncRunpodModel("run1", f.deps)).toEqual({ problem: expect.stringContaining("didn't add") });
    expect(f.api.saveEndpoint).not.toHaveBeenCalled();
    expect(f.added()).toBeNull();
    // Also when they put it in the place of ours.
    const swapped = fixture("run1", [theirs]);
    expect(await syncRunpodModel("run2", swapped.deps)).toEqual({ problem: expect.stringContaining("didn't add") });
    const off = fixture("run1", [theirs], null);
    await removeRunpodModel(ID, "run1", off.deps);
    expect(off.api.removeEndpoint).not.toHaveBeenCalled();
    expect(off.added()).toBeNull();
    // Our own one, left behind when the saved mark was lost.
    const left = fixture(null, [wanted]);
    await syncRunpodModel("run1", left.deps);
    expect(left.added()).toBe("run1");
  });

  it("lets the other model finish while one save is stuck and drops only the stopped model", async () => {
    const f = fixture();
    const otherId = "clupiler-runpod-b-4321";
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    f.api.saveEndpoint.mockImplementationOnce(() => pending);
    const first = syncRunpodModel("run1", f.deps);
    await vi.waitFor(() => expect(f.api.saveEndpoint).toHaveBeenCalledOnce());
    vi.mocked(f.deps.endpoint).mockResolvedValueOnce({ ...info, runId: "two", id: otherId, model: "Writer" });
    await syncRunpodModel("two", f.deps);
    expect(f.deps.added.get(otherId)).toBe("two");
    expect(f.deps.showNewModels).toHaveBeenCalledWith(otherId, "Writer");
    release();
    await first;
    vi.mocked(f.deps.endpoint).mockResolvedValue(null);
    await removeRunpodModel(ID, "run1", f.deps);
    expect(f.api.removeEndpoint).toHaveBeenCalledExactlyOnceWith(ID, expect.any(Function));
    expect(f.deps.dropModels).toHaveBeenCalledExactlyOnceWith(ID);
    expect(f.deps.added.get(otherId)).toBe("two");
  });

  it("does not let stale cleanup, a manual removal or the wrong endpoint affect a new run", async () => {
    const f = fixture("run1", [wanted]);
    await syncRunpodModel("run2", f.deps);
    await removeRunpodModel(ID, "run1", f.deps);
    expect(f.api.removeEndpoint).not.toHaveBeenCalled();
    expect(f.added()).toBe("run2");
    vi.mocked(f.deps.endpoint).mockResolvedValueOnce({ ...info, runId: "other" });
    expect(await syncRunpodModel("run3", f.deps)).toEqual({ later: true });
    expect(f.added()).toBe("run2");
    await removeByHand(ID, async () => {}, f.deps.added);
    expect(f.added()).toBe("off:run2");
    vi.mocked(f.deps.endpoint).mockResolvedValue(null);
    await removeRunpodModel(ID, "run2", f.deps);
    expect(f.api.removeEndpoint).not.toHaveBeenCalled();
  });

  it("leaves another kind of provider alone even when it has no compatible endpoint", async () => {
    const f = fixture();
    vi.mocked(f.deps.saved).mockResolvedValue("other");
    expect(await syncRunpodModel("run1", f.deps)).toMatchObject({ problem: expect.any(String) });
    expect(f.api.saveEndpoint).not.toHaveBeenCalled();
    f.deps.added.set(ID, "run1");
    vi.mocked(f.deps.endpoint).mockResolvedValue(null);
    await removeRunpodModel(ID, "run1", f.deps);
    expect(f.api.removeEndpoint).not.toHaveBeenCalled();
  });

  it("says what went wrong, closes OpenCode, and tries again next time", async () => {
    const f = fixture();
    f.api.saveEndpoint.mockRejectedValueOnce(new Error("OpenCode is not installed"));
    expect(await syncRunpodModel("run1", f.deps)).toEqual({ problem: "OpenCode is not installed" });
    expect(f.log).toEqual(["close"]);
    await syncRunpodModel("run1", f.deps);
    expect(f.added()).toBe("run1");
  });
});

it("waits for the new provider before retiring the old one and carries forward an opt-out", async () => {
  const old = "clupiler-runpod";
  const f = fixture(null, [{ ...wanted, id: old }]);
  f.deps.added.set(old, "run1");
  vi.mocked(f.deps.showNewModels).mockRejectedValueOnce(new Error("not listed yet"));
  await syncRunpodModel("run1", f.deps);
  expect(f.api.removeEndpoint).not.toHaveBeenCalled();
  await syncRunpodModel("run1", f.deps);
  expect(f.api.removeEndpoint).toHaveBeenCalledExactlyOnceWith(old, expect.any(Function));
  expect(f.deps.added.get(old)).toBeNull();
  expect(f.added()).toBe("run1");
  const removed = fixture();
  removed.deps.added.set(old, "off:run1");
  await syncRunpodModel("run1", removed.deps);
  expect(removed.api.saveEndpoint).not.toHaveBeenCalled();
  expect(removed.added()).toBe("off:run1");
});

it("does not finish a delayed add after an updated snapshot stopped it", async () => {
  const f = fixture();
  let live = true;
  f.api.endpoints.mockImplementationOnce(async () => {
    live = false;
    return [];
  });
  await syncRunpodModel("run1", f.deps, () => live);
  expect(f.api.saveEndpoint).not.toHaveBeenCalled();
  expect(f.added()).toBeNull();
});

it("leaves a live provider alone when the cleanup snapshot was already out of date", async () => {
  const f = fixture("run1", [wanted]);
  await removeRunpodModel(ID, "run1", f.deps);
  expect(f.deps.open).not.toHaveBeenCalled();
  expect(f.added()).toBe("run1");
});

it("updates this menu when another window already removed the entry", async () => {
  const f = fixture();
  await removeRunpodModel(ID, "run1", f.deps);
  expect(f.deps.open).not.toHaveBeenCalled();
  expect(f.deps.dropModels).toHaveBeenCalledExactlyOnceWith(ID);
});

it("keeps separate marks over restarts and recognises the old plain key", () => {
  const other = "clupiler-runpod-writer-5678";
  const data = new Map([
    ["monocode.runpod.opencode", "old"],
    ["monocode.runpod.opencode:custom", "user"],
    ["unrelated", "leave alone"],
  ]);
  vi.stubGlobal("localStorage", {
    get length() { return data.size; },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (name: string) => data.get(name) ?? null,
    setItem: (name: string, value: string) => data.set(name, value),
    removeItem: (name: string) => data.delete(name),
  });
  try {
    runpodMarks.set(ID, "adding:first");
    runpodMarks.set(other, "off:second");
    expect(savedRunpodModels()).toEqual([
      { id: LEGACY_PROVIDER, runId: "old" }, { id: ID, runId: "first" }, { id: other, runId: "second" },
    ]);
    expect(rentedRun(ID)).toBeUndefined();
    runpodMarks.set(ID, "first");
    runpodMarks.set(LEGACY_PROVIDER, null);
    expect(rentedRun(ID)).toBe("first");
    expect(rentedRun(other)).toBeUndefined();
    expect(data.has("monocode.runpod.opencode")).toBe(false);
    expect(data.get("monocode.runpod.opencode:custom")).toBe("user");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("clears this window's menu after a manual removal elsewhere without touching a replacement", async () => {
  const f = fixture("off:run1", [], null);
  await removeRunpodModel(ID, "run1", f.deps);
  expect(f.added()).toBeNull();
  expect(f.deps.dropModels).toHaveBeenCalledExactlyOnceWith(ID);
  expect(f.deps.open).not.toHaveBeenCalled();
  const replaced = fixture("off:run1", [{ ...wanted, url: "https://my-server.example" }], null);
  await removeRunpodModel(ID, "run1", replaced.deps);
  expect(replaced.deps.dropModels).not.toHaveBeenCalled();
  expect(replaced.deps.open).not.toHaveBeenCalled();
});
