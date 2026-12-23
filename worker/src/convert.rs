//! Converting a file to another format. libvips reads and writes most of them,
//! the others are in [`codecs`].

use crate::Result;
use crate::codecs::{apng, bmp, ico, qoi, tga};
use crate::frames;
use crate::pipeline::{Input, Rendered};
use crate::protocol::{FileType, Options, Request};
use crate::vips::{Blob, Image, value};
use std::ffi::CStr;

pub fn convert(file: Blob, request: &Request) -> Result<Box<dyn AsRef<[u8]>>> {
    let Request { from, to, options } = request;
    let input = open(file, *from, to.is_animation())?;
    write(edit(input, options)?, *to, options)
}

/// Opens a file of any format. Only animations need more than the first frame.
fn open(file: Blob, from: FileType, animated: bool) -> Result<Input> {
    match from {
        FileType::Bmp => Input::from_frames(bmp::decode(&file)?, None),
        FileType::Qoi => Input::from_frames(qoi::decode(&file)?, None),
        FileType::Tga => Input::from_frames(tga::decode(&file)?, None),
        FileType::Ico => match ico::decode(&file)? {
            ico::Icon::Png(png) => Input::open(png.try_into()?, animated),
            ico::Icon::Bitmap(image) => Input::from_frames(image, None),
        },
        FileType::Apng => open_apng(&file, animated),
        _ => {
            let input = Input::open(file, animated)?;
            // libvips turns an animation upside down as one tall image, which
            // plays its frames backwards, and cannot turn it sideways at all.
            // So every frame is turned by itself, before anything else.
            let orientation = input.orientation();
            if input.is_animation() && frames::turns(orientation) {
                return turn_frames(input, &Options::default(), [orientation]);
            }
            Ok(input.upright())
        }
    }
}

/// libvips only reads the first image of an APNG, so its frames are decoded one
/// by one and put together here
fn open_apng(file: &[u8], animated: bool) -> Result<Input> {
    let animation = apng::Animation::read(file)?;
    // What is shown without support for APNG, which is what a still image of it
    // is
    let default_image = Input::open(animation.default_image().as_slice().try_into()?, false)?;
    if !animated {
        return Ok(default_image.upright());
    }

    let composed = animation.compose(|png| {
        Input::open(png.try_into()?, false)?
            .render(&Options::default())?
            .with_alpha()?
            .frames()
    })?;
    // Without transparency, other formats need not store any
    let composed = if composed.is_opaque() {
        composed.without_alpha()
    } else {
        composed
    };
    // Its EXIF data is only in the default image
    let turned = composed.turned(default_image.orientation())?;
    Input::from_frames(turned, Some(animation.timing))
}

/// Does everything the options ask for
fn edit(input: Input, options: &Options) -> Result<Rendered> {
    let angle = options.rotate % 360;
    if !input.is_animation() || !(options.flipx || options.flipy || angle != 0) {
        return input.render(options);
    }

    // The same as for still images: mirrored first, then turned
    let turns = [
        if options.flipy { 4 } else { 1 },
        if options.flipx { 2 } else { 1 },
        match angle {
            90 => 6,
            180 => 3,
            270 => 8,
            _ => 1,
        },
    ];
    let other_options = Options {
        flipx: false,
        flipy: false,
        rotate: 0,
        ..options.clone()
    };
    turn_frames(input, &other_options, turns)?.render(&Options::default())
}

/// Turns the frames of an animation in the ways EXIF orientations stand for,
/// after editing it
fn turn_frames(
    input: Input,
    options: &Options,
    orientations: impl IntoIterator<Item = i32>,
) -> Result<Input> {
    let timing = input.timing();
    let mut frames = input.render(options)?.frames()?;
    for orientation in orientations {
        frames = frames.turned(orientation)?;
    }
    Input::from_frames(frames, Some(timing))
}

fn write(image: Rendered, to: FileType, options: &Options) -> Result<Box<dyn AsRef<[u8]>>> {
    Ok(match to {
        FileType::Bmp => Box::new(bmp::encode(&image.frames()?)?),
        FileType::Qoi => Box::new(qoi::encode(&image.frames()?)?),
        FileType::Tga => Box::new(tga::encode(&image.frames()?)?),
        FileType::Ico => Box::new(write_ico(image)?),
        FileType::Apng => Box::new(write_apng(image)?),
        _ => Box::new(save(&image.into_image()?, to, options)?),
    })
}

