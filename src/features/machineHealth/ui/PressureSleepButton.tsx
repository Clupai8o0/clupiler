import { useAsleep } from "../hooks/useAsleep";
import { canSleepChat, sleepChat, type SleepChatDeps } from "../model/sleepChat";

type Props = {
  id: string;
  title: string;
  sleep: SleepChatDeps;
  disabled: boolean;
  stopWork: (key: string, stop: () => Promise<void>) => Promise<void>;
};

export function PressureSleepButton({ id, title, sleep, disabled, stopWork }: Props) {
  if (useAsleep(id) || !canSleepChat(id, sleep)) {
    return null;
  }
  const label = sleep.isWorking(id) ? "Stop and sleep" : "Sleep";
  return (
    <button
      type="button"
      data-sleep-chat={id}
      aria-label={`${label} ${title}`}
      disabled={disabled}
      className="h-7 shrink-0 rounded-md bg-content/6 px-2.5 text-[12px] text-content/70 hover:bg-content/10 hover:text-content disabled:opacity-40"
      onClick={() => void stopWork(`sleep:${id}`, async () => {
        if (await sleepChat(id, sleep) !== "asleep") {
          throw new Error("The chat did not go to sleep.");
        }
      })}
    >
      {label}
    </button>
  );
}
