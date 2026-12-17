// Script-tag build: <script src="cesium-sog.js"></script> after Cesium.js.
// Installs itself on window.Cesium and exposes window.CesiumSog.
import { installSogSupport, transcodeIfSog, decodeWebp, sogStats } from "./cesium-sog.js";

const api = { installSogSupport, transcodeIfSog, decodeWebp, stats: sogStats };
globalThis.CesiumSog = api;
if (globalThis.Cesium) {
  // page URL may tune it: ?spzVersion=2 and/or ?sogWorkers=0
  const q = new URLSearchParams(globalThis.location?.search ?? "");
  const opts = {};
  if (q.get("spzVersion")) opts.spzVersion = Number(q.get("spzVersion"));
  if (q.get("sogWorkers") !== null) opts.workers = Number(q.get("sogWorkers"));
  installSogSupport(globalThis.Cesium, opts);
}
