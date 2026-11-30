import { readFileSync, writeFileSync } from "node:fs";

export const root = new URL("../", import.meta.url);
const packageNames = ["solidraw", "vite-plugin-solidraw", "create-solidraw"];
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function readPackages() {
  return packageNames.map((name) => {
    const file = new URL(`packages/${name}/package.json`, root);
    const original = readFileSync(file, "utf8");
    return { name, file, original, manifest: JSON.parse(original) };
  });
}

export function resolveVersion(packages, requestedVersion) {
  const version = requestedVersion ?? packages[0].manifest.version;
  if (!stableVersion.test(version)) {
    throw new Error("Expected a version in MAJOR.MINOR.PATCH form.");
  }
  if (requestedVersion === undefined && packages.some(({ manifest }) => manifest.version !== version)) {
    throw new Error("Package versions differ. Set all release package manifests to the same version before continuing.");
  }
  return version;
}

export function writePackageVersions(packages, version) {
  const written = [];
  const restore = () => {
    for (const { file, original } of written) {
      writeFileSync(file, original);
    }
  };

  try {
    for (const pkg of packages) {
      if (pkg.manifest.version === version) continue;
      writeFileSync(pkg.file, JSON.stringify({ ...pkg.manifest, version }, null, 2) + "\n");
      written.push(pkg);
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}
