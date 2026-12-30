import { expect, test } from "@playwright/test";

test("an agent is added only after its exact command was shown", async ({ page }) => {
  await page.goto("/tests/browser/added-agents.html?empty");
  await expect(page.getByText("None yet. Add one below.")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search agents" }).fill("qwen");
  await page.getByRole("button", { name: "Add Qwen Code" }).click();
  const approve = page.getByRole("group", { name: "Approve Qwen Code" });
  await expect(approve.getByText("npx -y qwen-code@1.4.0 --acp")).toBeVisible();
  await approve.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove Qwen Code" })).toBeVisible();
  await expect(approve).toHaveCount(0);
});

test("a typed command works with the keyboard alone", async ({ page }) => {
  await page.goto("/tests/browser/added-agents.html");
  await page.getByRole("button", { name: "Add a command" }).click();
  await expect(page.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.type("Copilot");
  await page.keyboard.press("Tab");
  await page.keyboard.type("copilot --acp");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("group", { name: "Approve Copilot" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Command", { exact: true })).toHaveValue("copilot --acp");
});
