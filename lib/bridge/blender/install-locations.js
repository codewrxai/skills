'use strict';

/**
 * Where Blender lives on each OS (plan assumption 2): the Applications locations discovery looks in, and the folder a
 * bridge install lands in. Pure path logic plus small directory reads, so tests pass their own platform, env and home.
 *
 * | OS      | Install folder                                                                  | Executable inside      |
 * | ------- | ------------------------------------------------------------------------------- | ---------------------- |
 * | macOS   | `/Applications/Blender.app` (`~/Applications/Blender.app` when not writable)    | `Contents/MacOS/Blender` |
 * | Windows | `%LOCALAPPDATA%\Programs\Blender Foundation\Blender <major.minor>`               | `blender.exe`          |
 * | Linux   | `~/.local/opt/blender-<version>`                                                | `blender`              |
 *
 * `CODEWRX_APPLICATIONS_DIR` (or `--root`) replaces the Applications root, so a test or a verifier install never
 * touches the user's real Applications folder.
 */

const fs = require('fs');
const path = require('path');

/** The env var that replaces the Applications root for installs and discovery. */
const APPLICATIONS_DIR_ENV = 'CODEWRX_APPLICATIONS_DIR';
/** The macOS system Applications folder. */
const SYSTEM_APPLICATIONS_DIR = '/Applications';
const MAC_APP_NAME = 'Blender.app';
const MAC_EXECUTABLE = ['Contents', 'MacOS', 'Blender'];
const WINDOWS_VENDOR_FOLDER = 'Blender Foundation';
const WINDOWS_EXECUTABLE = 'blender.exe';
const LINUX_EXECUTABLE = 'blender';
/** A Windows install folder: `Blender 5.3`. */
const WINDOWS_INSTALL_FOLDER = /^Blender\s+(\d+(?:\.\d+)*)$/i;
/** A Linux install folder: `blender-5.3.1`. */
const LINUX_INSTALL_FOLDER = /^blender-(\d+(?:\.\d+)*)$/;

/**
 * @typedef {{
 *   platform: string,
 *   env: Record<string, string|undefined>,
 *   home: string,
 *   systemApplicationsDir?: string,
 *   listDir?: (folder: string) => string[],
 * }} LocationContext
 *   `systemApplicationsDir` replaces `/Applications` (tests); `listDir` replaces the directory read.
 * @typedef {{ dir: string, executable: string, overridden: boolean }} InstallTarget
 *   `dir` is the folder the install owns (Blender.app, or the versioned folder); `overridden` is true when a
 *   `--root` / `CODEWRX_APPLICATIONS_DIR` root was used.
 */

/**
 * Lists a folder's entries; a missing or unreadable folder has none.
 * @param {string} folder
 * @returns {string[]}
 */
