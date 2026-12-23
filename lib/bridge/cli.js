'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseBridgeArgs, DEFAULT_SERVER } = require('./args');
const {
  readSettings,
  writeSettings,
  deleteBridgeConfig,
  saveSandboxProvider,
  bridgeConfigPath,
  saveLinkedProjects,
} = require('./config');
const { defaultProjectsFolder } = require('./linked-projects');
const { BridgeApi, UpdateRequiredError, NotPairedError } = require('./api');
const { ensurePaired, notPairedText } = require('./pairing');
const { runLoop, createJobQueue, STOPPED } = require('./loop');
const { BRIDGE_PROTOCOL_VERSION, isSafeJobId } = require('./protocol');
const { validateOperation } = require('./policy');
const { resolveTarget, sharedNameFolder } = require('./targets');
const log = require('./log');
const { discoverUnity, probeDevServer, createWorkspace, realOrResolved, isUnityProject } = require('./unity/discover');
const { executeUnity, executeUnityProject } = require('./unity/ops');
const { runProcess: defaultRunProcess } = require('./unity/run');
const { createUnityProbe } = require('./unity/editors');
const { discoverBlender, MIN_BLENDER_VERSION } = require('./blender/discover');
const { executeBlender } = require('./blender/run');
const { executeBlenderSetup, blenderHelloOf } = require('./blender/managed');
const { createBlenderWorkspace, executeBlenderCompanion } = require('./blender/project');
const { createBlenderExportServer } = require('./blender/serve');
const { discoverUnrealEngines, createUnrealWorkspace, shortVersion, WASM_MISSING_WARNING } = require('./unreal/discover');
const { createEditorRegistry, isHiddenEditorSupported } = require('./unreal/editor');
const { executeUnreal } = require('./unreal/ops');
const { createExportServer } = require('./unreal/serve');
const { companionOrigins } = require('./unreal/scaffold');
const service = require('./service');
const { prettyPath } = require('../paths');
const { version } = require('../../package.json');

const USAGE = `
codewrx bridge — Desktop Client Bridge (Unity, Unreal, Blender): connect this computer to the App Builder

Usage
  codewrx bridge --install-service --pair <code> [--projects <folder>]
                                                    Pair, then start the bridge now and whenever you log in
  codewrx bridge --uninstall-service               Stop the bridge and stop starting it at login
  codewrx bridge [--pair <code>] [options]         Run the bridge in this terminal until Ctrl-C
  codewrx bridge status                            Show the App Builders this computer is paired with
  codewrx bridge logout                            Unpair this computer and delete its credentials

The Desktop Client Bridge dialog in the App Builder shows the whole command, install code included —
copy it from there. An install code is single-use and expires after 10 minutes.

Options
  --pair <code>        The install code from the Desktop Client Bridge dialog (like K7QM-2XWD)
  --server <url>       The App Builder's address (default: ${DEFAULT_SERVER}). Repeat it to serve
                       several App Builders (each pairs with its own code). Also read from BTK_BRIDGE_SERVER.
                       status/logout: only this App Builder (default: all).
  --projects <folder>  Optional: another folder for Unity projects (repeatable) — new Unity projects go in the
                       first one, and the projects in all of them are listed by name; a folder that does not
                       exist is created when the service is installed. Without it new projects go where each
                       editor keeps its own: Unity in the Unity Hub's project location (else ~/Documents/Unity
                       Projects), Unreal in ~/Documents/Unreal Projects and Blender in ~/Documents/Blender
                       Projects. Projects can live anywhere: give the AI a project's path to open it (asks you
                       first, then it is remembered). A reinstall without --projects forgets an earlier folder.
  --unity <path>       Also serve this Unity project (repeatable). In a terminal, the Unity project you run the
                       bridge in is served too
  --blender <path>     The Blender executable to use (default: discovered)
  --unreal <path>      An Unreal Engine 5.9+ root folder to use (default: discovered)
  --no-scripts         Never run C# or Python scripts on this computer, whatever Allow scripts says
  -h, --help           Show this help

Every job names the project it works in, so the App Builder can work in any project this computer knows:
those in the projects folders, and those you let it open by their path.

What the App Builder may ask this computer to do
  allowed   List projects, open them by name, create them in the default folder, read a project and
            make ordinary edits in it — runs straight away
  scripts   Run C# or Python scripts — only when you turn on Allow scripts for this computer in the
            App Builder's Desktop Client Bridge dialog (on by default), and never with --no-scripts
  consent   Delete, move, rename, build or change project settings, open a project by its path, or
            create one in a folder you named — asks you in the chat first

--install-service copies this helper to ~/.codewrx/service/ and starts it at login (macOS launchd,
Linux systemd user unit, Windows Startup folder), logging to ~/.codewrx/bridge.log. Run it again
to change the settings; it restarts the service. Installing or updating the Desktop Agent never starts
the bridge. Credentials and settings are stored in ${prettyPath(bridgeConfigPath())} (readable by you only).
`;

const DEV_SERVER_EVERY_MS = 30_000;
/** How long one Unreal Engine discovery is reused before the next hello looks again (a fixed Wasm install shows up). */
const UNREAL_DISCOVERY_EVERY_MS = 30_000;
/** How often a missing or unusable Blender is looked for again, so one the user installs needs no restart. */
const MISSING_BLENDER_EVERY_MS = 30_000;

/**
 * Routes one dispatch to its runner. Every job that works inside a project runs in the one its `target` names
 * (`targets.js`), and is refused when it names none the helper knows; a `blender.script` may name a project of any
 * engine. The jobs that find, create or add a project, and `blender.setup`, name none, and `unity.cli` may.
 * @param {{
 *   workspace: import('./unity/discover').Workspace,
 *   cli?: UnityCliSource,
 *   unityEditors?: UnityEditorsSource,
 *   blender?: BlenderSource,
 *   blenderCompanion?: BlenderJobSources,
 *   noScripts: boolean,
 *   api?: import('./api').BridgeApi,
 *   runProcess?: import('./unity/run').RunProcess,
 *   launch?: import('./unity/run').LaunchDetached,
 *   log?: { info: (m: string) => void, op: (tier: string, label: string) => void, error?: (m: string) => void },
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   now?: () => number,
 *   onScaffold?: (active: boolean, root: string) => void,
 *   unreal?: UnrealJobSources,
 * }} ctx
 * @returns {import('./loop').Execute}
 */
