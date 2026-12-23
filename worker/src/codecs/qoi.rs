//! The "Quite OK Image" format, following the specification at
//! <https://qoiformat.org/qoi-specification.pdf>. Picsur stores still images
//! this way when it does not keep the file that was uploaded.

use super::{bytes, check_writable, is_valid_size};
use crate::Result;
use crate::frames::Frames;

const MAGIC: &[u8] = b"qoif";
const HEADER_SIZE: usize = 14;
const END_MARKER: [u8; 8] = [0, 0, 0, 0, 0, 0, 0, 1];

const OP_INDEX: u8 = 0x00; // 00xxxxxx
const OP_DIFF: u8 = 0x40; // 01xxxxxx
const OP_LUMA: u8 = 0x80; // 10xxxxxx
const OP_RUN: u8 = 0xc0; // 11xxxxxx
const OP_RGB: u8 = 0xfe;
const OP_RGBA: u8 = 0xff;
const LONGEST_RUN: u8 = 62;

type Color = [u8; 4];
const START: Color = [0, 0, 0, 255];

/// Where a color goes in the index of the ones seen before
fn hash([r, g, b, a]: Color) -> usize {
    (usize::from(r) * 3 + usize::from(g) * 5 + usize::from(b) * 7 + usize::from(a) * 11) % 64
}

pub fn encode(image: &Frames) -> Result<Vec<u8>> {
    check_writable(image, "QOI")?;
    let Frames {
        width,
        height,
        channels,
        ..
    } = *image;
    if !is_valid_size(width as u64, height as u64) {
        return Err("Invalid QOI dimensions".into());
    }

    // Worst case every pixel is stored as it is
    let mut out = Vec::new();
    out.try_reserve_exact(HEADER_SIZE + width * height * (channels + 1) + END_MARKER.len())?;
    out.extend(MAGIC);
    out.extend((width as u32).to_be_bytes());
    out.extend((height as u32).to_be_bytes());
    out.push(channels as u8);
    out.push(0); // sRGB with linear alpha
    if channels == 4 {
        encode_pixels::<4>(&image.pixels, &mut out);
    } else {
        encode_pixels::<3>(&image.pixels, &mut out);
    }
    out.extend(END_MARKER);
    out.shrink_to_fit();
    Ok(out)
}

fn encode_pixels<const CHANNELS: usize>(pixels: &[u8], out: &mut Vec<u8>) {
    let mut index = [[0; 4]; 64];
    let mut previous = START;
    let mut run = 0;

    for pixel in pixels.as_chunks::<CHANNELS>().0 {
        let mut color = previous;
        color[..CHANNELS].copy_from_slice(pixel);

        if color == previous {
            run += 1;
            if run == LONGEST_RUN {
                out.push(OP_RUN | (run - 1));
                run = 0;
            }
            continue;
        }
        if run > 0 {
            out.push(OP_RUN | (run - 1));
            run = 0;
        }

        let [r, g, b, a] = color;
        let hash = hash(color);
        if index[hash] == color {
            out.push(OP_INDEX | hash as u8);
        } else if a == previous[3] {
            index[hash] = color;
            // Differences wrap around, as the spec works with 8 bit arithmetic
            let difference = |i: usize| i16::from(color[i].wrapping_sub(previous[i]) as i8);
            let (dr, dg, db) = (difference(0), difference(1), difference(2));
            let (dr_dg, db_dg) = (dr - dg, db - dg);

            let small = -2..2;
            let luma = -8..8;
            if small.contains(&dr) && small.contains(&dg) && small.contains(&db) {
                out.push(OP_DIFF | ((dr + 2) << 4 | (dg + 2) << 2 | (db + 2)) as u8);
            } else if (-32..32).contains(&dg) && luma.contains(&dr_dg) && luma.contains(&db_dg) {
                let green = OP_LUMA | (dg + 32) as u8;
                out.extend_from_slice(&[green, ((dr_dg + 8) << 4 | (db_dg + 8)) as u8]);
            } else {
                out.extend_from_slice(&[OP_RGB, r, g, b]);
            }
        } else {
            index[hash] = color;
            out.extend_from_slice(&[OP_RGBA, r, g, b, a]);
        }
        previous = color;
    }
    if run > 0 {
        out.push(OP_RUN | (run - 1));
    }
}

