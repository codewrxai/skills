'use strict';

/**
 * Port of the App Builder's tiers.ts + validate.ts. THIS copy is the wall on the user's machine
 * (D3): it is enforced whatever the server sent. Change both copies and both test tables together.
 *
 * App sources: `app/lib/bridge/tiers.ts` and `app/lib/bridge/validate.ts`. Test tables:
 * `tests/bridge-policy.test.js` (copied from `tiers.spec.ts` / `validate.spec.ts` / `pricing.spec.ts`).
 *
 * The Unity command vocabulary — the 0.x → 1.x name and parameter tables and the command tier tables — lives in
 * `unity/command-names.js`, pinned to the App Builder's `app/lib/bridge/unity-command-names.ts`. A `unity.command`
 * is normalised to its Pipeline 1.x name first and classified by its full name, never by a group prefix.
 *
 * Anything unknown is `consent` — the default-deny direction (D14).
 */

const { BRIDGE_MAX_CAPTURE_PX, capText } = require('./protocol');
const unityCommandNames = require('./unity/command-names');
const { classifyUnrealTool } = require('./unreal/tiers');
const { isWebOriginPattern } = require('./preview-origins');
const { ENGINE_LABELS, TARGET_MISSING, MAX_REFERENCE_CHARS, unknownProjectSentence, wrongEngineSentence } = require('./targets');

/**
 * @typedef {'allowed'|'scripts'|'consent'|'refused'} BridgeTier
 * @typedef {{ tier: BridgeTier, reason?: string }} TierDecision
 * @typedef {import('./protocol').BridgeOperation} BridgeOperation
 */

// ── tiers.ts ────────────────────────────────────────────────────────────────────────────────────

/** Pipeline 1.x commands that run arbitrary C# (`script run`, `script eval`): tier `scripts`. */
const SCRIPT_COMMANDS = new Set(unityCommandNames.SCRIPT_COMMAND_NAMES);
/** Pipeline 1.x commands that always ask first, besides the destructive verbs. */
const CONSENT_COMMANDS = new Set(unityCommandNames.CONSENT_COMMAND_NAMES);
/** Pipeline 1.x commands that run straight away; any name not in a tier table asks first. */
const ALLOWED_COMMANDS = new Set(unityCommandNames.ALLOWED_COMMAND_NAMES);

/** @type {Record<string, string>} */
const REFUSED_CLI = {
  command: 'use the unity_command tool',
  cmd: 'use the unity_command tool',
  open: 'use the unity_editor tool',
  close: 'use the unity_editor tool',
  run: 'not available through the Desktop Client Bridge',
  shell: 'not available through the Desktop Client Bridge',
  license: 'Unity licences are never touched by the Desktop Client Bridge',
  auth: 'Unity sign-in is never touched by the Desktop Client Bridge',
  mcp: 'not available through the Desktop Client Bridge',
  skill: 'not available through the Desktop Client Bridge',
  job: 'use the bridge_job tool',
};

/** first arg → allowed second args ('*' = any). @type {Record<string, string[] | '*'>} */
const ALLOWED_CLI = {
  status: '*',
  logs: '*',
  recompile: '*',
  test: '*',
  templates: '*',
  releases: '*',
  doctor: '*',
  docs: '*',
  // Unity CLI 1.4.0's read-only verbs: version and changelog report, commands lists, and `wait ready`
  // only waits for the editor to load — `wait operation` and `preflight` keep the default (consent).
  version: '*',
  changelog: '*',
  commands: '*',
  wait: ['ready'],
  editors: ['list', 'path', 'running'],
  projects: ['info', 'verify'],
  vcs: ['diff', 'blame', 'status'],
  assets: ['export'],
  pipeline: ['editors', 'list-versions', 'status'],
};

const CONSENT_CLI = new Set([
  'install',
  'uninstall',
  'install-modules',
  'self-update',
  'build',
  'projects',
  'vcs',
  'assets',
  'pipeline',
]); // reached only when not ALLOWED above

/** @type {Record<'allowed'|'scripts'|'consent', number>} */
const RANK = { allowed: 0, scripts: 1, consent: 2 };

