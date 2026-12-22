'use strict';

/**
 * Finds the Unity CLI and the Unity projects this computer serves (T24 step 3, D51).
 *
 * Everything here is read-only: it reads a handful of text files and runs `unity --version`.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { compareVersions } = require('./guard');
const { projectPathKey, isDirectlyInside, uniqueProjects, createLinkedRoots } = require('../linked-projects');
const { createProjectLookup } = require('../targets');
const { BRIDGE_TOOLKIT_MIN_VERSION } = require('../protocol');
const { UNITY_COMMANDS, commandArgv, isEnvelope, readEnvelope } = require('./cli-contract');
const { toolkitForms: sharedToolkitForms, toolkitCommandIn, NO_TOOLKIT } = require('./toolkit-form');

const TOOLKIT_PACKAGE = 'com.babylontoolkit.editor';
const PIPELINE_PACKAGE = 'com.unity.pipeline';

/**
 * @typedef {{ key: string, name: string, root: string, productGuid?: string, unityVersion?: string, toolkitVersion?: string, pipelineVersion?: string }} DiscoveredProject
 * @typedef {(file: string, args: string[]) => string|undefined} Exec  stdout, or undefined on any failure
 */

/** @type {Exec} */
function defaultExec(file, args) {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}

/** @param {string} p */
function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** @param {string} p */
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} p @returns {string|undefined} */
function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** @param {string} p @returns {any} */
function readJson(p) {
  const text = readText(p);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The Unity CLI on this computer, or undefined. It needs no projects folder, unlike `discoverUnity`.
 * @param {{ env?: Record<string, string|undefined>, platform?: string, exec?: Exec }} [opts]
 * @returns {{ path: string, version: string } | undefined}
 */
function findUnityCli({ env = process.env, platform = process.platform, exec = defaultExec } = {}) {
  /** @type {string|undefined} */
  let cliPath;
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    const candidate = local ? path.win32.join(local, 'unity', 'bin', 'unity.exe') : undefined;
    if (candidate && isFile(candidate)) cliPath = candidate;
  } else {
    const home = env.HOME || os.homedir();
    const candidate = path.join(home, '.unity', 'bin', 'unity');
    if (isFile(candidate)) cliPath = candidate;
  }
  if (!cliPath) {
    const found = exec(platform === 'win32' ? 'where' : 'which', ['unity']);
    const first = found && found.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first) cliPath = first;
  }
  if (!cliPath) return undefined;
  const version = (exec(cliPath, ['--version']) || '').trim().split(/\r?\n/)[0].trim();
  return { path: cliPath, version: version || 'unknown' };
}

/**
 * A package's version from the lock file, then the manifest; a `file:` (local/embedded) reference is
 * read from that package's own package.json, and an embedded package with no entry at all is read
 * from `Packages/<name>/package.json`. A git package (D56 installs the Babylon Toolkit packages from git
 * URLs) records the URL, not a version, in both files — its version is read from the copy UPM unpacked
 * under `Library/PackageCache/<name>@<hash>/package.json`.
 * @param {string} root
 * @param {string} name
 * @returns {string|undefined}
 */
function packageVersion(root, name) {
  const packagesDir = path.join(root, 'Packages');
  /** @param {unknown} value @returns {string|undefined} */
  const fromValue = (value) => {
    if (typeof value !== 'string') return undefined;
    if (/^\d/.test(value)) return value;
    if (value.startsWith('file:')) {
      const pkg = readJson(path.join(path.resolve(packagesDir, value.slice(5)), 'package.json'));
      if (pkg && typeof pkg.version === 'string' && /^\d/.test(pkg.version)) return pkg.version;
    }
    return undefined;
  };

  const lock = readJson(path.join(packagesDir, 'packages-lock.json'));
  const locked = lock && lock.dependencies && lock.dependencies[name];
  const fromLock = fromValue(locked && locked.version);
  if (fromLock) return fromLock;

  const manifest = readJson(path.join(packagesDir, 'manifest.json'));
  const fromManifest = fromValue(manifest && manifest.dependencies && manifest.dependencies[name]);
  if (fromManifest) return fromManifest;

  const embedded = readJson(path.join(packagesDir, name, 'package.json'));
  if (embedded && typeof embedded.version === 'string' && /^\d/.test(embedded.version)) return embedded.version;

  const isGit = (/** @type {unknown} */ v) => typeof v === 'string' && /(^git\+|^git@|\.git(#.*)?$)/.test(v);
  if (isGit(locked && locked.version) || isGit(manifest && manifest.dependencies && manifest.dependencies[name])) {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(root, 'Library', 'PackageCache')).filter((e) => e.startsWith(`${name}@`)).sort();
    } catch {
      entries = [];
    }
    for (const e of entries) {
      const cached = readJson(path.join(root, 'Library', 'PackageCache', e, 'package.json'));
      if (cached && typeof cached.version === 'string' && /^\d/.test(cached.version)) return cached.version;
    }
  }
  return undefined;
}