function readFolder(folder) {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * Splits a dotted version into numbers (`"5.3.1"` → `[5, 3, 1]`).
 * @param {string} version
 * @returns {number[]}
 */
function versionNumbers(version) {
  return version.split('.').map((part) => parseInt(part, 10) || 0);
}

/**
 * Compares two dotted versions numerically.
 * @param {string} left
 * @param {string} right
 * @returns {number} Negative when left is older, 0 when equal, positive when newer.
 */
function compareVersions(left, right) {
  const leftParts = versionNumbers(left);
  const rightParts = versionNumbers(right);
  for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i += 1) {
    const difference = (leftParts[i] || 0) - (rightParts[i] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The `major.minor` of a version (`"5.3.1"` → `"5.3"`).
 * @param {string} version
 * @returns {string}
 */
function majorMinor(version) {
  return version.split('.').slice(0, 2).join('.');
}

/**
 * The path module for a platform, so Windows paths are built with backslashes on any host.
 * @param {string} platform
 * @returns {typeof path.posix}
 */
function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * The Applications root override, when one is set.
 * @param {Record<string, string|undefined>} env
 * @param {string} [root] - A `--root` folder; wins over the env var.
 * @returns {string|undefined}
 */
function overrideRoot(env, root) {
  if (root) return path.resolve(root);
  const fromEnv = env[APPLICATIONS_DIR_ENV];
  return fromEnv ? path.resolve(fromEnv) : undefined;
}

/**
 * The executable inside an install folder.
 * @param {string} dir - The install folder (Blender.app, `Blender 5.3`, `blender-5.3.1`).
 * @param {string} platform
 * @returns {string}
 */
function executableIn(dir, platform) {
  const paths = pathFor(platform);
  if (platform === 'darwin') return paths.join(dir, ...MAC_EXECUTABLE);
  return paths.join(dir, platform === 'win32' ? WINDOWS_EXECUTABLE : LINUX_EXECUTABLE);
}

/**
 * The install folder that holds an executable — the inverse of `executableIn`.
 * @param {string} executable
 * @param {string} platform
 * @returns {string}
 */
function installDirOf(executable, platform) {
  const paths = pathFor(platform);
  if (platform === 'darwin') return paths.dirname(paths.dirname(paths.dirname(executable)));
  return paths.dirname(executable);
}

/**
 * Whether a folder is the kind of folder a Blender install owns, so remove and replace never delete anything else.
 * @param {string} dir
 * @param {string} platform
 * @returns {boolean}
 */
function isBlenderInstallDir(dir, platform) {
  const name = pathFor(platform).basename(dir);
  if (platform === 'darwin') return name === MAC_APP_NAME;
  if (platform === 'win32') return WINDOWS_INSTALL_FOLDER.test(name);
  return LINUX_INSTALL_FOLDER.test(name);
}

/**
 * The Windows per-user programs folder (`%LOCALAPPDATA%\Programs`).
 * @param {LocationContext} context
 * @returns {string}
 */
function windowsUserPrograms(context) {
  const localAppData = context.env.LOCALAPPDATA || path.win32.join(context.home, 'AppData', 'Local');
  return path.win32.join(localAppData, 'Programs');
}

/**
 * The newest versioned install folder matching a pattern directly inside a folder, as an executable path.
 * @param {string} folder
 * @param {RegExp} pattern - Captures the version in group 1.
 * @param {LocationContext} context
 * @returns {string[]} Executables, newest first.
 */
function versionedExecutables(folder, pattern, context) {
  const listDir = context.listDir || readFolder;
  const paths = pathFor(context.platform);
  return listDir(folder)
    .map((entry) => ({ entry, match: pattern.exec(entry) }))
    .filter((found) => found.match !== null)
    .sort((left, right) => compareVersions(/** @type {RegExpExecArray} */ (right.match)[1], /** @type {RegExpExecArray} */ (left.match)[1]))
    .map((found) => executableIn(paths.join(folder, found.entry), context.platform));
}

/**
 * Every Applications-location executable discovery tries, in order (assumption 4): the override root first, then
 * the platform's own locations.
 * @param {LocationContext} context
 * @returns {string[]}
 */
function applicationCandidates(context) {
  const { platform, env, home } = context;
  const override = overrideRoot(env);
  if (platform === 'darwin') {
    const roots = [override, context.systemApplicationsDir || SYSTEM_APPLICATIONS_DIR, path.posix.join(home, 'Applications')];
    return roots.filter((root) => typeof root === 'string').map((root) => executableIn(path.posix.join(/** @type {string} */ (root), MAC_APP_NAME), platform));
  }
  if (platform === 'win32') {
    const perUser = path.win32.join(windowsUserPrograms(context), WINDOWS_VENDOR_FOLDER);
    const machine = path.win32.join(env.ProgramFiles || 'C:\\Program Files', WINDOWS_VENDOR_FOLDER);
    const folders = [override ? path.win32.join(override, WINDOWS_VENDOR_FOLDER) : undefined, perUser, machine];
    return folders.filter((folder) => typeof folder === 'string').flatMap((folder) => versionedExecutables(/** @type {string} */ (folder), WINDOWS_INSTALL_FOLDER, context));
  }
  const folders = [override, path.posix.join(home, '.local', 'opt')];
  return folders.filter((folder) => typeof folder === 'string').flatMap((folder) => versionedExecutables(/** @type {string} */ (folder), LINUX_INSTALL_FOLDER, context));
}

/**
 * Whether the current user may create entries in a folder.
 * @param {string} folder
 * @returns {boolean}
 */
function isWritableFolder(folder) {
  try {
    fs.accessSync(folder, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The folder a bridge install of `version` lands in (assumption 2), with the `--root` / env override.
 * @param {LocationContext & { version: string, root?: string, isWritable?: (folder: string) => boolean }} options
 * @returns {InstallTarget}
 */
function installTarget(options) {
  const { platform, env, home, version } = options;
  const isWritable = options.isWritable || isWritableFolder;
  const override = overrideRoot(env, options.root);
  const paths = pathFor(platform);
  let dir;
  if (platform === 'darwin') {
    const systemFolder = options.systemApplicationsDir || SYSTEM_APPLICATIONS_DIR;
    const root = override || (isWritable(systemFolder) ? systemFolder : paths.join(home, 'Applications'));
    dir = paths.join(root, MAC_APP_NAME);
  } else if (platform === 'win32') {
    const root = override || windowsUserPrograms(options);
    dir = paths.join(root, WINDOWS_VENDOR_FOLDER, `Blender ${majorMinor(version)}`);
  } else {
    const root = override || paths.join(home, '.local', 'opt');
    dir = paths.join(root, `blender-${version}`);
  }
  return { dir, executable: executableIn(dir, platform), overridden: Boolean(override) };
}

/**
 * The launcher entry a Windows or Linux install adds so the user can open Blender like any app: the Start Menu
 * shortcut or the `.desktop` file. macOS needs none (the app is in Applications).
 * @param {LocationContext} context
 * @returns {string|undefined}
 */
function launcherEntryPath(context) {
  if (context.platform === 'win32') {
    const appData = context.env.APPDATA || path.win32.join(context.home, 'AppData', 'Roaming');
    return path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Blender.lnk');
  }
  if (context.platform === 'linux') return path.posix.join(context.home, '.local', 'share', 'applications', 'blender.desktop');
  return undefined;
}

module.exports = {
  APPLICATIONS_DIR_ENV,
  SYSTEM_APPLICATIONS_DIR,
  compareVersions,
  majorMinor,
  executableIn,
  installDirOf,
  isBlenderInstallDir,
  applicationCandidates,
  installTarget,
  launcherEntryPath,
  overrideRoot,
};
