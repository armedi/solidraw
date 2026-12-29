//! Typed JSX prop values.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Marker stored in the scene graph for an event handler prop.
///
/// Handlers stay opaque to core: the JS bridge owns the callable and stores its
/// numeric handler id here. The JSON representation is reserved as
/// `{"$handler": <id>}`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandlerRef {
    #[serde(rename = "$handler")]
    pub id: u32,
}

impl HandlerRef {
    pub const fn new(id: u32) -> Self {
        Self { id }
    }
}

impl From<u32> for HandlerRef {
    fn from(id: u32) -> Self {
        Self { id }
    }
}

/// A value stored on a node prop.
///
/// `undefined` in JS maps to [`SceneGraph::remove_prop`](crate::SceneGraph::remove_prop);
/// `null` is stored as [`PropValue::Null`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PropValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<PropValue>),
    // Must precede Object: `{"$handler": n}` is the reserved handler shape.
    Handler(HandlerRef),
    Object(BTreeMap<String, PropValue>),
}

impl PropValue {
    pub fn is_null(&self) -> bool {
        matches!(self, PropValue::Null)
    }

    pub fn is_handler(&self) -> bool {
        matches!(self, PropValue::Handler(_))
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            PropValue::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            PropValue::Number(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            PropValue::String(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[PropValue]> {
        match self {
            PropValue::Array(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&BTreeMap<String, PropValue>> {
        match self {
            PropValue::Object(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_handler(&self) -> Option<&HandlerRef> {
        match self {
            PropValue::Handler(value) => Some(value),
            _ => None,
        }
    }

    /// Whether every number in this value (recursively) is finite.
    ///
    /// NaN and infinities are rejected by `set_prop` because they break value
    /// equality and serialize as `null` in JSON.
    pub fn is_finite(&self) -> bool {
        match self {
            PropValue::Null | PropValue::Bool(_) | PropValue::String(_) | PropValue::Handler(_) => {
                true
            }
            PropValue::Number(value) => value.is_finite(),
            PropValue::Array(values) => values.iter().all(PropValue::is_finite),
            PropValue::Object(values) => values.values().all(PropValue::is_finite),
        }
    }
}

impl From<bool> for PropValue {
    fn from(value: bool) -> Self {
        PropValue::Bool(value)
    }
}

impl From<f64> for PropValue {
    fn from(value: f64) -> Self {
        PropValue::Number(value)
    }
}

impl From<f32> for PropValue {
    fn from(value: f32) -> Self {
        PropValue::Number(f64::from(value))
    }
}

macro_rules! from_int {
    ($($ty:ty),* $(,)?) => {
        $(
            impl From<$ty> for PropValue {
                fn from(value: $ty) -> Self {
                    PropValue::Number(value as f64)
                }
            }
        )*
    };
}

from_int!(i8, i16, i32, i64, isize, u8, u16, u32, u64, usize);

impl From<&str> for PropValue {
    fn from(value: &str) -> Self {
        PropValue::String(value.to_owned())
    }
}

impl From<String> for PropValue {
    fn from(value: String) -> Self {
        PropValue::String(value)
    }
}

impl From<Vec<PropValue>> for PropValue {
    fn from(value: Vec<PropValue>) -> Self {
        PropValue::Array(value)
    }
}

impl From<BTreeMap<String, PropValue>> for PropValue {
    fn from(value: BTreeMap<String, PropValue>) -> Self {
        PropValue::Object(value)
    }
}

impl From<HandlerRef> for PropValue {
    fn from(value: HandlerRef) -> Self {
        PropValue::Handler(value)
    }
}

impl From<serde_json::Value> for PropValue {
    fn from(value: serde_json::Value) -> Self {
        match value {
            serde_json::Value::Null => PropValue::Null,
            serde_json::Value::Bool(value) => PropValue::Bool(value),
            serde_json::Value::Number(value) => {
                PropValue::Number(value.as_f64().unwrap_or(f64::NAN))
            }
            serde_json::Value::String(value) => PropValue::String(value),
            serde_json::Value::Array(values) => {
                PropValue::Array(values.into_iter().map(PropValue::from).collect())
            }
            serde_json::Value::Object(values) => {
                if values.len() == 1
                    && let Some(serde_json::Value::Number(number)) = values.get("$handler")
                    && let Some(id) = number.as_u64()
                    && let Ok(id) = u32::try_from(id)
                {
                    return PropValue::Handler(HandlerRef::new(id));
                }
                PropValue::Object(
                    values
                        .into_iter()
                        .map(|(key, value)| (key, PropValue::from(value)))
                        .collect(),
                )
            }
        }
    }
}

impl From<&serde_json::Value> for PropValue {
    fn from(value: &serde_json::Value) -> Self {
        PropValue::from(value.clone())
    }
}
