'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const PACKAGE_ROOT = path.resolve(__dirname, '..');

function homeDir() {
  return os.homedir();
}

/** Expand a leading `~` to the user's home directory. */
function expandHome(p) {
  if (!p) return null;
  if (p === '~') return homeDir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(), p.slice(2));
  return p;
}

/**
 * Resolve a target-matrix path.
 * Global paths are `~`-prefixed; project paths are relative to the project root.
 */
function resolveTargetPath(p, mode, projectRoot) {
  if (!p) return null;
  return mode === 'project' ? path.resolve(projectRoot, p) : path.resolve(expandHome(p));
}

/** Directory inside this package holding the shipped skill folders. */
function payloadDir() {
  return path.join(PACKAGE_ROOT, 'skills');
}

/** Canonical Agent Persona source file shipped with this package. */
function personaFile() {
  return path.join(PACKAGE_ROOT, 'persona.md');
}

/** The folder codewrx keeps its state in (install manifest, bridge settings, log, service copy). */
const STATE_DIR_NAME = '.codewrx';

/** The folder the same state lived in before the codewrx rename; moved to {@link STATE_DIR_NAME} on first use. */
const LEGACY_STATE_DIR_NAME = '.babylon-toolkit';

/**
 * The codewrx state folder inside `baseDir` (the home folder, or a project root).
 *
 * A folder left by an older version under the legacy name is renamed to the new name the first time it
 * is looked up, so installed-skill records and bridge pairings carry over. The move happens only when
 * the new folder does not exist yet; if the rename fails (permissions, another process), the new path is
 * still returned and the legacy folder is left untouched.
 * @param {string} baseDir - The folder that holds the state folder.
 * @returns {string} The absolute path of the state folder.
 */
function stateDirIn(baseDir) {
  const target = path.join(baseDir, STATE_DIR_NAME);
  const legacy = path.join(baseDir, LEGACY_STATE_DIR_NAME);
  if (!fs.existsSync(target) && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, target);
    } catch {
      // Leave the legacy folder where it is; callers create the new folder as needed.
    }
  }
  return target;
}

function stateDir(mode, projectRoot) {
  return stateDirIn(mode === 'project' ? projectRoot : homeDir());
}

function manifestPath(mode, projectRoot) {
  return path.join(stateDir(mode, projectRoot), 'install-manifest.json');
}

/** Shorten an absolute path back to `~/...` for readable output. */
function prettyPath(p) {
  if (!p) return '';
  const home = homeDir();
  return p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

module.exports = {
  PACKAGE_ROOT,
  homeDir,
  expandHome,
  resolveTargetPath,
  payloadDir,
  personaFile,
  STATE_DIR_NAME,
  LEGACY_STATE_DIR_NAME,
  stateDirIn,
  stateDir,
  manifestPath,
  prettyPath,
};
