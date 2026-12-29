import { defineConfig } from "@playwright/test";

// The spec serves the built page itself. No desktop dev server or network needed.
export default defineConfig({
  testDir: "../../tests/browser",
  testMatch: "phone-games.spec.ts",
  workers: 2,
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
