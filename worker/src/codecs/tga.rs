//! Truevision TGA images, following the TGA 2.0 specification
//!
//! Supported for decoding: color-mapped, true color and greyscale images, run
//! length encoded or not, with 8, 15, 16, 24 and 32 bits per pixel, in any of
//! the four orientations. Written as uncompressed 24 or 32 bit images.

use super::{bytes, check_writable, is_valid_size};
use crate::Result;
use crate::frames::Frames;
use crate::vips::Buffer;

const HEADER_SIZE: usize = 18;
const FOOTER_SIZE: usize = 26;
const SIGNATURE: &[u8; 18] = b"TRUEVISION-XFILE.\0";

const TYPE_COLOR_MAPPED: u8 = 1;
const TYPE_TRUE_COLOR: u8 = 2;
const TYPE_GREYSCALE: u8 = 3;
const RLE: u8 = 8;

const DESCRIPTOR_ALPHA_BITS: u8 = 0x0f;
const DESCRIPTOR_RIGHT_TO_LEFT: u8 = 0x10;
const DESCRIPTOR_TOP_TO_BOTTOM: u8 = 0x20;
// Interleaving was never used, and nothing else is allowed there
const DESCRIPTOR_UNUSED: u8 = 0xc0;

struct Header {
    /// One of the types above
    kind: u8,
    rle: bool,
    id_length: usize,
    has_color_map: bool,
    color_map_start: usize,
    color_map_length: usize,
    color_map_depth: u8,
    width: usize,
    height: usize,
    depth: u8,
    descriptor: u8,
}

impl Header {
    /// None when it is not the header of a TGA image Picsur can decode
    fn read(data: &[u8]) -> Option<Self> {
        if data.len() < HEADER_SIZE {
            return None;
        }
        let u16_at = |at| usize::from(u16::from_le_bytes(bytes(data, at)));
        let header = Self {
            kind: data[2] & !RLE,
            rle: data[2] & RLE != 0,
            id_length: data[0].into(),
            has_color_map: data[1] == 1,
            color_map_start: u16_at(3),
            color_map_length: u16_at(5),
            color_map_depth: data[7],
            width: u16_at(12),
            height: u16_at(14),
            depth: data[16],
            descriptor: data[17],
        };

        let is_color = |depth| matches!(depth, 15 | 16 | 24 | 32);
        let is_supported = match header.kind {
            TYPE_COLOR_MAPPED => {
                header.has_color_map && header.color_map_length > 0 && header.depth == 8
            }
            TYPE_TRUE_COLOR => is_color(header.depth),
            TYPE_GREYSCALE => matches!(header.depth, 8 | 16),
            _ => false,
        };
        // A color map that is not used can still be there, then it is skipped
        let is_valid = data[1] <= 1
            && (!header.has_color_map || is_color(header.color_map_depth))
            && header.width > 0
            && header.height > 0
            && header.descriptor & DESCRIPTOR_UNUSED == 0;
        (is_supported && is_valid).then_some(header)
    }
}

fn bytes_for(depth: u8) -> usize {
    usize::from(depth).div_ceil(8)
}

/// Reads a pixel of 2, 3 or 4 bytes as RGBA
fn read_color(pixel: &[u8]) -> [u8; 4] {
    match *pixel {
        [low, high] => {
            let value = u16::from_le_bytes([low, high]);
            // 5 bits to 8, by repeating the highest bits, so 0 stays 0 and 31
            // becomes 255
            let expand = |shift| {
                let value = (value >> shift) as u8 & 0x1f;
                value << 3 | value >> 2
            };
            let alpha = if value & 0x8000 != 0 { 255 } else { 0 };
            [expand(10), expand(5), expand(0), alpha]
        }
        [b, g, r] => [r, g, b, 255],
        [b, g, r, a] => [r, g, b, a],
        _ => unreachable!("the header has a depth for one of these"),
    }
}