/**
 * @param {string} root an existing Unity project directory
 * @returns {DiscoveredProject}
 */
function describeProject(root) {
  const real = fs.realpathSync(root);
  /** @type {DiscoveredProject} */
  const project = {
    key: crypto.createHash('sha256').update(real).digest('hex').slice(0, 12),
    name: path.basename(real),
    root: real,
  };

  const versionText = readText(path.join(real, 'ProjectSettings', 'ProjectVersion.txt')) || '';
  const editor = /^m_EditorVersion:\s*(\S+)\s*$/m.exec(versionText);
  if (editor) project.unityVersion = editor[1];

  const settings = readText(path.join(real, 'ProjectSettings', 'ProjectSettings.asset')) || '';
  const guid = /^\s*productGUID:\s*([0-9a-fA-F]{32})\s*$/m.exec(settings);
  if (guid) project.productGuid = guid[1].toLowerCase();

  const toolkit = packageVersion(real, TOOLKIT_PACKAGE);
  if (toolkit) project.toolkitVersion = toolkit;
  const pipeline = packageVersion(real, PIPELINE_PACKAGE);
  if (pipeline) project.pipelineVersion = pipeline;

  return project;
}

/** @param {string} dir */
function isUnityProject(dir) {
  return isDir(path.join(dir, 'Assets')) && isFile(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'));
}

/** The project list is bounded; a folder with more Unity projects than this lists the first by name. */
const MAX_LISTED_PROJECTS = 100;
const REDISCOVER_EVERY_MS = 30_000;

/** @param {string} p @returns {string} */
function realOrResolved(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * The Unity projects DIRECTLY inside `folder` (one level, D54), sorted by name. Hidden folders are skipped.
 * @param {string} folder
 * @param {number} [limit] - The most projects to return.
 * @returns {DiscoveredProject[]}
 */
function listProjectsIn(folder, limit = MAX_LISTED_PROJECTS) {
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  /** @type {DiscoveredProject[]} */
  const out = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith('.')) continue;
    const dir = path.join(folder, name);
    if (!isUnityProject(dir)) continue;
    out.push(describeProject(dir));
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Finds the Unity CLI, the projects folders and the projects in them.
 * @param {{
 *   unityPaths?: string[],
 *   projectsDir: string|string[],
 *   cwd?: string,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   exec?: Exec,
 * }} opts
 * `projectsDir` may name several folders (D55 — `--projects` is repeatable), relative ones under `cwd`; the first is
 * where `unity_project create` makes new projects, and projects are listed across all of them. `unityPaths` are the
 * `--unity` projects outside them.
 * @returns {{
 *   cli?: { path: string, version: string },
 *   projectsDir: string,
 *   projectsDirs: string[],
 *   missingDirs: string[],
 *   projectsDirMissing: boolean,
 *   projects: DiscoveredProject[],
 *   folderProjectCount: number,
 *   extraRoots: string[],
 *   notProjects: string[],
 * }}
 */
function discoverUnity({
  unityPaths,
  projectsDir,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  exec = defaultExec,
}) {
  const requested = Array.isArray(projectsDir) ? projectsDir : [projectsDir];
  const folders = [...new Set(requested.map((dir) => realOrResolved(path.resolve(cwd, dir))))];

  /** @type {string[]} */
  const extraRoots = [];
  /** @type {string[]} */
  const notProjects = [];
  for (const p of Array.isArray(unityPaths) ? unityPaths : []) {
    const dir = path.resolve(cwd, p);
    if (!isUnityProject(dir)) {
      notProjects.push(dir);
      continue;
    }
    const real = realOrResolved(dir);
    if (!extraRoots.includes(real)) extraRoots.push(real);
  }

  const listed = uniqueProjects(folders.flatMap((folder) => listProjectsIn(folder)), platform);
  const projects = mergeProjects(listed, extraRoots, platform);
  const cli = findUnityCli({ env, platform, exec });
  const missingDirs = folders.filter((f) => !isDir(f));
  /** @type {ReturnType<typeof discoverUnity>} */
  const out = {
    projectsDir: folders[0],
    projectsDirs: folders,
    missingDirs,
    projectsDirMissing: missingDirs.length > 0,
    projects,
    // how many of `projects` are IN the projects folder; the rest came from --unity paths
    folderProjectCount: listed.length,
    extraRoots,
    notProjects,
  };
  if (cli) out.cli = cli;
  return out;
}

/**
 * @param {DiscoveredProject[]} listed
 * @param {string[]} extraRoots
 * @param {string} platform
 * @returns {DiscoveredProject[]} The listed projects, then those at the extra roots, each project once.
 */
function mergeProjects(listed, extraRoots, platform) {
  return uniqueProjects([...listed, ...extraRoots.filter(isUnityProject).map(describeProject)], platform);
}

/**
 * The Unity projects the helper knows: those directly inside the projects folders (D55 — there may be several), the
 * `--unity` ones, and those anywhere else that the user opened or created by path, which are linked (open-anywhere):
 * `linkedRoots` are the remembered `settings.linkedUnityProjects` and `onLinkedChange` saves a new list. A job names
 * any of them (`targets.js`); none is ever "the current one".
 *
 * @param {{
 *   projectsDir: string | (() => string),
 *   projectsDirs?: string[],
 *   extraRoots?: string[],
 *   projects?: DiscoveredProject[],
 *   linkedRoots?: string[],
 *   onLinkedChange?: (roots: string[]) => void,
 *   now?: () => number,
 *   everyMs?: number,
 *   platform?: string,
 * }} opts - `projectsDir` is a function when the folder can change while the helper runs (the Unity Hub's project
 *   location): it is asked again on every use.
 */
function createWorkspace({
  projectsDir,
  projectsDirs,
  extraRoots = [],
  projects,
  linkedRoots = [],
  onLinkedChange,
  now = Date.now,
  everyMs = REDISCOVER_EVERY_MS,
  platform = process.platform,
}) {
  /** @returns {string[]} every projects folder now, absolute, each once */
  const currentFolders = () => {
    const firstFolder = typeof projectsDir === 'function' ? projectsDir() : projectsDir;
    const named = projectsDirs && projectsDirs.length ? projectsDirs : [firstFolder];
    return [...new Set(named.map(realOrResolved))];
  };
  /** @type {DiscoveredProject[]} */
  let cache = projects ? [...projects] : [];
  let at = projects ? now() : -Infinity;
  const linked = createLinkedRoots({
    roots: linkedRoots,
    onChange: onLinkedChange,
    platform,
    isProjectRoot: isUnityProject,
    isInFolders: (root) =>
      currentFolders().some((folder) => isDirectlyInside(root, folder, platform)) ||
      extraRoots.some((extraRoot) => projectPathKey(extraRoot, platform) === projectPathKey(root, platform)),
  });

  /** @param {number} [limit] - The most projects to take from one folder. @returns {DiscoveredProject[]} */
  const readProjects = (limit) => {
    const folderProjects = currentFolders().flatMap((folder) => listProjectsIn(folder, limit));
    return mergeProjects(folderProjects, [...extraRoots, ...linked.roots().map(realOrResolved)], platform);
  };

  const refresh = () => {
    cache = readProjects();
    at = now();
    return cache;
  };

  const list = () => (now() - at >= everyMs ? refresh() : cache);

  return {
    // Names are looked up in every project, also those past the list's bound.
    ...createProjectLookup({ engine: 'unity', projects: () => readProjects(Infinity), platform }),
    /** the FIRST projects folder's absolute path — where new projects are created (never sent to the App Builder) */
    get projectsDir() {
      return currentFolders()[0];
    },
    /** every projects folder, absolute */
    get projectsDirs() {
      return currentFolders();
    },
    /** the projects folders' names — the only part of them hello carries */
    get projectsDirName() {
      return currentFolders().map((folder) => path.basename(folder)).join(', ');
    },
    refresh,
    /** the known projects, re-discovered at most every 30 s */
    projects: list,
    /**
     * Remembers a Unity project the user named by path, so jobs can name it from now on.
     * @param {string} root - Absolute project folder.
     */
    link(root) {
      linked.link(root);
      refresh();
    },
    /**
     * Whether a project is a linked one (outside the projects folders and the --unity paths).
     * @param {string} root
     * @returns {boolean}
     */
    isLinked(root) {
      return linked.has(root);
    },
  };
}

/** @typedef {ReturnType<typeof createWorkspace>} Workspace */

/**
 * `bt devserver_status` prints `key : value` lines: as one JSON string (bare, CLI 1.3.0 and 1.4.0 or `--result-only`), inside an
 * older CLI's envelope (`data.result`), or as plain text.
 * @param {string} stdout
 * @returns {Record<string, string>}
 */
function parseKeyValues(stdout) {
  let text = String(stdout || '').trim();
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'string') text = parsed;
    else if (isEnvelope(parsed)) {
      if (parsed.data && typeof parsed.data.result === 'string') text = parsed.data.result;
    } else if (parsed && typeof parsed === 'object' && typeof parsed.result === 'string') {
      text = parsed.result;
    }
  } catch {
    // plain text already
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * The exported `.gltf`/`.glb` scene names (at most 20) of a dev server root.
 * @param {string[]} roots candidate `<root>` directories, first readable wins
 * @returns {string[]}
 */
function listScenes(roots) {
  for (const root of roots) {
    let names;
    try {
      names = fs.readdirSync(path.join(root, 'scenes'));
    } catch {
      continue;
    }
    return names.filter((n) => /\.(gltf|glb)$/i.test(n)).sort().slice(0, 20);
  }
  return [];
}

/**
 * A CLI before 1.3 saying the Editor has no such command (the Toolkit is missing, too old, or not compiled in); CLI
 * 1.3.0 and 1.4.0 say it with exit 13 instead.
 */
const UNKNOWN_COMMAND = /no command named|unknown command/i;

/** How long the dev-server probe waits for one Unity CLI call, in milliseconds. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Whether a call's answer says the Editor has no command by that name: exit 13 (CLI 1.3.0 and 1.4.0), or the text an
 * earlier CLI printed.
 * @param {import('./run').RunResult} res
 * @returns {boolean}
 */
function isUnknownCommandAnswer(res) {
  const outcome = readEnvelope(res);
  if (outcome && outcome.failure === 'rejected') return true;
  return UNKNOWN_COMMAND.test(`${res.stdout || ''}\n${res.stderr || ''}`);
}

/**
 * How long an unknown-command answer is remembered (verifier, 2026-09-29): long enough that a project without
 * the Toolkit command is not asked on every hello, short enough that a project whose Toolkit was just added
 * (package_add — the Editor still compiling when first asked) recovers without restarting the helper.
 */
const UNKNOWN_COMMAND_MEMORY_MS = 5 * 60_000;

/**
 * Hello's `devServer` for a project (T24 step 7). Any error → `{ running: false }`.
 *
 * `bt devserver_status` is a Babylon Toolkit command, and asking an Editor that does not have it prints
 * "No command named …" into the user's Unity console on every hello. So it is asked only when the project's
 * Toolkit is at least BRIDGE_TOOLKIT_MIN_VERSION (the version that has it), in the form the project's toolkit
 * registers (`bt devserver_status`, or `bt_devserver_status` for a toolkit made for Pipeline 0.x — learned from the
 * Editor's listing, which prints nothing to its console). A listing without toolkit commands, or an unknown-command
 * answer, is remembered in `memo` for that project + Toolkit version and not asked again until the version changes
 * or UNKNOWN_COMMAND_MEMORY_MS passes; and a project whose create scaffold is still running (`busy`) is never
 * asked. Every skipped case is `{ running: false }` with no Unity call.
 * @param {{
 *   cli?: { path: string },
 *   project: { root: string, toolkitVersion?: string },
 *   runProcess: import('./run').RunProcess,
 *   memo?: Map<string, number>,
 *   busy?: (root: string) => boolean,
 *   now?: () => number,
 *   toolkitForms?: ReturnType<typeof import('./toolkit-form').createToolkitForms>,
 * }} opts
 * @returns {Promise<import('../protocol').BridgeDevServerInfo>}
 */
async function probeDevServer({ cli, project, runProcess, memo, busy, now = Date.now, toolkitForms = sharedToolkitForms }) {
  if (!cli || !project) return { running: false };
  if (busy && busy(project.root)) return { running: false };
  const toolkit = project.toolkitVersion;
  if (!toolkit || compareVersions(toolkit, BRIDGE_TOOLKIT_MIN_VERSION) < 0) return { running: false };
  const key = `${project.root}\0${toolkit}`;
  if (memo && memo.has(key)) {
    if (now() - /** @type {number} */ (memo.get(key)) < UNKNOWN_COMMAND_MEMORY_MS) return { running: false };
    memo.delete(key);
  }
  /** Remembers that this project + Toolkit version has no dev-server command; one entry per project. */
  const rememberUnknown = () => {
    if (!memo) return;
    for (const memoKey of [...memo.keys()]) if (memoKey.startsWith(`${project.root}\0`)) memo.delete(memoKey);
    memo.set(key, now());
  };
  try {
    const runUnity = (/** @type {string[]} */ args) => runProcess(cli.path, args, { cwd: project.root, timeoutMs: PROBE_TIMEOUT_MS });
    const toolkit = await toolkitForms.toolkitOf(project.root, runUnity);
    if (toolkit === undefined) return { running: false };
    if (toolkit === NO_TOOLKIT) {
      rememberUnknown();
      return { running: false };
    }
    const statusCommand = toolkitCommandIn(UNITY_COMMANDS.toolkitDevServerStatus, toolkit);
    const res = await runUnity(['command', ...commandArgv(statusCommand), '--project-path', project.root, '--result-only']);
    if (isUnknownCommandAnswer(res)) {
      toolkitForms.forget(project.root);
      rememberUnknown();
      return { running: false };
    }
    if (res.timedOut || res.code !== 0) return { running: false };
    const kv = parseKeyValues(res.stdout);
    const started = /^(true|yes|1)$/i.test(kv.started || '');
    const port = parseInt(kv.port || '', 10);
    if (!started || !Number.isInteger(port) || port <= 0) return { running: false };
    /** @type {import('../protocol').BridgeDevServerInfo} */
    const info = { running: true, origin: `http://localhost:${port}` };
    if (kv.project) info.project = kv.project;
    if (kv.listen === 'loopback' || kv.listen === 'all') info.listen = kv.listen;
    const roots = [kv.root, path.join(project.root, 'Export'), path.join(project.root, 'export')].filter(Boolean);
    info.scenes = listScenes(/** @type {string[]} */ (roots));
    return info;
  } catch {
    return { running: false };
  }
}

module.exports = {
  discoverUnity,
  createWorkspace,
  listProjectsIn,
  realOrResolved,
  MAX_LISTED_PROJECTS,
  REDISCOVER_EVERY_MS,
  describeProject,
  packageVersion,
  isUnityProject,
  findUnityCli,
  probeDevServer,
  UNKNOWN_COMMAND_MEMORY_MS,
  parseKeyValues,
};
