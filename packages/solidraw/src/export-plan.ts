/**
 * Pure selection and output planning for `solidraw export` (contract rules 1-8).
 *
 * No I/O: the caller loads and inventories exactly `scope.load`, then hands the
 * inventories back here keyed by module path.
 */

export type PageInfo = { index: number; slug: string; name: string; modulePath: string };

export type ExportElement = {
  key: string;
  elementId: string | null;
  parentKey: string | null;
  topLevel: boolean;
  type: string;
};

/** `elementId` is `"*"` only when `pageSlug` is set: the bare wildcard is invalid. */
export type ElementSelector = { raw: string; pageSlug: string | null; elementId: string };

export type SelectionErrorCode =
  | "no-pages"
  | "invalid-selector"
  | "page-not-found"
  | "page-name-ambiguous"
  | "page-index-out-of-range"
  | "unknown-page-slug"
  | "element-not-found"
  | "element-ambiguous"
  | "element-duplicate"
  | "empty-page";

export type ExportRequest = {
  pages: string[];
  elements: string[];
  split: "page" | "element";
  name?: string;
};

export type ExportScope = {
  /** Rule 3 load set, project order: the only pages the caller loads. */
  load: PageInfo[];
  /** Rule 3 lookup pages for unqualified ids. */
  lookup: PageInfo[];
  /** `--page` pages, qualified pages, or the first page when nothing was selected. */
  explicit: PageInfo[];
  /** Parsed element selectors, argv order. */
  selectors: ElementSelector[];
};

export type ExportUnit = { page: PageInfo; keys: string[]; basename: string };

const MAX_SUGGESTIONS = 20;

export class ExportSelectionError extends Error {
  readonly code: SelectionErrorCode;
  readonly suggestions: string[];

