'use strict';

/**
 * Runs the Unreal jobs: `unreal.project` (list, status, create, open, adopt, origins — plan T9; build_level and
 * run_script in a windowless engine process — headless-unreal-control T2), `unreal.editor`
 * (status, start with a hidden or visible window, stop, switch — T3; takeover of an editor the user opened — T4),
 * `unreal.tools` (the live tool listing), `unreal.call` (one editor tool by its exact name —
 * T6), `unreal.package` and `unreal.serve` (T10). The helper is authoritative: every call is tiered again here from
 * the editor's own listing (D-P3, D-P4), whatever the App Builder decided.
 */

const fs = require('fs');
const path = require('path');

const defaultLog = require('../log');
const { capText, isSafeJobId, BRIDGE_MAX_RESULT_CHARS } = require('../protocol');
const { classifyOperation, targetEnginesOf, validateOperation } = require('../policy');
const { helperTier } = require('../unity/guard');
const { classifyUnrealTool, toolsetOf } = require('./tiers');
const { resolveEngineAssociation, firstUsableEngine } = require('./discover');
const { createCompanionProject, adoptProject, addAllowedOrigins, allowedOriginsOf, isWebOrigin, originOf, DEFAULT_APP_ORIGIN, EDITOR_NOT_STARTED } = require('./scaffold');
const { isWebOriginPattern } = require('../preview-origins');
const { projectReference, resolveTarget } = require('../targets');
const { isHiddenEditorSupported, isCompanionUproject, TAKEOVER_NOT_OPEN, TAKEOVER_AMBIGUOUS } = require('./editor');
const { packageCompanionProject } = require('./package');
const { headlessRefusal, runHeadlessLevelBuild, runHeadlessScript, HEADLESS_ACTIONS } = require('./headless');

/** The refusal when no engine can run the editor. */
const NO_USABLE_ENGINE = 'No Unreal Engine 5.9 or newer with Unreal MCP was found on this computer — install UE 5.9+ from the Epic Games Launcher.';
/** The refusal when the helper runs without its Unreal projects. */
const NO_UNREAL_FOLDER = 'This Desktop Agent cannot run Unreal projects.';
/** The refusal for an open by path whose `.uproject` does not exist. */
const OPEN_PATH_MISSING = (/** @type {string} */ uproject) => `There is no .uproject at ${uproject} — check the path the user gave.`;
/** The refusal for an open by path of a project the bridge has not set up yet. */
const OPEN_PATH_NOT_COMPANION = (/** @type {string} */ uproject) =>
  `${uproject} is not set up for the Desktop Client Bridge yet — call unreal_project with action "adopt" and the same path (it asks the user first).`;
/** The most origins a create or adopt may name (the policy's limit for the origins action). */
const MAX_NAMED_ORIGINS = 16;
/** The refusal when a create or adopt names origins that are not web origins. */
const INVALID_NAMED_ORIGINS = `unreal_project origins needs a list of 1 to ${MAX_NAMED_ORIGINS} web origins such as "https://example.com".`;
/** The refusal for an Unreal kind this helper version does not run yet. */
const NOT_YET = 'This Desktop Agent cannot run that yet.';
/** The kinds that drive the editor of the project the job names. */
const EDITOR_KINDS = new Set(['unreal.editor', 'unreal.tools', 'unreal.call']);
/** Every kind this module runs. */
const UNREAL_JOB_KINDS = new Set([...EDITOR_KINDS, 'unreal.project', 'unreal.package', 'unreal.serve']);
/** The project a takeover names when the op names none: the one open editor without its MCP server. */
const ANY_PROJECT_WITHOUT_MCP = 'any project without its MCP server';
/** Progress lines are sent at most this often. */
const PROGRESS_EVERY_MS = 500;
/** A progress line longer than this is cut, keeping its tail. */
const PROGRESS_LINE_MAX_CHARS = 500;

