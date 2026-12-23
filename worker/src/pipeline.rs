//! Opening images and editing them, with the same steps in the same order as
//! sharp 0.35 for the options that Picsur has. It used that before, and another
//! order often means slightly different colours or a lot more memory.

use crate::Result;
use crate::codecs::MAX_PIXELS;
use crate::frames::{Frames, Timing};
use crate::protocol::Options;
use crate::vips::{BandFormat, Blob, Image, Interpretation, Loader, Operation, value};
use std::ffi::CStr;
use std::num::NonZeroU16;

/// Colours, transparency and another one, which some TIFFs have
const MAX_BANDS: i32 = 5;

/// The most milliseconds a frame is shown, and times an animation is played,
/// that can be stored in every format
const MAX_TIMING: i32 = 0xffff;

// Metadata of libvips
const PAGES: &CStr = c"n-pages";
const PAGE_HEIGHT: &CStr = c"page-height";
const DELAYS: &CStr = c"delay";
const PLAYS: &CStr = c"loop";
const ORIENTATION: &CStr = c"orientation";
// There when an image can only be read from top to bottom
const SEQUENTIAL: &CStr = c"vips-sequential";

/// A file libvips can read
struct File {
    data: Blob,
    loader: Loader,
    first_page: i32,
    /// How many to read, -1 for all of them
    pages: i32,
}

impl File {
    /// What opens it, only reading as much as is needed to know its size
    fn load(&self) -> Result<Operation> {
        let load = self
            .loader
            .load(&self.data)?
            .set(c"access", value::ACCESS_SEQUENTIAL)
            .set(c"fail-on", value::FAIL_ON_WARNING);
        Ok(match self.loader {
            // Always a single page
            Loader::Jpeg | Loader::Png | Loader::Jp2 => load,
            _ => load.set(c"page", self.first_page).set(c"n", self.pages),
        })
    }

    fn open(&self) -> Result<Image> {
        self.load()?
            .image()
            .map_err(|error| format!("Input buffer has corrupt header: {error}").into())
    }

    /// Opens it at a smaller size, when the format can do that faster than
    /// resizing. It is still larger than the size asked for.
    fn open_smaller(&self, shrink: f64) -> Result<Option<Image>> {
        match self.loader {
            Loader::Jpeg => {
                let factor = match shrink {
                    8.0.. => 8,
                    4.0.. => 4,
                    2.0.. => 2,
                    _ => return Ok(None),
                };
                // libjpeg rounds sizes up, which must not make the image larger
                // than it was asked to be shrunk to
                let factor = if shrink as i32 == factor {
                    factor / 2
                } else {
                    factor
                };
                if factor == 1 {
                    return Ok(None);
                }
                self.load()?.set(c"shrink", factor).image().map(Some)
            }
            Loader::Webp if shrink > 1.0 => {
                self.load()?.set(c"scale", 1.0 / shrink).image().map(Some)
            }
            _ => Ok(None),
        }
    }
}

/// An image that can be edited
pub struct Input {
    image: Image,
    /// Where it is read from, to do that again at a smaller size
    file: Option<File>,
    pages: i32,
    /// How it plays, when that is not in the metadata of the image
    timing: Option<Timing>,
    /// Whether it still has to be turned the way its EXIF orientation says
    turn_upright: bool,
}

impl Input {
    /// Opens a file. When it is not for an animation, only the first page of it.
    pub fn open(data: Blob, animated: bool) -> Result<Self> {
        let loader = Loader::find(&data).ok_or("Input buffer contains unsupported image format")?;
        let mut file = File {
            data,
            loader,
            first_page: 0,
            pages: if animated { -1 } else { 1 },
        };
        let mut image = file.open()?;

        // The image that is meant to be shown need not be the first one
        if loader == Loader::Heif
            && !animated
            && image.number(PAGES) > Some(1)
            && let Some(primary @ 1..) = image.number(c"heif-primary")
        {
            file.first_page = primary;
            image = file.open()?;
        }

        check_size(&image)?;
        Ok(Self {
            // Not as many as the metadata says there are, as libvips also calls
            // the smaller sizes in a JPEG 2000 image pages
            pages: image.height() / image.page_height(),
            image,
            file: Some(file),
            timing: None,
            turn_upright: false,
        })
    }

