//! Formats libvips cannot read or write, or only through ImageMagick, which is
//! not something to expose to uploaded files

pub mod apng;
pub mod bmp;
pub mod ico;
pub mod qoi;
pub mod tga;

use crate::Result;
use crate::frames::Frames;

/// Larger images are refused, to not be tricked into allocating huge buffers by
/// a tiny file with a made up header. Same as the limit for other formats.
pub const MAX_PIXELS: u64 = 0x3fff * 0x3fff;

/// Whether the size in a header is one of an image that can be decoded
fn is_valid_size(width: u64, height: u64) -> bool {
    width > 0 && height > 0 && width.saturating_mul(height) <= MAX_PIXELS
}

/// Some bytes of a file, after checking that they are there
fn bytes<const N: usize>(data: &[u8], at: usize) -> [u8; N] {
    data[at..at + N].try_into().expect("a slice of this length")
}

/// Checks that an image can be written in one of the formats that do not have
/// more pages
fn check_writable(image: &Frames, format: &str) -> Result<()> {
    if image.channels != 3 && image.channels != 4 {
        return Err(format!("{format} only supports 3 or 4 channels").into());
    }
    if image.pixels.len() != image.width * image.height * image.channels {
        return Err("Pixel data does not match the given dimensions".into());
    }
    Ok(())
}

#[cfg(test)]
pub mod test_images {
    use crate::frames::Frames;

    /// The same every time, but without any pattern
    pub fn noise(count: usize) -> Vec<u8> {
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 32) as u8
        };
        (0..count).map(|_| next()).collect()
    }

    pub fn image(width: usize, height: usize, channels: usize, pixels: &[u8]) -> Frames {
        let mut image = Frames::still(width, height, channels).unwrap();
        image.pixels.copy_from_slice(pixels);
        image
    }

    /// Asserts that an image is what is expected of it
    pub fn assert_image(image: &Frames, size: (usize, usize), channels: usize, pixels: &[u8]) {
        assert_eq!((image.width, image.height), size);
        assert_eq!((image.channels, image.pages), (channels, 1));
        assert!(*image.pixels == *pixels, "other pixels than expected");
    }

    /// The message of the error a codec has to return
    pub fn error<T>(result: crate::Result<T>) -> String {
        match result {
            Ok(_) => panic!("expected an error"),
            Err(error) => error.to_string(),
        }
    }
}