/** @param {object} record @param {string} key */
function hasOwn(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Whether a 1.x command's verb deletes, removes, moves, renames, clears, resets or uninstalls, in any group.
 * @param {string} name - A normalised command name.
 * @returns {boolean}
 */
function hasDestructiveVerb(name) {
  const { verb } = unityCommandNames.splitCommandName(name);
  return unityCommandNames.DESTRUCTIVE_VERB_PREFIXES.some((prefix) => verb.startsWith(prefix));
}

/**
 * The tier of one normalised command name, by its full name: scripts, then consent (named or destructive), then
 * allowed; anything else asks first.
 * @param {string} name - A normalised command name.
 * @returns {TierDecision}
 */
function classifyCommandName(name) {
  if (SCRIPT_COMMANDS.has(name)) return { tier: 'scripts' };
  if (CONSENT_COMMANDS.has(name) || hasDestructiveVerb(name)) return { tier: 'consent' };
  if (ALLOWED_COMMANDS.has(name)) return { tier: 'allowed' };
  return { tier: 'consent', reason: unityCommandNames.COMMAND_MESSAGES.unrecognised };
}

/**
 * The tier of a normalised `job batch`: the highest tier of its inner commands. A missing list, an entry without a
 * command name and a nested batch (in any spelling — normalising made them all `job batch`) ask first.
 * @param {Record<string, unknown>} params - The batch's normalised parameters.
 * @returns {TierDecision}
 */
function classifyBatch(params) {
  const { COMMAND_MESSAGES, BATCH_COMMAND } = unityCommandNames;
  const operations = params.operations;
  if (!Array.isArray(operations)) return { tier: 'consent', reason: COMMAND_MESSAGES.batchWithoutList };

  /** @type {TierDecision} */
  let highest = { tier: 'allowed' };
  for (const entry of operations) {
    const innerName = isPlainObject(entry) ? entry.command : undefined;
    if (typeof innerName !== 'string') return { tier: 'consent', reason: COMMAND_MESSAGES.batchEntryWithoutName };
    // A nested batch is never unwrapped: its own inner list was never normalised or tiered.
    if (innerName === BATCH_COMMAND) return { tier: 'consent', reason: COMMAND_MESSAGES.nestedBatch };
    const inner = classifyCommandName(innerName);
    if (RANK[/** @type {'allowed'} */ (inner.tier)] > RANK[/** @type {'allowed'} */ (highest.tier)]) {
      highest = inner;
    }
  }
  return highest;
}

/**
 * The tier of a `unity.command`: normalised to its 1.x name first, so a legacy name gets exactly its 1.x name's tier.
 * @param {unknown} name - The command name the model called.
 * @param {unknown} params - Its parameters.
 * @returns {TierDecision}
 */
function classifyCommand(name, params) {
  if (typeof name !== 'string') return { tier: 'consent', reason: unityCommandNames.COMMAND_MESSAGES.unrecognised };
  const normalized = unityCommandNames.normalizeUnityCommand(name, params);
  if (normalized.name === unityCommandNames.BATCH_COMMAND) return classifyBatch(normalized.params);
  return classifyCommandName(normalized.name);
}

/** @param {unknown} args @returns {TierDecision} */
function classifyCli(args) {
  if (!Array.isArray(args) || args.length === 0) {
    return { tier: 'refused', reason: 'an empty Unity CLI command' };
  }
  const [first, second] = args;
  if (hasOwn(REFUSED_CLI, first)) return { tier: 'refused', reason: REFUSED_CLI[first] };
  // Printing help changes nothing — but only after the refusal check, so ['shell','--help'] stays refused.
  if (args.some((arg) => arg === '--help' || arg === '-h')) return { tier: 'allowed' };
  if (hasOwn(ALLOWED_CLI, first)) {
    const allowed = ALLOWED_CLI[first];
    // A bare command group (['editors']) prints its help/list, so it is allowed like its read-only verbs.
    if (allowed === '*' || second === undefined || (typeof second === 'string' && allowed.includes(second))) {
      return { tier: 'allowed' };
    }
  }
  if (CONSENT_CLI.has(first)) return { tier: 'consent' };
  return { tier: 'consent' };
}

/** Why adopting a project asks first (the App Builder's `tiers.ts` carries the same reason). */
const UNREAL_ADOPT_REASON = 'adopting a project made outside the Desktop Client Bridge — asking first';
/** Why a level build that replaces an existing level asks first (D5). */
const UNREAL_OVERWRITE_LEVEL_REASON = 'replacing a level that already exists — asking first';
/** Why taking over a user-opened editor asks first (D8). */
const UNREAL_TAKEOVER_REASON = 'taking over an Unreal Editor the user opened — asking first';
/** Why opening an Unreal project by its path asks first (open-anywhere). */
const UNREAL_OPEN_PATH_REASON = 'opening an Unreal project outside its projects folder — asking first';
/** Why opening a Unity project by its path asks first (open-anywhere). */
const UNITY_OPEN_PATH_REASON = 'opening a Unity project outside its projects folder — asking first';
/** Why selecting or adopting a Blender project by its path asks first (open-anywhere). */
const BLENDER_OPEN_PATH_REASON = 'opening a Blender project outside its projects folder — asking first';
/** Why creating a project in a folder the operation names asks first, for every engine (open-anywhere). */
const CREATE_IN_FOLDER_REASON = 'creating a project in a folder you named — asking first';

/**
 * The tier of an `unreal.*` operation (T5, headless-unreal-control T2). Adopting a project the user made elsewhere,
 * opening a project by its path, creating one in a folder the operation names (open-anywhere), replacing an existing
 * level (`build_level` with `overwrite: true`, D5) and taking over a user-opened editor ask first; an editor script
 * needs Allow scripts; a call of an editor tool takes the tool's own tier (D-P4) from the access mode the editor's
 * listing gives; everything else works only inside the project the job names, so it runs straight away. Pure: nothing
 * here looks at the disk.
 * @param {BridgeOperation} op
 * @param {import('./unreal/tiers').UnrealAccessModeLookup} [lookupUnrealAccessMode] - The live listing's access modes.
 * @returns {TierDecision}
 */
function classifyUnrealOperation(op, lookupUnrealAccessMode) {
  if (op.kind === 'unreal.call') {
    const toolName = typeof op.tool === 'string' ? op.tool : '';
    const toolArguments = isPlainObject(op.arguments) ? op.arguments : undefined;
    const accessMode = lookupUnrealAccessMode && toolName ? lookupUnrealAccessMode(toolName) : undefined;
    return classifyUnrealTool({ name: toolName, accessMode, arguments: toolArguments }, lookupUnrealAccessMode);
  }
  if (op.kind === 'unreal.project') {
    if (op.action === 'adopt') return { tier: 'consent', reason: UNREAL_ADOPT_REASON };
    if (op.action === 'open' && op.path !== undefined) return { tier: 'consent', reason: UNREAL_OPEN_PATH_REASON };
    if (op.action === 'create' && op.path !== undefined) return { tier: 'consent', reason: CREATE_IN_FOLDER_REASON };
    if (op.action === 'build_level' && op.overwrite === true) return { tier: 'consent', reason: UNREAL_OVERWRITE_LEVEL_REASON };
    if (op.action === 'run_script') return { tier: 'scripts' };
  }
  if (op.kind === 'unreal.editor' && op.action === 'takeover') return { tier: 'consent', reason: UNREAL_TAKEOVER_REASON };
  if (UNREAL_KINDS.has(/** @type {string} */ (op.kind))) return { tier: 'allowed' };
  return { tier: 'consent', reason: 'unrecognised operation — asking first' };
}

/**
 * The tier of a `blender.*` operation (plan T2). A script needs Allow scripts. Setup status, install and an update of
 * the bridge's own install run straight away (official source, checksum-verified); replacing a Blender the user
 * installed, and removing, ask first. Adopting a folder the user made, selecting a project by its path and creating
 * one in a folder the operation names ask first (open-anywhere); everything else runs straight away.
 * @param {BridgeOperation} op
 * @returns {TierDecision}
 */
function classifyBlenderOperation(op) {
  switch (op.kind) {
    case 'blender.script':
      return { tier: 'scripts' };
    case 'blender.setup':
      if (op.action === 'remove' || op.replaceUserInstall === true) return { tier: 'consent' };
      return BLENDER_SETUP_ALLOWED_ACTIONS.has(/** @type {string} */ (op.action)) ? { tier: 'allowed' } : { tier: 'consent', reason: 'unrecognised operation — asking first' };
    case 'blender.project':
      return classifyBlenderProject(op);
    case 'blender.serve':
      return { tier: 'allowed' };
    default:
      return { tier: 'consent', reason: 'unrecognised operation — asking first' };
  }
}

/**
 * The tier of a `blender.project` operation: adopt asks first (with the open-anywhere reason when it names a path),
 * as does select by path and create in a named folder; list, create and select by name run straight away.
 * @param {BridgeOperation} op
 * @returns {TierDecision}
 */
function classifyBlenderProject(op) {
  const byPath = op.path !== undefined;
  if (op.action === 'create' && byPath) return { tier: 'consent', reason: CREATE_IN_FOLDER_REASON };
  if ((op.action === 'select' || op.action === 'adopt') && byPath) return { tier: 'consent', reason: BLENDER_OPEN_PATH_REASON };
  return op.action === 'adopt' ? { tier: 'consent' } : { tier: 'allowed' };
}

/**
 * The tier of a `unity.project` operation: opening a project by its path and creating one in a folder the operation
 * names ask first (open-anywhere); list, open and create by name run straight away.
 * @param {BridgeOperation} op
 * @returns {TierDecision}
 */
function classifyUnityProject(op) {
  if (op.path === undefined) return { tier: 'allowed' };
  if (op.action === 'open') return { tier: 'consent', reason: UNITY_OPEN_PATH_REASON };
  if (op.action === 'create') return { tier: 'consent', reason: CREATE_IN_FOLDER_REASON };
  return { tier: 'allowed' };
}

/**
 * @param {BridgeOperation} op
 * @param {{ lookupUnrealAccessMode?: import('./unreal/tiers').UnrealAccessModeLookup }} [context] - The helper
 *   passes the Unreal Editor's live tool listing so an `unreal.call` is classified from it.
 * @returns {TierDecision}
 */
function classifyOperation(op, context = {}) {
  if (op && typeof op.kind === 'string' && op.kind.startsWith('unreal.')) return classifyUnrealOperation(op, context.lookupUnrealAccessMode);
  if (op && typeof op.kind === 'string' && op.kind.startsWith('blender.')) return classifyBlenderOperation(op);
  switch (op && op.kind) {
    case 'unity.command':
      return classifyCommand(op.name, op.params);
    case 'unity.cli':
      return classifyCli(op.args);
    case 'unity.script':
      return { tier: 'scripts' };
    case 'unity.project':
      return classifyUnityProject(op);
    case 'unity.list':
    case 'unity.capture':
    case 'unity.editor':
    case 'devserver.start':
    case 'devserver.status':
      return { tier: 'allowed' };
    default:
      return { tier: 'consent', reason: 'unrecognised operation — asking first' };
  }
}

// ── validate.ts ─────────────────────────────────────────────────────────────────────────────────

/**
 * Parameters that name a file or folder; each must stay inside the project. `output-path` is Pipeline 1.x's (`capture
 * game_view`, `build run`, `diagnostics run_audit`); the 0.x keys stay, since a legacy call is checked as sent.
 */
const PATH_PARAMS = new Set(['output', 'folder', 'save_path', 'file', 'outputPath', 'output-path']);

/**
 * Param keys a `unity.command` may never carry (D41): they name the Unity CLI's own options, so a model
 * could otherwise turn a parameter into `--yes` or re-point `--project-path`. The helper also passes
 * every param after `--`, where the CLI stops reading options. `timeout` and `format` are NOT here: real
 * commands declare them (`script eval`, `test run`, `component get_fields`), and after `--` they reach the
 * command, never the CLI.
 */
const RESERVED_PARAM_KEYS = new Set(['yes', 'project-path', 'non-interactive', 'result-only', 'detach', 'project']);

const MAX_SOURCE_CHARS = 200_000;
const MAX_CLI_ARG_CHARS = 512;
const MAX_BLENDER_PATHS = 32;
const PARAM_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SCRIPT_ENTRY = /^[A-Za-z_][\w.]*\.[A-Za-z_]\w*$/;
/** The name of a new Unity project's folder — never a path; no trailing dot/space (Windows rewrites them). */
const PROJECT_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 _.-]{0,62}[A-Za-z0-9_-])?$/;
const PROJECT_ACTIONS = new Set(['list', 'open', 'create']);

