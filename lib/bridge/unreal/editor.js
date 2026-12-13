'use strict';

/**
 * The Unreal Editor's lifecycle for one companion project (plan T6, D-P11): connect to an editor that is already
 * serving MCP, refuse to open a second editor on a project that is open without MCP, otherwise launch it with its
 * MCP server on a free port and wait until it answers; stop only an editor this helper started.
 *
 * headless-unreal-control T3/T4: the editor the bridge launches opens hidden (no window) unless asked for a visible
 * window (D6), a helper-launched editor switches window by saving its levels and restarting, the open editors on this
 * computer are listed for the hello (by name, D7), and a takeover waits for the user to close their own editor —
 * the bridge never signals an editor it did not launch (D3).
 *
 * The launch record (`<project>/Saved/Bridge/editor.json`) lets a later helper run — a later `codewrx unreal` call —
 * stop or switch the editor an earlier run launched: it is adopted only while a live process has exactly the recorded
 * pid and the bridge's launch flags on its command line, so a user-opened editor never matches it.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const { McpClient, McpConnectionError, McpSessionLostError, McpError } = require('./mcp-client');
const { runProcess: defaultRunProcess } = require('../unity/run');
const { projectPathKey } = require('../linked-projects');
const { HIDDEN_EDITOR_RECIPE, LEVEL_SAVE_TOOL, isHiddenEditorSupported } = require('./window-modes');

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
/** After a kill, how long the killed editor gets to disappear before a relaunch on its port and project. */
const EDITOR_KILL_WAIT_MS = 15_000;
/** How often a killed editor is checked for. */
const KILL_POLL_EVERY_MS = 1_000;
/** How long the `macos-open-hidden` launcher may take to show the editor's process. */
const OPEN_LAUNCH_PID_TIMEOUT_MS = 30_000;
/** How often the process list is read while waiting for that process. */
const OPEN_LAUNCH_POLL_EVERY_MS = 1_000;
/** The editor's answer while a slow task (such as start-up asset compiling) blocks every editor tool. */
const SLOW_TASK_PATTERN = /running a slow task/i;
/** How long a switch waits for a slow task to finish before its level save counts as failed. */
const SAVE_BUSY_WAIT_MS = 5 * 60_000;
/** How long one open editor's MCP probe may take. */
const MCP_PROBE_TIMEOUT_MS = 2_000;
/** How long the open-editor list is reused before the processes are read again. */
const OPEN_EDITORS_CACHE_MS = 10_000;
/** How long a takeover waits for the user to close their editor (D8). */
const TAKEOVER_WAIT_MS = 30 * 60 * 1000;
/** How often a takeover checks whether the user's editor has closed. */
const TAKEOVER_POLL_EVERY_MS = 5_000;
/** How often a takeover repeats its waiting line. */
const TAKEOVER_REMIND_EVERY_MS = 30_000;
/** A process that is an Unreal Editor or a windowless `UnrealEditor-Cmd` engine process. */
const EDITOR_PROCESS_PATTERN = /UnrealEditor(?:-Cmd)?(?:\.exe)?\b/i;
/** The engine plugin that serves the editor's MCP tools. */
const MCP_PLUGIN_NAME = 'ModelContextProtocol';
/** The launch switch only an editor started with the bridge's MCP flags carries. */
const MCP_START_FLAG = '-ModelContextProtocolStartServer';
/** The launch record of the editor the bridge launched, beside the export server's `serve.json`. */
const LAUNCH_RECORD_FILE = 'Saved/Bridge/editor.json';
/** The project's per-user editor settings file the MCP server reads its port from. */
const EDITOR_SETTINGS_INI = 'Config/DefaultEditorPerProjectUserSettings.ini';
/** The settings section of the Unreal MCP server. */
const MCP_SETTINGS_SECTION = '[/Script/ModelContextProtocol.ModelContextProtocolSettings]';

/** The refusal of a hidden editor on a platform where T1 proved no hidden recipe (D6): never a window instead. */
const HIDDEN_UNAVAILABLE =
  'The hidden editor is not available on this computer, so live editor tools need the visible editor — start it with window "visible" if the user wants to see it; headless level builds and editor scripts still run with no window.';
/**
 * The refusal to switch the window of an editor this helper did not launch (D3).
 * @param {string} projectName - The project the editor has open, as the hello names it.
 * @returns {string}
 */
