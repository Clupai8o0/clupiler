// Fails when a key typed in Settings is anywhere in the app's own files.
//   node tests/smoke/model-providers-no-key.mjs <app data folder> <key>...
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [folder, ...keys] = process.argv.slice(2);
if (!folder || keys.length === 0) {
  throw new Error("needs the app data folder and at least one key");
}
let read = 0;
const holding = [];
for (const name of readdirSync(folder, { recursive: true })) {
  const path = join(folder, String(name));
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    continue;
  }
  const bytes = readFileSync(path);
  read += 1;
  if (keys.some((key) => bytes.includes(key))) {
    holding.push(path);
  }
}
if (read === 0) {
  throw new Error(`no files in ${folder}`);
}
if (holding.length > 0) {
  throw new Error(`a key is in ${holding.join(", ")}`);
}
console.log(`${read} files read, no key in them`);