pub fn decode(data: &[u8]) -> Result<Frames> {
    let header = Header::read(data).ok_or("Not a supported TGA image")?;
    let Header { width, height, .. } = header;
    if !is_valid_size(width as u64, height as u64) {
        return Err(format!("TGA image is too large: {width}x{height}").into());
    }
    let mut data = data
        .get(HEADER_SIZE + header.id_length..)
        .ok_or("Truncated TGA image data")?;

    // The color map, as RGBA
    let mut color_map = Vec::new();
    if header.has_color_map {
        let entry_size = bytes_for(header.color_map_depth);
        let (map, rest) = data
            .split_at_checked(header.color_map_length * entry_size)
            .ok_or("Truncated TGA color map")?;
        color_map.extend(map.chunks_exact(entry_size).map(read_color));
        data = rest;
    }

    // The pixel values as they are stored, run length decoded when needed
    let pixel_size = bytes_for(header.depth);
    let row_size = width * pixel_size;
    let unpacked;
    let values = if header.rle {
        unpacked = unpack(data, pixel_size, row_size * height)?;
        &*unpacked
    } else {
        data.get(..row_size * height)
            .ok_or("Truncated TGA image data")?
    };

    // Put them in the usual order, left to right and top to bottom
    let mut image = Frames::still(width, height, 4)?;
    let pixels = image.pixels.as_chunks_mut::<4>().0;
    for (row, values) in values.chunks_exact(row_size).enumerate() {
        let top_to_bottom = header.descriptor & DESCRIPTOR_TOP_TO_BOTTOM != 0;
        let y = if top_to_bottom { row } else { height - 1 - row };
        let pixels = &mut pixels[y * width..][..width];
        for (pixel, value) in pixels.iter_mut().zip(values.chunks_exact(pixel_size)) {
            *pixel = match header.kind {
                TYPE_COLOR_MAPPED => usize::from(value[0])
                    .checked_sub(header.color_map_start)
                    .and_then(|index| color_map.get(index).copied())
                    .ok_or("TGA color index out of range")?,
                TYPE_GREYSCALE => {
                    let alpha = value.get(1).copied().unwrap_or(255);
                    [value[0], value[0], value[0], alpha]
                }
                _ => read_color(value),
            };
        }
        if header.descriptor & DESCRIPTOR_RIGHT_TO_LEFT != 0 {
            pixels.reverse();
        }
    }

    // Alpha only counts when the header says so, or for 32 bits when it is not
    // left all zeroes, which many writers do even though it says there is none
    let depth = match header.kind {
        TYPE_COLOR_MAPPED => header.color_map_depth,
        _ => header.depth,
    };
    let can_have_alpha = match depth {
        32 => true,
        16 if header.kind == TYPE_GREYSCALE => true,
        15 | 16 => header.descriptor & DESCRIPTOR_ALPHA_BITS != 0,
        _ => false,
    };
    if can_have_alpha && pixels.iter().any(|pixel| pixel[3] != 0) {
        Ok(image)
    } else {
        Ok(image.without_alpha())
    }
}

/// Undoes the run length encoding of an image
fn unpack(mut data: &[u8], pixel_size: usize, size: usize) -> Result<Buffer> {
    let mut unpacked = Buffer::zeroed(size)?;
    let mut rest = &mut *unpacked;
    while !rest.is_empty() {
        let (packet, after) = data.split_first().ok_or("Truncated TGA image data")?;
        let size = (usize::from(packet & 0x7f) + 1) * pixel_size;
        // Packets may run past the end of a row, but not past the image
        let run;
        (run, rest) = rest.split_at_mut_checked(size).ok_or("Invalid TGA run")?;

        // Either one pixel to repeat, or all of them
        let stored = if packet & 0x80 != 0 { pixel_size } else { size };
        let (pixels, after) = after
            .split_at_checked(stored)
            .ok_or("Truncated TGA image data")?;
        for target in run.chunks_exact_mut(stored) {
            target.copy_from_slice(pixels);
        }
        data = after;
    }
    Ok(unpacked)
}

