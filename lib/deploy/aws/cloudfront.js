'use strict';

const crypto = require('crypto');
const {
  AwsHttpClient,
  describeReply,
  describeSignInProblem,
  parseEndpoint,
  readErrorReply,
  readXmlElement,
} = require('./http-request');
const { encodePath, sha256Hex } = require('./signature');

/** @typedef {import('../types').AwsCredentials} AwsCredentials */
/** @typedef {import('../types').AwsSettings} AwsSettings */
/** @typedef {import('./http-request').AwsClientOptions} AwsClientOptions */
/** @typedef {import('./http-request').HttpReply} HttpReply */

const API_VERSION = '2020-05-31';
const DEFAULT_ENDPOINT = 'https://cloudfront.amazonaws.com';

/** CloudFront is a global service whose requests are always signed for this region. */
const SIGNING_REGION = 'us-east-1';

/**
 * @param {string} callerReference - Makes a repeated request count as the same invalidation.
 * @returns {string} The request that invalidates every path.
 */
function buildInvalidationXml(callerReference) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/${API_VERSION}/">` +
    '<Paths><Quantity>1</Quantity><Items><Path>/*</Path></Items></Paths>' +
    `<CallerReference>${callerReference}</CallerReference>` +
    '</InvalidationBatch>'
  );
}

/**
 * @param {HttpReply} reply
 * @returns {Error}
 */
function createInvalidationError(reply) {
  const failure = 'Could not invalidate the CloudFront distribution';
  const { code } = readErrorReply(reply);
  const signInProblem = describeSignInProblem(reply);
  if (signInProblem) return new Error(`${failure}: ${signInProblem}`);
  if (code === 'NoSuchDistribution') {
    return new Error(`${failure}: it does not exist in this AWS account. Check the distribution ID (--cloudfront).`);
  }
  if (reply.statusCode === 403) {
    return new Error(
      `${failure}: the AWS keys need the permission cloudfront:CreateInvalidation. ` +
        `CloudFront answered: ${describeReply(reply)}`,
    );
  }
  return new Error(`${failure}. CloudFront answered: ${describeReply(reply)}`);
}

/**
 * Tells CloudFront to fetch every file again, so visitors get the new deploy.
 * @param {AwsSettings} settings - `distributionId` must be set.
 * @param {AwsCredentials} credentials
 * @param {AwsClientOptions & { signal?: AbortSignal }} [options] - The signal gives up waiting for CloudFront.
 * @returns {Promise<string>} The invalidation ID.
 * @throws {Error} When CloudFront did not accept the invalidation, or the signal fired (an AbortError).
 */
async function invalidateDistribution(settings, credentials, options = {}) {
  if (!settings.distributionId) throw new Error('No CloudFront distribution ID is set. Give one with --cloudfront.');
  const environment = options.environment || process.env;
  const client = new AwsHttpClient(
    {
      displayName: 'Amazon CloudFront',
      endpoint: parseEndpoint(environment.AWS_ENDPOINT_URL_CLOUDFRONT || DEFAULT_ENDPOINT),
      service: 'cloudfront',
      region: SIGNING_REGION,
      credentials,
    },
    options,
  );
  const body = Buffer.from(buildInvalidationXml(`codewrx-deploy-${crypto.randomUUID()}`), 'utf8');
  try {
    const reply = await client.send({
      method: 'POST',
      path: `/${API_VERSION}/distribution/${encodePath(settings.distributionId)}/invalidation`,
      headers: { 'Content-Type': 'application/xml' },
      body,
      payloadHash: sha256Hex(body),
      signal: options.signal,
    });
    if (reply.statusCode !== 201) throw createInvalidationError(reply);
    return readXmlElement(reply.body.toString('utf8'), 'Id');
  } finally {
    client.close();
  }
}

module.exports = { invalidateDistribution };