function makeExecuteDispatch(ctx) {
  return async (dispatch, emit, signal, source) => {
    // Defence in depth behind loop.js: a job id names files under .bridge/, so an unsafe one never runs.
    if (!dispatch || !isSafeJobId(dispatch.jobId)) return;
    const kind = dispatch.op && dispatch.op.kind;
    const extras = {};
    if (ctx.log) extras.log = ctx.log;
    if (ctx.sleep) extras.sleep = ctx.sleep;
    if (ctx.now) extras.now = ctx.now;
    if (ctx.launch) extras.launch = ctx.launch;
    if (kind === 'unity.project') {
      if (ctx.onScaffold) extras.onScaffold = ctx.onScaffold;
      await executeUnityProject(dispatch, { workspace: ctx.workspace, cli: currentUnityCli(ctx.cli), editors: ctx.unityEditors, emit, signal, runProcess: ctx.runProcess, ...extras });
      return;
    }
    if (typeof kind === 'string' && kind.startsWith('unreal.') && ctx.unreal) {
      const { workspace: unrealWorkspace, engines, editors, exportServer, defaultOrigins } = ctx.unreal;
      await executeUnreal(dispatch, { workspace: unrealWorkspace, engines, editors, exportServer, defaultOrigins, emit, signal, noScripts: ctx.noScripts, ...extras });
      return;
    }
    const companion = ctx.blenderCompanion;
    if (kind === 'blender.setup' && companion) {
      await executeBlenderSetup(dispatch, { emit, managedOptions: companion.managedOptions, onChanged: companion.rediscover, ...extras });
      return;
    }
    if ((kind === 'blender.project' || kind === 'blender.serve') && companion) {
      await executeBlenderCompanion(dispatch, { workspace: companion.workspace, exportServer: companion.exportServer, emit, ...extras });
      return;
    }
    if (kind === 'blender.script') {
      await runBlenderScript(dispatch, ctx, { emit, signal, extras });
      return;
    }
    const isUnity = typeof kind === 'string' && (kind.startsWith('unity.') || kind.startsWith('devserver.'));
    if (!isUnity) {
      await emit({ jobId: dispatch.jobId, type: 'refused', reason: 'This Desktop Agent cannot run that yet.' });
      return;
    }
    const target = jobTarget(dispatch.op, ctx);
    if (!target.ok) {
      await emit({ jobId: dispatch.jobId, type: 'refused', reason: target.reason });
      return;
    }
    const common = { project: target.project, emit, signal, noScripts: ctx.noScripts, runProcess: ctx.runProcess, ...extras };
    // the App Builder the job came from (D55: one helper may serve several)
    const api = (source && source.api) || ctx.api;
    await executeUnity(dispatch, { ...common, cli: currentUnityCli(ctx.cli), api });
  };
}

/**
 * The project a Unity, dev-server or Blender script job runs in; none for a `unity.cli` job that names none.
 * @param {import('./protocol').BridgeOperation} op
 * @param {Parameters<typeof makeExecuteDispatch>[0]} ctx
 * @returns {{ ok: true, engine?: import('./targets').CompanionEngine, project?: any } | { ok: false, reason: string }}
 */
function jobTarget(op, ctx) {
  const invalid = validateOperation(op);
  if (invalid) return { ok: false, reason: invalid };
  if (op.kind === 'unity.cli' && op.target === undefined) return { ok: true };
  return resolveTarget(op, {
    unity: ctx.workspace,
    unreal: ctx.unreal && ctx.unreal.workspace,
    blender: ctx.blenderCompanion && ctx.blenderCompanion.workspace,
  });
}

/**
 * Where Unity's command-line tool and editors come from: fixed values (tests, older callers) or getters that notice a
 * later install.
 * @typedef {import('./unity/editors').UnityCli | (() => import('./unity/editors').UnityCli|undefined)} UnityCliSource
 * @typedef {() => Promise<import('./unity/editors').ListedUnityEditor[]|undefined>} UnityEditorsSource
 */

/**
 * Unity's command-line tool as it is now.
 * @param {UnityCliSource|undefined} source
 * @returns {import('./unity/editors').UnityCli|undefined}
 */
function currentUnityCli(source) {
  return typeof source === 'function' ? source() : source;
}

/**
 * Where the helper's Blender comes from: a fixed install (tests, older callers) or a getter that re-discovery updates.
 * @typedef {import('./blender/discover').BlenderInstall | (() => import('./blender/discover').BlenderInstall|undefined)} BlenderSource
 * @typedef {{
 *   workspace?: import('./blender/project').BlenderWorkspace,
 *   exportServer?: ReturnType<typeof createBlenderExportServer>,
 *   managedOptions?: import('./blender/managed').ManagedOptions,
 *   rediscover?: () => void,
 * }} BlenderJobSources
 *   The companion Blender folder, its export server, the setup options, and the re-discovery a changed install runs.
 */

/**
 * The Blender in use now.
 * @param {BlenderSource|undefined} source
 * @returns {import('./blender/discover').BlenderInstall|undefined}
 */
function installedBlender(source) {
  return typeof source === 'function' ? source() : source;
}

/**
 * Runs a `blender.script` job in the Blender, Unity or Unreal project it names.
 * @param {import('./protocol').BridgeDispatch} dispatch
 * @param {Parameters<typeof makeExecuteDispatch>[0]} ctx
 * @param {{ emit: (event: import('./protocol').BridgeJobEvent) => Promise<void>, signal: AbortSignal, extras: Record<string, unknown> }} job
 * @returns {Promise<void>}
 */
async function runBlenderScript(dispatch, ctx, { emit, signal, extras }) {
  const target = jobTarget(dispatch.op, ctx);
  if (!target.ok) {
    await emit({ jobId: dispatch.jobId, type: 'refused', reason: target.reason });
    return;
  }
  const { project } = target;
  const engine = /** @type {import('./targets').CompanionEngine} */ (target.engine);
  const blender = installedBlender(ctx.blender);
  await executeBlender(dispatch, { project, engine, blender, emit, signal, noScripts: ctx.noScripts, runProcess: ctx.runProcess, ...extras });
}

