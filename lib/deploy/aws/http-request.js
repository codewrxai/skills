'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const { setTimeout: delay } = require('timers/promises');
const { buildQueryString, signRequest } = require('./signature');

/** @typedef {import('../types').AwsCredentials} AwsCredentials */

/**
 * A file sent as a request body.
 * @typedef {object} FileBody
 * @property {string} absolutePath
 * @property {number} sizeBytes - The size announced to the server; the file must still have it.
 * @property {string} displayName - How error messages name the file.
 */

/**
 * @typedef {object} HttpReply
 * @property {number} statusCode
 * @property {http.IncomingHttpHeaders} headers
 * @property {Buffer} body
 */

/**
 * @typedef {object} ServiceEndpoint
 * @property {'http:'|'https:'} protocol
 * @property {string} hostname - Without brackets around an IPv6 address.
 * @property {string} port - '' for the protocol's default port.
 * @property {string} hostHeader - Host name, with the port when it is not the default one.
 * @property {string} basePath - '' or an encoded path without a trailing '/'.
 */

/**
 * Settings a test or an unusual network may change; the defaults suit a normal deploy.
 * @typedef {object} AwsClientOptions
 * @property {number} [retryBaseDelayMs] - Wait before the first retry; it doubles for each further one.
 * @property {number} [idleTimeoutMs] - A connection silent for this long counts as failed.
 * @property {https.AgentOptions} [tlsOptions] - Extra TLS settings, such as a private `ca`.
 * @property {NodeJS.ProcessEnv} [environment] - Where the endpoint variables are read; process.env by default.
 */

const MAXIMUM_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_IDLE_TIMEOUT_MS = 60000;

/** Bodies from this size ask the server first, so a refusal does not cost a whole upload. */
const ASK_FIRST_MINIMUM_BYTES = 1024 * 1024;

/** A server that ignores the question gets the body after this wait. */
const ASK_FIRST_WAIT_MS = 1000;

const TEMPORARY_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const TEMPORARY_ERROR_CODES = new Set(['RequestTimeout']);
const IDLE_TIMEOUT_CODE = 'IDLE_TIMEOUT';
const BROKEN_CONNECTION_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

/** What went wrong on the network, in words. These are also the errors worth another attempt. */
const NETWORK_ERROR_REASONS = new Map([
  ['ECONNRESET', 'the connection was closed early'],
  ['EPIPE', 'the connection was closed early'],
  ['ECONNABORTED', 'the connection was closed early'],
  ['ECONNREFUSED', 'the connection was refused'],
  ['ETIMEDOUT', 'the connection timed out'],
  [IDLE_TIMEOUT_CODE, 'the server stopped answering'],
  ['ENOTFOUND', 'the server name was not found'],
  ['EAI_AGAIN', 'the server name could not be looked up'],
  ['EHOSTUNREACH', 'the server is not reachable'],
  ['ENETUNREACH', 'the network is not reachable'],
  ['ENETDOWN', 'the network is down'],
]);

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Turns XML text content into plain text.
 * @param {string} text
 * @returns {string}
 */
function decodeXmlText(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (entity, hexCode, decimalCode, name) => {
    if (name) return XML_ENTITIES[name.toLowerCase()];
    return String.fromCodePoint(hexCode ? parseInt(hexCode, 16) : Number(decimalCode));
  });
}

/**
 * Reads the first element with this name. AWS replies are flat enough that no XML parser is needed.
 * @param {string} xml
 * @param {string} elementName
 * @returns {string|null} Its decoded text; null when there is no such element.
 */
function readXmlElement(xml, elementName) {
  const match = new RegExp(`<${elementName}>([^<]*)</${elementName}>`).exec(xml);
  return match ? decodeXmlText(match[1]) : null;
}

/**
 * Reads the code and message of an error reply. The other fields can hold the access key and are never used.
 * @param {HttpReply} reply
 * @returns {{ code: string|null, message: string|null }}
 */
function readErrorReply(reply) {
  const xml = reply.body.toString('utf8');
  return { code: readXmlElement(xml, 'Code'), message: readXmlElement(xml, 'Message') };
}

/**
 * Formats what the server answered, for the end of an error message.
 * @param {HttpReply} reply
 * @returns {string} e.g. 'Access Denied (AccessDenied, HTTP 403)'.
 */
function describeReply(reply) {
  const { code, message } = readErrorReply(reply);
  const status = `HTTP ${reply.statusCode}`;
  const codeAndStatus = code ? `${code}, ${status}` : status;
  return message ? `${message} (${codeAndStatus})` : codeAndStatus;
}

