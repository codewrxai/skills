'use strict';

const fs = require('fs');
const path = require('path');

const { expandHome } = require('../paths');
const { AWS_REGIONS, isKnownRegion, resolveRegion } = require('./aws/regions');
const { createRedactor, shorten } = require('./redact');
const { CONFIG_FOLDER, findUnityProject, readJsonObject } = require('./unity-project');
const { UsageError } = require('./usage-error');

/** @typedef {import('./types').ResolvedDeploy} ResolvedDeploy */
/** @typedef {import('./types').AwsSettings} AwsSettings */
/** @typedef {import('./types').FtpSettings} FtpSettings */
/** @typedef {import('./types').UnityProject} UnityProject */
/** @typedef {import('./args').DeployArguments} DeployArguments */
/** @typedef {import('./args').DeployOptions} DeployOptions */

/**
 * Where the command runs.
 * @typedef {object} DeployEnvironment
 * @property {string} currentFolder - Absolute path.
 * @property {NodeJS.ProcessEnv} variables - The environment variables.
 */

/**
 * A `deploy.json` that was found and read.
 * @typedef {object} DeployConfig
 * @property {string} filePath
 * @property {string} baseFolder - What its relative folders are relative to.
 * @property {UnityProject|null} unityProject - The project the file belongs to.
 * @property {{ aws: Record<string, any>[], ftp: Record<string, any>[] }} targets
 */

/**
 * One line of `codewrx deploy targets`. Every property is safe to print, except `loginSettings`.
 * @typedef {object} TargetSummary
 * @property {'aws'|'ftp'} kind
 * @property {string} name
 * @property {string|null} destinationUrl
 * @property {string|null} region - AWS only.
 * @property {string|null} bucket - AWS only, shortened.
 * @property {string|null} distributionId - AWS only, shortened.
 * @property {string|null} server - FTP only: host and port.
 * @property {string|null} remotePath - The folder inside the bucket or on the server.
 * @property {string|null} sourceFolder - Absolute path; null when the target needs `--folder`.
 * @property {boolean} hasSourceFolder - True when that folder exists.
 * @property {AwsSettings|FtpSettings|null} loginSettings - To look up the login; null when the target has a problem.
 * @property {string|null} problem - Why the target cannot be deployed as it is.
 */

const CONFIG_FILE_NAME = 'deploy.json';
const DEFAULT_REGION = 'us-east-1';
const DEFAULT_FTP_PORT = 21;
const DEFAULT_FTP_TIMEOUT_SECONDS = 30;
const PLATFORM_NAMES = { aws: 'AWS', ftp: 'FTP' };
/** The `deploy.json` field that names a target, per platform. */
const NAME_FIELDS = { aws: 'deployType', ftp: 'deploy' };
/** The option that names a destination on its own, per platform (FR4). */
const DESTINATION_OPTIONS = { aws: 'bucket', ftp: 'address' };

const BUCKET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,253}[A-Za-z0-9]$/;
const DISTRIBUTION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Field names that look like a key or password, compared in lower case without punctuation. */
const SECRET_FIELD_PATTERN = /password|passwd|passphrase|secret|accesskey|privatekey|apikey|token|credential/;
/** The ready-made permission sets S3 knows. */
const CANNED_ACLS = [
  'private', 'public-read', 'public-read-write', 'authenticated-read',
  'aws-exec-read', 'bucket-owner-read', 'bucket-owner-full-control',
];

/**
 * The environment of the running process.
 * @returns {DeployEnvironment}
 */
function processEnvironment() {
  return { currentFolder: process.cwd(), variables: process.env };
}

// ---------------------------------------------------------------------------------------------------------------------
// deploy.json

/**
 * Resolves a folder or file name typed by the user or written in `deploy.json`.
 * @param {string} baseFolder - What a relative name is relative to.
 * @param {string} name - May start with `~`.
 * @returns {string} Absolute path.
 */
function resolvePath(baseFolder, name) {
  return path.resolve(baseFolder, expandHome(name.trim()));
}

/**
 * True when the path is an existing file.
 * @param {string} filePath
 * @returns {boolean}
 */
