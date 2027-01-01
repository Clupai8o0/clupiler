import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { IS_MAC } from "../../../platform/tauri/platform";
import { subscribeRuntimeWork, unattendedRuntimeIds } from "../../sessions/runtime/appRuntimes";
import { keepAwakeMode, subscribeKeepAwake, wantsAwake } from "../model/keepAwake";
import { powerSaving, subscribePower } from "../model/powerMode";
import { powerPage, readSystemPower } from "../model/powerSystem";

// Number requests across React remounts. A release never needs to wait for
// an earlier reply, and Rust ignores a start that arrives after a newer stop.
let wanted = false;
let mayBeHeld = false;
let revision = 0;
let retry: ReturnType<typeof setTimeout> | undefined;

function setHeld(on: boolean) {
  if (wanted === on) {
    return;
  }
  wanted = on;
  clearTimeout(retry);
  revision += 1;
  if (on || mayBeHeld) {
    void sendWanted(revision, on, 1000);
  }
}

async function sendWanted(request: number, on: boolean, retryMs: number) {
  try {
    if (powerPage === undefined) {
      await readSystemPower();
    }
    if (revision !== request) {
      return;
    }
    // A start may have reached Rust even if its reply is lost.
    mayBeHeld = true;
    await invoke("keep_awake_set", { on }, {
      headers: {
        "x-clupiler-page": String(powerPage),
        "x-clupiler-request": String(request),
      },
    });
    if (revision === request) {
      mayBeHeld = on;
    }
  } catch (error) {
    if (revision !== request) {
      return;
    }
    console.warn("[power] could not change the sleep hold", error);
    retry = setTimeout(() => {
      void sendWanted(request, on, Math.min(retryMs * 2, 30_000));
    }, retryMs);
  }
}

/** Each window votes once, however many of its local chats are working. */
export function useKeepAwake() {
  useEffect(() => {
    if (!IS_MAC) {
      return;
    }
    let release: ReturnType<typeof setTimeout> | undefined;

    function sync() {
      const working = unattendedRuntimeIds().length;
      const mode = keepAwakeMode();
      const saving = powerSaving();
      // Bridge a gap between queued turns only while another turn would qualify.
      if (wanted && working === 0 && wantsAwake(1, mode, saving)) {
        release ??= setTimeout(() => {
          release = undefined;
          setHeld(false);
        }, 5000);
        return;
      }
      clearTimeout(release);
      release = undefined;
      setHeld(wantsAwake(working, mode, saving));
    }

    const stopWork = subscribeRuntimeWork(sync);
    const stopPower = subscribePower(sync);
    const stopSetting = subscribeKeepAwake(sync);
    sync();
    return () => {
      stopWork();
      stopPower();
      stopSetting();
      clearTimeout(release);
      setHeld(false);
    };
  }, []);
}
