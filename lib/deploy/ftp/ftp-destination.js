'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { FtpConnection, FtpConnectionError, FtpReplyError, LocalFileError } = require('./ftp-connection');
const { parseMachineListing, parseModifiedTime } = require('./ftp-listing');

/** Name of the shared upload record in the deployed folder. */
const RECORD_FILE_NAME = 'checksum.json';

/** How often one operation is tried in all when the connection breaks. */
const MAX_ATTEMPTS = 3;

/** How many timeouts one operation may cost before it gives up on a silent server. */
const MAX_SILENT_ATTEMPTS = 2;

/** Wait before the second attempt, in milliseconds; the third waits twice as long. */
const DEFAULT_RETRY_DELAY_MS = 1000;

/** Newest TLS version some servers can check session reuse with. */
const FALLBACK_TLS_VERSION = 'TLSv1.2';

/** Refusals that mean "not now": worth another attempt on a new connection. */
const TEMPORARY_REPLY_CODES = new Set([425, 426, 450, 451, 522]);

/** Refusals that mean "I do not know this command". */
const UNSUPPORTED_REPLY_CODES = new Set([202, 500, 502, 504]);

/** Refusals that can mean "no such file", depending on their text. */
const UNAVAILABLE_REPLY_CODES = new Set([450, 550]);

const MISSING_TEXT = /no such|not found|not exist|cannot find|can't find/i;
const EXISTS_TEXT = /already|file exists|directory exists/i;
const PERMISSION_TEXT = /permission|denied|not allowed|not permitted|forbidden|unauthori[sz]ed|privilege/i;

/** Media types outside `text/` that are plain text. */
const TEXT_MEDIA_TYPE = /^(text\/|application\/(javascript|x-javascript|ecmascript|json|xml)\b|[^;]+\+(json|xml)\b)/i;

/** How much of a local file is read at a time, in bytes. */
const READ_CHUNK_BYTES = 64 * 1024;

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/** Turns every line end into CRLF, the form ASCII transfers use. Existing CRLF pairs stay as they are. */
class NetworkLineEnds extends Transform {
  #previousByte = 0;

  /** @override */
  _transform(chunk, _encoding, done) {
    /** @type {Buffer[]} */
    const pieces = [];
    let pieceStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === LINE_FEED && this.#previousByte !== CARRIAGE_RETURN) {
        pieces.push(chunk.subarray(pieceStart, i), Buffer.from([CARRIAGE_RETURN]));
        pieceStart = i;
      }
      this.#previousByte = chunk[i];
    }
    pieces.push(chunk.subarray(pieceStart));
    done(null, Buffer.concat(pieces));
  }
}

/**
 * Deploys to a folder on an FTP server.
 * @implements {import('../types').DeployDestination}
 */
class FtpDestination {
  /** @type {import('../types').FtpSettings} */
  #settings;
  /** @type {import('../types').FtpCredentials} */
  #credentials;
  #retryDelayMilliseconds;
  /** @type {FtpConnection|null} */
  #connection = null;
  /** @type {string|undefined} Set once the server turned out to need an older TLS version. */
  #maximumTlsVersion = undefined;
  #hasTransferredData = false;
  /**
   * True after an operation gave up on a timeout or the older TLS version timed out too, until one succeeds. The next
   * timeout is then final, and the older TLS version is not tried again.
   */
  #isServerSilent = false;
  #supportsMachineListing = true;
  /** @type {Map<string, import('./ftp-listing').RemoteEntry[]|null>} By relative folder; null when it is missing. */
  #listings = new Map();
  /** @type {Set<string>} Remote folders that exist or were already asked for. */
  #preparedFolders = new Set();
  /** @type {Map<string, FtpReplyError>} Refusals to create a folder, by folder; they explain a later failed upload. */
  #folderRefusals = new Map();

  /**
   * @param {import('../types').FtpSettings} settings
   * @param {import('../types').FtpCredentials} credentials
   * @param {{ retryDelayMilliseconds?: number }} [options]
   */
  constructor(settings, credentials, { retryDelayMilliseconds = DEFAULT_RETRY_DELAY_MS } = {}) {
    this.#settings = settings;
    this.#credentials = credentials;
    this.#retryDelayMilliseconds = retryDelayMilliseconds;
    this.recordKeyPrefix = '';
    this.maximumParallelUploads = 1;
    this.comparesSize = settings.binary;
  }

