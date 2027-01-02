import { lazy, memo, Suspense, useSyncExternalStore } from "react";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { chatRuns } from "../model/runpodProgressView";

const RunpodStrip = lazy(async () => {
  const module = await import("./RunpodStrip");
  return { default: module.RunpodStrip };
});

const RunpodAskCard = lazy(async () => {
  const module = await import("./RunpodAskCard");
  return { default: module.RunpodAskCard };
});

// Only a change of run or card presence wakes the pane. The row reads progress on its own clock.
export const RunpodStripSlot = memo(function RunpodStripSlot({ chat }: { chat: string }) {
  const select = () => chatRuns(chat).map((run) => run.id).join(",");
  const id = useSyncExternalStore(subscribeRunpod, select, select);
  const hasCard = () => {
    const snapshot = runpodView().snapshot;
    return !!snapshot?.hasKey && (snapshot.quotes.some((item) => item.chat === chat) ||
      snapshot.asks.some((item) => item.chat === chat));
  };
  const card = useSyncExternalStore(subscribeRunpod, hasCard, hasCard);
  if (!id && !card) {
    return null;
  }
  return (
    <>
      {!!id && <Suspense fallback={null}><RunpodStrip key={id} chat={chat} /></Suspense>}
      {card && <Suspense fallback={null}><RunpodAskCard chat={chat} /></Suspense>}
    </>
  );
});
