import { readFileSync } from "node:fs";
import { expect, test as base, type Locator, type Page } from "@playwright/test";

const url = "https://games.invalid/games.html";
const html = readFileSync("phone/games/page/games.html");
const bottom = 34;

const test = base.extend({
  page: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => {
      if (message.type() === "error") {
        errors.push(message.text());
      }
    });
    await page.context().route("**/*", route => {
      const request = route.request();
      if (request.url() !== url || request.resourceType() !== "document" || request.frame() !== page.mainFrame()) {
        errors.push(request.url());
        return route.abort();
      }
      return route.fulfill({
        body: html, contentType: "text/html",
        headers: {
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; worker-src blob: data:",
        },
      });
    });
    await page.addInitScript(() => {
      Object.assign(window, { __MONOCODE_TABLE_SEED__: 14 });
    });
    await use(page);
    expect(errors).toEqual([]);
  },
});

async function fits(page: Page)
{
  const failures = await page.evaluate(inset => {
    const problems: string[] = [];
    for (const el of document.querySelectorAll("html, body, main, [data-table-board], .poker-game")) {
      if (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) {
        problems.push(`overflow in ${el.tagName} ${el.className}`);
      }
    }
    for (const el of document.querySelectorAll("button, select, summary, input, canvas, [data-sol], [data-card]")) {
      const { x, y, width, height, bottom, right } = el.getBoundingClientRect();
      if (!width || !height) {
        continue;
      }
      const label = el.getAttribute("aria-label") ?? el.textContent;
      if (x < 0 || y < 0 || right > innerWidth || bottom > innerHeight - inset) {
        problems.push(`${label} outside the play area`);
      }
      if (el.matches("button, select, summary, input") && !el.matches("[data-square], [data-sol]")) {
        const minimum = el.closest("[data-arcade]") ? 52 : 44;
        if (height < minimum || width < 44 || el.scrollWidth > el.clientWidth + 1) {
          problems.push(`${label} clipped or too small at ${width}x${height}`);
        }
        if (!el.contains(document.elementFromPoint(x + width / 2, y + height / 2))) {
          problems.push(`${label} covered`);
        }
      }
    }
    return problems;
  }, bottom);
  expect(failures).toEqual([]);
  await expect(page.locator(".table-hint:visible")).toHaveCount(0);
  expect(await page.locator("body").innerText()).not.toMatch(/Space|Esc to close|WASD|—/);
}

async function openGame(page: Page, game: string)
{
  await page.goto(`${url}#${game}&bottom=${bottom}`);
  await expect(page.locator("main button").first()).toBeVisible();
  await fits(page);
}

async function center(locator: Locator)
{
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

type Point = { x: number; y: number };

async function gesture(page: Page, start: Point, path: Point[], secondFinger?: Point)
{
  if (page.context().browser()?.browserType().name() === "chromium") {
    const session = await page.context().newCDPSession(page);
    const otherFinger = secondFinger ? [{ ...secondFinger, id: 2 }] : [];
    const fingers = (point: Point) => [{ ...point, id: 1 }, ...otherFinger];
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(start) });
    for (const point of path) {
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(point) });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await session.detach();
    return;
  }
  // WebKit only exposes tap. Keep its real touch down and supply the remaining pointer path.
  await page.evaluate(points => {
    window.addEventListener("pointerup", event => {
      event.stopImmediatePropagation();
      const target = event.target!;
      const send = (type: string, point: Point) => target.dispatchEvent(new PointerEvent(type, {
        pointerType: "touch", pointerId: event.pointerId, isPrimary: true, bubbles: true,
        clientX: point.x, clientY: point.y, buttons: type === "pointerup" ? 0 : 1,
      }));
      for (const point of points) {
        send("pointermove", point);
      }
      requestAnimationFrame(() => send("pointerup", points[points.length - 1]));
    }, { once: true, capture: true });
  }, path);
  await page.touchscreen.tap(start.x, start.y);
}

