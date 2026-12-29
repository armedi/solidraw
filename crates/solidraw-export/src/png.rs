//! Headless CPU rasterization of emitted SVG documents via resvg + tiny-skia.

use std::sync::LazyLock;

use resvg::tiny_skia::{Color, Pixmap, Transform};
use resvg::usvg;
use solidraw_core::SceneGraph;
use solidraw_layout::LayoutResult;

use crate::svg;
use crate::{ExportError, ExportOptions};

/// A rasterized PNG with exact pixel dimensions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PngExport {
    pub width: u32,
    pub height: u32,
    pub bytes: Vec<u8>,
}

impl PngExport {
    /// Pixel width.
    pub fn width(&self) -> u32 {
        self.width
    }

    /// Pixel height.
    pub fn height(&self) -> u32 {
        self.height
    }

    /// Encoded PNG bytes.
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Alias for [`PngExport::bytes`].
    pub fn data(&self) -> &[u8] {
        &self.bytes
    }

    /// Consume this result and return the encoded PNG bytes.
    pub fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

static FONTS: LazyLock<usvg::FontdbResolver> = LazyLock::new(|| {
    usvg::FontdbResolver::new(|| {
        let mut db = usvg::fontdb::Database::new();
        for (_, bytes) in solidraw_layout::bundled_fonts() {
            db.load_font_data(bytes.to_vec());
        }
        db.set_sans_serif_family("Liberation Sans");
        db.set_serif_family("Liberation Sans");
        db.set_cursive_family("Liberation Sans");
        db.set_fantasy_family("Liberation Sans");
        db.set_monospace_family("Liberation Mono");
        db
    })
});

const MAX_DIMENSION: u32 = 16_384;

pub(crate) fn render_png(
    graph: &SceneGraph,
    layout: &LayoutResult,
    options: &ExportOptions,
) -> Result<PngExport, ExportError> {
    let viewport = svg::compute_viewport(graph, layout, options)?;
    let scale = f64::from(options.scale);
    let width = ceil_dimension(viewport.rect.w * scale)?;
    let height = ceil_dimension(viewport.rect.h * scale)?;

    let document = svg::render_document(graph, layout, options, &viewport);
    let parse_options = usvg::Options {
        font_family: "Liberation Sans".to_owned(),
        ..usvg::Options::default()
    };
    let resolvers = usvg::Resolvers {
        font: &*FONTS,
        image_href: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    let tree = usvg::Tree::from_str(&document, &parse_options, &resolvers)
        .map_err(|error| ExportError::SvgParse(error.to_string()))?;

    let mut pixmap =
        Pixmap::new(width, height).ok_or(ExportError::InvalidDimensions { width, height })?;
    let tokens = options.theme.tokens();
    pixmap.fill(Color::from_rgba8(
        tokens.canvas.r,
        tokens.canvas.g,
        tokens.canvas.b,
        tokens.canvas.a,
    ));
    resvg::render(
        &tree,
        Transform::from_scale(options.scale, options.scale),
        &mut pixmap.as_mut(),
    );
    let bytes = encode_png_fast(&pixmap)?;
    Ok(PngExport {
        width,
        height,
        bytes,
    })
}

fn ceil_dimension(value: f64) -> Result<u32, ExportError> {
    if !value.is_finite() || value <= 0.0 {
        return Err(ExportError::InvalidDimensions {
            width: 0,
            height: 0,
        });
    }
    let tolerance = value.abs() * 1e-6 + 1e-9;
    let rounded = (value - tolerance).ceil().max(1.0);
    if rounded > f64::from(MAX_DIMENSION) {
        return Err(ExportError::InvalidDimensions {
            width: rounded.min(f64::from(u32::MAX)) as u32,
            height: 0,
        });
    }
    Ok(rounded as u32)
}

fn encode_png_fast(pixmap: &Pixmap) -> Result<Vec<u8>, ExportError> {
    let pixels = pixmap.clone().take_demultiplied();
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, pixmap.width(), pixmap.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|error| ExportError::PngEncode(error.to_string()))?;
        writer
            .write_image_data(&pixels)
            .map_err(|error| ExportError::PngEncode(error.to_string()))?;
    }
    Ok(bytes)
}