// ── the unreal.* operations (T5) ──

/** Every Unreal operation kind (D-P2). */
const UNREAL_KINDS = new Set(['unreal.project', 'unreal.editor', 'unreal.tools', 'unreal.call', 'unreal.package', 'unreal.serve']);
/** A companion Unreal project name: a letter, then up to 19 letters or digits (an Unreal module name). */
const UNREAL_PROJECT_NAME = /^[A-Za-z][A-Za-z0-9]{0,19}$/;
const UNREAL_PROJECT_ACTIONS = new Set(['list', 'status', 'create', 'open', 'adopt', 'origins', 'build_level', 'run_script']);
const UNREAL_EDITOR_ACTIONS = new Set(['status', 'start', 'stop', 'switch', 'takeover']);
/** The windows an editor the bridge launches may open with (D6). */
const UNREAL_EDITOR_WINDOWS = new Set(['hidden', 'visible']);
/** The modes of a `build_level` scene: start the level again from empty, or keep its actors. */
const UNREAL_SCENE_MODES = new Set(['replace', 'edit']);
/** The longest `build_level` scene, in characters of JSON. */
const MAX_UNREAL_SCENE_CHARS = 200_000;
/** The shortest and longest `run_script` timeout, in seconds. */
const MIN_UNREAL_SCRIPT_TIMEOUT_S = 10;
const MAX_UNREAL_SCRIPT_TIMEOUT_S = 3600;
/** The longest project name `takeover` accepts. */
const MAX_UNREAL_TAKEOVER_NAME_CHARS = 64;
const UNREAL_SERVE_ACTIONS = new Set(['start', 'stop', 'status']);
/** An editor tool name or toolset name as the editor's listing gives it: dotted identifiers. */
const UNREAL_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const MAX_UNREAL_TOOL_NAME_CHARS = 256;
const MAX_UNREAL_ORIGINS = 16;
const MAX_UNREAL_PATH_CHARS = 1024;
/**
 * Folders a project is never created straight into, as their trailing separators are trimmed: a drive root (`/`,
 * `C:`), a network share root, the folder of every home (`/Users`, `/home`, `C:\\Users`) and one user's home itself.
 */
