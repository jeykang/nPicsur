//! Pixels outside of libvips, and turning them

use crate::Result;
use crate::vips::{Buffer, Image};

/// A still image, or every frame of an animation one after the other. In RGB or
/// RGBA, with 8 bits per channel.
pub struct Frames {
    pub pixels: Buffer,
    // Of one frame
    pub width: usize,
    pub height: usize,
    pub channels: usize,
    /// How many frames there are, 1 for a still image
    pub pages: usize,
}

impl Frames {
    /// A still image of which all pixels are 0
    pub fn still(width: usize, height: usize, channels: usize) -> Result<Self> {
        Ok(Self {
            pixels: Buffer::zeroed(width * height * channels)?,
            width,
            height,
            channels,
            pages: 1,
        })
    }

    /// The frames as one tall image, without copying them
    pub fn into_image(self) -> Result<Image> {
        Image::from_pixels(
            self.pixels,
            self.width,
            self.height * self.pages,
            self.channels,
        )
    }

    /// Turns every frame the way an EXIF orientation says
    pub fn turned(self, orientation: i32) -> Result<Self> {
        let Some(turn) = Turn::new(orientation, self.width, self.height) else {
            return Ok(self);
        };
        let mut turned = Self {
            pixels: Buffer::zeroed(self.pixels.len())?,
            width: if turn.sideways {
                self.height
            } else {
                self.width
            },
            height: if turn.sideways {
                self.width
            } else {
                self.height
            },
            ..self
        };
        let size = self.width * self.height * self.channels;
        let targets = turned.pixels.chunks_exact_mut(size);
        for (source, target) in self.pixels.chunks_exact(size).zip(targets) {
            match self.channels {
                3 => turn.frame::<3>(source, target, turned.width),
                4 => turn.frame::<4>(source, target, turned.width),
                channels => return Err(format!("Cannot turn {channels} channels").into()),
            }
        }
        Ok(turned)
    }

    /// Whether nothing in it is transparent
    pub fn is_opaque(&self) -> bool {
        self.channels != 4
            || self
                .pixels
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[3] == 255)
    }

    /// In RGB, leaving out how transparent it is
    pub fn without_alpha(mut self) -> Self {
        if self.channels != 4 {
            return self;
        }
        let count = self.pixels.len() / 4;
        for pixel in 0..count {
            // Never writes to anything it still has to read
            self.pixels.copy_within(pixel * 4..pixel * 4 + 3, pixel * 3);
        }
        self.pixels.truncate(count * 3);
        self.channels = 3;
        self
    }
}

/// How an animation is played
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Timing {
    /// How long each frame is shown, in milliseconds. Can be fewer than there
    /// are frames.
    pub delays: Vec<i32>,
    /// How many times, 0 for forever
    pub plays: u32,
}

/// Whether an EXIF orientation turns or mirrors an image
pub fn turns(orientation: i32) -> bool {
    Turn::new(orientation, 1, 1).is_some()
}

/// How to turn an image: which stored pixel is shown at the top left, and how
/// far away in the stored image the pixels are that are shown to the right of
/// it and below it
struct Turn {
    start: isize,
    right: isize,
    down: isize,
    /// Whether width and height are swapped
    sideways: bool,
}

impl Turn {
    /// None for orientations that leave images the way they are
    fn new(orientation: i32, width: usize, height: usize) -> Option<Self> {
        let (w, h) = (width as isize, height as isize);
        let (start, right, down) = match orientation {
            // Mirrored
            2 => (w - 1, -1, w),
            // Upside down, and mirrored
            3 => (w * h - 1, -1, -w),
            4 => ((h - 1) * w, 1, -w),
            // A quarter turned, with width and height swapped: mirrored,
            // clockwise, mirrored and counterclockwise
            5 => (0, w, 1),
            6 => ((h - 1) * w, -w, 1),
            7 => (w * h - 1, -w, -1),
            8 => (w - 1, w, -1),
            _ => return None,
        };
        Some(Self {
            start,
            right,
            down,
            sideways: orientation >= 5,
        })
    }

