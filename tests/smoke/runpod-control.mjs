#!/usr/bin/env node
// node tests/smoke/runpod-control.mjs <port> set '{"gpuStock":"none"}'    change how the fake Runpod behaves
// node tests/smoke/runpod-control.mjs <port> pods <made> <running>        fail unless this many of our pods were made and run now
// node tests/smoke/runpod-control.mjs <port> settled <made>               wait until this many were made and none runs
// node tests/smoke/runpod-control.mjs <port> gpu <id> <count>             check the GPU pod that actually started
// node tests/smoke/runpod-control.mjs <port> no-volumes                   fail if a network volume was ever made
// node tests/smoke/runpod-control.mjs <port> system-ends <text>           fail unless the last chat's one system message ended so
// node tests/smoke/runpod-control.mjs <port> only-runpod <log>            fail if OpenCode's log shows another provider was asked
import { readFileSync } from "node:fs";

const [, , port, what, ...rest] = process.argv;
const at = `http://127.0.0.1:${port}/control`;

async function ours() {
  const state = await (await fetch(at)).json();
  const gone = new Set(["EXITED", "TERMINATED", "ERROR"]);
  const active = state.pods.filter((pod) => pod.id !== "someone-elses-pod" && !gone.has(pod.status));
  return {
    made: state.podsMade,
    running: active.length,
    gpu: active.find((pod) => pod.status === "RUNNING" && pod.gpu)?.gpu,
    volumesMade: state.volumes.length + state.deletedVolumes.length,
  };
}

if (what === "set") {
  const reply = await fetch(at, { method: "POST", headers: { "Content-Type": "application/json" }, body: rest[0] });
  if (!reply.ok) {
    throw new Error(`The fake refused ${rest[0]}: ${await reply.text()}`);
  }
} else if (what === "pods") {
  // The run shows a moment before its pod is asked for.
  const until = Date.now() + 10_000;
  let seen = await ours();
  while (seen.made < Number(rest[0]) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    seen = await ours();
  }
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
} else if (what === "gpu") {
  const { gpu } = await ours();
  if (!gpu || gpu.id !== rest[0] || gpu.count !== Number(rest[1])) {
    throw new Error(`Expected ${rest[1]} x ${rest[0]}, saw ${gpu ? JSON.stringify(gpu) : "no running GPU"}`);
  }
} else if (what === "no-volumes") {
  const { volumesMade } = await ours();
  if (volumesMade !== 0) {
    throw new Error(`Expected no network volumes, saw ${volumesMade} created`);
  }
} else if (what === "system-ends") {
  const { systemEnds } = await (await fetch(at)).json();
  if (!systemEnds.at(-1)?.endsWith(rest[0])) {
    throw new Error(`Expected the system message to end with ${rest[0]}, saw ${JSON.stringify(systemEnds.at(-1))}`);
  }
} else if (what === "only-runpod") {
  const asked = [...readFileSync(rest[0], "utf8").matchAll(/message=stream providerID=(\S+) modelID=(\S+)/g)];
  const others = asked.filter(([, provider]) => provider !== "clupiler-runpod").map(([, ...model]) => model.join("/"));
  if (asked.length === 0 || others.length > 0) {
    throw new Error(`Expected only the rented model to be asked, saw ${asked.length} requests, others: ${others.join(", ")}`);
  }
} else {
  throw new Error("Expected set, pods, settled, gpu, no-volumes, system-ends or only-runpod");
}
