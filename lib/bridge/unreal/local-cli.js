'use strict';

/**
 * `codewrx unreal …` (plan T10, D-P13): the companion-project jobs from a terminal, so a local Claude Code session
 * creates, drives, packages and serves the same companion project the App Builder does. Every command runs the
 * helper's own `unreal/` modules through `executeUnreal`, with the same tiers, and prints progress as it streams.
 */

const fs = require('fs');
const path = require('path');

const { readSettings, saveCurrentUnrealProject } = require('../config');
const { discoverUnrealEngines, createUnrealWorkspace, unrealProjectsFolder, shortVersion, WASM_MISSING_WARNING } = require('./discover');
const { createEditorRegistry, readRecordedPort, listSystemProcesses, findEditorProcess, mcpUrl } = require('./editor');
const { createExportServer } = require('./serve');
const { companionOrigins } = require('./scaffold');
const { executeUnreal, engineForProject } = require('./ops');

const USAGE = `
codewrx unreal — companion Unreal projects for the App Builder, from this terminal

Usage
  codewrx unreal engines                         List the Unreal Engines on this computer
  codewrx unreal status                          The current companion project, its editor and export server
  codewrx unreal list                            The companion projects in the Unreal folder
  codewrx unreal create <Name> [--origin <url>]… Create a companion project, then open its editor with MCP
  codewrx unreal adopt <path/to/Game.uproject>   Add the bridge to an existing Unreal project
  codewrx unreal open <Name>                     Make a companion project the current one
  codewrx unreal origins <url>…                  Let more web origins embed the current project's game
  codewrx unreal editor start|stop               Open or close the current project's editor (MCP on)
  codewrx unreal tools [toolset]                 List the editor's MCP tools with their tiers
  codewrx unreal call <Tool> [json] [--out f]    Call one editor tool (--out saves a returned image)
  codewrx unreal package                         Package the current project for the web (Wasm)
  codewrx unreal serve start|stop|status         Serve the packaged export in place

Options
  --projects <folder>   The Unity projects folder (default: the Desktop Agent's stored one); companion Unreal
                        projects live in the Unreal folder beside it
  --unreal <root>       The Unreal Engine root to use (default: discovered)
  --project <Name>      Run against this companion project (it becomes the current one)
  --yes                 Run a tool that asks first or needs Allow scripts
`;

/** The `.mcp.json` server name local Claude Code uses for the editor (unreal-engine-platform.md). */
const MCP_SERVER_NAME = 'unreal-editor';
/** How long `editor stop` waits for the editor to quit. */
const EDITOR_QUIT_WAIT_MS = 60_000;
const EDITOR_QUIT_POLL_MS = 1_000;
/** The exit code of a command line that could not be understood (the usage is printed). */
const USAGE_EXIT_CODE = 2;

/**
 * @typedef {{
 *   command: string,
 *   positional: string[],
 *   projects?: string,
 *   unreal?: string,
 *   project?: string,
 *   origins: string[],
 *   out?: string,
 *   yes: boolean,
 *   help: boolean,
 * }} UnrealCliArgs
 * @typedef {{ write: (text: string) => void, error: (text: string) => void }} CliOutput
 */

/**
 * Parses `codewrx unreal` arguments.
 * @param {string[]} argv
 * @returns {UnrealCliArgs}
 * @throws {Error} On an option without its value or an unknown option.
 */
