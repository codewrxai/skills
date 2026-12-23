'use strict';

const crypto = require('crypto');

/** @typedef {import('../types').AwsCredentials} AwsCredentials */

const ALGORITHM = 'AWS4-HMAC-SHA256';

/** Payload hash that tells S3 the body is not part of the signature (it is checked with Content-MD5 instead). */
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

/** The characters encodeURIComponent leaves alone although AWS wants them encoded. */
const EXTRA_RESERVED_CHARACTERS = /[!'()*]/g;

/**
 * Percent-encodes one value the way AWS signs it: everything except letters, digits, '-', '.', '_' and '~'.
 * @param {string} text
 * @returns {string}
 */
function encodeValue(text) {
  return encodeURIComponent(text).replace(
    EXTRA_RESERVED_CHARACTERS,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Percent-encodes a path or object key and keeps its '/' separators.
 * @param {string} text
 * @returns {string}
 */
function encodePath(text) {
  return text.split('/').map(encodeValue).join('/');
}

/**
 * Builds a query string in the sorted, encoded form that is both signed and sent.
 * @param {Record<string, string>} query
 * @returns {string} Without a leading '?'; '' when there are no parameters.
 */
function buildQueryString(query) {
  return Object.keys(query)
    .map((name) => `${encodeValue(name)}=${encodeValue(query[name])}`)
    .sort()
    .join('&');
}

/**
 * @param {string|Buffer} content
 * @returns {string} Lowercase hex SHA-256.
 */
function sha256Hex(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * @param {string|Buffer} key
 * @param {string} text
 * @returns {Buffer}
 */
function hmac(key, text) {
  return crypto.createHmac('sha256', key).update(text, 'utf8').digest();
}

/**
 * Lowercases, trims and sorts the headers as the signature needs them.
 * @param {Record<string, string>} headers
 * @returns {{ canonicalHeaders: string, signedHeaderNames: string }}
 */
function canonicalizeHeaders(headers) {
  const entries = Object.entries(headers)
    .map(([name, value]) => ({ name: name.toLowerCase(), value: String(value).trim().replace(/ +/g, ' ') }))
    .sort((first, second) => (first.name < second.name ? -1 : 1));
  return {
    canonicalHeaders: entries.map(({ name, value }) => `${name}:${value}\n`).join(''),
    signedHeaderNames: entries.map(({ name }) => name).join(';'),
  };
}

/**
 * Signs one request with AWS Signature Version 4. Every header passed in is signed, so `Host` must be among them;
 * headers the transport adds afterwards (Content-Length, Expect) stay unsigned.
 * @param {object} request
 * @param {string} request.method
 * @param {string} request.path - The encoded path exactly as it is sent.
 * @param {Record<string, string>} [request.query] - Unencoded parameters.
 * @param {Record<string, string>} request.headers
 * @param {string} request.payloadHash - Hex SHA-256 of the body, or UNSIGNED_PAYLOAD.
 * @param {'s3'|'cloudfront'} request.service
 * @param {string} request.region
 * @param {AwsCredentials} request.credentials
 * @param {Date} [request.date] - Time of signing; now by default.
 * @returns {Record<string, string>} The given headers plus the date, session token and Authorization headers.
 */
function signRequest({ method, path, query = {}, headers, payloadHash, service, region, credentials, date = new Date() }) {
  const timestamp = date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = timestamp.slice(0, 8);
  const signedHeaders = { ...headers, 'x-amz-date': timestamp };
  if (service === 's3') signedHeaders['x-amz-content-sha256'] = payloadHash;
  if (credentials.sessionToken) signedHeaders['x-amz-security-token'] = credentials.sessionToken;

  // S3 signs the path as sent; every other service signs it encoded a second time.
  const canonicalPath = service === 's3' ? path : encodePath(path);
  const { canonicalHeaders, signedHeaderNames } = canonicalizeHeaders(signedHeaders);
  const canonicalRequest = [
    method,
    canonicalPath,
    buildQueryString(query),
    canonicalHeaders,
    signedHeaderNames,
    payloadHash,
  ].join('\n');

  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = [ALGORITHM, timestamp, scope, sha256Hex(canonicalRequest)].join('\n');
  const dayKey = hmac(`AWS4${credentials.secretAccessKey}`, day);
  const signingKey = hmac(hmac(hmac(dayKey, region), service), 'aws4_request');
  const signature = hmac(signingKey, stringToSign).toString('hex');

  return {
    ...signedHeaders,
    Authorization:
      `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope},` +
      `SignedHeaders=${signedHeaderNames},Signature=${signature}`,
  };
}

module.exports = { UNSIGNED_PAYLOAD, encodePath, buildQueryString, sha256Hex, signRequest };
