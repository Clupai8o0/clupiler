// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorPolicy } from "../model/operatorPolicy";
import { loadOperatorPolicy, saveOperatorPolicy } from "../data/operatorPolicyStore";
import { updateOperatorPolicy, useOperatorPolicy, type OperatorPolicyState } from "./useOperatorPolicy";

const store = vi.hoisted(() => ({
  policy: null as OperatorPolicy | null,
  listeners: new Set<() => void>(),
}));

vi.mock("../data/operatorPolicyStore", () => ({
  loadOperatorPolicy: vi.fn(async () => store.policy),
  saveOperatorPolicy: vi.fn(async () => true),
  subscribeOperatorPolicy: (listener: () => void) => {
    store.listeners.add(listener);
    return () => {
      store.listeners.delete(listener);
    };
  },
}));

const FIRST: OperatorPolicy = { version: 1, clientFolders: [], projects: {} };
const SECOND: OperatorPolicy = {
  version: 1,
  clientFolders: ["/Users/me/clients"],
  projects: {},
};

let container: HTMLDivElement;
let root: Root;
let state: OperatorPolicyState;

function Probe() {
  state = useOperatorPolicy();
  return null;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  store.policy = FIRST;
  store.listeners.clear();
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root.render(createElement(Probe)));
  await flush();
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("loads the policy and re-reads it when the store announces a change", async () => {
  expect(state.policy).toBe(FIRST);
  store.policy = SECOND;
  await act(async () => {
    for (const listener of store.listeners) {
      listener();
    }
  });
  await flush();
  expect(state.policy).toBe(SECOND);
});

it("drops the policy when it can no longer be read", async () => {
  vi.mocked(loadOperatorPolicy).mockRejectedValueOnce(new Error("unreadable"));
  await act(async () => {
    for (const listener of store.listeners) listener();
  });
  expect(state).toMatchObject({ policy: null, error: "unreadable" });
});

it("keeps the last good policy and exposes the error when a save fails", async () => {
  vi.mocked(saveOperatorPolicy).mockRejectedValueOnce(new Error("disk full"));
  let rejected: unknown;
  await act(async () => {
    await state.update(() => SECOND).catch((error: unknown) => {
      rejected = error;
    });
  });
  expect(rejected).toBeInstanceOf(Error);
  expect(state.policy).toBe(FIRST);
  expect(state.error).toBe("disk full");
});

it("ignores an older read that answers after a newer one", async () => {
  let older!: (policy: OperatorPolicy) => void;
  vi.mocked(loadOperatorPolicy)
    .mockReturnValueOnce(new Promise((resolve) => { older = resolve; }))
    .mockResolvedValueOnce(SECOND);
  await act(async () => {
    for (const listener of store.listeners) {
      listener();
      listener();
    }
  });
  expect(state.policy).toBe(SECOND);
  await act(async () => older(FIRST));
  expect(state.policy).toBe(SECOND);
});

it("drops the policy when a change finds the file unreadable", async () => {
  vi.mocked(loadOperatorPolicy)
    .mockRejectedValueOnce(new Error("unreadable policy"))
    .mockRejectedValueOnce(new Error("unreadable policy"));
  await act(async () => {
    await expect(state.update((policy) => ({ ...policy, clientFolders: ["/x"] }))).rejects.toThrow("unreadable");
  });
  expect(state.policy).toBeNull();
  expect(state.error).toBe("unreadable policy");
});

it("takes the saved policy and clears the error", async () => {
  vi.mocked(saveOperatorPolicy).mockImplementationOnce(async (next) => {
    store.policy = next;
    return true;
  });
  await act(async () => state.update(() => SECOND));
  expect(state.policy).toBe(SECOND);
  expect(state.error).toBeNull();
});

describe("updateOperatorPolicy", () => {
  beforeEach(() => {
    vi.mocked(saveOperatorPolicy).mockReset();
    // Like the file: a save lands only over the policy it started from.
    vi.mocked(saveOperatorPolicy).mockImplementation(async (next, from) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (store.policy !== from) return false;
      store.policy = next;
      return true;
    });
  });

  it("never lets two saves at once undo each other", async () => {
    await Promise.all([
      updateOperatorPolicy((policy) => ({
        ...policy,
        projects: { ...policy.projects, "/a": { client: true } },
      })),
      updateOperatorPolicy((policy) => ({
        ...policy,
        projects: { ...policy.projects, "/b": { verifyCommand: "npm test" } },
      })),
    ]);
    expect(store.policy?.projects).toEqual({
      "/a": { client: true },
      "/b": { verifyCommand: "npm test" },
    });
  });

  it("starts from the file, not from what a screen last showed", async () => {
    vi.mocked(loadOperatorPolicy).mockClear();
    await updateOperatorPolicy((policy) => ({ ...policy, clientFolders: ["/c"] }));
    expect(loadOperatorPolicy).toHaveBeenCalledWith({ fresh: true });
  });

  it("keeps what another window saved while a change was being worked out", async () => {
    let first = true;
    await updateOperatorPolicy(async (policy) => {
      if (first) {
        first = false;
        store.policy = { ...policy, clientFolders: ["/other-window"] };
      }
      return { ...policy, projects: { "/a": { client: true } } };
    });
    expect(store.policy).toMatchObject({
      clientFolders: ["/other-window"],
      projects: { "/a": { client: true } },
    });
  });

  it("works a change out again when another window saves at the same moment", async () => {
    const save = vi.mocked(saveOperatorPolicy).getMockImplementation()!;
    vi.mocked(saveOperatorPolicy).mockImplementationOnce(async (next, from) => {
      store.policy = { ...FIRST, projects: { "/client": { client: true } } };
      return save(next, from);
    });
    const saved = await updateOperatorPolicy((policy) => ({
      ...policy,
      clientFolders: ["/c"],
    }));
    expect(saveOperatorPolicy).toHaveBeenCalledTimes(2);
    expect(saved).toEqual({
      version: 1,
      clientFolders: ["/c"],
      projects: { "/client": { client: true } },
    });
    expect(store.policy).toBe(saved);
  });

  it("writes nothing when the change changes nothing", async () => {
    await updateOperatorPolicy((policy) => policy);
    expect(saveOperatorPolicy).not.toHaveBeenCalled();
  });

  it("keeps going after a failed save", async () => {
    vi.mocked(saveOperatorPolicy).mockRejectedValueOnce(new Error("disk full"));
    await expect(updateOperatorPolicy(() => SECOND)).rejects.toThrow("disk full");
    await expect(updateOperatorPolicy(() => SECOND)).resolves.toBe(SECOND);
    expect(store.policy).toBe(SECOND);
  });
});
