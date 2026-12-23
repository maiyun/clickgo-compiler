import * as cp from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as compiler from '../../compiler.js';
import {
    buildDebPackage,
    collectDirEntries,
    createTarGz,
    createZipFromDir,
    type IArchiveEntry,
} from './archive.js';
import {
    assertRustPreflightReady,
    detectLinuxDistro,
    getNsisInstallCommand,
} from './doctor.js';
import { packageFlatpak } from './flatpak.js';
import {
    buildIcnsFromPng,
    buildIcoFromPng,
    buildLinuxIconsFromPng,
    readPngInfo,
    type IPngInfo,
} from './icon.js';
import { defaultClickGoVersion } from './init.js';
import { patchWindowsExe } from './pe.js';
import { resolveShellBinary } from './shell.js';
import {
    normalizeArch,
    normalizePlatform,
    parseFormats,
    pathExists,
    resolveAppImageRuntime,
    resolveAppImageTool,
    resolveMakensis,
    rustTargetTriple,
} from './tools.js';
import type {
    INativeBuildOptions,
    INativeBuildResult,
    INativeManifest,
    INativeRunOptions,
    TArch,
    TFormat,
    TPlatform,
} from './types.js';

// ================
// --- 辅助函数 ---
// ================

function toSlug(id: string, name: string): string {
    const tail = id.split('.').pop();
    const raw = (tail && tail.length > 0) ? tail : (name.length > 0 ? name : 'clickgo-app');
    const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    return cleaned.length >= 2 && /^[a-z0-9]/.test(cleaned) ? cleaned : 'clickgo-app';
}

function toDebianVersion(ver: string): string {
    const trimmed = ver.trim().replace(/^v/, '');
    const deb = trimmed.replace(/-([A-Za-z0-9.]+)/g, '~$1').replace(/[^0-9A-Za-z.+~:-]/g, '');
    return /^[0-9]/.test(deb) ? deb : `0.0.0+${deb.length > 0 ? deb : '1'}`;
}

function escapeXml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function runCommand(cmd: string, args: string[], cwd: string, extraEnv?: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
        const child = cp.spawn(cmd, args, {
            'cwd': cwd,
            'stdio': 'inherit',
            'env': extraEnv ? { ...process.env, ...extraEnv } : process.env,
        });
        child.on('error', reject);
        child.on('close', (code) => {
            resolve(code ?? 1);
        });
    });
}

async function copyDirRecursive(
    src: string,
    dest: string,
    filter?: (absPath: string, name: string, isDir: boolean) => boolean
): Promise<void> {
    await fs.mkdir(dest, { 'recursive': true });
    for (const item of await fs.readdir(src, { 'withFileTypes': true })) {
        const s = path.join(src, item.name);
        if (filter && !filter(s, item.name, item.isDirectory())) {
            continue;
        }
        const d = path.join(dest, item.name);
        if (item.isDirectory()) {
            await copyDirRecursive(s, d, filter);
        }
        else if (item.isFile()) {
            await fs.copyFile(s, d);
        }
    }
}

