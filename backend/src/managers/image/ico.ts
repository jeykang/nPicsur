// Just enough of the format of Windows icons (.ico) and cursors (.cur) to
// recognise them, the image worker reads what is in them.

const DIRECTORY_SIZE = 6;
const ENTRY_SIZE = 16;
const TYPE_ICON = 1;
const TYPE_CURSOR = 2;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
// Signature and image header, or the header of a bitmap
const MIN_PNG_SIZE = 24;
const MIN_BITMAP_SIZE = 40;

// Whether it is an icon or cursor with images where its directory says. Only
// four bytes identify them, which other files can start with too, like TGA
// images.
export function IsICO(data: Buffer): boolean {
  if (data.length < DIRECTORY_SIZE) return false;
  const type = data.readUInt16LE(2);
  const count = data.readUInt16LE(4);
  if (data.readUInt16LE(0) !== 0 || count === 0) return false;
  if (type !== TYPE_ICON && type !== TYPE_CURSOR) return false;
  if (DIRECTORY_SIZE + count * ENTRY_SIZE > data.length) return false;

  for (let i = 0; i < count; i++) {
    const entry = DIRECTORY_SIZE + i * ENTRY_SIZE;
    const size = data.readUInt32LE(entry + 8);
    const offset = data.readUInt32LE(entry + 12);
    if (offset + size > data.length || size < PNG_SIGNATURE.length) {
      return false;
    }
    const isPng = data
      .subarray(offset, offset + PNG_SIGNATURE.length)
      .equals(PNG_SIGNATURE);
    if (size < (isPng ? MIN_PNG_SIZE : MIN_BITMAP_SIZE)) return false;
  }
  return true;
}
