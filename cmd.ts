/**
 * Project: clickgo-compiler, User: JianSuoQiYue
 * Date: 2024-2-20 15:40:13, 2025-5-27 00:06:51, 2025-9-13 01:09:12
 */

import * as cmd from 'commander';
import * as compiler from './compiler.js';
import {
    buildNative,
    formatDoctorReport,
    generateReleaseFeed,
    initNativeProject,
    inspectEnvironment,
    resolveTargetMatrix,
    runNative,
} from './native.js';
import compilerPackage from './package.json' with { type: 'json' };

const program = new cmd.Command();
/** --- 当前 ClickGo Compiler 版本 --- */
const version = compilerPackage.version;

program
    .name('clickgo')
    .description('Compile ClickGo Application, Control, Theme, and Native desktop packages.')
    .version(version, '-v, --version');

program
    // --- native ---
    .option('--init [dir]', 'initialize a new ClickGo desktop project (add --rust for custom Rust host)')
    .option('--rust', 'include custom Rust host scaffold when used with --init')
    .option('--force', 'overwrite existing files when used with --init')
    .option('-d, --doctor', 'check native packaging & Rust toolchain readiness with install commands')
    .option('-r, --run [path]', 'run native desktop app (project dir, web dir, or .cga file)')
    .option('-n, --native [path]', 'build native desktop package (zero-Rust shell or custom Rust project)')
    .option('-p, --platform <platform>', 'target platform (linux, win, mac, all)')
    .option('--arch <arch>', 'target CPU arch (x64, arm64, all)')
    .option('-f, --format <formats>', 'output formats (deb,tar.gz,appimage,flatpak,zip,nsis,dmg,app,dir,tauri)')
    .option('--shell <path>', 'local prebuilt clickgo-native-shell binary path')
    .option('--shell-version <version>', 'prebuilt clickgo-native-shell version')
    .option('--mount <prefix=path...>', 'extra static mount for --run')
    .option('--tauri', 'force cargo tauri build for custom Rust projects')
    .option('-m, --mirror <mirror>', 'download mirror URL or cn')
    .option('--feed [dir]', 'generate latest.json update feed and SHA256SUMS.txt from a release directory')
    .option('--base-url <url>', 'public download base URL used with --feed (S3/OSS/CDN/GitHub Release)')
    .option('--app-version <version>', 'desktop package version override for --feed')
    .option('--cga <path>', 'update only the .cga hot-update block in latest.json when used with --feed')
    .option('--cga-version <version>', '.cga hot-update version override for --feed --cga')
    .option('--notes <text>', 'optional release notes included in latest.json')
    // --- control ---
    .option('-c, --control <path...>', 'compile controls')
    // --- theme ---
    .option('-t, --theme <path>', 'compile theme')
    // --- app ---
    .option('-a, --app <path>', 'compile application')
    .option('-i, --icon <path>', 'application icon (PNG)')
    // --- save ---
    .option('-s, --save <path>', 'save path or output directory')
    .action(async function() {
        const opts = program.opts();
        if (opts.init !== undefined) {
            const targetDir = typeof opts.init === 'string' ? opts.init : process.cwd();
            try {
                const res = await initNativeProject({
                    'targetDir': targetDir,
                    'rust': Boolean(opts.rust),
                    'force': Boolean(opts.force),
                });
                console.log(`Initialized ClickGo desktop project (${res.mode}) in ${res.dir}:`);
                for (const file of res.files) {
                    console.log(`  - ${file}`);
                }
                console.log('\nNext steps:');
                console.log('  clickgo --run .');
                console.log('  clickgo --native .');
            }
            catch (e: any) {
                console.error('Init failed:', e instanceof Error ? e.message : String(e));
                process.exitCode = 1;
            }
        }
        else if (opts.feed !== undefined) {
            const artifactsDir = typeof opts.feed === 'string' ? opts.feed : 'release';
            if (!opts.baseUrl) {
                console.error('Error: --base-url <url> is required when using --feed.');
                process.exitCode = 1;
                return;
            }
            try {
                const res = await generateReleaseFeed({
                    'artifactsDir': artifactsDir,
                    'baseUrl': opts.baseUrl,
                    'appVersion': opts.appVersion,
                    'cgaPath': opts.cga,
                    'cgaVersion': opts.cgaVersion,
                    'notes': opts.notes,
                    'outDir': opts.save,
                });
                const summary = res.mode === 'cga'
                    ? `cga hot update v${res.cgaVersion ?? ''} (desktop v${res.version})`
                    : `desktop release v${res.version} (${res.platforms.join(', ')})`;
                console.log(`Generated update feed (${summary}):`);
                console.log(`  - ${res.feedPath}`);
                console.log(`  - ${res.checksumsPath}`);
            }
            catch (e: any) {
                console.error('Feed generation failed:', e instanceof Error ? e.message : String(e));
                process.exitCode = 1;
            }
        }
        else if (opts.doctor) {
            try {
                const targets = resolveTargetMatrix(opts.platform, opts.arch);
                for (let i = 0; i < targets.length; i++) {
                    const target = targets[i];
                    const report = await inspectEnvironment({
                        'platform': target.platform,
                        'arch': target.arch,
                        'format': opts.format,
                        'mirror': opts.mirror,
                        'shellPath': opts.shell,
                        'shellVersion': opts.shellVersion,
                        'useTauri': Boolean(opts.tauri),
                    });
                    if (i > 0) {
                        console.log(`\n${'─'.repeat(60)}\n`);
                    }
                    console.log(formatDoctorReport(report));
                }
            }
            catch (e: any) {
                console.error('Doctor failed:', e instanceof Error ? e.message : e);
                process.exitCode = 1;
            }
        }
        else if (opts.run !== undefined) {
            const target = typeof opts.run === 'string' ? opts.run : process.cwd();
            try {
                const code = await runNative({
                    'target': target,
                    'shellPath': opts.shell,
                    'shellVersion': opts.shellVersion,
                    'mirror': opts.mirror,
                    'mounts': opts.mount,
                });
                process.exitCode = code;
            }
            catch (e: any) {
                console.error(e instanceof Error ? e.message : String(e));
                process.exitCode = 1;
            }
        }
        else if (opts.native !== undefined) {
            const projectDir = typeof opts.native === 'string' ? opts.native : process.cwd();
            try {
                const targets = resolveTargetMatrix(opts.platform, opts.arch);
                for (const target of targets) {
                    const res = await buildNative({
                        'projectDir': projectDir,
                        'platform': target.platform,
                        'arch': target.arch,
                        'format': opts.format,
                        'outDir': opts.save,
                        'icon': opts.icon,
                        'shellPath': opts.shell,
                        'shellVersion': opts.shellVersion,
                        'mirror': opts.mirror,
                        'useTauri': Boolean(opts.tauri),
                    });
                    console.log(`Native build (${res.mode} / ${res.platform}-${res.arch}) succeeded:`);
                    for (const file of res.artifacts) {
                        console.log(`  - ${file}`);
                    }
                }
            }
            catch (e: any) {
                console.error(e instanceof Error ? e.message : String(e));
                process.exitCode = 1;
            }
        }
        else if (opts.control) {
            compiler.control(opts.control, opts.save).then((r: any) => {
                console.log(`Controls result: ${r}.`);
            }).catch(() => {});
        }
        else if (opts.theme) {
            compiler.theme(opts.theme, opts.save).then((r: any) => {
                console.log(`Theme result: ${r}.`);
            }).catch(() => {});
        }
        else if (opts.app) {
            compiler.application(opts.app, opts.icon, opts.save).then((r: any) => {
                console.log(`Application result: ${r}.`);
            }).catch(() => {});
        }
        else {
            program.help();
        }
    });

await program.parseAsync();
