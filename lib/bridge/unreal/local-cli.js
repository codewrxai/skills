'use strict';

/**
 * `codewrx unreal …` (plan T10, D-P13): the companion-project jobs from a terminal, so a local Claude Code session
 * creates, drives, packages and serves the same companion projects the App Builder does. Every command that works in a
 * project runs in the one `--project` names, else the one it is run in, else the only one there is. Every command runs
 * the helper's own `unreal/` modules through `executeUnreal`, with the same tiers, and prints progress as it streams.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { readSettings, saveLinkedProjects } = require('../config');
const { defaultProjectsFolder } = require('../linked-projects');
const { discoverUnrealEngines, createUnrealWorkspace, uprojectIn, shortVersion, WASM_MISSING_WARNING } = require('./discover');
const { createEditorRegistry, isCompanionUproject, readRecordedPort, mcpUrl } = require('./editor');
const { createExportServer } = require('./serve');
const { companionOrigins } = require('./scaffold');
const { executeUnreal, engineForProject } = require('./ops');
const { targetEnginesOf } = require('../policy');

const USAGE = `
codewrx unreal — companion Unreal projects for the App Builder, from this terminal

Usage
  codewrx unreal engines                         List the Unreal Engines on this computer
  codewrx unreal list                            The companion projects in the Unreal folder, then linked ones
  codewrx unreal status                          The project's editor and export server, and every open editor
  codewrx unreal create <Name> [--origin <url>]… Create a companion project in ~/Documents/Unreal Projects (or in
                                                 --path <folder>, needs --yes), then open its editor with MCP
  codewrx unreal adopt <path/to/Game.uproject>   Add the bridge to an existing Unreal project (needs --yes)
  codewrx unreal open <abs/Game.uproject>        Remember a companion project anywhere on this computer, so it can be
                                                 named from then on (needs --yes)
  codewrx unreal origins <url>…                  Let more web origins embed the project's game
  codewrx unreal editor start [--window hidden|visible]
                                                 Open the project's editor with MCP (hidden by default)
  codewrx unreal editor stop|status              Close the editor this command opened, or report the editor
  codewrx unreal editor switch --window hidden|visible
                                                 Save the levels and reopen the bridge's editor with that window
  codewrx unreal editor takeover [<Name> | --path <abs>.uproject] --yes
                                                 Wait for you to close your own editor, then reopen it with MCP
                                                 (needs --yes)
  codewrx unreal build-level <abs>/scene.json [--overwrite]
                                                 Build a level from a scene file, headless (no editor window);
                                                 --overwrite needs --yes
  codewrx unreal run-script <abs>/script.py [--timeout <s>]
                                                 Run an editor Python script, headless (needs --yes)
  codewrx unreal tools [toolset]                 List the editor's MCP tools with their tiers
  codewrx unreal call <Tool> [json] [--out f]    Call one editor tool (--out saves a returned image); a tool that
                                                 asks first or runs a script needs --yes
  codewrx unreal package                         Package for a quick test on this computer (Development)
  codewrx unreal package --release               Package to publish, for players on computers (Shipping)
  codewrx unreal package --mobile                Package to publish, for computers, phones and tablets (Shipping; cooks
                                                 the textures a second time, so it takes longer and is larger)
  codewrx unreal serve start|stop|status         Serve the packaged export in place

Options
  --project <Name>      The companion project to work in, by name, or <folder>/<Name> when two share a name
                        (default: the project folder this terminal is in, else the only project there is)
  --unreal <root>       The Unreal Engine root to use (default: discovered)
  --window <w>          hidden (no window on screen) or visible, for editor start and editor switch
  --path <path>         create: the folder to create the project in; editor takeover: the .uproject of the open
                        editor to take over, when two open projects share a name
  --overwrite           Let build-level replace a level that already exists (asks first: needs --yes)
  --release             package: the build to publish (Shipping)
  --mobile              package: the build to publish, with phone and tablet textures in the same site
  --timeout <s>         How long run-script may run, 10 to 3600 seconds (default 600)
  --yes                 Agree to a command or tool that asks first or runs a script
`;

/** The `.mcp.json` server name local Claude Code uses for the editor (unreal-engine-platform.md). */
const MCP_SERVER_NAME = 'unreal-editor';
/** The exit code of a command line that could not be understood (the usage is printed). */
const USAGE_EXIT_CODE = 2;

