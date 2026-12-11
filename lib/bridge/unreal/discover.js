'use strict';

/**
 * Finds the Unreal Engines on this computer and the companion Unreal projects the Desktop Client Bridge serves
 * (plan T5, D-P5). Read-only: it reads files and, on Windows, runs `reg query`.
 *
 * An engine is usable when it is 5.9 or newer and has the Unreal MCP plugin and the ToolsetRegistry toolsets. The
 * Wasm target platform is optional — an engine without it still runs the editor, so it stays usable and only
 * packaging is refused, with `WASM_MISSING_WARNING`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/** The oldest engine whose editor ships Unreal MCP and the ToolsetRegistry. */
const MIN_UNREAL_VERSION = '5.9';

/** Relative to the engine root: the two files the Wasm target platform installs (unreal-engine-platform.md §3). */
const WASM_PLATFORM_FILES = Object.freeze([
  'Engine/Platforms/Wasm/Build/Tools/web/serve.py',
  'Engine/Platforms/Wasm/Docs/GettingStarted.md',
]);
/** Relative to the engine root: the Unreal MCP server plugin descriptor. */
const MCP_PLUGIN_FILE = 'Engine/Plugins/Experimental/ModelContextProtocol/ModelContextProtocol.uplugin';
/** Relative to the engine root: the ToolsetRegistry plugin and the folder of toolset plugins. */
const TOOLSET_FOLDERS = Object.freeze(['Engine/Plugins/Experimental/ToolsetRegistry', 'Engine/Plugins/Experimental/Toolsets']);
/** Relative to the engine root: the JSON file holding the engine's version. */
const BUILD_VERSION_FILE = 'Engine/Build/Build.version';

/** The launcher's install folders, which hold `UE_<version>` folders. */
const MAC_LAUNCHER_FOLDER = '/Users/Shared/Epic Games';
const WINDOWS_LAUNCHER_SUBFOLDER = 'Epic Games';
/** The launcher writes source and custom engine registrations here (macOS and Linux). */
const MAC_INSTALL_INI = 'Library/Application Support/Epic/UnrealEngine/Install.ini';
const LINUX_INSTALL_INI = '.config/Epic/UnrealEngine/Install.ini';
/** The Windows registry key the launcher writes custom engine registrations to. */
const WINDOWS_BUILDS_KEY = 'HKCU\\Software\\Epic Games\\Unreal Engine\\Builds';
/** A launcher engine folder name, `UE_5.9`. */
const LAUNCHER_FOLDER_NAME = /^UE_(\d+\.\d+)$/;
/** An engine association that names a version, `5.9`, rather than a registration GUID. */
const VERSION_ASSOCIATION = /^\d+\.\d+(\.\d+)?$/;
/** The name of the companion projects folder beside the Unity projects folder (D-P5). */
const UNREAL_FOLDER_NAME = 'Unreal';

/**
 * @typedef {{
 *   root: string,
 *   version: string,
 *   association: string,
 *   usable: boolean,
 *   hasWasmPlatform: boolean,
 *   hasMcpPlugin: boolean,
 *   hasToolsets: boolean,
 *   reason?: string,
 * }} UnrealEngineInfo
 *   `version` is `major.minor.patch`; `association` is what a `.uproject` `EngineAssociation` names this engine by
 *   (`5.9` for a launcher engine, the registration GUID for an Install.ini or registry one, `''` for `--unreal`);
 *   `reason` says why an engine is not usable.
 * @typedef {(file: string, args: string[]) => string|undefined} Exec
 * @typedef {{
 *   fileExists: (file: string) => boolean,
 *   readFile: (file: string) => string|undefined,
 *   listDir: (folder: string) => string[],
 * }} DiscoveryFs
 * @typedef {{ root: string, association: string, explicit: boolean }} EngineCandidate
 * @typedef {{ name: string, root: string, uproject: string, engineAssociation?: string }} UnrealProject
 * @typedef {{
 *   folder: string,
 *   projects: () => UnrealProject[],
 *   current: () => UnrealProject|undefined,
 *   resolve: (name: string) => UnrealProject|undefined,
 *   setCurrent: (root: string|undefined) => UnrealProject|undefined,
 * }} UnrealWorkspace
 */

