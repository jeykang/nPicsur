//! What Picsur needs of libvips, in a way that cannot be used wrong. All code
//! that calls libvips is in here.
//!
//! # Ordinary calls
//!
//! The safety comments call the call of a C function *ordinary* when it is
//! enough that every pointer passed to it
//!
//! - points to a live object of the type the function takes, or to a string
//!   that ends with a NUL,
//! - can be used until the function returns, and
//! - is not kept by the function after that.
//!
//! Objects libvips keeps get a reference of their own, which is not keeping
//! the pointer. Whatever else matters for a call is in its comment.

#![allow(unsafe_code)]

mod ffi;
pub mod value;

use crate::{Error, Result};
use std::ffi::{CStr, c_char, c_int, c_void};
use std::mem::ManuallyDrop;
use std::ops::{Deref, DerefMut};
use std::ptr::{self, NonNull};
use std::slice;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

/// Starts libvips with the settings Picsur needs. Everything in here that only
/// works after that does it too, so calling this is only for finding out about
/// problems early.
pub fn init() -> Result<()> {
    static STARTED: OnceLock<std::result::Result<(), String>> = OnceLock::new();
    let started = STARTED.get_or_init(|| start().map_err(|error| error.to_string()));
    Ok(started.clone()?)
}

fn start() -> Result<()> {
    // SAFETY: an ordinary call. Only one thread at a time can do this, which is
    // the first to get here: `init` is the only one to call this, and lets all
    // others wait until it is done.
    if unsafe { ffi::vips_init(c"picsur-worker".as_ptr()) } != 0 {
        return Err(last_error());
    }

    // SAFETY: an ordinary call, apart from GLib keeping `keep_warning`. That is
    // a `GLogFunc`, and GLib calls it with what such a function is promised.
    unsafe {
        ffi::g_log_set_handler(
            c"VIPS".as_ptr(),
            ffi::G_LOG_LEVEL_WARNING,
            keep_warning,
            ptr::null_mut(),
        )
    };

    // libvips picks a loader by looking at the data, so without this a crafted
    // upload could end up in a loader nobody meant to expose (svg, pdf,
    // imagemagick, ...)
    block(c"VipsForeignLoad", true);
    for loader in Loader::ALL {
        block(loader.class(), false);
    }

    // Images are not converted twice, caching only costs memory
    // SAFETY: an ordinary call, every number is allowed
    unsafe { ffi::vips_cache_set_max(0) };
    // SAFETY: an ordinary call, every number is allowed
    unsafe { ffi::vips_cache_set_max_mem(0) };
    // SAFETY: an ordinary call, every number is allowed
    unsafe { ffi::vips_cache_set_max_files(0) };

    limit_threads();
    Ok(())
}

/// Blocks an operation and all kinds of it, or allows them again. Does nothing
/// when this libvips does not have it.
fn block(class: &CStr, blocked: bool) {
    // SAFETY: an ordinary call
    unsafe { ffi::vips_operation_block_set(class.as_ptr(), blocked.into()) };
}

/// What reads the files of a format that Picsur accepts, and libvips supports
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Loader {
    Jpeg,
    Png,
    Webp,
    Tiff,
    Gif,
    Heif,
    Jxl,
    Jp2,
}

impl Loader {
    const ALL: [Self; 8] = [
        Self::Jpeg,
        Self::Png,
        Self::Webp,
        Self::Tiff,
        Self::Gif,
        Self::Heif,
        Self::Jxl,
        Self::Jp2,
    ];

