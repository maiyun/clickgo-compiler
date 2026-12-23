import * as fs from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { buildIcoFromPng, readPngInfo } from './icon.js';
import { defaultShellVersion } from './shell.js';
import { pathExists } from './tools.js';
import type { INativeInitOptions, INativeInitResult } from './types.js';

/** --- 新建项目与单文件运行默认使用的 ClickGo 前端运行时版本 --- */
export const defaultClickGoVersion = '10.0.0';

// ============================
// --- 纯 TS 生成默认 PNG 图标 ---
// ============================

const crc32Table = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; ++n) {
        let c = n;
        for (let k = 0; k < 8; ++k) {
            c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        tbl[n] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf: Buffer): number {
    let c = 0xFFFFFFFF;
    for (const byte of buf) {
        c = crc32Table[(c ^ byte) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * --- 生成带圆角底色的 256x256 RGBA PNG 占位图标（零外部依赖，兼容各平台打包器） ---
 * @returns 完整 PNG Buffer
 */
function createDefaultIconPng(): Buffer {
    const size = 256;
    const radius = 52;
    const stride = 1 + size * 4;
    const raw = Buffer.alloc(stride * size, 0);

    for (let y = 0; y < size; ++y) {
        const rowOff = y * stride;
        raw[rowOff] = 0;
        for (let x = 0; x < size; ++x) {
            const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
            const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
            const dist = Math.hypot(dx, dy);
            let alpha = 0;
            if (dist <= radius) {
                alpha = 255;
            }
            else if (dist < radius + 1.5) {
                alpha = Math.round(((radius + 1.5 - dist) / 1.5) * 255);
            }
            if (alpha <= 0) {
                continue;
            }
            const t = (x + y) / (2 * size);
            const p = rowOff + 1 + x * 4;
            raw[p] = 255;
            raw[p + 1] = Math.round(108 + 24 * (1 - t));
            raw[p + 2] = Math.round(32 + 16 * t);
            raw[p + 3] = alpha;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const idat = zlib.deflateSync(raw, { 'level': 9 });
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

function toProjectSlug(rawName: string): string {
    const cleaned = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    return cleaned.length >= 2 && /^[a-z0-9]/.test(cleaned) ? cleaned : 'clickgo-app';
}

function toDisplayName(rawBase: string): string {
    const words = rawBase.replace(/[-_]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
        return 'ClickGo App';
    }
    return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function buildAppConfigJson(id: string, name: string): string {
    return `${JSON.stringify({
        'id': id,
        'name': name,
        'ver': 1,
        'version': '1.0',
        'author': 'clickgo',
        'controls': [
            '/clickgo/control/common',
            '/clickgo/control/form',
        ],
        'main': '/package/form/main',
    }, null, 4)}\n`;
}

function buildAppEntryJs(): string {
    return [
        'import * as clickgo from \'clickgo\';',
        'import main from \'./form/main.js\';',
        '',
        'export default class extends clickgo.core.AbstractApp {',
        '',
        '    async main(data) {',
        '        await this.run(await clickgo.form.create(this, main, data));',
        '    }',
        '',
        '}',
        '',
    ].join('\n');
}

function buildFormXml(name: string, rust: boolean): string {
    const safeTitle = name.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const lines = [
        '<form',
        `    title="${safeTitle}"`,
        '    icon="/package/icon.png"',
        '    width="960"',
        '    height="640"',
        '    min-width="640"',
        '    min-height="420"',
        '    padding="16"',
        '    direction="v"',
        '>',
        '    <layout direction="v" gutter="12">',
        `        <label>${safeTitle} is running.</label>`,
        '        <layout gutter="8">',
        '            <button type="cg" @click="onHostInfo">Host Info</button>',
    ];
    if (rust) {
        lines.push('            <button @click="onPingRust">Ping Rust Command</button>');
    }
    lines.push(
        '        </layout>',
        '        <text :value="output" rows="12" readonly style="width: 100%;"></text>',
        '    </layout>',
        '</form>',
        ''
    );
    return lines.join('\n');
}

function buildFormJs(rust: boolean): string {
    const pingMethod = rust ? [
        '',
        '    async onPingRust() {',
        '        try {',
        '            const res = await clickgo.native.invoke(this, \'ext.app.ping\', { \'message\': \'hello\' });',
        '            this.output = JSON.stringify(res, null, 2);',
        '        }',
        '        catch (err) {',
        '            this.output = String(err?.message || err);',
        '        }',
        '    }',
    ] : [];

    return [
        'import * as clickgo from \'clickgo\';',
        '',
        'export default class extends clickgo.form.AbstractForm {',
        '',
        '    output = \'Ready.\';',
        '',
        '    async onHostInfo() {',
        '        if (!clickgo.isNative()) {',
        '            this.output = \'Running in browser mode.\';',
        '            return;',
        '        }',
        '        const info = await clickgo.native.getHostInfo(this);',
        '        this.output = JSON.stringify(info, null, 2);',
        '    }',
        ...pingMethod,
        '',
        '}',
        '',
    ].join('\n');
}

function buildManifestJson(opts: { 'id': string; 'name': string; 'rust': boolean; }): string {
    const perms: any[] = [
        'window.*',
        'system.*',
        'storage.app',
        'db.app',
        {
            'allow': 'fs.*',
            'scope': {
                'paths': ['$APP_DATA/**', '$DOCUMENTS/**'],
                'deny': ['**/.env', '**/.ssh/**'],
            },
        },
    ];
    if (opts.rust) {
        perms.push('ext.app.*');
    }
    return `${JSON.stringify({
        'id': opts.id,
        'name': opts.name,
        'version': '0.1.0',
        'app': 'app.cga',
        'clickgo': {
            'version': defaultClickGoVersion,
        },
        'window': {
            'width': 960,
            'height': 640,
            'minWidth': 640,
            'minHeight': 420,
            'frame': false,
            'resizable': true,
            'showOnStart': true,
            'quitOnClose': true,
        },
        'tray': {
            'enabled': false,
        },
        'permissions': perms,
        'pregrant': 'all',
        'build': {
            'outDir': 'release',
            'icon': 'icons/icon.png',
            ...(opts.rust ? {} : { 'shellVersion': defaultShellVersion }),
            'description': `${opts.name} desktop application`,
            'author': 'Author <dev@example.com>',
            'categories': ['Utility'],
        },
    }, null, 4)}\n`;
}

function buildCargoToml(slug: string, name: string): string {
    const safeDesc = name.replace(/"/g, '\\"');
    return [
        '[package]',
        `name = "${slug}"`,
        'version = "0.1.0"',
        'edition = "2024"',
        `description = "${safeDesc} desktop application"`,
        '',
        '[dependencies]',
        'clickgo-native = "4"',
        'serde_json = "1"',
        'tauri = { version = "2", features = ["tray-icon", "image-png"] }',
        '',
        '[build-dependencies]',
        'tauri-build = "2"',
        '',
    ].join('\n');
}

function buildBuildRs(): string {
    return 'fn main() {\n    tauri_build::build()\n}\n';
}

function buildTauriConfJson(id: string, name: string): string {
    return `${JSON.stringify({
        '$schema': 'https://schema.tauri.app/config/2',
        'productName': name,
        'identifier': id,
        'app': {
            'windows': [],
            'security': {
                'csp': null,
            },
        },
        'bundle': {
            'active': false,
            'icon': [
                'icons/icon.png',
                'icons/icon.ico',
            ],
        },
    }, null, 4)}\n`;
}

function buildRustMainRs(): string {
    return [
        '#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]',
        '',
        'use clickgo_native::ClickGoApp;',
        'use serde_json::json;',
        '',
        'fn main() {',
        '    ClickGoApp::builder()',
        '        .on_setup(|host| {',
        '            // Start headless background services or register MCP tools here.',
        '            let _ = host;',
        '            Ok(())',
        '        })',
        '        .command("ext.app.ping")',
        '        .require("ext.app.ping")',
        '        .handle(|ctx, payload| async move {',
        '            Ok(json!({',
        '                "ok": true,',
        '                "appId": ctx.app_id(),',
        '                "echo": payload,',
        '            }))',
        '        })',
        '        .run(tauri::generate_context!())',
        '        .expect("failed to launch application");',
        '}',
        '',
    ].join('\n');
}

function buildGitignore(rust: boolean): string {
    const lines = [
        'release/',
        'web/app.cga',
        'app/app.pack.js',
        '.DS_Store',
        'Thumbs.db',
    ];
    if (rust) {
        lines.unshift('target/');
    }
    return `${lines.join('\n')}\n`;
}

/**
 * --- 初始化一个新的 ClickGo 桌面应用标准目录结构（支持免 Rust 模式与自定义 Rust 模式） ---
 * @param opts 初始化选项
 * @returns 已生成的项目路径、模式与文件列表
 */
export async function initNativeProject(opts: INativeInitOptions = {}): Promise<INativeInitResult> {
    const dir = path.resolve(opts.targetDir ?? process.cwd());
    const rust = Boolean(opts.rust);
    const baseName = path.basename(dir);
    const slug = toProjectSlug(opts.name ?? baseName);
    const trimmedName = opts.name?.trim();
    const name = trimmedName && trimmedName.length > 0 ? trimmedName : toDisplayName(baseName);
    const trimmedId = opts.id?.trim();
    const id = trimmedId && trimmedId.length > 0 ? trimmedId : `net.example.${slug.replace(/-/g, '')}`;

    if (!opts.force) {
        const markers = [
            path.join(dir, 'manifest.json'),
            path.join(dir, 'web', 'manifest.json'),
            path.join(dir, 'app', 'config.json'),
            path.join(dir, 'Cargo.toml'),
        ];
        for (const marker of markers) {
            if (await pathExists(marker)) {
                throw new Error(
                    `Target directory already contains a project file (${path.relative(dir, marker)}). ` +
                    'Choose an empty directory or pass --force to overwrite.'
                );
            }
        }
    }

    const iconPng = createDefaultIconPng();
    const filesToWrite: Array<{ 'rel': string; 'content': string | Buffer; }> = [
        { 'rel': 'app/config.json', 'content': buildAppConfigJson(id, name) },
        { 'rel': 'app/app.js', 'content': buildAppEntryJs() },
        { 'rel': 'app/icon.png', 'content': iconPng },
        { 'rel': 'app/form/main.xml', 'content': buildFormXml(name, rust) },
        { 'rel': 'app/form/main.js', 'content': buildFormJs(rust) },
        { 'rel': 'web/manifest.json', 'content': buildManifestJson({ 'id': id, 'name': name, 'rust': rust }) },
        { 'rel': 'icons/icon.png', 'content': iconPng },
        { 'rel': '.gitignore', 'content': buildGitignore(rust) },
    ];

    if (rust) {
        await fs.mkdir(path.join(dir, 'icons'), { 'recursive': true });
        const tempPng = path.join(dir, 'icons', 'icon.png');
        await fs.writeFile(tempPng, iconPng);
        const icoBuf = buildIcoFromPng(await readPngInfo(tempPng));
        filesToWrite.push(
            { 'rel': 'icons/icon.ico', 'content': icoBuf },
            { 'rel': 'Cargo.toml', 'content': buildCargoToml(slug, name) },
            { 'rel': 'build.rs', 'content': buildBuildRs() },
            { 'rel': 'tauri.conf.json', 'content': buildTauriConfJson(id, name) },
            { 'rel': 'src/main.rs', 'content': buildRustMainRs() },
        );
    }

    const created: string[] = [];
    for (const file of filesToWrite) {
        const dest = path.join(dir, file.rel);
        await fs.mkdir(path.dirname(dest), { 'recursive': true });
        await fs.writeFile(dest, file.content);
        created.push(file.rel);
    }

    return {
        'dir': dir,
        'mode': rust ? 'rust' : 'shell',
        'id': id,
        'name': name,
        'files': created,
    };
}
