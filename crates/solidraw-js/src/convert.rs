//! JS value / prop conversion and source location parsing.

use std::collections::BTreeMap;

use rquickjs::{Ctx, Exception, Value};
use solidraw_core::{PropValue, SourceLoc};

use crate::error::JsError;

/// Parse the `<file>:<line>:<col>:<start>:<end>` wire format emitted by
/// `solidraw-tsx`. The file portion may itself contain colons.
pub(crate) fn parse_source_loc(location: &str) -> Result<SourceLoc, JsError> {
    let mut parts = location.rsplitn(5, ':');
    let end = parts
        .next()
        .ok_or_else(|| JsError::InvalidSourceLoc(location.to_owned()))?;
    let start = parts
        .next()
        .ok_or_else(|| JsError::InvalidSourceLoc(location.to_owned()))?;
    let col = parts
        .next()
        .ok_or_else(|| JsError::InvalidSourceLoc(location.to_owned()))?;
    let line = parts
        .next()
        .ok_or_else(|| JsError::InvalidSourceLoc(location.to_owned()))?;
    let file = parts
        .next()
        .ok_or_else(|| JsError::InvalidSourceLoc(location.to_owned()))?;
    let parse = |value: &str| -> Result<u32, JsError> {
        value
            .parse::<u32>()
            .map_err(|_| JsError::InvalidSourceLoc(location.to_owned()))
    };
    Ok(SourceLoc::new(
        file,
        parse(line)?,
        parse(col)?,
        parse(start)?,
        parse(end)?,
    ))
}

/// Convert a plain JavaScript prop value into a core [`PropValue`].
///
/// Function values are not converted here: the host captures event functions
/// before calling this helper.
pub(crate) fn js_to_prop_value<'js>(
    ctx: &Ctx<'js>,
    value: &Value<'js>,
) -> rquickjs::Result<PropValue> {
    if value.is_null() || value.is_undefined() {
        return Ok(PropValue::Null);
    }
    if value.is_bool() {
        return Ok(PropValue::Bool(value.as_bool().unwrap_or(false)));
    }
    if value.is_number() {
        let number = value.as_number().unwrap_or(f64::NAN);
        if !number.is_finite() {
            return Err(Exception::throw_range(
                ctx,
                "solidraw props cannot contain NaN or infinity",
            ));
        }
        return Ok(PropValue::Number(number));
    }
    if value.is_string() {
        let text: String = value.get()?;
        return Ok(PropValue::String(text));
    }
    if value.is_function() {
        return Ok(PropValue::String("<js function>".to_owned()));
    }
    if value.is_array() {
        let array = value
            .as_object()
            .and_then(|object| object.clone().into_array())
            .ok_or_else(|| Exception::throw_type(ctx, "expected JS array"))?;
        let mut items = Vec::with_capacity(array.len());
        for index in 0..array.len() {
            let item: Value<'js> = array.get(index)?;
            items.push(js_to_prop_value(ctx, &item)?);
        }
        return Ok(PropValue::Array(items));
    }
    if value.is_object() {
        let object = value
            .as_object()
            .ok_or_else(|| Exception::throw_type(ctx, "expected JS object"))?;
        let mut map = BTreeMap::new();
        for entry in object.props::<String, Value<'js>>() {
            let (key, item) = entry?;
            map.insert(key, js_to_prop_value(ctx, &item)?);
        }
        return Ok(PropValue::Object(map));
    }
    if value.is_big_int() {
        return Ok(PropValue::String("<js bigint>".to_owned()));
    }
    if value.is_symbol() {
        return Ok(PropValue::String("<js symbol>".to_owned()));
    }
    Ok(PropValue::String("<js value>".to_owned()))
}
