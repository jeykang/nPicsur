//! Windows icons (.ico) and cursors (.cur)
//!
//! An icon holds several images, usually of different sizes. The largest one is
//! decoded: images stored as PNG are left to libvips, bitmaps with 1, 4, 8, 24
//! or 32 bits per pixel are decoded here. Icons are written with a PNG image.

use super::{MAX_PIXELS, bytes};
use crate::Result;
use crate::frames::Frames;

const DIRECTORY_SIZE: usize = 6;
const ENTRY_SIZE: usize = 16;
const TYPE_ICON: u16 = 1;
const TYPE_CURSOR: u16 = 2;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const BI_RGB: u32 = 0;

/// Icons are at most this wide and high
pub const MAX_SIZE: usize = 256;

pub enum Icon<'a> {
    Png(&'a [u8]),
    /// In RGBA
    Bitmap(Frames),
}

/// The largest image in the icon, and of those the one with the most colors
pub fn decode(data: &[u8]) -> Result<Icon<'_>> {
    let entries = read_entries(data)?;
    let best = entries
        .into_iter()
        .reduce(|a, b| {
            let is_better = (b.pixels, b.bits_per_pixel) > (a.pixels, a.bits_per_pixel);
            if is_better { b } else { a }
        })
        .ok_or("Icon without images")?;
    if best.data.starts_with(PNG_SIGNATURE) {
        return Ok(Icon::Png(best.data));
    }
    Ok(Icon::Bitmap(decode_bitmap(best.data)?))
}

struct Entry<'a> {
    data: &'a [u8],
    // Not a whole number for some nonsense sizes, which can also be negative
    pixels: f64,
    bits_per_pixel: u16,
}

fn read_entries(data: &[u8]) -> Result<Vec<Entry<'_>>> {
    if data.len() < DIRECTORY_SIZE {
        return Err("Not an icon".into());
    }
    let u16_at = |at| u16::from_le_bytes(bytes(data, at));
    if u16_at(0) != 0 || !matches!(u16_at(2), TYPE_ICON | TYPE_CURSOR) {
        return Err("Not an icon".into());
    }

    let directory = data[DIRECTORY_SIZE..]
        .get(..usize::from(u16_at(4)) * ENTRY_SIZE)
        .ok_or("Truncated icon")?;
    let entries = directory.chunks_exact(ENTRY_SIZE).map(|entry| {
        let size = u32::from_le_bytes(bytes(entry, 8)) as usize;
        let offset = u32::from_le_bytes(bytes(entry, 12)) as usize;
        let image = data
            .get(offset..)
            .and_then(|data| data.get(..size))
            .ok_or("Truncated icon image")?;

        // The sizes in the directory are often wrong, the image itself says
        if image.starts_with(PNG_SIGNATURE) {
            if image.len() < 24 {
                return Err("Truncated icon image".into());
            }
            let width = u32::from_be_bytes(bytes(image, 16));
            let height = u32::from_be_bytes(bytes(image, 20));
            Ok(Entry {
                data: image,
                pixels: f64::from(width) * f64::from(height),
                bits_per_pixel: 32,
            })
        } else {
            if image.len() < 40 {
                return Err("Truncated icon image".into());
            }
            let width = i32::from_le_bytes(bytes(image, 4));
            // Twice the height, for the color and the transparency mask
            let height = i32::from_le_bytes(bytes(image, 8));
            Ok(Entry {
                data: image,
                pixels: f64::from(width) * f64::from(height) / 2.0,
                bits_per_pixel: u16::from_le_bytes(bytes(image, 14)),
            })
        }
    });
    entries.collect()
}

