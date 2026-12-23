'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { describeUploadType } = require('./media-types');

/** @typedef {import('./types').DeployFile} DeployFile */
/** @typedef {import('./types').ResolvedDeploy} ResolvedDeploy */
/** @typedef {import('./file-stamps').FileStamps} FileStamps */

/** The content manifest's file name, inside the scenes folder. */
const CONTENT_MANIFEST_NAME = 'content-manifest.json';

/** The app-shell manifest's file name, at the root of a web app. */
const SHELL_MANIFEST_NAME = 'bt-shell-manifest.json';

/** Added to a manifest's name while it is being written. */
const TEMPORARY_SUFFIX = '.tmp';

/** The remote record's name; a local copy at the top of the folder is the exporter's leftover, not content. */
const REMOTE_RECORD_NAME = 'checksum.json';

const MANIFEST_NAMES = new Set([CONTENT_MANIFEST_NAME, SHELL_MANIFEST_NAME]);

const PAGE_EXTENSIONS = new Set(['.html', '.htm']);

/** Lower-case names never uploaded, in any folder (FR22). */
const NEVER_UPLOADED_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  '.git',
  'deploy.json',
  CONTENT_MANIFEST_NAME + TEMPORARY_SUFFIX,
  SHELL_MANIFEST_NAME + TEMPORARY_SUFFIX,
]);

/** Unity's sidecar files. */
const UNITY_META_SUFFIX = '.meta';

/** Start of the names that hold secrets for a web project (P15). `skybox.env` does not start with it. */
const SECRET_FILE_PREFIX = '.env';

/**
 * Compares two strings by UTF-16 code unit, the order .NET calls ordinal.
 * @param {string} first
 * @param {string} second
 * @returns {number}
 */
function compareOrdinal(first, second) {
  if (first === second) return 0;
  return first < second ? -1 : 1;
}

/**
 * @param {string} folder
 * @param {string} absolutePath
 * @returns {string} The path inside the folder, with '/' separators.
 */
function toRelativePath(folder, absolutePath) {
  return path.relative(folder, absolutePath).split(path.sep).join('/');
}

/**
 * Turns the wildcards of an exclude pattern into a regular expression source.
 * @param {string} pattern - Without leading or trailing '/'.
 * @returns {string}
 */
function wildcardSource(pattern) {
  return pattern.replace(/\*\*\/|\*\*|\*|\?|[\\^$.+()[\]{}|]/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    return `\\${token}`;
  });
}

/**
 * Prepares one `--exclude` pattern. A pattern without '/' matches a name at any depth; one with '/' is a path from the
 * source folder. A pattern ending in '/' matches folders only.
 * @param {string} pattern
 * @returns {(relativePath: string, isFolder: boolean) => boolean}
 */
function createPatternMatcher(pattern) {
  const normalized = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const matchesFoldersOnly = normalized.endsWith('/');
  const withoutEnd = normalized.replace(/\/+$/, '');
  const isPath = withoutEnd.includes('/');
  const expression = new RegExp(`^${wildcardSource(withoutEnd.replace(/^\/+/, ''))}$`, 's');
  return (relativePath, isFolder) => {
    if (matchesFoldersOnly && !isFolder) return false;
    return expression.test(isPath ? relativePath : path.posix.basename(relativePath));
  };
}

/**
 * True for names FR22 never uploads.
 * @param {string} relativePath
 * @returns {boolean}
 */
function isNeverUploaded(relativePath) {
  if (relativePath.toLowerCase() === REMOTE_RECORD_NAME) return true;
  const name = path.posix.basename(relativePath).toLowerCase();
  return NEVER_UPLOADED_NAMES.has(name) || name.startsWith(SECRET_FILE_PREFIX) || name.endsWith(UNITY_META_SUFFIX);
}

/**
 * Creates the test for paths that are not uploaded: FR22's fixed names and the `--exclude` patterns.
 * @param {string[]} excludePatterns
 * @returns {{ isSkippedEntry: (relativePath: string, isFolder: boolean) => boolean, isLeftOut: (relativePath: string) => boolean }}
 *   `isSkippedEntry` tests one file or folder on its own, for a walk; `isLeftOut` tests a file and every folder above it.
 */
function createUploadFilter(excludePatterns) {
  const matchers = excludePatterns.filter((pattern) => pattern.trim() !== '').map(createPatternMatcher);

  function isSkippedEntry(relativePath, isFolder) {
    return isNeverUploaded(relativePath) || matchers.some((matches) => matches(relativePath, isFolder));
  }

  function isLeftOut(relativePath) {
    const segments = relativePath.split('/');
    return segments.some((_segment, index) => {
      const isFolder = index < segments.length - 1;
      return isSkippedEntry(segments.slice(0, index + 1).join('/'), isFolder);
    });
  }

  return { isSkippedEntry, isLeftOut };
}

/**
 * Finds out what a folder entry is, following a link.
 * @param {fs.Dirent} entry
 * @param {string} absolutePath
 * @returns {{ isFolder: boolean, isFile: boolean }}
 * @throws {Error} When the entry is a link to something that does not exist.
 */
