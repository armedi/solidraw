//! `solidraw init`: scaffold a minimal v2 project or the scratchpad.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use anyhow::{Context, anyhow};
use serde_json::json;

use crate::{
    cli::InitArgs,
    error::{AppError, AppResult},
    project::scratch_dir,
};

const STARTER_PAGE: &str = r#"export const name = "Overview";

export default function Page() {
  return (
    <frame id="system" title="Overview" pad={32} gap={24}>
      <row id="layers" gap={96} align="center">
        <box id="client" fill="blue">
          <text>Client</text>
        </box>
        <col id="services" gap={12}>
          <box id="api">
            <text>API</text>
          </box>
          <box id="worker">
            <text>Worker</text>
          </box>
        </col>
        <box id="db" shape="cylinder">
          <text>Database</text>
        </box>
      </row>
      <arrow from="client" to="api" label="request" />
      <arrow from="worker" to="db" label="query" />
    </frame>
  );
}
"#;

const TSCONFIG: &str = r#"{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "preserve",
    "jsxImportSource": "solidraw",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": [],
    "paths": {
      "solidraw": ["./solidraw-jsx.d.ts"],
      "solidraw/jsx-runtime": ["./solidraw-jsx.d.ts"]
    }
  },
  "include": ["pages", "solidraw-jsx.d.ts"]
}
"#;

pub fn run_init(args: &InitArgs) -> AppResult<i32> {
    let cwd = std::env::current_dir()?;
    let target = if args.scratch {
        scratch_dir()?
    } else {
        let dir = args
            .dir
            .clone()
            .unwrap_or_else(|| PathBuf::from(".solidraw"));
        if dir.is_absolute() {
            dir
        } else {
            cwd.join(dir)
        }
    };

    let targets = [
        target.join("package.json"),
        target.join("tsconfig.json"),
        target.join("solidraw-jsx.d.ts"),
        target.join("pages").join("index.tsx"),
    ];
    let existing: Vec<&Path> = targets
        .iter()
        .map(PathBuf::as_path)
        .filter(|path| path.exists())
        .collect();
    if !existing.is_empty() {
        let listed: Vec<String> = existing
            .iter()
            .map(|path| path.display().to_string())
            .collect();
        return Err(AppError::runtime(anyhow!(
            "directory {} is already initialized or contains scaffold files ({}); refusing to overwrite",
            target.display(),
            listed.join(", ")
        )));
    }
    if target.exists() && !target.is_dir() {
        return Err(AppError::runtime(anyhow!(
            "{} exists and is not a directory",
            target.display()
        )));
    }

    fs::create_dir_all(target.join("pages"))
        .with_context(|| format!("cannot create {}", target.display()))?;

    let package_name = if args.scratch {
        "solidraw-scratchpad".to_owned()
    } else {
        package_name_for(&target, &cwd)
    };
    let package = json!({
        "name": package_name,
        "private": true,
        "version": "0.0.0",
        "type": "module",
        "scripts": {
            "dev": "solidraw open",
            "check": "solidraw check",
            "export": "solidraw export"
        },
        "dependencies": {
            "solid-js": "^2.0.3",
            "@solidjs/universal": "^2.0.3"
        },
        "devDependencies": {
            "typescript": "^5.9.3"
        }
    });
    let package_json = format!(
        "{}\n",
        serde_json::to_string_pretty(&package)
            .map_err(|error| AppError::runtime(anyhow!(error)))?
    );

    write_new(&targets[0], &package_json)?;
    write_new(&targets[1], TSCONFIG)?;
    write_new(&targets[2], solidraw_core::jsx_dts())?;
    write_new(&targets[3], STARTER_PAGE)?;

    println!("Scaffolded SoliDraw project in {}", target.display());
    println!("  package.json");
    println!("  tsconfig.json");
    println!("  solidraw-jsx.d.ts");
    println!("  pages/index.tsx");
    println!(
        "Next: install the JavaScript dependencies (npm install in {})",
        target.display()
    );
    Ok(0)
}

fn write_new(path: &Path, contents: &str) -> AppResult<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("cannot create {}", path.display()))?;
    file.write_all(contents.as_bytes())
        .with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

fn package_name_for(target: &Path, cwd: &Path) -> String {
    let raw = target
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .or_else(|| cwd.file_name().and_then(|name| name.to_str()))
        .unwrap_or("solidraw-project");
    let mut name = String::new();
    for character in raw.to_ascii_lowercase().chars() {
        if character.is_ascii_lowercase()
            || character.is_ascii_digit()
            || character == '-'
            || character == '_'
            || character == '.'
        {
            name.push(character);
        } else {
            name.push('-');
        }
    }
    let trimmed = name.trim_start_matches(['.', '_', '-']).to_owned();
    if trimmed.is_empty() {
        "solidraw-project".to_owned()
    } else {
        trimmed
    }
}
