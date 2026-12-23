'use strict';

/**
 * The shared shapes of `codewrx deploy`, as JSDoc types only. This module holds no runtime code: each part of the
 * command (settings, files, S3, FTP, upload engine) is written against these types and not against another part.
 */

/**
 * One local file of a deploy.
 * @typedef {object} DeployFile
 * @property {string} relativePath - Path inside the source folder, with '/' separators and the case on disk.
 * @property {string|null} absolutePath - Where to read it; null when `contents` holds it.
 * @property {Buffer|null} contents - A manifest built in memory; null for every other file.
 * @property {number} sizeBytes
 * @property {string} md5Hash - Lowercase hex MD5 of the bytes on disk.
 * @property {string} contentType
 * @property {string|null} contentEncoding - 'gzip', 'br' or null.
 * @property {'content'|'page'|'manifest'} group - Upload order (FR21).
 */

/**
 * What the server holds, by path relative to the deployed folder.
 * @typedef {object} RemoteListing
 * @property {Map<string, number|null>} fileSizes - Size in bytes; null when the file exists but its size is unknown.
 * @property {number|null} extraFileCount - Remote files not in the source folder; null when the server cannot say.
 * @property {Set<string>} [changedPaths] - Files written after checksum.json was saved, so by another program: their
 *   record entry proves nothing. Absent when the destination cannot tell.
 */

/**
 * A place files are deployed to. S3 and FTP both implement it; the upload engine knows nothing else about them.
 * @typedef {object} DeployDestination
 * @property {string} recordKeyPrefix - Put before a relative path to form its checksum.json key ('' for FTP).
 * @property {number} maximumParallelUploads - 6 for S3, 1 for FTP.
 * @property {boolean} comparesSize - False for FTP in ASCII mode (FR13).
 * @property {() => Promise<void>} connect - Signs in and proves the destination can be read.
 * @property {() => Promise<string|null>} readRecord - checksum.json text; null only when it does not exist.
 * @property {(localPaths: string[]) => Promise<RemoteListing>} listFiles
 * @property {(file: DeployFile, signal: AbortSignal) => Promise<void>} uploadFile - Retries temporary failures itself.
 * @property {(recordText: string) => Promise<void>} writeRecord
 * @property {() => Promise<void>} close
 */

/**
 * The settings of one deploy after options, deploy.json and defaults are merged.
 * @typedef {object} ResolvedDeploy
 * @property {'aws'|'ftp'} kind
 * @property {string|null} targetName
 * @property {string} sourceFolder - Absolute path.
 * @property {string} destinationUrl - Safe to print.
 * @property {UnityProject|null} unityProject
 * @property {AwsSettings|null} aws
 * @property {FtpSettings|null} ftp
 * @property {string[]} excludePatterns
 */

/**
 * @typedef {object} AwsSettings
 * @property {string} region - e.g. 'us-east-1'.
 * @property {string} bucket
 * @property {string} keyPrefix - '' or a path ending in '/'.
 * @property {string|null} distributionId
 * @property {string|null} endpoint
 * @property {string|null} profile
 * @property {string|null} cacheControl
 * @property {string|null} cannedAcl
 * @property {boolean} invalidate
 */

/**
 * @typedef {object} FtpSettings
 * @property {string} address - Normalized address, without a login; also the key a saved login is stored under.
 * @property {string} hostName
 * @property {number} port
 * @property {string} remoteFolder - Relative to the login folder, or absolute when it starts with '/'.
 * @property {string|null} username
 * @property {boolean} secure
 * @property {boolean} binary
 * @property {boolean} passive
 * @property {number} timeoutSeconds - Default 30.
 * @property {boolean} allowInvalidCertificate
 */

/**
 * @typedef {object} UnityProject
 * @property {string} rootFolder
 * @property {string} exportFolder
 * @property {string} scenesFolderName - settings.json DefaultScenePath, else 'scenes'.
 * @property {boolean} deploysWholeExport
 */

/** @typedef {{ accessKeyId: string, secretAccessKey: string, sessionToken: string|null }} AwsCredentials */
/** @typedef {{ username: string, password: string }} FtpCredentials */

module.exports = {};