    fn class(self) -> &'static CStr {
        match self {
            Self::Jpeg => c"VipsForeignLoadJpegBuffer",
            Self::Png => c"VipsForeignLoadPngBuffer",
            Self::Webp => c"VipsForeignLoadWebpBuffer",
            Self::Tiff => c"VipsForeignLoadTiffBuffer",
            Self::Gif => c"VipsForeignLoadNsgifBuffer",
            Self::Heif => c"VipsForeignLoadHeifBuffer",
            Self::Jxl => c"VipsForeignLoadJxlBuffer",
            Self::Jp2 => c"VipsForeignLoadJp2kBuffer",
        }
    }

    /// Finds out from its contents what reads a file
    pub fn find(file: &Blob) -> Option<Self> {
        // Without this libvips would look for loaders in a class that is null
        init().ok()?;
        let data: &[u8] = file;
        // SAFETY: an ordinary call, `data` has as many bytes as it says
        let class = unsafe { ffi::vips_foreign_find_load_buffer(data.as_ptr().cast(), data.len()) };
        if class.is_null() {
            // Not finding one is also an error to libvips
            drop(last_error());
            return None;
        }
        // SAFETY: `class` is not null, so it is the name of a class of GObject:
        // a string that ends with a NUL, which GObject never changes or frees
        let class = unsafe { CStr::from_ptr(class) };
        Self::ALL.into_iter().find(|loader| loader.class() == class)
    }

    /// Makes the operation that reads a file, which can still get arguments
    pub fn load(self, file: &Blob) -> Result<Operation> {
        Ok(Operation::new(self.class())?.set(c"buffer", file))
    }
}

/// The number of threads that work on an image, which sharp chooses the same
/// way
fn limit_threads() {
    // SAFETY: an ordinary call
    let threads = unsafe { ffi::vips_concurrency_get() };
    let limit = if cfg!(target_env = "gnu") && std::env::var_os("VIPS_CONCURRENCY").is_none() {
        // The memory allocator of glibc keeps a lot of memory when many
        // threads use it
        1
    } else if cfg!(target_env = "musl") && threads == 1024 {
        // The most it uses, which it only gets to by counting processors wrong
        std::thread::available_parallelism().map_or(1, |threads| threads.get() as c_int)
    } else {
        return;
    };
    // SAFETY: an ordinary call, every number is allowed
    unsafe { ffi::vips_concurrency_set(limit) };
}

/// Frees what libvips keeps for a thread, to be called when it is done with an
/// image
pub fn clean_up() {
    if init().is_err() {
        return;
    }
    warnings().clear();
    drop(last_error());
    // SAFETY: an ordinary call. It can be called many times, and libvips can
    // still be used after it.
    unsafe { ffi::vips_thread_shutdown() };
}

// Loaders stop at warnings, without saying in the error what was wrong
static WARNINGS: Mutex<Vec<String>> = Mutex::new(Vec::new());
const MAX_WARNINGS: usize = 10;

fn warnings() -> MutexGuard<'static, Vec<String>> {
    WARNINGS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// # Safety
///
/// The caller must pass a `message` that is a string that ends with a NUL,
/// which nothing changes or frees until this returns.
unsafe extern "C" fn keep_warning(
    _domain: *const c_char,
    _level: c_int,
    message: *const c_char,
    _data: *mut c_void,
) {
    // SAFETY: the caller promises that `message` is such a string for the whole
    // call, and `message` is not used after it
    let message = unsafe { CStr::from_ptr(message) };
    let mut warnings = warnings();
    if warnings.len() < MAX_WARNINGS {
        warnings.push(message.to_string_lossy().into_owned());
    }
}

/// What went wrong, after a function of libvips failed
fn last_error() -> Error {
    // SAFETY: an ordinary call. The string it returns, never null, is ours, and
    // has to be freed with `g_free`.
    let buffer = unsafe { ffi::vips_error_buffer_copy() };
    // SAFETY: `buffer` was just returned as a string that ends with a NUL, and
    // nothing else has it. It is freed after the last use of this.
    let message = unsafe { CStr::from_ptr(buffer) };
    let message = message.to_string_lossy().trim_end().to_owned();
    // SAFETY: an ordinary call that frees `buffer`, which is ours and is not
    // used after this: `message` is a copy
    unsafe { ffi::g_free(buffer.cast()) };

    if message.is_empty() {
        return format!("Stopped at a warning: {}", warnings().join(", ")).into();
    }
    message.into()
}

