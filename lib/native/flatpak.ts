import * as cp from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { buildLinuxIconsFromPng, type IPngInfo } from './icon.js';
import {
    defaultFlatpakRuntime,
    defaultFlatpakRuntimeVersion,
    defaultFlatpakSdk,
    flatpakArch,
} from './tools.js';
import type { INativeManifest, TArch } from './types.js';

// ================
// --- 公开类型 ---
// ================

export interface IFlatpakPackageOptions {
    'manifest': INativeManifest;
    'slug': string;
    'version': string;
    'description': string;
    'author': string;
    'categories': string[];
    'arch': TArch;
    'binaryBuffer': Buffer;
    'stagedWebDir': string;
    'icon': IPngInfo | null;
    'workDir': string;
    'outDir': string;
}

export interface IFlatpakRuntimeProbe {
    'flatpakInstalled': boolean;
    'builderInstalled': boolean;
    'runtime': string;
    'sdk': string;
    'runtimeVersion': string;
    'runtimeInstalled': boolean;
    'sdkInstalled': boolean;
}

// ================
// --- 辅助函数 ---
// ================

function escapeXml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function sanitizeSingleLine(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim();
}

function nonEmpty(value: string | undefined, fallback: string): string {
    const trimmed = value?.trim();
    return (trimmed && trimmed.length > 0) ? trimmed : fallback;
}

function execCapture(cmd: string, args: string[]): Promise<{ 'ok': boolean; 'stdout': string; }> {
    return new Promise((resolve) => {
        const child = cp.spawn(cmd, args, { 'stdio': ['ignore', 'pipe', 'ignore'] });
        let stdout = '';
        child.stdout?.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.on('error', () => {
            resolve({ 'ok': false, 'stdout': '' });
        });
        child.on('close', (code) => {
            resolve({ 'ok': code === 0, 'stdout': stdout });
        });
    });
}

function runCommand(cmd: string, args: string[], cwd: string): Promise<number> {
    return new Promise((resolve, reject) => {
        const child = cp.spawn(cmd, args, {
            'cwd': cwd,
            'stdio': 'inherit',
        });
        child.on('error', reject);
        child.on('close', (code) => {
            resolve(code ?? 1);
        });
    });
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
    await fs.mkdir(dest, { 'recursive': true });
    for (const item of await fs.readdir(src, { 'withFileTypes': true })) {
        const s = path.join(src, item.name);
        const d = path.join(dest, item.name);
        if (item.isDirectory()) {
            await copyDirRecursive(s, d);
        }
        else if (item.isFile()) {
            await fs.copyFile(s, d);
        }
    }
}

// ================
// --- 公开 API ---
// ================

/**
 * --- 规范化为合法的 Flatpak 反向域名 App ID（至少三段，各段以字母或下划线开头） ---
 * @param id manifest.id
 * @param slug 应用短名
 * @returns 符合 Flatpak / Flathub 要求的 App ID
 */
export function normalizeFlatpakAppId(id: string, slug: string): string {
    const rawParts = id.trim().split('.').filter(Boolean);
    const cleanSegment = (seg: string): string => {
        const replaced = seg.replace(/[^A-Za-z0-9_-]/g, '_');
        if (!replaced) {
            return 'app';
        }
        return /^[A-Za-z_]/.test(replaced) ? replaced : `_${replaced}`;
    };
    if (rawParts.length >= 3) {
        return rawParts.map(cleanSegment).join('.');
    }
    const tail = cleanSegment(slug || 'clickgo-app');
    if (rawParts.length === 2) {
        return `${cleanSegment(rawParts[0])}.${cleanSegment(rawParts[1])}.${tail}`;
    }
    return `io.clickgo.${tail}`;
}

/**
 * --- 根据 manifest.json 自动推导最小化 Flatpak finish-args 沙盒权限 ---
 * @param manifest 应用清单
 * @returns 去重后的 finish-args 数组
 */
export function deriveFlatpakFinishArgs(manifest: INativeManifest): string[] {
    const args: string[] = [
        '--share=ipc',
        '--socket=fallback-x11',
        '--socket=wayland',
        '--device=dri',
        '--share=network',
        '--talk-name=org.freedesktop.Notifications',
    ];
    const rawPerms: unknown[] = Array.isArray(manifest['permissions']) ? manifest['permissions'] : [];
    const permNames = rawPerms.map((item) => {
        if (typeof item === 'string') {
            return item;
        }
        if (item && typeof item === 'object' && typeof (item as { 'permission'?: unknown; }).permission === 'string') {
            return (item as { 'permission': string; }).permission;
        }
        return '';
    });
    const hasSecretPerm = permNames.some((p) => (p === '*') || (p === 'root') || p.startsWith('secret.'));
    if (hasSecretPerm) {
        args.push('--talk-name=org.freedesktop.secrets');
    }
    const trayEnabled = Boolean((manifest['tray'] as { 'enabled'?: boolean; } | undefined)?.enabled);
    if (trayEnabled) {
        args.push('--talk-name=org.kde.StatusNotifierWatcher');
    }
    const extra = manifest.build?.flatpak?.finishArgs;
    if (Array.isArray(extra)) {
        for (const item of extra) {
            if (typeof item === 'string' && item.trim() && !args.includes(item.trim())) {
                args.push(item.trim());
            }
        }
    }
    return args;
}