  /**
   * Signs in and lists the deployed folder. A folder that does not exist yet is fine.
   * @returns {Promise<void>}
   */
  async connect() {
    // One attempt only: a wrong address or a blocked port should be reported right away.
    await this.#withConnection((connection) => this.#listFolder(connection, ''), { maximumAttempts: 1 });
  }

  /**
   * @returns {Promise<string|null>} The text of checksum.json; null when there is none yet.
   * @throws {Error} When the record exists, or may exist, but cannot be read.
   */
  async readRecord() {
    try {
      return await this.#withConnection((connection) => this.#readRecordFile(connection));
    } catch (error) {
      throw new Error(`Could not read ${RECORD_FILE_NAME} from the server: ${error.message}`, { cause: error });
    }
  }

  /**
   * Looks up the given files, reading only the folders they are in.
   * @param {string[]} localPaths - Relative paths with '/' separators.
   * @returns {Promise<import('../types').RemoteListing>}
   */
  async listFiles(localPaths) {
    try {
      return await this.#withConnection((connection) => (this.#supportsMachineListing
        ? this.#lookUpByListing(connection, localPaths)
        : this.#lookUpBySize(connection, localPaths)));
    } catch (error) {
      throw new Error(`Could not list the files on the server: ${error.message}`, { cause: error });
    }
  }

  /**
   * Uploads one file, creates its folder when needed, and checks the size that arrived.
   * @param {import('../types').DeployFile} file
   * @param {AbortSignal} [signal] - Stops the upload by closing the connection; the next call opens a new one.
   * @returns {Promise<void>}
   */
  async uploadFile(file, signal) {
    const isText = !this.#settings.binary && isTextFile(file);
    const openSource = () => openFileSource(file);
    await this.#storeFile(file.relativePath, openSource, isText, signal);
  }

  /**
   * @param {string} recordText
   * @returns {Promise<void>}
   */
  async writeRecord(recordText) {
    const openSource = async () => openBufferSource(Buffer.from(recordText, 'utf8'));
    await this.#storeFile(RECORD_FILE_NAME, openSource, false);
  }

  /** @returns {Promise<void>} */
  async close() {
    const connection = this.#connection;
    this.#connection = null;
    if (connection !== null) await connection.close();
  }