/** @type {Exec} */
function defaultExec(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return undefined;
  }
}

/** The real file system, behind the same interface the tests replace. @type {DiscoveryFs} */
const realFs = {
  fileExists: (file) => fs.existsSync(file),
  readFile: (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
  listDir: (folder) => {
    try {
      return fs.readdirSync(folder);
    } catch {
      return [];
    }
  },
};

/**
 * The one-sentence warning for an engine without the Wasm target platform: the text of unreal-engine-platform.md
 * §3 step 1, with the engine's version in it and the launcher fix spelled out.
 * @param {string} version - The engine version as the launcher shows it, for example `5.9`.
 * @returns {string}
 */
function WASM_MISSING_WARNING(version) {
  return (
    `Your Unreal Engine ${version} does not have the Wasm target platform installed, so it cannot package web builds. ` +
    `Enable it in the Epic Games Launcher: Unreal Engine → Library → ${version} ▾ → Options → Target Platforms → tick Wasm → Apply, ` +
    'and let the download finish. (A source build: build its Wasm platform.)'
  );
}

/**
 * Numeric compare of two dotted versions, missing parts counting as 0.
 * @param {string} left
 * @param {string} right
 * @returns {number} Negative, zero or positive.
 */
function compareVersions(left, right) {
  const leftParts = left.split('.').map((part) => parseInt(part, 10) || 0);
  const rightParts = right.split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i += 1) {
    const difference = (leftParts[i] || 0) - (rightParts[i] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * `major.minor` of a dotted version — how the launcher and `EngineAssociation` name an engine.
 * @param {string} version
 * @returns {string}
 */
function shortVersion(version) {
  return version.split('.').slice(0, 2).join('.');
}

/**
 * Joins an engine-relative path (written with `/`) onto an engine root in the root's own path style.
 * @param {string} root
 * @param {string} relative
 * @returns {string}
 */
function enginePath(root, relative) {
  const pathStyle = root.includes('\\') && !root.startsWith('/') ? path.win32 : path.posix;
  return pathStyle.join(root, ...relative.split('/'));
}

/**
 * The engine version from `Engine/Build/Build.version`, or undefined when the file is missing or unreadable.
 * @param {string} root
 * @param {DiscoveryFs} files
 * @returns {string|undefined}
 */
function readEngineVersion(root, files) {
  const text = files.readFile(enginePath(root, BUILD_VERSION_FILE));
  if (!text) return undefined;
  try {
    const build = JSON.parse(text);
    if (typeof build.MajorVersion !== 'number' || typeof build.MinorVersion !== 'number') return undefined;
    const patch = typeof build.PatchVersion === 'number' ? build.PatchVersion : 0;
    return `${build.MajorVersion}.${build.MinorVersion}.${patch}`;
  } catch {
    return undefined;
  }
}

/**
 * The `[Installations]` entries of an Install.ini: registration GUID → engine root.
 * @param {string} text
 * @returns {{ association: string, root: string }[]}
 */
function parseInstallIni(text) {
  /** @type {{ association: string, root: string }[]} */
  const entries = [];
  let inInstallations = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inInstallations = line.toLowerCase() === '[installations]';
      continue;
    }
    const equals = line.indexOf('=');
    if (!inInstallations || equals <= 0) continue;
    const association = line.slice(0, equals).trim();
    const root = line.slice(equals + 1).trim();
    if (association && root) entries.push({ association, root });
  }
  return entries;
}

/**
 * The `reg query` lines of the Windows Builds key: `    {GUID}    REG_SZ    C:\path`.
 * @param {string} text
 * @returns {{ association: string, root: string }[]}
 */
function parseRegistryBuilds(text) {
  /** @type {{ association: string, root: string }[]} */
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+REG_SZ\s+(.+?)\s*$/.exec(line);
    if (match) entries.push({ association: match[1], root: match[2] });
  }
  return entries;
}

