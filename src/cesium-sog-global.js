// Script-tag build: <script src="cesium-sog.js"></script> after Cesium.js.
// Installs itself on window.Cesium and exposes window.CesiumSog.
import { installSogSupport, transcodeIfSog, decodeWebp, sogStats } from "./cesium-sog.js";

const api = { installSogSupport, transcodeIfSog, decodeWebp, stats: sogStats };
globalThis.CesiumSog = api;
if (globalThis.Cesium) {
  const v = Number(new URLSearchParams(globalThis.location?.search ?? "").get("spzVersion")) || undefined;
  installSogSupport(globalThis.Cesium, { spzVersion: v });
}