/**
 * @typedef {{
 *   command: string,
 *   positional: string[],
 *   unreal?: string,
 *   project?: string,
 *   origins: string[],
 *   out?: string,
 *   timeout?: string,
 *   window?: string,
 *   path?: string,
 *   overwrite: boolean,
 *   release: boolean,
 *   mobile: boolean,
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
  const parsed = { command: '', positional: [], origins: [], overwrite: false, release: false, mobile: false, yes: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
      i += 1;
      return value;
    };
    if (arg === '-h' || arg === '--help') parsed.help = true;
    else if (arg === '--unreal') parsed.unreal = takeValue();
    else if (arg === '--project') parsed.project = takeValue();
    else if (arg === '--origin') parsed.origins.push(takeValue());
    else if (arg === '--out') parsed.out = takeValue();
    else if (arg === '--timeout') parsed.timeout = takeValue();
    else if (arg === '--window') parsed.window = takeValue();
    else if (arg === '--path') parsed.path = takeValue();
    else if (arg === '--overwrite') parsed.overwrite = true;
    else if (arg === '--release') parsed.release = true;
    else if (arg === '--mobile') parsed.mobile = true;
    else if (arg === '--yes') parsed.yes = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`);
    else if (!parsed.command) parsed.command = arg;
    else parsed.positional.push(arg);
  }
  return parsed;
}

/**
 * The operation a command line asks for, an error sentence (printed with the usage), or a refusal of a file it
 * names (printed alone).
 * @param {UnrealCliArgs} args
 * @returns {{ op: Record<string, unknown> } | { error: string } | { refused: string }}
 */
function operationFor(args) {
  const [first, second] = args.positional;
  switch (args.command) {
    case 'status':
      return { op: { kind: 'unreal.project', action: 'status' } };
    case 'list':
      return { op: { kind: 'unreal.project', action: 'list' } };
    case 'create':
      if (!first) return { error: 'create needs a project name.' };
      return { op: { kind: 'unreal.project', action: 'create', name: first, ...(args.path === undefined ? {} : { path: path.resolve(args.path) }) } };
    case 'adopt':
      return first ? { op: { kind: 'unreal.project', action: 'adopt', path: path.resolve(first) } } : { error: 'adopt needs the path of a .uproject file.' };
    case 'open':
      if (!first) return { error: 'open needs a project name or the absolute path of a .uproject.' };
      return { op: { kind: 'unreal.project', action: 'open', ...(path.isAbsolute(first) ? { path: path.resolve(first) } : { name: first }) } };
    case 'origins':
      return args.positional.length ? { op: { kind: 'unreal.project', action: 'origins', origins: args.positional } } : { error: 'origins needs at least one origin.' };
    case 'editor':
      return editorOperation(first, second, args);
    case 'build-level':
      return first ? buildLevelOperation(path.resolve(first), args.overwrite) : { error: 'build-level needs the path of a JSON scene file.' };
    case 'run-script':
      return first ? runScriptOperation(path.resolve(first), args.timeout) : { error: 'run-script needs the path of a Python script file.' };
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
      return { op: { kind: 'unreal.package', ...(args.release ? { release: true } : {}), ...(args.mobile ? { mobile: true } : {}) } };
    case 'serve':
      return ['start', 'stop', 'status'].includes(first) ? { op: { kind: 'unreal.serve', action: first } } : { error: 'Use serve start, serve stop or serve status.' };
    default:
      return { error: `Unknown command "${args.command}".` };
  }
}