/// Icons are at most 256 pixels wide and high, larger images are made smaller to
/// fit
fn write_ico(image: Rendered) -> Result<Vec<u8>> {
    let image = image.with_alpha()?.within(ico::MAX_SIZE)?.into_image()?;
    // How large a photo is meant to be printed does not matter for an icon of it
    let image = image
        .operation(c"copy")?
        .set(c"xres", 1.0)
        .set(c"yres", 1.0)
        .image()?;
    let png = save_png(&image, None)?;
    ico::encode(&png, image.width().try_into()?, image.height().try_into()?)
}

/// Every frame is written as a PNG by libvips, and put into one APNG
fn write_apng(image: Rendered) -> Result<Vec<u8>> {
    let image = image.with_alpha()?;
    let timing = image.timing();
    let frames = image.frames()?;
    let (width, height, pages) = (frames.width, frames.height, frames.pages);
    let image = frames.into_image()?;
    apng::encode(pages, &timing, |page| {
        let frame = image.crop(0, page * height, width, height)?;
        save_png(&frame, None)
    })
}

/// Writes a file in one of the formats of libvips, with the settings of sharp
/// for everything Picsur has none for
fn save(image: &Image, to: FileType, options: &Options) -> Result<Blob> {
    let quality = |default: i32| options.quality.map_or(default, i32::from);
    let saver = |name: &CStr| -> Result<_> {
        Ok(image
            .operation(name)?
            .set(c"keep", value::FOREIGN_KEEP_NONE))
    };

    match to {
        FileType::Png => return save_png(image, options.quality),
        FileType::Jpeg => {
            check_size(image, "JPEG", 65535)?;
            saver(c"jpegsave_buffer")?
                .set(c"Q", quality(80))
                .set(c"subsample-mode", value::FOREIGN_SUBSAMPLE_ON)
                .set(c"optimize-coding", true)
        }
        FileType::Webp | FileType::AnimatedWebp => {
            check_size(image, "WebP", 16383)?;
            saver(c"webpsave_buffer")?
                .set(c"Q", quality(80))
                .set(c"lossless", options.lossless)
                .set(c"effort", options.effort.map_or(4, i32::from))
        }
        FileType::Gif => {
            check_size(image, "GIF", 65535)?;
            saver(c"gifsave_buffer")?
                // Choosing the colours of every frame takes most of the time.
                // libvips' default effort of 7 took 4 seconds for 30 frames of
                // a video, and 26 for 30 frames of noise. With 4 that is 1.7
                // and 4 seconds, for files up to 13% larger. Any lower and
                // libimagequant posterizes the colours first, which makes
                // drawings worse and even slower.
                .set(c"effort", 4)
                .set(c"reuse", true)
        }
        FileType::Tiff => {
            check_size(image, "JPEG", 65535)?;
            saver(c"tiffsave_buffer")?
                .set(c"Q", quality(80))
                .set(c"compression", value::FOREIGN_TIFF_COMPRESSION_JPEG)
                // Of a strip, as there are no tiles
                .set(c"tile-height", 256)
                .set(c"xres", 1.0)
                .set(c"yres", 1.0)
                .set(c"resunit", value::FOREIGN_TIFF_RESUNIT_INCH)
        }
        FileType::Avif | FileType::Heif => {
            check_size(image, "HEIF", 16384)?;
            saver(c"heifsave_buffer")?
                .set(c"Q", quality(50))
                .set(c"compression", value::FOREIGN_HEIF_COMPRESSION_AV1)
                .set(c"bitdepth", 8)
                .set(c"subsample-mode", value::FOREIGN_SUBSAMPLE_OFF)
                .set(c"tune", c"auto")
        }
        FileType::Jxl => saver(c"jxlsave_buffer")?.set(c"distance", jxl_distance(options.quality)),
        FileType::Jp2 => saver(c"jp2ksave_buffer")?.set(c"Q", quality(80)),
        _ => return Err("Unsupported mime type".into()),
    }
    .file()
}

fn save_png(image: &Image, quality: Option<u8>) -> Result<Blob> {
    let saver = image
        .operation(c"pngsave_buffer")?
        .set(c"keep", value::FOREIGN_KEEP_NONE);
    match quality {
        // Uses at most 256 colours, or fewer when that is good enough
        Some(quality) => saver.set(c"palette", true).set(c"Q", i32::from(quality)),
        None => saver,
    }
    .file()
}

