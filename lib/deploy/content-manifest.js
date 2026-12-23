'use strict';

/*
 * The exporter's manifest rules in Node: a port of ContentManifestBuilder.cs and of the shell rules in
 * ContentManifestExport.cs. The same folder and groups must give the same files, groups and version as in Unity, so a
 * change here is only right when the exporter changes too.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { isGzipEncoded, manifestMediaType } = require('./media-types');
const { CONTENT_MANIFEST_NAME, SHELL_MANIFEST_NAME, compareOrdinal, listFolderFiles, toRelativePath } = require('./source-files');

/** @typedef {import('./file-stamps').FileStamps} FileStamps */

/** The manifest format written and understood here. */
const MANIFEST_FORMAT = 1;

/** The manifest's "generator" text. Not part of the version. */
const GENERATOR = 'codewrx deploy';

/** The group id of files listed by an include path instead of a scene. */
const EXTRAS_GROUP_ID = 'extras';

/** The group id of a shell manifest's one group. */
const SHELL_GROUP_ID = 'shell';

/** Scene file endings in twin order: the first that exists is a group's scene file. */
const SCENE_FILE_SUFFIXES = ['.gz.gltf', '.gz.glb', '.gltf', '.glb'];

/** Lower-case names a manifest never lists. */
const UNLISTED_NAMES = new Set(['.ds_store', 'thumbs.db', CONTENT_MANIFEST_NAME]);

/** Lower-case endings a manifest never lists. */
const UNLISTED_ENDINGS = ['.meta', '.d.ts', '.manifest'];

/** Lower-case name starts the shell manifest never lists: server configuration and the toolkit's editor modules. */
const SHELL_UNLISTED_PREFIXES = ['web.config', 'toolkitmodule.'];

/** Lower-case endings the shell manifest never lists: editor assemblies. */
const SHELL_UNLISTED_ENDINGS = ['.dll'];

/** GLB header: the byte where the JSON chunk's length (32-bit, little-endian) sits. */
const GLB_JSON_LENGTH_OFFSET = 12;

/** GLB header: the byte where the JSON chunk's data starts. */
const GLB_JSON_DATA_OFFSET = 20;

/** The most percent escapes one character takes in UTF-8. */
const MAXIMUM_ESCAPES_PER_CHARACTER = 4;

/** Characters of one percent escape, as in `%20`. */
const ESCAPE_LENGTH = 3;

/**
 * One listed file.
 * @typedef {object} ManifestFile
 * @property {number} size - Bytes on disk.
 * @property {number} contentSize - Bytes after the browser decodes them.
 * @property {string} hash - Lowercase hex SHA-256 of the decoded bytes.
 * @property {string} type - Media type.
 * @property {string} [encoding] - 'gzip' for `.gz.` files, else absent.
 */

/** @typedef {{ scene?: string, files: string[] }} ManifestGroup */

/**
 * A manifest in memory. Maps keep every file name safe as a key; {@link serializeManifest} writes the JSON.
 * @typedef {object} ContentManifest
 * @property {string} version - Lowercase hex SHA-256 of the lists; see {@link computeManifestVersion}.
 * @property {string} [navigationFallback] - Shell manifests only: the page a failed navigation is answered with.
 * @property {Map<string, ManifestFile>} files - By path relative to the manifest's folder.
 * @property {Map<string, ManifestGroup>} groups - By group id.
 */

/**
 * How a folder differs from the manifest it holds. Every list is in ordinal order.
 * @typedef {object} ManifestDifferences
 * @property {string[]} changedFiles - Listed files whose hash or size on disk is different.
 * @property {string[]} missingFiles - Listed files that are not on disk.
 * @property {string[]} unlistedFiles - Files a scene or include needs that the manifest does not list.
 * @property {string[]} changedGroups - Group ids whose scene or files differ, or that only one side has.
 */

/**
 * @param {string} text - A file name or URL.
 * @returns {string} The text before any query or hash.
 */