/**
 * Hello's `devServer` of one Unity project, refreshed at most every 30 s per project. The probe's own rules (Toolkit
 * ≥ 9.25.1, an unknown-command answer remembered per project + Toolkit version for 5 minutes, never while `busy` — a
 * create scaffold running) live in probeDevServer; the memory lives here.
 * @param {{ cli?: UnityCliSource, runProcess?: import('./unity/run').RunProcess, now?: () => number, busy?: (root: string) => boolean }} opts
 * @returns {(project: { root: string, toolkitVersion?: string }) => Promise<import('./protocol').BridgeDevServerInfo|undefined>}
 */
function makeDevServerProbe({ cli: cliSource, runProcess = defaultRunProcess, now = Date.now, busy }) {
  /** project root + Toolkit version → when its Editor listed no toolkit command or rejected `bt devserver_status` (kept 5 min) */
  const memo = new Map();
  /** project root → its last answer @type {Map<string, { askedAt: number, info: import('./protocol').BridgeDevServerInfo }>} */
  const answers = new Map();
  return async (project) => {
    const cli = currentUnityCli(cliSource);
    if (!cli) return undefined;
    const last = answers.get(project.root);
    if (last && now() - last.askedAt < DEV_SERVER_EVERY_MS) return last.info;
    const askedAt = now();
    const info = await probeDevServer({ cli, project, runProcess, memo, busy, now });
    answers.set(project.root, { askedAt, info });
    return info;
  };
}

/**
 * Everything the hello says about Unreal (D-P12): the engines found, and the companion projects with the editor and
 * export server of each one a job has used.
 * @typedef {{
 *   engines: () => import('./unreal/discover').UnrealEngineInfo[],
 *   workspace?: import('./unreal/discover').UnrealWorkspace,
 *   editor?: (project: import('./unreal/discover').UnrealProject) => import('./protocol').BridgeUnrealEditor|undefined,
 *   serve?: (project: import('./unreal/discover').UnrealProject) => import('./protocol').BridgeUnrealServe|undefined,
 *   openEditors?: () => Promise<import('./unreal/editor').OpenEditorEntry[]>,
 *   platform?: string,
 * }} UnrealHelloSources
 *   `openEditors` lists the Unreal projects open on this computer (read at most every 10 s); `platform` decides
 *   whether the hidden editor is offered (default: this computer's).
 * @typedef {UnrealHelloSources & {
 *   editors: ReturnType<typeof createEditorRegistry>,
 *   exportServer?: ReturnType<typeof createExportServer>,
 *   defaultOrigins?: () => string[],
 * }} UnrealJobSources
 *   What the Unreal jobs run with: the editors, the export server, and the origins a new companion project allows.
 */

/**
 * Discovers the Unreal Engines at most every 30 s, so a hello per poll stays cheap and a Wasm platform installed
 * meanwhile clears its warning on the next discovery.
 * @param {{ discover: typeof discoverUnrealEngines, explicit?: string, now?: () => number, everyMs?: number }} options
 * @returns {() => import('./unreal/discover').UnrealEngineInfo[]}
 */
function makeUnrealEnginesProbe({ discover, explicit, now = Date.now, everyMs = UNREAL_DISCOVERY_EVERY_MS }) {
  /** @type {import('./unreal/discover').UnrealEngineInfo[]} */
  let cached = [];
  let discoveredAt = -Infinity;
  return () => {
    if (now() - discoveredAt < everyMs) return cached;
    discoveredAt = now();
    cached = discover({ explicit });
    return cached;
  };
}

/**
 * The hello fields of Unreal: every key the Unreal half may send.
 * @typedef {Pick<import('./protocol').BridgeHello,
 *   'unrealEngines'|'unrealProjects'|'unrealOpenEditors'|'unrealHiddenEditor'|'unrealPackageOptions'>} UnrealHelloFields
 */

/**
 * What every project of the hello starts with: its name, and its folder's name when another project has the same one.
 * @param {{ name: string, root: string }} project
 * @param {{ name: string, root: string }[]} projects - Every project listed for the engine.
 * @returns {{ name: string, folder?: string }}
 */
function helloNameOf(project, projects) {
  const folder = sharedNameFolder(project, projects);
  return folder === undefined ? { name: project.name } : { name: project.name, folder };
}

/**
 * One Unreal project of the hello: its editor and export server only once a job has used it.
 * @param {import('./unreal/discover').UnrealProject} project
 * @param {import('./unreal/discover').UnrealProject[]} projects
 * @param {UnrealHelloSources} unreal
 * @returns {import('./protocol').BridgeUnrealProject}
 */
function unrealHelloProject(project, projects, { workspace, editor, serve }) {
  /** @type {import('./protocol').BridgeUnrealProject} */
  const entry = helloNameOf(project, projects);
  if (project.engineAssociation) entry.engineAssociation = project.engineAssociation;
  if (!workspace || !workspace.isUsed(project)) return entry;
  const editorState = editor && editor(project);
  if (editorState) entry.editor = editorState;
  const serveState = serve && serve(project);
  if (serveState) entry.serve = serveState;
  return entry;
}

/**
 * The Unreal half of the hello. Companion projects and open editors go by name only, like the Unity ones: an open
 * editor's `.uproject` path and port never leave this computer (D7).
 * @param {UnrealHelloSources|undefined} unreal
 * @param {import('./unreal/editor').OpenEditorEntry[]} [openEditors] - The open editors, as `unreal.openEditors` read them.
 * @returns {UnrealHelloFields}
 */
function unrealHelloFields(unreal, openEditors) {
  if (!unreal) return { unrealEngines: [], unrealProjects: [] };
  const projects = unreal.workspace ? unreal.workspace.projects() : [];
  /** @type {UnrealHelloFields} */
  const fields = {
    unrealEngines: unreal.engines(),
    unrealProjects: projects.map((project) => unrealHelloProject(project, projects, unreal)),
  };
  fields.unrealHiddenEditor = isHiddenEditorSupported(unreal.platform || process.platform);
  // The App Builder refuses `release` and `mobile` on a helper that does not report this: an older one ignores them.
  fields.unrealPackageOptions = true;
  if (openEditors) {
    fields.unrealOpenEditors = openEditors.map(({ name, companion, servesMcp, openedBy, headless }) => ({ name, companion, servesMcp, openedBy, headless }));
  }
  return fields;
}

