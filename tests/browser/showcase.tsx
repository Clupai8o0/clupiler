import { createRoot } from "react-dom/client";
import {
  newSession,
  type Block,
  type Session,
} from "../../src/features/sessions/model/session";
import { newTab } from "../../src/features/workspace/model/layout";
import "../../src/styles/index.css";

// The real workspace with made-up chats, for the pictures on the public page
// (site/). No agent runs and no saved session is read.
const root = "/demo/weather";
const others = ["/demo/recipes", "/demo/bikes", "/demo/dotfiles"];
const file = (path: string, additions: number, deletions: number) => ({
  path: `${root}/${path}`,
  relative: path,
  name: path.split("/").pop()!,
  status: "modified",
  additions,
  deletions,
  staged: false,
  unstaged: true,
});
const files = [
  file("src/week/WeekView.tsx", 14, 6),
  file("src/week/week.test.ts", 22, 0),
];
const sessionRows: unknown[] = [];
const answers: Record<string, unknown> = {
  "plugin:event|listen": 0,
  control_load: null,
  mobile_status: { enabled: false },
  reminder_list: [],
  reminder_take_open: null,
  session_checkpoint_status: { files: [] },
  list_project_files: files,
  read_text_file: "",
  git_diff_stats: { files: 2, additions: 36, deletions: 6 },
  resource_usage: { cpuPercent: 12, memoryPressure: 1 },
  list_skills: [],
  git_branch: "main",
  quick_composer_take: null,
  operator_policy_load: null,
  session_list_by_project: sessionRows,
  automations_list: [],
  notes_list: [],
  git_branches: {
    current: "main",
    detached: false,
    branches: [
      { name: "main", current: true, remote: null },
      { name: "week-view", current: false, remote: null },
    ],
  },
  git_worktrees: { worktrees: [], defaultRoot: "/demo" },
  session_get: null,
  remote_machines: [],
  elsewhere_list: [],
  session_checkpoint_turns: [],
  git_github_repositories: [],
  list_external_editors: [],
  harness_quota_load: null,
  provider_account_identity: null,
  automation_runs_recover: [],
  session_set_in_flight: null,
};
const missing = new Set<string>();
const invoke = async (command: string, args?: { path?: string }) => {
  if (command === "operator_path_canonical") return args?.path ?? root;
  if (command in answers) return answers[command];
  if (command === "git_diff_index" || command === "git_diff_files")
    return {
      branch: "week-view",
      head: "demo",
      files,
      additions: 36,
      deletions: 6,
      ahead: 1,
      behind: 0,
      aheadOfDefault: 1,
      headPushed: true,
      remote: null,
      upstream: null,
      defaultBranch: "main",
    };
  if (
    command.startsWith("plugin:") ||
    /^(reminder_|autosave_|keybindings_set|set_window)/.test(command)
  )
    return;
  missing.add(command);
  throw new Error(`Not in the showcase: ${command}`);
};
Object.assign(window, {
  showcaseMissing: missing,
  workspaceInvoke: invoke,
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    },
    transformCallback: () => 0,
    invoke,
  },
});

const now = Date.now();
localStorage.setItem("monocode.pacedReveal", "0");
localStorage.setItem(
  "monocode.recentProjects",
  JSON.stringify(
    [root, ...others].map((path, i) => ({ path, openedAt: now - i * 60_000 })),
  ),
);

let id = 0;
const say = (role: Block["role"], text: string, extra: Partial<Block> = {}) =>
  ({ id: `b${++id}`, role, text, ...extra }) as Block;
const tool = (
  kind: string,
  title: string,
  detail = "",
  status = "completed",
) => say("tool", title, { tool: { title, kind, status, detail } });

const chat = (
  harness: Session["harness"],
  title: string,
  blocks: Block[],
  extra: Partial<Session> = {},
): Session => ({
  ...newSession(harness, root),
  id: `demo-${++id}`,
  title,
  blocks,
  branch: "main",
  ...extra,
});

const week = chat(
  "claude",
  "Week view drops the last day",
  [
    say("user", "The week view only shows six days when the week starts on a Sunday. Find out why and fix it.", {
      startedAt: now - 190_000,
    }),
    tool("read", "Read src/week/WeekView.tsx"),
    tool("search", "Search for startOfWeek"),
    say(
      "assistant",
      "The loop counts from the start of the week to `endOfWeek`, but it stops **before** the last day. On a Monday start the missing day is hidden by the weekend toggle, so only Sunday weeks show the gap.\n\nI changed the check to include the last day and added a test for all seven start days.",
    ),
    tool("edit", "Edit src/week/WeekView.tsx"),
    tool("edit", "Edit src/week/week.test.ts"),
    say("approval", "npm test -- week", {
      approval: { requestId: 7 },
      tool: { title: "npm test -- week", kind: "execute", status: "pending" },
    }),
  ],
  { busy: true, branch: "week-view" },
);
const review = chat(
  "codex",
  "Review the week view fix",
  [
    say("user", "Review the week-view branch. Findings only.", {
      startedAt: now - 640_000,
      durationMs: 74_000,
    }),
    tool("execute", "git diff main...week-view"),
    say(
      "assistant",
      "One finding.\n\n1. **Clock changes.** `addDays` adds 24 hours, so the week the clocks go back shows the same day twice. Use the calendar date instead of the hour count.\n\nThe new test covers every start day. Nothing else in the diff changes behaviour.",
    ),
  ],
  { branch: "week-view" },
);
const tail: Session[] = [
  chat("cursor", "Dark mode for the radar map", [
    say("user", "Give the radar map a dark style.", { startedAt: now - 9e5 }),
    say("assistant", "Working on the tile colours."),
  ], { busy: true }),
  chat("claude", "Cache the forecast for an hour", [
    say("user", "Cache the forecast.", { startedAt: now - 36e5, durationMs: 5e4 }),
    say("assistant", "Done. The forecast is kept for an hour."),
  ]),
  chat("opencode", "Write the release notes", [
    say("user", "Draft the notes for 1.4.", { startedAt: now - 72e5, durationMs: 4e4 }),
    say("assistant", "The draft is in CHANGELOG.md."),
  ]),
];

const sessions = [week, review, ...tail];
const main = newTab(week.id);
main.layout = {
  type: "split",
  id: "demo-split",
  dir: "right",
  sizes: [0.54, 0.46],
  children: [
    { type: "leaf", id: week.id },
    { type: "leaf", id: review.id },
  ],
};
const { default: App } = await import("../../src/app/App");
createRoot(document.getElementById("root")!).render(
  <App
    resumed={{
      sessions,
      tabs: [main, ...tail.map((session) => newTab(session.id))],
      activeTabId: main.id,
      projectCwd: root,
    }}
  />,
);
