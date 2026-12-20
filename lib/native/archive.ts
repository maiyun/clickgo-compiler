import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import JSZip from 'jszip';

/** --- 归档条目描述（支持文件、目录与软链接） --- */
export interface IArchiveEntry {
    /** --- 归档内相对路径（使用 POSIX / 分隔） --- */
    'path': string;
    'type': 'file' | 'dir' | 'symlink';
    'mode': number;
    'content'?: Buffer;
    'linkTarget'?: string;
    'mtime'?: number;
}

/** --- Linux .deb 打包参数 --- */
export interface IDebBuildOptions {
    'packageName': string;
    'version': string;
    'architecture': 'amd64' | 'arm64';
    'maintainer': string;
    'description': string;
    'depends'?: string[];
    'entries': IArchiveEntry[];
    'outFile': string;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
    const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
    buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii');
    buf[offset + length - 1] = 0;
}

function splitTarPath(rawPath: string): { 'name': string; 'prefix': string; } {
    const normalized = rawPath.replace(/\\/g, '/');
    if (Buffer.byteLength(normalized, 'utf8') <= 100) {
        return { 'name': normalized, 'prefix': '' };
    }
    const idx = normalized.lastIndexOf('/', 155);
    if (idx <= 0) {
        throw new Error(`Archive entry path exceeds POSIX ustar limit: ${normalized}`);
    }
    const prefix = normalized.slice(0, idx);
    const name = normalized.slice(idx + 1);
    if ((Buffer.byteLength(prefix, 'utf8') > 155) || (Buffer.byteLength(name, 'utf8') > 100)) {
        throw new Error(`Archive entry path exceeds POSIX ustar limit: ${normalized}`);
    }
    return { 'name': name, 'prefix': prefix };
}

/**
 * --- 生成标准 POSIX ustar TAR 字节流 ---
 * @param entries 归档条目列表
 * @returns TAR 完整 Buffer
 */
export function createTar(entries: IArchiveEntry[]): Buffer {
    const chunks: Buffer[] = [];
    const nowSec = Math.floor(Date.now() / 1000);

    for (const entry of entries) {
        const header = Buffer.alloc(512, 0);
        const entryPath = (entry.type === 'dir' && !entry.path.endsWith('/')) ? `${entry.path}/` : entry.path;
        const { name, prefix } = splitTarPath(entryPath);
        const content = entry.type === 'file' ? (entry.content ?? Buffer.alloc(0)) : Buffer.alloc(0);

        header.write(name, 0, 100, 'utf8');
        writeOctal(header, 100, 8, entry.mode);
        writeOctal(header, 108, 8, 0);
        writeOctal(header, 116, 8, 0);
        writeOctal(header, 124, 12, content.length);
        writeOctal(header, 136, 12, entry.mtime ?? nowSec);

        // --- 计算校验和前，checksum 字段先填充 8 个空格 ---
        header.fill(0x20, 148, 156);
        header.write(entry.type === 'dir' ? '5' : (entry.type === 'symlink' ? '2' : '0'), 156, 1, 'ascii');
        if ((entry.type === 'symlink') && entry.linkTarget) {
            header.write(entry.linkTarget, 157, 100, 'utf8');
        }
        header.write('ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');
        header.write('root', 265, 32, 'ascii');
        header.write('root', 297, 32, 'ascii');
        if (prefix) {
            header.write(prefix, 345, 155, 'utf8');
        }

        let sum = 0;
        for (let i = 0; i < 512; ++i) {
            sum += header[i];
        }
        const chk = sum.toString(8).padStart(6, '0');
        header.write(chk, 148, 6, 'ascii');
        header[154] = 0;
        header[155] = 0x20;

        chunks.push(header);
        if (content.length > 0) {
            chunks.push(content);
            const rem = content.length % 512;
            if (rem !== 0) {
                chunks.push(Buffer.alloc(512 - rem, 0));
            }
        }
    }

    // --- TAR 标准双 512 字节全零结束块 ---
    chunks.push(Buffer.alloc(1024, 0));
    return Buffer.concat(chunks);
}