pub fn decode(data: &[u8]) -> Result<Frames> {
    if data.len() < HEADER_SIZE || !data.starts_with(MAGIC) {
        return Err("Not a QOI image".into());
    }
    let width = u32::from_be_bytes(bytes(data, 4));
    let height = u32::from_be_bytes(bytes(data, 8));
    let channels = usize::from(data[12]);
    if channels != 3 && channels != 4 {
        return Err("Invalid QOI channel count".into());
    }
    if !is_valid_size(width.into(), height.into()) {
        return Err("Invalid QOI dimensions".into());
    }

    let mut image = Frames::still(width as usize, height as usize, channels)?;
    if channels == 4 {
        decode_pixels::<4>(data, &mut image.pixels);
    } else {
        decode_pixels::<3>(data, &mut image.pixels);
    }
    Ok(image)
}

fn decode_pixels<const CHANNELS: usize>(data: &[u8], pixels: &mut [u8]) {
    let mut index = [[0; 4]; 64];
    let mut color = START;
    let mut run = 0;
    let mut at = HEADER_SIZE;
    // Enough of it is left at the last operation to read all it could need
    let end = data.len() - END_MARKER.len();

    for pixel in pixels.as_chunks_mut::<CHANNELS>().0 {
        if run > 0 {
            run -= 1;
        } else if at < end {
            let [op, operands @ ..] = bytes::<5>(data, at);
            at += 1;
            let [r, g, b, a] = color;
            match op {
                OP_RGB => {
                    color = [operands[0], operands[1], operands[2], a];
                    at += 3;
                }
                OP_RGBA => {
                    color = operands;
                    at += 4;
                }
                OP_INDEX..OP_DIFF => color = index[usize::from(op)],
                OP_DIFF..OP_LUMA => {
                    let add = |value: u8, shift: u8| {
                        let difference = (op >> shift) & 0x03;
                        value.wrapping_add(difference).wrapping_sub(2)
                    };
                    color = [add(r, 4), add(g, 2), add(b, 0), a];
                }
                OP_LUMA..OP_RUN => {
                    let green = (op & 0x3f).wrapping_sub(32);
                    let add = |value: u8, difference| {
                        value
                            .wrapping_add(green)
                            .wrapping_add(difference)
                            .wrapping_sub(8)
                    };
                    let g = g.wrapping_add(green);
                    color = [add(r, operands[0] >> 4), g, add(b, operands[0] & 0x0f), a];
                    at += 1;
                }
                // The current pixel is the first of the run
                OP_RUN.. => run = op & 0x3f,
            }
            index[hash(color)] = color;
        }
        // Like the reference decoder, truncated data repeats the last pixel

        pixel.copy_from_slice(&color[..CHANNELS]);
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_images::{assert_image, error, image, noise};
    use super::*;

    /// Images with runs, gradients and repeated colors, so every operation gets
    /// used
    fn pattern(width: usize, height: usize, channels: usize) -> Vec<u8> {
        let mut pixels = Vec::new();
        for i in 0..width * height {
            let (x, y) = (i % width, i / width);
            let color = [
                x * 3,
                if y.is_multiple_of(3) { 7 } else { x ^ y },
                if x < width / 2 { 50 } else { 51 },
                if y.is_multiple_of(2) { 255 } else { x * 5 },
            ];
            pixels.extend(color[..channels].iter().map(|value| *value as u8));
        }
        pixels
    }

    fn file(width: u32, height: u32, channels: u8, operations: &[u8]) -> Vec<u8> {
        let mut file = MAGIC.to_vec();
        file.extend(width.to_be_bytes());
        file.extend(height.to_be_bytes());
        file.extend([channels, 0]);
        file.extend(operations);
        file.extend(END_MARKER);
        file
    }

    #[test]
    fn round_trips_images() {
        for (width, height, channels) in
            [(1, 1, 3), (1, 1, 4), (7, 3, 3), (64, 64, 4), (200, 31, 3)]
        {
            let count = width * height * channels;
            for pixels in [pattern(width, height, channels), noise(count)] {
                let encoded = encode(&image(width, height, channels, &pixels)).unwrap();
                let decoded = decode(&encoded).unwrap();
                assert_image(&decoded, (width, height), channels, &pixels);
            }
        }
    }

    #[test]
    fn writes_the_header_and_end_marker() {
        let encoded = encode(&image(3, 5, 4, &[0; 60])).unwrap();
        assert_eq!(encoded[..14], *b"qoif\0\0\0\x03\0\0\0\x05\x04\0");
        assert_eq!(encoded[encoded.len() - 8..], END_MARKER);
    }

    #[test]
    fn compresses_runs() {
        let pixels = vec![0x42; 1000 * 1000 * 3];
        let encoded = encode(&image(1000, 1000, 3, &pixels)).unwrap();
        // One color, and runs of 62 for the rest
        assert_eq!(encoded.len(), 14 + 4 + 999_999usize.div_ceil(62) + 8);
        assert_image(&decode(&encoded).unwrap(), (1000, 1000), 3, &pixels);
    }

    #[test]
    fn uses_every_operation() {
        // Follows the table in the specification
        let pixels = [
            [0, 0, 0, 255],     // the same as the start: a run
            [0, 0, 0, 255],     // that goes on
            [1, 254, 255, 255], // -2 to 1 away, wrapping around: a difference
            [30, 25, 20, 255],  // green 27 more, the others close to that: luma
            [100, 0, 200, 255], // far away
            [100, 0, 200, 9],   // with other alpha
            [1, 254, 255, 255], // seen before
            [1, 254, 255, 255], // a run at the end
        ];
        let encoded = encode(&image(4, 2, 4, pixels.as_flattened())).unwrap();
        let expected = [
            &[OP_RUN | 1][..],
            &[OP_DIFF | (3 << 4) | 1],
            &[OP_LUMA | (27 + 32), ((29 - 27 + 8) << 4) | (21 + 8 - 27)],
            &[OP_RGB, 100, 0, 200],
            &[OP_RGBA, 100, 0, 200, 9],
            &[OP_INDEX | hash([1, 254, 255, 255]) as u8],
            &[OP_RUN],
        ];
        assert_eq!(encoded, file(4, 2, 4, &expected.concat()));
        assert_image(&decode(&encoded).unwrap(), (4, 2), 4, pixels.as_flattened());
    }

    #[test]
    fn decodes_an_image_written_by_hand() {
        let operations = [
            &[OP_RGB, 1, 2, 3][..],
            &[OP_RUN | 1],                        // twice more
            &[OP_DIFF | (3 << 4) | (2 << 2) | 1], // +1, 0 and -1: 2, 2, 2
            &[OP_LUMA | 32, (8 << 4) | 8],        // no change
            &[OP_INDEX | hash([1, 2, 3, 255]) as u8],
        ];
        let decoded = decode(&file(3, 2, 3, &operations.concat())).unwrap();
        let expected = [1, 2, 3, 1, 2, 3, 1, 2, 3, 2, 2, 2, 2, 2, 2, 1, 2, 3];
        assert_image(&decoded, (3, 2), 3, &expected);
    }

    #[test]
    fn repeats_the_last_pixel_of_truncated_images() {
        let encoded = file(2, 2, 3, &[OP_RGB, 1, 2, 3]);
        let decoded = decode(&encoded).unwrap();
        assert_image(&decoded, (2, 2), 3, &[1, 2, 3].repeat(4));
        // Without any pixels, or even the end marker, there is only the start
        for length in 14..=22 {
            let decoded = decode(&encoded[..length]).unwrap();
            assert_image(&decoded, (2, 2), 3, &[0; 12]);
        }
    }

    #[test]
    fn refuses_invalid_images() {
        assert!(decode(b"not a qoi image at all").is_err());
        assert!(decode(&file(1, 1, 4, &[])[..13]).is_err());
        assert!(decode(b"").is_err());
        // A tiny file claiming to be huge must not allocate 40GB
        for (width, height) in [(100_000, 100_000), (u32::MAX, u32::MAX), (0, 1), (1, 0)] {
            assert!(error(decode(&file(width, height, 4, &[]))).contains("dimensions"));
        }
        assert!(error(decode(&file(1, 1, 2, &[]))).contains("channel"));
    }
}