    pub fn from_frames(frames: Frames, timing: Option<Timing>) -> Result<Self> {
        let pages = i32::try_from(frames.pages)?;
        let page_height = i32::try_from(frames.height)?;
        let mut image = frames.into_image()?;
        check_size(&image)?;
        if pages > 1 {
            image = image.with_metadata(|metadata| {
                metadata.set_number(PAGES, pages);
                metadata.set_number(PAGE_HEIGHT, page_height);
            })?;
        }
        Ok(Self {
            image,
            file: None,
            pages,
            timing,
            turn_upright: false,
        })
    }

    /// Photos are often stored sideways, with their EXIF orientation saying how
    /// to turn them. Rendering applies it after this.
    pub fn upright(self) -> Self {
        Self {
            turn_upright: true,
            ..self
        }
    }

    pub fn is_animation(&self) -> bool {
        self.pages > 1
    }

    /// The EXIF orientation, 1 when it does not have to be turned
    pub fn orientation(&self) -> i32 {
        self.image.number(ORIENTATION).unwrap_or(1)
    }

    pub fn timing(&self) -> Timing {
        self.timing
            .clone()
            .unwrap_or_else(|| read_timing(&self.image))
    }

    /// Edits the image and converts it to sRGB with 8 bits per channel. That
    /// mostly happens when its pixels are used.
    pub fn render(self, options: &Options) -> Result<Rendered> {
        let Self {
            mut image,
            file,
            pages,
            timing,
            turn_upright,
        } = self;
        let page_height = |image: &Image| match pages {
            1 => image.height(),
            _ => image.page_height(),
        };

        let (upright_angle, upright_mirror) = match image.number(ORIENTATION) {
            Some(orientation) if turn_upright => upright(orientation),
            _ => (0, false),
        };
        // It is resized before it is turned
        let size = if upright_angle % 180 == 0 {
            Size(options.width, options.height)
        } else {
            Size(options.height, options.width)
        };

        if let (Some(file), true) = (file, size.is_given()) {
            let shrink = size.shrink(image.width(), page_height(&image), options.shrinkonly);
            if let Some(smaller) = file.open_smaller(shrink.0.min(shrink.1))? {
                image = smaller;
            }
        }
        if turn_upright {
            image = image.with_metadata(|metadata| {
                metadata.remove(ORIENTATION);
                metadata.remove(c"exif-ifd0-Orientation");
            })?;
        }

        let height = page_height(&image);
        let (shrink_x, mut shrink_y) = size.shrink(image.width(), height, options.shrinkonly);
        let new_page_height = (f64::from(height) / shrink_y).round_ties_even() as i32;
        if image.height() > height {
            // So that every page gets the same height, in whole pixels
            let new_height = new_page_height
                .checked_mul(pages)
                .ok_or("Invalid dimensions")?;
            shrink_y = f64::from(image.height()) / f64::from(new_height);
        }

        let (new_image, has_p3_colours) = apply_profile(image)?;
        image = new_image;
        if options.greyscale {
            image = image
                .operation(c"colourspace")?
                .set(c"space", Interpretation::B_W)
                .image()?;
        }
        image = resize(image, shrink_x, shrink_y, value::KERNEL_CUBIC)?;

        let angle = i32::from(options.rotate) % 360;
        if upright_angle != 0 || options.flipy || angle != 0 {
            image = in_any_order(image)?;
        }
        image = rotate(image, upright_angle)?;
        if options.flipy {
            image = flip(&image, value::DIRECTION_VERTICAL)?;
        }
        if options.flipx != upright_mirror {
            image = flip(&image, value::DIRECTION_HORIZONTAL)?;
        }
        image = rotate(image, angle)?;

        while options.noalpha && image.bands() > 1 && image.has_alpha() {
            image = extract_bands(&image, 0, image.bands() - 1)?;
        }

        image = to_srgb(image, has_p3_colours)?;
        if options.negative {
            image = invert(image)?;
        }

        Ok(Rendered {
            image,
            pages,
            page_height: new_page_height,
            timing,
        })
    }
}

/// How an animation plays, as far as its file says so
fn read_timing(image: &Image) -> Timing {
    let plays = image.number(PLAYS).unwrap_or(0);
    Timing {
        delays: image.numbers(DELAYS).unwrap_or_default(),
        plays: plays.try_into().unwrap_or(0),
    }
}

fn check_size(image: &Image) -> Result<()> {
    if i64::from(image.width()) * i64::from(image.height()) > MAX_PIXELS as i64 {
        return Err("Input image exceeds pixel limit".into());
    }
    if image.bands() > MAX_BANDS {
        return Err("Input image exceeds channel limit".into());
    }
    Ok(())
}

