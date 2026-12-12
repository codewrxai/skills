'use strict';

/**
 * Serves a companion Blender project's `export/` folder to the game (plan T2, assumption 5): a zero-dependency Node
 * `http` static server, run INSIDE the helper process (the helper is long-lived; `stop` or the helper's exit closes
 * it). The port is the first free one from 8950 and is recorded in `<project>/.bridge/serve.json`.
 *
 * - Only GET, HEAD and OPTIONS; only files under `export/` (a `..` segment, an encoded slash or a symlink that leaves
 *   the folder is refused); no directory listings.
 * - glTF / GLB / bin / texture content types.
 * - CORS like the Toolkit exporter's dev server: `Access-Control-Allow-Origin` for each paired App Builder origin, any
 *   origin a preview pattern covers (`https://*.webcontainer-api.io` while a paired build runs WebContainers — see
 *   `../preview-origins`) and any loopback origin (the game's local dev server), `Access-Control-Allow-Private-Network:
 *   true` on a preflight for those origins only, and `Cross-Origin-Resource-Policy: cross-origin` on every answer.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const { EXPORT_FOLDER } = require('./project');
const { isOriginAllowed } = require('../preview-origins');

/** The first port tried. */
const DEFAULT_BLENDER_SERVE_PORT = 8950;
/** How many ports from the first are tried. */
const PORT_SEARCH_SPAN = 100;
/** The serve record, relative to the project root. */
const SERVE_RECORD = path.join('.bridge', 'serve.json');
const LOOPBACK_HOST = '127.0.0.1';
const PREFLIGHT_MAX_AGE_SECONDS = 600;
const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
/** A loopback page origin (the game's own dev server, on any port). */
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** File extension → content type. @type {Record<string, string>} */
const CONTENT_TYPES = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.basis': 'application/octet-stream',
  '.hdr': 'image/vnd.radiance',
  '.env': 'application/octet-stream',
  '.json': 'application/json',
  '.drc': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * @typedef {import('./project').BlenderProject} BlenderProject
 * @typedef {{ ok: boolean, text: string, url?: string, port?: number }} ServeOutcome
 * @typedef {{ server: import('http').Server, port: number }} RunningServer
 */

/**
 * The base URL of an export served on a port.
 * @param {number} port
 * @returns {string}
 */
function baseUrl(port) {
  return `http://localhost:${port}/`;
}

/**
 * The CORS headers for a request's origin: the origin echoed when it is allowed, else none.
 * @param {string|undefined} origin
 * @param {string[]} allowedOrigins - Exact origins and subdomain patterns.
 * @returns {Record<string, string>}
 */