  /**
   * @param {string} relativePath
   * @param {() => Promise<UploadSource>} openSource - Called again for every attempt.
   * @param {boolean} isText - Send in ASCII mode.
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async #storeFile(relativePath, openSource, isText, signal) {
    try {
      const remotePath = this.#toRemotePath(relativePath);
      await this.#withConnection(async (connection) => {
        const source = await openSource();
        try {
          await this.#createFolders(connection, parentFolder(remotePath));
          await this.#sendSource(connection, remotePath, source, isText);
        } finally {
          source.stream.destroy();
        }
      }, { signal });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const reason = this.#describeStoreError(relativePath, error);
      throw new Error(`Could not upload ${printable(relativePath)}: ${reason}`, { cause: error });
    }
  }

  /**
   * @param {FtpConnection} connection
   * @param {string} remotePath
   * @param {UploadSource} source
   * @param {boolean} isText
   * @returns {Promise<void>}
   */
  async #sendSource(connection, remotePath, source, isText) {
    await connection.selectTransferType(isText ? 'A' : 'I');
    const converters = isText ? [new NetworkLineEnds()] : [];
    await connection.upload(`STOR ${remotePath}`, source.stream, ...converters);
    this.#hasTransferredData = true;
    // Converted line ends change the size, so only a binary transfer can be compared.
    if (!isText) await this.#checkArrivedSize(connection, remotePath, source.countBytes());
  }

  /**
   * @param {FtpConnection} connection
   * @param {string} remotePath
   * @param {number} sentBytes
   * @returns {Promise<void>}
   */
  async #checkArrivedSize(connection, remotePath, sentBytes) {
    const arrivedBytes = parseSizeReply(await connection.sendCommand(`SIZE ${remotePath}`));
    // Servers without SIZE cannot confirm; their "transfer complete" has to be enough.
    if (arrivedBytes === null || arrivedBytes === sentBytes) return;
    throw new FtpConnectionError(`Only ${arrivedBytes} of ${sentBytes} bytes arrived.`);
  }

  /**
   * @param {string} relativePath
   * @param {Error} error
   * @returns {string}
   */
  #describeStoreError(relativePath, error) {
    if (!(error instanceof FtpReplyError)) return error.message;
    const folderRefusal = this.#folderRefusals.get(parentFolder(this.#toRemotePath(relativePath)));
    if (folderRefusal === undefined || EXISTS_TEXT.test(folderRefusal.replyText)) return error.message;
    return `${error.message} Creating its folder had failed too: ${folderRefusal.message}`;
  }

  /**
   * Creates every missing level of a folder, each one once per deploy.
   * @param {FtpConnection} connection
   * @param {string} remoteFolder
   * @returns {Promise<void>}
   */
  async #createFolders(connection, remoteFolder) {
    if (remoteFolder === '' || remoteFolder === '/' || this.#preparedFolders.has(remoteFolder)) return;
    await this.#createFolders(connection, parentFolder(remoteFolder));
    const reply = await connection.sendCommand(`MKD ${remoteFolder}`);
    // Servers answer "exists already" and "not allowed" alike; the upload that follows tells them apart.
    if (reply.code >= 400) this.#folderRefusals.set(remoteFolder, new FtpReplyError(reply));
    this.#preparedFolders.add(remoteFolder);
  }

  /**
   * @param {FtpConnection} connection
   * @returns {Promise<string|null>}
   */
  async #readRecordFile(connection) {
    const remotePath = this.#toRemotePath(RECORD_FILE_NAME);
    let isKnownToExist = false;
    if (this.#supportsMachineListing) {
      const entries = await this.#listFolder(connection, '');
      isKnownToExist = (entries ?? []).some((entry) => entry.name === RECORD_FILE_NAME);
      if (!isKnownToExist) return null;
    }
    await connection.selectTransferType('I');
    if (!isKnownToExist) {
      const sizeReply = await connection.sendCommand(`SIZE ${remotePath}`);
      if (isPermissionReply(sizeReply.code, sizeReply.lines.join(' '))) throw new FtpReplyError(sizeReply);
      isKnownToExist = parseSizeReply(sizeReply) !== null;
    }
    try {
      const contents = await connection.download(`RETR ${remotePath}`);
      this.#hasTransferredData = true;
      return contents.toString('utf8');
    } catch (error) {
      if (!isKnownToExist && isMissingFileError(error)) return null;
      throw error;
    }
  }

  /**
   * @param {FtpConnection} connection
   * @param {string[]} localPaths
   * @returns {Promise<import('../types').RemoteListing>}
   */
  async #lookUpByListing(connection, localPaths) {
    const expectedPaths = new Set(localPaths);
    const usedFolders = new Set(localPaths.map(parentFolder));
    const recordTime = await this.#findListedRecordTime(connection);
    const fileSizes = new Map();
    const changedPaths = new Set();
    let extraFileCount = 0;
    for (const folder of [...usedFolders].sort()) {
      const entries = (await this.#listFolder(connection, folder)) ?? [];
      for (const entry of entries) {
        const relativePath = joinPath(folder, entry.name);
        if (expectedPaths.has(relativePath)) {
          const sizeBytes = await this.#confirmSize(connection, relativePath, entry);
          if (sizeBytes !== null) fileSizes.set(relativePath, sizeBytes);
          if (isLaterTime(entry.modifiedTime, recordTime)) changedPaths.add(relativePath);
        } else if (entry.kind === 'file' && relativePath !== RECORD_FILE_NAME) {
          extraFileCount += 1;
        }
      }
    }
    return { fileSizes, extraFileCount, changedPaths };
  }

  /**
   * The record is always written last, so a file with a later time was written by another program.
   * @param {FtpConnection} connection
   * @returns {Promise<number|null>} When checksum.json was saved; null without a record or without times.
   */
  async #findListedRecordTime(connection) {
    const entries = (await this.#listFolder(connection, '')) ?? [];
    return entries.find((entry) => entry.name === RECORD_FILE_NAME)?.modifiedTime ?? null;
  }

  /**
   * @param {FtpConnection} connection
   * @param {string} relativePath
   * @param {import('./ftp-listing').RemoteEntry} entry
   * @returns {Promise<number|null>} null when this is not a file whose size the server confirms.
   */
  async #confirmSize(connection, relativePath, entry) {
    if (entry.kind === 'folder') return null;
    if (entry.kind === 'file' && entry.sizeBytes !== null) return entry.sizeBytes;
    return this.#requestSize(connection, relativePath);
  }

  /**
   * For servers without MLSD: asks for each file. What cannot be confirmed is left out, so it uploads.
   * @param {FtpConnection} connection
   * @param {string[]} localPaths
   * @returns {Promise<import('../types').RemoteListing>}
   */
  async #lookUpBySize(connection, localPaths) {
    const recordTime = await this.#requestModifiedTime(connection, RECORD_FILE_NAME);
    const fileSizes = new Map();
    const changedPaths = new Set();
    for (const relativePath of localPaths) {
      const sizeBytes = await this.#requestSize(connection, relativePath);
      if (sizeBytes === null) continue;
      fileSizes.set(relativePath, sizeBytes);
      // Without the record's time there is nothing to compare, so the question is saved.
      const modifiedTime = recordTime === null ? null : await this.#requestModifiedTime(connection, relativePath);
      if (isLaterTime(modifiedTime, recordTime)) changedPaths.add(relativePath);
    }
    return { fileSizes, extraFileCount: null, changedPaths };
  }

  /**
   * @param {FtpConnection} connection
   * @param {string} relativePath
   * @returns {Promise<number|null>} null when the file is missing or the server does not know the command.
   */
  async #requestModifiedTime(connection, relativePath) {
    const reply = await connection.sendCommand(`MDTM ${this.#toRemotePath(relativePath)}`);
    return reply.code === 213 ? parseModifiedTime(reply.lines[0]) : null;
  }

  /**
   * @param {FtpConnection} connection
   * @param {string} relativePath
   * @returns {Promise<number|null>}
   */
  async #requestSize(connection, relativePath) {
    // Many servers refuse SIZE in ASCII mode, where it would depend on line ends.
    await connection.selectTransferType('I');
    return parseSizeReply(await connection.sendCommand(`SIZE ${this.#toRemotePath(relativePath)}`));
  }

  /**
   * Lists one folder below the deployed one; each is read once per deploy.
   * @param {FtpConnection} connection
   * @param {string} folder - Relative; '' is the deployed folder itself.
   * @returns {Promise<import('./ftp-listing').RemoteEntry[]|null>} null when it does not exist or the server cannot
   * list (then `#supportsMachineListing` is false).
   */
  async #listFolder(connection, folder) {
    if (!this.#supportsMachineListing) return null;
    if (!this.#listings.has(folder)) {
      const entries = this.#isKnownMissing(folder) ? null : await this.#requestListing(connection, folder);
      if (!this.#supportsMachineListing) return null;
      this.#listings.set(folder, entries);
    }
    return this.#listings.get(folder);
  }

  /**
   * @param {string} folder
   * @returns {boolean} True when a parent already read shows that the folder is not there.
   */
  #isKnownMissing(folder) {
    if (folder === '') return false;
    const parent = parentFolder(folder);
    if (!this.#listings.has(parent)) return this.#isKnownMissing(parent);
    const parentEntries = this.#listings.get(parent);
    return parentEntries === null || !parentEntries.some((entry) => entry.name === path.posix.basename(folder));
  }

  /**
   * @param {FtpConnection} connection
   * @param {string} folder
   * @returns {Promise<import('./ftp-listing').RemoteEntry[]|null>}
   */
  async #requestListing(connection, folder) {
    const remoteFolder = folder === '' ? trimFolder(this.#settings.remoteFolder) : this.#toRemotePath(folder);
    try {
      const listing = await connection.download(remoteFolder === '' ? 'MLSD' : `MLSD ${remoteFolder}`);
      this.#hasTransferredData = true;
      const entries = parseMachineListing(listing.toString('utf8'));
      // Some servers answer a missing folder with an empty list, so only entries prove that it exists.
      if (entries.length > 0) this.#preparedFolders.add(remoteFolder);
      return entries;
    } catch (error) {
      if (error instanceof FtpReplyError && UNSUPPORTED_REPLY_CODES.has(error.code)) {
        this.#supportsMachineListing = false;
        return null;
      }
      if (isMissingFileError(error)) return null;
      throw error;
    }
  }

  /**
   * Runs an operation on an open connection, and again on a new one when the connection breaks. A timeout costs the
   * user a full wait, so a server that stays silent gets fewer attempts than one that drops connections.
   * @template T
   * @param {(connection: FtpConnection) => Promise<T>} operation - Must be safe to repeat.
   * @param {{ signal?: AbortSignal, maximumAttempts?: number }} [options]
   * @returns {Promise<T>}
   */
  async #withConnection(operation, { signal, maximumAttempts = MAX_ATTEMPTS } = {}) {
    const abortConnection = () => this.#connection?.destroy(signal.reason);
    let timeoutCount = 0;
    signal?.addEventListener('abort', abortConnection);
    try {
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted();
        try {
          const result = await this.#runWithTlsFallback(operation);
          this.#isServerSilent = false;
          return result;
        } catch (error) {
          if (signal?.aborted || !isTemporaryError(error)) throw error;
          if (error.isTimeout) timeoutCount += 1;
          // Read here, not before the loop: a TLS fallback that timed out as well has used up the second timeout.
          const maximumTimeouts = this.#isServerSilent ? 1 : MAX_SILENT_ATTEMPTS;
          if (attempt >= maximumAttempts || timeoutCount >= maximumTimeouts) {
            if (error.isTimeout) this.#isServerSilent = true;
            throw error;
          }
        }
        this.#dropConnection();
        await delay(this.#retryDelayMilliseconds * attempt, undefined, { signal });
      }
    } finally {
      signal?.removeEventListener('abort', abortConnection);
    }
  }

  /**
   * Some servers require data connections to reuse the control connection's TLS session but only recognise that up to
   * TLS 1.2. When the very first transfer fails on its data connection, tries once more with that version. When that
   * times out too, TLS is not the problem and the server counts as silent.
   * @template T
   * @param {(connection: FtpConnection) => Promise<T>} operation
   * @returns {Promise<T>}
   */
  async #runWithTlsFallback(operation) {
    try {
      return await operation(await this.#openConnection());
    } catch (error) {
      const canFallBack = this.#settings.secure && !this.#hasTransferredData && !this.#isServerSilent
        && this.#maximumTlsVersion === undefined;
      if (!canFallBack || !error.dataConnectionFailed) throw error;
      this.#dropConnection();
      this.#maximumTlsVersion = FALLBACK_TLS_VERSION;
      try {
        return await operation(await this.#openConnection());
      } catch (fallbackError) {
        // The older version did not help, so the first error is the one that explains the problem.
        if (this.#hasTransferredData || !isTemporaryError(fallbackError)) throw fallbackError;
        this.#maximumTlsVersion = undefined;
        if (fallbackError.isTimeout) this.#isServerSilent = true;
        throw error;
      }
    }
  }

  /** @returns {Promise<FtpConnection>} The open connection, or a new one when it was lost. */
  async #openConnection() {
    if (this.#connection?.isUsable) return this.#connection;
    const { hostName, port, secure, passive, timeoutSeconds, allowInvalidCertificate } = this.#settings;
    this.#connection = new FtpConnection({
      hostName,
      port,
      secure,
      passive,
      timeoutMilliseconds: timeoutSeconds * 1000,
      allowInvalidCertificate,
      maximumTlsVersion: this.#maximumTlsVersion,
    });
    await this.#connection.open(this.#credentials);
    return this.#connection;
  }

  /** Closes a connection that may be out of step, so the next operation opens a new one. */
  #dropConnection() {
    this.#connection?.destroy(new FtpConnectionError('The FTP connection was closed to start again.'));
    this.#connection = null;
  }

  /**
   * @param {string} relativePath
   * @returns {string} The path to send to the server.
   * @throws {Error} When the name contains a line break, which would end the command early.
   */
  #toRemotePath(relativePath) {
    if (/[\r\n\0]/.test(relativePath)) throw new Error('A file name with a line break cannot be sent to an FTP server.');
    return joinPath(trimFolder(this.#settings.remoteFolder), relativePath);
  }
}

