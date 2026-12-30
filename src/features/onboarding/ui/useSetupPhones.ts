import { useCallback, useEffect, useRef, useState } from "react";
import { remoteRequest } from "../../connections/model/connections";
import { LOCAL_ENGINE_MACHINE_ID as local } from "../../connections/model/localEngine";
import type { HostPhones } from "../../connections/model/protocol";
import { pairingSetup, phonePaired } from "../../phones/model/pairing";

export function useSetupPhones(visible: boolean, wall: boolean) {
  const [phones, setPhones] = useState<HostPhones | null>();
  const [error, setError] = useState("");
  const [pairing, setPairing] = useState<"starting" | "open">();
  const revision = useRef(0);
  const active = useRef(false);
  const attempt = useRef(0);
  const read = useCallback(async () => {
    if (!active.current) return;
    const ticket = ++revision.current;
    const next = await remoteRequest<HostPhones>(local, "phones.get", {}).catch(() => null);
    if (revision.current === ticket) setPhones(next);
  }, []);
  useEffect(() => {
    if (!visible && !wall) return;
    active.current = true;
    let running = false;
    const poll = () => {
      if (running) return;
      running = true;
      void read().finally(() => { running = false; });
    };
    poll();
    const timer = visible ? setInterval(poll, 3000) : undefined;
    return () => {
      active.current = false;
      revision.current++;
      clearInterval(timer);
      // Pairing that was still starting must not open its code on another step.
      attempt.current++;
      setPairing(undefined);
      setError("");
    };
  }, [visible, wall, read]);

  const params = phones && pairingSetup(phones);
  const pair = async () => {
    if (!phones || pairing || params === "address") return;
    const ticket = ++attempt.current;
    setPairing("starting");
    setError("");
    try {
      if (params) {
        const next = await remoteRequest<HostPhones>(local, "phones.setup", params);
        if (attempt.current !== ticket) return;
        revision.current++;
        setPhones(next);
      }
      setPairing("open");
    } catch (reason) {
      if (attempt.current !== ticket) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      setPairing(undefined);
    }
  };
  return {
    phones: phones === null ? null : phones?.phones, pairing, pair, error, relay: params !== "address",
    dialog: {
      machineId: local, serverState: phones?.state, serverError: phones?.error,
      onClose: () => setPairing(undefined),
      onConnected: () => phonePaired(local, read, reason => console.warn("[phones] Could not save the phone settings", reason)),
    },
  };
}
