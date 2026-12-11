'use strict';

/**
 * A Model Context Protocol client for the Unreal Editor's own MCP server (plan T6), over streamable HTTP.
 *
 * What the 5.9 server (`Engine/Plugins/Experimental/ModelContextProtocol`) expects, read from its sources:
 * - one endpoint, `POST http://127.0.0.1:<port>/mcp`, JSON-RPC 2.0 bodies;
 * - `initialize` answers with the `Mcp-Session-Id` response header; every later request carries it, and a session
 *   it does not know (the editor restarted) answers HTTP 404 — the client then re-initializes once;
 * - `Mcp-Protocol-Version` must name the negotiated version. `Mcp-Method` is never sent: the server reads that
 *   header (or a `params._meta` protocol version) as the stateless 2026-07-28 mode, which then demands
 *   `params._meta.io.modelcontextprotocol/protocolVersion` on every request (found live on UE 5.9.0, plan T9);
 *   a request with no `Origin` header is a non-browser client and is allowed (Node's fetch sends none);
 * - the answer is an SSE stream only when `Accept` names `text/event-stream`, otherwise plain JSON;
 * - in tool-search mode (`bEnableToolSearch`) `tools/list` holds only `list_toolsets`, `describe_toolsets`,
 *   `describe_tools` and `call_tool`, and `call_tool` takes `{ toolset_name, tool_name, arguments }`.
 *
 * Zero dependencies: Node 18+'s global fetch.
 */

const { BRIDGE_MAX_IMAGE_BASE64, BRIDGE_MAX_CAPTURE_PX } = require('../protocol');
const { UNREAL_META_TOOLS, UNREAL_CALL_TOOL, toolsetOf, bareToolName } = require('./tiers');
const { version: helperVersion } = require('../../../package.json');

/** The MCP revision the client asks for; the 5.9 server's own default. */
const MCP_PROTOCOL_VERSION = '2025-11-25';
/** Bytes in a kilobyte, for the oversized-image sentence. */
const BYTES_PER_KILOBYTE = 1024;
/** HTTP statuses the session logic reads: the server forgot the session; the server accepted a message with no answer. */
const HTTP_SESSION_UNKNOWN = 404;
const HTTP_ACCEPTED = 202;
/** The client the editor's log and analytics name. */
const MCP_CLIENT_NAME = 'codewrx-desktop-client-bridge';
/** How long one request may take before it is abandoned (a tool call may run a long editor task). */
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;
/** How many tool names one `describe_tools` call asks about. */
const DESCRIBE_TOOLS_BATCH = 100;
/** A `list_toolsets` catalog line: `- <ToolsetName>[: description]`. */
const TOOLSET_CATALOG_LINE = /^-\s+([^\s:]+)/;

/**
 * @typedef {{ name: string, description?: string, inputSchema?: object, annotations?: { accessMode?: string, [key: string]: unknown } }} McpTool
 * @typedef {{ ok: boolean, text: string, image?: { base64: string, mimeType: string } }} McpToolOutcome
 * @typedef {{ jsonrpc: '2.0', id?: number|string, result?: any, error?: { code: number, message: string, data?: unknown }, method?: string }} JsonRpcMessage
 */

/** A JSON-RPC error answer, or an HTTP failure that is not a lost session. */
class McpError extends Error {
  /**
   * @param {string} message
   * @param {number} [code] - The JSON-RPC error code or HTTP status.
   */
  constructor(message, code) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

/** The editor forgot the session again right after the client re-initialized. */
class McpSessionLostError extends McpError {
  constructor() {
    super('The Unreal Editor MCP server lost the session again right after reconnecting.', HTTP_SESSION_UNKNOWN);
    this.name = 'McpSessionLostError';
  }
}

/** Nothing answered on the port — the editor is closed, still opening, or its MCP server is off. */
class McpConnectionError extends McpError {
  /** @param {string} url @param {unknown} cause */
  constructor(url, cause) {
    super(`Nothing answered at ${url} (${cause instanceof Error ? cause.message : String(cause)}).`);
    this.name = 'McpConnectionError';
  }
}

/**
 * Parses an SSE body into its JSON messages: each event's `data:` lines joined by a newline. Events whose data is
 * not JSON (a keep-alive) are skipped.
 * @param {string} body
 * @returns {JsonRpcMessage[]}
 */
function parseSseMessages(body) {
  /** @type {JsonRpcMessage[]} */
  const messages = [];
  for (const block of body.replace(/\r\n/g, '\n').split(/\n\n+/)) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // not a JSON-RPC message
    }
  }
  return messages;
}