/**
 * Every place an engine may be, in the order the plan gives (T5): the explicit `--unreal` root, the launcher
 * folders, Install.ini, and on Windows the registry.
 * @param {{ explicit?: string, platform: string, env: Record<string, string|undefined>, home: string, exec: Exec, files: DiscoveryFs }} where
 * @returns {EngineCandidate[]}
 */
function engineCandidates({ explicit, platform, env, home, exec, files }) {
  /** @type {EngineCandidate[]} */
  const candidates = [];
  if (explicit) candidates.push({ root: explicit, association: '', explicit: true });

  const launcherFolder =
    platform === 'win32' ? path.win32.join(env.ProgramFiles || 'C:\\Program Files', WINDOWS_LAUNCHER_SUBFOLDER) : platform === 'darwin' ? MAC_LAUNCHER_FOLDER : undefined;
  if (launcherFolder) {
    const pathStyle = platform === 'win32' ? path.win32 : path.posix;
    for (const entry of files.listDir(launcherFolder)) {
      const match = LAUNCHER_FOLDER_NAME.exec(entry);
      if (match) candidates.push({ root: pathStyle.join(launcherFolder, entry), association: match[1], explicit: false });
    }
  }

  const installIni = platform === 'darwin' ? path.posix.join(home, MAC_INSTALL_INI) : platform === 'linux' ? path.posix.join(home, LINUX_INSTALL_INI) : undefined;
  const iniText = installIni ? files.readFile(installIni) : undefined;
  if (iniText) {
    for (const entry of parseInstallIni(iniText)) candidates.push({ ...entry, explicit: false });
  }

  if (platform === 'win32') {
    const registryText = exec('reg', ['query', WINDOWS_BUILDS_KEY]);
    if (registryText) {
      for (const entry of parseRegistryBuilds(registryText)) candidates.push({ ...entry, explicit: false });
    }
  }
  return candidates;
}

/**
 * Checks one engine root: its version, the Wasm platform, the MCP plugin and the toolsets, and whether it is usable.
 * @param {EngineCandidate} candidate
 * @param {DiscoveryFs} files
 * @returns {UnrealEngineInfo|undefined} Undefined for a found location that holds no engine (only `--unreal` is
 *   reported anyway, so a mistyped path is explained).
 */
function inspectEngine(candidate, files) {
  const version = readEngineVersion(candidate.root, files);
  if (!version) {
    if (!candidate.explicit) return undefined;
    return {
      root: candidate.root,
      version: '',
      association: candidate.association,
      usable: false,
      hasWasmPlatform: false,
      hasMcpPlugin: false,
      hasToolsets: false,
      reason: `No Unreal Engine was found at ${candidate.root} (no ${BUILD_VERSION_FILE}).`,
    };
  }
  /** @type {UnrealEngineInfo} */
  const engine = {
    root: candidate.root,
    version,
    association: candidate.association,
    usable: true,
    hasWasmPlatform: WASM_PLATFORM_FILES.every((file) => files.fileExists(enginePath(candidate.root, file))),
    hasMcpPlugin: files.fileExists(enginePath(candidate.root, MCP_PLUGIN_FILE)),
    hasToolsets: TOOLSET_FOLDERS.every((folder) => files.fileExists(enginePath(candidate.root, folder))),
  };
  const reason = unusableReason(engine);
  if (reason) {
    engine.usable = false;
    engine.reason = reason;
  }
  return engine;
}

/**
 * Why an engine cannot be used, or undefined when it can. The Wasm platform is not a reason: it is a warning.
 * @param {UnrealEngineInfo} engine
 * @returns {string|undefined}
 */
