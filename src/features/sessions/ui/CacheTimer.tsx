import { memo, useEffect, useMemo, useReducer } from "react";
import { usePowerSaving } from "../../power/model/powerMode";
import { powerTimer } from "../../power/model/powerTimers";
import { cacheLeft, latestFinishedTurn, type CacheChat } from "../model/promptCache";

const MINUTE = 60_000;

export const CacheTimer = memo(function CacheTimer({ chat }: { chat: CacheChat })
{
  const saving = usePowerSaving();
  const [, tick] = useReducer((count: number) => count + 1, 0);
  const turn = useMemo(() => chat.busy ? undefined : latestFinishedTurn(chat), [chat]);
  const end = (turn?.startedAt ?? 0) + (turn?.durationMs ?? 0);
  const readNow = useMemo(() => {
    // If the clock moved back during the turn, its recorded end can be in
    // the future. Start counting now and still count time spent asleep.
    let base = end - performance.now();
    return () => {
      const elapsed = performance.now();
      base = Math.max(base, Date.now() - elapsed);
      return Math.floor(base + elapsed);
    };
  }, [turn?.id, end]);
  const now = readNow();
  const cache = cacheLeft(chat, now);
  const left = cache?.leftMs ?? 0;
  const unit = saving || left > MINUTE ? MINUTE : 1_000;
  // Align with the turn's end even when a chat opens halfway through a minute.
  const next = left > 0 ? now + (left % unit || unit) : null;
  useEffect(() => {
    if (next == null) {
      return;
    }
    return powerTimer(tick, unit, "clock", Math.max(1, next - readNow()));
  }, [next, unit, readNow]);

  if (!cache) {
    return null;
  }
  const seconds = Math.ceil(left / 1_000);
  const time = unit === MINUTE
    ? `${Math.ceil(left / MINUTE)} min`
    : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <span
      data-cache-timer
      title="The provider keeps this chat ready for a while after each turn. After that the next message is re-read at full price."
      className={`shrink-0 text-[11px] leading-none whitespace-nowrap tabular-nums ${left ? "text-content/55" : "text-content/35"}`}
    >
      {left ? `cache ${cache.exact ? "" : "~"}${time}` : "cache ended"}
    </span>
  );
});
