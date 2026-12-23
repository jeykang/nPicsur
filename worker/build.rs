//! Finds libvips. That is the one of the system when it is new enough, like in
//! the Docker image. Otherwise it is the one that comes with sharp, which the
//! tests of the backend use, so developing Picsur takes nothing but its npm
//! packages.

use std::error::Error;
use std::path::{Path, PathBuf};
use std::{env, fs};

const MINIMUM_VERSION: &str = "8.18";

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo::rerun-if-changed=build.rs");

    let system = pkg_config::Config::new()
        .atleast_version(MINIMUM_VERSION)
        .probe("vips");
    let Err(problem) = system else {
        return Ok(());
    };
    link_sharp().map_err(|error| {
        format!(
            "Did not find libvips {MINIMUM_VERSION} or newer. pkg-config said: {problem}\n\
             The one that comes with sharp cannot be used either, run `pnpm install` for that: \
             {error}"
        )
        .into()
    })
}

/// Links to the library in the package sharp has for this system
fn link_sharp() -> Result<(), Box<dyn Error>> {
    let modules = Path::new(&env::var("CARGO_MANIFEST_DIR")?).join("../backend/node_modules");
    println!(
        "cargo::rerun-if-changed={}",
        modules.join("sharp").display()
    );
    // pnpm puts the packages that sharp depends on next to it
    let sharp = fs::canonicalize(modules.join("sharp"))?;
    let folder = sharp
        .join("../@img")
        .join(format!("sharp-libvips-{}", platform()?))
        .join("lib");
    let folder = fs::canonicalize(folder)?;

    let library = fs::read_dir(&folder)?
        .filter_map(|entry| Some(entry.ok()?.path()))
        .find(|path| {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            name.starts_with("libvips-cpp.")
        })
        .ok_or("no library in it")?;

    // Linkers look for a name without a version
    let is_mac = env::var("CARGO_CFG_TARGET_OS")? == "macos";
    let links = PathBuf::from(env::var("OUT_DIR")?);
    let link = links.join(if is_mac {
        "libvips-cpp.dylib"
    } else {
        "libvips-cpp.so"
    });
    if fs::symlink_metadata(&link).is_ok() {
        fs::remove_file(&link)?;
    }
    std::os::unix::fs::symlink(&library, &link)?;

    println!("cargo::rustc-link-search=native={}", links.display());
    println!("cargo::rustc-link-lib=dylib=vips-cpp");
    println!("cargo::rustc-link-arg=-Wl,-rpath,{}", folder.display());
    Ok(())
}

/// What npm packages call the system this is built for
fn platform() -> Result<String, Box<dyn Error>> {
    let system = match (
        env::var("CARGO_CFG_TARGET_OS")?.as_str(),
        env::var("CARGO_CFG_TARGET_ENV")?.as_str(),
    ) {
        ("linux", "gnu") => "linux",
        ("linux", "musl") => "linuxmusl",
        ("macos", _) => "darwin",
        (system, _) => return Err(format!("there is none for {system}").into()),
    };
    let processor = match env::var("CARGO_CFG_TARGET_ARCH")?.as_str() {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        processor => return Err(format!("there is none for {processor}").into()),
    };
    Ok(format!("{system}-{processor}"))
}
