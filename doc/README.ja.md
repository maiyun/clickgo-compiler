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

ClickGo のアプリケーション、テーマ、コントロール、ブートファイル、ネイティブパッケージをコンパイルします。

## 言語

[English](../README.md) | [简体中文](README.sc.md) | [繁體中文](README.tc.md) | [한국어](README.ko.md)

## インストール

npm コマンドを使用して直接インストールできます。

```sh
$ npm i clickgo-compiler -g
```

## 使用方法

インストール後、現在のディレクトリで直接 `clickgo` コマンドを使用します。例えば、次のコマンドを実行します：

```sh
$ clickgo --app app
```

## アプリケーションのコンパイル

`--app` または `-a` パラメータを使用して、特定のディレクトリを cga ClickGo アプリケーションファイルにコンパイルします。例：

```sh
$ clickgo --app folder
```

`--icon` または `-i` パラメータを使用して、アプリケーションのアイコンファイルを指定できます。例：

```sh
$ clickgo --app folder --icon icon.png
```

cga ファイルは対応するフォルダの親フォルダに生成されます。上記の例では、folder の親フォルダに生成されます。

`--save` または `-s` パラメータを使用して、コンパイル後のファイルの保存先パスを指定できます（拡張子やスラッシュで終わるパスは使用しないでください）。例：

```sh
$ clickgo --app folder --save app
$ clickgo --app folder --save build/
```

## テーマのコンパイル

`--theme` または `-t` パラメータを使用して、特定のディレクトリを cgt ClickGo テーマファイルにコンパイルします。例：

```sh
$ clickgo --theme light
```

cgt ファイルは対応するフォルダの親フォルダに生成されます。上記の例では、light の親フォルダに生成されます。

`--save` または `-s` パラメータを使用して、コンパイル後のファイルの保存先パスを指定できます（拡張子やスラッシュで終わるパスは使用しないでください）。例：

```sh
$ clickgo --theme light --save theme
$ clickgo --theme light --save build/
```

## コントロールのコンパイル

`--control` または `-c` パラメータを使用して、特定のディレクトリを cgc ClickGo コントロールファイルにコンパイルします。例：

```sh
$ clickgo -c control/button
```

cgc ファイルは対応するフォルダの親フォルダに生成されます。上記の例では、control フォルダに生成されます。

`--save` または `-s` パラメータを使用して、コンパイル後のファイルの保存先パスを指定できます（拡張子やスラッシュで終わるパスは使用しないでください）。例：

```sh
$ clickgo --save common --theme button checkbox
$ clickgo --save build/ --theme button
```

## ネイティブデスクトップアプリのパッケージング

`--native` または `-n` を使用して、**ClickGo Native** ベースのデスクトップインストーラーを作成します。`manifest.json` のみのフロントエンドプロジェクトは Rust 不要でビルド済み汎用シェルを使い `.deb` / `.tar.gz` / `.zip` / NSIS `.exe` / `.app` / `.dmg` を生成でき、`Cargo.toml` を持つカスタム Rust プロジェクトは `cargo build --release` または `--tauri` で `cargo tauri build` を実行します。

```sh
$ clickgo --native
$ clickgo --native --platform linux --format deb,tar.gz
$ clickgo --native --platform win --format zip,nsis
$ clickgo --native --platform mac --arch arm64 --format dmg,zip
$ clickgo --native --mirror cn
```

`manifest.json` の `build.icon` に 512×512 または 1024×1024 の PNG を 1 枚指定するだけで、各プラットフォーム用のアイコンと実行時アイコンが自動生成されます。

## ネイティブデスクトップアプリの実行

`--run` または `-r` を使用して、プロジェクトディレクトリ、`web/` ディレクトリ、または単体の `.cga` ファイルを直接実行します。

```sh
$ clickgo --run .
$ clickgo --run ./app.cga
```

## 環境診断（`--doctor`）

`--doctor` または `-d` を使用して、Rust 不要汎用シェルモードおよびカスタム Rust モードのツールチェーン準備状況を確認できます。不足しているシステム依存関係がある場合は、現在の OS 向けの冪等なインストールコマンドを自動提示します：

```sh
$ clickgo --doctor
$ clickgo --doctor --platform linux --format deb,appimage
```

## ライセンス

このライブラリは [Apache-2.0](../LICENSE) ライセンスで提供されています。
