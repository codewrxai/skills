'use strict';

/**
 * Unity's FTP window, or any other FTP program, can replace files without updating the checksum.json that
 * `codewrx deploy ftp` keeps on the server. Such a file is newer than the record, so its entry must not be trusted.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDeployPlan, readRemoteState } = require('../lib/deploy/deploy-plan');
const { parseMachineListing, parseModifiedTime } = require('../lib/deploy/ftp/ftp-listing');

const SIZE_BYTES = 9;

/**
 * @param {string} relativePath
 * @param {string} md5Hash
 * @returns {import('../lib/deploy/types').DeployFile}
 */
function localFile(relativePath, md5Hash) {
  return {
    relativePath, md5Hash, absolutePath: `/dist/${relativePath}`, contents: null, sizeBytes: SIZE_BYTES,
    contentType: 'application/octet-stream', contentEncoding: null, group: 'content',
  };
}

/**
 * A destination that holds every recorded file with the right size.
 * @param {Record<string, string>} recordedHashes - By path.
 * @param {string[]} [changedPaths] - Files written after the record; absent for a destination that cannot tell.
 * @returns {object} The parts of a DeployDestination that planning uses.
 */
function destinationWith(recordedHashes, changedPaths) {
  return {
    recordKeyPrefix: '',
    readRecord: async () => JSON.stringify(Object.entries(recordedHashes).map(([key, hash]) => ({ key, hash }))),
    listFiles: async (paths) => ({
      fileSizes: new Map(paths.filter((name) => name in recordedHashes).map((name) => [name, SIZE_BYTES])),
      extraFileCount: 0,
      ...(changedPaths === undefined ? {} : { changedPaths: new Set(paths.filter((name) => changedPaths.includes(name))) }),
    }),
  };
}

/**
 * @param {object} destination
 * @param {import('../lib/deploy/types').DeployFile[]} files
 * @returns {Promise<import('../lib/deploy/deploy-plan').DeployPlan>}
 */
async function planFor(destination, files) {
  return createDeployPlan({ files, remoteState: await readRemoteState(destination, files), comparesSize: true });
}

test('a file written after the record is uploaded although its hash and size match', async () => {
  const files = [localFile('app.js', 'aa'), localFile('level.bin', 'bb')];
  const plan = await planFor(destinationWith({ 'app.js': 'aa', 'level.bin': 'bb' }, ['level.bin']), files);
  assert.deepEqual(plan.uploads.map(({ file, reason }) => [file.relativePath, reason]), [['level.bin', 'changed on server']]);
  assert.deepEqual(plan.skippedFiles.map((file) => file.relativePath), ['app.js']);
});

test('a changed file outside the source folder loses its entry, so the next record does not vouch for it', async () => {
  const destination = destinationWith({ 'app.js': 'aa', 'other/level.bin': 'bb', 'other/kept.bin': 'cc' }, ['other/level.bin']);
  const plan = await planFor(destination, [localFile('app.js', 'aa')]);
  assert.deepEqual([...plan.recordEntries.keys()], ['app.js', 'other/kept.bin']);
});

test('a destination that cannot tell keeps trusting the record', async () => {
  const plan = await planFor(destinationWith({ 'app.js': 'aa' }), [localFile('app.js', 'aa')]);
  assert.deepEqual(plan.uploads, []);
});

test('modified times are read from listings and compare in order', () => {
  const [record, level, untimed] = parseMachineListing([
    'type=file;size=2;modify=20261222093000; checksum.json',
    'Type=file;Size=9;Modify=20261222093001.250; level.bin',
    'type=file;size=9; untimed.bin',
  ].join('\r\n'));
  assert.ok(level.modifiedTime > record.modifiedTime);
  assert.equal(untimed.modifiedTime, null);
  assert.equal(parseModifiedTime('yesterday'), null);
});