/**
 * @typedef {{
 *   workspace?: import('./discover').UnrealWorkspace,
 *   engines: () => import('./discover').UnrealEngineInfo[],
 *   editors: ReturnType<typeof import('./editor').createEditorRegistry>,
 *   exportServer?: ReturnType<typeof import('./serve').createExportServer>,
 *   defaultOrigins?: () => string[],
 *   scaffoldSteps?: Partial<import('./scaffold').ScaffoldSteps>,
 *   runEngine?: import('./engine-process').RunEngineProcess,
 *   isPortFree?: (port: number) => Promise<boolean>,
 *   emit: (event: import('../protocol').BridgeJobEvent) => Promise<void>,
 *   signal?: AbortSignal,
 *   noScripts?: boolean,
 *   log?: { op: (tier: string, label: string) => void },
 *   now?: () => number,
 * }} UnrealJobDeps
 *   `defaultOrigins` are the paired App Builders' origins and UnrealTemplate's dev server; `scaffoldSteps`,
 *   `runEngine` and `isPortFree` replace the engine and the computer for tests.
 * @typedef {{ name: string, toolset: string, accessMode?: string, tier: string, description?: string, inputSchema?: object }} UnrealToolEntry
 * @typedef {UnrealJobDeps & { jobId: string, onProgress: (line: string) => void, tier: string }} UnrealJobContext
 * @typedef {{ project: import('./discover').UnrealProject, engine: import('./discover').UnrealEngineInfo|undefined }} JobTarget
 *   The project a job names, and the engine that runs it (undefined when no engine can).
 * @typedef {{
 *   entry: import('./editor').OpenEditorEntry,
 *   project: import('./discover').UnrealProject,
 *   engine: import('./discover').UnrealEngineInfo,
 * }} TakeoverTarget
 *   The open editor a takeover waits for, its project and the engine that reopens it.
 */

/**
 * The engine that runs a project: the one its `EngineAssociation` names when that one is usable, else the newest
 * usable engine.
 * @param {import('./discover').UnrealProject} project
 * @param {import('./discover').UnrealEngineInfo[]} engines
 * @returns {import('./discover').UnrealEngineInfo|undefined}
 */
function engineForProject(project, engines) {
  const associated = resolveEngineAssociation(project.engineAssociation, engines);
  return associated && associated.usable ? associated : firstUsableEngine(engines);
}

/**
 * Runs one `unreal.*` job and reports it through `emit`.
 * @param {import('../protocol').BridgeDispatch} dispatch
 * @param {UnrealJobDeps} deps
 * @returns {Promise<void>}
 */
