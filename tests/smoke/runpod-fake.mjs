#!/usr/bin/env node
// node tests/smoke/runpod-fake.mjs <requests.json> <port> --serve    serve until killed or 20 minutes pass
// node tests/smoke/runpod-fake.mjs <requests.json> <port> --detach   start that in the background
// node tests/smoke/runpod-fake.mjs <requests.json> <port> --check [deletes]    fail if the run left a problem, then stop the fake
//   deletes: how many network volumes the run deleted with a click on Delete (none unless given)
// Runpod API v2 is under /v2, Hugging Face under /hub, GPU model servers on ports + 1 through + 4.
// The reply shapes follow docs.runpod.io (API v2).
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { reply } from "../fake-agent/model-server.mjs";

const [, , logPath, portArg, modeArg = "--serve", deletesArg = "0"] = process.argv;
if (!logPath || !portArg) {
  throw new Error("Expected a request log path and a port");
}
const port = Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65531) {
  throw new Error(`Expected a port from 1 to 65531, got ${portArg}`);
}
const mode = modeArg;
const statePath = `${logPath}.state.json`;
const pidPath = `${logPath}.pid`;

const API_KEY = "rpa_smoke_key";
const FOREIGN_POD_ID = "someone-elses-pod";
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFak";
const MODEL_REPO = "prem-research/DeepSeek-V4-Flash-0731-abliterated";
const MODEL_SHA = "457210de3a9d27d8142407cd0dac7b6ed6ad9325";
const MODEL_BYTES = 166900000000;
const PICTURE_REPO = "Comfy-Org/Z-Image-Turbo";
const PICTURE_BYTES = 20690152836;
const CHAT_TEXT = "Hello from the rented GPU";
const CHAT_CHUNKS = ["Hello", " from", " the", " rented", " GPU"];

const GPUS = {
  "NVIDIA RTX PRO 6000 Blackwell Server Edition": {
    id: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
    name: "RTX PRO 6000 Blackwell Server Edition",
    memory: 96,
    price: 1.8,
    dataCenters: ["EUR-FAKE-1"],
  },
  "NVIDIA H200": {
    id: "NVIDIA H200",
    name: "H200",
    memory: 141,
    price: 3.4,
    dataCenters: ["EUR-FAKE-1", "US-FAKE-2"],
  },
  "NVIDIA H100 NVL": {
    id: "NVIDIA H100 NVL",
    name: "H100 NVL",
    memory: 94,
    price: 3.19,
    availability: "LOW",
    dataCenters: ["US-FAKE-2"],
  },
  "AMD Instinct MI350 OAM": {
    id: "AMD Instinct MI350 OAM",
    name: "Instinct MI350 OAM",
    manufacturer: "AMD",
    memory: 294,
    price: 5.49,
    availability: "LOW",
    dataCenters: ["US-FAKE-2"],
  },
  "NVIDIA B300 SXM6 AC": {
    id: "NVIDIA B300 SXM6 AC",
    name: "B300 SXM6 AC",
    memory: 288,
    price: 9.29,
    availability: "LOW",
    dataCenters: [],
  },
  "NVIDIA GeForce RTX 4090": {
    id: "NVIDIA GeForce RTX 4090",
    name: "GeForce RTX 4090",
    memory: 24,
    price: 0.69,
    dataCenters: ["EUR-FAKE-1"],
  },
};
const CPU_ID = "cpu5c";
const CPU_PRICE = 0.03;

const DATACENTERS = [
  {
    id: "EUR-FAKE-1",
    name: "EU Fake 1",
    region: "EUROPE",
    volumes: true,
    cpus: [CPU_ID],
  },
  {
    id: "US-FAKE-2",
    name: "US Fake 2",
    region: "NORTH_AMERICA",
    volumes: false,
    cpus: [],
  },
];

const DEFAULT_CONTROLS = {
  gpuStock: "high",
  bootMs: 100,
  downloadMs: 500,
  loadMs: 300,
  failFetch: false,
  failLoad: false,
  offline: false,
  createLosesReply: false,
  priceFactor: 1,
  podCostFactor: 1,
  queueDeliversMs: 500,
  pictureMs: 2500,
  stepMs: 1000,
  idle: false,
};

const controls = { ...DEFAULT_CONTROLS };
const pods = new Map();
const podHistory = [];
// Idempotency-Key to what it made.
const repeats = new Map();
const queuedPods = new Map();
const volumes = new Map();
const deletedVolumes = [];
const violations = [];
// The end of each answered chat's system message, newest last.
const systemEnds = [];
const requests = [];
let nextPodId = 1;
let nextQueuedId = 1;
let nextVolumeId = 1;
let nextCompletionId = 1;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (ms) => new Date(ms).toISOString();
const roundMoney = (value) => Math.round(value * 1e6) / 1e6;
// One fake second takes stepMs real milliseconds; billing always uses real time.
const scaled = (ms) => ms * controls.stepMs / 1000;

