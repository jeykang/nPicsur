//! Converts images for Picsur. The server runs this as a process of its own, so
//! that an image that crashes a library, or takes too much time or memory, never
//! takes the server down with it.

mod codecs;
mod convert;
mod frames;
mod pipeline;
mod protocol;
mod system;
mod vips;

use protocol::{Request, Response};
use std::sync::mpsc::{self, Receiver};
use std::time::Instant;
use std::{env, io, thread};
use system::MemoryLimit;
use vips::Buffer;

// The Rust that rustup installs for Alpine does this unless told otherwise. The
// process would have two C libraries, this one and that of libvips, and crash.
#[cfg(target_feature = "crt-static")]
compile_error!(
    "Set RUSTFLAGS=\"-C target-feature=-crt-static\" to use the C library of the system"
);

type Error = Box<dyn std::error::Error>;
type Result<T> = std::result::Result<T, Error>;

fn main() {
    if let Err(error) = work() {
        fail(error);
    }
}

/// The server logs what went wrong, and starts another worker
fn fail(error: Error) -> ! {
    eprintln!("{error}");
    system::exit(1);
}

fn work() -> Result<()> {
    let mut output = system::take_stdout()?;
    let limit = env::var("MEMORY_LIMIT_MB")
        .ok()
        .and_then(|limit| limit.parse::<u64>().ok())
        .filter(|limit| *limit > 0)
        .ok_or("MEMORY_LIMIT_MB environment variable is not set")?;

    vips::init()?;
    let memory = MemoryLimit::new(limit * 1000 * 1000);
    memory.renew();
    let requests = read_requests()?;
    protocol::write(&mut output, &Response::Ready, &[])?;

    for (request, file) in requests {
        let start = Instant::now();
        memory.renew();
        let result = convert::convert(file.into(), &request)?;
        let result = (*result).as_ref();
        let processing_time = start.elapsed().as_millis().try_into()?;

        // Only the result is left of this conversion, which is not something
        // the process holds on to
        vips::clean_up();
        system::trim_memory();
        let memory_growth = memory.growth().map(|growth| growth - result.len() as i64);
        let response = Response::Result {
            processing_time,
            memory_growth,
        };
        protocol::write(&mut output, &response, result)?;
    }
    Ok(())
}

/// Requests are read by a thread of their own, that notices when the server is
/// gone. Nothing is left to do then, even in the middle of a conversion.
fn read_requests() -> Result<Receiver<(Request, Buffer)>> {
    let (sender, receiver) = mpsc::channel();
    thread::Builder::new()
        .stack_size(256 * 1024)
        .spawn(move || {
            let mut input = io::stdin().lock();
            loop {
                match protocol::read(&mut input) {
                    // The receiver is there for as long as the process is
                    Ok(Some(request)) => drop(sender.send(request)),
                    Ok(None) => system::exit(0),
                    Err(error) => fail(error),
                }
            }
        })?;
    Ok(receiver)
}
