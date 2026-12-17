// CesiumJS plugin: load 3D Tiles whose glTF content is compressed with
// EXT_gaussian_splatting_compression_sog.
//
//   import { installSogSupport } from "cesium-sog";
//   installSogSupport(Cesium);
//   const tileset = await Cesium.Cesium3DTileset.fromUrl("tiles/tileset.json");
//
// CesiumJS itself is not modified. Tile downloads go through
// Resource.prototype.fetchArrayBuffer; the plugin wraps it, and when a GLB
// carries the SOG extension it is decoded and handed to CesiumJS as the SPZ
// glTF it already reads. The download is the small SOG file; the SPZ copy only
// exists in memory (stored gzip, no compression work).

import { SOG_EXT, SPZ_EXT } from "./extension.js";
import { hasSogExtension, sogGlbToSpzGlb } from "./transcode.js";
import { decodeWebp, inflateRaw } from "./browser-io.js";

export { decodeWebp };

// ------------------------------------------------------------- install

const stats = { tiles: 0, sogBytes: 0, decodeMs: 0, errors: 0 };
const settings = {
  spzVersion: 3,
  workers: Math.max(1, Math.min(4, ((typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4) >> 1)),
};

// ------------------------------------------------------------- workers

/* global __CESIUM_SOG_WORKER__ */
let pool = null;
let nextId = 1;
const pending = new Map();

function createWorker() {
  if (typeof __CESIUM_SOG_WORKER__ !== "undefined") {
    // script-tag bundle: the worker code is inlined at build time
    const url = URL.createObjectURL(new Blob([__CESIUM_SOG_WORKER__], { type: "text/javascript" }));
    return new Worker(url);
  }
  return new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
}

function getPool() {
  if (pool !== null) return pool;
  pool = [];
  if (!settings.workers || typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return pool;
  try {
    for (let i = 0; i < settings.workers; i++) {
      const w = createWorker();
      w.busy = 0;
      w.onmessage = (e) => {
        const job = pending.get(e.data.id);
        if (!job) return;
        pending.delete(e.data.id);
        w.busy--;
        if (e.data.error) job.reject(new Error(e.data.error));
        else job.resolve(e.data.buffer);
      };
      w.onerror = (e) => { console.warn("cesium-sog: worker failed, decoding on the main thread", e.message); pool = []; };
      pool.push(w);
    }
  } catch (e) {
    console.warn("cesium-sog: no workers, decoding on the main thread", e);
    pool = [];
  }
  return pool;
}

function decodeInWorker(arrayBuffer) {
  const workers = getPool();
  if (!workers.length) return null;
  const w = workers.reduce((a, b) => (b.busy < a.busy ? b : a));
  const id = nextId++;
  w.busy++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, buffer: arrayBuffer, spzVersion: settings.spzVersion }, [arrayBuffer]);
  });
}

async function decodeOnMainThread(arrayBuffer) {
  const out = await sogGlbToSpzGlb(new Uint8Array(arrayBuffer), {
    decodeImage: decodeWebp, inflateRaw, spzVersion: settings.spzVersion,
  });
  return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out.buffer : out.slice().buffer;
}

/** Transcode one tile payload if it is a SOG glTF; otherwise return it unchanged. */
export async function transcodeIfSog(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer)) return arrayBuffer;
  if (!hasSogExtension(new Uint8Array(arrayBuffer))) return arrayBuffer;
  const t0 = performance.now();
  const size = arrayBuffer.byteLength;
  let out;
  try {
    out = await (decodeInWorker(arrayBuffer) ?? decodeOnMainThread(arrayBuffer));
  } catch (e) {
    stats.errors++;
    console.error("cesium-sog: could not decode SOG tile", e);
    throw e;
  }
  stats.tiles++;
  stats.sogBytes += size;
  stats.decodeMs += performance.now() - t0;
  return out;
}

/**
 * Teach a CesiumJS build to read SOG-compressed splat tiles. Safe to call more
 * than once. Returns a stats object (tiles decoded, bytes, decode time).
 * options.spzVersion: SPZ version handed to CesiumJS (3, or 2 for builds
 * whose SPZ decoder predates version 3).
 * options.workers: number of decode workers (0 decodes on the main thread).
 */
export function installSogSupport(Cesium, options = {}) {
  if (options.spzVersion) settings.spzVersion = options.spzVersion;
  if (options.workers !== undefined) settings.workers = options.workers;
  if (Cesium.__cesiumSog) return stats;
  Cesium.__cesiumSog = true;
  const Tileset = Cesium.Cesium3DTileset;
  if (Tileset?.supportedExtensions) Tileset.supportedExtensions[SOG_EXT] = true;
  // CesiumJS picks its splat loader from tileset.json: a tileset must require
  // KHR_gaussian_splatting and the SPZ extension. Tiles reach it as SPZ, so a
  // tileset that requires the SOG extension counts as requiring SPZ.
  const isRequired = Tileset?.prototype?.isGltfExtensionRequired;
  if (isRequired) {
    Tileset.prototype.isGltfExtensionRequired = function (name) {
      return isRequired.call(this, name) || (name === SPZ_EXT && isRequired.call(this, SOG_EXT));
    };
  }
  const proto = Cesium.Resource.prototype;
  const original = proto.fetchArrayBuffer;
  proto.fetchArrayBuffer = function (...args) {
    const promise = original.apply(this, args);
    // undefined means CesiumJS throttled the request; keep that signal.
    return promise && promise.then(transcodeIfSog);
  };
  return stats;
}

export { stats as sogStats };
