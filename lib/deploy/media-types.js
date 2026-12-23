'use strict';

const path = require('path');

/** The media type of any extension no table names. */
const DEFAULT_MEDIA_TYPE = 'application/octet-stream';

/** The marker a gzip-encoded export file carries before its real extension, as in `level01.gz.gltf`. */
const GZIP_MARKER = '.gz.';

/** The exporter's own upload types for its gzipped glTF parts, by a piece of the file name. All are gzip encoded. */
const EXPORTER_GZIP_TYPES = [
  ['.gz.gltf', 'application/gltf'],
  ['.gz.glb', 'application/glb'],
  ['.gz.bin', 'application/octet-stream'],
];

/** Content encodings by the extension a compressed file ends with, as in `game.wasm.br`. */
const ENCODING_BY_EXTENSION = new Map([
  ['.gz', 'gzip'],
  ['.gzip', 'gzip'],
  ['.br', 'br'],
]);

/** The exporter's manifest table (ContentManifestBuilder.cs). Manifests use only this one, so keep it identical. */
const MANIFEST_MEDIA_TYPES = new Map([
  ['.gltf', 'model/gltf+json'],
  ['.glb', 'model/gltf-binary'],
  ['.bin', 'application/octet-stream'],
  ['.ktx2', 'image/ktx2'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.env', 'application/octet-stream'],
  ['.dds', 'application/octet-stream'],
  ['.basis', 'application/octet-stream'],
  ['.wav', 'audio/wav'],
  ['.mp3', 'audio/mpeg'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.js', 'text/javascript'],
  ['.json', 'application/json'],
  ['.css', 'text/css'],
  ['.html', 'text/html'],
  ['.wasm', 'application/wasm'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain'],
]);

/** Web types the manifest table lacks; used for uploads only. */
const EXTRA_WEB_MEDIA_TYPES = new Map([
  ['.htm', 'text/html'],
  ['.mjs', 'text/javascript'],
  ['.map', 'application/json'],
  ['.xml', 'application/xml'],
  ['.webmanifest', 'application/manifest+json'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.gif', 'image/gif'],
  ['.avif', 'image/avif'],
  ['.pdf', 'application/pdf'],
]);

/**
 * The lower-case extension of a name. Unlike `path.extname`, a name that is only an extension (`.env`) has one, as in .NET.
 * @param {string} filePath - A file name or path with '/' separators.
 * @returns {string} The extension with its dot, or '' when there is none.
 */
function extensionOf(filePath) {
  const fileName = path.posix.basename(filePath);
  const dotIndex = fileName.lastIndexOf('.');
  return dotIndex < 0 ? '' : fileName.slice(dotIndex).toLowerCase();
}

/**
 * True when the exporter gzipped a file: its name has `.gz.` before the real extension.
 * @param {string} relativePath - A path with '/' separators.
 * @returns {boolean} True for `level01.gz.gltf`, false for `level01.gltf` and `game.wasm.gz`.
 */
function isGzipEncoded(relativePath) {
  return path.posix.basename(relativePath).toLowerCase().includes(GZIP_MARKER);
}

/**
 * The `type` a manifest states for a file.
 * @param {string} relativePath - A path with '/' separators.
 * @returns {string} The media type.
 */
function manifestMediaType(relativePath) {
  return MANIFEST_MEDIA_TYPES.get(extensionOf(relativePath)) || DEFAULT_MEDIA_TYPE;
}

/**
 * The media type of an uncompressed name.
 * @param {string} fileName - A file name or path.
 * @returns {string} The media type.
 */
function uploadMediaType(fileName) {
  const extension = extensionOf(fileName);
  return MANIFEST_MEDIA_TYPES.get(extension) || EXTRA_WEB_MEDIA_TYPES.get(extension) || DEFAULT_MEDIA_TYPE;
}

/**
 * The headers a file is uploaded with (FR23): the exporter's own rules first, then compressed files with the type of the
 * file inside, then the type tables.
 * @param {string} relativePath - A path with '/' separators.
 * @returns {{ contentType: string, contentEncoding: 'gzip'|'br'|null }} Its Content-Type and Content-Encoding.
 */
function describeUploadType(relativePath) {
  const fileName = path.posix.basename(relativePath).toLowerCase();
  const exporterRule = EXPORTER_GZIP_TYPES.find(([namePart]) => fileName.includes(namePart));
  if (exporterRule) return { contentType: exporterRule[1], contentEncoding: 'gzip' };

  const extension = extensionOf(fileName);
  const trailingEncoding = ENCODING_BY_EXTENSION.get(extension);
  if (trailingEncoding) {
    const innerName = fileName.slice(0, -extension.length);
    return { contentType: uploadMediaType(innerName), contentEncoding: trailingEncoding };
  }
  return { contentType: uploadMediaType(fileName), contentEncoding: isGzipEncoded(fileName) ? 'gzip' : null };
}

module.exports = { describeUploadType, isGzipEncoded, manifestMediaType };