function normalizeCmpPath(p: string): string {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const ignoredWebDirs = new Set<string>(['.git', '.svn', '.hg', 'node_modules', '.vscode', '.idea', '.github', '.husky']);
const ignoredWebFiles = new Set<string>(['.DS_Store', 'Thumbs.db', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.netrc']);
const ignoredProjectRootFiles = new Set<string>([
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'tsconfig.json',
    '.gitignore',
    '.gitattributes',
    '.editorconfig',
]);
const ignoredRustRootDirs = new Set<string>(['src', 'target', 'capabilities', 'gen']);
const ignoredRustRootFiles = new Set<string>(['Cargo.toml', 'Cargo.lock', 'build.rs', 'tauri.conf.json']);

function isSensitiveFileName(name: string): boolean {
    const lower = name.toLowerCase();
    if (ignoredWebFiles.has(name) || ignoredWebFiles.has(lower)) {
        return true;
    }
    if ((lower === '.env') || lower.startsWith('.env.')) {
        return true;
    }
    return /\.(?:pem|key|p12|pfx|jks|keystore|map)$/i.test(lower);
}

async function isClickGoAppSourceDir(dir: string): Promise<boolean> {
    return (await pathExists(path.join(dir, 'config.json')))
        && (await pathExists(path.join(dir, 'app.js')));
}

async function buildWebStageFilter(opts: {
    'projectDir': string;
    'webDir': string;
    'outDir': string;
    'workDir': string;
    'manifest': INativeManifest;
    'cargoDir'?: string;
}): Promise<(absPath: string, name: string, isDir: boolean) => boolean> {
    const excludedPaths = new Set<string>([
        normalizeCmpPath(opts.outDir),
        normalizeCmpPath(opts.workDir),
    ]);

    const appSrc = opts.manifest.build?.appSrc
        ? path.resolve(opts.projectDir, opts.manifest.build.appSrc)
        : path.join(opts.projectDir, 'app');
    if (opts.manifest.build?.appSrc || (await isClickGoAppSourceDir(appSrc))) {
        excludedPaths.add(normalizeCmpPath(appSrc));
    }

    // --- 排除 webDir 下任何直接子目录形式的 ClickGo App 源码目录（含 config.json + app.js），防止源码随安装包泄漏 ---
    try {
        for (const item of await fs.readdir(opts.webDir, { 'withFileTypes': true })) {
            if (!item.isDirectory()) {
                continue;
            }
            const childDir = path.join(opts.webDir, item.name);
            if (await isClickGoAppSourceDir(childDir)) {
                excludedPaths.add(normalizeCmpPath(childDir));
            }
        }
    }
    catch {}

    const webDirCmp = normalizeCmpPath(opts.webDir);
    const sameProjectRoot = normalizeCmpPath(opts.projectDir) === webDirCmp;
    const sameRustRoot = Boolean(opts.cargoDir && (normalizeCmpPath(opts.cargoDir) === webDirCmp));
    if (opts.cargoDir && !sameRustRoot) {
        excludedPaths.add(normalizeCmpPath(opts.cargoDir));
    }

    return (absPath: string, name: string, isDir: boolean): boolean => {
        const cmp = normalizeCmpPath(absPath);
        if (excludedPaths.has(cmp)) {
            return false;
        }
        if (isDir && ignoredWebDirs.has(name)) {
            return false;
        }
        if (!isDir && isSensitiveFileName(name)) {
            return false;
        }
        const atWebRoot = normalizeCmpPath(path.dirname(absPath)) === webDirCmp;
        const isRootDevConfig = ignoredProjectRootFiles.has(name) || /^\.eslintrc|eslint\.config\./i.test(name);
        if (sameProjectRoot && atWebRoot && !isDir && isRootDevConfig) {
            return false;
        }
        if (sameRustRoot && atWebRoot) {
            if (isDir && ignoredRustRootDirs.has(name)) {
                return false;
            }
            if (!isDir && ignoredRustRootFiles.has(name)) {
                return false;
            }
        }
        return true;
    };
}

async function detectCargoProject(projectDir: string): Promise<{ 'cargoDir': string; 'binName': string; } | null> {
    const candidates = [
        path.join(projectDir, 'src-tauri'),
        projectDir,
    ];
    for (const dir of candidates) {
        const tomlPath = path.join(dir, 'Cargo.toml');
        if (!(await pathExists(tomlPath))) {
            continue;
        }
        const raw = await fs.readFile(tomlPath, 'utf8');
        if (!raw.includes('[package]')) {
            continue;
        }
        const pkgMatch = /\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(raw);
        if (pkgMatch) {
            return { 'cargoDir': dir, 'binName': pkgMatch[1] };
        }
    }
    return null;
}

async function locateManifestAndWebDir(projectDir: string): Promise<{
    'manifestPath': string;
    'webDir': string;
    'manifest': INativeManifest;
}> {
    const candidates = [
        path.join(projectDir, 'manifest.json'),
        path.join(projectDir, 'web', 'manifest.json'),
    ];
    for (const manifestPath of candidates) {
        if (await pathExists(manifestPath)) {
            const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as INativeManifest;
            if (!manifest.id || !manifest.name) {
                throw new Error(`Invalid manifest.json (missing id or name): ${manifestPath}`);
            }
            const configuredWeb = manifest.build?.webDir
                ? path.resolve(projectDir, manifest.build.webDir)
                : path.dirname(manifestPath);
            return { 'manifestPath': manifestPath, 'webDir': configuredWeb, 'manifest': manifest };
        }
    }
    throw new Error(
        `Could not find manifest.json in ${projectDir} or ${path.join(projectDir, 'web')}.`
    );
}

async function compileAppIfPresent(projectDir: string, webDir: string, manifest: INativeManifest): Promise<void> {
    const appSrc = manifest.build?.appSrc
        ? path.resolve(projectDir, manifest.build.appSrc)
        : path.join(projectDir, 'app');
    if (!(await isClickGoAppSourceDir(appSrc))) {
        return;
    }
    const appFile = (manifest.app ?? 'app.cga').replace(/^\/+/, '');
    const outCga = path.join(webDir, appFile);
    await fs.mkdir(path.dirname(outCga), { 'recursive': true });
    console.log(`Compiling ClickGo app: ${appSrc} -> ${outCga}`);
    // --- compiler.application 按 POSIX 分隔符解析路径，同时会在 appSrc 下写入临时 app.pack.js ---
    const posixSrc = appSrc.replace(/\\/g, '/');
    const posixOut = outCga.replace(/\\/g, '/');
    const tempPackJs = path.join(appSrc, 'app.pack.js');
    try {
        const ok = await compiler.application(posixSrc, undefined, posixOut);
        if (!ok) {
            throw new Error(`Failed to compile ClickGo app at ${appSrc}.`);
        }
    }
    finally {
        if (await pathExists(tempPackJs)) {
            await fs.rm(tempPackJs, { 'force': true });
        }
    }
}

async function resolveBuiltCargoBinary(
    cargoDir: string,
    binName: string,
    platform: TPlatform,
    triple: string,
    isCross: boolean
): Promise<string> {
    const binExt = platform === 'win' ? '.exe' : '';
    const relProfile = isCross ? path.join(triple, 'release') : 'release';
    const fileName = `${binName}${binExt}`;
    const candidates: string[] = [];

    if (process.env.CARGO_TARGET_DIR?.trim()) {
        candidates.push(path.resolve(cargoDir, process.env.CARGO_TARGET_DIR.trim(), relProfile, fileName));
    }
    candidates.push(path.join(cargoDir, 'target', relProfile, fileName));

    // --- 向上遍历查找 Cargo Workspace 根目录下的共享 target 目录 ---
    let cur = path.dirname(cargoDir);
    for (let depth = 0; depth < 6; ++depth) {
        const tomlPath = path.join(cur, 'Cargo.toml');
        if (await pathExists(tomlPath)) {
            const raw = await fs.readFile(tomlPath, 'utf8');
            if (raw.includes('[workspace]')) {
                candidates.push(path.join(cur, 'target', relProfile, fileName));
                break;
            }
        }
        const parent = path.dirname(cur);
        if (parent === cur) {
            break;
        }
        cur = parent;
    }

    for (const candidate of candidates) {
        if (await pathExists(candidate)) {
            return candidate;
        }
    }
    throw new Error(`Built Rust binary not found. Checked:\n  - ${candidates.join('\n  - ')}`);
}

async function resolveIconPng(
    projectDir: string,
    webDir: string,
    manifest: INativeManifest,
    overrideIcon?: string
): Promise<IPngInfo | null> {
    const candidates: string[] = [];
    if (overrideIcon) {
        candidates.push(path.resolve(overrideIcon));
    }
    if (manifest.build?.icon) {
        candidates.push(path.resolve(projectDir, manifest.build.icon));
    }
    if (manifest.icon) {
        candidates.push(path.resolve(webDir, manifest.icon.replace(/^\/+/, '')));
    }
    candidates.push(
        path.join(webDir, 'icon.png'),
        path.join(projectDir, 'icon.png'),
        path.join(projectDir, 'icons', 'icon.png'),
        path.join(projectDir, 'src-tauri', 'icons', 'icon.png'),
    );
    for (const candidate of candidates) {
        if ((await pathExists(candidate)) && candidate.toLowerCase().endsWith('.png')) {
            return readPngInfo(candidate);
        }
    }
    return null;
}

// ================
// --- 平台打包器 ---
// ================

interface IBundleContext {
    'manifest': INativeManifest;
    'slug': string;
    'version': string;
    'description': string;
    'author': string;
    'categories': string[];
    'platform': TPlatform;
    'arch': TArch;
    'binaryPath': string;
    'stagedWebDir': string;
    'icon': IPngInfo | null;
    'outDir': string;
    'workDir': string;
    'mirror'?: string;
}

function sanitizeSingleLine(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim();
}

function buildDesktopEntry(ctx: IBundleContext): string {
    const cats = ctx.categories.length > 0 ? ctx.categories : ['Utility'];
    return [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${sanitizeSingleLine(ctx.manifest.name)}`,
        `Comment=${sanitizeSingleLine(ctx.description)}`,
        `Exec=/usr/bin/${ctx.slug} %U`,
        `Icon=${ctx.slug}`,
        `StartupWMClass=${ctx.slug}`,
        `Categories=${cats.map(sanitizeSingleLine).join(';')};`,
        'Terminal=false',
        '',
    ].join('\n');
}

async function packageLinux(ctx: IBundleContext, formats: TFormat[]): Promise<string[]> {
    const artifacts: string[] = [];
    const binBuf = await fs.readFile(ctx.binaryPath);
    const desktopBuf = Buffer.from(buildDesktopEntry(ctx), 'utf8');

    for (const fmt of formats) {
        if (fmt === 'deb') {
            const debArch: 'amd64' | 'arm64' = ctx.arch === 'arm64' ? 'arm64' : 'amd64';
            const webEntries = await collectDirEntries(ctx.stagedWebDir, `./usr/lib/${ctx.slug}/web`);
            const entries: IArchiveEntry[] = [
                { 'path': './usr', 'type': 'dir', 'mode': 0o755 },
                { 'path': './usr/bin', 'type': 'dir', 'mode': 0o755 },
                { 'path': './usr/lib', 'type': 'dir', 'mode': 0o755 },
                { 'path': `./usr/lib/${ctx.slug}`, 'type': 'dir', 'mode': 0o755 },
                { 'path': `./usr/lib/${ctx.slug}/${ctx.slug}`, 'type': 'file', 'mode': 0o755, 'content': binBuf },
                ...webEntries,
                {
                    'path': `./usr/bin/${ctx.slug}`,
                    'type': 'symlink',
                    'mode': 0o777,
                    'linkTarget': `/usr/lib/${ctx.slug}/${ctx.slug}`,
                },
                { 'path': './usr/share', 'type': 'dir', 'mode': 0o755 },
                { 'path': './usr/share/applications', 'type': 'dir', 'mode': 0o755 },
                {
                    'path': `./usr/share/applications/${ctx.slug}.desktop`,
                    'type': 'file',
                    'mode': 0o644,
                    'content': desktopBuf,
                },
            ];
            if (ctx.icon) {
                const linuxIcons = buildLinuxIconsFromPng(ctx.icon);
                entries.push(
                    { 'path': './usr/share/icons', 'type': 'dir', 'mode': 0o755 },
                    { 'path': './usr/share/icons/hicolor', 'type': 'dir', 'mode': 0o755 }
                );
                for (const item of linuxIcons) {
                    entries.push(
                        { 'path': `./usr/share/icons/hicolor/${item.dir}`, 'type': 'dir', 'mode': 0o755 },
                        { 'path': `./usr/share/icons/hicolor/${item.dir}/apps`, 'type': 'dir', 'mode': 0o755 },
                        {
                            'path': `./usr/share/icons/hicolor/${item.dir}/apps/${ctx.slug}.png`,
                            'type': 'file',
                            'mode': 0o644,
                            'content': item.buffer,
                        }
                    );
                }
            }
            const outDeb = path.join(ctx.outDir, `${ctx.slug}_${ctx.version}_${debArch}.deb`);
            await buildDebPackage({
                'packageName': ctx.slug,
                'version': toDebianVersion(ctx.version),
                'architecture': debArch,
                'maintainer': ctx.author,
                'description': ctx.description,
                'entries': entries,
                'outFile': outDeb,
            });
            artifacts.push(outDeb);
        }
        else if (fmt === 'tar.gz') {
            const rootName = `${ctx.slug}-${ctx.version}-linux-${ctx.arch}`;
            const webEntries = await collectDirEntries(ctx.stagedWebDir, `${rootName}/web`);
            const entries: IArchiveEntry[] = [
                { 'path': rootName, 'type': 'dir', 'mode': 0o755 },
                { 'path': `${rootName}/${ctx.slug}`, 'type': 'file', 'mode': 0o755, 'content': binBuf },
                ...webEntries,
            ];
            const outTgz = path.join(ctx.outDir, `${rootName}.tar.gz`);
            await fs.mkdir(ctx.outDir, { 'recursive': true });
            await fs.writeFile(outTgz, createTarGz(entries));
            artifacts.push(outTgz);
        }
        else if (fmt === 'dir') {
            const dirOut = path.join(ctx.outDir, `${ctx.slug}-linux-${ctx.arch}`);
            await fs.rm(dirOut, { 'recursive': true, 'force': true });
            await fs.mkdir(dirOut, { 'recursive': true });
            const binDest = path.join(dirOut, ctx.slug);
            await fs.writeFile(binDest, binBuf);
            if (process.platform !== 'win32') {
                await fs.chmod(binDest, 0o755);
            }
            await copyDirRecursive(ctx.stagedWebDir, path.join(dirOut, 'web'));
            artifacts.push(dirOut);
        }
        else if (fmt === 'appimage') {
            const appDir = path.join(ctx.workDir, `${ctx.slug}.AppDir`);
            await fs.mkdir(path.join(appDir, 'usr', 'bin'), { 'recursive': true });
            const appBin = path.join(appDir, 'usr', 'bin', ctx.slug);
            await fs.writeFile(appBin, binBuf);
            await copyDirRecursive(ctx.stagedWebDir, path.join(appDir, 'usr', 'bin', 'web'));
            const appRun = `#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexec "$HERE/usr/bin/${ctx.slug}" "$@"\n`;
            await fs.writeFile(path.join(appDir, 'AppRun'), appRun, 'utf8');
            const appDesktop = buildDesktopEntry(ctx).replace(`Exec=/usr/bin/${ctx.slug} %U`, `Exec=${ctx.slug} %U`);
            await fs.writeFile(path.join(appDir, `${ctx.slug}.desktop`), appDesktop, 'utf8');
            if (ctx.icon) {
                const linuxIcons = buildLinuxIconsFromPng(ctx.icon);
                const appImageIcon = linuxIcons.find((item) => item.size === 256)
                    ?? linuxIcons[linuxIcons.length - 1];
                await fs.writeFile(path.join(appDir, `${ctx.slug}.png`), appImageIcon.buffer);
            }
            if (process.platform !== 'win32') {
                await fs.chmod(appBin, 0o755);
                await fs.chmod(path.join(appDir, 'AppRun'), 0o755);
            }
            const outImg = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-linux-${ctx.arch}.AppImage`);
            let appImageToolBin: string | null = null;
            let appImageErr: string | null = null;
            let crossRuntimeFile: string | null = null;
            try {
                const hostArch = normalizeArch(process.arch);
                appImageToolBin = await resolveAppImageTool(hostArch, ctx.mirror);
                if (appImageToolBin && (ctx.arch !== hostArch)) {
                    crossRuntimeFile = await resolveAppImageRuntime(ctx.arch, ctx.mirror);
                }
            }
            catch (err: any) {
                appImageErr = err?.message ?? String(err);
            }
            if (appImageToolBin) {
                const toolArgs = crossRuntimeFile
                    ? ['--runtime-file', crossRuntimeFile, appDir, outImg]
                    : [appDir, outImg];
                const code = await runCommand(appImageToolBin, toolArgs, ctx.workDir, {
                    'APPIMAGE_EXTRACT_AND_RUN': '1',
                    'ARCH': ctx.arch === 'arm64' ? 'aarch64' : 'x86_64',
                });
                if (code !== 0) {
                    throw new Error(`appimagetool exited with code ${code}`);
                }
                artifacts.push(outImg);
            }
            else {
                const fallbackDir = path.join(ctx.outDir, `${ctx.slug}.AppDir`);
                await fs.rm(fallbackDir, { 'recursive': true, 'force': true });
                await copyDirRecursive(appDir, fallbackDir);
                const reason = appImageErr
                    ? `auto-download failed (${appImageErr})`
                    : 'requires a Linux host or CLICKGO_APPIMAGETOOL_BIN';
                console.warn(`appimagetool unavailable (${reason}); staged AppDir at ${fallbackDir}.`);
                artifacts.push(fallbackDir);
            }
        }
        else if (fmt === 'flatpak') {
            const flatpakOut = await packageFlatpak({
                'manifest': ctx.manifest,
                'slug': ctx.slug,
                'version': ctx.version,
                'description': ctx.description,
                'author': ctx.author,
                'categories': ctx.categories,
                'arch': ctx.arch,
                'binaryBuffer': binBuf,
                'stagedWebDir': ctx.stagedWebDir,
                'icon': ctx.icon,
                'workDir': ctx.workDir,
                'outDir': ctx.outDir,
            });
            artifacts.push(flatpakOut);
        }
    }
    return artifacts;
}

function escapeNsisStr(value: string): string {
    return value
        .replace(/\r|\n/g, ' ')
        .replace(/\$/g, '$$$$')
        .replace(/"/g, '$\\"');
}

function buildNsisScript(opts: {
    'productName': string;
    'slug': string;
    'version': string;
    'author': string;
    'exeName': string;
    'stageDir': string;
    'outInstaller': string;
    'icoPath'?: string;
}): string {
    const safeName = escapeNsisStr(opts.productName);
    const shortcutName = escapeNsisStr(opts.productName.replace(/[\\/:*?"<>|]/g, '').trim() || opts.slug);
    const safeAuthor = escapeNsisStr(opts.author);
    const safeVer = escapeNsisStr(opts.version);
    const uninstallReg = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${opts.slug}`;
    const muiIconLines = opts.icoPath
        ? [
            `!define MUI_ICON "${escapeNsisStr(opts.icoPath)}"`,
            `!define MUI_UNICON "${escapeNsisStr(opts.icoPath)}"`,
        ]
        : [];
    const shortcutIcon = opts.icoPath ? `"$INSTDIR\\${opts.slug}.ico"` : `"$INSTDIR\\${opts.exeName}"`;
    const stageGlob = escapeNsisStr(path.join(opts.stageDir, '*'));
    return [
        'Unicode true',
        'ManifestDPIAware true',
        '!include "MUI2.nsh"',
        '!include "FileFunc.nsh"',
        '',
        `Name "${safeName}"`,
        `OutFile "${escapeNsisStr(opts.outInstaller)}"`,
        `InstallDir "$LOCALAPPDATA\\Programs\\${opts.slug}"`,
        `InstallDirRegKey HKCU "${uninstallReg}" "InstallLocation"`,
        'RequestExecutionLevel user',
        'ShowInstDetails hide',
        'ShowUnInstDetails hide',
        '',
        '!define MUI_ABORTWARNING',
        ...muiIconLines,
        `!define MUI_FINISHPAGE_RUN "$INSTDIR\\${opts.exeName}"`,
        '',
        '!insertmacro MUI_PAGE_DIRECTORY',
        '!insertmacro MUI_PAGE_INSTFILES',
        '!insertmacro MUI_PAGE_FINISH',
        '',
        '!insertmacro MUI_UNPAGE_CONFIRM',
        '!insertmacro MUI_UNPAGE_INSTFILES',
        '',
        '!insertmacro MUI_LANGUAGE "English"',
        '',
        'Section "Install"',
        '  SetOutPath "$INSTDIR"',
        '  IfSilent 0 install_files',
        '  StrCpy $0 0',
        '  wait_unlock:',
        `    IfFileExists "$INSTDIR\\${opts.exeName}" 0 install_files`,
        '    ClearErrors',
        `    Delete "$INSTDIR\\${opts.exeName}"`,
        '    IfErrors 0 install_files',
        '    IntOp $0 $0 + 1',
        '    IntCmp $0 30 install_files',
        '    Sleep 200',
        '    Goto wait_unlock',
        '  install_files:',
        `  File /r "${stageGlob}"`,
        '  WriteUninstaller "$INSTDIR\\Uninstall.exe"',
        `  CreateDirectory "$SMPROGRAMS\\${shortcutName}"`,
        `  CreateShortCut "$SMPROGRAMS\\${shortcutName}\\${shortcutName}.lnk" "$INSTDIR\\${opts.exeName}" "" ${shortcutIcon}`,
        `  CreateShortCut "$DESKTOP\\${shortcutName}.lnk" "$INSTDIR\\${opts.exeName}" "" ${shortcutIcon}`,
        `  WriteRegStr HKCU "${uninstallReg}" "DisplayName" "${safeName}"`,
        `  WriteRegStr HKCU "${uninstallReg}" "DisplayVersion" "${safeVer}"`,
        `  WriteRegStr HKCU "${uninstallReg}" "Publisher" "${safeAuthor}"`,
        `  WriteRegStr HKCU "${uninstallReg}" "InstallLocation" "$INSTDIR"`,
        `  WriteRegStr HKCU "${uninstallReg}" "UninstallString" "$INSTDIR\\Uninstall.exe"`,
        `  WriteRegStr HKCU "${uninstallReg}" "DisplayIcon" ${shortcutIcon}`,
        'SectionEnd',
        '',
        'Function .onInstSuccess',
        '  ${GetParameters} $R0',
        '  ClearErrors',
        '  ${GetOptions} $R0 "/UPDATED" $R1',
        '  IfErrors done',
        `  Exec '"$INSTDIR\\${opts.exeName}"'`,
        '  done:',
        'FunctionEnd',
        '',
        'Section "Uninstall"',
        `  Delete "$DESKTOP\\${shortcutName}.lnk"`,
        `  RMDir /r "$SMPROGRAMS\\${shortcutName}"`,
        `  DeleteRegKey HKCU "${uninstallReg}"`,
        '  RMDir /r "$INSTDIR"',
        'SectionEnd',
        '',
    ].join('\n');
}

async function packageWindows(ctx: IBundleContext, formats: TFormat[]): Promise<string[]> {
    const artifacts: string[] = [];
    const safeBinBase = (ctx.manifest.build?.binaryName ?? ctx.slug).replace(/[\\/:*?"<>|]/g, '').trim() || ctx.slug;
    const exeName = `${safeBinBase}.exe`;
    const stageDir = path.join(ctx.workDir, 'win-stage');
    await fs.mkdir(stageDir, { 'recursive': true });

    const exePath = path.join(stageDir, exeName);
    await fs.copyFile(ctx.binaryPath, exePath);
    await copyDirRecursive(ctx.stagedWebDir, path.join(stageDir, 'web'));

    let icoPath: string | undefined;
    if (ctx.icon) {
        icoPath = path.join(stageDir, `${ctx.slug}.ico`);
        await fs.writeFile(icoPath, buildIcoFromPng(ctx.icon));
    }

    const patched = await patchWindowsExe({
        'exePath': exePath,
        'icoPath': icoPath,
        'productName': ctx.manifest.name,
        'fileDescription': ctx.description,
        'version': ctx.version,
        'author': ctx.author,
    });
    if (!patched) {
        console.log('Note: skipped Windows PE icon/version patching (binary is not a Windows PE executable or resedit/rcedit unavailable).');
    }

    for (const fmt of formats) {
        if (fmt === 'zip') {
            const outZip = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-win-${ctx.arch}.zip`);
            await createZipFromDir(stageDir, outZip, `${ctx.slug}-${ctx.version}-win-${ctx.arch}`);
            artifacts.push(outZip);
        }
        else if (fmt === 'dir') {
            const dirOut = path.join(ctx.outDir, `${ctx.slug}-win-${ctx.arch}`);
            await fs.rm(dirOut, { 'recursive': true, 'force': true });
            await copyDirRecursive(stageDir, dirOut);
            artifacts.push(dirOut);
        }
        else if (fmt === 'nsis') {
            const outExe = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-win-${ctx.arch}-setup.exe`);
            await fs.mkdir(ctx.outDir, { 'recursive': true });
            const nsiFile = path.join(ctx.workDir, 'installer.nsi');
            const script = buildNsisScript({
                'productName': ctx.manifest.name,
                'slug': ctx.slug,
                'version': ctx.version,
                'author': ctx.author,
                'exeName': exeName,
                'stageDir': stageDir,
                'outInstaller': outExe,
                'icoPath': icoPath,
            });
            await fs.writeFile(nsiFile, script, 'utf8');
            let makensisBin: string | null = null;
            let makensisErr: string | null = null;
            try {
                makensisBin = await resolveMakensis(ctx.mirror);
            }
            catch (err: any) {
                makensisErr = err?.message ?? String(err);
            }
            if (makensisBin) {
                const code = await runCommand(makensisBin, [nsiFile], ctx.workDir);
                if (code !== 0) {
                    throw new Error(`makensis exited with code ${code}`);
                }
                artifacts.push(outExe);
            }
            else {
                const hostPlatform = normalizePlatform(process.platform);
                const distro = hostPlatform === 'linux' ? await detectLinuxDistro() : undefined;
                const installHint = getNsisInstallCommand(hostPlatform, distro);
                const fallbackZip = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-win-${ctx.arch}.zip`);
                const reason = makensisErr ? `auto-download failed: ${makensisErr}` : `install with: ${installHint}`;
                console.warn(`makensis (NSIS) unavailable (${reason}); falling back to portable .zip package.`);
                if (!artifacts.includes(fallbackZip)) {
                    await createZipFromDir(stageDir, fallbackZip, `${ctx.slug}-${ctx.version}-win-${ctx.arch}`);
                    artifacts.push(fallbackZip);
                }
            }
        }
    }
    return artifacts;
}

function buildInfoPlist(ctx: IBundleContext, hasIcns: boolean): string {
    const iconEntry = hasIcns ? '    <key>CFBundleIconFile</key>\n    <string>icon.icns</string>\n' : '';
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '    <key>CFBundleDevelopmentRegion</key>',
        '    <string>en</string>',
        '    <key>CFBundleDisplayName</key>',
        `    <string>${escapeXml(ctx.manifest.name)}</string>`,
        '    <key>CFBundleExecutable</key>',
        `    <string>${escapeXml(ctx.slug)}</string>`,
        iconEntry.trimEnd(),
        '    <key>CFBundleIdentifier</key>',
        `    <string>${escapeXml(ctx.manifest.id)}</string>`,
        '    <key>CFBundleInfoDictionaryVersion</key>',
        '    <string>6.0</string>',
        '    <key>CFBundleName</key>',
        `    <string>${escapeXml(ctx.manifest.name)}</string>`,
        '    <key>CFBundlePackageType</key>',
        '    <string>APPL</string>',
        '    <key>CFBundleShortVersionString</key>',
        `    <string>${escapeXml(ctx.version)}</string>`,
        '    <key>CFBundleVersion</key>',
        `    <string>${escapeXml(ctx.version)}</string>`,
        '    <key>LSMinimumSystemVersion</key>',
        '    <string>11.0</string>',
        '    <key>NSHighResolutionCapable</key>',
        '    <true/>',
        '</dict>',
        '</plist>',
        '',
    ].filter(Boolean).join('\n');
}

async function packageMac(ctx: IBundleContext, formats: TFormat[]): Promise<string[]> {
    const artifacts: string[] = [];
    const safeAppName = ctx.manifest.name.replace(/[\\/:*?"<>|]/g, '').trim() || ctx.slug;
    const bundleName = `${safeAppName}.app`;
    const stageRoot = path.join(ctx.workDir, 'mac-stage');
    const appBundle = path.join(stageRoot, bundleName);
    const macOsDir = path.join(appBundle, 'Contents', 'MacOS');
    const resDir = path.join(appBundle, 'Contents', 'Resources');

    await fs.mkdir(macOsDir, { 'recursive': true });
    await fs.mkdir(resDir, { 'recursive': true });

    const binDest = path.join(macOsDir, ctx.slug);
    await fs.copyFile(ctx.binaryPath, binDest);
    if (process.platform !== 'win32') {
        await fs.chmod(binDest, 0o755);
    }
    await copyDirRecursive(ctx.stagedWebDir, path.join(resDir, 'web'));

    let hasIcns = false;
    if (ctx.icon) {
        await fs.writeFile(path.join(resDir, 'icon.icns'), buildIcnsFromPng(ctx.icon));
        hasIcns = true;
    }
    await fs.writeFile(path.join(appBundle, 'Contents', 'Info.plist'), buildInfoPlist(ctx, hasIcns), 'utf8');

    // --- 在 macOS 宿主机上对 .app 包补做 ad-hoc 签名，防止 Apple Silicon 因 bundle 封装变更触发 AMFI 拒启 ---
    if (process.platform === 'darwin') {
        try {
            await runCommand('codesign', ['--force', '--deep', '--sign', '-', appBundle], ctx.workDir);
        }
        catch {}
    }

    const execRel = new Set<string>([`${bundleName}/Contents/MacOS/${ctx.slug}`]);
    for (const fmt of formats) {
        if ((fmt === 'app') || (fmt === 'dir')) {
            const destApp = path.join(ctx.outDir, bundleName);
            await fs.rm(destApp, { 'recursive': true, 'force': true });
            await copyDirRecursive(appBundle, destApp);
            if (process.platform !== 'win32') {
                await fs.chmod(path.join(destApp, 'Contents', 'MacOS', ctx.slug), 0o755);
            }
            artifacts.push(destApp);
        }
        else if (fmt === 'zip') {
            const outZip = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-mac-${ctx.arch}.zip`);
            await createZipFromDir(stageRoot, outZip, '', execRel);
            artifacts.push(outZip);
        }
        else if (fmt === 'dmg') {
            if (process.platform === 'darwin') {
                const outDmg = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-mac-${ctx.arch}.dmg`);
                await fs.mkdir(ctx.outDir, { 'recursive': true });
                const code = await runCommand('hdiutil', [
                    'create',
                    '-volname', ctx.manifest.name,
                    '-srcfolder', appBundle,
                    '-ov',
                    '-format', 'UDZO',
                    outDmg,
                ], ctx.workDir);
                if (code !== 0) {
                    throw new Error(`hdiutil exited with code ${code}`);
                }
                artifacts.push(outDmg);
            }
            else {
                const fallbackZip = path.join(ctx.outDir, `${ctx.slug}-${ctx.version}-mac-${ctx.arch}.zip`);
                console.warn('Creating .dmg requires macOS hdiutil; falling back to macOS .app .zip archive.');
                if (!artifacts.includes(fallbackZip)) {
                    await createZipFromDir(stageRoot, fallbackZip, '', execRel);
                    artifacts.push(fallbackZip);
                }
            }
        }
    }
    return artifacts;
}

// ================
// --- 公开入口 ---
// ================

/**
 * --- 统一桌面打包入口：自动识别免 Rust 通用壳项目与自定义 Rust 项目，产出对应平台安装包 ---
 * @param opts 打包选项
 * @returns 打包模式、目标平台与产物路径列表
 */
async function normalizeProjectDir(inputPath: string): Promise<string> {
    const resolved = path.resolve(inputPath);
    try {
        const st = await fs.stat(resolved);
        if (st.isFile() && (path.basename(resolved).toLowerCase() === 'manifest.json')) {
            return path.dirname(resolved);
        }
    }
    catch {}
    return resolved;
}

export async function buildNative(opts: INativeBuildOptions = {}): Promise<INativeBuildResult> {
    const projectDir = await normalizeProjectDir(opts.projectDir ?? process.cwd());
    const platform = normalizePlatform(opts.platform);
    const arch = normalizeArch(opts.arch);
    const { webDir, manifest } = await locateManifestAndWebDir(projectDir);
    const formats = parseFormats(opts.format, platform, manifest.build?.targets?.[platform]);
    const outDir = path.resolve(projectDir, opts.outDir ?? manifest.build?.outDir ?? 'release');

    const cargo = await detectCargoProject(projectDir);
    const wantTauri = Boolean(opts.useTauri) || formats.includes('tauri');
    if (cargo) {
        await assertRustPreflightReady({
            'platform': platform,
            'arch': arch,
            'mirror': opts.mirror,
            'useTauri': wantTauri,
        });
    }

    // --- 存在 ClickGo 应用源码目录（app/）时先自动编译生成 app.cga ---
    await compileAppIfPresent(projectDir, webDir, manifest);
    if (cargo && wantTauri) {
        const tauriArgs = ['tauri', 'build'];
        // --- 仅将用户显式指定的、受 Tauri 支持的格式透传给 --bundles，避免把默认 tar.gz/zip 传给 cargo tauri ---
        if (opts.format !== undefined) {
            const tauriSupported = new Set<string>(['deb', 'appimage', 'nsis', 'dmg', 'app']);
            const bundles = formats.filter((f) => tauriSupported.has(f));
            if (bundles.length > 0) {
                tauriArgs.push('--bundles', bundles.join(','));
            }
        }
        const hostPlatform = normalizePlatform(process.platform);
        const hostArch = normalizeArch(process.arch);
        if ((platform !== hostPlatform) || (arch !== hostArch)) {
            tauriArgs.push('--target', rustTargetTriple(platform, arch));
        }
        const code = await runCommand('cargo', tauriArgs, cargo.cargoDir);
        if (code !== 0) {
            throw new Error(`cargo tauri build exited with code ${code}`);
        }
        const bundleDir = path.join(cargo.cargoDir, 'target', 'release', 'bundle');
        return {
            'mode': 'rust-tauri',
            'platform': platform,
            'arch': arch,
            'outDir': bundleDir,
            'artifacts': [bundleDir],
        };
    }

    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clickgo-native-pkg-'));
    try {
        const icon = await resolveIconPng(projectDir, webDir, manifest, opts.icon);
        const stagedWebDir = path.join(workDir, 'web');
        const webFilter = await buildWebStageFilter({
            'projectDir': projectDir,
            'webDir': webDir,
            'outDir': outDir,
            'workDir': workDir,
            'manifest': manifest,
            'cargoDir': cargo?.cargoDir,
        });
        await copyDirRecursive(webDir, stagedWebDir, webFilter);
        // --- 将图标写入 web/icon.png，使通用壳运行时的窗体图标与托盘图标无需重编 Rust 即可自动生效 ---
        if (icon && !(await pathExists(path.join(stagedWebDir, 'icon.png')))) {
            await fs.writeFile(path.join(stagedWebDir, 'icon.png'), icon.buffer);
        }

        let binaryPath: string;
        let mode: 'shell' | 'rust-cargo';
        if (cargo) {
            mode = 'rust-cargo';
            const hostPlatform = normalizePlatform(process.platform);
            const hostArch = normalizeArch(process.arch);
            const isCross = (platform !== hostPlatform) || (arch !== hostArch);
            const triple = rustTargetTriple(platform, arch);
            const cargoArgs = ['build', '--release'];
            if (isCross) {
                cargoArgs.push('--target', triple);
            }
            console.log(`Building custom Rust project (${cargo.binName})...`);
            const code = await runCommand('cargo', cargoArgs, cargo.cargoDir);
            if (code !== 0) {
                throw new Error(`cargo build --release exited with code ${code}`);
            }
            binaryPath = await resolveBuiltCargoBinary(cargo.cargoDir, cargo.binName, platform, triple, isCross);
        }
        else {
            mode = 'shell';
            binaryPath = await resolveShellBinary({
                'platform': platform,
                'arch': arch,
                'version': opts.shellVersion ?? manifest.build?.shellVersion,
                'shellPath': opts.shellPath,
                'mirror': opts.mirror,
            });
        }

        const slug = toSlug(manifest.id, manifest.name);
        const ctx: IBundleContext = {
            'manifest': manifest,
            'slug': slug,
            'version': manifest.version ?? '0.1.0',
            'description': manifest.build?.description ?? manifest.name,
            'author': manifest.build?.author ?? 'ClickGo App Author <noreply@example.com>',
            'categories': manifest.build?.categories ?? ['Utility'],
            'platform': platform,
            'arch': arch,
            'binaryPath': binaryPath,
            'stagedWebDir': stagedWebDir,
            'icon': icon,
            'outDir': outDir,
            'workDir': workDir,
            'mirror': opts.mirror,
        };

        await fs.mkdir(outDir, { 'recursive': true });
        let artifacts: string[];
        if (platform === 'linux') {
            artifacts = await packageLinux(ctx, formats);
        }
        else if (platform === 'win') {
            artifacts = await packageWindows(ctx, formats);
        }
        else {
            artifacts = await packageMac(ctx, formats);
        }

        return {
            'mode': mode,
            'platform': platform,
            'arch': arch,
            'outDir': outDir,
            'artifacts': artifacts,
        };
    }
    finally {
        await fs.rm(workDir, { 'recursive': true, 'force': true });
    }
}

/**
 * --- 免编译本地运行：支持运行自定义 Rust 项目、带 manifest.json 的目录或单个 .cga 文件 ---
 * @param opts 运行选项
 * @returns 子进程退出码
 */
export async function runNative(opts: INativeRunOptions): Promise<number> {
    const absTarget = path.resolve(opts.target);
    const st = await fs.stat(absTarget);

    if (st.isDirectory()) {
        const cargo = await detectCargoProject(absTarget);
        if (cargo) {
            await assertRustPreflightReady({
                'platform': normalizePlatform(process.platform),
                'arch': normalizeArch(process.arch),
                'mirror': opts.mirror,
                'useTauri': false,
            });
            try {
                const { webDir, manifest } = await locateManifestAndWebDir(absTarget);
                await compileAppIfPresent(absTarget, webDir, manifest);
            }
            catch {}
            return runCommand('cargo', ['run'], cargo.cargoDir);
        }
    }

    const platform = normalizePlatform(process.platform);
    const arch = normalizeArch(process.arch);

    let appDir: string;
    let tempDir: string | null = null;
    let manifestShellVersion: string | undefined;
    if (st.isFile() && absTarget.toLowerCase().endsWith('.cga')) {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clickgo-run-'));
        const fileName = path.basename(absTarget);
        const appName = fileName.replace(/\.cga$/i, '');
        const slug = toSlug(appName, appName);
        await fs.copyFile(absTarget, path.join(tempDir, fileName));
        const manifest: INativeManifest = {
            'id': `local.clickgo.${slug}`,
            'name': appName,
            'version': '0.1.0',
            'app': fileName,
            'clickgo': {
                'version': defaultClickGoVersion,
            },
            'window': {
                'frame': false,
                'quitOnClose': true,
            },
            'permissions': ['window.*', 'storage.app', 'db.app', 'system.*'],
            'pregrant': 'all',
        };
        await fs.writeFile(path.join(tempDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
        appDir = tempDir;
    }
    else {
        const targetDir = await normalizeProjectDir(absTarget);
        const { webDir, manifest } = await locateManifestAndWebDir(targetDir);
        manifestShellVersion = manifest.build?.shellVersion;
        await compileAppIfPresent(targetDir, webDir, manifest);
        appDir = webDir;
    }

    try {
        const shellBin = await resolveShellBinary({
            'platform': platform,
            'arch': arch,
            'version': opts.shellVersion ?? manifestShellVersion,
            'shellPath': opts.shellPath,
            'mirror': opts.mirror,
        });
        const args = ['--app-dir', appDir];
        for (const m of opts.mounts ?? []) {
            args.push('--mount', m);
        }
        return await runCommand(shellBin, args, process.cwd());
    }
    finally {
        if (tempDir) {
            await fs.rm(tempDir, { 'recursive': true, 'force': true });
        }
    }
}
