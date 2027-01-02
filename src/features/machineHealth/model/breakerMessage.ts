import { formatMemoryBytes } from "../../notifications/model/resourcePressure";
import type { BreakerTrip } from "./breakerLoop";

type Amounts = Pick<BreakerTrip, "memoryBytes" | "capBytes">;

function memory(bytes: number) {
  return formatMemoryBytes(bytes).replace(".0 GB", " GB");
}

function reason({ memoryBytes, capBytes }: Amounts) {
  const limit = memory(capBytes);
  let used = memory(memoryBytes);
  if (used === limit) {
    // A small overage can round back to the limit on both sides.
    const gb = Number((memoryBytes / 1024 ** 3).toFixed(2));
    if (gb <= capBytes / 1024 ** 3 || gb === Number.parseFloat(limit) || capBytes < 1024 ** 3) {
      return `it was using just over the ${limit} memory limit.`;
    }
    used = `${gb} GB`;
  }
  return `it was using ${used} of memory, over the ${limit} limit.`;
}

export function breakerNote(amounts: Amounts) {
  return `Clupiler stopped this chat: ${reason(amounts)} Send a message to wake it.`;
}

export function breakerNotice(trip: BreakerTrip) {
  return `Stopped "${trip.title}": ${reason(trip)} Your next message wakes it.`;
}
