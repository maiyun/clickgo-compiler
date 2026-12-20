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

ClickGo 의 애플리케이션, 테마, 컨트롤, 부트 파일 및 네이티브 패키지를 컴파일합니다.

## 언어

[English](../README.md) | [简体中文](README.sc.md) | [繁體中文](README.tc.md) | [日本語](README.ja.md)

## 설치

npm 명령어를 사용하여 직접 설치할 수 있습니다.

```sh
$ npm i clickgo-compiler -g
```

## 사용 방법

설치 후, 현재 디렉토리에서 직접 `clickgo` 명령을 사용하세요. 예를 들어 다음 명령을 실행합니다:

```sh
$ clickgo --app app
```

## 애플리케이션 컴파일

`--app` 또는 `-a` 매개변수를 사용하여 특정 디렉토리를 cga ClickGo 애플리케이션 파일로 컴파일합니다. 예시:

```sh
$ clickgo --app folder
```

`--icon` 또는 `-i` 매개변수를 사용하여 애플리케이션의 아이콘 파일을 지정할 수 있습니다. 예시:

```sh
$ clickgo --app folder --icon icon.png
```

cga 파일은 해당 폴더의 부모 폴더에 생성됩니다. 위 예에서 생성된 파일은 folder의 부모 폴더에 생성됩니다.

`--save` 또는 `-s` 매개변수를 사용하여 컴파일된 파일의 저장 경로를 지정할 수 있습니다(확장자나 /로 끝나는 경로를 사용하지 마세요). 예시:

```sh
$ clickgo --app folder --save app
$ clickgo --app folder --save build/
```

## 테마 컴파일

`--theme` 또는 `-t` 매개변수를 사용하여 특정 디렉토리를 cgt ClickGo 테마 파일로 컴파일합니다. 예시:

```sh
$ clickgo --theme light
```

cgt 파일은 해당 폴더의 부모 폴더에 생성됩니다. 위 예에서 생성된 파일은 light의 부모 폴더에 생성됩니다.

`--save` 또는 `-s` 매개변수를 사용하여 컴파일된 파일의 저장 경로를 지정할 수 있습니다(확장자나 /로 끝나는 경로를 사용하지 마세요). 예시:

```sh
$ clickgo --theme light --save theme
$ clickgo --theme light --save build/
```

## 컨트롤 컴파일

`--control` 또는 `-c` 매개변수를 사용하여 특정 디렉토리를 cgc ClickGo 컨트롤 파일로 컴파일합니다. 예시:

```sh
$ clickgo -c control/button
```

cgc 파일은 해당 폴더의 부모 폴더에 생성됩니다. 위 예에서 생성된 파일은 control 폴더에 생성됩니다.

`--save` 또는 `-s` 매개변수를 사용하여 컴파일된 파일의 저장 경로를 지정할 수 있습니다(확장자나 /로 끝나는 경로를 사용하지 마세요). 예시:

```sh
$ clickgo --save common --theme button checkbox
$ clickgo --save build/ --theme button
```

## 네이티브 데스크톱 패키지 컴파일

`--native` 또는 `-n` 매개변수를 사용하여 현재 디렉토리(또는 지정된 디렉토리)를 **ClickGo Native** 기반 네이티브 데스크톱 패키지로 컴파일합니다. Rust 환경 유무에 따라 두 가지 모드를 자동으로 지원합니다:

- **Rust 불필요 범용 셸 모드**(프로젝트에 `Cargo.toml`이 없는 경우): `app/` 소스가 있으면 자동으로 `web/app.cga`로 컴파일한 뒤, 미리 빌드된 `clickgo-native-shell` 셸 바이너리를 가져와 아이콘·메타데이터·`web/` 리소스를 조립하여 설치 패키지(`.deb`, `.tar.gz`, `.AppImage`, `.zip`, NSIS `.exe`, `.app`, `.dmg`, `dir`)를 생성합니다.
- **사용자 정의 Rust 프로젝트 모드**(프로젝트에 `Cargo.toml` 또는 `src-tauri/Cargo.toml`이 있는 경우): 먼저 `app/`을 `web/app.cga`로 컴파일한 뒤 `cargo build --release`로 사용자 정의 Rust 호스트를 빌드하여 지정한 포맷으로 패키징하거나, `--tauri`(`--format tauri`)를 전달해 `cargo tauri build`를 호출할 수 있습니다.

예시:

```sh
$ clickgo --native
$ clickgo --native ./my-app --platform linux --format deb,tar.gz
$ clickgo --native ./my-app --platform win --arch x64 --format zip,nsis
$ clickgo --native ./my-app --platform mac --arch arm64 --format dmg,zip
$ clickgo --native ./my-app --shell ./clickgo-native-shell --save ./dist-native
$ clickgo --native ./my-rust-app --tauri
```

중국 본토에서 미리 빌드된 셸을 다운로드할 때 `--mirror` 또는 `-m` 매개변수로 다운로드 미러 기본 URL을 지정할 수 있습니다. 로컬 셸 바이너리나 압축 파일을 지정하려면 `--shell`을 사용합니다:

```sh
$ clickgo --native --mirror https://mirror.example.com/clickgo-native
$ clickgo --native --shell /path/to/clickgo-native-shell
```

### 매니페스트 빌드 설정 및 앱 아이콘

`--icon` 또는 `manifest.json`의 `build.icon`(또는 플랫폼별 `build.linux.icon` / `build.win.icon` / `build.mac.icon`)에 최소 256×256 정사각형 PNG(512×512 또는 1024×1024 권장) 하나를 지정하면, 컴파일러가 `web/icon.png`(런타임 창/트레이 아이콘), Linux hicolor 아이콘 + `.desktop`, Windows `.ico`, macOS `.icns`를 자동으로 생성합니다. 설정 예:

```json
{
    "id": "net.example.myapp",
    "name": "My ClickGo App",
    "version": "1.0.0",
    "build": {
        "outDir": "release",
        "icon": "./icon.png",
        "description": "My ClickGo desktop application",
        "author": "Author <dev@example.com>",
        "categories": ["Utility"]
    }
}
```

## 네이티브 앱 실행

`--run` 또는 `-r` 매개변수를 사용하여 설치 패키지를 만들지 않고 ClickGo 데스크톱 앱을 바로 실행합니다(프로젝트 디렉토리, `web/` 디렉토리, 단일 `.cga` 파일 또는 사용자 정의 Rust 프로젝트 지원). 예시:

```sh
$ clickgo --run ./my-app
$ clickgo --run ./dist/app.cga --shell /path/to/clickgo-native-shell
```

## 환경 진단 (`--doctor`)

`--doctor` 또는 `-d` 매개변수를 사용하여 Rust 불필요 범용 셸 모드와 사용자 정의 Rust 모드의 툴체인 준비 상태를 진단하고, 누락된 시스템 빌드 의존성에 대한 현재 OS 맞춤형 멱등 설치 명령을 확인할 수 있습니다(사용자 정의 Rust 빌드 전에도 자동으로 사전 검사를 수행합니다):

```sh
$ clickgo --doctor
$ clickgo --doctor --platform linux --format deb,appimage
```

## 라이선스

본 라이브러리는 [Apache-2.0](../LICENSE) 라이선스를 사용합니다.
