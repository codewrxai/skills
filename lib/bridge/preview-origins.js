'use strict';

/**
 * The helper's one origin-trust rule for the game previews its servers answer (D1, D2, D3).
 *
 * An allow-list holds exact origins (`https://app.example.com`) and subdomain patterns (`https://*.domain`). A pattern
 * covers any origin with the same scheme whose host ends in `.domain` and that names no port. The WebContainer pattern
 * is honoured only while a paired App Builder's last reply said it runs WebContainers (`sandboxProvider`), because its
 * preview host changes between sessions; a Nodepod build never widens anything.
 *
 * Used by the Blender export server, the Unreal companion scaffold (`AllowedOrigins`) and `unreal_serve`.
 */

/** The origin pattern that covers every StackBlitz WebContainer preview host. */
const WEBCONTAINER_PREVIEW_ORIGIN_PATTERN = 'https://*.webcontainer-api.io';

/** The `sandboxProvider` an App Builder reports when its workspaces run on WebContainers. */
const WEBCONTAINER_SANDBOX_PROVIDER = 'webcontainer';

/**
 * A subdomain pattern: `https://*.` then a domain of two or more dot-separated labels, with no port, path or slash.
 * The first group is the domain.
 */
const WEB_ORIGIN_PATTERN = /^https:\/\/\*\.((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/i;

/**
 * Returns the preview origin patterns the helper honours for its paired servers.
 * A pattern is honoured only while a paired App Builder reports a WebContainer build.
 * @param {Array<{ server: string, sandboxProvider?: string }>} servers - The paired server credentials.
 * @returns {string[]} The patterns to allow; empty when no paired build runs WebContainers.
 */
function previewOriginPatterns(servers) {
  const runsWebContainers = servers.some((credential) => credential && credential.sandboxProvider === WEBCONTAINER_SANDBOX_PROVIDER);
  return runsWebContainers ? [WEBCONTAINER_PREVIEW_ORIGIN_PATTERN] : [];
}

/**
 * Whether a value is a subdomain origin pattern, `https://*.domain` (at least one dot in the domain, no port or path).
 * @param {unknown} value
 * @returns {boolean} True for a pattern such as `https://*.webcontainer-api.io`; false for `*`, `https://*` or `https://*.com`.
 */
function isWebOriginPattern(value) {
  return typeof value === 'string' && WEB_ORIGIN_PATTERN.test(value);
}

/**
 * Whether one subdomain pattern covers an origin: same scheme, a host ending in `.domain` with at least one label in
 * front, and no explicit port.
 * @param {string} pattern - A value `isWebOriginPattern` accepts.
 * @param {string} origin - The request's Origin header.
 * @returns {boolean}
 */
function patternCovers(pattern, origin) {
  const domain = WEB_ORIGIN_PATTERN.exec(pattern)[1].toLowerCase();
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const isWrittenAsOrigin = parsed.origin === origin;
  const host = parsed.hostname;
  const hasSubdomain = host.endsWith(`.${domain}`) && host.length > domain.length + 1;
  return isWrittenAsOrigin && parsed.protocol === 'https:' && parsed.port === '' && hasSubdomain;
}

/**
 * Whether an origin is allowed by an allow-list of exact origins and `scheme://*.domain` patterns.
 * @param {string} origin - The request's Origin header.
 * @param {string[]} allowList - Exact origins and subdomain patterns.
 * @returns {boolean} True when an exact entry equals the origin or a pattern covers it.
 */
function isOriginAllowed(origin, allowList) {
  if (typeof origin !== 'string' || !origin) return false;
  return allowList.some((entry) => entry === origin || (isWebOriginPattern(entry) && patternCovers(entry, origin)));
}

module.exports = {
  WEBCONTAINER_PREVIEW_ORIGIN_PATTERN,
  WEBCONTAINER_SANDBOX_PROVIDER,
  previewOriginPatterns,
  isWebOriginPattern,
  isOriginAllowed,
};