function isFile(filePath) {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

/**
 * True when the path is an existing folder.
 * @param {string} folder
 * @returns {boolean}
 */
function isFolder(folder) {
  return fs.existsSync(folder) && fs.statSync(folder).isDirectory();
}

/**
 * Finds `deploy.json` (FR3): `--config`, the current folder, then the Unity project around it.
 * @param {string|undefined} configOption
 * @param {string} currentFolder
 * @returns {string|null} Absolute path; null when there is none.
 * @throws {UsageError} When `--config` names no file.
 */
function findConfigFile(configOption, currentFolder) {
  if (configOption !== undefined) {
    const filePath = resolvePath(currentFolder, configOption);
    if (!isFile(filePath)) throw new UsageError(`--config: no such file: ${filePath}`);
    return filePath;
  }
  const localFile = path.join(currentFolder, CONFIG_FILE_NAME);
  if (isFile(localFile)) return localFile;
  const unityProject = findUnityProject(currentFolder);
  const unityFile = unityProject && path.join(unityProject.rootFolder, CONFIG_FOLDER, CONFIG_FILE_NAME);
  return unityFile && isFile(unityFile) ? unityFile : null;
}

/**
 * Reads the targets of one platform.
 * @param {Record<string, any>} contents - The parsed `deploy.json`.
 * @param {'aws'|'ftp'} kind
 * @param {string} filePath - For the message.
 * @returns {Record<string, any>[]} Empty when the list is missing or empty.
 * @throws {UsageError} When the value is not a list of objects.
 */
function readTargetList(contents, kind, filePath) {
  const list = contents[kind];
  if (list === undefined || list === null) return [];
  const isTargetList = Array.isArray(list) && list.every((target) => target && typeof target === 'object' && !Array.isArray(target));
  if (!isTargetList) throw new UsageError(`${filePath}: "${kind}" must be a list of targets.`);
  return list;
}

/**
 * Finds and reads `deploy.json`.
 * @param {DeployOptions} options
 * @param {DeployEnvironment} environment
 * @returns {DeployConfig|null} Null when there is no `deploy.json`.
 * @throws {UsageError} When `--config` names no file, or the file cannot be used.
 */
function loadDeployConfig(options, environment) {
  const filePath = findConfigFile(options.config, environment.currentFolder);
  if (!filePath) return null;
  const contents = readJsonObject(filePath);
  if (!contents) throw new UsageError(`${filePath} does not exist any more.`);
  const unityProject = findUnityProject(path.dirname(filePath));
  return {
    filePath,
    baseFolder: unityProject ? unityProject.rootFolder : path.dirname(filePath),
    unityProject,
    targets: { aws: readTargetList(contents, 'aws', filePath), ftp: readTargetList(contents, 'ftp', filePath) },
  };
}

/**
 * Reads a text field of a target.
 * @param {Record<string, any>|null} target - Null when no target is used.
 * @param {string} field
 * @returns {string|undefined} Trimmed; undefined when absent or blank, which means "not set" to the exporter too.
 * @throws {UsageError} When the field holds something other than text.
 */
function readText(target, field) {
  const value = target ? target[field] : undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new UsageError(`${CONFIG_FILE_NAME}: "${field}" must be text in quotes.`);
  return value.trim() || undefined;
}

/**
 * Reads a true/false field of a target.
 * @param {Record<string, any>|null} target
 * @param {string} field
 * @returns {boolean|undefined} Undefined when absent.
 * @throws {UsageError} When the field holds something else.
 */
function readBoolean(target, field) {
  const value = target ? target[field] : undefined;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new UsageError(`${CONFIG_FILE_NAME}: "${field}" must be true or false, without quotes.`);
  return value;
}

/**
 * Reads the FTP timeout of a target.
 * @param {Record<string, any>|null} target
 * @returns {number|undefined} Seconds; undefined when absent.
 * @throws {UsageError} When it is not a number above zero.
 */
function readTimeout(target) {
  const value = target ? target.timeout : undefined;
  if (value === undefined || value === null) return undefined;
  if (Number.isFinite(value) && value > 0) return value;
  throw new UsageError(`${CONFIG_FILE_NAME}: "timeout" must be a number of seconds above 0.`);
}

/**
 * Reads the file patterns a target leaves out.
 * @param {Record<string, any>|null} target
 * @returns {string[]}
 * @throws {UsageError} When it is not a list of texts.
 */
function readExcludePatterns(target) {
  const value = target ? target.exclude : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((pattern) => typeof pattern === 'string')) {
    throw new UsageError(`${CONFIG_FILE_NAME}: "exclude" must be a list of patterns, e.g. ["*.map"].`);
  }
  return value.filter((pattern) => pattern.trim());
}

/**
 * The name of a target, for lists and messages.
 * @param {Record<string, any>} target
 * @param {'aws'|'ftp'} kind
 * @returns {string}
 */
function nameOf(target, kind) {
  const name = target[NAME_FIELDS[kind]];
  return typeof name === 'string' ? name : '';
}

/**
 * Picks the target to use (FR4).
 * @param {DeployConfig} config
 * @param {'aws'|'ftp'} kind
 * @param {string|undefined} targetName - From `--target`.
 * @returns {Record<string, any>}
 * @throws {UsageError} When there is no such target, or several and no name; the message lists the names.
 */
