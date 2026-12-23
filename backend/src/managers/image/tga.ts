// Just enough of the format of Truevision TGA images to recognise the ones
// Picsur can convert, see worker/src/codecs/tga.rs.

const HEADER_SIZE = 18;
const FOOTER_SIZE = 26;
const SIGNATURE = 'TRUEVISION-XFILE.\0';

const TYPE_COLOR_MAPPED = 1;
const TYPE_TRUE_COLOR = 2;
const TYPE_GREYSCALE = 3;
const RLE = 8;

const COLOR_DEPTHS = [15, 16, 24, 32];

// TGA files have no signature at the start, newer ones have one at the end.
// Older ones can only be recognised by a header that makes sense, and by
// being large enough for what it describes.
export function IsTGA(data: Buffer): boolean {
  if (data.length < HEADER_SIZE) return false;

  const idLength = data[0];
  const colorMapType = data[1];
  const type = data[2] & ~RLE;
  const isRle = (data[2] & RLE) !== 0;
  const colorMapLength = data.readUInt16LE(5);
  const colorMapDepth = data[7];
  const pixels = data.readUInt16LE(12) * data.readUInt16LE(14);
  const depth = data[16];

  // Interleaving was never used, and nothing else is allowed there
  if ((data[17] & 0xc0) !== 0) return false;
  if (colorMapType !== 0 && colorMapType !== 1) return false;
  if (pixels === 0) return false;

  if (type === TYPE_COLOR_MAPPED) {
    if (colorMapType !== 1 || colorMapLength === 0 || depth !== 8) return false;
  } else if (type === TYPE_TRUE_COLOR) {
    if (!COLOR_DEPTHS.includes(depth)) return false;
  } else if (type === TYPE_GREYSCALE) {
    if (depth !== 8 && depth !== 16) return false;
  } else {
    return false;
  }
  // A color map that is not used can still be there, then it is skipped
  if (colorMapType === 1 && !COLOR_DEPTHS.includes(colorMapDepth)) return false;

  if (
    data.length >= HEADER_SIZE + FOOTER_SIZE &&
    data.toString('latin1', data.length - SIGNATURE.length) === SIGNATURE
  ) {
    return true;
  }

  const colorMapSize =
    colorMapType === 1 ? colorMapLength * Math.ceil(colorMapDepth / 8) : 0;
  const bytesPerPixel = Math.ceil(depth / 8);
  const minimum = isRle
    ? // Packets of at most 128 pixels, of one pixel each
      Math.ceil(pixels / 128) * (1 + bytesPerPixel)
    : pixels * bytesPerPixel;
  return data.length >= HEADER_SIZE + idLength + colorMapSize + minimum;
}