/**
 * --- 生成 .tar.gz 压缩包 ---
 * @param entries 归档条目列表
 * @returns GZIP 压缩后的 TAR Buffer
 */
export function createTarGz(entries: IArchiveEntry[]): Buffer {
    return zlib.gzipSync(createTar(entries), { 'level': 6 });
}

/**
 * --- 纯 TS 生成标准 Debian ar 归档（.deb 底层容器） ---
 * @param members 归档成员列表
 * @returns 完整 ar Buffer
 */
function createArArchive(members: Array<{ 'name': string; 'data': Buffer; }>): Buffer {
    const chunks: Buffer[] = [Buffer.from('!<arch>\n', 'ascii')];
    const nowSec = String(Math.floor(Date.now() / 1000));

    for (const member of members) {
        const hdr = Buffer.alloc(60, 0x20);
        hdr.write(member.name.slice(0, 16), 0, 'ascii');
        hdr.write(nowSec.slice(0, 12), 16, 'ascii');
        hdr.write('0', 28, 'ascii');
        hdr.write('0', 34, 'ascii');
        hdr.write('100644', 40, 'ascii');
        hdr.write(String(member.data.length).slice(0, 10), 48, 'ascii');
        hdr.write('`\n', 58, 'ascii');
        chunks.push(hdr, member.data);
        if ((member.data.length % 2) === 1) {
            chunks.push(Buffer.from('\n', 'ascii'));
        }
    }
    return Buffer.concat(chunks);
}

/**
 * --- 递归收集目录全部文件为统一归档条目 ---
 * @param srcDir 本地源目录
 * @param targetPrefix 归档内目标路径前缀（如 ./usr/lib/app/web）
 * @param executableRelPaths 需设为 0755 的相对路径集合
 * @returns 归档条目数组
 */
export async function collectDirEntries(
    srcDir: string,
    targetPrefix: string,
    executableRelPaths: Set<string> = new Set()
): Promise<IArchiveEntry[]> {
    const out: IArchiveEntry[] = [];
    const normPrefix = targetPrefix.replace(/\\/g, '/').replace(/\/+$/, '');

    const ensureAncestors = new Set<string>();
    const pushDir = (dirPath: string): void => {
        if (!dirPath || ensureAncestors.has(dirPath)) {
            return;
        }
        ensureAncestors.add(dirPath);
        out.push({ 'path': dirPath, 'type': 'dir', 'mode': 0o755 });
    };

    if (normPrefix) {
        pushDir(normPrefix);
    }

    const walk = async (absDir: string, relBase: string): Promise<void> => {
        const items = (await fs.readdir(absDir, { 'withFileTypes': true }))
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            const absItem = path.join(absDir, item.name);
            const relItem = relBase ? `${relBase}/${item.name}` : item.name;
            const archivePath = normPrefix ? `${normPrefix}/${relItem}` : relItem;
            if (item.isDirectory()) {
                pushDir(archivePath);
                await walk(absItem, relItem);
            }
            else if (item.isSymbolicLink()) {
                const target = await fs.readlink(absItem);
                out.push({
                    'path': archivePath,
                    'type': 'symlink',
                    'mode': 0o777,
                    'linkTarget': target,
                });
            }
            else if (item.isFile()) {
                const st = await fs.stat(absItem);
                const isExec = executableRelPaths.has(relItem) || ((st.mode & 0o111) !== 0);
                const content = await fs.readFile(absItem);
                out.push({
                    'path': archivePath,
                    'type': 'file',
                    'mode': isExec ? 0o755 : 0o644,
                    'content': content,
                });
            }
        }
    };

    await walk(srcDir, '');
    return out;
}

