import { IS_MAC } from "../../../platform/tauri/platform";
import { LOCAL_ENGINE_MACHINE_ID } from "../../connections/model/localEngine";
import type { HostPhones } from "../../connections/model/protocol";
import { configurePhoneHub, readPhoneHubConfig } from "../../phoneHub/model/settings";
import { DEFAULT_RELAY } from "./relay";
import { phonesChanged } from "./usePhoneMachines";

export function pairingSetup(phones: HostPhones) {
  if (!phones.relay) return DEFAULT_RELAY ? { relay: DEFAULT_RELAY, off: false } : "address";
  return phones.state === "off" ? { off: false } : null;
}

export function phonePaired(machineId: string, refresh: () => void, failed: (reason: unknown) => void) {
  if (machineId === LOCAL_ENGINE_MACHINE_ID && IS_MAC) {
    try {
      const saved = readPhoneHubConfig();
      // Another computer already sending is the person's choice.
      if (!saved.enabled || saved.machineId === machineId) configurePhoneHub(machineId, true);
    } catch (reason) {
      failed(reason);
    }
  }
  refresh();
  phonesChanged();
}