async function executeUnreal(dispatch, deps) {
  const { workspace, engines, editors, emit, signal, noScripts = false, log = defaultLog, now = Date.now } = deps;
  const jobId = dispatch.jobId;
  if (!isSafeJobId(jobId)) return;
  const op = /** @type {any} */ (dispatch.op);
  /** @param {string} reason */
  const refuse = (reason) => emit({ jobId, type: 'refused', reason });

  if (!op || !UNREAL_JOB_KINDS.has(op.kind)) return refuse(NOT_YET);
  // An unreal.call is tiered from the live listing below; anything decidable without it is refused here, so an
  // invalid or refused tool never opens, lists or reaches the editor.
  const upFront = helperTier(dispatch, {}, { noScripts });
  const decidedWithoutListing = op.kind !== 'unreal.call' || validateOperation(op) !== null || classifyOperation(op).tier === 'refused';
  if (!upFront.ok && decidedWithoutListing) return refuse(upFront.reason);

  let lastProgressAt = -Infinity;
  /** @param {string} line */
  const onProgress = (line) => {
    if (now() - lastProgressAt < PROGRESS_EVERY_MS) return;
    lastProgressAt = now();
    emit({ jobId, type: 'progress', line: capText(line, PROGRESS_LINE_MAX_CHARS) }).catch(() => undefined);
  };
  /** @param {import('../protocol').BridgeResultPayload} result */
  const finish = (result) => emit({ jobId, type: 'final', result: { ...result, text: capText(result.text) } });
  const context = { ...deps, jobId, onProgress, tier: upFront.ok ? upFront.tier : 'allowed' };
  if (!workspace) return refuse(NO_UNREAL_FOLDER);

  /** @type {JobTarget|undefined} */
  let target;
  if (targetEnginesOf(op).length) {
    const found = resolveTarget(op, { unreal: workspace });
    if (!found.ok) return refuse(found.reason);
    target = { project: found.project, engine: engineForProject(found.project, engines()) };
  }

  if (op.kind === 'unreal.project') {
    const refusal = projectJobRefusal(op, target, context) || (await headlessJobRefusal(op, target, context));
    if (refusal) return refuse(refusal);
    await emit({ jobId, type: 'started' });
    log.op(context.tier, `unreal.project ${op.action}`);
    return finish(await runProjectJob(op, target, context));
  }

  if (op.kind === 'unreal.editor' && op.action === 'takeover') {
    // A takeover names an open editor, by project name or path, which need not be a project the bridge knows.
    const openEditor = await takeoverTarget(op, context);
    if ('refusal' in openEditor) return refuse(openEditor.refusal);
    await emit({ jobId, type: 'started' });
    log.op(context.tier, 'unreal.editor takeover');
    return finish(await takeOver(openEditor, context));
  }

  const { project, engine } = /** @type {JobTarget} */ (target);
  if (!engine) return refuse(NO_USABLE_ENGINE);

  if (op.kind === 'unreal.package' || op.kind === 'unreal.serve') {
    await emit({ jobId, type: 'started' });
    log.op(context.tier, `${op.kind}${op.action ? ` ${op.action}` : ''}`);
    const result = op.kind === 'unreal.package' ? await runPackageJob(project, engine, { release: op.release === true, mobile: op.mobile === true }, context) : await runServeJob(op.action, project, engine, context);
    return finish(result);
  }

  const editor = editors.forProject(project, engine);
  if (op.kind === 'unreal.call') {
    const listed = await ensureListing(editor);
    if (!listed.ok) return finish({ ok: false, text: listed.text });
    const tier = helperTier(dispatch, {}, { noScripts, lookupUnrealAccessMode: (toolName) => editor.accessModeOf(toolName) });
    if (!tier.ok) return refuse(tier.reason);
    await emit({ jobId, type: 'started' });
    log.op(tier.tier, `unreal ${op.tool}`);
    const outcome = await editor.callTool(op.tool, op.arguments || {});
    return finish({ ...outcome, text: outcome.text || (outcome.ok ? 'Done.' : 'The tool failed.') });
  }

  await emit({ jobId, type: 'started' });
  log.op('allowed', `${op.kind}${op.action ? ` ${op.action}` : ''}`);
  if (op.kind === 'unreal.tools') return finish(await toolListingResult(editor, op.toolset));
  return finish(await runEditorAction(editor, op, { onProgress, signal }));
}

/**
 * Why an `unreal.project` job cannot start, or undefined: the jobs that build need a usable engine, and `open` needs
 * the named project (or an existing companion `.uproject` by path).
 * @param {{ action: string, name?: string, path?: string, origins?: unknown }} op
 * @param {JobTarget|undefined} target
 * @param {UnrealJobContext} context
 * @returns {string|undefined}
 */
function projectJobRefusal(op, target, context) {
  const workspace = /** @type {import('./discover').UnrealWorkspace} */ (context.workspace);
  const isScaffold = op.action === 'create' || op.action === 'adopt';
  if (isScaffold && op.origins !== undefined && !areNamedOriginsValid(op.origins)) return INVALID_NAMED_ORIGINS;
  if (op.action === 'origins' && !areNamedOriginsValid(op.origins)) return INVALID_NAMED_ORIGINS;
  if (isScaffold && !firstUsableEngine(context.engines())) return NO_USABLE_ENGINE;
  if (op.action === 'open') {
    if (op.path !== undefined) return openPathRefusal(String(op.path));
    const found = workspace.find(op.name);
    return found.ok ? undefined : found.reason;
  }
  return HEADLESS_ACTIONS.has(op.action) && target && !target.engine ? NO_USABLE_ENGINE : undefined;
}

/**
 * Why an open by path cannot run, or undefined: the `.uproject` must exist and already be a companion project.
 * @param {string} uproject - The absolute `.uproject` path the operation named.
 * @returns {string|undefined}
 */
function openPathRefusal(uproject) {
  if (!fs.existsSync(uproject)) return OPEN_PATH_MISSING(uproject);
  if (!isCompanionUproject(uproject)) return OPEN_PATH_NOT_COMPANION(uproject);
  return undefined;
}

/**
 * Why a headless job cannot start while an engine process has its project open (D4), or undefined. Asks the
 * project's editor session, so an editor this helper launched is named as the bridge's own.
 * @param {{ action: string }} op
 * @param {JobTarget|undefined} target
 * @param {UnrealJobContext} context
 * @returns {Promise<string|undefined>}
 */
