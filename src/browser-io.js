// Browser-side image decoding and inflate, usable on the main thread or in a worker.

// ------------------------------------------------------------- WebP pixels

let gl = null;

function getGl() {
  if (gl && !gl.isContextLost()) return gl;
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
  gl = canvas.getContext("webgl2", { premultipliedAlpha: false, antialias: false, depth: false });
  if (!gl) throw new Error("cesium-sog: WebGL2 is needed to read SOG images");
  return gl;
}

/**
 * Decode a lossless WebP to exact RGBA bytes. A 2D canvas would premultiply
 * alpha, which corrupts SOG data (alpha holds opacity and rotation tags), so
 * the image goes through a WebGL texture with premultiplication and colour
 * conversion off, and is read back from a framebuffer.
 */
export async function decodeWebp(bytes) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/webp" }), {
    premultiplyAlpha: "none", colorSpaceConversion: "none",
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

export async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

