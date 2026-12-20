import * as cp from 'child_process';
import * as fs from 'fs/promises';

/** --- Windows 可执行文件 PE 资源元数据 --- */
export interface IWindowsExeMetadata {
    'exePath': string;
    'icoPath'?: string;
    'productName': string;
    'fileDescription': string;
    'version': string;
    'author'?: string;
}

function toFourPartVersion(ver: string): [number, number, number, number] {
    const core = ver.trim().replace(/^v/, '').split('-')[0];
    const parts = core.split('.').map((n) => Math.max(0, Math.min(65535, parseInt(n, 10) || 0)));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];
}

async function runRceditCli(meta: IWindowsExeMetadata): Promise<boolean> {
    const args: string[] = [meta.exePath];
    if (meta.icoPath) {
        args.push('--set-icon', meta.icoPath);
    }
    const [a, b, c, d] = toFourPartVersion(meta.version);
    const v4 = `${a}.${b}.${c}.${d}`;
    args.push(
        '--set-file-version', v4,
        '--set-product-version', v4,
        '--set-version-string', 'ProductName', meta.productName,
        '--set-version-string', 'FileDescription', meta.fileDescription,
    );
    if (meta.author) {
        args.push('--set-version-string', 'CompanyName', meta.author);
    }
    return new Promise((resolve) => {
        const child = cp.spawn('rcedit', args, { 'stdio': 'ignore' });
        child.on('error', () => {
            resolve(false);
        });
        child.on('close', (code) => {
            resolve(code === 0);
        });
    });
}

/**
 * --- 检测纯 JS 依赖 resedit 是否可加载 ---
 * @returns 是否可用
 */
export async function isReseditAvailable(): Promise<boolean> {
    try {
        const modName = 'resedit';
        const mod: any = await import(modName);
        const resedit = mod.default ?? mod;
        return Boolean(resedit?.NtExecutable && resedit?.NtExecutableResource);
    }
    catch {
        return false;
    }
}

/**
 * --- 尝试原位替换 Windows .exe 的图标与版本资源（优先内置纯 JS resedit，其次系统 rcedit） ---
 * @param meta 目标 .exe 与版本/图标信息
 * @returns 是否成功写入 PE 资源
 */
export async function patchWindowsExe(meta: IWindowsExeMetadata): Promise<boolean> {
    // --- 优先使用内置纯 JS 依赖 resedit（跨 Win/Mac/Linux 直接编辑 PE，无需 Wine 或 Visual Studio） ---
    try {
        const modName = 'resedit';
        const rawMod: any = await import(modName);
        const resedit = rawMod.default ?? rawMod;
        const exeData = await fs.readFile(meta.exePath);
        const exe = resedit.NtExecutable.from(exeData, { 'ignoreCert': true });
        const res = resedit.NtExecutableResource.from(exe);

        if (meta.icoPath) {
            const icoBuf = await fs.readFile(meta.icoPath);
            const iconFile = resedit.Data.IconFile.from(icoBuf);
            // --- 优先沿用原 .exe 的图标组 ID，缺失时使用 Tauri / Win32 标准的 32512 (IDI_APPLICATION) ---
            const existingGroups: any[] = resedit.Resource.IconGroupEntry.fromEntries(res.entries);
            const targetId = existingGroups[0]?.id ?? 32512;
            const targetLang = existingGroups[0]?.lang ?? 1033;
            resedit.Resource.IconGroupEntry.replaceIconsForResource(
                res.entries,
                targetId,
                targetLang,
                iconFile.icons.map((item: any) => item.data)
            );
        }

        const viList = resedit.Resource.VersionInfo.fromEntries(res.entries);
        const vi = viList[0] ?? resedit.Resource.VersionInfo.createEmpty();
        const [a, b, c, d] = toFourPartVersion(meta.version);
        vi.setFileVersion(a, b, c, d, 1033);
        vi.setProductVersion(a, b, c, d, 1033);
        vi.setStringValues({ 'lang': 1033, 'codepage': 1200 }, {
            'ProductName': meta.productName,
            'FileDescription': meta.fileDescription,
            'CompanyName': meta.author ?? '',
            'FileVersion': meta.version,
            'ProductVersion': meta.version,
        });
        vi.outputToResourceEntries(res.entries);
        res.outputResource(exe);
        await fs.writeFile(meta.exePath, Buffer.from(exe.generate()));
        return true;
    }
    catch {}

    // --- 次选尝试系统 PATH 上的 rcedit ---
    return runRceditCli(meta);
}
