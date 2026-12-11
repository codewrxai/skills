'use strict';

/**
 * Reads Blender's official release listing (`https://download.blender.org/release/`) and picks what to install
 * (plan T1): the newest stable `BlenderX.Y/` that is 5.3 or newer and has a build for this OS and architecture, its
 * newest patch archive, and that archive's line in the published `.sha256` file.
 */

const { compareVersions, majorMinor } = require('./install-locations');

/** The official release listing. */
const RELEASE_INDEX_URL = 'https://download.blender.org/release/';
/** A stable release folder link in the listing: `Blender5.3/`. */
const RELEASE_FOLDER_LINK = /href="Blender(\d+\.\d+)\/"/g;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * @typedef {{ suffix: string, kind: 'dmg'|'zip'|'tar.xz' }} ArchiveFlavour
 *   `suffix` ends the archive name after `blender-<version>-` (e.g. `macos-arm64.dmg`).
 * @typedef {{
 *   version: string,
 *   series: string,
 *   fileName: string,
 *   url: string,
 *   sha256: string,
 *   kind: ArchiveFlavour['kind'],
 * }} BlenderRelease
 * @typedef {(url: string) => Promise<string>} FetchText
 */

/** OS + architecture → the archive Blender publishes for it. @type {Record<string, ArchiveFlavour>} */
const ARCHIVE_FLAVOURS = {
  'darwin-arm64': { suffix: 'macos-arm64.dmg', kind: 'dmg' },
  'darwin-x64': { suffix: 'macos-x64.dmg', kind: 'dmg' },
  'win32-x64': { suffix: 'windows-x64.zip', kind: 'zip' },
  'win32-arm64': { suffix: 'windows-arm64.zip', kind: 'zip' },
  'linux-x64': { suffix: 'linux-x64.tar.xz', kind: 'tar.xz' },
};

/**
 * The archive flavour for an OS and architecture, or undefined when Blender publishes none.
 * @param {string} platform
 * @param {string} arch
 * @returns {ArchiveFlavour|undefined}
 */
function archiveFlavour(platform, arch) {
  return ARCHIVE_FLAVOURS[`${platform}-${arch}`];
}

/**
 * Escapes text for use inside a regular expression.
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The stable release series in the top listing that are `minimum` or newer, newest first (`["5.4", "5.3"]`).
 * @param {string} html
 * @param {string} minimum
 * @returns {string[]}
 */
function releaseSeries(html, minimum) {
  const series = [...html.matchAll(RELEASE_FOLDER_LINK)].map((match) => match[1]);
  const unique = [...new Set(series)];
  return unique.filter((version) => compareVersions(version, minimum) >= 0).sort((left, right) => compareVersions(right, left));
}

/**
 * The patch versions of one series that have an archive with this suffix, newest first (`["5.3.1", "5.3.0"]`).
 * @param {string} html - The series folder's listing.
 * @param {string} suffix
 * @returns {string[]}
 */
function archiveVersions(html, suffix) {
  const pattern = new RegExp(`href="blender-(\\d+\\.\\d+\\.\\d+)-${escapeRegExp(suffix)}"`, 'g');
  const versions = [...new Set([...html.matchAll(pattern)].map((match) => match[1]))];
  return versions.sort((left, right) => compareVersions(right, left));
}

/**
 * The SHA-256 of one archive from a `.sha256` file (`<hex>  <file name>` lines), or undefined.
 * @param {string} text
 * @param {string} fileName
 * @returns {string|undefined}
 */
function sha256For(text, fileName) {
  for (const line of text.split(/\r?\n/)) {
    const [hash, name] = line.trim().split(/\s+\*?/);
    if (name === fileName && SHA256_HEX.test(hash.toLowerCase())) return hash.toLowerCase();
  }
  return undefined;
}

/**
 * Fetches a URL as text with the global fetch.
 * @type {FetchText}
 * @throws {Error} On a non-success status.
 */
async function fetchTextDefault(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'codewrx' } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.text();
}

/**
 * The release to install: the newest stable series ≥ `minimum` with a build for this OS, its newest patch, and the
 * archive's published SHA-256.
 * @param {{ platform: string, arch: string, minimum: string, fetchText?: FetchText, indexUrl?: string }} options
 * @returns {Promise<BlenderRelease>}
 * @throws {Error} With a sentence when the OS has no build or no release qualifies.
 */
async function findLatestRelease({ platform, arch, minimum, fetchText = fetchTextDefault, indexUrl = RELEASE_INDEX_URL }) {
  const flavour = archiveFlavour(platform, arch);
  if (!flavour) throw new Error(`Blender publishes no build for ${platform}-${arch}.`);
  const series = releaseSeries(await fetchText(indexUrl), minimum);
  for (const seriesVersion of series) {
    const folderUrl = `${indexUrl}Blender${seriesVersion}/`;
    const versions = archiveVersions(await fetchText(folderUrl), flavour.suffix);
    if (!versions.length) continue;
    const version = versions[0];
    const fileName = `blender-${version}-${flavour.suffix}`;
    const sha256 = sha256For(await fetchText(`${folderUrl}blender-${version}.sha256`), fileName);
    if (!sha256) throw new Error(`The published checksums for Blender ${version} do not list ${fileName}.`);
    return { version, series: majorMinor(version), fileName, url: `${folderUrl}${fileName}`, sha256, kind: flavour.kind };
  }
  throw new Error(`No stable Blender ${minimum} or newer with a ${flavour.suffix} build is published at ${indexUrl}.`);
}

module.exports = { RELEASE_INDEX_URL, ARCHIVE_FLAVOURS, archiveFlavour, releaseSeries, archiveVersions, sha256For, findLatestRelease };