/// A bitmap without its file header, which is followed by a mask that says
/// which pixels are transparent
fn decode_bitmap(data: &[u8]) -> Result<Frames> {
    let u32_at = |at| u32::from_le_bytes(bytes(data, at));
    let header_size = u32_at(0) as usize;
    let width = u32_at(4) as i32;
    let stored_height = u32_at(8) as i32;
    let bits_per_pixel = usize::from(u16::from_le_bytes(bytes(data, 14)));
    let compression = u32_at(16);
    let colors_used = u32_at(32) as usize;

    if header_size < 40 || header_size > data.len() {
        return Err("Unsupported icon image".into());
    }
    // Always stored bottom-up, with the mask making up the other half
    if width <= 0 || stored_height <= 0 || stored_height % 2 != 0 {
        return Err("Invalid icon image size".into());
    }
    let (width, height) = (width as usize, stored_height as usize / 2);
    if width as u64 * height as u64 > MAX_PIXELS {
        return Err("Icon image too large".into());
    }
    if !matches!(bits_per_pixel, 1 | 4 | 8 | 24 | 32) || compression != BI_RGB {
        return Err(format!("Unsupported icon image with {bits_per_pixel} bits").into());
    }

    let has_palette = bits_per_pixel <= 8;
    let palette_size = match colors_used {
        _ if !has_palette => 0,
        0 => 1 << bits_per_pixel,
        colors if colors > 1 << bits_per_pixel => return Err("Invalid icon palette".into()),
        colors => colors,
    };
    let color_stride = (bits_per_pixel * width).div_ceil(32) * 4;
    let mask_stride = width.div_ceil(32) * 4;

    let truncated = "Truncated icon image";
    let data = &data[header_size..];
    let (palette, data) = data.split_at_checked(palette_size * 4).ok_or(truncated)?;
    // As BGRX
    let palette = palette.as_chunks::<4>().0;
    let (colors, data) = data
        .split_at_checked(color_stride * height)
        .ok_or(truncated)?;
    // Some 32 bit icons leave the mask out, their alpha is enough
    let mask = data.get(..mask_stride * height);
    if mask.is_none() && bits_per_pixel != 32 {
        return Err(truncated.into());
    }

    let mut image = Frames::still(width, height, 4)?;
    let targets = image.pixels.chunks_exact_mut(width * 4);
    let mut any_alpha = false;
    for (target, row) in targets.zip(colors.chunks_exact(color_stride).rev()) {
        for (x, pixel) in target.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            *pixel = if has_palette {
                let bit = x * bits_per_pixel;
                let index = row[bit / 8] >> (8 - bits_per_pixel - bit % 8);
                let index = usize::from(index) & ((1 << bits_per_pixel) - 1);
                let [b, g, r, _] = *palette.get(index).ok_or("Icon color out of range")?;
                [r, g, b, 255]
            } else if bits_per_pixel == 24 {
                let [b, g, r] = bytes(row, x * 3);
                [r, g, b, 255]
            } else {
                let [b, g, r, a] = bytes(row, x * 4);
                any_alpha |= a != 0;
                [r, g, b, a]
            };
        }
    }

    // The mask says which pixels are transparent, unless 32 bit pixels say so
    // themselves
    if let Some(mask) = mask
        && !any_alpha
    {
        let targets = image.pixels.chunks_exact_mut(width * 4);
        for (target, row) in targets.zip(mask.chunks_exact(mask_stride).rev()) {
            for (x, pixel) in target.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let is_transparent = row[x / 8] >> (7 - x % 8) & 1 == 1;
                pixel[3] = if is_transparent { 0 } else { 255 };
            }
        }
    }
    Ok(image)
}