/**
 * The `unreal.editor` operation of `editor <action>`; the policy checks the window and the takeover target.
 * @param {string|undefined} action - start, stop, status, switch or takeover.
 * @param {string|undefined} projectName - The project `editor takeover` names.
 * @param {UnrealCliArgs} args
 * @returns {{ op: Record<string, unknown> } | { error: string }}
 */
function editorOperation(action, projectName, args) {
  const kind = 'unreal.editor';
  switch (action) {
    case 'start':
      return { op: args.window === undefined ? { kind, action } : { kind, action, window: args.window } };
    case 'stop':
    case 'status':
      return { op: { kind, action } };
    case 'switch':
      return args.window === undefined ? { error: 'editor switch needs --window hidden or --window visible.' } : { op: { kind, action, window: args.window } };
    case 'takeover': {
      /** @type {Record<string, unknown>} */
      const op = { kind, action };
      if (projectName !== undefined) op.name = projectName;
      if (args.path !== undefined) op.path = path.resolve(args.path);
      return { op };
    }
    default:
      return { error: 'Use editor start, stop, status, switch or takeover.' };
  }
}

/**
 * The `build_level` operation for a scene file: the parsed scene, and `overwrite` when `--overwrite` was given.
 * @param {string} sceneFile - Absolute path of the JSON scene file.
 * @param {boolean} overwrite
 * @returns {{ op: Record<string, unknown> } | { refused: string }}
 */
function buildLevelOperation(sceneFile, overwrite) {
  let scene;
  try {
    scene = JSON.parse(fs.readFileSync(sceneFile, 'utf8'));
  } catch {
    return { refused: `Refused: ${sceneFile} is not a readable JSON scene file.` };
  }
  const op = { kind: 'unreal.project', action: 'build_level', scene };
  return { op: overwrite ? { ...op, overwrite: true } : op };
}

/**
 * The `run_script` operation for a script file: its text, and `timeoutSeconds` when `--timeout` was given (the
 * policy checks its range).
 * @param {string} scriptFile - Absolute path of the Python script.
 * @param {string|undefined} timeout - The `--timeout` value, in seconds.
 * @returns {{ op: Record<string, unknown> } | { refused: string }}
 */
