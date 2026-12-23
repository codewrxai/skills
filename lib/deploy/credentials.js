'use strict';

const fs = require('fs');
const path = require('path');

const { stateDir } = require('../paths');
const { readProfileCredentials } = require('./aws/profiles');
const { readVariable } = require('./environment');
const { writePrivateFile } = require('./private-file');
const { askLogin } = require('./terminal-prompt');

/** @typedef {import('./types').AwsCredentials} AwsCredentials */
/** @typedef {import('./types').FtpCredentials} FtpCredentials */
/** @typedef {import('./terminal-prompt').Terminal} Terminal */

/**
 * The logins saved by `codewrx deploy login`.
 * @typedef {object} SavedLogins
 * @property {Record<string, AwsCredentials>} aws - By bucket, see `awsLoginName`.
 * @property {Record<string, FtpCredentials>} ftp - By normalized FTP address (`FtpSettings.address`).
 */

/** Temporary AWS keys start with this and only work with their session token. */
const TEMPORARY_KEY_PREFIX = 'ASIA';

// ---------------------------------------------------------------------------------------------------------------------
// Saved logins

/**
 * The file the logins are saved in.
 * @returns {string}
 */
function savedLoginsPath() {
  return path.join(stateDir('global'), 'deploy-credentials.json');
}

/**
 * True when every value is a text that is not empty.
 * @param {...unknown} values
 * @returns {boolean}
 */
function areTexts(...values) {
  return values.every((value) => typeof value === 'string' && value !== '');
}

/**
 * The name an AWS login is saved under: its bucket. Storage of another provider can have a bucket with the same name, so
 * its address is part of the name.
 * @param {{ bucket?: string|null, endpoint?: string|null }} settings - From `AwsSettings`.
 * @returns {string|null} Null when no bucket is known.
 */
function awsLoginName({ bucket = null, endpoint = null }) {
  if (bucket === null) return null;
  return endpoint ? `${endpoint}/${bucket}` : bucket;
}

/**
 * Reads the saved logins. A missing or damaged file counts as no logins: saving one again repairs it.
 * @returns {SavedLogins}
 * @throws {Error} When the file exists but may not be read.
 */
