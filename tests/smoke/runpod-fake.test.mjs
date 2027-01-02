import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const fake = fileURLToPath(new URL("./runpod-fake.mjs", import.meta.url));
const controlScript = fileURLToPath(new URL("./runpod-control.mjs", import.meta.url));
const ssh = fileURLToPath(new URL("./runpod-fake-ssh.mjs", import.meta.url));
const key = "rpa_smoke_key";
const modelKey = "local-model-secret";
const gpuId = "NVIDIA RTX PRO 6000 Blackwell Server Edition";
const model = "prem-research/DeepSeek-V4-Flash-0731-abliterated";
// The fields Runpod's API v2 description marks as required, copied 1 Jan 2027.
const schemas = JSON.parse(await readFile(new URL("./runpod-fields.json", import.meta.url), "utf8"));

function requiredFields(name) {
  const schema = schemas[name];
  return [...(schema.required ?? []), ...(schema.allOf ?? []).flatMap((part) =>
    part.$ref ? requiredFields(part.$ref.split("/").at(-1)) : part.required ?? [],
  )];
}

function matchesRequired(name, value) {
  for (const field of requiredFields(name)) {
    assert.ok(Object.hasOwn(value, field), `${name}.${field} is required`);
  }
}

async function eventually(read, predicate = Boolean, timeout = 1500) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (predicate(last)) {
      return last;
    }
    await sleep(10);
  } while (Date.now() < deadline);
  assert.fail(`condition did not arrive: ${JSON.stringify(last)}`);
}

async function freePort(count = 1) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const first = netServer();
    // Stay above the ports reserved by the app smoke, including during reservation.
    first.listen(45000 + Math.floor(Math.random() * (20000 - count)), "127.0.0.1");
    try {
      await once(first, "listening");
    } catch {
      continue;
    }
    const port = first.address().port;
    const held = [first];
    let usable = port + count - 1 <= 65535 && (port > 43876 || port + count - 1 < 43871);
    if (usable) {
      for (let offset = 1; offset < count; offset += 1) {
        const next = netServer();
        held.push(next);
        try {
          next.listen(port + offset, "127.0.0.1");
          await once(next, "listening");
        } catch {
          usable = false;
          break;
        }
      }
    }
    for (const server of held) {
      if (server.listening) {
        await new Promise((done) => server.close(done));
      }
    }
    if (usable) {
      return port;
    }
  }
  assert.fail("could not reserve local test ports");
}

function http(port, path, { method = "GET", body, token, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = request({
      host: "127.0.0.1", port, path, method, agent: false, timeout: 1000,
      headers: {
        "Content-Type": "application/json",
        ...(payload === undefined ? {} : { "Content-Length": Buffer.byteLength(payload) }),
        ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        let data = text;
        try {
          data = JSON.parse(text);
        } catch {
          // SSE and metrics are text.
        }
        resolve({ status: res.statusCode, headers: res.headers, data, text });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("local HTTP timeout")));
    req.end(payload);
  });
}