/**
 * The open editors for one hello: none when the Unreal half cannot list them, and none (rather than a failed hello)
 * when reading the processes fails.
 * @param {UnrealHelloSources|undefined} unreal
 * @returns {Promise<import('./unreal/editor').OpenEditorEntry[]|undefined>}
 */
async function readOpenEditors(unreal) {
  if (!unreal || !unreal.openEditors) return undefined;
  try {
    return await unreal.openEditors();
  } catch {
    return undefined;
  }
}

/**
 * The Blender half of the hello (plan T2): the companion projects by name, with the port of each served export.
 * @param {BlenderJobSources|undefined} companion
 * @returns {Pick<import('./protocol').BridgeHello, 'blenderProjects'>}
 */
function blenderHelloFields(companion) {
  if (!companion || !companion.workspace) return { blenderProjects: [] };
  const { workspace, exportServer } = companion;
  const projects = workspace.projects();
  const blenderProjects = projects.map((project) => {
    // A server runs inside this helper, so a served project is always one a job has used.
    const serve = exportServer && exportServer.helloOf(project);
    return serve ? { ...helloNameOf(project, projects), serve } : helloNameOf(project, projects);
  });
  return { blenderProjects };
}

/**
 * The Unity projects of the hello, without their local path, and with the development server of each one a job has used.
 * @param {import('./unity/discover').Workspace} workspace
 * @param {ReturnType<typeof makeDevServerProbe>} devServer
 * @returns {Promise<import('./protocol').BridgeUnityProject[]>}
 */
function unityHelloProjects(workspace, devServer) {
  const projects = workspace.projects();
  return Promise.all(
    projects.map(async (project) => {
      const { root, ...wire } = project;
      const entry = { ...wire, ...helloNameOf(project, projects) };
      const devServerInfo = workspace.isUsed(project) ? await devServer(project) : undefined;
      return devServerInfo ? { ...entry, devServer: devServerInfo } : entry;
    })
  );
}

/**
 * The hello this computer sends with every poll (D54). Only NAMES leave this computer: the projects
 * folder is sent as its basename, each project without its local `root`, and Blender without its path.
 * @param {{
 *   workspace: import('./unity/discover').Workspace,
 *   cli?: UnityCliSource,
 *   unityEditors?: UnityEditorsSource,
 *   blender?: BlenderSource,
 *   blenderCompanion?: BlenderJobSources,
 *   noScripts: boolean,
 *   devServer: ReturnType<typeof makeDevServerProbe>,
 *   unreal?: UnrealHelloSources,
 *   helperVersion?: string,
 *   os?: 'darwin'|'win32'|'linux',
 * }} opts
 * @returns {() => Promise<import('./protocol').BridgeHello>}
 */
function makeHello({ workspace, cli: cliSource, unityEditors, blender, blenderCompanion, noScripts, devServer, unreal, helperVersion = version, os: helloOsValue = helloOs() }) {
  return async () => {
    const openUnrealEditors = await readOpenEditors(unreal);
    /** @type {import('./protocol').BridgeHello} */
    const h = {
      protocol: BRIDGE_PROTOCOL_VERSION,
      helperVersion,
      os: helloOsValue,
      projectsDir: workspace.projectsDirName,
      unityProjects: await unityHelloProjects(workspace, devServer),
      scriptsDisabledLocally: noScripts,
      ...unrealHelloFields(unreal, openUnrealEditors),
      ...blenderHelloFields(blenderCompanion),
    };
    const cli = currentUnityCli(cliSource);
    if (cli) h.unityCli = cli;
    const editors = cli && unityEditors ? await unityEditors() : undefined;
    if (editors) h.unityEditors = editors.map((editor) => ({ version: editor.version, web: editor.web }));
    const blenderHello = blenderHelloOf(installedBlender(blender));
    if (blenderHello) h.blender = blenderHello;
    return h;
  };
}

/**
 * The start-up line naming the projects folder(s): `<n> in <folder>[, <folder>…]`, plus `, +<m> from
 * --unity` when --unity added projects from outside them — so an empty folder never reads as holding a project.
 * @param {{ projectsDir: string, projectsDirs?: string[], projects: unknown[], folderProjectCount: number }} unity
 * @returns {string}
 */
function projectsFolderLine({ projectsDir, projectsDirs, projects, folderProjectCount }) {
  const extra = projects.length - folderProjectCount;
  const where = projectsDirs && projectsDirs.length ? projectsDirs.join(', ') : projectsDir;
  return `Unity projects: ${folderProjectCount} in ${where}${extra > 0 ? `, +${extra} from --unity` : ''}.`;
}

/** @returns {'darwin'|'win32'|'linux'} */
function helloOs() {
  return process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';
}

/** @param {number} ms @param {AbortSignal} signal */
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

/**
 * Everything a bridge command touches outside this module, so tests can replace it.
 * @typedef {{
 *   env?: Record<string, string|undefined>,
 *   cwd?: string,
 *   settingsFile?: string,
 *   deviceName?: string,
 *   makeApi?: (server: string, token?: string) => any,
 *   logger?: { info: (m: string) => void, op: (t: string, l: string) => void, error: (m: string) => void },
 *   serviceDeps?: import('./service').ServiceDeps,
 *   discover?: typeof discoverUnity,
 *   findBlender?: typeof discoverBlender,
 *   discoverUnreal?: typeof discoverUnrealEngines,
 *   blenderSetupOptions?: import('./blender/managed').ManagedOptions,
 *   signal?: AbortSignal,
 *   sleep?: (ms: number) => Promise<void>,
 *   logFile?: string,
 *   pidFile?: string,
 *   home?: string,
 *   platform?: string,
 * }} CliDeps
 *   `home`, `platform` and `env` say where the default projects folders are (`defaultProjectsFolder`).
 */

