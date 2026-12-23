'use strict';

const crypto = require('crypto');
const {
  AwsHttpClient,
  decodeXmlText,
  describeReply,
  describeSignInProblem,
  parseEndpoint,
  readErrorReply,
  readXmlElement,
} = require('./http-request');
const { UNSIGNED_PAYLOAD, encodePath, sha256Hex } = require('./signature');

/** @typedef {import('../types').AwsCredentials} AwsCredentials */
/** @typedef {import('../types').AwsSettings} AwsSettings */
/** @typedef {import('../types').DeployDestination} DeployDestination */
/** @typedef {import('../types').DeployFile} DeployFile */
/** @typedef {import('../types').RemoteListing} RemoteListing */
/** @typedef {import('./http-request').AwsClientOptions} AwsClientOptions */
/** @typedef {import('./http-request').HttpReply} HttpReply */

const RECORD_FILE_NAME = 'checksum.json';
const PARALLEL_UPLOADS = 6;

/** The largest object S3 takes in a single upload. */
const MAXIMUM_UPLOAD_BYTES = 5 * 1024 ** 3;

/** Sent instead of the chosen cache time for files that must be fresh on every visit. */
const ALWAYS_CHECK_CACHE_CONTROL = 'no-cache';

/** Replies S3 gives when a request reached the wrong region. */
const WRONG_REGION_CODES = new Set(['PermanentRedirect', 'TemporaryRedirect', 'AuthorizationHeaderMalformed']);
const REGION_PATTERN = /^[a-z0-9-]+$/;

/**
 * Chooses the server and the path in front of every key. A bucket name with a dot does not fit Amazon's
 * certificate, and other S3 servers rarely offer a host name per bucket, so both put the bucket in the path.
 * @param {AwsSettings} settings
 * @param {NodeJS.ProcessEnv} environment
 * @returns {{ address: string, bucketPath: string, displayName: string }}
 */
function chooseAddress(settings, environment) {
  const customEndpoint = settings.endpoint || environment.AWS_ENDPOINT_URL_S3;
  const pathStyle = `/${encodePath(settings.bucket)}`;
  if (customEndpoint) {
    return { address: customEndpoint, bucketPath: pathStyle, displayName: 'the S3 endpoint' };
  }
  const serviceHost = `s3.${settings.region}.amazonaws.com`;
  const displayName = `Amazon S3 in ${settings.region}`;
  if (settings.bucket.includes('.')) return { address: `https://${serviceHost}`, bucketPath: pathStyle, displayName };
  return { address: `https://${settings.bucket}.${serviceHost}`, bucketPath: '', displayName };
}

/**
 * Reads one page of a bucket listing.
 * @param {string} xml
 * @returns {{ objects: { key: string, sizeBytes: number }[], continuationToken: string|null }} The token is null on
 *   the last page.
 * @throws {Error} When the list is cut off: a missing name would look like a file that is not on the server.
 */
function parseListingPage(xml) {
  const isUrlEncoded = readXmlElement(xml, 'EncodingType') === 'url';
  const objects = [];
  for (const [, content] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const keyText = decodeXmlText(/<Key>([^<]*)<\/Key>/.exec(content)[1]);
    const key = isUrlEncoded ? decodeURIComponent(keyText.replace(/\+/g, ' ')) : keyText;
    objects.push({ key, sizeBytes: Number(readXmlElement(content, 'Size')) });
  }
  const isTruncated = readXmlElement(xml, 'IsTruncated') === 'true';
  const continuationToken = isTruncated ? readXmlElement(xml, 'NextContinuationToken') : null;
  if (isTruncated && !continuationToken) {
    throw new Error('Could not list the files in the bucket: the server sent only part of the list and no way to ask for the rest.');
  }
  return { objects, continuationToken };
}

/**
 * Finds the bucket's real region in a reply from the wrong one.
 * @param {HttpReply} reply
 * @returns {string|null}
 */
function readActualRegion(reply) {
  const region = reply.headers['x-amz-bucket-region'] || readXmlElement(reply.body.toString('utf8'), 'Region');
  return region && REGION_PATTERN.test(region) ? region : null;
}

/**
 * Deploys to a folder of an S3 bucket, or of any storage that speaks the S3 protocol.
 * @implements {DeployDestination}
 */