/**
 * Explains an error reply caused by the keys or the clock, which reads the same for every AWS service.
 * @param {HttpReply} reply
 * @returns {string|null} A complete message, or null when the keys are not the problem.
 */
function describeSignInProblem(reply) {
  const { code, message } = readErrorReply(reply);
  const signatureExpired = /signature (expired|not yet current)/i.test(message || '');
  if (code === 'RequestTimeTooSkewed' || code === 'RequestExpired' || signatureExpired) {
    return "This computer's clock differs too much from AWS time. Set the clock, then deploy again.";
  }
  if (code === 'InvalidAccessKeyId' || code === 'InvalidClientTokenId') {
    return 'AWS does not know this access key. Check it, or save the right one with `codewrx deploy login aws`.';
  }
  if (code === 'SignatureDoesNotMatch') {
    return 'The secret key does not match the access key. Save both again with `codewrx deploy login aws`.';
  }
  if (code === 'ExpiredToken' || code === 'ExpiredTokenException' || code === 'TokenRefreshRequired') {
    return 'The AWS session has expired. Get new temporary keys, then deploy again.';
  }
  if (code === 'InvalidToken') {
    return 'AWS does not accept the session token. Get new temporary keys, then deploy again.';
  }
  return null;
}

/**
 * Splits an endpoint address into the parts a request needs.
 * @param {string} address - e.g. 'https://s3.us-east-1.amazonaws.com' or 'http://127.0.0.1:9000'.
 * @returns {ServiceEndpoint}
 * @throws {Error} When it is not a plain http:// or https:// address.
 */
function parseEndpoint(address) {
  let url = null;
  try {
    url = new URL(address);
  } catch {
    // Reported below, together with addresses of another kind.
  }
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('The endpoint must be an address that starts with https:// or http://');
  }
  if (url.username || url.password) throw new Error('The endpoint address must not contain a login');
  return {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port,
    hostHeader: url.host,
    basePath: url.pathname.replace(/\/+$/, ''),
  };
}

/**
 * @param {string} message
 * @param {string} code
 * @returns {Error & { code: string }}
 */
