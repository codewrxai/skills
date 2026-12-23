'use strict';

const fs = require('fs');
const path = require('path');

const { expandHome, homeDir } = require('../../paths');
const { readVariable } = require('../environment');
const { writePrivateFile } = require('../private-file');
const { UsageError } = require('../usage-error');

/** @typedef {import('../types').AwsCredentials} AwsCredentials */

/** Profile settings that need more than this command can do: a browser login, a role or another program. */
const UNSUPPORTED_PROFILE_SETTINGS = ['sso_session', 'sso_start_url', 'role_arn', 'credential_process', 'web_identity_token_file', 'login_session'];
/** Every setting that is part of a profile's keys; the last one is an old name for the session token. */
const KEY_SETTINGS = ['aws_access_key_id', 'aws_secret_access_key', 'aws_session_token', 'aws_security_token'];
/** Names that every AWS tool reads the same way, without quotes. */
const NEW_PROFILE_NAME_PATTERN = /^[A-Za-z0-9_.@+-]+$/;
const BYTE_ORDER_MARK = Buffer.from('\uFEFF').toString('latin1');

/**
 * Reads the profile name of a section's first line.
 * @param {string} line
 * @returns {string|null} Null when the line starts no section.
 */
function profileNameOf(line) {
  const header = /^\[\s*(?:profile\s+)?(.+?)\s*\]/.exec(line);
  return header && header[1];
}

/**
 * Parses an AWS credentials or config file.
 * @param {string} text
 * @returns {Map<string, Record<string, string>>} The settings by profile name.
 */