function money(value) {
  return roundMoney(value * controls.priceFactor);
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function containsKey(value) {
  if (value == null) {
    return false;
  }
  if (typeof value === "string") {
    return value.includes(API_KEY) || safeDecode(value).includes(API_KEY);
  }
  const text = JSON.stringify(value);
  return text.includes(API_KEY) || safeDecode(text).includes(API_KEY);
}

function problem(res, status, title, detail, extra = {}, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/problem+json", ...headers });
  res.end(JSON.stringify({ title, status, detail, ...extra }));
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function writeLog() {
  writeFileSync(logPath, JSON.stringify(requests, null, 2));
}

function recordRequest(entry) {
  requests.push(entry);
  writeLog();
}

function addViolation(kind, detail, extra = {}) {
  violations.push({ at: Date.now(), kind, detail, ...extra });
}

function activePodsSorted() {
  return [...pods.values()]
    .filter((pod) => !pod.deleted)
    .sort((a, b) => b.createdAtMs - a.createdAtMs || a.id.localeCompare(b.id));
}

function isForeignPod(pod) {
  return pod.id === FOREIGN_POD_ID;
}

function actionsFor(status) {
  if (status === "RUNNING") {
    return ["stop", "restart", "terminate"];
  }
  if (status === "PROVISIONING" || status === "STARTING") {
    return ["stop", "terminate"];
  }
  if (status === "EXITED" || status === "ERROR") {
    return ["start", "terminate"];
  }
  return [];
}

function podCost(pod) {
  if (pod.gpu) {
    const gpu = GPUS[pod.gpu.id];
    // podCostFactor: the pod turns out dearer than the catalog said.
    return gpu ? roundMoney(gpu.price * pod.gpu.count * controls.priceFactor * controls.podCostFactor) : 0;
  }
  if (pod.cpu) {
    return roundMoney(CPU_PRICE * pod.cpu.vcpuCount * controls.priceFactor);
  }
  return 0;
}

function directEndpoint(pod) {
  if (!pod.gpu || pod.status !== "RUNNING") {
    return null;
  }
  const sshPort = 2222 + (pod.slot ?? 0);
  return { host: "127.0.0.1", port: sshPort, username: "root", command: `ssh root@127.0.0.1 -p ${sshPort}` };
}

function runtimeFor(pod, forList) {
  if (pod.status !== "RUNNING" || forList) {
    return null;
  }
  const uptime = Math.max(0, Math.floor((Date.now() - (pod.runningAtMs ?? Date.now())) / 1000));
  if (pod.gpu) {
    const gpus = Array.from({ length: pod.gpu.count }, () => ({
      util: controls.idle ? 0 : 35,
      memoryUtil: 70,
    }));
    return {
      uptime,
      gpus,
      cpu: { util: 10 },
      memory: { util: 60 },
      ports: [{ private: 22, public: directEndpoint(pod).port, type: "tcp", ip: "127.0.0.1" }],
    };
  }
  return {
    uptime,
    gpus: [],
    cpu: { util: 15 },
    memory: { util: 25 },
    ports: [],
  };
}

function serializePod(pod, { forList = false } = {}) {
  const body = {
    id: pod.id,
    name: pod.name,
    image: pod.image,
    args: pod.args,
    entrypoint: pod.entrypoint ?? [],
    cmd: pod.cmd ?? [],
    disk: pod.disk,
    ports: pod.ports,
    env: pod.env,
    registry: null,
    status: pod.status,
    actions: actionsFor(pod.status),
    mounts: pod.mounts,
    cloud: pod.cloud,
    dataCenterId: pod.dataCenterId,
    cudaVersion: pod.gpu ? "12.8" : null,
    ssh: { proxy: null, direct: forList ? null : directEndpoint(pod) },
    template: pod.template,
    cost: podCost(pod),
    locked: false,
    globalNetworking: { enabled: Boolean(pod.globalNetworking) },
    runtime: runtimeFor(pod, forList),
    createdAt: iso(pod.createdAtMs),
    startedAt: pod.startedAtMs != null ? iso(pod.startedAtMs) : null,
    stopAt: pod.stopAtMs != null ? iso(pod.stopAtMs) : null,
    restarts: {
      policy: pod.restarts?.policy ?? "ALWAYS",
      max: pod.restarts?.max ?? null,
      terminateOnExit: Boolean(pod.restarts?.terminateOnExit),
      count: 0,
      lastExitCode: pod.lastExitCode ?? null,
    },
  };
  if (pod.gpu) {
    body.gpu = {
      id: pod.gpu.id,
      count: pod.gpu.count,
      vcpuCount: pod.gpu.vcpuCount ?? 16,
      memory: pod.gpu.memory ?? 64,
    };
  }
  if (pod.cpu) {
    body.cpu = {
      id: pod.cpu.id,
      vcpuCount: pod.cpu.vcpuCount,
      memory: pod.cpu.memory ?? pod.cpu.vcpuCount * 4,
    };
  }
  return body;
}

function volumeJson(volume) {
  return {
    id: volume.id,
    name: volume.name,
    size: volume.size,
    dataCenter: volume.dataCenter,
    type: volume.type,
  };
}

function queuedJson(queued) {
  return {
    id: queued.id,
    status: queued.status,
    podId: queued.podId,
    failureReason: queued.failureReason,
    name: queued.name,
    image: queued.image,
    templateId: null,
    gpu: queued.gpu,
    cloud: queued.cloud,
    dataCenterIds: queued.dataCenterIds,
    queue: queued.queue,
    createdAt: queued.createdAt,
    resolvedAt: queued.resolvedAt,
  };
}

function textOf(content) {
  return typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("");
}

function controlSnapshot() {
  const podList = activePodsSorted().map((pod) => ({
    ...serializePod(pod),
    model: pod.env.CL_MODEL ?? modelIdFor(pod),
    chatCalls: pod.metrics?.chatCalls ?? 0,
  }));
  const queuedList = [...queuedPods.values()].map((queued) => queuedJson(queued));
  const volumeList = [...volumes.values()].map((volume) => volumeJson(volume));
  const extra = {
    fake: { logPath: resolve(logPath), pid: process.pid },
    podsMade: podHistory.filter((pod) => !isForeignPod(pod)).length,
    pods: podList,
    queuedPods: queuedList,
    volumes: volumeList,
    deletedVolumes: [...deletedVolumes],
    violations: [...violations],
    systemEnds: [...systemEnds],
  };
  return {
    ...controls,
    state: { ...controls, ...extra },
    controls: { ...controls },
    ...extra,
  };
}

function persistState() {
  writeFileSync(statePath, JSON.stringify(controlSnapshot(), null, 2));
}

const isPicturePod = (pod) => pod.image.startsWith("runpod/comfyui:");
const modelBytes = (pod) => pod.env.CL_MODEL === PICTURE_REPO ? PICTURE_BYTES : MODEL_BYTES;

function runningGpuPod() {
  return activePodsSorted().find((pod) => !isForeignPod(pod) && pod.gpu && pod.status === "RUNNING");
}

function gpuStatus(pod) {
  const elapsed = Math.max(0, Date.now() - pod.runningAtMs);
  let downloadMs = 0;
  if (pod.env.CL_FETCH === "1") {
    if (controls.failFetch) {
      return { state: "failed", reason: "No space left on device" };
    }
    downloadMs = scaled(controls.downloadMs);
    if (elapsed < downloadMs) {
      return downloadStatus(pod, elapsed, downloadMs);
    }
  } else if (!modelOnStorage(pod)) {
    return { state: "failed", reason: "The model is not on the storage" };
  }
  if (controls.failLoad) {
    return { state: "failed" };
  }
  return { state: elapsed >= downloadMs + scaled(controls.loadMs) ? "ready" : "loading" };
}

/** The weights take the first 70% of loading, warming up the rest. */
function weightsLoaded(pod) {
  const began = pod.runningAtMs + (pod.env.CL_FETCH === "1" ? scaled(controls.downloadMs) : 0);
  return Math.max(0, Math.min(1, (Date.now() - began) / (0.7 * scaled(controls.loadMs))));
}

function isVllmLoaded(pod) {
  return pod?.status === "RUNNING" && gpuStatus(pod).state === "ready";
}

function modelOnStorage(pod) {
  return (pod.mounts.network ?? []).some((mount) =>
    volumes.get(mount.volumeId)?.models?.has(pod.env.CL_DIR ?? "model"),
  );
}

function scheduleDownload(pod) {
  clearTimeout(pod.downloadTimer);
  if (!pod.cpu || pod.status !== "RUNNING" || pod.downloadDone) {
    return;
  }
  pod.downloadTimer = setTimeout(() => {
    pod.downloadTimer = null;
    if (pod.deleted || pod.status !== "RUNNING") {
      return;
    }
    pod.downloadDone = true;
    for (const mount of pod.mounts.network ?? []) {
      volumes.get(mount.volumeId)?.models.add(pod.env.CL_DIR ?? "model");
    }
    pod.logs.push("download complete");
    persistState();
  }, Math.max(0, pod.runningAtMs + scaled(controls.downloadMs) - Date.now()));
}

function modelIdFor(pod) {
  const env = pod?.env ?? {};
  for (const key of ["CL_NAME", "MODEL_NAME", "MODEL_ID", "VLLM_MODEL", "SERVED_MODEL_NAME", "MODEL"]) {
    if (typeof env[key] === "string" && env[key]) {
      return env[key];
    }
  }
  const args = String(pod?.args ?? "");
  const named = args.match(/--served-model-name[=\s]+(\S+)/);
  if (named) {
    return named[1];
  }
  const model = args.match(/--model[=\s]+(\S+)/);
  if (model) {
    return model[1];
  }
  return env.CL_MODEL || "fake-model";
}

function checkSharedVolumes(pod) {
  const mounted = new Set((pod.mounts.network ?? []).map((mount) => mount.volumeId));
  for (const other of pods.values()) {
    if (other === pod || isForeignPod(other) || other.status !== "RUNNING") {
      continue;
    }
    const shared = new Set((other.mounts.network ?? []).map((mount) => mount.volumeId).filter((id) => mounted.has(id)));
    for (const volumeId of shared) {
      addViolation("shared-network-volume", `running pods ${other.id} and ${pod.id} share network volume ${volumeId}`, {
        podIds: [other.id, pod.id], volumeId,
      });
    }
  }
}

function scheduleBoot(pod, delay = scaled(controls.bootMs)) {
  if (pod.bootTimer) {
    clearTimeout(pod.bootTimer);
  }
  pod.bootTimer = setTimeout(() => {
    pod.bootTimer = null;
    if (pod.deleted || pod.status !== "PROVISIONING") {
      return;
    }
    if (pod.gpu) {
      const slot = gpuSlots.find((slot) => !slot.pod);
      if (!slot) {
        pod.status = "ERROR";
        pod.lastExitCode = 1;
        pod.logs.push("all four fake GPU slots are in use");
        persistState();
        return;
      }
      slot.pod = pod;
      pod.slot = slot.index;
    }
    pod.status = "RUNNING";
    pod.startedAtMs = pod.startedAtMs ?? Date.now();
    pod.runningAtMs = Date.now();
    pod.intervals.push({ start: pod.runningAtMs, end: null, rate: podCost(pod) });
    if (pod.queued) {
      const guard = Number(pod.env.CL_GUARD);
      if (guard > 0) {
        setStopAt(pod, Date.now() + guard * 60 * 1000);
      } else {
        addViolation("queue-without-self-stop", `queued pod ${pod.name} has no CL_GUARD`);
      }
    }
    scheduleDownload(pod);
    pod.logs.push("container is running");
    checkSharedVolumes(pod);
    syncVllm();
    persistState();
  }, Math.max(0, delay));
}

function rescheduleProvisioningPods() {
  const now = Date.now();
  for (const pod of pods.values()) {
    if (!pod.deleted && pod.status === "PROVISIONING") {
      const started = pod.phaseStartedMs ?? pod.createdAtMs;
      scheduleBoot(pod, started + scaled(controls.bootMs) - now);
    }
  }
}

function scheduleStop(pod) {
  if (pod.stopTimer) {
    clearTimeout(pod.stopTimer);
    pod.stopTimer = null;
  }
  if (pod.stopAtMs == null) {
    return;
  }
  const expected = pod.stopAtMs;
  pod.stopTimer = setTimeout(() => {
    pod.stopTimer = null;
    if (pod.deleted || pod.status === "EXITED" || pod.stopAtMs !== expected) {
      return;
    }
    stopPod(pod);
  }, Math.min(2 ** 31 - 1, Math.max(0, scaled(expected - Date.now()))));
}

function setStopAt(pod, ms) {
  pod.stopAtMs = ms;
  scheduleStop(pod);
}

function clearStopAt(pod) {
  if (pod.stopTimer) {
    clearTimeout(pod.stopTimer);
    pod.stopTimer = null;
  }
  pod.stopAtMs = null;
}

function stopPod(pod) {
  clearTimeout(pod.downloadTimer);
  endBillingInterval(pod);
  if (pod.bootTimer) {
    clearTimeout(pod.bootTimer);
    pod.bootTimer = null;
  }
  clearStopAt(pod);
  pod.status = "EXITED";
  pod.endedAtMs = Date.now();
  pod.runningAtMs = null;
  pod.lastExitCode = 0;
  syncVllm();
  persistState();
}

function deletePod(pod) {
  clearTimeout(pod.downloadTimer);
  endBillingInterval(pod);
  if (pod.bootTimer) {
    clearTimeout(pod.bootTimer);
    pod.bootTimer = null;
  }
  clearStopAt(pod);
  if (pod.endedAtMs == null) {
    pod.endedAtMs = Date.now();
  }
  pod.deleted = true;
  pod.status = "TERMINATED";
  pod.runningAtMs = null;
  pods.delete(pod.id);
  syncVllm();
  persistState();
}

function endBillingInterval(pod) {
  const interval = pod.intervals?.at(-1);
  if (interval && interval.end == null) {
    interval.end = Date.now();
  }
}

function scheduleQueueDelivery(queued, delay) {
  if (queued.timer) {
    clearTimeout(queued.timer);
    queued.timer = null;
  }
  queued.timer = setTimeout(() => {
    queued.timer = null;
    deliverQueued(queued);
  }, Math.max(0, delay));
}

function rescheduleQueuedPods() {
  const now = Date.now();
  for (const queued of queuedPods.values()) {
    if (queued.status === "QUEUED") {
      const { delivery, expiry } = queueTimes(queued);
      scheduleQueueDelivery(queued, Math.min(delivery, expiry) - now);
    }
  }
}

function queueTimes(queued) {
  const start = Date.parse(queued.queue.startsAt ?? queued.createdAt);
  return {
    delivery: queued.createdAtMs + scaled(start - queued.createdAtMs + controls.queueDeliversMs),
    expiry: queued.createdAtMs + scaled(Date.parse(queued.queue.expiresAt) - queued.createdAtMs),
  };
}

function deliverQueued(queued) {
  if (queued.status !== "QUEUED") {
    return;
  }
  if (queueTimes(queued).expiry <= Date.now()) {
    queued.status = "EXPIRED";
    queued.resolvedAt = iso(Date.now());
    persistState();
    return;
  }
  const result = createPodFromBody(queued.body, { fromQueue: true });
  if (result.error) {
    queued.status = "FAILED";
    queued.failureReason = "UNKNOWN";
    queued.resolvedAt = iso(Date.now());
    persistState();
    return;
  }
  queued.status = "DEPLOYED";
  queued.podId = result.pod.id;
  queued.resolvedAt = iso(Date.now());
  persistState();
}

function parseStopAt(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function validateCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 422, detail: "request body must be a JSON object" };
  }
  if (typeof body.name !== "string" || !body.name.trim() || (!body.image && !body.templateId)) {
    return { status: 422, detail: "name and image are required" };
  }
  if (body.env !== undefined && (!body.env || typeof body.env !== "object" || Array.isArray(body.env) ||
      Object.values(body.env).some((value) => typeof value !== "string"))) {
    return { status: 422, detail: "env must be an object of strings" };
  }
  for (const key of ["entrypoint", "cmd"]) {
    if (body[key] !== undefined && (!Array.isArray(body[key]) || body[key].some((value) => typeof value !== "string"))) {
      return { status: 422, detail: `${key} must be an array of strings` };
    }
  }
  const hasGpu = body.gpu !== undefined && body.gpu !== null;
  const hasCpu = body.cpu !== undefined && body.cpu !== null;
  if (hasGpu === hasCpu) {
    return { status: 400, detail: "exactly one of gpu or cpu must be set" };
  }
  const hasQueue = body.queue !== undefined && body.queue !== null;
  if (hasQueue && (Object.hasOwn(body, "stopAt") || Object.hasOwn(body, "restarts"))) {
    return { status: 422, detail: "queue cannot be combined with stopAt or restarts" };
  }
  if (hasQueue && hasCpu) {
    return { status: 400, detail: "queue is only for GPU pods" };
  }
  if (hasQueue && body.globalNetworking) {
    return { status: 400, detail: "queue cannot be combined with globalNetworking" };
  }
  if (hasQueue && (typeof body.queue !== "object" || Array.isArray(body.queue))) {
    return { status: 422, detail: "queue must be an object" };
  }
  if (hasQueue) {
    for (const field of ["startsAt", "expiresAt"]) {
      if (Object.hasOwn(body.queue, field)) {
        const at = parseStopAt(body.queue[field]);
        if (at == null || at <= Date.now()) {
          return { status: 400, detail: `queue.${field} must be in the future` };
        }
      }
    }
    if (body.queue.startsAt && body.queue.expiresAt && Date.parse(body.queue.expiresAt) <= Date.parse(body.queue.startsAt)) {
      return { status: 400, detail: "queue.expiresAt must follow startsAt" };
    }
  }
  if (body.stopAt !== undefined && body.stopAt !== null) {
    const ms = parseStopAt(body.stopAt);
    if (ms === null) {
      return { status: 400, detail: "stopAt must be an RFC 3339 timestamp" };
    }
    if (ms <= Date.now()) {
      return { status: 400, detail: "stopAt must be in the future" };
    }
  }
  if (hasGpu) {
    const gpu = body.gpu;
    if (typeof gpu !== "object" || Array.isArray(gpu) || typeof gpu.id !== "string" || !GPUS[gpu.id]) {
      return { status: 400, detail: `unknown GPU type: ${gpu && gpu.id ? gpu.id : ""}` };
    }
    const count = gpu.count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 8) {
      return { status: 400, detail: "gpu.count must be an integer from 1 to 8" };
    }
  }
  if (hasCpu) {
    const cpu = body.cpu;
    if (typeof cpu !== "object" || Array.isArray(cpu) || cpu.id !== CPU_ID) {
      return { status: 400, detail: "cpu.id is required" };
    }
    const vcpu = cpu.vcpuCount;
    if (!Number.isInteger(vcpu) || vcpu < 2 || vcpu > 32) {
      return { status: 400, detail: "cpu.vcpuCount must be an integer of at least 2" };
    }
  }
  if (body.dataCenterIds !== undefined && body.dataCenterIds !== null && !Array.isArray(body.dataCenterIds)) {
    return { status: 422, detail: "dataCenterIds must be an array" };
  }
  return null;
}

