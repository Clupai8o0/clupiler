/** A task split into goals, shown as video chapters above the chat box. */
export type ProgressGoal = {
  text: string;
  /** The agent's own estimate, in milliseconds. */
  estMs: number;
  /** Small steps inside the goal, shown when it is hovered. */
  steps?: string[];
  /** Working time spent on it so far, up to `SessionProgress.since`. */
  spentMs: number;
  /** The chat's last block when the goal started: where a click jumps to. */
  blockId?: string;
};

export type SessionProgress = {
  goals: ProgressGoal[];
  /** The goal being worked on; `goals.length` once every goal is finished. */
  current: number;
  /** Set while the clock runs. Time since then belongs to the current goal. */
  since?: number;
  /** When the last goal finished. */
  endedAt?: number;
};

/** One `progress` call: action set | next | update | clear, plus goals and to. */
export type ProgressOp = {
  action: "set" | "next" | "update" | "clear";
  goals?: { text: string; estMs: number; steps?: string[] }[];
  /** With `next`: the 1-based goal to start; one past the last finishes all. */
  to?: number;
};
