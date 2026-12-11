'use strict';

/**
 * The Unreal Editor's lifecycle for one companion project (plan T6, D-P11): connect to an editor that is already
 * serving MCP, refuse to open a second editor on a project that is open without MCP, otherwise launch it with its
 * MCP server on a free port and wait until it answers; stop only an editor this helper started.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const { McpClient, McpConnectionError, McpSessionLostError, McpError } = require('./mcp-client');
const { runProcess: defaultRunProcess } = require('../unity/run');

/** The first port tried for the editor's MCP server; the plugin's own default. */
const FIRST_MCP_PORT = 8000;
/** How many ports after the first are tried before giving up. */
const PORT_SEARCH_SPAN = 100;
/** How long a starting editor may take to answer `initialize` (a first open compiles shaders). */
const EDITOR_READY_TIMEOUT_MS = 10 * 60_000;
/** How often a starting editor is probed. */
const EDITOR_POLL_EVERY_MS = 5_000;
/** How often the wait reports progress. */
const PROGRESS_EVERY_MS = 30_000;
/** How long one probe `initialize` may take. */
const PROBE_TIMEOUT_MS = 5_000;
/** How long a stopping editor gets to quit before it is killed. */
const EDITOR_QUIT_TIMEOUT_MS = 60_000;
/** The project's per-user editor settings file the MCP server reads its port from. */
const EDITOR_SETTINGS_INI = 'Config/DefaultEditorPerProjectUserSettings.ini';
/** The settings section of the Unreal MCP server. */
const MCP_SETTINGS_SECTION = '[/Script/ModelContextProtocol.ModelContextProtocolSettings]';

/**
 * @typedef {'starting'|'ready'|'busy'|'stopped'} UnrealEditorState
 * @typedef {{ pid: number, args: string }} ProcessEntry
 * @typedef {{ pid: number, exited: () => boolean }} LaunchedEditor
 * @typedef {(file: string, args: string[], options: { cwd: string }) => LaunchedEditor} LaunchEditor
 * @typedef {{ ok: boolean, text: string, image?: { base64: string, mimeType: string } }} EditorOutcome
 * @typedef {{
 *   fetch?: typeof globalThis.fetch,
 *   platform?: string,
 *   listProcesses?: () => Promise<ProcessEntry[]>,
 *   launch?: LaunchEditor,
 *   isPortFree?: (port: number) => Promise<boolean>,
 *   isAlive?: (pid: number) => boolean,
 *   signalProcess?: (pid: number, force: boolean) => void,
 *   sleep?: (delayMilliseconds: number, signal?: AbortSignal) => Promise<void>,
 *   now?: () => number,
 * }} EditorDeps
 */

/**
 * The editor executable inside an engine root.
 * @param {string} engineRoot
 * @param {string} platform
 * @returns {string}
 */
function editorBinary(engineRoot, platform) {
  if (platform === 'win32') return path.win32.join(engineRoot, 'Engine', 'Binaries', 'Win64', 'UnrealEditor.exe');
  if (platform === 'darwin') return path.posix.join(engineRoot, 'Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor');
  return path.posix.join(engineRoot, 'Engine/Binaries/Linux/UnrealEditor');
}

/**
 * The MCP endpoint on a port of this computer.
 * @param {number} port
 * @returns {string}
 */
function mcpUrl(port) {
  return `http://127.0.0.1:${port}/mcp`;
}

/**
 * The MCP port recorded in the project's `DefaultEditorPerProjectUserSettings.ini`, or undefined.
 * @param {string} projectRoot
 * @returns {number|undefined}
 */
function readRecordedPort(projectRoot) {
  let text;
  try {
    text = fs.readFileSync(path.join(projectRoot, EDITOR_SETTINGS_INI), 'utf8');
  } catch {
    return undefined;
  }
  const section = sectionLines(text, MCP_SETTINGS_SECTION);
  const portLine = section.find((line) => /^ServerPortNumber\s*=/i.test(line.trim()));
  const port = portLine ? parseInt(portLine.split('=')[1], 10) : NaN;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/**
 * The lines of one ini section (without its header), or none.
 * @param {string} text
 * @param {string} header
 * @returns {string[]}
 */
function sectionLines(text, header) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim().startsWith('['));
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * Records the MCP server settings in the project (D-P11): the port, start with the editor, and the plain tool list
 * (tool search off, so `tools/list` names every tool). Other sections of the file are kept.
 * @param {string} projectRoot
 * @param {number} port
 */