/**
 * --- 纯 TS 生成标准 Debian .deb 安装包（跨平台零外部依赖） ---
 * @param opts .deb 构建参数
 * @returns 生成的 .deb 路径
 */
export async function buildDebPackage(opts: IDebBuildOptions): Promise<string> {
    let totalBytes = 0;
    const md5Lines: string[] = [];

    for (const entry of opts.entries) {
        if ((entry.type === 'file') && entry.content) {
            totalBytes += entry.content.length;
            const relPath = entry.path.replace(/^\.\//, '');
            const sum = crypto.createHash('md5').update(entry.content).digest('hex');
            md5Lines.push(`${sum}  ${relPath}`);
        }
    }

    const installedKb = Math.max(1, Math.ceil(totalBytes / 1024));
    const depends = (opts.depends && opts.depends.length > 0)
        ? opts.depends
        : ['libwebkit2gtk-4.1-0', 'libgtk-3-0t64 | libgtk-3-0', 'libayatana-appindicator3-1 | libappindicator3-1'];
    const cleanDesc = opts.description.replace(/\r?\n/g, ' ').trim() || opts.packageName;
    const cleanMaintainer = opts.maintainer.replace(/\r?\n/g, ' ').trim() || 'ClickGo Author <noreply@example.com>';
    const cleanVersion = opts.version.replace(/\r?\n/g, '').trim() || '0.0.0';
    const controlText = [
        `Package: ${opts.packageName}`,
        `Version: ${cleanVersion}`,
        'Section: utils',
        'Priority: optional',
        `Architecture: ${opts.architecture}`,
        `Maintainer: ${cleanMaintainer}`,
        `Installed-Size: ${installedKb}`,
        `Depends: ${depends.join(', ')}`,
        `Description: ${cleanDesc}`,
        '',
    ].join('\n');

    const md5Text = md5Lines.length > 0 ? `${md5Lines.join('\n')}\n` : '';
    const controlTarGz = createTarGz([
        { 'path': './', 'type': 'dir', 'mode': 0o755 },
        { 'path': './control', 'type': 'file', 'mode': 0o644, 'content': Buffer.from(controlText, 'utf8') },
        { 'path': './md5sums', 'type': 'file', 'mode': 0o644, 'content': Buffer.from(md5Text, 'utf8') },
    ]);
    const dataTarGz = createTarGz(opts.entries);
    const debBuf = createArArchive([
        { 'name': 'debian-binary', 'data': Buffer.from('2.0\n', 'ascii') },
        { 'name': 'control.tar.gz', 'data': controlTarGz },
        { 'name': 'data.tar.gz', 'data': dataTarGz },
    ]);

    await fs.mkdir(path.dirname(opts.outFile), { 'recursive': true });
    await fs.writeFile(opts.outFile, debBuf);
    return opts.outFile;
}

/**
 * --- 将本地目录打包为标准 .zip（保留 Unix 可执行权限位） ---
 * @param srcDir 源目录
 * @param outFile 输出 .zip 路径
 * @param rootFolder zip 内可选顶层目录名
 * @param executableRelPaths 强制设为 0755 的相对路径集合
 * @returns 输出 .zip 路径
 */
export async function createZipFromDir(
    srcDir: string,
    outFile: string,
    rootFolder: string = '',
    executableRelPaths: Set<string> = new Set()
): Promise<string> {
    const archive = new JSZip();
    const prefix = rootFolder ? `${rootFolder.replace(/\/+$/, '')}/` : '';

    const walk = async (absDir: string, relBase: string): Promise<void> => {
        const items = (await fs.readdir(absDir, { 'withFileTypes': true }))
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
            const absItem = path.join(absDir, item.name);
            const relItem = relBase ? `${relBase}/${item.name}` : item.name;
            const zipPath = `${prefix}${relItem}`;
            if (item.isDirectory()) {
                archive.folder(zipPath);
                await walk(absItem, relItem);
            }
            else if (item.isFile()) {
                const st = await fs.stat(absItem);
                const isExec = executableRelPaths.has(relItem) || ((st.mode & 0o111) !== 0);
                const data = await fs.readFile(absItem);
                archive.file(zipPath, data, {
                    'unixPermissions': isExec ? 0o755 : 0o644,
                });
            }
        }
    };

    await walk(srcDir, '');
    const buf = await archive.generateAsync({
        'type': 'nodebuffer',
        'platform': 'UNIX',
        'compression': 'DEFLATE',
        'compressionOptions': { 'level': 6 },
    });
    await fs.mkdir(path.dirname(outFile), { 'recursive': true });
    await fs.writeFile(outFile, buf);
    return outFile;
}

