// Makes every new worktree of a test project slow to appear, as a big repo's is.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [project, seconds] = process.argv.slice(2);
if (!project || !/^\d+$/.test(seconds ?? "")) {
  throw new Error("usage: slow-worktree.mjs PROJECT SECONDS");
}
const hook = join(project, ".git", "hooks", "post-checkout");
writeFileSync(hook, `#!/bin/sh\nsleep ${seconds}\n`);
chmodSync(hook, 0o755);
console.log("slow worktree ready");
