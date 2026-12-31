import type { NotificationPermission } from "../../notifications/model/notifications";
import type { HarnessId, RuntimeMode } from "../../sessions/model/session";
import type { SetupAgent } from "./onboarding";

export const parts = [
  { id: "agent", label: "Agent", bg: "#e8c547", lead: "Put", tail: "to work", before: "Put " },
  { id: "folder", label: "Folder", bg: "#7dd3fc", lead: "in", tail: "", before: " to work in " },
  { id: "mode", label: "What it may do", bg: "#f08c82", lead: "Let it", tail: "", before: ". Let it " },
  { id: "ring", label: "Alerts", bg: "#4ade80", lead: "Then", tail: "when it needs me", before: ". Then " },
  { id: "phone", label: "Phone", bg: "#f4f1e6", lead: "Reach it from", tail: "", before: " when it needs me. Reach it from " },
  { id: "job", label: "First job", bg: "#b9a7f0", lead: "First,", tail: "", before: ". First, " },
] as const;

export const fill = { missing: .24, ask: .36, blocked: .36, out: .6, unknown: .8, in: 1, ready: 1 };
export type Word = {
  name: string;
  state: keyof typeof fill;
  line: string;
  action?: "Install" | "Sign in" | "Set up" | "Choose" | "Allow" | "Pair" | "Later";
  disabled?: boolean;
  harness?: HarnessId;
  mode?: RuntimeMode;
  prompt?: string;
};

const first: HarnessId[] = ["claude", "codex", "cursor"];

// Freeze the order after discovery. Changing health must never move the reel.
export function agentOrder(previous: HarnessId[], installed: SetupAgent[], missing: HarnessId[], selected: HarnessId) {
  const rank = (row: SetupAgent) => row.blocked ? 4 : row.signIn === "out" ? 3
    : row.harness === selected ? 0 : row.signIn === "in" ? 1 : 2;
  const offered = [
    ...[...installed].sort((a, b) => rank(a) - rank(b)).map(row => row.harness),
    ...first.filter(id => missing.includes(id)), ...missing,
  ];
  return [...new Set([...previous.filter(id => offered.includes(id)), ...offered])];
}

const plans: Partial<Record<HarnessId, string>> = {
  claude: "your Claude plan", codex: "your ChatGPT plan", cursor: "your Cursor plan",
  antigravity: "your Google account", grok: "your Grok plan",
};

export function agentWord(harness: HarnessId, name: string, row: SetupAgent | undefined, added: boolean, mac: boolean): Word {
  const state = row?.blocked ? "blocked" : row?.signIn ?? "missing";
  const agent = { name, harness, state } as const;
  const where = mac ? "this Mac" : "this computer";
  const plan = plans[harness];
  switch (state) {
    case "blocked":
      return { ...agent, disabled: true, line: "This account can't be used here. Choose another word." };
    case "missing":
      return { ...agent, action: added ? "Set up" : "Install",
        line: `Not on ${where} yet. ${plan ? `It runs on ${plan}. ` : ""}The word turns solid when it is ready.` };
    case "out":
      return { ...agent, action: added ? "Set up" : "Sign in",
        line: `On ${where}, but signed out. Sign in${plan ? " to " + plan : ""} and the word turns solid.` };
    case "unknown":
      return { ...agent, line: "Installed. Clupiler can't tell if it is signed in." };
    case "in":
      return { ...agent, line: "Installed and signed in." };
  }
}

const modes: Word[] = [
  { name: "ask first", state: "ready", mode: "supervised", line: "It asks before every command and file change. A safe place to start." },
  { name: "edit files", state: "ready", mode: "auto-accept-edits", line: "It changes files by itself and asks before anything else." },
  { name: "ask a robot", state: "ready", mode: "auto", line: "A second AI approves or refuses each action for you." },
  { name: "do anything", state: "ready", mode: "full-access", line: "It never asks. Only for a folder you could afford to lose." },
];

const jobs: Word[] = [
  { name: "explain it", state: "ready", line: "A tour of the project. It changes nothing.",
    prompt: "Explain what this project does and how it is laid out. Don't change anything." },
  { name: "find a bug", state: "ready", line: "It looks for one small thing to fix and tells you before touching it.",
    prompt: "Look for one small bug or rough edge worth fixing. Tell me what you found before you change anything." },
  { name: "run it", state: "ready", line: "It works out how to start the project and tells you the commands.",
    prompt: "Work out how to run this project and its tests, and tell me the commands. Don't change anything." },
];

type Facts = {
  agents: Word[];
  folder: string | null;
  mac: boolean;
  permission: NotificationPermission;
  enabled: boolean;
  /** Null when phones did not answer, undefined until they are asked. */
  phones?: { name: string }[] | null;
  relay: boolean;
};

export function setupWords({ agents, folder, mac, permission, enabled, phones, relay }: Facts): Word[][] {
  const ring: Word = { name: "ring me", state: "ask", line: "" };
  if (permission === "granted" && enabled) {
    ring.state = "ready";
    ring.line = "Alerts are on.";
  } else if (permission === "denied") {
    ring.line = mac ? "macOS said no. Allow it in System Settings." : "Your computer said no. Allow it in its settings.";
  } else if (permission === "unsupported") {
    ring.line = "Alerts don't work on this computer.";
  } else {
    ring.action = "Allow";
    ring.line = `${mac ? "macOS" : "Your computer"} will ask you once if that is OK.`;
  }
  const phone = (apple: boolean): Word => {
    const name = apple ? "my iPhone" : "my Android";
    if (phones === undefined) {
      return { name, state: "ask", disabled: true, line: "Checking if a phone can connect…" };
    }
    if (!phones) {
      return { name, state: "ask", action: "Later", line: "Phones aren't answering here yet. You can add one later in Settings." };
    }
    if (phones.some(item => /iphone|ipad/i.test(item.name) === apple)) {
      return { name, state: "ready", line: "Paired. Your chats are on both." };
    }
    return relay
      ? { name, state: "ask", action: "Pair", line: "Scan one code, then answer your agent from anywhere." }
      : { name, state: "ask", action: "Set up", line: "A phone needs a server address first. Settings asks for it." };
  };
  return [
    agents.length ? agents : [{ name: "Looking…", state: "missing", line: "", disabled: true }],
    [folder
      ? { name: folder, state: "ready", line: `It works inside ${folder} on this ${mac ? "Mac" : "computer"}. Press the word to change it.` }
      : { name: "one folder", state: "missing", action: "Choose", line: "Pick the project it should work on. It works inside that folder." }],
    modes,
    [ring, { name: "stay quiet", state: "ready", line: "No alerts. You will see it when you look." }],
    [phone(true), phone(false), { name: mac ? "this Mac only" : "this computer", state: "ready", line: "You can add a phone later in Settings." }],
    jobs,
  ];
}

export function buttonLabel(word: Word, home: boolean) {
  return word.action ?? (home ? "Done" : "Next");
}

export function setupChoices(words: Word[], far: number, skipped: boolean, dropsFiles: boolean) {
  const [agent, folder, mode, , , job] = words;
  const usable = agent.state === "in" || agent.state === "unknown";
  const harness = usable && !dropsFiles && (!skipped || far > 0) ? agent.harness : undefined;
  const runtimeMode = !skipped || far > 2 ? mode.mode : undefined;
  return {
    harness, runtimeMode,
    fullAccess: folder.state === "ready" && runtimeMode ? runtimeMode === "full-access" : undefined,
    prompt: !skipped && harness && folder.state === "ready" ? job.prompt : undefined,
  };
}