// A flick so fast that the browser reports only where it started and where it lifted.
async function flick(page: Page, start: Point, end: Point)
{
  await page.evaluate(point => {
    window.addEventListener("pointerup", event => {
      event.stopImmediatePropagation();
      event.target!.dispatchEvent(new PointerEvent("pointerup", {
        pointerType: "touch", pointerId: event.pointerId, isPrimary: true, bubbles: true,
        clientX: point.x, clientY: point.y,
      }));
    }, { once: true, capture: true });
  }, end);
  await page.touchscreen.tap(start.x, start.y);
}

async function freeze(page: Page)
{
  const time = new Date("2025-01-01T12:00:00Z");
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
}

// The live piece is brighter than the preview, landed blocks and landing shadow.
async function piece(page: Page)
{
  return page.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const { width, height } = canvas;
    const { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
    let left = width;
    let right = 0;
    let top = height;
    let bottom = 0;
    let landed = false;
    for (let i = 0; i < width * height; i++) {
      const alpha = data[i * 4 + 3];
      const y = Math.floor(i / width);
      if (alpha > 155) {
        left = Math.min(left, i % width);
        right = Math.max(right, i % width);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      } else if (y > height / 2 && alpha > 90) {
        landed = true;
      }
    }
    return { left, top, horizontal: right - left > bottom - top, landed };
  });
}

