import { useSyncExternalStore } from "react";
import { BellOff } from "../../../shared/ui/icons";
import { isMuted, subscribeMuted } from "../model/mute";

export const mutedLabel = "Muted: no sounds or banners";

/** The bell-off mark on a muted chat's row. */
export function MutedMark({ sessionId, size = "size-3.5" }: { sessionId: string; size?: string }) {
  const muted = useSyncExternalStore(subscribeMuted, () => isMuted(sessionId));
  if (!muted) return null;
  return (
    <span
      role="img"
      title={mutedLabel}
      aria-label={mutedLabel}
      data-session-muted
      className={`inline-flex shrink-0 items-center text-content/45 ${size}`}
    >
      <BellOff className="size-full" aria-hidden />
    </span>
  );
}
