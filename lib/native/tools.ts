import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { extractZip } from './archive.js';
import type { TArch, TFormat, TPlatform } from './types.js';

// =======================
// --- 公共平台与格式解析 ---
// =======================

/**
 * --- 判断本地路径是否存在 ---
 * @param p 本地路径
 * @returns 是否可访问
 */
export async function pathExists(p: string): Promise<boolean> {
    try {
        await fs.access(p);
        return true;
    }
    catch {
        return false;
    }
}

/** --- 规范化目标平台名称 --- */
export function normalizePlatform(input?: string): TPlatform {
    const raw = (input ?? process.platform).toLowerCase();
    if ((raw === 'win') || (raw === 'win32') || (raw === 'windows')) {
        return 'win';
    }
    if ((raw === 'mac') || (raw === 'darwin') || (raw === 'macos') || (raw === 'osx')) {
        return 'mac';
    }
    if (raw === 'linux') {
        return 'linux';
    }
    throw new Error(`Unsupported platform: ${input ?? raw}. Expected linux, win, or mac.`);
}

/** --- 规范化目标 CPU 架构 --- */
export function normalizeArch(input?: string): TArch {
    const raw = (input ?? process.arch).toLowerCase();
    if ((raw === 'x64') || (raw === 'amd64') || (raw === 'x86_64')) {
        return 'x64';
    }
    if ((raw === 'arm64') || (raw === 'aarch64')) {
        return 'arm64';
    }
    throw new Error(`Unsupported architecture: ${input ?? raw}. Expected x64 or arm64.`);
}

/** --- 解析 --platform / --arch 组合，支持传 all 展开多平台或多架构矩阵 --- */
export function resolveTargetMatrix(
    platformInput?: string,
    archInput?: string
): Array<{ 'platform': TPlatform; 'arch': TArch; }> {
    const platforms: TPlatform[] = platformInput?.trim().toLowerCase() === 'all'
        ? ['linux', 'win', 'mac']
        : [normalizePlatform(platformInput)];
    const archs: TArch[] = archInput?.trim().toLowerCase() === 'all'
        ? ['x64', 'arm64']
        : [normalizeArch(archInput)];
    const out: Array<{ 'platform': TPlatform; 'arch': TArch; }> = [];
    for (const platform of platforms) {
        for (const arch of archs) {
            out.push({ 'platform': platform, 'arch': arch });
        }
    }
    return out;
}

/** --- 返回目标平台的默认输出格式列表（本机打包默认含原生安装包，跨 OS 自动回落免依赖格式） --- */
export function defaultFormatsFor(platform: TPlatform): TFormat[] {
    if (platform === 'linux') {
        return process.platform === 'linux' ? ['deb', 'tar.gz', 'appimage'] : ['deb', 'tar.gz'];
    }
    if (platform === 'win') {
        return process.platform === 'win32' ? ['zip', 'nsis'] : ['zip'];
    }
    return process.platform === 'darwin' ? ['dmg', 'zip'] : ['zip'];
}

/**
 * --- 解析并校验输出格式列表（统一支持 exe -> nsis、tgz -> tar.gz 别名） ---
 * @param input 命令行传入格式
 * @param platform 目标平台
 * @param fallbackTargets manifest.build.targets 中配置的默认格式
 * @returns 去重且合法的格式列表
 */
export function parseFormats(
    input: string | string[] | undefined,
    platform: TPlatform,
    fallbackTargets?: TFormat[]
): TFormat[] {
    const allowed = new Set<string>([
        'deb', 'tar.gz', 'appimage', 'flatpak', 'zip', 'nsis', 'dmg', 'app', 'dir', 'tauri',
    ]);
    let rawList: string[];
    if (Array.isArray(input)) {
        rawList = input.flatMap((s) => s.split(','));
    }
    else if (typeof input === 'string' && input.trim()) {
        rawList = input.split(',');
    }
    else if (fallbackTargets && (fallbackTargets.length > 0)) {
        rawList = fallbackTargets;
    }
    else {
        rawList = defaultFormatsFor(platform);
    }

    const out: TFormat[] = [];
    for (const item of rawList) {
        const lower = item.trim().toLowerCase();
        if (!lower) {
            continue;
        }
        const norm = lower === 'exe' ? 'nsis' : (lower === 'tgz' ? 'tar.gz' : lower);
        if (!allowed.has(norm)) {
            throw new Error(`Unsupported output format: ${item}`);
        }
        if (!out.includes(norm as TFormat)) {
            out.push(norm as TFormat);
        }
    }
    return out.length > 0 ? out : defaultFormatsFor(platform);
}