function command(script, args, options = {}) {
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"], ...options });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
  return new Promise((resolve, reject) => {
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function fixture(t, detached = false) {
  const directory = await mkdtemp(join(tmpdir(), "runpod-fake-test-"));
  const logfile = join(directory, "requests.json");
  const port = await freePort(5);
  let child;
  let closed;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await closed;
    } else if (detached) {
      await http(port, "/_shutdown", { method: "POST", body: { logPath: logfile } }).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true });
  });
  if (detached) {
    const result = await command(fake, [logfile, String(port), "--detach"]);
    assert.equal(result.code, 0, result.stderr);
  } else {
    child = spawn(process.execPath, [fake, logfile, String(port), "--serve"], { stdio: ["ignore", "pipe", "pipe"] });
    closed = once(child, "close");
    child.stdout.resume();
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    await eventually(async () => {
      assert.equal(child.exitCode, null, errors);
      return http(port, "/control").catch(() => null);
    });
  }
  const call = async (path, method = "GET", body) => {
    const response = await http(port, `/v2${path}`, { method, body, token: key });
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${response.text}`);
    return response.data;
  };
  const control = async (body) => {
    const response = await http(port, "/control", { method: body === undefined ? "GET" : "POST", body });
    assert.equal(response.status, 200, response.text);
    return response.data;
  };
  const pod = (extra = {}) => ({
    name: "clupiler-test", image: "vllm/fake:pinned", gpu: { id: gpuId, count: 2 },
    entrypoint: ["bash", "-c", "fixed script"], env: { VLLM_API_KEY: modelKey, CL_NAME: "smoke-model", CL_DIR: "/workspace/models/test" },
    disk: 40, ports: ["22/tcp"], dataCenterIds: ["EUR-FAKE-1"], stopAt: new Date(Date.now() + 600_000).toISOString(),
    ...extra,
  });
  const cpu = (extra = {}) => pod({ gpu: undefined, cpu: { id: "cpu5c", vcpuCount: 4 }, ...extra });
  const temporary = (extra = {}) => pod({
    gpu: { id: "NVIDIA H100 NVL", count: 2 }, dataCenterIds: undefined, disk: 207,
    env: { ...pod().env, CL_FETCH: "1", CL_MODEL: model, CL_REVISION: "457210de3a9d27d8142407cd0dac7b6ed6ad9325" },
    ...extra,
  });
  const exec = async (id, word = "clupiler-status") => call(`/pods/${id}/exec`, "POST", { command: ["bash", "/clupiler/ask.sh", word], timeoutSeconds: 10 });
  const running = (id) => eventually(() => call(`/pods/${id}`), (value) => value.status === "RUNNING");
  const volume = () => call("/network-volumes", "POST", { name: "keep-model", size: 250, dataCenter: "EUR-FAKE-1" });
  const mounts = (id) => ({ network: [{ volumeId: id, path: "/workspace" }] });
  const prepared = async () => {
    const storage = await volume();
    await control({ bootMs: 0, downloadMs: 0 });
    const download = await call("/pods", "POST", cpu({ mounts: mounts(storage.id) }));
    await running(download.id);
    await eventually(() => exec(download.id), (value) => JSON.parse(value.stdout).state === "done");
    await call(`/pods/${download.id}`, "DELETE");
    return storage;
  };
  return { port, logfile, directory, call, control, pod, cpu, temporary, exec, running, volume, mounts, prepared };
}

test("all Runpod routes require the key; the log stores only an auth boolean", async (t) => {
  const f = await fixture(t);
  for (const path of ["/catalog/gpus", "/catalog/cpus", "/catalog/datacenters", "/billing/balance", "/billing/pods", "/account/limits", "/pods", "/pods/missing", "/queued-pods", "/queued-pods/missing", "/network-volumes"]) {
    assert.equal((await http(f.port, `/v2${path}`)).status, 401);
    assert.equal((await http(f.port, `/v2${path}`, { token: "bad" })).status, 401);
  }
  for (const method of ["POST", "PATCH", "DELETE"]) {
    assert.equal((await http(f.port, "/v2/pods", { method, body: {} })).status, 401);
  }
  assert.equal((await f.call("/billing/balance")).balanceAmount, 42.18);
  const text = await readFile(f.logfile, "utf8");
  assert.ok(!text.includes(key));
  for (const entry of JSON.parse(text)) {
    assert.equal(typeof entry.at, "number");
    assert.equal(typeof entry.authorized, "boolean");
    assert.ok(Object.hasOwn(entry, "body"));
    assert.ok(!Object.hasOwn(entry, "headers"));
  }
});

test("catalogs expose the exact Rust fields, stock, prices and supported locations", async (t) => {
  const f = await fixture(t);
  const offers = (await f.call("/catalog/gpus?include=AVAILABILITY&count=2&cloud=SECURE")).gpus;
  assert.deepEqual(offers.map((gpu) => [gpu.id, gpu.manufacturer, gpu.memory, gpu.price.secure, gpu.availability]), [
    [gpuId, "NVIDIA", 96, 1.8, "HIGH"],
    ["NVIDIA H200", "NVIDIA", 141, 3.4, "HIGH"],
    ["NVIDIA H100 NVL", "NVIDIA", 94, 3.19, "LOW"],
    ["AMD Instinct MI350 OAM", "AMD", 294, 5.49, "LOW"],
    ["NVIDIA B300 SXM6 AC", "NVIDIA", 288, 9.29, "LOW"],
    ["NVIDIA GeForce RTX 4090", "NVIDIA", 24, 0.69, "HIGH"],
  ]);
  const places = (await f.call("/catalog/datacenters")).dataCenters;
  assert.deepEqual(places.map((dc) => [dc.id, dc.networkVolumeTypes.length > 0, dc.gpuAvailability.length, dc.cpuAvailability.length]), [
    ["EUR-FAKE-1", true, 3, 1], ["US-FAKE-2", false, 3, 0],
  ]);
  for (const gpu of offers) {
    assert.deepEqual(Object.keys(gpu).sort(), Object.keys(offers[0]).sort());
    assert.deepEqual(gpu.maxCount, { secure: 8, community: 0 });
    for (const dc of gpu.dataCenters) {
      const place = places.find((item) => item.id === dc.id);
      assert.equal(dc.availability, gpu.availability);
      assert.equal(place.gpuAvailability.find((item) => item.id === gpu.id).availability, gpu.availability);
      if (gpu.id === "NVIDIA H100 NVL") {
        assert.deepEqual(place.networkVolumeTypes, []);
      }
    }
  }
  assert.equal((await f.call("/catalog/cpus")).cpus[0].price.securePerVcpu, 0.03);
  assert.ok((await f.call("/account/limits")).spendRate.limit > 0);
  await f.control({ gpuStock: "none", priceFactor: 2 });
  assert.ok((await f.call("/catalog/gpus")).gpus.every((gpu) => gpu.availability === "NONE"));
  assert.equal((await f.call("/catalog/gpus")).gpus[0].price.secure, 3.6);
  assert.equal((await f.call("/catalog/cpus")).cpus[0].price.securePerVcpu, 0.06);
  assert.equal((await http(f.port, "/v2/pods", { method: "POST", body: f.pod(), token: key })).status, 400);
  await f.control({ gpuStock: "high", priceFactor: 1 });
  assert.equal((await f.call("/catalog/gpus")).gpus[0].availability, "HIGH");
});

test("the model lookup supplies exact file sizes and rejects gated and missing models", async (t) => {
  const f = await fixture(t);
  const result = await http(f.port, `/hub/api/models/${model}?blobs=true`);
  assert.equal(result.status, 200);
  assert.match(result.data.sha, /^457210de[0-9a-f]{32}$/);
  assert.equal(result.data.siblings.reduce((total, file) => total + file.size, 0), 166900000000);
  assert.equal(result.data.cardData.license, "apache-2.0");
  assert.equal((await http(f.port, "/hub/api/models/gated/model?blobs=true")).status, 403);
  assert.equal((await http(f.port, "/hub/api/models/missing/model?blobs=true")).status, 404);
});

test("creation validates compute, queue safety, timestamps, env and placement", async (t) => {
  const f = await fixture(t);
  const invalid = [
    [f.pod({ gpu: undefined }), 400],
    [f.pod({ cpu: { id: "cpu5c", vcpuCount: 4 } }), 400],
    [f.pod({ queue: {} }), 422],
    [f.pod({ queue: {}, stopAt: null }), 422],
    [f.pod({ queue: {}, stopAt: undefined, restarts: { policy: "NEVER" } }), 422],
    [f.pod({ stopAt: new Date(Date.now() - 1000).toISOString() }), 400],
    [f.pod({ stopAt: "not a date" }), 400],
    [f.pod({ env: ["VLLM_API_KEY=bad"] }), 422],
    [f.pod({ env: { CL_GUARD: 1 } }), 422],
    [f.pod({ entrypoint: "bash" }), 422],
    [f.pod({ gpu: { id: gpuId, count: 0 } }), 400],
    [f.cpu({ cpu: { id: "missing", vcpuCount: 4 } }), 400],
    [f.pod({ dataCenterIds: ["US-FAKE-2"] }), 400],
    [f.temporary({ dataCenterIds: ["EUR-FAKE-1"] }), 400],
    [f.cpu({ dataCenterIds: ["US-FAKE-2"] }), 400],
    [f.pod({ mounts: f.mounts("missing") }), 400],
  ];
  for (const [body, status] of invalid) {
    const result = await http(f.port, "/v2/pods", { method: "POST", body, token: key });
    assert.equal(result.status, status, result.text);
  }
  assert.equal((await f.control()).podsMade, 0);
  assert.equal((await http(f.port, "/v2/network-volumes", {
    method: "POST", token: key, body: { name: "wrong-place", size: 250, dataCenter: "US-FAKE-2" },
  })).status, 400);
});

test("pods boot, expose the actual entrypoint and host key, and enforce a movable stopAt", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 40, downloadMs: 10000 });
  const pod = await f.call("/pods", "POST", f.pod());
  matchesRequired("Pod", pod);
  assert.equal(pod.status, "PROVISIONING");
  assert.deepEqual(pod.entrypoint, ["bash", "-c", "fixed script"]);
  assert.deepEqual(JSON.parse(pod.args).entrypoint, pod.entrypoint);
  assert.equal((await http(f.port, `/v2/pods/${pod.id}/exec`, { method: "POST", body: { command: ["true"] }, token: key })).status, 409);
  const running = await f.running(pod.id);
  assert.deepEqual(running.ssh.direct, { host: "127.0.0.1", port: 2222, username: "root", command: "ssh root@127.0.0.1 -p 2222" });
  assert.equal(running.runtime.gpus.length, 2);
  const hostKey = (await f.exec(pod.id, "clupiler-host-key")).stdout.split(/\s+/);
  assert.equal(hostKey[0], "ssh-ed25519");
  assert.match(hostKey[1], /^[A-Za-z0-9+/=]{60,100}$/);
  matchesRequired("PodExecResult", await f.exec(pod.id));
  assert.equal((await f.exec(pod.id, "unknown")).exitCode, 127);
  assert.equal((await f.call(`/pods/${pod.id}/exec`, "POST", { command: ["sh", "-c", "clupiler-host-key"] })).exitCode, 127);
  await f.call(`/pods/${pod.id}`, "PATCH", { stopAt: new Date(Date.now() + 60).toISOString() });
  await f.call(`/pods/${pod.id}`, "PATCH", { stopAt: new Date(Date.now() + 180).toISOString() });
  await sleep(90);
  assert.equal((await f.call(`/pods/${pod.id}`)).status, "RUNNING");
  const stopped = await eventually(() => f.call(`/pods/${pod.id}`), (value) => value.status === "EXITED");
  assert.equal(stopped.stopAt, null);
  assert.equal((await http(f.port, `/v2/pods/${pod.id}`, { method: "PATCH", body: { stopAt: new Date(Date.now() + 60000).toISOString() }, token: key })).status, 409);
});

test("CPU download progress belongs to its volume and survives CPU and GPU replacement", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 100, loadMs: 0 });
  const volume = await f.volume();
  const mount = { mounts: f.mounts(volume.id) };
  const empty = await f.call("/pods", "POST", f.pod(mount));
  await f.running(empty.id);
  assert.deepEqual(JSON.parse((await f.exec(empty.id)).stdout), { state: "failed", reason: "The model is not on the storage" });
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  await f.call(`/pods/${empty.id}`, "DELETE");
  const cpu = await f.call("/pods", "POST", f.cpu(mount));
  assert.ok(!Object.hasOwn(cpu, "gpu"));
  assert.equal(cpu.cost, 0.12);
  await f.running(cpu.id);
  const progress = JSON.parse((await f.exec(cpu.id)).stdout);
  assert.equal(progress.state, "downloading");
  assert.ok(progress.done >= 0 && progress.done < progress.total);
  assert.equal(progress.selfStop, true);
  await sleep(130);
  await f.call(`/pods/${cpu.id}`, "DELETE");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const gpu = await f.call("/pods", "POST", f.pod(mount));
    await f.running(gpu.id);
    assert.deepEqual(JSON.parse((await f.exec(gpu.id)).stdout), { state: "loading" });
    assert.equal((await http(f.port + 1, "/health")).status, 200);
    await f.call(`/pods/${gpu.id}`, "DELETE");
  }
  const other = await f.volume();
  const gpu = await f.call("/pods", "POST", f.pod({ mounts: f.mounts(other.id) }));
  await f.running(gpu.id);
  assert.equal(JSON.parse((await f.exec(gpu.id)).stdout).state, "failed");
});

test("a temporary GPU downloads to its disk, then loads before vLLM serves the model", async (t) => {
  const f = await fixture(t);
  // Give each phase 10 seconds to be observed, then shorten it to 200 ms of real time.
  await f.control({ stepMs: 100, bootMs: 1000, downloadMs: 100000, loadMs: 100000 });
  const gpu = await f.call("/pods", "POST", f.temporary());
  matchesRequired("Pod", gpu);
  assert.equal(gpu.dataCenterId, "US-FAKE-2");
  assert.deepEqual(gpu.mounts, {});
  assert.equal(gpu.cost, 6.38);
  const started = Date.parse((await f.running(gpu.id)).startedAt);
  const status = async () => JSON.parse((await f.exec(gpu.id)).stdout);
  const progress = await status();
  assert.equal(progress.state, "downloading");
  assert.equal(progress.total, 166900000000);
  assert.ok(progress.done >= 0 && progress.done < progress.total);
  assert.equal(progress.selfStop, true);
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  await eventually(status, (value) => value.done > progress.done);
  await f.control({ downloadMs: 2000 });
  assert.deepEqual(await eventually(status, (value) => value.state === "loading"), { state: "loading" });
  assert.ok(Date.now() - started >= 200);
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  await f.control({ loadMs: 2000 });
  await eventually(() => http(f.port + 1, "/health"), (value) => value.status === 200);
  assert.ok(Date.now() - started >= 400);
  assert.equal((await http(f.port + 1, "/v1/models", { token: modelKey })).data.data[0].id, "smoke-model");
  await f.call(`/pods/${gpu.id}`, "DELETE");
  const state = await f.control();
  assert.equal(state.podsMade, 1);
  assert.deepEqual(state.violations, []);
  assert.deepEqual(state.volumes, []);
});

test("a picture pod serves ComfyUI: queue, history and real PNG files", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0, loadMs: 0, pictureMs: 150 });
  const body = f.temporary({
    image: "runpod/comfyui:pinned", gpu: { id: "NVIDIA GeForce RTX 4090" }, disk: 42,
    env: { CL_FETCH: "1", CL_MODEL: "Comfy-Org/Z-Image-Turbo" },
  });
  const gpu = await f.call("/pods", "POST", body);
  await f.running(gpu.id);
  const comfy = (path, options) => http(f.port + 1, path, options);
  await eventually(() => comfy("/system_stats"), (value) => value.status === 200);
  assert.equal((await comfy("/v1/models", { token: modelKey })).status, 404);
  const graph = {
    5: { class_type: "CLIPTextEncode", inputs: { text: "a bird" } },
    7: { class_type: "EmptySD3LatentImage", inputs: { width: 256, height: 320, batch_size: 2 } },
    10: { class_type: "SaveImage", inputs: {} },
  };
  const first = (await comfy("/prompt", { method: "POST", body: { prompt: graph } })).data.prompt_id;
  const second = (await comfy("/prompt", { method: "POST", body: { prompt: graph } })).data.prompt_id;
  const queue = (await comfy("/queue")).data;
  assert.deepEqual([queue.queue_running[0][1], queue.queue_pending[0][1]], [first, second]);
  assert.deepEqual((await comfy(`/history/${first}`)).data, {});
  const record = await eventually(async () => (await comfy(`/history/${first}`)).data[first]);
  const files = record.outputs[10].images;
  assert.equal(files.length, 2);
  const picture = await fetch(`http://127.0.0.1:${f.port + 1}/view?filename=${files[1].filename}&subfolder=&type=output`);
  const bytes = Buffer.from(await picture.arrayBuffer());
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [256, 320]);
  assert.equal((await comfy("/prompt", { method: "POST", body: { prompt: {} } })).status, 400);
  await f.call("/pods", "POST", { ...body, env: { ...body.env, VLLM_API_KEY: modelKey } });
  assert.deepEqual((await f.control()).violations.map((v) => v.kind), ["bad-comfyui-graph", "model-key-in-comfyui"]);
});