/// Memory for pixels or files. It comes from GLib, so it can be given to
/// libvips, or come from there, without copying it.
pub struct Buffer {
    // Safety invariant: either `data` is null and `length` is 0, or `data` is
    // an allocation of GLib that nothing else uses, of which at least the first
    // `length` bytes are initialized
    data: *mut u8,
    length: usize,
}

// SAFETY: a buffer is the only one to use its memory, by its invariant, so it
// does not matter which thread does that. GLib allocates and frees with the
// `calloc` and `free` of the system, that can be called on different threads.
unsafe impl Send for Buffer {}

impl Buffer {
    /// A buffer of zeroes
    pub fn zeroed(length: usize) -> Result<Self> {
        // SAFETY: an ordinary call. It returns an allocation of `length` zeroes
        // that is ours, or null when there is no memory for it or `length` is 0
        let data = unsafe { ffi::g_try_malloc0(length) }.cast::<u8>();
        if data.is_null() && length > 0 {
            return Err(format!("Not enough memory for {length} bytes").into());
        }
        Ok(Self { data, length })
    }

    /// Forgets everything after the first `length` bytes
    pub fn truncate(&mut self, length: usize) {
        // Can only make it shorter, which the invariant allows
        self.length = self.length.min(length);
    }

    /// The memory, for the caller to free with `g_free`, and its length
    fn into_raw(self) -> (*mut c_void, usize) {
        let buffer = ManuallyDrop::new(self);
        (buffer.data.cast(), buffer.length)
    }
}

impl Deref for Buffer {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        if self.data.is_null() {
            return &[];
        }
        // SAFETY: `data` is not null, so by the invariant it is an allocation
        // that starts with `length` initialized bytes, which are not more than
        // `isize::MAX` because no allocation is larger. Bytes are always
        // aligned. Writing to them takes a `&mut self`, which there is none of
        // for as long as the slice borrows `self`.
        unsafe { slice::from_raw_parts(self.data, self.length) }
    }
}

impl DerefMut for Buffer {
    fn deref_mut(&mut self) -> &mut [u8] {
        if self.data.is_null() {
            return &mut [];
        }
        // SAFETY: the same as in `deref`, and nothing else can read the bytes
        // either for as long as the slice borrows `self` mutably, since only
        // `self` uses them
        unsafe { slice::from_raw_parts_mut(self.data, self.length) }
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        // SAFETY: `g_free` takes null, or an allocation of GLib, which `data`
        // is by the invariant. Nothing else uses it, and neither does `self`
        // after this.
        unsafe { ffi::g_free(self.data.cast()) };
    }
}

impl AsRef<[u8]> for Buffer {
    fn as_ref(&self) -> &[u8] {
        self
    }
}

/// A file in memory, which clones share
pub struct Blob {
    // Safety invariant: one of the references to a live `VipsBlob`, with data
    // nothing changes
    blob: NonNull<ffi::VipsBlob>,
}

impl Blob {
    /// A `VipsBlob` starts with a `VipsArea`, which counts its references
    fn area(&self) -> *mut ffi::VipsArea {
        self.blob.as_ptr().cast()
    }
}

impl From<Buffer> for Blob {
    fn from(buffer: Buffer) -> Self {
        let (data, length) = buffer.into_raw();
        // SAFETY: an ordinary call, apart from the blob keeping `data`, which
        // it is meant to own: it was just given up by `buffer`, and
        // `vips_area_free_cb` frees it with `g_free` when the last reference to
        // the blob is gone. `data` has `length` initialized bytes, or is null
        // with a `length` of 0.
        let blob = unsafe { ffi::vips_blob_new(ffi::vips_area_free_cb, data, length) };
        // The reference that comes with a new blob is ours
        let blob = NonNull::new(blob).expect("libvips makes a blob or stops the process");
        Self { blob }
    }
}