class S3Destination {
  /**
   * @param {AwsSettings} settings
   * @param {AwsCredentials} credentials
   * @param {AwsClientOptions} [options]
   * @throws {Error} When the endpoint is not a usable address.
   */
  constructor(settings, credentials, options = {}) {
    const { address, bucketPath, displayName } = chooseAddress(settings, options.environment || process.env);
    this.settings = settings;
    this.bucketPath = bucketPath;
    this.recordKeyPrefix = settings.keyPrefix;
    this.maximumParallelUploads = PARALLEL_UPLOADS;
    this.comparesSize = true;
    /** @type {Map<string, number>|null} Remote sizes by relative path; null until `connect`. */
    this.remoteFileSizes = null;
    this.client = new AwsHttpClient(
      { displayName, endpoint: parseEndpoint(address), service: 's3', region: settings.region, credentials },
      options,
    );
  }

  /**
   * Lists the deployed folder, which proves that the keys, region and bucket are right.
   * @returns {Promise<void>}
   */
  async connect() {
    const { keyPrefix } = this.settings;
    const fileSizes = new Map();
    let continuationToken = null;
    do {
      const page = await this.fetchListingPage(continuationToken);
      for (const { key, sizeBytes } of page.objects) {
        // A key that ends in '/' is a folder marker, made by the S3 console.
        if (!key.endsWith('/')) fileSizes.set(key.slice(keyPrefix.length), sizeBytes);
      }
      continuationToken = page.continuationToken;
    } while (continuationToken !== null);
    this.remoteFileSizes = fileSizes;
  }

  /**
   * @returns {Promise<string|null>} The text of checksum.json, possibly with a byte-order mark; null when the
   *   deployed folder has none.
   */
  async readRecord() {
    if (!this.requireListing().has(RECORD_FILE_NAME)) return null;
    const reply = await this.client.send({
      method: 'GET',
      path: this.objectPath(RECORD_FILE_NAME),
      payloadHash: sha256Hex(''),
    });
    if (reply.statusCode === 200) return reply.body.toString('utf8');
    if (readErrorReply(reply).code === 'NoSuchKey') return null;
    throw this.createReplyError(reply, `Could not read ${RECORD_FILE_NAME} from the bucket`, 's3:GetObject');
  }

  /**
   * Reports what `connect` found; it sends no request. Files missing from `localPaths` are listed too.
   * @param {string[]} localPaths - Relative paths of the files in the source folder.
   * @returns {Promise<RemoteListing>}
   */
  async listFiles(localPaths) {
    const fileSizes = this.requireListing();
    const expectedPaths = new Set([...localPaths, RECORD_FILE_NAME]);
    const extraFileCount = [...fileSizes.keys()].filter((remotePath) => !expectedPaths.has(remotePath)).length;
    return { fileSizes: new Map(fileSizes), extraFileCount };
  }

  /**
   * Refuses a deploy S3 cannot finish. Call it with every file to upload, before the first upload.
   * @param {DeployFile[]} files
   * @returns {void}
   * @throws {Error} When a file is over the 5 GB limit of a single upload.
   */
  checkFiles(files) {
    const oversizedFile = files.find((file) => file.sizeBytes > MAXIMUM_UPLOAD_BYTES);
    if (!oversizedFile) return;
    throw new Error(
      `${oversizedFile.relativePath} is larger than 5 GB, the most S3 accepts in one upload. ` +
        'Make it smaller, or leave it out with --exclude.',
    );
  }

  /**
   * Uploads one file and has S3 check its content on arrival.
   * @param {DeployFile} file - Its size and hash must describe the bytes now on disk.
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   * @throws {Error} When the upload failed for good; an AbortError when the signal fired.
   */
  async uploadFile(file, signal) {
    this.checkFiles([file]);
    const { cacheControl } = this.settings;
    const body = file.contents || {
      absolutePath: file.absolutePath,
      sizeBytes: file.sizeBytes,
      displayName: file.relativePath,
    };
    await this.putObject({
      relativePath: file.relativePath,
      body,
      md5Hash: file.md5Hash,
      contentType: file.contentType,
      contentEncoding: file.contentEncoding,
      cacheControl: cacheControl && file.group !== 'content' ? ALWAYS_CHECK_CACHE_CONTROL : cacheControl,
      signal,
    });
  }

  /**
   * Replaces checksum.json in the deployed folder.
   * @param {string} recordText
   * @returns {Promise<void>}
   */
  async writeRecord(recordText) {
    const body = Buffer.from(recordText, 'utf8');
    await this.putObject({
      relativePath: RECORD_FILE_NAME,
      body,
      md5Hash: crypto.createHash('md5').update(body).digest('hex'),
      contentType: 'application/json',
      contentEncoding: null,
      cacheControl: this.settings.cacheControl ? ALWAYS_CHECK_CACHE_CONTROL : null,
    });
  }

  /** @returns {Promise<void>} */
  async close() {
    this.client.close();
  }