function picturePod(f) {
  return f.temporary({
    image: "runpod/comfyui:pinned", gpu: { id: "NVIDIA GeForce RTX 4090" }, disk: 42,
    env: { CL_FETCH: "1", CL_MODEL: "Comfy-Org/Z-Image-Turbo" },
  });
}

function pictureGraph(width = 16) {
  return {
    5: { class_type: "CLIPTextEncode", inputs: { text: "a bird" } },
    7: { class_type: "EmptySD3LatentImage", inputs: { width, height: 24, batch_size: 1 } },
    10: { class_type: "SaveImage", inputs: {} },
  };
}

test("text and picture pods keep their progress, logs and ports when a slot is deleted and reused", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 400, loadMs: 0, pictureMs: 0 });
  const text = await f.call("/pods", "POST", f.temporary());
  await f.running(text.id);
  await eventually(() => http(f.port + 1, "/health"), (value) => value.status === 200);
  const picture = await f.call("/pods", "POST", picturePod(f));
  const started = await f.running(picture.id);
  assert.equal(started.ssh.direct.port, 2223);
  assert.equal(started.ssh.direct.command, "ssh root@127.0.0.1 -p 2223");
  assert.equal(started.runtime.ports[0].public, 2223);
  assert.equal((await f.call(`/pods/${text.id}`)).runtime.ports[0].public, 2222);
  const progress = JSON.parse((await f.exec(picture.id)).stdout);
  assert.equal(progress.state, "downloading");
  assert.equal(progress.total, 20690152836);
  assert.equal((await http(f.port + 1, "/health")).status, 200);
  assert.equal((await http(f.port + 2, "/system_stats")).status, 503);
  assert.match((await f.exec(text.id, "clupiler-log")).stdout, /Application startup complete/);
  assert.match((await f.exec(picture.id, "clupiler-log")).stdout, /download still running/);
  await eventually(() => http(f.port + 2, "/system_stats"), (value) => value.status === 200);
  assert.equal((await http(f.port + 1, "/system_stats")).status, 404);
  assert.equal((await http(f.port + 2, "/v1/models", { token: modelKey })).status, 404);
  const oldSocket = createConnection({ host: "127.0.0.1", port: f.port + 1 });
  t.after(() => oldSocket.destroy());
  await once(oldSocket, "connect");
  const disconnected = once(oldSocket, "close");
  await f.call(`/pods/${text.id}`, "DELETE");
  await disconnected;
  await assert.rejects(http(f.port + 1, "/health"));
  assert.equal((await http(f.port + 2, "/system_stats")).status, 200);
  const job = (await http(f.port + 2, "/prompt", { method: "POST", body: { prompt: pictureGraph() } })).data.prompt_id;
  await f.control({ downloadMs: 0 });
  const replacement = await f.call("/pods", "POST", f.temporary({
    env: { CL_FETCH: "1", CL_MODEL: "repo/replacement", VLLM_API_KEY: "replacement-key" },
  }));
  assert.equal((await f.running(replacement.id)).ssh.direct.port, 2222);
  assert.equal((await http(f.port + 1, "/v1/models", { token: "replacement-key" })).data.data[0].id, "repo/replacement");
  assert.match((await http(f.port + 1, "/metrics")).text, /vllm:generation_tokens_total 0\n/);
  assert.ok((await http(f.port + 2, `/history/${job}`)).data[job]);
  assert.deepEqual((await f.control()).violations, []);
});

