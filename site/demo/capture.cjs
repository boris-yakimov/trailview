/**
 * Records the demo walkthrough with Playwright and writes a WebM to site/demo/out/.
 * Usage: see site/README.md ("Re-record the demo").
 */
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const BASE = process.env.DEMO_URL ?? "http://localhost:5199";
const OUT = path.join(__dirname, "out");
const SIZE = { width: 1280, height: 800 };

// A visible cursor and click ripple; headless recordings have no pointer.
const CURSOR = () => {
  addEventListener("DOMContentLoaded", () => {
    const c = document.createElement("div");
    c.style.cssText =
      "position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;" +
      "background:rgba(234,88,12,.35);border:2px solid #ea580c;z-index:99999;pointer-events:none;transition:transform .12s";
    document.body.appendChild(c);
    addEventListener("mousemove", (e) => (c.style.left = `${e.clientX}px`, c.style.top = `${e.clientY}px`), true);
    addEventListener("mousedown", () => (c.style.transform = "scale(.6)"), true);
    addEventListener("mouseup", () => (c.style.transform = "scale(1)"), true);
  });
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: OUT, size: SIZE } });
  await context.addInitScript(CURSOR);
  const page = await context.newPage();
  const pause = (ms) => page.waitForTimeout(ms);
  let pos = { x: 640, y: 400 };
  const moveTo = async (locator) => {
    await locator.scrollIntoViewIfNeeded();
    const b = await locator.boundingBox();
    const to = { x: b.x + Math.min(b.width / 2, 60), y: b.y + b.height / 2 };
    await page.mouse.move(to.x, to.y, { steps: 25 });
    pos = to;
  };
  const click = async (locator) => {
    await moveTo(locator);
    await pause(250);
    await page.mouse.down();
    await page.mouse.up();
  };
  const scroll = async (dy, steps = 20) => {
    for (let i = 0; i < steps; i++) {
      await page.mouse.wheel(0, dy / steps);
      await pause(30);
    }
  };

  await page.goto(BASE);
  await page.mouse.move(pos.x, pos.y);
  await page.getByRole("table").waitFor();
  await pause(1500);

  // Users list → search → open a timeline
  const search = page.getByPlaceholder("name or email");
  await click(search);
  await search.pressSequentially("mar", { delay: 140 });
  await pause(700);
  await click(page.getByRole("link", { name: "maria.ivanova" }));
  await page.getByRole("heading", { name: "maria.ivanova", level: 1 }).waitFor();
  await pause(2500);

  // Sign-ins and changes, colour-coded by action, with a per-session summary
  await scroll(420);
  await pause(2500);
  await scroll(-420);
  await pause(600);

  // Only deletes
  await click(page.locator("label.chip.act-delete"));
  await pause(2500);
  await click(page.locator("label.chip.act-delete"));
  await pause(800);

  // Show browsing: read-only runs collapse
  await click(page.getByText("Show browsing (read-only calls)"));
  await pause(1500);
  const run = page.getByRole("button", { name: /read-only calls/ }).first();
  await click(run);
  await pause(2000);

  // Raw event detail
  const row = page.getByRole("button", { name: /PutSecretValue/ }).first();
  await click(row);
  await page.getByLabel("Raw event JSON").waitFor();
  await pause(1200);
  await moveTo(page.getByLabel("Raw event JSON"));
  await page.mouse.wheel(0, 250);
  await pause(2500);
  await page.keyboard.press("Escape");
  await pause(1000);

  const video = page.video();
  await context.close();
  await browser.close();
  const dest = path.join(OUT, "walkthrough.webm");
  fs.renameSync(await video.path(), dest);
  console.log(dest);
})();
