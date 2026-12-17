// Web worker: SOG GLB -> SPZ GLB off the main thread.
import { sogGlbToSpzGlb } from "./transcode.js";
import { decodeWebp, inflateRaw } from "./browser-io.js";

self.onmessage = async (e) => {
  const { id, buffer, spzVersion } = e.data;
  try {
    const out = await sogGlbToSpzGlb(new Uint8Array(buffer), { decodeImage: decodeWebp, inflateRaw, spzVersion });
    const ab = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out.buffer : out.slice().buffer;
    self.postMessage({ id, buffer: ab }, [ab]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.stack || err) });
  }
};
