export type HealthProcess = {
  pid: number;
  identity: string;
  sessionId: string;
  command: string;
  cpuPercent: number;
  memoryBytes: number;
  agent: boolean;
};

export type HealthChat = {
  id: string;
  title: string;
  state: "working" | "idle" | "asleep";
  measured: boolean;
};

export type HealthRow = {
  kind: "chat" | "helpers" | "app";
  id: string;
  title: string;
  state: HealthChat["state"] | "not measured" | null;
  memoryBytes: number | null;
  cpuPercent: number | null;
  processes: number;
  action: "sleep" | "stop-and-sleep" | null;
};

export function chatIdOfChild(key: string): string {
  return key.split("#", 1)[0];
}

function emptyTotals() {
  return { memoryBytes: 0, cpuPercent: 0, processes: 0 };
}

// The panel and the breaker must count the same children for each chat.
function sumProcesses(processes: HealthProcess[], chatIds: string[]) {
  const byChat = new Map(chatIds.map((id) => [id, emptyTotals()]));
  const helpers = emptyTotals();
  for (const process of processes) {
    const totals = byChat.get(chatIdOfChild(process.sessionId)) ?? helpers;
    totals.memoryBytes += process.memoryBytes;
    totals.cpuPercent += process.cpuPercent;
    totals.processes += 1;
  }
  return { byChat, helpers };
}

export function memoryByChat(processes: HealthProcess[], chatIds: string[]): Record<string, number> {
  const { byChat } = sumProcesses(processes, chatIds);
  return Object.fromEntries(
    [...byChat]
      .filter(([, totals]) => totals.processes > 0)
      .map(([id, totals]) => [id, totals.memoryBytes]),
  );
}

export function healthRows(
  processes: HealthProcess[],
  chats: HealthChat[],
  app?: { memoryBytes: number; cpuPercent: number },
): HealthRow[] {
  const { byChat, helpers } = sumProcesses(processes, chats.map((chat) => chat.id));
  const rows = chats.map<HealthRow>(({ id, title, state, measured }) => {
    const totals = byChat.get(id)!;
    let action: HealthRow["action"] = null;
    if (measured && totals.processes > 0 && state !== "asleep") {
      action = state === "idle" ? "sleep" : "stop-and-sleep";
    }
    return {
      kind: "chat",
      id,
      title,
      state: measured ? state : "not measured",
      memoryBytes: measured ? totals.memoryBytes : null,
      cpuPercent: measured ? totals.cpuPercent : null,
      processes: totals.processes,
      action,
    };
  });
  // A measured zero still comes before a chat we could not measure.
  rows.sort((a, b) => (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1));
  if (helpers.processes > 0) {
    rows.push({
      kind: "helpers",
      id: "helpers",
      title: "Background helpers",
      state: null,
      ...helpers,
      action: null,
    });
  }
  if (app) {
    rows.push({
      kind: "app",
      id: "app",
      title: "Clupiler",
      state: null,
      memoryBytes: app.memoryBytes,
      cpuPercent: app.cpuPercent,
      processes: 0,
      action: null,
    });
  }
  return rows;
}