const ROOT_OR_HOME_FOLDERS = [
  /^$/,
  /^[A-Za-z]:$/,
  /^\\\\[^\\/]+([\\/][^\\/]+)?$/,
  /^\/root$/,
  /^(\/|[A-Za-z]:[\\/])(Users|home)$/i,
  /^(\/|[A-Za-z]:[\\/])(Users|home)[\\/][^\\/]+$/i,
];

// ── the blender.* operations (plan T2) ──

/** Every Blender operation kind. */
const BLENDER_KINDS = new Set(['blender.script', 'blender.setup', 'blender.project', 'blender.serve']);
const BLENDER_SETUP_ACTIONS = new Set(['status', 'install', 'update', 'remove']);
/** The setup actions that run straight away (an update only of the bridge's own install). */
const BLENDER_SETUP_ALLOWED_ACTIONS = new Set(['status', 'install', 'update']);
const BLENDER_PROJECT_ACTIONS = new Set(['list', 'create', 'adopt', 'select']);
const BLENDER_SERVE_ACTIONS = new Set(['start', 'stop', 'status']);

// ── the project a job runs in ──

/** The `unreal.project` actions that work inside a project; the others find, make or add one. */
const UNREAL_TARGET_ACTIONS = new Set(['status', 'origins', 'build_level', 'run_script']);
/** The engines a `blender.script` may write into: every companion can receive models. */
const SCRIPT_ENGINES = /** @type {import('./targets').CompanionEngine[]} */ (['unity', 'unreal', 'blender']);

/**
 * The engines whose projects an operation runs in, or none when it works in no project.
 * @param {BridgeOperation} op
 * @returns {import('./targets').CompanionEngine[]}
 */
function targetEnginesOf(op) {
  const kind = op && typeof op.kind === 'string' ? op.kind : '';
  if (kind === 'unity.project') return [];
  if (kind.startsWith('unity.') || kind.startsWith('devserver.')) return ['unity'];
  if (kind === 'blender.script') return SCRIPT_ENGINES;
  if (kind === 'blender.serve') return ['blender'];
  if (kind === 'unreal.project') return UNREAL_TARGET_ACTIONS.has(/** @type {string} */ (op.action)) ? ['unreal'] : [];
  if (kind === 'unreal.editor' && op.action === 'takeover') return [];
  return UNREAL_KINDS.has(kind) ? ['unreal'] : [];
}

/**
 * Whether a value can name a project: names separated by `/`, never a path. A project opened by its path keeps its
 * folder's name, so any other character is fine.
 * @param {unknown} value
 * @returns {value is string}
 */
function isProjectReference(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_REFERENCE_CHARS) return false;
  if (value.includes('\0') || value.includes('\\') || isUnsafePath(value)) return false;
  return value.split('/').every((name) => name.trim().length > 0);
}

