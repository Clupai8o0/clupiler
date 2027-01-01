import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSmokeDataPath } from "../../scripts/smoke-lib.mjs";

const [, , action, appData] = process.argv;
assertSmokeDataPath(appData);
const dir = join(appData, "monos", "55555555-5555-4555-8555-555555555555");
const file = join(dir, "habits.json");
const instructions = "Report the habit-precheck-smoke result.";

if (action === "seed") {
  // An absolute date in the JSON would soon fall outside the catch-up window.
  const due = Date.now() - 1000;
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify([{
    id: "watch-ci", name: "Watch CI", instructions, enabled: true, precheck: "exit 1",
    schedule: { scheduleKind: "daily", minute: 0, time: "09:00", dayOfWeek: 1 },
    createdAt: due, nextRunAt: due,
  }]), { flag: "wx" });
} else if (action === "verify") {
  const [habit] = JSON.parse(readFileSync(file, "utf8"));
  if (habit.runs?.length !== 1 || habit.runs[0].at !== habit.createdAt ||
      habit.runs[0].outcome !== "skipped" || habit.lastRunAt != null) {
    throw new Error("Expected exactly one skip at the original due time");
  }
  // A hidden run would not appear on the Sessions tab even if it sent a turn.
  const log = join(appData, "habit-precheck.jsonl");
  if (existsSync(log) && readFileSync(log, "utf8").includes(instructions)) {
    throw new Error("The habit sent its prompt to an agent");
  }
} else {
  throw new Error("Expected seed or verify");
}
