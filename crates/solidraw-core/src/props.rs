//! Prop names and semantic prop value enums.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::value::PropValue;

/// A prop name outside the known semantic set (event handlers, `data-*`, …).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OtherProp(String);

impl OtherProp {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

macro_rules! define_prop_names {
    ($($variant:ident => $name:literal),* $(,)?) => {
        /// A node prop name.
        ///
        /// Known semantic names normalize to dedicated variants; anything else
        /// is preserved in [`PropName::Other`].
        #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub enum PropName {
            $($variant,)*
            Other(OtherProp),
        }

        impl PropName {
            /// All known semantic prop names in declaration order.
            pub const KNOWN: &'static [PropName] = &[
                $(PropName::$variant,)*
            ];

            pub fn as_str(&self) -> &str {
                match self {
                    $(PropName::$variant => $name,)*
                    PropName::Other(other) => other.as_str(),
                }
            }

            pub fn parse(name: &str) -> Self {
                match name {
                    $($name => PropName::$variant,)*
                    _ => PropName::Other(OtherProp(name.to_owned())),
                }
            }
        }
    };
}

define_prop_names! {
    Id => "id",
    X => "x",
    Y => "y",
    Dx => "dx",
    Dy => "dy",
    W => "w",
    H => "h",
    Gap => "gap",
    Pad => "pad",
    Align => "align",
    Justify => "justify",
    Wrap => "wrap",
    Cols => "cols",
    Direction => "direction",
    RankGap => "rankGap",
    Title => "title",
    Shape => "shape",
    Fill => "fill",
    Stroke => "stroke",
    Color => "color",
    Radius => "radius",
    Size => "size",
    Weight => "weight",
    Font => "font",
    Opacity => "opacity",
    Rotation => "rotation",
    From => "from",
    To => "to",
    FromPort => "fromPort",
    ToPort => "toPort",
    Route => "route",
    Label => "label",
    StartHead => "startHead",
    EndHead => "endHead",
    Bend => "bend",
    Waypoints => "waypoints",
    Anchor => "anchor",
    Side => "side",
    ColSpan => "colSpan",
    Src => "src",
    Code => "code",
}

impl From<&str> for PropName {
    fn from(name: &str) -> Self {
        PropName::parse(name)
    }
}

impl From<String> for PropName {
    fn from(name: String) -> Self {
        PropName::parse(&name)
    }
}

impl AsRef<str> for PropName {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Display for PropName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl Serialize for PropName {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for PropName {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let name = String::deserialize(deserializer)?;
        Ok(PropName::parse(&name))
    }
}

/// Props of a scene node, sorted by prop name for deterministic diffs.
pub type Props = BTreeMap<PropName, PropValue>;

macro_rules! define_string_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident => $text:literal),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub enum $name {
            $($variant,)*
        }

        impl $name {
            /// All variants in declaration order.
            pub const ALL: &'static [Self] = &[
                $(Self::$variant,)*
            ];

            /// The wire value.
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text,)*
                }
            }

            /// Parse a wire value.
            pub fn parse(value: &str) -> Option<Self> {
                match value {
                    $($text => Some(Self::$variant),)*
                    _ => None,
                }
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl FromStr for $name {
            type Err = String;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                Self::parse(value).ok_or_else(|| format!("invalid {} value `{value}`", stringify!($name)))
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let value = String::deserialize(deserializer)?;
                Self::parse(&value).ok_or_else(|| serde::de::Error::custom(format!(
                    "invalid {} value `{value}`", stringify!($name)
                )))
            }
        }
    };
}

define_string_enum! {
    /// `box` silhouette.
    Shape { Rect => "rect", Pill => "pill", Diamond => "diamond", Ellipse => "ellipse", Cylinder => "cylinder" }
}

define_string_enum! {
    /// Cross-axis alignment.
    Align { Start => "start", Center => "center", End => "end", Stretch => "stretch", Baseline => "baseline" }
}

define_string_enum! {
    /// Main-axis distribution.
    Justify { Start => "start", Center => "center", End => "end", Between => "between", Around => "around", Evenly => "evenly" }
}

define_string_enum! {
    /// Flow direction. `LR` and `TB` are the diagram-style spellings of `right`
    /// and `down`; the authored spelling is preserved for source round-trips.
    Direction { Right => "right", Down => "down", Left => "left", Up => "up", Lr => "LR", Tb => "TB" }
}

define_string_enum! {
    /// Anchor or port side.
    Side { Top => "top", Right => "right", Bottom => "bottom", Left => "left", Center => "center" }
}

define_string_enum! {
    /// Arrow routing strategy. `ortho` is orthogonal with rounded corners and
    /// `elbow` is the same route with sharp corners.
    Route { Straight => "straight", Elbow => "elbow", Curve => "curve", Ortho => "ortho" }
}

define_string_enum! {
    /// Arrow terminal cap.
    ArrowHead { None => "none", Arrow => "arrow", Triangle => "triangle", Circle => "circle", Diamond => "diamond", Bar => "bar" }
}

define_string_enum! {
    /// Text font family token.
    FontFamily { Sans => "sans", Serif => "serif", Mono => "mono", Hand => "hand" }
}

/// Figma-style length: fixed pixels, percentage, fill, or hug content.
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum Length {
    Px(f64),
    Percent(f64),
    Fill,
    Hug,
}

impl Length {
    pub fn parse_str(value: &str) -> Option<Self> {
        let value = value.trim();
        match value {
            "fill" => Some(Length::Fill),
            "hug" => Some(Length::Hug),
            _ => {
                let percent = value.strip_suffix('%')?;
                let number = percent.trim().parse::<f64>().ok()?;
                number.is_finite().then_some(Length::Percent(number))
            }
        }
    }

    pub fn from_value(value: &PropValue) -> Option<Self> {
        match value {
            PropValue::Number(number) if number.is_finite() => Some(Length::Px(*number)),
            PropValue::String(text) => {
                if let Some(length) = Self::parse_str(text) {
                    Some(length)
                } else {
                    text.parse::<f64>()
                        .ok()
                        .filter(|number| number.is_finite())
                        .map(Length::Px)
                }
            }
            _ => None,
        }
    }
}

impl fmt::Display for Length {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Length::Px(value) => write!(f, "{value}px"),
            Length::Percent(value) => write!(f, "{value}%"),
            Length::Fill => f.write_str("fill"),
            Length::Hug => f.write_str("hug"),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum LengthRepr {
    Number(f64),
    Text(String),
}

impl Serialize for Length {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Length::Px(value) => serializer.serialize_f64(*value),
            Length::Percent(value) => serializer.serialize_str(&format!("{value}%")),
            Length::Fill => serializer.serialize_str("fill"),
            Length::Hug => serializer.serialize_str("hug"),
        }
    }
}

impl<'de> Deserialize<'de> for Length {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match LengthRepr::deserialize(deserializer)? {
            LengthRepr::Number(value) => {
                if value.is_finite() {
                    Ok(Length::Px(value))
                } else {
                    Err(serde::de::Error::custom("length must be finite"))
                }
            }
            LengthRepr::Text(value) => {
                if let Some(length) = Length::parse_str(&value) {
                    Ok(length)
                } else {
                    value
                        .parse::<f64>()
                        .ok()
                        .filter(|number| number.is_finite())
                        .map(Length::Px)
                        .ok_or_else(|| {
                            serde::de::Error::custom(format!("invalid length `{value}`"))
                        })
                }
            }
        }
    }
}
