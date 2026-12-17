// Render the same tileset as SPZ and as SOG in CesiumJS, from several views,
// and report sizes, decode time and image difference (PSNR).
//
//   node compare/run.mjs <spz tileset folder> <sog tileset folder> [--out compare/results] [--headed]
//
// Needs Playwright (npm i -D playwright && npx playwright install chromium).
// Run it on a machine with a real GPU.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const valued = ["--out", "--cesium", "--spz-version", "--workers"];
const [spzDir, sogDir] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && valued.includes(args[i - 1])));
if (!spzDir || !sogDir) { console.error("usage: node compare/run.mjs <spz dir> <sog dir> [--out dir] [--cesium 1.146.0] [--spz-version 3|2] [--workers n] [--headed]"); process.exit(2); }
const outDir = path.resolve(opt("--out", "compare/results"));
fs.mkdirSync(outDir, { recursive: true });

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mounts = { "/spz/": path.resolve(spzDir), "/sog/": path.resolve(sogDir), "/": repo };
const types = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".glb": "model/gltf-binary" };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  const prefix = Object.keys(mounts).find((m) => url.startsWith(m));
  const file = path.join(mounts[prefix], url.slice(prefix.length));
  if (!file.startsWith(mounts[prefix]) || !fs.existsSync(file)) console.log("  404:", url);
  if (!file.startsWith(mounts[prefix]) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end(); return;
  }
  res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const dirSize = (d) => fs.readdirSync(d, { recursive: true })
  .map((f) => path.join(d, f)).filter((f) => f.endsWith(".glb")).reduce((s, f) => s + fs.statSync(f).size, 0);

const { chromium } = await import("playwright");
const browser = await chromium.launch({
  headless: !flag("--headed"),
  args: ["--enable-gpu", "--ignore-gpu-blocklist", "--use-angle=default"],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 760 } });
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.log(`  page ${m.type()}:`, m.text()); });
page.on("pageerror", (e) => console.log("  page exception:", e.message));
await page.goto(`${base}/compare/index.html?spz=${base}/spz/tileset.json&sog=${base}/sog/tileset.json&cesium=${opt("--cesium", "1.146.0")}&spzVersion=${opt("--spz-version", "3")}&sogWorkers=${opt("--workers", "2")}`);
await page.waitForFunction(() => window.ready || window.loadError, null, { timeout: 120000 });
const err = await page.evaluate(() => window.loadError);
if (err) { console.error(err); process.exit(1); }

const views = [[0, -35, 1.4], [90, -25, 1.0], [200, -50, 0.6], [300, -15, 0.35]];
const results = [];
for (const [i, v] of views.entries()) {
  await page.evaluate((v) => window.setView(...v), v);
  await page.evaluate(() => window.settle());
  const r = await page.evaluate(() => window.compareViews());
  if (r.failures.length) console.log("  tile failures:", r.failures.join(" | "));
  if (r.detail) console.log("  detail:", JSON.stringify(r.detail));
  fs.writeFileSync(path.join(outDir, `view${i}.png`), Buffer.from(r.image.split(",")[1], "base64"));
  results.push({ view: v, psnr: +r.psnr.toFixed(2), coverage: +r.coverage.toFixed(3), detail: r.detail });
  console.log(`view ${i} heading ${v[0]} pitch ${v[1]} range x${v[2]}: PSNR ${r.psnr.toFixed(2)} dB, ${(r.coverage * 100).toFixed(0)}% of pixels lit`);
}
const stats = await page.evaluate(() => ({ ...CesiumSog.stats, renderer: window.webglRenderer, loadMs: window.loadMs, failures: window.tileFailures }));
const summary = {
  spzBytes: dirSize(spzDir), sogBytes: dirSize(sogDir),
  sogTilesDecoded: stats.tiles, decodeErrors: stats.errors, tileFailures: stats.failures, decodeMsTotal: Math.round(stats.decodeMs),
  decodeMsPerTile: Math.round(stats.decodeMs / Math.max(1, stats.tiles)),
  webgl: stats.renderer, views: results,
};
summary.ratio = +(summary.sogBytes / summary.spzBytes).toFixed(3);
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
await browser.close();
server.close();
