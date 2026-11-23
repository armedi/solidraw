import { describe, expect, it } from "vitest";
import {
  ExportSelectionError,
  parseElementSelector,
  planExport,
  resolveScope,
  type ExportElement,
  type ExportRequest,
  type ExportScope,
  type PageInfo,
  type SelectionErrorCode,
} from "../src/export-plan.ts";

function page(index: number, slug: string, name: string): PageInfo {
  return { index, slug, name, modulePath: `pages/${slug}.tsx` };
}

function element(
  key: string,
  elementId: string | null,
  parentKey: string | null,
  topLevel: boolean,
  type = "geo",
): ExportElement {
  return { key, elementId, parentKey, topLevel, type };
}

const home = page(0, "home", "Home");
const about = page(1, "about", "About");
const numbers = page(2, "1", "Numbers");
const blog = page(3, "blog", "Posts");
const news = page(4, "news", "Posts");
const emptyPage = page(5, "empty", "Empty");
const pages = [home, about, numbers, blog, news, emptyPage];

const homeElements = [
  element("home#1", "header", null, true, "frame"),
  element("home#2", "title", "home#1", false, "text"),
  element("home#3", null, "home#1", false),
  element("home#4", null, null, true),
  element("home#5", "footer", null, true),
];
const aboutElements = [element("about#1", "footer", null, true), element("about#2", "hero", null, true)];

const inventories = new Map<string, ExportElement[]>([
  [home.modulePath, homeElements],
  [about.modulePath, aboutElements],
  [numbers.modulePath, [element("1#1", "one", null, true)]],
  [blog.modulePath, [element("blog#1", "dup", null, true), element("blog#2", "dup", null, true)]],
  [news.modulePath, [element("news#1", "lead", null, true)]],
  [emptyPage.modulePath, []],
]);

function request(
  selectedPages: string[] = [],
  selectedElements: string[] = [],
  split: "page" | "element" = "page",
  name?: string,
): ExportRequest {
  return { pages: selectedPages, elements: selectedElements, split, name };
}

function scope(req: ExportRequest, projectPages: PageInfo[] = pages): ExportScope {
  return resolveScope(projectPages, req);
}

function plan(
  req: ExportRequest,
  projectPages: PageInfo[] = pages,
  pageInventories: ReadonlyMap<string, ExportElement[]> = inventories,
) {
  return planExport(scope(req, projectPages), pageInventories, req).map((unit) => ({
    page: unit.page.slug,
    keys: unit.keys,
    basename: unit.basename,
  }));
}

function slugs(projectPages: PageInfo[]): string[] {
  return projectPages.map((candidate) => candidate.slug);
}

function click(fn: () => unknown): ExportSelectionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ExportSelectionError);
    return error as ExportSelectionError;
  }
  throw new Error("expected an ExportSelectionError");
}

function expectError(fn: () => unknown, code: SelectionErrorCode, suggestions: string[]): ExportSelectionError {
  const error = click(fn);
  expect(error).toMatchObject({ code, suggestions });
  return error;
}

describe("parseElementSelector", () => {
  it("parses a bare id and a qualified id split at the first #", () => {
    expect(parseElementSelector("header")).toEqual({ raw: "header", pageSlug: null, elementId: "header" });
    expect(parseElementSelector("a#b#c")).toEqual({ raw: "a#b#c", pageSlug: "a", elementId: "b#c" });
    expect(parseElementSelector("home#*")).toEqual({ raw: "home#*", pageSlug: "home", elementId: "*" });
  });

  it("rejects the bare wildcard, an empty slug, and an empty id", () => {
    expectError(() => parseElementSelector("*"), "invalid-selector", []);
    expectError(() => parseElementSelector("#x"), "invalid-selector", []);
    expectError(() => parseElementSelector("home#"), "invalid-selector", []);
    expectError(() => parseElementSelector(""), "invalid-selector", []);
  });
});