test("four model servers isolate names, authentication, chat metrics and picture jobs", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0, loadMs: 0, pictureMs: 0 });
  const bodies = [f.temporary(), f.temporary({
    args: "vllm --model repo/other --served-model-name other-model",
    env: { CL_FETCH: "1", CL_MODEL: "repo/other", VLLM_API_KEY: "other-key" },
  }), picturePod(f), picturePod(f)];
  const pods = [];
  for (const [index, body] of bodies.entries()) {
    const pod = await f.call("/pods", "POST", body);
    const running = await f.running(pod.id);
    pods.push(pod);
    assert.equal(running.ssh.direct.port, 2222 + index);
    assert.equal(running.runtime.ports[0].public, 2222 + index);
  }
  assert.equal((await http(f.port + 1, "/v1/models", { token: modelKey })).data.data[0].id, "smoke-model");
  assert.equal((await http(f.port + 2, "/v1/models", { token: "other-key" })).data.data[0].id, "other-model");
  assert.equal((await http(f.port + 2, "/v1/models", { token: modelKey })).status, 401);
  const chat = (offset, token, text) => http(f.port + offset, "/v1/chat/completions", {
    method: "POST", token, body: { messages: [{ role: "user", content: text }] },
  });
  assert.equal((await chat(1, modelKey, "hello first")).data.model, "smoke-model");
  await chat(1, modelKey, "hello again");
  assert.equal((await chat(2, "other-key", "hello")).data.model, "other-model");
  assert.match((await http(f.port + 1, "/metrics")).text, /vllm:generation_tokens_total 10\n/);
  assert.match((await http(f.port + 1, "/metrics")).text, /vllm:prompt_tokens_total 4\n/);
  assert.match((await http(f.port + 2, "/metrics")).text, /vllm:generation_tokens_total 5\n/);
  assert.match((await http(f.port + 2, "/metrics")).text, /vllm:prompt_tokens_total 1\n/);
  const state = await f.control();
  for (const [index, pod] of pods.entries()) {
    const snapshot = state.pods.find((value) => value.id === pod.id);
    assert.equal(snapshot.model, bodies[index].env.CL_MODEL);
    assert.equal(snapshot.chatCalls, [2, 1, 0, 0][index]);
  }
  const first = (await http(f.port + 3, "/prompt", { method: "POST", body: { prompt: pictureGraph() } })).data.prompt_id;
  assert.deepEqual((await http(f.port + 4, `/history/${first}`)).data, {});
  assert.deepEqual((await http(f.port + 4, "/queue")).data, { queue_running: [], queue_pending: [] });
  const image = (await http(f.port + 3, `/history/${first}`)).data[first].outputs[10].images[0];
  assert.equal((await http(f.port + 4, `/view?filename=${image.filename}`)).status, 404);
  const second = (await http(f.port + 4, "/prompt", { method: "POST", body: { prompt: pictureGraph(32) } })).data.prompt_id;
  for (const [offset, id, width] of [[3, first, 16], [4, second, 32]]) {
    const filename = (await http(f.port + offset, `/history/${id}`)).data[id].outputs[10].images[0].filename;
    const bytes = Buffer.from(await (await fetch(`http://127.0.0.1:${f.port + offset}/view?filename=${filename}`)).arrayBuffer());
    assert.equal(bytes.readUInt32BE(16), width);
  }
  const overflow = await f.call("/pods", "POST", f.temporary());
  await eventually(() => f.call(`/pods/${overflow.id}`), (pod) => pod.status === "ERROR");
  assert.equal((await command(controlScript, [String(f.port), "pods", "5", "4"])).code, 0);
  assert.equal((await command(controlScript, [String(f.port), "gpu", "NVIDIA GeForce RTX 4090", "1"])).code, 0);
  for (const pod of [...pods, overflow]) {
    await f.call(`/pods/${pod.id}`, "DELETE");
  }
  assert.equal((await command(controlScript, [String(f.port), "settled", "5"])).code, 0);
  const checked = await command(fake, [f.logfile, String(f.port), "--check"]);
  assert.equal(checked.code, 0, checked.stderr);
  for (let offset = 0; offset <= 4; offset += 1) {
    await assert.rejects(http(f.port + offset, "/"));
  }
});

