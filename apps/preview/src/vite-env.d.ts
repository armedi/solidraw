/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SOLIDRAW_SCENE_HMR_URL?: string;
  readonly VITE_SOLIDRAW_PROJECT_ROOT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