function recordPort(projectRoot, port) {
  const file = path.join(projectRoot, EDITOR_SETTINGS_INI);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // a new file
  }
  const section = [MCP_SETTINGS_SECTION, `ServerPortNumber=${port}`, 'bAutoStartServer=True', 'bEnableToolSearch=False'].join('\n');
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === MCP_SETTINGS_SECTION);
  let updated;
  if (start < 0) {
    updated = `${text.trimEnd()}${text.trim() ? '\n\n' : ''}${section}\n`;
  } else {
    const rest = lines.slice(start + 1);
    const nextSection = rest.findIndex((line) => line.trim().startsWith('['));
    const after = nextSection < 0 ? [] : rest.slice(nextSection);
    updated = [...lines.slice(0, start), section, '', ...after].join('\n').trimEnd() + '\n';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, updated);
}

/**
 * Whether nothing listens on a loopback port.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function isLoopbackPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/**
 * The first free port from `first`.
 * @param {number} first
 * @param {(port: number) => Promise<boolean>} isPortFree
 * @returns {Promise<number>}
 * @throws {Error} When none of the next 100 ports is free.
 */
async function firstFreePort(first, isPortFree) {
  for (let port = first; port < first + PORT_SEARCH_SPAN; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No free port between ${first} and ${first + PORT_SEARCH_SPAN - 1} for the Unreal Editor's MCP server.`);
}

/**
 * Lists this computer's processes with their command lines.
 * @param {string} platform
 * @param {import('../unity/run').RunProcess} [runProcess]
 * @returns {Promise<ProcessEntry[]>}
 */
async function listSystemProcesses(platform, runProcess = defaultRunProcess) {
  const result =
    platform === 'win32'
      ? await runProcess('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'])
      : await runProcess('ps', ['-Ao', 'pid=,args=']);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ pid: parseInt(/** @type {RegExpExecArray} */ (match)[1], 10), args: /** @type {RegExpExecArray} */ (match)[2] }));
}

/**
 * The running Unreal Editor whose command line names this `.uproject`, or undefined.
 * @param {ProcessEntry[]} processes
 * @param {string} uproject
 * @param {string} platform
 * @returns {ProcessEntry|undefined}
 */
function findEditorProcess(processes, uproject, platform) {
  const caseless = platform === 'win32' || platform === 'darwin';
  const normalise = (/** @type {string} */ text) => (caseless ? text.toLowerCase() : text).replace(/\\/g, '/');
  const wanted = normalise(uproject);
  return processes.find((entry) => /UnrealEditor/i.test(entry.args) && normalise(entry.args).includes(wanted));
}

/** @type {LaunchEditor} */
function launchEditorProcess(file, args, { cwd }) {
  const child = spawn(file, args, { cwd, detached: true, stdio: 'ignore', shell: false, windowsHide: false });
  let hasExited = false;
  child.on('exit', () => {
    hasExited = true;
  });
  child.on('error', () => {
    hasExited = true;
  });
  child.unref();
  return { pid: child.pid || 0, exited: () => hasExited };
}

/**
 * Whether a process id is still running.
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * Asks a process to quit (SIGTERM; `taskkill` without /F on Windows), or kills it when `force` is true.
 * @param {number} pid
 * @param {boolean} force
 */
function signalSystemProcess(pid, force) {
  if (process.platform === 'win32') {
    const args = force ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];
    spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // gone already
  }
}

/**
 * Waits, waking early when the signal aborts.
 * @param {number} delayMilliseconds - How long to wait, in milliseconds.
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepFor(delayMilliseconds, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const timer = setTimeout(done, delayMilliseconds);
    function done() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * One companion project's editor: its state, its MCP connection and the process this helper started, if any.
 */