/** @param {CliDeps} deps */
function withDefaults(deps) {
  return {
    env: deps.env || process.env,
    cwd: deps.cwd || process.cwd(),
    settingsFile: deps.settingsFile || bridgeConfigPath(),
    deviceName: deps.deviceName || os.hostname() || 'computer',
    makeApi: deps.makeApi || ((/** @type {string} */ server, /** @type {string|undefined} */ token) => new BridgeApi(server, token)),
    logger: deps.logger || log,
    serviceDeps: deps.serviceDeps || service.hostDeps(),
    discover: deps.discover || discoverUnity,
    findBlender: deps.findBlender || discoverBlender,
    discoverUnreal: deps.discoverUnreal || discoverUnrealEngines,
    blenderSetupOptions: deps.blenderSetupOptions || {},
    home: deps.home || os.homedir(),
    platform: deps.platform || process.platform,
  };
}

/**
 * Pairs every requested server (a supplied code always re-pairs — D55), stores the new credentials,
 * and reports the ones that could not be paired. Returns the credentials of the requested servers.
 * @param {import('./args').BridgeArgs} args
 * @param {ReturnType<typeof withDefaults>} d
 */
async function pairRequested(args, d) {
  const settings = readSettings(d.settingsFile);
  const result = await ensurePaired({
    servers: args.servers,
    code: args.pair,
    stored: (server) => settings.servers.find((c) => c.server === server) || null,
    save: (cfg) => {
      const now = readSettings(d.settingsFile);
      now.servers = now.servers.filter((c) => c.server !== cfg.server).concat([cfg]);
      writeSettings(now, d.settingsFile);
    },
    makeApi: (server) => d.makeApi(server),
    deviceName: d.deviceName,
    os: helloOs(),
  });
  for (const server of result.paired) d.logger.info(`Paired with ${server}.`);
  for (const r of result.rejected) {
    d.logger.error(`Could not pair with ${r.server}: ${r.message}${r.kept ? ' — keeping this computer\'s existing pairing.' : ''}`);
  }
  for (const server of result.unpaired) d.logger.error(notPairedText(server));
  return result;
}

/**
 * Runs one poll loop per paired App Builder, all sharing ONE job queue and ONE workspace (D55), until
 * every loop has ended. Returns each loop's exit. Each loop keeps its credential's runtime (`sandboxProvider`, D2)
 * current in memory and in `bridge.json`, so the export servers and new Unreal companions honour the WebContainer
 * preview pattern exactly while a paired build runs WebContainers.
 * @param {{
 *   creds: import('./config').BridgeConfig[],
 *   projects: string[],
 *   unity: string[],
 *   blender?: string,
 *   unreal?: string,
 *   noScripts: boolean,
 *   signal: AbortSignal,
 *   sleep: (ms: number) => Promise<void>,
 *   foreground: boolean,
 * }} opts
 * @param {ReturnType<typeof withDefaults>} d
 * @returns {Promise<{ server: string, exit: import('./loop').LoopExit }[]>}
 */
async function serve(opts, d) {
  const logger = d.logger;
  // With no --projects folder Unity projects live where the Unity Hub keeps them; the first create makes the folder.
  const usesDefaultFolder = !opts.projects.length;
  const defaultUnityFolder = () => defaultProjectsFolder('Unity', d);
  // Run in a terminal inside a Unity project, the bridge serves that project too.
  const unityPaths = opts.foreground && isUnityProject(d.cwd) ? [...opts.unity, d.cwd] : opts.unity;
  const lookForUnity = () => d.discover({ unityPaths, projectsDir: usesDefaultFolder ? [defaultUnityFolder()] : opts.projects, cwd: d.cwd });
  const unity = lookForUnity();
  const unityProbe = createUnityProbe({
    cli: unity.cli,
    findCli: () => lookForUnity().cli,
    onFound: (cli) => logger.info(`Found the Unity command-line tool ${cli.version}.`),
  });
  for (const dir of unity.notProjects) logger.error(`Not a Unity project (no Assets/ and ProjectSettings/ProjectVersion.txt): ${dir}`);
  const missingDirs = usesDefaultFolder ? [] : unity.missingDirs || (unity.projectsDirMissing ? [unity.projectsDir] : []);
  for (const dir of missingDirs) logger.error(`The projects folder does not exist: ${dir}`);
  const settings = readSettings(d.settingsFile);
  const workspace = createWorkspace({
    projectsDir: usesDefaultFolder ? defaultUnityFolder : unity.projectsDir,
    projectsDirs: usesDefaultFolder ? undefined : unity.projectsDirs,
    extraRoots: unity.extraRoots,
    projects: unity.projects,
    linkedRoots: settings.linkedUnityProjects,
    onLinkedChange: (roots) => saveLinkedProjects('linkedUnityProjects', roots, d.settingsFile),
  });
  logger.info(projectsFolderLine(unity));
  if (!unity.cli) logger.info('The Unity command-line tool (unity) was not found; Unity jobs will be refused until it is installed.');
  // The live credentials: a poll reply that names a new runtime updates its entry, and every origin list reads them.
  const credentials = opts.creds.map((cred) => ({ ...cred }));
  const blenderCompanion = startBlender({ explicit: opts.blender, servers: credentials }, d);
  const blender = blenderCompanion.installed;
  const unreal = startUnreal({ explicit: opts.unreal, servers: credentials }, d);
  /** Unity projects whose create scaffold is running — the dev-server probe leaves them alone (D56). */
  const scaffolding = new Set();
  const onScaffold = (/** @type {boolean} */ active, /** @type {string} */ root) => void (active ? scaffolding.add(root) : scaffolding.delete(root));
  // The scaffold names the folder before it exists; the workspace names projects by their real path.
  const busy = (/** @type {string} */ root) => [...scaffolding].some((scaffoldRoot) => realOrResolved(scaffoldRoot) === realOrResolved(root));
  const devServer = makeDevServerProbe({ cli: unityProbe.cli, busy });
  const hello = makeHello({ workspace, cli: unityProbe.cli, unityEditors: unityProbe.editors, blender, blenderCompanion, noScripts: opts.noScripts, devServer, unreal });
  const queue = createJobQueue({
    execute: makeExecuteDispatch({ workspace, cli: unityProbe.cli, unityEditors: unityProbe.editors, blender, blenderCompanion, noScripts: opts.noScripts, log: logger, onScaffold, unreal }),
    logger,
  });

  const stoppedText = opts.foreground ? STOPPED : 'The Desktop Client Bridge service was stopped.';
  const loops = credentials.map(async (cred) => {
    const api = d.makeApi(cred.server, cred.token);
    if (typeof api.server !== 'string') api.server = cred.server;
    const exit = await runLoop({
      api,
      hello,
      queue,
      signal: opts.signal,
      sleep: opts.sleep,
      logger,
      stoppedText,
      clearConfig: () => deleteBridgeConfig(cred.server, d.settingsFile),
      sandboxProvider: cred.sandboxProvider,
      onSandboxProvider: (provider) => {
        cred.sandboxProvider = provider;
        saveSandboxProvider(cred.server, provider, d.settingsFile);
      },
      onPolling: () =>
        logger.info(`The Desktop Client Bridge connected to ${cred.server} as ${d.deviceName}.${opts.foreground ? ' Press Ctrl-C to stop.' : ''}`),
    });
    if (exit.reason !== 'stopped') {
      logger.error(exit.message || `The Desktop Client Bridge stopped serving ${cred.server}.`);
      if (exit.reason === 'update-required') logger.error('Update the Desktop Agent: copy the install command from the Desktop Client Bridge dialog again.');
    }
    return { server: cred.server, exit };
  });
  const exits = await Promise.all(loops);
  queue.close();
  if (blenderCompanion.exportServer) blenderCompanion.exportServer.closeAll();
  return exits;
}

