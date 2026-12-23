//! Windows bitmaps
//!
//! Supported for decoding: the core (OS/2 1.x), info, V2, V3, V4 and V5
//! headers, 1, 2, 4 and 8 bit palette images, 16, 24 and 32 bit images with or
//! without bitfields (including alpha), top-down and bottom-up. Compressed
//! images (RLE, or embedded JPEG/PNG) are refused.

use super::{bytes, check_writable, is_valid_size};
use crate::Result;
use crate::frames::Frames;

const FILE_HEADER: usize = 14;
const CORE_HEADER: usize = 12;
const INFO_HEADER: usize = 40;
const V3_HEADER: usize = 56;
const V4_HEADER: usize = 108;
const SUPPORTED_HEADERS: [usize; 6] = [CORE_HEADER, INFO_HEADER, 52, V3_HEADER, V4_HEADER, 124];

const BI_RGB: u32 = 0;
const BI_BITFIELDS: u32 = 3;
const BI_ALPHABITFIELDS: u32 = 6;

const LCS_SRGB: u32 = 0x73524742; // "sRGB"

/// The bits of a pixel that are one of its channels
struct Mask {
    mask: u32,
    shift: u32,
    bits: u32,
}

impl Mask {
    fn new(mask: u32) -> Self {
        let shift = if mask == 0 { 0 } else { mask.trailing_zeros() };
        let bits = (mask >> shift).trailing_ones();
        Self { mask, shift, bits }
    }

    /// The channel, scaled from any bit depth to 8 bits (truncating, like most
    /// other decoders). Masks with gaps give more bits than fit, of which the
    /// highest are left out.
    fn extract(&self, pixel: u32) -> u8 {
        let value = (pixel & self.mask) >> self.shift;
        match self.bits {
            0 => 0,
            bits @ 1..8 => (u64::from(value) * 255 / ((1 << bits) - 1)) as u8,
            bits => (value >> (bits - 8)) as u8,
        }
    }
}