function createCodedError(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {FileBody} fileBody
 * @returns {Error}
 */
function createFileChangedError(fileBody) {
  return new Error(`${fileBody.displayName} changed on disk while it was being uploaded. Run the deploy again.`);
}

/**
 * Opens a file body and checks that it still has the announced size.
 * @param {FileBody} fileBody
 * @returns {Promise<fs.promises.FileHandle>} The caller closes it.
 * @throws {Error} When the file is gone, unreadable or has another size.
 */
async function openFileBody(fileBody) {
  let fileHandle;
  try {
    fileHandle = await fs.promises.open(fileBody.absolutePath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${fileBody.displayName} no longer exists on disk.`);
    throw new Error(`${fileBody.displayName} cannot be read (${error.code}).`);
  }
  const { size } = await fileHandle.stat();
  if (size === fileBody.sizeBytes) return fileHandle;
  await fileHandle.close();
  throw createFileChangedError(fileBody);
}

/**
 * Sends exactly the announced number of bytes, or destroys the request, so a file that shrinks or grows while it is
 * read can never arrive as a complete object.
 * @param {http.ClientRequest} clientRequest
 * @param {FileBody} fileBody
 * @param {fs.promises.FileHandle} fileHandle
 * @returns {fs.ReadStream} The caller destroys it when the request is over.
 */
function streamFileBody(clientRequest, fileBody, fileHandle) {
  const fileStream = fileHandle.createReadStream({ start: 0, end: fileBody.sizeBytes - 1, autoClose: false });
  let sentBytes = 0;
  fileStream.on('data', (chunk) => {
    sentBytes += chunk.length;
  });
  fileStream.on('end', () => {
    if (sentBytes === fileBody.sizeBytes) clientRequest.end();
    else clientRequest.destroy(createFileChangedError(fileBody));
  });
  fileStream.on('error', (error) => {
    clientRequest.destroy(new Error(`${fileBody.displayName} cannot be read (${error.code}).`));
  });
  // A reply before the end of the file is a refusal; sending more could break the connection it arrives on.
  clientRequest.on('response', () => fileStream.destroy());
  fileStream.pipe(clientRequest, { end: false });
  return fileStream;
}

/**
 * Collects a reply. An error reply that is cut off still counts: the server often closes the connection right after
 * refusing an upload, and its status says more than the broken connection does.
 * @param {http.IncomingMessage} response
 * @returns {Promise<HttpReply>}
 */
function collectReply(response) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const finish = () => {
      resolve({ statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
    };
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', finish);
    response.on('error', (error) => {
      if (response.statusCode >= 300) finish();
      else reject(error);
    });
  });
}

/**
 * One attempt at a request.
 * @typedef {object} RequestAttempt
 * @property {ServiceEndpoint} endpoint
 * @property {string} method
 * @property {string} path - Encoded, with the query string.
 * @property {Record<string, string>} headers
 * @property {Buffer|FileBody|null} body
 * @property {boolean} askFirst - Wait for the server's go-ahead before sending the body.
 * @property {http.Agent} agent
 * @property {number} idleTimeoutMs
 * @property {AbortSignal} [signal]
 */

/**
 * @param {Buffer|FileBody|null} body
 * @returns {number}
 */
function getBodySize(body) {
  if (body === null) return 0;
  return Buffer.isBuffer(body) ? body.length : body.sizeBytes;
}

/**
 * Creates the request; nothing is sent until its body or headers are written.
 * @param {RequestAttempt} attempt
 * @returns {http.ClientRequest}
 */
function createClientRequest({ endpoint, method, path, headers, body, askFirst, agent, signal }) {
  const allHeaders = { ...headers };
  if (body !== null) allHeaders['Content-Length'] = getBodySize(body);
  if (askFirst) allHeaders.Expect = '100-continue';
  const client = endpoint.protocol === 'https:' ? https : http;
  return client.request({
    hostname: endpoint.hostname,
    port: endpoint.port || undefined,
    method,
    path,
    headers: allHeaders,
    agent,
    signal,
  });
}

/**
 * Sends the headers, and the body once the server allows it or does not react to the question.
 * @param {http.ClientRequest} clientRequest
 * @param {(clientRequest: http.ClientRequest) => void} sendBody
 * @returns {void}
 */
function sendBodyAfterGoAhead(clientRequest, sendBody) {
  let waitTimer = null;
  const stopWaiting = () => {
    clearTimeout(waitTimer);
    clientRequest.off('continue', sendNow);
  };
  const sendNow = () => {
    stopWaiting();
    sendBody(clientRequest);
  };
  waitTimer = setTimeout(sendNow, ASK_FIRST_WAIT_MS);
  clientRequest.once('continue', sendNow);
  clientRequest.once('response', stopWaiting);
  clientRequest.once('close', stopWaiting);
  clientRequest.flushHeaders();
}

/**
 * Sends a request and waits for its reply.
 * @param {RequestAttempt} attempt
 * @param {(clientRequest: http.ClientRequest) => void} sendBody - Writes the body and ends the request.
 * @returns {Promise<HttpReply>}
 */
function exchange(attempt, sendBody) {
  return new Promise((resolve, reject) => {
    const clientRequest = createClientRequest(attempt);
    let replyStarted = false;
    clientRequest.setTimeout(attempt.idleTimeoutMs, () => {
      clientRequest.destroy(createCodedError('The server stopped answering', IDLE_TIMEOUT_CODE));
    });
    clientRequest.on('error', (error) => {
      // Once a reply has begun, collectReply decides how the request ended.
      if (!replyStarted) reject(error);
    });
    clientRequest.on('response', (response) => {
      replyStarted = true;
      collectReply(response)
        .then(resolve, reject)
        .finally(() => {
          // A connection with a half-sent body cannot carry another request.
          if (!clientRequest.writableEnded) clientRequest.destroy();
        });
    });
    if (attempt.askFirst) sendBodyAfterGoAhead(clientRequest, sendBody);
    else sendBody(clientRequest);
  });
}

/**
 * Sends one request, once.
 * @param {RequestAttempt} attempt
 * @returns {Promise<HttpReply>} Any status; only a request without a reply rejects.
 */
async function sendOnce(attempt) {
  const { body } = attempt;
  if (body === null) return exchange(attempt, (clientRequest) => clientRequest.end());
  if (Buffer.isBuffer(body)) return exchange(attempt, (clientRequest) => clientRequest.end(body));

  const fileHandle = await openFileBody(body);
  let fileStream = null;
  const sendFile = (clientRequest) => {
    if (body.sizeBytes === 0) clientRequest.end();
    else fileStream = streamFileBody(clientRequest, body, fileHandle);
  };
  try {
    return await exchange(attempt, sendFile);
  } finally {
    if (fileStream) fileStream.destroy();
    await fileHandle.close();
  }
}

/**
 * @param {HttpReply} reply
 * @returns {boolean} Whether the same request may succeed a moment later.
 */
function isTemporaryFailure(reply) {
  if (TEMPORARY_STATUS_CODES.has(reply.statusCode)) return true;
  return reply.statusCode >= 400 && TEMPORARY_ERROR_CODES.has(readErrorReply(reply).code);
}

/** Signs and sends requests to one AWS service, and repeats the ones that fail for a passing reason. */
class AwsHttpClient {
  /**
   * @param {object} service
   * @param {string} service.displayName - How error messages name the server; must not contain the bucket name.
   * @param {ServiceEndpoint} service.endpoint
   * @param {'s3'|'cloudfront'} service.service
   * @param {string} service.region - Region to sign for.
   * @param {AwsCredentials} service.credentials
   * @param {AwsClientOptions} [options]
   */
  constructor({ displayName, endpoint, service, region, credentials }, options = {}) {
    this.displayName = displayName;
    this.endpoint = endpoint;
    this.service = service;
    this.region = region;
    this.credentials = credentials;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const Agent = endpoint.protocol === 'https:' ? https.Agent : http.Agent;
    this.agent = new Agent({ ...options.tlsOptions, keepAlive: true });
  }

  /**
   * Sends a request, up to four times in all.
   * @param {object} request
   * @param {string} request.method
   * @param {string} request.path - Encoded, starting with '/'.
   * @param {Record<string, string>} [request.query]
   * @param {Record<string, string>} [request.headers]
   * @param {Buffer|FileBody|null} [request.body]
   * @param {string} request.payloadHash - Hex SHA-256 of the body, or UNSIGNED_PAYLOAD.
   * @param {AbortSignal} [request.signal]
   * @returns {Promise<HttpReply>} The last reply, which can be an error reply.
   * @throws {Error} When no attempt got a reply, the local file changed, or the signal fired (an AbortError).
   */
  async send(request) {
    const { body = null, signal } = request;
    const bodySize = getBodySize(body);
    let askFirst = bodySize >= ASK_FIRST_MINIMUM_BYTES;
    for (let attempt = 1; ; attempt++) {
      const isLastAttempt = attempt === MAXIMUM_ATTEMPTS;
      try {
        const reply = await this.sendSigned({ ...request, body, askFirst });
        if (isLastAttempt || !isTemporaryFailure(reply)) return reply;
      } catch (error) {
        const isWorthRetrying = NETWORK_ERROR_REASONS.has(error.code);
        if (isLastAttempt || !isWorthRetrying) throw this.explainConnectionError(error);
        // The server may have refused the upload and closed before its reply was read; asking first shows the reply.
        if (bodySize > 0 && BROKEN_CONNECTION_CODES.has(error.code)) askFirst = true;
      }
      await delay(this.retryBaseDelayMs * 2 ** (attempt - 1), undefined, { signal });
    }
  }

  /** Closes the connections kept open for the next request. */
  close() {
    this.agent.destroy();
  }

  /**
   * Signs with the current time, so a retry after a long upload is not refused as too old.
   * @param {object} request - As for `send`, plus `askFirst`.
   * @returns {Promise<HttpReply>}
   */
  sendSigned({ method, path, query = {}, headers = {}, body, payloadHash, askFirst, signal }) {
    const signedPath = `${this.endpoint.basePath}${path}`;
    const queryString = buildQueryString(query);
    return sendOnce({
      endpoint: this.endpoint,
      method,
      path: queryString ? `${signedPath}?${queryString}` : signedPath,
      headers: signRequest({
        method,
        path: signedPath,
        query,
        headers: { ...headers, Host: this.endpoint.hostHeader },
        payloadHash,
        service: this.service,
        region: this.region,
        credentials: this.credentials,
      }),
      body,
      askFirst,
      agent: this.agent,
      idleTimeoutMs: this.idleTimeoutMs,
      signal,
    });
  }

  /**
   * Rewrites network and certificate errors. Node's own text names the host, which can contain the bucket name.
   * @param {Error & { code?: string }} error
   * @returns {Error} The same error when it is about something else.
   */
  explainConnectionError(error) {
    const reason = NETWORK_ERROR_REASONS.get(error.code);
    if (reason) return createCodedError(`Could not reach ${this.displayName}: ${reason} (${error.code}).`, error.code);
    if (/CERT|SELF_SIGNED|TLS|SSL/.test(error.code || '')) {
      return createCodedError(`Could not connect safely to ${this.displayName} (${error.code}).`, error.code);
    }
    return error;
  }
}

module.exports = {
  AwsHttpClient,
  decodeXmlText,
  describeReply,
  describeSignInProblem,
  parseEndpoint,
  readErrorReply,
  readXmlElement,
};