async function headlessJobRefusal(op, target, context) {
  if (!HEADLESS_ACTIONS.has(op.action) || !target || !target.engine) return undefined;
  const { project, engine } = target;
  const session = context.editors.forProject(project, engine);
  const refusal = await headlessRefusal(project, { listProcesses: () => session.listProcesses(), editorSession: session, platform: session.platform });
  return refusal || undefined;
}

/**
 * True when the origins a create, adopt or `origins` action names are a list of 1 to `MAX_NAMED_ORIGINS` entries,
 * each an exact web origin or a subdomain pattern such as `https://*.webcontainer-api.io` (D1).
 * @param {unknown} origins
 * @returns {boolean}
 */
function areNamedOriginsValid(origins) {
  const isAllowedEntry = (/** @type {unknown} */ origin) => isWebOrigin(origin) || isWebOriginPattern(origin);
  return Array.isArray(origins) && origins.length > 0 && origins.length <= MAX_NAMED_ORIGINS && origins.every(isAllowedEntry);
}

/**
 * Runs one `unreal.project` action. `target` is the project the job names, for the actions that work inside one.
 * @param {{ action: string, name?: string, path?: string, origins?: string[] }} op
 * @param {JobTarget|undefined} target
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function runProjectJob(op, target, context) {
  const workspace = /** @type {import('./discover').UnrealWorkspace} */ (context.workspace);
  switch (op.action) {
    case 'list':
      return { ok: true, text: projectListText(workspace) };
    case 'status':
      return { ok: true, text: await projectStatusText(/** @type {JobTarget} */ (target), context) };
    case 'open': {
      const found = op.path === undefined ? workspace.find(op.name) : undefined;
      const opened = found && found.ok ? found.project : workspace.link(path.dirname(String(op.path)));
      if (!opened) return { ok: false, text: `The Unreal project ${op.path || op.name} could not be opened.` };
      const project = rememberProject(opened, workspace);
      return { ok: true, text: `The Unreal project "${project}" (${opened.uproject}) is ready — name it in the Unreal jobs that work in it.`, project };
    }
    case 'origins': {
      const { project } = /** @type {JobTarget} */ (target);
      const changes = addAllowedOrigins({ root: project.root, origins: op.origins || [] });
      const added = changes.length ? `Added ${changes.length} origin(s)` : 'Every origin was already allowed';
      return { ok: true, text: `${added} for ${project.name}: ${allowedOriginsOf(project.root).join(', ')}. Package again so the export reads them.` };
    }
    case 'create':
      return createAndOpen(String(op.name), op.path, op.origins, context);
    case 'adopt':
      return adoptAndOpen(String(op.path), op.origins, context);
    case 'build_level':
    case 'run_script':
      return runHeadlessJob(op, /** @type {JobTarget} */ (target), context);
    default:
      return { ok: false, text: NOT_YET };
  }
}

/**
 * Marks a project used, so the hello reports its editor and export server.
 * @param {import('./discover').UnrealProject} project
 * @param {import('./discover').UnrealWorkspace} workspace
 * @returns {string} The name it is reached by from now on.
 */
function rememberProject(project, workspace) {
  workspace.markUsed(project);
  return workspace.referenceOf(project);
}

/**
 * Runs `build_level` or `run_script` on the project the job names, in a windowless engine process.
 * @param {{ action: string }} op
 * @param {JobTarget} target
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
function runHeadlessJob(op, { project, engine }, context) {
  const job = { project, engine: /** @type {import('./discover').UnrealEngineInfo} */ (engine), jobId: context.jobId, op, signal: context.signal, onLine: context.onProgress };
  const run = op.action === 'build_level' ? runHeadlessLevelBuild : runHeadlessScript;
  return run(job, { runEngine: context.runEngine });
}

/**
 * The project list, each by the name a job uses.
 * @param {import('./discover').UnrealWorkspace} workspace
 * @returns {string}
 */