    fn frame<const CHANNELS: usize>(&self, source: &[u8], target: &mut [u8], width: usize) {
        let (source, _) = source.as_chunks::<CHANNELS>();
        let (target, _) = target.as_chunks_mut::<CHANNELS>();
        let mut first = self.start;
        for row in target.chunks_exact_mut(width) {
            let mut from = first;
            for pixel in row {
                *pixel = source[from as usize];
                from += self.right;
            }
            first += self.down;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Frames with a number for every pixel, which is in all of its channels
    fn frames(width: usize, height: usize, channels: usize, numbers: &[u8]) -> Frames {
        let mut pixels = Buffer::zeroed(numbers.len() * channels).unwrap();
        for (pixel, number) in pixels.chunks_exact_mut(channels).zip(numbers) {
            pixel.fill(*number);
        }
        Frames {
            pixels,
            width,
            height,
            channels,
            pages: numbers.len() / (width * height),
        }
    }

    fn numbers(frames: &Frames) -> Vec<u8> {
        let mut numbers = Vec::new();
        for pixel in frames.pixels.chunks_exact(frames.channels) {
            assert!(pixel.iter().all(|value| *value == pixel[0]));
            numbers.push(pixel[0]);
        }
        numbers
    }

    // Two frames of 3 by 2 pixels:
    // 1 2 3   7  8  9
    // 4 5 6  10 11 12
    const TWO_FRAMES: [u8; 12] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

    #[test]
    fn turns_every_frame_by_itself() {
        let expected: [(i32, [u8; 12]); 7] = [
            (2, [3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]),
            (3, [6, 5, 4, 3, 2, 1, 12, 11, 10, 9, 8, 7]),
            (4, [4, 5, 6, 1, 2, 3, 10, 11, 12, 7, 8, 9]),
            (5, [1, 4, 2, 5, 3, 6, 7, 10, 8, 11, 9, 12]),
            (6, [4, 1, 5, 2, 6, 3, 10, 7, 11, 8, 12, 9]),
            (7, [6, 3, 5, 2, 4, 1, 12, 9, 11, 8, 10, 7]),
            (8, [3, 6, 2, 5, 1, 4, 9, 12, 8, 11, 7, 10]),
        ];
        for channels in [3, 4] {
            for (orientation, expected) in expected {
                let turned = frames(3, 2, channels, &TWO_FRAMES).turned(orientation);
                let turned = turned.unwrap();
                assert_eq!(numbers(&turned), expected, "orientation {orientation}");
                let size = if orientation >= 5 { (2, 3) } else { (3, 2) };
                assert_eq!((turned.width, turned.height), size);
                assert_eq!((turned.channels, turned.pages), (channels, 2));
            }
        }
    }

    #[test]
    fn leaves_other_orientations_alone() {
        for orientation in [i32::MIN, -1, 0, 1, 9, i32::MAX] {
            assert!(!turns(orientation));
            let turned = frames(3, 2, 3, &TWO_FRAMES).turned(orientation).unwrap();
            assert_eq!(numbers(&turned), TWO_FRAMES);
            assert_eq!((turned.width, turned.height), (3, 2));
        }
        for orientation in 2..=8 {
            assert!(turns(orientation));
        }
    }

    #[test]
    fn tells_and_drops_transparency() {
        let mut image = Frames::still(2, 1, 4).unwrap();
        image.pixels.copy_from_slice(&[1, 2, 3, 255, 4, 5, 6, 254]);
        assert!(!image.is_opaque());
        image.pixels[7] = 255;
        assert!(image.is_opaque());

        let mut image = image.without_alpha();
        for _ in 0..2 {
            assert_eq!((image.width, image.height, image.channels), (2, 1, 3));
            assert_eq!(*image.pixels, [1, 2, 3, 4, 5, 6]);
            assert!(image.is_opaque());
            // There is nothing left to leave out
            image = image.without_alpha();
        }
    }
}
