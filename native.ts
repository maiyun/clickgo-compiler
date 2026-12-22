export { buildNative, runNative } from './lib/native/packager.js';
export { initNativeProject } from './lib/native/init.js';
export { generateReleaseFeed } from './lib/native/feed.js';
export {
    resolveShellBinary,
    defaultShellVersion,
    getShellArtifactName,
    getShellBinaryName,
    getCachedShellPath,
} from './lib/native/shell.js';
export {
    pathExists,
    normalizePlatform,
    normalizeArch,
    resolveTargetMatrix,
    defaultFormatsFor,
    parseFormats,
    rustTargetTriple,
    getCacheRoot,
    getCompilerCacheDir,
    buildDownloadCandidates,
    findExistingAppImageTool,
    resolveAppImageTool,
    resolveAppImageRuntime,
    findExistingMakensis,
    resolveMakensis,
    appImageToolVersion,
    appImageRuntimeVersion,
    portableNsisUrl,
    cnGithubProxies,
} from './lib/native/tools.js';
export {
    inspectEnvironment,
    formatDoctorReport,
    assertRustPreflightReady,
    detectLinuxDistro,
    parseLinuxDistro,
    getNsisInstallCommand,
    getRustupInstallCommand,
    getLinuxSystemDepsInstallCommand,
    getWindowsMsvcInstallCommand,
} from './lib/native/doctor.js';
export {
    readPngInfo,
    buildIcoFromPng,
    buildIcnsFromPng,
    buildLinuxIconsFromPng,
    resolveHicolorDir,
    type IPngInfo,
    type ILinuxIconEntry,
} from './lib/native/icon.js';
export { buildDebPackage, createTar, createTarGz, createZipFromDir, extractTarGz, extractZip } from './lib/native/archive.js';
export type {
    TPlatform,
    TArch,
    TFormat,
    TDoctorStatus,
    TLinuxDistro,
    INativeBuildConfig,
    INativeClickGoConfig,
    INativeWindowConfig,
    INativeManifest,
    INativeInitOptions,
    INativeInitResult,
    IReleaseFeedOptions,
    IReleaseFeedResult,
    INativeBuildOptions,
    INativeRunOptions,
    INativeBuildResult,
    IDoctorItem,
    IDoctorOptions,
    IDoctorReport,
} from './lib/native/types.js';