/** --- 映射目标平台与架构为标准 Rust target triple --- */
export function rustTargetTriple(platform: TPlatform, arch: TArch): string {
    if (platform === 'linux') {
        return arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
    }
    if (platform === 'win') {
        return arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    }
    return arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
}

/** --- 默认 Flatpak GNOME 底座（内置 GTK 3 + WebKitGTK 4.1） --- */
export const defaultFlatpakRuntime = 'org.gnome.Platform';
export const defaultFlatpakSdk = 'org.gnome.Sdk';
export const defaultFlatpakRuntimeVersion = '48';

/** --- 将架构映射为 Flatpak 架构标识 --- */
export function flatpakArch(arch: TArch): 'x86_64' | 'aarch64' {
    return arch === 'arm64' ? 'aarch64' : 'x86_64';
}

/** --- 中国大陆 GitHub Release 加速代理回退列表（配合 SHA-256 校验防篡改） --- */
export const cnGithubProxies = [
    'https://gh-proxy.com',
    'https://ghfast.top',
];

/** --- 预编译 appimagetool 版本及官方 Release SHA-256 --- */
export const appImageToolVersion = '1.9.1';

const appImageToolSpecs: Record<TArch, { 'fileName': string; 'sha256': string; }> = {
    'x64': {
        'fileName': 'appimagetool-x86_64.AppImage',
        'sha256': 'ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0',
    },
    'arm64': {
        'fileName': 'appimagetool-aarch64.AppImage',
        'sha256': 'd6a061996de690434996c2a523eafedd0a23780aaf02d69ce364537e71607e94',
    },
};

/** --- 预编译 AppImage type2-runtime 固定版本与官方 Release SHA-256（用于 Linux 跨架构出 AppImage） --- */
export const appImageRuntimeVersion = '20251108';

const appImageRuntimeSpecs: Record<TArch, { 'fileName': string; 'sha256': string; }> = {
    'x64': {
        'fileName': 'runtime-x86_64',
        'sha256': '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d',
    },
    'arm64': {
        'fileName': 'runtime-aarch64',
        'sha256': '00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444',
    },
};

/** --- Windows 便携版 NSIS 官方归档与 SHA-256（复用 Tauri 官方维护的 portable NSIS 3.08） --- */
export const portableNsisUrl = 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3/nsis-3.zip';
export const portableNsisSha256 = '1bb9fc85ee5b220d3869325dbb9d191dfe6537070f641c30fbb275c97051fd0c';

/**
 * --- 获取当前系统的用户缓存根目录（全局安装 CLI 时无需写入全局 node_modules） ---
 * @returns 用户可写缓存根目录
 */
export function getCacheRoot(): string {
    if (process.env.CLICKGO_NATIVE_CACHE) {
        return process.env.CLICKGO_NATIVE_CACHE;
    }
    if (process.platform === 'win32') {
        return process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Caches');
    }
    return process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
}

/**
 * --- 返回 clickgo-compiler 专属缓存子目录 ---
 * @param segments 子路径片段
 * @returns 完整缓存路径
 */
export function getCompilerCacheDir(...segments: string[]): string {
    return path.join(getCacheRoot(), 'clickgo-compiler', ...segments);
}

/**
 * --- 按镜像参数构造有序下载候选列表 ---
 * @param opts 官方 URL、镜像配置及自定义镜像相对路径
 * @returns 按优先级排序的下载 URL 列表
 */