/**
 * Discovers Blender (logging which one, or why none is usable), opens the Blender projects folder
 * (`~/Documents/Blender Projects`) with the linked projects, and makes the export server whose CORS allows every
 * paired App Builder and the preview patterns their runtimes earn. `rediscover` runs after a `blender.setup` changed
 * the install, so the next hello carries it.
 * @param {{ explicit?: string, servers?: import('./config').BridgeConfig[] }} options
 *   `servers` are the live credentials, read on every request.
 * @param {ReturnType<typeof withDefaults>} dependencies
 * @returns {BlenderJobSources & { installed: () => import('./blender/discover').BlenderInstall|undefined }}
 */
function startBlender({ explicit, servers = [] }, dependencies) {
  const discover = () => dependencies.findBlender({ explicit, managedPath: managedBlenderPath(dependencies.settingsFile) });
  let install = discover();
  let lookedAt = Date.now();
  dependencies.logger.info(blenderLine(install));
  /** The Blender in use; a missing or unusable one is looked for again, so an install the user made is noticed. */
  const installed = () => {
    if ((install && install.usable) || Date.now() - lookedAt < MISSING_BLENDER_EVERY_MS) return install;
    lookedAt = Date.now();
    const found = discover();
    if (found && found.usable) dependencies.logger.info(blenderLine(found));
    install = found;
    return install;
  };
  const rediscover = () => {
    install = discover();
    dependencies.logger.info(blenderLine(install));
  };
  const managedOptions = { ...dependencies.blenderSetupOptions, settingsFile: dependencies.settingsFile, explicit };
  const exportServer = createBlenderExportServer({ origins: () => companionOrigins({ servers }) });
  const sources = { installed, rediscover, managedOptions, exportServer };
  const settings = readSettings(dependencies.settingsFile);
  const workspace = createBlenderWorkspace({
    blenderDir: defaultProjectsFolder('Blender', dependencies),
    linkedRoots: settings.linkedBlenderProjects,
    onLinkedChange: (roots) => saveLinkedProjects('linkedBlenderProjects', roots, dependencies.settingsFile),
  });
  return { ...sources, workspace };
}

/**
 * The recorded bridge-installed Blender's executable, or undefined.
 * @param {string} settingsFile
 * @returns {string|undefined}
 */
function managedBlenderPath(settingsFile) {
  const { managedBlender } = readSettings(settingsFile);
  return managedBlender && managedBlender.path;
}

/**
 * The start-up line naming the Blender in use, or why there is none.
 * @param {import('./blender/discover').BlenderInstall|undefined} install
 * @returns {string}
 */
function blenderLine(install) {
  if (!install) return `No Blender ${MIN_BLENDER_VERSION} or newer was found; Blender jobs are refused until blender.setup install (or codewrx blender install) adds one.`;
  const owner = install.managed ? ', bridge-managed' : '';
  if (!install.usable) return `Blender at ${install.path}: not usable — ${install.reason}. Run codewrx blender install.`;
  return `Blender ${install.version} at ${install.path}${owner}.`;
}

/**
 * Discovers the Unreal Engines, logs what was found, and opens the Unreal projects folder
 * (`~/Documents/Unreal Projects`, Epic's own default) with the linked projects anywhere else. A new companion project
 * lets every paired App Builder's origin, UnrealTemplate's dev server and, for a WebContainer pairing, the preview
 * pattern embed its game; the export server allows the same origins.
 * @param {{ explicit?: string, servers?: import('./config').BridgeConfig[] }} options
 *   `servers` are the live credentials, read each time the origins are needed.
 * @param {ReturnType<typeof withDefaults>} dependencies
 * @returns {UnrealJobSources}
 */
function startUnreal({ explicit, servers = [] }, dependencies) {
  const engines = makeUnrealEnginesProbe({ discover: dependencies.discoverUnreal, explicit });
  for (const line of unrealEngineLines(engines())) dependencies.logger.info(line);
  const editors = createEditorRegistry();
  const defaultOrigins = () => companionOrigins({ servers });
  const exportServer = createExportServer({ allowOrigins: defaultOrigins, logger: dependencies.logger });
  const settings = readSettings(dependencies.settingsFile);
  const workspace = createUnrealWorkspace({
    unrealDir: defaultProjectsFolder('Unreal', dependencies),
    linkedRoots: settings.linkedUnrealProjects,
    onLinkedChange: (roots) => saveLinkedProjects('linkedUnrealProjects', roots, dependencies.settingsFile),
  });
  return {
    engines,
    workspace,
    editors,
    exportServer,
    defaultOrigins,
    editor: (project) => editors.statusOf(project),
    serve: (project) => exportServer.helloOf(project),
    openEditors: () => editors.openEditors(),
  };
}

