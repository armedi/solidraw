use solidraw_core::{
    ColorRole, PageEntry, PagesMeta, Palette, Rgba, Theme, natural_cmp, order_pages, order_slugs,
    page_slug,
};

#[test]
fn light_and_dark_themes_have_distinct_crisp_tokens() {
    let light = Theme::Light.tokens();
    let dark = Theme::Dark.tokens();
    assert_ne!(light.canvas, dark.canvas);
    assert_ne!(light.text, dark.text);
    assert_ne!(light.palette.blue.solid, dark.palette.blue.solid);
    for name in Palette::NAMES {
        let light_swatch = light.palette.get(name).unwrap();
        let dark_swatch = dark.palette.get(name).unwrap();
        assert_ne!(light_swatch.solid, light_swatch.soft);
        assert_ne!(dark_swatch.solid, dark_swatch.soft);
        assert_ne!(light_swatch.text, light_swatch.soft);
        assert_ne!(light_swatch.solid, Rgba::rgb(0, 0, 0));
    }
    assert_eq!(
        Theme::Light.resolve("blue", ColorRole::Stroke),
        Some(light.palette.blue.solid)
    );
    assert_eq!(
        Theme::Light.resolve("blue", ColorRole::Fill),
        Some(light.palette.blue.soft)
    );
    assert_eq!(
        Theme::Light.resolve("blue", ColorRole::Text),
        Some(light.palette.blue.text)
    );
    assert_eq!(
        Theme::Light.resolve("BLUE", ColorRole::Stroke),
        Some(light.palette.blue.solid)
    );
    assert_eq!(
        Theme::Light.resolve("black", ColorRole::Stroke),
        Some(Rgba::rgb(0, 0, 0))
    );
    assert_eq!(
        Theme::Light.resolve("white", ColorRole::Fill),
        Some(Rgba::rgb(255, 255, 255))
    );
    assert_eq!(
        Theme::Light.resolve("transparent", ColorRole::Fill),
        Some(Rgba::rgba(0, 0, 0, 0))
    );
    assert_eq!(
        Theme::Light.resolve("#abc", ColorRole::Stroke),
        Rgba::from_hex("#aabbcc")
    );
    assert_eq!(
        Theme::Light.resolve("#11223344", ColorRole::Stroke),
        Some(Rgba::rgba(0x11, 0x22, 0x33, 0x44))
    );
    assert_eq!(Theme::Dark.resolve("nope", ColorRole::Fill), None);
    assert_eq!(Rgba::rgb(0x0a, 0xbc, 0xde).to_hex(), "#0abcde");
    assert_eq!(Rgba::rgba(1, 2, 3, 4).to_hex(), "#01020304");
    assert_eq!(Rgba::from_hex("not-hex"), None);
    assert_eq!(Rgba::from_hex("#éa"), None);
    assert_eq!(Rgba::from_hex("#+10000"), None);
    assert_eq!(Rgba::from_hex("#12g"), None);
    assert_eq!(Theme::Light.resolve("#éa", ColorRole::Fill), None);
    assert_eq!(Rgba::from_hex("#ABC"), Some(Rgba::rgb(0xaa, 0xbb, 0xcc)));
}

#[test]
fn page_slug_accepts_only_file_and_folder_index_pages() {
    assert_eq!(page_slug("pages/home.tsx"), Some("home"));
    assert_eq!(page_slug("./pages/home.tsx"), Some("home"));
    assert_eq!(page_slug("pages/My Page/index.tsx"), Some("My Page"));
    assert_eq!(page_slug("pages/home.jsx"), Some("home"));
    assert_eq!(page_slug("pages/_meta.ts"), None);
    assert_eq!(page_slug("pages/.hidden.tsx"), None);
    assert_eq!(page_slug("pages/_meta.tsx"), None);
    assert_eq!(page_slug("pages/a/b.tsx"), None);
    assert_eq!(page_slug("pages/nested/other.tsx"), None);
    assert_eq!(page_slug("pages/home.md"), None);
    assert_eq!(page_slug("other/home.tsx"), None);
}

#[test]
fn pages_meta_orders_known_slugs_then_natural_remaining() {
    let slugs: Vec<String> = ["page10", "page2", "alpha", "Beta", "z-last"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    let meta = PagesMeta {
        order: Some(vec![
            "z-last".to_owned(),
            "unknown".to_owned(),
            "z-last".to_owned(),
            "alpha".to_owned(),
        ]),
    };
    let ordered = order_slugs(&slugs, &meta);
    assert_eq!(ordered, vec!["z-last", "alpha", "Beta", "page2", "page10"]);

    assert_eq!(
        order_slugs(&slugs, &PagesMeta { order: None }),
        vec!["alpha", "Beta", "page2", "page10", "z-last"]
    );
    assert!(
        natural_cmp("page2", "page10").is_lt(),
        "numeric chunks should compare numerically"
    );
    assert!(natural_cmp("Alpha", "beta").is_lt());
}

#[test]
fn page_entries_keep_name_and_module_path_metadata() {
    let pages = vec![
        PageEntry {
            slug: "b".to_owned(),
            name: Some("Bee".to_owned()),
            module_path: "pages/b.tsx".to_owned(),
        },
        PageEntry {
            slug: "a".to_owned(),
            name: None,
            module_path: "pages/a/index.tsx".to_owned(),
        },
    ];
    let meta = PagesMeta {
        order: Some(vec!["a".to_owned()]),
    };
    let ordered = order_pages(&pages, &meta);
    assert_eq!(ordered[0].slug, "a");
    assert_eq!(ordered[0].display_name(), "a");
    assert_eq!(ordered[1].display_name(), "Bee");
    assert_eq!(ordered[1].module_path, "pages/b.tsx");

    // Duplicate slugs keep the first entry and are emitted once, with or
    // without explicit metadata order.
    let duplicated = vec![
        PageEntry {
            slug: "home".to_owned(),
            name: Some("First".to_owned()),
            module_path: "pages/home.tsx".to_owned(),
        },
        PageEntry {
            slug: "home".to_owned(),
            name: Some("Second".to_owned()),
            module_path: "pages/home/index.tsx".to_owned(),
        },
        PageEntry {
            slug: "about".to_owned(),
            name: None,
            module_path: "pages/about.tsx".to_owned(),
        },
    ];
    let ordered = order_pages(&duplicated, &PagesMeta::default());
    assert_eq!(
        ordered
            .iter()
            .map(|page| page.slug.as_str())
            .collect::<Vec<_>>(),
        vec!["about", "home"]
    );
    assert_eq!(ordered[1].name.as_deref(), Some("First"));
    let ordered = order_pages(
        &duplicated,
        &PagesMeta {
            order: Some(vec!["home".to_owned()]),
        },
    );
    assert_eq!(ordered.len(), 2);
    assert_eq!(ordered[0].slug, "home");
    assert_eq!(ordered[0].name.as_deref(), Some("First"));
}