class UnrealEditorSession {
  /**
   * @param {{
   *   project: import('./discover').UnrealProject,
   *   engine: import('./discover').UnrealEngineInfo,
   * } & EditorDeps} options
   */
  constructor({ project, engine, ...deps }) {
    /** The companion project this editor opens. */
    this.project = project;
    /** The engine whose editor runs it. */
    this.engine = engine;
    /** @type {UnrealEditorState} */
    this.state = 'stopped';
    /** The MCP port, once known. @type {number|undefined} */
    this.port = undefined;
    /** The live MCP connection, once ready. @type {McpClient|undefined} */
    this.client = undefined;
    /** The editor process this helper launched; never set for one the user opened. @type {LaunchedEditor|undefined} */
    this.launched = undefined;
    this.fetchImpl = deps.fetch || globalThis.fetch;
    this.platform = deps.platform || process.platform;
    this.listProcesses = deps.listProcesses || (() => listSystemProcesses(this.platform));
    this.launch = deps.launch || launchEditorProcess;
    this.isPortFree = deps.isPortFree || isLoopbackPortFree;
    this.isAlive = deps.isAlive || isProcessAlive;
    this.signalProcess = deps.signalProcess || signalSystemProcess;
    this.sleep = deps.sleep || sleepFor;
    this.now = deps.now || Date.now;
  }

  /**
   * The hello's view of this editor (D-P12).
   * @returns {import('../protocol').BridgeUnrealEditor}
   */
  status() {
    /** @type {import('../protocol').BridgeUnrealEditor} */
    const status = { state: this.state, project: this.project.name };
    if (this.port !== undefined) status.port = this.port;
    if (this.client && this.client.sessionId && this.state !== 'stopped') status.sessionId = this.client.sessionId;
    return status;
  }

  /**
   * Connects to the editor, or launches it and waits until its MCP server answers (up to 10 minutes).
   * @param {{ onProgress?: (line: string) => void, signal?: AbortSignal }} [options]
   * @returns {Promise<EditorOutcome>}
   */
  async start({ onProgress = () => undefined, signal } = {}) {
    if (this.state === 'ready' || this.state === 'busy') return { ok: true, text: this.readyText() };
    const recordedPort = readRecordedPort(this.project.root);
    if (recordedPort !== undefined && (await this.connect(recordedPort))) return { ok: true, text: this.readyText() };

    const running = findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform);
    if (running) {
      this.state = 'stopped';
      return { ok: false, text: this.openWithoutMcpText(recordedPort === undefined ? FIRST_MCP_PORT : recordedPort) };
    }

