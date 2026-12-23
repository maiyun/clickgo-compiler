import * as cp from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isReseditAvailable } from './pe.js';
import { probeFlatpakEnvironment } from './flatpak.js';
import { defaultShellVersion, getCachedShellPath } from './shell.js';
import {
    appImageToolVersion,
    commandInPath,
    findExistingAppImageTool,
    findExistingMakensis,
    normalizeArch,
    normalizePlatform,
    parseFormats,
    pathExists,
    rustTargetTriple,
} from './tools.js';
import type { IDoctorItem, IDoctorOptions, IDoctorReport, TArch, TLinuxDistro, TPlatform } from './types.js';

interface IProbeResult {
    'ok': boolean;
    'code': number | null;
    'stdout': string;
}

function probeCommand(cmd: string, args: string[]): Promise<IProbeResult> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        const child = cp.spawn(cmd, args, { 'stdio': ['ignore', 'pipe', 'ignore'] });
        child.stdout?.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
        });
        child.on('error', () => {
            resolve({ 'ok': false, 'code': null, 'stdout': '' });
        });
        child.on('close', (code) => {
            resolve({
                'ok': code === 0,
                'code': code,
                'stdout': Buffer.concat(chunks).toString('utf8').trim(),
            });
        });
    });
}

/**
 * --- 解析 /etc/os-release 文本，识别 Linux 发行版家族 ---
 * @param osReleaseText /etc/os-release 原文
 * @returns 发行版家族代号
 */
