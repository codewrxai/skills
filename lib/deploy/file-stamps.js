'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { once } = require('events');
const { stateDir } = require('../paths');
const { isGzipEncoded } = require('./media-types');
const { toRelativePath } = require('./source-files');

/** Layout number of the stamp file; a file with another number is ignored and written anew. */
const STAMP_FORMAT = 1;

/** The folder inside `~/.codewrx` that holds one stamp file per source folder. */
const STAMPS_FOLDER_NAME = 'deploy-stamps';

/** How many hex characters of the source folder's SHA-256 name its stamp file. */
const STAMP_NAME_LENGTH = 16;

/** A file modified this shortly before it was read may change again within one clock tick, so it is not remembered. */
const SETTLE_NANOSECONDS = 2_000_000_000n;

const NANOSECONDS_PER_MILLISECOND = 1_000_000n;

/** Files read at the same time. Hashing is processor work on one thread, so more would not be faster. */
const PARALLEL_READS = 4;

/** Read size of the streaming hash, in bytes. */
const READ_CHUNK_BYTES = 1024 * 1024;

/** How often a file that changes while it is read is tried before giving up. */
const MAXIMUM_READ_ATTEMPTS = 2;

/**
 * What is known about one file's bytes.
 * @typedef {object} FileStamp
 * @property {number} sizeBytes - Size on disk.
 * @property {string} modifiedNanoseconds - Modified time, nanoseconds since 1970, as decimal text.
 * @property {string} md5Hash - Lowercase hex MD5 of the bytes on disk.
 * @property {string|null} contentHash - Lowercase hex SHA-256 of the delivered bytes (gunzipped for `.gz.` names); null until asked for.
 * @property {number|null} contentSizeBytes - How many bytes `contentHash` covers.
 */

/**
 * Runs an async function over a list, a limited number at a time. The first failure stops new work and is thrown.
 * @template Item, Result
 * @param {Item[]} items
 * @param {number} limit - The most that run together.
 * @param {(item: Item) => Promise<Result>} worker
 * @returns {Promise<Result[]>} The results, in the order of `items`.
 */
