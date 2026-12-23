'use strict';

/**
 * One entry of a remote folder.
 * @typedef {object} RemoteEntry
 * @property {string} name
 * @property {'file'|'folder'|'other'} kind - 'other' covers links and devices.
 * @property {number|null} sizeBytes - null when the server did not say.
 * @property {number|null} modifiedTime - From `parseModifiedTime`; null when the server did not say.
 */

/**
 * Parses the reply data of an MLSD command (RFC 3659).
 * @param {string} listingText
 * @returns {RemoteEntry[]} The folder's own entries, without the folder itself and its parent.
 */
function parseMachineListing(listingText) {
  return listingText
    .split(/\r?\n/)
    .map(parseMachineLine)
    .filter((entry) => entry !== null);
}

/**
 * @param {string} line - e.g. 'type=file;size=12;modify=20260101000000; index.html'
 * @returns {RemoteEntry|null}
 */
function parseMachineLine(line) {
  // Facts never contain a space, so the first one ends them; the name may contain any number.
  const separatorIndex = line.indexOf(' ');
  if (separatorIndex === -1) return null;
  const name = line.slice(separatorIndex + 1);
  const facts = parseFacts(line.slice(0, separatorIndex));
  if (facts.size === 0) return null;
  const type = (facts.get('type') ?? '').toLowerCase();
  if (type === 'cdir' || type === 'pdir' || ['', '.', '..'].includes(name)) return null;
  const sizeText = facts.get('size') ?? '';
  return {
    name,
    kind: entryKind(type),
    sizeBytes: /^\d+$/.test(sizeText) ? Number(sizeText) : null,
    modifiedTime: parseModifiedTime(facts.get('modify') ?? ''),
  };
}

/**
 * Parses a time as FTP servers write it (RFC 3659), e.g. '20260101093000' or '20260101093000.123'.
 * @param {string} timeText
 * @returns {number|null} The digits up to the second as one number. It is only good for comparing two times of the same
 *   server, whose clock and time zone are unknown.
 */
function parseModifiedTime(timeText) {
  const match = /^\s*(\d{14})(\.\d+)?\s*$/.exec(timeText);
  return match === null ? null : Number(match[1]);
}

/**
 * @param {string} factsText - e.g. 'type=file;size=12;'
 * @returns {Map<string, string>} Values by lowercase fact name.
 */
function parseFacts(factsText) {
  const facts = new Map();
  for (const fact of factsText.split(';')) {
    const equalsIndex = fact.indexOf('=');
    if (equalsIndex > 0) facts.set(fact.slice(0, equalsIndex).toLowerCase(), fact.slice(equalsIndex + 1));
  }
  return facts;
}

/**
 * @param {string} type - Lowercase MLSD type.
 * @returns {'file'|'folder'|'other'}
 */
function entryKind(type) {
  if (type === 'file') return 'file';
  return type === 'dir' ? 'folder' : 'other';
}

module.exports = { parseMachineListing, parseModifiedTime };
