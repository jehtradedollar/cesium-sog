# cesium-sog

Load [SOG](https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/sog/)-compressed
Gaussian splat 3D Tiles in [CesiumJS](https://cesium.com/platform/cesiumjs/), without forking CesiumJS.

CesiumJS reads splat tiles only as glTF with `KHR_gaussian_splatting_compression_spz_2` (SPZ).
SOG, PlayCanvas's open splat format, is usually much smaller than SPZ. This package has two parts:

1. **`cesium-sog convert`**: a CLI that copies a splat 3D Tiles tileset, re-encoding each SPZ tile as SOG
   inside the glTF (the draft [`EXT_gaussian_splatting_compression_sog`](spec/EXT_gaussian_splatting_compression_sog.md)
   extension). SOG encoding is done by [`@playcanvas/splat-transform`](https://github.com/playcanvas/splat-transform).
2. **A CesiumJS plugin** that decodes those tiles in the browser. It wraps
   `Resource.prototype.fetchArrayBuffer`: when a downloaded tile carries the SOG extension, the plugin
   decodes it and hands CesiumJS the SPZ glTF it already understands. Only the small SOG file crosses the
   network; the SPZ copy exists only in memory and uses stored gzip, so it costs almost no CPU.

## Use

```sh
npm install
node bin/cesium-sog.mjs convert path/to/spz-tileset/ path/to/sog-tileset/
```

```html
<script src="https://cdn.jsdelivr.net/npm/cesium@1.146.0/Build/Cesium/Cesium.js"></script>
<script src="dist/cesium-sog.js"></script>   <!-- installs itself on window.Cesium -->
<script>
  const tileset = await Cesium.Cesium3DTileset.fromUrl("sog-tileset/tileset.json");
  viewer.scene.primitives.add(tileset);
</script>
```

or as a module: `import { installSogSupport } from "cesium-sog"; installSogSupport(Cesium);`

Build the script-tag bundle with `npm run build`.

## Quality

Each tile goes SPZ to SOG to SPZ, so SOG's quantisation is added to SPZ's.
`npm test` checks the round trip on synthetic splats. `compare/run.mjs` renders a real tileset
both ways in CesiumJS, side by side, and reports sizes, decode time and PSNR.

## Limits

- Needs WebGL2, `createImageBitmap` and `DecompressionStream` (all current browsers).
- Splat tiles only: SOG re-orders splats, so tiles with per-splat data outside SPZ (feature IDs) are
  copied unchanged.
- SH up to degree 3 (CesiumJS's limit). SOG v3 opacity above 1 is clamped.
- Decoding runs in web workers (2 by default; `installSogSupport(Cesium, { workers: 0 })` keeps it on the main thread).
- CesiumJS picks its splat loader from tileset.json; the plugin makes a tileset that requires the SOG
  extension count as requiring SPZ, so converted tilesets load as splats.

## Demo

```sh
node demo/serve.mjs --data <folder> --open
```

`<folder>` holds one sub-folder per scan with `spz/` and `sog/` tilesets. The page switches between
the two formats, can simulate a slower connection, and counts the bytes and tiles each load downloads.
On Windows, `demo\start-demo.bat <folder>` does the same.
