import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { pathExists } from './tools.js';
import type { IReleaseFeedOptions, IReleaseFeedResult } from './types.js';

interface IPlatformArtifactEntry {
    'url': string;
    'sha256': string;
}

interface ICgaFeedEntry {
    'version': string;
    'url': string;
    'sha256': string;
}

interface ILatestFeedJson {
    'version': string;
    'notes'?: string;
    'platforms': Record<string, IPlatformArtifactEntry>;
    'cga'?: ICgaFeedEntry;
}

/** --- 各平台优先匹配安装包顺序（Linux 保留兜底键并按格式拆出 -deb / -appimage 供按运行形态原地升级） --- */
const platformArtifactMatchers: Record<string, RegExp[]> = {
    'win-x64': [/-win-x64-setup\.exe$/i, /-win-x64\.msi$/i, /-win-x64\.zip$/i],
    'win-arm64': [/-win-arm64-setup\.exe$/i, /-win-arm64\.msi$/i, /-win-arm64\.zip$/i],
    'mac-arm64': [/-mac-arm64\.dmg$/i, /-mac-arm64\.zip$/i],
    'mac-x64': [/-mac-x64\.dmg$/i, /-mac-x64\.zip$/i],
    'linux-x64': [/-linux-x64\.AppImage$/i, /_amd64\.deb$/i, /-linux-x64\.tar\.gz$/i],
    'linux-x64-deb': [/_amd64\.deb$/i],
    'linux-x64-appimage': [/-linux-x64\.AppImage$/i],
    'linux-arm64': [/-linux-arm64\.AppImage$/i, /_arm64\.deb$/i, /-linux-arm64\.tar\.gz$/i],
    'linux-arm64-deb': [/_arm64\.deb$/i],
    'linux-arm64-appimage': [/-linux-arm64\.AppImage$/i],
};

async function sha256File(filePath: string): Promise<string> {
    const buf = await fs.readFile(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
}

async function readJsonIfExists(filePath: string): Promise<Record<string, any> | null> {
    if (!(await pathExists(filePath))) {
        return null;
    }
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, any>;
    }
    catch {
        return null;
    }
}

async function detectAppVersion(projectDir: string, fileNames: string[]): Promise<string | null> {
    const manifestCandidates = [
        path.join(projectDir, 'web', 'manifest.json'),
        path.join(projectDir, 'manifest.json'),
    ];
    for (const mp of manifestCandidates) {
        const json = await readJsonIfExists(mp);
        if (typeof json?.version === 'string' && json.version.trim()) {
            return json.version.trim().replace(/^v/i, '');
        }
    }
    for (const name of fileNames) {
        const match = /[-_](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[-_](?:win|mac|linux|amd64|arm64))/.exec(name);
        if (match) {
            return match[1];
        }
    }
    return null;
}

async function detectCgaVersion(projectDir: string): Promise<string | null> {
    const cfg = await readJsonIfExists(path.join(projectDir, 'app', 'config.json'));
    if (typeof cfg?.version === 'string' && cfg.version.trim()) {
        return cfg.version.trim().replace(/^v/i, '');
    }
    return null;
}

function normalizeBaseUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(`Invalid --base-url (${raw}): must start with https:// or http://.`);
    }
    return trimmed;
}

/**
 * --- 扫描打包目录并生成标准更新清单 latest.json 与校验文件 SHA256SUMS.txt ---
 * - 整包模式：匹配 6 端安装包，自动计算 SHA-256 写入 platforms 并写出 SHA256SUMS.txt。
 * - .cga 热更模式（传入 cgaPath）：保留已有 latest.json 的整包 version 与 platforms，仅更新 cga 字段。
 * @param opts 清单生成参数
 * @returns 生成文件路径、模式与版本摘要
 */