function projectListText(workspace) {
  const projects = workspace.projects();
  if (!projects.length) {
    return 'The bridge knows no Unreal projects yet — create one with unreal_project action "create", or open one anywhere on this computer with "open" and the absolute path of its .uproject.';
  }
  const lines = projects.map((project) => `- ${projectReference(project, projects)}${linkedWords(project)}`);
  return `The bridge knows ${projects.length} Unreal project(s) (the Unreal folder ${workspace.folder}, then linked ones):\n${lines.join('\n')}`;
}

/**
 * The words a list or status line adds for a linked project: where its `.uproject` is.
 * @param {import('./discover').UnrealProject} project
 * @returns {string}
 */
function linkedWords(project) {
  return project.linked ? ` (linked: ${project.uproject})` : '';
}

/**
 * A project's state: its editor, its export server and the origins that may embed it.
 * @param {JobTarget} target
 * @param {UnrealJobContext} context
 * @returns {Promise<string>}
 */
async function projectStatusText({ project, engine }, context) {
  const editorLine = await editorStatusLine(project, engine, context);
  const serveLine = context.exportServer ? context.exportServer.status(project).text : 'export server unavailable';
  return `Companion Unreal project ${project.name}${linkedWords(project)} — ${editorLine}. ${serveLine} Allowed origins: ${allowedOriginsOf(project.root).join(', ') || 'none'}.`;
}

/**
 * The status words of a project's editor. The editor's launch record is adopted first, so an editor an earlier
 * helper run launched is named as the bridge's exactly when `stop` and `switch` would act on it (D3).
 * @param {import('./discover').UnrealProject} project
 * @param {import('./discover').UnrealEngineInfo|undefined} engine
 * @param {UnrealJobContext} context
 * @returns {Promise<string>}
 */
async function editorStatusLine(project, engine, context) {
  const session = engine ? context.editors.forProject(project, engine) : undefined;
  if (session) {
    await session.adoptLaunchRecord();
    if (session.launched) await session.ensureConnected();
  }
  const editorStatus = context.editors.statusOf(project);
  if (!editorStatus) return 'editor not started by this Desktop Agent';
  const windowWords = editorStatus.window ? `, ${editorStatus.window} window` : '';
  const portWords = editorStatus.port ? ` (MCP port ${editorStatus.port})` : '';
  const ownerWords = session && session.launched ? ', started by the Desktop Client Bridge' : '';
  return `editor ${editorStatus.state}${windowWords}${portWords}${ownerWords}`;
}

/**
 * The project name a takeover's refusals name: the op's name, else its `.uproject`'s name, else the one open editor
 * without its MCP server that a takeover naming neither looks for.
 * @param {{ name?: string, path?: string }} op
 * @returns {string}
 */
function takeoverWantedName(op) {
  if (op.name !== undefined) return String(op.name);
  if (op.path !== undefined) return path.basename(String(op.path), '.uproject');
  return ANY_PROJECT_WITHOUT_MCP;
}

/**
 * The origins a new or adopted project allows: the defaults plus any the user named (already validated), each in
 * its canonical form.
 * @param {UnrealJobContext} context
 * @param {string[]} [named]
 * @returns {string[]}
 */
function originsFor(context, named = []) {
  const defaults = context.defaultOrigins ? context.defaultOrigins() : [DEFAULT_APP_ORIGIN];
  const canonical = named.map((origin) => originOf(origin) || origin);
  return [...new Set([...defaults, ...canonical])];
}

/**
 * Creates a companion project — in the Unreal folder, or in the folder the operation named (open-anywhere; created
 * when missing, and linked) — and starts its editor with MCP.
 * @param {string} name
 * @param {string|undefined} parentFolder - The absolute folder the operation named, or undefined for the Unreal folder.
 * @param {string[]|undefined} namedOrigins - Origins the operation named, beside the defaults.
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function createAndOpen(name, parentFolder, namedOrigins, context) {
  const workspace = /** @type {import('./discover').UnrealWorkspace} */ (context.workspace);
  const engine = /** @type {import('./discover').UnrealEngineInfo} */ (firstUsableEngine(context.engines()));
  const unrealDir = parentFolder === undefined ? workspace.folder : path.resolve(parentFolder);
  const created = await createCompanionProject({
    name,
    unrealDir,
    engine,
    origins: originsFor(context, namedOrigins),
    onProgress: context.onProgress,
    signal: context.signal,
    steps: context.scaffoldSteps,
    isPortFree: context.isPortFree,
  });
  if (!created.ok) return created;
  if (parentFolder !== undefined) workspace.link(created.root);
  return openAfterScaffold(created, engine, context);
}

