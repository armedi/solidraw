use oxc_allocator::Allocator;
use oxc_parser::Source;
use oxc_span::SourceType;
use solidraw_core::ElementKind;
use solidraw_tsx::{ImportKind, TransformOptions, TransformOutput, TsxError, transform_tsx};

fn transform(source: &str) -> TransformOutput {
    transform_tsx(source, &TransformOptions::new("pages/a.tsx")).expect("transform succeeds")
}

fn assert_parses(code: &str) {
    let allocator = Allocator::default();
    let parsed = Source::from_str(code, SourceType::mjs().with_jsx(false), &allocator).parse();
    assert!(
        parsed.diagnostics.is_empty(),
        "generated code failed to parse:\n{code}\n{:?}",
        parsed.diagnostics
    );
}

fn loc_string(file: &str, source: &str, start: usize, end: usize) -> String {
    let before = &source[..start];
    let line = before.bytes().filter(|byte| *byte == b'\n').count() as u32 + 1;
    let line_start = before.rfind('\n').map(|index| index + 1).unwrap_or(0);
    let col = (start - line_start) as u32;
    format!("{file}:{line}:{col}:{start}:{end}")
}

#[test]
fn all_intrinsics_with_exact_original_byte_spans() {
    for kind in ElementKind::INTRINSICS {
        let tag = kind.as_str();
        let source = format!("const x = <{tag} />;\n");
        let start = source.find(&format!("<{tag}")).unwrap();
        let end = start + format!("<{tag} />").len();
        let output = transform(&source);
        assert!(output.has_jsx);
        let expected = loc_string("pages/a.tsx", &source, start, end);
        assert!(
            output.code.contains(&format!(
                "__rt.createElement(\"{tag}\", {{}}, \"{expected}\")"
            )),
            "missing expected createElement for {tag}:\n{}",
            output.code
        );
        assert_eq!(&source[start..end], format!("<{tag} />"));
        assert_parses(&output.code);
    }
}

#[test]
fn source_spans_survive_types_non_ascii_and_crlf() {
    let source = "interface Props { n: number }\r\ntype T = string;\r\nconst é: T = \"x\";\r\nexport const App = (p: Props) => <box w={(p.n as number)!}>héllo</box>;\r\n";
    let start = source.find("<box").unwrap();
    let end = source.find("</box>").unwrap() + "</box>".len();
    let output = transform(source);
    let expected = loc_string("pages/a.tsx", source, start, end);
    assert!(
        output.code.contains(&expected),
        "expected loc {expected} in:\n{}",
        output.code
    );
    assert_eq!(&source[start..end], "<box w={(p.n as number)!}>héllo</box>");
    assert!(!output.code.contains("interface"));
    assert!(!output.code.contains("type T"));
    assert!(!output.code.contains("as number"));
    assert_parses(&output.code);
}

#[test]
fn reactive_props_effects_and_child_markers() {
    let source = r#"const View = () => (
  <row gap={4} fill={color()} onClick={() => f()}>hi {n()}<text />{m()}</row>
);"#;
    let output = transform(source);
    let code = &output.code;
    assert!(code.contains("__rt.createElement(\"row\", {"), "{code}");
    assert!(code.contains("gap: 4,"), "{code}");
    assert!(code.contains("onClick: () => f()"), "{code}");
    assert!(
        code.contains("__rt.effect(() => color(), (v, p) => {"),
        "{code}"
    );
    assert!(
        code.contains("__rt.setProp(_el$1, \"fill\", v, p);"),
        "{code}"
    );
    assert!(code.contains("__rt.createTextNode(\"hi \")"), "{code}");
    assert!(
        code.contains("__rt.insert(_el$1, () => n(), _el$3);"),
        "{code}"
    );
    assert!(
        code.contains("__rt.insert(_el$1, () => m(), null);"),
        "{code}"
    );
    // Effects must use a block body so a returned value is not treated as cleanup.
    assert!(!code.contains("=> __rt.setProp"), "{code}");
    assert_parses(code);
}

