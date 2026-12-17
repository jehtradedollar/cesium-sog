// Synthetic round trip: SPZ glTF -> (cesium-sog convert) -> SOG glTF ->
// (transcoder, as the browser plugin runs it) -> SPZ glTF, then compare the
// splats with the originals. Image decoding uses splat-transform's WebP codec
// in place of the browser's.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { WebPCodec } from "@playcanvas/splat-transform";
import { encodeSpz, decodeSpzRaw, gzipStored } from "../src/spz.js";
import { readGlb, writeGlb, bufferViewBytes } from "../src/glb.js";
import { SOG_EXT, SPZ_EXT } from "../src/extension.js";
import { sogGlbToSpzGlb, hasSogExtension } from "../src/transcode.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "bin", "cesium-sog.mjs");

function synthetic(n, shDegree) {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const coefs = [0, 3, 8, 15][shDegree];
  const s = {
    count: n, shDegree, antialiased: true,
    positions: new Float32Array(3 * n), scales: new Float32Array(3 * n),
    rotations: new Float32Array(4 * n), opacities: new Float32Array(n),
    colors: new Float32Array(3 * n), sh: coefs ? new Float32Array(n * coefs * 3) : null,
  };
  for (let i = 0; i < n; i++) {
    s.positions.set([-40 + rnd() * 80, rnd() * 30, -40 + rnd() * 80], 3 * i);
    s.scales.set([-5 + rnd() * 3, -5 + rnd() * 3, -6 + rnd() * 3], 3 * i);
    s.colors.set([(rnd() - 0.5) * 3, (rnd() - 0.5) * 3, (rnd() - 0.5) * 3], 3 * i);
    const q = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
    const l = Math.hypot(...q);
    s.rotations.set(q.map((v) => v / l), 4 * i);
    s.opacities[i] = 0.05 + 0.95 * rnd();
    for (let k = 0; k < coefs * 3; k++) s.sh[i * coefs * 3 + k] = (rnd() - 0.5) * 0.5;
  }
  return s;
}

function spzGlb(spz, count, shDegree) {
  const attributes = { POSITION: 0, COLOR_0: 1, "KHR_gaussian_splatting:SCALE": 2, "KHR_gaussian_splatting:ROTATION": 3 };
  const accessors = [
    { componentType: 5126, count, type: "VEC3", min: [-40, 0, -40], max: [40, 30, 40] },
    { componentType: 5121, normalized: true, count, type: "VEC4" },
    { componentType: 5126, count, type: "VEC3" },
    { componentType: 5126, count, type: "VEC4" },
  ];
  for (let l = 1; l <= shDegree; l++) for (let m = 0; m < 2 * l + 1; m++) {
    attributes[`KHR_gaussian_splatting:SH_DEGREE_${l}_COEF_${m}`] = accessors.length;
    accessors.push({ componentType: 5126, count, type: "VEC3" });
  }
  const ext = ["KHR_gaussian_splatting", SPZ_EXT];
  return writeGlb({
    asset: { version: "2.0" }, extensionsUsed: ext, extensionsRequired: ext,
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes, mode: 0, extensions: { KHR_gaussian_splatting: {
      kernel: "ellipse", colorSpace: "srgb_rec709_display", extensions: { [SPZ_EXT]: { bufferView: 0 } } } } }] }],
    accessors, buffers: [{ byteLength: spz.length }], bufferViews: [{ buffer: 0, byteLength: spz.length }],
  }, spz);
}

/** Match splats by position (SOG re-orders them) and return worst-case errors. */
function compare(ref, out) {
  const cell = 0.02, grid = new Map();
  const key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (let i = 0; i < ref.count; i++) {
    const k = key(ref.positions[3 * i], ref.positions[3 * i + 1], ref.positions[3 * i + 2]);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  }
  const e = { matched: 0, pos: 0, scale: 0, rotDeg: 0, opacity: 0, color: 0, shMean: 0 };
  const coefs = ref.sh ? ref.sh.length / ref.count : 0;
  let shSum = 0;
  for (let j = 0; j < out.count; j++) {
    const p = [0, 1, 2].map((k) => out.positions[3 * j + k]);
    const c = p.map((v) => Math.floor(v / cell));
    let best = -1, bd = Infinity;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let d = -1; d <= 1; d++) {
      for (const i of grid.get(`${c[0] + a},${c[1] + b},${c[2] + d}`) ?? []) {
        const dd = Math.hypot(ref.positions[3 * i] - p[0], ref.positions[3 * i + 1] - p[1], ref.positions[3 * i + 2] - p[2]);
        if (dd < bd) { bd = dd; best = i; }
      }
    }
    if (best < 0) continue;
    const i = best;
    e.matched++;
    e.pos = Math.max(e.pos, bd);
    for (let k = 0; k < 3; k++) {
      e.scale = Math.max(e.scale, Math.abs(ref.scales[3 * i + k] - out.scales[3 * j + k]));
      e.color = Math.max(e.color, Math.abs(ref.colors[3 * i + k] - out.colors[3 * j + k]));
    }
    let dot = 0;
    for (let k = 0; k < 4; k++) dot += ref.rotations[4 * i + k] * out.rotations[4 * j + k];
    e.rotDeg = Math.max(e.rotDeg, (2 * Math.acos(Math.min(1, Math.abs(dot))) * 180) / Math.PI);
    e.opacity = Math.max(e.opacity, Math.abs(ref.opacities[i] - out.opacities[j]));
    for (let k = 0; k < coefs; k++) shSum += Math.abs(ref.sh[i * coefs + k] - out.sh[j * coefs + k]);
  }
  e.shMean = coefs ? shSum / (e.matched * coefs) : 0;
  return e;
}

