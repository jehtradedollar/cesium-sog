// Builds dist/cesium-sog.js and dist/cesium-sog.min.js (script-tag bundles)
// with the decode worker inlined.
import * as esbuild from "esbuild";

for (const minify of [false, true]) {
  const worker = await esbuild.build({
    entryPoints: ["src/worker.js"], bundle: true, format: "iife", minify, write: false,
  });
  await esbuild.build({
    entryPoints: ["src/cesium-sog-global.js"], bundle: true, format: "iife", minify,
    outfile: minify ? "dist/cesium-sog.min.js" : "dist/cesium-sog.js",
    define: { __CESIUM_SOG_WORKER__: JSON.stringify(worker.outputFiles[0].text) },
    logOverride: { "empty-import-meta": "silent" },
  });
}
console.log("built dist/cesium-sog.js, dist/cesium-sog.min.js");
