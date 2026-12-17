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

import { SOG_EXT } from "./extension.js";
import { hasSogExtension, sogGlbToSpzGlb } from "./transcode.js";

// ------------------------------------------------------------- WebP pixels

let gl = null;

function getGl() {
  if (gl && !gl.isContextLost()) return gl;
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
  gl = canvas.getContext("webgl2", { premultipliedAlpha: false, antialias: false, depth: false });
  if (!gl) throw new Error("cesium-sog: WebGL2 is needed to read SOG images");
  return gl;
}

/**
 * Decode a lossless WebP to exact RGBA bytes. A 2D canvas would premultiply
 * alpha, which corrupts SOG data (alpha holds opacity and rotation tags), so
 * the image goes through a WebGL texture with premultiplication and colour
 * conversion off, and is read back from a framebuffer.
 */
export async function decodeWebp(bytes) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/webp" }), {
    premultiplyAlpha: "none", colorSpaceConversion: "none",
  });
  const g = getGl();
  const { width, height } = bmp;
  const tex = g.createTexture();
  g.bindTexture(g.TEXTURE_2D, tex);
  g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  g.pixelStorei(g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.NONE);
  g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
  g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, bmp);
  bmp.close?.();
  const fb = g.createFramebuffer();
  g.bindFramebuffer(g.FRAMEBUFFER, fb);
  g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
  const rgba = new Uint8Array(width * height * 4);
  g.pixelStorei(g.PACK_ALIGNMENT, 1);
  g.readPixels(0, 0, width, height, g.RGBA, g.UNSIGNED_BYTE, rgba);
  g.bindFramebuffer(g.FRAMEBUFFER, null);
  g.deleteFramebuffer(fb);
  g.deleteTexture(tex);
  return { rgba, width, height };
}

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ------------------------------------------------------------- install

const stats = { tiles: 0, sogBytes: 0, decodeMs: 0 };
const settings = { spzVersion: 3 };

/** Transcode one tile payload if it is a SOG glTF; otherwise return it unchanged. */
export async function transcodeIfSog(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer)) return arrayBuffer;
  const bytes = new Uint8Array(arrayBuffer);
  if (!hasSogExtension(bytes)) return arrayBuffer;
  const t0 = performance.now();
  const out = await sogGlbToSpzGlb(bytes, { decodeImage: decodeWebp, inflateRaw, spzVersion: settings.spzVersion });
  stats.tiles++;
  stats.sogBytes += bytes.byteLength;
  stats.decodeMs += performance.now() - t0;
  return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
    ? out.buffer : out.slice().buffer;
}

/**
 * Teach a CesiumJS build to read SOG-compressed splat tiles. Safe to call more
 * than once. Returns a stats object (tiles decoded, bytes, decode time).
 * options.spzVersion: SPZ version handed to CesiumJS (3, or 2 for builds
 * whose SPZ decoder predates version 3).
 */
export function installSogSupport(Cesium, options = {}) {
  if (options.spzVersion) settings.spzVersion = options.spzVersion;
  if (Cesium.__cesiumSog) return stats;
  Cesium.__cesiumSog = true;
  if (Cesium.Cesium3DTileset?.supportedExtensions) {
    Cesium.Cesium3DTileset.supportedExtensions[SOG_EXT] = true;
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
