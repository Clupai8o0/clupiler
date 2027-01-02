#!/usr/bin/env node
// node tests/smoke/runpod-control.mjs <port> set '{"gpuStock":"none"}'    change how the fake Runpod behaves
// node tests/smoke/runpod-control.mjs <port> pods <made> <running>        fail unless this many of our pods were made and run now
// node tests/smoke/runpod-control.mjs <port> settled <made>               wait until this many were made and none runs
// node tests/smoke/runpod-control.mjs <port> gpu <id> <count>             check the GPU pod that actually started
// node tests/smoke/runpod-control.mjs <port> chats <model> <n>           check one pod's answered chats (HF repo)
// node tests/smoke/runpod-control.mjs <port> on|off <model>              wait for a model's GPU pod to run or stop
// node tests/smoke/runpod-control.mjs <port> no-volumes                   fail if a network volume was ever made
// node tests/smoke/runpod-control.mjs <port> system-ends <text>           fail unless the last chat's one system message ended so
// node tests/smoke/runpod-control.mjs <port> only-runpod <log>            fail if OpenCode's log shows another provider was asked
// node tests/smoke/runpod-control.mjs <port> pictures <dir> <n> <w> <h>   fail unless the folder holds exactly these PNGs
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

async function modelPods(model) {
  const state = await (await fetch(at)).json();
  return state.pods.filter((pod) => pod.id !== "someone-elses-pod" && pod.gpu && pod.env.CL_MODEL === model);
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
} else if (what === "chats") {
  const [model, count] = rest;
  const minimum = Number(count);
  if (!model || !Number.isInteger(minimum) || minimum < 0) {
    throw new Error("Expected chats <HF repo> <nonnegative count>");
  }
  const pods = await modelPods(model);
  if (!pods.some((pod) => pod.chatCalls >= minimum)) {
    throw new Error(`Expected a pod for ${model} to answer at least ${count} chats, saw ${JSON.stringify(pods.map((pod) => ({ id: pod.id, chatCalls: pod.chatCalls })))}`);
  }
} else if (what === "on" || what === "off") {
  const [model] = rest;
  if (!model) {
    throw new Error(`Expected ${what} <HF repo>`);
  }
  const until = Date.now() + 20_000;
  for (;;) {
    const running = (await modelPods(model)).some((pod) => pod.status === "RUNNING");
    if (running === (what === "on")) {
      break;
    }
    if (Date.now() >= until) {
      throw new Error(`Expected ${model} to be ${what} within 20 seconds`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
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
  const others = asked.filter(([, provider]) => !provider.startsWith("clupiler-runpod")).map(([, ...model]) => model.join("/"));
  if (asked.length === 0 || others.length > 0) {
    throw new Error(`Expected only the rented model to be asked, saw ${asked.length} requests, others: ${others.join(", ")}`);
  }
} else if (what === "pictures") {
  const [dir, count, width, height] = rest;
  const files = readdirSync(dir);
  const sizes = files.map((file) => {
    const bytes = readFileSync(join(dir, file));
    const png = bytes.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n";
    return png ? `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}` : "not a PNG";
  });
  if (files.length !== Number(count) || sizes.some((size) => size !== `${width}x${height}`)) {
    throw new Error(`Expected ${count} pictures of ${width}x${height} in ${dir}, saw ${JSON.stringify({ files, sizes })}`);
  }
} else {
  throw new Error("Expected set, pods, settled, gpu, chats, on, off, no-volumes, system-ends, only-runpod or pictures");
}
