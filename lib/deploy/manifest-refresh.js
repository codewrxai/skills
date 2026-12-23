'use strict';

const fs = require('fs');
const path = require('path');
const {
  EXTRAS_GROUP_ID,
  buildContentManifest,
  buildShellManifest,
  compareManifests,
  computeManifestVersion,
  parseManifest,
  serializeManifest,
} = require('./content-manifest');
const { CONTENT_MANIFEST_NAME, SHELL_MANIFEST_NAME, TEMPORARY_SUFFIX, createUploadFilter, toRelativePath } = require('./source-files');
const { readManifestGroups } = require('./unity-project');

/** @typedef {import('./types').ResolvedDeploy} ResolvedDeploy */
/** @typedef {import('./types').UnityProject} UnityProject */
/** @typedef {import('./file-stamps').FileStamps} FileStamps */
/** @typedef {import('./content-manifest').ContentManifest} ContentManifest */
/** @typedef {import('./content-manifest').ManifestDifferences} ManifestDifferences */

/** The scenes folder of an export outside a Unity project. */
const DEFAULT_SCENES_FOLDER_NAME = 'scenes';

/** The page a failed navigation is answered with, when the shell manifest on disk names none. */
const DEFAULT_NAVIGATION_FALLBACK = 'index.html';

/** How many file names a warning spells out. */
const MAXIMUM_NAMES_IN_WARNING = 5;

/**
 * One manifest of a deploy.
 * @typedef {object} PreparedManifest
 * @property {'content'|'shell'} kind
 * @property {'current'|'rebuilt'|'created'|'none'} state - `none` when the folder has no manifest and gets none.
 * @property {string} relativePath - Path inside the source folder, with '/' separators.
 * @property {string} absolutePath
 * @property {string|null} listedVersion - The version stated on disk; null when there is no readable manifest.
 * @property {string|null} version - The version the folder has now; null when `state` is `none`.
 * @property {ManifestDifferences|null} differences - Set when `state` is `rebuilt` and the manifest on disk was readable.
 * @property {Buffer|null} contents - The new manifest; null when the one on disk is kept.
 */

/**
 * @param {string} folder
 * @param {string} candidate
 * @returns {boolean} True when `candidate` is `folder` or below it.
 */
function isSameOrInside(folder, candidate) {
  const relativePath = path.relative(folder, candidate);
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

/**
 * @param {ResolvedDeploy} resolvedDeploy
 * @returns {UnityProject|null} The Unity project the source folder belongs to; null when it only happens to be the current one.
 */
function findOwningProject({ sourceFolder, unityProject }) {
  if (!unityProject) return null;
  const isOwned = isSameOrInside(unityProject.rootFolder, sourceFolder) || isSameOrInside(unityProject.exportFolder, sourceFolder);
  return isOwned ? unityProject : null;
}

/**
 * Reads the manifest on disk.
 * @param {string} manifestPath
 * @returns {{ exists: boolean, manifest: ContentManifest|null }} `manifest` is null when the file is missing or not a usable manifest.
 */
function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return { exists: false, manifest: null };
  return { exists: true, manifest: parseManifest(fs.readFileSync(manifestPath, 'utf8')) };
}

/**
 * Finds the folder whose content manifest is used: the source folder when it holds one, else its scenes folder, else the
 * source folder itself (it is then a scenes folder without a manifest).
 * @param {string} sourceFolder
 * @param {string} scenesFolderName
 * @returns {string} Absolute path.
 */
function findContentFolder(sourceFolder, scenesFolderName) {
  if (fs.existsSync(path.join(sourceFolder, CONTENT_MANIFEST_NAME))) return sourceFolder;
  const scenesFolder = path.join(sourceFolder, scenesFolderName);
  return fs.existsSync(scenesFolder) ? scenesFolder : sourceFolder;
}

/**
 * Chooses the groups and extra files of a content manifest (FR30): the project's `assets.json`, else the manifest on disk,
 * else every scene at the top of the folder.
 * @param {UnityProject|null} owningProject
 * @param {ContentManifest|null} listedManifest
 * @returns {{ groupNames: string[]|null, includePaths: string[] }}
 */
