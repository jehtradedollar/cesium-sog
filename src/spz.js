// SPZ (Niantic) encode and decode, plus the gzip framing it travels in.
//
// The encoder writes SPZ version 3 by default (2 on request). Version 3 stores
// rotations as "smallest three" in 32 bits; version 2's 8-bit x, y, z lose
// several degrees on a second quantisation. Values are stored exactly as given:
// no coordinate conversion is applied, which matches how CesiumJS decodes SPZ
// inside glTF (CoordinateSystem.UNSPECIFIED).
//
// Splat arrays used across this package ("splat set"):
//   count        number of splats
//   positions    Float32Array(3n)   x, y, z
//   scales       Float32Array(3n)   log scale per axis
//   rotations    Float32Array(4n)   quaternion w, x, y, z
//   opacities    Float32Array(n)    linear opacity, 0..1
//   colors       Float32Array(3n)   SH DC coefficients (f_dc_0..2)
//   sh           Float32Array(n * coefs * 3) or null: higher SH, coefficient
//                major with r, g, b interleaved (coefs = 3, 8 or 15)
//   shDegree     0..3
//   antialiased  boolean

export const SPZ_MAGIC = 0x5053474e;
const SH_COEFS = [0, 3, 8, 15];

const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/** Pack a splat set as SPZ version 2, gzip framed. */
export function encodeSpz(s, { fractionalBits = 12, compress = gzipStored, version = 3 } = {}) {
  const n = s.count;
  const shDegree = s.sh ? s.shDegree : 0;
  const coefs = SH_COEFS[shDegree];
  const rotBytes = version >= 3 ? 4 : 3;
  const size = 16 + n * (9 + 1 + 3 + 3 + rotBytes + coefs * 3);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, SPZ_MAGIC, true);
  dv.setUint32(4, version, true);
  dv.setUint32(8, n, true);
  out[12] = shDegree;
  out[13] = fractionalBits;
  out[14] = s.antialiased ? 1 : 0;
  out[15] = 0;

  let o = 16;
  const scale = 1 << fractionalBits;
  for (let i = 0; i < 3 * n; i++, o += 3) {
    const f = Math.round(s.positions[i] * scale);
    out[o] = f & 0xff;
    out[o + 1] = (f >> 8) & 0xff;
    out[o + 2] = (f >> 16) & 0xff;
  }
  for (let i = 0; i < n; i++) out[o++] = clampByte(s.opacities[i] * 255);
  for (let i = 0; i < 3 * n; i++) out[o++] = clampByte(s.colors[i] * (0.15 * 255) + 0.5 * 255);
  for (let i = 0; i < 3 * n; i++) out[o++] = clampByte((s.scales[i] + 10) * 16);
  const q = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const w = s.rotations[4 * i], x = s.rotations[4 * i + 1];
    const y = s.rotations[4 * i + 2], z = s.rotations[4 * i + 3];
    let len = Math.hypot(w, x, y, z) || 1;
    if (version < 3) {
      if (w < 0) len = -len;
      out[o++] = clampByte((x / len + 1) * 127.5);
      out[o++] = clampByte((y / len + 1) * 127.5);
      out[o++] = clampByte((z / len + 1) * 127.5);
      continue;
    }
    // smallest three, SPZ component order x, y, z, w
    q[0] = x / len; q[1] = y / len; q[2] = z / len; q[3] = w / len;
    let largest = 0;
    for (let k = 1; k < 4; k++) if (Math.abs(q[k]) > Math.abs(q[largest])) largest = k;
    const negate = q[largest] < 0;
    let comp = largest;
    for (let k = 0; k < 4; k++) {
      if (k === largest) continue;
      const negbit = (q[k] < 0) !== negate ? 1 : 0;
      const mag = Math.min(511, Math.floor(511 * (Math.abs(q[k]) / Math.SQRT1_2) + 0.5));
      comp = ((comp << 10) | (negbit << 9) | mag) >>> 0;
    }
    out[o++] = comp & 0xff; out[o++] = (comp >>> 8) & 0xff;
    out[o++] = (comp >>> 16) & 0xff; out[o++] = (comp >>> 24) & 0xff;
  }
  if (coefs) {
    // SPZ's own quantisation: 5 bits for degree 1, 4 bits above.
    const q = (v, bucket) => {
      let b = Math.round(v * 128) + 128;
      b = Math.floor((b + bucket / 2) / bucket) * bucket;
      return b < 0 ? 0 : b > 255 ? 255 : b;
    };
    for (let i = 0; i < n; i++) {
      const base = i * coefs * 3;
      for (let k = 0; k < coefs * 3; k++) out[o++] = q(s.sh[base + k], k < 9 ? 8 : 16);
    }
  }
  return compress(out);
}