for (const shDegree of [0, 3]) {
  for (const sogVersion of ["2", "3"]) {
    test(`SPZ -> SOG v${sogVersion} -> SPZ, SH degree ${shDegree}`, async () => {
      const n = 8000;
      const src = synthetic(n, shDegree);
      const spz = encodeSpz(src, { version: 2, compress: (b) => new Uint8Array(zlib.gzipSync(b)) });
      const ref = decodeSpzRaw(zlib.gunzipSync(spz));

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cesium-sog-test-"));
      const inDir = path.join(dir, "in"), outDir = path.join(dir, "out");
      fs.mkdirSync(path.join(inDir, "tiles"), { recursive: true });
      fs.writeFileSync(path.join(inDir, "tiles", "0.glb"), spzGlb(spz, n, shDegree));
      fs.writeFileSync(path.join(inDir, "tileset.json"), JSON.stringify({
        asset: { version: "1.1" }, geometricError: 10,
        extensions: { "3DTILES_content_gltf": { extensionsUsed: ["KHR_gaussian_splatting", SPZ_EXT], extensionsRequired: ["KHR_gaussian_splatting", SPZ_EXT] } },
        extensionsUsed: ["3DTILES_content_gltf"], extensionsRequired: ["3DTILES_content_gltf"],
        root: { boundingVolume: { box: [0, 0, 0, 50, 0, 0, 0, 50, 0, 0, 0, 50] }, geometricError: 0, content: { uri: "tiles/0.glb" } },
      }));
      execFileSync(process.execPath, [cli, "convert", inDir, outDir, "--gpu", "cpu", "--sog-version", sogVersion], { stdio: "ignore" });

      const tileset = JSON.parse(fs.readFileSync(path.join(outDir, "tileset.json"), "utf8"));
      assert.ok(tileset.extensions["3DTILES_content_gltf"].extensionsRequired.includes(SOG_EXT));
      const sogGlb = new Uint8Array(fs.readFileSync(path.join(outDir, "tiles", "0.glb")));
      assert.ok(hasSogExtension(sogGlb));
      assert.ok(sogGlb.length < spz.length, `SOG tile ${sogGlb.length} B not smaller than SPZ ${spz.length} B`);

      const codec = await WebPCodec.create();
      const back = await sogGlbToSpzGlb(sogGlb, {
        decodeImage: async (b) => codec.decodeRGBA(b),
        inflateRaw: async (b) => new Uint8Array(zlib.inflateRawSync(b)),
        compress: gzipStored,
      });
      assert.ok(!hasSogExtension(back));
      const { json, bin } = readGlb(back);
      assert.deepEqual(json.extensionsRequired, ["KHR_gaussian_splatting", SPZ_EXT]);
      const ext = json.meshes[0].primitives[0].extensions.KHR_gaussian_splatting.extensions[SPZ_EXT];
      const out = decodeSpzRaw(zlib.gunzipSync(bufferViewBytes(json, bin, ext.bufferView)));

      assert.equal(out.count, n);
      assert.equal(out.shDegree, shDegree);
      const e = compare(ref, out);
      console.log(`  v${sogVersion} SH${shDegree}: ${spz.length} B SPZ -> ${sogGlb.length} B SOG;`, JSON.stringify(e, (k, v) => (typeof v === "number" ? +v.toFixed(4) : v)));
      assert.equal(e.matched, n);
      // SOG: 16-bit grid in log space, about (|x| + 1) * span / 65535 (5 mm at 40 m)
      assert.ok(e.pos < 0.008, "position error " + e.pos);
      assert.ok(e.scale < 0.07, "scale error " + e.scale);
      assert.ok(e.rotDeg < 2.5, "rotation error " + e.rotDeg);
      assert.ok(e.opacity < 0.02, "opacity error " + e.opacity);
      assert.ok(e.color < 0.05, "colour error " + e.color);
      if (shDegree) assert.ok(e.shMean < 0.15, "SH mean error " + e.shMean);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }
}
