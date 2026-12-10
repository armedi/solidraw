# create-solidraw

Scaffold a new [SoliDraw](https://github.com/armedi/solidraw) project: SolidJS JSX edited visually on a tldraw canvas. The template ships inside this package, so nothing is downloaded except your dependencies at install time.

## Usage

```bash
npm create solidraw@latest                              # asks for a directory (default: .solidraw)
npm create solidraw@latest my-drawing -- --immediate    # scaffold, install, and start the editor
npm create solidraw@latest -- --scratch --no-interactive --no-immediate  # initialize ~/.solidraw/scratchpad
pnpm create solidraw my-drawing --immediate
npx create-solidraw@latest my-drawing --no-interactive --no-immediate
```

With `npm create`, put flags after `--`. Otherwise npm swallows them.

The default `.solidraw/` directory uses `solidraw-canvas` as its private npm package name. `--scratch` scaffolds the fixed global scratchpad at `~/.solidraw/scratchpad` with the package name `solidraw-scratchpad`; it cannot be combined with `[dir]`.

## What you get

```text
my-drawing/
  package.json          # dependencies: solid-js; devDependencies: solidraw, typescript
  tsconfig.json         # jsxImportSource: solidraw
  solidraw-env.d.ts     # /// <reference types="solidraw/jsx" />
  .gitignore
  pages/
    index.tsx           # an 800×600 frame with "Hello SoliDraw"
```

Scripts: `dev` (`solidraw open`), `export` (`solidraw export`), `typecheck` (`tsc --noEmit`).

## Options

| Flag | Meaning |
|------|---------|
| `[dir]` | Target directory (default `.solidraw`; `.` for the current directory) |
| `--scratch` | Scaffold the global scratchpad at `~/.solidraw/scratchpad` (package name `solidraw-scratchpad`); cannot be combined with `[dir]` |
| `--overwrite` / `--no-overwrite` | Empty a non-empty target (keeps `.git`) / exit with an error |
| `--immediate` / `--no-immediate` | Install and start `dev` right away / only print the next steps |
| `-i, --interactive` / `--no-interactive` | Force prompts on / off (default: on when stdin is a TTY and `CI` is unset) |
| `-h, --help` | Help |
| `-v, --version` | Version |

When you pass two opposite flags, the last one wins. The package manager that launched the command (npm, pnpm, yarn, bun, deno) is used for install and for the printed next steps.

Inside an existing repository, scaffold into a **subdirectory**. Don't use `.`, because it would replace the parent project's `package.json`.

## Requirements

Node.js `>= 22.12.0`.

## License

[MIT](./LICENSE) © Armedi

Generated projects depend on `solidraw`, which uses [tldraw](https://github.com/tldraw/tldraw) under the separate [tldraw license](https://github.com/tldraw/tldraw/blob/main/LICENSE.md). See the [`solidraw` README](https://www.npmjs.com/package/solidraw#license).