function stripQueryAndHash(text) {
  const cutIndex = text.search(/[?#]/);
  return cutIndex < 0 ? text : text.slice(0, cutIndex);
}

/**
 * @param {string} filePath
 * @returns {boolean} True for a `.gltf` or `.glb` file, gzipped or not.
 */
function isSceneFile(filePath) {
  const lowerPath = filePath.toLowerCase();
  return SCENE_FILE_SUFFIXES.some((suffix) => lowerPath.endsWith(suffix));
}

/**
 * The group id of a scene: its file name in lower case without the scene ending.
 * @param {string} fileName - A scene name, file name or URL, e.g. `Racermario.gz.gltf?x=1`.
 * @returns {string} e.g. `racermario`.
 */
function groupIdFromSceneFile(fileName) {
  const lastSegment = stripQueryAndHash(fileName).split(/[\\/]/).pop().toLowerCase();
  const suffix = SCENE_FILE_SUFFIXES.find((ending) => lastSegment.endsWith(ending));
  return suffix ? lastSegment.slice(0, -suffix.length) : lastSegment;
}

/**
 * True for names no manifest lists: system clutter, Unity metadata, typings, build manifests and the content manifest.
 * @param {string} relativePath
 * @returns {boolean}
 */
function isNeverListed(relativePath) {
  const fileName = path.posix.basename(relativePath).toLowerCase();
  return UNLISTED_NAMES.has(fileName) || UNLISTED_ENDINGS.some((ending) => fileName.endsWith(ending));
}

/**
 * True for files the app shell leaves out besides {@link isNeverListed}.
 * @param {string} relativePath
 * @returns {boolean}
 */
function isUnlistedInShell(relativePath) {
  const fileName = path.posix.basename(relativePath).toLowerCase();
  return SHELL_UNLISTED_PREFIXES.some((prefix) => fileName.startsWith(prefix))
    || SHELL_UNLISTED_ENDINGS.some((ending) => fileName.endsWith(ending));
}

/**
 * @param {string} absolutePath
 * @returns {fs.Stats|null} Null when nothing is there, or when the system refuses the path (too long, a zero character).
 */
function statOrNull(absolutePath) {
  try {
    return fs.statSync(absolutePath);
  } catch {
    return null;
  }
}

/**
 * @param {string} folder - Absolute path without a trailing separator.
 * @param {string} absolutePath
 * @returns {boolean} True when the path is below the folder.
 */
function isInsideFolder(folder, absolutePath) {
  return absolutePath.startsWith(folder + path.sep);
}

/**
 * Decodes a run of percent escapes. Escapes that are not valid UTF-8 stay as they are, as in .NET, where
 * `decodeURIComponent` would throw.
 * @param {string} escapes - Only escapes, e.g. `%C3%A9`.
 * @returns {string}
 */
function decodeEscapes(escapes) {
  let decoded = '';
  let position = 0;
  while (position < escapes.length) {
    const character = decodeFirstCharacter(escapes.slice(position, position + ESCAPE_LENGTH * MAXIMUM_ESCAPES_PER_CHARACTER));
    decoded += character.text;
    position += character.length;
  }
  return decoded;
}

/**
 * Decodes the character a run of escapes starts with.
 * @param {string} escapes
 * @returns {{ text: string, length: number }} The character and how much text it took; the first escape itself when it is not valid.
 */
function decodeFirstCharacter(escapes) {
  for (let length = ESCAPE_LENGTH; length <= escapes.length; length += ESCAPE_LENGTH) {
    try {
      return { text: decodeURIComponent(escapes.slice(0, length)), length };
    } catch {
      // Not a whole character yet; try one escape more.
    }
  }
  return { text: escapes.slice(0, ESCAPE_LENGTH), length: ESCAPE_LENGTH };
}

/**
 * @param {string} text
 * @returns {boolean} True for `data:` addresses and full URLs, which never name an export file.
 */
function isExternalAddress(text) {
  return text.slice(0, 'data:'.length).toLowerCase() === 'data:' || text.includes('://');
}

/**
 * Turns a string from a scene into a relative file path (rule R2).
 * @param {string} reference
 * @returns {string|null} Null when the string cannot name a file.
 */
function normalizeReference(reference) {
  if (reference === '' || isExternalAddress(reference)) return null;
  const candidate = stripQueryAndHash(reference)
    .replace(/(?:%[0-9a-f]{2})+/gi, decodeEscapes)
    .replace(/\\/g, '/')
    .replace(/^(?:\.?\/)+/, '');
  if (candidate === '' || isExternalAddress(candidate)) return null;
  const lastSegment = candidate.slice(candidate.lastIndexOf('/') + 1);
  // A last segment of '.' names a folder; Node would drop it and find the file before it.
  return lastSegment.includes('.') && lastSegment !== '.' ? candidate : null;
}

/**
 * Finds the file a scene string names: next to the scene first, then in the scenes folder.
 * @param {string} scenesFolder
 * @param {string} sceneFolder - The absolute folder of the scene file.
 * @param {string} reference - The raw string.
 * @returns {string|null} The path relative to the scenes folder, or null when it names no listable file.
 */
function resolveReference(scenesFolder, sceneFolder, reference) {
  const candidate = normalizeReference(reference);
  if (candidate === null) return null;
  for (const baseFolder of new Set([sceneFolder, scenesFolder])) {
    const absolutePath = path.resolve(baseFolder, candidate);
    const stats = isInsideFolder(scenesFolder, absolutePath) ? statOrNull(absolutePath) : null;
    if (stats === null || stats.isDirectory()) continue;
    const relativePath = toRelativePath(scenesFolder, absolutePath);
    return isNeverListed(relativePath) ? null : relativePath;
  }
  return null;
}

/**
 * Replaces the bare NaN and Infinity values Unity can write, which the exporter's JSON reader accepts, with null.
 * Text inside strings is kept.
 * @param {string} jsonText
 * @returns {string}
 */
function replaceNonFiniteNumbers(jsonText) {
  const pieces = [];
  let position = 0;
  while (position < jsonText.length) {
    const quoteIndex = jsonText.indexOf('"', position);
    const stringStart = quoteIndex < 0 ? jsonText.length : quoteIndex;
    pieces.push(jsonText.slice(position, stringStart).replace(/-?\bInfinity\b|\bNaN\b/g, 'null'));
    position = endOfJsonString(jsonText, stringStart);
    pieces.push(jsonText.slice(stringStart, position));
  }
  return pieces.join('');
}

/**
 * @param {string} jsonText
 * @param {number} stringStart - The index of the opening quote.
 * @returns {number} The index just after the closing quote, or the end of the text.
 */
function endOfJsonString(jsonText, stringStart) {
  let position = stringStart + 1;
  while (position < jsonText.length && jsonText[position] !== '"') {
    position += jsonText[position] === '\\' ? 2 : 1;
  }
  return Math.min(position + 1, jsonText.length);
}

/**
 * @param {string} jsonText
 * @returns {any} The parsed JSON.
 */
function parseSceneText(jsonText) {
  try {
    return JSON.parse(jsonText);
  } catch {
    return JSON.parse(replaceNonFiniteNumbers(jsonText));
  }
}

/**
 * Reads a scene's JSON: gunzips a `.gz.` file and takes the JSON chunk of a `.glb`.
 * @param {string} absolutePath
 * @returns {any}
 * @throws {Error} When the file is not gzip data, not a GLB, or not JSON.
 */
function readSceneJson(absolutePath) {
  let sceneBytes = fs.readFileSync(absolutePath);
  if (isGzipEncoded(path.basename(absolutePath)) && sceneBytes.length > 0) {
    try {
      sceneBytes = zlib.gunzipSync(sceneBytes);
    } catch {
      throw new Error(`Not gzip data: ${absolutePath}`);
    }
  }
  if (absolutePath.toLowerCase().endsWith('.glb')) {
    if (sceneBytes.length < GLB_JSON_DATA_OFFSET) throw new Error(`Not a GLB file: ${absolutePath}`);
    const jsonLength = sceneBytes.readUInt32LE(GLB_JSON_LENGTH_OFFSET);
    sceneBytes = sceneBytes.subarray(GLB_JSON_DATA_OFFSET, GLB_JSON_DATA_OFFSET + jsonLength);
  }
  try {
    return parseSceneText(sceneBytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Scene JSON cannot be read: ${absolutePath} (${error.message})`);
  }
}

/**
 * Collects every string that may name a file: each string value anywhere in the JSON (rules R1 and R2), and each
 * `basename` joined with its `extensions` (rule R3).
 * @param {any} sceneJson
 * @returns {Set<string>}
 */
function collectReferences(sceneJson) {
  /** @type {Set<string>} */
  const references = new Set();
  const pendingValues = [sceneJson];
  while (pendingValues.length > 0) {
    const value = pendingValues.pop();
    if (typeof value === 'string') references.add(value);
    if (value === null || typeof value !== 'object') continue;
    if (typeof value.basename === 'string' && Array.isArray(value.extensions)) {
      const extensions = value.extensions.filter((extension) => typeof extension === 'string');
      for (const extension of extensions) references.add(value.basename + extension);
    }
    for (const child of Object.values(value)) pendingValues.push(child);
  }
  return references;
}

/**
 * Lists a scene file and every file its load requests, through the scenes it names as well (rule R4).
 * @param {string} scenesFolder
 * @param {string} sceneFile - Relative to the scenes folder.
 * @returns {string[]} In ordinal order.
 */
function listSceneGroupFiles(scenesFolder, sceneFile) {
  const groupFiles = new Set([sceneFile]);
  const pendingScenes = [sceneFile];
  while (pendingScenes.length > 0) {
    const absoluteScene = path.join(scenesFolder, pendingScenes.pop());
    for (const reference of collectReferences(readSceneJson(absoluteScene))) {
      const relativePath = resolveReference(scenesFolder, path.dirname(absoluteScene), reference);
      if (relativePath === null || groupFiles.has(relativePath)) continue;
      groupFiles.add(relativePath);
      if (isSceneFile(relativePath)) pendingScenes.push(relativePath);
    }
  }
  return [...groupFiles].sort(compareOrdinal);
}

/**
 * Finds the scene file of a group at the top of the scenes folder.
 * @param {string[]} topLevelNames - File names in ordinal order.
 * @param {string} groupId - Lower case.
 * @returns {string|null} The name as on disk.
 */
function findGroupSceneFile(topLevelNames, groupId) {
  for (const suffix of SCENE_FILE_SUFFIXES) {
    const sceneFile = topLevelNames.find((name) => name.toLowerCase() === groupId + suffix);
    if (sceneFile !== undefined) return sceneFile;
  }
  return null;
}

/**
 * Finds the scene of every group. When none of the names has one (a prefab exported to its own folder), or no names are
 * given, every scene at the top of the folder is a group.
 * @param {string} scenesFolder
 * @param {string[]|null} groupNames
 * @returns {{ sceneByGroupId: Map<string, string>, missingGroups: string[] }}
 */
function findGroupScenes(scenesFolder, groupNames) {
  const topLevelNames = fs.readdirSync(scenesFolder)
    .filter((name) => statOrNull(path.join(scenesFolder, name))?.isFile())
    .sort(compareOrdinal);

  /** @param {string[]} names */
  function findScenes(names) {
    /** @type {Map<string, string>} */
    const sceneByGroupId = new Map();
    /** @type {string[]} */
    const missingGroups = [];
    for (const name of names) {
      const groupId = groupIdFromSceneFile(name);
      const sceneFile = findGroupSceneFile(topLevelNames, groupId);
      if (sceneFile === null) missingGroups.push(name);
      else sceneByGroupId.set(groupId, sceneFile);
    }
    return { sceneByGroupId, missingGroups };
  }

  const namedScenes = findScenes(groupNames || []);
  if (namedScenes.sceneByGroupId.size > 0) return namedScenes;
  return findScenes(topLevelNames.filter(isSceneFile));
}

/**
 * Lists the files of the include paths; a folder stands for every listable file in it.
 * @param {string} scenesFolder
 * @param {string[]} includePaths - Relative to the scenes folder.
 * @returns {{ includedFiles: string[], missingIncludes: string[] }} Files in ordinal order, and the paths that do not exist.
 */
function listIncludedFiles(scenesFolder, includePaths) {
  /** @type {Set<string>} */
  const includedFiles = new Set();
  /** @type {string[]} */
  const missingIncludes = [];
  for (const includePath of includePaths) {
    const absolutePath = path.resolve(scenesFolder, includePath.replace(/\\/g, '/').replace(/^\/+/, ''));
    const stats = isInsideFolder(scenesFolder, absolutePath) ? statOrNull(absolutePath) : null;
    if (stats === null) {
      missingIncludes.push(includePath);
      continue;
    }
    const relativePath = toRelativePath(scenesFolder, absolutePath);
    const files = stats.isDirectory()
      ? listFolderFiles(absolutePath).map((folderFile) => `${relativePath}/${folderFile}`)
      : [relativePath];
    for (const file of files.filter((candidate) => !isNeverListed(candidate))) includedFiles.add(file);
  }
  return { includedFiles: [...includedFiles].sort(compareOrdinal), missingIncludes };
}

/**
 * Computes a manifest's version: SHA-256 of its files (path, hash, size), its groups (id, file) and its navigation
 * fallback, in ordinal order.
 * @param {Pick<ContentManifest, 'files'|'groups'|'navigationFallback'>} manifest
 * @returns {string} 64 lowercase hex characters.
 */
function computeManifestVersion(manifest) {
  const versionHash = crypto.createHash('sha256');
  for (const filePath of [...manifest.files.keys()].sort(compareOrdinal)) {
    const file = manifest.files.get(filePath);
    versionHash.update(`F\t${filePath}\t${file.hash}\t${file.size}\n`);
  }
  for (const groupId of [...manifest.groups.keys()].sort(compareOrdinal)) {
    const groupFiles = [...manifest.groups.get(groupId).files].sort(compareOrdinal);
    for (const filePath of groupFiles) versionHash.update(`G\t${groupId}\t${filePath}\n`);
  }
  versionHash.update(`N\t${manifest.navigationFallback || ''}\n`);
  return versionHash.digest('hex');
}

/**
 * Hashes every file the groups list and completes the manifest.
 * @param {string} rootFolder - The folder the listed paths are relative to.
 * @param {Map<string, ManifestGroup>} groups
 * @param {string|undefined} navigationFallback
 * @param {FileStamps} stamps
 * @returns {Promise<ContentManifest>}
 */
async function completeManifest(rootFolder, groups, navigationFallback, stamps) {
  const listedPaths = [...new Set([...groups.values()].flatMap((group) => group.files))].sort(compareOrdinal);
  const absolutePaths = listedPaths.map((filePath) => path.join(rootFolder, filePath));
  const fileStamps = await stamps.readFiles(absolutePaths, { contentHash: true });
  /** @type {Map<string, ManifestFile>} */
  const files = new Map();
  listedPaths.forEach((filePath, index) => {
    const { sizeBytes, contentSizeBytes, contentHash } = fileStamps[index];
    const file = { size: sizeBytes, contentSize: contentSizeBytes, hash: contentHash, type: manifestMediaType(filePath) };
    files.set(filePath, isGzipEncoded(filePath) ? { ...file, encoding: 'gzip' } : file);
  });
  const lists = { navigationFallback, files, groups };
  return { version: computeManifestVersion(lists), ...lists };
}

/**
 * Builds the content manifest of a scenes folder. Writes nothing.
 * @param {object} options
 * @param {string} options.scenesFolder - Absolute path, inside the stamps' source folder.
 * @param {string[]|null} options.groupNames - Scene names or file names; null for every scene at the top of the folder.
 * @param {string[]} options.includePaths - Extra files and folders for the `extras` group.
 * @param {FileStamps} options.stamps
 * @returns {Promise<{ manifest: ContentManifest, missingGroups: string[], missingIncludes: string[] }>}
 * @throws {Error} When a scene cannot be read or a `.gz.` file is not gzip data.
 */
async function buildContentManifest({ scenesFolder, groupNames, includePaths, stamps }) {
  const { sceneByGroupId, missingGroups } = findGroupScenes(scenesFolder, groupNames);
  /** @type {Map<string, ManifestGroup>} */
  const groups = new Map();
  for (const [groupId, scene] of sceneByGroupId) {
    groups.set(groupId, { scene, files: listSceneGroupFiles(scenesFolder, scene) });
  }
  const { includedFiles, missingIncludes } = listIncludedFiles(scenesFolder, includePaths);
  if (includedFiles.length > 0) groups.set(EXTRAS_GROUP_ID, { files: includedFiles });
  const manifest = await completeManifest(scenesFolder, groups, undefined, stamps);
  return { manifest, missingGroups, missingIncludes };
}

/**
 * Builds the app-shell manifest of a web app: every file outside the scenes folder, in one group. Writes nothing.
 * @param {object} options
 * @param {string} options.rootFolder - Absolute path of the web app.
 * @param {string} options.scenesFolderName - The top folder to leave out, in any letter case.
 * @param {string} options.navigationFallback - The page a failed navigation is answered with.
 * @param {(relativePath: string, isFolder: boolean) => boolean} options.isSkippedEntry - Files and folders that are never uploaded.
 * @param {FileStamps} options.stamps
 * @returns {Promise<ContentManifest>}
 */
function buildShellManifest({ rootFolder, scenesFolderName, navigationFallback, isSkippedEntry, stamps }) {
  const lowerScenesFolder = scenesFolderName.toLowerCase();
  const rootFiles = listFolderFiles(rootFolder, (relativePath, isFolder) => {
    return (isFolder && relativePath.toLowerCase() === lowerScenesFolder) || isSkippedEntry(relativePath, isFolder);
  });
  const files = rootFiles.filter((relativePath) => {
    return relativePath !== SHELL_MANIFEST_NAME && !isNeverListed(relativePath) && !isUnlistedInShell(relativePath);
  });
  return completeManifest(rootFolder, new Map([[SHELL_GROUP_ID, { files }]]), navigationFallback, stamps);
}

/**
 * Indents every line of a JSON text but the first.
 * @param {unknown} value
 * @param {string} indentation
 * @returns {string}
 */
function indentedJson(value, indentation) {
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${indentation}`);
}

/**
 * Writes a map as a JSON object in ordinal order. A plain object would put number-like names first.
 * @param {Map<string, object>} entries
 * @returns {string}
 */
function serializeMap(entries) {
  if (entries.size === 0) return '{}';
  const lines = [...entries.keys()].sort(compareOrdinal).map((name) => {
    return `    ${JSON.stringify(name)}: ${indentedJson(entries.get(name), '    ')}`;
  });
  return `{\n${lines.join(',\n')}\n  }`;
}

/**
 * Formats a manifest as the exporter does: indented by two, no line end at the end of the file.
 * @param {ContentManifest} manifest
 * @param {Date} [generatedAt]
 * @returns {string}
 */
function serializeManifest(manifest, generatedAt = new Date()) {
  const generated = `${generatedAt.toISOString().slice(0, 'yyyy-MM-ddTHH:mm:ss'.length)}Z`;
  const fields = [
    `  "format": ${MANIFEST_FORMAT}`,
    `  "version": ${JSON.stringify(manifest.version)}`,
    `  "generated": ${JSON.stringify(generated)}`,
    `  "generator": ${JSON.stringify(GENERATOR)}`,
  ];
  if (manifest.navigationFallback !== undefined) fields.push(`  "navigationFallback": ${JSON.stringify(manifest.navigationFallback)}`);
  fields.push(`  "files": ${serializeMap(manifest.files)}`, `  "groups": ${serializeMap(manifest.groups)}`);
  return `{\n${fields.join(',\n')}\n}`;
}

/**
 * @param {any} value
 * @returns {boolean} True for a JSON object (not an array or null).
 */
function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads a manifest from its JSON text.
 * @param {string} manifestText
 * @returns {ContentManifest|null} Null when the text is not a usable manifest.
 * @throws {Error} When the manifest has a format this version does not know, so a newer one is never replaced by an older one.
 */
function parseManifest(manifestText) {
  let json;
  try {
    json = JSON.parse(manifestText.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!isJsonObject(json)) return null;
  if (typeof json.format === 'number' && json.format !== MANIFEST_FORMAT) {
    throw new Error(`it has format ${json.format}, and this version of codewrx knows only format ${MANIFEST_FORMAT}; update codewrx`);
  }
  if (!isJsonObject(json.files) || !Object.values(json.files).every(isJsonObject)) return null;
  if (!isJsonObject(json.groups) || !Object.values(json.groups).every((group) => isJsonObject(group) && Array.isArray(group.files))) return null;
  return {
    version: String(json.version),
    navigationFallback: typeof json.navigationFallback === 'string' ? json.navigationFallback : undefined,
    files: new Map(Object.entries(json.files)),
    groups: new Map(Object.entries(json.groups)),
  };
}

/**
 * True when a file on disk still has the hash and size its manifest states.
 * @param {string} absolutePath
 * @param {ManifestFile} listedFile
 * @param {FileStamps} stamps
 * @returns {Promise<boolean>}
 */
async function matchesListedFile(absolutePath, listedFile, stamps) {
  if (fs.statSync(absolutePath).size !== listedFile.size) return false;
  try {
    const stamp = await stamps.readFile(absolutePath, { contentHash: true });
    return stamp.contentHash === listedFile.hash;
  } catch {
    // A listed file that can no longer be read or gunzipped is not the file that was listed.
    return false;
  }
}

/**
 * @param {ManifestGroup|undefined} first
 * @param {ManifestGroup|undefined} second
 * @returns {boolean} True when both exist and have the same scene and files, in any order.
 */
function areGroupsEqual(first, second) {
  if (first === undefined || second === undefined) return false;
  if ((first.scene || null) !== (second.scene || null)) return false;
  return JSON.stringify([...first.files].sort(compareOrdinal)) === JSON.stringify([...second.files].sort(compareOrdinal));
}

/**
 * Lists how a folder differs from the manifest it holds.
 * @param {string} folder - The manifest's folder.
 * @param {ContentManifest} listed - The manifest on disk.
 * @param {ContentManifest} current - A manifest built from the folder now.
 * @param {FileStamps} stamps
 * @returns {Promise<ManifestDifferences>}
 */
async function compareManifests(folder, listed, current, stamps) {
  /** @type {string[]} */
  const changedFiles = [];
  /** @type {string[]} */
  const missingFiles = [];
  for (const filePath of [...listed.files.keys()].sort(compareOrdinal)) {
    const absolutePath = path.join(folder, filePath);
    if (!statOrNull(absolutePath)?.isFile()) missingFiles.push(filePath);
    else if (!(await matchesListedFile(absolutePath, listed.files.get(filePath), stamps))) changedFiles.push(filePath);
  }
  const groupIds = [...new Set([...listed.groups.keys(), ...current.groups.keys()])].sort(compareOrdinal);
  return {
    changedFiles,
    missingFiles,
    unlistedFiles: [...current.files.keys()].filter((filePath) => !listed.files.has(filePath)),
    changedGroups: groupIds.filter((groupId) => !areGroupsEqual(listed.groups.get(groupId), current.groups.get(groupId))),
  };
}

module.exports = {
  EXTRAS_GROUP_ID,
  buildContentManifest,
  buildShellManifest,
  compareManifests,
  computeManifestVersion,
  groupIdFromSceneFile,
  parseManifest,
  serializeManifest,
};