/**
 * The bytes of one upload attempt.
 * @typedef {object} UploadSource
 * @property {Readable} stream
 * @property {() => number} countBytes - Bytes read so far.
 */

/**
 * Opens the local file before anything is sent, so a missing one never truncates the remote copy.
 * @param {import('../types').DeployFile} file
 * @returns {Promise<UploadSource>}
 */
async function openFileSource(file) {
  if (file.contents !== null) return openBufferSource(file.contents);
  const handle = await fs.promises.open(file.absolutePath, 'r');
  let readBytes = 0;
  const countChunk = (chunkBytes) => { readBytes += chunkBytes; };
  const stream = Readable.from(readFileChunks(handle, countChunk), { objectMode: false });
  // Not a `finally` in the generator: one that never started does not run it.
  stream.once('close', () => { handle.close().catch(() => {}); });
  return { stream, countBytes: () => readBytes };
}

/**
 * Reads an open file from start to end. Does not close it.
 * @param {fs.promises.FileHandle} handle
 * @param {(chunkBytes: number) => void} onChunkRead
 * @yields {Buffer}
 * @throws {LocalFileError} When the file cannot be read.
 */
async function* readFileChunks(handle, onChunkRead) {
  for (;;) {
    const chunk = await readFileChunk(handle);
    if (chunk.length === 0) return;
    onChunkRead(chunk.length);
    // A broken data connection is thrown in here, so this line must stay outside any `try` for local errors.
    yield chunk;
  }
}