function pickTarget(config, kind, targetName) {
  const targets = config.targets[kind];
  const platform = PLATFORM_NAMES[kind];
  if (!targets.length) {
    throw new UsageError(`${config.filePath} has no targets for ${platform}. Add one to its "${kind}" list, or name the destination with --${DESTINATION_OPTIONS[kind]}.`);
  }
  const quotedNames = targets.map((target) => `"${nameOf(target, kind)}"`).join(', ');
  if (targetName === undefined) {
    if (targets.length === 1) return targets[0];
    throw new UsageError(`Several ${platform} targets in ${config.filePath}. Pass --target with one of: ${quotedNames}`);
  }
  const matches = targets.filter((target) => nameOf(target, kind) === targetName);
  if (!matches.length) throw new UsageError(`Unknown ${platform} target "${targetName}". Pass --target with one of: ${quotedNames}`);
  if (matches.length > 1) throw new UsageError(`${config.filePath} has ${matches.length} ${platform} targets named "${targetName}". Give each its own name.`);
  return matches[0];
}

/**
 * Warns about keys and passwords in a target; the values are never used or shown.
 * @param {Record<string, any>|null} target
 * @param {'aws'|'ftp'} kind
 * @returns {string[]}
 */
function secretFieldWarnings(target, kind) {
  if (!target) return [];
  return Object.keys(target)
    .filter((field) => SECRET_FIELD_PATTERN.test(field.toLowerCase().replace(/[^a-z0-9]/g, '')))
    .filter((field) => target[field] !== null && target[field] !== '')
    .map((field) => `${CONFIG_FILE_NAME} holds "${field}", which looks like a key or password. It is not used. Remove it, and save the login with \`codewrx deploy login ${kind}\`.`);
}

/**
 * Finds the target a command works on. Options that name a destination without `--target` leave `deploy.json` unread.
 * @param {'aws'|'ftp'} kind
 * @param {DeployOptions} options
 * @param {DeployEnvironment} environment
 * @param {keyof DeployOptions} destinationOption - The option that names a destination on its own.
 * @returns {{ config: DeployConfig|null, target: Record<string, any>|null }}
 * @throws {UsageError} When neither the options nor a `deploy.json` name a destination.
 */
function selectTarget(kind, options, environment, destinationOption = DESTINATION_OPTIONS[kind]) {
  if (options[destinationOption] && options.target === undefined) return { config: null, target: null };
  const config = loadDeployConfig(options, environment);
  if (!config) {
    throw new UsageError(`No ${CONFIG_FILE_NAME} found. Name the destination with --${destinationOption}, pass --config <file>, or write a starter file with \`codewrx deploy init\`.`);
  }
  return { config, target: pickTarget(config, kind, options.target) };
}

/**
 * Gives the option's value when the option was given, else the target's.
 * @template Value
 * @param {Value|undefined} optionValue
 * @param {Value|undefined} targetValue
 * @returns {Value|null} Null when neither is set. An option given as empty clears the target's value.
 */
function choose(optionValue, targetValue) {
  if (optionValue !== undefined) return typeof optionValue === 'string' ? optionValue.trim() || null : optionValue;
  return targetValue === undefined ? null : targetValue;
}

// ---------------------------------------------------------------------------------------------------------------------
// AWS

/**
 * Checks a custom S3 endpoint.
 * @param {string|null} endpoint
 * @returns {string|null} Without a trailing `/`.
 * @throws {UsageError} When it is not a plain http(s) address.
 */
