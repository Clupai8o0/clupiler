import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

// A made-up model server that speaks the OpenAI format, for checking OpenCode
// against an address of your own, and for giving real agents a model that
// costs nothing. What a message holds decides the answer:
//   [[write /some/file]]   its model writes that file
//   [[count]]              a slow answer, to stop halfway
//   [[secret word]]        the word given earlier as "[[word: apple]]"
// Anything else gets a one-line answer.
//
//   node tests/fake-agent/model-server.mjs 18797 the-key    runs for 5 minutes

/** @param {{ key: string, port?: number }} options */
export async function startModelServer({ key, port = 0 }) {
  /** @type {Set<string>} */
  const keysSeen = new Set();
  const server = createServer(async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const given = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    keysSeen.add(given);
    if (given !== key) {
      // Real servers quote the key they turned down.
      json(401, { error: { message: `Incorrect API key provided: ${given}` } });
      return;
    }
    if (request.method === "GET") {
      json(200, { object: "list", data: [{ id: "small-1" }, { id: "small-2" }, { id: "embed-1" }] });
      return;
    }
    let text = "";
    for await (const chunk of request) {
      text += chunk;
    }
    const body = JSON.parse(text);
    const answer = reply(body);
    const base = { id: "chat_1", model: body.model, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    if (!body.stream) {
      json(200, {
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: answer.message, finish_reason: answer.finish }],
      });
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (answer.slow) {
      for (let count = 1; count <= 600 && !response.destroyed; count += 1) {
        const choice = { index: 0, delta: { role: "assistant", content: `${count} ` }, finish_reason: null };
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [choice] })}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    for (const choice of [
      { index: 0, delta: answer.message, finish_reason: null },
      { index: 0, delta: {}, finish_reason: answer.finish },
    ]) {
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [choice] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  const at = server.address();
  return {
    url: `http://127.0.0.1:${at && typeof at === "object" ? at.port : port}/v1`,
    keysSeen,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export function reply({ messages, tools = [] }) {
  const text = (message) => JSON.stringify(message?.content ?? "");
  // Agents add messages of their own, so look for ours from the end.
  const marks = messages.flatMap((message, at) =>
    message.role === "user" ? [...text(message).matchAll(/\[\[(.+?)\]\]/g)].map((found) => ({ at, mark: found[1] })) : []);
  const { at = -1, mark = "" } = marks.at(-1) ?? {};
  const say = (content) => ({ message: { role: "assistant", content }, finish: "stop" });
  if (mark === "secret word") {
    const word = marks.map((item) => /^word: (.+)/.exec(item.mark)?.[1]).filter(Boolean).at(-1);
    return say(word ? `The word is ${word}.` : "You gave no word.");
  }
  if (mark === "count") {
    return { ...say("done"), slow: true };
  }
  const path = /^write (.+)/.exec(mark)?.[1];
  const functions = tools.map((tool) => tool.function);
  const tool = functions.find((item) => /(^|_)(write|write_file|write_to_file|create_file)$/i.test(item.name)) ??
    functions.find((item) => /^write/i.test(item.name)) ??
    functions.find((item) => /editor/i.test(item.name));
  if (!path) {
    return say("Hello from your own server.");
  }
  if (!tool || messages.slice(at).some((message) => message.role === "tool")) {
    return say(tool ? "All written." : `No tool to write with, only: ${functions.map((item) => item.name).join(", ")}`);
  }
  // Every agent names these arguments its own way.
  const names = Object.keys(tool.parameters?.properties ?? {});
  const place = names.find((name) => /path/i.test(name)) ?? "filePath";
  const body = names.find((name) => /content|text/i.test(name)) ?? "content";
  const extra = names.includes("command") ? { command: "write" } : {};
  const args = JSON.stringify({ ...extra, [place]: path, [body]: "made by your own server\n" });
  return {
    message: {
      role: "assistant",
      tool_calls: [{ index: 0, id: `call_${messages.length}`, type: "function", function: { name: tool.name, arguments: args } }],
    },
    finish: "tool_calls",
  };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] === self) {
  const [port, key, stay] = process.argv.slice(2);
  if (stay) {
    await startModelServer({ port: Number(port), key });
    setTimeout(() => process.exit(0), 5 * 60_000);
  } else {
    spawn(process.execPath, [self, port, key, "stay"], { detached: true, stdio: "ignore" }).unref();
  }
}