function readSavedLogins() {
  let contents = {};
  try {
    contents = JSON.parse(fs.readFileSync(savedLoginsPath(), 'utf8')) || {};
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const { aws, ftp } = contents;
  const awsEntries = Object.entries(aws || {}).filter(([, login]) => Boolean(login) && areTexts(login.accessKeyId, login.secretAccessKey));
  const ftpEntries = Object.entries(ftp || {}).filter(([, login]) => Boolean(login) && areTexts(login.username, login.password));
  return {
    aws: Object.fromEntries(awsEntries.map(([name, { accessKeyId, secretAccessKey, sessionToken }]) => [name, { accessKeyId, secretAccessKey, sessionToken: sessionToken || null }])),
    ftp: Object.fromEntries(ftpEntries.map(([address, login]) => [address, { username: login.username, password: login.password }])),
  };
}

/**
 * Writes the saved logins, or removes the file when none is left.
 * @param {SavedLogins} logins
 */
function writeSavedLogins(logins) {
  const filePath = savedLoginsPath();
  if (!Object.keys(logins.aws).length && !Object.keys(logins.ftp).length) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  writePrivateFile(filePath, JSON.stringify(logins, null, 2));
}

/**
 * Saves a login for later deploys, replacing the one before it.
 * @param {'aws'|'ftp'} kind
 * @param {AwsCredentials|FtpCredentials} credentials
 * @param {string} name - What the login belongs to: `awsLoginName`, or the normalized FTP address.
 * @returns {string} The file it was saved in.
 */
function saveLogin(kind, credentials, name) {
  const logins = readSavedLogins();
  logins[kind][name] = credentials;
  writeSavedLogins(logins);
  return savedLoginsPath();
}

/**
 * Removes saved logins.
 * @param {'aws'|'ftp'} kind
 * @param {string} [name] - The one login to forget, named as in `saveLogin`; without it every login of that kind is
 *   removed.
 * @returns {string[]} The names of the removed logins. Empty when nothing was saved.
 */
function removeLogin(kind, name) {
  const logins = readSavedLogins();
  const removedNames = Object.keys(logins[kind]).filter((savedName) => name === undefined || savedName === name);
  for (const savedName of removedNames) delete logins[kind][savedName];
  if (removedNames.length) writeSavedLogins(logins);
  return removedNames;
}

// ---------------------------------------------------------------------------------------------------------------------
// AWS

/**
 * Reads the keys from the standard AWS environment variables.
 * @param {NodeJS.ProcessEnv} variables
 * @returns {AwsCredentials|null} Null when neither key is set.
 * @throws {Error} When only one of the two keys is set.
 */
function readEnvironmentKeys(variables) {
  const accessKeyId = readVariable(variables, 'AWS_ACCESS_KEY_ID');
  const secretAccessKey = readVariable(variables, 'AWS_SECRET_ACCESS_KEY');
  if (!accessKeyId && !secretAccessKey) return null;
  if (!accessKeyId) throw new Error('AWS_SECRET_ACCESS_KEY is set but AWS_ACCESS_KEY_ID is not. Set both, or neither.');
  if (!secretAccessKey) throw new Error('AWS_ACCESS_KEY_ID is set but AWS_SECRET_ACCESS_KEY is not. Set both, or neither.');
  return { accessKeyId, secretAccessKey, sessionToken: readVariable(variables, 'AWS_SESSION_TOKEN') };
}

/**
 * Finds the AWS keys (FR10): the environment variables, then the login saved for the bucket. The AWS credentials file is
 * read only when a profile is named, and then it is the only source looked at (P6): using its default profile unasked
 * could reach the wrong account.
 * @param {{ profile?: string|null, bucket?: string|null, endpoint?: string|null }} [settings] - From `AwsSettings`.
 * @param {NodeJS.ProcessEnv} [variables]
 * @returns {{ credentials: AwsCredentials, source: string }|null} `source` is safe to print. Null when there are none.
 * @throws {Error} When the profile is missing or unusable, or only half of the variables is set.
 */
function findAwsCredentials({ profile = null, bucket = null, endpoint = null } = {}, variables = process.env) {
  if (profile) {
    const credentials = readProfileCredentials(profile, variables);
    if (!credentials) throw new Error(`There is no AWS profile named "${profile}" in the AWS credentials file. Create it with:\n  codewrx deploy login aws --profile ${profile}`);
    return { credentials, source: `AWS profile "${profile}"` };
  }
  const environmentKeys = readEnvironmentKeys(variables);
  if (environmentKeys) return { credentials: environmentKeys, source: 'environment variables' };

  const loginName = awsLoginName({ bucket, endpoint });
  const logins = readSavedLogins().aws;
  if (loginName === null || !Object.hasOwn(logins, loginName)) return null;
  return { credentials: logins[loginName], source: 'saved login' };
}

// ---------------------------------------------------------------------------------------------------------------------
// FTP

/**
 * Finds the saved login of an address: its own, else the one of the closest parent folder on the same server and port.
 * @param {string} address - Normalized.
 * @param {string|null} username - When known, only a login of this user counts.
 * @returns {FtpCredentials|null}
 */
function findSavedFtpLogin(address, username) {
  const logins = readSavedLogins().ftp;
  const [closestAddress] = Object.keys(logins)
    .filter((savedAddress) => address === savedAddress || address.startsWith(`${savedAddress}/`))
    .filter((savedAddress) => !username || logins[savedAddress].username === username)
    .sort((firstAddress, secondAddress) => secondAddress.length - firstAddress.length);
  return closestAddress === undefined ? null : logins[closestAddress];
}

/**
 * Tells which FTP user a deploy signs in as, when that is known before a login is found.
 * @param {{ username?: string|null }} settings - `FtpSettings.username`.
 * @param {NodeJS.ProcessEnv} [variables]
 * @returns {string|null}
 */
function knownFtpUsername({ username = null }, variables = process.env) {
  return username || readVariable(variables, 'CODEWRX_FTP_USERNAME');
}

/**
 * Finds the FTP login (FR10): the environment variables, then the saved login.
 * @param {{ address: string, username?: string|null }} settings - From `FtpSettings`.
 * @param {NodeJS.ProcessEnv} [variables]
 * @returns {{ credentials: FtpCredentials, source: string }|null} `source` is safe to print. Null when there is none.
 * @throws {Error} When the variables hold a password but nothing names its user.
 */
function findFtpCredentials({ address, username = null }, variables = process.env) {
  const environmentUsername = readVariable(variables, 'CODEWRX_FTP_USERNAME');
  const environmentPassword = readVariable(variables, 'CODEWRX_FTP_PASSWORD');
  const wantedUsername = knownFtpUsername({ username }, variables);
  if (environmentPassword && !wantedUsername) {
    throw new Error('CODEWRX_FTP_PASSWORD is set but the user name is not. Set CODEWRX_FTP_USERNAME, or pass --username <name>.');
  }
  // A password set for another user is never sent for this one.
  const isPasswordForUser = !username || !environmentUsername || environmentUsername === username;
  if (environmentPassword && isPasswordForUser) {
    return { credentials: { username: wantedUsername, password: environmentPassword }, source: 'environment variables' };
  }
  const savedLogin = findSavedFtpLogin(address, wantedUsername);
  return savedLogin && { credentials: savedLogin, source: 'saved login' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Asking

/**
 * Asks for AWS keys, hidden; without a terminal, reads them from the input, one per line.
 * @param {Terminal} [terminal]
 * @returns {Promise<AwsCredentials>}
 * @throws {Error} When a value is empty or the user cancels.
 */
async function askAwsCredentials(terminal) {
  const answers = await askLogin([
    { name: 'accessKeyId', label: 'AWS access key ID', isHidden: true },
    { name: 'secretAccessKey', label: 'AWS secret access key', isHidden: true },
    {
      name: 'sessionToken',
      label: 'AWS session token',
      isHidden: true,
      isNeeded: ({ accessKeyId }) => accessKeyId.trim().startsWith(TEMPORARY_KEY_PREFIX),
    },
  ], terminal);
  return {
    accessKeyId: answers.accessKeyId.trim(),
    secretAccessKey: answers.secretAccessKey.trim(),
    sessionToken: answers.sessionToken ? answers.sessionToken.trim() : null,
  };
}

/**
 * Asks for an FTP login, with the password hidden; without a terminal, reads it from the input, one value per line.
 * @param {string|null} username - When known, only the password is asked for.
 * @param {Terminal} [terminal]
 * @returns {Promise<FtpCredentials>}
 * @throws {Error} When a value is empty or the user cancels.
 */
async function askFtpCredentials(username, terminal) {
  const answers = await askLogin([
    { name: 'username', label: 'FTP user name', isHidden: false, isNeeded: () => !username },
    { name: 'password', label: 'FTP password', isHidden: true },
  ], terminal);
  return { username: username || answers.username.trim(), password: answers.password };
}

module.exports = {
  awsLoginName,
  findAwsCredentials,
  findFtpCredentials,
  knownFtpUsername,
  askAwsCredentials,
  askFtpCredentials,
  saveLogin,
  removeLogin,
  savedLoginsPath,
};
