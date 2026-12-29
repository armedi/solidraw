//! Deterministic bundled-font text shaping and measurement.

use cosmic_text::{Attrs, Buffer, Fallback, Family, FontSystem, Metrics, Shaping, Weight, Wrap};
use fontdb::Database;
use solidraw_core::FontFamily;
use unicode_script::Script;

use crate::style::TextStyle;

/// Embedded Liberation Sans regular face (SIL OFL 1.1).
pub const FONT_SANS_REGULAR: &[u8] = include_bytes!("../fonts/LiberationSans-Regular.ttf");
/// Embedded Liberation Sans bold face (SIL OFL 1.1).
pub const FONT_SANS_BOLD: &[u8] = include_bytes!("../fonts/LiberationSans-Bold.ttf");
/// Embedded Liberation Mono regular face (SIL OFL 1.1).
pub const FONT_MONO_REGULAR: &[u8] = include_bytes!("../fonts/LiberationMono-Regular.ttf");
/// Embedded Liberation Mono bold face (SIL OFL 1.1).
pub const FONT_MONO_BOLD: &[u8] = include_bytes!("../fonts/LiberationMono-Bold.ttf");

/// All bundled font faces as `(name, bytes)` pairs in deterministic order.
pub fn bundled_fonts() -> [(&'static str, &'static [u8]); 4] {
    [
        ("LiberationSans-Regular.ttf", FONT_SANS_REGULAR),
        ("LiberationSans-Bold.ttf", FONT_SANS_BOLD),
        ("LiberationMono-Regular.ttf", FONT_MONO_REGULAR),
        ("LiberationMono-Bold.ttf", FONT_MONO_BOLD),
    ]
}

struct EmptyFallback;

impl Fallback for EmptyFallback {
    fn common_fallback(&self) -> &[&'static str] {
        &[]
    }

    fn forbidden_fallback(&self) -> &[&'static str] {
        &[]
    }

    fn script_fallback(&self, _script: Script, _locale: &str) -> &[&'static str] {
        &[]
    }
}

/// A single wrapped visual line in local coordinates.
#[derive(Clone, Debug, PartialEq)]
pub struct ShapedLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub baseline: f64,
}

/// Result of measuring/shaping a string.
#[derive(Clone, Debug, PartialEq)]
pub struct ShapedText {
    /// Width rounded up to a whole pixel for layout measurement.
    pub width: f64,
    /// Total block height.
    pub height: f64,
    /// Wrapped visual lines in local coordinates.
    pub lines: Vec<ShapedLine>,
}

impl ShapedText {
    pub fn empty() -> Self {
        Self {
            width: 0.0,
            height: 0.0,
            lines: Vec::new(),
        }
    }
}

/// Wrapping strategy for [`TextSystem::shape`].
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum WrapMode {
    None,
    Word,
    WordOrGlyph,
}

/// Owns the bundled-font `FontSystem` and shapes all text deterministically.
pub struct TextSystem {
    font_system: FontSystem,
}

impl std::fmt::Debug for TextSystem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TextSystem").finish_non_exhaustive()
    }
}

impl Default for TextSystem {
    fn default() -> Self {
        Self::new()
    }
}

impl TextSystem {
    /// Create a font system containing only the bundled Liberation faces.
    pub fn new() -> Self {
        let mut db = Database::new();
        for (_, bytes) in bundled_fonts() {
            db.load_font_data(bytes.to_vec());
        }
        db.set_sans_serif_family("Liberation Sans");
        db.set_serif_family("Liberation Sans");
        db.set_cursive_family("Liberation Sans");
        db.set_fantasy_family("Liberation Sans");
        db.set_monospace_family("Liberation Mono");
        let font_system =
            FontSystem::new_with_locale_and_db_and_fallback("en-US".to_owned(), db, EmptyFallback);
        Self { font_system }
    }

    /// Number of face records loaded into the bundled database.
    pub fn face_count(&self) -> usize {
        self.font_system.db().faces().count()
    }

    fn attrs(style: &TextStyle) -> Attrs<'static> {
        let family = match style.family {
            FontFamily::Mono => "Liberation Mono",
            FontFamily::Sans | FontFamily::Serif | FontFamily::Hand => "Liberation Sans",
        };
        Attrs::new()
            .family(Family::Name(family))
            .weight(Weight(style.weight.clamp(1, 1000)))
    }

    /// Shape `text` with `style`, optionally constrained to `max_width`, using
    /// `wrap` when a width is supplied.
    pub fn shape(
        &mut self,
        text: &str,
        style: &TextStyle,
        max_width: Option<f64>,
        wrap: WrapMode,
    ) -> ShapedText {
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        let line_height = style.line_height.max(1.0);
        let metrics = Metrics::new(style.font_size as f32, line_height as f32);

        if normalized.is_empty() {
            let baseline = line_height * 0.8;
            return ShapedText {
                width: 0.0,
                height: line_height,
                lines: vec![ShapedLine {
                    text: String::new(),
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: line_height,
                    baseline,
                }],
            };
        }

        let mut buffer = Buffer::new_empty(metrics);
        let width_opt = max_width.map(|width| width.max(0.0) as f32);
        buffer.set_size(width_opt, None);
        let cosmic_wrap = match (width_opt, wrap) {
            (Some(_), WrapMode::WordOrGlyph) => Wrap::WordOrGlyph,
            (Some(_), WrapMode::Word) => Wrap::Word,
            (Some(_), WrapMode::None) => Wrap::None,
            (None, _) => Wrap::None,
        };
        buffer.set_wrap(cosmic_wrap);
        let attrs = Self::attrs(style);
        buffer.set_text(&normalized, &attrs, Shaping::Advanced, None);
        buffer.shape_until_scroll(&mut self.font_system, false);

        let mut lines = Vec::new();
        let mut max_line_width = 0.0_f64;
        let mut bottom = 0.0_f64;
        for run in buffer.layout_runs() {
            let text = if run.glyphs.is_empty() {
                String::new()
            } else {
                let start = run
                    .glyphs
                    .iter()
                    .map(|glyph| glyph.start)
                    .min()
                    .unwrap_or(0);
                let end = run
                    .glyphs
                    .iter()
                    .map(|glyph| glyph.end)
                    .max()
                    .unwrap_or(start);
                run.text
                    .get(start..end)
                    .map_or_else(String::new, str::to_owned)
            };
            let width = f64::from(run.line_w.max(0.0));
            let height = f64::from(run.line_height.max(1.0));
            let y = f64::from(run.line_top);
            let baseline = f64::from(run.line_y);
            max_line_width = max_line_width.max(width);
            bottom = bottom.max(y + height);
            lines.push(ShapedLine {
                text,
                x: 0.0,
                y,
                width,
                height,
                baseline,
            });
        }

        if lines.is_empty() {
            let baseline = line_height * 0.8;
            return ShapedText {
                width: 0.0,
                height: line_height,
                lines: vec![ShapedLine {
                    text: String::new(),
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: line_height,
                    baseline,
                }],
            };
        }

        let measured_width = max_line_width.ceil();
        let width = match width_opt {
            Some(limit) => measured_width.min(f64::from(limit)),
            None => measured_width,
        };
        ShapedText {
            width,
            height: bottom.max(line_height),
            lines,
        }
    }

    /// Measure the longest unbreakable word width for min-content sizing.
    pub fn min_content_width(&mut self, text: &str, style: &TextStyle) -> f64 {
        let shaped = self.shape(text, style, Some(0.0), WrapMode::Word);
        shaped
            .lines
            .iter()
            .map(|line| line.width)
            .fold(0.0_f64, f64::max)
            .ceil()
    }
}
