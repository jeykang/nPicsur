//! Animated PNG, following <https://wiki.mozilla.org/APNG_Specification>
//!
//! libvips reads only the first image of an APNG. So its frames are taken out
//! here, each as a PNG of its own that libvips can decode, and put together
//! again the way the specification says. Written the other way around: every
//! frame encoded as a PNG by libvips, and put into one APNG.

use super::{MAX_PIXELS, bytes};
use crate::Result;
use crate::frames::{Frames, Timing};
use crate::vips::Buffer;

const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
/// What a chunk has around its data: its length, type and checksum
const CHUNK_OVERHEAD: usize = 12;
/// The data of an IHDR chunk
type Header = [u8; 13];

/// How long a frame is shown when nothing says so, in milliseconds
const DEFAULT_DELAY: i32 = 100;

struct Chunk<'a> {
    kind: [u8; 4],
    data: &'a [u8],
}

impl Chunk<'_> {
    /// Whether it says how pixel values are to be read, which every frame needs
    fn is_shared(&self) -> bool {
        matches!(
            &self.kind,
            b"PLTE" | b"tRNS" | b"gAMA" | b"cHRM" | b"sRGB" | b"iCCP" | b"sBIT" | b"cICP"
        )
    }

    fn write(&self, out: &mut Vec<u8>) {
        write_chunk(out, &self.kind, &[self.data]);
    }
}

/// The header of a PNG image, and all chunks that come after it
fn read_chunks(file: &[u8]) -> Result<(Header, Vec<Chunk<'_>>)> {
    let mut rest = file.strip_prefix(SIGNATURE).ok_or("Not a PNG image")?;
    let mut chunks = Vec::new();
    while rest.len() >= CHUNK_OVERHEAD {
        let length = u32::from_be_bytes(bytes(rest, 0)) as usize;
        if length > rest.len() - CHUNK_OVERHEAD {
            return Err("Truncated PNG chunk".into());
        }
        let (chunk, after) = rest.split_at(CHUNK_OVERHEAD + length);
        let kind = bytes(chunk, 4);
        let data = &chunk[8..8 + length];
        chunks.push(Chunk { kind, data });
        rest = after;
        if &kind == b"IEND" {
            break;
        }
    }
    if chunks.first().is_none_or(|chunk| &chunk.kind != b"IHDR") {
        return Err("PNG image without a header".into());
    }
    let header = chunks.remove(0).data;
    let header = Header::try_from(header).map_err(|_| "PNG image without a header")?;
    Ok((header, chunks))
}

fn write_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[&[u8]]) {
    let length: usize = data.iter().map(|part| part.len()).sum();
    out.extend((length as u32).to_be_bytes());
    let start = out.len();
    out.extend(kind);
    for part in data {
        out.extend(*part);
    }
    out.extend(crc32(&out[start..]).to_be_bytes());
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut byte = 0;
    while byte < 256 {
        let mut value = byte as u32;
        let mut bit = 0;
        while bit < 8 {
            let polynomial = if value & 1 == 1 { 0xedb8_8320 } else { 0 };
            value = value >> 1 ^ polynomial;
            bit += 1;
        }
        table[byte] = value;
        byte += 1;
    }
    table
};

