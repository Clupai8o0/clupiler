import { execFileSync } from "node:child_process";

// The smoke runner started both this script and the app. Ignore any other
// Clupiler instance that happens to be running its own agents.
const pid = execFileSync("/usr/bin/pgrep", ["-P", String(process.ppid), "-x", "monocode"], {
  encoding: "utf8",
}).trim();
if (!/^\d+$/.test(pid)) {
  throw new Error("Expected one smoke app");
}
const assertions = execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" });
const hold = assertions.split("\n").find((line) =>
  line.includes(`pid ${pid}(`) && line.includes("Clupiler: agents are working"),
);
console.log(hold ?? "released");