function chooseGroups(owningProject, listedManifest) {
  const projectGroups = owningProject ? readManifestGroups(owningProject) : null;
  if (projectGroups) return projectGroups;
  if (!listedManifest) return { groupNames: null, includePaths: [] };
  /** @type {string[]} */
  const groupNames = [];
  /** @type {string[]} */
  let includePaths = [];
  for (const [groupId, group] of listedManifest.groups) {
    if (groupId === EXTRAS_GROUP_ID && !group.scene) includePaths = group.files;
    else groupNames.push(group.scene || groupId);
  }
  return { groupNames, includePaths };
}

/**
 * Shortens a list of names for a warning.
 * @param {string[]} names
 * @returns {string}
 */
function summarizeNames(names) {
  const shownNames = names.slice(0, MAXIMUM_NAMES_IN_WARNING).join(', ');
  const hiddenCount = names.length - MAXIMUM_NAMES_IN_WARNING;
  return hiddenCount > 0 ? `${shownNames} and ${hiddenCount} more` : shownNames;
}

/**
 * Decides whether the manifest on disk can stay. It can only when its stated version, the version of its own lists and the
 * version of the folder are all the same.
 * @param {object} options
 * @param {'content'|'shell'} options.kind
 * @param {string} options.sourceFolder
 * @param {string} options.manifestPath
 * @param {{ exists: boolean, manifest: ContentManifest|null }} options.onDisk
 * @param {ContentManifest} options.current - Built from the folder now.
 * @param {FileStamps} options.stamps
 * @returns {Promise<PreparedManifest>}
 */
async function describeManifest({ kind, sourceFolder, manifestPath, onDisk, current, stamps }) {
  const listed = onDisk.manifest;
  const isCurrent = listed !== null && listed.version === current.version && computeManifestVersion(listed) === current.version;
  const prepared = {
    kind,
    relativePath: toRelativePath(sourceFolder, manifestPath),
    absolutePath: manifestPath,
    listedVersion: listed ? listed.version : null,
    version: current.version,
  };
  if (isCurrent) return { ...prepared, state: 'current', differences: null, contents: null };
  return {
    ...prepared,
    state: onDisk.exists ? 'rebuilt' : 'created',
    differences: listed ? await compareManifests(path.dirname(manifestPath), listed, current, stamps) : null,
    contents: Buffer.from(serializeManifest(current), 'utf8'),
  };
}

/**
 * Builds the content manifest of a deploy in memory.
 * @param {ResolvedDeploy} resolvedDeploy
 * @param {FileStamps} stamps
 * @param {boolean} createMissing - Also create a missing manifest outside a Unity project.
 * @returns {Promise<{ manifest: PreparedManifest, warnings: string[] }>}
 */
async function prepareContentManifest(resolvedDeploy, stamps, createMissing) {
  const { sourceFolder, unityProject, excludePatterns } = resolvedDeploy;
  const scenesFolderName = unityProject ? unityProject.scenesFolderName : DEFAULT_SCENES_FOLDER_NAME;
  const contentFolder = findContentFolder(sourceFolder, scenesFolderName);
  const manifestPath = path.join(contentFolder, CONTENT_MANIFEST_NAME);
  const relativePath = toRelativePath(sourceFolder, manifestPath);
  /** @type {PreparedManifest} */
  const noManifest = {
    kind: 'content', state: 'none', relativePath, absolutePath: manifestPath, listedVersion: null, version: null, differences: null, contents: null,
  };
  const { isLeftOut } = createUploadFilter(excludePatterns);
  const owningProject = findOwningProject(resolvedDeploy);
  if (isLeftOut(relativePath)) return { manifest: noManifest, warnings: [] };
  const onDisk = readManifest(manifestPath);
  if (!onDisk.exists && !owningProject && !createMissing) return { manifest: noManifest, warnings: [] };

  const { groupNames, includePaths } = chooseGroups(owningProject, onDisk.manifest);
  const built = await buildContentManifest({ scenesFolder: contentFolder, groupNames, includePaths, stamps });
  // A folder without scenes in a Unity project, such as a separate web page, gets no empty manifest.
  if (!onDisk.exists && built.manifest.files.size === 0) return { manifest: noManifest, warnings: [] };

  const folderPrefix = relativePath.slice(0, -CONTENT_MANIFEST_NAME.length);
  const leftOutFiles = [...built.manifest.files.keys()].filter((filePath) => isLeftOut(folderPrefix + filePath));
  const warnings = [];
  if (built.missingGroups.length > 0) warnings.push(`${relativePath}: no scene file for ${summarizeNames(built.missingGroups)}, so it has no group.`);
  if (built.missingIncludes.length > 0) warnings.push(`${relativePath}: extra files not found: ${summarizeNames(built.missingIncludes)}.`);
  if (leftOutFiles.length > 0) warnings.push(`${relativePath} lists files that are not uploaded: ${summarizeNames(leftOutFiles)}.`);
  const manifest = await describeManifest({ kind: 'content', sourceFolder, manifestPath, onDisk, current: built.manifest, stamps });
  return { manifest, warnings };
}