const SWITCH_NOT_OURS = (projectName) =>
  `The Unreal Editor for ${projectName} was opened outside the Desktop Client Bridge, so the bridge does not restart it — use unreal_editor takeover, which asks the user first.`;
/**
 * The result of a switch whose level save failed: nothing was stopped.
 * @param {string} reason - Why the save tool failed.
 * @returns {string}
 */
const SWITCH_SAVE_FAILED = (reason) => `Switching stopped: saving the levels failed (${reason}), so the editor is still running as it was.`;
/**
 * The refusal of a takeover when no editor has the project open.
 * @param {string} projectName - The name or `.uproject` name the takeover asked for, or the words for "any project".
 * @returns {string}
 */
const TAKEOVER_NOT_OPEN = (projectName) => `No Unreal Editor has ${projectName} open.`;
/**
 * The refusal of a takeover whose name matches several open projects.
 * @param {string} projectName - The name the takeover asked for.
 * @returns {string}
 */
const TAKEOVER_AMBIGUOUS = (projectName) => `More than one open Unreal Editor matches ${projectName} — pass its .uproject path.`;
/**
 * The progress line a takeover repeats while it waits for the user (D8).
 * @param {string} projectName - The project the user's editor has open.
 * @returns {string}
 */
const TAKEOVER_WAITING = (projectName) =>
  `Waiting for you to save and close ${projectName} in Unreal Editor — the bridge never closes it, and reopens it with its MCP server once it is closed.`;
/**
 * The result of a takeover whose wait ran out: nothing was changed.
 * @param {string} projectName - The project the user's editor has open.
 * @returns {string}
 */
const TAKEOVER_TIMED_OUT = (projectName) => `${projectName} was not closed within 30 minutes, so nothing was changed.`;
/** The result of a takeover cancelled while it waited: nothing was changed. */
const TAKEOVER_CANCELLED = 'Cancel requested — the bridge stopped waiting for the editor to close, and nothing was changed.';
/** The first line of every editor result: which editor the tools now drive. */
const MODE_LINES = Object.freeze({
  /** @param {number|undefined} port - The editor's MCP port. */
  hidden: (port) => `Unreal Editor ready — hidden window (nothing on screen), MCP on port ${port}.`,
  /** @param {number|undefined} port - The editor's MCP port. */
  visible: (port) => `Unreal Editor ready — visible window, MCP on port ${port}.`,
  /** @param {number|undefined} port - The editor's MCP port. */
  user: (port) => `Unreal Editor ready — your open editor, MCP on port ${port}.`,
});

/**
 * @typedef {'starting'|'ready'|'busy'|'stopped'} UnrealEditorState
 * @typedef {import('../protocol').UnrealEditorWindow} UnrealEditorWindow
 * @typedef {{ pid: number, args: string }} ProcessEntry
 * @typedef {import('../protocol').BridgeUnrealOpenEditor & { uproject: string, port?: number }} OpenEditorEntry
 *   One open editor as this computer sees it: the hello's fields plus its local `.uproject` path and MCP port, which
 *   never leave the computer (D7).
 * @typedef {{ pid: number, exited: () => boolean }} LaunchedEditor
 * @typedef {{ pid: number, port: number, window: UnrealEditorWindow, uproject: string, arguments: string[], launchedAt: string }} LaunchRecord
 *   What the bridge launched: the editor's pid, MCP port, window, project and exact launch arguments.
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
 *   probeMcp?: (port: number) => Promise<boolean>,
 * }} EditorDeps
 *   `probeMcp` says whether an MCP server answers `initialize` on a port.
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
 * The running Unreal Editor whose command line names this `.uproject`, in this spelling or through a symbolic link, or
 * undefined.
 * @param {ProcessEntry[]} processes
 * @param {string} uproject
 * @param {string} platform
 * @returns {ProcessEntry|undefined}
 */