function corsHeaders(origin, allowedOrigins) {
  /** @type {Record<string, string>} */
  const headers = { 'Cross-Origin-Resource-Policy': 'cross-origin', Vary: 'Origin' };
  if (origin && (isOriginAllowed(origin, allowedOrigins) || LOOPBACK_ORIGIN.test(origin))) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

/**
 * The file a request path names inside the export folder, or a refusal status.
 * @param {string} rawUrl - `req.url`.
 * @param {string} exportDir - Absolute, real path of the export folder.
 * @returns {{ file: string } | { status: number }}
 */
function resolveRequestFile(rawUrl, exportDir) {
  const rawPath = rawUrl.split(/[?#]/)[0];
  /** @type {string[]} */
  let segments;
  try {
    segments = rawPath.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
  } catch {
    return { status: HTTP_BAD_REQUEST };
  }
  const escapes = segments.some((segment) => segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0'));
  if (escapes) return { status: HTTP_FORBIDDEN };
  const file = path.join(exportDir, ...segments);
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    return { status: HTTP_NOT_FOUND };
  }
  if (!real.startsWith(exportDir + path.sep)) return { status: real === exportDir ? HTTP_NOT_FOUND : HTTP_FORBIDDEN };
  return fs.statSync(real).isFile() ? { file: real } : { status: HTTP_NOT_FOUND };
}

/**
 * Answers one request from the export folder.
 * @param {import('http').IncomingMessage} request
 * @param {import('http').ServerResponse} response
 * @param {{ exportDir: string, origins: () => string[] }} context
 */
function handleRequest(request, response, { exportDir, origins }) {
  const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
  const headers = corsHeaders(origin, origins());
  if (request.method === 'OPTIONS') {
    const preflight = {
      ...headers,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': request.headers['access-control-request-headers'] || 'Content-Type, Range',
      'Access-Control-Max-Age': String(PREFLIGHT_MAX_AGE_SECONDS),
    };
    if ('Access-Control-Allow-Origin' in headers) preflight['Access-Control-Allow-Private-Network'] = 'true';
    response.writeHead(HTTP_NO_CONTENT, preflight);
    response.end();
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(HTTP_METHOD_NOT_ALLOWED, { ...headers, Allow: 'GET, HEAD, OPTIONS' });
    response.end();
    return;
  }
  const resolved = resolveRequestFile(request.url || '/', exportDir);
  if ('status' in resolved) {
    response.writeHead(resolved.status, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(resolved.status === HTTP_FORBIDDEN ? 'Forbidden' : 'Not found');
    return;
  }
  const size = fs.statSync(resolved.file).size;
  const contentType = CONTENT_TYPES[path.extname(resolved.file).toLowerCase()] || DEFAULT_CONTENT_TYPE;
  response.writeHead(HTTP_OK, { ...headers, 'Content-Type': contentType, 'Content-Length': String(size), 'Cache-Control': 'no-cache' });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  fs.createReadStream(resolved.file).pipe(response);
}

/**
 * Listens on the first free loopback port from `first`.
 * @param {import('http').Server} server
 * @param {number} first
 * @returns {Promise<number>}
 * @throws {Error} When none of the next ports is free.
 */
async function listenOnFreePort(server, first) {
  for (let port = first; port < first + PORT_SEARCH_SPAN; port += 1) {
    const listened = await new Promise((resolve) => {
      const onError = () => resolve(false);
      server.once('error', onError);
      server.listen({ port, host: LOOPBACK_HOST, exclusive: true }, () => {
        server.removeListener('error', onError);
        resolve(true);
      });
    });
    if (listened) return port;
  }
  throw new Error(`No free port between ${first} and ${first + PORT_SEARCH_SPAN - 1} to serve the Blender export.`);
}

/**
 * The export servers of the companion Blender projects, one per project, kept in this process.
 * @param {{ origins?: () => string[], firstPort?: number, now?: () => number }} [options]
 *   `origins` are the origins allowed by CORS: the paired App Builders' and the preview patterns their runtime earns.
 */
function createBlenderExportServer(options = {}) {
  const origins = options.origins || (() => []);
  const firstPort = options.firstPort || DEFAULT_BLENDER_SERVE_PORT;
  const now = options.now || Date.now;
  /** project root → its running server @type {Map<string, RunningServer>} */
  const running = new Map();

  /**
   * Serves the project's `export/`, or returns the server already serving it.
   * @param {BlenderProject} project
   * @returns {Promise<ServeOutcome>}
   */
  const start = async (project) => {
    const existing = running.get(project.root);
    if (existing) return { ok: true, text: `The export of ${project.name} is already served at ${baseUrl(existing.port)}.`, url: baseUrl(existing.port), port: existing.port };
    const exportFolder = path.join(project.root, EXPORT_FOLDER);
    fs.mkdirSync(exportFolder, { recursive: true });
    const exportDir = fs.realpathSync(exportFolder);
    const server = http.createServer((request, response) => handleRequest(request, response, { exportDir, origins }));
    let port;
    try {
      port = await listenOnFreePort(server, firstPort);
    } catch (error) {
      return { ok: false, text: error instanceof Error ? error.message : String(error) };
    }
    running.set(project.root, { server, port });
    const record = { port, pid: process.pid, startedAt: new Date(now()).toISOString() };
    fs.writeFileSync(path.join(project.root, SERVE_RECORD), `${JSON.stringify(record, null, 2)}\n`);
    return { ok: true, text: `Serving the export of ${project.name} at ${baseUrl(port)} (files in export/, in place, never copied).`, url: baseUrl(port), port };
  };

  /**
   * Stops the project's export server.
   * @param {BlenderProject} project
   * @returns {Promise<ServeOutcome>}
   */
  const stop = async (project) => {
    const existing = running.get(project.root);
    fs.rmSync(path.join(project.root, SERVE_RECORD), { force: true });
    if (!existing) return { ok: true, text: `The export of ${project.name} is not being served.` };
    running.delete(project.root);
    await new Promise((resolve) => existing.server.close(() => resolve(undefined)));
    return { ok: true, text: `Stopped serving the export of ${project.name} (port ${existing.port}).`, port: existing.port };
  };

  /**
   * The project's export server, as a sentence.
   * @param {BlenderProject} project
   * @returns {Promise<ServeOutcome>}
   */
  const status = async (project) => {
    const existing = running.get(project.root);
    if (!existing) return { ok: true, text: `The export of ${project.name} is not being served.` };
    return { ok: true, text: `The export of ${project.name} is served at ${baseUrl(existing.port)}.`, url: baseUrl(existing.port), port: existing.port };
  };

  /**
   * The hello's `blenderServe` for a project: its port while served.
   * @param {BlenderProject|undefined} project
   * @returns {{ port: number }|undefined}
   */
  const helloOf = (project) => {
    const existing = project && running.get(project.root);
    return existing ? { port: existing.port } : undefined;
  };

  /** Closes every server (the helper is stopping). */
  const closeAll = () => {
    for (const [root, existing] of running) {
      existing.server.close();
      fs.rmSync(path.join(root, SERVE_RECORD), { force: true });
    }
    running.clear();
  };

  return { start, stop, status, helloOf, closeAll };
}

module.exports = { createBlenderExportServer, DEFAULT_BLENDER_SERVE_PORT, SERVE_RECORD, CONTENT_TYPES };