function chooseDataCenter(body, hasGpu) {
  const requested = Array.isArray(body.dataCenterIds) ? body.dataCenterIds : [];
  const mounts = body.mounts && typeof body.mounts === "object" ? body.mounts : {};
  const network = Array.isArray(mounts.network) ? mounts.network : [];
  let mountVolumeDc = null;
  for (const mount of network) {
    if (!mount || typeof mount.volumeId !== "string") {
      return { status: 400, detail: "network mount needs a volumeId" };
    }
    const volume = volumes.get(mount.volumeId);
    if (!volume) {
      return { status: 400, detail: `unknown network volume: ${mount.volumeId}` };
    }
    if (mountVolumeDc && mountVolumeDc !== volume.dataCenter) {
      return { status: 400, detail: "network volumes must be in one data center" };
    }
    mountVolumeDc = volume.dataCenter;
  }
  if (hasGpu) {
    const gpu = GPUS[body.gpu.id];
    const offered = gpu.dataCenters;
    if (mountVolumeDc) {
      if (!offered.includes(mountVolumeDc) || (requested.length && !requested.includes(mountVolumeDc))) {
        return { status: 400, detail: `no capacity for ${gpu.id} in ${mountVolumeDc}` };
      }
      return { dataCenter: mountVolumeDc };
    }
    const dataCenter = requested.length
      ? requested.find((id) => offered.includes(id))
      : offered[0] ?? "US-FAKE-9";
    if (!dataCenter) {
      return { status: 400, detail: `no capacity for ${gpu.id}` };
    }
    return { dataCenter };
  }
  const offered = DATACENTERS.filter((dc) => dc.cpus.length > 0).map((dc) => dc.id);
  if (mountVolumeDc) {
    if (!offered.includes(mountVolumeDc) || (requested.length && !requested.includes(mountVolumeDc))) {
      return { status: 400, detail: `no capacity for CPU in ${mountVolumeDc}` };
    }
    return { dataCenter: mountVolumeDc };
  }
  const dataCenter = requested.length
    ? requested.find((id) => offered.includes(id))
    : offered[0];
  if (!dataCenter) {
    return { status: 400, detail: "no capacity for CPU" };
  }
  return { dataCenter };
}

function createPodFromBody(body, { fromQueue = false } = {}) {
  const invalid = validateCreate(body);
  if (invalid) {
    return { error: invalid };
  }
  const hasGpu = body.gpu !== undefined && body.gpu !== null;
  const hasQueue = body.queue !== undefined && body.queue !== null;
  const placement = chooseDataCenter(body, hasGpu);
  if (placement.status) {
    return { error: placement };
  }
  if (hasGpu && controls.gpuStock === "none" && !fromQueue) {
    if (hasQueue) {
      return { queued: true, dataCenter: placement.dataCenter };
    }
    return { error: { status: 400, detail: `no capacity for ${body.gpu.id} in ${placement.dataCenter}` } };
  }
  const id = `pod_${nextPodId++}`;
  const now = Date.now();
  const env = body.env && typeof body.env === "object" && !Array.isArray(body.env) ? { ...body.env } : {};
  const mounts = body.mounts && typeof body.mounts === "object" && !Array.isArray(body.mounts) ? body.mounts : {};
  if (hasGpu) {
    const gpuDef = GPUS[body.gpu.id];
    const count = body.gpu.count ?? 1;
    const pod = {
      id,
      name: typeof body.name === "string" && body.name.trim() ? body.name : id,
      gpu: { id: body.gpu.id, count, vcpuCount: Math.max(4, count * 8), memory: gpuDef.memory * count },
      cpu: null,
      image: typeof body.image === "string" && body.image ? body.image : "runpod/fake:latest",
      args: body.args ?? JSON.stringify({ entrypoint: body.entrypoint ?? [], cmd: body.cmd ?? [] }),
      entrypoint: body.entrypoint ?? [],
      cmd: body.cmd ?? [],
      queued: hasQueue || fromQueue,
      intervals: [],
      disk: Number.isInteger(body.disk) ? body.disk : 20,
      ports: Array.isArray(body.ports) ? body.ports : ["22/tcp"],
      env,
      mounts,
      cloud: typeof body.cloud === "string" ? body.cloud : "SECURE",
      dataCenterId: placement.dataCenter,
      template: body.templateId ?? null,
      createdAtMs: now,
      phaseStartedMs: now,
      startedAtMs: null,
      runningAtMs: null,
      endedAtMs: null,
      stopAtMs: body.stopAt != null ? parseStopAt(body.stopAt) : null,
      stopTimer: null,
      bootTimer: null,
      status: "PROVISIONING",
      restarts: body.restarts && typeof body.restarts === "object" ? body.restarts : null,
      globalNetworking: Boolean(body.globalNetworking),
      lastExitCode: null,
      deleted: false,
      logs: ["clupiler starting", "waiting for GPU container"],
      metrics: { activeRequests: 0, promptTokens: 0, generationTokens: 0, chatCalls: 0 },
      pictures: [],
    };
    pods.set(id, pod);
    podHistory.push(pod);
    if (isPicturePod(pod) && env.VLLM_API_KEY) {
      addViolation("model-key-in-comfyui", `picture pod ${id} was given the model key`, { podId: id });
    }
    if (env.CL_FETCH === "1") {
      const needed = Math.ceil(modelBytes(pod) / 1e9 + (isPicturePod(pod) ? 20 : 40));
      if (pod.disk < needed) {
        addViolation("temporary-disk-too-small", `temporary pod ${id} needs at least ${needed} GB of disk, got ${pod.disk}`, { podId: id });
      }
      if (mounts.network?.length) {
        addViolation("temporary-network-mount", `temporary pod ${id} mounted a network volume`, { podId: id });
      }
    }
    if (!fromQueue && body.stopAt == null && !hasQueue) {
      addViolation("pod-without-stop", `pod ${pod.name} (${pod.id}) was created without stopAt or queue`, {
        podId: pod.id,
        podName: pod.name,
      });
    }
    if (pod.stopAtMs != null) {
      scheduleStop(pod);
    }
    scheduleBoot(pod);
    persistState();
    return { pod };
  }
  const cpu = {
    id: body.cpu.id,
    vcpuCount: body.cpu.vcpuCount,
    memory: body.cpu.memory ?? body.cpu.vcpuCount * 4,
  };
  const pod = {
    id,
    name: typeof body.name === "string" && body.name.trim() ? body.name : id,
    gpu: null,
    cpu,
    image: typeof body.image === "string" && body.image ? body.image : "runpod/fake:latest",
    args: body.args ?? JSON.stringify({ entrypoint: body.entrypoint ?? [], cmd: body.cmd ?? [] }),
    entrypoint: body.entrypoint ?? [],
    cmd: body.cmd ?? [],
    intervals: [],
    disk: Number.isInteger(body.disk) ? body.disk : 20,
    ports: Array.isArray(body.ports) ? body.ports : [],
    env,
    mounts,
    cloud: typeof body.cloud === "string" ? body.cloud : "SECURE",
    dataCenterId: placement.dataCenter,
    template: body.templateId ?? null,
    createdAtMs: now,
    phaseStartedMs: now,
    startedAtMs: null,
    runningAtMs: null,
    endedAtMs: null,
    stopAtMs: body.stopAt != null ? parseStopAt(body.stopAt) : null,
    stopTimer: null,
    bootTimer: null,
    status: "PROVISIONING",
    restarts: body.restarts && typeof body.restarts === "object" ? body.restarts : null,
    globalNetworking: Boolean(body.globalNetworking),
    lastExitCode: null,
    deleted: false,
    logs: ["clupiler starting", "downloading model files"],
  };
  pods.set(id, pod);
  podHistory.push(pod);
  if (!fromQueue && body.stopAt == null && !hasQueue) {
    addViolation("pod-without-stop", `pod ${pod.name} (${pod.id}) was created without stopAt or queue`, {
      podId: pod.id,
      podName: pod.name,
    });
  }
  if (pod.stopAtMs != null) {
    scheduleStop(pod);
  }
  scheduleBoot(pod);
  persistState();
  return { pod };
}