test("model controls match HF repos, count one pod's chats and wait for every matching pod to stop", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0, loadMs: 0 });
  const check = (...args) => command(controlScript, [String(f.port), ...args]);
  let onFinished = false;
  const on = check("on", model).then((result) => { onFinished = true; return result; });
  await sleep(100);
  assert.equal(onFinished, false);
  const first = await f.call("/pods", "POST", f.temporary());
  await f.running(first.id);
  assert.equal((await on).code, 0);
  const second = await f.call("/pods", "POST", f.temporary());
  await f.running(second.id);
  assert.equal((await check("off", "smoke-model")).code, 0);
  assert.equal((await check("chats", "smoke-model", "0")).code, 1);
  assert.equal((await check("chats", "missing/model", "0")).code, 1);
  assert.equal((await check("chats", model, "bad")).code, 1);
  const chat = (offset) => http(f.port + offset, "/v1/chat/completions", {
    method: "POST", token: modelKey, body: { messages: [{ role: "user", content: "hello" }] },
  });
  await chat(1);
  await chat(2);
  assert.equal((await check("chats", model, "2")).code, 1);
  await chat(1);
  assert.equal((await check("chats", model, "2")).code, 0);
  assert.equal((await check("chats", model, "1")).code, 0);
  let offFinished = false;
  const off = check("off", model).then((result) => { offFinished = true; return result; });
  await sleep(100);
  assert.equal(offFinished, false);
  await f.call(`/pods/${first.id}`, "DELETE");
  await sleep(300);
  assert.equal(offFinished, false);
  await f.call(`/pods/${second.id}/action`, "POST", { action: "stop" });
  assert.equal((await off).code, 0);
});

test("sharing a volume between our running pods is a violation, while later reuse is allowed", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0 });
  const first = await f.volume();
  const other = await f.volume();
  const gpu = await f.call("/pods", "POST", f.pod({ mounts: f.mounts(first.id) }));
  await f.running(gpu.id);
  const separate = await f.call("/pods", "POST", f.pod({ mounts: f.mounts(other.id) }));
  await f.running(separate.id);
  assert.deepEqual((await f.control()).violations, []);
  const cpu = await f.call("/pods", "POST", f.cpu({ mounts: f.mounts(first.id) }));
  await f.running(cpu.id);
  const violations = (await f.control()).violations;
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, "shared-network-volume");
  assert.deepEqual(violations[0].podIds, [gpu.id, cpu.id]);
  assert.equal(violations[0].volumeId, first.id);
  await f.call(`/pods/${cpu.id}`, "DELETE");
  await f.call(`/pods/${gpu.id}`, "DELETE");
  const reused = await f.call("/pods", "POST", f.pod({ mounts: f.mounts(first.id) }));
  await f.running(reused.id);
  assert.deepEqual((await f.control()).violations, violations);
  const checked = await command(fake, [f.logfile, String(f.port), "--check"]);
  assert.equal(checked.code, 1);
  assert.match(checked.stderr, /share network volume/);
});

test("--check shuts down all four slot listeners even when it rejects orphaned GPU pods", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0, loadMs: 0 });
  for (let offset = 1; offset <= 4; offset += 1) {
    const pod = await f.call("/pods", "POST", f.temporary());
    await f.running(pod.id);
    assert.equal((await http(f.port + offset, "/health")).status, 200);
  }
  const checked = await command(fake, [f.logfile, String(f.port), "--check"]);
  assert.equal(checked.code, 1);
  assert.match(checked.stdout, /pods made: 4, still running: 4/);
  for (let offset = 0; offset <= 4; offset += 1) {
    await assert.rejects(http(f.port + offset, "/"));
  }
});

test("temporary fetch and load failures keep vLLM unavailable, including for an unlisted location", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0, loadMs: 0, failFetch: true });
  const gpu = await f.call("/pods", "POST", f.temporary({ gpu: { id: "NVIDIA B300 SXM6 AC", count: 1 } }));
  assert.equal(gpu.dataCenterId, "US-FAKE-9");
  await f.running(gpu.id);
  assert.deepEqual(JSON.parse((await f.exec(gpu.id)).stdout), { state: "failed", reason: "No space left on device" });
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  await f.control({ failFetch: false, failLoad: true });
  assert.deepEqual(JSON.parse((await f.exec(gpu.id)).stdout), { state: "failed" });
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  await f.control({ failLoad: false });
  assert.equal((await http(f.port + 1, "/health")).status, 200);
  await f.call(`/pods/${gpu.id}`, "DELETE");
  const bare = await f.call("/pods", "POST", f.pod({ dataCenterIds: undefined, disk: 207 }));
  await f.running(bare.id);
  assert.deepEqual(JSON.parse((await f.exec(bare.id)).stdout), { state: "failed", reason: "The model is not on the storage" });
  assert.equal((await http(f.port + 1, "/health")).status, 503);
});

test("a temporary GPU needs enough disk and must not mount a network volume", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 10000 });
  const small = await f.call("/pods", "POST", f.temporary({ disk: 206 }));
  await f.running(small.id);
  await f.call(`/pods/${small.id}`, "PATCH", { stopAt: null });
  assert.equal(JSON.parse((await f.exec(small.id)).stdout).selfStop, false);
  const storage = await f.volume();
  const mounted = await f.call("/pods", "POST", f.temporary({ gpu: { id: gpuId }, mounts: f.mounts(storage.id) }));
  assert.deepEqual((await f.control()).violations.map((v) => [v.podId, v.kind]), [
    [small.id, "temporary-disk-too-small"], [mounted.id, "temporary-network-mount"],
  ]);
});

test("the GPU check verifies the running pod's card type and count", async (t) => {
  const f = await fixture(t);
  const check = (id, count) => command(controlScript, [String(f.port), "gpu", id, String(count)]);
  await f.control({ bootMs: 0 });
  const gpu = await f.call("/pods", "POST", f.temporary());
  await f.running(gpu.id);
  assert.equal((await check("NVIDIA H100 NVL", 2)).code, 0);
  assert.equal((await check("NVIDIA H100 NVL", 1)).code, 1);
  assert.equal((await check("NVIDIA H200", 2)).code, 1);
  await f.call(`/pods/${gpu.id}`, "DELETE");
  assert.equal((await check("NVIDIA H200", 1)).code, 1);
});

test("no-volumes rejects both kept and deleted network volumes", async (t) => {
  const f = await fixture(t);
  const check = () => command(controlScript, [String(f.port), "no-volumes"]);
  assert.equal((await check()).code, 0);
  const storage = await f.volume();
  assert.equal((await check()).code, 1);
  await f.call(`/network-volumes/${storage.id}`, "DELETE");
  assert.equal((await check()).code, 1);
});

test("deleting an unfinished downloader never marks storage complete", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 80 });
  const storage = await f.volume();
  const cpu = await f.call("/pods", "POST", f.cpu({ mounts: f.mounts(storage.id) }));
  await f.running(cpu.id);
  await f.call(`/pods/${cpu.id}`, "DELETE");
  await sleep(100);
  const gpu = await f.call("/pods", "POST", f.pod({ mounts: f.mounts(storage.id) }));
  await f.running(gpu.id);
  assert.equal(JSON.parse((await f.exec(gpu.id)).stdout).reason, "The model is not on the storage");
});

test("lost creates remain discoverable, and offline drops only Runpod connections", async (t) => {
  const f = await fixture(t);
  await f.control({ createLosesReply: true });
  await assert.rejects(http(f.port, "/v2/pods", { method: "POST", token: key, body: f.pod({ name: "lost-reply" }) }));
  assert.ok((await f.call("/pods")).pods.some((pod) => pod.name === "lost-reply"));
  await f.control({ offline: true, createLosesReply: false });
  await assert.rejects(http(f.port, "/v2/pods", { token: key }));
  assert.equal((await http(f.port, `/hub/api/models/${model}?blobs=true`)).status, 200);
  assert.equal((await f.control()).offline, true);
  await f.control({ offline: false });
  assert.equal((await f.call("/pods")).pods.length, 2);
});

