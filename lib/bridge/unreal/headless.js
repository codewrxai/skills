'use strict';

/**
 * Headless level builds and editor scripts (headless-unreal-control T2): `unreal.project` `build_level` and
 * `run_script` run in a windowless `UnrealEditor-Cmd` (no editor window, no GPU), with a job folder
 * `<project>/.bridge/unreal/<jobId>` that is removed afterwards.
 *
 * - One project, one engine process (D4): both are refused while any editor has the project's `.uproject` open.
 * - Replacing an existing level needs `overwrite: true` (D5); the policy makes that op the consent tier.
 * - The verdict is a marker line in the engine's log (`BUILDLEVEL DONE`, `BRIDGESCRIPT DONE`, D9), never the exit code.
 * - The first headless run builds the editor modules first; modules the log calls stale are rebuilt once.
 */

const fs = require('fs');
const path = require('path');

const { isSafeJobId, BRIDGE_MAX_RESULT_CHARS } = require('../protocol');
const { pruneEmptyScratchDirs } = require('../unity/guard');
const { runEngineProcess, engineTools } = require('./engine-process');
const { findEditorProcess } = require('./editor');
const { buildEditor, buildLevel, buildLevelLogOf, editorTargetModule } = require('./scaffold');

/** The `unreal.project` actions this module runs. */
const HEADLESS_ACTIONS = new Set(['build_level', 'run_script']);
/** The mode line every headless result starts with. */
const HEADLESS_MODE_LINE = 'Headless (no editor window): ';
/** Who holds a project open, as `OPEN_EDITOR` names them. */
const OPEN_EDITOR_HOLDERS = Object.freeze({
  bridge: 'the Unreal Editor the bridge started',
  user: 'your Unreal Editor',
  headless: 'another headless Unreal job',
});
/**
 * The refusal while an engine process has the project open (D4).
 * @param {string} projectName
 * @param {string} holder - One of `OPEN_EDITOR_HOLDERS`.
 * @returns {string}
 */
const OPEN_EDITOR = (projectName, holder) =>
  `${projectName} is open in ${holder} — use that editor's tools (unreal_tools and unreal_call), or close or stop it, then run this again.`;
/**
 * The refusal for mode `replace` over a level that exists, sent without `overwrite: true` (D5).
 * @param {string} level - The scene's `/Game/` level path.
 * @returns {string}
 */
const EXISTING_LEVEL = (level) =>
  `${level} already exists, and mode "replace" starts it again from empty — call again with overwrite true (asks the user first), or use mode "edit" to keep its actors.`;
/** Log text that means the project's editor modules are missing or were built for another engine. */
const STALE_MODULES_PATTERN = /modules? (?:are|is) (?:missing|out of date)|built with a different engine version|could not be found\. Rebuild/i;
/** The progress line before the first headless run builds the editor modules. */
const FIRST_RUN_LINE = 'Building the editor modules first (first headless run) …';
/** The progress line before stale editor modules are rebuilt. */
const STALE_REBUILD_LINE = 'The editor modules are out of date — rebuilding them once, then running again …';
/** The result of a cancelled headless run. */
const CANCELLED = 'Cancel requested — the headless Unreal run was stopped.';
/** The refusal for a job id that cannot name a folder. */
const UNSAFE_JOB_ID = 'The job id is not a plain token, so no job folder was made.';
/** How long a script may run when the operation names no timeout, in seconds. */
const DEFAULT_SCRIPT_TIMEOUT_S = 600;
/** Converts the op's timeout in seconds to the engine run's milliseconds. */
const MILLISECONDS_PER_SECOND = 1000;
/** The fixed runner that runs the agent's script and logs the verdict (D9). */
const SCRIPT_RUNNER_FILE = path.join(__dirname, 'scaffold', 'bridge_script_runner.py');
/** The environment variable the runner reads the script path from. */
const SCRIPT_PATH_VARIABLE = 'UNREAL_BRIDGE_SCRIPT';
/** Every runner marker line contains this; none of them is script output. */
const SCRIPT_MARKER = 'BRIDGESCRIPT';
/** The runner's verdict line, followed by `ok` or `failed` (D9). */
const SCRIPT_DONE_MARKER = 'BRIDGESCRIPT DONE';
/** The verdict line of a script that finished without raising. */
const SCRIPT_DONE_OK = 'BRIDGESCRIPT DONE ok';
/** The prefix of each traceback line the runner logs before a failed verdict. */
const SCRIPT_TRACE_MARKER = 'BRIDGESCRIPT TRACE ';
/** Every `build_level.py` step line starts with this. */
const LEVEL_MARKER = 'BUILDLEVEL';
/** The `build_level.py` verdict line, followed by `ok …` or `failed: <reason>`. */
const LEVEL_DONE_MARKER = 'BUILDLEVEL DONE';
/** The plugins a headless engine process loads for editor Python. */
const HEADLESS_PLUGINS_ARGUMENT = '-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities';
/** The log line the Python commandlet writes just before it runs the script; output before it is engine start-up. */
const SCRIPT_START_PATTERN = /LogPythonScriptCommandlet: (?:Display: )?Running Python script/;
/** One engine log line: `[time][frame]Category: message`. */
const LOG_LINE_PATTERN = /^\[[^\]]*\]\[[^\]]*\]([A-Za-z0-9_]+): (.*)$/;
/** The log category of editor Python output (`print` and `unreal.log`). */
const PYTHON_LOG_CATEGORY = 'LogPython';
/** The `/Game/` mount point of a project's `Content/` folder. */
const GAME_MOUNT = '/Game/';
/** The line that stands in for detail lines dropped to fit the result limit. */
const TRUNCATION_NOTE = '…(earlier output truncated)';

