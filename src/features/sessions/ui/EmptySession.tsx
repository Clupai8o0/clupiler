import { lazy, type ReactNode, Suspense, useState, useSyncExternalStore } from "react";
import type { SetupActions } from "../../onboarding/ui/SetupGuide";
import { basename } from "../../../platform/tauri/fs";
import { projectKey } from "../../../shared/lib/paths";
import { looksLikeProject } from "../../projects/model/recents";
import {
  loadTabGroupLabels,
  resolveTabGroupLabel,
  subscribeTabGroupLabels,
} from "../../workspace/model/tabGroups";
import {
  loadGridArcadeEnabled,
  subscribeGridArcadeEnabled,
} from "../../settings/model/settings";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { TerminalGridBackground } from "../../terminal/ui/TerminalGridBackground";
import { ProjectHomeSections } from "../../projectHome/ui/ProjectHomeSections";

const SetupGuide = lazy(() => import("../../onboarding/ui/SetupGuide"));

type Props = {
  cwd: string;
  composer?: ReactNode;
  hasChatBackground?: boolean;
  setup?: SetupActions;
  dockedStarters?: HTMLDivElement | null;
};

export function EmptySession({ cwd, composer, hasChatBackground, setup, dockedStarters }: Props) {
  const [starters, setStarters] = useState<HTMLDivElement | null>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const arcadeEnabled = useSyncExternalStore(
    subscribeGridArcadeEnabled,
    loadGridArcadeEnabled,
    () => true,
  );
  const getProjectLabel = () =>
    looksLikeProject(cwd)
      ? resolveTabGroupLabel(
          projectKey(cwd),
          loadTabGroupLabels(),
          basename(cwd),
        )
      : null;
  const project = useSyncExternalStore(
    subscribeTabGroupLabels,
    getProjectLabel,
    getProjectLabel,
  );
  const title = project
    ? `What should we work on in ${project}?`
    : "What should we work on?";

  return (
    <div
      ref={lockOverscroll}
      className={`@container relative flex h-full min-h-0 overflow-y-auto overscroll-none${setup && hasChatBackground ? " bg-background-base/70" : ""}`}
    >
      {arcadeEnabled && !hasChatBackground && !setup ? <TerminalGridBackground /> : null}
      {composer || setup ? (
        // Same box as the docked composer (max-w-4xl, p-1.5), so the input
        // keeps its width when the first message docks it. The spacers center
        // it when there's room. Once the pane is narrower than the composer
        // (or too short), the bottom spacer gives way so the input sits where
        // it will dock, and the title drops so it reads as the docked composer.
        // `overflow-clip` keeps the composer's blur bleed (`::before`) from
        // counting as scrollable overflow once the input is flush with the
        // pane edges, which let the pane scroll a few pixels both ways.
        // `self-start min-h-full` (not a stretched height) lets project home
        // below the composer grow past the pane and scroll instead of clipping.
        <div className="pointer-events-none relative z-10 mx-auto flex min-h-full w-full max-w-4xl min-w-0 flex-1 flex-col self-start overflow-clip px-1.5 pt-6 pb-1.5">
          {/* With project home below, the composer sits a fixed way down
              (under the game) instead of centered, so the sections start
              right under it. */}
          <div
            aria-hidden
            className={
              project && !setup
                ? "h-[clamp(3rem,24vh,14rem)] shrink-0"
                : "flex-[1_1_0px]"
            }
          />
          {setup ? (
            <Suspense fallback={null}>
              <SetupGuide {...setup} cwd={cwd} project={project} starters={composer ? starters : dockedStarters ?? null} />
            </Suspense>
          ) : (
            <div className="pointer-events-auto mb-4 shrink-0 px-2.5 @max-4xl:hidden">
              <h1
                className="truncate text-lg text-content"
                title={project ? cwd : undefined}
              >
                {title}
              </h1>
            </div>
          )}

          {composer ? (
            <div className="pointer-events-auto w-full shrink-0" hidden={!!setup && !project}>{composer}</div>
          ) : null}
          {setup ? (
            // In splits the composer stays docked so changing focus keeps unsent attachments.
            composer ? <div ref={setStarters} className="pointer-events-auto shrink-0" /> : null
          ) : project ? (
            // Slot 13b: project home under the composer. Gone once the first
            // message is sent, because the empty view goes away.
            <div className="pointer-events-auto mt-12 shrink-0 px-2.5 pb-10">
              <ProjectHomeSections project={cwd} variant="inline" />
            </div>
          ) : null}
          <div aria-hidden className={setup ? "flex-[1_1_1.125rem]" : "flex-[1_1_1.125rem] @max-4xl:hidden"} />
        </div>
      ) : project ? (
        // In a split the composer is docked below this view, so project home
        // gets the pane on its own.
        <div className="pointer-events-none relative z-10 mx-auto w-full max-w-4xl self-start px-4 pt-6 pb-10">
          <div className="pointer-events-auto">
            <ProjectHomeSections project={cwd} variant="inline" />
          </div>
        </div>
      ) : null}
    </div>
  );
}
