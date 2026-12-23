'use strict';

/**
 * The upload record on the server: the exporter's `checksum.json`, a list of `{ key, hash }`. Both tools read and write
 * the same file, so its format must stay exactly as it is (FR15).
 */

const BYTE_ORDER_MARK = /^\uFEFF/;

const UNREADABLE_RECORD_WARNING = 'The checksum.json on the server cannot be read, so every file is uploaded and a new one is written.';

/**
 * Parses the record's text.
 * @param {string} recordText
 * @returns {unknown[]|null} Null when it is not a JSON list.
 */
function parseList(recordText) {
  try {
    const list = JSON.parse(recordText.replace(BYTE_ORDER_MARK, ''));
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/**
 * Reads the record.
 * @param {string|null} recordText - From `DeployDestination.readRecord`; null on a first deploy.
 * @param {string} keyPrefix - `DeployDestination.recordKeyPrefix`.
 * @returns {{ entries: Map<string, string>, warning: string|null }} The hash of each file, by its path relative to the
 *   deployed folder, in the record's order. Entries outside the deployed folder are left out: nothing can prove them.
 */
function parseRecord(recordText, keyPrefix) {
  if (recordText === null) return { entries: new Map(), warning: null };
  const list = parseList(recordText);
  if (list === null) return { entries: new Map(), warning: UNREADABLE_RECORD_WARNING };

  const entries = new Map();
  for (const item of list) {
    const isEntry = item !== null && typeof item === 'object' && typeof item.key === 'string' && typeof item.hash === 'string';
    if (isEntry && item.key.startsWith(keyPrefix)) entries.set(item.key.slice(keyPrefix.length), item.hash);
  }
  return { entries, warning: null };
}

/**
 * Writes the record as the exporter does: compact, without a byte-order mark.
 * @param {Map<string, string>} entries - Hash by relative path.
 * @param {string} keyPrefix
 * @returns {string}
 */
function formatRecord(entries, keyPrefix) {
  return JSON.stringify([...entries].map(([relativePath, hash]) => ({ key: keyPrefix + relativePath, hash })));
}

/**
 * Compares two file hashes. Letter case has no meaning in a hex hash.
 * @param {string} firstHash
 * @param {string} secondHash
 * @returns {boolean}
 */
function isSameHash(firstHash, secondHash) {
  return firstHash.toLowerCase() === secondHash.toLowerCase();
}

module.exports = { parseRecord, formatRecord, isSameHash };