function createQueuedPod(body) {
  const hasGpu = body.gpu !== undefined && body.gpu !== null;
  const placement = chooseDataCenter(body, hasGpu);
  if (placement.status) {
    return { error: placement };
  }
  const id = `queued_${nextQueuedId++}`;
  const now = Date.now();
  const queueInput = body.queue && typeof body.queue === "object" ? body.queue : {};
  const queued = {
    id,
    status: "QUEUED",
    podId: null,
    failureReason: null,
    name: typeof body.name === "string" && body.name.trim() ? body.name : id,
    image: typeof body.image === "string" && body.image ? body.image : "runpod/fake:latest",
    gpu: { id: body.gpu.id, count: body.gpu.count ?? 1 },
    cloud: typeof body.cloud === "string" ? body.cloud : "SECURE",
    dataCenterIds: Array.isArray(body.dataCenterIds) ? body.dataCenterIds : [],
    queue: {
      startsAt: queueInput.startsAt ?? null,
      expiresAt: queueInput.expiresAt ?? iso(now + 30 * 24 * 60 * 60 * 1000),
      allowedHours: queueInput.allowedHours ?? null,
      notifyEmail: queueInput.notifyEmail ?? null,
    },
    createdAt: iso(now),
    resolvedAt: null,
    createdAtMs: now,
    timer: null,
    body,
  };
  queuedPods.set(id, queued);
  const { delivery, expiry } = queueTimes(queued);
  scheduleQueueDelivery(queued, Math.min(delivery, expiry) - now);
  persistState();
  return { queued };
}

async function handlePostPods(req, res, body) {
  const repeatKey = req.headers["idempotency-key"];
  const repeatBody = JSON.stringify(body);
  const earlier = repeatKey && repeats.get(repeatKey);
  if (repeatKey && body?.queue) {
    return problem(res, 400, "Bad Request", "Idempotency-Key cannot be used with queue");
  }
  if (earlier) {
    const pod = pods.get(earlier.podId);
    if (earlier.body !== repeatBody) {
      return problem(res, 409, "Conflict", "Idempotency-Key was used with another body");
    }
    if (!pod || pod.deleted) {
      return problem(res, 409, "Conflict", "what this Idempotency-Key created is gone");
    }
    return json(res, 201, serializePod(pod));
  }
  const invalid = validateCreate(body);
  if (invalid) {
    return problem(res, invalid.status, invalid.status === 422 ? "Unprocessable Entity" : "Bad Request", invalid.detail);
  }
  const hasGpu = body.gpu !== undefined && body.gpu !== null;
  const hasQueue = body.queue !== undefined && body.queue !== null;
  if (hasGpu && hasQueue && (controls.gpuStock === "none" || body.queue.startsAt)) {
    const result = createQueuedPod(body);
    if (result.error) {
      return problem(res, result.error.status, "Bad Request", result.error.detail);
    }
    if (controls.createLosesReply) {
      req.socket.destroy();
      return;
    }
    return json(res, 202, queuedJson(result.queued), { Location: `/v2/queued-pods/${result.queued.id}` });
  }
  const result = createPodFromBody(body);
  if (result.error) {
    const title = result.error.status === 422 ? "Unprocessable Entity" : "Bad Request";
    return problem(res, result.error.status, title, result.error.detail);
  }
  if (repeatKey) {
    repeats.set(repeatKey, { body: repeatBody, podId: result.pod.id });
  }
  if (controls.createLosesReply) {
    req.socket.destroy();
    return;
  }
  return json(res, 201, serializePod(result.pod));
}

function listResponse(urlObj, key, sorted) {
  const limitRaw = Number(urlObj.searchParams.get("limit") ?? "1000");
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 1000;
  const cursor = urlObj.searchParams.get("cursor");
  let offset = 0;
  if (cursor) {
    try {
      const text = Buffer.from(cursor, "base64url").toString("utf8");
      const parsed = Number(text);
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed) || parsed < 0) {
        return null;
      }
      offset = parsed;
    } catch {
      return null;
    }
  }
  const page = sorted.slice(offset, offset + limit);
  const hasNextPage = offset + page.length < sorted.length;
  return {
    [key]: page,
    pagination: {
      nextCursor: hasNextPage ? Buffer.from(String(offset + page.length)).toString("base64url") : null,
      hasNextPage,
    },
  };
}

function gpuStock(gpu) {
  return controls.gpuStock === "none" ? "NONE" : gpu.availability ?? "HIGH";
}

function catalogGpus() {
  const gpus = Object.values(GPUS).map((gpu) => {
    const stock = gpuStock(gpu);
    const price = money(gpu.price);
    return {
      id: gpu.id,
      name: gpu.name,
      pool: null,
      manufacturer: gpu.manufacturer ?? "NVIDIA",
      memory: gpu.memory,
      secure: true,
      community: false,
      price: { secure: price, community: 0 },
      maxCount: { secure: 8, community: 0 },
      availability: stock,
      dataCenters: gpu.dataCenters.map((id) => ({
        id,
        name: DATACENTERS.find((dc) => dc.id === id).name,
        availability: stock,
      })),
    };
  });
  return { gpus };
}

function catalogCpus() {
  return {
    cpus: [
      {
        id: CPU_ID,
        name: "Compute-Optimized",
        group: "Gen 5",
        vcpu: { min: 2, max: 32 },
        ramGbPerVcpu: 2.5,
        maxContainerDiskGbPerVcpu: 10,
        price: {
          securePerVcpu: money(CPU_PRICE),
          serverlessPerVcpu: money(CPU_PRICE),
        },
        availability: "HIGH",
        dataCenters: [{ id: "EUR-FAKE-1", name: "EU Fake 1", availability: "HIGH" }],
      },
    ],
  };
}

function catalogDataCenters() {
  const dataCenters = DATACENTERS.map((dc) => ({
    id: dc.id,
    name: dc.name,
    region: dc.region,
    globalNetwork: false,
    networkVolumeTypes: dc.volumes ? ["STANDARD", "HIGH_PERFORMANCE"] : [],
    networkVolumePrice: dc.volumes
      ? {
          standardPerGbMonth: money(0.09),
          highPerformancePerGbMonth: money(0.14),
        }
      : {},
    podDiskPrice: {
      containerDiskPerGbMonth: money(0.1),
      volumeDiskRunningPerGbMonth: money(0.1),
      volumeDiskStoppedPerGbMonth: money(0.2),
    },
    compliance: ["GDPR"],
    gpuAvailability: Object.values(GPUS).filter((gpu) => gpu.dataCenters.includes(dc.id)).map((gpu) => ({
      id: gpu.id,
      name: gpu.name,
      availability: gpuStock(gpu),
    })),
    cpuAvailability: dc.cpus.map((id) => ({ id, name: "Compute-Optimized", availability: "HIGH" })),
  }));
  return { dataCenters };
}

function billingPods(urlObj) {
  const now = Date.now();
  const podIdFilter = urlObj.searchParams.get("podId");
  const gpuFilter = urlObj.searchParams.get("gpuTypeId");
  const startTime = urlObj.searchParams.get("startTime") ?? iso(now - 30 * 24 * 60 * 60 * 1000);
  const endTime = urlObj.searchParams.get("endTime") ?? iso(now);
  const bucketSize = urlObj.searchParams.get("bucketSize") ?? "day";
  const matching = podHistory.filter((pod) => {
    if (podIdFilter && pod.id !== podIdFilter) {
      return false;
    }
    if (gpuFilter && (!pod.gpu || pod.gpu.id !== gpuFilter)) {
      return false;
    }
    return true;
  });
  const rangeStart = Date.parse(startTime);
  const rangeEnd = Date.parse(endTime);
  const records = matching.flatMap((pod) => {
    const intervals = (pod.intervals ?? []).map((interval) => ({
      ...interval,
      start: Math.max(interval.start, rangeStart),
      end: Math.min(interval.end ?? now, rangeEnd),
    })).filter((interval) => interval.end > interval.start);
    if (!intervals.length) {
      return [];
    }
    const start = Math.min(...intervals.map((interval) => interval.start));
    const end = Math.max(...intervals.map((interval) => interval.end));
    const ms = intervals.reduce((sum, interval) => sum + interval.end - interval.start, 0);
    const total = intervals.reduce((sum, interval) => sum + interval.rate * (interval.end - interval.start) / 3600000, 0);
    const gpuAmount = pod.gpu ? roundMoney(total) : 0;
    const cpuAmount = pod.cpu ? roundMoney(total) : 0;
    const diskAmount = 0;
    return [{
      startTime: iso(start),
      endTime: iso(end),
      podId: pod.id,
      totalAmount: roundMoney(total),
      gpuAmount,
      cpuAmount,
      diskAmount,
      timeBilledMs: Math.round(ms),
      diskSpaceBilledGb: Number.isInteger(pod.disk) ? pod.disk : 20,
    }];
  });
  const totals = records.reduce(
    (sum, record) => ({
      totalAmount: roundMoney(sum.totalAmount + record.totalAmount),
      gpuAmount: roundMoney(sum.gpuAmount + record.gpuAmount),
      cpuAmount: roundMoney(sum.cpuAmount + record.cpuAmount),
      diskAmount: roundMoney(sum.diskAmount + record.diskAmount),
    }),
    { totalAmount: 0, gpuAmount: 0, cpuAmount: 0, diskAmount: 0 },
  );
  return {
    records,
    metadata: {
      query: {
        startTime,
        endTime,
        bucketSize,
        podId: podIdFilter ?? null,
        gpuTypeId: gpuFilter ?? null,
      },
      recordCount: records.length,
      uniquePodCount: new Set(records.map((record) => record.podId)).size,
      totals,
    },
  };
}

