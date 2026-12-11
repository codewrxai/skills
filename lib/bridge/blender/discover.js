'use strict';

/**
 * Finds a usable Blender on this computer (T25 step 1, D40; plan T1). Read-only: it runs `blender --version` only.
 *
 * Order (plan assumption 4): `--blender` → the `BLENDER` env var → the install the bridge recorded (`managedBlender`)
 * → the Applications locations (`install-locations.js`) → `which` / `where`. The first USABLE one (5.3 or newer) wins;
 * an older one is reported with its reason, never silently used.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { applicationCandidates, compareVersions } = require('./install-locations');

/** The oldest Blender the bridge uses — the version the Agent Reference is verified against. */
const MIN_BLENDER_VERSION = '5.3';
const VERSION_TIMEOUT_MS = 20_000;

/**
 * @typedef {(file: string, args: string[]) => string|undefined} Exec
 * @typedef {{ path: string, version: string, usable: boolean, managed: boolean, reason?: string }} BlenderInstall
 *   `reason` is set when `usable` is false (e.g. "Blender 4.2.1 is older than 5.3").
 * @typedef {{
 *   explicit?: string,
 *   managedPath?: string,
 *   platform?: string,
 *   env?: Record<string, string|undefined>,
 *   home?: string,
 *   exec?: Exec,
 *   isFile?: (candidate: string) => boolean,
 *   systemApplicationsDir?: string,
 *   listDir?: (folder: string) => string[],
 * }} DiscoverOptions
 *   `managedPath` is the executable recorded in `bridge.json` as `managedBlender.path`.
 */

/** @type {Exec} */
function defaultExec(file, args) {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}

/**
 * Whether a path is an existing file.
 * @param {string} candidate
 * @returns {boolean}
 */
function isExistingFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The version number from `blender --version` (its first line is "Blender 5.3.0"), or undefined.
 * @param {string|undefined} output
 * @returns {string|undefined}
 */
function versionFromOutput(output) {
  const firstLine = output && output.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!firstLine) return undefined;
  const match = /(\d+(?:\.\d+)+)/.exec(firstLine);
  return match ? match[1] : firstLine.replace(/^Blender\s+/i, '');
}

/**
 * Why a version cannot be used, or undefined when it can.
 * @param {string} version
 * @returns {string|undefined}
 */
function unusableReason(version) {
  if (!/^\d+(\.\d+)*$/.test(version)) return `Blender reported an unreadable version "${version}"; ${MIN_BLENDER_VERSION} or newer is needed`;
  if (compareVersions(version, MIN_BLENDER_VERSION) < 0) return `Blender ${version} is older than ${MIN_BLENDER_VERSION}`;
  return undefined;
}

/**
 * The first executable on PATH named `blender`, or undefined.
 * @param {string} platform
 * @param {Exec} exec
 * @returns {string|undefined}
 */
function onPath(platform, exec) {
  const output = exec(platform === 'win32' ? 'where' : 'which', ['blender']);
  return output ? output.split(/\r?\n/).map((line) => line.trim()).find(Boolean) : undefined;
}

/**
 * Every candidate executable in discovery order, without duplicates.
 * @param {Required<Pick<DiscoverOptions, 'platform'|'env'|'home'|'exec'>> & DiscoverOptions} options
 * @returns {string[]}
 */
function candidatePaths(options) {
  const { explicit, managedPath, platform, env, home, exec } = options;
  const ordered = [
    explicit ? path.resolve(explicit) : undefined,
    env.BLENDER ? path.resolve(env.BLENDER) : undefined,
    managedPath,
    ...applicationCandidates({ platform, env, home, systemApplicationsDir: options.systemApplicationsDir, listDir: options.listDir }),
    onPath(platform, exec),
  ];
  /** @type {string[]} */
  const unique = [];
  for (const candidate of ordered) if (candidate && !unique.includes(candidate)) unique.push(candidate);
  return unique;
}

/**
 * Inspects one candidate: its version, whether it is usable, and whether it is the bridge's recorded install.
 * @param {string} candidate
 * @param {{ exec: Exec, managedPath?: string }} context
 * @returns {BlenderInstall|undefined} Undefined when it does not answer `--version`.
 */
function inspectCandidate(candidate, { exec, managedPath }) {
  const version = versionFromOutput(exec(candidate, ['--version']));
  if (!version) return undefined;
  const reason = unusableReason(version);
  /** @type {BlenderInstall} */
  const install = { path: candidate, version, usable: !reason, managed: candidate === managedPath };
  if (reason) install.reason = reason;
  return install;
}

/**
 * Yields every Blender found, in discovery order, usable or not — lazily, so discovery stops at the first usable one.
 * @param {DiscoverOptions} options
 * @returns {Generator<BlenderInstall>}
 */
function* eachInstall(options) {
  const resolved = {
    ...options,
    platform: options.platform || process.platform,
    env: options.env || process.env,
    home: options.home || os.homedir(),
    exec: options.exec || defaultExec,
  };
  const isFile = options.isFile || isExistingFile;
  for (const candidate of candidatePaths(resolved)) {
    if (!isFile(candidate)) continue;
    const install = inspectCandidate(candidate, { exec: resolved.exec, managedPath: options.managedPath });
    if (install) yield install;
  }
}

/**
 * Every Blender found, in discovery order, usable or not.
 * @param {DiscoverOptions} [options]
 * @returns {BlenderInstall[]}
 */
function listBlenderInstalls(options = {}) {
  return [...eachInstall(options)];
}

/**
 * The Blender the bridge uses: the first usable one; when none is usable, the first one found (with its reason);
 * undefined when there is none.
 * @param {DiscoverOptions} [options]
 * @returns {BlenderInstall|undefined}
 */
function discoverBlender(options = {}) {
  /** @type {BlenderInstall|undefined} */
  let firstFound;
  for (const install of eachInstall(options)) {
    if (install.usable) return install;
    if (!firstFound) firstFound = install;
  }
  return firstFound;
}

module.exports = { discoverBlender, listBlenderInstalls, versionFromOutput, unusableReason, MIN_BLENDER_VERSION };