function runScriptOperation(scriptFile, timeout) {
  let source;
  try {
    source = fs.readFileSync(scriptFile, 'utf8');
  } catch {
    return { refused: `Refused: ${scriptFile} is not a readable script file.` };
  }
  const op = { kind: 'unreal.project', action: 'run_script', source };
  return { op: timeout === undefined ? op : { ...op, timeoutSeconds: Number(timeout) } };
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
 * The companion project a folder is, or is inside, remembered so the bridge can name it too.
 * @param {string} folder - Absolute.
 * @param {import('./discover').UnrealWorkspace} workspace
 * @returns {import('./discover').UnrealProject|{ refused: string }|undefined} Undefined outside every Unreal project.
 */
function projectOfFolder(folder, workspace) {
  for (let candidate = folder; ; candidate = path.dirname(candidate)) {
    const known = workspace.at(candidate);
    if (known) return known;
    const uproject = uprojectIn(candidate);
    if (uproject && isCompanionUproject(uproject)) return workspace.link(candidate);
    if (uproject) return { refused: `${uproject} is not set up for the Desktop Client Bridge yet — run codewrx unreal adopt "${uproject}".` };
    if (candidate === path.dirname(candidate)) return undefined;
  }
}

/**
 * The project a command works in: the one `--project` names, else the one this terminal is in, else the only known one.
 * @param {string|undefined} named - The `--project` value.
 * @param {string} cwd
 * @param {import('./discover').UnrealWorkspace} workspace
 * @returns {{ project: string } | { refused: string }} The name the operation's target carries, or why there is none.
 */
function targetProject(named, cwd, workspace) {
  if (named !== undefined) {
    const found = workspace.find(named);
    return found.ok ? { project: workspace.referenceOf(found.project) } : { refused: found.reason };
  }
  const here = projectOfFolder(cwd, workspace);
  if (here) return 'refused' in here ? here : { project: workspace.referenceOf(here) };
  const projects = workspace.projects();
  if (projects.length === 1) return { project: projects[0].name };
  if (!projects.length) return { refused: `There is no companion Unreal project yet — codewrx unreal create <Name> makes one in ${workspace.folder}.` };
  const names = projects.map((project) => workspace.referenceOf(project)).join(', ');
  return { refused: `Say which companion project with --project <Name>, or run this in its folder: ${names}.` };
}

/**
 * Runs `codewrx unreal …`.
 * @param {string[]} argv - The arguments after `unreal`.
 * @param {{
 *   output?: CliOutput,
 *   settingsFile?: string,
 *   engines?: () => import('./discover').UnrealEngineInfo[],
 *   editorDeps?: import('./editor').EditorDeps,
 *   runEngine?: import('./engine-process').RunEngineProcess,
 *   home?: string,
 *   cwd?: string,
 * }} [deps] - `engines`, `editorDeps` and `runEngine` replace engine discovery, the editor's computer and the
 *   engine for tests; `home` is the folder `~/Documents/Unreal Projects` is under; `cwd` is the
 *   folder the command runs in.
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
  const engines = deps.engines || (() => discoverUnrealEngines({ explicit: explicitEngine }));
  if (args.command === 'engines') {
    for (const line of engineLines(engines())) output.write(line);
    return 0;
  }

  const workspace = createUnrealWorkspace({
    unrealDir: defaultProjectsFolder('Unreal', { home: deps.home || os.homedir() }),
    linkedRoots: settings.linkedUnrealProjects,
    onLinkedChange: (roots) => saveLinkedProjects('linkedUnrealProjects', roots, deps.settingsFile),
  });

  const request = operationFor(args);
  if ('error' in request) {
    output.error(`${request.error}\n${USAGE}`);
    return USAGE_EXIT_CODE;
  }
  if ('refused' in request) {
    output.error(request.refused);
    return 1;
  }
  const op = /** @type {import('../protocol').BridgeOperation} */ (request.op);
  if (targetEnginesOf(op).length) {
    const target = targetProject(args.project, path.resolve(deps.cwd || process.cwd()), workspace);
    if ('refused' in target) {
      output.error(target.refused);
      return 1;
    }
    op.target = { engine: 'unreal', project: target.project };
  }
  return runOperation(op, { args, settings, workspace, engines, output, editorDeps: deps.editorDeps, runEngine: deps.runEngine });
}

/**
 * The export server the local commands use, allowing what the helper's own does (D3): every paired App Builder, the
 * origins named with `--origin`, UnrealTemplate's dev server and, while a stored credential's runtime is WebContainer,
 * the preview pattern — so `codewrx unreal serve start` serves a WebContainer preview too.
 * @param {{
 *   settings: import('../config').BridgeSettings,
 *   extraOrigins?: string[],
 *   output: CliOutput,
 *   serveDeps?: import('./serve').ServeDeps,
 * }} options - `serveDeps` replaces the computer for tests.
 * @returns {ReturnType<typeof createExportServer>}
 */
function createLocalExportServer({ settings, extraOrigins = [], output, serveDeps = {} }) {
  return createExportServer({
    ...serveDeps,
    allowOrigins: () => companionOrigins({ servers: settings.servers, extra: extraOrigins }),
    logger: { info: (message) => output.write(message), error: (message) => output.error(message) },
  });
}

/**
 * Runs one operation through `executeUnreal`, printing its progress and result.
 * @param {import('../protocol').BridgeOperation} op
 * @param {{
 *   args: UnrealCliArgs,
 *   settings: import('../config').BridgeSettings,
 *   workspace: import('./discover').UnrealWorkspace,
 *   engines: () => import('./discover').UnrealEngineInfo[],
 *   output: CliOutput,
 *   editorDeps?: import('./editor').EditorDeps,
 *   runEngine?: import('./engine-process').RunEngineProcess,
 * }} context
 * @returns {Promise<number>}
 */
