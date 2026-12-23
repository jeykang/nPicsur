//! The functions of libvips and GLib that [`super`] calls, as their headers
//! declare them for 64 bit Linux and macOS

use std::ffi::{c_char, c_double, c_int, c_uint, c_ulong, c_void};
use std::marker::{PhantomData, PhantomPinned};

// Only used behind pointers, their fields are up to libvips
macro_rules! opaque {
    ($($name:ident),*) => {
        $(
            #[repr(C)]
            pub struct $name {
                _data: (),
                _marker: PhantomData<(*mut u8, PhantomPinned)>,
            }
        )*
    };
}
opaque!(GObject, VipsArea, VipsBlob, VipsImage, VipsOperation);

pub type GType = usize;

// The types that are built into GLib, `G_TYPE_MAKE_FUNDAMENTAL(x)`
pub const G_TYPE_BOOLEAN: GType = 5 << 2;
pub const G_TYPE_INT: GType = 6 << 2;
pub const G_TYPE_DOUBLE: GType = 15 << 2;
pub const G_TYPE_STRING: GType = 16 << 2;

#[repr(C)]
pub struct GValue {
    g_type: GType,
    data: [u64; 2],
}

impl GValue {
    /// `G_VALUE_INIT`, what `g_value_init` takes
    pub const EMPTY: Self = Self {
        g_type: 0,
        data: [0; 2],
    };
}

pub const G_LOG_LEVEL_WARNING: c_int = 1 << 4;

pub type GLogFunc = unsafe extern "C" fn(
    log_domain: *const c_char,
    log_level: c_int,
    message: *const c_char,
    user_data: *mut c_void,
);

pub type VipsCallbackFn = unsafe extern "C" fn(a: *mut c_void, b: *mut c_void) -> c_int;

/// What handles the `close` signal of a `VipsObject`
pub type CloseHandler = unsafe extern "C" fn(object: *mut GObject, user_data: *mut c_void);

pub const VIPS_FORMAT_UCHAR: c_int = 0;

unsafe extern "C" {
    pub fn g_free(mem: *mut c_void);
    pub fn g_try_malloc0(n_bytes: usize) -> *mut c_void;
    pub fn g_log_set_handler(
        log_domain: *const c_char,
        log_levels: c_int,
        log_func: GLogFunc,
        user_data: *mut c_void,
    ) -> c_uint;

    pub fn g_object_ref(object: *mut GObject) -> *mut GObject;
    pub fn g_object_unref(object: *mut GObject);
    pub fn g_object_get_property(object: *mut GObject, name: *const c_char, value: *mut GValue);
    pub fn g_object_set_property(object: *mut GObject, name: *const c_char, value: *const GValue);
    /// Declared for the only signal it is used with, it takes the handlers of
    /// all of them
    pub fn g_signal_connect_data(
        instance: *mut GObject,
        detailed_signal: *const c_char,
        c_handler: CloseHandler,
        data: *mut c_void,
        destroy_data: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
        connect_flags: c_int,
    ) -> c_ulong;

    pub fn g_value_init(value: *mut GValue, g_type: GType) -> *mut GValue;
    pub fn g_value_unset(value: *mut GValue);
    pub fn g_value_set_boolean(value: *mut GValue, v_boolean: c_int);
    pub fn g_value_set_int(value: *mut GValue, v_int: c_int);
    pub fn g_value_set_double(value: *mut GValue, v_double: c_double);
    pub fn g_value_set_string(value: *mut GValue, v_string: *const c_char);
    pub fn g_value_set_object(value: *mut GValue, v_object: *mut GObject);
    pub fn g_value_set_boxed(value: *mut GValue, v_boxed: *const c_void);
    pub fn g_value_dup_object(value: *const GValue) -> *mut GObject;
    pub fn g_value_dup_boxed(value: *const GValue) -> *mut c_void;

    pub fn vips_init(argv0: *const c_char) -> c_int;
    pub fn vips_thread_shutdown();
    pub fn vips_error_buffer_copy() -> *mut c_char;
    pub fn vips_cache_set_max(max: c_int);
    pub fn vips_cache_set_max_mem(max_mem: usize);
    pub fn vips_cache_set_max_files(max_files: c_int);
    pub fn vips_concurrency_get() -> c_int;
    pub fn vips_concurrency_set(concurrency: c_int);

    pub fn vips_area_copy(area: *mut VipsArea) -> *mut VipsArea;
    pub fn vips_area_unref(area: *mut VipsArea);
    pub fn vips_area_free_cb(mem: *mut c_void, area: *mut c_void) -> c_int;
    pub fn vips_array_int_get_type() -> GType;
    pub fn vips_blob_get_type() -> GType;
    pub fn vips_blob_new(
        free_fn: VipsCallbackFn,
        data: *const c_void,
        length: usize,
    ) -> *mut VipsBlob;
    pub fn vips_blob_get(blob: *mut VipsBlob, length: *mut usize) -> *const c_void;

    pub fn vips_operation_new(name: *const c_char) -> *mut VipsOperation;
    pub fn vips_operation_block_set(name: *const c_char, state: c_int);
    pub fn vips_object_build(object: *mut GObject) -> c_int;
    pub fn vips_object_unref_outputs(object: *mut GObject);
    pub fn vips_foreign_find_load_buffer(data: *const c_void, size: usize) -> *const c_char;
    /// After `out` come the names and values of optional arguments, and a null
    pub fn vips_bandjoin2(
        in1: *mut VipsImage,
        in2: *mut VipsImage,
        out: *mut *mut VipsImage,
        ...
    ) -> c_int;

    pub fn vips_image_get_type() -> GType;
    pub fn vips_image_new_from_memory(
        data: *const c_void,
        size: usize,
        width: c_int,
        height: c_int,
        bands: c_int,
        format: c_int,
    ) -> *mut VipsImage;
    pub fn vips_image_write_to_memory(image: *mut VipsImage, size: *mut usize) -> *mut c_void;
    pub fn vips_image_copy_memory(image: *mut VipsImage) -> *mut VipsImage;
    pub fn vips_image_get_width(image: *const VipsImage) -> c_int;
    pub fn vips_image_get_height(image: *const VipsImage) -> c_int;
    pub fn vips_image_get_bands(image: *const VipsImage) -> c_int;
    pub fn vips_image_get_format(image: *const VipsImage) -> c_int;
    pub fn vips_image_get_interpretation(image: *const VipsImage) -> c_int;
    pub fn vips_image_get_page_height(image: *mut VipsImage) -> c_int;
    pub fn vips_image_hasalpha(image: *mut VipsImage) -> c_int;
    pub fn vips_image_get_typeof(image: *const VipsImage, name: *const c_char) -> GType;
    pub fn vips_image_get_int(
        image: *const VipsImage,
        name: *const c_char,
        out: *mut c_int,
    ) -> c_int;
    pub fn vips_image_get_array_int(
        image: *mut VipsImage,
        name: *const c_char,
        out: *mut *mut c_int,
        n: *mut c_int,
    ) -> c_int;
    pub fn vips_image_set_int(image: *mut VipsImage, name: *const c_char, i: c_int);
    pub fn vips_image_set_array_int(
        image: *mut VipsImage,
        name: *const c_char,
        array: *const c_int,
        n: c_int,
    );
    pub fn vips_image_remove(image: *mut VipsImage, name: *const c_char) -> c_int;
}
