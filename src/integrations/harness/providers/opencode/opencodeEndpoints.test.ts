import { expect, it } from "vitest";
import {
  endpointId,
  endpointUrl,
  HAS_COMMENTS,
  holdsEntry,
  NOT_JSON,
  readEndpoints,
  removeEndpointEdit,
  sameEndpoint,
  saveEndpointEdit,
  sendsKeyInTheOpen,
} from "./opencodeEndpoints";

const npm = "@ai-sdk/openai-compatible";
const server = {
  id: "lab",
  name: "Lab",
  url: "http://gpu.local:8000/v1",
  models: ["fast", "large"],
};
const entry = {
  npm,
  name: server.name,
  options: { baseURL: server.url },
  models: { fast: { name: "fast" }, large: { name: "large" } },
};

it("lists compatible servers from both settings files, even with comments and trailing commas", () => {
  const json = JSON.stringify({
    provider: {
      lab: entry,
      native: { ...entry, npm: "@ai-sdk/openai" },
      incomplete: { npm },
    },
  });
  const jsonc = `{
    // The second server uses the OpenCode 2 names.
    "providers": {
      "desk": {
        "package": "${npm}", /* keep the // in the address */
        "settings": { "baseURL": "https://desk.local/v1", },
        "models": { "mini": {}, },
      },
    },
  }`;
  const desk = { id: "desk", name: "desk", url: "https://desk.local/v1", models: ["mini"] };
  expect(readEndpoints({ json, jsonc })).toEqual([desk, server]);
  // Another kind of entry is not listed, but its name is taken.
  expect(["lab", "desk", "native", "missing"].map((id) => holdsEntry({ json, jsonc }, id))).toEqual([true, true, true, false]);
  const both = jsonc.replace("{", `{"provider": ${JSON.stringify({ lab: entry })},`);
  expect(readEndpoints({ json: null, jsonc: both })).toEqual([desk, server]);
  expect(readEndpoints({ json: "{broken", jsonc })).toEqual([desk]);
  expect(readEndpoints({ json, jsonc: null })).toEqual([server]);
  expect(readEndpoints({ json: null, jsonc: null })).toEqual([]);
});

it("adds and removes a server without disturbing key order, indentation or other settings", () => {
  const before = {
    theme: "system",
    provider: { other: { options: { timeout: 5000 } } },
    plugin: ["one", "two"],
  };
  const json = JSON.stringify(before, null, "\t") + "\n";
  const added = saveEndpointEdit({ json, jsonc: null }, server);
  expect(added).toMatchObject({ file: "json", expected: json });
  const after = JSON.parse(added.text);
  expect(after.provider.lab).toEqual(entry);
  expect(added.text).toBe(JSON.stringify(after, null, "\t") + "\n");
  delete after.provider.lab;
  expect(JSON.stringify(after)).toBe(JSON.stringify(before));

  const files = { json: added.text, jsonc: null };
  expect(removeEndpointEdit(files, "missing")).toBeNull();
  expect(removeEndpointEdit(files, "lab")).toEqual({
    file: "json",
    expected: added.text,
    text: json,
  });
});

it.each([
  ["provider", "npm", "options", "providers"],
  ["providers", "package", "settings", "provider"],
])("edits the existing %s entry in place when both sections exist", (section, kind, options, other) => {
  const fast = { name: "Turbo", options: { temperature: 0.2 } };
  const old = {
    [kind]: npm,
    name: "Old",
    extra: { keep: true },
    [options]: { baseURL: "http://old", timeout: 5000 },
    models: { fast, retired: {} },
  };
  const untouched = { [other]: { cloud: { name: "Cloud" } }, theme: "light" };
  const jsonc = JSON.stringify({ ...untouched, [section]: { lab: old } }) + "  \n";
  const files = { json: '{"theme":"dark"}', jsonc };
  const edit = saveEndpointEdit(files, server);
  expect(edit).toMatchObject({ file: "jsonc", expected: jsonc });
  expect(JSON.parse(edit.text)).toEqual({
    ...untouched,
    [section]: {
      lab: {
        ...old,
        name: server.name,
        [options]: { baseURL: server.url, timeout: 5000 },
        models: { fast, large: { name: "large" } },
      },
    },
  });
  const removed = removeEndpointEdit(files, server.id);
  expect(removed).toMatchObject({ file: "jsonc", expected: jsonc });
  expect(JSON.parse(removed!.text)).toEqual(untouched);
});

it("creates opencode.json beside a commented opencode.jsonc but won't rewrite a commented entry", () => {
  const jsonc = '{\n  // leave this alone\n  "theme": "dark"\n}';
  const edit = saveEndpointEdit({ json: null, jsonc }, server);
  expect(edit).toMatchObject({ file: "json", expected: null });
  expect(JSON.parse(edit.text)).toMatchObject({ provider: { lab: entry } });

  const commented = { json: "{}", jsonc: "// my lab\n" + edit.text };
  expect(() => saveEndpointEdit(commented, server)).toThrow(HAS_COMMENTS);
  expect(() => removeEndpointEdit(commented, server.id)).toThrow(HAS_COMMENTS);
});