/// JPEG XL has no quality, but a distance to the original that is 0 when nothing
/// is lost, and 1 when the difference is just about visible
fn jxl_distance(quality: Option<u8>) -> f64 {
    match quality.map(f64::from) {
        None => 1.0,
        Some(quality @ 30.0..) => 0.1 + (100.0 - quality) * 0.09,
        Some(quality) => 53.0 / 3000.0 * quality * quality - 23.0 / 20.0 * quality + 25.0,
    }
}

fn check_size(image: &Image, format: &str, limit: i32) -> Result<()> {
    if image.width() > limit || image.page_height() > limit {
        return Err(format!("Processed image is too large for the {format} format").into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codecs::test_images::{error, image, noise};
    use crate::frames::{Frames, Timing};
    use crate::vips::Interpretation;
    use std::num::NonZeroU16;

    fn try_run(file: &[u8], from: FileType, to: FileType, options: &Options) -> Result<Vec<u8>> {
        let options = options.clone();
        let result = convert(file.try_into()?, &Request { from, to, options })?;
        Ok((*result).as_ref().to_vec())
    }

    fn run(file: &[u8], from: FileType, to: FileType, options: &Options) -> Vec<u8> {
        try_run(file, from, to, options).unwrap()
    }

    /// The pixels of an image, or of all frames of an animation
    fn read(file: &[u8], from: FileType) -> Frames {
        open(file.try_into().unwrap(), from, from.is_animation())
            .and_then(|input| input.render(&Options::default())?.frames())
            .unwrap()
    }

    fn read_timing(file: &[u8], from: FileType) -> Timing {
        open(file.try_into().unwrap(), from, true).unwrap().timing()
    }

    /// An animation, with those frames in RGBA one after the other
    fn animation(width: usize, height: usize, pixels: &[u8], timing: &Timing) -> Vec<u8> {
        let size = width * height * 4;
        apng::encode(pixels.len() / size, timing, |page| {
            let frame = image(width, height, 4, &pixels[page * size..][..size]);
            let options = Options::default();
            try_run(
                &qoi::encode(&frame)?,
                FileType::Qoi,
                FileType::Png,
                &options,
            )
        })
        .unwrap()
    }

    fn timing(delays: &[i32], plays: u32) -> Timing {
        Timing {
            delays: delays.to_vec(),
            plays,
        }
    }

    fn size(width: u16, height: u16) -> Options {
        Options {
            width: NonZeroU16::new(width),
            height: NonZeroU16::new(height),
            ..Options::default()
        }
    }

    const STILL_FROM_PIXELS: [FileType; 4] =
        [FileType::Qoi, FileType::Bmp, FileType::Tga, FileType::Ico];

    #[test]
    fn keeps_every_pixel_in_formats_without_loss() {
        let lossless = Options {
            lossless: true,
            ..Options::default()
        };
        for channels in [3, 4] {
            let mut pixels = noise(30 * 20 * channels);
            // WebP leaves out the colour of what cannot be seen
            for alpha in pixels.iter_mut().skip(3).step_by(4) {
                *alpha |= u8::from(channels == 4);
            }
            let original = qoi::encode(&image(30, 20, channels, &pixels)).unwrap();
            for to in [FileType::Png, FileType::Webp]
                .into_iter()
                .chain(STILL_FROM_PIXELS)
            {
                let copy = read(&run(&original, FileType::Qoi, to, &lossless), to);
                assert_eq!((copy.width, copy.height), (30, 20), "{to:?}");
                let copy = if channels == 3 {
                    copy.without_alpha()
                } else {
                    copy
                };
                assert!(*copy.pixels == *pixels, "{to:?} with {channels} channels");
            }
        }
    }

    #[test]
    fn resizes_images() {
        let original = qoi::encode(&image(40, 20, 3, &[200; 40 * 20 * 3])).unwrap();
        let only_smaller = |options: Options| Options {
            shrinkonly: true,
            ..options
        };
        for (options, expected) in [
            (size(10, 0), (10, 5)),
            (size(0, 10), (20, 10)),
            (size(10, 10), (10, 10)),
            (size(80, 0), (80, 40)),
            (only_smaller(size(80, 0)), (40, 20)),
            (only_smaller(size(10, 80)), (10, 20)),
            (size(1, 0), (1, 1)),
        ] {
            let result = run(&original, FileType::Qoi, FileType::Qoi, &options);
            let result = qoi::decode(&result).unwrap();
            assert_eq!((result.width, result.height), expected);
            assert!(result.pixels.iter().all(|value| *value == 200));
        }
    }

    #[test]
    fn does_not_mix_in_the_colour_of_what_is_transparent() {
        let row = [[255, 0, 0, 255].repeat(10), [0, 255, 0, 0].repeat(10)].concat();
        let original = qoi::encode(&image(20, 10, 4, &row.repeat(10))).unwrap();
        let result = run(&original, FileType::Qoi, FileType::Qoi, &size(7, 0));
        for pixel in qoi::decode(&result).unwrap().pixels.as_chunks::<4>().0 {
            assert!(
                pixel[3] == 0 || (pixel[0] > 250 && pixel[1] < 5),
                "{pixel:?}"
            );
        }
    }

    #[test]
    fn turns_and_mirrors_images_and_every_frame_of_animations() {
        // 0 1 2
        // 3 4 5
        let frame = |numbers: [u8; 6]| numbers.map(|n| [n * 40, 255 - n, n, 255]).concat();
        let original = frame([0, 1, 2, 3, 4, 5]);
        let still = qoi::encode(&image(3, 2, 4, &original)).unwrap();
        let animated = animation(3, 2, &original.repeat(3), &timing(&[100], 0));

        for (flipx, flipy, rotate, expected) in [
            (false, false, 90, [3, 0, 4, 1, 5, 2]),
            (false, false, 180, [5, 4, 3, 2, 1, 0]),
            (false, false, 270, [2, 5, 1, 4, 0, 3]),
            (false, false, 360, [0, 1, 2, 3, 4, 5]),
            (true, false, 0, [2, 1, 0, 5, 4, 3]),
            (false, true, 0, [3, 4, 5, 0, 1, 2]),
            (true, true, 0, [5, 4, 3, 2, 1, 0]),
            // Mirrored first
            (true, false, 90, [5, 2, 4, 1, 3, 0]),
            (false, true, 90, [0, 3, 1, 4, 2, 5]),
        ] {
            let options = Options {
                flipx,
                flipy,
                rotate,
                ..Options::default()
            };
            let size = if rotate % 180 == 0 { (3, 2) } else { (2, 3) };
            let expected = frame(expected);

            let result = run(&still, FileType::Qoi, FileType::Qoi, &options);
            let result = qoi::decode(&result).unwrap();
            assert_eq!((result.width, result.height), size);
            assert!(*result.pixels == expected, "{flipx} {flipy} {rotate}");

            let result = run(&animated, FileType::Apng, FileType::Apng, &options);
            let animation = apng::Animation::read(&result).unwrap();
            let result = animation
                .compose(|png| Ok(read(png, FileType::Png)))
                .unwrap();
            assert_eq!(
                (result.width, result.height, result.pages),
                (size.0, size.1, 3)
            );
            assert!(
                *result.pixels == expected.repeat(3),
                "{flipx} {flipy} {rotate}"
            );
        }
    }

    #[test]
    fn takes_colours_out_and_inverts_them_in_every_format() {
        let original = qoi::encode(&image(4, 4, 3, &[64, 128, 192].repeat(16))).unwrap();
        let greyscale = Options {
            greyscale: true,
            ..Options::default()
        };
        let negative = Options {
            negative: true,
            ..Options::default()
        };
        let formats = [FileType::Png, FileType::Apng];
        for to in formats.into_iter().chain(STILL_FROM_PIXELS) {
            let grey = read(&run(&original, FileType::Qoi, to, &greyscale), to);
            let [red, green, blue] = grey.pixels[..3] else {
                unreachable!()
            };
            assert!(red == green && green == blue, "{to:?}");
            assert!((100..150).contains(&red), "{to:?}: {red}");

            let inverted = read(&run(&original, FileType::Qoi, to, &negative), to);
            assert_eq!(inverted.pixels[..3], [191, 127, 63], "{to:?}");
            // Nothing becomes transparent
            assert!(grey.is_opaque() && inverted.is_opaque(), "{to:?}");
        }
    }

    /// The same pixels with inverted colours. The last channel is their alpha.
    fn inverted(pixels: &[u8], channels: usize) -> Vec<u8> {
        let mut pixels = pixels.to_vec();
        for pixel in pixels.chunks_exact_mut(channels) {
            for colour in &mut pixel[..channels - 1] {
                *colour = 255 - *colour;
            }
        }
        pixels
    }

    #[test]
    fn inverts_images_but_not_their_transparency() {
        // In grey when there are two channels
        let png = |pixels: &[u8], channels| {
            let image = image(30, 20, channels, pixels).into_image().unwrap();
            let colours = match channels {
                2 => Interpretation::B_W,
                _ => Interpretation::SRGB,
            };
            let image = image.operation(c"copy").unwrap();
            let image = image.set(c"interpretation", colours).image().unwrap();
            save_png(&image, None).unwrap().to_vec()
        };
        let mut opaque = noise(30 * 20 * 4);
        for alpha in opaque.iter_mut().skip(3).step_by(4) {
            *alpha = 255;
        }

        let negative = Options {
            negative: true,
            ..Options::default()
        };
        let formats = [
            FileType::Png,
            FileType::Jpeg,
            FileType::Webp,
            FileType::Tiff,
            FileType::Avif,
            FileType::AnimatedWebp,
            FileType::Gif,
            FileType::Apng,
        ];
        for (name, pixels, channels) in [
            ("opaque", opaque, 4),
            ("transparent", noise(30 * 20 * 4), 4),
            ("transparent grey", noise(30 * 20 * 2), 2),
        ] {
            let original = png(&pixels, channels);
            let inverted = png(&inverted(&pixels, channels), channels);
            // Opaque images can have an alpha channel too
            assert_eq!(read(&original, FileType::Png).channels, 4);

            for to in formats.into_iter().chain(STILL_FROM_PIXELS) {
                let result = run(&original, FileType::Png, to, &negative);
                let expected = run(&inverted, FileType::Png, to, &Options::default());
                assert!(result == expected, "{name} to {to:?}");
            }
        }
    }

    #[test]
    fn inverts_animations_but_not_their_transparency() {
        let animated = |pixels: &[u8]| animation(6, 4, pixels, &timing(&[100, 250, 70], 3));
        let pixels = noise(6 * 4 * 4 * 3);
        let (original, inverted) = (animated(&pixels), animated(&inverted(&pixels, 4)));
        for to in [FileType::AnimatedWebp, FileType::Gif, FileType::Apng] {
            // Frames that are turned are rendered twice, but only inverted once
            for rotate in [0, 90] {
                let options = Options {
                    rotate,
                    ..Options::default()
                };
                let negative = Options {
                    negative: true,
                    ..options.clone()
                };
                let result = run(&original, FileType::Apng, to, &negative);
                let expected = run(&inverted, FileType::Apng, to, &options);
                assert!(result == expected, "{to:?} turned by {rotate}");
            }
        }
    }

    #[test]
    fn keeps_transparency_when_turning_animations_in_greyscale() {
        let frame = |colour: [u8; 4]| [colour, [0; 4]].concat().repeat(2);
        let pixels = [frame([255, 0, 0, 255]), frame([255; 4])].concat();
        let original = animation(2, 2, &pixels, &timing(&[100], 0));
        let options = Options {
            greyscale: true,
            lossless: true,
            rotate: 90,
            ..Options::default()
        };
        for to in [FileType::AnimatedWebp, FileType::Gif, FileType::Apng] {
            let result = read(&run(&original, FileType::Apng, to, &options), to);
            assert_eq!((result.width, result.height, result.pages), (2, 2, 2));
            let alpha: Vec<u8> = result.pixels.iter().skip(3).step_by(4).copied().collect();
            assert_eq!(alpha, [255, 255, 0, 0, 255, 255, 0, 0], "{to:?}");
        }
    }

    #[test]
    fn enlarges_animations_of_one_frame_as_a_whole() {
        let original = animation(20, 10, &[90; 20 * 10 * 4], &timing(&[100], 0));
        for to in [FileType::AnimatedWebp, FileType::Gif, FileType::Apng] {
            let result = read(&run(&original, FileType::Apng, to, &size(40, 0)), to);
            assert_eq!((result.width, result.height, result.pages), (40, 20, 1));
        }
    }

    #[test]
    fn keeps_how_animations_play() {
        let playing = timing(&[100, 250, 70], 3);
        let pixels = noise(4 * 3 * 4 * 3);
        let original = animation(4, 3, &pixels, &playing);
        for to in [FileType::AnimatedWebp, FileType::Gif, FileType::Apng] {
            for rotate in [0, 90] {
                let options = Options {
                    rotate,
                    ..Options::default()
                };
                let converted = run(&original, FileType::Apng, to, &options);
                assert_eq!(read_timing(&converted, to), playing, "{to:?}");
            }
        }

        // More than a WebP image can say
        let endless = animation(4, 3, &pixels, &timing(&[100_000, 5, 5], 1 << 20));
        let webp = FileType::AnimatedWebp;
        let converted = run(&endless, FileType::Apng, webp, &Options::default());
        let played = read_timing(&converted, webp);
        assert_eq!((played.delays[0], played.plays), (65535, 65535));
    }

    #[test]
    fn turns_pages_that_do_not_say_how_long_they_are_shown() {
        let frames = Frames {
            pages: 3,
            ..image(6, 12, 3, &noise(6 * 12 * 3))
        };
        let frames = Frames {
            height: 4,
            ..frames
        };
        let pages = Input::from_frames(frames, None).unwrap();
        let pages = pages
            .render(&Options::default())
            .unwrap()
            .into_image()
            .unwrap();
        let tiff = save(&pages, FileType::Tiff, &Options::default()).unwrap();

        let options = Options {
            rotate: 90,
            ..Options::default()
        };
        for to in [FileType::AnimatedWebp, FileType::Gif, FileType::Apng] {
            let result = read(&run(&tiff, FileType::Tiff, to, &options), to);
            assert_eq!((result.width, result.height, result.pages), (4, 6, 3));
        }
    }

    #[test]
    fn makes_icons_small_enough() {
        for (width, height, expected) in [(100, 50, (100, 50)), (512, 300, (256, 150))] {
            let original = image(width, height, 3, &vec![80; width * height * 3]);
            let original = qoi::encode(&original).unwrap();
            let options = Options::default();
            let icon = run(&original, FileType::Qoi, FileType::Ico, &options);
            let icon = read(&icon, FileType::Ico);
            assert_eq!((icon.width, icon.height), expected);
        }
    }

    #[test]
    fn makes_smaller_files_of_a_lower_quality() {
        let gradient = (0..100u8).flat_map(|y| (0..100).flat_map(move |x| [x * 2, y * 2, x + y]));
        let gradient: Vec<u8> = gradient.collect();
        let original = qoi::encode(&image(100, 100, 3, &gradient)).unwrap();
        for to in [
            FileType::Jpeg,
            FileType::Webp,
            FileType::Avif,
            FileType::Png,
        ] {
            let [low, high] = [10, 95].map(|quality| {
                let options = Options {
                    quality: Some(quality),
                    ..Options::default()
                };
                run(&original, FileType::Qoi, to, &options).len()
            });
            assert!(low < high, "{to:?}: {low} and {high}");
        }

        assert_eq!(jxl_distance(None), 1.0);
        for (quality, distance) in [(100, 0.1), (90, 1.0), (30, 6.4), (29, 6.508), (1, 23.868)] {
            let result = jxl_distance(Some(quality));
            assert!((result - distance).abs() < 0.001, "{quality}: {result}");
        }
    }

    #[test]
    fn refuses_files_that_are_not_for_it() {
        let svg = b"<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'></svg>";
        let ppm = b"P6 1 1 255\n123";
        for file in [&svg[..], ppm, b"text", b""] {
            for from in [FileType::Png, FileType::Jpeg, FileType::Gif] {
                let result = try_run(file, from, FileType::Webp, &Options::default());
                let expected = "Input buffer contains unsupported image format";
                assert_eq!(error(result), expected);
            }
        }
    }

    #[test]
    fn refuses_to_write_images_a_format_is_too_small_for() {
        let wide = qoi::encode(&image(17000, 1, 3, &[0; 17000 * 3])).unwrap();
        let options = Options::default();
        for (to, name) in [(FileType::Webp, "WebP"), (FileType::Avif, "HEIF")] {
            let expected = format!("Processed image is too large for the {name} format");
            let result = try_run(&wide, FileType::Qoi, to, &options);
            assert_eq!(error(result), expected);
        }
        assert!(try_run(&wide, FileType::Qoi, FileType::Jpeg, &options).is_ok());
    }
}