export function buildDownloadCandidates(opts: {
    'officialUrl': string;
    'mirror'?: string;
    'customMirrorPath'?: string;
    'customMirrorEnv'?: string;
}): string[] {
    const mirror = opts.mirror?.trim();
    if (mirror && /^https?:\/\//i.test(mirror)) {
        const clean = mirror.replace(/\/+$/, '');
        if (opts.customMirrorPath) {
            return [`${clean}/${opts.customMirrorPath.replace(/^\/+/, '')}`];
        }
        return [`${clean}/${opts.officialUrl}`];
    }
    if (mirror === 'cn') {
        const urls: string[] = [];
        const envVal = opts.customMirrorEnv ? process.env[opts.customMirrorEnv]?.trim() : undefined;
        if (envVal && /^https?:\/\//i.test(envVal)) {
            const cleanEnv = envVal.replace(/\/+$/, '');
            if (opts.customMirrorPath) {
                urls.push(`${cleanEnv}/${opts.customMirrorPath.replace(/^\/+/, '')}`);
            }
            else {
                urls.push(`${cleanEnv}/${opts.officialUrl}`);
            }
        }
        for (const proxy of cnGithubProxies) {
            urls.push(`${proxy}/${opts.officialUrl}`);
        }
        urls.push(opts.officialUrl);
        return urls;
    }
    return [opts.officialUrl];
}

/**
 * --- 按候选列表依次下载文件并可选强制校验 SHA-256 ---
 * @param candidates 候选 URL 列表
 * @param destFile 本地目标文件路径
 * @param expectedSha256 可选的预期 64 位小写 SHA-256
 * @returns 实际下载成功的 URL
 */
export async function downloadFileWithFallback(
    candidates: string[],
    destFile: string,
    expectedSha256?: string
): Promise<string> {
    const errors: string[] = [];
    for (const url of candidates) {
        try {
            const resp = await fetch(url, {
                'redirect': 'follow',
                'signal': AbortSignal.timeout(120_000),
            });
            if (!resp.ok) {
                errors.push(`${url} -> HTTP ${resp.status} ${resp.statusText}`);
                continue;
            }
            const buf = Buffer.from(await resp.arrayBuffer());
            if (expectedSha256) {
                const actual = crypto.createHash('sha256').update(buf).digest('hex');
                if (actual !== expectedSha256.toLowerCase()) {
                    errors.push(`${url} -> SHA-256 mismatch (expected ${expectedSha256}, got ${actual})`);
                    continue;
                }
            }
            await fs.mkdir(path.dirname(destFile), { 'recursive': true });
            await fs.writeFile(destFile, buf);
            return url;
        }
        catch (err: any) {
            const detail = err?.cause?.message ? `${err.message}: ${err.cause.message}` : (err?.message ?? String(err));
            errors.push(`${url} -> ${detail}`);
        }
    }
    throw new Error(`All download candidates failed:\n  - ${errors.join('\n  - ')}`);
}

/**
 * --- 检测外部命令是否在 PATH 中可执行 ---
 * @param cmd 命令名
 * @param args 探测参数
 * @returns 是否可执行（仅判断进程是否可启动，不要求返回码为 0）
 */
export async function commandInPath(cmd: string, args: string[] = ['--version']): Promise<boolean> {
    return new Promise((resolve) => {
        const child = cp.spawn(cmd, args, { 'stdio': 'ignore' });
        child.on('error', () => {
            resolve(false);
        });
        child.on('close', () => {
            resolve(true);
        });
    });
}

async function findFileRecursive(root: string, fileNameLower: string): Promise<string | null> {
    let entries;
    try {
        entries = await fs.readdir(root, { 'withFileTypes': true });
    }
    catch {
        return null;
    }
    for (const entry of entries) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) {
            const nested = await findFileRecursive(full, fileNameLower);
            if (nested) {
                return nested;
            }
        }
        else if (entry.name.toLowerCase() === fileNameLower) {
            return full;
        }
    }
    return null;
}

// =======================
// --- appimagetool 工具 ---
// =======================

/**
 * --- 返回本机已就绪的 appimagetool 路径（不触发网络下载，供 doctor 与缓存复用） ---
 * @param arch 目标 Linux 架构
 * @returns 可执行路径与来源，未找到则返回 null
 */