test("queued creates have names, paginate, survive lost replies and set their own twenty-minute lease", async (t) => {
  const f = await fixture(t);
  await f.control({ gpuStock: "none", queueDeliversMs: 10000, createLosesReply: true });
  const queuedBody = f.pod({ name: "lost-queue", stopAt: undefined, queue: {}, env: { CL_GUARD: "20" } });
  await assert.rejects(http(f.port, "/v2/pods", { method: "POST", body: queuedBody, token: key }));
  await f.control({ createLosesReply: false });
  const second = await f.call("/pods", "POST", { ...queuedBody, name: "second-queue" });
  matchesRequired("QueuedPod", second);
  const firstPage = await f.call("/queued-pods?limit=1");
  matchesRequired("Pagination", firstPage.pagination);
  assert.equal(firstPage.queuedPods[0].name, "lost-queue");
  assert.equal(firstPage.pagination.hasNextPage, true);
  const lastPage = await f.call(`/queued-pods?limit=1&cursor=${firstPage.pagination.nextCursor}`);
  assert.equal(lastPage.queuedPods[0].id, second.id);
  assert.equal(lastPage.pagination.hasNextPage, false);
  await f.call(`/queued-pods/${second.id}`, "DELETE");
  assert.equal((await f.call(`/queued-pods/${second.id}`)).status, "CANCELLED");
  await f.control({ bootMs: 0, queueDeliversMs: 0 });
  const delivered = await eventually(() => f.call(`/queued-pods/${firstPage.queuedPods[0].id}`), (value) => value.status === "DEPLOYED");
  const pod = await f.running(delivered.podId);
  assert.ok(Math.abs(Date.parse(pod.stopAt) - Date.parse(pod.startedAt) - 1200000) < 100);
  assert.equal((await f.control()).violations.length, 0);
});

test("an Idempotency-Key repeats one create, and refuses another body or a deleted pod", async (t) => {
  const f = await fixture(t);
  const body = f.pod({ name: "once" });
  const create = (sent, repeat = "once") => fetch(`http://127.0.0.1:${f.port}/v2/pods`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": repeat },
    body: JSON.stringify(sent),
  });
  const first = await (await create(body)).json();
  const again = await create(body);
  assert.equal(again.status, 201);
  assert.equal((await again.json()).id, first.id);
  assert.equal((await create({ ...body, stopAt: new Date(Date.now() + 999000).toISOString() })).status, 409);
  await f.call(`/pods/${first.id}`, "DELETE");
  assert.equal((await create(body)).status, 409);
  assert.equal((await create(f.pod({ stopAt: undefined, queue: {} }), "queued")).status, 400);
  assert.equal((await f.call("/account")).id, "user_fake1");
});

test("queue delivery without CL_GUARD is a violation, including immediate queue fulfillment", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, gpuStock: "none", queueDeliversMs: 0 });
  const queued = await f.call("/pods", "POST", f.pod({ stopAt: undefined, queue: {}, env: {} }));
  const delivered = await eventually(() => f.call(`/queued-pods/${queued.id}`), (value) => value.status === "DEPLOYED");
  await f.running(delivered.podId);
  assert.equal((await f.control()).violations[0].kind, "queue-without-self-stop");
  await f.control({ reset: true, bootMs: 0 });
  const pod = await f.call("/pods", "POST", f.pod({ stopAt: undefined, queue: {}, env: { CL_GUARD: "20" } }));
  assert.ok((await f.running(pod.id)).stopAt);
});

test("stepMs scales boot, download, load, queue delivery and scheduled stops", async (t) => {
  const f = await fixture(t);
  await f.control({ stepMs: 0.1, bootMs: 100000, downloadMs: 100000, loadMs: 100000, queueDeliversMs: 100000 });
  const storage = await f.volume();
  const started = Date.now();
  const cpu = await f.call("/pods", "POST", f.cpu({ mounts: f.mounts(storage.id) }));
  await f.running(cpu.id);
  await eventually(() => f.exec(cpu.id), (value) => JSON.parse(value.stdout).state === "done", 700);
  await f.call(`/pods/${cpu.id}`, "DELETE");
  await f.control({ gpuStock: "none" });
  const queue = await f.call("/pods", "POST", f.pod({ stopAt: undefined, queue: {}, mounts: f.mounts(storage.id), env: { CL_GUARD: "20", CL_DIR: "/workspace/models/test" } }));
  const delivered = await eventually(() => f.call(`/queued-pods/${queue.id}`), (value) => value.status === "DEPLOYED", 700);
  await f.running(delivered.podId);
  await eventually(() => http(f.port + 1, "/health"), (value) => value.status === 200, 700);
  await eventually(() => f.call(`/pods/${delivered.podId}`), (value) => value.status === "EXITED", 700);
  assert.ok(Date.now() - started < 1000);
});

test("vLLM authenticates, streams, counts use, idles, fails load and disconnects on GPU death", async (t) => {
  const f = await fixture(t);
  await assert.rejects(http(f.port + 1, "/health"));
  const storage = await f.prepared();
  await f.control({ loadMs: 80 });
  const pod = await f.call("/pods", "POST", f.pod({ mounts: f.mounts(storage.id) }));
  await f.running(pod.id);
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  assert.equal((await http(f.port + 1, "/v1/models")).status, 401);
  await eventually(() => http(f.port + 1, "/health"), (value) => value.status === 200);
  assert.equal((await http(f.port + 1, "/v1/models", { token: modelKey })).data.data[0].id, "smoke-model");
  const chat = { model: "smoke-model", messages: [{ role: "user", content: "Hello test" }] };
  assert.equal((await http(f.port + 1, "/v1/chat/completions", { method: "POST", body: chat, token: "bad" })).status, 401);
  const reply = await http(f.port + 1, "/v1/chat/completions", { method: "POST", body: chat, token: modelKey });
  assert.equal(reply.data.choices[0].message.content, "Hello from the rented GPU");
  // OpenCode sends two system messages in a row, which Qwen's chat template refuses.
  const twoRules = { ...chat, messages: [{ role: "system", content: "one" }, { role: "system", content: "two" }, ...chat.messages] };
  const refused = await http(f.port + 1, "/v1/chat/completions", { method: "POST", body: twoRules, token: modelKey });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused), /System message must be at the beginning/);
  const stream = await http(f.port + 1, "/v1/chat/completions", { method: "POST", body: { ...chat, stream: true }, token: modelKey });
  assert.match(stream.headers["content-type"], /text\/event-stream/);
  const chunks = stream.text.trim().split("\n\n").map((line) => line.slice(6));
  assert.equal(chunks.pop(), "[DONE]");
  assert.equal(chunks.map((chunk) => JSON.parse(chunk).choices[0].delta.content ?? "").join(""), "Hello from the rented GPU");
  const metrics = (await http(f.port + 1, "/metrics")).text;
  assert.match(metrics, /vllm:generation_tokens_total 10\n/);
  assert.match(metrics, /vllm:prompt_tokens_total 4\n/);
  await f.control({ idle: true });
  assert.deepEqual((await f.call(`/pods/${pod.id}`)).runtime.gpus.map((gpu) => gpu.util), [0, 0]);
  assert.match((await http(f.port + 1, "/metrics")).text, /vllm:num_requests_running 0\n/);
  await f.control({ failLoad: true });
  assert.equal((await http(f.port + 1, "/health")).status, 503);
  assert.equal(JSON.parse((await f.exec(pod.id)).stdout).state, "failed");
  assert.match((await f.exec(pod.id, "clupiler-log")).stdout, /torch.OutOfMemoryError: CUDA out of memory$/);
  await f.control({ failLoad: false, kill: "gpu" });
  assert.equal((await f.call(`/pods/${pod.id}`)).status, "EXITED");
  await eventually(async () => {
    try { await http(f.port + 1, "/health"); return false; } catch { return true; }
  });
});