describe("resolveScope: page selectors", () => {
  it.each([
    { selector: "home", expected: home },
    { selector: "Home", expected: home },
    { selector: "About", expected: about },
    { selector: "2", expected: numbers },
    { selector: "Numbers", expected: numbers },
    { selector: "1", expected: numbers },
  ])("resolves $selector", ({ selector, expected }) => {
    const resolved = scope(request([selector]));
    expect(resolved.explicit).toEqual([expected]);
    expect(resolved.load).toEqual([expected]);
  });

  it("dedupes selectors and always returns pages in project order", () => {
    const resolved = scope(request(["about", "home", "about"]));
    expect(slugs(resolved.load)).toEqual(["home", "about"]);
    expect(slugs(resolved.explicit)).toEqual(["home", "about"]);
    expect(slugs(resolved.lookup)).toEqual(["home", "about"]);
  });

  it("rejects a shared display name with the matching slugs", () => {
    expectError(() => scope(request(["Posts"])), "page-name-ambiguous", ["blog", "news"]);
  });

  it("rejects an out-of-range index with no suggestions", () => {
    expectError(() => scope(request(["9"])), "page-index-out-of-range", []);
  });

  it("rejects an unknown selector with every slug", () => {
    expectError(() => scope(request(["nope"])), "page-not-found", ["home", "about", "1", "blog", "news", "empty"]);
  });

  it("rejects a project with no pages", () => {
    expectError(() => resolveScope([], request()), "no-pages", []);
    expectError(() => resolveScope([], request(["home"], ["*"])), "no-pages", []);
  });

  it("rejects a bad element selector in an otherwise valid request", () => {
    expectError(() => scope(request(["home"], ["*"])), "invalid-selector", []);
  });
});

describe("resolveScope: load, lookup and explicit sets", () => {
  it("defaults to the first page when nothing is selected", () => {
    const resolved = scope(request());
    expect(slugs(resolved.load)).toEqual(["home"]);
    expect(slugs(resolved.lookup)).toEqual(["home"]);
    expect(slugs(resolved.explicit)).toEqual(["home"]);
    expect(resolved.selectors).toEqual([]);
  });

  it("loads only the page named by a qualified selector", () => {
    const resolved = scope(request([], ["about#hero"]));
    expect(slugs(resolved.load)).toEqual(["about"]);
    expect(slugs(resolved.explicit)).toEqual(["about"]);
    expect(slugs(resolved.lookup)).toEqual(["home"]);
    expect(resolved.selectors).toEqual([{ raw: "about#hero", pageSlug: "about", elementId: "hero" }]);
  });

  it("adds the lookup page only when an unqualified selector exists", () => {
    const qualified = scope(request([], ["about#hero", "home#header"]));
    expect(slugs(qualified.load)).toEqual(["home", "about"]);

    const unqualified = scope(request([], ["about#hero", "header"]));
    expect(slugs(unqualified.load)).toEqual(["home", "about"]);
    expect(slugs(unqualified.lookup)).toEqual(["home"]);
    expect(slugs(unqualified.explicit)).toEqual(["about"]);

    const pageOnly = scope(request(["home"], ["about#hero"]));
    expect(slugs(pageOnly.load)).toEqual(["home", "about"]);
    expect(slugs(pageOnly.lookup)).toEqual(["home"]);
    expect(slugs(pageOnly.explicit)).toEqual(["home", "about"]);
  });

  it("parses element selectors in argv order", () => {
    const resolved = scope(request([], ["about#hero", "header"]));
    expect(resolved.selectors.map((selector) => selector.raw)).toEqual(["about#hero", "header"]);
  });
});

describe("planExport: contract intent examples", () => {
  it.each([
    {
      title: "--page home --page about exports both pages in full",
      req: request(["home", "about"]),
      expected: [
        { page: "home", keys: ["home#1", "home#4", "home#5"], basename: "home" },
        { page: "about", keys: ["about#1", "about#2"], basename: "about" },
      ],
    },
    {
      title: "one element narrows only its page",
      req: request(["home", "about"], ["home#header"]),
      expected: [
        { page: "home", keys: ["home#1"], basename: "home" },
        { page: "about", keys: ["about#1", "about#2"], basename: "about" },
      ],
    },
    {
      title: "a narrowed page and a full page split per element",
      req: request(["home", "about"], ["home#header"], "element"),
      expected: [
        { page: "home", keys: ["home#1"], basename: "home.header" },
        { page: "about", keys: ["about#1"], basename: "about.footer" },
        { page: "about", keys: ["about#2"], basename: "about.hero" },
      ],
    },
    {
      title: "qualified elements imply their pages",
      req: request([], ["home#header", "about#footer"]),
      expected: [
        { page: "home", keys: ["home#1"], basename: "home" },
        { page: "about", keys: ["about#1"], basename: "about" },
      ],
    },
    {
      title: "a wildcard covers every top-level element of its page",
      req: request([], ["home#*", "about#footer"], "element"),
      expected: [
        { page: "home", keys: ["home#1"], basename: "home.header" },
        { page: "home", keys: ["home#4"], basename: "home.element-1" },
        { page: "home", keys: ["home#5"], basename: "home.footer" },
        { page: "about", keys: ["about#1"], basename: "about.footer" },
      ],
    },
    {
      title: "unqualified ids narrow the page they resolve on",
      req: request(["home"], ["header", "footer"]),
      expected: [{ page: "home", keys: ["home#1", "home#5"], basename: "home" }],
    },
    {
      title: "unqualified ids split per element",
      req: request(["home"], ["header", "footer"], "element"),
      expected: [
        { page: "home", keys: ["home#1"], basename: "home.header" },
        { page: "home", keys: ["home#5"], basename: "home.footer" },
      ],
    },
  ])("$title", ({ req, expected }) => {
    expect(plan(req)).toEqual(expected);
  });

  it("exports only top-level keys for the default full page", () => {
    expect(plan(request())).toEqual([{ page: "home", keys: ["home#1", "home#4", "home#5"], basename: "home" }]);
  });
});

