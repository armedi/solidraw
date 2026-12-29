//! Design tokens for the light and dark themes.

use std::fmt;

use serde::{Deserialize, Serialize};

/// An RGBA color with 8-bit channels.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Rgba {
    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b, a: 255 }
    }

    #[allow(clippy::self_named_constructors)]
    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self { r, g, b, a }
    }

    /// Parse `#rgb`, `#rrggbb` or `#rrggbbaa`.
    pub fn from_hex(value: &str) -> Option<Self> {
        let hex = value.strip_prefix('#')?;
        if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        match hex.len() {
            3 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
                Some(Self::rgb(r, g, b))
            }
            6 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                Some(Self::rgb(r, g, b))
            }
            8 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
                Some(Self::rgba(r, g, b, a))
            }
            _ => None,
        }
    }

    /// Lowercase `#rrggbb` (or `#rrggbbaa` when not fully opaque).
    pub fn to_hex(self) -> String {
        if self.a == 255 {
            format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b)
        } else {
            format!("#{:02x}{:02x}{:02x}{:02x}", self.r, self.g, self.b, self.a)
        }
    }
}

impl fmt::Display for Rgba {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

/// Named palette tokens. `stroke` uses `solid`, `fill` uses `soft`, and text
/// `color` uses `text`.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Swatch {
    pub solid: Rgba,
    pub soft: Rgba,
    pub text: Rgba,
}

/// All named palette colors.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Palette {
    pub gray: Swatch,
    pub red: Swatch,
    pub orange: Swatch,
    pub yellow: Swatch,
    pub green: Swatch,
    pub teal: Swatch,
    pub blue: Swatch,
    pub violet: Swatch,
    pub pink: Swatch,
}

impl Palette {
    /// Palette color names in declaration order.
    pub const NAMES: &'static [&'static str] = &[
        "gray", "red", "orange", "yellow", "green", "teal", "blue", "violet", "pink",
    ];

    pub fn get(&self, name: &str) -> Option<&Swatch> {
        match name {
            "gray" => Some(&self.gray),
            "red" => Some(&self.red),
            "orange" => Some(&self.orange),
            "yellow" => Some(&self.yellow),
            "green" => Some(&self.green),
            "teal" => Some(&self.teal),
            "blue" => Some(&self.blue),
            "violet" => Some(&self.violet),
            "pink" => Some(&self.pink),
            _ => None,
        }
    }
}

/// The semantic design tokens of a theme.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeTokens {
    pub canvas: Rgba,
    pub surface: Rgba,
    pub text: Rgba,
    pub muted: Rgba,
    pub border: Rgba,
    pub grid: Rgba,
    pub accent: Rgba,
    pub selection: Rgba,
    pub palette: Palette,
}

/// Supported themes.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Light,
    Dark,
}

const fn swatch(solid: u32, soft: u32, text: u32) -> Swatch {
    Swatch {
        solid: Rgba::rgb((solid >> 16) as u8, (solid >> 8) as u8, solid as u8),
        soft: Rgba::rgb((soft >> 16) as u8, (soft >> 8) as u8, soft as u8),
        text: Rgba::rgb((text >> 16) as u8, (text >> 8) as u8, text as u8),
    }
}

static LIGHT_TOKENS: ThemeTokens = ThemeTokens {
    canvas: Rgba::rgb(0xf8, 0xfa, 0xfc),
    surface: Rgba::rgb(0xff, 0xff, 0xff),
    text: Rgba::rgb(0x0f, 0x17, 0x2a),
    muted: Rgba::rgb(0x64, 0x74, 0x8b),
    border: Rgba::rgb(0xcb, 0xd5, 0xe1),
    grid: Rgba::rgb(0xe2, 0xe8, 0xf0),
    accent: Rgba::rgb(0x25, 0x63, 0xeb),
    selection: Rgba::rgb(0x3b, 0x82, 0xf6),
    palette: Palette {
        gray: swatch(0x475569, 0xf1f5f9, 0x1e293b),
        red: swatch(0xdc2626, 0xfee2e2, 0x991b1b),
        orange: swatch(0xea580c, 0xffedd5, 0x9a3412),
        yellow: swatch(0xca8a04, 0xfef9c3, 0x854d0e),
        green: swatch(0x16a34a, 0xdcfce7, 0x166534),
        teal: swatch(0x0d9488, 0xccfbf1, 0x115e59),
        blue: swatch(0x2563eb, 0xdbeafe, 0x1e40af),
        violet: swatch(0x7c3aed, 0xede9fe, 0x5b21b6),
        pink: swatch(0xdb2777, 0xfce7f3, 0x9d174d),
    },
};

static DARK_TOKENS: ThemeTokens = ThemeTokens {
    canvas: Rgba::rgb(0x0b, 0x12, 0x20),
    surface: Rgba::rgb(0x11, 0x18, 0x27),
    text: Rgba::rgb(0xf1, 0xf5, 0xf9),
    muted: Rgba::rgb(0x94, 0xa3, 0xb8),
    border: Rgba::rgb(0x1e, 0x29, 0x3b),
    grid: Rgba::rgb(0x17, 0x22, 0x36),
    accent: Rgba::rgb(0x60, 0xa5, 0xfa),
    selection: Rgba::rgb(0x3b, 0x82, 0xf6),
    palette: Palette {
        gray: swatch(0x94a3b8, 0x1e293b, 0xe2e8f0),
        red: swatch(0xf87171, 0x450a0a, 0xfecaca),
        orange: swatch(0xfb923c, 0x431407, 0xfed7aa),
        yellow: swatch(0xfacc15, 0x422006, 0xfef08a),
        green: swatch(0x4ade80, 0x052e16, 0xbbf7d0),
        teal: swatch(0x2dd4bf, 0x042f2e, 0x99f6e4),
        blue: swatch(0x60a5fa, 0x172554, 0xbfdbfe),
        violet: swatch(0xa78bfa, 0x2e1065, 0xddd6fe),
        pink: swatch(0xf472b6, 0x500724, 0xfbcfe8),
    },
};

/// Which token slot a color reference resolves to.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum ColorRole {
    Fill,
    Stroke,
    Text,
}

impl Theme {
    /// The static token set for this theme.
    pub fn tokens(self) -> &'static ThemeTokens {
        match self {
            Theme::Light => &LIGHT_TOKENS,
            Theme::Dark => &DARK_TOKENS,
        }
    }

    /// The `(light, dark)` pair for reactive rendering.
    pub fn pair() -> (ThemeTokens, ThemeTokens) {
        (LIGHT_TOKENS, DARK_TOKENS)
    }

    /// Resolve a palette name, `black`/`white`/`transparent`, or hex color.
    pub fn resolve(self, value: &str, role: ColorRole) -> Option<Rgba> {
        let tokens = self.tokens();
        let lowered = value.trim().to_ascii_lowercase();
        match lowered.as_str() {
            "black" => return Some(Rgba::rgb(0, 0, 0)),
            "white" => return Some(Rgba::rgb(255, 255, 255)),
            "transparent" => return Some(Rgba::rgba(0, 0, 0, 0)),
            _ => {}
        }
        if let Some(swatch) = tokens.palette.get(&lowered) {
            return Some(match role {
                ColorRole::Fill => swatch.soft,
                ColorRole::Stroke => swatch.solid,
                ColorRole::Text => swatch.text,
            });
        }
        if value.trim_start().starts_with('#') {
            return Rgba::from_hex(value.trim());
        }
        None
    }
}
