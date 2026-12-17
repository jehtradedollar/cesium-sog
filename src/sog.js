// SOG (PlayCanvas "Spatially Ordered Gaussians") reading.
//
// A bundled .sog is a zip holding meta.json and lossless WebP images. This
// module unzips it and turns the decoded image pixels back into a splat set
// (see spz.js for the layout). Image decoding itself is left to the caller,
// because the browser and Node do it differently: pass decodeImage(bytes)
// returning { rgba: Uint8Array, width, height } with straight (not
// premultiplied) alpha and no colour conversion.
//
// Follows the SOG v2 and v3 readers in @playcanvas/splat-transform.

const SH_REST = { 0: 0, 1: 9, 2: 24, 3: 45 };

// ------------------------------------------------------------------ zip

/**
 * Read a zip archive into a Map of name -> Uint8Array. Handles stored and
 * deflated entries; inflateRaw(bytes) -> Promise<Uint8Array> is needed only
 * for deflated ones.
 */
export async function unzip(bytes, inflateRaw) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("SOG bundle: not a zip archive");
  let entries = dv.getUint16(eocd + 10, true);
  let cd = dv.getUint32(eocd + 16, true);
  if (cd === 0xffffffff || entries === 0xffff) {
    // zip64 end of central directory locator sits just before the EOCD
    const loc = eocd - 20;
    if (dv.getUint32(loc, true) !== 0x07064b50) throw new Error("SOG bundle: bad zip64");
    const z64 = Number(dv.getBigUint64(loc + 8, true));
    entries = Number(dv.getBigUint64(z64 + 32, true));
    cd = Number(dv.getBigUint64(z64 + 48, true));
  }
  const files = new Map();
  const dec = new TextDecoder();
  for (let e = 0; e < entries; e++) {
    if (dv.getUint32(cd, true) !== 0x02014b50) throw new Error("SOG bundle: bad central directory");
    const method = dv.getUint16(cd + 10, true);
    let csize = dv.getUint32(cd + 20, true);
    const nameLen = dv.getUint16(cd + 28, true);
    const extraLen = dv.getUint16(cd + 30, true);
    const commentLen = dv.getUint16(cd + 32, true);
    let local = dv.getUint32(cd + 42, true);
    const name = dec.decode(bytes.subarray(cd + 46, cd + 46 + nameLen));
    // zip64 extra field carries the real sizes / offset
    let x = cd + 46 + nameLen;
    const xEnd = x + extraLen;
    while (x + 4 <= xEnd) {
      const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
      if (id === 0x0001) {
        let p = x + 4;
        if (dv.getUint32(cd + 24, true) === 0xffffffff) p += 8;
        if (csize === 0xffffffff) { csize = Number(dv.getBigUint64(p, true)); p += 8; }
        if (local === 0xffffffff) local = Number(dv.getBigUint64(p, true));
      }
      x += 4 + len;
    }
    const lName = dv.getUint16(local + 26, true), lExtra = dv.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    const data = bytes.subarray(start, start + csize);
    if (method === 0) files.set(name, data);
    else if (method === 8) {
      if (!inflateRaw) throw new Error("SOG bundle: deflated entry needs inflateRaw");
      files.set(name, await inflateRaw(data));
    } else throw new Error("SOG bundle: zip method " + method + " not supported");
    cd += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// ------------------------------------------------------------------ decode

const invLog = (v) => {
  const e = Math.exp(Math.abs(v)) - 1;
  return v < 0 ? -e : e;
};

const QUAT_IDX = [1, 2, 3, 0, 2, 3, 0, 1, 3, 0, 1, 2];

/**
 * Decode a SOG scene into a splat set.
 * files: Map of name -> bytes (from unzip, or an unbundled folder).
 * decodeImage(bytes) -> Promise<{ rgba, width, height }>.
 */
export async function decodeSog(files, decodeImage) {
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
    image(meta.means.files[0]), image(meta.means.files[1]), image(meta.quats.files[0]),
    image(meta.scales.files[0]), image(meta.sh0.files[0]),
  ]);
  const lo = need(loImg, "means"), hi = need(hiImg, "means"), q = need(qImg, "quats");
  const sl = need(sImg, "scales"), c0 = need(cImg, "sh0");

  const bands = meta.shN && meta.shN.bands in SH_REST ? meta.shN.bands : 0;
  if (meta.shN && meta.shN.bands > 3) throw new Error("SOG: SH degree 4 not supported by CesiumJS");
  const coefs = SH_REST[bands] / 3;

  const s = {
    count: n, shDegree: bands, antialiased: meta.model === "antialiased",
    positions: new Float32Array(3 * n), scales: new Float32Array(3 * n),
    rotations: new Float32Array(4 * n), opacities: new Float32Array(n),
    colors: new Float32Array(3 * n), sh: coefs ? new Float32Array(n * coefs * 3) : null,
  };

  const { mins, maxs } = meta.means;
  const span = [0, 1, 2].map((k) => (maxs[k] - mins[k]) || 1);
  const sCode = Float32Array.from(meta.scales.codebook);
  const cCode = Float32Array.from(meta.sh0.codebook);
  const oCode = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    // v3 stores sqrt opacity scaled so 204 = 1 and allows mass above 1; SPZ
    // and CesiumJS cannot hold that, so clamp (as the SOG spec asks).
    oCode[i] = v3 ? Math.min(1, (i / 204) ** 2) : i / 255;
  }

  const P = s.positions, R = s.rotations, S = s.scales, O = s.opacities, C = s.colors;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    for (let k = 0; k < 3; k++) {
      const v = lo[p + k] | (hi[p + k] << 8);
      P[3 * i + k] = invLog(mins[k] + span[k] * (v / 65535));
    }
    const r = 4 * i;
    if (v3) {
      const px = (q[p] - 128) / 127, py = (q[p + 1] - 128) / 127, pz = (q[p + 2] - 128) / 127;
      const len = Math.sqrt(px * px + py * py + pz * pz);
      const t = (Math.PI / 2) * len;
      const k = len > 1e-12 ? Math.sin(t) / len : Math.PI / 2;
      R[r] = Math.cos(t); R[r + 1] = px * k; R[r + 2] = py * k; R[r + 3] = pz * k;
    } else {
      const tag = q[p + 3];
      if (tag < 252) {
        R[r] = 1; R[r + 1] = 0; R[r + 2] = 0; R[r + 3] = 0;
      } else {
        const m = tag - 252;
        const a = ((q[p] / 255) * 2 - 1) / Math.SQRT2;
        const b = ((q[p + 1] / 255) * 2 - 1) / Math.SQRT2;
        const c = ((q[p + 2] / 255) * 2 - 1) / Math.SQRT2;
        R[r] = 0; R[r + 1] = 0; R[r + 2] = 0; R[r + 3] = 0;
        R[r + QUAT_IDX[3 * m]] = a;
        R[r + QUAT_IDX[3 * m + 1]] = b;
        R[r + QUAT_IDX[3 * m + 2]] = c;
        R[r + m] = Math.sqrt(Math.max(0, 1 - a * a - b * b - c * c));
      }
    }
    S[3 * i] = sCode[sl[p]]; S[3 * i + 1] = sCode[sl[p + 1]]; S[3 * i + 2] = sCode[sl[p + 2]];
    C[3 * i] = cCode[c0[p]]; C[3 * i + 1] = cCode[c0[p + 1]]; C[3 * i + 2] = cCode[c0[p + 2]];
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
      const label = lab[p] | (lab[p + 1] << 8) | (v3 ? lab[p + 2] << 16 : 0);
      const out = i * coefs * 3;
      if (label >= palette) continue; // stays zero
      const cy = Math.floor(label / 64), cx0 = (label % 64) * coefs;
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