    const port = recordedPort !== undefined && (await this.isPortFree(recordedPort)) ? recordedPort : await firstFreePort(FIRST_MCP_PORT, this.isPortFree);
    recordPort(this.project.root, port);
    this.port = port;
    const args = [this.project.uproject, '-ModelContextProtocolStartServer', `-ModelContextProtocolPort=${port}`, '-unattended', '-nosplash'];
    this.launched = this.launch(editorBinary(this.engine.root, this.platform), args, { cwd: this.project.root });
    this.state = 'starting';
    onProgress(`Opening the Unreal Editor ${this.engine.version} for ${this.project.name} with its MCP server on port ${port}…`);
    return this.waitUntilReady({ onProgress, signal });
  }

  /**
   * Asks the editor this helper started to quit, waits for it, and kills it only if it will not quit.
   * @returns {Promise<EditorOutcome>}
   */
  async stop() {
    if (!this.launched) {
      const running = findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform);
      if (running) {
        return { ok: false, text: `The Unreal Editor for ${this.project.name} was opened outside the Desktop Client Bridge — close it there.` };
      }
      this.markStopped();
      return { ok: true, text: `The Unreal Editor for ${this.project.name} is not running.` };
    }
    const { pid } = this.launched;
    this.signalProcess(pid, false);
    const deadline = this.now() + EDITOR_QUIT_TIMEOUT_MS;
    while (this.isLaunchedAlive() && this.now() < deadline) await this.sleep(EDITOR_POLL_EVERY_MS);
    const forced = this.isLaunchedAlive();
    if (forced) this.signalProcess(pid, true);
    this.launched = undefined;
    this.markStopped();
    return { ok: true, text: `The Unreal Editor for ${this.project.name} ${forced ? 'did not quit in time and was closed' : 'quit'}.` };
  }

  /**
   * Lists the editor's tools, reconnecting first when the connection was lost.
   * @returns {Promise<{ ok: true, tools: import('./mcp-client').McpTool[] } | { ok: false, text: string }>}
   */
  async listTools() {
    const ready = await this.ensureConnected();
    if (!ready.ok) return ready;
    return this.whileBusy('listing the tools', async (client) => ({ ok: true, tools: await client.listTools() }));
  }

  /**
   * Calls one editor tool by its exact name and relays its text and image.
   * @param {string} toolName
   * @param {Record<string, unknown>} toolArguments
   * @returns {Promise<EditorOutcome>}
   */
  async callTool(toolName, toolArguments) {
    const ready = await this.ensureConnected();
    if (!ready.ok) return ready;
    return this.whileBusy(toolName, (client) => client.callTool(toolName, toolArguments));
  }

  /**
   * The access mode of a tool in the last listing.
   * @param {string} toolName
   * @returns {string|undefined}
   */
  accessModeOf(toolName) {
    return this.client ? this.client.accessModeOf(toolName) : undefined;
  }

  /**
   * Whether a tool listing is held for this connection.
   * @returns {boolean}
   */
  hasListing() {
    return Boolean(this.client && this.client.catalog.size > 0);
  }

  /**
   * Opens an MCP session on a port; on success the editor is ready.
   * @param {number} port
   * @returns {Promise<boolean>}
   */
  async connect(port) {
    const client = new McpClient({ url: mcpUrl(port), fetch: this.fetchImpl });
    try {
      await client.initialize({ timeoutMs: PROBE_TIMEOUT_MS });
    } catch {
      return false;
    }
    this.client = client;
    this.port = port;
    this.state = 'ready';
    return true;
  }

  /**
   * Polls the launched editor until its MCP server answers, it exits, the wait is cancelled or 10 minutes pass.
   * @param {{ onProgress: (line: string) => void, signal?: AbortSignal }} options
   * @returns {Promise<EditorOutcome>}
   */
  async waitUntilReady({ onProgress, signal }) {
    const startedAt = this.now();
    let lastProgressAt = startedAt;
    const port = /** @type {number} */ (this.port);
    while (this.now() - startedAt < EDITOR_READY_TIMEOUT_MS) {
      if (await this.connect(port)) return { ok: true, text: this.readyText() };
      if (!this.isLaunchedAlive()) {
        this.launched = undefined;
        this.markStopped();
        return { ok: false, text: `The Unreal Editor for ${this.project.name} closed before its MCP server answered (state: stopped).` };
      }
      if (signal && signal.aborted) {
        return { ok: false, text: `Stopped waiting — the Unreal Editor for ${this.project.name} is still opening (state: starting); unreal_editor status shows when it is ready.` };
      }
      if (this.now() - lastProgressAt >= PROGRESS_EVERY_MS) {
        lastProgressAt = this.now();
        onProgress(`Still opening the Unreal Editor for ${this.project.name} (${Math.round((lastProgressAt - startedAt) / 1000)} s)…`);
      }
      await this.sleep(EDITOR_POLL_EVERY_MS, signal);
    }
    return { ok: false, text: `The Unreal Editor for ${this.project.name} did not answer on port ${port} within 10 minutes (state: starting).` };
  }

  /**
   * Makes sure a live connection exists: reconnects to an editor that answers, or says it is not running.
   * @returns {Promise<{ ok: true, client: McpClient } | { ok: false, text: string }>}
   */
  async ensureConnected() {
    if (this.client && (this.state === 'ready' || this.state === 'busy')) return { ok: true, client: this.client };
    const port = this.port !== undefined ? this.port : readRecordedPort(this.project.root);
    if (port !== undefined && (await this.connect(port))) return { ok: true, client: /** @type {McpClient} */ (this.client) };
    if (this.state !== 'starting') this.markStopped();
    return { ok: false, text: this.notRunningText() };
  }

  /**
   * Runs one MCP exchange as `busy`, and turns a lost editor into its state instead of a hung job.
   * @template T
   * @param {string} what - What the exchange does, for the failure sentence.
   * @param {(client: McpClient) => Promise<T>} exchange
   * @returns {Promise<T | { ok: false, text: string }>}
   */
  async whileBusy(what, exchange) {
    const client = /** @type {McpClient} */ (this.client);
    this.state = 'busy';
    try {
      return await exchange(client);
    } catch (error) {
      return { ok: false, text: await this.failureText(what, error) };
    } finally {
      if (this.state === 'busy') this.state = 'ready';
    }
  }

  /**
   * The sentence for a failed exchange, after checking whether the editor is still there.
   * @param {string} what
   * @param {unknown} error
   * @returns {Promise<string>}
   */
  async failureText(what, error) {
    if (error instanceof McpConnectionError || error instanceof McpSessionLostError) {
      const editorProcess = findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform);
      if (!editorProcess) {
        this.launched = undefined;
        this.markStopped();
        return `The Unreal Editor for ${this.project.name} is no longer running (state: stopped) — ${what} did not finish. Start it again with unreal_editor start.`;
      }
      this.client = undefined;
      this.state = 'starting';
      return `The Unreal Editor for ${this.project.name} stopped answering while ${what} (state: starting — it may be restarting). The next call reconnects.`;
    }
    const message = error instanceof McpError || error instanceof Error ? error.message : String(error);
    return `The Unreal Editor could not run ${what}: ${message}`;
  }

  /** Forgets the connection: the editor is stopped. */
  markStopped() {
    this.state = 'stopped';
    this.client = undefined;
  }

  /**
   * Whether the editor this helper launched is still running.
   * @returns {boolean}
   */
  isLaunchedAlive() {
    return Boolean(this.launched && !this.launched.exited() && this.isAlive(this.launched.pid));
  }

  /** @returns {string} */
  readyText() {
    return `The Unreal Editor ${this.engine.version} is ready for ${this.project.name} (MCP on port ${this.port}).`;
  }

  /** @returns {string} */
  notRunningText() {
    return `The Unreal Editor for ${this.project.name} is not running (state: ${this.state}) — start it with unreal_editor start.`;
  }

  /**
   * The refusal for an editor the user opened without its MCP server (plan T6): never a second editor.
   * @param {number} port
   * @returns {string}
   */
  openWithoutMcpText(port) {
    return `Unreal Editor is already open for ${this.project.name} without its MCP server on port ${port} — close it, or turn on Unreal MCP there.`;
  }
}

