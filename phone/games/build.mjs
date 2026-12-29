// @ts-check
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const root = import.meta.dirname;
const page = join(root, "page", "games.html");
process.env.NODE_ENV = "production";
const result = await build({
  root,
  configFile: false,
  publicDir: false,
  envFile: false,
  logLevel: "warn",
  plugins: [react(), tailwindcss()],
  worker: { format: "es" },
  build: {
    write: false,
    modulePreload: false,
    cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rollupOptions: {
      input: join(root, "main.tsx"),
      output: { inlineDynamicImports: true },
    },
  },
});

if (!("output" in result)) {
  throw new Error("Expected a single Vite build");
}
const { output } = result;
const app = output.find(file => file.type === "chunk" && file.isEntry);
const css = output.find(file => file.fileName.endsWith(".css"));
const engine = output.find(file => file.fileName.endsWith(".js") && file.type === "asset");
if (output.length !== 3 || app?.type !== "chunk" || css?.type !== "asset" || engine?.type !== "asset") {
  throw new Error(`Unexpected phone assets: ${output.map(file => file.fileName)}`);
}

// Vite has bundled the desktop new Worker(new URL(...)) separately. Replace only its URL.
const workerPath = "/" + engine.fileName;
if (!app.code.includes(workerPath)) {
  throw new Error("Missing chess worker URL");
}
const worker = "data:text/javascript;base64," + Buffer.from(engine.source).toString("base64");
const script = app.code.replace(workerPath, worker).replace(/<\/script/gi, "<\\/script");
const html = `<!doctype html>
<html lang="en" data-phone>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<link rel="icon" href="data:,">
<style>${css.source}</style>
</head>
<body><main></main><script type="module">${script}</script></body>
</html>
`;

if (process.argv.includes("--check")) {
  if (readFileSync(page, "utf8") !== html) {
    throw new Error("Stale games.html. Run npm run games:phone");
  }
} else {
  mkdirSync(join(root, "page"), { recursive: true });
  writeFileSync(page, html);
  console.log(`phone/games/page/games.html (${Buffer.byteLength(html)} bytes)`);
}
