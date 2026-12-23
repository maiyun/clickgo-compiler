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

编译 ClickGo 的应用、主题、控件、启动文件和 native 包。

## 语言

[English](../README.md) | [繁體中文](README.tc.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

## 安装

你可以直接通过 npm 命令进行安装。

```sh
$ npm i clickgo-compiler -g
```

## 使用

安装后，直接在当前目录使用命令 `clickgo` 即可，例如执行以下命令：

```sh
$ clickgo --app app
```

## 编译应用

使用 `--app` 或 `-a` 参数将某个目录编译为 cga ClickGo 应用文件，例如：

```sh
$ clickgo --app folder
```

携带 `--icon` 或 `-i` 参数可以指定应用的图标文件，例如：

```sh
$ clickgo --app folder --icon icon.png
```

cga 文件会生成在对应文件夹的父文件夹下，如上述例子会生成在 folder 的父文件夹下。

携带 `--save` 或 `-s` 参数可以指定编译后的文件保存的路径（不要带扩展名或以 / 结尾的路径），例如：

```sh
$ clickgo --app folder --save app
$ clickgo --app folder --save build/
```

## 编译主题

使用 `--theme` 或 `-t` 参数将某个目录编译为 cgt ClickGo 主题文件，例如：

```sh
$ clickgo --theme light
```

cgt 文件会生成在对应文件夹的父文件夹下，如上述例子会生成在 light 的父文件夹下。

携带 `--save` 或 `-s` 参数可以指定编译后的文件保存的路径（不要带扩展名或以 / 结尾的路径），例如：

```sh
$ clickgo --theme light --save theme
$ clickgo --theme light --save build/
```

## 编译控件

使用 `--control` 或 `-c` 参数将某个目录编译为 cgc ClickGo 控件文件，例如：

```sh
$ clickgo -c control/button
```

cgc 文件会生成在对应文件夹的父文件夹下，如上述例子会生成在 control 文件夹下。

携带 `--save` 或 `-s` 参数可以指定编译后的文件保存的路径（不要带扩展名或以 / 结尾的路径），例如：

```sh
$ clickgo --save common --theme button checkbox
$ clickgo --save build/ --theme button
```

## 初始化桌面项目

使用 `--init` 可直接创建标准的 ClickGo 桌面应用项目结构：

```sh
# 免 Rust 标准桌面项目（app/、web/manifest.json、icons/）
$ clickgo --init my-app

# 自定义 Rust 桌面项目（额外生成 Cargo.toml、build.rs、tauri.conf.json、src/main.rs、icons/icon.ico）
$ clickgo --init my-app --rust
```

## 打包 native 桌面应用

使用 `--native` 或 `-n` 参数基于 **ClickGo Native** 打包桌面安装包：

- **免 Rust 通用壳模式**（项目包含 `manifest.json` 与 `app/` 或 `web/app.cga`）：自动将 `app/` 编译为 `app.cga`，下载并缓存目标平台的预编译 `clickgo-native-shell` 通用壳，自动将单张 PNG 转换为 `.ico` / `.icns` / Linux 桌面图标，直接产出 `.deb`、`.tar.gz`、`.AppImage`、可选 `.flatpak`、`.zip`、NSIS `.exe`、`.app`、`.dmg` 等格式。
- **自定义 Rust 项目模式**（项目包含 `Cargo.toml` 或 `src-tauri/Cargo.toml`）：先自动编译 `app/` 为 `web/app.cga`，再通过 `cargo build --release`（或携带 `--tauri` 走 `cargo tauri build`）编译并打成目标格式安装包。

```sh
# 按当前平台默认格式打包当前目录（或加 --arch all 一次出 x64 + arm64 / --platform all 一次出 6 端）
$ clickgo --native
$ clickgo --native . --arch all
$ clickgo --native . --platform all --arch all

# 跨平台指定目标与输出格式（免 Rust 即可跨端出包）
$ clickgo --native --platform linux --format deb,tar.gz
$ clickgo --native --platform linux --format flatpak
$ clickgo --native --platform win --format zip,nsis
$ clickgo --native --platform mac --arch arm64 --format dmg,zip

# 使用下载镜像或本地预编译通用壳二进制
$ clickgo --native --mirror cn
$ clickgo --native --shell ./clickgo-native-shell
```

### 清单打包配置与图标

在 `manifest.json` 中按需补充 `build` 字段即可；只需提供一张 512×512 或 1024×1024 正方形 PNG，打包器会自动生成三端安装包图标并同步写入 `web/icon.png` 供运行时窗体和托盘使用：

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
        "description": "我的 ClickGo 桌面应用",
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

## 运行 native 桌面应用

使用 `--run` 或 `-r` 参数直接运行桌面项目目录、含 `manifest.json` 的 `web/` 目录或单个 `.cga` 文件：

```sh
$ clickgo --run .
$ clickgo --run ./app.cga
$ clickgo --run ./web --mirror cn
```

`--run` 与 `--native` 所需的预编译 `clickgo-native-shell`、Linux `appimagetool` 以及 Windows 便携版 NSIS 都会按需自动下载并缓存到当前用户缓存目录中（附带 SHA-256 校验与 `--mirror cn` 镜像加速），Windows `.exe` 图标/版本写入（`resedit`）已内置为正式依赖，全局安装 ClickGo Compiler 无需对全局 `node_modules` 拥有写权限。

## 生成更新清单（`--feed`）

使用 `--feed` 扫描打包产物目录，自动计算 SHA-256 并生成 `latest.json` 与 `SHA256SUMS.txt`，适用于 GitHub Releases、自有 S3 / OSS 或静态 CDN：

```sh
# 1. 桌面整包发布（先将各环境打包产物汇总到 ./release）
$ clickgo --feed ./release --base-url https://cdn.example.com/myapp/v1.0.0

# 2. 纯前端 .cga 热更新补丁（保留已有 latest.json 中的桌面整包 version 与 platforms，仅更新 cga 字段）
$ clickgo --feed ./release --cga ./web/app.cga --base-url https://cdn.example.com/myapp/cga
```

## 环境体检（`--doctor`）

使用 `--doctor` 或 `-d` 可随时检查当前机器对**免 Rust 通用壳模式**和**自定义 Rust 模式**的就绪状态；若缺少系统级编译依赖（如 Rust、Linux GTK/WebKit 开发包、Xcode CLT、MSVC 或跨端 `makensis`），会按当前系统直接给出可复制执行的**幂等安装命令**（执行自定义 Rust 打包前也会自动运行前置体检）：

```sh
$ clickgo --doctor
$ clickgo --doctor --platform linux --format deb,appimage --mirror cn
$ clickgo --doctor --platform win --format zip,nsis --tauri --mirror cn
```

## 许可

本库使用 [Apache-2.0](../LICENSE) 许可。