/**
 * @typedef {import('./discover').UnrealProject} UnrealProject
 * @typedef {import('./discover').UnrealEngineInfo} UnrealEngineInfo
 * @typedef {import('./editor').ProcessEntry} ProcessEntry
 * @typedef {import('./scaffold').StepContext} StepContext
 * @typedef {import('../protocol').BridgeResultPayload} BridgeResultPayload
 * @typedef {{ ok: boolean, text: string, details?: string[] }} HeadlessOutcome
 *   `text` becomes the mode line's sentence; `details` are the lines after it.
 * @typedef {{
 *   project: UnrealProject,
 *   engine: UnrealEngineInfo,
 *   platform?: string,
 *   jobId: string,
 *   op: Record<string, any>,
 *   signal?: AbortSignal,
 *   onLine?: (line: string) => void,
 * }} HeadlessJob
 * @typedef {{ runEngine?: import('./engine-process').RunEngineProcess }} HeadlessDeps
 *   `runEngine` replaces the engine for tests.
 */

// ── refusals ──

/**
 * The `OPEN_EDITOR` refusal while any `UnrealEditor` or `UnrealEditor-Cmd` process has the project open, or null (D4).
 * @param {UnrealProject} project
 * @param {{
 *   listProcesses: () => Promise<ProcessEntry[]>,
 *   editorSession?: { launched?: { pid: number } },
 *   platform?: string,
 * }} deps - `editorSession` is the helper's session for the project; its launched pid is the bridge's own editor.
 * @returns {Promise<string|null>}
 */
async function headlessRefusal(project, { listProcesses, editorSession, platform = process.platform }) {
  const holders = (await listProcesses()).filter((entry) => findEditorProcess([entry], project.uproject, platform));
  if (!holders.length) return null;
  return OPEN_EDITOR(project.name, holderOf(holders, editorSession));
}

/**
 * Who holds the project open, the one the user can act on first when several do: the editor the bridge launched,
 * else the user's editor, else another headless job (a `-Cmd` process or a `-run=` commandlet).
 * @param {ProcessEntry[]} holders - The processes that have the project open (at least one).
 * @param {{ launched?: { pid: number } }} [editorSession]
 * @returns {string}
 */
function holderOf(holders, editorSession) {
  const launchedPid = editorSession && editorSession.launched ? editorSession.launched.pid : undefined;
  if (holders.some((entry) => entry.pid === launchedPid)) return OPEN_EDITOR_HOLDERS.bridge;
  const isHeadlessJob = (/** @type {ProcessEntry} */ entry) => /UnrealEditor-Cmd/i.test(entry.args) || /(?:^|\s)-run=/i.test(entry.args);
  return holders.every(isHeadlessJob) ? OPEN_EDITOR_HOLDERS.headless : OPEN_EDITOR_HOLDERS.user;
}

/**
 * The `.umap` file of a `/Game/` level path: `/Game/Maps/Lvl_X` (or `/Game/Maps/Lvl_X.Lvl_X`) →
 * `<root>/Content/Maps/Lvl_X.umap`.
 * @param {UnrealProject} project
 * @param {string} levelPath
 * @returns {string}
 */