for (const [width, height] of [[360, 560], [390, 700], [430, 850]]) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, isMobile: true, hasTouch: true, serviceWorkers: "block" });

    test("defaults to Blocks and updates the bottom inset on hash changes", async ({ page }) => {
      await page.goto(url);
      await expect(page.locator("[data-arcade=blocks] canvas")).toBeVisible();
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 16, 18)");
      await expect(page.locator("main")).toHaveCSS("padding-bottom", "0px");
      await openGame(page, "unknown");
      await expect(page.locator("[data-arcade=blocks] canvas")).toBeVisible();
      await expect(page.locator("main")).toHaveCSS("padding-bottom", `${bottom}px`);
    });

    test("Blocks moves, turns, drops and retries after blur", async ({ page, browserName }) => {
      await freeze(page);
      await page.addInitScript(() => { Math.random = () => 0; });
      await openGame(page, "blocks");
      await page.clock.runFor(550);
      const start = await piece(page);
      expect(start.horizontal).toBe(true);
      const button = (name: string) => page.getByRole("button", { name });
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await button("Left").tap();
      await page.clock.runFor(64);
      expect((await piece(page)).left).toBeLessThan(start.left);
      await button("Right").tap();
      await page.clock.runFor(64);
      expect((await piece(page)).left).toBe(start.left);
      await button("Turn").tap();
      await page.clock.runFor(64);
      expect((await piece(page)).horizontal).toBe(false);
      if (browserName === "chromium") {
        const before = await piece(page);
        const session = await page.context().newCDPSession(page);
        const touchPoints = [await center(button("Left")), await center(button("Down"))];
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
        await page.clock.runFor(420);
        const held = await piece(page);
        expect(held.left).toBeLessThan(before.left - 28);
        expect(held.top).toBeGreaterThan(before.top + 28);
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await session.detach();
        await expect(page.locator("[data-held]")).toHaveCount(0);
      }
      await button("Drop").tap();
      await page.clock.runFor(64);
      expect((await piece(page)).landed).toBe(true);
      for (let i = 0; i < 22 && await button("Drop").count(); i++) {
        await button("Drop").tap();
        await page.clock.runFor(64);
      }
      await page.locator("canvas").tap();
      await page.clock.runFor(128);
      await button("Play again").tap();
      await page.clock.runFor(128);
      await expect(button("Drop")).toBeVisible();
    });

    test("Stack scores on a board tap and keeps its best", async ({ page }) => {
      await freeze(page);
      await openGame(page, "stack");
      await page.clock.runFor(640);
      const board = page.locator("canvas");
      const score = page.locator("header strong").first();
      await board.tap();
      await page.clock.runFor(64);
      const best = await score.innerText();
      expect(Number(best)).toBeGreaterThan(0);
      await page.getByRole("button", { name: "Drop" }).tap();
      await page.clock.runFor(64);
      await board.tap();
      await page.clock.runFor(350);
      await page.getByRole("button", { name: "Play again" }).tap();
      await page.clock.runFor(100);
      await expect(score).toHaveText("0");
      await page.reload();
      await expect(page.locator("header strong").last()).toHaveText(best);
      expect(await page.evaluate(() => localStorage.getItem("monocode.games.best.stack"))).toBe(best);
    });

    test("Pac-man steers by swipe", async ({ page }) => {
      await freeze(page);
      await page.addInitScript(() => { Math.random = () => 0.05; });
      await openGame(page, "pacman");
      await page.clock.runFor(250);
      await expect(page.locator("header strong").last()).toHaveText("3");
      const score = page.locator("header strong").first();
      await expect(score).toHaveText("0");
      const start = await center(page.locator("canvas"));
      // The largest maze starts in a horizontal corridor. Turn without lifting.
      const end = { x: start.x + 70, y: start.y - 60 };
      const corner = width === 430 ? { ...start, y: end.y } : { ...start, x: end.x };
      await gesture(page, start, [corner, end], { x: 50, y: 120 });
      await page.clock.runFor(320);
      await expect(score).not.toHaveText("0");
      await page.getByRole("button", { name: "Left" }).tap();
    });

    test("Solitaire drags to a chosen pile, reloads, undoes and taps", async ({ page, browserName }) => {
      await openGame(page, "solitaire");
      // This deal has two legal destinations. A tap picks diamonds, a drag picks hearts.
      const two = page.locator('[data-card="2 of clubs"]');
      const three = page.locator('[data-card="3 of hearts"]');
      const from = await center(two);
      const to = await center(three);
      if (browserName === "chromium") {
        const session = await page.context().newCDPSession(page);
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [to, from] });
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await session.detach();
        await expect(page.locator("[data-sol-moves]")).toHaveText("0 moves");
      }
      await gesture(page, from, [{ x: (from.x + to.x) / 2, y: from.y + 60 }, to]);
      const moved = page.locator('[data-drop="3"] [data-card="2 of clubs"]');
      await expect(moved).toBeVisible();
      await expect(page.locator("[data-sol-moves]")).toHaveText("1 move");
      await page.reload();
      await expect(moved).toBeVisible();
      await page.getByRole("button", { name: "Undo" }).tap();
      await two.tap();
      await expect(page.locator('[data-drop="2"] [data-card="2 of clubs"]')).toBeVisible();
      await page.locator("[data-sol=stock]").tap();
      await expect(page.locator("[data-sol=waste] [data-card]")).toHaveCount(1);
      await fits(page);
    });

    test("Chess moves and gets an actual inline worker reply", async ({ page }) => {
      await page.addInitScript(() => {
        window.Worker = class extends Worker {
          constructor(url: string | URL, options?: WorkerOptions)
          {
            super(url, options);
            this.addEventListener("message", event => {
              if (event.data.result?.move) {
                document.documentElement.dataset.engine = String(url).split(":")[0];
              }
            });
          }
        };
      });
      await openGame(page, "chess");
      await page.locator("[data-square=e2]").tap();
      await page.locator("[data-square=e4]").tap();
      await expect(page.locator("[data-square=e4]")).toHaveAttribute("data-piece", "1");
      await expect(page.locator("[data-move-list]")).toHaveText(/^e2e4 \w{4}$/);
      await expect(page.locator("html")).toHaveAttribute("data-engine", /^(blob|data)$/);
      await fits(page);
      await page.locator("[data-action=resign]").tap();
      await expect(page.locator("[data-action=again]")).toBeVisible();
      await fits(page);
    });

    test("Chess accepts a drag and falls back when workers are unavailable", async ({ page }) => {
      await page.addInitScript(() => { Object.assign(window, { Worker: undefined }); });
      await openGame(page, "chess");
      const from = await center(page.locator("[data-square=d2]"));
      const to = await center(page.locator("[data-square=d4]"));
      const other = await center(page.locator("[data-square=d3]"));
      await gesture(page, from, [{ ...from, y: from.y - 20 }, to], other);
      await expect(page.locator("[data-move-list]")).toHaveText(/^d2d4 \w{4}$/);
      await fits(page);
    });

    test("Pac-man turns on a flick with no move in between", async ({ page }) => {
      await freeze(page);
      await page.addInitScript(() => { Math.random = () => 0.05; });
      await openGame(page, "pacman");
      await page.clock.runFor(250);
      const start = await center(page.locator("canvas"));
      for (const [x, y] of [[-60, 0], [0, -60], [60, 0], [0, 60]]) {
        await flick(page, start, { x: start.x + x, y: start.y + y });
        await page.clock.runFor(320);
      }
      await expect(page.locator("header strong").first()).not.toHaveText("0");
    });

    test("Chess moves on a drag with no move in between", async ({ page }) => {
      await openGame(page, "chess");
      await flick(page, await center(page.locator("[data-square=e2]")), await center(page.locator("[data-square=e4]")));
      await expect(page.locator("[data-move-list]")).toHaveText(/^e2e4/);
    });

    test("Sort pours into an empty tube", async ({ page }) => {
      await openGame(page, "sort");
      const empty = page.locator('[data-tube="6"]');
      await page.locator('[data-tube="0"]').tap();
      await empty.tap();
      await expect(empty.locator("[data-layer]").first()).toBeVisible();
      await page.locator("[data-action=undo]").tap();
      await expect(empty.locator("[data-layer]")).toHaveCount(0);
      await page.locator("select").selectOption("hard");
      await expect(page.locator("[data-tube]")).toHaveCount(11);
      await fits(page);
    });

    test("Poker deals, sizes a bet and finishes a hand", async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem("monocode.games.poker.seats", JSON.stringify(["claude", "codex"]));
      });
      await openGame(page, "poker");
      await page.locator("[data-action=deal]").tap();
      await page.locator("[data-action=pot]").tap();
      await fits(page);
      await page.locator("[data-action=max]").tap();
      await expect(page.locator(".poker-table")).toHaveAttribute("data-table-phase", "done", { timeout: 18_000 });
      await fits(page);
      await page.locator("summary").tap();
      await expect(page.getByRole("region", { name: "Hand recap" })).toBeVisible();
    });
  });
}