function unusableReason(engine) {
  if (compareVersions(engine.version, MIN_UNREAL_VERSION) < 0) {
    return `Unreal Engine ${engine.version} is too old — Unreal MCP needs Unreal Engine ${MIN_UNREAL_VERSION} or newer.`;
  }
  if (!engine.hasMcpPlugin) {
    return `Unreal Engine ${engine.version} has no Unreal MCP plugin (Engine/Plugins/Experimental/ModelContextProtocol).`;
  }
  if (!engine.hasToolsets) {
    return `Unreal Engine ${engine.version} has no ToolsetRegistry toolsets (Engine/Plugins/Experimental/ToolsetRegistry and Toolsets).`;
  }
  return undefined;
}

/**
 * A comparable form of an engine root, so one engine found in two places is reported once.
 * @param {string} root
 * @param {string} platform
 * @returns {string}
 */
function rootKey(root, platform) {
  const trimmed = root.replace(/[\\/]+$/, '');
  return platform === 'win32' || platform === 'darwin' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Finds every Unreal Engine on this computer and checks each one (T5). Never throws.
 * @param {{
 *   explicit?: string,
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 *   exec?: Exec,
 *   home?: string,
 *   fileExists?: DiscoveryFs['fileExists'],
 *   readFile?: DiscoveryFs['readFile'],
 *   listDir?: DiscoveryFs['listDir'],
 * }} [options] - `explicit` is the `--unreal` engine root; the rest replace the computer for tests.
 * @returns {UnrealEngineInfo[]} Newest version first; an engine found in two places appears once.
 */
function discoverUnrealEngines({
  explicit,
  platform = process.platform,
  env = process.env,
  exec = defaultExec,
  home = os.homedir(),
  fileExists = realFs.fileExists,
  readFile = realFs.readFile,
  listDir = realFs.listDir,
} = {}) {
  const files = { fileExists, readFile, listDir };
  /** @type {Map<string, UnrealEngineInfo>} */
  const byRoot = new Map();
  for (const candidate of engineCandidates({ explicit, platform, env, home, exec, files })) {
    const key = rootKey(candidate.root, platform);
    if (byRoot.has(key)) continue;
    const engine = inspectEngine(candidate, files);
    if (engine) byRoot.set(key, engine);
  }
  return [...byRoot.values()].sort((left, right) => compareVersions(right.version, left.version));
}

/**
 * The engine a `.uproject` `EngineAssociation` names: a version (`5.9`) maps to the launcher engine of that
 * version (or any engine of that version), a GUID (with or without braces) to its Install.ini or registry entry.
 * @param {string|undefined} association
 * @param {UnrealEngineInfo[]} engines
 * @returns {UnrealEngineInfo|undefined}
 */
function resolveEngineAssociation(association, engines) {
  if (typeof association !== 'string' || association.trim() === '') return undefined;
  const wanted = association.trim();
  if (VERSION_ASSOCIATION.test(wanted)) {
    const launcher = engines.find((engine) => engine.association === shortVersion(wanted));
    return launcher || engines.find((engine) => shortVersion(engine.version) === shortVersion(wanted));
  }
  const guid = wanted.replace(/^\{|\}$/g, '').toLowerCase();
  return engines.find((engine) => engine.association.replace(/^\{|\}$/g, '').toLowerCase() === guid);
}

/**
 * The first usable engine (newest first), or undefined.
 * @param {UnrealEngineInfo[]} engines
 * @returns {UnrealEngineInfo|undefined}
 */
function firstUsableEngine(engines) {
  return engines.find((engine) => engine.usable);
}

/**
 * The companion Unreal projects folder for a Unity projects folder: its sibling `Unreal` (D-P5), so
 * `<App Builder projects>/Unity` gives `<App Builder projects>/Unreal`.
 * @param {string} unityProjectsFolder - Absolute path of the Unity projects folder.
 * @returns {string}
 */
function unrealProjectsFolder(unityProjectsFolder) {
  return path.join(path.dirname(path.resolve(unityProjectsFolder)), UNREAL_FOLDER_NAME);
}

/**
 * The `.uproject` file directly inside a folder, or undefined.
 * @param {string} folder
 * @param {DiscoveryFs} files
 * @returns {string|undefined}
 */
function uprojectIn(folder, files) {
  const name = files.listDir(folder).find((entry) => entry.toLowerCase().endsWith('.uproject'));
  return name ? path.join(folder, name) : undefined;
}

/**
 * The `EngineAssociation` of a `.uproject`, or undefined.
 * @param {string} uproject
 * @param {DiscoveryFs} files
 * @returns {string|undefined}
 */
function engineAssociationOf(uproject, files) {
  try {
    const descriptor = JSON.parse(files.readFile(uproject) || '');
    return typeof descriptor.EngineAssociation === 'string' && descriptor.EngineAssociation ? descriptor.EngineAssociation : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The companion projects folder and the current project in it. A project is a folder directly inside the Unreal
 * folder that holds a `.uproject`; dot folders (such as a `.<Name>.partial` scaffold) are never projects.
 * @param {{
 *   unrealDir: string,
 *   currentRoot?: string,
 *   onCurrentChange?: (root: string|undefined) => void,
 *   fileExists?: DiscoveryFs['fileExists'],
 *   readFile?: DiscoveryFs['readFile'],
 *   listDir?: DiscoveryFs['listDir'],
 * }} options - `currentRoot` is the remembered `settings.currentUnrealProject`; `onCurrentChange` saves a new one.
 * @returns {UnrealWorkspace}
 */
function createUnrealWorkspace({ unrealDir, currentRoot, onCurrentChange, fileExists = realFs.fileExists, readFile = realFs.readFile, listDir = realFs.listDir }) {
  const files = { fileExists, readFile, listDir };
  const folder = path.resolve(unrealDir);

  /** @returns {UnrealProject[]} */
  const projects = () =>
    listDir(folder)
      .filter((entry) => !entry.startsWith('.'))
      .sort((left, right) => left.localeCompare(right))
      .flatMap((entry) => {
        const root = path.join(folder, entry);
        const uproject = uprojectIn(root, files);
        if (!uproject) return [];
        const engineAssociation = engineAssociationOf(uproject, files);
        return [engineAssociation ? { name: entry, root, uproject, engineAssociation } : { name: entry, root, uproject }];
      });

  let currentProjectRoot = currentRoot ? path.resolve(currentRoot) : undefined;

  /** @param {string} name @returns {UnrealProject|undefined} */
  const resolve = (name) => {
    const all = projects();
    return all.find((project) => project.name === name) || all.find((project) => project.name.toLowerCase() === String(name).toLowerCase());
  };

  /** @returns {UnrealProject|undefined} */
  const current = () => (currentProjectRoot ? projects().find((project) => project.root === currentProjectRoot) : undefined);

  /** @param {string|undefined} root @returns {UnrealProject|undefined} */
  const setCurrent = (root) => {
    currentProjectRoot = root ? path.resolve(root) : undefined;
    if (onCurrentChange) onCurrentChange(currentProjectRoot);
    return current();
  };

  return { folder, projects, current, resolve, setCurrent };
}

module.exports = {
  MIN_UNREAL_VERSION,
  WASM_PLATFORM_FILES,
  MCP_PLUGIN_FILE,
  TOOLSET_FOLDERS,
  WINDOWS_BUILDS_KEY,
  UNREAL_FOLDER_NAME,
  WASM_MISSING_WARNING,
  discoverUnrealEngines,
  resolveEngineAssociation,
  firstUsableEngine,
  unrealProjectsFolder,
  createUnrealWorkspace,
  parseInstallIni,
  parseRegistryBuilds,
  compareVersions,
  shortVersion,
};
