import * as fs from 'fs/promises';
import * as zlib from 'zlib';

/** --- PNG 尺寸信息 --- */
export interface IPngInfo {
    'width': number;
    'height': number;
    'buffer': Buffer;
}

/** --- Linux hicolor 图标条目 --- */
export interface ILinuxIconEntry {
    'size': number;
    'dir': string;
    'buffer': Buffer;
}

/** --- 解码后的 8-bit RGBA 像素缓冲区 --- */
interface IRgbaImage {
    'width': number;
    'height': number;
    'data': Uint8Array;
}

const pngSignature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const icoSizes = [16, 24, 32, 48, 64, 128, 256] as const;
const icnsEntries: ReadonlyArray<{ 'type': string; 'size': number; }> = [
    { 'type': 'icp4', 'size': 16 },
    { 'type': 'icp5', 'size': 32 },
    { 'type': 'icp6', 'size': 64 },
    { 'type': 'ic07', 'size': 128 },
    { 'type': 'ic08', 'size': 256 },
    { 'type': 'ic09', 'size': 512 },
    { 'type': 'ic10', 'size': 1024 },
];
const linuxIconSizes = [16, 32, 48, 64, 128, 256, 512] as const;

const crcTable = buildCrcTable();

// ================
// --- 公开 API ---
// ================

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
 * --- 将 PNG 高质量重采样并封装为多尺寸标准 Windows .ico ---
 * 256px 以下输出 32-bit BGRA DIB 位图以兼容 NSIS 与旧版 Shell，256px 输出 PNG 帧；
 * 若源 PNG 无法解码像素（例如仅含 IHDR 的最小测试占位文件），回退为单帧封装。
 * @param info 已校验的 PNG 数据
 * @returns .ico 二进制内容
 */
export function buildIcoFromPng(info: IPngInfo): Buffer {
    const decoded = decodePngRgba(info.buffer);
    if (!decoded) {
        return buildSingleFrameIcoFallback(info);
    }

    const maxSide = Math.max(decoded.width, decoded.height);
    const targetSizes = selectTargetSizes(icoSizes, maxSide, 256);
    const frames: Array<{ 'size': number; 'data': Buffer; }> = [];

    for (const size of targetSizes) {
        const resized = resizeToSquareRgba(decoded, size);
        const data = size >= 256 ? encodePngRgba(resized) : encodeIcoDib(resized);
        frames.push({ 'size': size, 'data': data });
    }

    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(frames.length, 4);

    const dirEntries: Buffer[] = [];
    let offset = 6 + (frames.length * 16);
    for (const frame of frames) {
        const entry = Buffer.alloc(16);
        entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 0);
        entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 1);
        entry.writeUInt8(0, 2);
        entry.writeUInt8(0, 3);
        entry.writeUInt16LE(1, 4);
        entry.writeUInt16LE(32, 6);
        entry.writeUInt32LE(frame.data.length, 8);
        entry.writeUInt32LE(offset, 12);
        dirEntries.push(entry);
        offset += frame.data.length;
    }

    return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.data)]);
}

/**
 * --- 将 PNG 高质量重采样并封装为多尺寸标准 macOS .icns ---
 * 为 16..1024 标准档位写入对应像素尺寸的 PNG chunk；
 * 若源 PNG 无法解码像素，回退为单 chunk 封装。
 * @param info 已校验的 PNG 数据
 * @returns .icns 二进制内容
 */
export function buildIcnsFromPng(info: IPngInfo): Buffer {
    const decoded = decodePngRgba(info.buffer);
    if (!decoded) {
        return buildSingleChunkIcnsFallback(info);
    }

    const maxSide = Math.max(decoded.width, decoded.height);
    const targetSizes = new Set(selectTargetSizes(icnsEntries.map((e) => e.size), maxSide, 1024));
    const chunks: Buffer[] = [];

    for (const entry of icnsEntries) {
        if (!targetSizes.has(entry.size)) {
            continue;
        }
        const pngData = (decoded.width === entry.size) && (decoded.height === entry.size)
            ? info.buffer
            : encodePngRgba(resizeToSquareRgba(decoded, entry.size));
        const chunk = Buffer.alloc(8 + pngData.length);
        chunk.write(entry.type, 0, 'ascii');
        chunk.writeUInt32BE(chunk.length, 4);
        pngData.copy(chunk, 8);
        chunks.push(chunk);
    }

    const totalLen = 8 + chunks.reduce((sum, c) => sum + c.length, 0);
    const header = Buffer.alloc(8);
    header.write('icns', 0, 'ascii');
    header.writeUInt32BE(totalLen, 4);
    return Buffer.concat([header, ...chunks]);
}

