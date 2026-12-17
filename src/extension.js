// Names and glTF JSON rewriting shared by the converter and the CesiumJS plugin.

export const SOG_EXT = "EXT_gaussian_splatting_compression_sog";
export const SPZ_EXT = "KHR_gaussian_splatting_compression_spz_2";
export const GS_EXT = "KHR_gaussian_splatting";

/** Each primitive's compression extension object, with the primitive. */
export function* splatPrimitives(json, extName) {
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const ext = prim.extensions?.[GS_EXT]?.extensions?.[extName];
      if (ext) yield { prim, ext };
    }
  }
}

/** Swap one compression extension name for another throughout a glTF JSON. */
export function renameCompression(json, from, to) {
  for (const key of ["extensionsUsed", "extensionsRequired"]) {
    if (json[key]) json[key] = json[key].map((e) => (e === from ? to : e));
  }
  for (const { prim, ext } of [...splatPrimitives(json, from)]) {
    const holder = prim.extensions[GS_EXT].extensions;
    delete holder[from];
    holder[to] = ext;
  }
}