export async function generateReleaseFeed(opts: IReleaseFeedOptions): Promise<IReleaseFeedResult> {
    const artifactsDir = path.resolve(opts.artifactsDir);
    const outDir = path.resolve(opts.outDir ?? artifactsDir);
    const projectDir = path.resolve(opts.projectDir ?? process.cwd());
    const baseUrl = normalizeBaseUrl(opts.baseUrl);

    await fs.mkdir(artifactsDir, { 'recursive': true });
    await fs.mkdir(outDir, { 'recursive': true });

    const feedPath = path.join(outDir, 'latest.json');
    const checksumsPath = path.join(outDir, 'SHA256SUMS.txt');

    if (opts.cgaPath) {
        const srcCga = path.resolve(opts.cgaPath);
        if (!(await pathExists(srcCga))) {
            throw new Error(`CGA file not found: ${srcCga}`);
        }
        if (!srcCga.toLowerCase().endsWith('.cga')) {
            throw new Error(`Expected a .cga file for --cga, got: ${srcCga}`);
        }
        const cgaFileName = path.basename(srcCga);
        const destCga = path.join(artifactsDir, cgaFileName);
        if (path.resolve(destCga) !== srcCga) {
            await fs.copyFile(srcCga, destCga);
        }

        const cgaVersionRaw = opts.cgaVersion?.trim() ?? (await detectCgaVersion(projectDir));
        if (!cgaVersionRaw) {
            throw new Error(
                'Unable to determine .cga version. Pass --cga-version <ver> or set version in app/config.json.'
            );
        }
        const cgaVersion = cgaVersionRaw.replace(/^v/i, '');
        const cgaSha = await sha256File(destCga);

        // --- 优先读取已有 latest.json，确保不改动顶层桌面整包 version 与 platforms ---
        const existingFeed = (await readJsonIfExists(feedPath))
            ?? (outDir !== artifactsDir ? await readJsonIfExists(path.join(artifactsDir, 'latest.json')) : null);
        const desktopVersionRaw = opts.appVersion?.trim()
            ?? (typeof existingFeed?.version === 'string' ? existingFeed.version.trim() : undefined)
            ?? (await detectAppVersion(projectDir, []));
        if (!desktopVersionRaw) {
            throw new Error(
                'Unable to determine desktop app version. ' +
                'Keep an existing latest.json or pass --app-version <ver>.'
            );
        }

        const resolvedNotes = opts.notes
            ?? (typeof existingFeed?.notes === 'string' ? existingFeed.notes : undefined);
        const feed: ILatestFeedJson = {
            'version': desktopVersionRaw.replace(/^v/i, ''),
            ...(resolvedNotes ? { 'notes': resolvedNotes } : {}),
            'platforms': (existingFeed?.platforms && typeof existingFeed.platforms === 'object')
                ? (existingFeed.platforms as Record<string, IPlatformArtifactEntry>)
                : {},
            'cga': {
                'version': cgaVersion,
                'url': `${baseUrl}/${cgaFileName}`,
                'sha256': cgaSha,
            },
        };
        await fs.writeFile(feedPath, `${JSON.stringify(feed, null, 2)}\n`, 'utf8');
        await writeChecksums(artifactsDir, outDir, checksumsPath);

        return {
            'feedPath': feedPath,
            'checksumsPath': checksumsPath,
            'mode': 'cga',
            'version': feed.version,
            'platforms': Object.keys(feed.platforms),
            'cgaVersion': cgaVersion,
        };
    }

    const entries = await fs.readdir(artifactsDir, { 'withFileTypes': true });
    const fileNames = entries
        .filter((e) => e.isFile() && (e.name !== 'latest.json') && (e.name !== 'SHA256SUMS.txt'))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));

    const platforms: Record<string, IPlatformArtifactEntry> = {};
    const shaCache = new Map<string, string>();
    for (const [key, patterns] of Object.entries(platformArtifactMatchers)) {
        let matched: string | undefined;
        for (const re of patterns) {
            matched = fileNames.find((f) => re.test(f));
            if (matched) {
                break;
            }
        }
        if (matched) {
            let sha = shaCache.get(matched);
            if (!sha) {
                sha = await sha256File(path.join(artifactsDir, matched));
                shaCache.set(matched, sha);
            }
            platforms[key] = {
                'url': `${baseUrl}/${matched}`,
                'sha256': sha,
            };
        }
    }

    if (Object.keys(platforms).length === 0) {
        throw new Error(
            `No recognized desktop packages found in ${artifactsDir}. ` +
            'Run clickgo --native first or pass --cga <path> for a .cga-only hot update.'
        );
    }

    const appVersionRaw = opts.appVersion?.trim() ?? (await detectAppVersion(projectDir, fileNames));
    if (!appVersionRaw) {
        throw new Error(
            'Unable to determine desktop app version. ' +
            'Pass --app-version <ver> or run inside a project with manifest.json.'
        );
    }
    const version = appVersionRaw.replace(/^v/i, '');

    const feed: ILatestFeedJson = {
        'version': version,
        ...(opts.notes ? { 'notes': opts.notes } : {}),
        'platforms': platforms,
    };
    await fs.writeFile(feedPath, `${JSON.stringify(feed, null, 2)}\n`, 'utf8');
    await writeChecksums(artifactsDir, outDir, checksumsPath);

    return {
        'feedPath': feedPath,
        'checksumsPath': checksumsPath,
        'mode': 'full',
        'version': version,
        'platforms': Object.keys(platforms),
    };
}

async function writeChecksums(artifactsDir: string, outDir: string, checksumsPath: string): Promise<void> {
    const fileMap = new Map<string, string>();
    for (const entry of await fs.readdir(artifactsDir, { 'withFileTypes': true })) {
        if (entry.isFile() && (entry.name !== 'SHA256SUMS.txt')) {
            fileMap.set(entry.name, path.join(artifactsDir, entry.name));
        }
    }
    const latestInOut = path.join(outDir, 'latest.json');
    if (await pathExists(latestInOut)) {
        fileMap.set('latest.json', latestInOut);
    }

    const names = Array.from(fileMap.keys()).sort((a, b) => a.localeCompare(b));
    const lines: string[] = [];
    for (const name of names) {
        const filePath = fileMap.get(name)!;
        const hash = await sha256File(filePath);
        lines.push(`${hash}  ${name}`);
    }
    await fs.writeFile(checksumsPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
}