async function mapWithLimit(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let hasFailed = false;

  async function runWorker() {
    while (nextIndex < items.length && !hasFailed) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

/**
 * Hashes everything a stream delivers.
 * @param {AsyncIterable<Buffer>} stream
 * @returns {Promise<{ hash: string, sizeBytes: number }>} Lowercase hex SHA-256 and the number of bytes.
 */
async function hashDeliveredBytes(stream) {
  const sha256 = crypto.createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of stream) {
    sha256.update(chunk);
    sizeBytes += chunk.length;
  }
  return { hash: sha256.digest('hex'), sizeBytes };
}

/**
 * Reads a gzipped file once: MD5 of the bytes on disk, SHA-256 of the bytes inside.
 * @param {string} absolutePath
 * @returns {Promise<{ md5Hash: string, contentHash: string, contentSizeBytes: number }>}
 * @throws {Error} When the file is not gzip data, or is cut short.
 */
async function hashGzipFile(absolutePath) {
  const md5 = crypto.createHash('md5');
  const decoder = zlib.createGunzip();
  const decoded = hashDeliveredBytes(decoder);
  // Observed here so a failed read below cannot leave an unhandled rejection; the real result is awaited at the end.
  decoded.catch(() => {});
  try {
    for await (const chunk of fs.createReadStream(absolutePath, { highWaterMark: READ_CHUNK_BYTES })) {
      md5.update(chunk);
      // Padding after the gzip data ends the decoder early; the MD5 still needs the rest of the file.
      const isDecoding = !decoder.readableEnded && !decoder.destroyed;
      if (isDecoding && !decoder.write(chunk)) await Promise.race([once(decoder, 'drain'), decoded]);
    }
    if (!decoder.destroyed) decoder.end();
    const content = await decoded;
    return { md5Hash: md5.digest('hex'), contentHash: content.hash, contentSizeBytes: content.sizeBytes };
  } catch (error) {
    if (String(error.code).startsWith('Z_')) throw new Error(`Not gzip data: ${absolutePath}`);
    throw error;
  } finally {
    decoder.destroy();
  }
}

/**
 * Reads a file once and hashes the bytes on disk.
 * @param {string} absolutePath
 * @param {boolean} wantsContentHash - Also compute SHA-256; the delivered bytes are the bytes on disk.
 * @returns {Promise<{ md5Hash: string, contentHash: string|null, contentSizeBytes: number|null }>}
 */
async function hashPlainFile(absolutePath, wantsContentHash) {
  const md5 = crypto.createHash('md5');
  const sha256 = wantsContentHash ? crypto.createHash('sha256') : null;
  let sizeBytes = 0;
  for await (const chunk of fs.createReadStream(absolutePath, { highWaterMark: READ_CHUNK_BYTES })) {
    md5.update(chunk);
    if (sha256) sha256.update(chunk);
    sizeBytes += chunk.length;
  }
  return {
    md5Hash: md5.digest('hex'),
    contentHash: sha256 ? sha256.digest('hex') : null,
    contentSizeBytes: sha256 ? sizeBytes : null,
  };
}

/**
 * True when a stamp describes the file as it is on disk now.
 * @param {FileStamp} stamp
 * @param {fs.BigIntStats} stats
 * @returns {boolean}
 */
function matchesStats(stamp, stats) {
  return BigInt(stamp.sizeBytes) === stats.size && stamp.modifiedNanoseconds === String(stats.mtimeNs);
}

/**
 * The hashes of one source folder's files (FR16). A file is read only when its size or modified time changed since it was
 * last read, here or in an earlier run. Create it with {@link loadFileStamps}; nothing is written until {@link save}.
 */
class FileStamps {
  /**
   * @param {string} sourceFolder - Absolute path; every file asked for is inside it.
   * @param {string} stampFile - Where the stamps are kept.
   * @param {Map<string, FileStamp>} savedStamps - By path relative to the source folder.
   * @param {((absolutePath: string, sizeBytes: number) => void)|null} onFileRead - Called before a file is read.
   */
  constructor(sourceFolder, stampFile, savedStamps, onFileRead) {
    this.sourceFolder = sourceFolder;
    this.stampFile = stampFile;
    this.stamps = savedStamps;
    this.onFileRead = onFileRead;
    /** Files read too soon after they were modified: good for this run, not saved. */
    this.unsettledPaths = new Set();
  }

  /**
   * Returns a file's stamp, reading the file only when it changed. Calling it again just before an upload is therefore the
   * cheap way to notice an edit: it returns the new hash.
   * @param {string} absolutePath
   * @param {{ contentHash?: boolean }} [options] - `contentHash` also asks for the SHA-256 and size of the delivered bytes.
   * @returns {Promise<FileStamp>}
   * @throws {Error} When the file is gone (`code` is ENOENT), unreadable, keeps changing, or is a `.gz.` file that is not gzip data.
   */
  async readFile(absolutePath, { contentHash = false } = {}) {
    const relativePath = toRelativePath(this.sourceFolder, absolutePath);
    for (let attempt = 0; attempt < MAXIMUM_READ_ATTEMPTS; attempt += 1) {
      const stats = await fs.promises.stat(absolutePath, { bigint: true });
      const knownStamp = this.stamps.get(relativePath);
      const isKnown = knownStamp !== undefined && matchesStats(knownStamp, stats);
      if (isKnown && (!contentHash || knownStamp.contentHash !== null)) return knownStamp;

      const stamp = await this.hashFile(absolutePath, stats, contentHash);
      const statsAfterRead = await fs.promises.stat(absolutePath, { bigint: true });
      if (matchesStats(stamp, statsAfterRead)) {
        this.remember(relativePath, stamp, stats);
        return stamp;
      }
    }
    throw new Error(`${absolutePath} is being changed by another program. Try again when it has finished.`);
  }

  /**
   * Returns the stamps of many files, a few read at a time.
   * @param {string[]} absolutePaths - Distinct paths.
   * @param {{ contentHash?: boolean }} [options] - As in {@link readFile}.
   * @returns {Promise<FileStamp[]>} In the order of `absolutePaths`.
   */
  readFiles(absolutePaths, options) {
    return mapWithLimit(absolutePaths, PARALLEL_READS, (absolutePath) => this.readFile(absolutePath, options));
  }

  /**
   * Saves the stamps for the next run. Files that no longer exist, and files modified moments before they were read, are left out.
   * @returns {void}
   */
  save() {
    /** @type {Record<string, FileStamp>} */
    const files = Object.create(null);
    for (const [relativePath, stamp] of this.stamps) {
      if (this.unsettledPaths.has(relativePath)) continue;
      if (fs.existsSync(path.join(this.sourceFolder, relativePath))) files[relativePath] = stamp;
    }
    fs.mkdirSync(path.dirname(this.stampFile), { recursive: true });
    const temporaryFile = `${this.stampFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify({ format: STAMP_FORMAT, folder: this.sourceFolder, files }), { mode: 0o600 });
    fs.renameSync(temporaryFile, this.stampFile);
  }

  /**
   * Reads and hashes one file.
   * @param {string} absolutePath
   * @param {fs.BigIntStats} stats - The file's state just before the read.
   * @param {boolean} wantsContentHash
   * @returns {Promise<FileStamp>}
   */
  async hashFile(absolutePath, stats, wantsContentHash) {
    const sizeBytes = Number(stats.size);
    if (this.onFileRead) this.onFileRead(absolutePath, sizeBytes);
    // An empty file is not valid gzip, but the exporter's builder treats it as empty content.
    const needsDecoding = wantsContentHash && sizeBytes > 0 && isGzipEncoded(toRelativePath(this.sourceFolder, absolutePath));
    const hashes = needsDecoding ? await hashGzipFile(absolutePath) : await hashPlainFile(absolutePath, wantsContentHash);
    return { sizeBytes, modifiedNanoseconds: String(stats.mtimeNs), ...hashes };
  }

  /**
   * Keeps a stamp for this run, and for the next one when the file has settled.
   * @param {string} relativePath
   * @param {FileStamp} stamp
   * @param {fs.BigIntStats} stats
   * @returns {void}
   */
  remember(relativePath, stamp, stats) {
    this.stamps.set(relativePath, stamp);
    const ageNanoseconds = BigInt(Date.now()) * NANOSECONDS_PER_MILLISECOND - stats.mtimeNs;
    if (ageNanoseconds < SETTLE_NANOSECONDS) this.unsettledPaths.add(relativePath);
    else this.unsettledPaths.delete(relativePath);
  }
}

/**
 * True when a value from the stamp file has every field of a stamp.
 * @param {any} value
 * @returns {boolean}
 */
function isFileStamp(value) {
  return value !== null && typeof value === 'object'
    && typeof value.sizeBytes === 'number'
    && typeof value.modifiedNanoseconds === 'string'
    && typeof value.md5Hash === 'string'
    && (value.contentHash === null || typeof value.contentHash === 'string');
}

/**
 * Reads a stamp file. A missing or damaged one only costs reading time, so it counts as empty.
 * @param {string} stampFile
 * @param {string} sourceFolder - The folder the file must be about.
 * @returns {Map<string, FileStamp>}
 */
function readStampFile(stampFile, sourceFolder) {
  try {
    const saved = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
    if (saved.format !== STAMP_FORMAT || saved.folder !== sourceFolder) return new Map();
    return new Map(Object.entries(saved.files).filter(([, stamp]) => isFileStamp(stamp)));
  } catch {
    return new Map();
  }
}

/**
 * The file that keeps a source folder's stamps.
 * @param {string} sourceFolder - Absolute path.
 * @returns {string}
 */
function stampFileFor(sourceFolder) {
  const folderHash = crypto.createHash('sha256').update(sourceFolder).digest('hex');
  return path.join(stateDir('global'), STAMPS_FOLDER_NAME, `${folderHash.slice(0, STAMP_NAME_LENGTH)}.json`);
}

/**
 * Loads the remembered hashes of a source folder.
 * @param {string} sourceFolder
 * @param {{ rehash?: boolean, onFileRead?: (absolutePath: string, sizeBytes: number) => void }} [options] - `rehash` ignores
 *   what was remembered, so every file is read once more; `onFileRead` is called before each file that is read.
 * @returns {FileStamps}
 */
function loadFileStamps(sourceFolder, { rehash = false, onFileRead = null } = {}) {
  const absoluteFolder = path.resolve(sourceFolder);
  const stampFile = stampFileFor(absoluteFolder);
  const savedStamps = rehash ? new Map() : readStampFile(stampFile, absoluteFolder);
  return new FileStamps(absoluteFolder, stampFile, savedStamps, onFileRead);
}

module.exports = { FileStamps, loadFileStamps, stampFileFor };