async function runOperation(op, { args, settings, workspace, engines, output, editorDeps, runEngine }) {
  const editors = createEditorRegistry(editorDeps);
  const defaultOrigins = () => companionOrigins({ servers: settings.servers, extra: args.origins });
  /** @type {import('../protocol').BridgeJobEvent|undefined} */
  let finalEvent;
  await executeUnreal(
    { jobId: `local_${Date.now()}`, op, allowScripts: args.yes, consentGranted: args.yes },
    {
      workspace,
      engines,
      editors,
      exportServer: createLocalExportServer({ settings, extraOrigins: args.origins, output }),
      runEngine,
      defaultOrigins,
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
  if (op.kind === 'unreal.project' && op.action === 'status') printOpenEditors(await editors.openEditors({ fresh: true }), output);
  const workedIn = op.target ? op.target.project : result.project;
  if (workedIn !== undefined) printMcpEntry(op, workedIn, { workspace, engines, output });
  return result.ok ? 0 : 1;
}

/**
 * Prints every Unreal project open on this computer with its `.uproject` path, MCP state and who opened it. Paths
 * are printed here only: this terminal is the user's own, while the hello sends names (D7).
 * @param {import('./editor').OpenEditorEntry[]} openEditors
 * @param {CliOutput} output
 */
function printOpenEditors(openEditors, output) {
  if (!openEditors.length) {
    output.write('No Unreal project is open in an editor on this computer.');
    return;
  }
  output.write(`Open Unreal projects (${openEditors.length}):`);
  for (const entry of openEditors) output.write(`- ${openEditorLine(entry)}`);
}

/**
 * One open project's line: name, path, kind of process, MCP state, who opened it, and whether it is a companion.
 * An editor reads as opened by the Desktop Client Bridge only when its project's launch record matches it, which is
 * exactly when `editor stop` and `editor switch` act on it.
 * @param {import('./editor').OpenEditorEntry} entry
 * @returns {string}
 */
function openEditorLine(entry) {
  const kind = entry.headless ? 'headless engine job' : 'editor';
  const mcpState = entry.servesMcp ? `MCP on port ${entry.port}` : 'no MCP server';
  const opener = entry.openedBy === 'bridge' ? 'opened by the Desktop Client Bridge' : 'opened by you';
  const companion = entry.companion ? 'companion project' : 'not a companion project';
  return `${entry.name}: ${entry.uproject} — ${kind}, ${mcpState}, ${opener}, ${companion}`;
}

/**
 * After a create, adopt, status or editor command, prints the `.mcp.json` entry for the project's editor.
 * @param {import('../protocol').BridgeOperation} op
 * @param {string} reference - The project the command worked in.
 * @param {{
 *   workspace: import('./discover').UnrealWorkspace,
 *   engines: () => import('./discover').UnrealEngineInfo[],
 *   output: CliOutput,
 * }} context
 */
function printMcpEntry(op, reference, { workspace, engines, output }) {
  const opensEditor = op.kind === 'unreal.editor' || (op.kind === 'unreal.project' && (op.action === 'create' || op.action === 'adopt' || op.action === 'status'));
  const found = workspace.find(reference);
  if (!opensEditor || !found.ok) return;
  const { project } = found;
  const port = readRecordedPort(project.root);
  if (port === undefined) return;
  const engine = engineForProject(project, engines());
  output.write(`\n.mcp.json entry for Claude Code (${project.name}${engine ? `, Unreal Engine ${engine.version}` : ''}):\n${mcpJsonEntry(port)}`);
}

module.exports = { runUnrealCli, parseUnrealArgs, operationFor, mcpJsonEntry, createLocalExportServer, USAGE };