function levelFileOf(project, levelPath) {
  const packagePath = levelPath.slice(GAME_MOUNT.length).replace(/\.[^/]*$/, '');
  return `${path.join(project.root, 'Content', ...packagePath.split('/').filter(Boolean))}.umap`;
}

/**
 * The `EXISTING_LEVEL` refusal when mode `replace` (the default) would empty a level that exists and the op does not
 * say `overwrite: true`, or null (D5).
 * @param {UnrealProject} project
 * @param {{ scene: { level: string, mode?: string }, overwrite?: boolean }} op
 * @returns {string|null}
 */
function existingLevelRefusal(project, op) {
  const replaces = op.scene.mode === undefined || op.scene.mode === 'replace';
  if (!replaces || op.overwrite === true) return null;
  return fs.existsSync(levelFileOf(project, op.scene.level)) ? EXISTING_LEVEL(op.scene.level) : null;
}

// ── the jobs ──

/**
 * Builds a level from the op's scene with UnrealToolkit's `build_level.py` in a windowless engine process.
 * @param {HeadlessJob} job
 * @param {HeadlessDeps} [deps]
 * @returns {Promise<BridgeResultPayload>} Its text starts with the headless mode line once anything ran.
 */
async function runHeadlessLevelBuild(job, { runEngine = runEngineProcess } = {}) {
  const existing = existingLevelRefusal(job.project, /** @type {{ scene: { level: string, mode?: string }, overwrite?: boolean }} */ (job.op));
  if (existing) return { ok: false, text: existing };
  if (!isSafeJobId(job.jobId)) return { ok: false, text: UNSAFE_JOB_ID };
  const context = stepContextOf(job);
  const editorLog = buildLevelLogOf(job.project.root);
  return withJobFolder(job.project.root, job.jobId, async (jobDir) => {
    const sceneFile = path.join(jobDir, 'scene.json');
    fs.writeFileSync(sceneFile, JSON.stringify(job.op.scene, null, 2));
    const runOnce = () => buildLevel({ ...context, sceneFile, editorLog }, runEngine);
    const outcome = await runWithEditorModules(runOnce, context, runEngine, { editorLog, doneMarker: LEVEL_DONE_MARKER });
    const details = outcome.ok || outcome.text.startsWith(LEVEL_MARKER) ? levelStepLines(editorLog) : [];
    return headlessResult({ ...outcome, details }, job.signal);
  });
}

/**
 * Runs the op's editor Python source through the fixed runner in a windowless engine process (D9).
 * @param {HeadlessJob} job
 * @param {HeadlessDeps} [deps]
 * @returns {Promise<BridgeResultPayload>} Its text starts with the headless mode line once anything ran.
 */
async function runHeadlessScript(job, { runEngine = runEngineProcess } = {}) {
  if (!isSafeJobId(job.jobId)) return { ok: false, text: UNSAFE_JOB_ID };
  const context = stepContextOf(job);
  const editorLog = path.join(job.project.root, 'Saved', 'Logs', 'BridgeRunScript.log');
  const timeoutSeconds = typeof job.op.timeoutSeconds === 'number' ? job.op.timeoutSeconds : DEFAULT_SCRIPT_TIMEOUT_S;
  return withJobFolder(job.project.root, job.jobId, async (jobDir) => {
    const scriptFile = path.join(jobDir, 'script.py');
    const runnerFile = path.join(jobDir, path.basename(SCRIPT_RUNNER_FILE));
    fs.writeFileSync(scriptFile, String(job.op.source));
    fs.copyFileSync(SCRIPT_RUNNER_FILE, runnerFile);
    const runOnce = () => runScriptOnce({ context, runnerFile, scriptFile, editorLog, timeoutSeconds }, runEngine);
    const outcome = await runWithEditorModules(runOnce, context, runEngine, { editorLog, doneMarker: SCRIPT_DONE_MARKER });
    return headlessResult(outcome, job.signal);
  });
}

// ── engine runs ──

/**
 * The scaffold step context for a headless job: `name` is the project's editor target module, empty for a project
 * with no C++ module (which has no editor modules of its own to build).
 * @param {HeadlessJob} job
 * @returns {StepContext}
 */
function stepContextOf({ project, engine, platform = process.platform, signal, onLine = () => undefined }) {
  return { root: project.root, name: editorTargetModule(project.root) || '', uproject: project.uproject, engine, platform, signal, onLine };
}