/**
 * Adds the bridge to an existing project anywhere on this computer, links it and starts its editor.
 * @param {string} uproject
 * @param {string[]|undefined} namedOrigins - Origins the operation named, beside the defaults.
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function adoptAndOpen(uproject, namedOrigins, context) {
  const engine = /** @type {import('./discover').UnrealEngineInfo} */ (firstUsableEngine(context.engines()));
  const adopted = await adoptProject({
    uproject,
    engine,
    origins: originsFor(context, namedOrigins),
    onProgress: context.onProgress,
    signal: context.signal,
    steps: context.scaffoldSteps,
    isPortFree: context.isPortFree,
  });
  if (!adopted.ok) return adopted;
  const workspace = /** @type {import('./discover').UnrealWorkspace} */ (context.workspace);
  workspace.link(adopted.root);
  return openAfterScaffold(adopted, engine, context);
}

/**
 * Step 10 of T9: the project's editor starts hidden with its MCP server (D6). Where the hidden
 * editor is unavailable no editor is started, and the result says so.
 * @param {import('./scaffold').ScaffoldSuccess} scaffolded
 * @param {import('./discover').UnrealEngineInfo} engine
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function openAfterScaffold(scaffolded, engine, context) {
  const workspace = /** @type {import('./discover').UnrealWorkspace} */ (context.workspace);
  const created = workspace.at(scaffolded.root);
  if (!created) return { ok: true, text: `${scaffolded.text}\nIt could not be read back — open it with unreal_project action "open" and the absolute path of its .uproject.` };
  const project = rememberProject(created, workspace);
  const editor = context.editors.forProject(created, engine);
  if (!isHiddenEditorSupported(editor.platform || process.platform)) return { ok: true, text: `${scaffolded.text}\n${EDITOR_NOT_STARTED}`, project };
  const started = await editor.start({ window: 'hidden', onProgress: context.onProgress, signal: context.signal });
  return { ok: started.ok, text: `${scaffolded.text}\n${started.text}`, project };
}

// ── takeover (T4, D8) ──

/**
 * The open editor a takeover names, or the refusal: `path` matches the `.uproject`, `name` the project name
 * (case-insensitively on macOS and Windows), and with neither the one open editor that does not serve MCP. Headless
 * jobs are never taken over. Several processes on one `.uproject` are one project.
 * @param {{ name?: string, path?: string }} op
 * @param {UnrealJobContext} context
 * @returns {Promise<TakeoverTarget | { refusal: string }>}
 */
async function takeoverTarget(op, context) {
  const platform = process.platform;
  const caseless = platform === 'darwin' || platform === 'win32';
  const comparable = (/** @type {string} */ text) => (caseless ? text.toLowerCase() : text).replace(/\\/g, '/');
  const editors = (await context.editors.openEditors({ fresh: true })).filter((entry) => !entry.headless);
  /** @type {(entry: import('./editor').OpenEditorEntry) => boolean} */
  let matches = (entry) => !entry.servesMcp;
  if (op.path !== undefined) matches = (entry) => comparable(entry.uproject) === comparable(String(op.path));
  else if (op.name !== undefined) matches = (entry) => comparable(entry.name) === comparable(String(op.name));
  const byProject = new Map(editors.filter(matches).map((entry) => [comparable(entry.uproject), entry]));
  const wantedName = takeoverWantedName(op);
  if (byProject.size === 0) return { refusal: TAKEOVER_NOT_OPEN(wantedName) };
  if (byProject.size > 1) return { refusal: TAKEOVER_AMBIGUOUS(wantedName) };
  const entry = /** @type {import('./editor').OpenEditorEntry} */ ([...byProject.values()][0]);
  const project = projectOfOpenEditor(entry, context);
  const engine = engineForProject(project, context.engines());
  if (!engine) return { refusal: NO_USABLE_ENGINE };
  return { entry, project, engine };
}

/**
 * The project an open editor has open: the Unreal folder's own entry when it lives there, else one made from its path.
 * @param {import('./editor').OpenEditorEntry} entry
 * @param {UnrealJobContext} context
 * @returns {import('./discover').UnrealProject}
 */
