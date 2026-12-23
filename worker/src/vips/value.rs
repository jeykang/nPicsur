//! Values of the enumerations of libvips that operations take as arguments, from
//! its headers

pub const ACCESS_SEQUENTIAL: i32 = 1;
pub const FAIL_ON_WARNING: i32 = 3;

pub const KERNEL_CUBIC: i32 = 2;
pub const KERNEL_LANCZOS3: i32 = 5;

pub const DIRECTION_HORIZONTAL: i32 = 0;
pub const DIRECTION_VERTICAL: i32 = 1;

pub const ANGLE_D90: i32 = 1;
pub const ANGLE_D180: i32 = 2;
pub const ANGLE_D270: i32 = 3;

pub const INTENT_PERCEPTUAL: i32 = 0;

pub const FOREIGN_KEEP_NONE: i32 = 0;
pub const FOREIGN_SUBSAMPLE_ON: i32 = 1;
pub const FOREIGN_SUBSAMPLE_OFF: i32 = 2;
pub const FOREIGN_TIFF_COMPRESSION_JPEG: i32 = 1;
pub const FOREIGN_TIFF_RESUNIT_INCH: i32 = 1;
pub const FOREIGN_HEIF_COMPRESSION_AV1: i32 = 4;
