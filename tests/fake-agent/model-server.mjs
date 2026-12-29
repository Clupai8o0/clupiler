import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

// A made-up model server that speaks the OpenAI format, for checking OpenCode
// against an address of your own. A message holding "[[write /some/file]]"
// makes its model write that file; anything else gets a one-line answer.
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

function reply({ messages, tools = [] }) {
  const tool = tools.find((item) => /^write/i.test(item.function.name));
  const asked = messages.filter((message) => message.role === "user").at(-1);
  const path = /\[\[write ([^\]]+)\]\]/.exec(JSON.stringify(asked?.content ?? ""))?.[1];
  if (!tool || !path || messages.at(-1)?.role === "tool") {
    return { message: { role: "assistant", content: path ? "All written." : "Hello from your own server." }, finish: "stop" };
  }
  // OpenCode 1 and 2 name this argument differently.
  const place = Object.keys(tool.function.parameters?.properties ?? {}).find((name) => /path/i.test(name)) ?? "filePath";
  const call = { name: tool.function.name, arguments: JSON.stringify({ [place]: path, content: "made by your own server\n" }) };
  return {
    message: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }] },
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
