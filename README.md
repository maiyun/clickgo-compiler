# ClickGo Compiler

<p align="center">
    <a href="https://github.com/maiyun/clickgo-compiler/blob/master/LICENSE">
        <img alt="License" src="https://img.shields.io/github/license/maiyun/clickgo-compiler?color=blue" />
    </a>
    <a href="https://www.npmjs.com/package/clickgo-compiler">
        <img alt="NPM stable version" src="https://img.shields.io/npm/v/clickgo-compiler?color=brightgreen&logo=npm" />
    </a>
    <a href="https://github.com/maiyun/clickgo-compiler/releases">
        <img alt="GitHub releases" src="https://img.shields.io/github/v/release/maiyun/clickgo-compiler?color=brightgreen&logo=github" />
    </a>
    <a href="https://github.com/maiyun/clickgo-compiler/issues">
        <img alt="GitHub issues" src="https://img.shields.io/github/issues/maiyun/clickgo-compiler?color=blue&logo=github" />
    </a>
</p>

Compile ClickGo applications, themes, controls, and native packages.

## Languages

[简体中文](doc/README.sc.md) | [繁體中文](doc/README.tc.md) | [日本語](doc/README.ja.md) | [한국어](doc/README.ko.md)

## Installation

You can install it directly through the npm command.

```sh
$ npm i clickgo-compiler -g
```

## Usage

After installation, use the command `clickgo` directly in the current directory. For example:

```sh
$ clickgo --app app
```

## Compile Application

Use the `--app` or `-a` parameter to compile a directory into a cga ClickGo application file. For example:

```sh
$ clickgo --app folder
```

You can specify an icon file for the application using the `--icon` or `-i` parameter. For example:

```sh
$ clickgo --app folder --icon icon.png
```

The cga file will be generated in the parent folder of the corresponding folder. In the above example, it will be generated in the parent folder of "folder".

You can specify the save path for the compiled file using the `--save` or `-s` parameter (do not include an extension or a path ending with /). For example:

```sh
$ clickgo --app folder --save app
$ clickgo --app folder --save build/
```

## Compile Theme

Use the `--theme` or `-t` parameter to compile a directory into a cgt ClickGo theme file. For example:

```sh
$ clickgo --theme light
```

The cgt file will be generated in the parent folder of the corresponding folder. In the above example, it will be generated in the parent folder of "light".

You can specify the save path for the compiled file using the `--save` or `-s` parameter (do not include an extension or a path ending with /). For example:

```sh
$ clickgo --theme light --save theme
$ clickgo --theme light --save build/
```

## Compile Control

Use the `--control` or `-c` parameter to compile a directory into a cgc ClickGo control file. For example:

```sh
$ clickgo -c control/button
```

The cgc file will be generated in the parent folder of the corresponding folder. In the above example, it will be generated in the "control" folder.

You can specify the save path for the compiled file using the `--save` or `-s` parameter (do not include an extension or a path ending with /). For example:

```sh
$ clickgo --save common --theme button checkbox
$ clickgo --save build/ --theme button
```

## Initialize a New Native Project

Use `--init` to scaffold a ready-to-run ClickGo desktop project directory:

```sh
# Zero-Rust ClickGo desktop app (app/, web/manifest.json, icons/)
$ clickgo --init my-app

# Custom Rust desktop app (adds Cargo.toml, build.rs, tauri.conf.json, src/main.rs, icons/icon.ico)
$ clickgo --init my-app --rust
```

## Build Native Desktop Packages

Use `--native` or `-n` to package a ClickGo desktop application powered by **ClickGo Native**:

- **Zero-Rust mode** (projects with `manifest.json` and `app/` or `web/app.cga`): automatically compiles `app/` into `app.cga`, downloads and caches the prebuilt `clickgo-native-shell` binary for the target platform, converts a single PNG icon into `.ico` / `.icns` / Linux desktop icons, and builds ready-to-distribute packages (`.deb`, `.tar.gz`, `.AppImage`, optional `.flatpak`, `.zip`, NSIS `.exe`, `.app`, `.dmg`).
- **Custom Rust mode** (projects containing `Cargo.toml` or `src-tauri/Cargo.toml`): compiles `app/` into `web/app.cga`, then builds the Rust host via `cargo build --release` (or `cargo tauri build` with `--tauri`) and bundles the requested formats.

```sh
# Package current directory for the host platform (or both x64 + arm64 / all 6 targets)
$ clickgo --native
$ clickgo --native . --arch all
$ clickgo --native . --platform all --arch all

# Cross-package zero-Rust apps into specific platforms and formats
$ clickgo --native --platform linux --format deb,tar.gz
$ clickgo --native --platform linux --format flatpak
$ clickgo --native --platform win --format zip,nsis
$ clickgo --native --platform mac --arch arm64 --format dmg,zip

# Use a download mirror or a locally built universal shell binary
$ clickgo --native --mirror cn
$ clickgo --native --shell ./clickgo-native-shell
```

### Manifest Build Options & Icons

Add an optional `build` block to `manifest.json` (a single square PNG of 512×512 or 1024×1024 is automatically converted for all platforms and bundled into `web/icon.png` for runtime window/tray icons):

```json
{
    "id": "net.example.myapp",
    "name": "My ClickGo App",
    "version": "1.0.0",
    "clickgo": {
        "version": "10.0.0"
    },
    "build": {
        "outDir": "release",
        "icon": "./icon.png",
        "shellVersion": "x.x.x",
        "description": "My ClickGo desktop application",
        "author": "Author <dev@example.com>",
        "categories": ["Utility"],
        "targets": {
            "linux": ["deb", "tar.gz", "appimage"],
            "win": ["zip", "nsis"],
            "mac": ["dmg", "zip"]
        }
    }
}
```

## Run Native Desktop App

Use `--run` or `-r` to run a desktop project directory, a `web/` directory with `manifest.json`, or a standalone `.cga` file directly without manual packaging:

```sh
$ clickgo --run .
$ clickgo --run ./app.cga
$ clickgo --run ./web --mirror cn
```

The prebuilt `clickgo-native-shell` runtime and optional user-level packagers (`appimagetool` on Linux, portable NSIS 3 on Windows) are cached automatically in the current user's cache directory (with SHA-256 verification and `--mirror cn` support), so a global installation of ClickGo Compiler requires no write access to global `node_modules`. Windows `.exe` icon/version patching (`resedit`) is bundled directly in dependencies.

## Generate Update Feed (`--feed`)

Use `--feed` to scan a release artifacts directory, compute SHA-256 checksums, and generate `latest.json` and `SHA256SUMS.txt` for GitHub Releases, S3, OSS, or any static CDN:

```sh
# 1. Full desktop release (collect artifacts from each target OS into ./release first)
$ clickgo --feed ./release --base-url https://cdn.example.com/myapp/v1.0.0

# 2. Frontend .cga hot-update patch (keeps existing desktop version & platforms in latest.json, updates only cga)
$ clickgo --feed ./release --cga ./web/app.cga --base-url https://cdn.example.com/myapp/cga
```

## Environment Diagnostics (`--doctor`)

Use `--doctor` or `-d` to check toolchain readiness for both **Zero-Rust Shell Mode** and **Custom Rust Mode** and get copy-pasteable idempotent install commands for any missing OS-level build dependencies (custom Rust builds also run this preflight check automatically before invoking `cargo`):

```sh
$ clickgo --doctor
$ clickgo --doctor --platform linux --format deb,appimage --mirror cn
$ clickgo --doctor --platform win --format zip,nsis --tauri --mirror cn
```

## License

This library is published under [Apache-2.0](./LICENSE) license.
