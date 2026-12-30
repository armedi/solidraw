use resvg::tiny_skia::{Color, Pixmap, Transform};
use resvg::usvg;
use solidraw_core::Theme;
use solidraw_export::{
    MermaidPartKind, extract_mermaid_parts, inline_mermaid_css, inline_mermaid_svg,
};

fn svg_doc(body: &str) -> String {
    format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" class="pele" width="120" height="80" viewBox="0 0 120 80">{body}</svg>"#
    )
}

fn element_attr(svg: &str, data_id: Option<&str>, tag: &str, attr: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(svg).expect("valid svg output");
    doc.descendants()
        .find(|node| {
            node.is_element()
                && node.tag_name().name() == tag
                && data_id.is_none_or(|id| {
                    node.attribute("data-id") == Some(id) || node.attribute("id") == Some(id)
                })
        })
        .and_then(|node| node.attribute(attr).map(str::to_owned))
}

fn element_by_id(svg: &str, id: &str, attr: &str) -> Option<String> {
    element_attr(svg, Some(id), "*", attr).or_else(|| {
        let doc = roxmltree::Document::parse(svg).expect("valid svg output");
        doc.descendants()
            .find(|node| node.is_element() && node.attribute("id") == Some(id))
            .and_then(|node| node.attribute(attr).map(str::to_owned))
    })
}

fn assert_clean_output(svg: &str) {
    assert!(!svg.contains("var("), "unresolved var() in output: {svg}");
    assert!(
        !svg.contains("<style"),
        "style element left in output: {svg}"
    );
}

fn rasterize(svg: &str) -> Pixmap {
    let options = usvg::Options::default();
    let tree = usvg::Tree::from_str(svg, &options, &usvg::Resolvers::default())
        .expect("inlined SVG parses through usvg");
    let size = tree.size();
    let mut pixmap = Pixmap::new(size.width() as u32, size.height() as u32).expect("pixmap");
    pixmap.fill(Color::from_rgba8(0, 0, 0, 0));
    resvg::render(&tree, Transform::identity(), &mut pixmap.as_mut());
    pixmap
}

fn pixel(pixmap: &Pixmap, x: u32, y: u32) -> (u8, u8, u8, u8) {
    let color = pixmap.pixel(x, y).expect("pixel in bounds").demultiply();
    (color.red(), color.green(), color.blue(), color.alpha())
}

#[test]
fn theme_variables_resolve_in_light_and_dark_with_nested_fallbacks() {
    let svg = svg_doc(
        r##"
        <style>
          #themed { fill: var(--pele-fg); stroke: var(--pele-accent); rx: var(--pele-radius); font-family: var(--pele-font); }
          #fallback { fill: var(--missing, var(--also-missing, #123456)); }
          #nested-var { fill: var(--missing, var(--also-missing, var(--pele-series-2))); }
          #empty-fallback { fill: var(--missing); stroke: var(--missing); }
        </style>
        <rect id="themed" x="1" y="1" width="10" height="10"/>
        <rect id="fallback" x="12" y="1" width="10" height="10"/>
        <rect id="nested-var" x="23" y="1" width="10" height="10"/>
        <rect id="empty-fallback" x="34" y="1" width="10" height="10" stroke="#000000"/>
        "##,
    );

    let light = inline_mermaid_svg(&svg, Theme::Light, "").expect("light inline");
    assert_clean_output(&light);
    assert_eq!(
        element_by_id(&light, "themed", "fill").as_deref(),
        Some("#0f172a")
    );
    assert_eq!(
        element_by_id(&light, "themed", "stroke").as_deref(),
        Some("#2563eb")
    );
    assert_eq!(
        element_by_id(&light, "themed", "rx").as_deref(),
        Some("4px")
    );
    assert_eq!(
        element_by_id(&light, "themed", "font-family").as_deref(),
        Some("Liberation Sans")
    );
    assert_eq!(
        element_by_id(&light, "fallback", "fill").as_deref(),
        Some("#123456")
    );
    assert_eq!(
        element_by_id(&light, "nested-var", "fill").as_deref(),
        Some("#ea580c")
    );
    // A winning declaration with an unresolved var() acts as unset, not as a
    // fallback to a losing declaration.
    assert_eq!(element_by_id(&light, "empty-fallback", "fill"), None);
    assert_eq!(element_by_id(&light, "empty-fallback", "stroke"), None);

    let dark = inline_mermaid_css(&svg, Theme::Dark, "").expect("dark inline");
    assert_clean_output(&dark);
    assert_eq!(
        element_by_id(&dark, "themed", "fill").as_deref(),
        Some("#f1f5f9")
    );
    assert_eq!(
        element_by_id(&dark, "themed", "stroke").as_deref(),
        Some("#60a5fa")
    );
    assert_eq!(
        element_by_id(&dark, "nested-var", "fill").as_deref(),
        Some("#fb923c")
    );
}

