/**
 * PNG pixel size straight from the IHDR chunk.
 *
 * tldraw's `toImage` reports the SVG's size; for a raster export the contract
 * wants the encoded PNG's size (pixelRatio and tldraw's clamping included).
 * Reading the header is pure and synchronous — no decode, no image bitmap.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bytes 0..7 signature, 8..11 IHDR length, 12..15 the "IHDR" type, 16..23 width/height. */
const IHDR_END = 24;

export function pngSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < IHDR_END) {
    throw new Error(`PNG size: truncated header (${bytes.length} bytes, need at least ${IHDR_END})`);
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error("PNG size: not a PNG (bad 8-byte signature)");
    }
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    throw new Error("PNG size: first chunk is not IHDR");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0) {
    throw new Error(`PNG size: invalid dimensions ${width}x${height}`);
  }
  return { width, height };
}