/**
 * --- 将 PNG 高质量重采样为 Linux hicolor 多尺寸图标集 ---
 * 保证每个输出文件像素与目标目录名完全一致；源 PNG 无法解码时回退为单尺寸原图。
 * @param info 已校验的 PNG 数据
 * @returns 多尺寸 hicolor 图标列表
 */
export function buildLinuxIconsFromPng(info: IPngInfo): ILinuxIconEntry[] {
    const decoded = decodePngRgba(info.buffer);
    if (!decoded) {
        const dir = resolveHicolorDir(info.width);
        const size = parseInt(dir.split('x')[0], 10) || info.width;
        return [{ 'size': size, 'dir': dir, 'buffer': info.buffer }];
    }

    const maxSide = Math.max(decoded.width, decoded.height);
    const targetSizes = selectTargetSizes(linuxIconSizes, maxSide, 512);
    const results: ILinuxIconEntry[] = [];

    for (const size of targetSizes) {
        const buffer = (decoded.width === size) && (decoded.height === size)
            ? info.buffer
            : encodePngRgba(resizeToSquareRgba(decoded, size));
        results.push({ 'size': size, 'dir': `${size}x${size}`, 'buffer': buffer });
    }
    return results;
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

// ================
// --- 内部辅助 ---
// ================

/**
 * --- 按源图最大边长筛选不放大且不超过上限的目标尺寸列表 ---
 * @param candidates 升序标准尺寸列表
 * @param sourceMax 源图最大边长
 * @param cap 允许的最大目标尺寸
 * @returns 选中的目标尺寸列表
 */
function selectTargetSizes(candidates: readonly number[], sourceMax: number, cap: number): number[] {
    const limit = Math.min(sourceMax, cap);
    const selected = candidates.filter((s) => s <= limit);
    if (selected.length > 0) {
        return selected;
    }
    return [candidates[0]];
}

/**
 * --- 无法解码像素时的单帧 ICO 回退封装 ---
 * @param info 原始 PNG 信息
 * @returns 单帧 ICO 字节
 */
function buildSingleFrameIcoFallback(info: IPngInfo): Buffer {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);

    const entry = Buffer.alloc(16);
    entry.writeUInt8(info.width >= 256 ? 0 : info.width, 0);
    entry.writeUInt8(info.height >= 256 ? 0 : info.height, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(info.buffer.length, 8);
    entry.writeUInt32LE(22, 12);

    return Buffer.concat([header, entry, info.buffer]);
}

/**
 * --- 无法解码像素时的单 chunk ICNS 回退封装 ---
 * @param info 原始 PNG 信息
 * @returns 单 chunk ICNS 字节
 */
function buildSingleChunkIcnsFallback(info: IPngInfo): Buffer {
    let iconType = 'ic09';
    if (info.width >= 1024) {
        iconType = 'ic10';
    }
    else if (info.width <= 256) {
        iconType = 'ic08';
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
 * --- 将正方形 RGBA 图像编码为 Windows ICO 32-bit BGRA DIB（含 AND Mask） ---
 * @param img 正方形 RGBA 图像
 * @returns DIB 二进制内容
 */
function encodeIcoDib(img: IRgbaImage): Buffer {
    const { width, height, data } = img;
    const headerSize = 40;
    const xorSize = width * height * 4;
    const andRowBytes = Math.ceil(width / 32) * 4;
    const andSize = andRowBytes * height;
    const buf = Buffer.alloc(headerSize + xorSize + andSize, 0);

    buf.writeUInt32LE(headerSize, 0);
    buf.writeInt32LE(width, 4);
    // --- ICO DIB 规范要求 biHeight 为 XOR 与 AND 两张图高度之和（2 * height） ---
    buf.writeInt32LE(height * 2, 8);
    buf.writeUInt16LE(1, 12);
    buf.writeUInt16LE(32, 14);
    buf.writeUInt32LE(0, 16);
    buf.writeUInt32LE(xorSize + andSize, 20);

    const andBase = headerSize + xorSize;
    for (let y = 0; y < height; ++y) {
        const srcRow = (height - 1 - y) * width * 4;
        const dstRow = headerSize + (y * width * 4);
        const andRow = andBase + (y * andRowBytes);
        for (let x = 0; x < width; ++x) {
            const si = srcRow + (x * 4);
            const di = dstRow + (x * 4);
            buf[di] = data[si + 2];
            buf[di + 1] = data[si + 1];
            buf[di + 2] = data[si];
            buf[di + 3] = data[si + 3];
            if (data[si + 3] === 0) {
                buf[andRow + (x >> 3)] |= 1 << (7 - (x & 7));
            }
        }
    }

    return buf;
}

/**
 * --- 将任意宽高 RGBA 图像等比高质量重采样并居中放入目标正方形透明画布 ---
 * @param src 源 RGBA 图像
 * @param targetSize 目标正方形边长
 * @returns 目标尺寸 RGBA 图像
 */
function resizeToSquareRgba(src: IRgbaImage, targetSize: number): IRgbaImage {
    if ((src.width === targetSize) && (src.height === targetSize)) {
        return src;
    }

    const scale = Math.min(targetSize / src.width, targetSize / src.height);
    const fitW = Math.max(1, Math.round(src.width * scale));
    const fitH = Math.max(1, Math.round(src.height * scale));
    const scaled = resizeRgbaLanczos3(src, fitW, fitH);

    if ((fitW === targetSize) && (fitH === targetSize)) {
        return scaled;
    }

    const canvas = new Uint8Array(targetSize * targetSize * 4);
    const offsetX = Math.floor((targetSize - fitW) / 2);
    const offsetY = Math.floor((targetSize - fitH) / 2);
    for (let y = 0; y < fitH; ++y) {
        const srcStart = y * fitW * 4;
        const dstStart = ((y + offsetY) * targetSize + offsetX) * 4;
        canvas.set(scaled.data.subarray(srcStart, srcStart + (fitW * 4)), dstStart);
    }
    return { 'width': targetSize, 'height': targetSize, 'data': canvas };
}

/**
 * --- 使用可分离 Premultiplied-Alpha Lanczos3 滤波器高质量缩放 RGBA 图像 ---
 * 缩小时按源/目标比例扩展滤波核支撑半径，消除高频混叠锯齿；预乘 Alpha 防止半透明边缘产生黑/白晕边。
 * @param src 源 RGBA 图像
 * @param dstW 目标宽度
 * @param dstH 目标高度
 * @returns 缩放后的 RGBA 图像
 */
function resizeRgbaLanczos3(src: IRgbaImage, dstW: number, dstH: number): IRgbaImage {
    const srcW = src.width;
    const srcH = src.height;
    const srcData = src.data;

    // --- 预乘 Alpha 转换到浮点空间 ---
    const premul = new Float32Array(srcW * srcH * 4);
    for (let i = 0; i < srcData.length; i += 4) {
        const a = srcData[i + 3] / 255;
        premul[i] = srcData[i] * a;
        premul[i + 1] = srcData[i + 1] * a;
        premul[i + 2] = srcData[i + 2] * a;
        premul[i + 3] = srcData[i + 3];
    }

    // --- 第一趟：水平方向重采样 (srcW x srcH -> dstW x srcH) ---
    const horizWeights = buildLanczosWeights(srcW, dstW);
    const temp = new Float32Array(dstW * srcH * 4);
    for (let y = 0; y < srcH; ++y) {
        const srcRow = y * srcW * 4;
        const dstRow = y * dstW * 4;
        for (let x = 0; x < dstW; ++x) {
            const w = horizWeights[x];
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;
            for (let k = 0; k < w.weights.length; ++k) {
                const wt = w.weights[k];
                const idx = srcRow + ((w.left + k) * 4);
                r += premul[idx] * wt;
                g += premul[idx + 1] * wt;
                b += premul[idx + 2] * wt;
                a += premul[idx + 3] * wt;
            }
            const outIdx = dstRow + (x * 4);
            temp[outIdx] = r;
            temp[outIdx + 1] = g;
            temp[outIdx + 2] = b;
            temp[outIdx + 3] = a;
        }
    }

    // --- 第二趟：垂直方向重采样 (dstW x srcH -> dstW x dstH) 并还原非预乘 RGBA ---
    const vertWeights = buildLanczosWeights(srcH, dstH);
    const out = new Uint8Array(dstW * dstH * 4);
    for (let y = 0; y < dstH; ++y) {
        const w = vertWeights[y];
        const dstRow = y * dstW * 4;
        for (let x = 0; x < dstW; ++x) {
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;
            for (let k = 0; k < w.weights.length; ++k) {
                const wt = w.weights[k];
                const idx = (((w.left + k) * dstW) + x) * 4;
                r += temp[idx] * wt;
                g += temp[idx + 1] * wt;
                b += temp[idx + 2] * wt;
                a += temp[idx + 3] * wt;
            }
            const outIdx = dstRow + (x * 4);
            const clampedA = clampByte(a);
            if (clampedA === 0) {
                out[outIdx] = 0;
                out[outIdx + 1] = 0;
                out[outIdx + 2] = 0;
                out[outIdx + 3] = 0;
            }
            else {
                const invA = 255 / clampedA;
                out[outIdx] = clampByte(r * invA);
                out[outIdx + 1] = clampByte(g * invA);
                out[outIdx + 2] = clampByte(b * invA);
                out[outIdx + 3] = clampedA;
            }
        }
    }

    return { 'width': dstW, 'height': dstH, 'data': out };
}

/**
 * --- 预计算单轴 Lanczos3 采样窗口与归一化权重 ---
 * @param srcLen 源轴长度
 * @param dstLen 目标轴长度
 * @returns 每个目标坐标对应的采样起点与权重数组
 */
function buildLanczosWeights(srcLen: number, dstLen: number): Array<{ 'left': number; 'weights': Float32Array; }> {
    const a = 3;
    const ratio = srcLen / dstLen;
    const filterScale = ratio > 1 ? ratio : 1;
    const support = a * filterScale;
    const result: Array<{ 'left': number; 'weights': Float32Array; }> = [];

    for (let i = 0; i < dstLen; ++i) {
        const center = ((i + 0.5) * ratio) - 0.5;
        const left = Math.max(0, Math.floor(center - support));
        const right = Math.min(srcLen - 1, Math.ceil(center + support));
        const count = Math.max(1, right - left + 1);
        const weights = new Float32Array(count);
        let sum = 0;

        for (let k = 0; k < count; ++k) {
            const x = ((left + k) - center) / filterScale;
            const w = lanczosKernel(x, a);
            weights[k] = w;
            sum += w;
        }

        if (sum !== 0) {
            for (let k = 0; k < count; ++k) {
                weights[k] /= sum;
            }
        }
        else {
            weights[0] = 1;
        }
        result.push({ 'left': left, 'weights': weights });
    }
    return result;
}

/**
 * --- Lanczos 核函数 ---
 * @param x 归一化距离
 * @param a 窗口阶数
 * @returns 核权重值
 */
function lanczosKernel(x: number, a: number): number {
    const ax = Math.abs(x);
    if (ax === 0) {
        return 1;
    }
    if (ax >= a) {
        return 0;
    }
    const px = Math.PI * ax;
    return (Math.sin(px) / px) * (Math.sin(px / a) / (px / a));
}

/**
 * --- 将浮点通道值四舍五入并截断到 [0, 255] ---
 * @param value 浮点通道值
 * @returns 8-bit 无符号整数
 */
function clampByte(value: number): number {
    if (value <= 0) {
        return 0;
    }
    if (value >= 255) {
        return 255;
    }
    return Math.round(value);
}

// ========================
// --- 纯 TS PNG 编解码 ---
// ========================

/**
 * --- 解码标准 PNG（支持灰度/RGB/索引色/RGBA、1/2/4/8/16-bit、tRNS 与 Adam7 交错） ---
 * @param buffer PNG 原始字节
 * @returns 解码后的 8-bit RGBA 图像，格式无效或缺少像素数据时返回 null
 */
function decodePngRgba(buffer: Buffer): IRgbaImage | null {
    if ((buffer.length < 33) || !buffer.subarray(0, 8).equals(pngSignature)) {
        return null;
    }

    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let palette: Buffer | null = null;
    let trns: Buffer | null = null;
    const idatChunks: Buffer[] = [];

    let offset = 8;
    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buffer.length) {
            return null;
        }
        const chunkData = buffer.subarray(dataStart, dataEnd);

        if (type === 'IHDR') {
            if (length < 13) {
                return null;
            }
            width = chunkData.readUInt32BE(0);
            height = chunkData.readUInt32BE(4);
            bitDepth = chunkData[8];
            colorType = chunkData[9];
            const compression = chunkData[10];
            const filterMethod = chunkData[11];
            interlace = chunkData[12];
            if ((compression !== 0) || (filterMethod !== 0) || ((interlace !== 0) && (interlace !== 1))) {
                return null;
            }
        }
        else if (type === 'PLTE') {
            palette = chunkData;
        }
        else if (type === 'tRNS') {
            trns = chunkData;
        }
        else if (type === 'IDAT') {
            idatChunks.push(chunkData);
        }
        else if (type === 'IEND') {
            break;
        }

        offset = dataEnd + 4;
    }

    if ((width <= 0) || (height <= 0) || (idatChunks.length === 0)) {
        return null;
    }

    const channels = pngChannelsForColorType(colorType);
    if ((channels === 0) || !isValidPngBitDepth(colorType, bitDepth)) {
        return null;
    }
    if ((colorType === 3) && !palette) {
        return null;
    }

    let inflated: Buffer;
    try {
        inflated = zlib.inflateSync(Buffer.concat(idatChunks));
    }
    catch {
        return null;
    }

    const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
    const rgba = new Uint8Array(width * height * 4);

    if (interlace === 0) {
        const raw = unfilterPngPass(inflated, 0, width, height, channels, bitDepth, bpp);
        if (!raw) {
            return null;
        }
        writePngPassToRgba(raw.pixels, width, height, colorType, bitDepth, palette, trns, rgba, width, 0, 0, 1, 1);
        return { 'width': width, 'height': height, 'data': rgba };
    }

    // --- Adam7 交错扫描解码 ---
    const startX = [0, 4, 0, 2, 0, 1, 0];
    const startY = [0, 0, 4, 0, 2, 0, 1];
    const stepX = [8, 8, 4, 4, 2, 2, 1];
    const stepY = [8, 8, 8, 4, 4, 2, 2];
    let cursor = 0;
    for (let pass = 0; pass < 7; ++pass) {
        const passW = Math.ceil((width - startX[pass]) / stepX[pass]);
        const passH = Math.ceil((height - startY[pass]) / stepY[pass]);
        if ((passW <= 0) || (passH <= 0)) {
            continue;
        }
        const raw = unfilterPngPass(inflated, cursor, passW, passH, channels, bitDepth, bpp);
        if (!raw) {
            return null;
        }
        cursor = raw.nextOffset;
        writePngPassToRgba(
            raw.pixels,
            passW,
            passH,
            colorType,
            bitDepth,
            palette,
            trns,
            rgba,
            width,
            startX[pass],
            startY[pass],
            stepX[pass],
            stepY[pass]
        );
    }

    return { 'width': width, 'height': height, 'data': rgba };
}

/**
 * --- 将 8-bit RGBA 图像无损编码为标准 32-bit PNG ---
 * @param img RGBA 图像
 * @returns PNG 二进制字节
 */
function encodePngRgba(img: IRgbaImage): Buffer {
    const { width, height, data } = img;
    const rowBytes = width * 4;
    const raw = Buffer.alloc((rowBytes + 1) * height);

    for (let y = 0; y < height; ++y) {
        const dstOffset = y * (rowBytes + 1);
        const srcOffset = y * rowBytes;
        // --- 使用 Sub 滤波提高图标压缩率并保持编码简单快速 ---
        raw[dstOffset] = 1;
        for (let x = 0; x < rowBytes; ++x) {
            const left = x >= 4 ? data[srcOffset + x - 4] : 0;
            raw[dstOffset + 1 + x] = (data[srcOffset + x] - left) & 0xFF;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;  // --- Bit depth ---
    ihdr[9] = 6;  // --- RGBA ---
    ihdr[10] = 0; // --- Compression ---
    ihdr[11] = 0; // --- Filter ---
    ihdr[12] = 0; // --- Non-interlaced ---

    const idat = zlib.deflateSync(raw, { 'level': 9 });
    return Buffer.concat([
        pngSignature,
        buildPngChunk('IHDR', ihdr),
        buildPngChunk('IDAT', idat),
        buildPngChunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * --- 按 PNG 扫描线滤波算法还原单趟原始像素行 ---
 * @param inflated 解压后的 IDAT 数据
 * @param offset 起始字节偏移
 * @param width 本趟宽度
 * @param height 本趟高度
 * @param channels 通道数
 * @param bitDepth 位深
 * @param bpp 每像素字节步长（向上取整，至少 1）
 * @returns 还原后的像素字节与下一偏移，数据不足或未知滤波返回 null
 */
function unfilterPngPass(
    inflated: Buffer,
    offset: number,
    width: number,
    height: number,
    channels: number,
    bitDepth: number,
    bpp: number
): { 'pixels': Uint8Array; 'nextOffset': number; } | null {
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    if (offset + (height * (rowBytes + 1)) > inflated.length) {
        return null;
    }

    const out = new Uint8Array(rowBytes * height);
    let srcCursor = offset;
    for (let y = 0; y < height; ++y) {
        const filterType = inflated[srcCursor++];
        const rowStart = y * rowBytes;
        const prevRowStart = (y - 1) * rowBytes;

        for (let x = 0; x < rowBytes; ++x) {
            const rawByte = inflated[srcCursor++];
            const a = x >= bpp ? out[rowStart + x - bpp] : 0;
            const b = y > 0 ? out[prevRowStart + x] : 0;
            const c = (x >= bpp) && (y > 0) ? out[prevRowStart + x - bpp] : 0;

            let val: number;
            if (filterType === 0) {
                val = rawByte;
            }
            else if (filterType === 1) {
                val = (rawByte + a) & 0xFF;
            }
            else if (filterType === 2) {
                val = (rawByte + b) & 0xFF;
            }
            else if (filterType === 3) {
                val = (rawByte + ((a + b) >> 1)) & 0xFF;
            }
            else if (filterType === 4) {
                val = (rawByte + paethPredictor(a, b, c)) & 0xFF;
            }
            else {
                return null;
            }
            out[rowStart + x] = val;
        }
    }

    return { 'pixels': out, 'nextOffset': srcCursor };
}

/**
 * --- 将已去滤波的单趟 PNG 像素写入目标 8-bit RGBA 画布 ---
 * @param pixels 单趟原始像素字节
 * @param passW 本趟宽度
 * @param passH 本趟高度
 * @param colorType PNG 色彩类型
 * @param bitDepth 位深
 * @param palette 调色板数据
 * @param trns 透明通道块数据
 * @param rgba 目标全图 RGBA 缓冲区
 * @param fullW 全图宽度
 * @param startX 起始 X
 * @param startY 起始 Y
 * @param stepX X 步进
 * @param stepY Y 步进
 * @returns 无返回值
 */
function writePngPassToRgba(
    pixels: Uint8Array,
    passW: number,
    passH: number,
    colorType: number,
    bitDepth: number,
    palette: Buffer | null,
    trns: Buffer | null,
    rgba: Uint8Array,
    fullW: number,
    startX: number,
    startY: number,
    stepX: number,
    stepY: number
): void {
    const channels = pngChannelsForColorType(colorType);
    const rowBytes = Math.ceil((passW * channels * bitDepth) / 8);
    const maxSample = (1 << bitDepth) - 1;

    for (let py = 0; py < passH; ++py) {
        const rowStart = py * rowBytes;
        const dstY = startY + (py * stepY);

        for (let px = 0; px < passW; ++px) {
            const dstX = startX + (px * stepX);
            const dstIdx = ((dstY * fullW) + dstX) * 4;

            if (colorType === 6) {
                if (bitDepth === 8) {
                    const si = rowStart + (px * 4);
                    rgba[dstIdx] = pixels[si];
                    rgba[dstIdx + 1] = pixels[si + 1];
                    rgba[dstIdx + 2] = pixels[si + 2];
                    rgba[dstIdx + 3] = pixels[si + 3];
                }
                else {
                    const si = rowStart + (px * 8);
                    rgba[dstIdx] = pixels[si];
                    rgba[dstIdx + 1] = pixels[si + 2];
                    rgba[dstIdx + 2] = pixels[si + 4];
                    rgba[dstIdx + 3] = pixels[si + 6];
                }
            }
            else if (colorType === 2) {
                let r: number;
                let g: number;
                let b: number;
                let a = 255;
                if (bitDepth === 8) {
                    const si = rowStart + (px * 3);
                    r = pixels[si];
                    g = pixels[si + 1];
                    b = pixels[si + 2];
                    if (trns && (trns.length >= 6)) {
                        const tr = trns.readUInt16BE(0);
                        const tg = trns.readUInt16BE(2);
                        const tb = trns.readUInt16BE(4);
                        if ((r === tr) && (g === tg) && (b === tb)) {
                            a = 0;
                        }
                    }
                }
                else {
                    const si = rowStart + (px * 6);
                    const r16 = (pixels[si] << 8) | pixels[si + 1];
                    const g16 = (pixels[si + 2] << 8) | pixels[si + 3];
                    const b16 = (pixels[si + 4] << 8) | pixels[si + 5];
                    r = pixels[si];
                    g = pixels[si + 2];
                    b = pixels[si + 4];
                    if (trns && (trns.length >= 6)) {
                        const tr = trns.readUInt16BE(0);
                        const tg = trns.readUInt16BE(2);
                        const tb = trns.readUInt16BE(4);
                        if ((r16 === tr) && (g16 === tg) && (b16 === tb)) {
                            a = 0;
                        }
                    }
                }
                rgba[dstIdx] = r;
                rgba[dstIdx + 1] = g;
                rgba[dstIdx + 2] = b;
                rgba[dstIdx + 3] = a;
            }
            else if (colorType === 3) {
                const idx = readSubByteSample(pixels, rowStart, px, bitDepth);
                const palOffset = idx * 3;
                rgba[dstIdx] = palette && (palOffset + 2 < palette.length) ? palette[palOffset] : 0;
                rgba[dstIdx + 1] = palette && (palOffset + 2 < palette.length) ? palette[palOffset + 1] : 0;
                rgba[dstIdx + 2] = palette && (palOffset + 2 < palette.length) ? palette[palOffset + 2] : 0;
                rgba[dstIdx + 3] = trns && (idx < trns.length) ? trns[idx] : 255;
            }
            else if (colorType === 4) {
                if (bitDepth === 8) {
                    const si = rowStart + (px * 2);
                    const g = pixels[si];
                    rgba[dstIdx] = g;
                    rgba[dstIdx + 1] = g;
                    rgba[dstIdx + 2] = g;
                    rgba[dstIdx + 3] = pixels[si + 1];
                }
                else {
                    const si = rowStart + (px * 4);
                    const g = pixels[si];
                    rgba[dstIdx] = g;
                    rgba[dstIdx + 1] = g;
                    rgba[dstIdx + 2] = g;
                    rgba[dstIdx + 3] = pixels[si + 2];
                }
            }
            else if (colorType === 0) {
                let rawGray: number;
                let g: number;
                if (bitDepth === 16) {
                    const si = rowStart + (px * 2);
                    rawGray = (pixels[si] << 8) | pixels[si + 1];
                    g = pixels[si];
                }
                else if (bitDepth === 8) {
                    rawGray = pixels[rowStart + px];
                    g = rawGray;
                }
                else {
                    rawGray = readSubByteSample(pixels, rowStart, px, bitDepth);
                    g = Math.round((rawGray * 255) / maxSample);
                }
                const a = trns && (trns.length >= 2) && (rawGray === trns.readUInt16BE(0)) ? 0 : 255;
                rgba[dstIdx] = g;
                rgba[dstIdx + 1] = g;
                rgba[dstIdx + 2] = g;
                rgba[dstIdx + 3] = a;
            }
        }
    }
}

/**
 * --- 读取 1/2/4/8-bit 紧凑打包的单通道像素值 ---
 * @param pixels 像素行缓冲区
 * @param rowStart 行起始偏移
 * @param px 像素列索引
 * @param bitDepth 位深
 * @returns 采样值
 */
function readSubByteSample(pixels: Uint8Array, rowStart: number, px: number, bitDepth: number): number {
    if (bitDepth === 8) {
        return pixels[rowStart + px];
    }
    const perByte = 8 / bitDepth;
    const byteVal = pixels[rowStart + Math.floor(px / perByte)];
    const shift = 8 - bitDepth - ((px % perByte) * bitDepth);
    return (byteVal >> shift) & ((1 << bitDepth) - 1);
}

/**
 * --- Paeth 预测器 ---
 * @param a 左像素
 * @param b 上像素
 * @param c 左上像素
 * @returns 预测值
 */
function paethPredictor(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if ((pa <= pb) && (pa <= pc)) {
        return a;
    }
    return pb <= pc ? b : c;
}

/**
 * --- 返回 PNG 色彩类型对应的通道数 ---
 * @param colorType PNG 色彩类型码
 * @returns 通道数，不支持的类型返回 0
 */
function pngChannelsForColorType(colorType: number): number {
    if (colorType === 0 || colorType === 3) {
        return 1;
    }
    if (colorType === 2) {
        return 3;
    }
    if (colorType === 4) {
        return 2;
    }
    if (colorType === 6) {
        return 4;
    }
    return 0;
}

/**
 * --- 校验 PNG 色彩类型与位深组合是否合法 ---
 * @param colorType PNG 色彩类型码
 * @param bitDepth 位深
 * @returns 是否合法
 */
function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
    if (colorType === 0) {
        return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    }
    if (colorType === 3) {
        return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    }
    return bitDepth === 8 || bitDepth === 16;
}

/**
 * --- 构造带 CRC32 校验的标准 PNG Chunk ---
 * @param type 4 字节 ASCII 类型码
 * @param data Chunk 载荷
 * @returns 完整 Chunk 字节
 */
function buildPngChunk(type: string, data: Buffer): Buffer {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    const crc = crc32(out.subarray(4, 8 + data.length));
    out.writeUInt32BE(crc >>> 0, 8 + data.length);
    return out;
}

/**
 * --- 预生成 IEEE 802.3 CRC32 查找表 ---
 * @returns 256 项 CRC32 表
 */
function buildCrcTable(): Uint32Array {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; ++n) {
        let c = n;
        for (let k = 0; k < 8; ++k) {
            c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
}

/**
 * --- 计算缓冲区的 CRC32 值 ---
 * @param buf 输入字节
 * @returns 无符号 32 位 CRC32
 */
function crc32(buf: Buffer): number {
    let c = 0xFFFFFFFF;
    for (const byte of buf) {
        c = crcTable[(c ^ byte) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
}