pub fn decode(data: &[u8]) -> Result<Frames> {
    if !data.starts_with(b"BM") {
        return Err("Not a BMP image".into());
    }
    if data.len() < FILE_HEADER + CORE_HEADER {
        return Err("BMP image is too small".into());
    }
    let u16_at = |at| u16::from_le_bytes(bytes(data, at));
    let u32_at = |at| u32::from_le_bytes(bytes(data, at));
    let i32_at = |at| i32::from_le_bytes(bytes(data, at));

    let data_offset = u32_at(10) as usize;
    let header_size = u32_at(14) as usize;
    if !SUPPORTED_HEADERS.contains(&header_size) {
        return Err(format!("Unsupported BMP header size {header_size}").into());
    }
    if data.len() < FILE_HEADER + header_size {
        return Err("BMP image is too small".into());
    }

    let is_core = header_size == CORE_HEADER;
    let (width, height, planes, bits_per_pixel) = if is_core {
        let (width, height) = (u16_at(18).into(), u16_at(20).into());
        (width, height, u16_at(22), u16_at(24))
    } else {
        (i32_at(18), i32_at(22), u16_at(26), u16_at(28))
    };
    let compression = if is_core { BI_RGB } else { u32_at(30) };
    let colors_used = if is_core { 0 } else { u32_at(46) };

    // Red, green, blue and alpha
    let mut masks = [0; 4];
    let mut masks_end = FILE_HEADER + header_size;
    if compression == BI_BITFIELDS || compression == BI_ALPHABITFIELDS {
        // Newer headers contain the masks, with the plain info header they
        // follow directly after it
        let count = if header_size == INFO_HEADER {
            let count = if compression == BI_ALPHABITFIELDS {
                4
            } else {
                3
            };
            masks_end += count * 4;
            count
        } else if header_size >= V3_HEADER {
            4
        } else {
            3
        };
        if data.len() < masks_end {
            return Err("BMP image is too small".into());
        }
        for (i, mask) in masks.iter_mut().enumerate().take(count) {
            *mask = u32_at(FILE_HEADER + INFO_HEADER + i * 4);
        }
    } else if compression != BI_RGB {
        return Err("Compressed BMP images are not supported".into());
    }

    let top_down = height < 0;
    let (width, height) = (u32::try_from(width).unwrap_or(0), height.unsigned_abs());
    if planes != 1 {
        return Err("Invalid BMP planes".into());
    }
    if !is_valid_size(width.into(), height.into()) {
        return Err("Invalid BMP dimensions".into());
    }
    let (width, height) = (width as usize, height as usize);

    let bits_per_pixel = usize::from(bits_per_pixel);
    let stride = (bits_per_pixel * width).div_ceil(32) * 4;
    let rows = data
        .get(data_offset..)
        .and_then(|rows| rows.get(..stride * height))
        .ok_or("BMP image data is truncated")?;
    let row = |y| {
        let row = if top_down { y } else { height - 1 - y };
        &rows[row * stride..][..stride]
    };

    // Palette images
    if let 1 | 2 | 4 | 8 = bits_per_pixel {
        let max_colors = 1 << bits_per_pixel;
        let entry_size = if is_core { 3 } else { 4 };
        let entries = data
            .get(masks_end..data_offset)
            .ok_or("Invalid BMP data offset")?
            .chunks_exact(entry_size);
        let colors = match colors_used as usize {
            0 => max_colors,
            colors => colors.min(max_colors),
        };
        // Some writers leave out unused palette entries, those are read as
        // black
        let mut palette = [[0; 3]; 256];
        for (color, entry) in palette.iter_mut().zip(entries).take(colors) {
            *color = [entry[2], entry[1], entry[0]];
        }

        let mut image = Frames::still(width, height, 3)?;
        let pixels_per_byte = 8 / bits_per_pixel;
        for (y, target) in image.pixels.chunks_exact_mut(width * 3).enumerate() {
            let row = row(y);
            for (x, pixel) in target.as_chunks_mut().0.iter_mut().enumerate() {
                let byte = row[x / pixels_per_byte];
                let shift = 8 - (x % pixels_per_byte + 1) * bits_per_pixel;
                *pixel = palette[usize::from(byte >> shift) & (max_colors - 1)];
            }
        }
        return Ok(image);
    }

    if !matches!(bits_per_pixel, 16 | 24 | 32) {
        return Err(format!("Unsupported BMP bit depth {bits_per_pixel}").into());
    }
    if bits_per_pixel == 24 && compression != BI_RGB {
        return Err("Invalid BMP compression for 24 bit images".into());
    }
    // Without bitfields, 16 bit images are RGB555 and 32 bit images are BGRX
    if compression == BI_RGB {
        masks = match bits_per_pixel {
            16 => [0x7c00, 0x03e0, 0x001f, 0],
            _ => [0x00ff0000, 0x0000ff00, 0x000000ff, 0],
        };
    }

    let masks = masks.map(Mask::new);
    let channels = if masks[3].bits > 0 { 4 } else { 3 };
    let mut image = Frames::still(width, height, channels)?;
    for (y, target) in image.pixels.chunks_exact_mut(width * channels).enumerate() {
        let source = row(y).chunks_exact(bits_per_pixel / 8);
        for (target, source) in target.chunks_exact_mut(channels).zip(source) {
            let mut pixel = [0; 4];
            pixel[..source.len()].copy_from_slice(source);
            let pixel = u32::from_le_bytes(pixel);
            for (channel, mask) in target.iter_mut().zip(&masks) {
                *channel = mask.extract(pixel);
            }
        }
    }
    Ok(image)
}

