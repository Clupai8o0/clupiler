import MoonIcon from "@hugeicons/core-free-icons/MoonIcon";
import { HugeiconsIcon } from "@hugeicons/react";

export const asleepLabel = "Asleep. The next message wakes it.";

export function AsleepMark() {
  return (
    <span
      role="img"
      title={asleepLabel}
      aria-label={asleepLabel}
      className="inline-flex size-3.5 shrink-0 items-center text-content/55"
    >
      <HugeiconsIcon icon={MoonIcon} className="size-full" strokeWidth={1.75} aria-hidden />
    </span>
  );
}
