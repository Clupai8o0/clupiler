import { effortLevelsOf, RESUME_TEXT } from "./effortAsk";
import { effortAutoFor } from "./effortAuto";
import type { HarnessId, Session } from "./session";

/**
 * Asks the agent to name the effort a task needs on its first line, which
 * `effortAsk.ts` reads when the turn ends. Claude and Codex are asked by a hook
 * in their own CLI (`effortAuto` at their spawn); the other agents have no hook
 * that reaches the model in time, so Clupiler asks them with the message.
 */
const ASKED_BY_HOOK: ReadonlySet<HarnessId> = new Set<HarnessId>([
  "claude",
  "codex",
]);

const GUIDE: Record<string, string> = {
  low: "lookup, status, one-line edit",
  medium: "routine edit or small script",
  high: "normal feature, bug fix, review or research",
  xhigh: "unclear scope, planning, architecture or hard debugging",
};

export type EffortNoteInput = {
  /** What the user typed, without what Clupiler adds. */
  text: string;
  hasAttachments?: boolean;
  /**
   * Whether a reply that stops on its line will be sent on. False for a
   * managed worker, an automation or a plan build: stopping would lose the
   * task or report it done too early.
   */
  sentOn: boolean;
};

const STAY_NOTE = `<monocode_effort>
Clupiler adds this for you; the user did not write it, so don't mention it. Nobody sends this turn on, so do the whole task in it. If you were told to end your reply after an "Effort:" line, write that line and carry on with the task instead, whatever effort it names.
</monocode_effort>`;

/**
 * For Claude and Codex, whose hook lets a reply stop on its effort line: keeps
 * this one going. Goes with a message nobody would send on. The hook also looks
 * for the tag, and then does not offer the stop. Null for the other agents,
 * which stop only when `effortNote` says so.
 */
export function effortStayNote(
  session: Pick<Session, "id" | "harness" | "ephemeral">,
): string | null {
  return ASKED_BY_HOOK.has(session.harness) &&
    effortAutoFor(session.id, session.ephemeral)
    ? STAY_NOTE
    : null;
}

/** The text with the note after it, for a message nobody would send on. */
export function withEffortStay(
  session: Pick<Session, "id" | "harness" | "ephemeral">,
  text: string,
): string {
  // A command must reach the agent as typed. The hook skips every text that
  // starts like this, a path too, so there is no stop to talk it out of.
  const note = text.trimStart().startsWith("/")
    ? null
    : effortStayNote(session);
  return note ? `${text}\n\n${note}` : text;
}

/** The note for this turn, or null when its effort is not the model's to set. */
export function effortNote(
  session: Session,
  { text, hasAttachments, sentOn }: EffortNoteInput,
): string | null {
  if (ASKED_BY_HOOK.has(session.harness)) {
    return sentOn ? null : effortStayNote(session);
  }
  if (!effortAutoFor(session.id, session.ephemeral)) {
    return null;
  }
  const typed = text.trim();
  // "go", "continue", "yes please": the task is the one already under way.
  if (!hasAttachments && typed.split(/\s+/).length < 3) {
    return null;
  }
  const levels = effortLevelsOf(session);
  if (!levels) {
    return null;
  }
  const { current, choices, canRaise } = levels;
  const guide = choices
    .map((level) => {
      const use = GUIDE[level === "extra-high" ? "xhigh" : level.toLowerCase()];
      return use ? `${level} = ${use}` : level;
    })
    .join("; ");
  const next =
    canRaise && sentOn && !RESUME_TEXT.test(typed)
      ? `If <needed> is higher than ${current}, end your reply right after that line: no tool calls and no other text. Clupiler raises the effort and sends "Continue at <needed> effort." at once, and you do the task then. Otherwise write the line and carry on with the task; a lower level applies from the next message.`
      : "Write the line, then do the task now, whatever <needed> is.";
  return `<monocode_effort>
REQUIRED FIRST LINE. Clupiler adds this for you; the user did not write it, so don't mention it. Your effort in this chat is ${current}. Your reply must begin with exactly this line, before anything else and before any tool call:
Effort: ${current} now, <needed> needed (<reason in 6 words or fewer>)
Pick <needed> from: ${guide}. Clupiler reads the line and switches this chat to <needed>, up or down, so pick what this task needs, lower too when it is simple.
${next}
</monocode_effort>`;
}
