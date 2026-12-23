import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import * as reseditMod from 'resedit';
import {
    assertRustPreflightReady,
    buildDownloadCandidates,
    buildFlatpakDesktopEntry,
    buildFlatpakManifestJson,
    buildFlatpakMetainfoXml,
    buildIcnsFromPng,
    buildIcoFromPng,
    buildLinuxIconsFromPng,
    buildNative,
    createTarGz,
    deriveFlatpakFinishArgs,
    extractTarGz,
    extractZip,
    findExistingAppImageTool,
    findExistingMakensis,
    formatDoctorReport,
    generateReleaseFeed,
    getFlatpakInstallCommand,
    getLinuxSystemDepsInstallCommand,
    getNsisInstallCommand,
    getRustupInstallCommand,
    getWindowsMsvcInstallCommand,
    initNativeProject,
    inspectEnvironment,
    normalizeFlatpakAppId,
    parseFormats,
    parseLinuxDistro,
    readPngInfo,
    resolveTargetMatrix,
} from '../native.js';

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'clickgo-compiler-test-'));

try {
    // 1) Prepare a real high-res PNG icon fixture (fall back to synthetic minimal PNG if absent).
    const candidateIcons = [
        '/home/yunboo/lshare/notepad/icons/icon.png',
        '/home/yunboo/lshare/clickgo-native/examples/demo/icons/icon.png',
    ];
    let iconPath = path.join(tmpRoot, 'icon.png');
    let hasRealIcon = false;
    for (const candidate of candidateIcons) {
        try {
            await fs.copyFile(candidate, iconPath);
            hasRealIcon = true;
            break;
        }
        catch {}
    }
    if (!hasRealIcon) {
        const fakePng = Buffer.alloc(33, 0);
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(fakePng, 0);
        fakePng.writeUInt32BE(13, 8);
        fakePng.write('IHDR', 12, 'ascii');
        fakePng.writeUInt32BE(512, 16);
        fakePng.writeUInt32BE(512, 20);
        await fs.writeFile(iconPath, fakePng);
    }

    // 2) Verify PNG -> multi-size ICO, ICNS, and Linux hicolor icons
    const pngInfo = await readPngInfo(iconPath);
    assert.ok(pngInfo.width > 0 && pngInfo.height > 0);
    const ico = buildIcoFromPng(pngInfo);
    assert.equal(ico.readUInt16LE(0), 0);
    assert.equal(ico.readUInt16LE(2), 1);
    const icoCount = ico.readUInt16LE(4);
    if (hasRealIcon) {
        const expectedIcoSizes = [16, 24, 32, 48, 64, 128, 256].filter((s) => s <= Math.max(pngInfo.width, pngInfo.height));
        assert.equal(icoCount, expectedIcoSizes.length);
        for (let i = 0; i < expectedIcoSizes.length; ++i) {
            const size = expectedIcoSizes[i];
            const entryOff = 6 + (i * 16);
            assert.equal(ico.readUInt8(entryOff), size >= 256 ? 0 : size);
            assert.equal(ico.readUInt8(entryOff + 1), size >= 256 ? 0 : size);
            const dataLen = ico.readUInt32LE(entryOff + 8);
            const dataOff = ico.readUInt32LE(entryOff + 12);
            const frameBuf = ico.subarray(dataOff, dataOff + dataLen);
            if (size >= 256) {
                assert.ok(frameBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])));
                assert.equal(frameBuf.readUInt32BE(16), 256);
                assert.equal(frameBuf.readUInt32BE(20), 256);
            }
            else {
                assert.equal(frameBuf.readUInt32LE(0), 40);
                assert.equal(frameBuf.readInt32LE(4), size);
                assert.equal(frameBuf.readInt32LE(8), size * 2);
            }
        }
        const resedit = reseditMod.default ?? reseditMod;
        const parsedIconFile = resedit.Data.IconFile.from(ico);
        assert.equal(parsedIconFile.icons.length, expectedIcoSizes.length);
    }
    else {
        assert.equal(icoCount, 1);
    }

    const icns = buildIcnsFromPng(pngInfo);
    assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
    assert.equal(icns.readUInt32BE(4), icns.length);
    if (hasRealIcon) {
        const icnsMap = new Map([
            ['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
        ]);
        const seenTypes = [];
        let cursor = 8;
        while (cursor < icns.length) {
            const chunkType = icns.subarray(cursor, cursor + 4).toString('ascii');
            const chunkLen = icns.readUInt32BE(cursor + 4);
            const pngSlice = icns.subarray(cursor + 8, cursor + chunkLen);
            const expectedSize = icnsMap.get(chunkType);
            assert.ok(expectedSize, `unexpected ICNS chunk type: ${chunkType}`);
            assert.equal(pngSlice.readUInt32BE(16), expectedSize);
            assert.equal(pngSlice.readUInt32BE(20), expectedSize);
            seenTypes.push(chunkType);
            cursor += chunkLen;
        }
        assert.ok(seenTypes.includes('icp4') && seenTypes.includes('ic08'));
    }
    else {
        assert.ok(['ic08', 'ic09', 'ic10'].includes(icns.subarray(8, 12).toString('ascii')));
    }

    const linuxIcons = buildLinuxIconsFromPng(pngInfo);
    assert.ok(linuxIcons.length >= 1);
    if (hasRealIcon) {
        assert.ok(linuxIcons.some((item) => item.dir === '48x48'));
        assert.ok(linuxIcons.some((item) => item.dir === '256x256'));
        for (const item of linuxIcons) {
            assert.equal(item.buffer.readUInt32BE(16), item.size);
            assert.equal(item.buffer.readUInt32BE(20), item.size);
        }
    }

    // Verify graceful fallback on header-only synthetic PNG without IDAT
    const headerOnlyPng = Buffer.alloc(33, 0);
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(headerOnlyPng, 0);
    headerOnlyPng.writeUInt32BE(13, 8);
    headerOnlyPng.write('IHDR', 12, 'ascii');
    headerOnlyPng.writeUInt32BE(512, 16);
    headerOnlyPng.writeUInt32BE(512, 20);
    const fallbackIco = buildIcoFromPng({ 'width': 512, 'height': 512, 'buffer': headerOnlyPng });
    assert.equal(fallbackIco.readUInt16LE(4), 1);

    // 3) Verify pure-TS tar.gz roundtrip & traversal rejection
    const tgzPath = path.join(tmpRoot, 'sample.tar.gz');
    const tgzBuf = createTarGz([
        { 'path': 'pkg', 'type': 'dir', 'mode': 0o755 },
        { 'path': 'pkg/run', 'type': 'file', 'mode': 0o755, 'content': Buffer.from('#!/bin/sh\necho ok\n') },
    ]);
    await fs.writeFile(tgzPath, tgzBuf);
    const tgzOut = path.join(tmpRoot, 'tgz-out');
    await extractTarGz(tgzPath, tgzOut);
    assert.equal(await fs.readFile(path.join(tgzOut, 'pkg', 'run'), 'utf8'), '#!/bin/sh\necho ok\n');
    const runStat = await fs.stat(path.join(tgzOut, 'pkg', 'run'));
    assert.ok((runStat.mode & 0o111) !== 0, 'extracted executable must preserve +x mode');

    const badTgz = path.join(tmpRoot, 'bad.tar.gz');
    await fs.writeFile(badTgz, createTarGz([
        { 'path': '../escape.txt', 'type': 'file', 'mode': 0o644, 'content': Buffer.from('nope') },
    ]));
    await assert.rejects(() => extractTarGz(badTgz, path.join(tmpRoot, 'bad-out')), /Unsafe tar entry/);

    // Verify backslash path traversal rejection in both tar.gz and zip
    const badWinTgz = path.join(tmpRoot, 'bad-win.tar.gz');
    await fs.writeFile(badWinTgz, createTarGz([
        { 'path': '..\\escape.txt', 'type': 'file', 'mode': 0o644, 'content': Buffer.from('nope') },
    ]));
    await assert.rejects(() => extractTarGz(badWinTgz, path.join(tmpRoot, 'bad-win-out')), /Unsafe tar entry/);

    const badZip = new JSZip();
    badZip.file('..\\escape.txt', 'nope');
    const badZipPath = path.join(tmpRoot, 'bad.zip');
    await fs.writeFile(badZipPath, await badZip.generateAsync({ 'type': 'nodebuffer' }));
    await assert.rejects(() => extractZip(badZipPath, path.join(tmpRoot, 'bad-zip-out')), /Unsafe zip entry/);

    // Verify unified format alias normalization (exe -> nsis, tgz -> tar.gz) and --platform/--arch all matrix
    assert.deepEqual(parseFormats('exe,tgz,zip', 'win'), ['nsis', 'tar.gz', 'zip']);
    assert.equal(resolveTargetMatrix('all', 'all').length, 6);
    assert.deepEqual(resolveTargetMatrix('linux', 'all'), [
        { 'platform': 'linux', 'arch': 'x64' },
        { 'platform': 'linux', 'arch': 'arm64' },
    ]);
    assert.equal(resolveTargetMatrix('all', 'x64').length, 3);

    // 4) Build zero-Rust test project and package for Linux (.deb + .tar.gz + dir), Windows (.zip), macOS (.app + .zip)
    const projDir = path.join(tmpRoot, 'sample-app');
    const webDir = path.join(projDir, 'web');
    await fs.mkdir(webDir, { 'recursive': true });
    await fs.copyFile(iconPath, path.join(projDir, 'icon.png'));
    await fs.writeFile(path.join(webDir, 'app.cga'), Buffer.from('-CGA-dummy-payload'));
    await fs.writeFile(path.join(webDir, 'manifest.json'), JSON.stringify({
        'id': 'net.maiyun.sample',
        'name': 'ClickGo Sample App',
        'version': '1.2.3-beta.1',
        'app': 'app.cga',
        'window': { 'frame': false, 'width': 1000, 'height': 680 },
        'build': {
            'description': 'Zero-Rust ClickGo Native test app',
            'author': 'ClickGo Team <dev@maiyun.net>',
            'categories': ['Development', 'Utility'],
        },
    }, null, 2));

    // Lightweight executable fixture keeps `npm test` sub-second across all platforms.
    const shellBin = path.join(tmpRoot, 'clickgo-native-shell');
    await fs.writeFile(shellBin, Buffer.from('#!/bin/sh\nexit 0\n'));
    await fs.chmod(shellBin, 0o755);

    const outDir = path.join(tmpRoot, 'release');

    // 4a) Linux .deb + .tar.gz + dir
    const linuxRes = await buildNative({
        'projectDir': projDir,
        'platform': 'linux',
        'arch': 'x64',
        'format': 'deb,tar.gz,dir',
        'outDir': outDir,
        'shellPath': shellBin,
    });
    assert.equal(linuxRes.mode, 'shell');
    assert.equal(linuxRes.artifacts.length, 3);
    const debFile = linuxRes.artifacts.find((f) => f.endsWith('.deb'));
    assert.ok(debFile, 'expected .deb artifact');

    // Verify .deb structure with real dpkg-deb when available
    const dpkgInfo = cp.spawnSync('dpkg-deb', ['--info', debFile], { 'encoding': 'utf8' });
    if (dpkgInfo.status === 0) {
        assert.match(dpkgInfo.stdout, /Package:\s+sample/);
        assert.match(dpkgInfo.stdout, /Version:\s+1\.2\.3~beta\.1/);
        assert.match(dpkgInfo.stdout, /Architecture:\s+amd64/);
        assert.match(dpkgInfo.stdout, /libgtk-3-0t64 \| libgtk-3-0/);
        const dpkgContents = cp.spawnSync('dpkg-deb', ['--contents', debFile], { 'encoding': 'utf8' });
        assert.equal(dpkgContents.status, 0, dpkgContents.stderr);
        assert.match(dpkgContents.stdout, /\/usr\/lib\/sample\/sample/);
        assert.match(dpkgContents.stdout, /\/usr\/lib\/sample\/web\/app\.cga/);
        assert.match(dpkgContents.stdout, /\/usr\/lib\/sample\/web\/icon\.png/);
        assert.match(dpkgContents.stdout, /\/usr\/bin\/sample -> \/usr\/lib\/sample\/sample/);
        assert.match(dpkgContents.stdout, /\/usr\/share\/applications\/sample\.desktop/);
        assert.match(dpkgContents.stdout, /\/usr\/share\/icons\/hicolor\/.*\/apps\/sample\.png/);
        console.log('dpkg-deb verified pure-TS .deb package cleanly.');
    }

    // 4b) Windows .zip
    const winRes = await buildNative({
        'projectDir': projDir,
        'platform': 'win',
        'arch': 'x64',
        'format': 'zip',
        'outDir': outDir,
        'shellPath': shellBin,
    });
    assert.equal(winRes.artifacts.length, 1);
    const winZip = await JSZip.loadAsync(await fs.readFile(winRes.artifacts[0]));
    const winNames = Object.keys(winZip.files);
    assert.ok(winNames.some((n) => n.endsWith('/sample.exe')));
    assert.ok(winNames.some((n) => n.endsWith('/sample.ico')));
    assert.ok(winNames.some((n) => n.endsWith('/web/app.cga')));
    assert.ok(winNames.some((n) => n.endsWith('/web/manifest.json')));

    // 4c) macOS .app + .zip
    const macRes = await buildNative({
        'projectDir': projDir,
        'platform': 'mac',
        'arch': 'arm64',
        'format': 'app,zip',
        'outDir': outDir,
        'shellPath': shellBin,
    });
    assert.equal(macRes.artifacts.length, 2);
    const appDir = macRes.artifacts.find((f) => f.endsWith('.app'));
    const plist = await fs.readFile(path.join(appDir, 'Contents', 'Info.plist'), 'utf8');
    assert.match(plist, /<string>net\.maiyun\.sample<\/string>/);
    assert.match(plist, /<string>icon\.icns<\/string>/);
    assert.ok((await fs.stat(path.join(appDir, 'Contents', 'Resources', 'icon.icns'))).size > 20);
    assert.ok((await fs.stat(path.join(appDir, 'Contents', 'Resources', 'web', 'app.cga'))).size > 0);

    // 5) Verify mirror candidate resolution, distro parsing, idempotent install commands, tool overrides & doctor
    const officialUrl = 'https://github.com/maiyun/clickgo-native/releases/download/v4.0.0/clickgo-native-shell-linux-x64.tar.gz';
    assert.deepEqual(buildDownloadCandidates({ 'officialUrl': officialUrl }), [officialUrl]);
    const cnUrls = buildDownloadCandidates({ 'officialUrl': officialUrl, 'mirror': 'cn' });
    assert.ok(cnUrls.length >= 3 && cnUrls[cnUrls.length - 1] === officialUrl);
    assert.deepEqual(
        buildDownloadCandidates({
            'officialUrl': officialUrl,
            'mirror': 'https://cdn.example.com/native/',
            'customMirrorPath': 'v4.0.0/clickgo-native-shell-linux-x64.tar.gz',
        }),
        ['https://cdn.example.com/native/v4.0.0/clickgo-native-shell-linux-x64.tar.gz']
    );

    assert.equal(parseLinuxDistro('ID=ubuntu\nID_LIKE=debian\n'), 'debian');
    assert.equal(parseLinuxDistro('ID=fedora\n'), 'redhat');
    assert.equal(parseLinuxDistro('ID=arch\n'), 'arch');
    assert.equal(parseLinuxDistro('ID="opensuse-tumbleweed"\n'), 'suse');
    assert.equal(parseLinuxDistro('ID=alpine\n'), 'unknown');

    assert.match(getRustupInstallCommand('linux', 'cn'), /rsproxy\.cn/);
    assert.match(getRustupInstallCommand('linux'), /sh\.rustup\.rs/);
    assert.match(getRustupInstallCommand('win'), /winget install/);
    assert.match(getNsisInstallCommand('linux', 'debian'), /apt-get install -y nsis/);
    assert.match(getNsisInstallCommand('mac'), /brew install makensis/);
    assert.match(
        getLinuxSystemDepsInstallCommand('debian', ['cc', 'webkit2gtk', 'appindicator']),
        /sudo apt-get update && sudo apt-get install -y build-essential libwebkit2gtk-4\.1-dev libayatana-appindicator3-dev/
    );
    assert.match(
        getLinuxSystemDepsInstallCommand('arch', ['pkg-config', 'gtk3']),
        /sudo pacman -S --needed --noconfirm pkgconf gtk3/
    );

    // Tool env override checks
    const prevAppImg = process.env.CLICKGO_APPIMAGETOOL_BIN;
    const prevNsis = process.env.CLICKGO_MAKENSIS_BIN;
    try {
        process.env.CLICKGO_APPIMAGETOOL_BIN = shellBin;
        process.env.CLICKGO_MAKENSIS_BIN = shellBin;
        const foundAppImg = await findExistingAppImageTool('x64');
        const foundNsis = await findExistingMakensis();
        assert.equal(foundAppImg?.bin, shellBin);
        assert.equal(foundNsis?.bin, shellBin);
    }
    finally {
        if (prevAppImg === undefined) {
            delete process.env.CLICKGO_APPIMAGETOOL_BIN;
        }
        else {
            process.env.CLICKGO_APPIMAGETOOL_BIN = prevAppImg;
        }
        if (prevNsis === undefined) {
            delete process.env.CLICKGO_MAKENSIS_BIN;
        }
        else {
            process.env.CLICKGO_MAKENSIS_BIN = prevNsis;
        }
    }

    // Doctor report formatting & preflight error check
    const docReport = await inspectEnvironment({
        'platform': 'win',
        'arch': 'x64',
        'format': 'zip,nsis',
        'mirror': 'cn',
    });
    assert.equal(docReport.shellReady, true);
    const docText = formatDoctorReport(docReport);
    assert.match(docText, /ClickGo Native Toolchain Doctor/);
    assert.match(docText, /Zero-Rust Shell Mode/);

    // Verify root-manifest layout excludes ClickGo app source (app/ and any sibling source dir), output dir (release/), and VCS/dev files
    const flatProjDir = path.join(tmpRoot, 'flat-app');
    await fs.mkdir(path.join(flatProjDir, 'app'), { 'recursive': true });
    await fs.mkdir(path.join(flatProjDir, 'extra-app'), { 'recursive': true });
    await fs.mkdir(path.join(flatProjDir, 'release'), { 'recursive': true });
    await fs.mkdir(path.join(flatProjDir, '.git'), { 'recursive': true });
    await fs.writeFile(path.join(flatProjDir, 'app', 'config.json'), JSON.stringify({
        'id': 'net.maiyun.flat',
        'name': 'Flat Demo',
        'ver': 1,
        'version': '1.0',
        'author': 'clickgo',
        'main': '/package/app',
    }, null, 2));
    await fs.writeFile(path.join(flatProjDir, 'app', 'app.js'), 'export default class App {}\n');
    await fs.writeFile(path.join(flatProjDir, 'extra-app', 'config.json'), JSON.stringify({
        'id': 'net.maiyun.extra',
        'name': 'Extra Demo',
    }, null, 2));
    await fs.writeFile(path.join(flatProjDir, 'extra-app', 'app.js'), 'export default class Extra {}\n');
    await fs.writeFile(path.join(flatProjDir, 'release', 'stale.deb'), 'stale-artifact');
    await fs.writeFile(path.join(flatProjDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.writeFile(path.join(flatProjDir, '.env'), 'SECRET_KEY=top-secret\n');
    await fs.writeFile(path.join(flatProjDir, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_secret\n');
    await fs.writeFile(path.join(flatProjDir, 'signing.pem'), '-----BEGIN PRIVATE KEY-----\n');
    await fs.writeFile(path.join(flatProjDir, 'package.json'), '{"name":"flat"}\n');
    await fs.writeFile(path.join(flatProjDir, 'manifest.json'), JSON.stringify({
        'id': 'net.maiyun.flat',
        'name': 'Flat App',
        'version': '1.0.0',
        'app': 'app.cga',
    }, null, 2));
    const flatRes = await buildNative({
        'projectDir': flatProjDir,
        'platform': 'linux',
        'arch': 'x64',
        'format': 'dir',
        'shellPath': shellBin,
    });
    const flatWebDir = path.join(flatRes.artifacts[0], 'web');
    assert.equal(await fs.stat(path.join(flatWebDir, 'app.cga')).then(() => true).catch(() => false), true, 'compiled app.cga must be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, 'manifest.json')).then(() => true).catch(() => false), true, 'manifest.json must be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, 'app')).then(() => true).catch(() => false), false, 'ClickGo app/ source dir must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, 'extra-app')).then(() => true).catch(() => false), false, 'Sibling ClickGo source dir must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, 'release')).then(() => true).catch(() => false), false, 'output release/ dir must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, '.git')).then(() => true).catch(() => false), false, '.git/ dir must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, '.env')).then(() => true).catch(() => false), false, '.env must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, '.npmrc')).then(() => true).catch(() => false), false, '.npmrc must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, 'signing.pem')).then(() => true).catch(() => false), false, 'private key .pem must NOT be packaged');
    assert.equal(await fs.stat(path.join(flatWebDir, 'package.json')).then(() => true).catch(() => false), false, 'root package.json must NOT be packaged');

    // Verify --init scaffold (both zero-Rust and custom Rust modes) + direct packaging of scaffolded project
    const initShellDir = path.join(tmpRoot, 'my-shell-app');
    const initShellRes = await initNativeProject({ 'targetDir': initShellDir });
    assert.equal(initShellRes.mode, 'shell');
    assert.equal(initShellRes.id, 'net.example.myshellapp');
    assert.equal(initShellRes.name, 'My Shell App');
    assert.ok(initShellRes.files.includes('app/config.json'));
    assert.ok(initShellRes.files.includes('app/app.js'));
    assert.ok(initShellRes.files.includes('app/form/main.xml'));
    assert.ok(initShellRes.files.includes('app/form/main.js'));
    assert.ok(initShellRes.files.includes('web/manifest.json'));
    assert.ok(initShellRes.files.includes('icons/icon.png'));
    // Must refuse overwrite when project files already exist and force is false
    await assert.rejects(() => initNativeProject({ 'targetDir': initShellDir }), /already contains/);
    // Scaffolded zero-Rust project must compile app/ -> web/app.cga and package out of the box
    const initBuild = await buildNative({
        'projectDir': initShellDir,
        'platform': 'linux',
        'arch': 'x64',
        'format': 'dir',
        'shellPath': shellBin,
    });
    const initWebOut = path.join(initBuild.artifacts[0], 'web');
    assert.equal(await fs.stat(path.join(initWebOut, 'app.cga')).then(() => true).catch(() => false), true);
    assert.equal(await fs.stat(path.join(initWebOut, 'icon.png')).then(() => true).catch(() => false), true);
    assert.equal(await fs.stat(path.join(initWebOut, 'app')).then(() => true).catch(() => false), false);

    const initRustDir = path.join(tmpRoot, 'my-rust-app');
    const initRustRes = await initNativeProject({ 'targetDir': initRustDir, 'rust': true });
    assert.equal(initRustRes.mode, 'rust');
    assert.ok(initRustRes.files.includes('Cargo.toml'));
    assert.ok(initRustRes.files.includes('build.rs'));
    assert.ok(initRustRes.files.includes('tauri.conf.json'));
    assert.ok(initRustRes.files.includes('src/main.rs'));
    assert.ok(initRustRes.files.includes('icons/icon.ico'));
    const tauriConf = JSON.parse(await fs.readFile(path.join(initRustDir, 'tauri.conf.json'), 'utf8'));
    assert.equal(tauriConf.version, undefined, 'tauri.conf.json should omit redundant version');
    const rustIco = await fs.readFile(path.join(initRustDir, 'icons', 'icon.ico'));
    assert.equal(rustIco.readUInt16LE(2), 1, 'generated icon.ico must have valid ICO header');

    // Verify --feed full release generation + .cga hot-update patch preserving desktop version & platforms
    const feedDir = path.join(tmpRoot, 'feed-release');
    await fs.mkdir(feedDir, { 'recursive': true });
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-win-x64-setup.exe'), 'win-x64-exe');
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-win-x64.zip'), 'win-x64-zip');
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-win-arm64-setup.exe'), 'win-arm64-exe');
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-mac-arm64.dmg'), 'mac-arm64-dmg');
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-mac-x64.zip'), 'mac-x64-zip');
    await fs.writeFile(path.join(feedDir, 'demo_1.0.0_amd64.deb'), 'linux-x64-deb');
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-linux-x64.AppImage'), 'linux-x64-appimage');
    await fs.writeFile(path.join(feedDir, 'demo_1.0.0_arm64.deb'), 'linux-arm64-deb');
    await fs.writeFile(path.join(feedDir, 'demo-1.0.0-linux-arm64.AppImage'), 'linux-arm64-appimage');

    const fullFeedRes = await generateReleaseFeed({
        'artifactsDir': feedDir,
        'baseUrl': 'https://s3.example.com/demo/v1.0.0/',
        'appVersion': '1.0.0',
        'notes': 'Initial release',
    });
    assert.equal(fullFeedRes.mode, 'full');
    assert.equal(fullFeedRes.platforms.length, 10);
    const fullFeedJson = JSON.parse(await fs.readFile(fullFeedRes.feedPath, 'utf8'));
    assert.equal(fullFeedJson.version, '1.0.0');
    assert.equal(fullFeedJson.notes, 'Initial release');
    assert.equal(fullFeedJson.platforms['win-x64'].url, 'https://s3.example.com/demo/v1.0.0/demo-1.0.0-win-x64-setup.exe');
    assert.equal(fullFeedJson.platforms['linux-x64'].url, 'https://s3.example.com/demo/v1.0.0/demo-1.0.0-linux-x64.AppImage');
    assert.equal(fullFeedJson.platforms['linux-x64-deb'].url, 'https://s3.example.com/demo/v1.0.0/demo_1.0.0_amd64.deb');
    assert.equal(fullFeedJson.platforms['linux-x64-appimage'].url, 'https://s3.example.com/demo/v1.0.0/demo-1.0.0-linux-x64.AppImage');
    assert.equal(fullFeedJson.platforms['linux-arm64'].url, 'https://s3.example.com/demo/v1.0.0/demo-1.0.0-linux-arm64.AppImage');
    assert.equal(fullFeedJson.platforms['linux-arm64-deb'].url, 'https://s3.example.com/demo/v1.0.0/demo_1.0.0_arm64.deb');
    assert.equal(fullFeedJson.platforms['linux-arm64-appimage'].url, 'https://s3.example.com/demo/v1.0.0/demo-1.0.0-linux-arm64.AppImage');
    assert.equal(fullFeedJson.platforms['linux-x64-deb'].sha256.length, 64);
    assert.equal(fullFeedJson.cga, undefined, 'full desktop feed must not blindly inject cga block');

    const cgaSrcFile = path.join(tmpRoot, 'app-1.0.1.cga');
    await fs.writeFile(cgaSrcFile, '-CGA-hot-patch-1.0.1');
    const cgaFeedRes = await generateReleaseFeed({
        'artifactsDir': feedDir,
        'baseUrl': 'https://s3.example.com/demo/cga',
        'cgaPath': cgaSrcFile,
        'cgaVersion': '1.0.1',
    });
    assert.equal(cgaFeedRes.mode, 'cga');
    assert.equal(cgaFeedRes.version, '1.0.0');
    assert.equal(cgaFeedRes.cgaVersion, '1.0.1');
    const patchedFeedJson = JSON.parse(await fs.readFile(cgaFeedRes.feedPath, 'utf8'));
    assert.equal(patchedFeedJson.version, '1.0.0', 'desktop version must remain unchanged on .cga hot update');
    assert.equal(Object.keys(patchedFeedJson.platforms).length, 10, 'all platform & Linux format entries must be preserved');
    assert.equal(patchedFeedJson.cga.version, '1.0.1');
    assert.equal(patchedFeedJson.cga.url, 'https://s3.example.com/demo/cga/app-1.0.1.cga');
    assert.equal(patchedFeedJson.cga.sha256.length, 64);
    const sumsText = await fs.readFile(cgaFeedRes.checksumsPath, 'utf8');
    assert.match(sumsText, /app-1\.0\.1\.cga/);
    assert.match(sumsText, /latest\.json/);

    // Verify Windows MSVC install command generation for x64 / ARM64 / existing Visual Studio modify
    const winX64Fresh = getWindowsMsvcInstallCommand(['x64']);
    assert.match(winX64Fresh, /Microsoft\.VisualStudio\.Workload\.VCTools/);
    assert.doesNotMatch(winX64Fresh, /VC\.Tools\.ARM64/);
    const winBothFresh = getWindowsMsvcInstallCommand(['x64', 'arm64']);
    assert.match(winBothFresh, /Microsoft\.VisualStudio\.Workload\.VCTools/);
    assert.match(winBothFresh, /Microsoft\.VisualStudio\.Component\.VC\.Tools\.ARM64/);
    const winArm64Modify = getWindowsMsvcInstallCommand(
        ['arm64'],
        'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community',
        'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\setup.exe',
        false
    );
    assert.match(winArm64Modify, /setup\.exe" modify --installPath "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community"/);
    assert.match(winArm64Modify, /--add Microsoft\.VisualStudio\.Component\.VC\.Tools\.ARM64/);
    assert.doesNotMatch(winArm64Modify, /Workload\.VCTools/);
    const winArm64HostModify = getWindowsMsvcInstallCommand(
        ['arm64'],
        'C:\\BuildTools',
        'C:\\Installer\\setup.exe',
        true
    );
    assert.match(winArm64HostModify, /--add Microsoft\.VisualStudio\.Workload\.VCTools/);
    assert.match(winArm64HostModify, /--add Microsoft\.VisualStudio\.Component\.VC\.Tools\.ARM64/);
    assert.match(winArm64HostModify, /--includeRecommended/);

    // Verify preflight catches missing cross target or missing cargo-tauri cleanly with actionable install commands
    const tauriProbe = cp.spawnSync('cargo', ['tauri', '--version'], { 'stdio': 'ignore' });
    if (tauriProbe.status !== 0) {
        await assert.rejects(
            () => assertRustPreflightReady({ 'platform': 'linux', 'arch': 'x64', 'useTauri': true }),
            /cargo install tauri-cli --locked/
        );
    }

    // 5) Verify Flatpak helpers, manifest/metainfo generation, packaging, and --doctor probes
    assert.deepEqual(parseFormats('deb,flatpak', 'linux'), ['deb', 'flatpak']);
    assert.equal(normalizeFlatpakAppId('net.maiyun.clickgo-notepad', 'clickgo-notepad'), 'net.maiyun.clickgo-notepad');
    assert.equal(normalizeFlatpakAppId('net.maiyun', 'demo'), 'net.maiyun.demo');
    assert.equal(normalizeFlatpakAppId('123.app.my tool', 'demo'), '_123.app.my_tool');
    assert.equal(normalizeFlatpakAppId('', 'my-app'), 'io.clickgo.my-app');

    const baseFinishArgs = deriveFlatpakFinishArgs({
        'id': 'net.maiyun.sample',
        'name': 'Sample',
        'version': '1.0.0',
    });
    assert.ok(baseFinishArgs.includes('--socket=wayland'));
    assert.ok(baseFinishArgs.includes('--socket=fallback-x11'));
    assert.ok(!baseFinishArgs.includes('--talk-name=org.freedesktop.secrets'));
    assert.ok(!baseFinishArgs.includes('--talk-name=org.kde.StatusNotifierWatcher'));

    const richFinishArgs = deriveFlatpakFinishArgs({
        'id': 'net.maiyun.sample',
        'name': 'Sample',
        'version': '1.0.0',
        'permissions': ['secret.read', { 'permission': 'fs.read' }],
        'tray': { 'enabled': true },
        'build': {
            'flatpak': {
                'finishArgs': ['--filesystem=xdg-documents', '--socket=wayland'],
            },
        },
    });
    assert.ok(richFinishArgs.includes('--talk-name=org.freedesktop.secrets'));
    assert.ok(richFinishArgs.includes('--talk-name=org.kde.StatusNotifierWatcher'));
    assert.ok(richFinishArgs.includes('--filesystem=xdg-documents'));
    assert.equal(richFinishArgs.filter((a) => a === '--socket=wayland').length, 1);

    const fpDesktop = buildFlatpakDesktopEntry({
        'appId': 'net.maiyun.sample',
        'name': 'ClickGo Sample App',
        'description': 'Test desc',
        'slug': 'sample',
        'categories': ['Development', 'Utility'],
    });
    assert.match(fpDesktop, /^Exec=sample %U$/m);
    assert.match(fpDesktop, /^Icon=net\.maiyun\.sample$/m);
    assert.match(fpDesktop, /^Categories=Development;Utility;$/m);

    const fpMeta = buildFlatpakMetainfoXml({
        'appId': 'net.maiyun.sample',
        'name': 'ClickGo & Sample',
        'description': 'Desc <tag>',
        'author': 'ClickGo Team',
        'version': '1.2.3',
        'releaseDate': '2026-04-01',
    });
    assert.match(fpMeta, /<id>net\.maiyun\.sample<\/id>/);
    assert.match(fpMeta, /<name>ClickGo &amp; Sample<\/name>/);
    assert.match(fpMeta, /<summary>Desc &lt;tag&gt;<\/summary>/);
    assert.match(fpMeta, /<launchable type="desktop-id">net\.maiyun\.sample\.desktop<\/launchable>/);
    assert.match(fpMeta, /<release version="1\.2\.3" date="2026-04-01"\/>/);

    const fpManifest = buildFlatpakManifestJson({
        'appId': 'net.maiyun.sample',
        'slug': 'sample',
        'runtime': 'org.gnome.Platform',
        'runtimeVersion': '48',
        'sdk': 'org.gnome.Sdk',
        'finishArgs': baseFinishArgs,
        'iconDirs': ['48x48', '256x256'],
    });
    assert.equal(fpManifest.id, 'net.maiyun.sample');
    assert.equal(fpManifest.command, 'sample');
    const fpCmds = fpManifest.modules[0]['build-commands'].join('\n');
    assert.match(fpCmds, /\/app\/lib\/sample\/sample/);
    assert.match(fpCmds, /\/app\/lib\/sample\/web/);
    assert.match(fpCmds, /ln -s \/app\/lib\/sample\/sample \/app\/bin\/sample/);
    assert.match(fpCmds, /\/app\/share\/applications\/net\.maiyun\.sample\.desktop/);
    assert.match(fpCmds, /\/app\/share\/metainfo\/net\.maiyun\.sample\.metainfo\.xml/);
    assert.match(fpCmds, /\/app\/share\/icons\/hicolor\/256x256\/apps\/net\.maiyun\.sample\.png/);

    assert.match(getFlatpakInstallCommand('debian'), /apt-get install -y flatpak flatpak-builder/);
    assert.match(getFlatpakInstallCommand('redhat'), /dnf install -y flatpak flatpak-builder/);
    assert.match(getFlatpakInstallCommand('arch'), /pacman -S --needed --noconfirm flatpak flatpak-builder/);
    assert.match(getFlatpakInstallCommand('suse'), /zypper --non-interactive install flatpak flatpak-builder/);

    const fpDoctor = await inspectEnvironment({
        'platform': 'linux',
        'arch': 'x64',
        'format': 'flatpak',
    });
    const fpBuilderItem = fpDoctor.items.find((i) => i.id === 'flatpak-builder');
    assert.ok(fpBuilderItem, 'doctor must report flatpak-builder when format includes flatpak');
    if (process.platform === 'linux') {
        const fpRuntimeItem = fpDoctor.items.find((i) => i.id === 'flatpak-runtime');
        assert.ok(fpRuntimeItem, 'doctor on Linux must report flatpak-runtime');
    }

    const fpBuildRes = await buildNative({
        'projectDir': projDir,
        'platform': 'linux',
        'arch': 'x64',
        'format': 'flatpak',
        'outDir': outDir,
        'shellPath': shellBin,
    });
    assert.equal(fpBuildRes.artifacts.length, 1);
    const fpArtifact = fpBuildRes.artifacts[0];
    assert.ok(
        fpArtifact.endsWith('.flatpak') || fpArtifact.endsWith('.flatpak-stage'),
        `unexpected flatpak artifact: ${fpArtifact}`
    );
    if (fpArtifact.endsWith('.flatpak-stage')) {
        const stagedJson = JSON.parse(await fs.readFile(path.join(fpArtifact, 'net.maiyun.sample.json'), 'utf8'));
        assert.equal(stagedJson.id, 'net.maiyun.sample');
        assert.equal(stagedJson.command, 'sample');
        assert.ok(await fs.stat(path.join(fpArtifact, 'README.txt')).then(() => true).catch(() => false));
        assert.ok(await fs.stat(path.join(fpArtifact, 'payload', 'sample')).then(() => true).catch(() => false));
        assert.ok(await fs.stat(path.join(fpArtifact, 'payload', 'web', 'manifest.json')).then(() => true).catch(() => false));
        assert.ok(await fs.stat(path.join(fpArtifact, 'payload', 'net.maiyun.sample.desktop')).then(() => true).catch(() => false));
        assert.ok(await fs.stat(path.join(fpArtifact, 'payload', 'net.maiyun.sample.metainfo.xml')).then(() => true).catch(() => false));
    }

    console.log('All clickgo-compiler zero-Electron native packager & doctor checks passed (Linux .deb/.tar.gz/dir/flatpak, Win .zip, macOS .app/.zip, ICO/ICNS, doctor/preflight).');
}
finally {
    await fs.rm(tmpRoot, { 'recursive': true, 'force': true });
}