export async function findExistingAppImageTool(arch: TArch): Promise<{ 'bin': string; 'source': string; } | null> {
    const envBin = process.env.CLICKGO_APPIMAGETOOL_BIN?.trim();
    if (envBin && (await pathExists(path.resolve(envBin)))) {
        return { 'bin': path.resolve(envBin), 'source': 'env (CLICKGO_APPIMAGETOOL_BIN)' };
    }
    if (await commandInPath('appimagetool', ['--version'])) {
        return { 'bin': 'appimagetool', 'source': 'PATH' };
    }
    const spec = appImageToolSpecs[arch];
    const cached = getCompilerCacheDir('tools', 'appimagetool', appImageToolVersion, spec.fileName);
    if (await pathExists(cached)) {
        return { 'bin': cached, 'source': 'cache' };
    }
    return null;
}

/**
 * --- 解析并按需自动缓存 Linux 宿主机架构的 appimagetool（强校验 SHA-256） ---
 * @param arch 宿主机架构（默认 process.arch；跨架构打包仍使用宿主机工具并搭配目标 runtime）
 * @param mirror 镜像参数
 * @returns 可执行路径；非 Linux 宿主机返回 null
 */
export async function resolveAppImageTool(arch?: TArch, mirror?: string): Promise<string | null> {
    if (process.platform !== 'linux') {
        return null;
    }
    const hostArch = arch ?? normalizeArch(process.arch);
    const existing = await findExistingAppImageTool(hostArch);
    if (existing) {
        return existing.bin;
    }
    const spec = appImageToolSpecs[hostArch];
    const cacheDir = getCompilerCacheDir('tools', 'appimagetool', appImageToolVersion);
    const cached = path.join(cacheDir, spec.fileName);
    const officialUrl = `https://github.com/AppImage/appimagetool/releases/download/${appImageToolVersion}/${spec.fileName}`;
    const candidates = buildDownloadCandidates({
        'officialUrl': officialUrl,
        'mirror': mirror,
        'customMirrorEnv': 'CLICKGO_TOOLS_MIRROR',
    });

    await fs.mkdir(cacheDir, { 'recursive': true });
    const tempFile = path.join(cacheDir, `.dl-${Date.now()}-${spec.fileName}`);
    try {
        console.log(`Downloading appimagetool v${appImageToolVersion} (${hostArch}) to user cache...`);
        await downloadFileWithFallback(candidates, tempFile, spec.sha256);
        await fs.chmod(tempFile, 0o755);
        await fs.rename(tempFile, cached);
        return cached;
    }
    finally {
        await fs.rm(tempFile, { 'force': true });
    }
}

/**
 * --- 解析并按需自动缓存指定目标架构的 AppImage type2-runtime（用于 Linux 跨架构打包，强校验 SHA-256） ---
 * @param targetArch 目标 Linux 架构（x64 / arm64）
 * @param mirror 镜像参数
 * @returns runtime 文件绝对路径
 */
export async function resolveAppImageRuntime(targetArch: TArch, mirror?: string): Promise<string> {
    const spec = appImageRuntimeSpecs[targetArch];
    const cacheDir = getCompilerCacheDir('tools', 'appimage-runtime', appImageRuntimeVersion);
    const cached = path.join(cacheDir, spec.fileName);
    if (await pathExists(cached)) {
        return cached;
    }
    const officialUrl =
        `https://github.com/AppImage/type2-runtime/releases/download/${appImageRuntimeVersion}/${spec.fileName}`;
    const candidates = buildDownloadCandidates({
        'officialUrl': officialUrl,
        'mirror': mirror,
        'customMirrorEnv': 'CLICKGO_TOOLS_MIRROR',
    });

    await fs.mkdir(cacheDir, { 'recursive': true });
    const tempFile = path.join(cacheDir, `.dl-${Date.now()}-${spec.fileName}`);
    try {
        console.log(`Downloading AppImage runtime ${appImageRuntimeVersion} (${targetArch}) to user cache...`);
        await downloadFileWithFallback(candidates, tempFile, spec.sha256);
        await fs.rename(tempFile, cached);
        return cached;
    }
    finally {
        await fs.rm(tempFile, { 'force': true });
    }
}

// ====================
// --- NSIS 工具管理 ---
// ====================