impl TryFrom<&[u8]> for Blob {
    type Error = Error;

    fn try_from(data: &[u8]) -> Result<Self> {
        let mut buffer = Buffer::zeroed(data.len())?;
        buffer.copy_from_slice(data);
        Ok(buffer.into())
    }
}

impl Clone for Blob {
    fn clone(&self) -> Self {
        // SAFETY: an ordinary call, which adds the reference that is for the
        // clone
        unsafe { ffi::vips_area_copy(self.area()) };
        Self { blob: self.blob }
    }
}

impl Deref for Blob {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        let mut length = 0;
        // SAFETY: an ordinary call
        let data = unsafe { ffi::vips_blob_get(self.blob.as_ptr(), &mut length) };
        if data.is_null() {
            return &[];
        }
        // SAFETY: `data` is not null, so libvips says it is an allocation that
        // starts with `length` initialized bytes, which are not more than
        // `isize::MAX` because no allocation is larger. Bytes are always
        // aligned. They are there for as long as the blob is, so at least until
        // `self` gives up its reference, which it cannot while the slice
        // borrows it. Nothing changes them, by the invariant.
        unsafe { slice::from_raw_parts(data.cast(), length) }
    }
}

impl Drop for Blob {
    fn drop(&mut self) {
        // SAFETY: an ordinary call that takes a reference, which is the one of
        // `self`. It is not used after this.
        unsafe { ffi::vips_area_unref(self.area()) };
    }
}

impl AsRef<[u8]> for Blob {
    fn as_ref(&self) -> &[u8] {
        self
    }
}

/// A `VipsInterpretation`, what the bands of an image stand for
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Interpretation(c_int);

impl Interpretation {
    pub const B_W: Self = Self(1);
    pub const CMYK: Self = Self(15);
    pub const LABS: Self = Self(21);
    pub const SRGB: Self = Self(22);
    pub const RGB16: Self = Self(25);
    pub const GREY16: Self = Self(26);

    /// Whether it is meant for bands with 16 bits
    pub fn is_16_bit(self) -> bool {
        self == Self::RGB16 || self == Self::GREY16
    }
}

/// A `VipsBandFormat`, the type of the numbers in the bands of an image
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct BandFormat(c_int);

impl BandFormat {
    pub const UCHAR: Self = Self(ffi::VIPS_FORMAT_UCHAR);
    pub const USHORT: Self = Self(2);
}

/// An image, or rather how to get one: libvips mostly waits with calculating
/// pixels until something needs them
pub struct Image {
    // Safety invariant: one of the references to a live `VipsImage`
    image: NonNull<ffi::VipsImage>,
}

impl Image {
    /// An image in sRGB of pixels with a byte for each band. They are used where
    /// they are, without copying them.
    pub fn from_pixels(pixels: Buffer, width: usize, height: usize, bands: usize) -> Result<Self> {
        init()?;
        let size = [width, height, bands].map(|size| c_int::try_from(size).unwrap_or(0));
        let length = width
            .checked_mul(height)
            .and_then(|count| count.checked_mul(bands));
        if length != Some(pixels.len()) || size.contains(&0) {
            return Err(format!("Invalid size for pixels: {width}x{height}x{bands}").into());
        }

        // SAFETY: an ordinary call, apart from the image keeping `data` until
        // it closes. Until then nothing frees it: `pixels` is what owns it, and
        // when there is an image, `free_pixels` gets to own it below. libvips
        // only reads from it, and not past `length` bytes: there is an error
        // when that is too small for the image.
        let image = unsafe {
            ffi::vips_image_new_from_memory(
                pixels.data.cast(),
                pixels.length,
                size[0],
                size[1],
                size[2],
                ffi::VIPS_FORMAT_UCHAR,
            )
        };
        // Null when there is no image, otherwise the reference to it is ours
        let image = Self {
            image: NonNull::new(image).ok_or_else(last_error)?,
        };

        let (data, _) = pixels.into_raw();
        // SAFETY: an ordinary call, apart from the image keeping `free_pixels`
        // and `data`. `free_pixels` is a handler for this signal. libvips emits
        // it once, when the image is not used anymore and with it `data`, which
        // is an allocation of GLib that `pixels` just gave up.
        unsafe {
            ffi::g_signal_connect_data(
                image.object(),
                c"close".as_ptr(),
                free_pixels,
                data,
                None,
                0,
            )
        };

        // libvips leaves out sizes it does not support, instead of failing
        if [image.width(), image.height(), image.bands()] != size {
            return Err(format!("Unsupported size for pixels: {width}x{height}x{bands}").into());
        }
        image
            .operation(c"copy")?
            .set(c"interpretation", Interpretation::SRGB)
            .image()
    }