function normalizeEndpoint(endpoint) {
  if (endpoint === null) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new UsageError('--endpoint must be a full address, e.g. https://storage.example.com');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UsageError('--endpoint must start with https:// or http://');
  if (url.username || url.password) throw new UsageError('--endpoint must not hold a login. Save the keys with `codewrx deploy login aws`.');
  if (url.search || url.hash) throw new UsageError('--endpoint must not hold "?" or "#".');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Picks the region (P5): option, target, the AWS variables, then us-east-1.
 * @param {DeployOptions} options
 * @param {Record<string, any>|null} target
 * @param {NodeJS.ProcessEnv} variables
 * @param {boolean} hasEndpoint - With a custom endpoint any region word is accepted.
 * @returns {string}
 * @throws {UsageError} When the region is neither known nor written like an AWS region.
 */
function resolveRegionSetting(options, target, variables, hasEndpoint) {
  const regionName = choose(options.region, readText(target, 'regionName'))
    || variables.AWS_REGION || variables.AWS_DEFAULT_REGION || DEFAULT_REGION;
  const region = resolveRegion(regionName, { allowCustom: hasEndpoint });
  if (region) return region;
  throw new UsageError(`Unknown region "${regionName}". Use one of: ${AWS_REGIONS.join(', ')} (or the exporter's form, e.g. USEast1). A region on another AWS domain, such as China, also needs --endpoint.`);
}

/**
 * Turns the remote path into the start of every S3 key, exactly as the exporter does (`NormalizeKeyPrefix`), so both
 * tools write the same keys and can share a target. A leading `/` is therefore kept; see {@link remotePathWarnings}.
 * @param {string|null} remotePath - Empty or `/` is the bucket root.
 * @returns {string} '' or a path ending in `/`.
 */
function keyPrefixOf(remotePath) {
  const trimmedPath = (remotePath || '').trim();
  if (trimmedPath === '' || trimmedPath === '/') return '';
  return trimmedPath.endsWith('/') ? trimmedPath : `${trimmedPath}/`;
}

/**
 * Warns about a remote path that starts with `/`: S3 makes the slash part of every file's name.
 * @param {AwsSettings|null} settings - Null for an FTP deploy.
 * @returns {string[]}
 */
function remotePathWarnings(settings) {
  if (!settings || !settings.keyPrefix.startsWith('/')) return [];
  return ['The remote path starts with "/", so S3 stores the files under a folder with an empty name, as the Unity exporter does. The site address may not reach them; remove the leading "/" unless that is what you want.'];
}

/**
 * Warns about a region that is accepted only for its form: it is newer than the list, or misspelled.
 * @param {AwsSettings|null} settings - Null for an FTP deploy.
 * @returns {string[]}
 */
function regionWarnings(settings) {
  if (!settings || settings.endpoint !== null || isKnownRegion(settings.region)) return [];
  return [`Region "${settings.region}" is not in this version's list of AWS regions. It is used as written; check the spelling if the bucket cannot be reached.`];
}

/**
 * Checks a CloudFront distribution ID.
 * @param {string|null} distributionId
 * @returns {string|null}
 * @throws {UsageError} When it is an address or something else that is not an ID.
 */
function checkDistributionId(distributionId) {
  if (distributionId === null || DISTRIBUTION_ID_PATTERN.test(distributionId)) return distributionId;
  throw new UsageError('The CloudFront value must be the distribution ID, e.g. E1234567890, not its address.');
}

/**
 * Checks a value that is sent as an HTTP header.
 * @param {string|null} cacheControl
 * @returns {string|null}
 * @throws {UsageError} When it holds a line break or another character a header cannot carry.
 */
function checkCacheControl(cacheControl) {
  if (cacheControl === null || /^[\x20-\x7e]+$/.test(cacheControl)) return cacheControl;
  throw new UsageError('The cache control value must be plain text on one line, e.g. "public, max-age=3600".');
}

/**
 * Checks the ready-made permission set of the uploaded files.
 * @param {string|null} cannedAcl
 * @returns {string|null}
 * @throws {UsageError} When S3 does not know it.
 */
function checkCannedAcl(cannedAcl) {
  if (cannedAcl === null || CANNED_ACLS.includes(cannedAcl)) return cannedAcl;
  throw new UsageError(`Unknown ACL "${cannedAcl}". Use one of: ${CANNED_ACLS.join(', ')}`);
}

/**
 * Checks a bucket name.
 * @param {string} bucket
 * @returns {string}
 * @throws {UsageError} When it is an address, holds a folder, or is no bucket name at all.
 */
function checkBucketName(bucket) {
  if (BUCKET_NAME_PATTERN.test(bucket)) return bucket;
  throw new UsageError('The bucket must be its plain name, e.g. my-bucket: no s3://, no folder and no spaces. The folder goes in --remote-path.');
}

/**
 * Chooses the custom S3 endpoint: option, target, then the AWS variable.
 * @param {DeployOptions} options
 * @param {Record<string, any>|null} target
 * @param {NodeJS.ProcessEnv} variables
 * @returns {string|null} Null for Amazon S3 itself.
 * @throws {UsageError} When it is not a plain http(s) address.
 */
function resolveEndpoint(options, target, variables) {
  return normalizeEndpoint(choose(options.endpoint, readText(target, 'endpoint')) || variables.AWS_ENDPOINT_URL_S3 || null);
}

/**
 * Merges options, target and defaults into the AWS settings.
 * @param {DeployOptions} options
 * @param {Record<string, any>|null} target
 * @param {NodeJS.ProcessEnv} variables
 * @returns {AwsSettings}
 * @throws {UsageError}
 */
function resolveAwsSettings(options, target, variables) {
  const bucket = choose(options.bucket, readText(target, 'bucketName'));
  if (!bucket) throw new UsageError(`The target has no bucket. Set "bucketName" in ${CONFIG_FILE_NAME}, or pass --bucket <name>.`);
  checkBucketName(bucket);
  const endpoint = resolveEndpoint(options, target, variables);
  const invalidate = choose(options.invalidate, readBoolean(target, 'invalidate'));
  return {
    region: resolveRegionSetting(options, target, variables, endpoint !== null),
    bucket,
    keyPrefix: keyPrefixOf(choose(options.remotePath, readText(target, 'remotePath'))),
    distributionId: checkDistributionId(choose(options.cloudfront, readText(target, 'cloudFront'))),
    endpoint,
    profile: choose(options.profile, readText(target, 'profile')),
    cacheControl: checkCacheControl(choose(options.cacheControl, readText(target, 'cacheControl'))),
    cannedAcl: checkCannedAcl(choose(options.acl, readText(target, 'acl'))),
    invalidate: invalidate === null ? true : invalidate,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// FTP

/**
 * Decodes one folder name of an FTP address. A stray `%` is kept as it is.
 * @param {string} encodedName
 * @returns {string}
 */
function decodeFolderName(encodedName) {
  try {
    return decodeURIComponent(encodedName);
  } catch {
    return encodedName;
  }
}

/**
 * Reads the remote folder of an FTP address (P7): relative to the login folder, or absolute when it starts with `%2F`.
 * @param {string} addressPath - The address after the server, e.g. `/public_html/my%20game/`.
 * @returns {string} e.g. `public_html/my game`; '' is the login folder and `/` the server's root.
 * @throws {UsageError} When the folder holds `..` or a line break.
 */
function remoteFolderOf(addressPath) {
  const decodedPath = addressPath.split('/').map(decodeFolderName).join('/');
  const isAbsolute = /^\/*%2f/i.test(addressPath);
  const names = decodedPath.split('/').filter((name) => name !== '' && name !== '.');
  if (names.includes('..')) throw new UsageError('The FTP address must not contain "..". Write the folder itself.');
  if (/[\r\n\0]/.test(decodedPath)) throw new UsageError('The FTP address must not contain a line break.');
  return `${isAbsolute ? '/' : ''}${names.join('/')}`;
}

/**
 * Writes the one form of an FTP address used for display and as the key of a saved login.
 * @param {string} server - Host, with its port when it is not the default one.
 * @param {string} remoteFolder
 * @returns {string} Without a login and without a trailing `/`.
 */
function formatFtpAddress(server, remoteFolder) {
  const encodedNames = remoteFolder.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  if (remoteFolder.startsWith('/')) return `ftp://${server}/%2F${encodedNames}`;
  return encodedNames ? `ftp://${server}/${encodedNames}` : `ftp://${server}`;
}

/**
 * Refuses the addresses of protocols that are not FTP.
 * @param {string} address
 * @throws {UsageError} The message never repeats the address: it may hold a password.
 */
function checkFtpProtocol(address) {
  const protocol = (/^([a-z][a-z0-9+.-]*):\/\//i.exec(address) || [])[1];
  if (!protocol) throw new UsageError('The FTP address must start with ftp://, e.g. ftp://ftp.example.com/public_html');
  switch (protocol.toLowerCase()) {
    case 'ftp':
      return;
    case 'sftp':
      throw new UsageError('sftp:// is not supported: SFTP is a different protocol (file transfer over SSH), not FTP. Use the server\'s ftp:// address.');
    case 'ftps':
      throw new UsageError('ftps:// is not supported: use ftp:// with --secure, which encrypts the login and the files (it is the default).');
    default:
      throw new UsageError(`${protocol}:// is not an FTP address. It must start with ftp://`);
  }
}

/**
 * Reads an FTP address.
 * @param {string} address - `ftp://server[:port]/folder`; a user name in front of the server is accepted.
 * @returns {{ address: string, hostName: string, port: number, remoteFolder: string, username: string|null }}
 * @throws {UsageError} When it is not an FTP address or may hold a password. The message never repeats the address.
 */
function parseFtpAddress(address) {
  checkFtpProtocol(address);
  // Split by hand: a URL parser would cut the folder at "#" or "?".
  const [, authority, addressPath] = /^[^:]+:\/\/([^/]*)([^]*)$/.exec(address);
  const loginText = authority.slice(0, Math.max(authority.lastIndexOf('@'), 0));
  if (loginText.includes(':')) {
    throw new UsageError('The FTP address holds a password. Remove it, and save the login once with `codewrx deploy login ftp`.');
  }
  // A password with a "/" in it ends the server part early and puts its "@" in the folder. A port and a folder name
  // with "@" look the same, so the message covers both.
  const hasSplitPassword = authority.includes(':') && addressPath.includes('@');
  if (hasSplitPassword) {
    throw new UsageError('The FTP address holds a password, or a folder name with "@". Remove a password, and save the login once with `codewrx deploy login ftp`. In a folder name, write "@" as %40.');
  }
  let url;
  try {
    url = new URL(`ftp://${authority}`);
  } catch {
    throw new UsageError('The FTP address has no valid server name or port. Write it as ftp://server[:port]/folder');
  }
  if (!url.hostname || url.port === '0') throw new UsageError('The FTP address has no valid server name or port. Write it as ftp://server[:port]/folder');
  const remoteFolder = remoteFolderOf(addressPath);
  return {
    address: formatFtpAddress(url.host, remoteFolder),
    hostName: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : DEFAULT_FTP_PORT,
    remoteFolder,
    username: url.username ? decodeFolderName(url.username) : null,
  };
}

/**
 * Merges options, target and defaults into the FTP settings.
 * @param {DeployOptions} options
 * @param {Record<string, any>|null} target
 * @returns {FtpSettings}
 * @throws {UsageError}
 */
function resolveFtpSettings(options, target) {
  const addressText = choose(options.address, readText(target, 'address'));
  if (!addressText) throw new UsageError(`The target has no address. Set "address" in ${CONFIG_FILE_NAME}, or pass --address ftp://server/folder.`);
  const { username: addressUsername, ...server } = parseFtpAddress(addressText);
  const withDefault = (value, defaultValue) => (value === null ? defaultValue : value);
  return {
    ...server,
    username: choose(options.username, readText(target, 'username')) || addressUsername,
    secure: withDefault(choose(options.secure, readBoolean(target, 'secure')), true),
    binary: withDefault(choose(options.binary, readBoolean(target, 'binary')), true),
    passive: withDefault(choose(options.passive, readBoolean(target, 'passive')), true),
    timeoutSeconds: withDefault(choose(options.timeout, readTimeout(target)), DEFAULT_FTP_TIMEOUT_SECONDS),
    allowInvalidCertificate: withDefault(choose(options.allowInvalidCertificate, readBoolean(target, 'allowInvalidCertificate')), false),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Destination address and source folder

/**
 * Builds the address the deployed files are served from. An S3 host is the site; the folder inside the bucket is
 * added to it, as the exporter does. An FTP host already is the public address of the folder: the folder on the
 * server (`public_html/…`) is not part of it.
 * @param {'aws'|'ftp'} kind
 * @param {string|null} host - The public address, when given.
 * @param {AwsSettings|FtpSettings} settings
 * @returns {string} Safe to print: no login, and the bucket only in its short form.
 */
function destinationUrlOf(kind, host, settings) {
  const publicHost = host ? host.replace(/\/\/[^/]*@/, '//').replace(/\/+$/, '') : null;
  if (kind === 'ftp') return publicHost ? `${publicHost}/` : settings.address;
  // A public address can be the bucket's own, e.g. https://my-bucket.s3.amazonaws.com.
  const shortenBucket = createRedactor({ shortened: [settings.bucket] });
  const siteAddress = publicHost ? shortenBucket(publicHost) : `s3://${shorten(settings.bucket)}`;
  const publicFolder = settings.keyPrefix.replace(/^\/+|\/+$/g, '');
  return publicFolder ? `${siteAddress}/${publicFolder}/` : `${siteAddress}/`;
}

/**
 * Merges the settings of either platform with its destination address.
 * @param {'aws'|'ftp'} kind
 * @param {DeployOptions} options
 * @param {Record<string, any>|null} target
 * @param {NodeJS.ProcessEnv} variables
 * @returns {{ aws: AwsSettings|null, ftp: FtpSettings|null, destinationUrl: string }}
 * @throws {UsageError}
 */
function resolveDestination(kind, options, target, variables) {
  const aws = kind === 'aws' ? resolveAwsSettings(options, target, variables) : null;
  const ftp = kind === 'ftp' ? resolveFtpSettings(options, target) : null;
  const host = choose(options.host, readText(target, kind === 'aws' ? 'hostAddress' : 'host'));
  return { aws, ftp, destinationUrl: destinationUrlOf(kind, host, aws || ftp) };
}

/**
 * Chooses the folder to upload (FR5): the option, the target's folder, then the exporter's own rule in a Unity project.
 * @param {'aws'|'ftp'} kind
 * @param {DeployOptions} options
 * @param {DeployConfig|null} config
 * @param {Record<string, any>|null} target
 * @param {string} currentFolder
 * @returns {string|null} Absolute path, not checked; null when nothing names a folder.
 */
function chooseSourceFolder(kind, options, config, target, currentFolder) {
  if (options.folder !== undefined) return resolvePath(currentFolder, options.folder);
  const targetFolder = readText(target, kind === 'aws' ? 'sourceFolder' : 'folder');
  if (config && targetFolder) return resolvePath(config.baseFolder, targetFolder);
  const unityProject = (config && config.unityProject) || findUnityProject(currentFolder);
  if (!unityProject) return null;
  return unityProject.deploysWholeExport
    ? unityProject.exportFolder
    : path.join(unityProject.exportFolder, unityProject.scenesFolderName);
}

/**
 * Checks that a folder can be deployed.
 * @param {string} sourceFolder
 * @throws {UsageError} When it is missing, not a folder, or empty.
 */
function checkSourceFolder(sourceFolder) {
  if (!fs.existsSync(sourceFolder)) {
    throw new UsageError(`Source folder not found: ${sourceFolder}. Build or export the project first, or pass --folder <folder>.`);
  }
  if (!isFolder(sourceFolder)) throw new UsageError(`Not a folder: ${sourceFolder}`);
  if (!fs.readdirSync(sourceFolder).length) throw new UsageError(`Nothing to deploy: ${sourceFolder} is empty.`);
}

/**
 * True when a folder is another folder or lies inside it. Links are followed, so `/tmp` and `/private/tmp` agree.
 * @param {string} folder - An existing folder.
 * @param {string} outerFolder - May be missing.
 * @returns {boolean}
 */
function isWithin(folder, outerFolder) {
  if (!fs.existsSync(outerFolder)) return false;
  const relativePath = path.relative(fs.realpathSync(outerFolder), fs.realpathSync(folder));
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

/**
 * Finds the Unity project a source folder belongs to: the folder is inside the project or its export folder. The
 * project of an unrelated folder is not used, because its asset list would name the wrong scenes.
 * @param {string} sourceFolder - An existing folder.
 * @param {DeployConfig|null} config
 * @param {string} currentFolder
 * @returns {UnityProject|null}
 */
function unityProjectOf(sourceFolder, config, currentFolder) {
  const candidates = [findUnityProject(sourceFolder), config && config.unityProject, findUnityProject(currentFolder)];
  const isOwner = (unityProject) => isWithin(sourceFolder, unityProject.rootFolder) || isWithin(sourceFolder, unityProject.exportFolder);
  return candidates.filter(Boolean).find(isOwner) || null;
}

// ---------------------------------------------------------------------------------------------------------------------
// What the commands use

/**
 * Resolves everything a deploy needs from the options, `deploy.json` and the defaults. Reads only; no network.
 * @param {DeployArguments} deployArguments - With the command `aws` or `ftp`.
 * @param {DeployEnvironment} [environment]
 * @returns {{ resolvedDeploy: ResolvedDeploy, configPath: string|null, warnings: string[] }} `configPath` is null when
 *   `deploy.json` was not used.
 * @throws {UsageError}
 */
function resolveDeploy({ kind, options }, environment = processEnvironment()) {
  const { config, target } = selectTarget(kind, options, environment);
  const warnings = secretFieldWarnings(target, kind);
  if (!config && options.config !== undefined) {
    warnings.push(`--config was not used: --${DESTINATION_OPTIONS[kind]} already names the destination. Add --target <name> to use a target from the file.`);
  }
  const destination = resolveDestination(kind, options, target, environment.variables);
  warnings.push(...regionWarnings(destination.aws), ...remotePathWarnings(destination.aws));

  const sourceFolder = chooseSourceFolder(kind, options, config, target, environment.currentFolder);
  if (!sourceFolder) throw new UsageError('Say which folder to deploy: --folder <folder>');
  checkSourceFolder(sourceFolder);

  /** @type {ResolvedDeploy} */
  const resolvedDeploy = {
    kind,
    targetName: target ? nameOf(target, kind) : null,
    sourceFolder,
    destinationUrl: destination.destinationUrl,
    unityProject: unityProjectOf(sourceFolder, config, environment.currentFolder),
    aws: destination.aws,
    ftp: destination.ftp,
    excludePatterns: [...readExcludePatterns(target), ...(options.exclude || [])],
  };
  return { resolvedDeploy, configPath: config ? config.filePath : null, warnings };
}

/**
 * Describes one target for `codewrx deploy targets`. A target with a mistake is listed with its problem.
 * @param {DeployConfig} config
 * @param {'aws'|'ftp'} kind
 * @param {Record<string, any>} target
 * @param {DeployEnvironment} environment
 * @returns {TargetSummary}
 */
function summarizeTarget(config, kind, target, environment) {
  /** @type {TargetSummary} */
  const summary = {
    kind,
    name: nameOf(target, kind),
    destinationUrl: null,
    region: null,
    bucket: null,
    distributionId: null,
    server: null,
    remotePath: null,
    sourceFolder: null,
    hasSourceFolder: false,
    loginSettings: null,
    problem: null,
  };
  try {
    summary.sourceFolder = chooseSourceFolder(kind, {}, config, target, environment.currentFolder);
    summary.hasSourceFolder = summary.sourceFolder !== null && isFolder(summary.sourceFolder);
    const { aws, ftp, destinationUrl } = resolveDestination(kind, {}, target, environment.variables);
    summary.destinationUrl = destinationUrl;
    summary.loginSettings = aws || ftp;
    if (aws) {
      summary.region = aws.region;
      summary.bucket = shorten(aws.bucket);
      summary.distributionId = aws.distributionId && shorten(aws.distributionId);
      summary.remotePath = aws.keyPrefix || '/';
    } else {
      summary.server = `${ftp.hostName}:${ftp.port}`;
      summary.remotePath = ftp.remoteFolder;
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    summary.problem = error.message;
  }
  return summary;
}

/**
 * Lists every target of the `deploy.json` found (FR3), AWS first.
 * @param {DeployOptions} [options] - Only `config` is used.
 * @param {DeployEnvironment} [environment]
 * @returns {{ configPath: string|null, targets: TargetSummary[], warnings: string[] }} `configPath` is null when there
 *   is no `deploy.json`.
 * @throws {UsageError} When the file cannot be used at all.
 */
function listTargets(options = {}, environment = processEnvironment()) {
  const config = loadDeployConfig(options, environment);
  if (!config) return { configPath: null, targets: [], warnings: [] };
  const entries = ['aws', 'ftp'].flatMap((kind) => config.targets[kind].map((target) => ({ kind, target })));
  return {
    configPath: config.filePath,
    targets: entries.map(({ kind, target }) => summarizeTarget(config, kind, target, environment)),
    warnings: entries.flatMap(({ kind, target }) => secretFieldWarnings(target, kind)),
  };
}

/**
 * Resolves `codewrx deploy invalidate`: which distribution to clear, and with which keys. No source folder is needed.
 * @param {DeployArguments} deployArguments
 * @param {DeployEnvironment} [environment]
 * @returns {{ targetName: string|null, distributionId: string, loginSettings: { profile: string|null, bucket: string|null, endpoint: string|null }, destinationUrl: string|null, warnings: string[] }}
 *   `destinationUrl` is null when the target's other settings are incomplete, or no target is used. The bucket only
 *   says whose saved login to use.
 * @throws {UsageError} When nothing names a distribution.
 */
function resolveInvalidation({ options }, environment = processEnvironment()) {
  const { target } = selectTarget('aws', options, environment, 'cloudfront');
  const distributionId = checkDistributionId(choose(options.cloudfront, readText(target, 'cloudFront')));
  if (!distributionId) {
    throw new UsageError(`The target has no CloudFront ID. Set "cloudFront" in ${CONFIG_FILE_NAME}, or pass --cloudfront <id>.`);
  }
  const bucket = readText(target, 'bucketName');
  const settings = bucket ? { bucket, keyPrefix: keyPrefixOf(readText(target, 'remotePath') || null) } : null;
  return {
    targetName: target ? nameOf(target, 'aws') : null,
    distributionId,
    loginSettings: {
      profile: choose(options.profile, readText(target, 'profile')),
      bucket: options.bucket === undefined ? bucket || null : checkBucketName(options.bucket.trim()),
      endpoint: resolveEndpoint(options, target, environment.variables),
    },
    destinationUrl: settings && destinationUrlOf('aws', readText(target, 'hostAddress') || null, settings),
    warnings: secretFieldWarnings(target, 'aws'),
  };
}

/**
 * Resolves which bucket `codewrx deploy login aws` or `logout aws` is about: `--bucket`, or a target's bucket.
 * @param {DeployArguments} deployArguments
 * @param {DeployEnvironment} [environment]
 * @returns {{ aws: AwsSettings, warnings: string[] }}
 * @throws {UsageError}
 */
function resolveAwsLogin({ options }, environment = processEnvironment()) {
  const { target } = selectTarget('aws', options, environment);
  return { aws: resolveAwsSettings(options, target, environment.variables), warnings: secretFieldWarnings(target, 'aws') };
}

/**
 * Resolves which FTP server `codewrx deploy login ftp` or `logout ftp` is about: `--address`, or a target's address.
 * @param {DeployArguments} deployArguments
 * @param {DeployEnvironment} [environment]
 * @returns {{ address: string, username: string|null, warnings: string[] }} `address` is the key a login is saved under.
 * @throws {UsageError}
 */
function resolveFtpLogin({ options }, environment = processEnvironment()) {
  const { target } = selectTarget('ftp', options, environment);
  const { address, username } = resolveFtpSettings(options, target);
  return { address, username, warnings: secretFieldWarnings(target, 'ftp') };
}

/**
 * Resolves the folder `codewrx deploy manifest` works on.
 * @param {DeployArguments} deployArguments - With `folder` set.
 * @param {DeployEnvironment} [environment]
 * @returns {{ sourceFolder: string, unityProject: UnityProject|null }}
 * @throws {UsageError} When the folder is missing or empty.
 */
function resolveManifestSource({ options }, environment = processEnvironment()) {
  const sourceFolder = resolvePath(environment.currentFolder, options.folder);
  checkSourceFolder(sourceFolder);
  return { sourceFolder, unityProject: unityProjectOf(sourceFolder, null, environment.currentFolder) };
}

module.exports = {
  resolveDeploy,
  listTargets,
  resolveInvalidation,
  resolveAwsLogin,
  resolveFtpLogin,
  resolveManifestSource,
  parseFtpAddress,
};
