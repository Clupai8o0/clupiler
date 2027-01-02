// Shared by the app dispatcher and the lazy Runpod handler. A chat id is
// never an input: the window supplies the authenticated caller.
export const RUNPOD_FIELDS = new Map<string, readonly string[]>([
  ["runpod.guide", []],
  ["runpod.status", []],
  ["runpod.gpus", ["count"]],
  ["runpod.propose", ["setup", "setupId", "gpuIndex"]],
  ["runpod.start", ["card", "setup", "setupId", "gpuIndex"]],
  ["runpod.extend", ["run", "addMinutes", "limitUsd"]],
  ["runpod.stop", ["run"]],
  ["runpod.key", ["forget"]],
  ["runpod.budget", ["amountUsd"]],
  ["runpod.limit", ["amountUsd"]],
  ["runpod.delete", ["storage"]],
  ["runpod.bill", ["run"]],
  ["runpod.image", ["run", "prompt", "width", "height", "count", "seed", "folder", "name"]],
  ["runpod.image.result", ["job", "run"]],
]);

export function isPictureAction(action: string) {
  return action === "runpod.image" || action === "runpod.image.result";
}