/**
 * --- 返回本机已就绪的 makensis 路径（不触发网络下载，支持复用已有 Tauri 便携 NSIS 缓存） ---
 * @returns 可执行路径与来源，未找到则返回 null
 */
export async function findExistingMakensis(): Promise<{ 'bin': string; 'source': string; } | null> {
    const envBin = process.env.CLICKGO_MAKENSIS_BIN?.trim();
    if (envBin && (await pathExists(path.resolve(envBin)))) {
        return { 'bin': path.resolve(envBin), 'source': 'env (CLICKGO_MAKENSIS_BIN)' };
    }
    if (await commandInPath('makensis', ['-VERSION'])) {
        return { 'bin': 'makensis', 'source': 'PATH' };
    }
    if (process.platform === 'win32') {
        const ownCacheDir = getCompilerCacheDir('tools', 'nsis-3');
        const ownBin = await findFileRecursive(ownCacheDir, 'makensis.exe');
        if (ownBin && (await pathExists(path.join(ownCacheDir, 'Stubs')))) {
            return { 'bin': ownBin, 'source': 'cache' };
        }
        // --- 检查 Windows 标准 NSIS 安装目录（如 GitHub Actions windows-latest 预装但未加入 PATH） ---
        const programFilesCandidates = [
            process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'NSIS', 'makensis.exe') : '',
            process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'NSIS', 'makensis.exe') : '',
        ].filter(Boolean);
        for (const candidate of programFilesCandidates) {
            if (await pathExists(candidate)) {
                return { 'bin': candidate, 'source': 'system install' };
            }
        }
        // --- 复用用户机器上已缓存的 Tauri NSIS，避免重复下载 ---
        const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
        const tauriNsis = path.join(localAppData, 'tauri', 'NSIS', 'makensis.exe');
        if (await pathExists(tauriNsis)) {
            return { 'bin': tauriNsis, 'source': 'tauri cache' };
        }
    }
    return null;
}

/**
 * --- 解析并在 Windows 宿主机按需自动下载缓存便携版 NSIS ---
 * @param mirror 镜像参数
 * @returns makensis 可执行路径；Linux/macOS 未安装系统 nsis 时返回 null
 */
export async function resolveMakensis(mirror?: string): Promise<string | null> {
    const existing = await findExistingMakensis();
    if (existing) {
        return existing.bin;
    }
    if (process.platform !== 'win32') {
        return null;
    }
    const cacheDir = getCompilerCacheDir('tools', 'nsis-3');
    await fs.mkdir(path.dirname(cacheDir), { 'recursive': true });
    const tempDir = await fs.mkdtemp(path.join(path.dirname(cacheDir), '.dl-nsis-'));
    try {
        const zipPath = path.join(tempDir, 'nsis-3.zip');
        const candidates = buildDownloadCandidates({
            'officialUrl': portableNsisUrl,
            'mirror': mirror,
            'customMirrorEnv': 'CLICKGO_TOOLS_MIRROR',
        });
        console.log('Downloading portable NSIS 3 for Windows to user cache...');
        await downloadFileWithFallback(candidates, zipPath, portableNsisSha256);
        const extractDir = path.join(tempDir, 'out');
        await extractZip(zipPath, extractDir);
        const foundBin = await findFileRecursive(extractDir, 'makensis.exe');
        if (!foundBin) {
            throw new Error('Downloaded NSIS archive does not contain makensis.exe.');
        }
        // --- 识别包含 Stubs/Include/Plugins 的 NSIS 根目录（便携包中 makensis.exe 常位于 Bin/ 子目录） ---
        const binDir = path.dirname(foundBin);
        const parentDir = path.dirname(binDir);
        const nsisRoot = (await pathExists(path.join(binDir, 'Stubs')))
            ? binDir
            : ((await pathExists(path.join(parentDir, 'Stubs'))) ? parentDir : binDir);
        const relBin = path.relative(nsisRoot, foundBin);
        await fs.rm(cacheDir, { 'recursive': true, 'force': true });
        await fs.cp(nsisRoot, cacheDir, { 'recursive': true });
        return path.join(cacheDir, relBin);
    }
    finally {
        await fs.rm(tempDir, { 'recursive': true, 'force': true });
    }
}