/**
 * Makes the job folder, runs the work in it, then removes it and any scratch folder it leaves empty — whatever happens.
 * @template T
 * @param {string} root - The project root.
 * @param {string} jobId - A safe job id.
 * @param {(jobDir: string) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withJobFolder(root, jobId, work) {
  const jobDir = path.join(root, '.bridge', 'unreal', jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  try {
    return await work(jobDir);
  } finally {
    try {
      fs.rmSync(jobDir, { recursive: true, force: true });
    } catch {
      // scratch clean-up is best effort
    }
    pruneEmptyScratchDirs(root);
  }
}

/**
 * Runs one headless engine run with the project's editor modules in place: builds them first when they were never
 * built, and rebuilds them once and runs again when the run stopped with no verdict on stale modules.
 * @param {() => Promise<HeadlessOutcome>} runOnce
 * @param {StepContext} context
 * @param {import('./engine-process').RunEngineProcess} runEngine
 * @param {{ editorLog: string, doneMarker: string }} log - The run's log and the marker of its verdict line.
 * @returns {Promise<HeadlessOutcome>}
 */
async function runWithEditorModules(runOnce, context, runEngine, log) {
  const hasModule = Boolean(context.name);
  if (hasModule && !fs.existsSync(editorModulesFileOf(context))) {
    context.onLine(FIRST_RUN_LINE);
    const built = await buildEditor(context, runEngine);
    if (!built.ok) return built;
  }
  const first = await runOnce();
  const isStale = !first.ok && hasModule && !(context.signal && context.signal.aborted) && hasStaleModules(log);
  if (!isStale) return first;
  context.onLine(STALE_REBUILD_LINE);
  const rebuilt = await buildEditor(context, runEngine);
  if (!rebuilt.ok) return rebuilt;
  return runOnce();
}

/**
 * The file a built editor target leaves in the project's binaries folder.
 * @param {StepContext} context
 * @returns {string}
 */
function editorModulesFileOf({ root, engine, platform }) {
  return path.join(root, 'Binaries', engineTools(engine.root, platform).hostPlatform, 'UnrealEditor.modules');
}

/**
 * Whether a run's log has no verdict line and says the editor modules are missing or stale.
 * @param {{ editorLog: string, doneMarker: string }} log
 * @returns {boolean}
 */
function hasStaleModules({ editorLog, doneMarker }) {
  const text = readLog(editorLog);
  return !text.includes(doneMarker) && STALE_MODULES_PATTERN.test(text);
}

/**
 * Runs the script runner once and judges the run from its log.
 * @param {{ context: StepContext, runnerFile: string, scriptFile: string, editorLog: string, timeoutSeconds: number }} run
 * @param {import('./engine-process').RunEngineProcess} runEngine
 * @returns {Promise<HeadlessOutcome>}
 */
async function runScriptOnce({ context, runnerFile, scriptFile, editorLog, timeoutSeconds }, runEngine) {
  const tools = engineTools(context.engine.root, context.platform);
  const args = [context.uproject, '-run=pythonscript', `-script=${runnerFile}`, HEADLESS_PLUGINS_ARGUMENT, '-unattended', '-nosplash', '-nullrhi', `-abslog=${editorLog}`];
  const env = { ...process.env, [SCRIPT_PATH_VARIABLE]: scriptFile };
  const timeoutMs = timeoutSeconds * MILLISECONDS_PER_SECOND;
  const result = await runEngine(tools.editorCommand, args, { cwd: context.root, env, timeoutMs, signal: context.signal, onLine: context.onLine });
  if (result.aborted) return { ok: false, text: CANCELLED };
  const verdict = judgeScriptLog(editorLog);
  if (result.timedOut) return { ok: false, text: `the script timed out after ${timeoutSeconds} s.`, details: verdict.details };
  return verdict;
}

/**
 * Judges a script run by its last `BRIDGESCRIPT DONE` line. The output is the script's `LogPython:` messages without
 * the marker lines; a failure adds the traceback from the `BRIDGESCRIPT TRACE` lines.
 * @param {string} editorLog
 * @returns {HeadlessOutcome}
 */
