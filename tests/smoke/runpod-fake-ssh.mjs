#!/usr/bin/env node
// Stands in for ssh on PATH for the Runpod smoke: forwards 127.0.0.1:LOCAL to the fake vLLM port.
import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";

const args = process.argv.slice(2);

function findForward(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      break;
    }
    let spec = null;
    if (arg === "-L") {
      spec = argv[i + 1];
    } else if (arg.startsWith("-L") && arg.length > 2) {
      spec = arg.slice(2);
    }
    if (spec == null) {
      continue;
    }
    const match = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(spec);
    if (match) {
      return { local: Number(match[1]), remote: Number(match[2]) };
    }
  }
  return null;
}

function sshOptions(argv) {
  const values = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      break;
    }
    let option = null;
    if (arg === "-o") {
      if (i + 1 < argv.length) {
        i += 1;
        option = argv[i];
      }
    } else if (arg.startsWith("-o") && arg.length > 2) {
      option = arg.slice(2);
    }
    if (option == null) {
      continue;
    }
    const text = option.trim();
    let name;
    let value = "";
    const eq = text.indexOf("=");
    if (eq >= 0) {
      name = text.slice(0, eq).trim();
      value = text.slice(eq + 1).trim();
    } else {
      const spaced = /^(\S+)\s+(.+)$/.exec(text);
      if (spaced) {
        name = spaced[1];
        value = spaced[2].trim();
      } else {
        name = text;
      }
    }
    value = value.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    if (name) {
      const key = name.toLowerCase();
      values.set(key, [...(values.get(key) ?? []), value]);
    }
  }
  return values;
}

function sshPort(argv) {
  let port = 2222;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--") {
      break;
    }
    if (argv[i] === "-p") {
      port = Number(argv[++i]);
    } else if (argv[i].startsWith("-p") && argv[i].length > 2) {
      port = Number(argv[i].slice(2));
    }
  }
  return port;
}

function invalidArguments() {
  const options = sshOptions(args);
  const strict = options.get("stricthostkeychecking");
  if (!strict || strict.some((value) => value.toLowerCase() !== "yes")) {
    return "StrictHostKeyChecking=yes is required";
  }
  const knownHosts = options.get("userknownhostsfile");
  if (!knownHosts || knownHosts.some((value) => !value.trim() || ["none", "/dev/null"].includes(value.toLowerCase()))) {
    return "UserKnownHostsFile is required";
  }
  const turnedOn = (value) => ["yes", "true", "on", "1"].includes(String(value).trim().toLowerCase());
  for (const key of [
    "passwordauthentication",
    "kbdinteractiveauthentication",
    "challengeresponseauthentication",
  ]) {
    if (options.has(key) && options.get(key).some(turnedOn)) {
      return `${key} is not allowed`;
    }
  }
  if (options.has("preferredauthentications")) {
    const methods = options
      .get("preferredauthentications")
      .join(",")
      .split(",")
      .map((method) => method.trim().toLowerCase());
    if (methods.includes("password") || methods.includes("keyboard-interactive")) {
      return "password authentication is not allowed";
    }
  }
  return null;
}

const forward = findForward(args);
const realSsh = process.env.RUNPOD_FAKE_REAL_SSH;

if (!forward && realSsh) {
  const child = spawn(realSsh, args, { stdio: "inherit" });
  child.on("error", (error) => {
    console.error(`runpod-fake-ssh: ${error.message}`);
    process.exit(255);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => child.kill(signal));
  }
} else {
  const invalid = invalidArguments();
  if (invalid) {
    console.error(`runpod-fake-ssh: ${invalid}`);
    process.exit(255);
  }
  if (!forward) {
    console.error("runpod-fake-ssh: expected -L 127.0.0.1:LOCAL:127.0.0.1:REMOTE");
    process.exit(255);
  }
  if (![forward.local, forward.remote].every((value) => Number.isInteger(value) && value > 0 && value <= 65535)) {
    console.error("runpod-fake-ssh: forwarding ports must be from 1 to 65535");
    process.exit(255);
  }
  const basePort = Number(process.env.RUNPOD_FAKE_VLLM_PORT);
  if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65535) {
    console.error("runpod-fake-ssh: RUNPOD_FAKE_VLLM_PORT must be a port number");
    process.exit(255);
  }
  const podPort = sshPort(args);
  const targetPort = basePort + (podPort - 2222);
  if (!Number.isInteger(podPort) || podPort < 2222 || podPort > 2225 || targetPort > 65535) {
    console.error("runpod-fake-ssh: -p must select a fake pod port from 2222 to 2225 with a valid target port");
    process.exit(255);
  }
  const allSockets = new Set();
  const server = createServer((socket) => {
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
    allSockets.add(socket);
    allSockets.add(upstream);
    const cleanup = () => {
      socket.destroy();
      upstream.destroy();
      allSockets.delete(socket);
      allSockets.delete(upstream);
    };
    socket.on("error", cleanup);
    upstream.on("error", cleanup);
    socket.on("close", cleanup);
    upstream.on("close", cleanup);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  server.on("error", (error) => {
    const reason = error.code === "EADDRINUSE" ? "port is already taken" : error.message;
    console.error(`runpod-fake-ssh: cannot listen on 127.0.0.1:${forward.local}: ${reason}`);
    process.exit(255);
  });
  // The pod runs "cat", and only once the forward is open: what we send comes back then.
  server.listen(forward.local, "127.0.0.1", () => process.stdin.pipe(process.stdout, { end: false }));

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    for (const socket of allSockets) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    try {
      server.close();
    } catch {
      // It never started listening.
    }
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
