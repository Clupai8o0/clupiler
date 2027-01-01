import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { setSystemLowPower } from "./powerMode";

// macOS also identifies this page so a late sleep request can't outlive it.
export let powerPage: number | undefined;
let nextRevision = 0;
let appliedRevision = 0;

export async function readSystemPower(apply = true): Promise<void> {
  const revision = ++nextRevision;
  const reading = await invoke<boolean | { on: boolean; page: number }>("power_low_power_mode");
  if (typeof reading !== "boolean") {
    powerPage = reading.page;
  }
  // A notification or another successful read may have overtaken this one.
  if (apply && revision > appliedRevision) {
    appliedRevision = revision;
    setSystemLowPower(typeof reading === "boolean" ? reading : reading.on, "system:start");
  }
}

/** Ask Rust for the current Low Power Mode and listen for changes. Call once at app start. Returns a disposer. */
export async function startPowerSystemWatch(): Promise<() => void> {
  let unlisten: (() => void) | undefined;
  let heard = false;

  // Listen first, so a change while the first read is in flight is not lost.
  try {
    unlisten = await listen<boolean>("power://low-power-mode", (event) => {
      heard = true;
      appliedRevision = ++nextRevision;
      setSystemLowPower(event.payload, "system");
    });
  } catch (error) {
    console.warn("[power] could not listen for system low power mode", error);
  }

  try {
    await readSystemPower(!heard);
  } catch (error) {
    console.warn("[power] could not read system low power mode", error);
  }

  return () => {
    unlisten?.();
  };
}
