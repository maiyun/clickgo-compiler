/** --- 支持的桌面目标平台 --- */
export type TPlatform = 'linux' | 'win' | 'mac';

/** --- 支持的 CPU 架构 --- */
export type TArch = 'x64' | 'arm64';

/** --- 支持的输出安装包格式 --- */
export type TFormat = 'deb' | 'tar.gz' | 'appimage' | 'flatpak' | 'zip' | 'nsis' | 'dmg' | 'app' | 'dir' | 'tauri';

/** --- manifest.json 中可选的 Linux Flatpak 打包配置 --- */
export interface INativeFlatpakConfig {
    /** --- Flatpak 运行底座名称，默认 org.gnome.Platform --- */
    'runtime'?: string;
    /** --- Flatpak 运行底座版本（如 '48'）；省略时优先匹配本机已安装版本并回退 '48' --- */
    'runtimeVersion'?: string;
    /** --- Flatpak SDK 名称，默认 org.gnome.Sdk --- */
    'sdk'?: string;
    /** --- 额外附加的 finish-args 沙盒权限 --- */
    'finishArgs'?: string[];
}

/** --- manifest.json 中可选的桌面打包构建配置 --- */
export interface INativeBuildConfig {
    'outDir'?: string;
    'appSrc'?: string;
    'webDir'?: string;
    'icon'?: string;
    'description'?: string;
    'author'?: string;
    'categories'?: string[];
    'shellVersion'?: string;
    'binaryName'?: string;
    'targets'?: Partial<Record<TPlatform, TFormat[]>>;
    'flatpak'?: INativeFlatpakConfig;
}

/** --- manifest.json 中可选的 ClickGo 运行时配置 --- */
export interface INativeClickGoConfig {
    'version'?: string;
    'cdn'?: string;
    'url'?: string;
}

/** --- manifest.json 中可选的窗口与启动页配置 --- */
export interface INativeWindowConfig {
    'width'?: number;
    'height'?: number;
    'minWidth'?: number;
    'minHeight'?: number;
    'splashWidth'?: number;
    'splashHeight'?: number;
    'splashLogo'?: string;
    'frame'?: boolean;
    'resizable'?: boolean;
    'showOnStart'?: boolean;
    'quitOnClose'?: boolean;
    'disableLinuxDmabuf'?: boolean;
    'background'?: string;
}

/** --- ClickGo Native 清单（manifest.json）结构 --- */
export interface INativeManifest {
    'id': string;
    'name': string;
    'version'?: string;
    'app'?: string;
    'icon'?: string;
    'clickgo'?: INativeClickGoConfig;
    'window'?: INativeWindowConfig;
    'build'?: INativeBuildConfig;
    [key: string]: any;
}

/** --- clickgo --native 打包参数 --- */
export interface INativeBuildOptions {
    /** --- 项目目录或 manifest.json 所在目录，默认当前工作目录 --- */
    'projectDir'?: string;
    /** --- 目标平台（默认当前宿主平台） --- */
    'platform'?: string;
    /** --- 目标 CPU 架构（默认当前宿主架构） --- */
    'arch'?: string;
    /** --- 指定输出格式列表（逗号分隔或数组），缺省取 manifest.build.targets 或平台默认 --- */
    'format'?: string | string[];
    /** --- 输出目录（覆盖 manifest.build.outDir，默认 release） --- */
    'outDir'?: string;
    /** --- 覆盖应用图标（PNG 路径） --- */
    'icon'?: string;
    /** --- 指定本地预编译通用壳二进制路径（跳过网络下载） --- */
    'shellPath'?: string;
    /** --- 指定通用壳版本号（覆盖默认版本） --- */
    'shellVersion'?: string;
    /** --- 下载镜像地址或代号 --- */
    'mirror'?: string;
    /** --- Rust 自定义项目是否强制走 cargo tauri build --- */
    'useTauri'?: boolean;
}