/**
 * The model-facing sentence for a missing or wrong `target`, or null.
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateTarget(op) {
  const engines = targetEnginesOf(op);
  if (!engines.length) return null;
  const target = op.target;
  if (target === undefined && op.kind === 'unity.cli') return null;
  if (!isPlainObject(target) || typeof target.engine !== 'string' || !hasOwn(ENGINE_LABELS, target.engine)) return TARGET_MISSING;
  if (typeof target.project !== 'string' || !target.project) return TARGET_MISSING;
  const engine = /** @type {import('./targets').CompanionEngine} */ (target.engine);
  if (!engines.includes(engine)) return wrongEngineSentence(engines[0], engine);
  return isProjectReference(target.project) ? null : unknownProjectSentence(engine, target.project);
}

/**
 * Whether a value is a web origin — `http(s)://host[:port]`, nothing after it. The URL parser accepts a `*` host
 * label; a subdomain pattern is `isWebOriginPattern`'s, never an exact origin (as in the App Builder's validate.ts).
 * @param {unknown} value
 * @returns {boolean}
 */
function isWebOrigin(value) {
  if (typeof value !== 'string' || value.includes('*')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value.replace(/\/$/, '');
  } catch {
    return false;
  }
}

/**
 * Whether a value is a dotted editor tool or toolset name of a sane length.
 * @param {unknown} value
 * @returns {boolean}
 */
function isUnrealToolName(value) {
  return typeof value === 'string' && value.length <= MAX_UNREAL_TOOL_NAME_CHARS && UNREAL_TOOL_NAME.test(value);
}

/**
 * The model-facing sentence for an invalid `unreal.project`, or null.
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateUnrealProject(op) {
  if (typeof op.action !== 'string' || !UNREAL_PROJECT_ACTIONS.has(op.action)) {
    return 'unreal_project action must be list, status, create, open, adopt, origins, build_level or run_script.';
  }
  if (op.action === 'build_level') return validateUnrealScene(op.scene);
  if (op.action === 'run_script') return validateUnrealScript(op);
  const opensByPath = op.action === 'open' && op.path !== undefined;
  if (opensByPath && !isAbsoluteUproject(op.path)) return 'unreal_project open path must be the absolute path of a .uproject file.';
  if (op.action === 'open' && !opensByPath && op.name) return isProjectReference(op.name) ? null : unknownProjectSentence('unreal', op.name);
  if ((op.action === 'create' || op.action === 'open') && !opensByPath) {
    if (typeof op.name !== 'string' || !UNREAL_PROJECT_NAME.test(op.name)) {
      return `The Unreal project name "${op.name === undefined ? '' : op.name}" is not valid — start with a letter, then use at most 19 letters or digits.`;
    }
  }
  if (op.action === 'create' && op.path !== undefined && !isCreateParentPath(op.path)) return createParentSentence('unreal_project');
  if (op.action === 'adopt' && !isAbsoluteUproject(op.path)) {
    return 'unreal_project adopt needs the absolute path of an existing .uproject file.';
  }
  if (op.action === 'origins') {
    const origins = op.origins;
    const isOriginEntry = (/** @type {unknown} */ origin) => isWebOrigin(origin) || isWebOriginPattern(origin);
    if (!Array.isArray(origins) || origins.length === 0 || origins.length > MAX_UNREAL_ORIGINS || !origins.every(isOriginEntry)) {
      return `unreal_project origins needs a list of 1 to ${MAX_UNREAL_ORIGINS} web origins such as "https://example.com".`;
    }
  }
  return null;
}

/**
 * The model-facing sentence for an invalid `build_level` scene, or null. Only `level` and `mode` are checked here;
 * `build_level.py` checks the rest of the scene.
 * @param {unknown} scene
 * @returns {string|null}
 */
function validateUnrealScene(scene) {
  const level = isPlainObject(scene) ? scene.level : undefined;
  if (!isPlainObject(scene) || typeof level !== 'string' || !level.startsWith('/Game/')) {
    return 'unreal_project build_level needs a scene object whose "level" is a /Game/ path, e.g. "/Game/Maps/Lvl_Arena".';
  }
  if (scene.mode !== undefined && !UNREAL_SCENE_MODES.has(/** @type {string} */ (scene.mode))) {
    return 'unreal_project build_level scene mode must be replace or edit.';
  }
  if (JSON.stringify(scene).length > MAX_UNREAL_SCENE_CHARS) {
    return `unreal_project build_level scene must be at most ${MAX_UNREAL_SCENE_CHARS} characters of JSON.`;
  }
  return null;
}

/**
 * The model-facing sentence for an invalid `run_script`, or null: the shared script-source check, then the timeout.
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateUnrealScript(op) {
  const sourceError = checkSource(op.source);
  if (sourceError) return sourceError;
  if (op.timeoutSeconds !== undefined && !isIntegerIn(op.timeoutSeconds, MIN_UNREAL_SCRIPT_TIMEOUT_S, MAX_UNREAL_SCRIPT_TIMEOUT_S)) {
    return `The Unreal script timeoutSeconds must be a whole number between ${MIN_UNREAL_SCRIPT_TIMEOUT_S} and ${MAX_UNREAL_SCRIPT_TIMEOUT_S}.`;
  }
  return null;
}

/**
 * The model-facing sentence for an invalid `unreal.editor`, or null: its action, the window of `start` and
 * `switch` (D6), and the project `takeover` names (D7).
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateUnrealEditor(op) {
  if (typeof op.action !== 'string' || !UNREAL_EDITOR_ACTIONS.has(op.action)) {
    return 'unreal_editor action must be status, start, stop, switch or takeover.';
  }
  if (op.action === 'switch' && op.window === undefined) return 'unreal_editor switch needs window "hidden" or "visible".';
  const takesWindow = op.action === 'start' || op.action === 'switch';
  if (takesWindow && op.window !== undefined && !UNREAL_EDITOR_WINDOWS.has(/** @type {string} */ (op.window))) {
    return 'unreal_editor window must be hidden or visible.';
  }
  if (op.action !== 'takeover') return null;
  if (op.name !== undefined && !isTakeoverName(op.name)) return 'unreal_editor takeover name must be the project name the bridge status lists.';
  if (op.path !== undefined && !isAbsoluteUproject(op.path)) return 'unreal_editor takeover path must be the absolute path of a .uproject file.';
  return null;
}

