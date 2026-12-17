// Minimal GLB (binary glTF 2.0) read and write.

const GLB_MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;

export function isGlb(bytes) {
  return bytes.byteLength >= 12 &&
    new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === GLB_MAGIC;
}

/** -> { json, bin } where bin is a Uint8Array view (or null). */
export function readGlb(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error("not a GLB");
  const total = Math.min(dv.getUint32(8, true), bytes.byteLength);
  let o = 12, json = null, bin = null;
  while (o + 8 <= total) {
    const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
    const body = bytes.subarray(o + 8, o + 8 + len);
    if (type === JSON_CHUNK) json = JSON.parse(new TextDecoder().decode(body));
    else if (type === BIN_CHUNK && !bin) bin = body;
    o += 8 + len;
  }
  if (!json) throw new Error("GLB has no JSON chunk");
  return { json, bin };
}

export function writeGlb(json, bin) {
  let js = new TextEncoder().encode(JSON.stringify(json));
  const jsPad = (4 - (js.length % 4)) % 4;
  const binLen = bin ? bin.length + ((4 - (bin.length % 4)) % 4) : 0;
  const total = 12 + 8 + js.length + jsPad + (bin ? 8 + binLen : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, js.length + jsPad, true); dv.setUint32(16, JSON_CHUNK, true);
  out.set(js, 20);
  out.fill(0x20, 20 + js.length, 20 + js.length + jsPad);
  if (bin) {
    const o = 20 + js.length + jsPad;
    dv.setUint32(o, binLen, true); dv.setUint32(o + 4, BIN_CHUNK, true);
    out.set(bin, o + 8);
  }
  return out;
}

/** Bytes of one bufferView of a GLB's embedded buffer. */
export function bufferViewBytes(json, bin, index) {
  const bv = json.bufferViews[index];
  if ((bv.buffer ?? 0) !== 0 || json.buffers[0].uri !== undefined) {
    throw new Error("only GLB-embedded buffers are supported");
  }
  const start = bv.byteOffset ?? 0;
  return bin.subarray(start, start + bv.byteLength);
}

/**
 * Replace one bufferView's bytes, rebuilding the embedded buffer so the other
 * views keep their content (re-aligned to 8 bytes). Returns the new bin.
 */
export function replaceBufferView(json, bin, index, bytes) {
  const parts = [];
  let size = 0;
  json.bufferViews.forEach((bv, i) => {
    const data = i === index ? bytes : bufferViewBytes(json, bin, i);
    size += (8 - (size % 8)) % 8;
    parts.push([size, data]);
    bv.byteOffset = size;
    bv.byteLength = data.length;
    bv.buffer = 0;
    size += data.length;
  });
  const out = new Uint8Array(size);
  for (const [o, d] of parts) out.set(d, o);
  json.buffers = [{ byteLength: size }];
  return out;
}