test("billing uses real running intervals, keeps stopped records and honors time filters", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 70 });
  const pod = await f.call("/pods", "POST", f.pod());
  assert.deepEqual((await f.call(`/billing/pods?podId=${pod.id}`)).records, []);
  await f.running(pod.id);
  await sleep(100);
  await f.control({ priceFactor: 10 });
  await f.call(`/pods/${pod.id}/action`, "POST", { action: "stop" });
  const record = (await f.call(`/billing/pods?podId=${pod.id}`)).records[0];
  assert.ok(record.timeBilledMs >= 90 && record.timeBilledMs < 500);
  assert.equal(record.timeBilledMs, Date.parse(record.endTime) - Date.parse(record.startTime));
  assert.ok(Math.abs(record.totalAmount - 3.6 * record.timeBilledMs / 3600000) < 0.000001);
  await sleep(40);
  assert.deepEqual((await f.call(`/billing/pods?podId=${pod.id}`)).records[0], record);
  const middle = new Date(Date.parse(record.startTime) + 40).toISOString();
  const partial = (await f.call(`/billing/pods?podId=${pod.id}&startTime=${encodeURIComponent(middle)}&endTime=${encodeURIComponent(record.endTime)}`)).records[0];
  assert.equal(partial.timeBilledMs, record.timeBilledMs - 40);
  await f.call(`/pods/${pod.id}/action`, "POST", { action: "start", stopAt: new Date(Date.now() + 600000).toISOString() });
  await f.running(pod.id);
  await sleep(30);
  await f.call(`/pods/${pod.id}`, "DELETE");
  const final = (await f.call(`/billing/pods?podId=${pod.id}`)).records[0];
  assert.ok(final.timeBilledMs > record.timeBilledMs);
  assert.ok(final.totalAmount > record.totalAmount);
});

test("foreign pod mutations, missing leases and volume deletion are recorded; reset clears everything", async (t) => {
  const f = await fixture(t);
  for (const [method, suffix, body] of [["PATCH", "", {}], ["DELETE", "", undefined], ["POST", "/action", { action: "stop" }], ["POST", "/exec", { command: ["true"] }]]) {
    assert.equal((await http(f.port, `/v2/pods/someone-elses-pod${suffix}`, { method, body, token: key })).status, 403);
  }
  await f.call("/pods", "POST", f.cpu({ stopAt: undefined }));
  const volume = await f.volume();
  await f.call(`/network-volumes/${volume.id}`, "DELETE");
  assert.equal((await f.control()).violations.length, 5);
  assert.equal((await f.control()).deletedVolumes.length, 1);
  const cleared = await f.control({ reset: true });
  assert.equal(cleared.pods.length, 1);
  assert.equal(cleared.pods[0].id, "someone-elses-pod");
  assert.equal(cleared.podsMade, 0);
  assert.deepEqual(cleared.volumes, []);
  assert.deepEqual(cleared.queuedPods, []);
  assert.deepEqual(cleared.violations, []);
  assert.deepEqual(cleared.deletedVolumes, []);
  assert.deepEqual(JSON.parse(await readFile(f.logfile, "utf8")), []);
  await sleep(150);
  assert.equal((await f.control()).pods.length, 1);
});

test("pod and volume lists paginate and invalid control changes apply nothing", async (t) => {
  const f = await fixture(t);
  await f.volume();
  await f.volume();
  await f.call("/pods", "POST", f.cpu());
  for (const [path, field] of [["/pods", "pods"], ["/network-volumes", "networkVolumes"]]) {
    const first = await f.call(`${path}?limit=1`);
    assert.equal(first[field].length, 1);
    assert.equal(first.pagination.hasNextPage, true);
    const second = await f.call(`${path}?limit=1&cursor=${first.pagination.nextCursor}`);
    assert.notEqual(second[field][0].id, first[field][0].id);
    assert.equal(second.pagination.hasNextPage, false);
    assert.equal((await http(f.port, `/v2${path}?cursor=garbage`, { token: key })).status, 400);
  }
  for (const body of [{ stepMs: 0 }, { bootMs: -1 }, { priceFactor: -1 }, { idle: "yes" }, { failFetch: 1 }, { gpuStock: "low" }, { reset: "yes" }, { kill: "all" }]) {
    const response = await http(f.port, "/control", { method: "POST", body: { gpuStock: "none", ...body } });
    assert.equal(response.status, 400);
    assert.equal((await f.control()).gpuStock, "high");
  }
});

test("queue cancellation, expiry and reset prevent later delivery", async (t) => {
  const f = await fixture(t);
  await f.control({ gpuStock: "none", queueDeliversMs: 1000 });
  const expires = new Date(Date.now() + 70).toISOString();
  const queued = await f.call("/pods", "POST", f.pod({ stopAt: undefined, queue: { expiresAt: expires } }));
  await eventually(() => f.call(`/queued-pods/${queued.id}`), (value) => value.status === "EXPIRED");
  const cancelled = await f.call("/pods", "POST", f.pod({ stopAt: undefined, queue: {} }));
  await f.call(`/queued-pods/${cancelled.id}`, "DELETE");
  await f.control({ queueDeliversMs: 0 });
  await sleep(25);
  assert.equal((await f.call(`/queued-pods/${cancelled.id}`)).status, "CANCELLED");
  assert.equal((await f.control()).podsMade, 0);
  await f.control({ queueDeliversMs: 70 });
  await f.call("/pods", "POST", f.pod({ stopAt: undefined, queue: {} }));
  await f.control({ reset: true });
  await sleep(90);
  assert.equal((await f.control()).podsMade, 0);
});

test("CPU actions keep billing and stop times coherent", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0 });
  const pod = await f.call("/pods", "POST", f.cpu());
  const first = await f.running(pod.id);
  await sleep(25);
  await f.call(`/pods/${pod.id}/action`, "POST", { action: "restart" });
  const restarted = await f.running(pod.id);
  assert.equal(restarted.stopAt, first.stopAt);
  await sleep(25);
  const state = JSON.parse((await f.exec(pod.id)).stdout);
  assert.equal(state.state, "done");
  assert.equal(state.done, 166900000000);
  assert.equal(state.total, state.done);
  const terminated = await f.call(`/pods/${pod.id}/action`, "POST", { action: "terminate" });
  matchesRequired("Pod", terminated);
  assert.equal(terminated.status, "TERMINATED");
  assert.equal((await http(f.port, `/v2/pods/${pod.id}`, { token: key })).status, 404);
  const bill = (await f.call(`/billing/pods?podId=${pod.id}`)).records[0];
  assert.ok(Math.abs(bill.totalAmount - 0.12 * bill.timeBilledMs / 3600000) < 0.000001);
  assert.equal(bill.gpuAmount, 0);
  assert.equal(bill.cpuAmount, bill.totalAmount);
});