    /// Calculates all pixels
    pub fn to_pixels(&self) -> Result<Buffer> {
        let mut length = 0;
        // SAFETY: an ordinary call
        let data = unsafe { ffi::vips_image_write_to_memory(self.image.as_ptr(), &mut length) };
        if data.is_null() {
            return Err(last_error());
        }
        // The invariant holds, as libvips returned an allocation of GLib of
        // `length` bytes for the caller to free, and wrote to all of it
        Ok(Buffer {
            data: data.cast(),
            length,
        })
    }

    /// The same image with all of its pixels calculated, so they can be read in
    /// any order
    pub fn copy_memory(&self) -> Result<Self> {
        // SAFETY: an ordinary call, which returns null or a reference that is
        // ours
        let image = unsafe { ffi::vips_image_copy_memory(self.image.as_ptr()) };
        Ok(Self {
            image: NonNull::new(image).ok_or_else(last_error)?,
        })
    }

    pub fn width(&self) -> i32 {
        // SAFETY: an ordinary call
        unsafe { ffi::vips_image_get_width(self.image.as_ptr()) }
    }

    /// Of all pages together
    pub fn height(&self) -> i32 {
        // SAFETY: an ordinary call
        unsafe { ffi::vips_image_get_height(self.image.as_ptr()) }
    }

    /// Of one page
    pub fn page_height(&self) -> i32 {
        // SAFETY: an ordinary call
        unsafe { ffi::vips_image_get_page_height(self.image.as_ptr()) }
    }

    pub fn bands(&self) -> i32 {
        // SAFETY: an ordinary call
        unsafe { ffi::vips_image_get_bands(self.image.as_ptr()) }
    }

    pub fn format(&self) -> BandFormat {
        // SAFETY: an ordinary call
        BandFormat(unsafe { ffi::vips_image_get_format(self.image.as_ptr()) })
    }

    pub fn interpretation(&self) -> Interpretation {
        // SAFETY: an ordinary call
        Interpretation(unsafe { ffi::vips_image_get_interpretation(self.image.as_ptr()) })
    }

    pub fn has_alpha(&self) -> bool {
        // SAFETY: an ordinary call
        (unsafe { ffi::vips_image_hasalpha(self.image.as_ptr()) }) != 0
    }

    /// The type of a piece of metadata, 0 when it is not there
    fn metadata_type(&self, name: &CStr) -> ffi::GType {
        // SAFETY: an ordinary call
        unsafe { ffi::vips_image_get_typeof(self.image.as_ptr(), name.as_ptr()) }
    }

    pub fn has_metadata(&self, name: &CStr) -> bool {
        self.metadata_type(name) != 0
    }

    /// Metadata that is a number
    pub fn number(&self, name: &CStr) -> Option<i32> {
        if self.metadata_type(name) != ffi::G_TYPE_INT {
            return None;
        }
        let mut number = 0;
        // SAFETY: an ordinary call
        let status =
            unsafe { ffi::vips_image_get_int(self.image.as_ptr(), name.as_ptr(), &mut number) };
        (status == 0).then_some(number)
    }