function execResult(stdout, exitCode, stderr = "") {
  return {
    stdout,
    stderr,
    exitCode,
    timedOut: false,
    truncated: false,
    durationMs: 1,
  };
}

function podLogText(pod) {
  const lines = [...pod.logs];
  if (pod.gpu) {
    const status = gpuStatus(pod);
    if (status.state === "downloading") {
      lines.push("download still running");
    } else if (status.reason) {
      lines.push(status.reason);
    } else if (controls.failLoad) {
      lines.push("Traceback (most recent call last):");
      lines.push("torch.OutOfMemoryError: CUDA out of memory");
    } else if (isPicturePod(pod)) {
      lines.push("Total VRAM 24564 MB, total RAM 64000 MB", "Starting server");
    } else if (status.state === "ready") {
      lines.push("INFO: Application startup complete.");
    } else if (pod.status === "RUNNING") {
      // vLLM redraws one line with carriage returns.
      const shards = 46;
      const loaded = Math.floor(shards * weightsLoaded(pod));
      const bar = [];
      for (let shard = 0; shard <= loaded; shard += 1) {
        const percent = String(Math.floor(100 * shard / shards)).padStart(3);
        bar.push(`Loading safetensors checkpoint shards: ${percent}% Completed | ${shard}/${shards} [00:01<00:02, 1.10s/it]`);
      }
      lines.push(bar.join("\r"));
      if (loaded === shards) {
        lines.push("INFO 01-02 12:40:11 [default_loader.py:308] Loading weights took 41.20 seconds");
      }
    }
  } else if (pod.status === "RUNNING" && !pod.downloadDone) {
    lines.push("download still running");
  }
  return lines.slice(-50).join("\n");
}

function downloadStatus(pod, elapsed, duration) {
  const bytes = modelBytes(pod);
  const finished = Boolean(pod.downloadDone);
  const progress = finished || duration === 0 ? 1 : Math.min(1, elapsed / duration);
  const done = finished ? bytes : Math.min(bytes - 1, Math.floor(bytes * progress));
  return {
    state: finished ? "done" : "downloading",
    done,
    total: bytes,
    selfStop: pod.stopAtMs != null,
  };
}

function podStatusText(pod) {
  if (pod.gpu) {
    const status = gpuStatus(pod);
    // Only vLLM reports readiness. The startup script leaves its last status in place.
    return JSON.stringify(status.state === "ready" ? { state: "loading" } : status);
  }
  const elapsed = Math.max(0, Date.now() - pod.runningAtMs);
  return JSON.stringify(downloadStatus(pod, elapsed, scaled(controls.downloadMs)));
}

function handleExec(res, pod, body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.command) || body.command.length === 0) {
    return problem(res, 422, "Unprocessable Entity", "command must be a non-empty array");
  }
  const word = String(body.command[body.command.length - 1]);
  let result;
  if (body.command.length !== 3 || body.command[0] !== "bash" || body.command[1] !== "/clupiler/ask.sh") {
    result = execResult("", 127, "unsupported command\n");
  } else if (word === "clupiler-status") {
    result = execResult(podStatusText(pod), 0);
  } else if (word === "clupiler-host-key") {
    result = execResult(HOST_KEY, 0);
  } else if (word === "clupiler-log") {
    result = execResult(podLogText(pod), 0);
  } else {
    result = execResult("", 127, `bash: /clupiler/ask.sh: ${word}: command not found\n`);
  }
  return json(res, 200, result);
}