/**
 * Whether a value can be a project name from the bridge status: 1 to 64 characters, with no path separator.
 * @param {unknown} name
 * @returns {boolean}
 */
function isTakeoverName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_UNREAL_TAKEOVER_NAME_CHARS && !/[\\/]/.test(name);
}

/** The start of an absolute path on any OS: `/`, `C:\`, `C:/` or `\\server`. A second `/` is an empty segment. */
const ABSOLUTE_PATH_START = /^(?:[A-Za-z]:[\\/]|\/|\\{1,2})/;
/** Path segments that lead nowhere or back up, so a path padded with them hides the folder the user approves. */
const PADDING_SEGMENTS = new Set(['', '.', '..']);

/**
 * Whether a value is an absolute path on any OS, of a sane length, with no `.`, `..` or empty segment (one trailing
 * separator is fine): the only shape of a path the App Builder may send, and only as a project's location or a parent
 * folder for create (open-anywhere). Mirrored by the App Builder's `isAbsoluteProjectPath`.
 * @param {unknown} projectPath
 * @returns {projectPath is string}
 */
function isAbsoluteProjectPath(projectPath) {
  if (typeof projectPath !== 'string' || projectPath.length > MAX_UNREAL_PATH_CHARS || projectPath.includes('\0')) return false;
  if (!ABSOLUTE_PATH_START.test(projectPath)) return false;
  const segments = projectPath.replace(ABSOLUTE_PATH_START, '').replace(/[\\/]$/, '').split(/[\\/]/);
  return !segments.some((segment) => PADDING_SEGMENTS.has(segment));
}

/**
 * Whether a folder is a drive root, a network share root, the folder of every user's home or one user's home itself —
 * a folder a new project must never be created straight into. Pure: it reads the path's shape, never the disk.
 * @param {string} folder
 * @returns {boolean}
 */
function isRootOrHomeFolder(folder) {
  const trimmed = folder.replace(/[\\/]+$/, '');
  return ROOT_OR_HOME_FOLDERS.some((pattern) => pattern.test(trimmed));
}

/**
 * Whether a value may be the parent folder a project is created in: an absolute project path that is no drive root
 * and no home folder itself.
 * @param {unknown} folder
 * @returns {boolean}
 */
function isCreateParentPath(folder) {
  return isAbsoluteProjectPath(folder) && !isRootOrHomeFolder(folder);
}

/**
 * The model-facing sentence for a create `path` that may not be a parent folder.
 * @param {string} toolName - The tool, e.g. `unreal_project`.
 * @returns {string}
 */
function createParentSentence(toolName) {
  return `${toolName} create path must be the absolute path of the folder to create the project in — not a drive root or a home folder itself.`;
}

/**
 * Whether a value is the absolute path of a `.uproject` file, on any OS, of a sane length.
 * @param {unknown} projectPath
 * @returns {boolean}
 */
function isAbsoluteUproject(projectPath) {
  return isAbsoluteProjectPath(projectPath) && projectPath.toLowerCase().endsWith('.uproject');
}

/**
 * The model-facing sentence for an invalid `unreal.*` operation, or null when it is valid.
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateUnrealOperation(op) {
  switch (op.kind) {
    case 'unreal.project':
      return validateUnrealProject(op);
    case 'unreal.editor':
      return validateUnrealEditor(op);
    case 'unreal.tools':
      return op.toolset === undefined || isUnrealToolName(op.toolset) ? null : 'unreal_tools toolset must be a toolset name from the tool listing.';
    case 'unreal.call':
      if (!isUnrealToolName(op.tool)) return 'unreal_call needs the exact name of an Unreal Editor tool — call unreal_tools to list them.';
      if (op.arguments !== undefined && !isPlainObject(op.arguments)) return 'The unreal_call arguments must be a JSON object.';
      return null;
    case 'unreal.serve':
      return typeof op.action === 'string' && UNREAL_SERVE_ACTIONS.has(op.action) ? null : 'unreal_serve action must be start, stop or status.';
    case 'unreal.package':
      if (op.release !== undefined && typeof op.release !== 'boolean') return 'unreal_package release must be true or false.';
      return op.mobile === undefined || typeof op.mobile === 'boolean' ? null : 'unreal_package mobile must be true or false.';
    default:
      return null;
  }
}

/**
 * The model-facing sentence for an invalid `blender.setup`, `blender.project` or `blender.serve`, or null.
 * (`blender.script` is validated with the other script kinds.)
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateBlenderOperation(op) {
  switch (op.kind) {
    case 'blender.setup':
      if (typeof op.action !== 'string' || !BLENDER_SETUP_ACTIONS.has(op.action)) return 'blender_setup action must be status, install, update or remove.';
      if (op.replaceUserInstall !== undefined && typeof op.replaceUserInstall !== 'boolean') return 'blender_setup replaceUserInstall must be true or false.';
      return null;
    case 'blender.project':
      if (typeof op.action !== 'string' || !BLENDER_PROJECT_ACTIONS.has(op.action)) return 'blender_project action must be list, create, adopt or select.';
      if (op.action === 'list') return null;
      if (op.action === 'create' && op.path !== undefined && !isCreateParentPath(op.path)) return createParentSentence('blender_project');
      if (op.action !== 'create' && op.path !== undefined) {
        return isAbsoluteProjectPath(op.path) ? null : `blender_project ${op.action} path must be the absolute path of a project folder.`;
      }
      if (op.action === 'select' && op.name) return isProjectReference(op.name) ? null : unknownProjectSentence('blender', op.name);
      if (typeof op.name !== 'string' || !UNREAL_PROJECT_NAME.test(op.name)) {
        return `The Blender project name "${op.name === undefined ? '' : op.name}" is not valid — start with a letter, then use at most 19 letters or digits.`;
      }
      return null;
    case 'blender.serve':
      return typeof op.action === 'string' && BLENDER_SERVE_ACTIONS.has(op.action) ? null : 'blender_serve action must be start, stop or status.';
    default:
      return null;
  }
}

/** @param {unknown} name @returns {boolean} */
function isValidProjectName(name) {
  return typeof name === 'string' && PROJECT_NAME.test(name) && !name.includes('..');
}

