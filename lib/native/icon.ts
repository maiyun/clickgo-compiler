import * as fs from 'fs/promises';

const pngSignature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

/** --- PNG 尺寸信息 --- */
export interface IPngInfo {
    'width': number;
    'height': number;
    'buffer': Buffer;
}

/**
 * --- 解析并校验 PNG 文件头与 IHDR 尺寸 ---
 * @param filePath PNG 文件路径
 * @returns 宽高与原始 PNG 字节
 */
export async function readPngInfo(filePath: string): Promise<IPngInfo> {
    const buffer = await fs.readFile(filePath);
    if ((buffer.length < 24) || !buffer.subarray(0, 8).equals(pngSignature)) {
        throw new Error(`Invalid PNG icon file: ${filePath}`);
    }
    const chunkType = buffer.subarray(12, 16).toString('ascii');
    if (chunkType !== 'IHDR') {
        throw new Error(`Malformed PNG header (missing IHDR): ${filePath}`);
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if ((width <= 0) || (height <= 0)) {
        throw new Error(`Invalid PNG dimensions (${width}x${height}): ${filePath}`);
    }
    return { 'width': width, 'height': height, 'buffer': buffer };
}

/**
 * --- 将 PNG 无损封装为标准 Windows .ico（Vista+ PNG-in-ICO 规范） ---
 * @param info 已校验的 PNG 数据
 * @returns .ico 二进制内容
 */
export function buildIcoFromPng(info: IPngInfo): Buffer {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);     // --- Reserved ---
    header.writeUInt16LE(1, 2);     // --- Type: ICO ---
    header.writeUInt16LE(1, 4);     // --- Image count ---

    const entry = Buffer.alloc(16);
    // --- ICO 规范中 0 代表 256px 及以上尺寸 ---
    entry.writeUInt8(info.width >= 256 ? 0 : info.width, 0);
    entry.writeUInt8(info.height >= 256 ? 0 : info.height, 1);
    entry.writeUInt8(0, 2);         // --- Palette count ---
    entry.writeUInt8(0, 3);         // --- Reserved ---
    entry.writeUInt16LE(1, 4);      // --- Color planes ---
    entry.writeUInt16LE(32, 6);     // --- Bits per pixel ---
    entry.writeUInt32LE(info.buffer.length, 8);
    entry.writeUInt32LE(22, 12);    // --- Offset: 6 + 16 ---

    return Buffer.concat([header, entry, info.buffer]);
}

/**
 * --- 将 PNG 无损封装为标准 macOS .icns（支持 256 / 512 / 1024 正方形 PNG） ---
 * @param info 已校验的 PNG 数据
 * @returns .icns 二进制内容
 */
export function buildIcnsFromPng(info: IPngInfo): Buffer {
    let iconType = 'ic09'; // --- 512x512 PNG ---
    if (info.width >= 1024) {
        iconType = 'ic10'; // --- 1024x1024 PNG ---
    }
    else if (info.width <= 256) {
        iconType = 'ic08'; // --- 256x256 PNG ---
    }
    const chunkLen = 8 + info.buffer.length;
    const totalLen = 8 + chunkLen;
    const out = Buffer.alloc(totalLen);
    out.write('icns', 0, 'ascii');
    out.writeUInt32BE(totalLen, 4);
    out.write(iconType, 8, 'ascii');
    out.writeUInt32BE(chunkLen, 12);
    info.buffer.copy(out, 16);
    return out;
}

/**
 * --- 选择最贴近的标准 Linux hicolor 图标目录尺寸 ---
 * @param size 原始边长
 * @returns hicolor 目录名，如 512x512
 */
export function resolveHicolorDir(size: number): string {
    const standard = [16, 32, 48, 64, 128, 256, 512];
    if (standard.includes(size)) {
        return `${size}x${size}`;
    }
    return size >= 512 ? '512x512' : '256x256';
}
