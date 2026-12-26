//! The Windows installer carries a normal-window Brotli stream and the exact
//! sizes and SHA-256 fingerprints recorded for the signed program at build time.

use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

const BLOCK_SIZE: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    size: u64,
    sha256: String,
    compressed_size: u64,
    compressed_sha256: String,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

impl Metadata {
    fn parse(bytes: &[u8], compressed: &[u8]) -> io::Result<Self> {
        let metadata: Self = serde_json::from_slice(bytes).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("invalid installer payload metadata: {e}"),
            )
        })?;
        if metadata.size == 0 || metadata.compressed_size == 0 {
            return Err(invalid("empty installer payload"));
        }
        if compressed.len() as u64 != metadata.compressed_size {
            return Err(invalid("compressed installer payload has the wrong size"));
        }
        if format!("{:x}", Sha256::digest(compressed)) != metadata.compressed_sha256 {
            return Err(invalid(
                "compressed installer payload has the wrong SHA-256",
            ));
        }
        Ok(metadata)
    }

    fn check(&self, size: u64, hash: Sha256) -> io::Result<()> {
        if size != self.size {
            return Err(invalid("installer payload has the wrong uncompressed size"));
        }
        if format!("{:x}", hash.finalize()) != self.sha256 {
            return Err(invalid(
                "installer payload has the wrong uncompressed SHA-256",
            ));
        }
        Ok(())
    }

    fn check_block(&self, size: u64, length: usize) -> io::Result<u64> {
        size.checked_add(length as u64)
            .filter(|&next| next <= self.size)
            .ok_or_else(|| invalid("installer payload exceeds the expected uncompressed size"))
    }
}

/// Check both fingerprints, stream the program into a new file and re-read
/// that file after it is synced and closed. The old service stays in place
/// unless every check and the existing swap succeed.
pub fn replace_compressed(path: &Path, compressed: &[u8], metadata: &[u8]) -> Result<(), String> {
    let metadata = Metadata::parse(metadata, compressed).map_err(|e| e.to_string())?;
    crate::replace::replace_with_writer(
        path,
        |file| decode(compressed, &metadata, file),
        |fresh| verify_file(fresh, &metadata),
    )
}

fn decode(compressed: &[u8], metadata: &Metadata, file: &mut impl Write) -> io::Result<()> {
    let mut decoder = BrotliState::new_strict(
        StandardAlloc::default(),
        StandardAlloc::default(),
        StandardAlloc::default(),
    );
    let mut available_in = compressed.len();
    let mut input_offset = 0;
    let mut total_out = 0;
    let mut size = 0;
    let mut hash = Sha256::new();
    let mut block = [0u8; BLOCK_SIZE];
    loop {
        let mut available_out = block.len();
        let mut output_offset = 0;
        let result = BrotliDecompressStream(
            &mut available_in,
            &mut input_offset,
            compressed,
            &mut available_out,
            &mut output_offset,
            &mut block,
            &mut total_out,
            &mut decoder,
        );
        // Check before writing even one byte of an oversized output block.
        size = metadata.check_block(size, output_offset)?;
        let bytes = &block[..output_offset];
        file.write_all(bytes)?;
        hash.update(bytes);
        match result {
            BrotliResult::ResultSuccess if available_in == 0 => break,
            BrotliResult::ResultSuccess => {
                return Err(invalid("extra bytes after installer payload"))
            }
            BrotliResult::NeedsMoreInput => return Err(invalid("truncated installer payload")),
            BrotliResult::ResultFailure => return Err(invalid("damaged Brotli installer payload")),
            BrotliResult::NeedsMoreOutput => continue,
        }
    }
    metadata.check(size, hash)
}