#[test]
fn components_use_lazy_getters_for_dynamic_props() {
    let source = r#"const x = () => <UI.Card n={1} fn={() => 2} m={a.b} call={f()}>
  <For each={items()}>{(item) => <box>{item.name}</box>}</For>
  <Show when={ready()} fallback={<text>loading</text>}><text>ok</text></Show>
</UI.Card>;"#;
    let output = transform(source);
    let code = &output.code;
    assert!(code.contains("__rt.createComponent(UI.Card, {"), "{code}");
    assert!(code.contains("n: 1"), "{code}");
    assert!(code.contains("fn: () => 2"), "{code}");
    assert!(
        code.contains("get m() {\n\t\treturn a.b;") || code.contains("get m() {"),
        "{code}"
    );
    assert!(code.contains("get call() {"), "{code}");
    assert!(code.contains("get children() {"), "{code}");
    assert!(code.contains("__rt.createComponent(For, {"), "{code}");
    assert!(code.contains("__rt.createComponent(Show, {"), "{code}");
    assert!(code.contains("get when() {"), "{code}");
    assert!(code.contains("get each() {"), "{code}");
    assert!(code.contains("get fallback() {"), "{code}");
    assert_parses(code);
}

#[test]
fn fragments_spread_refs_and_events() {
    let source = r#"
let a;
const cst = 1;
const empty = <></>;
const one = <>{x()}</>;
const many = <><text />{x()}</>;
const row = <row a={1} {...p} {...q()} gap={g()} ref={a}>hi</row>;
const comp = <Foo a={1} {...p} ref={a} />;
const calls = <box onClick={() => f()} on:click={h} onPointerDown={props.onDown} ref={(el) => sink(el)} />;
const constantRef = <Foo ref={cst} />;
"#;
    let output = transform(source);
    let code = &output.code;
    assert!(code.contains("[]"), "{code}");
    assert!(code.contains("__rt.memo(() => x())"), "{code}");
    assert!(code.contains("__rt.spread("), "{code}");
    assert!(
        code.contains("__rt.mergeProps({ a: 1 }, p, () => q(), { get gap() {"),
        "{code}"
    );
    assert!(code.contains("), true);"), "{code}");
    assert!(
        code.contains("__rt.createComponent(Foo, __rt.mergeProps({ a: 1 }, p, {"),
        "{code}"
    );
    assert!(code.contains("ref(r$"), "{code}");
    assert!(
        code.contains("__rt.ref(() => (el) => sink(el), _el$"),
        "{code}"
    );
    assert!(code.contains("__rt.applyRef("), "{code}");
    assert!(code.contains("onClick: () => f()"), "{code}");
    assert!(code.contains("\"on:click\": h"), "{code}");
    assert!(code.contains("__rt.effect(() => props.onDown"), "{code}");
    assert!(code.contains("__rt.setProp(_el$"), "{code}");
    assert!(code.contains("\"onPointerDown\""), "{code}");
    assert!(code.contains("ref: cst"), "{code}");
    // Assignable `let a` ref on an intrinsic uses runtime ref/assignment.
    assert!(code.contains("typeof _ref$"), "{code}");
    assert_parses(code);
}

#[test]
fn typescript_types_are_stripped_and_imports_collected() {
    let source = r#"
import React from "react";
import type { OnlyType } from "./only-type";
import { Card } from "./Card";
import "./side-effect";
interface Props { n: number; other?: string }
type Alias = string;
enum Flag { A = 1 }
export const App = (props: Props) => {
  const value: Alias = "x";
  const thing = <Card n={(props.n as number)!} ok={value satisfies string} flag={Flag.A} />;
  return thing;
};
"#;
    let output = transform(source);
    let code = &output.code;
    assert!(!code.contains("interface Props"), "{code}");
    assert!(!code.contains("type Alias"), "{code}");
    assert!(!code.contains("as number"), "{code}");
    assert!(!code.contains("satisfies"), "{code}");
    assert!(!code.contains("import React"), "{code}");
    assert!(!code.contains("only-type"), "{code}");
    assert!(code.contains("import { Card } from \"./Card\";"), "{code}");
    assert!(code.contains("import \"./side-effect\";"), "{code}");
    assert!(
        output
            .imports
            .iter()
            .any(|request| request.specifier == "./Card"
                && request.kind == ImportKind::Static
                && request.names == ["Card"]),
        "{:?}",
        output.imports
    );
    assert!(
        output
            .imports
            .iter()
            .any(|request| request.specifier == "./side-effect"),
        "{:?}",
        output.imports
    );
    assert!(
        !output
            .imports
            .iter()
            .any(|request| request.specifier == "./only-type")
    );
    assert!(
        output
            .imports
            .iter()
            .all(|request| request.specifier != "react")
    );
    assert_parses(code);
}