    /// Metadata that is a list of numbers
    pub fn numbers(&self, name: &CStr) -> Option<Vec<i32>> {
        // SAFETY: an ordinary call
        let list_type = unsafe { ffi::vips_array_int_get_type() };
        if self.metadata_type(name) != list_type {
            return None;
        }
        let mut numbers = ptr::null_mut();
        let mut count = 0;
        // SAFETY: an ordinary call
        let status = unsafe {
            ffi::vips_image_get_array_int(
                self.image.as_ptr(),
                name.as_ptr(),
                &mut numbers,
                &mut count,
            )
        };
        let count = usize::try_from(count).ok()?;
        if status != 0 || numbers.is_null() {
            return None;
        }
        // SAFETY: `numbers` is not null, and libvips says it is an array of
        // `count` numbers, so aligned and in one allocation. It belongs to the
        // metadata of the image, which nothing changes before they are copied:
        // that takes a `NewImage`, which this is not.
        let numbers = unsafe { slice::from_raw_parts(numbers, count) };
        Some(numbers.to_vec())
    }

    /// Makes an operation on this image, which can still get arguments
    pub fn operation(&self, name: &CStr) -> Result<Operation> {
        Ok(Operation::new(name)?.set(c"in", self))
    }

    /// A part of the image
    pub fn crop(&self, left: usize, top: usize, width: usize, height: usize) -> Result<Self> {
        Operation::new(c"extract_area")?
            .set(c"input", self)
            .set(c"left", i32::try_from(left)?)
            .set(c"top", i32::try_from(top)?)
            .set(c"width", i32::try_from(width)?)
            .set(c"height", i32::try_from(height)?)
            .image()
    }

    /// The bands of this image, followed by those of another one
    pub fn join_bands(&self, other: &Self) -> Result<Self> {
        let mut joined = ptr::null_mut();
        // SAFETY: an ordinary call. The null terminates the empty list of
        // optional arguments. If the call returns 0, `joined` is a reference
        // that is ours.
        let status = unsafe {
            ffi::vips_bandjoin2(
                self.image.as_ptr(),
                other.image.as_ptr(),
                &mut joined,
                ptr::null::<c_char>(),
            )
        };
        if status != 0 {
            return Err(last_error());
        }
        Ok(Self {
            image: NonNull::new(joined).ok_or("libvips did not return an image")?,
        })
    }

    /// The same image with changes to its metadata
    pub fn with_metadata(&self, change: impl FnOnce(&mut NewImage)) -> Result<Self> {
        let mut image = NewImage(self.operation(c"copy")?.image()?);
        change(&mut image);
        Ok(image.0)
    }

    /// Images are GObjects
    fn object(&self) -> *mut ffi::GObject {
        self.image.as_ptr().cast()
    }
}

impl Clone for Image {
    fn clone(&self) -> Self {
        // SAFETY: an ordinary call, which adds the reference that is for the
        // clone
        unsafe { ffi::g_object_ref(self.object()) };
        Self { image: self.image }
    }
}

impl Drop for Image {
    fn drop(&mut self) {
        // SAFETY: an ordinary call that takes a reference, which is the one of
        // `self`. It is not used after this.
        unsafe { ffi::g_object_unref(self.object()) };
    }
}

/// Frees the pixels of an image that is closed
///
/// # Safety
///
/// The caller must pass `pixels` that are an allocation of GLib or null, which
/// nothing uses during or after this call.
unsafe extern "C" fn free_pixels(_image: *mut ffi::GObject, pixels: *mut c_void) {
    // SAFETY: `g_free` asks for exactly what the caller promises
    unsafe { ffi::g_free(pixels) };
}

/// An image nothing else uses yet, which is the only time its metadata can be
/// changed
pub struct NewImage(Image);

impl NewImage {
    pub fn set_number(&mut self, name: &CStr, number: i32) {
        // SAFETY: an ordinary call, for an image nothing else uses
        unsafe { ffi::vips_image_set_int(self.0.image.as_ptr(), name.as_ptr(), number) };
    }