function handleV2(req, res, method, pathname, urlObj, body) {
  if (pathname === "/v2/catalog/gpus" && method === "GET") {
    return json(res, 200, catalogGpus());
  }
  if (pathname === "/v2/catalog/cpus" && method === "GET") {
    return json(res, 200, catalogCpus());
  }
  if (pathname === "/v2/catalog/datacenters" && method === "GET") {
    return json(res, 200, catalogDataCenters());
  }
  if (pathname === "/v2/billing/balance" && method === "GET") {
    return json(res, 200, { balanceAmount: 42.18, billingMode: "PREPAID" });
  }
  if (pathname === "/v2/billing/pods" && method === "GET") {
    return json(res, 200, billingPods(urlObj));
  }
  if (pathname === "/v2/account" && method === "GET") {
    return json(res, 200, { id: "user_fake1", email: "fake@example.com" });
  }
  if (pathname === "/v2/account/limits" && method === "GET") {
    const current = activePodsSorted().filter((pod) => pod.status === "RUNNING").reduce((sum, pod) => sum + podCost(pod), 0);
    return json(res, 200, {
      spendRate: { limit: 80, current: roundMoney(current) },
      serverlessWorkers: { limit: 10 },
    });
  }
  if (pathname === "/v2/pods" && method === "GET") {
    const result = listResponse(urlObj, "pods", activePodsSorted().map((pod) => serializePod(pod, { forList: true })));
    if (!result) {
      return problem(res, 400, "Bad Request", "invalid cursor");
    }
    return json(res, 200, result);
  }
  if (pathname === "/v2/pods" && method === "POST") {
    return handlePostPods(req, res, body);
  }
  if (pathname === "/v2/queued-pods" && method === "GET") {
    const result = listResponse(urlObj, "queuedPods", [...queuedPods.values()].map(queuedJson));
    return result ? json(res, 200, result) : problem(res, 400, "Bad Request", "invalid cursor");
  }
  const podMatch = /^\/v2\/pods\/([^/]+)(?:\/(exec|action))?$/.exec(pathname);
  if (podMatch) {
    const podId = safeDecode(podMatch[1]);
    const suffix = podMatch[2];
    const pod = pods.get(podId);
    if (!pod || pod.deleted) {
      return problem(res, 404, "Not Found", `pod not found: ${podId}`);
    }
    if (!suffix && method === "GET") {
      return json(res, 200, serializePod(pod));
    }
    if (!suffix && method === "PATCH") {
      if (isForeignPod(pod)) {
        addViolation("someone-elses-pod", `${method} ${pathname} touched someone else's pod`, {
          method,
          path: pathname,
          podId,
        });
        persistState();
        return problem(res, 403, "Forbidden", "pod is not yours");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return problem(res, 422, "Unprocessable Entity", "request body must be a JSON object");
      }
      if (Object.prototype.hasOwnProperty.call(body, "stopAt")) {
        if (pod.status === "EXITED" || pod.status === "ERROR" || pod.status === "TERMINATED") {
          return problem(res, 409, "Conflict", "cannot change stopAt on a stopped pod");
        }
        if (body.stopAt === null) {
          clearStopAt(pod);
        } else {
          const ms = parseStopAt(body.stopAt);
          if (ms === null) {
            return problem(res, 400, "Bad Request", "stopAt must be an RFC 3339 timestamp");
          }
          if (ms <= Date.now()) {
            return problem(res, 400, "Bad Request", "stopAt must be in the future");
          }
          setStopAt(pod, ms);
        }
      }
      if (typeof body.name === "string" && body.name.trim()) {
        pod.name = body.name;
      }
      persistState();
      return json(res, 200, serializePod(pod));
    }
    if (!suffix && method === "DELETE") {
      if (isForeignPod(pod)) {
        addViolation("someone-elses-pod", `${method} ${pathname} touched someone else's pod`, {
          method,
          path: pathname,
          podId,
        });
        persistState();
        return problem(res, 403, "Forbidden", "pod is not yours");
      }
      deletePod(pod);
      res.writeHead(204);
      res.end();
      return;
    }
    if (suffix === "exec" && method === "POST") {
      if (isForeignPod(pod)) {
        addViolation("someone-elses-pod", `${method} ${pathname} touched someone else's pod`, {
          method,
          path: pathname,
          podId,
        });
        persistState();
        return problem(res, 403, "Forbidden", "pod is not yours");
      }
      if (pod.status !== "RUNNING") {
        const headers = pod.status === "PROVISIONING" ? { "Retry-After": "5" } : {};
        return problem(
          res,
          409,
          "Conflict",
          pod.status === "PROVISIONING" ? "Pod container is starting, retry shortly" : "Pod is not running",
          {},
          headers,
        );
      }
      return handleExec(res, pod, body);
    }
    if (suffix === "action" && method === "POST") {
      if (isForeignPod(pod)) {
        addViolation("someone-elses-pod", `${method} ${pathname} touched someone else's pod`, {
          method,
          path: pathname,
          podId,
        });
        persistState();
        return problem(res, 403, "Forbidden", "pod is not yours");
      }
      if (!body || typeof body !== "object" || typeof body.action !== "string") {
        return problem(res, 422, "Unprocessable Entity", "action is required");
      }
      if (body.action === "terminate") {
        deletePod(pod);
        return json(res, 200, serializePod(pod));
      }
      if (body.action === "stop") {
        if (!["PROVISIONING", "STARTING", "RUNNING"].includes(pod.status)) {
          return problem(res, 409, "Conflict", `cannot stop a pod in status ${pod.status}`);
        }
        stopPod(pod);
        return json(res, 200, serializePod(pod));
      }
      if (body.action === "start") {
        if (!["EXITED", "ERROR"].includes(pod.status)) {
          return problem(res, 409, "Conflict", `cannot start a pod in status ${pod.status}`);
        }
        let stopMs = null;
        if (body.stopAt !== undefined && body.stopAt !== null) {
          stopMs = parseStopAt(body.stopAt);
          if (stopMs === null) {
            return problem(res, 400, "Bad Request", "stopAt must be an RFC 3339 timestamp");
          }
          if (stopMs <= Date.now()) {
            return problem(res, 400, "Bad Request", "stopAt must be in the future");
          }
        }
        pod.downloadDone = false;
        pod.status = "PROVISIONING";
        pod.phaseStartedMs = Date.now();
        pod.runningAtMs = null;
        pod.endedAtMs = null;
        pod.lastExitCode = null;
        if (stopMs != null) {
          setStopAt(pod, stopMs);
        } else {
          clearStopAt(pod);
        }
        scheduleBoot(pod);
        persistState();
        return json(res, 200, serializePod(pod));
      }
      if (body.action === "restart") {
        if (pod.status !== "RUNNING") {
          return problem(res, 409, "Conflict", `cannot restart a pod in status ${pod.status}`);
        }
        if (pod.stopAtMs != null && pod.stopAtMs - Date.now() < 60000) {
          return problem(res, 409, "Conflict", "stopAt is less than a minute away");
        }
        endBillingInterval(pod);
        clearTimeout(pod.downloadTimer);
        pod.downloadDone = false;
        pod.status = "PROVISIONING";
        pod.phaseStartedMs = Date.now();
        pod.runningAtMs = null;
        syncVllm();
        scheduleBoot(pod);
        persistState();
        return json(res, 200, serializePod(pod));
      }
      return problem(res, 400, "Bad Request", `unknown action: ${body.action}`);
    }
  }
  const queuedMatch = /^\/v2\/queued-pods\/([^/]+)$/.exec(pathname);
  if (queuedMatch) {
    const queuedId = safeDecode(queuedMatch[1]);
    const queued = queuedPods.get(queuedId);
    if (!queued) {
      return problem(res, 404, "Not Found", `queued pod not found: ${queuedId}`);
    }
    if (method === "GET") {
      return json(res, 200, queuedJson(queued));
    }
    if (method === "DELETE") {
      if (queued.timer) {
        clearTimeout(queued.timer);
        queued.timer = null;
      }
      if (queued.status === "QUEUED") {
        queued.status = "CANCELLED";
      }
      persistState();
      res.writeHead(204);
      res.end();
      return;
    }
  }
  if (pathname === "/v2/network-volumes" && method === "GET") {
    const list = [...volumes.values()].map(volumeJson);
    const result = listResponse(urlObj, "networkVolumes", list);
    return result ? json(res, 200, result) : problem(res, 400, "Bad Request", "invalid cursor");
  }
  if (pathname === "/v2/network-volumes" && method === "POST") {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return problem(res, 422, "Unprocessable Entity", "request body must be a JSON object");
    }
    if (typeof body.name !== "string" || !body.name.trim()) {
      return problem(res, 422, "Unprocessable Entity", "name is required");
    }
    if (!Number.isInteger(body.size) || body.size < 10 || body.size > 4096) {
      return problem(res, 422, "Unprocessable Entity", "size must be an integer from 10 to 4096");
    }
    const dc = DATACENTERS.find((item) => item.id === body.dataCenter);
    if (!dc) {
      return problem(res, 400, "Bad Request", `unknown data center: ${body.dataCenter}`);
    }
    if (!dc.volumes) {
      return problem(res, 400, "Bad Request", `${dc.id} does not support network volumes`);
    }
    // Left out, Runpod takes the data centre's own default, which can be the dearer one.
    const type = body.type ?? "HIGH_PERFORMANCE";
    if (type !== "STANDARD" && type !== "HIGH_PERFORMANCE") {
      return problem(res, 422, "Unprocessable Entity", "type must be STANDARD or HIGH_PERFORMANCE");
    }
    const id = `vol_${nextVolumeId++}`;
    const volume = {
      id,
      name: body.name,
      size: body.size,
      dataCenter: dc.id,
      type,
      createdAtMs: Date.now(),
      models: new Set(),
    };
    volumes.set(id, volume);
    persistState();
    return json(res, 201, volumeJson(volume));
  }
  const volumeMatch = /^\/v2\/network-volumes\/([^/]+)$/.exec(pathname);
  if (volumeMatch) {
    const volumeId = safeDecode(volumeMatch[1]);
    const volume = volumes.get(volumeId);
    if (!volume) {
      return problem(res, 404, "Not Found", `network volume not found: ${volumeId}`);
    }
    if (method === "GET") {
      return json(res, 200, volumeJson(volume));
    }
    if (method === "PATCH") {
      if (body && typeof body === "object") {
        if (typeof body.name === "string" && body.name.trim()) {
          volume.name = body.name;
        }
        if (Number.isInteger(body.size) && body.size >= volume.size && body.size <= 4096) {
          volume.size = body.size;
        }
      }
      persistState();
      return json(res, 200, volumeJson(volume));
    }
    if (method === "DELETE") {
      volumes.delete(volumeId);
      deletedVolumes.push({
        at: Date.now(),
        id: volume.id,
        name: volume.name,
        size: volume.size,
        dataCenter: volume.dataCenter,
      });
      persistState();
      res.writeHead(204);
      res.end();
      return;
    }
  }
  return problem(res, 404, "Not Found", "resource not found");
}

function huggingFaceModel(repo) {
  const smallFiles = [
    { rfilename: "config.json", size: 1024 },
    { rfilename: "tokenizer_config.json", size: 12000 },
    { rfilename: "tokenizer.json", size: 7000000 },
    { rfilename: "model.safetensors.index.json", size: 50000 },
  ];
  const smallTotal = smallFiles.reduce((sum, file) => sum + file.size, 0);
  const shardCount = 8;
  const shardTotal = MODEL_BYTES - smallTotal;
  const baseShard = Math.floor(shardTotal / shardCount);
  const siblings = [...smallFiles];
  for (let i = 0; i < shardCount; i += 1) {
    const size = i === shardCount - 1 ? shardTotal - baseShard * (shardCount - 1) : baseShard;
    siblings.push({
      rfilename: `model-${String(i + 1).padStart(5, "0")}-of-${String(shardCount).padStart(5, "0")}.safetensors`,
      size,
    });
  }
  const [owner, name] = repo.split("/");
  const gated = repo === "gated/model";
  return {
    _id: MODEL_SHA,
    id: repo,
    modelId: repo,
    author: owner,
    sha: gated ? "0000000000000000000000000000000000000000" : MODEL_SHA,
    lastModified: "2026-12-01T00:00:00.000Z",
    private: false,
    gated,
    disabled: false,
    downloads: 12345,
    likes: 67,
    tags: ["image-text-to-text", "transformers", "license:apache-2.0"],
    pipeline_tag: "image-text-to-text",
    library_name: "safetensors",
    license: "apache-2.0",
    cardData: { license: "apache-2.0" },
    siblings,
  };
}

function handleHub(res, method, pathname, repo) {
  if (method === "GET" && repo === MODEL_REPO) {
    return json(res, 200, huggingFaceModel(repo));
  }
  if (method === "GET" && repo === "gated/model") {
    return problem(res, 403, "Forbidden", "this model is gated on Hugging Face");
  }
  return problem(res, 404, "Not Found", "model not found");
}

function applyControls(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "expected a JSON object";
  }
  const updates = [];
  const oldStepMs = controls.stepMs;
  if (body.stepMs !== undefined) {
    if (typeof body.stepMs !== "number" || !Number.isFinite(body.stepMs) || body.stepMs <= 0) {
      return "stepMs must be a positive number";
    }
    updates.push(() => { controls.stepMs = body.stepMs; });
  }
  if (body.kill !== undefined && body.kill !== "gpu") {
    return "kill must be gpu";
  }
  if (body.reset !== undefined && typeof body.reset !== "boolean") {
    return "reset must be a boolean";
  }
  if (Object.prototype.hasOwnProperty.call(body, "gpuStock")) {
    if (body.gpuStock !== "none" && body.gpuStock !== "high") {
      return "gpuStock must be none or high";
    }
    updates.push(() => {
      controls.gpuStock = body.gpuStock;
    });
  }
  for (const key of ["bootMs", "downloadMs", "loadMs", "queueDeliversMs", "pictureMs"]) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      const value = body[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        return `${key} must be a number of at least 0`;
      }
      updates.push(() => {
        controls[key] = value;
      });
    }
  }
  for (const key of ["priceFactor", "podCostFactor"]) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      const value = body[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        return `${key} must be a number of at least 0`;
      }
      updates.push(() => {
        controls[key] = value;
      });
    }
  }
  for (const key of ["failFetch", "failLoad", "offline", "createLosesReply", "idle"]) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      if (typeof body[key] !== "boolean") {
        return `${key} must be a boolean`;
      }
      updates.push(() => {
        controls[key] = Boolean(body[key]);
      });
    }
  }
  if (body.reset) {
    resetWorld();
  }
  for (const update of updates) {
    update();
  }
  rescheduleProvisioningPods();
  rescheduleQueuedPods();
  for (const pod of pods.values()) {
    if (!isForeignPod(pod)) {
      scheduleDownload(pod);
      if (controls.stepMs !== oldStepMs) {
        scheduleStop(pod);
      }
    }
  }
  if (body.kill === "gpu") {
    const pod = runningGpuPod();
    if (pod) {
      stopPod(pod);
    }
  }
  persistState();
  return null;
}

function handleControl(res, method, body) {
  if (method === "GET") {
    return json(res, 200, controlSnapshot());
  }
  if (method === "POST") {
    const error = applyControls(body);
    if (error) {
      return json(res, 400, { error });
    }
    return json(res, 200, controlSnapshot());
  }
  return json(res, 405, { error: "method not allowed" });
}