/** --- clickgo --run 本地运行参数 --- */
export interface INativeRunOptions {
    /** --- 目标路径：项目目录、web 目录或单个 .cga 文件 --- */
    'target': string;
    /** --- 本地预编译通用壳路径 --- */
    'shellPath'?: string;
    /** --- 通用壳版本 --- */
    'shellVersion'?: string;
    /** --- 下载镜像 --- */
    'mirror'?: string;
    /** --- 额外静态挂载（prefix=path） --- */
    'mounts'?: string[];
}

/** --- 打包完成返回的产物清单 --- */
export interface INativeBuildResult {
    'mode': 'shell' | 'rust-tauri' | 'rust-cargo';
    'platform': TPlatform;
    'arch': TArch;
    'outDir': string;
    'artifacts': string[];
}

/** --- clickgo --init 初始化桌面项目参数 --- */
export interface INativeInitOptions {
    /** --- 目标目录路径（默认当前工作目录） --- */
    'targetDir'?: string;
    /** --- 是否生成自定义 Rust 宿主骨架 --- */
    'rust'?: boolean;
    /** --- 应用显示名称（默认从目录名推导） --- */
    'name'?: string;
    /** --- 反向域名应用标识（默认 net.example.<slug>） --- */
    'id'?: string;
    /** --- 允许覆盖已有项目文件 --- */
    'force'?: boolean;
}

/** --- clickgo --init 创建结果 --- */
export interface INativeInitResult {
    'dir': string;
    'mode': 'shell' | 'rust';
    'id': string;
    'name': string;
    'files': string[];
}

/** --- clickgo --feed 生成更新清单（latest.json / SHA256SUMS.txt）参数 --- */
export interface IReleaseFeedOptions {
    /** --- 存放打包产物的目录（默认 ./release） --- */
    'artifactsDir': string;
    /** --- 产物公开下载基址（S3 / OSS / CDN / GitHub Release download URL） --- */
    'baseUrl': string;
    /** --- 桌面整包版本号（缺省读取 manifest.json 或从产物文件名推断） --- */
    'appVersion'?: string;
    /** --- 仅更新 .cga 热更包时传入 .cga 文件路径 --- */
    'cgaPath'?: string;
    /** --- .cga 热更版本号（缺省读取 app/config.json 的 version） --- */
    'cgaVersion'?: string;
    /** --- 可选更新说明 --- */
    'notes'?: string;
    /** --- 可选输出目录（默认直接写入 artifactsDir） --- */
    'outDir'?: string;
    /** --- 项目根目录（用于自动查找 manifest.json 与 app/config.json，默认 cwd） --- */
    'projectDir'?: string;
}

/** --- clickgo --feed 生成结果 --- */
export interface IReleaseFeedResult {
    'feedPath': string;
    'checksumsPath': string;
    'mode': 'full' | 'cga';
    'version': string;
    'platforms': string[];
    'cgaVersion'?: string;
}

/** --- 工具链诊断单项状态 --- */
export type TDoctorStatus = 'ok' | 'auto' | 'missing' | 'unsupported';

/** --- Linux 发行版家族 --- */
export type TLinuxDistro = 'debian' | 'redhat' | 'arch' | 'suse' | 'unknown';

/** --- 工具链诊断单项结果 --- */
export interface IDoctorItem {
    'id': string;
    'category': 'shell' | 'packager' | 'rust';
    'label': string;
    'status': TDoctorStatus;
    'detail': string;
    'installCmd'?: string;
}

/** --- clickgo --doctor 诊断参数 --- */
export interface IDoctorOptions {
    'platform'?: string;
    'arch'?: string;
    'format'?: string | string[];
    'mirror'?: string;
    'shellPath'?: string;
    'shellVersion'?: string;
    'useTauri'?: boolean;
}

/** --- clickgo --doctor 完整环境诊断报告 --- */
export interface IDoctorReport {
    'hostPlatform': TPlatform;
    'hostArch': TArch;
    'linuxDistro'?: TLinuxDistro;
    'targetPlatform': TPlatform;
    'targetArch': TArch;
    'targetFormats': TFormat[];
    'mirror'?: string;
    'shellReady': boolean;
    'rustReady': boolean;
    'items': IDoctorItem[];
    'installCommands': string[];
}
