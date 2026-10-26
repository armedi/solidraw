/**
 * Shape of `pages/_meta.ts` default export (optional page ordering and future keys).
 * The app-facing copy lives on the `solidraw` package (`import type { PagesMeta } from "solidraw"`).
 * Keep the two declarations identical.
 */
export type PagesMeta = {
  /** Page slugs (file/folder names), not display titles from `export const name`. */
  order?: string[];
};