/// How to show an image upright that has an EXIF orientation: the angle to turn
/// it, and whether it has to be mirrored left to right after that
fn upright(orientation: i32) -> (i32, bool) {
    match orientation {
        2 => (0, true),
        3 => (180, false),
        4 => (180, true),
        5 => (90, true),
        6 => (90, false),
        7 => (270, true),
        8 => (270, false),
        _ => (0, false),
    }
}

/// The width and height asked for. With only one of them, the other one is what
/// keeps the proportions.
struct Size(Option<NonZeroU16>, Option<NonZeroU16>);

impl Size {
    fn is_given(&self) -> bool {
        self.0.is_some() || self.1.is_some()
    }

    /// How many times smaller the width and height become
    fn shrink(&self, width: i32, height: i32, only_smaller: bool) -> (f64, f64) {
        let shrink =
            |from: i32, to: Option<NonZeroU16>| to.map(|to| f64::from(from) / f64::from(to.get()));
        let shrink = match (shrink(width, self.0), shrink(height, self.1)) {
            (Some(x), Some(y)) => (x, y),
            (Some(both), None) | (None, Some(both)) => (both, both),
            (None, None) => (1.0, 1.0),
        };
        let smallest = if only_smaller { 1.0 } else { 0.0 };
        (
            // At least a pixel is left
            shrink.0.max(smallest).min(f64::from(width)),
            shrink.1.max(smallest).min(f64::from(height)),
        )
    }
}

/// Converts colours to sRGB, or to P3 for images with 16 bits per channel that
/// have a profile, which is what the second value says
fn apply_profile(image: Image) -> Result<(Image, bool)> {
    let interpretation = image.interpretation();
    let transform = || -> Result<Operation> {
        let is_wide = interpretation == Interpretation::RGB16;
        Ok(image
            .operation(c"icc_transform")?
            .set(c"output-profile", if is_wide { c"p3" } else { c"srgb" })
            .set(c"intent", value::INTENT_PERCEPTUAL))
    };

    let ignores_profile = [Interpretation::LABS, Interpretation::GREY16];
    if image.has_metadata(c"icc-profile-data") && !ignores_profile.contains(&interpretation) {
        let transformed = transform()?
            .set(c"embedded", true)
            .set(c"depth", if interpretation.is_16_bit() { 16 } else { 8 })
            .image();
        return Ok(match transformed {
            Ok(image) => {
                let is_p3 = image.interpretation() == Interpretation::RGB16;
                (image, is_p3)
            }
            // Some images have a profile that is not one, or for another kind
            // of image. They are shown without it.
            Err(_) => (image, false),
        });
    }
    if interpretation == Interpretation::CMYK {
        let transformed = transform()?.set(c"input-profile", c"cmyk").image()?;
        return Ok((transformed, false));
    }
    Ok((image, false))
}

/// The last step for colours, for savers that want them in sRGB with 8 bits
fn to_srgb(mut image: Image, has_p3_colours: bool) -> Result<Image> {
    if image.interpretation().is_16_bit() {
        image = cast(image, BandFormat::USHORT)?;
    }
    if has_p3_colours {
        image = image
            .operation(c"icc_transform")?
            .set(c"output-profile", c"srgb")
            .set(c"input-profile", c"p3")
            .set(c"intent", value::INTENT_PERCEPTUAL)
            .image()?;
    }
    let interpretation = image.interpretation();
    if interpretation != Interpretation::SRGB {
        image = image
            .operation(c"colourspace")?
            .set(c"space", Interpretation::SRGB)
            .set(c"source-space", interpretation)
            .image()?;
    }
    Ok(image)
}

fn cast(image: Image, format: BandFormat) -> Result<Image> {
    if image.format() == format {
        return Ok(image);
    }
    image.operation(c"cast")?.set(c"format", format).image()
}

fn resize(mut image: Image, shrink_x: f64, shrink_y: f64, kernel: i32) -> Result<Image> {
    if shrink_x == 1.0 && shrink_y == 1.0 {
        return Ok(image);
    }
    // The colours of transparent pixels must not show up around what is not
    // transparent
    let format = image.format();
    let has_alpha = image.has_alpha();
    if has_alpha {
        image = cast(image.operation(c"premultiply")?.image()?, format)?;
    }
    image = image
        .operation(c"resize")?
        .set(c"scale", 1.0 / shrink_x)
        .set(c"vscale", 1.0 / shrink_y)
        .set(c"kernel", kernel)
        .image()?;
    if has_alpha {
        image = cast(image.operation(c"unpremultiply")?.image()?, format)?;
    }
    Ok(image)
}