function classifyEntry(entry, absolutePath) {
  if (!entry.isSymbolicLink()) return { isFolder: entry.isDirectory(), isFile: entry.isFile() };
  try {
    const stats = fs.statSync(absolutePath);
    return { isFolder: stats.isDirectory(), isFile: stats.isFile() };
  } catch (error) {
    throw new Error(`${absolutePath} is a link that cannot be followed (${error.code}). Remove it, or leave it out with --exclude.`);
  }
}

/**
 * Lists every file under a folder. Links are followed; a link back to a folder that is being walked is not entered.
 * @param {string} rootFolder - Absolute path.
 * @param {(relativePath: string, isFolder: boolean) => boolean} [isSkipped] - Leaves out a file, or a folder with everything in it.
 * @returns {string[]} Paths relative to `rootFolder` with '/' separators, in ordinal order.
 */
function listFolderFiles(rootFolder, isSkipped = () => false) {
  /** @type {string[]} */
  const files = [];

  /**
   * @param {string} relativeFolder - '' for the root, else a path ending in '/'.
   * @param {string[]} openFolders - The real paths of this folder and those above it.
   */
  function walkFolder(relativeFolder, openFolders) {
    const absoluteFolder = path.join(rootFolder, relativeFolder);
    for (const entry of fs.readdirSync(absoluteFolder, { withFileTypes: true })) {
      const relativePath = relativeFolder + entry.name;
      // A link is tested as a file first, so an excluded broken link is never followed.
      if (isSkipped(relativePath, entry.isDirectory())) continue;
      const absolutePath = path.join(absoluteFolder, entry.name);
      const { isFolder, isFile } = classifyEntry(entry, absolutePath);
      if (isFile) files.push(relativePath);
      if (!isFolder || isSkipped(relativePath, true)) continue;
      const realFolder = fs.realpathSync(absolutePath);
      if (!openFolders.includes(realFolder)) walkFolder(`${relativePath}/`, [...openFolders, realFolder]);
    }
  }

  walkFolder('', [fs.realpathSync(rootFolder)]);
  return files.sort(compareOrdinal);
}

/**
 * The upload group of a file (FR21).
 * @param {string} relativePath
 * @returns {'content'|'page'|'manifest'}
 */
function uploadGroupOf(relativePath) {
  if (MANIFEST_NAMES.has(path.posix.basename(relativePath))) return 'manifest';
  return PAGE_EXTENSIONS.has(path.posix.extname(relativePath).toLowerCase()) ? 'page' : 'content';
}

/**
 * Lists every file of a deploy, ready for the upload plan. A manifest held in memory takes the place of the one on disk.
 * Hashes come from `stamps`, so only changed files are read. Nothing is written.
 * @param {Pick<ResolvedDeploy, 'sourceFolder'|'excludePatterns'>} resolvedDeploy
 * @param {FileStamps} stamps - The stamps of the same source folder.
 * @param {{ relativePath: string, contents: Buffer|null }[]} [manifests] - `prepareManifests(…).manifests`; leave out for `--no-manifest`.
 * @returns {Promise<DeployFile[]>} In ordinal order of `relativePath`.
 * @throws {Error} When no file is left to deploy, or a file cannot be read.
 */
async function collectDeployFiles(resolvedDeploy, stamps, manifests = []) {
  const { sourceFolder, excludePatterns } = resolvedDeploy;
  /** @type {Map<string, Buffer>} */
  const contentsByPath = new Map();
  for (const manifest of manifests) {
    if (manifest.contents !== null) contentsByPath.set(manifest.relativePath, manifest.contents);
  }
  const { isSkippedEntry } = createUploadFilter(excludePatterns);
  const diskPaths = listFolderFiles(sourceFolder, isSkippedEntry).filter((relativePath) => !contentsByPath.has(relativePath));
  if (diskPaths.length === 0 && contentsByPath.size === 0) {
    throw new Error(`There is nothing to deploy in ${sourceFolder}: it is empty, or every file in it is left out.`);
  }

  const absolutePaths = diskPaths.map((relativePath) => path.join(sourceFolder, relativePath));
  const fileStamps = await stamps.readFiles(absolutePaths);
  const diskFiles = diskPaths.map((relativePath, index) => ({
    relativePath,
    absolutePath: absolutePaths[index],
    contents: null,
    sizeBytes: fileStamps[index].sizeBytes,
    md5Hash: fileStamps[index].md5Hash,
    ...describeUploadType(relativePath),
    group: uploadGroupOf(relativePath),
  }));
  const memoryFiles = [...contentsByPath].map(([relativePath, contents]) => ({
    relativePath,
    absolutePath: null,
    contents,
    sizeBytes: contents.length,
    md5Hash: crypto.createHash('md5').update(contents).digest('hex'),
    ...describeUploadType(relativePath),
    group: uploadGroupOf(relativePath),
  }));
  return [...diskFiles, ...memoryFiles].sort((first, second) => compareOrdinal(first.relativePath, second.relativePath));
}

module.exports = {
  CONTENT_MANIFEST_NAME,
  SHELL_MANIFEST_NAME,
  TEMPORARY_SUFFIX,
  collectDeployFiles,
  compareOrdinal,
  createUploadFilter,
  listFolderFiles,
  toRelativePath,
};