describe("planExport: unqualified lookup", () => {
  it("searches the first page when no --page is given", () => {
    expect(plan(request([], ["about#hero", "header"]))).toEqual([
      { page: "home", keys: ["home#1"], basename: "home" },
      { page: "about", keys: ["about#2"], basename: "about" },
    ]);
  });

  it("searches the --page pages even when a qualified selector names another page", () => {
    expect(plan(request(["home"], ["about#hero", "footer"]))).toEqual([
      { page: "home", keys: ["home#5"], basename: "home" },
      { page: "about", keys: ["about#2"], basename: "about" },
    ]);
  });

  it("does not need inventories of pages outside the load set", () => {
    const aboutOnly = new Map([[about.modulePath, aboutElements]]);
    expect(plan(request([], ["about#hero"]), pages, aboutOnly)).toEqual([
      { page: "about", keys: ["about#2"], basename: "about" },
    ]);
  });

  it("treats a missing inventory for a load page as a programming error", () => {
    let caught: unknown;
    try {
      planExport(scope(request(["home"])), new Map(), request(["home"]));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ExportSelectionError);
  });
});

describe("planExport: errors", () => {
  it("reports an unqualified id missing from the lookup page", () => {
    expectError(() => plan(request([], ["hero"])), "element-not-found", ["header", "title", "footer"]);
  });

  it("reports an id missing from the page selected with --page", () => {
    expectError(() => plan(request(["about"], ["title"])), "element-not-found", ["footer", "hero"]);
  });

  it("prefixes suggestions with the page when several pages were searched", () => {
    expectError(() => plan(request(["home", "about"], ["nope"])), "element-not-found", [
      "home#header",
      "home#title",
      "home#footer",
      "about#footer",
      "about#hero",
    ]);
  });

  it("reports a qualified id missing from its page", () => {
    expectError(() => plan(request([], ["home#nope"])), "element-not-found", ["header", "title", "footer"]);
  });

  it("reports an unqualified id found on several lookup pages", () => {
    expectError(() => plan(request(["home", "about"], ["footer"])), "element-ambiguous", [
      "home#footer",
      "about#footer",
    ]);
  });

  it("reports an id defined twice on one page", () => {
    expectError(() => plan(request(["blog"], ["dup"])), "element-duplicate", []);
  });

  it("appends suggestions to the message once", () => {
    const error = expectError(() => scope(request(["nope"])), "page-not-found", [
      "home",
      "about",
      "1",
      "blog",
      "news",
      "empty",
    ]);
    expect(error.message).toMatch(/ Try: home, about, 1, blog, news, empty$/);
  });

  it("rejects a display name used as an element qualifier", () => {
    expectError(() => scope(request([], ["Home#header"])), "unknown-page-slug", ["home#header"]);
    expectError(() => scope(request([], ["0#header"])), "unknown-page-slug", ["home#header"]);
  });

  it("reports an empty page selected with --page or a wildcard", () => {
    expectError(() => plan(request(["empty"])), "empty-page", []);
    expectError(() => plan(request([], ["empty#*"])), "empty-page", []);
  });

  it("caps suggestions at 20 entries", () => {
    const crowded = page(0, "crowded", "Crowded");
    const crowdedElements = Array.from({ length: 25 }, (_, n) => element(`crowded#${n}`, `id-${n}`, null, true));
    const error = expectError(
      () => plan(request(["crowded"], ["nope"]), [crowded], new Map([[crowded.modulePath, crowdedElements]])),
      "element-not-found",
      crowdedElements.slice(0, 20).map((candidate) => candidate.elementId!),
    );
    expect(error.suggestions).toHaveLength(20);
  });
});