/// Images are read from top to bottom while they are written the same way, which
/// is impossible after turning them. Those are kept in memory instead.
fn in_any_order(image: Image) -> Result<Image> {
    if !image.has_metadata(SEQUENTIAL) {
        return Ok(image);
    }
    image
        .copy_memory()?
        .with_metadata(|metadata| metadata.remove(SEQUENTIAL))
}

/// Turns an image clockwise
fn rotate(image: Image, angle: i32) -> Result<Image> {
    let angle = match angle {
        90 => value::ANGLE_D90,
        180 => value::ANGLE_D180,
        270 => value::ANGLE_D270,
        _ => return Ok(image),
    };
    image.operation(c"rot")?.set(c"angle", angle).image()
}

fn flip(image: &Image, direction: i32) -> Result<Image> {
    image
        .operation(c"flip")?
        .set(c"direction", direction)
        .image()
}

fn extract_bands(image: &Image, first: i32, count: i32) -> Result<Image> {
    image
        .operation(c"extract_band")?
        .set(c"band", first)
        .set(c"n", count)
        .image()
}

/// Inverts the colours of an image in sRGB, but not its alpha channel
fn invert(image: Image) -> Result<Image> {
    if !image.has_alpha() {
        return image.operation(c"invert")?.image();
    }
    // The colours are in the first three bands
    let colours = extract_bands(&image, 0, 3)?;
    let alpha = extract_bands(&image, 3, image.bands() - 3)?;
    colours.operation(c"invert")?.image()?.join_bands(&alpha)
}

/// An edited image, in sRGB with 8 bits per channel
pub struct Rendered {
    image: Image,
    pages: i32,
    page_height: i32,
    /// How it plays, when that is not in the metadata of the image
    timing: Option<Timing>,
}

impl Rendered {
    pub fn timing(&self) -> Timing {
        self.timing
            .clone()
            .unwrap_or_else(|| read_timing(&self.image))
    }

    /// Calculates all pixels
    pub fn frames(self) -> Result<Frames> {
        if self.image.height() % self.pages != 0 {
            return Err("Frames of different heights".into());
        }
        let image = cast(self.image, BandFormat::UCHAR)?;
        Ok(Frames {
            width: image.width().try_into()?,
            height: (image.height() / self.pages).try_into()?,
            channels: image.bands().try_into()?,
            pages: self.pages.try_into()?,
            pixels: image.to_pixels()?,
        })
    }

    /// Adds that nothing is transparent, unless the image says already what is
    pub fn with_alpha(self) -> Result<Self> {
        if self.image.has_alpha() {
            return Ok(self);
        }
        Ok(Self {
            image: self.image.operation(c"addalpha")?.image()?,
            ..self
        })
    }

    /// Makes a still image fit in a square, if it is larger than that
    pub fn within(self, length: usize) -> Result<Self> {
        let (width, height) = (self.image.width(), self.image.height());
        let shrink = f64::from(width.max(height)) / length as f64;
        let shrink = shrink.max(1.0);
        Ok(Self {
            image: resize(
                self.image,
                shrink.min(f64::from(width)),
                shrink.min(f64::from(height)),
                value::KERNEL_LANCZOS3,
            )?,
            ..self
        })
    }

    /// The image, with what libvips needs to know to write an animation
    pub fn into_image(self) -> Result<Image> {
        let Self {
            image,
            pages,
            page_height,
            timing,
        } = self;
        image.with_metadata(|metadata| {
            if pages > 1 {
                metadata.set_number(PAGES, pages);
                metadata.set_number(PAGE_HEIGHT, page_height);
            }
            if let Some(Timing { delays, plays }) = timing {
                let delays: Vec<i32> = delays.iter().map(|&delay| delay.min(MAX_TIMING)).collect();
                match delays[..] {
                    [] => {}
                    [delay] => metadata.set_numbers(DELAYS, &vec![delay; pages as usize]),
                    _ => metadata.set_numbers(DELAYS, &delays),
                }
                metadata.set_number(PLAYS, plays.min(MAX_TIMING as u32) as i32);
            } else if pages == 1 {
                metadata.set_number(PLAYS, 1);
            }
        })
    }
}
