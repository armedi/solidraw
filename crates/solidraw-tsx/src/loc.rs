//! Original-source `SourceLoc` computation and its generated-code wire format.

use solidraw_core::SourceLoc;

/// Precomputed byte offsets of line starts for a source file.
///
/// Supports LF, CRLF, CR, and the Unicode LS/PS line terminators.
pub(crate) struct LineIndex {
    starts: Vec<u32>,
}

impl LineIndex {
    pub(crate) fn new(source: &str) -> Self {
        let bytes = source.as_bytes();
        let mut starts = vec![0u32];
        let mut i = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'\n' => {
                    i += 1;
                    starts.push(i as u32);
                }
                b'\r' => {
                    i += 1;
                    if i < bytes.len() && bytes[i] == b'\n' {
                        i += 1;
                    }
                    starts.push(i as u32);
                }
                // U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR (UTF-8 E2 80 A8/A9)
                0xE2 if i + 2 < bytes.len()
                    && bytes[i + 1] == 0x80
                    && matches!(bytes[i + 2], 0xA8 | 0xA9) =>
                {
                    i += 3;
                    starts.push(i as u32);
                }
                _ => i += 1,
            }
        }
        Self { starts }
    }

    pub(crate) fn line_col(&self, offset: u32) -> (u32, u32) {
        let idx = self.starts.partition_point(|start| *start <= offset);
        let line_idx = idx.saturating_sub(1);
        let line_start = self.starts[line_idx];
        (line_idx as u32 + 1, offset.saturating_sub(line_start))
    }
}

/// Build a `SourceLoc` for a byte span in the original source.
pub(crate) fn source_loc(file: &str, lines: &LineIndex, start: u32, end: u32) -> SourceLoc {
    let (line, col) = lines.line_col(start);
    SourceLoc::new(file, line, col, start, end)
}

/// Render the location wire format consumed by the universal runtime:
/// `<file>:<line>:<col>:<start>:<end>`.
///
/// The file name itself may contain `:`, so consumers should parse from the right.
pub fn format_source_loc(loc: &SourceLoc) -> String {
    format!(
        "{}:{}:{}:{}:{}",
        loc.file, loc.line, loc.col, loc.start_byte, loc.end_byte
    )
}
