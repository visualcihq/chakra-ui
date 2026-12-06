// Screenshots every story of a static Storybook build, for VisualCI.
//
//   node .storybook/visualci-shots.mjs <storybook-static> <out-dir> <light|dark> [--shard=<i>/<n>]
//
// Serves the build on a local port, opens each story's iframe with the theme
// global pinned, waits for Storybook to finish rendering it (play functions
// included), and writes <out-dir>/<theme>/<story title>/<story name>.png.
// Needs the `playwright` package and a Chromium it can launch (the Playwright
// container has both).
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { chromium } from "playwright";

const [root, outDir, theme, shardArg] = process.argv.slice(2);
if (!root || !outDir || !["light", "dark"].includes(theme)) {
  console.error("usage: visualci-shots.mjs <storybook-static> <out-dir> <light|dark> [--shard=i/n]");
  process.exit(2);
}
const [shardIndex, shardCount] = (shardArg?.match(/^--shard=(\d+)\/(\d+)$/) ?? [null, "1", "1"])
  .slice(1)
  .map(Number);

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".wasm": "application/wasm",
  ".pdf": "application/pdf", ".ico": "image/x-icon", ".txt": "text/plain",
};
const base = resolve(root);
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = join(base, path);
  if (!file.startsWith(base)) { res.writeHead(403).end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const index = JSON.parse(readFileSync(join(base, "index.json"), "utf8"));
const stories = Object.values(index.entries)
  .filter((e) => e.type === "story")
  .sort((a, b) => a.id.localeCompare(b.id))
  .filter((_, i) => i % shardCount === shardIndex - 1);
console.log(`${stories.length} stories in shard ${shardIndex}/${shardCount} (${theme})`);

const clean = (s) => s.replace(/[^\w.\- ]+/g, "-").trim();
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
  reducedMotion: "reduce",
  colorScheme: theme,
  timezoneId: "UTC",
  locale: "en-US",
});
// A fixed date and a seeded Math.random, so stories that show "today", a relative
// time or a generated ID render the same on every run. Timers keep running.
await context.clock.setFixedTime(new Date("2026-01-15T12:00:00Z"));
await context.addInitScript(() => {
  let seed = 20260115;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
});

// Some examples load https://picsum.photos/<w>/<h>, a different photo on every
// request: fetch a seeded one of the same size instead.
await context.route(/^https:\/\/picsum\.photos\/\d+(\/\d+)?(\?.*)?$/, async (route) => {
  const url = new URL(route.request().url());
  const response = await route.fetch({ url: `https://picsum.photos/seed/visualci${url.pathname}` });
  await route.fulfill({ response });
});

let failed = 0;
const queue = [...stories];
async function worker() {
  const page = await context.newPage();
  for (let story; (story = queue.shift()); ) {
    const out = join(outDir, theme, ...story.title.split("/").map(clean), `${clean(story.name)}.png`);
    try {
      const done = page.waitForEvent("console", {
        predicate: (m) => m.text() === "visualci:rendered",
        timeout: 30_000,
      }).catch(() => null);
      await page.goto(`${origin}/iframe.html?id=${story.id}&viewMode=story&globals=theme:${theme}`);
      await page.evaluate(() => {
        const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
        const finish = () => console.log("visualci:rendered");
        for (const ev of ["storyRendered", "storyErrored", "storyThrewException", "playFunctionThrewException"]) {
          channel?.on(ev, finish);
        }
        // The render may already be over by the time these listeners attach.
        const phase = window.__STORYBOOK_PREVIEW__?.currentRender?.phase;
        if (["played", "completed", "finished", "errored", "aborted"].includes(phase)) finish();
      });
      await done;
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);
      mkdirSync(dirname(out), { recursive: true });
      // VisualCI rejects very tall images: keep the top 6000px of a long story.
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      const shoot = () => page.screenshot({
        fullPage: height <= 6000,
        clip: height > 6000 ? { x: 0, y: 0, width: 1280, height: 6000 } : undefined,
        animations: "disabled",
        caret: "hide",
      });
      // Charts animate with JavaScript, which `animations: "disabled"` doesn't stop:
      // take screenshots until two in a row match.
      let shot = await shoot();
      for (let i = 0; i < 12; i++) {
        await page.waitForTimeout(250);
        const next = await shoot();
        if (next.equals(shot)) break;
        shot = next;
      }
      writeFileSync(out, shot);
    } catch (e) {
      failed++;
      console.log(`failed: ${story.id}: ${String(e).split("\n")[0]}`);
    }
  }
  await page.close();
}
await Promise.all(Array.from({ length: 4 }, worker));
await browser.close();
server.close();
console.log(`done: ${stories.length - failed} screenshots, ${failed} failed`);