#[test]
fn text_whitespace_entities_and_comments() {
    let source = r#"export const x = <text>  hello &amp; {"world"}
    next   line  </text>;"#;
    let output = transform(source);
    assert!(output.code.contains("hello &"), "{}", output.code);
    assert!(output.code.contains("next   line"), "{}", output.code);
    assert!(!output.code.contains("&amp;"), "{}", output.code);
    assert_parses(&output.code);

    let comment = transform("const x = <box>{/* comment */}</box>;");
    assert!(
        comment.code.contains("__rt.createElement(\"box\""),
        "{}",
        comment.code
    );
}

#[test]
fn dynamic_conditionals_and_dynamic_imports() {
    let output = transform("const x = <row>{ok() ? <box /> : <text />}</row>;");
    assert!(
        output.code.contains("__rt.memo(() => !!"),
        "{}",
        output.code
    );
    assert!(output.code.contains("__rt.memo"), "{}", output.code);

    let dynamic = transform("const p = import(\"./lazy\");");
    assert!(
        dynamic
            .imports
            .iter()
            .any(|request| request.specifier == "./lazy" && request.kind == ImportKind::Dynamic)
    );
}

#[test]
fn unknown_tags_and_invalid_jsx_return_errors() {
    let error = transform_tsx("<div />", &TransformOptions::new("pages/a.tsx")).unwrap_err();
    assert!(
        matches!(error, TsxError::UnsupportedJsx { .. }),
        "{error:?}"
    );
    assert!(
        error.to_string().contains("unknown intrinsic tag `div`"),
        "{error}"
    );

    let error = transform_tsx(
        "<span><box /></span>",
        &TransformOptions::new("pages/a.tsx"),
    )
    .unwrap_err();
    assert!(error.to_string().contains("span"), "{error}");

    let error = transform_tsx(
        "async function f() { return <box>{await g()}</box>; }",
        &TransformOptions::new("pages/a.tsx"),
    )
    .unwrap_err();
    assert!(
        matches!(error, TsxError::UnsupportedJsx { .. }),
        "{error:?}"
    );
    assert!(error.to_string().contains("await"), "{error}");
}

#[test]
fn multi_child_markers_cover_components_fragments_and_adjacent_dynamics() {
    let output = transform(
        r#"
const x = <row>{a()}<text />{b()}<Foo />{c()}<box />{d()}</row>;
const y = <row><>{x()}<text /></><box /></row>;
"#,
    );
    let code = &output.code;
    assert!(
        code.contains("__rt.insert(_el$1, () => a(), _el$2)"),
        "{code}"
    );
    assert!(
        code.contains("__rt.insert(_el$1, () => b(), _el$3)"),
        "{code}"
    );
    assert!(
        code.contains("__rt.insert(_el$1, __rt.createComponent(Foo, {}), _el$3)"),
        "{code}"
    );
    assert!(
        code.contains("__rt.insert(_el$1, () => c(), _el$3)"),
        "{code}"
    );
    assert!(
        code.contains("__rt.insert(_el$1, () => d(), null)"),
        "{code}"
    );
    // In `y` the fragment's dynamic child is flattened and uses the next
    // concrete sibling from outside the fragment as its marker.
    assert!(
        code.contains("__rt.insert(_el$4, () => x(), _el$5)"),
        "{code}"
    );
    assert_parses(code);
}

#[test]
fn components_capture_lexical_this_and_arguments_for_getters() {
    let output = transform(
        r#"
function C() {
  return <Foo x={this.w} y={arguments[0]} />;
}
function D() {
  return <box w={this.w} v={arguments[0]} />;
}
"#,
    );
    let code = &output.code;
    assert!(code.contains("_self$1"), "{code}");
    assert!(code.contains("_args$2"), "{code}");
    assert!(code.contains("this, arguments"), "{code}");
    assert!(code.contains("return _self$1.w"), "{code}");
    assert!(code.contains("return _args$2[0]"), "{code}");
    assert!(code.contains("() => this.w"), "{code}");
    assert!(code.contains("() => arguments[0]"), "{code}");
    assert_parses(code);
}