/**
 * --- 纯 TS 解压 .tar.gz 到目标目录（防止路径穿越） ---
 * @param archivePath .tar.gz 文件路径
 * @param destDir 解压目标目录
 */
export async function extractTarGz(archivePath: string, destDir: string): Promise<void> {
    const gz = await fs.readFile(archivePath);
    const tar = zlib.gunzipSync(gz);
    const resolvedRoot = path.resolve(destDir);
    await fs.mkdir(resolvedRoot, { 'recursive': true });

    let offset = 0;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((b) => b === 0)) {
            break;
        }
        const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
        const fullRel = (prefix ? `${prefix}/${name}` : name).replace(/\\/g, '/');
        const mode = parseInt(header.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim(), 8) || 0o644;
        const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8) || 0;
        const typeFlag = String.fromCharCode(header[156]);
        offset += 512;

        if (offset + size > tar.length) {
            throw new Error(`Truncated tar entry payload: ${fullRel}`);
        }
        const targetPath = path.resolve(resolvedRoot, fullRel);
        if (!targetPath.startsWith(resolvedRoot + path.sep) && (targetPath !== resolvedRoot)) {
            throw new Error(`Unsafe tar entry path: ${fullRel}`);
        }

        if (typeFlag === '5') {
            await fs.mkdir(targetPath, { 'recursive': true });
        }
        else if ((typeFlag === '0') || (typeFlag === '\0')) {
            await fs.mkdir(path.dirname(targetPath), { 'recursive': true });
            const content = tar.subarray(offset, offset + size);
            await fs.writeFile(targetPath, content);
            if ((process.platform !== 'win32') && ((mode & 0o111) !== 0)) {
                await fs.chmod(targetPath, mode & 0o777);
            }
        }
        offset += Math.ceil(size / 512) * 512;
    }
}

/**
 * --- 纯 TS 解压 .zip 到目标目录（防止路径穿越） ---
 * @param archivePath .zip 文件路径
 * @param destDir 解压目标目录
 */
export async function extractZip(archivePath: string, destDir: string): Promise<void> {
    const raw = await fs.readFile(archivePath);
    const loaded = await JSZip.loadAsync(raw);
    const resolvedRoot = path.resolve(destDir);
    await fs.mkdir(resolvedRoot, { 'recursive': true });

    for (const [entryPath, file] of Object.entries(loaded.files)) {
        const normalizedRel = entryPath.replace(/\\/g, '/');
        const targetPath = path.resolve(resolvedRoot, normalizedRel);
        if (!targetPath.startsWith(resolvedRoot + path.sep) && (targetPath !== resolvedRoot)) {
            throw new Error(`Unsafe zip entry path: ${entryPath}`);
        }
        if (file.dir) {
            await fs.mkdir(targetPath, { 'recursive': true });
            continue;
        }
        await fs.mkdir(path.dirname(targetPath), { 'recursive': true });
        const content = await file.async('nodebuffer');
        await fs.writeFile(targetPath, content);
        const unixMode = typeof file.unixPermissions === 'number' ? (file.unixPermissions & 0o777) : 0;
        if ((process.platform !== 'win32') && ((unixMode & 0o111) !== 0)) {
            await fs.chmod(targetPath, unixMode);
        }
    }
}