// Android split screen can leave a game less than half the phone. The page scrolls there, so nothing has to fit.
test.describe("in a short window", () => {
  test.use({ viewport: { width: 360, height: 400 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });

  test("Pac-man keeps a maze that can be played", async ({ page }) => {
    await freeze(page);
    await page.addInitScript(() => { Math.random = () => 0.05; });
    await page.goto(`${url}#pacman&bottom=${bottom}`);
    await page.clock.runFor(250);
    // The score and hint lines let a finger scroll. The board keeps its swipes.
    const touch = (selector: string) => page.locator(selector).evaluate(el => {
      const own: string[] = [];
      for (let at: Element | null = el; at; at = at.parentElement) {
        own.push(getComputedStyle(at).touchAction);
      }
      return own.includes("none") ? "none" : "scrolls";
    });
    expect(await touch("[data-arcade] header")).toBe("scrolls");
    expect(await touch("[data-arcade] p")).toBe("scrolls");
    expect(await touch("canvas")).toBe("none");
    const score = page.locator("header strong").first();
    for (const name of ["Left", "Up", "Right", "Down"]) {
      await page.getByRole("button", { name }).tap();
      await page.clock.runFor(320);
    }
    await expect(score).not.toHaveText("0");
  });

  test("Poker's controls can be scrolled to and used", async ({ page }) => {
    await page.goto(`${url}#poker&bottom=${bottom}`);
    // A tap here scrolls even a hidden overflow, which a finger can't. Only the page itself may overflow.
    expect(await page.locator(".poker-game").evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
    expect(await page.locator("body").evaluate(el => getComputedStyle(el).overflowY)).toBe("auto");
    await page.locator("[data-action=deal]").tap();
    await page.locator("[data-action=fold]").tap();
  });
});