fn crc32(data: &[u8]) -> u32 {
    !data.iter().fold(!0, |crc, byte| {
        CRC_TABLE[usize::from(crc as u8 ^ byte)] ^ crc >> 8
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Dispose {
    /// Leave the canvas as it is
    None,
    /// Clear the frame's area to transparent black
    Background,
    /// Put the frame's area back to how it was before the frame
    Previous,
}

#[derive(Clone, Copy, PartialEq)]
enum Blend {
    /// Replace the frame's area
    Source,
    /// Draw over what is there
    Over,
}

struct Frame<'a> {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
    // In milliseconds
    delay: i32,
    dispose: Dispose,
    blend: Blend,
    /// The contents of its image data chunks
    data: Vec<&'a [u8]>,
}

impl<'a> Frame<'a> {
    /// Reads a frame control chunk. None when it is not valid on a canvas of
    /// this size.
    fn read(control: &[u8; 26], canvas: (usize, usize)) -> Option<Self> {
        let u32_at = |at| u32::from_be_bytes(bytes(control, at)) as usize;
        let u16_at = |at| u32::from(u16::from_be_bytes(bytes(control, at)));

        let (width, height) = (u32_at(4), u32_at(8));
        let (x, y) = (u32_at(12), u32_at(16));
        let fits = |start: usize, size: usize, limit| {
            size > 0 && start.checked_add(size).is_some_and(|end| end <= limit)
        };
        if !fits(x, width, canvas.0) || !fits(y, height, canvas.1) {
            return None;
        }

        // A denominator of 0 means hundredths of a second
        let denominator = match u16_at(22) {
            0 => 100,
            denominator => denominator,
        };
        Some(Self {
            x,
            y,
            width,
            height,
            // Rounded, at most 65535000
            delay: ((u16_at(20) * 1000 + denominator / 2) / denominator) as i32,
            dispose: match control[24] {
                0 => Dispose::None,
                1 => Dispose::Background,
                2 => Dispose::Previous,
                _ => return None,
            },
            blend: match control[25] {
                0 => Blend::Source,
                1 => Blend::Over,
                _ => return None,
            },
            data: Vec::new(),
        })
    }
}

/// The frames of an APNG, that are not decoded yet
pub struct Animation<'a> {
    width: usize,
    height: usize,
    header: Header,
    shared: Vec<Chunk<'a>>,
    frames: Vec<Frame<'a>>,
    default_data: Vec<&'a [u8]>,
    exif: Option<Chunk<'a>>,
    pub timing: Timing,
}

impl<'a> Animation<'a> {
    pub fn read(file: &'a [u8]) -> Result<Self> {
        let (header, chunks) = read_chunks(file)?;
        let width = u32::from_be_bytes(bytes(&header, 0)) as usize;
        let height = u32::from_be_bytes(bytes(&header, 4)) as usize;
        if width == 0 || height == 0 {
            return Err("Empty PNG image".into());
        }

        let mut animation = Self {
            width,
            height,
            header,
            shared: Vec::new(),
            frames: Vec::new(),
            default_data: Vec::new(),
            exif: None,
            timing: Timing::default(),
        };
        let mut declared_frames = 0;
        let mut pixels = 0u64;

        for chunk in chunks {
            match &chunk.kind {
                b"acTL" => {
                    let control: [u8; 8] = chunk
                        .data
                        .try_into()
                        .map_err(|_| "Invalid APNG acTL chunk")?;
                    declared_frames = u32::from_be_bytes(bytes(&control, 0));
                    animation.timing.plays = u32::from_be_bytes(bytes(&control, 4));
                }
                b"fcTL" => {
                    animation.check_last_frame()?;
                    let control = chunk
                        .data
                        .try_into()
                        .map_err(|_| "Invalid APNG fcTL chunk")?;
                    let frame =
                        Frame::read(control, (width, height)).ok_or("Invalid APNG frame")?;
                    // They are all as large as the canvas once put together
                    pixels = pixels.saturating_add((width as u64).saturating_mul(height as u64));
                    if pixels > MAX_PIXELS {
                        return Err("APNG is too large".into());
                    }
                    animation.timing.delays.push(frame.delay);
                    animation.frames.push(frame);
                }
                b"IDAT" => {
                    animation.default_data.push(chunk.data);
                    // Only part of the animation when a frame control came
                    // before it
                    if let Some(frame) = animation.frames.last_mut() {
                        frame.data.push(chunk.data);
                    }
                }
                b"fdAT" => {
                    // After a sequence number
                    let data = chunk.data.get(4..).ok_or("Invalid APNG fdAT chunk")?;
                    let frame = animation.frames.last_mut();
                    let frame = frame.ok_or("APNG frame data without a frame")?;
                    frame.data.push(data);
                }
                b"eXIf" if animation.exif.is_none() => animation.exif = Some(chunk),
                _ if chunk.is_shared() && animation.default_data.is_empty() => {
                    animation.shared.push(chunk);
                }
                _ => {}
            }
        }
        animation.check_last_frame()?;

        if declared_frames == 0 || animation.frames.is_empty() {
            return Err("APNG without frames".into());
        }
        if animation.default_data.is_empty() {
            return Err("PNG image without data".into());
        }
        Ok(animation)
    }

    fn check_last_frame(&self) -> Result<()> {
        match self.frames.last() {
            Some(frame) if frame.data.is_empty() => Err("APNG frame without data".into()),
            _ => Ok(()),
        }
    }

    /// What programs without APNG support show, which is not always one of the
    /// frames. It has the EXIF data of the animation, which the frames leave
    /// out: they are put together as they are stored, and turned after.
    pub fn default_image(&self) -> Vec<u8> {
        self.png(
            self.width,
            self.height,
            self.exif.as_ref(),
            &self.default_data,
        )
    }

    /// An image in it as a PNG image of its own
    fn png(&self, width: usize, height: usize, exif: Option<&Chunk>, data: &[&[u8]]) -> Vec<u8> {
        let mut header = self.header;
        header[..4].copy_from_slice(&(width as u32).to_be_bytes());
        header[4..8].copy_from_slice(&(height as u32).to_be_bytes());

        let mut out = SIGNATURE.to_vec();
        write_chunk(&mut out, b"IHDR", &[&header]);
        for chunk in self.shared.iter().chain(exif) {
            chunk.write(&mut out);
        }
        for part in data {
            write_chunk(&mut out, b"IDAT", &[part]);
        }
        write_chunk(&mut out, b"IEND", &[]);
        out
    }

    /// Puts the frames together, the way they are shown. `decode` gets every
    /// one as a PNG image, and returns its pixels in RGBA.
    pub fn compose(&self, mut decode: impl FnMut(&[u8]) -> Result<Frames>) -> Result<Frames> {
        let size = self.width * self.height * 4;
        let mut composed = Frames {
            pixels: Buffer::zeroed(size * self.frames.len())?,
            width: self.width,
            height: self.height,
            channels: 4,
            pages: self.frames.len(),
        };
        // What the next frame is drawn on
        let mut canvas = Buffer::zeroed(size)?;

        for (frame, target) in self
            .frames
            .iter()
            .zip(composed.pixels.chunks_exact_mut(size))
        {
            let source = decode(&self.png(frame.width, frame.height, None, &frame.data))?;
            if (source.width, source.height, source.channels) != (frame.width, frame.height, 4) {
                return Err("APNG frame pixels do not match its size".into());
            }

            target.copy_from_slice(&canvas);
            for (row, source) in source.pixels.chunks_exact(frame.width * 4).enumerate() {
                let start = ((frame.y + row) * self.width + frame.x) * 4;
                let area = start..start + frame.width * 4;
                let pixels = target[area.clone()].as_chunks_mut().0;
                for (pixel, source) in pixels.iter_mut().zip(source.as_chunks().0) {
                    draw(pixel, *source, frame.blend);
                }
                match frame.dispose {
                    Dispose::None => canvas[area.clone()].copy_from_slice(&target[area]),
                    Dispose::Background => canvas[area].fill(0),
                    // For the first frame that is the same, as the canvas is
                    // still empty
                    Dispose::Previous => {}
                }
            }
        }
        Ok(composed)
    }
}

/// Draws a pixel on another one, both with straight alpha
fn draw(target: &mut [u8; 4], source: [u8; 4], blend: Blend) {
    if blend == Blend::Source || source[3] == 255 {
        *target = source;
        return;
    }
    if source[3] == 0 {
        return;
    }
    let source_alpha = f64::from(source[3]) / 255.0;
    let target_alpha = f64::from(target[3]) / 255.0 * (1.0 - source_alpha);
    let alpha = source_alpha + target_alpha;
    for channel in 0..3 {
        let source = f64::from(source[channel]) * source_alpha;
        let behind = f64::from(target[channel]) * target_alpha;
        target[channel] = ((source + behind) / alpha).round() as u8;
    }
    target[3] = (alpha * 255.0).round() as u8;
}

/// Makes an APNG out of frames that are PNG images of the whole canvas, all
/// written the same way. `encode` returns the one with that number.
pub fn encode<Png: AsRef<[u8]>>(
    frames: usize,
    timing: &Timing,
    mut encode: impl FnMut(usize) -> Result<Png>,
) -> Result<Vec<u8>> {
    let mut out = SIGNATURE.to_vec();
    let mut first_header = None;
    let mut sequence = 0u32..;
    let mut next_number = || sequence.next().unwrap_or_default().to_be_bytes();

    for index in 0..frames {
        let png = encode(index)?;
        let (header, chunks) = read_chunks(png.as_ref())?;
        let (width, height) = (&header[..4], &header[4..8]);

        if index == 0 {
            write_chunk(&mut out, b"IHDR", &[&header]);
            let frames = (frames as u32).to_be_bytes();
            write_chunk(&mut out, b"acTL", &[&frames, &timing.plays.to_be_bytes()]);
            // What the first frame needs to be read right, like its palette
            for chunk in chunks.iter().filter(|chunk| chunk.is_shared()) {
                chunk.write(&mut out);
            }
        }
        if *first_header.get_or_insert(header) != header {
            return Err("APNG frames have to be written the same way".into());
        }

        let delay = timing.delays.get(index).copied().unwrap_or(DEFAULT_DELAY);
        let delay = delay.clamp(0, u16::MAX.into()) as u16;
        let control: [&[u8]; 7] = [
            &next_number(),
            width,
            height,
            &[0; 8], // At the top left
            &delay.to_be_bytes(),
            &1000u16.to_be_bytes(), // In milliseconds
            &[Dispose::None as u8, Blend::Source as u8],
        ];
        write_chunk(&mut out, b"fcTL", &control);

        for chunk in chunks.iter().filter(|chunk| &chunk.kind == b"IDAT") {
            if index == 0 {
                chunk.write(&mut out);
            } else {
                write_chunk(&mut out, b"fdAT", &[&next_number(), chunk.data]);
            }
        }
    }
    if first_header.is_none() {
        return Err("An animation needs frames".into());
    }
    write_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::test_images::{error, image};
    use super::*;

    const RED: [u8; 4] = [255, 0, 0, 255];
    const GREEN: [u8; 4] = [0, 255, 0, 255];
    const CLEAR: [u8; 4] = [0, 0, 0, 0];

    // What is in the image data does not matter here. In these tests it is the
    // pixels as they are, so there is no need to compress them.
    fn png(width: usize, height: usize, pixels: &[u8]) -> Vec<u8> {
        let mut out = SIGNATURE.to_vec();
        write_header(&mut out, width, height);
        write_chunk(&mut out, b"IDAT", &[pixels]);
        write_chunk(&mut out, b"IEND", &[]);
        out
    }

    fn write_header(out: &mut Vec<u8>, width: usize, height: usize) {
        let (width, height) = (width as u32, height as u32);
        let size = [width.to_be_bytes(), height.to_be_bytes()];
        write_chunk(out, b"IHDR", &[size.as_flattened(), &[8, 6, 0, 0, 0]]);
    }

    fn decode_png(file: &[u8]) -> Result<Frames> {
        let (header, chunks) = read_chunks(file)?;
        let size = |at| u32::from_be_bytes(bytes(&header, at)) as usize;
        let data = chunks.iter().filter(|chunk| &chunk.kind == b"IDAT");
        let pixels = data.map(|chunk| chunk.data).collect::<Vec<_>>().concat();
        Ok(image(size(0), size(4), 4, &pixels))
    }

    /// A frame of one color
    #[derive(Clone, Copy)]
    struct Solid {
        color: [u8; 4],
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        delay: (u16, u16),
        dispose: u8,
        blend: u8,
    }

    impl Solid {
        fn new(color: [u8; 4], (x, y): (u32, u32), (width, height): (u32, u32)) -> Self {
            Self {
                color,
                x,
                y,
                width,
                height,
                delay: (10, 100),
                dispose: 0,
                blend: 0,
            }
        }

        fn pixels(&self) -> Vec<u8> {
            self.color.repeat((self.width * self.height) as usize)
        }
    }

    /// An APNG with frames of any size and position, which the encoder here
    /// never writes. The default image is the first frame, unless there is
    /// another one.
    fn build(size: (usize, usize), frames: &[Solid], default: Option<&[u8]>) -> Vec<u8> {
        let mut out = SIGNATURE.to_vec();
        write_header(&mut out, size.0, size.1);
        let count = (frames.len() as u32).to_be_bytes();
        write_chunk(&mut out, b"acTL", &[&count, &3u32.to_be_bytes()]);
        if let Some(pixels) = default {
            write_chunk(&mut out, b"IDAT", &[pixels]);
        }
        for (index, frame) in frames.iter().enumerate() {
            let numbers = [index as u32, frame.width, frame.height, frame.x, frame.y];
            let numbers = numbers.map(u32::to_be_bytes);
            let delay = [frame.delay.0.to_be_bytes(), frame.delay.1.to_be_bytes()];
            let ways = [frame.dispose, frame.blend];
            write_chunk(
                &mut out,
                b"fcTL",
                &[numbers.as_flattened(), delay.as_flattened(), &ways],
            );
            if index == 0 && default.is_none() {
                write_chunk(&mut out, b"IDAT", &[&frame.pixels()]);
            } else {
                write_chunk(&mut out, b"fdAT", &[&[0; 4], &frame.pixels()]);
            }
        }
        write_chunk(&mut out, b"IEND", &[]);
        out
    }

    #[test]
    fn calculates_checksums() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        // The one at the end of every PNG image
        assert_eq!(crc32(b"IEND"), 0xae42_6082);
    }

    #[test]
    fn writes_animations_that_it_reads_back_the_same() {
        let colors = [[255, 0, 0, 255], [0, 255, 0, 128], [0, 0, 255, 255]];
        let frames = colors.map(|color| color.repeat(4 * 3));
        let timing = Timing {
            delays: vec![100, 250, 40],
            plays: 2,
        };
        let file = encode(3, &timing, |index| Ok(png(4, 3, &frames[index]))).unwrap();

        let animation = Animation::read(&file).unwrap();
        assert_eq!(animation.timing.delays, [100, 250, 40]);
        assert_eq!(animation.timing.plays, 2);
        // Programs that do not know animations show the first frame
        assert_eq!(animation.default_image(), png(4, 3, &frames[0]));
        let composed = animation.compose(decode_png).unwrap();
        assert_eq!((composed.width, composed.height), (4, 3));
        assert_eq!((composed.channels, composed.pages), (4, 3));
        assert_eq!(*composed.pixels, *frames.concat());
    }

    #[test]
    fn numbers_all_animation_chunks() {
        let frame = png(1, 1, &RED);
        let file = encode(3, &Timing::default(), |_| Ok(&frame)).unwrap();
        let (_, chunks) = read_chunks(&file).unwrap();
        let kinds: Vec<_> = chunks.iter().map(|chunk| &chunk.kind).collect();
        let expected = [
            b"acTL", b"fcTL", b"IDAT", b"fcTL", b"fdAT", b"fcTL", b"fdAT", b"IEND",
        ];
        assert_eq!(kinds, expected);
        let numbered = chunks
            .iter()
            .filter(|chunk| matches!(&chunk.kind, b"fcTL" | b"fdAT"));
        let numbers: Vec<_> = numbered
            .map(|chunk| u32::from_be_bytes(bytes(chunk.data, 0)))
            .collect();
        assert_eq!(numbers, [0, 1, 2, 3, 4]);
    }

    #[test]
    fn keeps_delays_in_what_can_be_written() {
        let timing = Timing {
            delays: vec![-1, 0, 65535, 65536],
            plays: 0,
        };
        let file = encode(5, &timing, |_| Ok(png(1, 1, &RED))).unwrap();
        let animation = Animation::read(&file).unwrap();
        // The last one has no delay of its own
        assert_eq!(animation.timing.delays, [0, 0, 65535, 65535, 100]);
    }

    #[test]
    fn reads_delays_in_any_unit() {
        let frame = Solid::new(RED, (0, 0), (1, 1));
        let delays = [(1, 3), (2, 3), (1, 0), (0, 0), (1, 2000), (65535, 1)];
        let frames = delays.map(|delay| Solid { delay, ..frame });
        let file = build((1, 1), &frames, None);
        let animation = Animation::read(&file).unwrap();
        assert_eq!(animation.timing.delays, [333, 667, 10, 0, 1, 65_535_000]);
    }

    #[test]
    fn puts_frames_together_the_way_they_say() {
        let file = build(
            (4, 4),
            &[
                Solid::new(RED, (0, 0), (4, 4)),
                // Cleared again after it is shown
                Solid {
                    dispose: Dispose::Background as u8,
                    ..Solid::new(GREEN, (1, 1), (2, 2))
                },
                // Drawn over the red, and put back to how it was after
                Solid {
                    blend: Blend::Over as u8,
                    dispose: Dispose::Previous as u8,
                    ..Solid::new([0, 0, 255, 128], (0, 0), (1, 1))
                },
                // Replaces the pixel, transparent included
                Solid::new(CLEAR, (3, 3), (1, 1)),
                // Transparent drawn over something changes nothing
                Solid {
                    blend: Blend::Over as u8,
                    ..Solid::new(CLEAR, (0, 0), (1, 1))
                },
            ],
            None,
        );
        let frames = Animation::read(&file).unwrap().compose(decode_png).unwrap();
        let at = |frame: usize, x: usize, y: usize| {
            bytes::<4>(&frames.pixels, (frame * 16 + y * 4 + x) * 4)
        };

        assert_eq!(at(0, 2, 2), RED);
        assert_eq!(at(1, 1, 1), GREEN);
        assert_eq!(at(1, 2, 2), GREEN);
        assert_eq!(at(1, 3, 2), RED);
        assert_eq!(at(1, 0, 0), RED);
        // The green was cleared, the half transparent blue is over red
        assert_eq!(at(2, 1, 1), CLEAR);
        assert_eq!(at(2, 0, 0), [127, 0, 128, 255]);
        // And the red is back
        assert_eq!(at(3, 0, 0), RED);
        assert_eq!(at(3, 3, 3), CLEAR);
        assert_eq!(at(4, 0, 0), RED);
        assert_eq!(at(4, 3, 3), CLEAR);
    }

    #[test]
    fn clears_the_canvas_after_a_first_frame_that_goes_back_to_before_it() {
        let first = Solid {
            dispose: Dispose::Previous as u8,
            ..Solid::new(RED, (0, 0), (2, 1))
        };
        let file = build((2, 1), &[first, Solid::new(GREEN, (1, 0), (1, 1))], None);
        let frames = Animation::read(&file).unwrap().compose(decode_png).unwrap();
        assert_eq!(*frames.pixels, *[RED, RED, CLEAR, GREEN].as_flattened());
    }

    #[test]
    fn blends_with_what_is_transparent() {
        let mut pixel = [200, 100, 0, 128];
        draw(&mut pixel, [100, 200, 0, 128], Blend::Over);
        assert_eq!(pixel, [133, 167, 0, 192]);
        let mut pixel = CLEAR;
        draw(&mut pixel, [1, 2, 3, 4], Blend::Over);
        assert_eq!(pixel, [1, 2, 3, 4]);
        for alpha in 0..=255 {
            let mut pixel = [255, 255, 255, alpha];
            draw(&mut pixel, [255, 255, 255, 1], Blend::Over);
            assert_eq!(pixel[..3], [255; 3]);
            assert!(pixel[3] >= alpha);
        }
    }

    #[test]
    fn keeps_a_default_image_that_is_not_part_of_the_animation_apart() {
        let cover = [255; 2 * 2 * 4];
        let frame = Solid::new(RED, (0, 0), (2, 2));
        let file = build((2, 2), std::slice::from_ref(&frame), Some(&cover));
        let animation = Animation::read(&file).unwrap();
        assert_eq!(animation.default_image(), png(2, 2, &cover));
        let frames = animation.compose(decode_png).unwrap();
        assert_eq!(frames.pages, 1);
        assert_eq!(*frames.pixels, *frame.pixels());
    }

    #[test]
    fn gives_every_frame_what_it_needs_to_be_read() {
        let mut file = build((1, 1), &[Solid::new(RED, (0, 0), (1, 1)); 2], None);
        let mut extra = Vec::new();
        for kind in [b"PLTE", b"eXIf", b"tEXt", b"tRNS"] {
            write_chunk(&mut extra, kind, &[kind]);
        }
        // Right after the header
        let at = SIGNATURE.len() + CHUNK_OVERHEAD + size_of::<Header>();
        file.splice(at..at, extra);

        let animation = Animation::read(&file).unwrap();
        let kinds = |file: &[u8]| -> Vec<_> {
            let (_, chunks) = read_chunks(file).unwrap();
            chunks.iter().map(|chunk| chunk.kind).collect()
        };
        let default = kinds(&animation.default_image());
        assert_eq!(default, [*b"PLTE", *b"tRNS", *b"eXIf", *b"IDAT", *b"IEND"]);
        let frames = animation.compose(|png| {
            assert_eq!(kinds(png), [*b"PLTE", *b"tRNS", *b"IDAT", *b"IEND"]);
            decode_png(png)
        });
        assert_eq!(frames.unwrap().pages, 2);
    }

    #[test]
    fn refuses_invalid_animations() {
        let read = |frames: &[Solid]| Animation::read(&build((2, 2), frames, None)).map(|_| ());
        let frame = Solid::new(RED, (0, 0), (2, 2));
        assert!(read(std::slice::from_ref(&frame)).is_ok());

        // Frames that do not fit on the canvas
        for (position, size) in [
            ((1, 0), (2, 2)),
            ((0, 1), (2, 2)),
            ((0, 0), (0, 1)),
            ((0, 0), (1, 0)),
            ((u32::MAX, 0), (1, 1)),
        ] {
            let outside = Solid {
                color: RED,
                ..Solid::new(RED, position, size)
            };
            assert_eq!(error(read(&[outside])), "Invalid APNG frame");
        }
        let (dispose, blend) = (3, 2);
        assert!(read(&[Solid { dispose, ..frame }]).is_err());
        assert!(read(&[Solid { blend, ..frame }]).is_err());

        let still = png(2, 2, &frame.pixels());
        assert!(error(Animation::read(&still).map(|_| ())).contains("without frames"));
        assert!(Animation::read(&png(0, 2, &[])).is_err());
        assert!(Animation::read(b"").is_err());

        // Larger than what is decoded, without all the pixels being there
        let mut huge = SIGNATURE.to_vec();
        write_header(&mut huge, 0x3fff, 0x4000);
        write_chunk(&mut huge, b"acTL", &[&[0, 0, 0, 1], &[0; 4]]);
        let control: [&[u8]; 4] = [
            &[0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1],
            &[0; 8],
            &[0; 4],
            &[0; 2],
        ];
        write_chunk(&mut huge, b"fcTL", &control);
        assert!(error(Animation::read(&huge).map(|_| ())).contains("too large"));

        let file = build((2, 2), &[frame, frame], None);
        let end = file.len() - CHUNK_OVERHEAD;
        for length in 0..end {
            // Between two chunks there can be enough of it for one frame less
            if let Ok(animation) = Animation::read(&file[..length]) {
                assert_eq!(animation.frames.len(), 1, "{length} bytes");
            }
        }
    }

    #[test]
    fn refuses_frames_that_are_not_alike() {
        let widths = [1, 2];
        let file = encode(2, &Timing::default(), |index| {
            Ok(png(widths[index], 1, &RED))
        });
        assert!(error(file).contains("the same way"));
        assert!(encode(0, &Timing::default(), |_| Ok(png(1, 1, &RED))).is_err());
    }
}
