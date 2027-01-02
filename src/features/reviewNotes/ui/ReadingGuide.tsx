import { useCallback, useMemo, useSyncExternalStore } from "react";
import { canRunHarnessTextPrompt, runHarnessTextPrompt } from "../../../integrations/harness/core/registry";
import { basename } from "../../../platform/tauri/fs";
import { Loader } from "../../../shared/ui/icons";
import { remoteProjectFor } from "../../connections/model/remoteProjects";
import { accountStartError } from "../../providers/model/autoAccount";
import { DEFAULT_PROVIDER_ACCOUNT_ID, supportsProviderAccounts } from "../../providers/model/providerAccounts";
import type { UnifiedDiffFileModel } from "../../source-control/model/unifiedDiffDocument";
import { dropGuide, guideFor, guideSnapshot, startGuide, subscribeGuide, type GuideSnapshot } from "../model/guideRun";
import { canOfferGuide, type GuideFile } from "../model/readingGuide";
import { diffRelativePath } from "../model/viewTicks";
import type { ReviewChat } from "./ReviewChat";

const IDLE: GuideSnapshot = { status: "idle" };

function askAgent(chat: ReviewChat) {
  return async (prompt: string, signal: AbortSignal) => {
    const { harness, cwd, providerAccountId, model } = chat;
    // The same account rule a side question in the chat goes through.
    const refused =
      supportsProviderAccounts(harness) && !remoteProjectFor(cwd)
        ? accountStartError(harness, providerAccountId ?? DEFAULT_PROVIDER_ACCOUNT_ID, cwd)
        : undefined;
    if (refused) {
      throw new Error(refused);
    }
    // No sessionId: the guide must not wait behind the chat's running work.
    return runHarnessTextPrompt({
      harness,
      cwd,
      providerAccountId,
      model,
      prompt,
      signal,
      intent: "plan",
      ephemeral: true,
      timeoutMs: 2 * 60_000,
    });
  };
}

export function useReadingGuide(chat: ReviewChat | undefined, shown: readonly UnifiedDiffFileModel[]) {
  // One row per path: a file can be both staged and unstaged.
  const { files, byPath } = useMemo(() => {
    const byPath = new Map<string, { file: UnifiedDiffFileModel; guide: GuideFile }>();
    for (const file of shown) {
      const path = diffRelativePath(file);
      const held = byPath.get(path);
      if (held) {
        held.guide.additions += file.additions;
        held.guide.deletions += file.deletions;
      } else {
        byPath.set(path, { file, guide: { path, additions: file.additions, deletions: file.deletions } });
      }
    }
    return { files: [...byPath.values()].map((entry) => entry.guide), byPath };
  }, [shown]);
  const paths = useMemo(() => files.map((file) => file.path), [files]);
  const chatId = chat?.chatId;
  const subscribe = useCallback(
    (listener: () => void) => (chatId ? subscribeGuide(chatId, listener) : () => {}),
    [chatId],
  );
  // The chat's guide is one object for every diff view of the chat. Each view
  // works out its own order from it here, so no view hands another a new one.
  const snapshot = useSyncExternalStore(subscribe, () => (chatId ? guideSnapshot(chatId) : IDLE));
  const state = useMemo(() => guideFor(snapshot, paths), [snapshot, paths]);
  const offered =
    !!chat && !!chat.cwd && chat.cwd !== "~" && canOfferGuide(files.length) && canRunHarnessTextPrompt(chat.harness);
  return {
    offered,
    state,
    byPath,
    ask: () => {
      if (chat) {
        startGuide(chat.chatId, files, askAgent(chat));
      }
    },
    close: () => {
      if (chat) {
        dropGuide(chat.chatId);
      }
    },
  };
}

type Guide = ReturnType<typeof useReadingGuide>;

const quiet =
  "shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-content/55 hover:bg-content/5 hover:text-content disabled:cursor-default disabled:opacity-40";

export function ReadingGuideButton({ guide }: { guide: Guide }) {
  if (!guide.offered) {
    return null;
  }
  const writing = guide.state.status === "writing";
  return (
    <button
      type="button"
      data-reading-guide=""
      title={writing ? "Stop writing the reading guide" : undefined}
      onClick={writing ? guide.close : guide.ask}
      className="flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-content/55 hover:bg-content/5 hover:text-content"
    >
      {writing ? <Loader className="size-3 animate-spin" strokeWidth={1.75} /> : null}
      {writing ? "Writing… Stop" : "Reading guide"}
    </button>
  );
}

export function ReadingGuidePanel({ guide, fill, onJump }: { guide: Guide; fill: boolean; onJump: (id: string) => void }) {
  const { state, byPath } = guide;
  if (!guide.offered || (state.status !== "ready" && state.status !== "failed")) {
    return null;
  }
  const reasons = state.status === "ready" ? new Map(state.guide.rows.map((row) => [row.path, row.why])) : null;
  return (
    <div
      data-reading-guide-panel=""
      role="region"
      aria-label="Reading guide"
      className={`shrink-0 overflow-y-auto px-3 py-2 font-sans ${fill ? "max-h-[33%]" : "max-h-64"}`}
    >
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 text-[11px] text-content/45">
          {state.status === "ready" && state.added > 0
            ? `${state.added} ${state.added === 1 ? "file" : "files"} added since this guide`
            : "Reading guide"}
        </span>
        <button type="button" className={quiet} onClick={guide.ask}>
          {state.status === "failed" ? "Try again" : "Refresh"}
        </button>
        <button type="button" data-guide-close="" className={quiet} onClick={guide.close}>
          Close
        </button>
      </div>
      {state.status === "failed" ? (
        <p role="alert" className="py-1 text-[12px] text-content/70">
          {state.error}
        </p>
      ) : (
        <ol>
          {state.order.map((path, index) => {
            const file = byPath.get(path)?.file;
            if (!file) {
              return null;
            }
            return (
              <li key={path}>
                <button
                  type="button"
                  data-guide-row={file.path}
                  title={path}
                  onClick={() => onJump(file.id)}
                  className="flex w-full min-w-0 cursor-pointer items-baseline gap-2 rounded-md px-1 py-0.5 text-left text-[12px] hover:bg-content/5"
                >
                  <span className="w-5 shrink-0 text-right text-[11px] tabular-nums text-content/40">{index + 1}</span>
                  <span className="shrink-0 text-content/90">{basename(file.path)}</span>
                  <span className="min-w-0 text-[11px] text-content/45">{reasons?.get(path)}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