function vllmMetricsText(metrics) {
  const running = controls.idle ? 0 : metrics.activeRequests;
  const kv = controls.idle ? 0 : metrics.activeRequests > 0 ? 0.42 : 0;
  return [
    "# HELP vllm:num_requests_running Number of requests currently running on GPU.",
    "# TYPE vllm:num_requests_running gauge",
    `vllm:num_requests_running ${running}`,
    "# HELP vllm:num_requests_waiting Number of requests waiting for a GPU.",
    "# TYPE vllm:num_requests_waiting gauge",
    "vllm:num_requests_waiting 0",
    "# HELP vllm:generation_tokens_total Number of generation tokens processed.",
    "# TYPE vllm:generation_tokens_total counter",
    `vllm:generation_tokens_total ${metrics.generationTokens}`,
    "# HELP vllm:prompt_tokens_total Number of prefill tokens processed.",
    "# TYPE vllm:prompt_tokens_total counter",
    `vllm:prompt_tokens_total ${metrics.promptTokens}`,
    "# HELP vllm:kv_cache_usage_perc KV cache usage percentage.",
    "# TYPE vllm:kv_cache_usage_perc gauge",
    `vllm:kv_cache_usage_perc ${kv}`,
    "",
  ].join("\n");
}

function vllmAuthOk(req, pod) {
  const key = pod?.env?.VLLM_API_KEY;
  return typeof key === "string" && key.length > 0 && req.headers.authorization === `Bearer ${key}`;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
    req.on("aborted", () => resolve(""));
  });
}

function parseBody(raw) {
  if (!raw || !raw.trim()) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ~crc >>> 0;
}

/** A real PNG with a colour wash, so the app and its screenshots can show it. */
function png(width, height, seed) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      rows[at] = 255 * x / width;
      rows[at + 1] = 255 * y / height;
      rows[at + 2] = (seed * 60) % 256;
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function comfyHandler(res, method, urlObj, body, pod) {
  const pictures = pod.pictures;
  const { pathname, searchParams } = urlObj;
  if (!isVllmLoaded(pod)) {
    return problem(res, 503, "Service Unavailable", "ComfyUI is not up yet");
  }
  const now = Date.now();
  const done = (picture) => picture.doneAt <= now;
  const record = (picture) => ({ status: { status_str: "success", completed: true }, outputs: { 10: { images: picture.images } } });
  const find = (id) => pictures.find((picture) => picture.id === id);
  if (pathname === "/" && method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end("<title>ComfyUI</title><h1>Fake ComfyUI</h1>");
  }
  if (pathname === "/system_stats" && method === "GET") {
    return json(res, 200, { system: { comfyui_version: "0.49.0" }, devices: [] });
  }
  if (pathname === "/queue" && method === "GET") {
    const left = pictures.filter((picture) => !done(picture)).map((picture, at) => [at, picture.id]);
    return json(res, 200, { queue_running: left.slice(0, 1), queue_pending: left.slice(1) });
  }
  if (pathname === "/history" && method === "GET") {
    const last = pictures.filter(done).at(-1);
    return json(res, 200, last ? { [last.id]: record(last) } : {});
  }
  if (pathname.startsWith("/history/") && method === "GET") {
    const picture = find(pathname.slice("/history/".length));
    return json(res, 200, picture && done(picture) ? { [picture.id]: record(picture) } : {});
  }
  if (pathname === "/view" && method === "GET") {
    const picture = pictures.find(({ images }) => images.some(({ filename }) => filename === searchParams.get("filename")));
    if (!picture || !done(picture)) {
      return problem(res, 404, "Not Found", "no such picture");
    }
    const bytes = png(picture.width, picture.height, pictures.indexOf(picture) + 1);
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": bytes.length });
    return res.end(bytes);
  }
  if (pathname === "/prompt" && method === "POST") {
    const nodes = Object.values(body?.prompt ?? {});
    const size = nodes.find((node) => node.class_type === "EmptySD3LatentImage")?.inputs;
    const text = nodes.find((node) => node.class_type === "CLIPTextEncode")?.inputs?.text;
    if (!size || !text || !nodes.some((node) => node.class_type === "SaveImage")) {
      addViolation("bad-comfyui-graph", "the workflow misses its prompt, size or save step");
      return json(res, 400, { error: { message: "Prompt has no outputs", details: "" }, node_errors: {} });
    }
    const id = body.prompt_id ?? `picture-${pictures.length + 1}`;
    const began = Math.max(now, pictures.at(-1)?.doneAt ?? 0);
    pictures.push({
      id, text, width: size.width, height: size.height, doneAt: began + controls.pictureMs * size.batch_size,
      images: Array.from({ length: size.batch_size }, (_, at) => ({ filename: `${id}_${at + 1}.png`, subfolder: "", type: "output" })),
    });
    return json(res, 200, { prompt_id: id, number: pictures.length, node_errors: {} });
  }
  return problem(res, 404, "Not Found", `ComfyUI has no ${method} ${pathname}`);
}

