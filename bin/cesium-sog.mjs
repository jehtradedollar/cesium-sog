#!/usr/bin/env node
// cesium-sog convert <in-dir|tileset.json> <out-dir> [options]
//
// Copies a Gaussian splat 3D Tiles tileset, re-encoding every glTF tile that
// uses KHR_gaussian_splatting_compression_spz_2 as
// EXT_gaussian_splatting_compression_sog. SOG encoding is done by
// @playcanvas/splat-transform. Everything else is copied unchanged.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readGlb, writeGlb, bufferViewBytes, replaceBufferView } from "../src/glb.js";
import { SOG_EXT, SPZ_EXT, GS_EXT, renameCompression, splatPrimitives } from "../src/extension.js";

const USAGE = `usage: cesium-sog convert <tileset folder or tileset.json> <out folder> [options]

options:
  --sog-version <2|3>   SOG version to write (default 3)
  --gpu <n|cpu>         device for SOG k-means (default: splat-transform's choice)
  --sh-iterations <n>   k-means iterations for the SH palette (splat-transform default)
  --force               write into a non-empty out folder`;

function parseArgs(argv) {
  const a = { positional: [], st: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--force") a.force = true;
    else if (k === "--sog-version") a.st.push("--sog-version", argv[++i]);
    else if (k === "--gpu") a.st.push("-g", argv[++i]);
    else if (k === "--sh-iterations") a.st.push("-i", argv[++i]);
    else if (k === "-h" || k === "--help") { console.log(USAGE); process.exit(0); }
    else if (k.startsWith("-")) { console.error("unknown option " + k + "\n" + USAGE); process.exit(2); }
    else a.positional.push(k);
  }
  return a;
}

function splatTransformCli() {
  const require = createRequire(import.meta.url);
  // the package exports no package.json, so walk up from its entry point
  let dir = path.dirname(require.resolve("@playcanvas/splat-transform"));
  while (!fs.existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  return path.join(dir, "bin", "cli.mjs");
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

/** Re-encode one GLB. Returns the new bytes, or null to copy it unchanged. */
function convertGlb(bytes, tmp, stArgs, cli, label) {
  const { json, bin } = readGlb(bytes);
  const prims = [...splatPrimitives(json, SPZ_EXT)];
  if (!prims.length) return null;
  for (const { prim } of prims) {
    // SOG re-orders splats, so per-splat data stored outside the SPZ blob
    // (feature IDs and the like) would no longer line up.
    for (const id of Object.values(prim.attributes ?? {})) {
      if (json.accessors[id].bufferView !== undefined) {
        console.warn(`  ${label}: has per-splat attributes outside SPZ; copied unchanged`);
        return null;
      }
    }
  }
  let newBin = bin;
  for (const { ext } of prims) {
    const spz = bufferViewBytes(json, newBin, ext.bufferView);
    const inFile = path.join(tmp, "tile.spz"), outFile = path.join(tmp, "tile.sog");
    fs.writeFileSync(inFile, spz);
    fs.rmSync(outFile, { force: true });
    execFileSync(process.execPath, [cli, "-w", "-q", ...stArgs, inFile, outFile], { stdio: ["ignore", "ignore", "inherit"] });
    newBin = replaceBufferView(json, newBin, ext.bufferView, new Uint8Array(fs.readFileSync(outFile)));
  }
  renameCompression(json, SPZ_EXT, SOG_EXT);
  json.asset = { ...json.asset, generator: (json.asset?.generator ? json.asset.generator + "; " : "") + "cesium-sog" };
  return writeGlb(json, newBin);
}

/** Point a tileset.json's glTF extension lists at the SOG extension. */
function rewriteTilesetJson(text) {
  const t = JSON.parse(text);
  const cg = t.extensions?.["3DTILES_content_gltf"];
  if (cg) for (const k of ["extensionsUsed", "extensionsRequired"]) {
    if (cg[k]) cg[k] = cg[k].map((e) => (e === SPZ_EXT ? SOG_EXT : e));
  }
  return JSON.stringify(t, null, 1);
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "convert") { console.log(USAGE); process.exit(cmd ? 2 : 0); }
  const args = parseArgs(rest);
  if (args.positional.length !== 2) { console.error(USAGE); process.exit(2); }
  let [src, dst] = args.positional;
  if (src.endsWith(".json")) src = path.dirname(src);
  src = path.resolve(src); dst = path.resolve(dst);
  if (dst.startsWith(src + path.sep) || dst === src) { console.error("out folder must be outside the input"); process.exit(2); }
  if (fs.existsSync(dst) && fs.readdirSync(dst).length && !args.force) {
    console.error(dst + " is not empty (use --force)"); process.exit(2);
  }
  const cli = splatTransformCli();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cesium-sog-"));
  let before = 0, after = 0, converted = 0;
  const files = walk(src);
  const t0 = Date.now();
  try {
    for (const file of files) {
      const rel = path.relative(src, file);
      const outPath = path.join(dst, rel);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const bytes = new Uint8Array(fs.readFileSync(file));
      let out = null;
      if (file.toLowerCase().endsWith(".glb")) {
        out = convertGlb(bytes, tmp, args.st, cli, rel);
        if (out) {
          converted++;
          before += bytes.length; after += out.length;
          console.log(`  ${rel}: ${(bytes.length / 1e6).toFixed(2)} MB -> ${(out.length / 1e6).toFixed(2)} MB`);
        }
      } else if (file.toLowerCase().endsWith(".json")) {
        try { out = new TextEncoder().encode(rewriteTilesetJson(fs.readFileSync(file, "utf8"))); } catch { out = null; }
      }
      fs.writeFileSync(outPath, out ?? bytes);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const pct = before ? (100 * after / before).toFixed(1) : "-";
  console.log(`converted ${converted} tiles in ${((Date.now() - t0) / 1000).toFixed(1)} s: ` +
    `${(before / 1e6).toFixed(2)} MB SPZ -> ${(after / 1e6).toFixed(2)} MB SOG (${pct}%)`);
}

main();