    pub fn set_numbers(&mut self, name: &CStr, numbers: &[i32]) {
        let count = c_int::try_from(numbers.len()).unwrap_or(c_int::MAX);
        // SAFETY: an ordinary call, for an image nothing else uses. It copies
        // the first `count` of `numbers`, which are not more than there are.
        unsafe {
            ffi::vips_image_set_array_int(
                self.0.image.as_ptr(),
                name.as_ptr(),
                numbers.as_ptr(),
                count,
            )
        };
    }

    pub fn remove(&mut self, name: &CStr) {
        // SAFETY: an ordinary call, for an image nothing else uses
        unsafe { ffi::vips_image_remove(self.0.image.as_ptr(), name.as_ptr()) };
    }
}

/// An argument for an operation. Enumerations are passed as numbers.
pub enum Argument<'a> {
    Bool(bool),
    Int(i32),
    Double(f64),
    String(&'a CStr),
    Image(&'a Image),
    Blob(&'a Blob),
}

macro_rules! arguments {
    ($($type:ty => $variant:ident($($field:tt)*)),* $(,)?) => {
        $(
            impl<'a> From<$type> for Argument<'a> {
                fn from(value: $type) -> Self {
                    Self::$variant(value$($field)*)
                }
            }
        )*
    };
}
arguments! {
    bool => Bool(),
    i32 => Int(),
    f64 => Double(),
    BandFormat => Int(.0),
    Interpretation => Int(.0),
    &'a CStr => String(),
    &'a Image => Image(),
    &'a Blob => Blob(),
}

/// One of the operations of libvips, which are listed at
/// <https://www.libvips.org/API/current/function-list.html>
pub struct Operation {
    // Safety invariant: one of the references to a live `VipsOperation`, and
    // when it was run, a reference to each image it put out
    operation: NonNull<ffi::VipsOperation>,
}

impl Operation {
    /// Fails for operations this libvips does not have. Those that are blocked
    /// only fail when they are run.
    fn new(name: &CStr) -> Result<Self> {
        init()?;
        // SAFETY: an ordinary call, which returns null or a reference that is
        // ours to an operation that has yet to run
        let operation = unsafe { ffi::vips_operation_new(name.as_ptr()) };
        Ok(Self {
            operation: NonNull::new(operation).ok_or_else(last_error)?,
        })
    }

    /// Sets an argument. libvips logs it when the operation has none with that
    /// name and type, and goes on without.
    pub fn set<'a>(self, name: &CStr, argument: impl Into<Argument<'a>>) -> Self {
        let argument = argument.into();
        let mut value = ffi::GValue::EMPTY;

        let value_type = match argument {
            Argument::Bool(_) => ffi::G_TYPE_BOOLEAN,
            Argument::Int(_) => ffi::G_TYPE_INT,
            Argument::Double(_) => ffi::G_TYPE_DOUBLE,
            Argument::String(_) => ffi::G_TYPE_STRING,
            // SAFETY: an ordinary call
            Argument::Image(_) => unsafe { ffi::vips_image_get_type() },
            // SAFETY: an ordinary call
            Argument::Blob(_) => unsafe { ffi::vips_blob_get_type() },
        };
        // SAFETY: an ordinary call, for a value that is still empty
        unsafe { ffi::g_value_init(&mut value, value_type) };

        match argument {
            // SAFETY: an ordinary call, `value` was made for this type above
            Argument::Bool(bool) => unsafe { ffi::g_value_set_boolean(&mut value, bool.into()) },
            // SAFETY: an ordinary call, `value` was made for this type above
            Argument::Int(int) => unsafe { ffi::g_value_set_int(&mut value, int) },
            // SAFETY: an ordinary call, `value` was made for this type above
            Argument::Double(double) => unsafe { ffi::g_value_set_double(&mut value, double) },
            // SAFETY: an ordinary call, `value` was made for this type above
            // and gets a copy of the string
            Argument::String(string) => unsafe {
                ffi::g_value_set_string(&mut value, string.as_ptr())
            },
            // SAFETY: an ordinary call, `value` was made for this type above
            // and gets a reference of its own
            Argument::Image(image) => unsafe {
                ffi::g_value_set_object(&mut value, image.object())
            },
            // SAFETY: an ordinary call, `value` was made for this type above
            // and gets a reference of its own
            Argument::Blob(blob) => unsafe {
                ffi::g_value_set_boxed(&mut value, blob.blob.as_ptr().cast())
            },
        }

        // SAFETY: an ordinary call, for which the operation copies what is in
        // `value`, with a reference of its own to images and blobs
        unsafe { ffi::g_object_set_property(self.object(), name.as_ptr(), &value) };
        // SAFETY: an ordinary call, `value` was initialized above and is not
        // used after this
        unsafe { ffi::g_value_unset(&mut value) };
        self
    }

    /// Runs it, for the image it puts out
    pub fn image(self) -> Result<Image> {
        // SAFETY: an ordinary call
        let image_type = unsafe { ffi::vips_image_get_type() };
        let image = self.run(c"out", image_type, |value| {
            // SAFETY: an ordinary call, `run` promises that `value` is for
            // images. Returns null, or a reference that is ours.
            unsafe { ffi::g_value_dup_object(value) }
        })?;
        Ok(Image {
            image: NonNull::new(image.cast()).ok_or("libvips did not return an image")?,
        })
    }

    /// Runs it, for the file it puts out. Those are not changed by libvips once
    /// they are done.
    pub fn file(self) -> Result<Blob> {
        // SAFETY: an ordinary call
        let blob_type = unsafe { ffi::vips_blob_get_type() };
        let blob = self.run(c"buffer", blob_type, |value| {
            // SAFETY: an ordinary call, `run` promises that `value` is for
            // blobs. Returns null, or a reference that is ours.
            unsafe { ffi::g_value_dup_boxed(value) }
        })?;
        Ok(Blob {
            blob: NonNull::new(blob.cast()).ok_or("libvips did not return a file")?,
        })
    }

    /// Runs it, and passes what it put out as `name` to `take`
    ///
    /// # Safety-usable invariant
    ///
    /// The value `take` gets is initialized, with `value_type` as its type.
    fn run<T>(
        self,
        name: &CStr,
        value_type: ffi::GType,
        take: impl FnOnce(&ffi::GValue) -> T,
    ) -> Result<T> {
        // SAFETY: an ordinary call. It leaves a reference to every image it
        // puts out, also when it fails, that `drop` takes care of.
        if unsafe { ffi::vips_object_build(self.object()) } != 0 {
            return Err(last_error());
        }

        let mut value = ffi::GValue::EMPTY;
        // SAFETY: an ordinary call, for a value that is still empty
        unsafe { ffi::g_value_init(&mut value, value_type) };
        // SAFETY: an ordinary call, for which `value` gets a reference of its
        // own
        unsafe { ffi::g_object_get_property(self.object(), name.as_ptr(), &mut value) };
        let taken = take(&value);
        // SAFETY: an ordinary call, `value` was initialized above and is not
        // used after this
        unsafe { ffi::g_value_unset(&mut value) };
        Ok(taken)
    }

    /// Operations are GObjects
    fn object(&self) -> *mut ffi::GObject {
        self.operation.as_ptr().cast()
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        // SAFETY: an ordinary call that takes the references to the images it
        // put out, which are ours by the invariant. There are none before it is
        // run. Anything still using one has a reference of its own.
        unsafe { ffi::vips_object_unref_outputs(self.object()) };
        // SAFETY: an ordinary call that takes a reference, which is the one of
        // `self`. It is not used after this.
        unsafe { ffi::g_object_unref(self.object()) };
    }
}
