// Puts a real photo in the temp project: script files can only hold text.
import { copyFileSync } from "node:fs";
import { join } from "node:path";

copyFileSync(join(process.cwd(), "docs/screenshot.jpg"), process.argv[2]);
console.log("ok");