/**
 * @param {fs.promises.FileHandle} handle
 * @returns {Promise<Buffer>} The next piece of the file; empty at its end.
 * @throws {LocalFileError}
 */
async function readFileChunk(handle) {
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(READ_CHUNK_BYTES), 0, READ_CHUNK_BYTES, null);
    return buffer.subarray(0, bytesRead);
  } catch (error) {
    throw new LocalFileError(error);
  }
}

/**
 * @param {Buffer} contents
 * @returns {UploadSource}
 */
function openBufferSource(contents) {
  return { stream: Readable.from([contents]), countBytes: () => contents.length };
}

/**
 * @param {import('../types').DeployFile} file
 * @returns {boolean} False for compressed files: changing their bytes would break them.
 */
function isTextFile(file) {
  return file.contentEncoding === null && TEXT_MEDIA_TYPE.test(file.contentType);
}

/**
 * @param {import('./ftp-connection').FtpReply} reply - Reply to SIZE.
 * @returns {number|null}
 */
function parseSizeReply(reply) {
  const match = /^\s*(\d+)\s*$/.exec(reply.lines[0]);
  return reply.code === 213 && match !== null ? Number(match[1]) : null;
}

/**
 * @param {number|null} time
 * @param {number|null} referenceTime
 * @returns {boolean} False when either time is unknown.
 */