function projectOfOpenEditor(entry, context) {
  const root = path.dirname(entry.uproject);
  const listed = context.workspace ? context.workspace.at(root) : undefined;
  if (listed) return listed;
  /** @type {import('./discover').UnrealProject} */
  const project = { name: entry.name, root, uproject: entry.uproject };
  try {
    const association = JSON.parse(fs.readFileSync(entry.uproject, 'utf8')).EngineAssociation;
    if (typeof association === 'string' && association) project.engineAssociation = association;
  } catch {
    // an unreadable descriptor runs on the newest usable engine
  }
  return project;
}

/**
 * Takes over an editor the user opened (D8; consent was granted before this runs). A companion editor that serves
 * MCP is connected, with no second editor. Otherwise it waits for the user to close the editor (never signalling it),
 * adopts a project that is not a companion yet, links it, and reopens it visible with its MCP server. A cancel or
 * timeout changes nothing.
 * @param {TakeoverTarget} target
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function takeOver({ entry, project, engine }, context) {
  const session = context.editors.forProject(project, engine);
  if (entry.companion && entry.servesMcp && entry.port !== undefined && (await session.connectToOwnEditor(entry.port))) {
    return { ok: true, text: session.readyText(), project: linkOpenedProject(project, context) };
  }
  const closed = await session.waitUntilClosed({ onProgress: context.onProgress, signal: context.signal });
  if (!closed.ok) return closed;
  let adoptText = '';
  if (!entry.companion) {
    const engineToAdopt = /** @type {import('./discover').UnrealEngineInfo} */ (firstUsableEngine(context.engines()) || engine);
    const adopted = await adoptProject({
      uproject: project.uproject,
      engine: engineToAdopt,
      origins: originsFor(context),
      onProgress: context.onProgress,
      signal: context.signal,
      steps: context.scaffoldSteps,
      isPortFree: context.isPortFree,
    });
    if (!adopted.ok) return adopted;
    adoptText = `\n${adopted.text}`;
  }
  const reference = linkOpenedProject(project, context);
  const started = await session.start({ window: 'visible', onProgress: context.onProgress, signal: context.signal });
  return { ok: started.ok, text: `${started.text}${adoptText}`, project: reference };
}

/**
 * Links a taken-over project (open-anywhere: the user agreed to the takeover), so jobs can name it.
 * @param {import('./discover').UnrealProject} project
 * @param {UnrealJobContext} context
 * @returns {string} The name it is reached by from now on.
 */
function linkOpenedProject(project, context) {
  const workspace = /** @type {import('./discover').UnrealWorkspace} */ (context.workspace);
  return rememberProject(workspace.link(project.root) || project, workspace);
}

/**
 * Packages a project, as a release and for phones too when asked; the base URL names the running export server when there is one.
 * @param {import('./discover').UnrealProject} project
 * @param {import('./discover').UnrealEngineInfo} engine
 * @param {{ release: boolean, mobile: boolean }} kind
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function runPackageJob(project, engine, { release, mobile }, context) {
  const served = context.exportServer ? context.exportServer.status(project) : undefined;
  const packaged = await packageCompanionProject({
    project,
    engine,
    release,
    mobile,
    onProgress: context.onProgress,
    signal: context.signal,
    runEngine: context.runEngine,
    baseUrl: served && served.url ? served.url : undefined,
  });
  return { ok: packaged.ok, text: packaged.text };
}

/**
 * Starts, stops or reports a project's export server.
 * @param {'start'|'stop'|'status'} action
 * @param {import('./discover').UnrealProject} project
 * @param {import('./discover').UnrealEngineInfo} engine
 * @param {UnrealJobContext} context
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function runServeJob(action, project, engine, context) {
  if (!context.exportServer) return { ok: false, text: NOT_YET };
  if (action === 'start') {
    const started = await context.exportServer.start(project, engine);
    return { ok: started.ok, text: started.text };
  }
  const outcome = action === 'stop' ? context.exportServer.stop(project) : context.exportServer.status(project);
  return { ok: outcome.ok, text: outcome.text };
}

/**
 * Lists the editor's tools when this connection holds no listing yet, so a call is tiered from the live list.
 * @param {import('./editor').UnrealEditorSession} editor
 * @returns {Promise<{ ok: true } | { ok: false, text: string }>}
 */