/**
 * The start-up lines naming each Unreal Engine found: usable, usable without web packaging, or not usable and why.
 * @param {import('./unreal/discover').UnrealEngineInfo[]} engines
 * @returns {string[]}
 */
function unrealEngineLines(engines) {
  if (!engines.length) return ['No Unreal Engine 5.9 or newer was found; Unreal jobs will be refused until one is installed (or pass --unreal <engine root>).'];
  return engines.map((engine) => {
    if (!engine.usable) return `Unreal Engine at ${engine.root}: not usable — ${engine.reason}`;
    if (!engine.hasWasmPlatform) return `Unreal Engine ${engine.version} at ${engine.root}. ${WASM_MISSING_WARNING(shortVersion(engine.version))}`;
    return `Unreal Engine ${engine.version} at ${engine.root}.`;
  });
}

/**
 * The Unity projects folders to store for the service, never guessed from where the command runs: `--projects`
 * resolved absolute (a missing folder is created, a file is refused), else none — the service then uses the Unity
 * Hub's folder, and a folder an earlier install stored is forgotten. `--unity` replaces the stored extra projects; an
 * install without it keeps them.
 * @param {import('./args').BridgeArgs} args
 * @param {string} cwd
 * @param {{ unity: string[] }} stored
 * @returns {{ ok: true, projects: string[], unity: string[], created: string[] } | { ok: false, message: string }}
 */
function resolveServiceFolders(args, cwd, stored) {
  const unity = args.unity.length ? args.unity.map((projectPath) => path.resolve(cwd, projectPath)) : stored.unity.slice();

  /** @type {string[]} */
  const projects = [];
  /** @type {string[]} */
  const created = [];
  for (const p of args.projects) {
    const abs = path.resolve(cwd, p);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = undefined;
    }
    if (stat && !stat.isDirectory()) {
      return { ok: false, message: `The Unity projects folder is a file, not a folder: ${abs}` };
    }
    if (!stat) {
      try {
        fs.mkdirSync(abs, { recursive: true });
      } catch (err) {
        return { ok: false, message: `Could not create the Unity projects folder ${abs}: ${err instanceof Error ? err.message : String(err)}` };
      }
      created.push(abs);
    }
    const folder = realOrResolved(abs);
    if (!projects.includes(folder)) projects.push(folder);
  }
  return { ok: true, projects, unity, created };
}

/** @param {import('./args').BridgeArgs} args @param {ReturnType<typeof withDefaults>} d */
async function installServiceCommand(args, d) {
  // D59: settle the projects folder BEFORE the install code is claimed — a refusal (a file named as the folder, or
  // one that cannot be created) must not spend it.
  const folders = resolveServiceFolders(args, d.cwd, readSettings(d.settingsFile));
  if (!folders.ok) {
    d.logger.error(folders.message);
    return 1;
  }
  for (const dir of folders.created) d.logger.info(`Created ${prettyPath(dir)}.`);

  const paired = await pairRequested(args, d);
  if (!paired.ready.length) {
    d.logger.error('Nothing was installed: this computer is not paired with any App Builder yet.');
    return 1;
  }

  const settings = readSettings(d.settingsFile);
  settings.projects = folders.projects;
  settings.unity = folders.unity;
  if (args.blender) settings.blender = path.resolve(d.cwd, args.blender);
  else delete settings.blender;
  if (args.unreal) settings.unreal = path.resolve(d.cwd, args.unreal);
  else delete settings.unreal;
  settings.noScripts = args.noScripts;
  writeSettings(settings, d.settingsFile);

  const installed = await service.installService(d.serviceDeps);
  d.logger.info(`Installed the Desktop Client Bridge service: ${prettyPath(installed.registration)}`);
  d.logger.info(`Helper copied to ${prettyPath(installed.serviceDir)}`);
  d.logger.info(`App Builder${settings.servers.length === 1 ? '' : 's'}: ${settings.servers.map((c) => c.server).join(', ')}`);
  if (settings.projects.length) {
    d.logger.info(`Unity projects folder${settings.projects.length === 1 ? '' : 's'}: ${settings.projects.map(prettyPath).join(', ')}`);
  } else {
    d.logger.info(`Unity projects folder: ${prettyPath(defaultProjectsFolder('Unity', d))} (the Unity Hub's own, or the default).`);
  }
  d.logger.info(`New Unreal projects go in ${prettyPath(defaultProjectsFolder('Unreal', d))}, new Blender projects in ${prettyPath(defaultProjectsFolder('Blender', d))}; projects anywhere open by path.`);
  if (settings.unreal) d.logger.info(`Unreal Engine: ${prettyPath(settings.unreal)}`);
  if (settings.noScripts) d.logger.info('Scripts are disabled on this computer (--no-scripts).');
  d.logger.info(`Log: ${prettyPath(installed.logFile)}`);
  d.logger.info('The Desktop Client Bridge will start automatically when you log in. Remove it with: codewrx bridge --uninstall-service');
  return 0;
}

/** @param {ReturnType<typeof withDefaults>} d */
function uninstallServiceCommand(d) {
  const { removed } = service.uninstallService(d.serviceDeps);
  if (!removed.length) d.logger.info('The Desktop Client Bridge service is not installed.');
  else {
    for (const p of removed) d.logger.info(`Removed ${prettyPath(p)}`);
    d.logger.info('The Desktop Client Bridge service is stopped and will not start at login. This computer stays paired (codewrx bridge logout unpairs it).');
  }
  return 0;
}

/**
 * `bridge --service`: what the start-at-login service runs. Reads everything from the stored settings,
 * logs to the (size-capped) log file, and exits 0 once no App Builder is left to serve — so launchd /
 * systemd never restart a service that has nothing to do.
 * @param {ReturnType<typeof withDefaults>} d
 * @param {CliDeps} raw
 */
