import * as fs from 'fs/promises';
import * as path from 'path';
import { extractTarGz, extractZip } from './archive.js';
import { buildDownloadCandidates, downloadFileWithFallback, getCompilerCacheDir } from './tools.js';
import type { TArch, TPlatform } from './types.js';

/** --- 默认拉取的预编译通用壳版本（可在 manifest.json 的 build.shellVersion 或 --shell-version 覆盖） --- */
export const defaultShellVersion = '4.0.10';

/** --- 官方预编译通用壳 GitHub Release 下载基址 --- */
const officialReleaseBase = 'https://github.com/maiyun/clickgo-native/releases/download';

/** --- 返回指定平台的预编译通用壳二进制名 --- */
export function getShellBinaryName(platform: TPlatform): string {
    return platform === 'win' ? 'clickgo-native-shell.exe' : 'clickgo-native-shell';
}

/** --- 返回指定平台与架构的 Release 压缩包文件名 --- */
export function getShellArtifactName(platform: TPlatform, arch: TArch): string {
    const ext = platform === 'win' ? 'zip' : 'tar.gz';
    return `clickgo-native-shell-${platform}-${arch}.${ext}`;
}

/** --- 返回通用壳在用户缓存目录中的预期二进制路径（供 doctor 检测） --- */
export function getCachedShellPath(platform: TPlatform, arch: TArch, version?: string): string {
    const ver = (version ?? defaultShellVersion).replace(/^v/, '');
    return getCompilerCacheDir('shell', ver, `${platform}-${arch}`, getShellBinaryName(platform));
}

async function fetchExpectedSha256FromUrl(checksumUrl: string, artifactName: string): Promise<string | undefined> {
    try {
        const resp = await fetch(checksumUrl, {
            'redirect': 'follow',
            'signal': AbortSignal.timeout(15_000),
        });
        if (!resp.ok) {
            return undefined;
        }
        const text = await resp.text();
        const line = text.split(/\r?\n/).find((l) => l.trim().endsWith(` ${artifactName}`) || l.trim().endsWith(`*${artifactName}`));
        if (!line) {
            return undefined;
        }
        const expected = line.trim().split(/\s+/)[0].toLowerCase();
        return /^[0-9a-f]{64}$/.test(expected) ? expected : undefined;
    }
    catch {
        return undefined;
    }
}

async function resolveExpectedShellSha256(opts: {
    'tag': string;
    'artifactName': string;
    'mirror'?: string;
}): Promise<string> {
    const officialChecksumUrl = `${officialReleaseBase}/${opts.tag}/SHA256SUMS.txt`;
    const mirrorCandidates = buildDownloadCandidates({
        'officialUrl': officialChecksumUrl,
        'mirror': opts.mirror,
        'customMirrorPath': `${opts.tag}/SHA256SUMS.txt`,
        'customMirrorEnv': 'CLICKGO_NATIVE_MIRROR',
    });
    // --- 自定义直连镜像（如私有内网源）按配置地址拉取；公共代理（--mirror cn）优先尝试官方校验文件防代理伪造 ---
    const ordered = (opts.mirror?.trim() === 'cn')
        ? [officialChecksumUrl, ...mirrorCandidates.filter((u) => u !== officialChecksumUrl)]
        : mirrorCandidates;

    for (const url of ordered) {
        const sha = await fetchExpectedSha256FromUrl(url, opts.artifactName);
        if (sha) {
            return sha;
        }
    }
    throw new Error(
        `Unable to verify SHA-256 for ${opts.artifactName}: SHA256SUMS.txt did not contain a valid checksum.`
    );
}

/**
 * --- 获取可运行的预编译通用壳二进制路径：优先本地覆盖，其次用户缓存，缺失则自动拉取 ---
 * @param opts 目标平台、架构、版本、本地路径覆盖及镜像
 * @returns 通用壳可执行文件绝对路径
 */
export async function resolveShellBinary(opts: {
    'platform': TPlatform;
    'arch': TArch;
    'version'?: string;
    'shellPath'?: string;
    'mirror'?: string;
}): Promise<string> {
    const explicit = opts.shellPath ?? process.env.CLICKGO_NATIVE_SHELL;
    if (explicit) {
        const resolved = path.resolve(explicit);
        await fs.access(resolved);
        return resolved;
    }

    const version = (opts.version ?? defaultShellVersion).replace(/^v/i, '');
    const binName = getShellBinaryName(opts.platform);
    const cachedBin = getCachedShellPath(opts.platform, opts.arch, version);
    const cacheDir = path.dirname(cachedBin);
    try {
        await fs.access(cachedBin);
        return cachedBin;
    }
    catch {}

    const tag = `v${version}`;
    const artifactName = getShellArtifactName(opts.platform, opts.arch);
    const officialUrl = `${officialReleaseBase}/${tag}/${artifactName}`;
    const candidates = buildDownloadCandidates({
        'officialUrl': officialUrl,
        'mirror': opts.mirror,
        'customMirrorPath': `${tag}/${artifactName}`,
        'customMirrorEnv': 'CLICKGO_NATIVE_MIRROR',
    });
    console.log(`Downloading ClickGo Native Shell v${version} (${opts.platform}-${opts.arch})...`);

    await fs.mkdir(path.dirname(cacheDir), { 'recursive': true });
    const tempDir = await fs.mkdtemp(path.join(path.dirname(cacheDir), '.dl-'));
    try {
        const expectedSha256 = await resolveExpectedShellSha256({
            'tag': tag,
            'artifactName': artifactName,
            'mirror': opts.mirror,
        });
        const archivePath = path.join(tempDir, artifactName);
        await downloadFileWithFallback(candidates, archivePath, expectedSha256);

        const extractDir = path.join(tempDir, 'out');
        if (artifactName.endsWith('.zip')) {
            await extractZip(archivePath, extractDir);
        }
        else {
            await extractTarGz(archivePath, extractDir);
        }

        const extractedBin = path.join(extractDir, binName);
        await fs.access(extractedBin);
        if (process.platform !== 'win32') {
            await fs.chmod(extractedBin, 0o755);
        }
        await fs.rm(cacheDir, { 'recursive': true, 'force': true });
        await fs.mkdir(cacheDir, { 'recursive': true });
        await fs.copyFile(extractedBin, cachedBin);
        if (process.platform !== 'win32') {
            await fs.chmod(cachedBin, 0o755);
        }
        return cachedBin;
    }
    catch (err: any) {
        throw new Error(
            `Unable to obtain prebuilt shell (${artifactName}): ${err?.message ?? String(err)}. ` +
            'Pass --shell <path> to use a locally compiled clickgo-native-shell binary.'
        );
    }
    finally {
        await fs.rm(tempDir, { 'recursive': true, 'force': true });
    }
}
