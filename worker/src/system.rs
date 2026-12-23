//! What is asked of the system this runs on

#![allow(unsafe_code)]

use crate::Result;
use std::fs::{self, File};
use std::io;
use std::os::fd::AsFd;

/// Stops the process right away. Leaving it to `std` would also run what the
/// libraries clean up at the end, which goes wrong when other threads still use
/// them.
pub fn exit(code: i32) -> ! {
    // SAFETY: `_exit` can be called at any time with any number
    unsafe { libc::_exit(code) }
}

/// Everything written to stdout ends up in stderr after this, only the file
/// returned is what stdout was. Libraries can print whatever they want without
/// it ending up in between messages.
pub fn take_stdout() -> Result<File> {
    let stdout = io::stdout().as_fd().try_clone_to_owned()?;
    // SAFETY: `dup2` can be called with any numbers. This closes what stdout
    // was, which nothing in this process owns, and puts what stderr is in its
    // place, so it is still there for `std::io::stdout`.
    let status = unsafe { libc::dup2(libc::STDERR_FILENO, libc::STDOUT_FILENO) };
    if status == -1 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(stdout.into())
}

/// Gives memory that was freed back to the system. The allocator of glibc keeps
/// it otherwise, others do this themselves.
pub fn trim_memory() {
    #[cfg(target_env = "gnu")]
    // SAFETY: `malloc_trim` can be called at any time with any number, it only
    // looks for memory that is not in use
    unsafe {
        libc::malloc_trim(0)
    };
}

/// How much memory the process has reserved in bytes, which is what its limit
/// applies to. Only Linux can tell.
fn reserved_memory() -> Option<u64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    let reserved = status
        .lines()
        .find_map(|line| line.strip_prefix("VmData:"))?;
    let kilobytes: u64 = reserved.strip_suffix("kB")?.trim().parse().ok()?;
    Some(kilobytes * 1024)
}

/// Limits the memory of this process
pub struct MemoryLimit {
    /// How much every conversion can use, in bytes
    limit: u64,
    /// How much there was in use at the start, if that is known
    start: Option<u64>,
}

impl MemoryLimit {
    pub fn new(limit: u64) -> Self {
        let start = reserved_memory();
        if start.is_none() {
            eprintln!("Failed to measure memory usage, not limiting memory");
        }
        Self { limit, start }
    }

    /// Lets the next conversion use as much memory as it can have, on top of
    /// what the process holds before it
    pub fn renew(&self) {
        let (Some(start), Some(current)) = (self.start, reserved_memory()) else {
            return;
        };
        // The server replaces workers that hold on to much more memory than
        // they started with, long before they get to this
        let most = start + 2 * self.limit;
        if limit_memory(current + self.limit, most).is_err() {
            eprintln!("Failed to set memory limit");
        }
    }

    /// How much more memory is in use than at the start, in bytes
    pub fn growth(&self) -> Option<i64> {
        Some(reserved_memory()? as i64 - self.start? as i64)
    }
}

/// Sets how much memory the process can reserve. It can only be increased up to
/// `most` afterwards, and not at all beyond that.
fn limit_memory(limit: u64, most: u64) -> io::Result<()> {
    let mut limits = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limits` is a `rlimit` that can be written to
    if unsafe { libc::getrlimit(libc::RLIMIT_DATA, &mut limits) } != 0 {
        return Err(io::Error::last_os_error());
    }
    limits.rlim_max = limits.rlim_max.min(most);
    limits.rlim_cur = limits.rlim_max.min(limit);
    // SAFETY: `limits` is a `rlimit` with numbers in it
    if unsafe { libc::setrlimit(libc::RLIMIT_DATA, &limits) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
