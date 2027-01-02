import { Moon } from "../../../shared/ui/icons";

export const asleepLabel = "Asleep. The next message wakes it.";

export function AsleepMark() {
  return (
    <span
      role="img"
      title={asleepLabel}
      aria-label={asleepLabel}
      className="inline-flex size-3.5 shrink-0 items-center text-content/55"
    >
      <Moon className="size-full" aria-hidden />
    </span>
  );
}