  constructor(code: SelectionErrorCode, message: string, suggestions: string[] = []) {
    const kept = suggestions.slice(0, MAX_SUGGESTIONS);
    super(kept.length > 0 ? `${message} Try: ${kept.join(", ")}` : message);
    this.name = "ExportSelectionError";
    this.code = code;
    this.suggestions = kept;
  }
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function invalidSelector(raw: string, reason: string): ExportSelectionError {
  return new ExportSelectionError("invalid-selector", `invalid element selector ${quote(raw)}: ${reason}`);
}

/** Rule 2: `id`, `page-slug#id`, or `page-slug#*`, split at the first `#`. */
export function parseElementSelector(raw: string): ElementSelector {
  const hash = raw.indexOf("#");
  if (hash === -1) {
    if (raw === "*") throw invalidSelector(raw, 'a bare "*" is not allowed; qualify it with a page slug');
    if (raw === "") throw invalidSelector(raw, "the element id is empty");
    return { raw, pageSlug: null, elementId: raw };
  }
  const pageSlug = raw.slice(0, hash);
  const elementId = raw.slice(hash + 1);
  if (pageSlug === "") throw invalidSelector(raw, 'the page slug before "#" is empty');
  if (elementId === "") throw invalidSelector(raw, 'the element id after "#" is empty');
  return { raw, pageSlug, elementId };
}

/** Rule 2: resolve one page by exact slug, then exact display name, then zero-based index. */
export function resolvePageSelector(raw: string, pages: PageInfo[]): PageInfo {
  const slugMatch = pages.find((page) => page.slug === raw);
  if (slugMatch) return slugMatch;

  const nameMatches = pages.filter((page) => page.name === raw);
  if (nameMatches.length > 1) {
    throw new ExportSelectionError(
      "page-name-ambiguous",
      `page name ${quote(raw)} is shared by ${nameMatches.length} pages`,
      nameMatches.map((page) => page.slug),
    );
  }
  if (nameMatches.length === 1) return nameMatches[0]!;

  if (/^\d+$/.test(raw)) {
    const page = pages[Number(raw)];
    if (!page) {
      throw new ExportSelectionError(
        "page-index-out-of-range",
        `page index ${quote(raw)} is out of range; valid indexes are 0..${pages.length - 1}`,
      );
    }
    return page;
  }

  throw new ExportSelectionError(
    "page-not-found",
    `page ${quote(raw)} not found`,
    pages.map((page) => page.slug),
  );
}

function resolvePageSelectors(rawSelectors: string[], pages: PageInfo[]): PageInfo[] {
  const selected = new Set<string>();
  for (const raw of rawSelectors) selected.add(resolvePageSelector(raw, pages).modulePath);
  return pages.filter((page) => selected.has(page.modulePath));
}

function unknownPageSlug(selector: ElementSelector, pages: PageInfo[]): ExportSelectionError {
  const qualifier = selector.pageSlug!;
  const nameMatches = pages.filter((page) => page.name === qualifier);
  let suggestions: string[];
  if (nameMatches.length > 0) {
    suggestions = nameMatches.map((page) => `${page.slug}#${selector.elementId}`);
  } else if (/^\d+$/.test(qualifier) && pages[Number(qualifier)]) {
    suggestions = [`${pages[Number(qualifier)]!.slug}#${selector.elementId}`];
  } else {
    suggestions = pages.map((page) => page.slug);
  }
  return new ExportSelectionError(
    "unknown-page-slug",
    `unknown page slug ${quote(qualifier)} in element selector ${quote(selector.raw)}; element qualifiers are page slugs`,
    suggestions,
  );
}

/** Rules 1-3: page and qualifier resolution, plus the load, lookup and explicit sets. */
export function resolveScope(pages: PageInfo[], request: ExportRequest): ExportScope {
  if (pages.length === 0) throw new ExportSelectionError("no-pages", "no pages found in the project");

  const selectors = request.elements.map(parseElementSelector);
  const selectedPages = resolvePageSelectors(request.pages, pages);

  const explicitPaths = new Set<string>();
  for (const page of selectedPages) explicitPaths.add(page.modulePath);
  for (const selector of selectors) {
    if (selector.pageSlug === null) continue;
    const page = pages.find((candidate) => candidate.slug === selector.pageSlug);
    if (!page) throw unknownPageSlug(selector, pages);
    explicitPaths.add(page.modulePath);
  }
  if (request.pages.length === 0 && request.elements.length === 0) {
    explicitPaths.add(pages[0]!.modulePath);
  }

  const lookup = selectedPages.length > 0 ? selectedPages : [pages[0]!];

  const loadPaths = new Set(explicitPaths);
  if (selectors.some((selector) => selector.pageSlug === null)) {
    for (const page of lookup) loadPaths.add(page.modulePath);
  }

  return {
    load: pages.filter((page) => loadPaths.has(page.modulePath)),
    lookup,
    explicit: pages.filter((page) => explicitPaths.has(page.modulePath)),
    selectors,
  };
}

function elementDuplicate(id: string, page: PageInfo, count: number): ExportSelectionError {
  return new ExportSelectionError(
    "element-duplicate",
    `element id ${quote(id)} is defined ${count} times on page ${quote(page.slug)}`,
  );
}

function elementNotFound(
  id: string,
  searched: PageInfo[],
  inventories: ReadonlyMap<string, ExportElement[]>,
): ExportSelectionError {
  const message =
    searched.length === 1
      ? `element ${quote(id)} not found on page ${quote(searched[0]!.slug)}`
      : `element ${quote(id)} not found on pages ${searched.map((page) => quote(page.slug)).join(", ")}`;
  const prefixed = searched.length > 1;
  const seen = new Set<string>();
  const suggestions: string[] = [];
  for (const page of searched) {
    for (const element of inventories.get(page.modulePath) ?? []) {
      if (element.elementId === null || element.elementId === "*") continue;
      const suggestion = prefixed ? `${page.slug}#${element.elementId}` : element.elementId;
      if (seen.has(suggestion)) continue;
      seen.add(suggestion);
      suggestions.push(suggestion);
    }
  }
  return new ExportSelectionError("element-not-found", message, suggestions);
}

function hasSelectedAncestor(
  element: ExportElement,
  keys: ReadonlySet<string>,
  byKey: ReadonlyMap<string, ExportElement>,
): boolean {
  let parentKey = element.parentKey;
  while (parentKey !== null) {
    if (keys.has(parentKey)) return true;
    parentKey = byKey.get(parentKey)?.parentKey ?? null;
  }
  return false;
}

function sanitizeSegment(segment: string): string {
  const cleaned = segment.replace(/[^A-Za-z0-9_-]/g, "-");
  return cleaned === "" ? "_" : cleaned;
}

function sanitizeBasename(value: string): string {
  return value.split(".").map(sanitizeSegment).join(".");
}

type PlannedUnit = { page: PageInfo; keys: string[]; base: string };

/** Rules 4-7: resolve every element selector, then emit output units in project then inventory order. */
export function planExport(
  scope: ExportScope,
  inventories: ReadonlyMap<string, ExportElement[]>,
  request: ExportRequest,
): ExportUnit[] {
  const inventoryOf = (page: PageInfo): ExportElement[] => {
    const inventory = inventories.get(page.modulePath);
    if (!inventory) throw new Error(`no element inventory for page ${quote(page.slug)} (${page.modulePath})`);
    return inventory;
  };
  for (const page of scope.load) inventoryOf(page);

  const pagesBySlug = new Map(scope.load.map((page) => [page.slug, page]));
  const selections = new Map<string, Set<string>>();
  const narrowed = new Set<string>();
  const resolvedUnqualified = new Set<string>();

  const keysFor = (page: PageInfo): Set<string> => {
    let keys = selections.get(page.modulePath);
    if (!keys) {
      keys = new Set();
      selections.set(page.modulePath, keys);
    }
    return keys;
  };

  const select = (page: PageInfo, key: string): void => {
    narrowed.add(page.modulePath);
    keysFor(page).add(key);
  };

  const selectTopLevel = (page: PageInfo): void => {
    narrowed.add(page.modulePath);
    const keys = keysFor(page);
    for (const element of inventoryOf(page)) if (element.topLevel) keys.add(element.key);
  };

  const matchOnPage = (page: PageInfo, id: string): ExportElement => {
    const hits = inventoryOf(page).filter((element) => element.elementId === id);
    if (hits.length === 0) throw elementNotFound(id, [page], inventories);
    if (hits.length > 1) throw elementDuplicate(id, page, hits.length);
    return hits[0]!;
  };

  const unqualified: ElementSelector[] = [];
  for (const selector of scope.selectors) {
    if (selector.pageSlug === null) {
      unqualified.push(selector);
      continue;
    }
    const page = pagesBySlug.get(selector.pageSlug);
    if (!page) throw new Error(`selector ${quote(selector.raw)} names a page outside the loaded scope`);
    if (selector.elementId === "*") selectTopLevel(page);
    else select(page, matchOnPage(page, selector.elementId).key);
  }

  for (const selector of unqualified) {
    const matches: Array<{ page: PageInfo; key: string }> = [];
    for (const page of scope.lookup) {
      const hits = inventoryOf(page).filter((element) => element.elementId === selector.elementId);
      if (hits.length > 1) throw elementDuplicate(selector.elementId, page, hits.length);
      if (hits.length === 1) matches.push({ page, key: hits[0]!.key });
    }
    if (matches.length === 0) throw elementNotFound(selector.elementId, scope.lookup, inventories);
    if (matches.length > 1) {
      throw new ExportSelectionError(
        "element-ambiguous",
        `element ${quote(selector.elementId)} is defined on ${matches.length} pages`,
        matches.map((match) => `${match.page.slug}#${selector.elementId}`),
      );
    }
    select(matches[0]!.page, matches[0]!.key);
    resolvedUnqualified.add(matches[0]!.page.modulePath);
  }

  const outputPaths = new Set(resolvedUnqualified);
  for (const page of scope.explicit) outputPaths.add(page.modulePath);
  const outputPages = scope.load.filter((page) => outputPaths.has(page.modulePath));

  const planned: PlannedUnit[] = [];
  for (const page of outputPages) {
    const inventory = inventoryOf(page);
    const keys = narrowed.has(page.modulePath)
      ? selections.get(page.modulePath) ?? new Set<string>()
      : new Set(inventory.filter((element) => element.topLevel).map((element) => element.key));
    if (keys.size === 0) {
      throw new ExportSelectionError("empty-page", `page ${quote(page.slug)} has no elements to export`);
    }

    if (request.split === "page") {
      const byKey = new Map(inventory.map((element) => [element.key, element]));
      const keysOut = inventory
        .filter((element) => keys.has(element.key) && !hasSelectedAncestor(element, keys, byKey))
        .map((element) => element.key);
      planned.push({ page, keys: keysOut, base: sanitizeBasename(page.slug) });
      continue;
    }

    const topLevel = inventory.filter((element) => element.topLevel);
    for (const element of inventory) {
      if (!keys.has(element.key)) continue;
      const label = element.elementId ?? `element-${topLevel.indexOf(element)}`;
      planned.push({ page, keys: [element.key], base: sanitizeBasename(`${page.slug}.${label}`) });
    }
  }

  const used = new Set<string>();
  return planned.map((unit) => {
    const preferred =
      request.name === undefined
        ? unit.base
        : planned.length === 1
          ? request.name
          : `${request.name}-${unit.base}`;
    let basename = preferred;
    for (let n = 2; used.has(basename.toLowerCase()); n++) basename = `${preferred}-${n}`;
    used.add(basename.toLowerCase());
    return { page: unit.page, keys: unit.keys, basename };
  });
}