it("refuses a broken settings file when there is nowhere else to write", () => {
  const files = { json: '{"provider":', jsonc: "// keep\n{}" };
  expect(() => saveEndpointEdit(files, server)).toThrow(NOT_JSON);
});

it("makes a usable server id without taking an existing one", () => {
  expect(endpointId("  My GPU / Lab! ", ["my-gpu-lab", "my-gpu-lab-2"])).toBe("my-gpu-lab-3");
  expect(endpointId("!!!", [])).toBe("my-server");
});

it.each([
  ["  gpu.local:8000/v1/  ", server.url],
  ["http://gpu.local:8000/v1/models?limit=10", server.url],
  ["https://cloud.example/v1/chat/completions/?stream=true#top", "https://cloud.example/v1"],
])("normalizes %s to a base address", (typed, expected) => {
  expect(endpointUrl(typed)).toBe(expected);
});

it.each(["https://user:password@cloud.example/v1", "ftp://cloud.example/v1", "file:///tmp/key"])(
  "rejects %s as a server address",
  (typed) => {
    expect(() => endpointUrl(typed)).toThrow();
  },
);

it("doesn't warn for HTTPS, loopback, local names or private HTTP addresses", () => {
  const hosts = [
    "localhost", "127.0.0.1", "127.0.1.2", "[::1]", "gpu", "gpu.local", "box.tail.ts.net",
    "10.255.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.1", "100.64.0.1", "100.127.255.254",
    "[fc00::1]", "[fd12::1]", "[fe80::1]", "[febf::1]",
  ];
  const urls = ["https://cloud.example/v1", ...hosts.map((host) => `http://${host}:8080/v1`)];
  expect(urls.filter(sendsKeyInTheOpen)).toEqual([]);
});

it("warns before sending a key over public HTTP, including just outside private ranges", () => {
  const hosts = [
    "cloud.example", "8.8.8.8", "[2606:4700:4700::1111]",
    "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
  ];
  const urls = hosts.map((host) => `http://${host}/v1`);
  expect(urls.filter(sendsKeyInTheOpen)).toEqual(urls);
});

it("writes model limits into existing entries and keeps their other fields", () => {
  const fast = { name: "Turbo", options: { temperature: 0.2 } };
  const old = {
    npm,
    name: server.name,
    options: { baseURL: server.url },
    models: { fast, large: { name: "large" } },
  };
  const files = { json: JSON.stringify({ provider: { lab: old } }) + "\n", jsonc: null };
  const limited = {
    ...server,
    limits: { fast: { context: 131072, output: 32000 } },
  };
  const edit = saveEndpointEdit(files, limited);
  const after = JSON.parse(edit.text);
  expect(after.provider.lab.models.fast).toEqual({
    ...fast,
    limit: { context: 131072, output: 32000 },
  });
  expect(after.provider.lab.models.large).toEqual({ name: "large" });
  expect(readEndpoints({ json: edit.text, jsonc: null })).toEqual([limited]);

  const plain = saveEndpointEdit({ json: edit.text, jsonc: null }, server);
  expect(JSON.parse(plain.text).provider.lab.models.fast).toEqual({
    ...fast,
    limit: { context: 131072, output: 32000 },
  });
});

it("compares limits in an endpoint but treats no limits and an empty map alike", () => {
  const limited = { ...server, limits: { fast: { context: 1000, output: 250 } } };
  expect(sameEndpoint(limited, { ...server, limits: { fast: { context: 1000, output: 250 } } })).toBe(true);
  expect(sameEndpoint(limited, { ...server, limits: { fast: { context: 1001, output: 250 } } })).toBe(false);
  expect(sameEndpoint(limited, server)).toBe(false);
  expect(sameEndpoint(server, { ...server, limits: {} })).toBe(true);
  expect(readEndpoints({ json: null, jsonc: null })).toEqual([]);
});

it("reads limits from both settings files and ignores incomplete ones", () => {
  const json = JSON.stringify({
    provider: {
      lab: {
        ...entry,
        models: {
          fast: { name: "fast", limit: { context: 8192, output: 2048 } },
          large: { name: "large", limit: { context: 8192 } },
        },
      },
    },
  });
  expect(readEndpoints({ json, jsonc: null })).toEqual([
    { ...server, limits: { fast: { context: 8192, output: 2048 } } },
  ]);
});

it("says which models take pictures, and leaves the user's own answer when it isn't known", () => {
  const model = (images?: Record<string, boolean>, json: string | null = null) => {
    const { text } = saveEndpointEdit({ json, jsonc: null }, { ...server, models: ["fast"], images });
    return { text, entry: JSON.parse(text).provider.lab.models.fast };
  };
  const seeing = model({ fast: true });
  expect(seeing.entry).toEqual({
    name: "fast",
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  });
  expect(model(undefined, seeing.text).entry).toEqual(seeing.entry);
  expect(model({ fast: false }, seeing.text).entry).toEqual({ name: "fast" });
});