#[test]
fn theme_tokens_map_to_pele_variables() {
    let svg = svg_doc(
        r##"
        <style>
          #bg { fill: var(--pele-bg); }
          #surface { fill: var(--pele-surface); }
          #muted { fill: var(--pele-muted); }
          #border { fill: var(--pele-border); }
          #surface-alt { fill: var(--pele-surface-alt); }
          #critical { fill: var(--pele-critical); }
          #font-mono { font-family: var(--pele-font-mono); }
        </style>
        <rect id="bg" width="1" height="1"/>
        <rect id="surface" width="1" height="1"/>
        <rect id="muted" width="1" height="1"/>
        <rect id="border" width="1" height="1"/>
        <rect id="surface-alt" width="1" height="1"/>
        <rect id="critical" width="1" height="1"/>
        <text id="font-mono">x</text>
        <text id="font-mono-style" style="font-family: var(--pele-font-mono)">x</text>
        "##,
    );
    for theme in [Theme::Light, Theme::Dark] {
        let tokens = theme.tokens();
        let out = inline_mermaid_svg(&svg, theme, "").expect("inline");
        assert_eq!(
            element_by_id(&out, "bg", "fill"),
            Some(tokens.canvas.to_hex())
        );
        assert_eq!(
            element_by_id(&out, "surface", "fill"),
            Some(tokens.surface.to_hex())
        );
        assert_eq!(
            element_by_id(&out, "muted", "fill"),
            Some(tokens.muted.to_hex())
        );
        assert_eq!(
            element_by_id(&out, "border", "fill"),
            Some(tokens.border.to_hex())
        );
        assert_eq!(
            element_by_id(&out, "surface-alt", "fill"),
            Some(tokens.palette.gray.soft.to_hex())
        );
        assert_eq!(
            element_by_id(&out, "critical", "fill"),
            Some(tokens.palette.red.solid.to_hex())
        );
        assert_eq!(
            element_by_id(&out, "font-mono", "font-family").as_deref(),
            Some("Liberation Mono")
        );
    }
}

