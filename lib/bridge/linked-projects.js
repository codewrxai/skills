'use strict';

/**
 * Where projects are: the default folder of each editor, and the projects the user opened, adopted or created by path
 * (open-anywhere). Those are remembered in `~/.codewrx/bridge.json` (`linkedUnityProjects`, `linkedUnrealProjects`,
 * `linkedBlenderProjects`), so a job can name them from then on, also after a restart.
 */

const fs = require('fs');
const path = require('path');

const { MAX_LINKED_PROJECTS } = require('./config');

/**
 * A comparable form of a project path: absolute, with symbolic links followed while it exists, without a trailing
 * separator, with `/` separators, and lower case on macOS and Windows, whose file systems ignore case. Two paths of one
 * project have the same key, so it is never listed twice.
 * @param {string} projectPath
 * @param {string} [platform]
 * @returns {string}
 */
function projectPathKey(projectPath, platform = process.platform) {
  let resolved = path.resolve(projectPath);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // not there (any more): its own spelling is compared
  }
  const trimmed = resolved.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return platform === 'darwin' || platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Whether a project is directly inside a folder.
 * @param {string} root
 * @param {string} folder
 * @param {string} [platform]
 * @returns {boolean}
 */
function isDirectlyInside(root, folder, platform = process.platform) {
  return path.posix.dirname(projectPathKey(root, platform)) === projectPathKey(folder, platform);
}

/**
 * A list of projects with each project once, the first entry kept: a project can be reached both by its own path and
 * through a symbolic link in a projects folder.
 * @template {{ root: string }} Project
 * @param {Project[]} projects
 * @param {string} [platform]
 * @returns {Project[]}
 */
function uniqueProjects(projects, platform = process.platform) {
  /** @type {Map<string, Project>} */
  const byKey = new Map();
  for (const project of projects) {
    const key = projectPathKey(project.root, platform);
    if (!byKey.has(key)) byKey.set(key, project);
  }
  return [...byKey.values()];
}

/**
 * A path as the disk spells it, so a project opened with other letter case or through a link keeps its real name. Left
 * as given on Windows, where the real path of a mapped drive is its network share.
 * @param {string} projectPath - Absolute.
 * @param {string} platform
 * @returns {string}
 */
function spelledAsOnDisk(projectPath, platform) {
  if (platform === 'win32') return projectPath;
  try {
    return fs.realpathSync.native(projectPath);
  } catch {
    return projectPath;
  }
}

/**
 * One engine's linked project roots. A linked root inside a projects folder is remembered but not listed here: the
 * folder lists it already, and it stays known when that folder changes. A root that is no longer a project is skipped,
 * and forgotten the next time a project is linked.
 * @param {{
 *   roots?: string[],
 *   onChange?: (roots: string[]) => void,
 *   isProjectRoot: (root: string) => boolean,
 *   isInFolders: (root: string) => boolean,
 *   platform?: string,
 * }} options - `roots` are the remembered list; `onChange` saves a new one; `isProjectRoot` tells a project of this
 *   engine; `isInFolders` tells a root directly inside one of the projects folders.
 * @returns {{ roots: () => string[], link: (root: string) => void, has: (root: string) => boolean }}
 *   `roots` are the live linked roots outside the projects folders, each once; `link` remembers a root; `has` tells one
 *   of `roots`.
 */
function createLinkedRoots({ roots = [], onChange, isProjectRoot, isInFolders, platform = process.platform }) {
  let remembered = roots.filter((root) => typeof root === 'string' && path.isAbsolute(root)).map((root) => path.resolve(root));
  /** @param {string} root */
  const keyOf = (root) => projectPathKey(root, platform);

  /** @returns {string[]} every remembered root that is still a project, each once */
  const liveRoots = () => {
    const seen = new Set();
    return remembered.filter((root) => {
      const key = keyOf(root);
      if (seen.has(key) || !isProjectRoot(root)) return false;
      seen.add(key);
      return true;
    });
  };

  /** @returns {string[]} */
  const rootsOutsideFolders = () => liveRoots().filter((root) => !isInFolders(root));

  /** @param {string} root */
  const link = (root) => {
    const resolved = spelledAsOnDisk(path.resolve(root), platform);
    const kept = liveRoots().filter((existing) => keyOf(existing) !== keyOf(resolved));
    const next = [...kept, resolved].slice(-MAX_LINKED_PROJECTS);
    const changed = next.length !== remembered.length || next.some((entry, index) => entry !== remembered[index]);
    remembered = next;
    if (changed && onChange) onChange([...remembered]);
  };

  /** @param {string} root @returns {boolean} */
  const has = (root) => rootsOutsideFolders().some((linked) => keyOf(linked) === keyOf(root));

  return { roots: rootsOutsideFolders, link, has };
}

/** The file in the Unity Hub's settings folder that names its project location: `{"directoryPath": "…"}`. */
const UNITY_HUB_PROJECT_FILE = 'projectDir.json';

/**
 * The computer a default projects folder is worked out for; tests pass their own, so they never read the real one.
 * @typedef {{
 *   home: string,
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 * }} HostFolders
 *   `home` is the user's home folder; `platform` and `env` default to this computer's.
 */

/**
 * The Unity Hub's settings folder: `~/Library/Application Support/UnityHub` on macOS, `%APPDATA%\UnityHub` on
 * Windows, `~/.config/UnityHub` on Linux.
 * @param {HostFolders} host
 * @returns {string}
 */
function unityHubFolder({ home, platform = process.platform, env = process.env }) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'UnityHub');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'UnityHub');
  return path.join(home, '.config', 'UnityHub');
}

/**
 * The folder the Unity Hub creates projects in, read from its settings on every call so a change made in the Hub
 * counts at once.
 * @param {HostFolders} host
 * @returns {string|undefined} Undefined when the file is missing or damaged, or names no absolute folder.
 */
function unityHubProjectsFolder(host) {
  const isAbsolute = (host.platform || process.platform) === 'win32' ? path.win32.isAbsolute : path.posix.isAbsolute;
  try {
    const { directoryPath } = JSON.parse(fs.readFileSync(path.join(unityHubFolder(host), UNITY_HUB_PROJECT_FILE), 'utf8'));
    return typeof directoryPath === 'string' && isAbsolute(directoryPath) ? directoryPath : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The default folder new projects of an engine go in: each editor's own. The create job makes it when it is missing;
 * nothing is created before that.
 * @param {'Unity'|'Unreal'|'Blender'} engine
 * @param {HostFolders} host
 * @returns {string} Unity: the Unity Hub's project location, else `~/Documents/Unity Projects`. Unreal:
 *   `~/Documents/Unreal Projects` (Epic's own default). Blender, which has no such folder: `~/Documents/Blender Projects`.
 */
function defaultProjectsFolder(engine, host) {
  const hubFolder = engine === 'Unity' ? unityHubProjectsFolder(host) : undefined;
  return hubFolder || path.join(host.home, 'Documents', `${engine} Projects`);
}

module.exports = { projectPathKey, isDirectlyInside, uniqueProjects, createLinkedRoots, defaultProjectsFolder };
