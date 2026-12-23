'use strict';

/**
 * A server that signs clients in but never confirms an upload costs one full timeout per attempt. These tests replace
 * the FTP connection by one that follows a script, so they need no server, no certificate and no waiting.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const connectionModule = require('../lib/deploy/ftp/ftp-connection');

const { FtpConnectionError } = connectionModule;
const NEWEST_TLS = 'newest';
const OLDER_TLS = 'TLSv1.2';

/** @typedef {'stall'|'drop'|'arrive'} UploadOutcome */

/** @type {(tlsVersion: string, uploadNumber: number) => UploadOutcome} Set by each test. */
let decideOutcome;
/** @type {string[]} The TLS version of every upload, in order. */
let uploads = [];

/** Signs in at once and lets `decideOutcome` choose what becomes of each upload. */
class ScriptedConnection {
  isUsable = true;

  /** @param {{ maximumTlsVersion?: string }} options */
  constructor({ maximumTlsVersion = NEWEST_TLS }) {
    this.tlsVersion = maximumTlsVersion;
  }

  async open() {}

  async selectTransferType() {}

  /** Answers MKD and SIZE without a size, so no arrived size is compared. */
  async sendCommand() {
    return { code: 250, lines: ['OK'] };
  }

  /** @throws {FtpConnectionError} As the real connection does for a stalled or broken data connection. */
  async upload() {
    uploads.push(this.tlsVersion);
    const outcome = decideOutcome(this.tlsVersion, uploads.length);
    if (outcome === 'arrive') return;
    const error = new FtpConnectionError(`The upload did ${outcome}.`, { isTimeout: outcome === 'stall' });
    error.dataConnectionFailed = true;
    this.destroy();
    throw error;
  }

  destroy() {
    this.isUsable = false;
  }
}

// The destination takes the class when it is loaded, so the replacement has to be there first.
connectionModule.FtpConnection = ScriptedConnection;
const { FtpDestination } = require('../lib/deploy/ftp/ftp-destination');

const FILE = {
  relativePath: 'app.js', absolutePath: null, contents: Buffer.from('code'), sizeBytes: 4, md5Hash: '',
  contentType: 'text/javascript', contentEncoding: null, group: 'content',
};

/**
 * @param {(tlsVersion: string, uploadNumber: number) => UploadOutcome} outcomeRule
 * @returns {FtpDestination} A destination that has not transferred anything yet, as on a first deploy.
 */
function createDestination(outcomeRule) {
  decideOutcome = outcomeRule;
  uploads = [];
  const settings = { hostName: 'ftp.example.com', port: 21, remoteFolder: 'site', secure: true, binary: true, passive: true, timeoutSeconds: 30 };
  return new FtpDestination(settings, { username: 'tester', password: 'secret' }, { retryDelayMilliseconds: 1 });
}

test('a server that never confirms costs two timeouts for the file and one for the record', async () => {
  const destination = createDestination(() => 'stall');
  await assert.rejects(destination.uploadFile(FILE), /Could not upload app\.js/);
  assert.deepEqual(uploads, [NEWEST_TLS, OLDER_TLS]);
  await assert.rejects(destination.writeRecord('[]'), /Could not upload checksum\.json/);
  assert.deepEqual(uploads.slice(2), [NEWEST_TLS]);
});

test('a server that stalls only with the newest TLS version is still rescued by the older one', async () => {
  const destination = createDestination((tlsVersion) => (tlsVersion === OLDER_TLS ? 'arrive' : 'stall'));
  await destination.uploadFile(FILE);
  await destination.writeRecord('[]');
  assert.deepEqual(uploads, [NEWEST_TLS, OLDER_TLS, OLDER_TLS], 'the version that worked is kept');
});

test('dropped connections keep all their attempts, each with the older TLS version', async () => {
  const destination = createDestination((_tlsVersion, uploadNumber) => (uploadNumber < 6 ? 'drop' : 'arrive'));
  await destination.uploadFile(FILE);
  assert.deepEqual(uploads, [NEWEST_TLS, OLDER_TLS, NEWEST_TLS, OLDER_TLS, NEWEST_TLS, OLDER_TLS]);
});

test('a drop followed by a timeout on the older version does not try that version again', async () => {
  const destination = createDestination((tlsVersion, uploadNumber) => {
    if (tlsVersion === OLDER_TLS) return 'stall';
    return uploadNumber === 1 ? 'drop' : 'arrive';
  });
  await destination.uploadFile(FILE);
  assert.deepEqual(uploads, [NEWEST_TLS, OLDER_TLS, NEWEST_TLS]);
});