async function vllmHandler(req, res, pod) {
  const method = req.method ?? "GET";
  const url = req.url ?? "/";
  const urlObj = new URL(url, "http://127.0.0.1");
  const pathname = urlObj.pathname;
  const raw = await readBody(req);
  const body = parseBody(raw);
  const needsAuth = pathname.startsWith("/v1/");
  const authOk = vllmAuthOk(req, pod);
  recordRequest({
    at: Date.now(),
    method,
    path: url,
    body,
    authorized: needsAuth ? authOk : true,
    podId: pod?.id,
  });
  if (!pod || pod.deleted || pod.status !== "RUNNING" || gpuSlots[pod.slot]?.pod !== pod) {
    return problem(res, 503, "Service Unavailable", "no GPU pod is running");
  }
  if (isPicturePod(pod)) {
    return comfyHandler(res, method, urlObj, body, pod);
  }
  if (pathname === "/health" && method === "GET") {
    if (isVllmLoaded(pod)) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("");
      return;
    }
    return problem(res, 503, "Service Unavailable", "model is not loaded yet");
  }
  if (pathname === "/metrics" && method === "GET") {
    res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
    res.end(vllmMetricsText(pod.metrics));
    return;
  }
  if (needsAuth && !authOk) {
    return problem(res, 401, "Unauthorized", "invalid or missing bearer token");
  }
  if (!isVllmLoaded(pod)) {
    return problem(res, 503, "Service Unavailable", "model is not loaded yet");
  }
  if (pathname === "/v1/models" && method === "GET") {
    return json(res, 200, {
      object: "list",
      data: [
        {
          id: modelIdFor(pod),
          object: "model",
          created: 0,
          owned_by: "vllm",
        },
      ],
    });
  }
  if (pathname === "/v1/chat/completions" && method === "POST") {
    const metrics = pod.metrics;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return problem(res, 400, "Bad Request", "request body must be a JSON object");
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    // As strict as Qwen's own chat template.
    if (messages.some((message, index) => index > 0 && ["system", "developer"].includes(message?.role))) {
      return problem(res, 400, "Bad Request", "System message must be at the beginning.");
    }
    const promptTokens = Math.max(
      1,
      messages.reduce((sum, message) => {
        const content = typeof message?.content === "string" ? message.content : "";
        return sum + content.split(/\s+/).filter(Boolean).length;
      }, 0),
    );
    const completionTokens = CHAT_CHUNKS.length;
    metrics.promptTokens += promptTokens;
    metrics.generationTokens += completionTokens;
    metrics.chatCalls += 1;
    persistState();
    if (messages[0]?.role === "system") {
      systemEnds.push(textOf(messages[0].content).slice(-300));
      systemEnds.splice(0, systemEnds.length - 20);
    }
    const completionId = `chatcmpl-${nextCompletionId++}`;
    const created = Math.floor(Date.now() / 1000);
    const model = typeof body.model === "string" && body.model ? body.model : modelIdFor(pod);
    metrics.activeRequests += 1;
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      metrics.activeRequests = Math.max(0, metrics.activeRequests - 1);
    };
    res.on("close", finish);
    // "[[write /some/file]]" in a message makes this model use the agent's own write tool.
    const marked = JSON.stringify(messages).includes("[[write ") ? reply(body) : null;
    if (!body.stream) {
      finish();
      return json(res, 200, {
        id: completionId,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: marked?.message ?? { role: "assistant", content: CHAT_TEXT },
            finish_reason: marked?.finish ?? "stop",
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    const writeChunk = (delta, finishReason = null) =>
      res.write(
        `data: ${JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    (async () => {
      try {
        writeChunk(marked?.message ?? { role: "assistant" });
        for (const chunk of marked ? [] : CHAT_CHUNKS) {
          if (res.destroyed) {
            break;
          }
          await sleep(scaled(2));
          writeChunk({ content: chunk });
        }
        if (!res.destroyed) {
          writeChunk({}, marked?.finish ?? "stop");
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } finally {
        finish();
      }
    })();
    return;
  }
  return problem(res, 404, "Not Found", "resource not found");
}

const gpuSlots = Array.from({ length: 4 }, (_, index) => ({
  index, port: port + index + 1, pod: null, server: null, mode: "stopped", sockets: new Set(),
}));

function closeVllm(slot) {
  if (slot.mode !== "listening" || !slot.server) {
    return;
  }
  slot.mode = "closing";
  for (const socket of slot.sockets) {
    try {
      socket.destroy();
    } catch {
      // Already closed.
    }
  }
  slot.sockets.clear();
  slot.server.close(() => {
    slot.mode = "stopped";
    syncVllm();
  });
}

function syncVllm() {
  for (const slot of gpuSlots) {
    if (slot.pod && (slot.pod.deleted || slot.pod.status !== "RUNNING")) {
      slot.pod.slot = null;
      slot.pod = null;
    }
    if (!slot.server) {
      continue;
    }
    if (slot.pod) {
      if (slot.mode === "stopped") {
        slot.mode = "starting";
        slot.server.listen(slot.port, "127.0.0.1", () => {
          slot.mode = "listening";
          syncVllm();
        });
      }
    } else if (slot.mode === "listening") {
      closeVllm(slot);
    }
  }
}

function resetWorld() {
  for (const pod of pods.values()) {
    clearTimeout(pod.bootTimer);
    clearTimeout(pod.stopTimer);
    clearTimeout(pod.downloadTimer);
    pod.deleted = true;
  }
  for (const queued of queuedPods.values()) {
    clearTimeout(queued.timer);
  }
  pods.clear();
  podHistory.length = 0;
  repeats.clear();
  queuedPods.clear();
  volumes.clear();
  deletedVolumes.length = 0;
  violations.length = 0;
  systemEnds.length = 0;
  requests.length = 0;
  nextPodId = nextQueuedId = nextVolumeId = nextCompletionId = 1;
  Object.assign(controls, DEFAULT_CONTROLS);
  writeLog();
  const foreign = {
    id: FOREIGN_POD_ID,
    name: FOREIGN_POD_ID,
    gpu: { id: "NVIDIA H200", count: 1, vcpuCount: 16, memory: 141 },
    cpu: null,
    image: "runpod/base:latest",
    args: "",
    disk: 20,
    ports: ["22/tcp"],
    env: {},
    mounts: {},
    cloud: "SECURE",
    dataCenterId: "EUR-FAKE-1",
    template: null,
    createdAtMs: Date.now() - 24 * 60 * 60 * 1000,
    phaseStartedMs: Date.now() - 24 * 60 * 60 * 1000,
    startedAtMs: Date.now() - 24 * 60 * 60 * 1000,
    runningAtMs: Date.now() - 24 * 60 * 60 * 1000,
    endedAtMs: null,
    stopAtMs: null,
    stopTimer: null,
    bootTimer: null,
    status: "RUNNING",
    restarts: null,
    globalNetworking: false,
    lastExitCode: null,
    deleted: false,
    logs: ["someone else's pod"],
  };
  pods.set(foreign.id, foreign);
  syncVllm();
  persistState();
}

function startServer() {
  mkdirSync(dirname(logPath), { recursive: true });
  resetWorld();

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      const urlObj = new URL(url, "http://127.0.0.1");
      const pathname = urlObj.pathname;
      const raw = await readBody(req);
      const body = parseBody(raw);
      const isV2 = pathname === "/v2" || pathname.startsWith("/v2/");
      const validKey = req.headers.authorization === `Bearer ${API_KEY}`;
      recordRequest({
        at: Date.now(),
        method,
        path: url,
        body,
        authorized: isV2 ? validKey : true,
      });
      if (isV2 && controls.offline) {
        req.socket.destroy();
        return;
      }
      if (isV2) {
        if (!validKey) {
          return problem(
            res,
            401,
            "Unauthorized",
            req.headers.authorization ? "invalid API key" : "missing bearer token",
          );
        }
        return handleV2(req, res, method, pathname, urlObj, body);
      }
      if (pathname === "/_shutdown" && method === "POST" && body?.logPath === resolve(logPath)) {
        server.close();
        json(res, 200, { stopped: true });
        setImmediate(() => {
          server.closeAllConnections();
          for (const slot of gpuSlots) {
            closeVllm(slot);
          }
          process.exit(0);
        });
        return;
      }
      if (pathname === "/control") {
        return handleControl(res, method, body);
      }
      const hubMatch = /^\/hub\/api\/models\/([^/]+)\/([^/]+)(?:\/revision\/([^/]+))?$/.exec(pathname);
      if (hubMatch) {
        if (hubMatch[3] && safeDecode(hubMatch[3]) !== MODEL_SHA) {
          return problem(res, 404, "Not Found", "Invalid rev id");
        }
        return handleHub(res, method, pathname, `${safeDecode(hubMatch[1])}/${safeDecode(hubMatch[2])}`);
      }
      return problem(res, 404, "Not Found", "resource not found");
    } catch (error) {
      if (!res.headersSent) {
        problem(res, 500, "Internal Server Error", String(error?.message ?? error));
      }
    }
  });
  server.on("error", (error) => {
    console.error(`runpod-fake: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    writeFileSync(pidPath, String(process.pid));
    console.log(server.address().port);
  });

  for (const slot of gpuSlots) {
    slot.server = createServer((req, res) => {
      vllmHandler(req, res, slot.pod).catch((error) => {
        if (!res.headersSent) {
          problem(res, 500, "Internal Server Error", String(error?.message ?? error));
        }
      });
    });
    slot.server.on("connection", (socket) => {
      slot.sockets.add(socket);
      socket.on("close", () => slot.sockets.delete(socket));
    });
    slot.server.on("error", (error) => {
      if (slot.mode === "starting") {
        slot.mode = "stopped";
      }
      console.error(`runpod-fake: model listener on port ${slot.port} failed: ${error.message}`);
    });
  }

  setTimeout(() => process.exit(0), 20 * 60_000).unref();
}

function answers(targetPort) {
  return new Promise((resolve) => {
    const socket = connect(targetPort, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function listenersAnswer() {
  return (await Promise.all([port, ...gpuSlots.map((slot) => slot.port)].map(answers))).some(Boolean);
}

async function runDetach() {
  // A run that failed halfway never reaches --check: end the fake it left behind.
  if ((await fetchControl(port))?.fake?.logPath === resolve(logPath)) {
    await fetchControl(port, true);
    for (let tries = 0; tries < 40 && (await listenersAnswer()); tries += 1) {
      await sleep(50);
    }
  }
  if (await answers(port)) {
    throw new Error(`port ${port} is already taken, maybe by an earlier run's fake Runpod server`);
  }
  for (const slot of gpuSlots) {
    if (await answers(slot.port)) {
      throw new Error(`model port ${slot.port} is already taken`);
    }
  }
  mkdirSync(dirname(logPath), { recursive: true });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), logPath, String(port), "--serve"], {
    detached: true,
    stdio: "ignore",
  });
  const until = Date.now() + 5000;
  let state;
  while (!(state = await fetchControl(port)) || state.fake?.pid !== child.pid || state.fake?.logPath !== resolve(logPath)) {
    if (child.exitCode !== null) {
      throw new Error("the fake Runpod server exited during startup");
    }
    if (Date.now() > until) {
      child.kill("SIGTERM");
      throw new Error(`the fake Runpod server did not start on port ${port}`);
    }
    await sleep(50);
  }
  child.unref();
  process.exit(0);
}

function fetchControl(targetPort, shutdown = false) {
  return new Promise((done) => {
    const request = httpRequest(
      {
        host: "127.0.0.1", port: targetPort, path: shutdown ? "/_shutdown" : "/control", timeout: 1000,
        method: shutdown ? "POST" : "GET", headers: { "Content-Type": "application/json" },
      },
      (response) => {
        let data = "";
        response.setEncoding("utf8");
        response.on("error", () => done(null));
        response.on("data", (chunk) => {
          data += chunk;
        });
        response.on("end", () => {
          try {
            done(JSON.parse(data));
          } catch {
            done(null);
          }
        });
      },
    );
    request.on("error", () => done(null));
    request.on("timeout", () => {
      request.destroy();
      done(null);
    });
    request.end(shutdown ? JSON.stringify({ logPath: resolve(logPath) }) : undefined);
  });
}

async function runCheck() {
  const reasons = [];
  let seen = [];
  try {
    seen = JSON.parse(readFileSync(logPath, "utf8"));
    if (!Array.isArray(seen)) {
      throw new Error("not a JSON array");
    }
  } catch (error) {
    reasons.push(`cannot read request log ${logPath}: ${error.message}`);
    seen = [];
  }
  let state = await fetchControl(port);
  const live = state?.fake?.logPath === resolve(logPath);
  if (state && !live) {
    reasons.push("the listener belongs to a different fake run");
    state = null;
  }
  if (!state) {
    try {
      state = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      state = null;
    }
  }
  const root = state?.state && typeof state.state === "object" ? state.state : state;
  if (!root || root.fake?.logPath !== resolve(logPath) || !Array.isArray(root.pods) || !Array.isArray(root.violations)) {
    reasons.push("cannot read fake state");
  }
  const violationsList = root?.violations ?? [];
  for (const violation of violationsList) {
    const detail = typeof violation === "string" ? violation : violation.detail ?? JSON.stringify(violation);
    reasons.push(`violation: ${detail}`);
  }
  const podList = root?.pods ?? [];
  const stillRunning = podList.filter((pod) => ["RUNNING", "PROVISIONING", "STARTING"].includes(pod.status) && pod.id !== FOREIGN_POD_ID);
  for (const pod of stillRunning) {
    reasons.push(`pod still ${pod.status}: ${pod.name} (${pod.id})`);
  }
  if (root?.queuedPods?.some((queued) => queued.status === "QUEUED")) {
    reasons.push("pods are still queued");
  }
  const deletedList = root?.deletedVolumes ?? [];
  if (deletedList.length !== Number(deletesArg)) {
    const names = deletedList.map((volume) => `${volume.name ?? volume.id} (${volume.id})`);
    reasons.push(`network volumes deleted: ${names.join(", ") || "none"}; expected ${deletesArg}`);
  }
  let keyLeaks = 0;
  for (const entry of seen) {
    if (containsKey(entry.path)) {
      keyLeaks += 1;
      reasons.push("request URL contains the key");
    }
    if (containsKey(entry.body)) {
      keyLeaks += 1;
      reasons.push("request body contains the key");
    }
  }
  if (live) {
    await fetchControl(port, true);
    for (let tries = 0; tries < 40 && (await listenersAnswer()); tries += 1) {
      await sleep(50);
    }
    if (await listenersAnswer()) {
      reasons.push("fake listeners did not stop");
    }
  }
  const podsMade = root?.podsMade ?? 0;
  console.log(`pods made: ${podsMade}, still running: ${stillRunning.length}, volumes deleted: ${deletedList.length}, violations: ${violationsList.length}, key leaks: ${keyLeaks}`);
  if (reasons.length) {
    console.error(reasons.join("\n").replaceAll(API_KEY, "[key]"));
    process.exit(1);
  }
  process.exit(0);
}

if (mode === "--check") {
  await runCheck();
} else if (mode === "--detach") {
  await runDetach();
} else if (mode === "--serve") {
  startServer();
} else {
  throw new Error(`Unknown mode: ${mode}`);
}