export function parseLinuxDistro(osReleaseText: string): TLinuxDistro {
    const idMatch = /^ID=(.+)$/m.exec(osReleaseText);
    const likeMatch = /^ID_LIKE=(.+)$/m.exec(osReleaseText);
    const tokens = `${idMatch?.[1] ?? ''} ${likeMatch?.[1] ?? ''}`
        .replace(/["']/g, '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);

    if (tokens.some((t) => ['ubuntu', 'debian', 'linuxmint', 'pop', 'kali', 'deepin', 'uos', 'kylin'].includes(t))) {
        return 'debian';
    }
    if (tokens.some((t) => ['fedora', 'rhel', 'centos', 'rocky', 'almalinux', 'anolis', 'openeuler'].includes(t))) {
        return 'redhat';
    }
    if (tokens.some((t) => ['arch', 'manjaro', 'endeavouros'].includes(t))) {
        return 'arch';
    }
    if (tokens.some((t) => t.startsWith('opensuse') || (t === 'sles') || (t === 'suse'))) {
        return 'suse';
    }
    return 'unknown';
}

/** --- 检测当前 Linux 宿主机的发行版家族 --- */
export async function detectLinuxDistro(): Promise<TLinuxDistro> {
    if (process.platform !== 'linux') {
        return 'unknown';
    }
    try {
        const raw = await fs.readFile('/etc/os-release', 'utf8');
        return parseLinuxDistro(raw);
    }
    catch {
        return 'unknown';
    }
}

/**
 * --- 生成在当前宿主机安装系统版 NSIS（makensis）的幂等命令 ---
 * @param hostPlatform 宿主机平台
 * @param distro Linux 发行版家族
 * @returns 一键幂等安装命令
 */
export function getNsisInstallCommand(hostPlatform: TPlatform, distro?: TLinuxDistro): string {
    if (hostPlatform === 'mac') {
        return 'brew install makensis';
    }
    if (hostPlatform === 'win') {
        return 'winget install -e --id NSIS.NSIS';
    }
    if (distro === 'redhat') {
        return 'sudo dnf install -y mingw64-nsis';
    }
    if (distro === 'arch') {
        return 'sudo pacman -S --needed --noconfirm nsis';
    }
    if (distro === 'suse') {
        return 'sudo zypper --non-interactive install nsis';
    }
    return 'sudo apt-get update && sudo apt-get install -y nsis';
}

/**
 * --- 生成在当前 Linux 宿主机安装 Flatpak 与 flatpak-builder 的幂等命令 ---
 * @param distro Linux 发行版家族
 * @returns 一键幂等安装命令
 */
export function getFlatpakInstallCommand(distro?: TLinuxDistro): string {
    if (distro === 'redhat') {
        return 'sudo dnf install -y flatpak flatpak-builder';
    }
    if (distro === 'arch') {
        return 'sudo pacman -S --needed --noconfirm flatpak flatpak-builder';
    }
    if (distro === 'suse') {
        return 'sudo zypper --non-interactive install flatpak flatpak-builder';
    }
    return 'sudo apt-get update && sudo apt-get install -y flatpak flatpak-builder';
}

/**
 * --- 生成在当前宿主机安装 Rust 工具链（rustup + cargo）的幂等命令 ---
 * @param hostPlatform 宿主机平台
 * @param mirror 下载镜像参数（cn 使用字节 rsproxy.cn 国内源）
 * @returns 一键幂等安装命令
 */
export function getRustupInstallCommand(hostPlatform: TPlatform, mirror?: string): string {
    const isCn = mirror === 'cn';
    if (hostPlatform === 'win') {
        if (isCn) {
            return 'set RUSTUP_DIST_SERVER=https://rsproxy.cn && set RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup && winget install -e --id Rustlang.Rustup';
        }
        return 'winget install -e --id Rustlang.Rustup';
    }
    if (isCn) {
        return 'RUSTUP_DIST_SERVER=https://rsproxy.cn RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup curl --proto \'=https\' --tlsv1.2 -sSf https://rsproxy.cn/rustup-init.sh | sh -s -- -y';
    }
    return 'curl --proto \'=https\' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y';
}

type TLinuxDepKey = 'cc' | 'pkg-config' | 'webkit2gtk' | 'gtk3' | 'appindicator';

/**
 * --- 根据缺失的 Linux 原生编译依赖拼接单条幂等包管理安装命令 ---
 * @param distro Linux 发行版家族
 * @param missingKeys 缺失的逻辑依赖标识
 * @returns 完整幂等安装命令
 */
export function getLinuxSystemDepsInstallCommand(distro: TLinuxDistro, missingKeys: TLinuxDepKey[]): string {
    const pkgMaps: Record<TLinuxDistro, Record<TLinuxDepKey, string>> = {
        'debian': {
            'cc': 'build-essential',
            'pkg-config': 'pkg-config',
            'webkit2gtk': 'libwebkit2gtk-4.1-dev',
            'gtk3': 'libgtk-3-dev',
            'appindicator': 'libayatana-appindicator3-dev',
        },
        'redhat': {
            'cc': 'gcc',
            'pkg-config': 'pkgconf-pkg-config',
            'webkit2gtk': 'webkit2gtk4.1-devel',
            'gtk3': 'gtk3-devel',
            'appindicator': 'libappindicator-gtk3-devel',
        },
        'arch': {
            'cc': 'base-devel',
            'pkg-config': 'pkgconf',
            'webkit2gtk': 'webkit2gtk-4.1',
            'gtk3': 'gtk3',
            'appindicator': 'libappindicator-gtk3',
        },
        'suse': {
            'cc': 'gcc',
            'pkg-config': 'pkg-config',
            'webkit2gtk': 'libwebkit2gtk-4_1-devel',
            'gtk3': 'gtk3-devel',
            'appindicator': 'libappindicator3-devel',
        },
        'unknown': {
            'cc': 'build-essential',
            'pkg-config': 'pkg-config',
            'webkit2gtk': 'libwebkit2gtk-4.1-dev',
            'gtk3': 'libgtk-3-dev',
            'appindicator': 'libayatana-appindicator3-dev',
        },
    };
    const map = pkgMaps[distro];
    const pkgs = Array.from(new Set(missingKeys.map((k) => map[k])));
    if (distro === 'redhat') {
        return `sudo dnf install -y ${pkgs.join(' ')}`;
    }
    if (distro === 'arch') {
        return `sudo pacman -S --needed --noconfirm ${pkgs.join(' ')}`;
    }
    if (distro === 'suse') {
        return `sudo zypper --non-interactive install ${pkgs.join(' ')}`;
    }
    return `sudo apt-get update && sudo apt-get install -y ${pkgs.join(' ')}`;
}

/**
 * --- 生成 Windows MSVC（x64 / ARM64）组件的一键幂等安装命令 ---
 * @param missingArches 缺失的 MSVC 目标架构列表
 * @param existingVsPath 本机已安装的 Visual Studio / Build Tools 根目录（存在时优先生成 modify 命令）
 * @param installerSetupExe Visual Studio Installer 的 setup.exe 路径
 * @returns 可复制执行的幂等安装命令
 */
export function getWindowsMsvcInstallCommand(
    missingArches: TArch[],
    existingVsPath?: string,
    installerSetupExe?: string,
    includeWorkload?: boolean
): string {
    const needArm64 = missingArches.includes('arm64');
    const needX64 = missingArches.includes('x64');
    const addWorkload = includeWorkload ?? needX64;
    if (existingVsPath) {
        const setupExe = installerSetupExe ?? 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\setup.exe';
        const components: string[] = [];
        if (addWorkload) {
            components.push('Microsoft.VisualStudio.Workload.VCTools');
        }
        if (needArm64) {
            components.push('Microsoft.VisualStudio.Component.VC.Tools.ARM64');
        }
        const addFlags = components.map((id) => `--add ${id}`).join(' ');
        const extraFlags = addWorkload ? ' --includeRecommended' : '';
        return `"${setupExe}" modify --installPath "${existingVsPath}" ${addFlags}${extraFlags} --passive --norestart`;
    }
    const arm64Flag = needArm64 ? ' --add Microsoft.VisualStudio.Component.VC.Tools.ARM64' : '';
    return `winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools${arm64Flag} --includeRecommended"`;
}

function getVsInstallerPaths(): { 'vswhere': string; 'setupExe': string; } {
    const installerDir = path.join(
        process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
        'Microsoft Visual Studio',
        'Installer'
    );
    return {
        'vswhere': path.join(installerDir, 'vswhere.exe'),
        'setupExe': path.join(installerDir, 'setup.exe'),
    };
}

async function hasWindowsMsvcArch(
    arch: TArch,
    hostArch: TArch,
    vswhere: string,
    hasVswhere: boolean
): Promise<boolean> {
    const vcToolsDir = process.env.VCToolsInstallDir;
    if (vcToolsDir && (await pathExists(path.join(vcToolsDir, 'lib', arch)))) {
        return true;
    }
    if ((arch === hostArch) && (await commandInPath('cl', []))) {
        return true;
    }
    if (!hasVswhere) {
        return false;
    }
    const componentId = arch === 'arm64'
        ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64'
        : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64';
    const res = await probeCommand(vswhere, [
        '-latest',
        '-products', '*',
        '-requires', componentId,
        '-property', 'installationPath',
    ]);
    return res.ok && (res.stdout.length > 0);
}

async function findAnyVisualStudioPath(vswhere: string, hasVswhere: boolean): Promise<string | undefined> {
    if (!hasVswhere) {
        return undefined;
    }
    const res = await probeCommand(vswhere, [
        '-latest',
        '-products', '*',
        '-property', 'installationPath',
    ]);
    if (!res.ok || (res.stdout.length === 0)) {
        return undefined;
    }
    return res.stdout.split(/\r?\n/)[0].trim() || undefined;
}

async function checkLinuxBuildDeps(distro: TLinuxDistro): Promise<IDoctorItem> {
    const missing: TLinuxDepKey[] = [];
    const hasCc = (await commandInPath('cc', ['--version'])) || (await commandInPath('gcc', ['--version']));
    if (!hasCc) {
        missing.push('cc');
    }
    const hasPkgConfig = await commandInPath('pkg-config', ['--version']);
    if (!hasPkgConfig) {
        missing.push('pkg-config', 'webkit2gtk', 'gtk3', 'appindicator');
    }
    else {
        const checks: Array<{ 'key': TLinuxDepKey; 'names': string[]; }> = [
            { 'key': 'webkit2gtk', 'names': ['webkit2gtk-4.1'] },
            { 'key': 'gtk3', 'names': ['gtk+-3.0'] },
            { 'key': 'appindicator', 'names': ['ayatana-appindicator3-0.1', 'appindicator3-0.1'] },
        ];
        for (const check of checks) {
            let found = false;
            for (const pcName of check.names) {
                const res = await probeCommand('pkg-config', ['--exists', pcName]);
                if (res.ok) {
                    found = true;
                    break;
                }
            }
            if (!found) {
                missing.push(check.key);
            }
        }
    }

    if (missing.length === 0) {
        return {
            'id': 'linux-native-deps',
            'category': 'rust',
            'label': 'Linux WebKitGTK / GTK3 / AppIndicator dev libraries',
            'status': 'ok',
            'detail': 'cc, pkg-config, webkit2gtk-4.1, gtk+-3.0, appindicator detected',
        };
    }
    return {
        'id': 'linux-native-deps',
        'category': 'rust',
        'label': 'Linux WebKitGTK / GTK3 / AppIndicator dev libraries',
        'status': 'missing',
        'detail': `missing: ${missing.join(', ')}`,
        'installCmd': getLinuxSystemDepsInstallCommand(distro, missing),
    };
}

/**
 * --- 全面检测本机对免 Rust 通用壳模式、多格式打包工具与自定义 Rust 模式的就绪度 ---
 * @param opts 目标平台、架构、格式与镜像参数
 * @returns 结构化诊断报告
 */
export async function inspectEnvironment(opts: IDoctorOptions = {}): Promise<IDoctorReport> {
    const hostPlatform = normalizePlatform(process.platform);
    const hostArch = normalizeArch(process.arch);
    const targetPlatform = normalizePlatform(opts.platform);
    const targetArch = normalizeArch(opts.arch);
    const targetFormats = parseFormats(opts.format, targetPlatform);
    const linuxDistro = hostPlatform === 'linux' ? await detectLinuxDistro() : undefined;
    const items: IDoctorItem[] = [];

    // --- 1. 免 Rust 通用壳与纯 TS 内置打包能力 ---
    items.push({
        'id': 'builtin-packagers',
        'category': 'shell',
        'label': 'Built-in zero-dependency packagers (.deb, .tar.gz, .zip, .app, .ico, .icns)',
        'status': 'ok',
        'detail': 'bundled in clickgo-compiler',
    });

    const version = (opts.shellVersion ?? defaultShellVersion).replace(/^v/i, '');
    const explicitShell = opts.shellPath ?? process.env.CLICKGO_NATIVE_SHELL;
    if (explicitShell) {
        const resolved = path.resolve(explicitShell);
        const exists = await pathExists(resolved);
        items.push({
            'id': 'universal-shell',
            'category': 'shell',
            'label': `Universal shell override (${targetPlatform}-${targetArch})`,
            'status': exists ? 'ok' : 'missing',
            'detail': exists ? resolved : `not found at ${resolved}`,
        });
    }
    else {
        const cachedShell = getCachedShellPath(targetPlatform, targetArch, version);
        const cached = await pathExists(cachedShell);
        items.push({
            'id': 'universal-shell',
            'category': 'shell',
            'label': `Universal shell v${version} (${targetPlatform}-${targetArch})`,
            'status': cached ? 'ok' : 'auto',
            'detail': cached
                ? `cached at ${cachedShell}`
                : 'will auto-download & cache on first --native / --run',
        });
    }

    // --- 2. 格式专属工具（resedit / makensis / appimagetool / hdiutil） ---
    const hasResedit = await isReseditAvailable();
    const hasRcedit = hasResedit ? false : await commandInPath('rcedit', ['--help']);
    items.push({
        'id': 'windows-pe-patcher',
        'category': 'packager',
        'label': 'Windows .exe icon & version resource patcher (resedit)',
        'status': (hasResedit || hasRcedit) ? 'ok' : 'missing',
        'detail': hasResedit
            ? 'resedit (pure JS) ready'
            : (hasRcedit ? 'rcedit found in PATH' : 'resedit not installed (run npm install)'),
        'installCmd': (hasResedit || hasRcedit) ? undefined : 'npm install resedit',
    });

    if ((targetPlatform === 'linux') && targetFormats.includes('appimage')) {
        const appImageBin = await findExistingAppImageTool(hostArch);
        if (appImageBin) {
            items.push({
                'id': 'appimagetool',
                'category': 'packager',
                'label': `Linux AppImage builder (appimagetool ${appImageToolVersion})`,
                'status': 'ok',
                'detail': `${appImageBin.bin} (${appImageBin.source})`,
            });
        }
        else if (hostPlatform === 'linux') {
            items.push({
                'id': 'appimagetool',
                'category': 'packager',
                'label': `Linux AppImage builder (appimagetool ${appImageToolVersion})`,
                'status': 'auto',
                'detail': 'will auto-download & SHA-256 verify to user cache on build',
            });
        }
        else {
            items.push({
                'id': 'appimagetool',
                'category': 'packager',
                'label': 'Linux AppImage builder (appimagetool)',
                'status': 'unsupported',
                'detail': 'requires a Linux host; use --format deb,tar.gz for cross-platform packaging',
            });
        }
    }

    if ((targetPlatform === 'linux') && targetFormats.includes('flatpak')) {
        if (hostPlatform !== 'linux') {
            items.push({
                'id': 'flatpak-builder',
                'category': 'packager',
                'label': 'Linux Flatpak builder (flatpak-builder)',
                'status': 'unsupported',
                'detail': 'requires a Linux host; on Windows/macOS clickgo --native stages a ready-to-build .flatpak-stage directory',
            });
        }
        else {
            const fpProbe = await probeFlatpakEnvironment(targetArch);
            const toolsInstallCmd = getFlatpakInstallCommand(linuxDistro);
            if (fpProbe.flatpakInstalled && fpProbe.builderInstalled) {
                items.push({
                    'id': 'flatpak-builder',
                    'category': 'packager',
                    'label': 'Linux Flatpak builder (flatpak + flatpak-builder)',
                    'status': 'ok',
                    'detail': 'flatpak and flatpak-builder found in PATH',
                });
            }
            else {
                items.push({
                    'id': 'flatpak-builder',
                    'category': 'packager',
                    'label': 'Linux Flatpak builder (flatpak + flatpak-builder)',
                    'status': 'missing',
                    'detail': 'missing flatpak or flatpak-builder (build falls back to .flatpak-stage directory)',
                    'installCmd': toolsInstallCmd,
                });
            }
            const runtimeRef = `${fpProbe.runtime}//${fpProbe.runtimeVersion}`;
            const sdkRef = `${fpProbe.sdk}//${fpProbe.runtimeVersion}`;
            const missingRefs: string[] = [];
            if (!fpProbe.runtimeInstalled) {
                missingRefs.push(runtimeRef);
            }
            if (!fpProbe.sdkInstalled) {
                missingRefs.push(sdkRef);
            }
            if (missingRefs.length === 0) {
                items.push({
                    'id': 'flatpak-runtime',
                    'category': 'packager',
                    'label': `Flatpak GNOME runtime (${runtimeRef} + ${sdkRef})`,
                    'status': 'ok',
                    'detail': 'installed locally',
                });
            }
            else {
                items.push({
                    'id': 'flatpak-runtime',
                    'category': 'packager',
                    'label': `Flatpak GNOME runtime (${runtimeRef} + ${sdkRef})`,
                    'status': 'missing',
                    'detail': `missing ${missingRefs.join(', ')} (required to compile .flatpak bundle)`,
                    'installCmd': `flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo && flatpak install --user -y flathub ${missingRefs.join(' ')}`,
                });
            }
        }
    }

    if ((targetPlatform === 'win') && targetFormats.includes('nsis')) {
        const nsisBin = await findExistingMakensis();
        if (nsisBin) {
            items.push({
                'id': 'makensis',
                'category': 'packager',
                'label': 'Windows NSIS installer compiler (makensis)',
                'status': 'ok',
                'detail': `${nsisBin.bin} (${nsisBin.source})`,
            });
        }
        else if (hostPlatform === 'win') {
            items.push({
                'id': 'makensis',
                'category': 'packager',
                'label': 'Windows NSIS installer compiler (makensis)',
                'status': 'auto',
                'detail': 'will auto-download portable NSIS 3 to user cache on build',
            });
        }
        else {
            items.push({
                'id': 'makensis',
                'category': 'packager',
                'label': 'Windows NSIS installer compiler (makensis)',
                'status': 'missing',
                'detail': 'not installed (build falls back to portable .zip unless makensis is installed)',
                'installCmd': getNsisInstallCommand(hostPlatform, linuxDistro),
            });
        }
    }

    if ((targetPlatform === 'mac') && targetFormats.includes('dmg')) {
        if (hostPlatform === 'mac') {
            items.push({
                'id': 'hdiutil',
                'category': 'packager',
                'label': 'macOS DMG image builder (hdiutil)',
                'status': 'ok',
                'detail': 'built-in macOS utility',
            });
        }
        else {
            items.push({
                'id': 'hdiutil',
                'category': 'packager',
                'label': 'macOS DMG image builder (hdiutil)',
                'status': 'unsupported',
                'detail': 'macOS only; on Linux/Windows clickgo-compiler produces macOS .app / .zip cleanly',
            });
        }
    }

    // --- 3. 自定义 Rust 模式工具链（rustc / cargo / 系统 C&GUI 依赖 / cross-target / cargo-tauri） ---
    const rustcRes = await probeCommand('rustc', ['--version']);
    const cargoRes = await probeCommand('cargo', ['--version']);
    if (rustcRes.ok && cargoRes.ok) {
        items.push({
            'id': 'rust-toolchain',
            'category': 'rust',
            'label': 'Rust toolchain (rustc & cargo)',
            'status': 'ok',
            'detail': `${rustcRes.stdout} / ${cargoRes.stdout}`,
        });
    }
    else {
        items.push({
            'id': 'rust-toolchain',
            'category': 'rust',
            'label': 'Rust toolchain (rustc & cargo)',
            'status': 'missing',
            'detail': 'only required for custom Rust projects (zero-Rust shell mode works without Rust)',
            'installCmd': getRustupInstallCommand(hostPlatform, opts.mirror),
        });
    }

    if (hostPlatform === 'linux') {
        items.push(await checkLinuxBuildDeps(linuxDistro ?? 'unknown'));
    }
    else if (hostPlatform === 'mac') {
        const xcodeRes = await probeCommand('xcode-select', ['-p']);
        items.push({
            'id': 'macos-xcode-clt',
            'category': 'rust',
            'label': 'macOS Xcode Command Line Tools',
            'status': xcodeRes.ok ? 'ok' : 'missing',
            'detail': xcodeRes.ok ? xcodeRes.stdout : 'required to compile custom Rust hosts on macOS',
            'installCmd': xcodeRes.ok ? undefined : 'xcode-select --install',
        });
    }
    else {
        const { vswhere, setupExe } = getVsInstallerPaths();
        const hasVswhere = await pathExists(vswhere);
        const hasHostMsvc = await hasWindowsMsvcArch(hostArch, hostArch, vswhere, hasVswhere);
        const needCrossMsvc = (targetPlatform === 'win') && (targetArch !== hostArch);
        const hasTargetMsvc = needCrossMsvc
            ? await hasWindowsMsvcArch(targetArch, hostArch, vswhere, hasVswhere)
            : true;

        const missingArches: TArch[] = [];
        if (!hasHostMsvc) {
            missingArches.push(hostArch);
        }
        if (needCrossMsvc && !hasTargetMsvc) {
            missingArches.push(targetArch);
        }

        let msvcInstallCmd: string | undefined;
        if (missingArches.length > 0) {
            const existingVsPath = await findAnyVisualStudioPath(vswhere, hasVswhere);
            const hasSetupExe = existingVsPath ? await pathExists(setupExe) : false;
            msvcInstallCmd = getWindowsMsvcInstallCommand(
                missingArches,
                hasSetupExe ? existingVsPath : undefined,
                hasSetupExe ? setupExe : undefined,
                !hasHostMsvc
            );
        }

        items.push({
            'id': 'windows-msvc',
            'category': 'rust',
            'label': `Windows C++ Build Tools (MSVC ${hostArch})`,
            'status': hasHostMsvc ? 'ok' : 'missing',
            'detail': hasHostMsvc
                ? `MSVC ${hostArch} toolchain detected`
                : 'required to compile custom Rust hosts on Windows',
            'installCmd': hasHostMsvc ? undefined : msvcInstallCmd,
        });

        if (needCrossMsvc) {
            const archUpper = targetArch.toUpperCase();
            items.push({
                'id': `windows-msvc-${targetArch}`,
                'category': 'rust',
                'label': `Windows C++ ${archUpper} Build Tools (MSVC ${targetArch})`,
                'status': hasTargetMsvc ? 'ok' : 'missing',
                'detail': hasTargetMsvc
                    ? `MSVC ${targetArch} cross-build tools detected`
                    : `missing MSVC ${targetArch} component (Visual Studio Installer -> C++ ${archUpper} build tools)`,
                'installCmd': hasTargetMsvc ? undefined : msvcInstallCmd,
            });
        }
    }

    const isCross = (targetPlatform !== hostPlatform) || (targetArch !== hostArch);
    if (isCross) {
        const triple = rustTargetTriple(targetPlatform, targetArch);
        const rustupRes = await probeCommand('rustup', ['target', 'list', '--installed']);
        const installedTargets = rustupRes.ok ? rustupRes.stdout.split(/\r?\n/).map((s) => s.trim()) : [];
        const hasTarget = installedTargets.includes(triple);
        items.push({
            'id': 'rust-cross-target',
            'category': 'rust',
            'label': `Rust cross-compilation target (${triple})`,
            'status': hasTarget ? 'ok' : 'missing',
            'detail': hasTarget
                ? 'installed via rustup'
                : 'missing target for custom Rust cross-compilation (zero-Rust shell mode does not need this)',
            'installCmd': hasTarget ? undefined : `rustup target add ${triple}`,
        });
    }

    const wantTauri = Boolean(opts.useTauri) || targetFormats.includes('tauri');
    const tauriRes = await probeCommand('cargo', ['tauri', '--version']);
    if (wantTauri || tauriRes.ok) {
        items.push({
            'id': 'cargo-tauri',
            'category': 'rust',
            'label': 'Tauri CLI (cargo-tauri, optional for --tauri)',
            'status': tauriRes.ok ? 'ok' : 'missing',
            'detail': tauriRes.ok ? tauriRes.stdout : 'not installed (only needed when passing --tauri)',
            'installCmd': tauriRes.ok ? undefined : 'cargo install tauri-cli --locked',
        });
    }

    const shellReady = items
        .filter((i) => i.category === 'shell')
        .every((i) => (i.status === 'ok') || (i.status === 'auto'));
    const rustReady = items
        .filter((i) => i.category === 'rust')
        .every((i) => (i.status === 'ok') || (i.status === 'auto'));

    const installCommands = Array.from(new Set(
        items
            .filter((i) => i.status === 'missing')
            .map((i) => i.installCmd)
            .filter((cmd): cmd is string => Boolean(cmd))
    ));

    return {
        'hostPlatform': hostPlatform,
        'hostArch': hostArch,
        'linuxDistro': linuxDistro,
        'targetPlatform': targetPlatform,
        'targetArch': targetArch,
        'targetFormats': targetFormats,
        'mirror': opts.mirror,
        'shellReady': shellReady,
        'rustReady': rustReady,
        'items': items,
        'installCommands': installCommands,
    };
}

/**
 * --- 将诊断报告渲染为人类可读的终端检查清单与一键幂等安装命令 ---
 * @param report 诊断报告
 * @returns 格式化文本
 */
export function formatDoctorReport(report: IDoctorReport): string {
    const tagMap: Record<IDoctorItem['status'], string> = {
        'ok': '[ OK ]',
        'auto': '[AUTO]',
        'missing': '[MISS]',
        'unsupported': '[ N/A]',
    };
    const hostInfo = report.linuxDistro
        ? `${report.hostPlatform}-${report.hostArch} (${report.linuxDistro})`
        : `${report.hostPlatform}-${report.hostArch}`;

    const lines: string[] = [
        'ClickGo Native Toolchain Doctor',
        `  Host   : ${hostInfo}`,
        `  Target : ${report.targetPlatform}-${report.targetArch} (${report.targetFormats.join(', ')})`,
        `  Mirror : ${report.mirror ?? 'official'}`,
        '',
        `  Zero-Rust Shell Mode : ${report.shellReady ? 'READY' : 'NEEDS ACTION'}`,
        `  Custom Rust Mode     : ${report.rustReady ? 'READY' : 'NEEDS ACTION'}`,
        '',
    ];

    for (const item of report.items) {
        lines.push(`  ${tagMap[item.status]} ${item.label}`);
        lines.push(`         ${item.detail}`);
    }

    if (report.installCommands.length > 0) {
        lines.push('', 'Recommended idempotent install commands (copy & run):');
        for (const cmd of report.installCommands) {
            lines.push(`  $ ${cmd}`);
        }
    }
    return lines.join('\n');
}

/**
 * --- 自定义 Rust 构建编译前体检：第 0 秒拦截缺失的系统工具链并输出一键幂等安装命令 ---
 * @param opts 目标平台、架构、镜像及是否使用 --tauri
 */
export async function assertRustPreflightReady(opts: {
    'platform': TPlatform;
    'arch': TArch;
    'mirror'?: string;
    'useTauri'?: boolean;
}): Promise<void> {
    const report = await inspectEnvironment({
        'platform': opts.platform,
        'arch': opts.arch,
        'mirror': opts.mirror,
        'useTauri': opts.useTauri,
    });
    const missingRust = report.items.filter((i) => (i.category === 'rust') && (i.status === 'missing'));
    if (missingRust.length === 0) {
        return;
    }
    const detailLines = missingRust.map((item) => `  - ${item.label}: ${item.detail}`);
    const commands = Array.from(new Set(
        missingRust.map((i) => i.installCmd).filter((cmd): cmd is string => Boolean(cmd))
    ));
    const lines = [
        'Custom Rust native build preflight failed — missing required native toolchain:',
        ...detailLines,
    ];
    if (commands.length > 0) {
        lines.push('', 'Run the following idempotent command(s) to install them:');
        for (const cmd of commands) {
            lines.push(`  $ ${cmd}`);
        }
    }
    lines.push('', 'Tip: Run `clickgo --doctor` to inspect your environment anytime.');
    throw new Error(lines.join('\n'));
}