#[test]
fn scope_and_pele_class_override_theme_variables_without_important() {
    let svg = svg_doc(
        r##"
        <g class="pele-node" data-id="n"><rect id="target" width="10" height="10"
          style="stroke: var(--pele-accent); fill: var(--pele-line)"/></g>
        "##,
    );
    let css = r##"
        :scope { --pele-accent: #e03131; }
        .pele { --pele-line: #1971c2; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "target", "stroke").as_deref(),
        Some("#e03131")
    );
    assert_eq!(
        element_by_id(&out, "target", "fill").as_deref(),
        Some("#1971c2")
    );
}

#[test]
fn selector_matching_covers_attributes_combinators_pseudos_and_lists() {
    let svg = svg_doc(
        r##"
        <g class="pele-node" data-id="api">
          <rect id="attr-match" class="box" data-kind="primary thing" width="10" height="10"/>
          <rect id="child-match" width="10" height="10"/>
        </g>
        <g class="pele-node skip" data-id="worker">
          <rect id="not-match" width="10" height="10"/>
        </g>
        <g class="row">
          <rect id="first" width="5" height="5"/>
          <rect id="second" width="5" height="5"/>
          <rect id="third" width="5" height="5"/>
        </g>
        "##,
    );
    let css = r##"
        .pele-node[data-id="api"] rect { fill: #111111; }
        .pele-node > .box[data-kind="primary thing"] { stroke: #222222; }
        .pele-node:not(.skip) > rect#child-match { fill: #333333; }
        .row rect:nth-child(2) { fill: #444444; }
        .row rect:first-child { stroke: #555555; }
        .row rect:last-child { stroke: #666666; }
        .row rect:nth-child(odd) { fill-opacity: 0.5; }
        [data-kind~="thing"] { stroke-width: 3; }
        [data-kind^="prim"] { stroke-linecap: round; }
        [data-kind$="ing"] { stroke-linejoin: bevel; }
        [data-kind*="mar"] { opacity: 0.75; }
        #attr-match, #unused-selector { fill: #777777; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "attr-match", "fill").as_deref(),
        Some("#777777")
    );
    assert_eq!(
        element_by_id(&out, "attr-match", "stroke").as_deref(),
        Some("#222222")
    );
    assert_eq!(
        element_by_id(&out, "attr-match", "stroke-width").as_deref(),
        Some("3")
    );
    assert_eq!(
        element_by_id(&out, "attr-match", "stroke-linecap").as_deref(),
        Some("round")
    );
    assert_eq!(
        element_by_id(&out, "attr-match", "stroke-linejoin").as_deref(),
        Some("bevel")
    );
    assert_eq!(
        element_by_id(&out, "attr-match", "opacity").as_deref(),
        Some("0.75")
    );
    assert_eq!(
        element_by_id(&out, "child-match", "fill").as_deref(),
        Some("#333333")
    );
    // `.pele-node[data-id="api"] rect` reaches api's children; the sibling
    // node with `.skip` must not match :not(.skip).
    assert_eq!(element_by_id(&out, "not-match", "fill"), None);
    assert_eq!(
        element_by_id(&out, "second", "fill").as_deref(),
        Some("#444444")
    );
    assert_eq!(
        element_by_id(&out, "first", "stroke").as_deref(),
        Some("#555555")
    );
    assert_eq!(
        element_by_id(&out, "first", "fill-opacity").as_deref(),
        Some("0.5")
    );
    assert_eq!(
        element_by_id(&out, "third", "stroke").as_deref(),
        Some("#666666")
    );
    assert_eq!(
        element_by_id(&out, "third", "fill-opacity").as_deref(),
        Some("0.5")
    );
}

#[test]
fn specificity_source_order_important_and_inline_precedence() {
    let svg = svg_doc(
        r##"
        <style>.x { fill: #111111; }</style>
        <rect id="specificity" class="x" width="1" height="1"
          style="font-size: 11px"/>
        <rect id="important-rule" class="y" width="1" height="1"
          style="fill: #222222"/>
        <rect id="important-inline" class="z" width="1" height="1"
          style="fill: #333333 !important"/>
        <rect id="inline-normal" class="w" width="1" height="1"
          style="fill: #444444"/>
        <rect id="attr-loses" class="v" fill="#555555" width="1" height="1"/>
        <rect id="source-order" class="u" width="1" height="1"/>
        "##,
    );
    let css = r##"
        rect { fill: #000000; }
        .x { fill: #666666; }
        #specificity { fill: #777777; }
        .y { fill: #888888 !important; }
        .z { fill: #999999 !important; }
        .w { fill: #aaaaaa; }
        .v { fill: #bbbbbb; }
        .tie { fill: #121212; }
        rect.u { stroke: #131313; }
        .u { stroke: #141414; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "specificity", "fill").as_deref(),
        Some("#777777")
    );
    assert_eq!(
        element_by_id(&out, "specificity", "font-size").as_deref(),
        Some("11px")
    );
    assert_eq!(
        element_by_id(&out, "important-rule", "fill").as_deref(),
        Some("#888888")
    );
    assert_eq!(
        element_by_id(&out, "important-inline", "fill").as_deref(),
        Some("#333333")
    );
    assert_eq!(
        element_by_id(&out, "inline-normal", "fill").as_deref(),
        Some("#444444")
    );
    assert_eq!(
        element_by_id(&out, "attr-loses", "fill").as_deref(),
        Some("#bbbbbb")
    );
    // The class selector beats the later type selector on source order only
    // when specificity ties, not when specificity differs.
    assert_eq!(
        element_by_id(&out, "source-order", "stroke").as_deref(),
        Some("#131313")
    );
}

#[test]
fn attribute_selection_is_not_contaminated_by_baked_attributes() {
    let svg = svg_doc(r##"<rect id="target" fill="red" width="10" height="10"/>"##);
    let css = r##"
        [fill="red"] { fill: blue; }
        [fill="blue"] { fill: green; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_eq!(
        element_by_id(&out, "target", "fill").as_deref(),
        Some("blue")
    );
}

#[test]
fn font_shorthand_and_custom_inheritance_resolve_on_the_declaring_element() {
    let svg = svg_doc(
        r##"
        <g id="outer" class="outer" style="--_s: var(--pele-surface); font: bold 18px/1.2 'Liberation Sans', sans-serif">
          <text id="label">Hi</text>
          <g class="inner" style="--pele-surface: #ff0000">
            <text id="inner-label" fill="var(--_s)">Bye</text>
          </g>
        </g>
        "##,
    );
    let out = inline_mermaid_svg(&svg, Theme::Light, "").expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "outer", "font-size").as_deref(),
        Some("18px")
    );
    assert_eq!(
        element_by_id(&out, "outer", "font-weight").as_deref(),
        Some("bold")
    );
    assert_eq!(
        element_by_id(&out, "outer", "font-family").as_deref(),
        Some("'Liberation Sans', sans-serif")
    );
    // --_s was resolved on the outer element, so overriding --pele-surface on
    // a child must not change the inherited resolved value.
    assert_eq!(
        element_by_id(&out, "inner-label", "fill").as_deref(),
        Some("#ffffff")
    );
}

#[test]
fn custom_property_cycles_and_empty_values_are_handled() {
    let svg = svg_doc(
        r##"
        <g style="--a: var(--b, red); --b: var(--a); --empty:; --parent: #abcdef">
          <rect id="cycle-member" fill="var(--a)"/>
          <rect id="external-fallback" fill="var(--a, #00aa00)"/>
          <rect id="empty-value" fill="var(--empty, #ff00ff)"/>
          <g style="--parent: inherit">
            <rect id="inherited" fill="var(--parent, #123123)"/>
          </g>
        </g>
        "##,
    );
    let out = inline_mermaid_svg(&svg, Theme::Light, "").expect("inline");
    assert_clean_output(&out);
    assert_eq!(element_by_id(&out, "cycle-member", "fill"), None);
    assert_eq!(
        element_by_id(&out, "external-fallback", "fill").as_deref(),
        Some("#00aa00")
    );
    assert_eq!(element_by_id(&out, "empty-value", "fill"), None);
    assert_eq!(
        element_by_id(&out, "inherited", "fill").as_deref(),
        Some("#abcdef")
    );
}

#[test]
fn global_at_rules_are_stripped_and_malformed_css_is_safe() {
    let svg = svg_doc(r##"<rect id="ok" class="ok" width="10" height="10"/>"##);
    let css = r##"
        @keyframes pulse { from { fill: red } }
        @property --leak { syntax: "<color>"; inherits: true; initial-value: red; }
        @font-face { font-family: leak; src: local(Arial); }
        @counter-style thumbs { system: cyclic; symbols: "*"; }
        @font-feature-values Font One { @styleset { nice: 1; } }
        @font-palette-values --p { font-family: x; }
        @color-profile --c { src: url(x); }
        @position-try --p { top: 0; }
        @view-transition { navigation: auto; }
        @media (min-width: 1px) { @font-face { font-family: leak; src: local(Arial); } }
        :scope { --leak: #00ff00; }
        .ok { fill: var(--leak); }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "ok", "fill").as_deref(),
        Some("#00ff00")
    );
    assert!(!out.contains("@keyframes"));
    assert!(!out.contains("@font-face"));

    // Stray closing braces, unbalanced blocks, dangling strings/comments/URLs
    // and escaped URL tokens must never panic or leak styles.
    let malformed = r#"
        } } body { display: none } }
        u}rl({) } body { color: red }
        .ok { fill: #123456; }
        .bad { content: "unterminated
        .also-bad { background: url(abc
        /* comment
        .last { fill: red
    "#;
    let out = inline_mermaid_svg(&svg, Theme::Light, malformed).expect("malformed inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "ok", "fill").as_deref(),
        Some("#123456")
    );

    // Every prefix/char-boundary cut of a tricky stylesheet is accepted.
    let tricky = r##"
        :scope { --pele-accent: #e03131; }
        .ok[data-x="a\"b"] > rect:not(.skip):nth-child(2n+1) {
          fill: var(--missing, var(--pele-accent));
          stroke: #fff !important;
        }
        @media (min-width:1px) { @keyframes x { from { fill: red } } }
        /* } { } " ' url(}) */
        .unclosed { background: url(abc
    "##;
    let mut prefix = String::new();
    for ch in tricky.chars() {
        prefix.push(ch);
        let _ = inline_mermaid_svg(&svg, Theme::Light, &prefix);
        let _ = inline_mermaid_svg(&svg, Theme::Dark, &prefix);
    }
}

#[test]
fn resvg_rasterizes_baked_light_and_dark_colors_identically() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" class="pele" width="20" height="20" viewBox="0 0 20 20">
          <g class="pele-node" data-id="box">
            <rect x="4" y="4" width="12" height="12" rx="var(--pele-radius)"
              fill="var(--pele-accent)" stroke="var(--pele-line)" stroke-width="2"/>
          </g>
        </svg>
    "##;
    let light = inline_mermaid_svg(svg, Theme::Light, "").expect("light");
    let dark = inline_mermaid_svg(svg, Theme::Dark, "").expect("dark");
    assert_clean_output(&light);
    assert_clean_output(&dark);

    let light_pixmap = rasterize(&light);
    let dark_pixmap = rasterize(&dark);
    let light_tokens = Theme::Light.tokens();
    let dark_tokens = Theme::Dark.tokens();
    assert_eq!(
        pixel(&light_pixmap, 10, 10),
        (
            light_tokens.accent.r,
            light_tokens.accent.g,
            light_tokens.accent.b,
            255
        )
    );
    assert_eq!(
        pixel(&dark_pixmap, 10, 10),
        (
            dark_tokens.accent.r,
            dark_tokens.accent.g,
            dark_tokens.accent.b,
            255
        )
    );
    // Stroke spans 3..5; pixel centre (4.5, 10.5) is inside the stroke.
    assert_eq!(
        pixel(&light_pixmap, 4, 10),
        (
            light_tokens.text.r,
            light_tokens.text.g,
            light_tokens.text.b,
            255
        )
    );
    assert_eq!(
        pixel(&dark_pixmap, 4, 10),
        (
            dark_tokens.text.r,
            dark_tokens.text.g,
            dark_tokens.text.b,
            255
        )
    );
}

#[test]
fn extract_parts_reports_transformed_svg_bounds_and_leaf_first_order() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="200" height="150" viewBox="0 0 200 150">
          <g class="pele-cluster" data-id="cluster" transform="translate(10,20)">
            <rect x="0" y="0" width="150" height="100"/>
          </g>
          <g class="pele-node" data-id="node1" transform="translate(30,40)">
            <g transform="translate(5,5) scale(2)">
              <rect x="0" y="0" width="15" height="10"/>
            </g>
          </g>
          <g class="pele-edge" data-id="edge1">
            <path d="M20,30 L60,80"/>
          </g>
          <g class="pele-note" data-id="note1" transform="translate(120,10)">
            <rect x="0" y="0" width="25" height="15"/>
          </g>
        </svg>
    "##;
    let parts = extract_mermaid_parts(svg);
    assert_eq!(parts.len(), 4);
    let by_id = |id: &str| parts.iter().find(|part| part.id == id).expect(id);
    let cluster = by_id("cluster");
    assert_eq!(cluster.kind, MermaidPartKind::Cluster);
    assert_eq!(
        (
            cluster.rect.x,
            cluster.rect.y,
            cluster.rect.w,
            cluster.rect.h
        ),
        (10.0, 20.0, 150.0, 100.0)
    );
    let node = by_id("node1");
    assert_eq!(node.kind, MermaidPartKind::Node);
    // translate(30,40) + inner translate(5,5) + scale(2) * (15,10)
    assert_eq!(
        (node.rect.x, node.rect.y, node.rect.w, node.rect.h),
        (35.0, 45.0, 30.0, 20.0)
    );
    let edge = by_id("edge1");
    assert_eq!(edge.kind, MermaidPartKind::Edge);
    assert_eq!(
        (edge.rect.x, edge.rect.y, edge.rect.w, edge.rect.h),
        (20.0, 30.0, 40.0, 50.0)
    );
    let note = by_id("note1");
    assert_eq!(note.kind, MermaidPartKind::Note);
    assert_eq!(
        (note.rect.x, note.rect.y, note.rect.w, note.rect.h),
        (120.0, 10.0, 25.0, 15.0)
    );
    // Leaves come before enclosing clusters even when the cluster is earlier
    // in document order.
    let cluster_index = parts.iter().position(|part| part.id == "cluster").unwrap();
    for leaf_id in ["node1", "edge1", "note1"] {
        let leaf_index = parts.iter().position(|part| part.id == leaf_id).unwrap();
        assert!(
            leaf_index < cluster_index,
            "{leaf_id} should precede cluster"
        );
    }
}

#[test]
fn extract_parts_handles_flat_clusters_viewbox_offsets_labels_and_fallbacks() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="50 60 200 150">
          <g class="pele-clusters">
            <g class="pele-cluster" data-id="Outer"><rect x="50" y="60" width="200" height="150"/></g>
            <g class="pele-cluster" data-id="Inner"><rect x="70" y="80" width="80" height="60"/></g>
          </g>
          <g class="pele-node pele-note" data-id="note-node" transform="translate(80,90)">
            <rect x="0" y="0" width="20" height="10"/>
          </g>
          <g class="pele-node" id="legacy-id" transform="translate(100,100)">
            <rect x="0" y="0" width="10" height="10"/>
          </g>
          <g class="pele-node" data-id="A"><rect x="110" y="110" width="5" height="5"/></g>
          <g class="pele-node" data-id="A"><rect x="120" y="110" width="5" height="5"/></g>
          <g class="pele-edge" data-id="edge">
            <path d="M100,100 L150,100"/>
          </g>
          <g class="pele-edge-label" data-id="edge">
            <text x="120" y="95">yes</text>
          </g>
          <g class="pele-node" data-id="hidden" display="none"><rect x="0" y="0" width="1" height="1"/></g>
          <g class="pele-node" data-id="plain"><rect x="0" y="0" width="1" height="1"/></g>
          <g class="pele-node"><rect x="0" y="0" width="1" height="1"/></g>
        </svg>
    "##;
    let parts = extract_mermaid_parts(svg);
    // Outer/Inner + note-node + legacy-id + two A duplicates + edge + plain;
    // hidden is skipped and missing data-id/id is skipped.
    assert_eq!(parts.len(), 8);
    let outer_pos = parts.iter().position(|p| p.id == "Outer").unwrap();
    let inner_pos = parts.iter().position(|p| p.id == "Inner").unwrap();
    assert!(inner_pos < outer_pos, "Inner cluster should precede Outer");

    let note_node = parts.iter().find(|p| p.id == "note-node").unwrap();
    assert_eq!(note_node.kind, MermaidPartKind::Note);
    // viewBox offset (50,60) restored and viewBox scaling cancelled.
    assert_eq!(
        (
            note_node.rect.x,
            note_node.rect.y,
            note_node.rect.w,
            note_node.rect.h
        ),
        (80.0, 90.0, 20.0, 10.0)
    );

    let legacy = parts.iter().find(|p| p.id == "legacy-id").unwrap();
    assert_eq!((legacy.rect.x, legacy.rect.y), (100.0, 100.0));

    let duplicates: Vec<_> = parts.iter().filter(|p| p.id == "A").collect();
    assert_eq!(duplicates.len(), 2);
    assert_ne!(duplicates[0].rect.x, duplicates[1].rect.x);

    let edge = parts.iter().find(|p| p.id == "edge").unwrap();
    assert_eq!(edge.kind, MermaidPartKind::Edge);
    assert_eq!(edge.label.as_deref(), Some("yes"));
    assert_eq!(
        (edge.rect.x, edge.rect.y, edge.rect.w, edge.rect.h),
        (100.0, 100.0, 50.0, 0.0)
    );
    assert!(parts.iter().all(|p| p.id != "hidden"));
    assert_eq!(parts.iter().filter(|p| p.id == "plain").count(), 1);
}

#[test]
fn realistic_pele_inline_styles_attributes_and_extraction_work_end_to_end() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" class="pele pele-flowchart" viewBox="0 0 193 100" width="193" height="100"
          style="max-width:100%;height:auto;--_bg:var(--pele-bg,#fff);--_fg:var(--pele-fg,#1f1f1f);--_s:var(--pele-surface,#f3f3f3);--_b:var(--pele-border,#8a8a8a);--_r:var(--pele-radius,4px);color:var(--_fg);font:16px sans-serif;font-family:var(--pele-font,sans-serif)"
          fill="var(--_fg)">
          <g class="pele-nodes">
            <g class="pele-node pele-node-pele" data-id="A" transform="translate(50,50)">
              <rect x="-25" y="-20" width="50" height="40" fill="var(--_s)" stroke="var(--_b)"
                style="rx:var(--_r);fill:#f00;stroke:#0f0"/>
              <text class="pele-label" fill="var(--pele-fg-on-light,#1f1f1f)" x="0" y="5" text-anchor="middle">Start</text>
            </g>
          </g>
        </svg>
    "##;
    let light = inline_mermaid_svg(svg, Theme::Light, ".pele-node rect { stroke-width: 2 }")
        .expect("inline");
    assert_clean_output(&light);
    let doc = roxmltree::Document::parse(&light).expect("valid output");
    let root = doc.root_element();
    assert_eq!(root.attribute("fill"), Some("#0f172a"));
    assert_eq!(root.attribute("font-size"), Some("16px"));
    assert_eq!(root.attribute("font-family"), Some("Liberation Sans"));
    assert!(light.contains("fill=\"#f00\""));
    assert!(light.contains("stroke=\"#0f0\""));
    assert!(light.contains("rx=\"4px\""));
    assert!(light.contains("stroke-width=\"2\""));
    assert!(light.contains("fill=\"#1f1f1f\""));
    let _ = rasterize(&light);

    let parts = extract_mermaid_parts(&light);
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].kind, MermaidPartKind::Node);
    assert_eq!(parts[0].id, "A");
    assert_eq!(
        (
            parts[0].rect.x,
            parts[0].rect.y,
            parts[0].rect.w,
            parts[0].rect.h
        ),
        (25.0, 30.0, 50.0, 40.0)
    );
}

#[test]
fn extract_parts_preserves_referenced_ids_and_is_safe_on_bad_input() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">
          <defs>
            <linearGradient id="grad"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>
          </defs>
          <g class="pele-node" data-id="node" transform="translate(5,5)">
            <rect id="shape" x="0" y="0" width="20" height="20" fill="url(#grad)"/>
          </g>
        </svg>
    "##;
    let parts = extract_mermaid_parts(svg);
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].id, "node");
    assert_eq!(
        (
            parts[0].rect.x,
            parts[0].rect.y,
            parts[0].rect.w,
            parts[0].rect.h
        ),
        (5.0, 5.0, 20.0, 20.0)
    );
    assert!(extract_mermaid_parts("not svg at all <").is_empty());
}

#[test]
fn invalid_values_and_css_wide_keywords_follow_css_semantics() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="10">
          <style>
            .unset { fill: unset; }
            .fallback { fill: #123456; fill: bogus; }
            .var-bogus { --bad: bogus; fill: var(--bad); }
            .initial { fill: initial; }
          </style>
          <g fill="#ff0000">
            <rect id="unset" class="unset" x="0" y="0" width="5" height="10"/>
            <rect id="fallback" class="fallback" x="5" y="0" width="5" height="10"/>
            <rect id="var-bogus" class="var-bogus" x="10" y="0" width="5" height="10"/>
            <rect id="initial" class="initial" x="15" y="0" width="5" height="10"/>
          </g>
        </svg>
    "##;
    let out = inline_mermaid_svg(svg, Theme::Light, "").expect("inline");
    assert_clean_output(&out);
    assert_eq!(element_by_id(&out, "unset", "fill"), None);
    assert_eq!(
        element_by_id(&out, "fallback", "fill").as_deref(),
        Some("#123456")
    );
    assert_eq!(element_by_id(&out, "var-bogus", "fill"), None);
    assert_eq!(
        element_by_id(&out, "initial", "fill").as_deref(),
        Some("black")
    );
    let pixmap = rasterize(&out);
    assert_eq!(pixel(&pixmap, 2, 5), (255, 0, 0, 255));
    assert_eq!(pixel(&pixmap, 7, 5), (0x12, 0x34, 0x56, 255));
    assert_eq!(pixel(&pixmap, 12, 5), (255, 0, 0, 255));
    assert_eq!(pixel(&pixmap, 17, 5), (0, 0, 0, 255));
}

#[test]
fn unicode_css_and_trailing_font_escapes_never_panic() {
    let svg = svg_doc(r##"<rect id="target" width="10" height="10"/>"##);
    let css = "rect { font-family: '日本語'; fill: #123456; }";
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("unicode css");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "target", "font-family").as_deref(),
        Some("'日本語'")
    );
    assert_eq!(
        element_by_id(&out, "target", "fill").as_deref(),
        Some("#123456")
    );

    let trailing = "rect { font:12px x\\ }";
    let _ = inline_mermaid_svg(&svg, Theme::Light, trailing).expect("trailing escape css");
    let inline_style_svg =
        svg_doc(r##"<rect id="target" width="10" height="10" style="font:12px x\"/>"##);
    let _ = inline_mermaid_svg(&inline_style_svg, Theme::Light, "").expect("trailing escape style");

    let tricky = "rect { font-family: '日本語'; font:12px x\\ }";
    let mut prefix = String::new();
    for ch in tricky.chars() {
        prefix.push(ch);
        let _ = inline_mermaid_svg(&svg, Theme::Light, &prefix);
    }
}

#[test]
fn custom_property_cycles_are_deterministic_and_cover_unused_fallbacks() {
    let svg = svg_doc(
        r##"
        <g style="--a:var(--a); --b:var(--a, red); --c: var(--missing, var(--a)); --x: var(--nope, var(--y)); --y: var(--x)">
          <rect id="target" width="10" height="10"
            style="fill: var(--b, blue); stroke: var(--c, green); color: var(--x, #112233)"/>
        </g>
        "##,
    );
    for _ in 0..100 {
        let out = inline_mermaid_svg(&svg, Theme::Light, "").expect("inline");
        assert_clean_output(&out);
        assert_eq!(
            element_by_id(&out, "target", "fill").as_deref(),
            Some("red")
        );
        assert_eq!(
            element_by_id(&out, "target", "stroke").as_deref(),
            Some("green")
        );
        assert_eq!(
            element_by_id(&out, "target", "color").as_deref(),
            Some("#112233")
        );
    }
}

#[test]
fn inline_style_comments_are_sanitized_before_and_after_important() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">
          <rect id="normal" width="10" height="10" style="/* a */fill:red"/>
        </svg>
    "##;
    let css = "rect { fill: #0000ff !important; }";
    let out = inline_mermaid_svg(svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "normal", "fill").as_deref(),
        Some("#0000ff")
    );
    assert!(
        !out.contains("style="),
        "supported inline style must be consumed: {out}"
    );
    assert_eq!(pixel(&rasterize(&out), 5, 5), (0, 0, 255, 255));

    let important_svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">
          <rect id="important" width="10" height="10" style="fill:#ff0000/* comment */ !important"/>
        </svg>
    "##;
    let out = inline_mermaid_svg(important_svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "important", "fill").as_deref(),
        Some("#ff0000")
    );
    assert_eq!(pixel(&rasterize(&out), 5, 5), (255, 0, 0, 255));
}

#[test]
fn scope_wrapper_and_pele_root_are_distinct() {
    let svg = svg_doc(
        r##"
        <g class="pele-node" data-id="n">
          <rect id="custom-conflict" width="10" height="10"/>
          <rect id="scope-child" width="10" height="10"/>
        </g>
        "##,
    );
    let css = r##"
        .pele { --x: red; }
        :scope { --x: blue; }
        #custom-conflict { fill: var(--x); }
        :scope > .pele rect#scope-child { fill: #00aa00; }
        :root { stroke: #123456; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "custom-conflict", "fill").as_deref(),
        Some("red")
    );
    assert_eq!(
        element_by_id(&out, "scope-child", "fill").as_deref(),
        Some("#00aa00")
    );
    let doc = roxmltree::Document::parse(&out).expect("valid output");
    assert_eq!(doc.root_element().attribute("stroke"), Some("#123456"));

    let normal_svg = svg_doc(r##"<rect id="inherits-wrapper" width="10" height="10"/>"##);
    let out =
        inline_mermaid_svg(&normal_svg, Theme::Light, ":scope { fill: #abcdef; }").expect("inline");
    let doc = roxmltree::Document::parse(&out).expect("valid output");
    assert_eq!(
        doc.root_element().attribute("fill"),
        Some("#abcdef"),
        "wrapper fill should flow into the SVG root"
    );
    assert_eq!(pixel(&rasterize(&out), 5, 5), (0xab, 0xcd, 0xef, 255));
}

#[test]
fn conditional_groups_evaluate_theme_media_and_skip_unknown_supports() {
    let svg = svg_doc(r##"<rect id="target" width="10" height="10"/>"##);
    let css = r##"
        #target { fill: #111111; }
        @media (prefers-color-scheme: dark) { #target { fill: #eeeeee; } }
        @media screen { #target { stroke: #222222; } }
        @media (min-width: 1px) { #target { fill: #ff00ff; } }
        @media (prefers-color-scheme: dark) and (min-width: 1px) { #target { fill: #00ff00; } }
        @supports (display: grid) { #target { fill: #00ff00; } }
        @scope (.foo) { #target { fill: #0000ff; } }
        @container (min-width: 1px) { #target { fill: #00ffff; } }
    "##;
    let light = inline_mermaid_svg(&svg, Theme::Light, css).expect("light");
    assert_eq!(
        element_by_id(&light, "target", "fill").as_deref(),
        Some("#111111")
    );
    assert_eq!(
        element_by_id(&light, "target", "stroke").as_deref(),
        Some("#222222")
    );
    let dark = inline_mermaid_svg(&svg, Theme::Dark, css).expect("dark");
    assert_eq!(
        element_by_id(&dark, "target", "fill").as_deref(),
        Some("#eeeeee")
    );
    assert_eq!(
        element_by_id(&dark, "target", "stroke").as_deref(),
        Some("#222222")
    );
}

#[test]
fn numeric_font_weight_is_not_confused_with_font_size() {
    let svg = svg_doc(
        r##"
        <text id="target">x</text>
        <text id="second">y</text>
        "##,
    );
    let css = r##"
        #target { font: 700 16px sans-serif; }
        #second { font: italic 300 14px 'Liberation Sans', sans-serif; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "target", "font-size").as_deref(),
        Some("16px")
    );
    assert_eq!(
        element_by_id(&out, "target", "font-weight").as_deref(),
        Some("700")
    );
    assert_eq!(
        element_by_id(&out, "target", "font-family").as_deref(),
        Some("sans-serif")
    );
    assert_eq!(
        element_by_id(&out, "second", "font-size").as_deref(),
        Some("14px")
    );
    assert_eq!(
        element_by_id(&out, "second", "font-weight").as_deref(),
        Some("300")
    );
    assert_eq!(
        element_by_id(&out, "second", "font-style").as_deref(),
        Some("italic")
    );
}

#[test]
fn visibility_overrides_are_independent_and_hidden_descendants_do_not_expand_bounds() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
          <g visibility="hidden">
            <rect class="pele-node" data-id="visible-child" x="10" y="10" width="20" height="20" visibility="visible"/>
          </g>
          <g class="pele-node" data-id="parent-visible">
            <rect x="0" y="0" width="10" height="10"/>
            <rect x="50" y="50" width="40" height="40" visibility="hidden"/>
          </g>
          <rect class="pele-node" data-id="hidden-node" x="0" y="0" width="5" height="5" visibility="hidden"/>
        </svg>
    "##;
    let parts = extract_mermaid_parts(svg);
    assert_eq!(parts.len(), 2);
    let visible_child = parts
        .iter()
        .find(|p| p.id == "visible-child")
        .expect("visible child");
    assert_eq!(
        (
            visible_child.rect.x,
            visible_child.rect.y,
            visible_child.rect.w,
            visible_child.rect.h
        ),
        (10.0, 10.0, 20.0, 20.0)
    );
    let parent = parts
        .iter()
        .find(|p| p.id == "parent-visible")
        .expect("parent");
    assert_eq!(
        (parent.rect.x, parent.rect.y, parent.rect.w, parent.rect.h),
        (0.0, 0.0, 10.0, 10.0)
    );
    assert!(parts.iter().all(|p| p.id != "hidden-node"));
}

#[test]
fn edge_labels_only_label_edges_and_semantic_svg_roots_are_indexed() {
    let svg = r##"
        <svg xmlns="http://www.w3.org/2000/svg" width="100" height="60">
          <g class="pele-node" data-id="aa" data-label="node"><rect x="0" y="0" width="10" height="10"/></g>
          <g class="pele-edge-label" data-id="aa"><text x="0" y="20">edge</text></g>
          <g class="pele-edge" data-id="aa"><path d="M20,20 L40,20"/></g>
        </svg>
    "##;
    let parts = extract_mermaid_parts(svg);
    let node = parts
        .iter()
        .find(|p| p.kind == MermaidPartKind::Node && p.id == "aa")
        .expect("node");
    assert_eq!(node.label.as_deref(), Some("node"));
    let edge = parts
        .iter()
        .find(|p| p.kind == MermaidPartKind::Edge && p.id == "aa")
        .expect("edge");
    assert_eq!(edge.label.as_deref(), Some("edge"));

    let root_semantic = r##"
        <svg xmlns="http://www.w3.org/2000/svg" class="pele-node" data-id="root" width="40" height="40">
          <rect x="5" y="6" width="20" height="10"/>
        </svg>
    "##;
    let parts = extract_mermaid_parts(root_semantic);
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].id, "root");
    assert_eq!(parts[0].kind, MermaidPartKind::Node);
    assert_eq!(
        (
            parts[0].rect.x,
            parts[0].rect.y,
            parts[0].rect.w,
            parts[0].rect.h
        ),
        (5.0, 6.0, 20.0, 10.0)
    );
}

#[test]
fn selector_combinators_attribute_existence_universal_and_equal_specificity_order() {
    let svg = svg_doc(
        r##"
        <rect id="plus-a" class="plus" width="1" height="1"/>
        <rect id="plus-b" class="plus-target" width="1" height="1"/>
        <rect id="tilde-a" class="tilde" width="1" height="1"/>
        <rect id="tilde-middle" width="1" height="1"/>
        <rect id="tilde-b" class="tilde-target" width="1" height="1"/>
        <rect id="present" data-present="true" width="1" height="1"/>
        <g class="row">
          <rect id="not-excluded" width="1" height="1"/>
          <rect id="excluded" class="excluded" width="1" height="1"/>
        </g>
        <rect id="order" class="order" width="1" height="1"/>
        "##,
    );
    let css = r##"
        * { stroke-width: 2; }
        .plus + .plus-target { fill: #111111; }
        .tilde ~ .tilde-target { stroke: #222222; }
        [data-present] { opacity: 0.4; }
        .row > rect:not(.excluded) { stroke-linecap: round; }
        .order { fill: #333333; }
        .order { fill: #444444; }
    "##;
    let out = inline_mermaid_svg(&svg, Theme::Light, css).expect("inline");
    assert_clean_output(&out);
    assert_eq!(
        element_by_id(&out, "plus-a", "stroke-width").as_deref(),
        Some("2")
    );
    assert_eq!(
        element_by_id(&out, "plus-b", "fill").as_deref(),
        Some("#111111")
    );
    assert_eq!(
        element_by_id(&out, "tilde-b", "stroke").as_deref(),
        Some("#222222")
    );
    assert_eq!(
        element_by_id(&out, "present", "opacity").as_deref(),
        Some("0.4")
    );
    assert_eq!(
        element_by_id(&out, "not-excluded", "stroke-linecap").as_deref(),
        Some("round")
    );
    assert_eq!(element_by_id(&out, "excluded", "stroke-linecap"), None);
    assert_eq!(
        element_by_id(&out, "order", "fill").as_deref(),
        Some("#444444")
    );
}

#[test]
fn all_required_presentation_attributes_are_baked() {
    let svg = svg_doc(
        r##"
        <style>
          #styled {
            fill: #111111; stroke: #222222; stroke-width: 2; stroke-dasharray: 4 2;
            stroke-dashoffset: 1px; stroke-linecap: round; stroke-linejoin: bevel;
            opacity: 0.9; fill-opacity: 0.8; stroke-opacity: 0.7; color: #123456;
            font-size: 14px; font-weight: bold; font-family: var(--pele-font);
            font-style: italic; text-anchor: middle; display: inline;
            visibility: visible; rx: 3px; ry: 4px;
          }
        </style>
        <rect id="styled" width="10" height="10"/>
        "##,
    );
    let out = inline_mermaid_svg(&svg, Theme::Light, "").expect("inline");
    assert_clean_output(&out);
    let expected = [
        ("fill", "#111111"),
        ("stroke", "#222222"),
        ("stroke-width", "2"),
        ("stroke-dasharray", "4 2"),
        ("stroke-dashoffset", "1px"),
        ("stroke-linecap", "round"),
        ("stroke-linejoin", "bevel"),
        ("opacity", "0.9"),
        ("fill-opacity", "0.8"),
        ("stroke-opacity", "0.7"),
        ("color", "#123456"),
        ("font-size", "14px"),
        ("font-weight", "bold"),
        ("font-family", "Liberation Sans"),
        ("font-style", "italic"),
        ("text-anchor", "middle"),
        ("display", "inline"),
        ("visibility", "visible"),
        ("rx", "3px"),
        ("ry", "4px"),
    ];
    for (attr, value) in expected {
        assert_eq!(
            element_by_id(&out, "styled", attr).as_deref(),
            Some(value),
            "attribute {attr}"
        );
    }
}