/** The eight bytes every PNG starts with, as hex. */
const PNG_SIGNATURE_HEX = '89504e470d0a1a0a';
/** Where a PNG's IHDR chunk holds the width and the height (big-endian 32-bit). */
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;
/** The two bytes every JPEG starts with (start of image). */
const JPEG_START_OF_IMAGE = 0xffd8;
/** JPEG start-of-frame markers are 0xC0–0xCF, except these three (DHT, JPG and DAC). */
const JPEG_FRAME_MARKER_FIRST = 0xc0;
const JPEG_FRAME_MARKER_LAST = 0xcf;
const JPEG_NON_FRAME_MARKERS = new Set([0xc4, 0xc8, 0xcc]);
/** Inside a start-of-frame segment, from the marker: the height, then the width (big-endian 16-bit). */
const JPEG_HEIGHT_OFFSET = 5;
const JPEG_WIDTH_OFFSET = 7;

/**
 * The pixel size of a base64 PNG or JPEG image, or undefined for another format.
 * @param {string} base64
 * @returns {{ width: number, height: number }|undefined}
 */
function imageSizeOf(base64) {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length >= PNG_HEIGHT_OFFSET + 4 && bytes.subarray(0, 8).toString('hex') === PNG_SIGNATURE_HEX) {
    return { width: bytes.readUInt32BE(PNG_WIDTH_OFFSET), height: bytes.readUInt32BE(PNG_HEIGHT_OFFSET) };
  }
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== JPEG_START_OF_IMAGE) return undefined;
  let offset = 2;
  while (offset + JPEG_WIDTH_OFFSET + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1];
    const isStartOfFrame = marker >= JPEG_FRAME_MARKER_FIRST && marker <= JPEG_FRAME_MARKER_LAST && !JPEG_NON_FRAME_MARKERS.has(marker);
    if (isStartOfFrame) return { width: bytes.readUInt16BE(offset + JPEG_WIDTH_OFFSET), height: bytes.readUInt16BE(offset + JPEG_HEIGHT_OFFSET) };
    const segmentLength = bytes.readUInt16BE(offset + 2);
    offset += 2 + segmentLength;
  }
  return undefined;
}

/**
 * The sentence that replaces an image too large to relay.
 * @param {string} base64
 * @returns {string}
 */
function oversizedImageText(base64) {
  const size = imageSizeOf(base64);
  const base64Kilobytes = Math.round(base64.length / BYTES_PER_KILOBYTE);
  const limitKilobytes = Math.round(BRIDGE_MAX_IMAGE_BASE64 / BYTES_PER_KILOBYTE);
  const dimensions = size ? `${size.width}×${size.height}, ` : '';
  // A detailed PNG can pass the width cap and still be too large to relay, so the sentence names both limits.
  return `The capture is ${dimensions}${base64Kilobytes} KB of base64; the bridge relays at most ${limitKilobytes} KB — ask for a smaller one (at most ${BRIDGE_MAX_CAPTURE_PX} px wide, fewer pixels for a detailed scene).`;
}

/**
 * Turns a `tools/call` result into the bridge's result: the text blocks joined (or the structured content as JSON),
 * plus the first image when it fits.
 * @param {any} result
 * @returns {McpToolOutcome}
 */
function toToolOutcome(result) {
  const content = Array.isArray(result && result.content) ? result.content : [];
  /** @type {string[]} */
  const texts = content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text);
  if (!texts.length && result && result.structuredContent !== undefined) texts.push(JSON.stringify(result.structuredContent));
  /** @type {McpToolOutcome} */
  const outcome = { ok: !(result && result.isError === true), text: texts.join('\n') };
  const imageBlock = content.find((block) => block && block.type === 'image' && typeof block.data === 'string');
  if (imageBlock && imageBlock.data.length <= BRIDGE_MAX_IMAGE_BASE64) {
    outcome.image = { base64: imageBlock.data, mimeType: typeof imageBlock.mimeType === 'string' ? imageBlock.mimeType : 'image/png' };
  } else if (imageBlock) {
    outcome.text = [outcome.text, oversizedImageText(imageBlock.data)].filter(Boolean).join('\n');
  }
  return outcome;
}

/**
 * The toolset names in a `list_toolsets` answer.
 * @param {string} catalogText
 * @returns {string[]}
 */
function parseToolsetCatalog(catalogText) {
  return catalogText
    .split(/\r?\n/)
    .map((line) => TOOLSET_CATALOG_LINE.exec(line.trim()))
    .filter((match) => match !== null)
    .map((match) => /** @type {RegExpExecArray} */ (match)[1]);
}

/**
 * Splits a list into batches.
 * @template T
 * @param {T[]} items
 * @param {number} size
 * @returns {T[][]}
 */