/** Decode raw (already inflated) SPZ bytes, versions 2 and 3. */
export function decodeSpzRaw(raw) {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (dv.getUint32(0, true) !== SPZ_MAGIC) throw new Error("not SPZ");
  const version = dv.getUint32(4, true);
  if (version !== 2 && version !== 3) throw new Error("SPZ version " + version + " not supported");
  const n = dv.getUint32(8, true);
  const shDegree = raw[12];
  const fractionalBits = raw[13];
  const antialiased = (raw[14] & 1) === 1;
  const coefs = SH_COEFS[shDegree];
  const s = {
    count: n, shDegree, antialiased,
    positions: new Float32Array(3 * n), scales: new Float32Array(3 * n),
    rotations: new Float32Array(4 * n), opacities: new Float32Array(n),
    colors: new Float32Array(3 * n), sh: coefs ? new Float32Array(n * coefs * 3) : null,
  };
  let o = 16;
  const inv = 1 / (1 << fractionalBits);
  for (let i = 0; i < 3 * n; i++, o += 3) {
    let f = raw[o] | (raw[o + 1] << 8) | (raw[o + 2] << 16);
    if (f & 0x800000) f |= ~0xffffff;
    s.positions[i] = f * inv;
  }
  for (let i = 0; i < n; i++) s.opacities[i] = raw[o++] / 255;
  for (let i = 0; i < 3 * n; i++) s.colors[i] = (raw[o++] / 255 - 0.5) / 0.15;
  for (let i = 0; i < 3 * n; i++) s.scales[i] = raw[o++] / 16 - 10;
  for (let i = 0; i < n; i++) {
    const r = s.rotations;
    if (version === 2) {
      const x = raw[o] / 127.5 - 1, y = raw[o + 1] / 127.5 - 1, z = raw[o + 2] / 127.5 - 1;
      o += 3;
      r[4 * i] = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
      r[4 * i + 1] = x; r[4 * i + 2] = y; r[4 * i + 3] = z;
    } else {
      // smallest three: 2 bits index of the largest, then 3 x (1 sign + 9 magnitude)
      let comp = raw[o] | (raw[o + 1] << 8) | (raw[o + 2] << 16) | (raw[o + 3] << 24);
      o += 4;
      const largest = comp >>> 30;
      const q = [0, 0, 0, 0]; // x, y, z, w
      let sum = 0;
      for (let k = 3; k >= 0; k--) {
        if (k === largest) continue;
        const mag = comp & 511;
        const neg = (comp >>> 9) & 1;
        comp >>>= 10;
        const v = Math.SQRT1_2 * (mag / 511);
        q[k] = neg ? -v : v;
        sum += v * v;
      }
      q[largest] = Math.sqrt(Math.max(0, 1 - sum));
      r[4 * i] = q[3]; r[4 * i + 1] = q[0]; r[4 * i + 2] = q[1]; r[4 * i + 3] = q[2];
    }
  }
  if (coefs) for (let i = 0; i < n * coefs * 3; i++) s.sh[i] = (raw[o++] - 128) / 128;
  return s;
}

// ------------------------------------------------------------------ gzip

let crcTable = null;
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Gzip with stored (uncompressed) deflate blocks. Valid gzip that any inflater
 * reads, at almost no CPU cost: used when the SPZ never crosses the network
 * (the browser-side hand-off to CesiumJS).
 */
export function gzipStored(data) {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const out = new Uint8Array(10 + data.length + blocks * 5 + 8);
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  let o = 10;
  for (let b = 0; b < blocks; b++) {
    const start = b * 65535;
    const len = Math.min(65535, data.length - start);
    out[o++] = b === blocks - 1 ? 1 : 0;
    out[o++] = len & 0xff; out[o++] = len >> 8;
    out[o++] = ~len & 0xff; out[o++] = (~len >> 8) & 0xff;
    out.set(data.subarray(start, start + len), o);
    o += len;
  }
  const dv = new DataView(out.buffer);
  dv.setUint32(o, crc32(data), true);
  dv.setUint32(o + 4, data.length >>> 0, true);
  return out;
}
