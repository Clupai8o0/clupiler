import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Modal } from "../../../shared/ui/Modal";
import type { Session } from "../../sessions/model/session";
import { useAsleepSet } from "../hooks/useAsleep";
import { useHealthUsage } from "../hooks/useHealthUsage";
import { formatCpu, formatMemoryBytes } from "../model/formatUsage";
import { healthChats } from "../model/healthChats";
import { closeHealthPanel, useHealthPanelOpen } from "../model/healthPanelStore";
import { chatIdOfChild, healthRows, type HealthRow } from "../model/healthRows";
import { canSleepChat, sleepChat, type SleepChatDeps } from "../model/sleepChat";
import { AsleepMark } from "./AsleepMark";
import "./HealthPanel.css";

type Props = {
  sessions: readonly Session[];
  sleep: SleepChatDeps;
  onOpenChat: (id: string) => void;
  inboxAskId?: string;
  onOpenInbox?: () => void;
  monoViewId?: string | null;
  onFocusPane?: (id: string) => void;
  onNavigate?: () => void;
};

const stateLabel = {
  working: "Working",
  idle: "Idle",
  asleep: "Asleep",
  "not measured": "Not measured",
};

const stillWorking = "Still working. Try Stop first.";

function memory(bytes: number | null) {
  return bytes ? formatMemoryBytes(bytes) : "–";
}

function dismiss(event?: MouseEvent) {
  // A click on the backdrop would blur the control we return to.
  event?.preventDefault();
  closeHealthPanel();
}

function focusInPanel() {
  return !!document.activeElement?.closest(".health-panel");
}

function keepFocusInside() {
  // A turn ending can focus the composer. Leave a newer dialog alone.
  if (!document.activeElement?.closest('[role="dialog"]')) {
    document.querySelector<HTMLButtonElement>(".health-panel header button")?.focus({ preventScroll: true });
  }
}

function keepTabInside(event: KeyboardEvent) {
  if (event.key !== "Tab" || event.defaultPrevented || !(event.target instanceof Element)) {
    return;
  }
  const dialog = document.querySelector(".health-panel");
  if (!dialog || !dialog.contains(event.target)) {
    return;
  }
  const buttons = dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
  const first = buttons[0];
  const last = buttons[buttons.length - 1];
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function HealthPanel(props: Props) {
  // The shortcut can open this above a picker or another modal. Claim Escape
  // before their listeners, but only while focus is in this panel.
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && focusInPanel()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeHealthPanel();
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, []);
  return useHealthPanelOpen() ? <HealthDialog {...props} /> : null;
}