/**
 * --- 生成符合 Flatpak 规范的 .desktop 入口文件 ---
 * @param opts 应用信息与规范化 App ID
 * @returns desktop 文件内容
 */
export function buildFlatpakDesktopEntry(opts: {
    'appId': string;
    'name': string;
    'description': string;
    'slug': string;
    'categories': string[];
}): string {
    const cats = opts.categories.length > 0 ? opts.categories : ['Utility'];
    return [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${sanitizeSingleLine(opts.name)}`,
        `Comment=${sanitizeSingleLine(opts.description)}`,
        `Exec=${opts.slug} %U`,
        `Icon=${opts.appId}`,
        `StartupWMClass=${opts.slug}`,
        `Categories=${cats.map(sanitizeSingleLine).join(';')};`,
        'Terminal=false',
        '',
    ].join('\n');
}

/**
 * --- 生成符合 AppStream 1.0 规范的 .metainfo.xml（供 GNOME Software / Discover / Flathub 识别） ---
 * @param opts 应用元数据
 * @returns XML 文本
 */
export function buildFlatpakMetainfoXml(opts: {
    'appId': string;
    'name': string;
    'description': string;
    'author': string;
    'version': string;
    'releaseDate'?: string;
}): string {
    const date = opts.releaseDate ?? new Date().toISOString().slice(0, 10);
    const safeName = escapeXml(sanitizeSingleLine(opts.name));
    const safeDesc = escapeXml(sanitizeSingleLine(opts.description));
    const safeAuthor = escapeXml(sanitizeSingleLine(opts.author));
    const safeVer = escapeXml(sanitizeSingleLine(opts.version));
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<component type="desktop-application">',
        `  <id>${escapeXml(opts.appId)}</id>`,
        '  <metadata_license>CC0-1.0</metadata_license>',
        `  <name>${safeName}</name>`,
        `  <summary>${safeDesc}</summary>`,
        `  <developer_name>${safeAuthor}</developer_name>`,
        `  <launchable type="desktop-id">${escapeXml(opts.appId)}.desktop</launchable>`,
        '  <description>',
        `    <p>${safeDesc}</p>`,
        '  </description>',
        '  <releases>',
        `    <release version="${safeVer}" date="${escapeXml(date)}"/>`,
        '  </releases>',
        '</component>',
        '',
    ].join('\n');
}

/**
 * --- 生成可供 flatpak-builder 直接消费的标准 Flatpak 清单 JSON ---
 * @param opts 清单参数
 * @returns Flatpak 清单对象
 */
export function buildFlatpakManifestJson(opts: {
    'appId': string;
    'slug': string;
    'runtime': string;
    'runtimeVersion': string;
    'sdk': string;
    'finishArgs': string[];
    'iconDirs': string[];
}): Record<string, any> {
    const installCommands: string[] = [
        `install -Dm755 payload/${opts.slug} /app/lib/${opts.slug}/${opts.slug}`,
        `cp -r payload/web /app/lib/${opts.slug}/web`,
        'mkdir -p /app/bin',
        `ln -s /app/lib/${opts.slug}/${opts.slug} /app/bin/${opts.slug}`,
        `install -Dm644 payload/${opts.appId}.desktop /app/share/applications/${opts.appId}.desktop`,
        `install -Dm644 payload/${opts.appId}.metainfo.xml /app/share/metainfo/${opts.appId}.metainfo.xml`,
    ];
    for (const dir of opts.iconDirs) {
        installCommands.push(
            `install -Dm644 payload/icons/${dir}/${opts.appId}.png ` +
            `/app/share/icons/hicolor/${dir}/apps/${opts.appId}.png`
        );
    }
    return {
        'id': opts.appId,
        'runtime': opts.runtime,
        'runtime-version': opts.runtimeVersion,
        'sdk': opts.sdk,
        'command': opts.slug,
        'finish-args': opts.finishArgs,
        'modules': [
            {
                'name': opts.slug,
                'buildsystem': 'simple',
                'build-commands': installCommands,
                'sources': [
                    {
                        'type': 'dir',
                        'path': 'payload',
                        'dest': 'payload',
                    },
                ],
            },
        ],
    };
}

/**
 * --- 探测当前 Linux 宿主的 flatpak / flatpak-builder 及已安装的 GNOME Platform / SDK 版本 ---
 * @param arch 目标架构
 * @param preferredRuntime 自定义底座名称
 * @param preferredSdk 自定义 SDK 名称
 * @param preferredVersion 自定义底座版本（省略时自动匹配本机最高已安装版本）
 * @returns 探测结果
 */
export async function probeFlatpakEnvironment(
    arch: TArch,
    preferredRuntime: string = defaultFlatpakRuntime,
    preferredSdk: string = defaultFlatpakSdk,
    preferredVersion?: string
): Promise<IFlatpakRuntimeProbe> {
    const fpArch = flatpakArch(arch);
    const [fpRes, builderRes] = await Promise.all([
        execCapture('flatpak', ['--version']),
        execCapture('flatpak-builder', ['--version']),
    ]);
    const fallbackVersion = nonEmpty(preferredVersion, defaultFlatpakRuntimeVersion);
    if (!fpRes.ok) {
        return {
            'flatpakInstalled': false,
            'builderInstalled': builderRes.ok,
            'runtime': preferredRuntime,
            'sdk': preferredSdk,
            'runtimeVersion': fallbackVersion,
            'runtimeInstalled': false,
            'sdkInstalled': false,
        };
    }
    const listRes = await execCapture('flatpak', ['list', '--runtime', '--columns=application,arch,branch']);
    const runtimeBranches = new Set<string>();
    const sdkBranches = new Set<string>();
    if (listRes.ok) {
        for (const rawLine of listRes.stdout.split(/\r?\n/)) {
            const cols = rawLine.trim().split(/\s+/);
            if (cols.length < 3 || cols[1] !== fpArch) {
                continue;
            }
            if (cols[0] === preferredRuntime) {
                runtimeBranches.add(cols[2]);
            }
            else if (cols[0] === preferredSdk) {
                sdkBranches.add(cols[2]);
            }
        }
    }
    let resolvedVersion = fallbackVersion;
    if (!preferredVersion?.trim()) {
        const both = Array.from(runtimeBranches)
            .filter((b) => sdkBranches.has(b))
            .sort((a, b) => Number(b) - Number(a) || b.localeCompare(a));
        if (both.length > 0) {
            resolvedVersion = both[0];
        }
        else if (runtimeBranches.size > 0) {
            const onlyRt = Array.from(runtimeBranches)
                .sort((a, b) => Number(b) - Number(a) || b.localeCompare(a));
            resolvedVersion = onlyRt[0];
        }
    }
    return {
        'flatpakInstalled': true,
        'builderInstalled': builderRes.ok,
        'runtime': preferredRuntime,
        'sdk': preferredSdk,
        'runtimeVersion': resolvedVersion,
        'runtimeInstalled': runtimeBranches.has(resolvedVersion),
        'sdkInstalled': sdkBranches.has(resolvedVersion),
    };
}

/**
 * --- 打包 Linux Flatpak：具备 flatpak-builder + 底座时直接产出单文件 .flatpak，否则导出可构建目录 ---
 * @param opts Flatpak 打包上下文
 * @returns 生成的产物路径（.flatpak 或 .flatpak-stage 目录）
 */
export async function packageFlatpak(opts: IFlatpakPackageOptions): Promise<string> {
    const appId = normalizeFlatpakAppId(opts.manifest.id, opts.slug);
    const fpCfg = opts.manifest.build?.flatpak;
    const runtime = nonEmpty(fpCfg?.runtime, defaultFlatpakRuntime);
    const sdk = nonEmpty(fpCfg?.sdk, defaultFlatpakSdk);
    const probe = process.platform === 'linux'
        ? await probeFlatpakEnvironment(opts.arch, runtime, sdk, fpCfg?.runtimeVersion)
        : {
            'flatpakInstalled': false,
            'builderInstalled': false,
            'runtime': runtime,
            'sdk': sdk,
            'runtimeVersion': nonEmpty(fpCfg?.runtimeVersion, defaultFlatpakRuntimeVersion),
            'runtimeInstalled': false,
            'sdkInstalled': false,
        };

    const stageDir = path.join(opts.workDir, `${opts.slug}-flatpak-stage`);
    const payloadDir = path.join(stageDir, 'payload');
    await fs.rm(stageDir, { 'recursive': true, 'force': true });
    await fs.mkdir(payloadDir, { 'recursive': true });

    const binPath = path.join(payloadDir, opts.slug);
    await fs.writeFile(binPath, opts.binaryBuffer);
    if (process.platform !== 'win32') {
        await fs.chmod(binPath, 0o755);
    }
    await copyDirRecursive(opts.stagedWebDir, path.join(payloadDir, 'web'));

    const desktopContent = buildFlatpakDesktopEntry({
        'appId': appId,
        'name': opts.manifest.name,
        'description': opts.description,
        'slug': opts.slug,
        'categories': opts.categories,
    });
    await fs.writeFile(path.join(payloadDir, `${appId}.desktop`), desktopContent, 'utf8');

    const metainfoContent = buildFlatpakMetainfoXml({
        'appId': appId,
        'name': opts.manifest.name,
        'description': opts.description,
        'author': opts.author,
        'version': opts.version,
    });
    await fs.writeFile(path.join(payloadDir, `${appId}.metainfo.xml`), metainfoContent, 'utf8');

    const iconDirs: string[] = [];
    if (opts.icon) {
        const linuxIcons = buildLinuxIconsFromPng(opts.icon);
        for (const item of linuxIcons) {
            const iconDir = path.join(payloadDir, 'icons', item.dir);
            await fs.mkdir(iconDir, { 'recursive': true });
            await fs.writeFile(path.join(iconDir, `${appId}.png`), item.buffer);
            iconDirs.push(item.dir);
        }
    }

    const finishArgs = deriveFlatpakFinishArgs(opts.manifest);
    const flatpakManifest = buildFlatpakManifestJson({
        'appId': appId,
        'slug': opts.slug,
        'runtime': probe.runtime,
        'runtimeVersion': probe.runtimeVersion,
        'sdk': probe.sdk,
        'finishArgs': finishArgs,
        'iconDirs': iconDirs,
    });
    const manifestPath = path.join(stageDir, `${appId}.json`);
    await fs.writeFile(manifestPath, `${JSON.stringify(flatpakManifest, null, 4)}\n`, 'utf8');

    const fpArch = flatpakArch(opts.arch);
    const bundleName = `${opts.slug}-${opts.version}-linux-${opts.arch}.flatpak`;
    const canBuildHere = process.platform === 'linux'
        && probe.flatpakInstalled
        && probe.builderInstalled
        && probe.runtimeInstalled
        && probe.sdkInstalled;

    if (canBuildHere) {
        const buildDir = path.join(opts.workDir, `${opts.slug}-flatpak-build`);
        const repoDir = path.join(opts.workDir, `${opts.slug}-flatpak-repo`);
        await fs.rm(buildDir, { 'recursive': true, 'force': true });
        await fs.rm(repoDir, { 'recursive': true, 'force': true });
        const buildCode = await runCommand(
            'flatpak-builder',
            ['--force-clean', `--arch=${fpArch}`, `--repo=${repoDir}`, buildDir, manifestPath],
            stageDir
        );
        if (buildCode !== 0) {
            throw new Error(`flatpak-builder exited with code ${buildCode}`);
        }
        await fs.mkdir(opts.outDir, { 'recursive': true });
        const outFlatpak = path.join(opts.outDir, bundleName);
        const bundleCode = await runCommand(
            'flatpak',
            ['build-bundle', `--arch=${fpArch}`, repoDir, outFlatpak, appId],
            stageDir
        );
        if (bundleCode !== 0) {
            throw new Error(`flatpak build-bundle exited with code ${bundleCode}`);
        }
        return outFlatpak;
    }

    const fallbackDir = path.join(opts.outDir, `${opts.slug}-${opts.version}-linux-${opts.arch}.flatpak-stage`);
    await fs.rm(fallbackDir, { 'recursive': true, 'force': true });
    await copyDirRecursive(stageDir, fallbackDir);
    const readme = [
        `Flatpak build stage for ${opts.manifest.name} (${appId})`,
        '',
        'Run on a Linux machine with flatpak-builder and the GNOME runtime installed:',
        `  flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo`,
        `  flatpak install --user -y flathub ${probe.runtime}//${probe.runtimeVersion} ${probe.sdk}//${probe.runtimeVersion}`,
        `  flatpak-builder --force-clean --arch=${fpArch} --repo=repo build-dir ${appId}.json`,
        `  flatpak build-bundle --arch=${fpArch} repo ../${bundleName} ${appId}`,
        '',
    ].join('\n');
    await fs.writeFile(path.join(fallbackDir, 'README.txt'), readme, 'utf8');
    const reason = process.platform !== 'linux'
        ? 'requires a Linux host'
        : (!probe.builderInstalled
            ? 'flatpak-builder not installed'
            : `missing Flatpak runtime ${probe.runtime}//${probe.runtimeVersion} or ${probe.sdk}//${probe.runtimeVersion}`);
    console.warn(`Flatpak bundle skipped (${reason}); staged ready-to-build project at ${fallbackDir}.`);
    return fallbackDir;
}
