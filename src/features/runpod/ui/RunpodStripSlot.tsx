import { lazy, memo, Suspense, useSyncExternalStore } from "react";
import { subscribeRunpod } from "../model/runpodStore";
import { chatRun } from "../model/runpodProgressView";

const RunpodStrip = lazy(async () => {
  const module = await import("./RunpodStrip");
  return { default: module.RunpodStrip };
});

// Only a change of run wakes the pane. The row reads progress on its own clock.
export const RunpodStripSlot = memo(function RunpodStripSlot({ chat }: { chat: string }) {
  const select = () => chatRun(chat)?.id;
  const id = useSyncExternalStore(subscribeRunpod, select, select);
  if (!id) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <RunpodStrip key={id} chat={chat} />
    </Suspense>
  );
});