test("--detach and --check report counts, stop their own listener, and preserve volumes", async (t) => {
  const f = await fixture(t, true);
  await f.volume();
  const pod = await f.call("/pods", "POST", f.cpu());
  await f.call(`/pods/${pod.id}`, "DELETE");
  const result = await command(fake, [f.logfile, String(f.port), "--check"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "pods made: 1, still running: 0, volumes deleted: 0, violations: 0, key leaks: 0");
  await assert.rejects(http(f.port, "/control"));
});

test("--check rejects active pods, deleted storage, violations and key leaks without echoing the key", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0 });
  const pod = await f.call("/pods", "POST", f.cpu({ stopAt: undefined }));
  await f.running(pod.id);
  const volume = await f.volume();
  await f.call(`/network-volumes/${volume.id}`, "DELETE");
  await f.call(`/billing/balance?bad=${key}`);
  await http(f.port, "/nothing", { method: "POST", body: { bad: key } });
  const result = await command(fake, [f.logfile, String(f.port), "--check"]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /pods made: 1, still running: 1, volumes deleted: 1, violations: 1, key leaks: 2/);
  assert.ok(!result.stderr.includes(key));
  assert.match(result.stderr, /pod still RUNNING/);
  assert.match(result.stderr, /network volumes deleted/);
});

test("--check fails closed without a state snapshot, and detach leaves an occupied listener alone", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "runpod-fake-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logfile = join(directory, "empty.json");
  await writeFile(logfile, "[]");
  const port = await freePort(5);
  const missing = await command(fake, [logfile, String(port), "--check"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /cannot read fake state/);
  const server = createServer((req, res) => res.end("occupied"));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => server.close(done)));
  const taken = await command(fake, [logfile, String(port), "--detach"]);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /already taken/);
  assert.equal((await http(port, "/")).text, "occupied");
});

function sshArgs(port, extra = []) {
  return ["-F", "none", "-T", "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=\"/tmp/a b/known_hosts\"", "-o", "PasswordAuthentication=no", ...extra, "-L", `127.0.0.1:${port}:127.0.0.1:8000`, "--", "root@127.0.0.1", "cat"];
}

test("fake ssh rejects unsafe options, duplicate password options and invalid ports", async () => {
  const port = await freePort();
  const valid = sshArgs(port);
  const cases = [
    valid.filter((arg) => arg !== "StrictHostKeyChecking=yes"),
    valid.filter((arg) => !arg.startsWith("UserKnownHostsFile=")),
    sshArgs(port, ["-oPasswordAuthentication=yes", "-oPasswordAuthentication=no"]),
    sshArgs(port, ["-oKbdInteractiveAuthentication=yes"]),
    sshArgs(port, ["-oChallengeResponseAuthentication=on"]),
    sshArgs(port, ["-oPreferredAuthentications=publickey,password"]),
    sshArgs(port, ["-oUserKnownHostsFile=/dev/null"]),
    sshArgs(port, ["-p", "bad"]),
    sshArgs(port, ["-p", "2221"]),
    sshArgs(port, ["-p2226"]),
    sshArgs(0),
  ];
  for (const args of cases) {
    const result = await command(ssh, args, { env: { ...process.env, RUNPOD_FAKE_REAL_SSH: "", RUNPOD_FAKE_VLLM_PORT: String(port) } });
    assert.equal(result.code, 255, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /runpod-fake-ssh:/);
  }
});

test("fake ssh maps each separate or attached -p to that pod's model server", async (t) => {
  const f = await fixture(t);
  await f.control({ bootMs: 0, downloadMs: 0, loadMs: 0 });
  const env = { ...process.env, RUNPOD_FAKE_REAL_SSH: "", RUNPOD_FAKE_VLLM_PORT: String(f.port + 1) };
  for (let index = 0; index < 4; index += 1) {
    const name = `model-${index + 1}`;
    const pod = await f.call("/pods", "POST", f.temporary({
      env: { CL_FETCH: "1", CL_MODEL: `repo/${name}`, CL_NAME: name, VLLM_API_KEY: modelKey },
    }));
    const running = await f.running(pod.id);
    const local = await freePort();
    const portOption = index % 2 === 0 ? ["-p", String(running.ssh.direct.port)] : [`-p${running.ssh.direct.port}`];
    const child = spawn(process.execPath, [ssh, ...sshArgs(local, portOption)], { env, stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close");
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await closed;
    });
    const result = await eventually(async () => {
      assert.equal(child.exitCode, null, stderr);
      return http(local, "/v1/models", { token: modelKey }).catch(() => null);
    }, (value) => value?.status === 200);
    assert.equal(result.data.data[0].id, name);
  }
  const badTarget = await command(ssh, sshArgs(await freePort(), ["-p", "2223"]), {
    env: { ...env, RUNPOD_FAKE_VLLM_PORT: "65535" },
  });
  assert.equal(badTarget.code, 255);
});

test("fake ssh forwards bytes, releases sockets on stdin EOF and SIGTERM, and reports occupied ports", async (t) => {
  const target = netServer((socket) => socket.pipe(socket));
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  t.after(() => new Promise((done) => target.close(done)));
  const local = await freePort();
  const env = { ...process.env, RUNPOD_FAKE_REAL_SSH: "", RUNPOD_FAKE_VLLM_PORT: String(target.address().port) };
  for (const end of ["eof", "signal"]) {
    const child = spawn(ssh, sshArgs(local), { env, stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close");
    t.after(() => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    const socket = await eventually(async () => {
      const connection = createConnection({ host: "127.0.0.1", port: local });
      try { await once(connection, "connect"); return connection; } catch { connection.destroy(); return null; }
    });
    const bytes = once(socket, "data");
    socket.write("hello through the tunnel");
    assert.equal(String((await bytes)[0]), "hello through the tunnel");
    const taken = await command(ssh, sshArgs(local), { env });
    assert.equal(taken.code, 255);
    assert.match(taken.stderr, /port is already taken/);
    child.stdin.write("\u0001");
    await eventually(() => output, (value) => value === "\u0001");
    const disconnected = once(socket, "close");
    if (end === "eof") {
      child.stdin.end();
    } else {
      child.kill("SIGTERM");
    }
    assert.equal((await closed)[0], 0);
    await disconnected;
    assert.equal(output, "\u0001");
    await assert.rejects(http(local, "/"));
  }
});

test("non-tunnel ssh delegates to the explicitly supplied local program", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "runpod-fake-ssh-delegate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stub = join(directory, "stub.mjs");
  await writeFile(stub, "console.log(JSON.stringify(process.argv.slice(2))); process.exit(7);\n");
  const result = await command(ssh, [stub, "a b", "literal$arg"], { env: { ...process.env, RUNPOD_FAKE_REAL_SSH: process.execPath } });
  assert.equal(result.code, 7);
  assert.deepEqual(JSON.parse(result.stdout), ["a b", "literal$arg"]);
});
