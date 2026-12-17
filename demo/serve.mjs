// Local demo server.
//
//   node demo/serve.mjs --data <folder> [--port 8090] [--open]
//
// <folder> holds one sub-folder per scan, each with spz/ and/or sog/ tilesets:
//   <folder>/<scan>/spz/tileset.json
//   <folder>/<scan>/sog/tileset.json
// Opens http://localhost:<port>/demo/. Tile responses are never cached, and can
// be slowed to a chosen bandwidth (set from the page) to show download time.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { exec } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const dataDir = path.resolve(opt("--data", "demo/data"));
const port = Number(opt("--port", "8090"));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!fs.existsSync(dataDir)) { console.error("no data folder: " + dataDir); process.exit(2); }

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".glb": "model/gltf-binary", ".css": "text/css", ".png": "image/png" };

// ---- shared bandwidth limit (token bucket over all tile responses)
let mbps = 0;                      // 0 = unlimited
let tokens = 0, last = Date.now();
function take(bytes) {             // ms to wait before sending `bytes`
  if (!mbps) return 0;
  const rate = (mbps * 1e6) / 8 / 1000;   // bytes per ms
  const now = Date.now();
  tokens = Math.min(rate * 50, tokens + (now - last) * rate);
  last = now;
  tokens -= bytes;
  return tokens >= 0 ? 0 : -tokens / rate;
}
async function sendThrottled(res, file) {
  const fd = await fs.promises.open(file, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await fd.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      const wait = take(bytesRead);
      if (wait) await new Promise((r) => setTimeout(r, wait));
      if (!res.write(Buffer.from(chunk.subarray(0, bytesRead)))) await new Promise((r) => res.once("drain", r));
    }
  } finally { await fd.close(); }
  res.end();
}

function folderBytes(dir) {
  let total = 0, files = 0;
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) { total += fs.statSync(p).size; files++; }
  }
  return { bytes: total, files };
}

function listScans() {
  const scans = [];
  for (const name of fs.readdirSync(dataDir).sort()) {
    const d = path.join(dataDir, name);
    if (!fs.statSync(d).isDirectory()) continue;
    const entry = { name, formats: {} };
    for (const f of ["spz", "sog"]) {
      if (fs.existsSync(path.join(d, f, "tileset.json"))) entry.formats[f] = folderBytes(path.join(d, f));
    }
    if (Object.keys(entry.formats).length) scans.push(entry);
  }
  return scans;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const p = decodeURIComponent(u.pathname);
  if (p === "/") { res.writeHead(302, { location: "/demo/" }); res.end(); return; }
  if (p === "/api/scans") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ scans: listScans(), mbps }));
    return;
  }
  if (p === "/api/bandwidth") {
    mbps = Math.max(0, Number(u.searchParams.get("mbps")) || 0);
    console.log("bandwidth limit: " + (mbps ? mbps + " Mbit/s" : "none"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ mbps }));
    return;
  }
  const isData = p.startsWith("/data/");
  const root = isData ? dataDir : repo;
  let file = path.join(root, isData ? p.slice(6) : p);
  if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    "content-type": types[path.extname(file).toLowerCase()] || "application/octet-stream",
    "content-length": fs.statSync(file).size,
    "cache-control": "no-store",
    "timing-allow-origin": "*",
  });
  if (isData && mbps) await sendThrottled(res, file);
  else fs.createReadStream(file).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
  const url = `http://localhost:${port}/demo/`;
  console.log(`cesium-sog demo: ${url}`);
  console.log(`data: ${dataDir}`);
  for (const s of listScans()) {
    console.log(`  ${s.name}: ` + Object.entries(s.formats).map(([f, v]) => `${f} ${(v.bytes / 1e6).toFixed(1)} MB`).join(", "));
  }
  if (args.includes("--open")) {
    const cmd = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd);
  }
});
