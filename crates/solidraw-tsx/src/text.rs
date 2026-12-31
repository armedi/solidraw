//! JSX text whitespace normalization and XML entity decoding.

use oxc_allocator::Allocator;
use oxc_str::{JSStr, JSStrBuilder, Str};
use oxc_syntax::{
    identifier::is_white_space_single_line, line_terminator::LineTerminatorSplitter,
    xml_entities::decode_entities,
};

/// Normalize JSX text whitespace and decode XML entities.
///
/// Mirrors the algorithm in oxc's JSX transform / Babel: trim the end of each
/// line except the last, trim the start of each line except the first, join
/// non-empty lines with a single space, and decode entities. Returns `None`
/// when the text is whitespace-only.
pub(crate) fn clean_jsx_text<'a>(text: Str<'a>, allocator: &'a Allocator) -> Option<JSStr<'a>> {
    let source = text.as_str();
    if source.is_empty() {
        return Some(JSStr::from(text));
    }

    let mut acc: Option<JSStrBuilder<'a>> = None;
    let mut only_line: Option<Str<'a>> = None;

    for (index, line) in LineTerminatorSplitter::new(source).enumerate() {
        let is_last = line.as_bytes().as_ptr_range().end == source.as_bytes().as_ptr_range().end;
        let mut trimmed = line;
        if index != 0 {
            trimmed = trimmed.trim_start_matches(is_white_space_single_line);
        }
        if !is_last {
            trimmed = trimmed.trim_end_matches(is_white_space_single_line);
        }
        if !trimmed.is_empty() {
            add_line_of_jsx_text(
                Str::from(trimmed),
                &mut acc,
                &mut only_line,
                text.len(),
                allocator,
            );
        }
    }

    if let Some(acc) = acc {
        Some(acc.into_js_str())
    } else {
        only_line.map(JSStr::from)
    }
}

fn add_line_of_jsx_text<'a>(
    trimmed_line: Str<'a>,
    acc: &mut Option<JSStrBuilder<'a>>,
    only_line: &mut Option<Str<'a>>,
    text_len: usize,
    allocator: &'a Allocator,
) {
    if let Some(buffer) = acc.as_mut() {
        buffer.push(' ');
    } else if let Some(only_line) = only_line.take() {
        let mut buffer = JSStrBuilder::with_capacity_in(text_len, &allocator);
        buffer.push_str(only_line.as_str());
        buffer.push(' ');
        *acc = Some(buffer);
    }

    decode_entities(trimmed_line.as_str(), acc, text_len, allocator);

    if acc.is_none() {
        *only_line = Some(trimmed_line);
    }
}

/// Decode XML entities in a JSX attribute string value.
pub(crate) fn decode_jsx_string<'a>(value: JSStr<'a>, allocator: &'a Allocator) -> JSStr<'a> {
    let Some(raw) = value.as_str() else {
        return value;
    };
    let mut decoded = None;
    decode_entities(raw, &mut decoded, value.len(), allocator);
    match decoded {
        Some(builder) => builder.into_js_str(),
        None => value,
    }
}
