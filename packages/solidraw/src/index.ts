/**
 * Shape of `pages/_meta.ts` default export.
 * Type-only: importing this from `solidraw` does not load Vite or the editor.
 * Keep in sync with `vite-plugin-solidraw`'s `PagesMeta`.
 */
export type PagesMeta = {
  /** Page slugs (file or folder names), not display titles from `export const name`. */
  order?: string[];
};