function judgeScriptLog(editorLog) {
  const messages = scriptPythonMessages(editorLog);
  const output = messages.filter((message) => !message.includes(SCRIPT_MARKER));
  const doneLines = messages.filter((message) => message.includes(SCRIPT_DONE_MARKER));
  const lastDone = doneLines.length ? doneLines[doneLines.length - 1] : '';
  if (!lastDone) return { ok: false, text: `the engine stopped before the script finished (log: ${editorLog}).`, details: output };
  if (lastDone.includes(SCRIPT_DONE_OK)) return { ok: true, text: 'the script finished.', details: output };
  const traceback = messages
    .filter((message) => message.includes(SCRIPT_TRACE_MARKER))
    .map((message) => message.slice(message.indexOf(SCRIPT_TRACE_MARKER) + SCRIPT_TRACE_MARKER.length));
  return { ok: false, text: 'the script raised an error.', details: [...output, ...traceback] };
}

// ── logs and results ──

/**
 * The `LogPython:` messages of a script run: from the commandlet's "Running Python script" line (the lines before it
 * are engine start-up) to the last `BRIDGESCRIPT DONE` line (the lines after it are interpreter shutdown). A run with
 * no verdict keeps every message to the end of the log. A message's continuation lines (no `[time]` prefix) stay
 * with it.
 * @param {string} editorLog
 * @returns {string[]}
 */
function scriptPythonMessages(editorLog) {
  const lines = readLog(editorLog).split(/\r?\n/);
  const startIndex = lines.findIndex((line) => SCRIPT_START_PATTERN.test(line));
  /** @type {string[]} */
  const messages = [];
  let isPythonMessage = false;
  for (const line of lines.slice(startIndex + 1)) {
    const parsed = LOG_LINE_PATTERN.exec(line);
    if (parsed) {
      isPythonMessage = parsed[1] === PYTHON_LOG_CATEGORY;
      if (isPythonMessage) messages.push(parsed[2]);
    } else if (isPythonMessage && line.trim()) {
      messages.push(line);
    }
  }
  const lastDoneIndex = messages.findLastIndex((message) => message.includes(SCRIPT_DONE_MARKER));
  return lastDoneIndex < 0 ? messages : messages.slice(0, lastDoneIndex + 1);
}

/**
 * The `BUILDLEVEL` step lines of a level build's log, without its `BUILDLEVEL DONE` verdict.
 * @param {string} editorLog
 * @returns {string[]}
 */
function levelStepLines(editorLog) {
  return readLog(editorLog)
    .split(/\r?\n/)
    .filter((line) => line.includes(`${LEVEL_MARKER} `) && !line.includes(LEVEL_DONE_MARKER))
    .map((line) => line.slice(line.indexOf(LEVEL_MARKER)));
}

/**
 * A log file's text, or empty when it was never written.
 * @param {string} file
 * @returns {string}
 */
function readLog(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The result of a headless run: the mode line, then its detail lines. The earliest details are dropped when the
 * whole would pass the result limit, so the mode line and the verdict's end (a traceback) always arrive.
 * @param {HeadlessOutcome} outcome
 * @param {AbortSignal} [signal]
 * @returns {BridgeResultPayload}
 */
function headlessResult(outcome, signal) {
  if (signal && signal.aborted) return { ok: false, text: HEADLESS_MODE_LINE + CANCELLED };
  const modeLine = HEADLESS_MODE_LINE + outcome.text;
  const details = outcome.details || [];
  const room = BRIDGE_MAX_RESULT_CHARS - modeLine.length - TRUNCATION_NOTE.length - 2;
  /** @type {string[]} */
  const kept = [];
  let used = 0;
  for (let i = details.length - 1; i >= 0; i -= 1) {
    used += details[i].length + 1;
    if (used > room) break;
    kept.unshift(details[i]);
  }
  const note = kept.length < details.length ? [TRUNCATION_NOTE] : [];
  return { ok: outcome.ok, text: [modeLine, ...note, ...kept].join('\n') };
}

module.exports = {
  headlessRefusal,
  levelFileOf,
  existingLevelRefusal,
  runHeadlessLevelBuild,
  runHeadlessScript,
  HEADLESS_ACTIONS,
  HEADLESS_MODE_LINE,
  OPEN_EDITOR,
  OPEN_EDITOR_HOLDERS,
  EXISTING_LEVEL,
  STALE_MODULES_PATTERN,
  FIRST_RUN_LINE,
  CANCELLED,
  DEFAULT_SCRIPT_TIMEOUT_S,
  SCRIPT_RUNNER_FILE,
};
