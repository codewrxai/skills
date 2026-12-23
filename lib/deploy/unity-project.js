'use strict';

const fs = require('fs');
const path = require('path');

const { UsageError } = require('./usage-error');

/** @typedef {import('./types').UnityProject} UnityProject */

/** The exporter's settings folder, relative to the Unity project. */
const CONFIG_FOLDER = path.join('Assets', '[Config]');
/** The exporter's export folder when `tsexport.txt` names no other. */
const DEFAULT_EXPORT_FOLDER_NAME = 'Export';
/** The scenes folder inside the export when `settings.json` names no other. */
const DEFAULT_SCENES_FOLDER_NAME = 'scenes';
/** `settings.json` DeployProjectType of a project that deploys its whole export, not only the scenes folder. */
const DEPLOY_WHOLE_EXPORT = 1;

/**
 * Reads a text file without its byte-order mark, which .NET tools write.
 * @param {string} filePath
 * @returns {string|null} The text; null when the file does not exist.
 */
function readTextFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Reads one of the exporter's JSON files.
 * @param {string} filePath
 * @returns {Record<string, any>|null} The object in the file; null when the file does not exist.
 * @throws {UsageError} When the file does not hold a JSON object.
 */
function readJsonObject(filePath) {
  const text = readTextFile(filePath);
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file's text, which could hold a password typed there by mistake.
    throw new UsageError(`${filePath} is not valid JSON. Fix the file, then run the command again.`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new UsageError(`${filePath} must hold a JSON object.`);
  }
  return value;
}

/**
 * True when the folder is the root of a Unity project.
 * @param {string} folder
 * @returns {boolean}
 */
function isUnityProjectRoot(folder) {
  return fs.existsSync(path.join(folder, 'Assets')) && fs.existsSync(path.join(folder, 'ProjectSettings', 'ProjectVersion.txt'));
}

/**
 * Finds the default export folder. It keeps the case it has on disk: projects use both `Export` and `export`, which
 * are one folder on macOS and Windows but two on Linux.
 * @param {string} rootFolder - The Unity project.
 * @returns {string} Absolute path; the folder may not exist yet.
 */
function defaultExportFolder(rootFolder) {
  const names = fs.readdirSync(rootFolder);
  const nameOnDisk = names.includes(DEFAULT_EXPORT_FOLDER_NAME)
    ? DEFAULT_EXPORT_FOLDER_NAME
    : names.find((name) => name.toLowerCase() === DEFAULT_EXPORT_FOLDER_NAME.toLowerCase());
  return path.join(rootFolder, nameOnDisk || DEFAULT_EXPORT_FOLDER_NAME);
}

/**
 * Finds the folder the exporter writes to: the first line of `tsexport.txt` when it is not blank, else the default.
 * @param {string} rootFolder - The Unity project.
 * @returns {string} Absolute path.
 */
function exportFolderOf(rootFolder) {
  const alternateFolderText = readTextFile(path.join(rootFolder, 'tsexport.txt')) || '';
  const alternateFolder = alternateFolderText.split(/\r?\n/)[0].trim();
  return alternateFolder ? path.resolve(rootFolder, alternateFolder) : defaultExportFolder(rootFolder);
}

/**
 * Finds the Unity project that contains a folder, with the exporter settings a deploy needs.
 * @param {string} startFolder - The folder to start from; its parents are searched too.
 * @returns {UnityProject|null} Null outside a Unity project.
 * @throws {UsageError} When the project's `settings.json` cannot be read as JSON.
 */
function findUnityProject(startFolder) {
  let folder = path.resolve(startFolder);
  while (!isUnityProjectRoot(folder)) {
    const parentFolder = path.dirname(folder);
    if (parentFolder === folder) return null;
    folder = parentFolder;
  }
  const settings = readJsonObject(path.join(folder, CONFIG_FOLDER, 'settings.json')) || {};
  const scenesFolderName = typeof settings.DefaultScenePath === 'string' ? settings.DefaultScenePath.trim() : '';
  return {
    rootFolder: folder,
    exportFolder: exportFolderOf(folder),
    scenesFolderName: scenesFolderName || DEFAULT_SCENES_FOLDER_NAME,
    deploysWholeExport: settings.BuildWebProject === true && settings.DeployProjectType === DEPLOY_WHOLE_EXPORT,
  };
}

/**
 * Collects the `fileName` of every entry of an `assets.json` list.
 * @param {unknown} entries - `levels` or `containers`; anything but a list gives no names.
 * @returns {string[]}
 */
function fileNamesOf(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry) => (entry && typeof entry === 'object' ? entry.fileName : null))
    .filter((fileName) => typeof fileName === 'string' && fileName !== '');
}

/**
 * Reads the content manifest's groups and extra files from the project's `assets.json`, as the exporter does
 * (`ApplyAssetsList` in ContentManifestExport.cs): levels first, then containers, in file order.
 * @param {UnityProject} unityProject
 * @returns {{ groupNames: string[], includePaths: string[] }|null} Null when the project has no `assets.json`.
 *   `groupNames` is empty when the file names no level or container; every top-level scene is then a group.
 * @throws {UsageError} When `assets.json` cannot be read as JSON.
 */
function readManifestGroups(unityProject) {
  const assets = readJsonObject(path.join(unityProject.rootFolder, CONFIG_FOLDER, 'assets.json'));
  if (!assets) return null;
  const includes = Array.isArray(assets.contentManifestInclude) ? assets.contentManifestInclude : [];
  return {
    groupNames: [...fileNamesOf(assets.levels), ...fileNamesOf(assets.containers)],
    includePaths: includes.filter((includePath) => typeof includePath === 'string' && includePath !== ''),
  };
}

module.exports = { CONFIG_FOLDER, findUnityProject, readManifestGroups, readJsonObject };