#[test]
fn logical_and_evaluates_falsy_left_operand_once() {
    let output = transform("const x = <row>{a() && <box />}</row>;");
    let code = &output.code;
    assert!(code.contains("__rt.memo(() => a())"), "{code}");
    assert!(code.contains("__rt.memo(() => !!"), "{code}");
    assert!(code.contains("? __rt.createElement(\"box\""), "{code}");
    assert!(code.contains(": _c$"), "{code}");
    assert_eq!(code.matches("a()").count(), 1, "{code}");
    assert_parses(code);
}

#[test]
fn runtime_binding_avoids_user_bindings_and_hashbang_stays_first() {
    let output = transform("const __rt = 1; const x = <box />;");
    assert!(
        output.code.contains("import * as __rt$1 from"),
        "{}",
        output.code
    );
    assert!(
        output.code.contains("__rt$1.createElement"),
        "{}",
        output.code
    );
    assert!(
        !output.code.contains("import * as __rt from"),
        "{}",
        output.code
    );
    assert!(output.code.contains("const __rt = 1;"), "{}", output.code);
    assert_parses(&output.code);

    let output = transform("#!/usr/bin/env node\nconst x = <box />;");
    assert!(
        output
            .code
            .starts_with("#!/usr/bin/env node\nimport * as __rt from"),
        "{}",
        output.code
    );
    assert_parses(&output.code);
}

#[test]
fn numeric_children_keep_value_semantics() {
    let output = transform(
        r#"const a = <text>{1_000} {0x10} {2e3}</text>;
const b = <Foo>{42}</Foo>;
const c = <>{7}</>;"#,
    );
    let code = &output.code;
    assert!(!code.contains("\"1_000"), "{code}");
    assert!(!code.contains("0x10\""), "{code}");
    assert!(!code.contains("2e3\""), "{code}");
    assert!(code.contains("children: 42"), "{code}");
    assert!(!code.contains("children: \"42\""), "{code}");
    assert_parses(code);
}

#[test]
fn intrinsic_spread_getters_capture_lexical_this_and_arguments() {
    let output = transform(
        r#"function render() {
  return <box {...props} w={this.w} h={arguments[0]} />;
}"#,
    );
    let code = &output.code;
    assert!(code.contains("_self$1"), "{code}");
    assert!(code.contains("_args$2"), "{code}");
    assert!(code.contains("this, arguments"), "{code}");
    assert!(code.contains("return _self$1.w"), "{code}");
    assert!(code.contains("return _args$2[0]"), "{code}");
    assert_parses(code);
}

#[test]
fn explicit_children_and_ref_preserve_spread_order() {
    let output = transform(
        r#"
const a = <Foo children={children()} {...props} />;
const b = <Foo {...props} children={children()} />;
const c = <Foo ref={fn} {...props} />;
const d = <Foo {...props} ref={fn} />;
"#,
    );
    let code = &output.code;
    let a = code.find("const a = ").unwrap();
    let b = code.find("const b = ").unwrap();
    assert!(code[a..b].contains("mergeProps({"), "{code}");
    assert!(
        code[a..b].find("get children()").unwrap() < code[a..b].find(", props)").unwrap(),
        "{code}"
    );
    assert!(
        code[b..].find("mergeProps(props, {").unwrap() < code[b..].find("get children()").unwrap(),
        "{code}"
    );
    assert!(code.contains("mergeProps({ ref: fn }, props)"), "{code}");
    assert!(code.contains("mergeProps(props, { ref: fn })"), "{code}");
    assert_parses(code);
}

#[test]
fn complex_ref_targets_are_evaluated_once() {
    let output = transform("const x = <Foo ref={refs[i++]} />;");
    let code = &output.code;
    assert_eq!(code.matches("i++").count(), 1, "{code}");
    assert!(code.contains("_key$"), "{code}");
    assert_parses(code);

    let output = transform("let a; const x = <box ref={refs[i++]} />;");
    let code = &output.code;
    assert_eq!(code.matches("i++").count(), 1, "{code}");
    assert!(code.contains("_key$"), "{code}");
    assert_parses(code);
}

#[test]
fn object_methods_with_await_are_not_rejected() {
    let output = transform(r#"const x = <box onClick={{ async handler() { await run(); } }} />;"#);
    assert!(output.code.contains("async handler()"), "{}", output.code);
    assert_parses(&output.code);
}
