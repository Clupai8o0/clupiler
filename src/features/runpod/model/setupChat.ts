import { useEffect, useRef } from "react";

/** Fired on `window`; App.tsx opens a new chat with `/runpod` in the message box. */
export const RUNPOD_CHAT_EVENT = "monocode:runpod-chat";

export function requestRunpodChat(): void {
  window.dispatchEvent(new Event(RUNPOD_CHAT_EVENT));
}

/** A double click opens one chat. */
export function useRunpodSetupChat(open: () => void) {
  const last = useRef<number | null>(null);
  useEffect(() => {
    function receive() {
      const now = Date.now();
      if (last.current !== null && now - last.current < 2_000) {
        return;
      }
      last.current = now;
      open();
    }
    window.addEventListener(RUNPOD_CHAT_EVENT, receive);
    return () => window.removeEventListener(RUNPOD_CHAT_EVENT, receive);
  }, [open]);
}