/// Writes a bottom-up bitmap with a V4 header: 24 bit for RGB, 32 bit with an
/// alpha bitfield for RGBA
pub fn encode(image: &Frames) -> Result<Vec<u8>> {
    check_writable(image, "BMP")?;
    let Frames {
        width,
        height,
        channels,
        ..
    } = *image;
    if !is_valid_size(width as u64, height as u64) {
        return Err("Invalid BMP dimensions".into());
    }
    let has_alpha = channels == 4;

    let row_size = width * channels;
    let stride = row_size.next_multiple_of(4);
    let data_offset = FILE_HEADER + V4_HEADER;
    let data_size = stride * height;
    let mut out = Vec::new();
    out.try_reserve_exact(data_offset + data_size)?;

    // File header
    out.extend(b"BM");
    out.extend(((data_offset + data_size) as u32).to_le_bytes());
    out.extend([0; 4]);
    out.extend((data_offset as u32).to_le_bytes());

    // V4 header
    out.extend((V4_HEADER as u32).to_le_bytes());
    out.extend((width as i32).to_le_bytes());
    out.extend((height as i32).to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend((channels as u16 * 8).to_le_bytes());
    out.extend(if has_alpha { BI_BITFIELDS } else { BI_RGB }.to_le_bytes());
    out.extend((data_size as u32).to_le_bytes());
    out.extend(2835i32.to_le_bytes()); // 72 dpi
    out.extend(2835i32.to_le_bytes());
    out.extend([0; 8]);
    if has_alpha {
        for mask in [0x00ff0000u32, 0x0000ff00, 0x000000ff, 0xff000000] {
            out.extend(mask.to_le_bytes());
        }
    } else {
        out.extend([0; 16]);
    }
    out.extend(LCS_SRGB.to_le_bytes());
    out.resize(data_offset, 0);

    for row in image.pixels.chunks_exact(row_size).rev() {
        if has_alpha {
            out.extend(
                row.as_chunks()
                    .0
                    .iter()
                    .flat_map(|[r, g, b, a]| [*b, *g, *r, *a]),
            );
        } else {
            out.extend(row.as_chunks().0.iter().flat_map(|[r, g, b]| [*b, *g, *r]));
            out.resize(out.len() + stride - row_size, 0);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::test_images::{assert_image, error, image, noise};
    use super::*;

    const RED: [u8; 3] = [255, 0, 0];
    const GREEN: [u8; 3] = [0, 255, 0];
    const BLUE: [u8; 3] = [0, 0, 255];
    const WHITE: [u8; 3] = [255, 255, 255];

    /// Bitmaps made by hand, to test variants the encoder never writes
    #[derive(Default)]
    struct Bitmap<'a> {
        width: i32,
        height: i32,
        bits_per_pixel: u16,
        /// An info header when it is 0
        header_size: usize,
        compression: u32,
        masks: &'a [u32],
        palette: &'a [[u8; 3]],
        /// The bytes of every row, from the top
        rows: &'a [&'a [u8]],
        top_down: bool,
    }

    impl Bitmap<'_> {
        fn build(&self) -> Vec<u8> {
            let header_size = match self.header_size {
                0 => INFO_HEADER,
                size => size,
            };
            let mut header = Vec::new();
            header.extend((header_size as u32).to_le_bytes());
            if header_size == CORE_HEADER {
                header.extend((self.width as u16).to_le_bytes());
                header.extend((self.height as u16).to_le_bytes());
                header.extend(1u16.to_le_bytes());
                header.extend(self.bits_per_pixel.to_le_bytes());
            } else {
                let height = if self.top_down {
                    -self.height
                } else {
                    self.height
                };
                header.extend(self.width.to_le_bytes());
                header.extend(height.to_le_bytes());
                header.extend(1u16.to_le_bytes());
                header.extend(self.bits_per_pixel.to_le_bytes());
                header.extend(self.compression.to_le_bytes());
                header.extend([0; 12]);
                header.extend((self.palette.len() as u32).to_le_bytes());
                header.extend([0; 4]);
                header.extend(self.masks.iter().flat_map(|mask| mask.to_le_bytes()));
                header.resize(header.len().max(header_size), 0);
            }
            for [r, g, b] in self.palette {
                header.extend([*b, *g, *r]);
                if header_size != CORE_HEADER {
                    header.push(0);
                }
            }

            let stride = (usize::from(self.bits_per_pixel) * self.width as usize).div_ceil(32) * 4;
            let mut rows: Vec<Vec<u8>> = self.rows.iter().map(|row| row.to_vec()).collect();
            rows.resize(self.height as usize, Vec::new());
            if !self.top_down {
                rows.reverse();
            }
            let mut file = Vec::new();
            let data_offset = FILE_HEADER + header.len();
            file.extend(b"BM");
            file.extend(((data_offset + stride * rows.len()) as u32).to_le_bytes());
            file.extend([0; 4]);
            file.extend((data_offset as u32).to_le_bytes());
            file.extend(header);
            for mut row in rows {
                row.resize(stride, 0);
                file.extend(row);
            }
            file
        }

        fn decode(&self) -> Frames {
            decode(&self.build()).unwrap()
        }
    }

    #[test]
    fn round_trips_images() {
        for (width, height, channels) in [(1, 1, 3), (1, 1, 4), (5, 3, 3), (33, 17, 4)] {
            let pixels = noise(width * height * channels);
            let file = encode(&image(width, height, channels, &pixels)).unwrap();
            assert_eq!(file.len(), file.capacity());
            let decoded = decode(&file).unwrap();
            assert_image(&decoded, (width, height), channels, &pixels);
        }
    }

    #[test]
    fn decodes_1_bit_palette_images() {
        let decoded = Bitmap {
            width: 10,
            height: 2,
            bits_per_pixel: 1,
            palette: &[RED, BLUE],
            rows: &[&[0b10100000, 0b01000000], &[0b11111111, 0b11000000]],
            ..Default::default()
        }
        .decode();
        let colors: String = decoded
            .pixels
            .chunks_exact(3)
            .map(|color| if color == RED { 'r' } else { 'b' })
            .collect();
        assert_eq!(colors, "brbrrrrrrbbbbbbbbbbb");
    }

    #[test]
    fn decodes_2_and_4_bit_palette_images() {
        let two = Bitmap {
            width: 4,
            height: 1,
            bits_per_pixel: 2,
            palette: &[RED, GREEN, BLUE, WHITE],
            rows: &[&[0b00011011]],
            ..Default::default()
        };
        assert_eq!(*two.decode().pixels, *[RED, GREEN, BLUE, WHITE].concat());

        let four = Bitmap {
            width: 3,
            height: 1,
            bits_per_pixel: 4,
            palette: &[RED, GREEN, BLUE],
            rows: &[&[0x21, 0x00]],
            ..Default::default()
        };
        assert_eq!(*four.decode().pixels, *[BLUE, GREEN, RED].concat());
    }

    #[test]
    fn decodes_8_bit_palette_images_with_an_implicit_palette_size() {
        let palette: Vec<_> = (0..=255).map(|i| [i, 255 - i, 7]).collect();
        let mut file = Bitmap {
            width: 2,
            height: 1,
            bits_per_pixel: 8,
            palette: &palette,
            rows: &[&[200, 3]],
            ..Default::default()
        }
        .build();
        // A color count of 0 means all 256
        file[46..50].fill(0);
        let decoded = decode(&file).unwrap();
        assert_eq!(*decoded.pixels, [200, 55, 7, 3, 252, 7]);
    }

    #[test]
    fn reads_missing_palette_entries_as_black() {
        let decoded = Bitmap {
            width: 2,
            height: 1,
            bits_per_pixel: 8,
            palette: &[RED, GREEN],
            rows: &[&[1, 5]],
            ..Default::default()
        }
        .decode();
        assert_eq!(*decoded.pixels, *[GREEN, [0, 0, 0]].concat());
    }

    #[test]
    fn decodes_16_bit_images() {
        let rgb555 = Bitmap {
            width: 2,
            height: 1,
            bits_per_pixel: 16,
            // 0x7c00 is red, 0x001f is blue
            rows: &[&[0x00, 0x7c, 0x1f, 0x00]],
            ..Default::default()
        };
        assert_eq!(*rgb555.decode().pixels, *[RED, BLUE].concat());

        let rgb565 = Bitmap {
            width: 2,
            height: 1,
            bits_per_pixel: 16,
            compression: BI_BITFIELDS,
            masks: &[0xf800, 0x07e0, 0x001f],
            // 0x07e0 is green, 0x8000 is half red
            rows: &[&[0xe0, 0x07, 0x00, 0x80]],
            ..Default::default()
        };
        assert_eq!(*rgb565.decode().pixels, *[GREEN, [131, 0, 0]].concat());
    }

    #[test]
    fn decodes_24_and_32_bit_images() {
        for top_down in [false, true] {
            let rgb = Bitmap {
                width: 1,
                height: 2,
                bits_per_pixel: 24,
                top_down,
                rows: &[&[0, 0, 255], &[255, 0, 0]],
                ..Default::default()
            };
            assert_eq!(*rgb.decode().pixels, *[RED, BLUE].concat());
        }

        // Without bitfields the fourth byte is not alpha
        let bgrx = Bitmap {
            width: 1,
            height: 1,
            bits_per_pixel: 32,
            rows: &[&[1, 2, 3, 0]],
            ..Default::default()
        };
        assert_image(&bgrx.decode(), (1, 1), 3, &[3, 2, 1]);
    }

    #[test]
    fn decodes_alpha_from_bitfields_in_every_header_version() {
        for header_size in [INFO_HEADER, V3_HEADER, V4_HEADER, 124] {
            let is_info = header_size == INFO_HEADER;
            let bitmap = Bitmap {
                width: 1,
                height: 1,
                bits_per_pixel: 32,
                header_size,
                compression: if is_info {
                    BI_ALPHABITFIELDS
                } else {
                    BI_BITFIELDS
                },
                masks: &[0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000],
                rows: &[&[30, 20, 10, 128]],
                ..Default::default()
            };
            assert_image(&bitmap.decode(), (1, 1), 4, &[10, 20, 30, 128]);
        }
    }

    #[test]
    fn scales_channels_of_any_size() {
        let extract = |mask, pixel| Mask::new(mask).extract(pixel);
        assert_eq!(extract(0, u32::MAX), 0);
        assert_eq!(extract(0x8000_0000, u32::MAX), 255);
        assert_eq!(extract(0x7, 3), 109);
        // 10 bits, as HDR bitmaps have
        assert_eq!(extract(0x3ff << 20, 0x3ff << 20), 255);
        assert_eq!(extract(0x3ff << 20, 0x1ff << 20), 127);
        assert_eq!(extract(u32::MAX, 0x7fff_ffff), 127);
        // Gaps in a mask are nonsense, but not a reason to stop
        assert_eq!(extract(0b101, 0b101), (5 * 255 % 256) as u8);
        assert_eq!(extract(0xf0ff, 0xf0ff), 0xff);
    }

    #[test]
    fn decodes_os2_images() {
        let bitmap = Bitmap {
            width: 2,
            height: 1,
            bits_per_pixel: 8,
            header_size: CORE_HEADER,
            palette: &[RED, GREEN],
            rows: &[&[1, 0]],
            ..Default::default()
        };
        assert_eq!(*bitmap.decode().pixels, *[GREEN, RED].concat());
    }

    #[test]
    fn refuses_invalid_and_unsupported_images() {
        let rle = Bitmap {
            width: 1,
            height: 1,
            bits_per_pixel: 8,
            compression: 1,
            palette: &[RED],
            ..Default::default()
        };
        assert!(error(decode(&rle.build())).contains("Compressed"));

        let large = Bitmap {
            width: 100,
            height: 100,
            bits_per_pixel: 24,
            ..Default::default()
        };
        assert!(error(decode(&large.build()[..200])).contains("truncated"));

        for (width, height) in [(1_000_000, 1_000_000), (i32::MIN, i32::MIN), (0, 1), (1, 0)] {
            let mut huge = large.build();
            huge[18..22].copy_from_slice(&i32::to_le_bytes(width));
            huge[22..26].copy_from_slice(&i32::to_le_bytes(height));
            assert!(error(decode(&huge)).contains("dimensions"));
        }

        // The data starts in the middle of the palette, or past the end
        for data_offset in [20u32, u32::MAX] {
            let mut file = Bitmap {
                width: 1,
                height: 1,
                bits_per_pixel: 8,
                palette: &[RED],
                ..Default::default()
            }
            .build();
            file[10..14].copy_from_slice(&data_offset.to_le_bytes());
            assert!(decode(&file).is_err());
        }

        for bits_per_pixel in [0, 3, 64, u16::MAX] {
            let mut file = large.build();
            file[28..30].copy_from_slice(&bits_per_pixel.to_le_bytes());
            assert!(decode(&file).is_err());
        }

        assert!(decode(b"BM").is_err());
        assert!(decode(b"GIF89a......").is_err());
        assert!(decode(b"").is_err());
    }

    #[test]
    fn refuses_images_that_are_cut_off() {
        let files = [
            encode(&image(3, 3, 4, &noise(36))).unwrap(),
            Bitmap {
                width: 9,
                height: 2,
                bits_per_pixel: 4,
                palette: &[RED, GREEN],
                ..Default::default()
            }
            .build(),
        ];
        for file in files {
            assert!(decode(&file).is_ok());
            for length in 0..file.len() {
                assert!(decode(&file[..length]).is_err(), "{length} bytes");
            }
        }
    }
}
