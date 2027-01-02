import type { RunpodPictureAnswer } from "./runpodApi";

// Rust pins the destination on submission. Polling can finish writing the
// files, so only the same chat in the same working folder may poll.
type Owner = { chat: string; root: string; run: string };
type Job = Owner & { finished: boolean };
const KEY = "monocode.runpod.pictureJobs";

function loadJobs(): Map<string, Job> {
  try {
    return new Map(JSON.parse(sessionStorage.getItem(KEY) ?? "[]"));
  } catch {
    return new Map();
  }
}

// Keep ownership through a reload of this window. Prompts and files stay out.
const jobs = loadJobs();

export function checkPictureJob(job: string, { chat, root, run }: Owner) {
  const owner = jobs.get(job);
  if (owner?.chat !== chat || owner.root !== root || owner.run !== run) {
    throw new Error("That picture job is not available in this chat and folder.");
  }
}

export function rememberPictureJob({ job, state }: RunpodPictureAnswer, owner: Owner) {
  const finished = state === "done" || state === "failed";
  // A delayed poll must not put a completed job back in the queue.
  const previous = jobs.get(job);
  if (previous && (previous.finished || !finished)) {
    return;
  }
  jobs.set(job, { ...owner, finished });
  // Rust keeps up to 64 jobs and evicts finished jobs first.
  if (jobs.size > 64) {
    const oldest = [...jobs].find(([, item]) => item.run !== owner.run || item.finished);
    if (oldest) {
      jobs.delete(oldest[0]);
    }
  }
  try {
    sessionStorage.setItem(KEY, JSON.stringify([...jobs]));
  } catch {
    // Storage can be unavailable. The live window still knows its jobs.
  }
}
