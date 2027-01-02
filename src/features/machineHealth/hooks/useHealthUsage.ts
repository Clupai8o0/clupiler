import { useEffect, useState } from "react";
import { asleepSessions, subscribeAsleep } from "../../../integrations/harness";
import { powerSaving } from "../../power/model/powerMode";
import { startHealthPoll } from "../model/healthPoll";
import { chatIdOfChild, type HealthProcess } from "../model/healthRows";
import { readAppUsage, readProcesses, type AppUsage } from "../model/processes";

type Usage = {
  processes?: HealthProcess[];
  app?: AppUsage | null;
  failed: boolean;
};

function withoutStopped(rows: HealthProcess[], stopped: ReadonlySet<string>) {
  return stopped.size ? rows.filter((row) => !stopped.has(chatIdOfChild(row.sessionId))) : rows;
}

export function useHealthUsage() {
  const [usage, setUsage] = useState<Usage>({ failed: false });

  useEffect(() => {
    // A chat may wake again before the sample taken during Stop arrives.
    let stopped = new Set<string>();
    const unsubscribe = subscribeAsleep(() => {
      const asleep = asleepSessions();
      for (const id of asleep) {
        stopped.add(id);
      }
      if (asleep.size) {
        setUsage((previous) => previous.processes
          ? { ...previous, processes: withoutStopped(previous.processes, asleep) }
          : previous);
      }
    });
    const stop = startHealthPoll({
      read: () => {
        stopped = new Set(asleepSessions());
        // Wait for both reads, even if one fails.
        return Promise.allSettled([readProcesses(), readAppUsage()]);
      },
      lowPower: powerSaving,
      onRows: ([processes, app]) => {
        const fresh = processes.status === "fulfilled" ? withoutStopped(processes.value, stopped) : undefined;
        setUsage((previous) => ({
          processes: fresh ?? previous.processes,
          app: app.status === "fulfilled" ? app.value : previous.app,
          failed: processes.status === "rejected" || app.status === "rejected",
        }));
      },
      onError: () => setUsage((previous) => ({ ...previous, failed: true })),
    });
    return () => {
      stop();
      unsubscribe();
    };
  }, []);

  return usage;
}
