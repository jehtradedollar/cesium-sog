// SOG glTF -> SPZ glTF, so an unmodified CesiumJS can render it.

import { readGlb, writeGlb, bufferViewBytes, replaceBufferView } from "./glb.js";
import { SOG_EXT, SPZ_EXT, renameCompression, splatPrimitives } from "./extension.js";
import { unzip, decodeSog } from "./sog.js";
import { encodeSpz } from "./spz.js";

const enc = new TextEncoder();
const SOG_NAME = enc.encode(SOG_EXT);

/** Cheap test: is this a GLB whose JSON mentions the SOG extension? */
export function hasSogExtension(bytes) {
  if (bytes.byteLength < 20) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) return false;
  const len = Math.min(dv.getUint32(12, true), bytes.byteLength - 20);
  const js = bytes.subarray(20, 20 + len);
  outer: for (let i = 0; i + SOG_NAME.length <= js.length; i++) {
    for (let k = 0; k < SOG_NAME.length; k++) if (js[i + k] !== SOG_NAME[k]) continue outer;
    return true;
  }
  return false;
}

/** Largest fractional bit count (at most 12) that keeps every position in SPZ's 24-bit range. */
function fractionalBitsFor(positions) {
  let m = 0;
  for (let i = 0; i < positions.length; i++) m = Math.max(m, Math.abs(positions[i]));
  let fb = 12;
  while (fb > 0 && m * (1 << fb) >= 0x7fffff) fb--;
  return fb;
}

/**
 * Transcode a GLB that uses EXT_gaussian_splatting_compression_sog into one
 * using KHR_gaussian_splatting_compression_spz_2. Accessors are untouched:
 * both extensions describe the same attributes, only the payload differs.
 * opts: { decodeImage, inflateRaw, compress, spzVersion } (see sog.js and spz.js).
 */
export async function sogGlbToSpzGlb(bytes, opts) {
  const { json, bin } = readGlb(bytes);
  let newBin = bin;
  for (const { ext } of [...splatPrimitives(json, SOG_EXT)]) {
    const sog = bufferViewBytes(json, newBin, ext.bufferView);
    const files = await unzip(sog, opts.inflateRaw);
    const splats = await decodeSog(files, opts.decodeImage);
    const spz = encodeSpz(splats, {
      fractionalBits: fractionalBitsFor(splats.positions), compress: opts.compress, version: opts.spzVersion ?? 3,
    });
    newBin = replaceBufferView(json, newBin, ext.bufferView, spz);
  }
  renameCompression(json, SOG_EXT, SPZ_EXT);
  return writeGlb(json, newBin);
}
