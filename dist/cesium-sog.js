(() => {
  // src/extension.js
  var SOG_EXT = "EXT_gaussian_splatting_compression_sog";
  var SPZ_EXT = "KHR_gaussian_splatting_compression_spz_2";
  var GS_EXT = "KHR_gaussian_splatting";
  function* splatPrimitives(json, extName) {
    for (const mesh of json.meshes ?? []) {
      for (const prim of mesh.primitives ?? []) {
        const ext = prim.extensions?.[GS_EXT]?.extensions?.[extName];
        if (ext) yield { prim, ext };
      }
    }
  }
  function renameCompression(json, from, to) {
    for (const key of ["extensionsUsed", "extensionsRequired"]) {
      if (json[key]) json[key] = json[key].map((e) => e === from ? to : e);
    }
    for (const { prim, ext } of [...splatPrimitives(json, from)]) {
      const holder = prim.extensions[GS_EXT].extensions;
      delete holder[from];
      holder[to] = ext;
    }
  }

  // src/glb.js
  var GLB_MAGIC = 1179937895;
  var JSON_CHUNK = 1313821514;
  var BIN_CHUNK = 5130562;
  function readGlb(bytes) {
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
  function writeGlb(json, bin) {
    let js = new TextEncoder().encode(JSON.stringify(json));
    const jsPad = (4 - js.length % 4) % 4;
    const binLen = bin ? bin.length + (4 - bin.length % 4) % 4 : 0;
    const total = 12 + 8 + js.length + jsPad + (bin ? 8 + binLen : 0);
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, GLB_MAGIC, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, js.length + jsPad, true);
    dv.setUint32(16, JSON_CHUNK, true);
    out.set(js, 20);
    out.fill(32, 20 + js.length, 20 + js.length + jsPad);
    if (bin) {
      const o = 20 + js.length + jsPad;
      dv.setUint32(o, binLen, true);
      dv.setUint32(o + 4, BIN_CHUNK, true);
      out.set(bin, o + 8);
    }
    return out;
  }
  function bufferViewBytes(json, bin, index) {
    const bv = json.bufferViews[index];
    if ((bv.buffer ?? 0) !== 0 || json.buffers[0].uri !== void 0) {
      throw new Error("only GLB-embedded buffers are supported");
    }
    const start = bv.byteOffset ?? 0;
    return bin.subarray(start, start + bv.byteLength);
  }
  function replaceBufferView(json, bin, index, bytes) {
    const parts = [];
    let size = 0;
    json.bufferViews.forEach((bv, i) => {
      const data = i === index ? bytes : bufferViewBytes(json, bin, i);
      size += (8 - size % 8) % 8;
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

  // src/sog.js
  var SH_REST = { 0: 0, 1: 9, 2: 24, 3: 45 };
  async function unzip(bytes, inflateRaw2) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (dv.getUint32(i, true) === 101010256) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("SOG bundle: not a zip archive");
    let entries = dv.getUint16(eocd + 10, true);
    let cd = dv.getUint32(eocd + 16, true);
    if (cd === 4294967295 || entries === 65535) {
      const loc = eocd - 20;
      if (dv.getUint32(loc, true) !== 117853008) throw new Error("SOG bundle: bad zip64");
      const z64 = Number(dv.getBigUint64(loc + 8, true));
      entries = Number(dv.getBigUint64(z64 + 32, true));
      cd = Number(dv.getBigUint64(z64 + 48, true));
    }
    const files = /* @__PURE__ */ new Map();
    const dec = new TextDecoder();
    for (let e = 0; e < entries; e++) {
      if (dv.getUint32(cd, true) !== 33639248) throw new Error("SOG bundle: bad central directory");
      const method = dv.getUint16(cd + 10, true);
      let csize = dv.getUint32(cd + 20, true);
      const nameLen = dv.getUint16(cd + 28, true);
      const extraLen = dv.getUint16(cd + 30, true);
      const commentLen = dv.getUint16(cd + 32, true);
      let local = dv.getUint32(cd + 42, true);
      const name = dec.decode(bytes.subarray(cd + 46, cd + 46 + nameLen));
      let x = cd + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
        if (id === 1) {
          let p = x + 4;
          if (dv.getUint32(cd + 24, true) === 4294967295) p += 8;
          if (csize === 4294967295) {
            csize = Number(dv.getBigUint64(p, true));
            p += 8;
          }
          if (local === 4294967295) local = Number(dv.getBigUint64(p, true));
        }
        x += 4 + len;
      }
      const lName = dv.getUint16(local + 26, true), lExtra = dv.getUint16(local + 28, true);
      const start = local + 30 + lName + lExtra;
      const data = bytes.subarray(start, start + csize);
      if (method === 0) files.set(name, data);
      else if (method === 8) {
        if (!inflateRaw2) throw new Error("SOG bundle: deflated entry needs inflateRaw");
        files.set(name, await inflateRaw2(data));
      } else throw new Error("SOG bundle: zip method " + method + " not supported");
      cd += 46 + nameLen + extraLen + commentLen;
    }
    return files;
  }
  var invLog = (v) => {
    const e = Math.exp(Math.abs(v)) - 1;
    return v < 0 ? -e : e;
  };
  var QUAT_IDX = [1, 2, 3, 0, 2, 3, 0, 1, 3, 0, 1, 2];
  async function decodeSog(files, decodeImage) {
    const metaBytes = files.get("meta.json");
    if (!metaBytes) throw new Error("SOG: meta.json missing");
    const meta = JSON.parse(new TextDecoder().decode(metaBytes));
    const version = meta.version;
    if (version !== 2 && version !== 3) throw new Error("SOG version " + version + " not supported");
    const v3 = version === 3;
    const n = meta.count;
    const image = async (name) => {
      const b = files.get(name);
      if (!b) throw new Error("SOG: " + name + " missing");
      const img = await decodeImage(b);
      return img;
    };
    const need = (img, what) => {
      if (img.width * img.height < n) throw new Error("SOG: " + what + " texture too small");
      return img.rgba;
    };
    const [loImg, hiImg, qImg, sImg, cImg] = await Promise.all([
      image(meta.means.files[0]),
      image(meta.means.files[1]),
      image(meta.quats.files[0]),
      image(meta.scales.files[0]),
      image(meta.sh0.files[0])
    ]);
    const lo = need(loImg, "means"), hi = need(hiImg, "means"), q = need(qImg, "quats");
    const sl = need(sImg, "scales"), c0 = need(cImg, "sh0");
    const bands = meta.shN && meta.shN.bands in SH_REST ? meta.shN.bands : 0;
    if (meta.shN && meta.shN.bands > 3) throw new Error("SOG: SH degree 4 not supported by CesiumJS");
    const coefs = SH_REST[bands] / 3;
    const s = {
      count: n,
      shDegree: bands,
      antialiased: meta.model === "antialiased",
      positions: new Float32Array(3 * n),
      scales: new Float32Array(3 * n),
      rotations: new Float32Array(4 * n),
      opacities: new Float32Array(n),
      colors: new Float32Array(3 * n),
      sh: coefs ? new Float32Array(n * coefs * 3) : null
    };
    const { mins, maxs } = meta.means;
    const span = [0, 1, 2].map((k) => maxs[k] - mins[k] || 1);
    const sCode = Float32Array.from(meta.scales.codebook);
    const cCode = Float32Array.from(meta.sh0.codebook);
    const oCode = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      oCode[i] = v3 ? Math.min(1, (i / 204) ** 2) : i / 255;
    }
    const P = s.positions, R = s.rotations, S = s.scales, O = s.opacities, C = s.colors;
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      for (let k = 0; k < 3; k++) {
        const v = lo[p + k] | hi[p + k] << 8;
        P[3 * i + k] = invLog(mins[k] + span[k] * (v / 65535));
      }
      const r = 4 * i;
      if (v3) {
        const px = (q[p] - 128) / 127, py = (q[p + 1] - 128) / 127, pz = (q[p + 2] - 128) / 127;
        const len = Math.sqrt(px * px + py * py + pz * pz);
        const t = Math.PI / 2 * len;
        const k = len > 1e-12 ? Math.sin(t) / len : Math.PI / 2;
        R[r] = Math.cos(t);
        R[r + 1] = px * k;
        R[r + 2] = py * k;
        R[r + 3] = pz * k;
      } else {
        const tag = q[p + 3];
        if (tag < 252) {
          R[r] = 1;
          R[r + 1] = 0;
          R[r + 2] = 0;
          R[r + 3] = 0;
        } else {
          const m = tag - 252;
          const a = (q[p] / 255 * 2 - 1) / Math.SQRT2;
          const b = (q[p + 1] / 255 * 2 - 1) / Math.SQRT2;
          const c = (q[p + 2] / 255 * 2 - 1) / Math.SQRT2;
          R[r] = 0;
          R[r + 1] = 0;
          R[r + 2] = 0;
          R[r + 3] = 0;
          R[r + QUAT_IDX[3 * m]] = a;
          R[r + QUAT_IDX[3 * m + 1]] = b;
          R[r + QUAT_IDX[3 * m + 2]] = c;
          R[r + m] = Math.sqrt(Math.max(0, 1 - a * a - b * b - c * c));
        }
      }
      S[3 * i] = sCode[sl[p]];
      S[3 * i + 1] = sCode[sl[p + 1]];
      S[3 * i + 2] = sCode[sl[p + 2]];
      C[3 * i] = cCode[c0[p]];
      C[3 * i + 1] = cCode[c0[p + 1]];
      C[3 * i + 2] = cCode[c0[p + 2]];
      O[i] = oCode[c0[p + 3]];
    }
    if (coefs) {
      const [cenImg, labImg] = await Promise.all([image(meta.shN.files[0]), image(meta.shN.files[1])]);
      const cen = cenImg.rgba, cW = cenImg.width, cH = cenImg.height;
      const lab = need(labImg, "shN labels");
      if (cW !== 64 * coefs) throw new Error("SOG: shN centroids width does not match its bands");
      const code = Float32Array.from(meta.shN.codebook);
      const palette = meta.shN.count;
      const SH = s.sh;
      for (let i = 0; i < n; i++) {
        const p = i * 4;
        const label = lab[p] | lab[p + 1] << 8 | (v3 ? lab[p + 2] << 16 : 0);
        const out = i * coefs * 3;
        if (label >= palette) continue;
        const cy = Math.floor(label / 64), cx0 = label % 64 * coefs;
        for (let j = 0; j < coefs; j++) {
          const cx = cx0 + j;
          if (cy >= cH || cx >= cW) continue;
          const t = (cy * cW + cx) * 4;
          SH[out + 3 * j] = code[cen[t]] ?? 0;
          SH[out + 3 * j + 1] = code[cen[t + 1]] ?? 0;
          SH[out + 3 * j + 2] = code[cen[t + 2]] ?? 0;
        }
      }
    }
    return s;
  }

  // src/spz.js
  var SPZ_MAGIC = 1347635022;
  var SH_COEFS = [0, 3, 8, 15];
  var clampByte = (v) => v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  function encodeSpz(s, { fractionalBits = 12, compress = gzipStored, version = 3 } = {}) {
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
      out[o] = f & 255;
      out[o + 1] = f >> 8 & 255;
      out[o + 2] = f >> 16 & 255;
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
      q[0] = x / len;
      q[1] = y / len;
      q[2] = z / len;
      q[3] = w / len;
      let largest = 0;
      for (let k = 1; k < 4; k++) if (Math.abs(q[k]) > Math.abs(q[largest])) largest = k;
      const negate = q[largest] < 0;
      let comp = largest;
      for (let k = 0; k < 4; k++) {
        if (k === largest) continue;
        const negbit = q[k] < 0 !== negate ? 1 : 0;
        const mag = Math.min(511, Math.floor(511 * (Math.abs(q[k]) / Math.SQRT1_2) + 0.5));
        comp = (comp << 10 | negbit << 9 | mag) >>> 0;
      }
      out[o++] = comp & 255;
      out[o++] = comp >>> 8 & 255;
      out[o++] = comp >>> 16 & 255;
      out[o++] = comp >>> 24 & 255;
    }
    if (coefs) {
      const q2 = (v, bucket) => {
        let b = Math.round(v * 128) + 128;
        b = Math.floor((b + bucket / 2) / bucket) * bucket;
        return b < 0 ? 0 : b > 255 ? 255 : b;
      };
      for (let i = 0; i < n; i++) {
        const base = i * coefs * 3;
        for (let k = 0; k < coefs * 3; k++) out[o++] = q2(s.sh[base + k], k < 9 ? 8 : 16);
      }
    }
    return compress(out);
  }
  var crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c2 = n;
        for (let k = 0; k < 8; k++) c2 = c2 & 1 ? 3988292384 ^ c2 >>> 1 : c2 >>> 1;
        crcTable[n] = c2 >>> 0;
      }
    }
    let c = 4294967295;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ c >>> 8;
    return (c ^ 4294967295) >>> 0;
  }
  function gzipStored(data) {
    const blocks = Math.max(1, Math.ceil(data.length / 65535));
    const out = new Uint8Array(10 + data.length + blocks * 5 + 8);
    out.set([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);
    let o = 10;
    for (let b = 0; b < blocks; b++) {
      const start = b * 65535;
      const len = Math.min(65535, data.length - start);
      out[o++] = b === blocks - 1 ? 1 : 0;
      out[o++] = len & 255;
      out[o++] = len >> 8;
      out[o++] = ~len & 255;
      out[o++] = ~len >> 8 & 255;
      out.set(data.subarray(start, start + len), o);
      o += len;
    }
    const dv = new DataView(out.buffer);
    dv.setUint32(o, crc32(data), true);
    dv.setUint32(o + 4, data.length >>> 0, true);
    return out;
  }

  // src/transcode.js
  var enc = new TextEncoder();
  var SOG_NAME = enc.encode(SOG_EXT);
  function hasSogExtension(bytes) {
    if (bytes.byteLength < 20) return false;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== 1179937895) return false;
    const len = Math.min(dv.getUint32(12, true), bytes.byteLength - 20);
    const js = bytes.subarray(20, 20 + len);
    outer: for (let i = 0; i + SOG_NAME.length <= js.length; i++) {
      for (let k = 0; k < SOG_NAME.length; k++) if (js[i + k] !== SOG_NAME[k]) continue outer;
      return true;
    }
    return false;
  }
  function fractionalBitsFor(positions) {
    let m = 0;
    for (let i = 0; i < positions.length; i++) m = Math.max(m, Math.abs(positions[i]));
    let fb = 12;
    while (fb > 0 && m * (1 << fb) >= 8388607) fb--;
    return fb;
  }
  async function sogGlbToSpzGlb(bytes, opts) {
    const { json, bin } = readGlb(bytes);
    let newBin = bin;
    for (const { ext } of [...splatPrimitives(json, SOG_EXT)]) {
      const sog = bufferViewBytes(json, newBin, ext.bufferView);
      const files = await unzip(sog, opts.inflateRaw);
      const splats = await decodeSog(files, opts.decodeImage);
      const spz = encodeSpz(splats, {
        fractionalBits: fractionalBitsFor(splats.positions),
        compress: opts.compress,
        version: opts.spzVersion ?? 3
      });
      newBin = replaceBufferView(json, newBin, ext.bufferView, spz);
    }
    renameCompression(json, SOG_EXT, SPZ_EXT);
    return writeGlb(json, newBin);
  }

  // src/browser-io.js
  var gl = null;
  function getGl() {
    if (gl && !gl.isContextLost()) return gl;
    const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
    gl = canvas.getContext("webgl2", { premultipliedAlpha: false, antialias: false, depth: false });
    if (!gl) throw new Error("cesium-sog: WebGL2 is needed to read SOG images");
    return gl;
  }
  async function decodeWebp(bytes) {
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/webp" }), {
      premultiplyAlpha: "none",
      colorSpaceConversion: "none"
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

  // src/cesium-sog.js
  var import_meta = {};
  var stats = { tiles: 0, sogBytes: 0, decodeMs: 0, errors: 0 };
  var settings = {
    spzVersion: 3,
    workers: Math.max(1, Math.min(4, (typeof navigator !== "undefined" && navigator.hardwareConcurrency || 4) >> 1))
  };
  var pool = null;
  var nextId = 1;
  var pending = /* @__PURE__ */ new Map();
  function createWorker() {
    if (true) {
      const url = URL.createObjectURL(new Blob(['(() => {\n  // src/glb.js\n  var GLB_MAGIC = 1179937895;\n  var JSON_CHUNK = 1313821514;\n  var BIN_CHUNK = 5130562;\n  function readGlb(bytes) {\n    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);\n    if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error("not a GLB");\n    const total = Math.min(dv.getUint32(8, true), bytes.byteLength);\n    let o = 12, json = null, bin = null;\n    while (o + 8 <= total) {\n      const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);\n      const body = bytes.subarray(o + 8, o + 8 + len);\n      if (type === JSON_CHUNK) json = JSON.parse(new TextDecoder().decode(body));\n      else if (type === BIN_CHUNK && !bin) bin = body;\n      o += 8 + len;\n    }\n    if (!json) throw new Error("GLB has no JSON chunk");\n    return { json, bin };\n  }\n  function writeGlb(json, bin) {\n    let js = new TextEncoder().encode(JSON.stringify(json));\n    const jsPad = (4 - js.length % 4) % 4;\n    const binLen = bin ? bin.length + (4 - bin.length % 4) % 4 : 0;\n    const total = 12 + 8 + js.length + jsPad + (bin ? 8 + binLen : 0);\n    const out = new Uint8Array(total);\n    const dv = new DataView(out.buffer);\n    dv.setUint32(0, GLB_MAGIC, true);\n    dv.setUint32(4, 2, true);\n    dv.setUint32(8, total, true);\n    dv.setUint32(12, js.length + jsPad, true);\n    dv.setUint32(16, JSON_CHUNK, true);\n    out.set(js, 20);\n    out.fill(32, 20 + js.length, 20 + js.length + jsPad);\n    if (bin) {\n      const o = 20 + js.length + jsPad;\n      dv.setUint32(o, binLen, true);\n      dv.setUint32(o + 4, BIN_CHUNK, true);\n      out.set(bin, o + 8);\n    }\n    return out;\n  }\n  function bufferViewBytes(json, bin, index) {\n    const bv = json.bufferViews[index];\n    if ((bv.buffer ?? 0) !== 0 || json.buffers[0].uri !== void 0) {\n      throw new Error("only GLB-embedded buffers are supported");\n    }\n    const start = bv.byteOffset ?? 0;\n    return bin.subarray(start, start + bv.byteLength);\n  }\n  function replaceBufferView(json, bin, index, bytes) {\n    const parts = [];\n    let size = 0;\n    json.bufferViews.forEach((bv, i) => {\n      const data = i === index ? bytes : bufferViewBytes(json, bin, i);\n      size += (8 - size % 8) % 8;\n      parts.push([size, data]);\n      bv.byteOffset = size;\n      bv.byteLength = data.length;\n      bv.buffer = 0;\n      size += data.length;\n    });\n    const out = new Uint8Array(size);\n    for (const [o, d] of parts) out.set(d, o);\n    json.buffers = [{ byteLength: size }];\n    return out;\n  }\n\n  // src/extension.js\n  var SOG_EXT = "EXT_gaussian_splatting_compression_sog";\n  var SPZ_EXT = "KHR_gaussian_splatting_compression_spz_2";\n  var GS_EXT = "KHR_gaussian_splatting";\n  function* splatPrimitives(json, extName) {\n    for (const mesh of json.meshes ?? []) {\n      for (const prim of mesh.primitives ?? []) {\n        const ext = prim.extensions?.[GS_EXT]?.extensions?.[extName];\n        if (ext) yield { prim, ext };\n      }\n    }\n  }\n  function renameCompression(json, from, to) {\n    for (const key of ["extensionsUsed", "extensionsRequired"]) {\n      if (json[key]) json[key] = json[key].map((e) => e === from ? to : e);\n    }\n    for (const { prim, ext } of [...splatPrimitives(json, from)]) {\n      const holder = prim.extensions[GS_EXT].extensions;\n      delete holder[from];\n      holder[to] = ext;\n    }\n  }\n\n  // src/sog.js\n  var SH_REST = { 0: 0, 1: 9, 2: 24, 3: 45 };\n  async function unzip(bytes, inflateRaw2) {\n    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);\n    let eocd = -1;\n    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {\n      if (dv.getUint32(i, true) === 101010256) {\n        eocd = i;\n        break;\n      }\n    }\n    if (eocd < 0) throw new Error("SOG bundle: not a zip archive");\n    let entries = dv.getUint16(eocd + 10, true);\n    let cd = dv.getUint32(eocd + 16, true);\n    if (cd === 4294967295 || entries === 65535) {\n      const loc = eocd - 20;\n      if (dv.getUint32(loc, true) !== 117853008) throw new Error("SOG bundle: bad zip64");\n      const z64 = Number(dv.getBigUint64(loc + 8, true));\n      entries = Number(dv.getBigUint64(z64 + 32, true));\n      cd = Number(dv.getBigUint64(z64 + 48, true));\n    }\n    const files = /* @__PURE__ */ new Map();\n    const dec = new TextDecoder();\n    for (let e = 0; e < entries; e++) {\n      if (dv.getUint32(cd, true) !== 33639248) throw new Error("SOG bundle: bad central directory");\n      const method = dv.getUint16(cd + 10, true);\n      let csize = dv.getUint32(cd + 20, true);\n      const nameLen = dv.getUint16(cd + 28, true);\n      const extraLen = dv.getUint16(cd + 30, true);\n      const commentLen = dv.getUint16(cd + 32, true);\n      let local = dv.getUint32(cd + 42, true);\n      const name = dec.decode(bytes.subarray(cd + 46, cd + 46 + nameLen));\n      let x = cd + 46 + nameLen;\n      const xEnd = x + extraLen;\n      while (x + 4 <= xEnd) {\n        const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);\n        if (id === 1) {\n          let p = x + 4;\n          if (dv.getUint32(cd + 24, true) === 4294967295) p += 8;\n          if (csize === 4294967295) {\n            csize = Number(dv.getBigUint64(p, true));\n            p += 8;\n          }\n          if (local === 4294967295) local = Number(dv.getBigUint64(p, true));\n        }\n        x += 4 + len;\n      }\n      const lName = dv.getUint16(local + 26, true), lExtra = dv.getUint16(local + 28, true);\n      const start = local + 30 + lName + lExtra;\n      const data = bytes.subarray(start, start + csize);\n      if (method === 0) files.set(name, data);\n      else if (method === 8) {\n        if (!inflateRaw2) throw new Error("SOG bundle: deflated entry needs inflateRaw");\n        files.set(name, await inflateRaw2(data));\n      } else throw new Error("SOG bundle: zip method " + method + " not supported");\n      cd += 46 + nameLen + extraLen + commentLen;\n    }\n    return files;\n  }\n  var invLog = (v) => {\n    const e = Math.exp(Math.abs(v)) - 1;\n    return v < 0 ? -e : e;\n  };\n  var QUAT_IDX = [1, 2, 3, 0, 2, 3, 0, 1, 3, 0, 1, 2];\n  async function decodeSog(files, decodeImage) {\n    const metaBytes = files.get("meta.json");\n    if (!metaBytes) throw new Error("SOG: meta.json missing");\n    const meta = JSON.parse(new TextDecoder().decode(metaBytes));\n    const version = meta.version;\n    if (version !== 2 && version !== 3) throw new Error("SOG version " + version + " not supported");\n    const v3 = version === 3;\n    const n = meta.count;\n    const image = async (name) => {\n      const b = files.get(name);\n      if (!b) throw new Error("SOG: " + name + " missing");\n      const img = await decodeImage(b);\n      return img;\n    };\n    const need = (img, what) => {\n      if (img.width * img.height < n) throw new Error("SOG: " + what + " texture too small");\n      return img.rgba;\n    };\n    const [loImg, hiImg, qImg, sImg, cImg] = await Promise.all([\n      image(meta.means.files[0]),\n      image(meta.means.files[1]),\n      image(meta.quats.files[0]),\n      image(meta.scales.files[0]),\n      image(meta.sh0.files[0])\n    ]);\n    const lo = need(loImg, "means"), hi = need(hiImg, "means"), q = need(qImg, "quats");\n    const sl = need(sImg, "scales"), c0 = need(cImg, "sh0");\n    const bands = meta.shN && meta.shN.bands in SH_REST ? meta.shN.bands : 0;\n    if (meta.shN && meta.shN.bands > 3) throw new Error("SOG: SH degree 4 not supported by CesiumJS");\n    const coefs = SH_REST[bands] / 3;\n    const s = {\n      count: n,\n      shDegree: bands,\n      antialiased: meta.model === "antialiased",\n      positions: new Float32Array(3 * n),\n      scales: new Float32Array(3 * n),\n      rotations: new Float32Array(4 * n),\n      opacities: new Float32Array(n),\n      colors: new Float32Array(3 * n),\n      sh: coefs ? new Float32Array(n * coefs * 3) : null\n    };\n    const { mins, maxs } = meta.means;\n    const span = [0, 1, 2].map((k) => maxs[k] - mins[k] || 1);\n    const sCode = Float32Array.from(meta.scales.codebook);\n    const cCode = Float32Array.from(meta.sh0.codebook);\n    const oCode = new Float32Array(256);\n    for (let i = 0; i < 256; i++) {\n      oCode[i] = v3 ? Math.min(1, (i / 204) ** 2) : i / 255;\n    }\n    const P = s.positions, R = s.rotations, S = s.scales, O = s.opacities, C = s.colors;\n    for (let i = 0; i < n; i++) {\n      const p = i * 4;\n      for (let k = 0; k < 3; k++) {\n        const v = lo[p + k] | hi[p + k] << 8;\n        P[3 * i + k] = invLog(mins[k] + span[k] * (v / 65535));\n      }\n      const r = 4 * i;\n      if (v3) {\n        const px = (q[p] - 128) / 127, py = (q[p + 1] - 128) / 127, pz = (q[p + 2] - 128) / 127;\n        const len = Math.sqrt(px * px + py * py + pz * pz);\n        const t = Math.PI / 2 * len;\n        const k = len > 1e-12 ? Math.sin(t) / len : Math.PI / 2;\n        R[r] = Math.cos(t);\n        R[r + 1] = px * k;\n        R[r + 2] = py * k;\n        R[r + 3] = pz * k;\n      } else {\n        const tag = q[p + 3];\n        if (tag < 252) {\n          R[r] = 1;\n          R[r + 1] = 0;\n          R[r + 2] = 0;\n          R[r + 3] = 0;\n        } else {\n          const m = tag - 252;\n          const a = (q[p] / 255 * 2 - 1) / Math.SQRT2;\n          const b = (q[p + 1] / 255 * 2 - 1) / Math.SQRT2;\n          const c = (q[p + 2] / 255 * 2 - 1) / Math.SQRT2;\n          R[r] = 0;\n          R[r + 1] = 0;\n          R[r + 2] = 0;\n          R[r + 3] = 0;\n          R[r + QUAT_IDX[3 * m]] = a;\n          R[r + QUAT_IDX[3 * m + 1]] = b;\n          R[r + QUAT_IDX[3 * m + 2]] = c;\n          R[r + m] = Math.sqrt(Math.max(0, 1 - a * a - b * b - c * c));\n        }\n      }\n      S[3 * i] = sCode[sl[p]];\n      S[3 * i + 1] = sCode[sl[p + 1]];\n      S[3 * i + 2] = sCode[sl[p + 2]];\n      C[3 * i] = cCode[c0[p]];\n      C[3 * i + 1] = cCode[c0[p + 1]];\n      C[3 * i + 2] = cCode[c0[p + 2]];\n      O[i] = oCode[c0[p + 3]];\n    }\n    if (coefs) {\n      const [cenImg, labImg] = await Promise.all([image(meta.shN.files[0]), image(meta.shN.files[1])]);\n      const cen = cenImg.rgba, cW = cenImg.width, cH = cenImg.height;\n      const lab = need(labImg, "shN labels");\n      if (cW !== 64 * coefs) throw new Error("SOG: shN centroids width does not match its bands");\n      const code = Float32Array.from(meta.shN.codebook);\n      const palette = meta.shN.count;\n      const SH = s.sh;\n      for (let i = 0; i < n; i++) {\n        const p = i * 4;\n        const label = lab[p] | lab[p + 1] << 8 | (v3 ? lab[p + 2] << 16 : 0);\n        const out = i * coefs * 3;\n        if (label >= palette) continue;\n        const cy = Math.floor(label / 64), cx0 = label % 64 * coefs;\n        for (let j = 0; j < coefs; j++) {\n          const cx = cx0 + j;\n          if (cy >= cH || cx >= cW) continue;\n          const t = (cy * cW + cx) * 4;\n          SH[out + 3 * j] = code[cen[t]] ?? 0;\n          SH[out + 3 * j + 1] = code[cen[t + 1]] ?? 0;\n          SH[out + 3 * j + 2] = code[cen[t + 2]] ?? 0;\n        }\n      }\n    }\n    return s;\n  }\n\n  // src/spz.js\n  var SPZ_MAGIC = 1347635022;\n  var SH_COEFS = [0, 3, 8, 15];\n  var clampByte = (v) => v < 0 ? 0 : v > 255 ? 255 : Math.round(v);\n  function encodeSpz(s, { fractionalBits = 12, compress = gzipStored, version = 3 } = {}) {\n    const n = s.count;\n    const shDegree = s.sh ? s.shDegree : 0;\n    const coefs = SH_COEFS[shDegree];\n    const rotBytes = version >= 3 ? 4 : 3;\n    const size = 16 + n * (9 + 1 + 3 + 3 + rotBytes + coefs * 3);\n    const out = new Uint8Array(size);\n    const dv = new DataView(out.buffer);\n    dv.setUint32(0, SPZ_MAGIC, true);\n    dv.setUint32(4, version, true);\n    dv.setUint32(8, n, true);\n    out[12] = shDegree;\n    out[13] = fractionalBits;\n    out[14] = s.antialiased ? 1 : 0;\n    out[15] = 0;\n    let o = 16;\n    const scale = 1 << fractionalBits;\n    for (let i = 0; i < 3 * n; i++, o += 3) {\n      const f = Math.round(s.positions[i] * scale);\n      out[o] = f & 255;\n      out[o + 1] = f >> 8 & 255;\n      out[o + 2] = f >> 16 & 255;\n    }\n    for (let i = 0; i < n; i++) out[o++] = clampByte(s.opacities[i] * 255);\n    for (let i = 0; i < 3 * n; i++) out[o++] = clampByte(s.colors[i] * (0.15 * 255) + 0.5 * 255);\n    for (let i = 0; i < 3 * n; i++) out[o++] = clampByte((s.scales[i] + 10) * 16);\n    const q = [0, 0, 0, 0];\n    for (let i = 0; i < n; i++) {\n      const w = s.rotations[4 * i], x = s.rotations[4 * i + 1];\n      const y = s.rotations[4 * i + 2], z = s.rotations[4 * i + 3];\n      let len = Math.hypot(w, x, y, z) || 1;\n      if (version < 3) {\n        if (w < 0) len = -len;\n        out[o++] = clampByte((x / len + 1) * 127.5);\n        out[o++] = clampByte((y / len + 1) * 127.5);\n        out[o++] = clampByte((z / len + 1) * 127.5);\n        continue;\n      }\n      q[0] = x / len;\n      q[1] = y / len;\n      q[2] = z / len;\n      q[3] = w / len;\n      let largest = 0;\n      for (let k = 1; k < 4; k++) if (Math.abs(q[k]) > Math.abs(q[largest])) largest = k;\n      const negate = q[largest] < 0;\n      let comp = largest;\n      for (let k = 0; k < 4; k++) {\n        if (k === largest) continue;\n        const negbit = q[k] < 0 !== negate ? 1 : 0;\n        const mag = Math.min(511, Math.floor(511 * (Math.abs(q[k]) / Math.SQRT1_2) + 0.5));\n        comp = (comp << 10 | negbit << 9 | mag) >>> 0;\n      }\n      out[o++] = comp & 255;\n      out[o++] = comp >>> 8 & 255;\n      out[o++] = comp >>> 16 & 255;\n      out[o++] = comp >>> 24 & 255;\n    }\n    if (coefs) {\n      const q2 = (v, bucket) => {\n        let b = Math.round(v * 128) + 128;\n        b = Math.floor((b + bucket / 2) / bucket) * bucket;\n        return b < 0 ? 0 : b > 255 ? 255 : b;\n      };\n      for (let i = 0; i < n; i++) {\n        const base = i * coefs * 3;\n        for (let k = 0; k < coefs * 3; k++) out[o++] = q2(s.sh[base + k], k < 9 ? 8 : 16);\n      }\n    }\n    return compress(out);\n  }\n  var crcTable = null;\n  function crc32(bytes) {\n    if (!crcTable) {\n      crcTable = new Uint32Array(256);\n      for (let n = 0; n < 256; n++) {\n        let c2 = n;\n        for (let k = 0; k < 8; k++) c2 = c2 & 1 ? 3988292384 ^ c2 >>> 1 : c2 >>> 1;\n        crcTable[n] = c2 >>> 0;\n      }\n    }\n    let c = 4294967295;\n    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ c >>> 8;\n    return (c ^ 4294967295) >>> 0;\n  }\n  function gzipStored(data) {\n    const blocks = Math.max(1, Math.ceil(data.length / 65535));\n    const out = new Uint8Array(10 + data.length + blocks * 5 + 8);\n    out.set([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);\n    let o = 10;\n    for (let b = 0; b < blocks; b++) {\n      const start = b * 65535;\n      const len = Math.min(65535, data.length - start);\n      out[o++] = b === blocks - 1 ? 1 : 0;\n      out[o++] = len & 255;\n      out[o++] = len >> 8;\n      out[o++] = ~len & 255;\n      out[o++] = ~len >> 8 & 255;\n      out.set(data.subarray(start, start + len), o);\n      o += len;\n    }\n    const dv = new DataView(out.buffer);\n    dv.setUint32(o, crc32(data), true);\n    dv.setUint32(o + 4, data.length >>> 0, true);\n    return out;\n  }\n\n  // src/transcode.js\n  var enc = new TextEncoder();\n  var SOG_NAME = enc.encode(SOG_EXT);\n  function fractionalBitsFor(positions) {\n    let m = 0;\n    for (let i = 0; i < positions.length; i++) m = Math.max(m, Math.abs(positions[i]));\n    let fb = 12;\n    while (fb > 0 && m * (1 << fb) >= 8388607) fb--;\n    return fb;\n  }\n  async function sogGlbToSpzGlb(bytes, opts) {\n    const { json, bin } = readGlb(bytes);\n    let newBin = bin;\n    for (const { ext } of [...splatPrimitives(json, SOG_EXT)]) {\n      const sog = bufferViewBytes(json, newBin, ext.bufferView);\n      const files = await unzip(sog, opts.inflateRaw);\n      const splats = await decodeSog(files, opts.decodeImage);\n      const spz = encodeSpz(splats, {\n        fractionalBits: fractionalBitsFor(splats.positions),\n        compress: opts.compress,\n        version: opts.spzVersion ?? 3\n      });\n      newBin = replaceBufferView(json, newBin, ext.bufferView, spz);\n    }\n    renameCompression(json, SOG_EXT, SPZ_EXT);\n    return writeGlb(json, newBin);\n  }\n\n  // src/browser-io.js\n  var gl = null;\n  function getGl() {\n    if (gl && !gl.isContextLost()) return gl;\n    const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");\n    gl = canvas.getContext("webgl2", { premultipliedAlpha: false, antialias: false, depth: false });\n    if (!gl) throw new Error("cesium-sog: WebGL2 is needed to read SOG images");\n    return gl;\n  }\n  async function decodeWebp(bytes) {\n    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/webp" }), {\n      premultiplyAlpha: "none",\n      colorSpaceConversion: "none"\n    });\n    const g = getGl();\n    const { width, height } = bmp;\n    const tex = g.createTexture();\n    g.bindTexture(g.TEXTURE_2D, tex);\n    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);\n    g.pixelStorei(g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.NONE);\n    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);\n    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, bmp);\n    bmp.close?.();\n    const fb = g.createFramebuffer();\n    g.bindFramebuffer(g.FRAMEBUFFER, fb);\n    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);\n    const rgba = new Uint8Array(width * height * 4);\n    g.pixelStorei(g.PACK_ALIGNMENT, 1);\n    g.readPixels(0, 0, width, height, g.RGBA, g.UNSIGNED_BYTE, rgba);\n    g.bindFramebuffer(g.FRAMEBUFFER, null);\n    g.deleteFramebuffer(fb);\n    g.deleteTexture(tex);\n    return { rgba, width, height };\n  }\n  async function inflateRaw(bytes) {\n    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));\n    return new Uint8Array(await new Response(stream).arrayBuffer());\n  }\n\n  // src/worker.js\n  self.onmessage = async (e) => {\n    const { id, buffer, spzVersion } = e.data;\n    try {\n      const out = await sogGlbToSpzGlb(new Uint8Array(buffer), { decodeImage: decodeWebp, inflateRaw, spzVersion });\n      const ab = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out.buffer : out.slice().buffer;\n      self.postMessage({ id, buffer: ab }, [ab]);\n    } catch (err) {\n      self.postMessage({ id, error: String(err && err.stack || err) });\n    }\n  };\n})();\n'], { type: "text/javascript" }));
      return new Worker(url);
    }
    return new Worker(new URL("./worker.js", import_meta.url), { type: "module" });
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
        w.onerror = (e) => {
          console.warn("cesium-sog: worker failed, decoding on the main thread", e.message);
          pool = [];
        };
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
    const w = workers.reduce((a, b) => b.busy < a.busy ? b : a);
    const id = nextId++;
    w.busy++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ id, buffer: arrayBuffer, spzVersion: settings.spzVersion }, [arrayBuffer]);
    });
  }
  async function decodeOnMainThread(arrayBuffer) {
    const out = await sogGlbToSpzGlb(new Uint8Array(arrayBuffer), {
      decodeImage: decodeWebp,
      inflateRaw,
      spzVersion: settings.spzVersion
    });
    return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out.buffer : out.slice().buffer;
  }
  async function transcodeIfSog(arrayBuffer) {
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
  function installSogSupport(Cesium, options = {}) {
    if (options.spzVersion) settings.spzVersion = options.spzVersion;
    if (options.workers !== void 0) settings.workers = options.workers;
    if (Cesium.__cesiumSog) return stats;
    Cesium.__cesiumSog = true;
    const Tileset = Cesium.Cesium3DTileset;
    if (Tileset?.supportedExtensions) Tileset.supportedExtensions[SOG_EXT] = true;
    const isRequired = Tileset?.prototype?.isGltfExtensionRequired;
    if (isRequired) {
      Tileset.prototype.isGltfExtensionRequired = function(name) {
        return isRequired.call(this, name) || name === SPZ_EXT && isRequired.call(this, SOG_EXT);
      };
    }
    const proto = Cesium.Resource.prototype;
    const original = proto.fetchArrayBuffer;
    proto.fetchArrayBuffer = function(...args) {
      const promise = original.apply(this, args);
      return promise && promise.then(transcodeIfSog);
    };
    return stats;
  }

  // src/cesium-sog-global.js
  var api = { installSogSupport, transcodeIfSog, decodeWebp, stats };
  globalThis.CesiumSog = api;
  if (globalThis.Cesium) {
    const q = new URLSearchParams(globalThis.location?.search ?? "");
    const opts = {};
    if (q.get("spzVersion")) opts.spzVersion = Number(q.get("spzVersion"));
    if (q.get("sogWorkers") !== null) opts.workers = Number(q.get("sogWorkers"));
    installSogSupport(globalThis.Cesium, opts);
  }
})();