  /**
   * @param {string|null} continuationToken - From the page before; null for the first page.
   * @returns {Promise<ReturnType<typeof parseListingPage>>}
   */
  async fetchListingPage(continuationToken) {
    const query = { 'list-type': '2', 'encoding-type': 'url' };
    if (this.settings.keyPrefix) query.prefix = this.settings.keyPrefix;
    if (continuationToken) query['continuation-token'] = continuationToken;
    const reply = await this.client.send({
      method: 'GET',
      path: this.bucketPath || '/',
      query,
      payloadHash: sha256Hex(''),
    });
    if (reply.statusCode === 200) return parseListingPage(reply.body.toString('utf8'));
    throw this.createReplyError(reply, 'Could not list the files in the bucket', 's3:ListBucket');
  }

  /**
   * @param {object} upload
   * @param {string} upload.relativePath
   * @param {Buffer|import('./http-request').FileBody} upload.body
   * @param {string} upload.md5Hash
   * @param {string} upload.contentType
   * @param {string|null} upload.contentEncoding
   * @param {string|null} upload.cacheControl
   * @param {AbortSignal} [upload.signal]
   * @returns {Promise<void>}
   */
  async putObject({ relativePath, body, md5Hash, contentType, contentEncoding, cacheControl, signal }) {
    const { cannedAcl } = this.settings;
    const headers = {
      'Content-Type': contentType,
      'Content-MD5': Buffer.from(md5Hash, 'hex').toString('base64'),
    };
    if (contentEncoding) headers['Content-Encoding'] = contentEncoding;
    if (cacheControl) headers['Cache-Control'] = cacheControl;
    if (cannedAcl) headers['x-amz-acl'] = cannedAcl;

    const reply = await this.client.send({
      method: 'PUT',
      path: this.objectPath(relativePath),
      headers,
      body,
      payloadHash: UNSIGNED_PAYLOAD,
      signal,
    });
    if (reply.statusCode === 200) return;
    throw this.createUploadError(reply, relativePath);
  }

  /**
   * @param {HttpReply} reply
   * @param {string} relativePath
   * @returns {Error}
   */
  createUploadError(reply, relativePath) {
    const { code } = readErrorReply(reply);
    const failure = `Could not upload ${relativePath}`;
    if (code === 'BadDigest') {
      return new Error(`${failure}: it changed on disk or was damaged on the way, so S3 refused it. Run the deploy again.`);
    }
    if (code === 'AccessControlListNotSupported') {
      return new Error(`${failure}: the bucket does not allow access control lists. Deploy without --acl.`);
    }
    const permission = this.settings.cannedAcl ? 's3:PutObject and, for --acl, s3:PutObjectAcl' : 's3:PutObject';
    return this.createReplyError(reply, failure, permission);
  }

  /**
   * Explains an error reply, naming the setting or permission that fixes it.
   * @param {HttpReply} reply
   * @param {string} failure - What did not work, without a full stop.
   * @param {string} permission - What the keys must be allowed to do.
   * @returns {Error}
   */
  createReplyError(reply, failure, permission) {
    const { code } = readErrorReply(reply);
    if (WRONG_REGION_CODES.has(code) || reply.statusCode === 301) {
      return new Error(`${failure}: ${this.describeWrongRegion(reply)}`);
    }
    const signInProblem = describeSignInProblem(reply);
    if (signInProblem) return new Error(`${failure}: ${signInProblem}`);
    if (code === 'NoSuchBucket') {
      return new Error(`${failure}: the bucket does not exist. Check the bucket name (--bucket).`);
    }
    if (reply.statusCode === 403) {
      return new Error(`${failure}: the AWS keys need the permission ${permission}. S3 answered: ${describeReply(reply)}`);
    }
    return new Error(`${failure}. S3 answered: ${describeReply(reply)}`);
  }

  /**
   * @param {HttpReply} reply
   * @returns {string}
   */
  describeWrongRegion(reply) {
    const actualRegion = readActualRegion(reply);
    const { region } = this.settings;
    if (!actualRegion || actualRegion === region) {
      return `the bucket is not in region ${region}. Set its region with --region.`;
    }
    return `the bucket is in region ${actualRegion}, not ${region}. Use --region ${actualRegion}.`;
  }

  /**
   * @param {string} relativePath
   * @returns {string} The encoded request path of a deployed file.
   */
  objectPath(relativePath) {
    return `${this.bucketPath}/${encodePath(this.settings.keyPrefix + relativePath)}`;
  }

  /**
   * @returns {Map<string, number>}
   * @throws {Error} When `connect` has not succeeded yet.
   */
  requireListing() {
    if (!this.remoteFileSizes) throw new Error('The S3 destination is not connected yet.');
    return this.remoteFileSizes;
  }
}

module.exports = { MAXIMUM_UPLOAD_BYTES, S3Destination };
