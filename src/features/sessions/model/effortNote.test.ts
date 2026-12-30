import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { effortChangeFor, parseEffortLine, resumeLevelFor } from "./effortAsk";
import {
  effortNote,
  effortStayNote,
  withEffortStay,
  type EffortNoteInput,
} from "./effortNote";
import { resetHarnessModelOverlays, setHarnessModels } from "./models";
import type { HarnessId, Session } from "./session";

const mono = vi.hoisted(() => ({ session: false, habit: false }));
vi.mock("../../monos/model/mono", async (original) => ({
  ...(await original<object>()),
  isMonoSession: () => mono.session,
}));
vi.mock("../../monos/model/monoHabits", async (original) => ({
  ...(await original<object>()),
  isHabitRun: () => mono.habit,
}));

const TASK: EffortNoteInput = { text: "Refactor the parser", sentOn: true };

function session(
  harness: HarnessId,
  id: string,
  values: string[],
  current: string | undefined,
  extra?: Partial<Session>,
): Session {
  const model = `${harness}:some-model`;
  setHarnessModels(harness, [
    {
      id: model,
      harness,
      name: "Some Model",
      settings: [
        {
          id,
          label: "Effort",
          kind: "select",
          value: values[0]!,
          options: values.map((value) => ({ value, label: value })),
        },
      ],
    },
  ]);
  return {
    id: "s1",
    harness,
    model,
    modelSettings: current ? { [id]: current } : {},
    blocks: [],
    ...extra,
  } as unknown as Session;
}

beforeEach(() => {
  mono.session = false;
  mono.habit = false;
});
afterAll(() => resetHarnessModelOverlays());

const STOP = "end your reply right after that line";

describe("effortNote", () => {
  it.each([
    ["cursor", "reasoning_effort"],
    ["cursor", "reasoning"],
    ["antigravity", "effort"],
    ["grok", "effort"],
    ["opencode", "variant"],
    ["pi", "thinking"],
    ["omp", "thinking"],
    ["fx", "effort"],
    ["hermes", "effort"],
    ["devin", "effort"],
  ] as const)("asks %s through its %s setting", (harness, id) => {
    const target = session(harness, id, ["xhigh", "high", "medium", "low"], "medium");
    const note = effortNote(target, TASK)!;
    expect(note).toContain("Effort: medium now, <needed> needed");
    expect(note).toContain(STOP);
    // The line it asks for is one the app acts on.
    const line = "Effort: medium now, high needed (wide refactor)";
    expect(parseEffortLine(line)).toEqual({ now: "medium", needed: "high" });
    const ended = {
      ...target,
      blocks: [
        { id: "u", role: "user", text: TASK.text },
        { id: "a", role: "assistant", text: line },
      ],
    } as Session;
    const change = effortChangeFor(ended);
    expect(change).toEqual({ settingId: id, value: "high", direction: "raised" });
    expect(resumeLevelFor(ended, change)).toBe("high");
  });

  it("leaves Claude and Codex to their own hook", () => {
    expect(effortNote(session("claude", "effort", ["low", "high"], "low"), TASK)).toBeNull();
    expect(
      effortNote(session("codex", "reasoningEffort", ["low", "high"], "low"), TASK),
    ).toBeNull();
  });

  it.each(["claude", "codex"] as const)(
    "tells %s to finish a turn nobody would send on",
    (harness) => {
      const target = session(harness, "effort", ["low", "high"], "low");
      const note = effortNote(target, { ...TASK, sentOn: false })!;
      // The tag the effort hook looks for before it offers the stop.
      expect(note).toMatch(/^<monocode_effort>\n/);
      expect(note).toContain("do the whole task in it");
      expect(note).not.toContain(STOP);
      // The hook also asks after a short message, once anything is added to it.
      expect(effortNote(target, { text: "go", sentOn: false })).toBe(note);
      expect(withEffortStay(target, "Fix it")).toBe(`Fix it\n\n${note}`);
      expect(withEffortStay(target, "/compact")).toBe("/compact");
    },
  );

  it("adds no such note where the hook is off or there is none", () => {
    const claude = session("claude", "effort", ["low", "high"], "low");
    const cursor = session("cursor", "effort", ["low", "high"], "low");
    expect(withEffortStay(cursor, "Fix it")).toBe("Fix it");
    expect(effortStayNote({ ...claude, ephemeral: true })).toBeNull();
    mono.habit = true;
    expect(effortNote(claude, { ...TASK, sentOn: false })).toBeNull();
    mono.habit = false;
    mono.session = true;
    expect(effortStayNote(claude)).toBeNull();
  });

  it("offers only the levels the model has, up to Extra High", () => {
    const note = effortNote(
      session("cursor", "reasoning", ["none", "low", "extra-high", "max"], "low"),
      TASK,
    )!;
    expect(note).toContain("from: low = ");
    expect(note).toContain("extra-high = unclear scope");
    expect(note).not.toContain("medium =");
    expect(note).not.toContain("max");
    expect(note).not.toContain("none");
  });

  it("uses the model's default when the session has no level of its own", () => {
    expect(
      effortNote(session("grok", "effort", ["high", "low"], undefined), TASK),
    ).toContain("Effort: high now");
  });

  it("does not stop when nothing would be sent on", () => {
    const low = session("grok", "effort", ["low", "high"], "low");
    expect(effortNote(low, { ...TASK, sentOn: false })).not.toContain(STOP);
    expect(
      effortNote(low, { ...TASK, text: "Continue at high effort." }),
    ).not.toContain(STOP);
    const top = session("grok", "effort", ["low", "high"], "high");
    expect(effortNote(top, TASK)).not.toContain(STOP);
  });

  it("skips short follow-ups, unless they come with a file", () => {
    const low = session("grok", "effort", ["low", "high"], "low");
    expect(effortNote(low, { ...TASK, text: "keep going" })).toBeNull();
    expect(effortNote(low, { ...TASK, text: "  " })).toBeNull();
    expect(
      effortNote(low, { ...TASK, text: "fix this", hasAttachments: true }),
    ).not.toBeNull();
  });

  it("is silent when the model has nothing to switch to", () => {
    expect(effortNote(session("grok", "effort", ["high"], "high"), TASK)).toBeNull();
    expect(
      effortNote(session("opencode", "variant", ["high", "max"], "high"), TASK),
    ).toBeNull();
    expect(effortNote(session("fx", "effort", ["auto", "high"], "auto"), TASK)).toBeNull();
    expect(
      effortNote(session("grok", "fast", ["low", "high"], "low"), TASK),
    ).toBeNull();
  });

  it("is silent for Monos, habit runs and hidden helper chats", () => {
    const low = session("grok", "effort", ["low", "high"], "low");
    expect(effortNote({ ...low, ephemeral: true } as Session, TASK)).toBeNull();
    mono.session = true;
    expect(effortNote(low, TASK)).toBeNull();
    mono.session = false;
    mono.habit = true;
    expect(effortNote(low, TASK)).toBeNull();
  });
});
