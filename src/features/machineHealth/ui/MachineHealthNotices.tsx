import { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import { GlassBackdrop } from "../../../app/shell/GlassBackdrop";
import { LAYER } from "../../../shared/lib/layers";
import { X } from "../../../shared/ui/icons";
import { Modal } from "../../../shared/ui/Modal";
import type { InboxSessionPortal } from "../../inbox/ui/InboxDiscussionPanel";
import { ResourcePressureNotice } from "../../notifications/ui/ResourcePressureNotice";
import type { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { useBreaker } from "../hooks/useBreaker";
import { breakerNotice } from "../model/breakerMessage";
import type { SleepChatDeps } from "../model/sleepChat";

type Props = {
  store: SessionStateStore;
  sleep: SleepChatDeps;
  onStop: (id: string, managed?: boolean) => void | Promise<unknown>;
  onOpenChat: (id: string) => void;
  onShowAsk: (portal: InboxSessionPortal | null) => void;
  onOpenSettings: (section: "providers", anchor: string) => void;
  onPressureChange?: (active: boolean) => void;
  chipHost?: HTMLElement | null;
  insetChip?: boolean;
};

export function MachineHealthNotices({ store, sleep, onStop, onOpenChat, onOpenSettings, onShowAsk, ...pressure }: Props) {
  const { notices, dismiss } = useBreaker(store, sleep);
  // Inbox chats have no tab. Move the existing pane so its draft stays with it.
  const [askId, setAskId] = useState<string>();
  const ask = askId && store.session(askId)?.inboxAsk;
  const showAsk = useCallback((host: HTMLDivElement | null) => {
    onShowAsk(askId && host ? { sessionId: askId, host } : null);
  }, [askId, onShowAsk]);
  function openChat(id: string) {
    if (store.session(id)?.inboxAsk) {
      setAskId(id);
    } else {
      onOpenChat(id);
    }
  }
  return (
    <>
      <ResourcePressureNotice
        sessions={store.ref}
        sleep={sleep}
        onStopAgent={(id) => onStop(id, true)}
        onStopSession={onStop}
        {...pressure}
      />
      {ask && (
        <Modal title={ask.title} size="lg" className="h-[80dvh]" onClose={() => setAskId(undefined)}>
          <div ref={showAsk} className="flex min-h-0 flex-1 flex-col" />
        </Modal>
      )}
      {notices.length > 0 && createPortal(
        <div
          data-waits-for-setup=""
          style={{ zIndex: LAYER.toast }}
          className="fixed bottom-[42px] left-3 flex max-h-[65dvh] w-[min(340px,calc(100vw-24px))] flex-col gap-2 overflow-y-auto overscroll-contain"
        >
          {notices.map((notice) => (
            <section
              key={notice.id}
              data-breaker-chat={notice.chatId}
              role="status"
              className="relative isolate shrink-0 rounded-xl border border-content/10 text-content shadow-xl"
            >
              <GlassBackdrop />
              <div className="relative z-[1] p-3 text-[12px]">
                <p className="pr-6 leading-relaxed [overflow-wrap:anywhere]">{breakerNotice(notice)}</p>
                <button
                  type="button"
                  aria-label={`Dismiss memory notice for ${notice.title}`}
                  className="absolute top-2 right-2 grid size-6 place-items-center rounded-md text-content/50 hover:bg-content/10 hover:text-content"
                  onClick={() => dismiss(notice.id)}
                >
                  <X className="size-3" />
                </button>
                <div className="mt-2 flex gap-1 font-medium">
                  <button type="button" className="rounded-md bg-content/8 px-2 py-1 hover:bg-content/12"
                    onClick={() => openChat(notice.chatId)}>
                    Open chat
                  </button>
                  <button type="button" className="rounded-md px-2 py-1 text-content/70 hover:bg-content/10 hover:text-content"
                    onClick={() => onOpenSettings("providers", "chat-memory-limit")}>
                    Change limit
                  </button>
                </div>
              </div>
            </section>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}
