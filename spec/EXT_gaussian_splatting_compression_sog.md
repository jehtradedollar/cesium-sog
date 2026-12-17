# EXT_gaussian_splatting_compression_sog (draft)

Status: draft, not registered with Khronos. The name may change.

## Summary

Stores a glTF Gaussian splat primitive's data as a bundled
[SOG](https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/sog/)
file (PlayCanvas "Spatially Ordered Gaussians": a zip of `meta.json` and
lossless WebP images). SOG is typically 1.5-2x smaller than SPZ for the same
splats.

It is a child of `KHR_gaussian_splatting`, built the same way as
`KHR_gaussian_splatting_compression_spz_2`: the primitive keeps its accessors
(with `count`, `type`, `componentType`, and `min`/`max` on `POSITION`), but the
accessors have no `bufferView`; their values come from the SOG payload.

```json
"primitives": [{
  "mode": 0,
  "attributes": {
    "POSITION": 0, "COLOR_0": 1,
    "KHR_gaussian_splatting:SCALE": 2, "KHR_gaussian_splatting:ROTATION": 3
  },
  "extensions": {
    "KHR_gaussian_splatting": {
      "kernel": "ellipse",
      "colorSpace": "srgb_rec709_display",
      "extensions": {
        "EXT_gaussian_splatting_compression_sog": { "bufferView": 0 }
      }
    }
  }
}]
```

`extensionsUsed` and `extensionsRequired` list `KHR_gaussian_splatting` and
`EXT_gaussian_splatting_compression_sog`.

## Properties

| Property     | Type    | Required | Description |
|--------------|---------|----------|-------------|
| `bufferView` | integer | yes      | The bufferView holding the bundled `.sog` (zip) bytes. |

## Payload rules

- SOG version 2 or 3, bundled (zip, stored or deflated entries).
- Values are in the glTF node's local frame, with no coordinate conversion:
  SOG `x, y, z` is glTF `x, y, z`.
- SOG orders splats spatially, so no other per-splat accessor (for example
  feature IDs) may sit outside the payload: splat order is defined only by the
  SOG data.
- Spherical harmonics up to degree 3. SOG v3 opacity above 1 is clamped to 1.

## Decoding

See `src/sog.js` (decode) and `src/transcode.js` (convert to
`KHR_gaussian_splatting_compression_spz_2` for renderers that read SPZ).
