# Vendored Pele

`pele-1.13.0.global.js` is the self-contained browser/global bundle from
`pele@1.13.0` (https://github.com/obsidianmd/pele), pinned byte-for-byte from npm
and embedded by `solidraw-js` with `include_str!`.

- Version: 1.13.0
- License: MIT (see `pele-1.13.0.LICENSE.txt`)
- Runtime dependencies: none
- Expected task usage: `solidraw-js` evaluates the bundle in its own lazy
  QuickJS context; user scenes never import or install `pele`.
