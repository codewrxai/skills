'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** Readable and writable by the user only. */
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_FOLDER_MODE = 0o700;

/**
 * Writes a file that holds secrets. The new file is private from its first byte and replaces the old one in one step, so
 * wider rights on an older file never apply to it, and a failure leaves the old file as it was.
 * @param {string} filePath - Its folder is created when missing.
 * @param {string|Buffer} contents
 */
function writePrivateFile(filePath, contents) {
  // A link, e.g. to a folder with settings, stays a link: the file it points to is replaced.
  const realPath = fs.existsSync(filePath) ? fs.realpathSync(filePath) : filePath;
  fs.mkdirSync(path.dirname(realPath), { recursive: true, mode: PRIVATE_FOLDER_MODE });
  const temporaryPath = `${realPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, contents, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    fs.renameSync(temporaryPath, realPath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

module.exports = { writePrivateFile };