/**
 * Rebuilds the app-shell manifest of a deploy in memory. It is only ever refreshed, never created.
 * @param {ResolvedDeploy} resolvedDeploy
 * @param {FileStamps} stamps
 * @returns {Promise<PreparedManifest|null>} Null when the source folder has none, or it is left out.
 */
async function prepareShellManifest({ sourceFolder, unityProject, excludePatterns }, stamps) {
  const manifestPath = path.join(sourceFolder, SHELL_MANIFEST_NAME);
  const { isLeftOut, isSkippedEntry } = createUploadFilter(excludePatterns);
  if (isLeftOut(SHELL_MANIFEST_NAME)) return null;
  const onDisk = readManifest(manifestPath);
  if (!onDisk.exists) return null;
  const current = await buildShellManifest({
    rootFolder: sourceFolder,
    scenesFolderName: unityProject ? unityProject.scenesFolderName : DEFAULT_SCENES_FOLDER_NAME,
    navigationFallback: onDisk.manifest?.navigationFallback || DEFAULT_NAVIGATION_FALLBACK,
    isSkippedEntry,
    stamps,
  });
  return describeManifest({ kind: 'shell', sourceFolder, manifestPath, onDisk, current, stamps });
}

/**
 * Runs one manifest build and says what to do when it fails (FR31).
 * @template Result
 * @param {string} manifestName
 * @param {() => Promise<Result>} build
 * @returns {Promise<Result>}
 */
async function explainFailure(manifestName, build) {
  try {
    return await build();
  } catch (error) {
    throw new Error(`${manifestName} could not be built: ${error.message}\nExport the scene again, or use --no-manifest to deploy the files as they are.`);
  }
}

/**
 * Checks the manifests of a source folder and builds the ones that are stale or missing, in memory (FR28-FR31). Writes
 * nothing. The content manifest is always in the result; the shell manifest only when the source folder has one.
 * @param {Pick<ResolvedDeploy, 'sourceFolder'|'unityProject'|'excludePatterns'>} resolvedDeploy
 * @param {FileStamps} stamps - The stamps of the same source folder.
 * @param {{ createMissing?: boolean }} [options] - `createMissing` creates a content manifest outside a Unity project too.
 * @returns {Promise<{ manifests: PreparedManifest[], warnings: string[] }>}
 * @throws {Error} When a manifest cannot be built; the message is ready to show.
 */
async function prepareManifests(resolvedDeploy, stamps, { createMissing = false } = {}) {
  const content = await explainFailure(CONTENT_MANIFEST_NAME, () => prepareContentManifest(resolvedDeploy, stamps, createMissing));
  const shellManifest = await explainFailure(SHELL_MANIFEST_NAME, () => prepareShellManifest(resolvedDeploy, stamps));
  return { manifests: shellManifest ? [content.manifest, shellManifest] : [content.manifest], warnings: content.warnings };
}

/**
 * Writes the rebuilt and created manifests to disk. Each goes to a temporary file first, so a reader never sees half of one.
 * @param {PreparedManifest[]} manifests - From {@link prepareManifests}.
 * @returns {string[]} The absolute paths written.
 */
function writeManifests(manifests) {
  const newManifests = manifests.filter((manifest) => manifest.contents !== null);
  for (const { absolutePath, contents } of newManifests) {
    const temporaryPath = absolutePath + TEMPORARY_SUFFIX;
    fs.writeFileSync(temporaryPath, contents);
    fs.renameSync(temporaryPath, absolutePath);
  }
  return newManifests.map((manifest) => manifest.absolutePath);
}

module.exports = { prepareManifests, writeManifests };
