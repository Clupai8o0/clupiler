import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Phase 14c, step 9: a chat's turn code lives in the feature folders, and
// App.tsx only wires it up. Each piece of the move names what must no longer
// be defined in App.tsx; a piece is added to LANDED in the commit that moves
// it. A name may still be read there from a hook's result
// (`const { onStop } = useTurnHooks(...)`): only a definition counts.
const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

const PIECES: Record<string, { defined: string[]; imported?: string[] }> = {
  helpers: {
    defined: ["runtimeEligible", "runsElsewhere", "chatRuntime", "takesSendOn", "finishesInTurn", "SubmitOptions"],
  },
  handbacks: {
    defined: [
      "postHandback", "deliverHandback", "holdClosedChat", "writeHolds", "handbackWrites", "handedBack",
      "updateLead", "appendToMono", "decideMonoBlock", "queueMonoSessionCompletion", "monoCompletionBatches",
    ],
  },
  opening: {
    defined: ["ensureOpenSession", "openMonoChat", "unreadOpens", "everSaved", "sawInFlight", "inFlightSyncKey"],
    imported: ["inFlightRefs", "replaceInFlightSessions"],
  },
  queueAndLimit: {
    defined: [
      "onUsageLimitDismiss", "onUsageLimitResumeAtReset", "onUsageLimitResume", "onUsageLimitAccountChange",
      "stopLimitedTurn", "queuePausedByUser", "usageLimitTick", "armedResumes", "loadingResumes",
      "recoveredLimits", "usageResumingRef", "usageResetLookups", "previouslyUnlimited",
      "queueRuntime", "dispatchWindowQueue", "onResumeQueue", "onMoveQueuedMessage", "onDeleteQueuedMessage",
      "onEditQueuedMessage", "onSteerQueuedMessage", "holdQueue", "releaseQueue",
    ],
  },
  handoff: {
    defined: [
      "onFreshHandoff", "freshHandoffAccount", "freshHandoffElsewhere", "freshHandoffTarget", "pendingContinue",
      "continueKeys", "continueAllowed", "holdContinueQueue", "runContinue",
    ],
  },
  turns: {
    defined: [
      "compactTurn", "onCompactContext", "autoContinueKey", "runtimeRestoreChecked", "onApproval",
      "onQuestionReply", "onQuestionInteraction", "onStop", "cancelLocalTurn", "localCancels", "takeFromMoved",
      "waitForOutgoing", "releaseMovedRuntime", "shownMonoBubble",
    ],
    imported: [
      "markTurnCutOff", "keepHarnessQuestionOpen",
      "compactHarnessContext",
    ],
  },
};

// Pieces whose code has left App.tsx.
const LANDED = ["helpers", "handbacks", "queueAndLimit", "opening", "turns", "handoff"];

// App.tsx only loses code: lower this with every piece, never raise it.
const MAX_LINES = 17_701;

function defines(name: string): boolean {
  return new RegExp(
    `(^|\\n)\\s*(export\\s+)?(async\\s+)?(function\\s+${name}\\b|(const|let|var)\\s+${name}\\s*[=:]|(const|let)\\s+\\[\\s*${name}\\b|type\\s+${name}\\s*[=<]|interface\\s+${name}\\b)`,
  ).test(source);
}

describe("App.tsx holds no turn code", () => {
  it.each(LANDED)("the %s piece is defined elsewhere", (piece) => {
    const { defined, imported = [] } = PIECES[piece]!;
    expect(defined.filter(defines)).toEqual([]);
    expect(imported.filter((name) => new RegExp(`\\b${name}\\b`).test(source))).toEqual([]);
  });

  it("has landed every piece", () => {
    // A piece taken off the list would skip its check without a word.
    expect([...LANDED].sort()).toEqual(Object.keys(PIECES).sort());
  });

  it("does not grow", () => {
    // Count newlines like wc -l, excluding the empty entry after the last one.
    expect(source.split("\n").length - 1).toBeLessThanOrEqual(MAX_LINES);
  });
});