fn verify_file(path: &Path, metadata: &Metadata) -> io::Result<()> {
    let mut file = File::open(path)?;
    if file.metadata()?.len() != metadata.size {
        return Err(invalid("installer payload on disk has the wrong size"));
    }
    let mut size = 0;
    let mut hash = Sha256::new();
    let mut block = [0u8; BLOCK_SIZE];
    loop {
        let length = file.read(&mut block)?;
        if length == 0 {
            break;
        }
        size = metadata.check_block(size, length)?;
        hash.update(&block[..length]);
    }
    metadata.check(size, hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Node Brotli quality 9, standard window, 20,000 copies of "hello, Pinako!".
    // This spans several output blocks even though its compressed size is tiny.
    const COMPRESSED: &[u8] = &[
        0x5b, 0xbf, 0x45, 0x04, 0x40, 0x9c, 0x72, 0xa4, 0xe5, 0x19, 0x04, 0x1a, 0xb6, 0xb6, 0xbf,
        0x06, 0xf9, 0xad, 0x1e, 0xcf, 0xe9, 0xd9, 0x7a, 0x08, 0x04, 0xf7, 0xb2, 0x27,
    ];

    fn plain() -> Vec<u8> {
        b"hello, Pinako!".repeat(20_000)
    }

    fn metadata(compressed: &[u8], plain: &[u8]) -> serde_json::Value {
        serde_json::json!({
            "size": plain.len(),
            "sha256": format!("{:x}", Sha256::digest(plain)),
            "compressedSize": compressed.len(),
            "compressedSha256": format!("{:x}", Sha256::digest(compressed)),
        })
    }

    fn with_target(tag: &str, test: impl FnOnce(&Path)) {
        let dir = std::env::temp_dir().join(format!("pinako-payload-{tag}-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        test(&dir.join("service.exe"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn rejected(path: &Path, compressed: &[u8], metadata: &serde_json::Value) -> String {
        let error = replace_compressed(path, compressed, &serde_json::to_vec(metadata).unwrap())
            .unwrap_err();
        assert_eq!(std::fs::read(path).unwrap(), b"previous version");
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1
        );
        error
    }

    #[test]
    fn valid_payload_is_streamed_and_swapped() {
        with_target("valid", |path| {
            let bytes = plain();
            let meta = serde_json::to_vec(&metadata(COMPRESSED, &bytes)).unwrap();
            std::fs::write(path, b"previous version").unwrap();
            replace_compressed(path, COMPRESSED, &meta).unwrap();
            assert_eq!(std::fs::read(path).unwrap(), bytes);
            crate::replace::delete_old_copies(path);
            assert_eq!(
                std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
                1
            );
        });
    }

    #[test]
    fn embedded_service_matches_the_current_build_output() {
        with_target("embedded", |path| {
            replace_compressed(path, crate::SERVICE_COMPRESSED, crate::SERVICE_METADATA).unwrap();
            let source =
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dist/pinako-mcp-service.exe");
            let file_info = |file: &Path| {
                let mut file = File::open(file).unwrap();
                let size = file.metadata().unwrap().len();
                let mut hash = Sha256::new();
                let mut block = [0u8; BLOCK_SIZE];
                loop {
                    let length = file.read(&mut block).unwrap();
                    if length == 0 {
                        break;
                    }
                    hash.update(&block[..length]);
                }
                (size, hash.finalize())
            };
            assert_eq!(file_info(path), file_info(&source));
        });
    }

    #[test]
    fn wrong_lengths_fingerprints_and_stale_metadata_are_rejected() {
        with_target("wrong", |path| {
            std::fs::write(path, b"previous version").unwrap();
            let good = metadata(COMPRESSED, &plain());
            for (key, value) in [
                ("compressedSize", serde_json::json!(COMPRESSED.len() - 1)),
                ("compressedSha256", serde_json::json!("0".repeat(64))),
                ("size", serde_json::json!(plain().len() - 1)),
                ("size", serde_json::json!(plain().len() + 1)),
                ("sha256", serde_json::json!("0".repeat(64))),
            ] {
                let mut wrong = good.clone();
                wrong[key] = value;
                rejected(path, COMPRESSED, &wrong);
            }
            rejected(
                path,
                COMPRESSED,
                &metadata(b"another compressed file", b"another program"),
            );
            assert!(replace_compressed(path, COMPRESSED, b"{}").is_err());
            assert_eq!(std::fs::read(path).unwrap(), b"previous version");
        });
    }

    #[test]
    fn even_matching_compressed_hash_cannot_admit_bad_streams() {
        with_target("bad-stream", |path| {
            std::fs::write(path, b"previous version").unwrap();
            let bytes = plain();
            let truncated = &COMPRESSED[..COMPRESSED.len() - 1];
            rejected(path, truncated, &metadata(truncated, &bytes));
            let mut damaged = COMPRESSED.to_vec();
            damaged[1] ^= 0xff;
            rejected(path, &damaged, &metadata(&damaged, &bytes));
            let mut trailing = COMPRESSED.to_vec();
            trailing.extend_from_slice(b"trailing data");
            rejected(path, &trailing, &metadata(&trailing, &bytes));
        });
    }

    #[test]
    fn output_bound_is_checked_before_writing_the_block() {
        let too_small: Metadata = serde_json::from_value(metadata(COMPRESSED, b"short")).unwrap();
        let mut output = Vec::new();
        assert!(decode(COMPRESSED, &too_small, &mut output).is_err());
        assert!(output.is_empty());
    }

    #[test]
    fn on_disk_verification_rejects_a_changed_or_short_file() {
        with_target("verify", |path| {
            let bytes = plain();
            let meta: Metadata = serde_json::from_value(metadata(COMPRESSED, &bytes)).unwrap();
            std::fs::write(path, &bytes).unwrap();
            verify_file(path, &meta).unwrap();
            std::fs::write(path, &bytes[..bytes.len() - 1]).unwrap();
            assert!(verify_file(path, &meta).is_err());
            let mut changed = bytes;
            changed[0] ^= 1;
            std::fs::write(path, &changed).unwrap();
            assert!(verify_file(path, &meta).is_err());
        });
    }
}
