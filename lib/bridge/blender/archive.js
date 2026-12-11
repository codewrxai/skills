'use strict';

/**
 * Downloads a Blender archive, verifies its SHA-256 and extracts it with the system tools (plan T1) — zero
 * dependencies: Node's fetch and crypto, then `hdiutil` + `ditto` (macOS `.dmg`), `tar.exe -xf` (Windows `.zip`) or
 * `tar -xJf` (Linux `.tar.xz`).
 *
 * A download is written to `<file>.partial` and removed whenever it does not verify, so a failed or tampered
 * download never reaches the install folder.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const { runProcess: defaultRunProcess } = require('../unity/run');

const PARTIAL_SUFFIX = '.partial';
const MAC_APP_NAME = 'Blender.app';
/** How long one extraction step may take (a Blender archive is a few hundred MB). */
const EXTRACT_TIMEOUT_MS = 15 * 60_000;
/** Progress is reported at most once per this many downloaded bytes. */
const PROGRESS_EVERY_BYTES = 25 * 1024 * 1024;
const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * @typedef {(url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean, status: number, body: any, headers?: { get: (name: string) => string|null } }>} FetchLike
 * @typedef {import('../unity/run').RunProcess} RunProcess
 */

/**
 * The SHA-256 of a file, read as a stream.
 * @param {string} file
 * @returns {Promise<string>} Lower-case hex.
 */
async function sha256OfFile(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Downloads a URL to `<destination>.partial`, then checks its SHA-256. On success the verified file is at
 * `<destination>.partial` and its path is returned; on any failure the `.partial` is removed.
 * @param {{
 *   url: string,
 *   destination: string,
 *   sha256: string,
 *   fetchImpl?: FetchLike,
 *   onProgress?: (line: string) => void,
 * }} options
 * @returns {Promise<string>} The verified `.partial` file.
 * @throws {Error} On an HTTP failure or a checksum mismatch.
 */
async function downloadVerified({ url, destination, sha256, fetchImpl = /** @type {FetchLike} */ (/** @type {unknown} */ (fetch)), onProgress }) {
  const partial = `${destination}${PARTIAL_SUFFIX}`;
  fs.mkdirSync(path.dirname(partial), { recursive: true });
  fs.rmSync(partial, { force: true });
  try {
    const response = await fetchImpl(url, { headers: { 'user-agent': 'codewrx' } });
    if (!response.ok || !response.body) throw new Error(`The download of ${url} answered HTTP ${response.status}.`);
    const source = typeof response.body.getReader === 'function' ? Readable.fromWeb(response.body) : Readable.from(response.body);
    await pipeline(source, progressCounter(onProgress), fs.createWriteStream(partial));
    const actual = await sha256OfFile(partial);
    if (actual !== sha256.toLowerCase()) {
      throw new Error(`The download of ${path.basename(destination)} failed its checksum (expected ${sha256}, got ${actual}); nothing was installed.`);
    }
    return partial;
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
}

/**
 * A pass-through stream that reports the downloaded megabytes now and then.
 * @param {((line: string) => void)|undefined} onProgress
 * @returns {import('stream').Transform}
 */
function progressCounter(onProgress) {
  let received = 0;
  let reportedAt = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length;
      if (onProgress && received - reportedAt >= PROGRESS_EVERY_BYTES) {
        reportedAt = received;
        onProgress(`Downloaded ${Math.round(received / BYTES_PER_MEGABYTE)} MB`);
      }
      done(null, chunk);
    },
  });
}

/**
 * Runs one system tool and throws with its output when it fails.
 * @param {RunProcess} runProcess
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<void>}
 * @throws {Error} When the tool exits non-zero.
 */
async function runTool(runProcess, file, args) {
  const result = await runProcess(file, args, { timeoutMs: EXTRACT_TIMEOUT_MS });
  if (result.code !== 0) throw new Error(`${file} ${args[0]} failed (exit ${result.code}): ${(result.stderr || result.stdout || '').trim()}`);
}

/**
 * Copies `Blender.app` out of a `.dmg`: attach read-only without Finder, `ditto` the app into the staging folder,
 * then always detach.
 * @param {{ archive: string, stagingDir: string, runProcess: RunProcess }} options
 * @returns {Promise<string>} The staged `Blender.app`.
 */
async function extractDmg({ archive, stagingDir, runProcess }) {
  const mountPoint = path.join(stagingDir, '.mount');
  fs.mkdirSync(mountPoint, { recursive: true });
  await runTool(runProcess, 'hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountPoint, archive]);
  const staged = path.join(stagingDir, MAC_APP_NAME);
  try {
    await runTool(runProcess, 'ditto', [path.join(mountPoint, MAC_APP_NAME), staged]);
  } finally {
    await runProcess('hdiutil', ['detach', mountPoint, '-force'], { timeoutMs: EXTRACT_TIMEOUT_MS });
    fs.rmSync(mountPoint, { recursive: true, force: true });
  }
  return staged;
}

/**
 * The single top folder an archive extracted into, or the staging folder itself when it holds several entries.
 * @param {string} stagingDir
 * @returns {string}
 */
function extractedRoot(stagingDir) {
  const entries = fs.readdirSync(stagingDir).filter((entry) => !entry.startsWith('.'));
  const onlyEntry = entries.length === 1 ? path.join(stagingDir, entries[0]) : undefined;
  return onlyEntry && fs.statSync(onlyEntry).isDirectory() ? onlyEntry : stagingDir;
}

/**
 * Extracts a verified archive into a staging folder with the system tools.
 * @param {{
 *   archive: string,
 *   kind: 'dmg'|'zip'|'tar.xz',
 *   stagingDir: string,
 *   platform?: string,
 *   runProcess?: RunProcess,
 * }} options
 * @returns {Promise<string>} The extracted install folder (Blender.app, or the archive's top folder).
 * @throws {Error} When a tool fails.
 */
async function extractArchive({ archive, kind, stagingDir, platform = process.platform, runProcess = defaultRunProcess }) {
  fs.mkdirSync(stagingDir, { recursive: true });
  if (kind === 'dmg') return extractDmg({ archive, stagingDir, runProcess });
  const tar = platform === 'win32' ? 'tar.exe' : 'tar';
  const flags = kind === 'zip' ? '-xf' : '-xJf';
  await runTool(runProcess, tar, [flags, archive, '-C', stagingDir]);
  return extractedRoot(stagingDir);
}

module.exports = { downloadVerified, extractArchive, sha256OfFile, PARTIAL_SUFFIX };