function inBatches(items, size) {
  /** @type {T[][]} */
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/**
 * One connection to one editor's MCP server. Not safe for concurrent use; the helper runs one job at a time.
 */
class McpClient {
  /**
   * @param {{ url: string, fetch?: typeof globalThis.fetch, requestTimeoutMs?: number }} options - `url` is the
   *   endpoint, `http://127.0.0.1:<port>/mcp`.
   */
  constructor({ url, fetch = globalThis.fetch, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
    /** The MCP endpoint. */
    this.url = url;
    /** The session the editor gave at `initialize`; undefined before it. @type {string|undefined} */
    this.sessionId = undefined;
    /** The revision the editor agreed to. */
    this.protocolVersion = MCP_PROTOCOL_VERSION;
    /** Whether the editor lists only the four tool-search meta-tools. */
    this.toolSearch = false;
    /** The last tool listing, by full tool name. @type {Map<string, McpTool>} */
    this.catalog = new Map();
    this.fetchImpl = fetch;
    this.requestTimeoutMs = requestTimeoutMs;
    this.nextRequestId = 1;
  }

  /**
   * Opens a session: `initialize`, then `notifications/initialized`.
   * @param {{ timeoutMs?: number }} [options] - A shorter timeout for a probe.
   * @returns {Promise<{ sessionId: string|undefined, serverInfo?: object }>}
   * @throws {McpError} When the server refuses or nothing answers.
   */
  async initialize({ timeoutMs } = {}) {
    this.sessionId = undefined;
    const params = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: MCP_CLIENT_NAME, version: helperVersion } };
    const { message, sessionId } = await this.post('initialize', params, { timeoutMs });
    const result = this.resultOf(message);
    this.sessionId = sessionId;
    if (result && typeof result.protocolVersion === 'string') this.protocolVersion = result.protocolVersion;
    await this.post('notifications/initialized', undefined, { timeoutMs, notification: true });
    return { sessionId: this.sessionId, serverInfo: result && result.serverInfo };
  }

  /**
   * Lists every tool the editor offers, following `nextCursor`. In tool-search mode the listing is built from
   * `list_toolsets`, `describe_toolsets` and `describe_tools` instead, so callers always see the real tools.
   * @returns {Promise<McpTool[]>}
   */
  async listTools() {
    /** @type {McpTool[]} */
    let tools = [];
    /** @type {string|undefined} */
    let cursor;
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      tools = tools.concat(Array.isArray(result && result.tools) ? result.tools : []);
      cursor = result && typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
    } while (cursor);

    const names = tools.map((tool) => tool.name);
    this.toolSearch = names.length === UNREAL_META_TOOLS.length && UNREAL_META_TOOLS.every((name) => names.includes(name));
    if (this.toolSearch) tools = await this.listThroughToolSearch();
    this.catalog = new Map(tools.map((tool) => [tool.name, tool]));
    return tools;
  }

  /**
   * The access mode of a listed tool, or undefined when it is not in the last listing.
   * @param {string} toolName
   * @returns {string|undefined}
   */
  accessModeOf(toolName) {
    const tool = this.catalog.get(toolName);
    const accessMode = tool && tool.annotations && tool.annotations.accessMode;
    return typeof accessMode === 'string' ? accessMode : undefined;
  }

  /**
   * Calls one tool by its exact name. In tool-search mode a toolset tool goes through `call_tool`.
   * @param {string} toolName
   * @param {Record<string, unknown>} [toolArguments]
   * @returns {Promise<McpToolOutcome>}
   */
  async callTool(toolName, toolArguments = {}) {
    const routed = this.toolSearch && !UNREAL_META_TOOLS.includes(toolName);
    const params = routed ? { name: UNREAL_CALL_TOOL, arguments: callToolArguments(toolName, toolArguments) } : { name: toolName, arguments: toolArguments };
    return toToolOutcome(await this.request('tools/call', params));
  }

  /**
   * Sends one request in the session, opening it first when needed. A 404 (the editor forgot the session) opens a
   * new session once and retries; a second 404 fails.
   * @param {string} method
   * @param {object} params
   * @returns {Promise<any>} The JSON-RPC result.
   * @throws {McpSessionLostError|McpConnectionError|McpError}
   */
  async request(method, params) {
    if (!this.sessionId) await this.initialize();
    try {
      return this.resultOf((await this.post(method, params)).message);
    } catch (error) {
      if (!(error instanceof McpError) || error.code !== HTTP_SESSION_UNKNOWN || error instanceof McpSessionLostError) throw error;
    }
    await this.initialize();
    try {
      return this.resultOf((await this.post(method, params)).message);
    } catch (error) {
      if (error instanceof McpError && error.code === HTTP_SESSION_UNKNOWN) throw new McpSessionLostError();
      throw error;
    }
  }

  /**
   * Builds the real tool listing in tool-search mode.
   * @returns {Promise<McpTool[]>}
   */
  async listThroughToolSearch() {
    const toolsetNames = parseToolsetCatalog(await this.metaToolText('list_toolsets', {}));
    if (!toolsetNames.length) return [];
    const described = JSON.parse(await this.metaToolText('describe_toolsets', { toolset_names: toolsetNames }));
    /** @type {string[]} */
    const toolNames = [];
    for (const [toolsetName, toolset] of Object.entries(described.toolsets || {})) {
      for (const tool of Array.isArray(toolset && toolset.tools) ? toolset.tools : []) {
        if (tool && typeof tool.name === 'string') toolNames.push(tool.name.includes('.') ? tool.name : `${toolsetName}.${tool.name}`);
      }
    }
    /** @type {McpTool[]} */
    const tools = [];
    for (const batch of inBatches(toolNames, DESCRIBE_TOOLS_BATCH)) {
      const descriptors = JSON.parse(await this.metaToolText('describe_tools', { tool_names: batch }));
      for (const [toolName, descriptor] of Object.entries(descriptors.tools || {})) tools.push({ ...descriptor, name: toolName });
    }
    return tools;
  }

  /**
   * Calls a tool-search meta-tool and returns its text.
   * @param {string} metaToolName
   * @param {object} metaArguments
   * @returns {Promise<string>}
   * @throws {McpError} When the meta-tool reports an error.
   */
  async metaToolText(metaToolName, metaArguments) {
    const outcome = toToolOutcome(await this.request('tools/call', { name: metaToolName, arguments: metaArguments }));
    if (!outcome.ok) throw new McpError(`${metaToolName} failed: ${outcome.text}`);
    return outcome.text;
  }

  /**
   * The result of a JSON-RPC answer.
   * @param {JsonRpcMessage|undefined} message
   * @returns {any}
   * @throws {McpError} For a JSON-RPC error.
   */
  resultOf(message) {
    if (message && message.error) throw new McpError(message.error.message || 'The Unreal Editor MCP server returned an error.', message.error.code);
    return message ? message.result : undefined;
  }

  /**
   * POSTs one JSON-RPC message and reads the answer, as JSON or as an SSE stream.
   * @param {string} method
   * @param {object|undefined} params
   * @param {{ timeoutMs?: number, notification?: boolean }} [options]
   * @returns {Promise<{ message: JsonRpcMessage|undefined, sessionId: string|undefined }>}
   * @throws {McpConnectionError|McpError}
   */
  async post(method, params, { timeoutMs = this.requestTimeoutMs, notification = false } = {}) {
    const id = notification ? undefined : this.nextRequestId++;
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
      headers['Mcp-Protocol-Version'] = this.protocolVersion;
    }
    const body = JSON.stringify(notification ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params });
    let response;
    try {
      response = await this.fetchImpl(this.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new McpConnectionError(this.url, error);
    }
    const sessionId = response.headers.get('mcp-session-id') || undefined;
    const text = await response.text();
    if (response.status === HTTP_SESSION_UNKNOWN) throw new McpError('The Unreal Editor MCP server does not know this session.', HTTP_SESSION_UNKNOWN);
    if (notification || response.status === HTTP_ACCEPTED) return { message: undefined, sessionId };
    const isEventStream = (response.headers.get('content-type') || '').includes('text/event-stream');
    const messages = isEventStream ? parseSseMessages(text) : parseJsonMessages(text);
    const message = messages.find((candidate) => candidate && candidate.id === id && (candidate.result !== undefined || candidate.error !== undefined));
    if (!message && !response.ok) throw new McpError(`The Unreal Editor MCP server answered HTTP ${response.status}.`, response.status);
    if (!message) throw new McpError(`The Unreal Editor MCP server sent no answer to ${method}.`);
    return { message, sessionId };
  }
}

/**
 * The JSON messages of a plain JSON answer (one message or a batch); none when it is not JSON.
 * @param {string} text
 * @returns {JsonRpcMessage[]}
 */
function parseJsonMessages(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/**
 * The `call_tool` arguments that dispatch to a toolset tool by its full name.
 * @param {string} toolName - For example `EditorToolset.LevelToolset.SpawnActor`.
 * @param {Record<string, unknown>} toolArguments
 * @returns {{ toolset_name?: string, tool_name: string, arguments: Record<string, unknown> }}
 */
function callToolArguments(toolName, toolArguments) {
  const toolsetName = toolsetOf(toolName);
  if (!toolsetName) return { tool_name: toolName, arguments: toolArguments };
  return { toolset_name: toolsetName, tool_name: bareToolName(toolName), arguments: toolArguments };
}

module.exports = {
  McpClient,
  McpError,
  McpSessionLostError,
  McpConnectionError,
  MCP_PROTOCOL_VERSION,
  parseSseMessages,
  parseToolsetCatalog,
  imageSizeOf,
  toToolOutcome,
  callToolArguments,
};