/// Writes an icon of a PNG image
pub fn encode(png: &[u8], width: usize, height: usize) -> Result<Vec<u8>> {
    if width > MAX_SIZE || height > MAX_SIZE {
        return Err("Icon images are at most 256 pixels wide and high".into());
    }
    let mut out = Vec::new();
    out.extend(0u16.to_le_bytes());
    out.extend(TYPE_ICON.to_le_bytes());
    out.extend(1u16.to_le_bytes()); // One image
    // 0 stands for 256
    out.extend([width as u8, height as u8, 0, 0]);
    out.extend(1u16.to_le_bytes()); // Color planes
    out.extend(32u16.to_le_bytes()); // Bits per pixel
    out.extend((png.len() as u32).to_le_bytes());
    out.extend(((DIRECTORY_SIZE + ENTRY_SIZE) as u32).to_le_bytes());
    out.extend(png);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::test_images::{assert_image, error};
    use super::*;

    /// The start of a PNG image, which is all that is looked at here
    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut png = PNG_SIGNATURE.to_vec();
        png.extend(b"\0\0\0\x0dIHDR");
        png.extend(width.to_be_bytes());
        png.extend(height.to_be_bytes());
        png
    }

    /// A bitmap as stored in an icon: a header saying twice the height, the
    /// palette, the colors bottom-up, and the transparency mask
    #[derive(Default)]
    struct Bitmap<'a> {
        width: i32,
        height: i32,
        bits: u16,
        palette: &'a [[u8; 3]],
        /// From the top
        rows: &'a [&'a [u8]],
        mask: &'a [&'a [u8]],
    }

    impl Bitmap<'_> {
        fn build(&self) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend(40u32.to_le_bytes());
            out.extend(self.width.to_le_bytes());
            out.extend((self.height * 2).to_le_bytes());
            out.extend(1u16.to_le_bytes());
            out.extend(self.bits.to_le_bytes());
            out.extend([0; 16]);
            out.extend((self.palette.len() as u32).to_le_bytes());
            out.extend([0; 4]);
            out.extend(self.palette.iter().flat_map(|[r, g, b]| [*b, *g, *r, 0]));
            for row in self.rows.iter().rev().chain(self.mask.iter().rev()) {
                out.extend(*row);
                out.resize(out.len() + row.len().next_multiple_of(4) - row.len(), 0);
            }
            out
        }
    }

    fn icon(kind: u16, images: &[Vec<u8>]) -> Vec<u8> {
        let mut out = vec![0, 0];
        out.extend(kind.to_le_bytes());
        out.extend((images.len() as u16).to_le_bytes());
        let mut offset = DIRECTORY_SIZE + images.len() * ENTRY_SIZE;
        for image in images {
            out.extend([0; 8]);
            out.extend((image.len() as u32).to_le_bytes());
            out.extend((offset as u32).to_le_bytes());
            offset += image.len();
        }
        out.extend(images.concat());
        out
    }

    fn assert_bitmap(icon: &[u8], size: (usize, usize), pixels: &[u8]) {
        match decode(icon).unwrap() {
            Icon::Png(_) => panic!("expected a bitmap"),
            Icon::Bitmap(image) => assert_image(&image, size, 4, pixels),
        }
    }

    fn assert_png(icon: &[u8], expected: &[u8]) {
        match decode(icon).unwrap() {
            Icon::Png(png) => assert_eq!(png, expected),
            Icon::Bitmap(_) => panic!("expected a PNG image"),
        }
    }

    #[test]
    fn writes_icons_that_it_reads_back_the_same() {
        let image = png(48, 32);
        let encoded = encode(&image, 48, 32).unwrap();
        assert_eq!(encoded[..8], [0, 0, 1, 0, 1, 0, 48, 32]);
        assert_png(&encoded, &image);

        // 256 is written as 0
        let encoded = encode(&png(256, 256), 256, 256).unwrap();
        assert_eq!(encoded[6..8], [0, 0]);
        assert!(encode(&png(257, 256), 257, 256).is_err());
        assert!(encode(&png(256, 257), 256, 257).is_err());
    }

    #[test]
    fn picks_the_largest_image_with_the_most_colors() {
        let pngs = [png(16, 16), png(48, 48), png(32, 32)];
        assert_png(&icon(TYPE_ICON, &pngs), &pngs[1]);

        let small = Bitmap {
            width: 1,
            height: 1,
            bits: 24,
            rows: &[&[0, 0, 255]],
            mask: &[&[0]],
            ..Default::default()
        }
        .build();
        let large = Bitmap {
            width: 2,
            height: 1,
            bits: 24,
            rows: &[&[0, 255, 0, 0, 255, 0]],
            mask: &[&[0]],
            ..Default::default()
        }
        .build();
        let large_grey = Bitmap {
            width: 2,
            height: 1,
            bits: 1,
            palette: &[[9; 3]],
            rows: &[&[0]],
            mask: &[&[0]],
        }
        .build();
        let images = [small.clone(), large_grey, large, small];
        let green = [0, 255, 0, 255, 0, 255, 0, 255];
        assert_bitmap(&icon(TYPE_ICON, &images), (2, 1), &green);
    }

    #[test]
    fn uses_the_mask_of_32_bit_images_only_without_alpha() {
        let mut image = Bitmap {
            width: 2,
            height: 2,
            bits: 32,
            rows: &[
                &[3, 2, 1, 255, 6, 5, 4, 128],
                &[9, 8, 7, 0, 12, 11, 10, 255],
            ],
            ..Default::default()
        };
        let expected = [1, 2, 3, 255, 4, 5, 6, 128, 7, 8, 9, 0, 10, 11, 12, 255];
        assert_bitmap(&icon(TYPE_ICON, &[image.build()]), (2, 2), &expected);
        // The second pixel of the first row is transparent
        image.mask = &[&[0b01000000], &[0]];
        assert_bitmap(&icon(TYPE_ICON, &[image.build()]), (2, 2), &expected);

        image.rows = &[&[3, 2, 1, 0, 6, 5, 4, 0], &[9, 8, 7, 0, 12, 11, 10, 0]];
        let expected = [1, 2, 3, 255, 4, 5, 6, 0, 7, 8, 9, 255, 10, 11, 12, 255];
        assert_bitmap(&icon(TYPE_ICON, &[image.build()]), (2, 2), &expected);
    }

    #[test]
    fn reads_palette_and_24_bit_images_with_their_mask() {
        let mut image = Bitmap {
            width: 2,
            height: 2,
            bits: 8,
            palette: &[[0, 0, 0], [255, 0, 0], [0, 255, 0]],
            rows: &[&[1, 2], &[0, 1]],
            mask: &[&[0b10000000], &[0]],
        };
        let expected = [255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 0, 255, 255, 0, 0, 255];
        assert_bitmap(&icon(TYPE_ICON, &[image.build()]), (2, 2), &expected);
        image.bits = 4;
        image.rows = &[&[0x12], &[0x01]];
        assert_bitmap(&icon(TYPE_ICON, &[image.build()]), (2, 2), &expected);

        image = Bitmap {
            bits: 1,
            palette: &[[0; 3], [255; 3]],
            rows: &[&[0b10000000], &[0b01000000]],
            ..image
        };
        let expected = [
            255, 255, 255, 0, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255,
        ];
        assert_bitmap(&icon(TYPE_ICON, &[image.build()]), (2, 2), &expected);

        let image = Bitmap {
            width: 1,
            height: 1,
            bits: 24,
            rows: &[&[3, 2, 1]],
            mask: &[&[0]],
            ..Default::default()
        };
        assert_bitmap(
            &icon(TYPE_CURSOR, &[image.build()]),
            (1, 1),
            &[1, 2, 3, 255],
        );
    }

    #[test]
    fn refuses_invalid_icons() {
        let image = Bitmap {
            width: 1,
            height: 1,
            bits: 24,
            rows: &[&[0, 0, 0]],
            mask: &[&[0]],
            ..Default::default()
        }
        .build();
        let changed = |at: usize, value: u32| {
            let mut image = image.clone();
            image[at..at + 4].copy_from_slice(&value.to_le_bytes());
            decode(&icon(TYPE_ICON, &[image])).map(|_| ())
        };
        assert!(changed(0, 40).is_ok());
        assert!(changed(0, 39).is_err());
        assert!(changed(0, u32::MAX).is_err());
        assert!(error(changed(16, 1)).contains("Unsupported"));
        // Odd, negative and huge sizes
        assert!(error(changed(8, 3)).contains("size"));
        assert!(error(changed(8, u32::MAX)).contains("size"));
        assert!(error(changed(4, i32::MIN as u32)).contains("size"));
        assert!(error(changed(4, i32::MAX as u32)).contains("too large"));
        // 16 bits per pixel
        assert!(error(changed(12, 1 | 16 << 16)).contains("16 bits"));

        assert!(decode(&icon(3, std::slice::from_ref(&image))).is_err());
        assert!(error(decode(&icon(TYPE_ICON, &[]))).contains("without images"));
        assert!(decode(b"").is_err());

        let valid = icon(TYPE_ICON, &[image]);
        for length in 0..valid.len() {
            assert!(decode(&valid[..length]).is_err(), "{length} bytes");
        }
    }

    #[test]
    fn refuses_colors_that_are_not_in_the_palette() {
        let mut image = Bitmap {
            width: 1,
            height: 1,
            bits: 8,
            palette: &[[1, 2, 3]],
            rows: &[&[1]],
            mask: &[&[0]],
        }
        .build();
        let outside = decode(&icon(TYPE_ICON, &[image.clone()])).map(|_| ());
        assert!(error(outside).contains("out of range"));
        image[32..36].copy_from_slice(&257u32.to_le_bytes());
        let too_many = decode(&icon(TYPE_ICON, &[image])).map(|_| ());
        assert!(error(too_many).contains("palette"));
    }
}
