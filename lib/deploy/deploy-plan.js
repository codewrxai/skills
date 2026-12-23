'use strict';

const { isSameHash, parseRecord } = require('./remote-record');

/** @typedef {import('./types').DeployFile} DeployFile */
/** @typedef {import('./types').DeployDestination} DeployDestination */

/**
 * Why a file is uploaded. `forced` is a file that could have been skipped.
 * @typedef {'new'|'changed'|'missing on server'|'changed on server'|'different size'|'forced'} UploadReason
 */

/**
 * What the server has before the deploy.
 * @typedef {object} RemoteState
 * @property {Map<string, string>} recordEntries - Hash by relative path, for the files still on the server as recorded.
 * @property {Set<string>} missingEntries - Recorded files that are no longer there.
 * @property {Set<string>} changedEntries - Recorded files that another program wrote after the record was saved.
 * @property {Map<string, number|null>} fileSizes - By relative path.
 * @property {number|null} extraFileCount - Files on the server that are not in the source folder; null when unknown.
 * @property {string[]} warnings
 */

/**
 * What a deploy will do.
 * @typedef {object} DeployPlan
 * @property {{ file: DeployFile, reason: UploadReason }[]} uploads
 * @property {DeployFile[]} skippedFiles
 * @property {number} uploadBytes
 * @property {number} skippedBytes
 * @property {number|null} extraFileCount
 * @property {Map<string, string>} recordEntries - The record the upload starts from: only entries that are true now.
 */

/** Characters no deployed file name has; a record that holds one was damaged. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Tells whether a path from the record may be looked up on the server: nothing that leaves the deployed folder.
 * @param {string} relativePath
 * @returns {boolean}
 */
function isPlainPath(relativePath) {
  const names = relativePath.split('/');
  return !CONTROL_CHARACTERS.test(relativePath) && !names.includes('') && !names.includes('.') && !names.includes('..');
}

/**
 * Reads the record and the files on the server. Changes nothing there.
 * @param {DeployDestination} destination - Connected.
 * @param {DeployFile[]} files - Every file of the source folder.
 * @returns {Promise<RemoteState>}
 * @throws {Error} When the server refuses to be read; a missing record is not an error.
 */
async function readRemoteState(destination, files) {
  const { entries, warning } = parseRecord(await destination.readRecord(), destination.recordKeyPrefix);
  const localPaths = files.map((file) => file.relativePath);
  const localListing = await destination.listFiles(localPaths);
  const { fileSizes, extraFileCount } = localListing;

  // FTP reports only the files it is asked about, and the record may list files of another export in the same folder (P10).
  const knownPaths = new Set([...localPaths, ...fileSizes.keys()]);
  const unconfirmedPaths = [...entries.keys()].filter((recordPath) => !knownPaths.has(recordPath) && isPlainPath(recordPath));
  const otherListing = unconfirmedPaths.length > 0 ? await destination.listFiles(unconfirmedPaths) : { fileSizes: new Map() };

  const changedPaths = new Set([...(localListing.changedPaths ?? []), ...(otherListing.changedPaths ?? [])]);
  const isOnServer = (relativePath) => fileSizes.has(relativePath) || otherListing.fileSizes.has(relativePath);
  const recordedPaths = [...entries.keys()];
  return {
    // Entries of changed files must go for good: the next record is newer than those files and would vouch for them.
    recordEntries: new Map([...entries].filter(([relativePath]) => isOnServer(relativePath) && !changedPaths.has(relativePath))),
    missingEntries: new Set(recordedPaths.filter((relativePath) => !isOnServer(relativePath))),
    changedEntries: new Set(recordedPaths.filter((relativePath) => isOnServer(relativePath) && changedPaths.has(relativePath))),
    fileSizes,
    extraFileCount,
    warnings: warning ? [warning] : [],
  };
}

/**
 * Applies the skip rule (FR13) to one file.
 * @param {DeployFile} file
 * @param {RemoteState} remoteState
 * @param {boolean} comparesSize - `DeployDestination.comparesSize`.
 * @returns {UploadReason|null} Null when the server already has exactly this file.
 */
function findUploadReason(file, { recordEntries, missingEntries, changedEntries, fileSizes }, comparesSize) {
  const { relativePath } = file;
  if (missingEntries.has(relativePath)) return 'missing on server';
  if (changedEntries.has(relativePath)) return 'changed on server';
  const recordedHash = recordEntries.get(relativePath);
  if (recordedHash === undefined) return 'new';
  if (!isSameHash(recordedHash, file.md5Hash)) return 'changed';
  if (comparesSize && fileSizes.get(relativePath) !== file.sizeBytes) return 'different size';
  return null;
}

/**
 * @param {DeployFile[]} files
 * @returns {number} Their size together, in bytes.
 */
function totalBytes(files) {
  return files.reduce((sum, file) => sum + file.sizeBytes, 0);
}

/**
 * Decides which files are uploaded and which are skipped.
 * @param {object} options
 * @param {DeployFile[]} options.files
 * @param {RemoteState} options.remoteState
 * @param {boolean} options.comparesSize
 * @param {boolean} [options.force] - Upload every file.
 * @returns {DeployPlan}
 */
function createDeployPlan({ files, remoteState, comparesSize, force = false }) {
  /** @type {DeployPlan['uploads']} */
  const uploads = [];
  const skippedFiles = [];
  const recordEntries = new Map(remoteState.recordEntries);
  for (const file of files) {
    const reason = findUploadReason(file, remoteState, comparesSize);
    // The size proves that this entry describes other content. The exporter compares no sizes and would trust it.
    if (reason === 'different size') recordEntries.delete(file.relativePath);
    if (reason || force) uploads.push({ file, reason: reason || 'forced' });
    else skippedFiles.push(file);
  }
  return {
    uploads,
    skippedFiles,
    uploadBytes: totalBytes(uploads.map(({ file }) => file)),
    skippedBytes: totalBytes(skippedFiles),
    extraFileCount: remoteState.extraFileCount,
    recordEntries,
  };
}

module.exports = { readRemoteState, createDeployPlan };
