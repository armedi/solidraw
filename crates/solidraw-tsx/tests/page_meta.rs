use solidraw_core::PagesMeta;
use solidraw_tsx::{page_name, pages_meta};

#[test]
fn reads_static_page_names() {
    assert_eq!(
        page_name("export const name = \"Overview\";\n", "pages/index.tsx").unwrap(),
        Some("Overview".to_owned())
    );
    assert_eq!(
        page_name(
            "export const name = 'Architecture' as const;\n",
            "pages/a.tsx"
        )
        .unwrap(),
        Some("Architecture".to_owned())
    );
    assert_eq!(
        page_name(
            "// comment\nexport const name = `Flow` satisfies string;\n",
            "pages/b.tsx"
        )
        .unwrap(),
        Some("Flow".to_owned())
    );
    assert_eq!(
        page_name(
            "export default function Page() { return null; }\n",
            "pages/c.tsx"
        )
        .unwrap(),
        None
    );
    assert_eq!(
        page_name("const name = 'x'; export { name };\n", "pages/d.tsx").unwrap(),
        None
    );
    assert_eq!(
        page_name("export const name = someValue;\n", "pages/e.tsx").unwrap(),
        None
    );
    assert!(page_name("export const = ;", "pages/bad.tsx").is_err());
}

#[test]
fn reads_static_meta_order() {
    let source = r#"
import type { PagesMeta } from "solidraw";
export default {
  order: ["zeta", "alpha"],
} satisfies PagesMeta;
"#;
    assert_eq!(
        pages_meta(source, "pages/_meta.ts").unwrap(),
        Some(PagesMeta {
            order: Some(vec!["zeta".to_owned(), "alpha".to_owned()])
        })
    );
    assert_eq!(
        pages_meta(
            "export default { order: [`one`, \"two\"] } as const;",
            "pages/_meta.ts"
        )
        .unwrap(),
        Some(PagesMeta {
            order: Some(vec!["one".to_owned(), "two".to_owned()])
        })
    );
    assert_eq!(
        pages_meta("export default {};", "pages/_meta.ts").unwrap(),
        Some(PagesMeta { order: None })
    );
    assert_eq!(
        pages_meta("export default { order: getOrder() };", "pages/_meta.ts").unwrap(),
        None
    );
    assert_eq!(
        pages_meta(
            "export default { order: [\"a\", dynamic] };",
            "pages/_meta.ts"
        )
        .unwrap(),
        None
    );
    assert_eq!(
        pages_meta("const meta = {}; export default meta;", "pages/_meta.ts").unwrap(),
        None
    );
    assert!(pages_meta("export default {", "pages/_meta.ts").is_err());
}
