'use strict';

/** Files that failed for the same reason share one line, also when the reason repeats each file's name. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeUploadProblem } = require('../lib/deploy/report');

/**
 * @param {string[]} relativePaths - In the order the uploads failed.
 * @param {(relativePath: string) => string} messageOf
 * @returns {string} The error text of a deploy in which each of these files failed.
 */
function errorOf(relativePaths, messageOf) {
  const failedFiles = relativePaths.map((relativePath) => ({ relativePath, message: messageOf(relativePath) }));
  return describeUploadProblem({
    uploadedFiles: [], failedFiles, unsentPaths: [], changedPaths: [], areManifestsOutdated: false, isCancelled: false, recordError: null,
  }).error;
}

/** @returns {(relativePath: string) => string} Messages as the FTP destination writes them. */
function ftpRefusal(replyOf) {
  return (relativePath) => `Could not upload ${relativePath}: The FTP server answered "${replyOf(relativePath)}".`;
}

test('a server reply that repeats the file name, in any form', () => {
  const paths = ['js/a.js', 'js/b.js', 'scenes/c.gltf'];
  const files = 'Could not upload 3 files (js/a.js, js/b.js, scenes/c.gltf)';
  const nameOf = (relativePath) => relativePath.split('/').pop();

  assert.equal(
    errorOf(paths, ftpRefusal((relativePath) => `550 ${relativePath}: Permission denied`)),
    `${files}: The FTP server answered "550 <file>: Permission denied".`,
  );
  assert.equal(
    errorOf(paths, ftpRefusal((relativePath) => `550 ${nameOf(relativePath)}: Permission denied`)),
    `${files}: The FTP server answered "550 <file>: Permission denied".`,
  );
  assert.equal(
    errorOf(paths, ftpRefusal((relativePath) => `553 Can't open "/home/site/${relativePath}".`)),
    `${files}: The FTP server answered "553 Can't open "/home/site/<file>".".`,
  );
});

test('messages about the local file, which start with its name', () => {
  assert.equal(
    errorOf(['a.js', 'b.js'], (relativePath) => `${relativePath} cannot be read (EACCES).`),
    'Could not upload 2 files (a.js, b.js): <file> cannot be read (EACCES).',
  );
});

test('the text does not depend on the order in which the uploads failed', () => {
  const messageOf = (relativePath) => `Could not upload ${relativePath}: ${relativePath < 'd' ? 'busy' : 'full'}`;
  const expected = 'Could not upload 3 files (a.js, b.js, c.js): busy\nCould not upload 2 files (d.js, e.js): full';
  assert.equal(errorOf(['a.js', 'b.js', 'c.js', 'd.js', 'e.js'], messageOf), expected);
  assert.equal(errorOf(['e.js', 'c.js', 'a.js', 'd.js', 'b.js'], messageOf), expected);
});

test('only the whole name of the file itself is replaced', () => {
  const otherFile = ftpRefusal(() => '550 data.js, a.js.map and a.json are locked');
  assert.equal(
    errorOf(['a.js', 'b.js'], otherFile),
    'Could not upload 2 files (a.js, b.js): The FTP server answered "550 data.js, a.js.map and a.json are locked".',
  );
  // A name without an ending can be a word of the reason.
  assert.equal(
    errorOf(['b.js', 'data'], ftpRefusal(() => '425 Cannot open data connection')),
    'Could not upload 2 files (b.js, data): The FTP server answered "425 Cannot open data connection".',
  );
  // Characters with a meaning in a regular expression.
  assert.equal(
    errorOf(['a+(1).js', 'b[2]$.js'], ftpRefusal((relativePath) => `550 ${relativePath}: denied`)),
    'Could not upload 2 files (a+(1).js, b[2]$.js): The FTP server answered "550 <file>: denied".',
  );
});

test('different reasons stay apart, and a single failure keeps its message', () => {
  const messageOf = ftpRefusal((relativePath) => (relativePath === 'b.js' ? '552 b.js: Disk full' : `550 ${relativePath}: Permission denied`));
  assert.equal(
    errorOf(['c.js', 'b.js', 'a.js'], messageOf),
    'Could not upload 2 files (a.js, c.js): The FTP server answered "550 <file>: Permission denied".\n'
      + 'Could not upload b.js: The FTP server answered "552 b.js: Disk full".',
  );
});