function parseUnrealArgs(argv) {
  /** @type {UnrealCliArgs} */
  const parsed = { command: '', positional: [], origins: [], yes: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
      i += 1;
      return value;
    };
    if (arg === '-h' || arg === '--help') parsed.help = true;
    else if (arg === '--projects') parsed.projects = takeValue();
    else if (arg === '--unreal') parsed.unreal = takeValue();
    else if (arg === '--project') parsed.project = takeValue();
    else if (arg === '--origin') parsed.origins.push(takeValue());
    else if (arg === '--out') parsed.out = takeValue();
    else if (arg === '--yes') parsed.yes = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`);
    else if (!parsed.command) parsed.command = arg;
    else parsed.positional.push(arg);
  }
  return parsed;
}

/**
 * The operation a command line asks for, or an error sentence.
 * @param {UnrealCliArgs} args
 * @returns {{ op: Record<string, unknown> } | { error: string }}
 */
function operationFor(args) {
  const [first, second] = args.positional;
  switch (args.command) {
    case 'status':
      return { op: { kind: 'unreal.project', action: 'status' } };
    case 'list':
      return { op: { kind: 'unreal.project', action: 'list' } };
    case 'create':
      return first ? { op: { kind: 'unreal.project', action: 'create', name: first } } : { error: 'create needs a project name.' };
    case 'adopt':
      return first ? { op: { kind: 'unreal.project', action: 'adopt', path: path.resolve(first) } } : { error: 'adopt needs the path of a .uproject file.' };
    case 'open':
      return first ? { op: { kind: 'unreal.project', action: 'open', name: first } } : { error: 'open needs a project name.' };
    case 'origins':
      return args.positional.length ? { op: { kind: 'unreal.project', action: 'origins', origins: args.positional } } : { error: 'origins needs at least one origin.' };
    case 'editor':
      return first === 'start' ? { op: { kind: 'unreal.editor', action: 'start' } } : { error: 'Use editor start or editor stop.' };
    case 'tools':
      return { op: first ? { kind: 'unreal.tools', toolset: first } : { kind: 'unreal.tools' } };
    case 'call': {
      if (!first) return { error: 'call needs the exact name of an editor tool.' };
      try {
        return { op: { kind: 'unreal.call', tool: first, arguments: second ? JSON.parse(second) : {} } };
      } catch {
        return { error: 'The tool arguments must be one JSON object.' };
      }
    }
    case 'package':
      return { op: { kind: 'unreal.package' } };
    case 'serve':
      return ['start', 'stop', 'status'].includes(first) ? { op: { kind: 'unreal.serve', action: first } } : { error: 'Use serve start, serve stop or serve status.' };
    default:
      return { error: `Unknown command "${args.command}".` };
  }
}

/**
 * The lines describing each engine found.
 * @param {import('./discover').UnrealEngineInfo[]} engines
 * @returns {string[]}
 */
function engineLines(engines) {
  if (!engines.length) return ['No Unreal Engine 5.9 or newer was found (pass --unreal <engine root>).'];
  return engines.map((engine) => {
    if (!engine.usable) return `${engine.root}: not usable — ${engine.reason}`;
    const wasm = engine.hasWasmPlatform ? 'Wasm platform installed' : WASM_MISSING_WARNING(shortVersion(engine.version));
    return `Unreal Engine ${engine.version} at ${engine.root} (association ${engine.association || 'none'}): ${wasm}`;
  });
}

/**
 * The `.mcp.json` entry local Claude Code needs for an editor's MCP server.
 * @param {number} port
 * @returns {string}
 */
function mcpJsonEntry(port) {
  return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: mcpUrl(port) } } }, null, 2);
}

/**
 * Prints a tool listing as one line per tool: name, access mode and tier.
 * @param {string} text - The `unreal.tools` result JSON.
 * @param {CliOutput} output
 */
function printToolListing(text, output) {
  let listing;
  try {
    listing = JSON.parse(text);
  } catch {
    output.write(text);
    return;
  }
  for (const tool of listing.tools || []) output.write(`${tool.name}  [${tool.accessMode || '?'}] ${tool.tier}`);
  for (const toolset of listing.toolsets || []) output.write(`${toolset.name}  (${toolset.tools} tools)`);
  output.write(`${(listing.tools || []).length} tool(s); editor session ${listing.editorSessionId || 'unknown'}.`);
}

/**
 * Sends a signal to a process that may have exited meanwhile.
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 * @returns {boolean} False when the process was already gone (ESRCH).
 */
function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * Closes the current project's editor, whoever opened it: SIGTERM, a wait of up to a minute, then SIGKILL. On macOS
 * the editor can log its exit and still hang in teardown (seen live on UE 5.9.0), so the kill is needed.
 * @param {import('./discover').UnrealProject} project
 * @returns {Promise<string>}
 */
async function stopEditor(project) {
  const running = findEditorProcess(await listSystemProcesses(process.platform), project.uproject, process.platform);
  if (!running) return `The Unreal Editor for ${project.name} is not running.`;
  if (!signalProcess(running.pid, 'SIGTERM')) return `The Unreal Editor for ${project.name} had already quit (pid ${running.pid}).`;
  const deadline = Date.now() + EDITOR_QUIT_WAIT_MS;
  while (Date.now() < deadline) {
    const stillRunning = findEditorProcess(await listSystemProcesses(process.platform), project.uproject, process.platform);
    if (!stillRunning) return `The Unreal Editor for ${project.name} quit (pid ${running.pid}).`;
    await new Promise((resolve) => setTimeout(resolve, EDITOR_QUIT_POLL_MS));
  }
  if (!signalProcess(running.pid, 'SIGKILL')) return `The Unreal Editor for ${project.name} quit (pid ${running.pid}).`;
  return `The Unreal Editor for ${project.name} (pid ${running.pid}) did not quit in time and was closed.`;
}

/**
 * Runs `codewrx unreal …`.
 * @param {string[]} argv - The arguments after `unreal`.
 * @param {{ output?: CliOutput, settingsFile?: string }} [deps]
 * @returns {Promise<number>} The exit code.
 */
async function runUnrealCli(argv, deps = {}) {
  const output = deps.output || { write: (text) => console.log(text), error: (text) => console.error(text) };
  let args;
  try {
    args = parseUnrealArgs(argv);
  } catch (error) {
    output.error(`${/** @type {Error} */ (error).message}\n${USAGE}`);
    return USAGE_EXIT_CODE;
  }
  if (args.help || !args.command) {
    output.write(USAGE);
    return 0;
  }

  const settings = readSettings(deps.settingsFile);
  const explicitEngine = args.unreal ? path.resolve(args.unreal) : settings.unreal;
  const engines = () => discoverUnrealEngines({ explicit: explicitEngine });
  if (args.command === 'engines') {
    for (const line of engineLines(engines())) output.write(line);
    return 0;
  }

  const unityFolder = args.projects ? path.resolve(args.projects) : settings.projects[0];
  if (!unityFolder) {
    output.error('No projects folder: pass --projects "<folder>/Unity" (the Unreal folder is its sibling), or install the Desktop Agent with --projects.');
    return USAGE_EXIT_CODE;
  }
  const workspace = createUnrealWorkspace({
    unrealDir: unrealProjectsFolder(unityFolder),
    currentRoot: settings.currentUnrealProject,
    onCurrentChange: (root) => saveCurrentUnrealProject(root, deps.settingsFile),
  });
  if (args.project) {
    const named = workspace.resolve(args.project);
    if (!named) {
      output.error(`There is no companion Unreal project named "${args.project}" in ${workspace.folder}.`);
      return 1;
    }
    workspace.setCurrent(named.root);
  }

  if (args.command === 'editor' && args.positional[0] === 'stop') {
    const current = workspace.current();
    if (!current) {
      output.error('No companion Unreal project is current.');
      return 1;
    }
    output.write(await stopEditor(current));
    return 0;
  }

  const request = operationFor(args);
  if ('error' in request) {
    output.error(`${request.error}\n${USAGE}`);
    return USAGE_EXIT_CODE;
  }
  return runOperation(request.op, { args, settings, workspace, engines, output });
}

/**
 * Runs one operation through `executeUnreal`, printing its progress and result.
 * @param {Record<string, unknown>} op
 * @param {{
 *   args: UnrealCliArgs,
 *   settings: import('../config').BridgeSettings,
 *   workspace: import('./discover').UnrealWorkspace,
 *   engines: () => import('./discover').UnrealEngineInfo[],
 *   output: CliOutput,
 * }} context
 * @returns {Promise<number>}
 */
async function runOperation(op, { args, settings, workspace, engines, output }) {
  const servers = settings.servers.map((credential) => credential.server);
  /** @type {import('../protocol').BridgeJobEvent|undefined} */
  let finalEvent;
  await executeUnreal(
    { jobId: `local_${Date.now()}`, op: /** @type {any} */ (op), allowScripts: args.yes, consentGranted: args.yes },
    {
      workspace,
      engines,
      editors: createEditorRegistry(),
      exportServer: createExportServer(),
      defaultOrigins: () => companionOrigins({ servers, extra: args.origins }),
      emit: async (event) => {
        if (event.type === 'progress') output.write(`  ${event.line}`);
        if (event.type === 'final' || event.type === 'refused') finalEvent = event;
      },
    }
  );
  if (!finalEvent) return 1;
  if (finalEvent.type === 'refused') {
    output.error(`Refused: ${finalEvent.reason}`);
    return 1;
  }
  const result = finalEvent.result;
  if (op.kind === 'unreal.tools' && result.ok) printToolListing(result.text, output);
  else output.write(result.text);
  if (result.image && args.out) {
    fs.writeFileSync(path.resolve(args.out), Buffer.from(result.image.base64, 'base64'));
    output.write(`Saved the returned image to ${path.resolve(args.out)}.`);
  }
  printMcpEntry(op, workspace, engines, output);
  return result.ok ? 0 : 1;
}

/**
 * After a create, adopt or editor start, prints the `.mcp.json` entry for the current project's editor.
 * @param {Record<string, unknown>} op
 * @param {import('./discover').UnrealWorkspace} workspace
 * @param {() => import('./discover').UnrealEngineInfo[]} engines
 * @param {CliOutput} output
 */
function printMcpEntry(op, workspace, engines, output) {
  const opensEditor = op.kind === 'unreal.editor' || (op.kind === 'unreal.project' && (op.action === 'create' || op.action === 'adopt' || op.action === 'status'));
  const current = workspace.current();
  if (!opensEditor || !current) return;
  const port = readRecordedPort(current.root);
  if (port === undefined) return;
  const engine = engineForProject(current, engines());
  output.write(`\n.mcp.json entry for Claude Code (${current.name}${engine ? `, Unreal Engine ${engine.version}` : ''}):\n${mcpJsonEntry(port)}`);
}

module.exports = { runUnrealCli, parseUnrealArgs, operationFor, mcpJsonEntry, USAGE };
