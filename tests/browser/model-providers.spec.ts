import { expect, test } from "@playwright/test";

test("the model menu stays quick with 1,000 models", async ({ page }) => {
  await page.goto("/tests/browser/model-providers.html?models=1000");
  await page.getByRole("button", { name: /Model 0/ }).click();
  const list = page.getByRole("listbox", { name: "Models" });
  const rows = list.getByRole("option");
  const opened = await page.evaluate(async () => {
    const row = [...document.querySelectorAll<HTMLElement>('[role="menu"] button')]
      .find((node) => node.textContent?.startsWith("Model"))!;
    const start = performance.now();
    row.click();
    await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)));
    return performance.now() - start;
  });
  // 8 to 20 ms on an idle Mac.
  expect(opened).toBeLessThan(150);
  await expect(rows.first()).toBeVisible();
  // Only what fits is drawn, wherever the list is scrolled.
  expect(await rows.count()).toBeLessThan(60);
  await list.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(list.getByText("Model 999", { exact: true })).toBeVisible();
  expect(await rows.count()).toBeLessThan(60);

  await page.getByLabel("Search models").fill("Model 777");
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /Model 777/ })).toBeVisible();
});

test("a server typed by hand shows up under Connected", async ({ page }) => {
  await page.goto("/tests/browser/model-providers.html");
  await page.getByRole("button", { name: "Add a server" }).click();
  const form = page.getByRole("form", { name: "Add your own server" });
  await form.getByLabel("Name", { exact: true }).fill("Attic");
  await form.getByLabel("Address").fill("http://attic.local:8000/v1");
  await form.getByLabel("Models").fill("small-1");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove Attic" })).toBeVisible();
  await expect(form).toHaveCount(0);
});