describe("planExport: wildcard and nested selection", () => {
  it("dedupes a wildcard with an explicitly selected top-level id", () => {
    expect(plan(request([], ["home#*", "home#header"]))).toEqual([
      { page: "home", keys: ["home#1", "home#4", "home#5"], basename: "home" },
    ]);
  });

  it("drops a nested element under a selected ancestor per page", () => {
    expect(plan(request([], ["home#header", "home#title"]))).toEqual([
      { page: "home", keys: ["home#1"], basename: "home" },
    ]);
  });

  it("keeps an explicitly selected nested element in element split mode", () => {
    expect(plan(request([], ["home#header", "home#title"], "element"))).toEqual([
      { page: "home", keys: ["home#1"], basename: "home.header" },
      { page: "home", keys: ["home#2"], basename: "home.title" },
    ]);
  });

  it("treats a literal * id as an ordinary top-level element of the wildcard", () => {
    const withStar = [...homeElements, element("home#star", "*", null, true)];
    const pageInventories = new Map(inventories);
    pageInventories.set(home.modulePath, withStar);
    expect(plan(request([], ["home#*"]), pages, pageInventories)).toEqual([
      { page: "home", keys: ["home#1", "home#4", "home#5", "home#star"], basename: "home" },
    ]);
    expectError(() => plan(request([], ["home#missing"]), pages, pageInventories), "element-not-found", [
      "header",
      "title",
      "footer",
    ]);
  });
});

describe("planExport: basenames", () => {
  it("uses name for a single unit and a prefix otherwise", () => {
    expect(plan(request(["home"], [], "page", "shot"))).toEqual([
      { page: "home", keys: ["home#1", "home#4", "home#5"], basename: "shot" },
    ]);
    expect(plan(request(["home", "about"], [], "page", "shot"))).toEqual([
      { page: "home", keys: ["home#1", "home#4", "home#5"], basename: "shot-home" },
      { page: "about", keys: ["about#1", "about#2"], basename: "shot-about" },
    ]);
  });

  it("sanitizes each dot-separated segment and an empty segment becomes _", () => {
    const p = page(0, "p", "P");
    const pElements = [element("p#1", "a/b c", null, true)];
    expect(plan(request([], ["p#*"], "element"), [p], new Map([[p.modulePath, pElements]]))).toEqual([
      { page: "p", keys: ["p#1"], basename: "p.a-b-c" },
    ]);

    const spaced = page(0, "my page", "Mine");
    const spacedElements = [element("my page#1", "one", null, true)];
    expect(plan(request(["my page"]), [spaced], new Map([[spaced.modulePath, spacedElements]]))).toEqual([
      { page: "my page", keys: ["my page#1"], basename: "my-page" },
    ]);
  });

  it("numbers case-insensitive collisions in unit order", () => {
    const p = page(0, "p", "P");
    const pElements = [element("p#1", "A", null, true), element("p#2", "a", null, true)];
    expect(plan(request([], ["p#*"], "element"), [p], new Map([[p.modulePath, pElements]]))).toEqual([
      { page: "p", keys: ["p#1"], basename: "p.A" },
      { page: "p", keys: ["p#2"], basename: "p.a-2" },
    ]);
  });

  it("suffixes page basenames that collide case-insensitively", () => {
    const lower = page(0, "a", "Lower");
    const upper = page(1, "A", "Upper");
    const dashed = page(2, "a-2", "Dashed");
    const pageInventories = new Map<string, ExportElement[]>();
    for (const candidate of [lower, upper, dashed]) {
      pageInventories.set(candidate.modulePath, [element(`${candidate.slug}#1`, "x", null, true)]);
    }
    const basenames = plan(request(["a", "A", "a-2"]), [lower, upper, dashed], pageInventories).map(
      (unit) => unit.basename,
    );
    expect(basenames).toEqual(["a", "A-2", "a-2-2"]);
  });

  it("suffixes a collision introduced by sanitization", () => {
    const p = page(0, "p", "P");
    const pElements = [element("p#1", "x y", null, true), element("p#2", "x-y", null, true)];
    expect(plan(request([], ["p#*"], "element"), [p], new Map([[p.modulePath, pElements]]))).toEqual([
      { page: "p", keys: ["p#1"], basename: "p.x-y" },
      { page: "p", keys: ["p#2"], basename: "p.x-y-2" },
    ]);
  });
});

describe("resolveScope: numeric display name precedence", () => {
  it("prefers a display name over an index", () => {
    const zero = page(3, "zero", "0");
    const project = [home, about, blog, zero];
    const resolved = scope(request(["0"]), project);
    expect(resolved.explicit).toEqual([zero]);
    expect(slugs(scope(request(["3"]), project).explicit)).toEqual(["zero"]);
  });
});