function parseProfiles(text) {
  const profiles = new Map();
  let settings = null;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    // Indented lines are the nested settings of the line above, e.g. under `s3 =`.
    if (/^\s/.test(line) || /^[#;]/.test(line)) continue;
    const profileName = profileNameOf(line);
    if (profileName !== null) {
      settings = profiles.get(profileName) || {};
      profiles.set(profileName, settings);
      continue;
    }
    const setting = /^([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (setting && settings) settings[setting[1].toLowerCase()] = setting[2].replace(/\s[#;].*$/, '').trim();
  }
  return profiles;
}

/**
 * @param {string|null} configuredPath - From its environment variable.
 * @param {string} defaultName - The file's name in `~/.aws`.
 * @returns {string}
 */
function profileFilePath(configuredPath, defaultName) {
  return configuredPath ? expandHome(configuredPath) : path.join(homeDir(), '.aws', defaultName);
}

/**
 * Reads one of the AWS files.
 * @param {string|null} configuredPath - From its environment variable.
 * @param {string} defaultName - The file's name in `~/.aws`.
 * @returns {Map<string, Record<string, string>>} Empty when the file does not exist.
 */
function readProfileFile(configuredPath, defaultName) {
  try {
    return parseProfiles(fs.readFileSync(profileFilePath(configuredPath, defaultName), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
}

/**
 * Collects a profile's settings. The config file is read too: SSO and role profiles are usually only there.
 * @param {string} profileName
 * @param {NodeJS.ProcessEnv} variables
 * @returns {Record<string, string>|null} Null when neither file has the profile.
 */
function readProfile(profileName, variables) {
  const fromConfig = readProfileFile(readVariable(variables, 'AWS_CONFIG_FILE'), 'config').get(profileName);
  const fromCredentials = readProfileFile(readVariable(variables, 'AWS_SHARED_CREDENTIALS_FILE'), 'credentials').get(profileName);
  if (!fromConfig && !fromCredentials) return null;
  const profile = { ...fromConfig, ...fromCredentials };
  // Keys come from one file as a set: a session token in the config file does not belong to keys in the other one.
  if (fromCredentials && KEY_SETTINGS.some((setting) => fromCredentials[setting])) {
    for (const setting of KEY_SETTINGS) profile[setting] = fromCredentials[setting];
  }
  return profile;
}

/**
 * Writes the command that turns a profile's login into plain keys in the environment.
 * @param {string} profileName
 * @returns {string}
 */
function exportKeysCommand(profileName) {
  const quotedName = /^[\w.@-]+$/.test(profileName) ? profileName : `"${profileName}"`;
  const exportCommand = `aws configure export-credentials --profile ${quotedName} --format`;
  return process.platform === 'win32' ? `${exportCommand} powershell | Invoke-Expression` : `eval "$(${exportCommand} env)"`;
}

/**
 * Reads the keys of a named AWS profile.
 * @param {string} profileName
 * @param {NodeJS.ProcessEnv} variables
 * @returns {AwsCredentials|null} Null when the profile does not exist.
 * @throws {Error} When the profile has no plain keys.
 */
function readProfileCredentials(profileName, variables) {
  const profile = readProfile(profileName, variables);
  if (!profile) return null;
  const { aws_access_key_id: accessKeyId, aws_secret_access_key: secretAccessKey, aws_session_token: sessionToken } = profile;
  if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey, sessionToken: sessionToken || null };
  if (UNSUPPORTED_PROFILE_SETTINGS.some((setting) => profile[setting])) {
    throw new Error(`The AWS profile "${profileName}" signs in with SSO, a role or another program, which this command cannot do. Export its keys first, then deploy again without --profile:\n  ${exportKeysCommand(profileName)}`);
  }
  throw new Error(`The AWS profile "${profileName}" has no keys. Save them with:\n  codewrx deploy login aws --profile ${profileName}`);
}

/**
 * Finds the file with the keys of the AWS profiles.
 * @param {NodeJS.ProcessEnv} variables
 * @returns {string}
 */
function credentialsFilePath(variables) {
  return profileFilePath(readVariable(variables, 'AWS_SHARED_CREDENTIALS_FILE'), 'credentials');
}

/**
 * Checks that keys can be saved for a profile, before anyone types them.
 * @param {string} profileName
 * @param {NodeJS.ProcessEnv} [variables]
 * @returns {{ filePath: string, hasKeys: boolean }} The file the keys go to, and whether the profile already has some.
 * @throws {UsageError} When the name cannot be used.
 * @throws {Error} When the profile signs in another way: with keys beside it, AWS tools would disagree on which to use.
 */
function checkProfileForKeys(profileName, variables = process.env) {
  if (!NEW_PROFILE_NAME_PATTERN.test(profileName)) {
    throw new UsageError('A profile name can hold letters, digits and . _ @ + - only, e.g. client-b.');
  }
  const profile = readProfile(profileName, variables) || {};
  if (UNSUPPORTED_PROFILE_SETTINGS.some((setting) => profile[setting])) {
    throw new Error(`The AWS profile "${profileName}" signs in with SSO, a role or another program. It was not changed. Choose another name for the keys.`);
  }
  return { filePath: credentialsFilePath(variables), hasKeys: KEY_SETTINGS.some((setting) => profile[setting]) };
}

/**
 * Puts the keys of one profile into the text of a credentials file. Every other line stays exactly as it is.
 * @param {string} text
 * @param {string} profileName
 * @param {AwsCredentials} credentials
 * @returns {string}
 */
function replaceProfileKeys(text, profileName, { accessKeyId, secretAccessKey, sessionToken }) {
  const lineEnd = text.includes('\r\n') ? '\r\n' : '\n';
  const keyLines = [`aws_access_key_id = ${accessKeyId}`, `aws_secret_access_key = ${secretAccessKey}`];
  if (sessionToken) keyLines.push(`aws_session_token = ${sessionToken}`);
  const newLines = keyLines.map((line) => line + lineEnd);

  /** @type {string[]} */
  const keptLines = [];
  let currentProfile = null;
  let headerEnd = -1;
  let oldKeysStart = -1;
  // Each line keeps its own line end.
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const sectionName = profileNameOf(line);
    if (sectionName !== null) currentProfile = sectionName;
    const settingName = (/^([^=\s]+)\s*=/.exec(line) || ['', ''])[1].toLowerCase();
    if (currentProfile === profileName && KEY_SETTINGS.includes(settingName)) {
      if (oldKeysStart === -1) oldKeysStart = keptLines.length;
      continue;
    }
    keptLines.push(line);
    if (sectionName === profileName && headerEnd === -1) headerEnd = keptLines.length;
  }

  const lastIndex = keptLines.length - 1;
  if (lastIndex >= 0 && !keptLines[lastIndex].endsWith('\n')) keptLines[lastIndex] += lineEnd;
  if (headerEnd === -1) {
    const isSeparated = lastIndex < 0 || keptLines[lastIndex].trim() === '';
    keptLines.push(...(isSeparated ? [] : [lineEnd]), `[${profileName}]${lineEnd}`, ...newLines);
  } else {
    keptLines.splice(oldKeysStart === -1 ? headerEnd : oldKeysStart, 0, ...newLines);
  }
  return keptLines.join('');
}

/**
 * Creates a profile in the AWS credentials file, or replaces its keys.
 * @param {string} profileName - Checked with `checkProfileForKeys`.
 * @param {AwsCredentials} credentials
 * @param {NodeJS.ProcessEnv} [variables]
 * @returns {string} The file they were saved in.
 * @throws {Error} When a key holds a space or line break, which would damage the file.
 */
function saveProfileKeys(profileName, credentials, variables = process.env) {
  if (Object.values(credentials).some((value) => value !== null && /[^\x21-\x7e]/.test(value))) {
    throw new Error('A key holds a space or another character that AWS keys never have. Nothing was saved.');
  }
  const filePath = credentialsFilePath(variables);
  // Latin-1 keeps every byte of the other lines, whatever encoding they were written in.
  const fileText = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'latin1') : '';
  const mark = fileText.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
  const newText = mark + replaceProfileKeys(fileText.slice(mark.length), profileName, credentials);
  writePrivateFile(filePath, Buffer.from(newText, 'latin1'));
  return filePath;
}

module.exports = { readProfileCredentials, checkProfileForKeys, saveProfileKeys };