/// Writes an uncompressed true color image, top to bottom, with the footer of
/// TGA 2.0 files so it can be recognised again
pub fn encode(image: &Frames) -> Result<Vec<u8>> {
    let Frames { width, height, .. } = *image;
    let (Ok(short_width), Ok(short_height)) = (u16::try_from(width), u16::try_from(height)) else {
        return Err(format!("Too large for TGA: {width}x{height}").into());
    };
    check_writable(image, "TGA")?;
    let has_alpha = image.channels == 4;

    let mut out = Vec::new();
    out.try_reserve_exact(HEADER_SIZE + image.pixels.len() + FOOTER_SIZE)?;
    out.extend([0, 0, TYPE_TRUE_COLOR]);
    out.extend([0; 9]);
    out.extend(short_width.to_le_bytes());
    out.extend(short_height.to_le_bytes());
    out.push(image.channels as u8 * 8);
    out.push(DESCRIPTOR_TOP_TO_BOTTOM | if has_alpha { 8 } else { 0 });

    // Stored as BGR(A)
    if has_alpha {
        let pixels = image.pixels.as_chunks().0;
        out.extend(pixels.iter().flat_map(|[r, g, b, a]| [*b, *g, *r, *a]));
    } else {
        let pixels = image.pixels.as_chunks().0;
        out.extend(pixels.iter().flat_map(|[r, g, b]| [*b, *g, *r]));
    }

    // No extension or developer area
    out.extend([0; 8]);
    out.extend(SIGNATURE);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::test_images::{assert_image, error, image, noise};
    use super::*;

    #[derive(Default)]
    struct TestHeader {
        id_length: u8,
        color_map_type: u8,
        kind: u8,
        color_map_start: u16,
        color_map_length: u16,
        color_map_depth: u8,
        width: u16,
        height: u16,
        depth: u8,
        descriptor: u8,
    }

    impl TestHeader {
        /// The file with this header, and these bytes after it
        fn with(&self, data: &[u8]) -> Vec<u8> {
            let mut file = vec![self.id_length, self.color_map_type, self.kind];
            file.extend(self.color_map_start.to_le_bytes());
            file.extend(self.color_map_length.to_le_bytes());
            file.push(self.color_map_depth);
            file.extend([0; 4]);
            file.extend(self.width.to_le_bytes());
            file.extend(self.height.to_le_bytes());
            file.extend([self.depth, self.descriptor]);
            file.extend(data);
            file
        }
    }

    #[test]
    fn round_trips_images() {
        for channels in [3, 4] {
            // Random alpha is never all zeroes
            let pixels = noise(7 * 5 * channels);
            let encoded = encode(&image(7, 5, channels, &pixels)).unwrap();
            assert_eq!(encoded.len(), encoded.capacity());
            assert!(encoded.ends_with(SIGNATURE));
            assert_image(&decode(&encoded).unwrap(), (7, 5), channels, &pixels);
        }
    }

    #[test]
    fn decodes_every_orientation() {
        let expected: [(u8, [u8; 12]); 4] = [
            (0x00, [7, 8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6]),
            (0x10, [10, 11, 12, 7, 8, 9, 4, 5, 6, 1, 2, 3]),
            (0x20, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
            (0x30, [4, 5, 6, 1, 2, 3, 10, 11, 12, 7, 8, 9]),
        ];
        for (descriptor, expected) in expected {
            let file = TestHeader {
                kind: 2,
                width: 2,
                height: 2,
                depth: 24,
                descriptor,
                ..Default::default()
            }
            .with(&[3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]);
            assert_image(&decode(&file).unwrap(), (2, 2), 3, &expected);
        }
    }

    #[test]
    fn decodes_run_length_encoded_images_with_runs_across_rows() {
        let file = TestHeader {
            id_length: 2,
            kind: 10,
            width: 3,
            height: 2,
            depth: 32,
            descriptor: 0x28,
            ..Default::default()
        };
        let data = [
            &b"id"[..],
            // 4 times the same pixel, then 2 different ones
            &[0x83, 30, 20, 10, 128],
            &[0x01, 1, 2, 3, 255, 4, 5, 6, 0],
        ];
        let expected = [[10, 20, 30, 128].repeat(4), vec![3, 2, 1, 255, 6, 5, 4, 0]];
        let decoded = decode(&file.with(&data.concat())).unwrap();
        assert_image(&decoded, (3, 2), 4, &expected.concat());
    }

    #[test]
    fn decodes_color_mapped_images() {
        // A palette starting at index 5, of 24 bit BGR colors
        let header = TestHeader {
            kind: 1,
            color_map_type: 1,
            color_map_start: 5,
            color_map_length: 2,
            color_map_depth: 24,
            width: 2,
            height: 1,
            depth: 8,
            descriptor: 0x20,
            ..Default::default()
        };
        let mapped = header.with(&[30, 20, 10, 60, 50, 40, 6, 5]);
        let decoded = decode(&mapped).unwrap();
        assert_image(&decoded, (2, 1), 3, &[40, 50, 60, 10, 20, 30]);

        for index in [4, 7] {
            let outside = header.with(&[30, 20, 10, 60, 50, 40, 6, index]);
            assert!(error(decode(&outside)).contains("out of range"));
        }
    }

    #[test]
    fn decodes_greyscale_images() {
        let grey = TestHeader {
            kind: 11,
            width: 3,
            height: 1,
            depth: 8,
            ..Default::default()
        };
        let decoded = decode(&grey.with(&[0x82, 77])).unwrap();
        assert_image(&decoded, (3, 1), 3, &[77; 9]);

        let grey_alpha = TestHeader {
            kind: 3,
            width: 1,
            height: 1,
            depth: 16,
            ..Default::default()
        };
        let decoded = decode(&grey_alpha.with(&[200, 100])).unwrap();
        assert_image(&decoded, (1, 1), 4, &[200, 200, 200, 100]);
    }

    #[test]
    fn decodes_15_and_16_bit_images() {
        // Red, and a transparent green: A RRRRR GGGGG BBBBB
        let pixels = [0x8000 | (31 << 10), 31u16 << 5].map(u16::to_le_bytes);
        let mut header = TestHeader {
            kind: 2,
            width: 2,
            height: 1,
            depth: 16,
            descriptor: 0x21,
            ..Default::default()
        };
        let decoded = decode(&header.with(pixels.as_flattened())).unwrap();
        assert_image(&decoded, (2, 1), 4, &[255, 0, 0, 255, 0, 255, 0, 0]);

        // Without alpha bits the top bit means nothing
        header.depth = 15;
        header.descriptor = 0x20;
        let decoded = decode(&header.with(pixels.as_flattened())).unwrap();
        assert_image(&decoded, (2, 1), 3, &[255, 0, 0, 0, 255, 0]);
    }

    #[test]
    fn ignores_alpha_that_is_all_zeroes() {
        let file = TestHeader {
            kind: 2,
            width: 2,
            height: 1,
            depth: 32,
            ..Default::default()
        };
        let decoded = decode(&file.with(&[1, 2, 3, 0, 4, 5, 6, 0])).unwrap();
        assert_image(&decoded, (2, 1), 3, &[3, 2, 1, 6, 5, 4]);
    }

    #[test]
    fn skips_a_color_map_that_is_not_used() {
        let file = TestHeader {
            color_map_type: 1,
            color_map_length: 1,
            color_map_depth: 16,
            kind: 2,
            width: 1,
            height: 1,
            depth: 24,
            ..Default::default()
        };
        let decoded = decode(&file.with(&[0xff, 0xff, 3, 2, 1])).unwrap();
        assert_image(&decoded, (1, 1), 3, &[1, 2, 3]);
    }

    #[test]
    fn refuses_invalid_images() {
        assert!(decode(b"not an image at all!").is_err());
        assert!(decode(b"").is_err());

        let mut header = TestHeader {
            kind: 2,
            width: u16::MAX,
            height: u16::MAX,
            depth: 24,
            ..Default::default()
        };
        assert!(error(decode(&header.with(&[]))).contains("too large"));

        // A run past the end of the image
        (header.width, header.height, header.kind) = (2, 1, 10);
        let long_run = header.with(&[0x85, 1, 2, 3]);
        assert!(error(decode(&long_run)).contains("Invalid TGA run"));

        let short_header = TestHeader {
            id_length: 1,
            ..header
        };
        assert!(decode(&short_header.with(&[])).is_err());

        let too_wide = image(0x10000, 1, 3, &vec![0; 0x30000]);
        assert!(error(encode(&too_wide)).contains("Too large"));
    }

    #[test]
    fn refuses_images_that_are_cut_off() {
        let header = TestHeader {
            id_length: 1,
            color_map_type: 1,
            color_map_length: 2,
            color_map_depth: 24,
            kind: 9,
            width: 2,
            height: 2,
            depth: 8,
            ..Default::default()
        };
        let file = header.with(&[0, 1, 2, 3, 4, 5, 6, 0x81, 1, 0x01, 0, 1]);
        assert!(decode(&file).is_ok());
        for length in 0..file.len() {
            assert!(decode(&file[..length]).is_err(), "{length} bytes");
        }
    }
}