/**
 * true for '/x', '\\x', '~/x', 'C:\\x', 'C:/x', or any value with a '..' path segment.
 * @param {string} value
 * @returns {boolean}
 */
function isUnsafePath(value) {
  if (value.startsWith('/') || value.startsWith('\\') || value.startsWith('~')) return true;
  // A drive root or a drive path ('C:', 'C:/x', 'C:\\x') — never any 'x:' prefix ('t:Texture' is a search).
  if (/^[A-Za-z]:([\\/]|$)/.test(value)) return true;
  return value.split(/[\\/]/).some((segment) => segment === '..');
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** @param {unknown} value @param {number} min @param {number} max */
function isIntegerIn(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** @param {unknown} source @returns {string|null} */
function checkSource(source) {
  if (typeof source !== 'string' || source.length === 0) {
    return 'The script source is empty — pass the full script text.';
  }
  if (source.length > MAX_SOURCE_CHARS) {
    return `The script source is ${source.length} characters; the limit is ${MAX_SOURCE_CHARS}.`;
  }
  return null;
}

/** @param {string} label @param {unknown} list @returns {string|null} */
function checkPathList(label, list) {
  if (!Array.isArray(list) || list.length > MAX_BLENDER_PATHS || list.some((item) => typeof item !== 'string')) {
    return `${label} must be a list of at most ${MAX_BLENDER_PATHS} project-relative paths.`;
  }
  const unsafe = list.find(isUnsafePath);
  if (unsafe !== undefined) {
    return `${label} contains "${unsafe}" — use a project-relative path (no leading /, \\, ~, drive letter or "..").`;
  }
  return null;
}

/**
 * null when valid, else a sentence for the model.
 * @param {BridgeOperation} op
 * @returns {string|null}
 */
function validateOperation(op) {
  const targetError = validateTarget(op);
  if (targetError) return targetError;
  if (op && UNREAL_KINDS.has(/** @type {string} */ (op.kind))) return validateUnrealOperation(op);
  if (op && op.kind !== 'blender.script' && BLENDER_KINDS.has(/** @type {string} */ (op.kind))) return validateBlenderOperation(op);
  switch (op && op.kind) {
    case 'unity.command': {
      // A 1.x grouped name (`editor.playmode start`) or a 0.x flat name; odd spacing or a smuggled option is refused.
      if (!unityCommandNames.isUnityCommandName(op.name)) return unityCommandNames.COMMAND_MESSAGES.invalidName;
      if (!isPlainObject(op.params)) return 'The command params must be a JSON object.';
      for (const [key, value] of Object.entries(op.params)) {
        if (!PARAM_KEY.test(key)) {
          return `The command parameter name "${key}" is not valid — use the parameter names unity_list_commands shows.`;
        }
        if (RESERVED_PARAM_KEYS.has(key)) {
          return `The command parameter "${key}" is not allowed — it is reserved for the Desktop Client Bridge itself.`;
        }
        if (PATH_PARAMS.has(key) && typeof value === 'string' && isUnsafePath(value)) {
          return `The "${key}" path "${value}" is not allowed — use a Unity-project-relative path (for scratch output, .bridge/out/…).`;
        }
      }
      return null;
    }

    case 'unity.cli': {
      if (!Array.isArray(op.args)) return 'The Unity CLI arguments must be a list of strings.';
      for (const arg of op.args) {
        if (typeof arg !== 'string' || arg.length > MAX_CLI_ARG_CHARS) {
          return `Every Unity CLI argument must be a string of at most ${MAX_CLI_ARG_CHARS} characters.`;
        }
        if (arg.includes('\0')) return 'A Unity CLI argument may not contain a NUL character.';
        if (isUnsafePath(arg)) {
          return `The Unity CLI argument "${arg}" is not allowed — use a Unity-project-relative path.`;
        }
      }
      return null;
    }

    case 'unity.script': {
      const sourceError = checkSource(op.source);
      if (sourceError) return sourceError;
      if (typeof op.entry !== 'string' || !SCRIPT_ENTRY.test(op.entry)) {
        return 'The script entry must be a static method written as Class.Method (for example "BridgeScript.Run").';
      }
      return null;
    }

    case 'unity.capture': {
      if (!isIntegerIn(op.width, 64, BRIDGE_MAX_CAPTURE_PX) || !isIntegerIn(op.height, 64, BRIDGE_MAX_CAPTURE_PX)) {
        return `The capture width and height must be whole numbers between 64 and ${BRIDGE_MAX_CAPTURE_PX}.`;
      }
      return null;
    }

    case 'blender.script': {
      const sourceError = checkSource(op.source);
      if (sourceError) return sourceError;
      const inputsError = checkPathList('inputs', op.inputs);
      if (inputsError) return inputsError;
      const outputsError = checkPathList('outputs', op.outputs);
      if (outputsError) return outputsError;
      if (!isIntegerIn(op.timeoutSeconds, 10, 3600)) {
        return 'The Blender timeoutSeconds must be a whole number between 10 and 3600.';
      }
      return null;
    }

    case 'unity.project': {
      if (typeof op.action !== 'string' || !PROJECT_ACTIONS.has(op.action)) return 'unity_project action must be list, open or create.';
      if (op.action === 'list') return null;
      if (op.action === 'open' && op.path !== undefined) {
        return isAbsoluteProjectPath(op.path) ? null : 'unity_project open path must be the absolute path of a Unity project folder.';
      }
      if (op.action === 'create' && op.path !== undefined && !isCreateParentPath(op.path)) return createParentSentence('unity_project');
      if (op.name === undefined || op.name === null || op.name === '') return `unity_project needs a project name for ${op.action}.`;
      if (op.action === 'open') return isProjectReference(op.name) ? null : unknownProjectSentence('unity', op.name);
      if (!isValidProjectName(op.name)) {
        return `The Unity project name "${op.name}" is not valid — use letters, numbers, spaces, dots, dashes or underscores.`;
      }
      if (op.babylonToolkit !== undefined && typeof op.babylonToolkit !== 'boolean') return 'babylonToolkit must be true or false.';
      return null;
    }

    case 'devserver.start': {
      if (op.port !== undefined && !isIntegerIn(op.port, 1025, 65535)) {
        return 'The dev server port must be a whole number between 1025 and 65535.';
      }
      return null;
    }

    default:
      return null;
  }
}

// ── pricing.ts (the long-operation half only: it sets the helper's timeouts, D41) ────────────────

/** Pipeline 1.x commands that may run for minutes (exports, bakes, scripts, test runs): the helper's long timeout. */
const LONG_COMMANDS = new Set(unityCommandNames.LONG_COMMAND_NAMES);
const LONG_CLI = new Set(['test', 'build', 'recompile']);
/** The `unreal.project` actions that run an engine process or a build. */
const LONG_UNREAL_PROJECT_ACTIONS = new Set(['create', 'adopt', 'build_level', 'run_script']);
/** The `unreal.editor` actions that open, restart or wait for an editor. */
const LONG_UNREAL_EDITOR_ACTIONS = new Set(['start', 'switch', 'takeover']);

/**
 * Whether a `unity.command` may run for minutes: normalised to its 1.x name first; a `job batch` is long when any
 * inner command is.
 * @param {unknown} name - The command name the model called.
 * @param {unknown} params - Its parameters.
 * @returns {boolean}
 */
function isLongCommand(name, params) {
  if (typeof name !== 'string') return false;
  const normalized = unityCommandNames.normalizeUnityCommand(name, params);
  if (LONG_COMMANDS.has(normalized.name)) return true;
  const operations = normalized.params.operations;
  if (normalized.name !== unityCommandNames.BATCH_COMMAND || !Array.isArray(operations)) return false;
  return operations.some((entry) => isPlainObject(entry) && LONG_COMMANDS.has(/** @type {string} */ (entry.command)));
}

/**
 * Whether an operation may run for minutes, so the helper gives it its long timeout.
 * @param {BridgeOperation} op
 * @returns {boolean}
 */
function isLongOperation(op) {
  if (op.kind === 'unity.command') return isLongCommand(op.name, op.params);
  if (op.kind === 'unity.cli') return Array.isArray(op.args) && LONG_CLI.has(op.args[0]);
  if (op.kind === 'unity.project') return op.action === 'create' || op.action === 'open';
  if (op.kind === 'blender.script') return typeof op.timeoutSeconds === 'number' && op.timeoutSeconds > 120;
  if (op.kind === 'blender.setup') return op.action === 'install' || op.action === 'update';
  if (op.kind === 'unreal.project') return LONG_UNREAL_PROJECT_ACTIONS.has(/** @type {string} */ (op.action));
  if (op.kind === 'unreal.package') return true;
  if (op.kind === 'unreal.editor') return LONG_UNREAL_EDITOR_ACTIONS.has(/** @type {string} */ (op.action));
  return false;
}

module.exports = {
  SCRIPT_COMMANDS,
  CONSENT_COMMANDS,
  ALLOWED_COMMANDS,
  REFUSED_CLI,
  ALLOWED_CLI,
  CONSENT_CLI,
  PATH_PARAMS,
  RESERVED_PARAM_KEYS,
  LONG_COMMANDS,
  LONG_CLI,
  PROJECT_NAME,
  UNREAL_KINDS,
  UNREAL_PROJECT_NAME,
  BLENDER_KINDS,
  isValidProjectName,
  isProjectReference,
  targetEnginesOf,
  isAbsoluteProjectPath,
  isCreateParentPath,
  classifyOperation,
  isUnsafePath,
  validateOperation,
  isLongOperation,
  capText,
};
