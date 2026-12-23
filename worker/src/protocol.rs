//! The messages between the server and this process, which gets them on stdin
//! and answers on stdout. All of them consist of the length of a header and of
//! the file that comes with it, as big endian numbers of 32 bits, followed by
//! the header, which is JSON, and the file.

use crate::Result;
use crate::vips::Buffer;
use serde::{Deserialize, Serialize};
use std::io::{ErrorKind, Read, Write};
use std::num::NonZeroU16;

/// Much more than any header has, so this is not one
const MAX_HEADER: usize = 1 << 16;

/// The types of files Picsur supports, as `shared/src/dto/mimes.dto.ts` calls
/// them
#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
pub enum FileType {
    #[serde(rename = "image:qoi")]
    Qoi,
    #[serde(rename = "image:jpeg")]
    Jpeg,
    #[serde(rename = "image:png")]
    Png,
    #[serde(rename = "image:webp")]
    Webp,
    #[serde(rename = "image:tiff")]
    Tiff,
    #[serde(rename = "image:avif")]
    Avif,
    #[serde(rename = "image:heif")]
    Heif,
    #[serde(rename = "image:jxl")]
    Jxl,
    #[serde(rename = "image:jp2")]
    Jp2,
    #[serde(rename = "image:bmp")]
    Bmp,
    #[serde(rename = "image:ico")]
    Ico,
    #[serde(rename = "image:tga")]
    Tga,
    #[serde(rename = "anim:gif")]
    Gif,
    #[serde(rename = "anim:webp")]
    AnimatedWebp,
    #[serde(rename = "anim:apng")]
    Apng,
}

impl FileType {
    pub fn is_animation(self) -> bool {
        matches!(self, Self::Gif | Self::AnimatedWebp | Self::Apng)
    }
}

/// What to do with an image while converting it. The server checks these, the
/// names are those of its API.
#[derive(Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Options {
    pub width: Option<NonZeroU16>,
    pub height: Option<NonZeroU16>,
    /// Leaves images alone that are smaller than the size asked for
    pub shrinkonly: bool,
    /// Clockwise, in degrees
    pub rotate: u16,
    /// Left to right, before it is rotated
    pub flipx: bool,
    /// Top to bottom, before it is rotated
    pub flipy: bool,
    pub noalpha: bool,
    pub negative: bool,
    pub greyscale: bool,

    /// From 1 to 100
    pub quality: Option<u8>,
    pub lossless: bool,
    /// How hard to try to make the file smaller
    pub effort: Option<u8>,
}

/// Asks to convert the file that comes with it
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub from: FileType,
    pub to: FileType,
    pub options: Options,
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Response {
    /// Ready for the first request
    Ready,
    /// Comes with the converted file
    Result {
        /// In milliseconds
        processing_time: u64,
        /// How many bytes this process holds on to compared to when it started.
        /// Not known everywhere.
        memory_growth: Option<i64>,
    },
}

/// Waits for the next request. None when the server is gone.
pub fn read(input: &mut impl Read) -> Result<Option<(Request, Buffer)>> {
    let mut lengths = [0; 8];
    match input.read_exact(&mut lengths) {
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => return Ok(None),
        result => result?,
    }
    let [header, file] = [&lengths[..4], &lengths[4..]].map(|length| {
        let length: [u8; 4] = length.try_into().expect("four bytes");
        u32::from_be_bytes(length) as usize
    });
    if header > MAX_HEADER {
        return Err("Unexpected message from the server".into());
    }

    let mut request = vec![0; header];
    input.read_exact(&mut request)?;
    let mut content = Buffer::zeroed(file)?;
    input.read_exact(&mut content)?;
    Ok(Some((serde_json::from_slice(&request)?, content)))
}