function isLaterTime(time, referenceTime) {
  return time !== null && referenceTime !== null && time > referenceTime;
}

/**
 * @param {number} code
 * @param {string} text
 * @returns {boolean} True when the server refuses access rather than reporting a missing file.
 */
function isPermissionReply(code, text) {
  return UNAVAILABLE_REPLY_CODES.has(code) && PERMISSION_TEXT.test(text) && !MISSING_TEXT.test(text);
}

/**
 * @param {Error} error
 * @returns {boolean}
 */
function isMissingFileError(error) {
  if (!(error instanceof FtpReplyError) || !UNAVAILABLE_REPLY_CODES.has(error.code)) return false;
  // 450 usually means "busy", so it needs clear words; 550 is the normal answer for a missing file.
  if (error.code === 450) return MISSING_TEXT.test(error.replyText);
  return !isPermissionReply(error.code, error.replyText);
}

/**
 * @param {Error} error
 * @returns {boolean} True when a new connection may succeed.
 */
function isTemporaryError(error) {
  if (error instanceof FtpConnectionError) return true;
  return error instanceof FtpReplyError && TEMPORARY_REPLY_CODES.has(error.code);
}

/**
 * @param {string} filePath
 * @returns {string} '' for a name without a folder, '/' for a name at the server's root.
 */
function parentFolder(filePath) {
  const slashIndex = filePath.lastIndexOf('/');
  if (slashIndex === 0) return '/';
  return slashIndex === -1 ? '' : filePath.slice(0, slashIndex);
}

/**
 * @param {string} folder
 * @returns {string} Without trailing slashes, except for the server's root '/'.
 */
function trimFolder(folder) {
  const trimmedFolder = folder.replace(/\/+$/, '');
  return trimmedFolder === '' && folder.startsWith('/') ? '/' : trimmedFolder;
}

/**
 * @param {string} folder
 * @param {string} name
 * @returns {string}
 */
function joinPath(folder, name) {
  if (folder === '') return name;
  return folder.endsWith('/') ? `${folder}${name}` : `${folder}/${name}`;
}

/**
 * @param {string} text
 * @returns {string} Without control characters, so a file name cannot disturb the terminal.
 */
function printable(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

module.exports = { FtpDestination };