function HealthDialog({
  sessions, sleep, onOpenChat, inboxAskId, onOpenInbox, monoViewId, onFocusPane, onNavigate,
}: Props) {
  const navigating = useRef(false);
  const asleep = useAsleepSet();
  const { processes, app, failed } = useHealthUsage();
  // Scheduled runs and closed Inbox discussions have no chat to switch to.
  const open = sessions.filter((chat) => !chat.ephemeral && (!chat.inboxAsk || chat.id === inboxAskId));
  const chats = healthChats(open, sleep, asleep, app !== null);
  const running = processes ?? [];
  const rows = healthRows(running, chats, app ?? { memoryBytes: 0, cpuPercent: 0 });
  const measured = new Set(chats.filter((chat) => chat.measured).map((chat) => chat.id));
  const agents = running.filter((p) => p.agent && measured.has(chatIdOfChild(p.sessionId)));
  const total = rows.reduce((sum, row) => sum + (row.kind === "chat" ? row.memoryBytes ?? 0 : 0), 0);
  const summary = app === null ? "Not measured" : processes
    ? `${agents.length} ${agents.length === 1 ? "agent" : "agents"}, ${memory(total)}`
    : "…";

  useLayoutEffect(() => {
    // Modal focuses its close button in a passive effect.
    const previous = document.activeElement;
    document.addEventListener("keydown", keepTabInside);
    document.addEventListener("focusin", keepFocusInside);
    return () => {
      document.removeEventListener("keydown", keepTabInside);
      document.removeEventListener("focusin", keepFocusInside);
      if (!navigating.current && previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  useLayoutEffect(() => {
    // Removing a focused Sleep button does not fire focusin.
    if (document.activeElement === document.body) {
      keepFocusInside();
    }
  });

  function selectChat(id: string) {
    // Focusing the previous composer would select its pane again.
    navigating.current = true;
    closeHealthPanel();
    onNavigate?.();
    // Reopening the same view does not select its composer.
    if (id === monoViewId || id === inboxAskId) {
      onFocusPane?.(id);
    }
    if (id === inboxAskId && onOpenInbox) {
      onOpenInbox();
    } else {
      onOpenChat(id);
    }
  }

  return (
    <Modal title="Machine health" onClose={dismiss} fitViewport ownsEscape={focusInPanel}
      className="health-panel" description={summary}>
      <div className="px-2 pt-3 pb-4 text-[12px] text-content">
        {failed && (
          <p role="status" className="px-2 pb-2 text-content/65">Could not read the numbers. Trying again.</p>
        )}
        <div className="health-columns px-2 pb-1 text-[11px] font-medium text-content/60">
          <span>Chat</span>
          <span className="text-right">Memory</span>
          <span className="text-right">CPU</span>
        </div>
        {chats.length === 0 && <p className="px-2 py-3 text-content/65">No chats are open.</p>}
        <ul>
          {rows.map((row) => (
            <UsageRow
              key={`${row.kind}:${row.id}`}
              row={row}
              sleep={sleep}
              onOpenChat={selectChat}
              loading={row.kind === "app" ? app === undefined : !processes}
            />
          ))}
        </ul>
      </div>
    </Modal>
  );
}

type RowProps = Pick<Props, "sleep" | "onOpenChat"> & { row: HealthRow; loading: boolean };

function UsageRow({ row, sleep, onOpenChat, loading }: RowProps) {
  const chatButton = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const isChat = row.kind === "chat";
  const asleep = row.state === "asleep";
  const hasUsage = row.kind === "app" ? !!row.memoryBytes : row.processes > 0;

  useEffect(() => {
    if (message) {
      const timer = setTimeout(() => setMessage(""), 4000);
      return () => clearTimeout(timer);
    }
  }, [message]);

  async function putToSleep(event: MouseEvent<HTMLButtonElement>) {
    // Only a click on Stop and sleep can interrupt a turn.
    if (row.action === "sleep" && sleep.isWorking(row.id)) {
      setMessage(stillWorking);
      return;
    }
    // The Sleep control disappears when its agent exits.
    if (document.activeElement === event.currentTarget) {
      chatButton.current?.focus({ preventScroll: true });
    }
    setMessage("");
    setPending(true);
    try {
      if ((await sleepChat(row.id, sleep)) === "still-working") {
        setMessage(stillWorking);
      }
    } catch {
      setMessage("Could not sleep this chat. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <li
      data-health-chat={isChat ? row.id : undefined}
      data-memory-bytes={row.memoryBytes || undefined}
      className={`health-columns relative rounded-lg px-2 ${asleep ? "text-content/60" : "text-content"} ${
        isChat ? "hover:bg-content/5" : "py-1.5"
      }`}
    >
      {isChat ? (
        <button
          ref={chatButton}
          type="button"
          title={row.title}
          className="min-w-0 rounded-md py-1.5 text-left after:absolute after:inset-0 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none active:text-accent"
          onClick={() => onOpenChat(row.id)}
        >
          <span className="block truncate font-medium">{row.title}</span>
          <span className="flex items-center gap-1 text-[11px] text-content/60">
            {asleep && <AsleepMark />}
            {row.state && stateLabel[row.state]}
          </span>
        </button>
      ) : <span className="font-medium">{row.title}</span>}
      <span className="text-right">{loading ? "…" : memory(row.memoryBytes)}</span>
      <span className="text-right">
        {loading ? "…" : hasUsage && row.cpuPercent !== null ? formatCpu(row.cpuPercent) : "–"}
      </span>
      {(pending || (row.action && canSleepChat(row.id, sleep))) && (
        <button
          key={row.action}
          type="button"
          data-health-sleep=""
          disabled={pending}
          onClick={putToSleep}
          className="relative min-h-7 justify-self-end rounded-md bg-content/5 px-2 text-[11px] font-medium text-content/80 hover:bg-content/10 hover:text-content focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none active:bg-content/15 disabled:opacity-60"
        >
          {pending ? "Sleeping…" : row.action === "sleep" ? "Sleep" : "Stop and sleep"}
        </button>
      )}
      {message && <p role="status" className="col-span-full pb-1.5 text-content/70">{message}</p>}
    </li>
  );
}