pub fn write(output: &mut impl Write, response: &Response, file: &[u8]) -> Result<()> {
    let header = serde_json::to_vec(response)?;
    let mut message = Vec::with_capacity(8 + header.len());
    message.extend(u32::try_from(header.len())?.to_be_bytes());
    message.extend(u32::try_from(file.len())?.to_be_bytes());
    message.extend(header);
    output.write_all(&message)?;
    output.write_all(file)?;
    Ok(output.flush()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(header: &str, file: &[u8]) -> Vec<u8> {
        let lengths = [header.len(), file.len()].map(|length| (length as u32).to_be_bytes());
        [lengths.concat().as_slice(), header.as_bytes(), file].concat()
    }

    fn error(message: &[u8]) -> String {
        match read(&mut &message[..]) {
            Ok(_) => panic!("expected an error"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn reads_requests_one_after_another() {
        let all = r#"{"from":"anim:gif","to":"image:webp","options":{"width":32767,"height":1,
            "shrinkonly":true,"rotate":270,"flipx":true,"flipy":true,"noalpha":true,
            "negative":true,"greyscale":true,"quality":100,"lossless":true,"effort":0}}"#;
        let none = r#"{"from":"image:qoi","to":"anim:apng","options":{}}"#;
        let messages = [message(all, b"file"), message(none, b"")].concat();
        let mut input = &messages[..];

        let (request, file) = read(&mut input).unwrap().unwrap();
        assert_eq!(*file, *b"file");
        assert_eq!((request.from, request.to), (FileType::Gif, FileType::Webp));
        let options = request.options;
        assert_eq!(options.width.map(NonZeroU16::get), Some(32767));
        assert_eq!(options.height.map(NonZeroU16::get), Some(1));
        assert_eq!((options.rotate, options.quality), (270, Some(100)));
        assert_eq!((options.lossless, options.effort), (true, Some(0)));
        assert!(options.shrinkonly && options.flipx && options.flipy);
        assert!(options.noalpha && options.negative && options.greyscale);

        let (request, file) = read(&mut input).unwrap().unwrap();
        assert!(file.is_empty());
        assert_eq!((request.from, request.to), (FileType::Qoi, FileType::Apng));
        assert_eq!(request.options.quality, None);
        assert!(!request.options.lossless);

        // The server is gone
        assert!(read(&mut input).unwrap().is_none());
    }

    #[test]
    fn refuses_other_messages() {
        let request = |from: &str, options: &str| {
            message(
                &format!(r#"{{"from":"{from}","to":"image:png","options":{options}}}"#),
                b"",
            )
        };
        assert!(read(&mut &request("image:png", "{}")[..]).is_ok());
        assert!(error(&request("image:svg", "{}")).contains("image:svg"));
        assert!(error(&request("image:png", r#"{"crop":1}"#)).contains("crop"));
        assert!(error(&request("image:png", r#"{"width":0}"#)).contains("nonzero"));
        assert!(error(&request("image:png", r#"{"quality":256}"#)).contains("256"));
        assert!(error(&message("{}", b"")).contains("from"));
        assert!(error(b"something else").contains("Unexpected message"));
        assert!(!error(&request("image:png", "{}")[..20]).is_empty());
    }

    #[test]
    fn writes_responses() {
        let written = |response, file| {
            let mut output = Vec::new();
            write(&mut output, &response, file).unwrap();
            output
        };
        assert_eq!(
            written(Response::Ready, b""),
            message(r#"{"type":"ready"}"#, b"")
        );
        let mut response = Response::Result {
            processing_time: 12,
            memory_growth: Some(-5),
        };
        let expected = r#"{"type":"result","processingTime":12,"memoryGrowth":-5}"#;
        assert_eq!(written(response, b"file"), message(expected, b"file"));
        response = Response::Result {
            processing_time: 0,
            memory_growth: None,
        };
        let expected = r#"{"type":"result","processingTime":0,"memoryGrowth":null}"#;
        assert_eq!(written(response, b""), message(expected, b""));
    }
}