/**
 * One editor session per companion project, shared by the jobs and the hello, so the hello reports the state of
 * the editor the jobs drive.
 * @param {EditorDeps} [deps] - Replaces the computer for tests.
 * @returns {{
 *   forProject: (project: import('./discover').UnrealProject, engine: import('./discover').UnrealEngineInfo) => UnrealEditorSession,
 *   statusOf: (project: import('./discover').UnrealProject|undefined) => import('../protocol').BridgeUnrealEditor|undefined,
 * }}
 */
function createEditorRegistry(deps = {}) {
  /** @type {Map<string, UnrealEditorSession>} */
  const sessions = new Map();
  return {
    forProject(project, engine) {
      const existing = sessions.get(project.root);
      if (existing && existing.engine.root === engine.root) return existing;
      const session = new UnrealEditorSession({ project, engine, ...deps });
      sessions.set(project.root, session);
      return session;
    },
    statusOf(project) {
      const session = project ? sessions.get(project.root) : undefined;
      return session ? session.status() : undefined;
    },
  };
}

module.exports = {
  UnrealEditorSession,
  createEditorRegistry,
  editorBinary,
  mcpUrl,
  readRecordedPort,
  recordPort,
  firstFreePort,
  findEditorProcess,
  listSystemProcesses,
  isLoopbackPortFree,
  FIRST_MCP_PORT,
  EDITOR_SETTINGS_INI,
  MCP_SETTINGS_SECTION,
};
