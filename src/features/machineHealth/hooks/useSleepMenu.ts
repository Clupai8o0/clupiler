import { useMemo } from "react";
import { message } from "@tauri-apps/plugin-dialog";
import { hasWarmHarnessSession } from "../../../integrations/harness";
import { canSleepChat, sleepChat, type SleepChatDeps } from "../model/sleepChat";
import { useAsleep } from "./useAsleep";

export function useSleepMenu(chatId: string | undefined, deps?: SleepChatDeps) {
  const asleep = useAsleep(chatId ?? "");
  // Keep Archive from moving under the pointer or keyboard focus while open.
  const opened = useMemo(() => {
    if (!chatId || !deps || !canSleepChat(chatId, deps)) {
      return;
    }
    const harness = deps.harnessOf(chatId);
    const working = deps.isWorking(chatId);
    if (harness && (working || hasWarmHarnessSession(harness, chatId))) {
      return { working, harness };
    }
  }, [chatId, deps]);
  if (!chatId || !deps || !opened) {
    return;
  }

  const { working, harness } = opened;
  const disabled = asleep || deps.harnessOf(chatId) !== harness || !canSleepChat(chatId, deps) ||
    (!working && !hasWarmHarnessSession(harness, chatId));
  const pick = async () => {
    if (disabled || deps.harnessOf(chatId) !== harness ||
      (!deps.isWorking(chatId) && !hasWarmHarnessSession(harness, chatId))) {
      return;
    }
    // Choosing Sleep never gives permission to stop a new turn.
    const result = !working && deps.isWorking(chatId)
      ? "still-working"
      : await sleepChat(chatId, deps);
    if (result === "still-working") {
      await message("This chat is still working.", { kind: "info" });
    }
  };
  return {
    item: { kind: "item" as const, id: "sleep", label: working ? "Stop and sleep" : "Sleep", disabled },
    pick: () => void pick().catch(() => message("Could not put this chat to sleep.", { kind: "error" })),
  };
}