async function serviceModeCommand(d, raw) {
  const paths = service.servicePaths(d.serviceDeps);
  const logFile = raw.logFile || paths.logFile;
  if (!raw.logger) log.toFile(logFile);
  const pidFile = raw.pidFile || paths.pidFile;
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, String(process.pid));
  } catch {
    // only Windows uses it, to stop the helper it started
  }
  try {
    const settings = readSettings(d.settingsFile);
    d.logger.info(`The Desktop Client Bridge service ${version} starting.`);
    if (!settings.servers.length) {
      d.logger.error('This computer is not paired with any App Builder — copy the install command from the Desktop Client Bridge dialog again.');
      return 0;
    }
    return await withSignals(raw, async (signal, sleep) => {
      await serve(
        {
          creds: settings.servers,
          projects: settings.projects,
          unity: settings.unity,
          blender: settings.blender,
          unreal: settings.unreal,
          noScripts: settings.noScripts,
          signal,
          sleep,
          foreground: false,
        },
        d
      );
      d.logger.info(signal.aborted ? 'The Desktop Client Bridge service stopped.' : 'No App Builder is left to serve; the Desktop Client Bridge service is exiting.');
      return 0;
    });
  } finally {
    try {
      if (fs.readFileSync(pidFile, 'utf8') === String(process.pid)) fs.rmSync(pidFile, { force: true });
    } catch {
      // gone already
    }
  }
}

/**
 * Runs `fn` with an abort signal wired to Ctrl-C / SIGTERM (or the injected one).
 * @template T
 * @param {CliDeps} raw
 * @param {(signal: AbortSignal, sleep: (ms: number) => Promise<void>) => Promise<T>} fn
 */
async function withSignals(raw, fn) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (raw.signal) {
    if (raw.signal.aborted) controller.abort();
    else raw.signal.addEventListener('abort', stop);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const sleep = raw.sleep || ((/** @type {number} */ ms) => abortableSleep(ms, controller.signal));
  try {
    return await fn(controller.signal, sleep);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (raw.signal) raw.signal.removeEventListener('abort', stop);
  }
}

/** @param {import('./args').BridgeArgs} args @param {ReturnType<typeof withDefaults>} d @param {CliDeps} raw */
async function runForegroundCommand(args, d, raw) {
  const paired = await pairRequested(args, d);
  if (!paired.ready.length) return 1;
  return withSignals(raw, async (signal, sleep) => {
    const exits = await serve(
      {
        creds: paired.ready,
        projects: args.projects,
        unity: args.unity,
        blender: args.blender,
        unreal: args.unreal ? path.resolve(d.cwd, args.unreal) : undefined,
        noScripts: args.noScripts,
        signal,
        sleep,
        foreground: true,
      },
      d
    );
    if (exits.every((e) => e.exit.reason === 'stopped')) {
      d.logger.info('\nThe Desktop Client Bridge stopped.');
      return 0;
    }
    return 1;
  });
}

/** @param {import('./args').BridgeArgs} args @param {ReturnType<typeof withDefaults>} d */
function statusCommand(args, d) {
  const { servers } = readSettings(d.settingsFile);
  const shown = args.serverExplicit ? servers.filter((c) => args.servers.includes(c.server)) : servers;
  if (!shown.length) d.logger.info(args.serverExplicit ? `Not paired with ${args.servers.join(', ')}.` : 'Not paired.');
  for (const c of shown) d.logger.info(`Paired with ${c.server} as device ${c.deviceId}.`);
  const st = service.serviceStatus(d.serviceDeps);
  d.logger.info(
    `Service: ${st.installed ? `installed${st.running === true ? ', running' : st.running === false ? ', not running' : ''}` : 'not installed'}.`
  );
  return 0;
}

/** @param {import('./args').BridgeArgs} args @param {ReturnType<typeof withDefaults>} d */
async function logoutCommand(args, d) {
  const { servers } = readSettings(d.settingsFile);
  const targets = args.serverExplicit ? servers.filter((c) => args.servers.includes(c.server)) : servers;
  if (!targets.length) {
    d.logger.info(args.serverExplicit ? `Not paired with ${args.servers.join(', ')}.` : 'Not paired.');
    return 0;
  }
  for (const c of targets) {
    try {
      await d.makeApi(c.server, c.token).post('/api/bridge/result', { action: 'logout' });
    } catch {
      // The credential is deleted either way; the server revokes an unreachable device on its own terms.
    }
    deleteBridgeConfig(c.server, d.settingsFile);
    d.logger.info(`Logged out of ${c.server}.`);
  }
  // Nothing left to serve: the settings go too (the next --install-service writes them again).
  if (!readSettings(d.settingsFile).servers.length) deleteBridgeConfig(undefined, d.settingsFile);
  return 0;
}

/**
 * @param {string[]} argv arguments after `bridge`
 * @param {CliDeps} [raw] injected for tests
 * @returns {Promise<number>} exit code
 */
async function runBridgeCli(argv, raw = {}) {
  const d = withDefaults(raw);
  const args = parseBridgeArgs(argv, d.env);

  if (args.command === 'help') {
    d.logger.info(USAGE);
    return 0;
  }
  if (args.errors.length) {
    for (const e of args.errors) d.logger.error(e);
    d.logger.error('\nRun `codewrx bridge --help` for usage.');
    return 2;
  }

  try {
    switch (args.command) {
      case 'status':
        return statusCommand(args, d);
      case 'logout':
        return await logoutCommand(args, d);
      case 'install-service':
        return await installServiceCommand(args, d);
      case 'uninstall-service':
        return uninstallServiceCommand(d);
      case 'service':
        return await serviceModeCommand(d, raw);
      default:
        return await runForegroundCommand(args, d, raw);
    }
  } catch (err) {
    if (err instanceof UpdateRequiredError) {
      d.logger.error(err.message);
      d.logger.error('Update the Desktop Agent: copy the install command from the Desktop Client Bridge dialog again.');
      return 1;
    }
    if (err instanceof NotPairedError) {
      d.logger.error('The App Builder refused this computer. Copy the install command from the Desktop Client Bridge dialog again.');
      return 1;
    }
    d.logger.error(err && err.message ? err.message : String(err));
    return 1;
  }
}

module.exports = {
  runBridgeCli,
  USAGE,
  serve,
  pairRequested,
  resolveServiceFolders,
  makeExecuteDispatch,
  makeDevServerProbe,
  makeHello,
  unrealHelloFields,
  blenderHelloFields,
  startBlender,
  makeUnrealEnginesProbe,
  unrealEngineLines,
  projectsFolderLine,
};
