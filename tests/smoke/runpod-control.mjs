#!/usr/bin/env node
// node tests/smoke/runpod-control.mjs <port> set '{"gpuStock":"none"}'    change how the fake Runpod behaves
// node tests/smoke/runpod-control.mjs <port> pods <made> <running>        fail unless this many of our pods were made and run now
// node tests/smoke/runpod-control.mjs <port> settled <made>               wait until this many were made and none runs
const [, , port, what, ...rest] = process.argv;
const at = `http://127.0.0.1:${port}/control`;

async function ours() {
  const state = await (await fetch(at)).json();
  const gone = new Set(["EXITED", "TERMINATED", "ERROR"]);
  return {
    made: state.podsMade,
    running: state.pods.filter((pod) => pod.id !== "someone-elses-pod" && !gone.has(pod.status)).length,
  };
}

if (what === "set") {
  const reply = await fetch(at, { method: "POST", headers: { "Content-Type": "application/json" }, body: rest[0] });
  if (!reply.ok) {
    throw new Error(`The fake refused ${rest[0]}: ${await reply.text()}`);
  }
} else if (what === "pods") {
  const seen = await ours();
  if (seen.made !== Number(rest[0]) || seen.running !== Number(rest[1])) {
    throw new Error(`Expected ${rest[0]} pods made and ${rest[1]} running, saw ${JSON.stringify(seen)}`);
  }
} else if (what === "settled") {
  const until = Date.now() + 20_000;
  for (;;) {
    const seen = await ours();
    if (seen.made === Number(rest[0]) && seen.running === 0) {
      break;
    }
    if (Date.now() > until) {
      throw new Error(`Expected ${rest[0]} pods made and none running, saw ${JSON.stringify(seen)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
} else {
  throw new Error("Expected set, pods or settled");
}
