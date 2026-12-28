// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAlertWindow } from "./useAlertWindow";

const focus = vi.hoisted(() => ({ now: "", listeners: new Set<() => void>(), reading: "" }));
vi.mock("../model/notifications", () => ({
  isWindowFocused: () => focus.now === focus.reading,
  subscribeWindowFocused: (listener: () => void) => {
    const name = focus.reading;
    const heard = () => {
      focus.reading = name;
      listener();
    };
    focus.listeners.add(heard);
    return () => focus.listeners.delete(heard);
  },
}));

/** The parts of the Web Locks API the hook uses, for one lock. */
function fakeLocks() {
  type Held = { reject: (reason: unknown) => void };
  let held: Held | undefined;
  const queue: (() => void)[] = [];
  const next = () => {
    if (!held) queue.shift()?.();
  };
  const request = (_name: string, options: LockOptions, work: (lock: Lock | null) => unknown) =>
    new Promise((resolve, reject) => {
      const grant = () => {
        const mine: Held = { reject };
        held = mine;
        void Promise.resolve(work({} as Lock)).then((value) => {
          resolve(value);
          if (held !== mine) return;
          held = undefined;
          next();
        });
      };
      if (options.steal) {
        held?.reject(new DOMException("stolen", "AbortError"));
        grant();
      } else if (!held) {
        grant();
      } else if (options.ifAvailable) {
        resolve(work(null));
      } else {
        queue.push(grant);
        options.signal?.addEventListener("abort", () => {
          const at = queue.indexOf(grant);
          if (at >= 0) queue.splice(at, 1);
          reject(new DOMException("aborted", "AbortError"));
        });
      }
    });
  return { request };
}

const windows = new Map<string, Root>();
const alerts: Record<string, boolean | undefined> = {};
function Window({ name }: { name: string }) {
  alerts[name] = useAlertWindow();
  return null;
}
async function open(name: string) {
  const root = createRoot(document.createElement("div"));
  windows.set(name, root);
  focus.reading = name;
  await act(async () => root.render(createElement(Window, { name })));
}
async function close(name: string) {
  await act(async () => windows.get(name)!.unmount());
  windows.delete(name);
  delete alerts[name];
}
async function look(name: string) {
  focus.now = name;
  await act(async () => [...focus.listeners].forEach((listener) => listener()));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { locks: fakeLocks() });
  focus.now = "";
});
afterEach(async () => {
  for (const name of [...windows.keys()]) await close(name);
  vi.unstubAllGlobals();
});

it("lets one window alert: the one looked at last, then another when it closes", async () => {
  await open("a");
  await open("b");
  await open("c");
  expect(alerts).toEqual({ a: true, b: false, c: false });
  await look("b");
  expect(alerts).toEqual({ a: false, b: true, c: false });
  // Another app is in front: the last one keeps alerting.
  await look("");
  expect(alerts.b).toBe(true);
  await look("a");
  await look("b");
  expect(alerts).toEqual({ a: false, b: true, c: false });
  await close("b");
  expect(Object.values(alerts).filter(Boolean)).toHaveLength(1);
});

it("alerts right away where windows cannot take turns", async () => {
  vi.stubGlobal("navigator", {});
  await open("a");
  expect(alerts.a).toBe(true);
});