async function ensureListing(editor) {
  const ready = await editor.ensureConnected();
  if (!ready.ok) return ready;
  if (editor.hasListing()) return { ok: true };
  const listing = await editor.listTools();
  return listing.ok ? { ok: true } : listing;
}

/**
 * Runs `unreal.editor` status, start (hidden unless the op asks for a visible window, D6), stop or switch.
 * @param {import('./editor').UnrealEditorSession} editor
 * @param {{ action: 'status'|'start'|'stop'|'switch', window?: import('./editor').UnrealEditorWindow }} op
 * @param {{ onProgress: (line: string) => void, signal?: AbortSignal }} options
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function runEditorAction(editor, op, options) {
  if (op.action === 'start') return editor.start({ ...options, window: op.window || 'hidden' });
  if (op.action === 'switch') return editor.switchWindow({ ...options, window: /** @type {import('./editor').UnrealEditorWindow} */ (op.window) });
  if (op.action === 'stop') return editor.stop();
  const connected = await editor.ensureConnected();
  return { ok: true, text: connected.ok ? editor.readyText() : connected.text };
}

/**
 * The `unreal.tools` result: `{ editorSessionId, tools: [{ name, toolset, accessMode, tier, description, inputSchema }] }`
 * as JSON, kept whole within the result limit (a cut listing would not parse): schemas, then descriptions are
 * dropped when the list is too long, and as a last resort only the toolsets are named.
 * @param {import('./editor').UnrealEditorSession} editor
 * @param {string|undefined} toolset - Only this toolset's tools (matched case-insensitively on any toolset segment).
 * @returns {Promise<import('../protocol').BridgeResultPayload>}
 */
async function toolListingResult(editor, toolset) {
  const listing = await editor.listTools();
  if (!listing.ok) return listing;
  const wanted = toolset ? toolset.toLowerCase() : undefined;
  const entries = listing.tools
    .filter((tool) => !wanted || toolsetOf(tool.name).toLowerCase() === wanted || toolsetOf(tool.name).toLowerCase().split('.').includes(wanted))
    .map((tool) => toolEntry(tool));
  const editorSessionId = editor.client ? editor.client.sessionId : undefined;
  return { ok: true, text: fitListing(editorSessionId, entries) };
}

/**
 * One tool of the listing, tiered as the helper will tier its call.
 * @param {import('./mcp-client').McpTool} tool
 * @returns {UnrealToolEntry}
 */
function toolEntry(tool) {
  const accessMode = tool.annotations && typeof tool.annotations.accessMode === 'string' ? tool.annotations.accessMode : undefined;
  /** @type {UnrealToolEntry} */
  const entry = { name: tool.name, toolset: toolsetOf(tool.name), tier: classifyUnrealTool({ name: tool.name, accessMode }).tier };
  if (accessMode) entry.accessMode = accessMode;
  if (tool.description) entry.description = tool.description;
  if (tool.inputSchema) entry.inputSchema = tool.inputSchema;
  return entry;
}

/**
 * The listing as JSON no longer than the result limit.
 * @param {string|undefined} editorSessionId
 * @param {UnrealToolEntry[]} entries
 * @returns {string}
 */
function fitListing(editorSessionId, entries) {
  const withoutSchemas = entries.map(({ inputSchema, ...rest }) => rest);
  const namesOnly = withoutSchemas.map(({ description, ...rest }) => rest);
  for (const tools of [entries, withoutSchemas, namesOnly]) {
    const text = JSON.stringify({ editorSessionId, tools });
    if (text.length <= BRIDGE_MAX_RESULT_CHARS) return text;
  }
  /** @type {Map<string, number>} */
  const toolCounts = new Map();
  for (const entry of entries) toolCounts.set(entry.toolset, (toolCounts.get(entry.toolset) || 0) + 1);
  const toolsets = [...toolCounts].map(([name, tools]) => ({ name, tools }));
  const note = 'Too many tools to list at once — call unreal_tools with one of these toolsets.';
  return JSON.stringify({ editorSessionId, tools: [], toolsets, note });
}

module.exports = { executeUnreal, engineForProject, NO_USABLE_ENGINE, NO_UNREAL_FOLDER, EDITOR_KINDS, UNREAL_JOB_KINDS };