function findEditorProcess(processes, uproject, platform) {
  const caseless = platform === 'win32' || platform === 'darwin';
  const normalise = (/** @type {string} */ text) => (caseless ? text.toLowerCase() : text).replace(/\\/g, '/');
  const wanted = normalise(uproject);
  // The path starts a word: `/Volumes/Disk/Games/Kart.uproject` is not `/Games/Kart.uproject`.
  const opensWanted = (/** @type {string} */ args) => {
    const text = normalise(args);
    const index = text.indexOf(wanted);
    return index === 0 || (index > 0 && /[\s"'=]/.test(text[index - 1]));
  };
  const wantedKey = projectPathKey(uproject, platform);
  const opensSameFile = (/** @type {string} */ args) => {
    const opened = uprojectPathOf(args);
    return opened !== undefined && projectPathKey(opened, platform) === wantedKey;
  };
  return processes.find((entry) => /UnrealEditor/i.test(entry.args) && (opensWanted(entry.args) || opensSameFile(entry.args)));
}

/**
 * The launch record file of a project.
 * @param {string} projectRoot
 * @returns {string}
 */
function launchRecordFileOf(projectRoot) {
  return path.join(projectRoot, ...LAUNCH_RECORD_FILE.split('/'));
}

/**
 * The project's launch record, or undefined when there is none or it cannot be read.
 * @param {string} projectRoot
 * @returns {LaunchRecord|undefined}
 */
function readLaunchRecord(projectRoot) {
  try {
    const record = JSON.parse(fs.readFileSync(launchRecordFileOf(projectRoot), 'utf8'));
    return Number.isInteger(record.pid) && Number.isInteger(record.port) && typeof record.uproject === 'string' ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records the editor the bridge just launched.
 * @param {string} projectRoot
 * @param {LaunchRecord} record
 */
function writeLaunchRecord(projectRoot, record) {
  const file = launchRecordFileOf(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Removes the project's launch record, if any.
 * @param {string} projectRoot
 */
function removeLaunchRecord(projectRoot) {
  fs.rmSync(launchRecordFileOf(projectRoot), { force: true });
}

/**
 * Whether a process is the editor a launch record names: exactly the recorded pid, with the recorded `.uproject`, the
 * bridge's MCP flags on the recorded port, and — for a hidden launch — every switch of the hidden recipe. A reused
 * pid or an editor the user opened never matches.
 * @param {LaunchRecord} record
 * @param {ProcessEntry} entry
 * @param {string} platform
 * @returns {boolean}
 */
function isRecordedEditor(record, entry, platform) {
  if (entry.pid !== record.pid || !findEditorProcess([entry], record.uproject, platform)) return false;
  const words = entry.args.split(/\s+/);
  const requiredFlags = [MCP_START_FLAG, `-ModelContextProtocolPort=${record.port}`];
  if (record.window === 'hidden') requiredFlags.push(...HIDDEN_EDITOR_RECIPE.extraArguments);
  return requiredFlags.every((flag) => words.includes(flag));
}

/**
 * The `.uproject` path a process command line opens, or undefined. A quoted path is taken as it is. An unquoted one
 * may hold spaces (`ps` never quotes), so the longest candidate that starts after a space and exists on disk wins;
 * when none exists, the last word ending in `.uproject`.
 * @param {string} args - The process command line.
 * @returns {string|undefined}
 */
function uprojectPathOf(args) {
  const quoted = /"([^"]*\.uproject)"/i.exec(args);
  if (quoted) return quoted[1];
  const ending = /\.uproject(?=\s|$)/i.exec(args);
  if (!ending) return undefined;
  const prefix = args.slice(0, ending.index + ending[0].length);
  const starts = [...prefix.matchAll(/\s(?=\S)/g)].map((space) => /** @type {number} */ (space.index) + 1);
  const candidates = starts.map((start) => prefix.slice(start));
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[candidates.length - 1];
}

/**
 * Whether a project is a companion project: its `.uproject` enables the MCP plugin for the editor target.
 * @param {string} uproject
 * @returns {boolean}
 */
function isCompanionUproject(uproject) {
  let descriptor;
  try {
    descriptor = JSON.parse(fs.readFileSync(uproject, 'utf8'));
  } catch {
    return false;
  }
  const plugins = Array.isArray(descriptor.Plugins) ? descriptor.Plugins : [];
  const mcpPlugin = plugins.find((/** @type {{ Name?: string }} */ plugin) => plugin && plugin.Name === MCP_PLUGIN_NAME);
  return Boolean(mcpPlugin && mcpPlugin.Enabled !== false && Array.isArray(mcpPlugin.TargetAllowList) && mcpPlugin.TargetAllowList.includes('Editor'));
}

/**
 * The window an editor process opened with: hidden when its command line carries every switch of the hidden recipe.
 * @param {ProcessEntry} entry
 * @returns {UnrealEditorWindow}
 */
function windowOfProcess(entry) {
  const words = entry.args.split(/\s+/);
  return HIDDEN_EDITOR_RECIPE.extraArguments.every((argument) => words.includes(argument)) ? 'hidden' : 'visible';
}

/**
 * Whether an MCP server answers `initialize` on a loopback port within `MCP_PROBE_TIMEOUT_MS`.
 * @param {number} port
 * @param {typeof globalThis.fetch} [fetchImpl]
 * @returns {Promise<boolean>}
 */
function probeMcpPort(port, fetchImpl = globalThis.fetch) {
  const client = new McpClient({ url: mcpUrl(port), fetch: fetchImpl });
  return client.initialize({ timeoutMs: MCP_PROBE_TIMEOUT_MS }).then(
    () => true,
    () => false
  );
}

/**
 * Every Unreal project open in an engine process on this computer (T3): editors and windowless `UnrealEditor-Cmd`
 * jobs, with whether each is a companion project, serves MCP, was launched by this helper run, and is headless.
 * @param {{
 *   listProcesses: () => Promise<ProcessEntry[]>,
 *   sessions?: Iterable<{ launched?: { pid: number } }>,
 *   probeMcp: (port: number) => Promise<boolean>,
 *   platform?: string,
 * }} options - `sessions` are this helper's editor sessions; a process one of them launched, or one its project's
 *   launch record names, is `openedBy: 'bridge'`.
 * @returns {Promise<OpenEditorEntry[]>}
 */
async function listOpenEditors({ listProcesses, sessions = [], probeMcp, platform = process.platform }) {
  const launchedPids = new Set([...sessions].filter((session) => session.launched).map((session) => /** @type {{ pid: number }} */ (session.launched).pid));
  const editorProcesses = (await listProcesses()).filter((entry) => EDITOR_PROCESS_PATTERN.test(entry.args));
  const described = editorProcesses.map((entry) => {
    const uproject = uprojectPathOf(entry.args);
    return uproject ? describeOpenEditor(entry, uproject, { launchedPids, probeMcp, platform }) : undefined;
  });
  const entries = await Promise.all(described);
  return /** @type {OpenEditorEntry[]} */ (entries.filter(Boolean));
}

/**
 * Whether the launch record of a process's project names that process.
 * @param {ProcessEntry} entry
 * @param {string} uproject
 * @param {string} platform
 * @returns {boolean}
 */
function isLaunchRecordOf(entry, uproject, platform) {
  const record = readLaunchRecord(path.dirname(uproject));
  return Boolean(record && isRecordedEditor(record, entry, platform));
}

/**
 * The MCP port an editor process uses: the one on its command line, else the one its project records.
 * @param {ProcessEntry} entry
 * @param {string} uproject - The project the process opens.
 * @returns {number|undefined}
 */
function mcpPortOfProcess(entry, uproject) {
  const portArgument = /-ModelContextProtocolPort=(\d+)/i.exec(entry.args);
  return portArgument ? parseInt(portArgument[1], 10) : readRecordedPort(path.dirname(uproject));
}

/**
 * Whether a process is a windowless engine job rather than an editor, so it serves no MCP.
 * @param {ProcessEntry} entry
 * @returns {boolean}
 */
function isHeadlessProcess(entry) {
  return /UnrealEditor-Cmd/i.test(entry.args) || /(?:^|\s)-run=/i.test(entry.args);
}

/**
 * One open editor's entry. A headless job serves no MCP, so only an editor is probed.
 * @param {ProcessEntry} entry
 * @param {string} uproject
 * @param {{ launchedPids: Set<number>, probeMcp: (port: number) => Promise<boolean>, platform: string }} context
 * @returns {Promise<OpenEditorEntry>}
 */
async function describeOpenEditor(entry, uproject, { launchedPids, probeMcp, platform }) {
  const port = mcpPortOfProcess(entry, uproject);
  const headless = isHeadlessProcess(entry);
  const servesMcp = !headless && port !== undefined && (await probeMcp(port));
  /** @type {OpenEditorEntry} */
  const described = {
    name: path.basename(uproject, path.extname(uproject)),
    companion: isCompanionUproject(uproject),
    servesMcp,
    openedBy: launchedPids.has(entry.pid) || isLaunchRecordOf(entry, uproject, platform) ? 'bridge' : 'user',
    headless,
    uproject,
  };
  if (port !== undefined) described.port = port;
  return described;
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
    /** The window of the running editor, once known. @type {UnrealEditorWindow|undefined} */
    this.window = undefined;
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
    const status = { state: this.state };
    if (this.port !== undefined) status.port = this.port;
    if (this.client && this.client.sessionId && this.state !== 'stopped') status.sessionId = this.client.sessionId;
    if (this.window !== undefined && this.state !== 'stopped') status.window = this.window;
    return status;
  }

  /**
   * Connects to the editor, or launches it and waits until its MCP server answers (up to 10 minutes). A launch opens
   * the hidden editor unless `window` is `visible` (D6); where the hidden editor is unavailable a hidden start is
   * refused with `HIDDEN_UNAVAILABLE` and nothing is launched. The result's first line is the mode line.
   * @param {{ window?: UnrealEditorWindow, onProgress?: (line: string) => void, signal?: AbortSignal }} [options]
   * @returns {Promise<EditorOutcome>}
   */
  async start({ window = 'hidden', onProgress = () => undefined, signal } = {}) {
    this.dropDeadLaunch();
    if (this.state === 'ready' || this.state === 'busy') return { ok: true, text: this.runningText(window) };
    await this.adoptLaunchRecord();
    const recordedPort = readRecordedPort(this.project.root);
    if (recordedPort !== undefined && (await this.connectToOwnEditor(recordedPort))) {
      if (!this.launched) await this.learnWindowOfOpenEditor();
      return { ok: true, text: this.runningText(window) };
    }

    const running = findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform);
    if (running) {
      this.state = 'stopped';
      return { ok: false, text: this.openWithoutMcpText(recordedPort === undefined ? FIRST_MCP_PORT : recordedPort) };
    }
    if (window === 'hidden' && !isHiddenEditorSupported(this.platform)) return { ok: false, text: HIDDEN_UNAVAILABLE };

    // Another project's editor that is still opening has not taken its port yet.
    const isUsable = async (/** @type {number} */ candidate) => (await this.isPortFree(candidate)) && !(await this.isPortOfAnotherProject(candidate));
    const port = recordedPort !== undefined && (await isUsable(recordedPort)) ? recordedPort : await firstFreePort(FIRST_MCP_PORT, isUsable);
    recordPort(this.project.root, port);
    this.port = port;
    const launchArguments = this.launchArguments(window, port);
    this.launched = await this.launchEditor(window, launchArguments);
    this.window = window;
    writeLaunchRecord(this.project.root, {
      pid: this.launched.pid,
      port,
      window,
      uproject: this.project.uproject,
      arguments: launchArguments,
      launchedAt: new Date().toISOString(),
    });
    this.state = 'starting';
    onProgress(`Opening the Unreal Editor ${this.engine.version} for ${this.project.name} (${window} window) with its MCP server on port ${port}…`);
    return this.waitUntilReady({ onProgress, signal });
  }

  /**
   * Restarts the editor this helper launched with the other window (T3): saves the levels through
   * `LEVEL_SAVE_TOOL` first (waiting out a slow task), and stops there when the save fails. An editor this helper did not launch is never
   * restarted (D3).
   * @param {{ window: UnrealEditorWindow, onProgress?: (line: string) => void, signal?: AbortSignal }} options
   * @returns {Promise<EditorOutcome>}
   */
  async switchWindow({ window, onProgress = () => undefined, signal }) {
    this.dropDeadLaunch();
    await this.adoptLaunchRecord();
    if (!this.launched) return { ok: false, text: SWITCH_NOT_OURS(this.project.name) };
    if (window === this.window) return { ok: true, text: `${this.readyText()}\nThe editor already has a ${window} window, so it was not restarted.` };
    if (window === 'hidden' && !isHiddenEditorSupported(this.platform)) return { ok: false, text: HIDDEN_UNAVAILABLE };
    const saved = await this.saveLevels({ onProgress, signal });
    if (!saved.ok) return { ok: false, text: SWITCH_SAVE_FAILED(saved.text || 'the save tool reported an error') };
    onProgress(`Saved the levels — restarting the Unreal Editor for ${this.project.name} with a ${window} window…`);
    await this.stop();
    return this.start({ window, onProgress, signal });
  }

  /**
   * Saves the levels through `LEVEL_SAVE_TOOL`. While a slow task blocks the editor's tools (a freshly started
   * editor compiles assets for a while), the save is retried every 5 s for up to 5 minutes.
   * @param {{ onProgress: (line: string) => void, signal?: AbortSignal }} options
   * @returns {Promise<EditorOutcome>}
   */
  async saveLevels({ onProgress, signal }) {
    const deadline = this.now() + SAVE_BUSY_WAIT_MS;
    const save = () => this.callTool(LEVEL_SAVE_TOOL.name, { ...LEVEL_SAVE_TOOL.arguments });
    let saved = await save();
    while (!saved.ok && SLOW_TASK_PATTERN.test(saved.text) && this.now() < deadline && !(signal && signal.aborted)) {
      onProgress(`The Unreal Editor for ${this.project.name} is busy with a slow task — saving the levels once it finishes…`);
      await this.sleep(EDITOR_POLL_EVERY_MS, signal);
      saved = await save();
    }
    return saved;
  }

  /**
   * Waits until no engine process has this project open (T4, D8): the user closes their editor themselves. The
   * waiting line is sent at once and every 30 s; nothing is ever signalled.
   * @param {{ onProgress?: (line: string) => void, signal?: AbortSignal }} [options]
   * @returns {Promise<EditorOutcome>} ok once the project is closed; otherwise `TAKEOVER_TIMED_OUT` or `TAKEOVER_CANCELLED`.
   */
  async waitUntilClosed({ onProgress = () => undefined, signal } = {}) {
    const startedAt = this.now();
    let remindedAt = -Infinity;
    while (findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform)) {
      if (signal && signal.aborted) return { ok: false, text: TAKEOVER_CANCELLED };
      if (this.now() - startedAt >= TAKEOVER_WAIT_MS) return { ok: false, text: TAKEOVER_TIMED_OUT(this.project.name) };
      if (this.now() - remindedAt >= TAKEOVER_REMIND_EVERY_MS) {
        remindedAt = this.now();
        onProgress(TAKEOVER_WAITING(this.project.name));
      }
      await this.sleep(TAKEOVER_POLL_EVERY_MS, signal);
    }
    return { ok: true, text: `${this.project.name} is closed.` };
  }

  /**
   * Asks the editor this helper started to quit, waits for it, and kills it only if it will not quit. A killed
   * editor is waited for until it is gone, so a restart can open the project again on the same port.
   * @returns {Promise<EditorOutcome>}
   */
  async stop() {
    this.dropDeadLaunch();
    await this.adoptLaunchRecord();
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
    if (forced) {
      this.signalProcess(pid, true);
      const killDeadline = this.now() + EDITOR_KILL_WAIT_MS;
      while (this.isLaunchedAlive() && this.now() < killDeadline) await this.sleep(KILL_POLL_EVERY_MS);
    }
    this.forgetLaunch();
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
   * Opens an MCP session on a port unless another project's editor uses it: several editors may be open at once, and
   * projects made while none was open record the same port, so a job must never reach another project's editor.
   * @param {number} port
   * @returns {Promise<boolean>}
   */
  async connectToOwnEditor(port) {
    return !this.launched && (await this.isPortOfAnotherProject(port)) ? false : this.connect(port);
  }

  /**
   * Whether an open editor of another project uses a port.
   * @param {number} port
   * @returns {Promise<boolean>}
   */
  async isPortOfAnotherProject(port) {
    const ownKey = projectPathKey(this.project.uproject, this.platform);
    return (await this.listProcesses()).some((entry) => {
      if (!EDITOR_PROCESS_PATTERN.test(entry.args) || isHeadlessProcess(entry)) return false;
      const uproject = uprojectPathOf(entry.args);
      return uproject !== undefined && projectPathKey(uproject, this.platform) !== ownKey && mcpPortOfProcess(entry, uproject) === port;
    });
  }

  /**
   * Opens an MCP session on a port; on success the editor is ready.
   * @param {number} port
   * @returns {Promise<boolean>}
   */
  async connect(port) {
    this.dropDeadLaunch();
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
   * The editor's launch arguments: the project and the MCP flags on a port; the visible editor is today's launch, the
   * hidden one adds `HIDDEN_EDITOR_RECIPE.extraArguments` (D2).
   * @param {UnrealEditorWindow} window
   * @param {number} port
   * @returns {string[]}
   */
  launchArguments(window, port) {
    const args = [this.project.uproject, MCP_START_FLAG, `-ModelContextProtocolPort=${port}`, '-unattended', '-nosplash'];
    return window === 'visible' ? args : [...args, ...HIDDEN_EDITOR_RECIPE.extraArguments];
  }

  /**
   * Launches the editor with these arguments: spawned directly, or for a hidden editor through the recipe's launcher.
   * @param {UnrealEditorWindow} window
   * @param {string[]} args - From `launchArguments`.
   * @returns {Promise<LaunchedEditor>}
   */
  async launchEditor(window, args) {
    const binary = editorBinary(this.engine.root, this.platform);
    const usesOpenLauncher = window === 'hidden' && HIDDEN_EDITOR_RECIPE.launcher === 'macos-open-hidden';
    if (usesOpenLauncher) return this.launchThroughOpen(binary, args);
    return this.launch(binary, args, { cwd: this.project.root });
  }

  /**
   * Adopts the project's launch record when this helper run launched nothing: the recorded editor becomes this
   * session's launched editor only while a live process matches the record exactly (`isRecordedEditor`); otherwise
   * the record is stale and removed, and any editor on the project stays user-opened.
   */
  async adoptLaunchRecord() {
    if (this.launched) return;
    const record = readLaunchRecord(this.project.root);
    if (!record) return;
    const recordedProcess = (await this.listProcesses()).find((entry) => entry.pid === record.pid);
    if (!recordedProcess || !isRecordedEditor(record, recordedProcess, this.platform)) {
      removeLaunchRecord(this.project.root);
      return;
    }
    const { pid } = record;
    this.launched = { pid, exited: () => !this.isAlive(pid) };
    this.window = record.window;
    this.port = record.port;
  }

  /**
   * Drops this session's launched editor once its process is gone — stopped by another helper run through the
   * launch record, crashed, or closed by hand — so a dead pid is never reported in a mode line, signalled by `stop`,
   * or kept as `ready`. The launch record is removed only while it still names that process: another run may already
   * have launched a new editor and written its own record.
   */
  dropDeadLaunch() {
    if (!this.launched || this.isLaunchedAlive()) return;
    const record = readLaunchRecord(this.project.root);
    if (record && record.pid === this.launched.pid) removeLaunchRecord(this.project.root);
    this.launched = undefined;
    this.markStopped();
  }

  /** Forgets the editor this helper launched, and its launch record: it quit, was closed, or is gone. */
  forgetLaunch() {
    this.launched = undefined;
    removeLaunchRecord(this.project.root);
  }

  /**
   * The `macos-open-hidden` launcher: `open -g -j -n -a <UnrealEditor.app> --args …`, then the editor's own process,
   * found by its `.uproject`, stands for the launch (the `open` process itself exits at once).
   * @param {string} binary - The editor executable inside its `.app` bundle.
   * @param {string[]} args
   * @returns {Promise<LaunchedEditor>}
   */
  async launchThroughOpen(binary, args) {
    const appBundle = binary.slice(0, binary.indexOf('.app') + '.app'.length);
    const opener = this.launch('open', ['-g', '-j', '-n', '-a', appBundle, '--args', ...args], { cwd: this.project.root });
    const deadline = this.now() + OPEN_LAUNCH_PID_TIMEOUT_MS;
    while (this.now() < deadline) {
      const editorProcess = findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform);
      if (editorProcess) return { pid: editorProcess.pid, exited: () => !this.isAlive(editorProcess.pid) };
      await this.sleep(OPEN_LAUNCH_POLL_EVERY_MS);
    }
    return opener;
  }

  /** Records the window of an editor this helper connected to but did not launch, read from its command line. */
  async learnWindowOfOpenEditor() {
    const editorProcess = findEditorProcess(await this.listProcesses(), this.project.uproject, this.platform);
    this.window = editorProcess ? windowOfProcess(editorProcess) : undefined;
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
        this.forgetLaunch();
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
    this.dropDeadLaunch();
    if (this.client && (this.state === 'ready' || this.state === 'busy')) return { ok: true, client: this.client };
    await this.adoptLaunchRecord();
    const port = this.port !== undefined ? this.port : readRecordedPort(this.project.root);
    if (port !== undefined && (await this.connectToOwnEditor(port))) return { ok: true, client: /** @type {McpClient} */ (this.client) };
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
        if (this.launched) this.forgetLaunch();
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
    this.window = undefined;
  }

  /**
   * Whether the editor this helper launched is still running.
   * @returns {boolean}
   */
  isLaunchedAlive() {
    return Boolean(this.launched && !this.launched.exited() && this.isAlive(this.launched.pid));
  }

  /**
   * The ready result: the mode line (hidden or visible for an editor this helper launched, `your open editor`
   * otherwise), then the project and engine.
   * @returns {string}
   */
  readyText() {
    return `${this.modeLine()}\nProject ${this.project.name}, Unreal Editor ${this.engine.version}.`;
  }

  /**
   * The contract's mode line for the editor the tools now drive.
   * @returns {string}
   */
  modeLine() {
    if (!this.launched) return MODE_LINES.user(this.port);
    return this.window === 'visible' ? MODE_LINES.visible(this.port) : MODE_LINES.hidden(this.port);
  }

  /**
   * The result of a start that found the editor already running: ready, plus a note when this helper's editor has
   * another window than the one asked for (a start never restarts it; a switch does).
   * @param {UnrealEditorWindow} window - The window the start asked for.
   * @returns {string}
   */
  runningText(window) {
    const hasOtherWindow = Boolean(this.launched) && this.window !== undefined && this.window !== window;
    const note = hasOtherWindow ? `\nIt already has a ${this.window} window — use unreal_editor switch to change it.` : '';
    return `${this.readyText()}${note}`;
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
 * the editor the jobs drive; plus the open editors on this computer, read at most every 10 s.
 * @param {EditorDeps} [deps] - Replaces the computer for tests.
 * @returns {{
 *   forProject: (project: import('./discover').UnrealProject, engine: import('./discover').UnrealEngineInfo) => UnrealEditorSession,
 *   statusOf: (project: import('./discover').UnrealProject|undefined) => import('../protocol').BridgeUnrealEditor|undefined,
 *   openEditors: (options?: { fresh?: boolean }) => Promise<OpenEditorEntry[]>,
 * }}
 */
function createEditorRegistry(deps = {}) {
  /** @type {Map<string, UnrealEditorSession>} */
  const sessions = new Map();
  const platform = deps.platform || process.platform;
  const listProcesses = deps.listProcesses || (() => listSystemProcesses(platform));
  const probeMcp = deps.probeMcp || ((/** @type {number} */ port) => probeMcpPort(port, deps.fetch || globalThis.fetch));
  const now = deps.now || Date.now;
  /** @type {{ readAt: number, entries: OpenEditorEntry[] }|undefined} */
  let openEditorsCache;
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
    async openEditors({ fresh = false } = {}) {
      const isCacheFresh = openEditorsCache !== undefined && now() - openEditorsCache.readAt < OPEN_EDITORS_CACHE_MS;
      if (openEditorsCache && isCacheFresh && !fresh) return openEditorsCache.entries;
      const entries = await listOpenEditors({ listProcesses, sessions: sessions.values(), probeMcp, platform });
      openEditorsCache = { readAt: now(), entries };
      return entries;
    },
  };
}

module.exports = {
  UnrealEditorSession,
  createEditorRegistry,
  listOpenEditors,
  uprojectPathOf,
  isCompanionUproject,
  editorBinary,
  mcpUrl,
  readRecordedPort,
  recordPort,
  readLaunchRecord,
  isRecordedEditor,
  firstFreePort,
  findEditorProcess,
  listSystemProcesses,
  isLoopbackPortFree,
  isHiddenEditorSupported,
  FIRST_MCP_PORT,
  EDITOR_SETTINGS_INI,
  MCP_SETTINGS_SECTION,
  LAUNCH_RECORD_FILE,
  OPEN_EDITORS_CACHE_MS,
  MCP_PROBE_TIMEOUT_MS,
  TAKEOVER_WAIT_MS,
  HIDDEN_UNAVAILABLE,
  SWITCH_NOT_OURS,
  SWITCH_SAVE_FAILED,
  TAKEOVER_NOT_OPEN,
  TAKEOVER_AMBIGUOUS,
  TAKEOVER_WAITING,
  TAKEOVER_TIMED_OUT,
  TAKEOVER_CANCELLED,
  MODE_LINES,
};
