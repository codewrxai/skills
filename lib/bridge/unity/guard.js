'use strict';

/**
 * The helper's own wall (D3, D14, D15, D20, D39): tiers, paths, the toolkit version floor and the
 * unsaved-work guard. Enforced whatever the App Builder sent.
 */

const fs = require('fs');
const path = require('path');
const { classifyOperation, validateOperation, isUnsafePath } = require('../policy');
const { BRIDGE_TOOLKIT_MIN_VERSION } = require('../protocol');
const { UNITY_COMMANDS, commandArgv, readEnvelope, resultOf } = require('./cli-contract');
const { isToolkitCommand } = require('./toolkit-form');

/**
 * D58: a model-supplied script is refused when the computer's Allow scripts switch is off (the dispatch
 * says `allowScripts: false`) OR the helper runs with --no-scripts — one sentence for each, because the
 * user fixes them in different places. When both are true the --no-scripts sentence wins: turning the
 * switch on would not help while this computer refuses scripts itself.
 */
const SCRIPTS_OFF =
  'Scripts are off for this computer — the user can turn on Allow scripts in the Desktop Client Bridge dialog (the cube icon in the App Builder).';
const SCRIPTS_DISABLED_LOCALLY =
  'Scripts are disabled on this computer (--no-scripts) — the Allow scripts switch has no effect; the user must re-run the install command from the Desktop Client Bridge dialog without --no-scripts.';
const CONSENT_MISSING = 'consent was not granted';
/** How an unsaved scene that was never saved to a file (no path, no name) is named in the D39 refusal. */
const UNTITLED_SCENE = 'Untitled';
/**
 * Why the D39 check could not run when the CLI (1.4.0) answered that the Editor cannot take a command now: exit 17
 * busy, exit 18 waiting on a person.
 * @type {Readonly<Record<string, string>>}
 */
const UNCHECKABLE_REASONS = Object.freeze({
  'editor-busy': 'the Editor is busy',
  'awaiting-input': 'a dialog in Unity is waiting on the user',
});

/**
 * Numeric major.minor.patch compare; pre-release suffixes are ignored.
 * @param {string} a @param {string} b @returns {number} <0, 0, >0
 */
function compareVersions(a, b) {
  const parse = (/** @type {string} */ v) =>
    String(v)
      .split(/[.\-+]/)
      .slice(0, 3)
      .map((n) => parseInt(n, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The name of the Babylon Toolkit command an operation runs, if any: a `unity.command` named `bt <name>` or
 * `bt_<name>`, or the dev-server start and status.
 * @param {import('../protocol').BridgeOperation} op
 * @returns {string|undefined}
 */
function toolkitCommandOf(op) {
  if (op.kind === 'unity.command' && isToolkitCommand(op.name)) return /** @type {string} */ (op.name);
  if (op.kind === 'devserver.start') return UNITY_COMMANDS.toolkitDevServerStart;
  if (op.kind === 'devserver.status') return UNITY_COMMANDS.toolkitDevServerStatus;
  return undefined;
}

/**
 * @param {import('../protocol').BridgeDispatch} dispatch
 * @param {{ toolkitVersion?: string }} project
 * @param {{ noScripts?: boolean, lookupUnrealAccessMode?: import('../unreal/tiers').UnrealAccessModeLookup }} [opts]
 *   `lookupUnrealAccessMode` gives the Unreal Editor's live listing, so an `unreal.call` is tiered from it (D-P3).
 * @returns {{ ok: true, tier: string } | { ok: false, reason: string }}
 */
function helperTier(dispatch, project, { noScripts = false, lookupUnrealAccessMode } = {}) {
  const op = dispatch && dispatch.op;
  if (!op || typeof op !== 'object') return { ok: false, reason: 'The job carried no operation.' };

  const invalid = validateOperation(op);
  if (invalid) return { ok: false, reason: invalid };

  const decision = classifyOperation(op, { lookupUnrealAccessMode });
  if (decision.tier === 'refused') {
    return { ok: false, reason: `Refused on this computer: ${decision.reason || 'not available through the Desktop Client Bridge'}.` };
  }
  if (decision.tier === 'scripts' && noScripts) return { ok: false, reason: SCRIPTS_DISABLED_LOCALLY };
  if (decision.tier === 'scripts' && dispatch.allowScripts !== true) return { ok: false, reason: SCRIPTS_OFF };
  if (decision.tier === 'consent' && !dispatch.consentGranted) return { ok: false, reason: CONSENT_MISSING };

  const bt = toolkitCommandOf(op);
  const v = project && project.toolkitVersion;
  if (bt && v && compareVersions(v, BRIDGE_TOOLKIT_MIN_VERSION) < 0) {
    return {
      ok: false,
      reason: `Babylon Toolkit ${v} is older than ${BRIDGE_TOOLKIT_MIN_VERSION}, which the \`bt\` commands need. Upgrade the com.babylontoolkit.editor package.`,
    };
  }
  return { ok: true, tier: decision.tier };
}

/**
 * A Unity-project-relative path resolved under `root`, or null when it would escape it (D20).
 * Any `X:` prefix is refused too: a Windows drive-relative `C:x` resolves outside the project.
 * @param {string} root
 * @param {unknown} rel
 * @returns {string|null}
 */
function resolveProjectPath(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0')) return null;
  if (isUnsafePath(rel) || /^[A-Za-z]:/.test(rel)) return null;
  const base = path.resolve(root);
  const abs = path.resolve(base, rel);
  if (abs !== base && !abs.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return null;
  return abs;
}

/** The helper's scratch folders under `<project>/.bridge/`. */
const SCRATCH_DIRS = ['out', 'scripts', 'blender', 'unreal'];

/**
 * After a job's clean-up: removes `.bridge/out`, `.bridge/scripts`, `.bridge/blender` and `.bridge/unreal` when they are
 * EMPTY, then `.bridge` itself when that leaves it empty. `rmdir` (never a recursive delete) is the
 * guarantee: the OS refuses a folder with anything in it, so a capture the model kept, a file the user
 * put there, or a symlink is never touched. Best effort — a failure never affects the job.
 * @param {string} root the Unity project root
 */
function pruneEmptyScratchDirs(root) {
  const bridge = path.join(root, '.bridge');
  for (const dir of [...SCRATCH_DIRS.map((name) => path.join(bridge, name)), bridge]) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // not empty, not there, or not a folder — leave it
    }
  }
}

/**
 * @param {unknown} node
 * @param {string[]} found
 * @param {number} depth
 */
function walkDirty(node, found, depth) {
  if (depth > 12 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkDirty(item, found, depth + 1);
    return;
  }
  const o = /** @type {Record<string, unknown>} */ (node);
  if (o.dirty === true || o.isDirty === true) {
    const label = (typeof o.path === 'string' && o.path) || (typeof o.name === 'string' && o.name) || UNTITLED_SCENE;
    if (label && !found.includes(label)) found.push(label);
  }
  for (const value of Object.values(o)) walkDirty(value, found, depth + 1);
}

/**
 * The helper's own read-only C# for the D39 check: the open Prefab Stage's asset path when it has unsaved edits, else
 * ''. No Pipeline 1.1.0 command reports a Prefab Stage (`scene list_open` lists the main stage's scenes only), so this
 * is the same check Unity CLI 1.4.0's `unity close` runs before it closes the Editor.
 */
const PREFAB_STAGE_PROBE_CS =
  'var stage = UnityEditor.SceneManagement.PrefabStageUtility.GetCurrentPrefabStage(); return stage != null && stage.scene.isDirty ? stage.assetPath : "";';
/** How the D39 refusal names a prefab whose Prefab Stage holds unsaved edits. */
const PREFAB_STAGE_LABEL = '(open in Prefab Stage)';

/**
 * Runs one of the guard's own Unity CLI calls and reads its outcome, or the reason it could not be read.
 * @param {(args: string[]) => Promise<import('./run').RunResult>} runUnity
 * @param {string[]} args - The complete CLI arguments.
 * @param {string} unreadable - The reason when Unity failed without a message.
 * @returns {Promise<{ outcome: import('./cli-contract').CliOutcome } | { error: string }>}
 */
async function guardCall(runUnity, args, unreadable) {
  let res;
  try {
    res = await runUnity(args);
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
  if (res.timedOut) return { error: 'Unity did not answer in time' };
  const env = readEnvelope(res);
  if (!env) {
    const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).pop();
    return { error: detail || `exit code ${res.code}` };
  }
  if (env.success !== true) {
    const uncheckable = env.failure ? UNCHECKABLE_REASONS[env.failure] : undefined;
    if (uncheckable) return { error: uncheckable };
    const first = env.errors[0];
    return { error: (first && first.message) || unreadable };
  }
  return { outcome: env };
}

/**
 * D39: which open scenes have unsaved changes. `runUnity(args)` runs the Unity CLI for THIS project
 * (it adds nothing — the args are complete).
 * @param {(args: string[]) => Promise<import('./run').RunResult>} runUnity
 * @param {string} projectRoot
 * @returns {Promise<{ names: string[] } | { error: string }>}
 */
async function dirtyScenes(runUnity, projectRoot) {
  const call = await guardCall(
    runUnity,
    ['command', ...commandArgv(UNITY_COMMANDS.listOpenScenes), '--project-path', projectRoot, '--format', 'json', '--non-interactive'],
    'Unity could not list the open scenes'
  );
  if ('error' in call) return call;
  /** @type {string[]} */
  const names = [];
  walkDirty(resultOf(call.outcome), names, 0);
  return { names };
}

/**
 * D39: the open Prefab Stage's unsaved edits, read with the helper's own read-only `script eval` (never shown to the
 * model, so it needs no Allow scripts).
 * @param {(args: string[]) => Promise<import('./run').RunResult>} runUnity
 * @param {string} projectRoot
 * @returns {Promise<{ assetPath: string } | { clean: true } | { error: string }>} `clean` when no Prefab Stage is open
 *   or it has no unsaved edits.
 */
async function unsavedPrefabStage(runUnity, projectRoot) {
  const call = await guardCall(
    runUnity,
    [
      'command',
      ...commandArgv(UNITY_COMMANDS.evaluate),
      '--project-path',
      projectRoot,
      '--format',
      'json',
      '--non-interactive',
      '--',
      '--code',
      PREFAB_STAGE_PROBE_CS,
    ],
    'Unity could not check the Prefab Stage'
  );
  if ('error' in call) return call;
  const printed = resultOf(call.outcome);
  // An older CLI's envelope nests the Pipeline's own `{ result }`.
  const assetPath = printed && typeof printed === 'object' ? printed.result : printed;
  return typeof assetPath === 'string' && assetPath ? { assetPath } : { clean: true };
}

/**
 * The unsaved work a close or an export would lose: the open scenes with unsaved changes (D39), and the open Prefab
 * Stage when it has unsaved edits. A scene check that fails is the error; a Prefab Stage check that fails counts as
 * clean, so it never blocks on its own (D3).
 * @param {(args: string[]) => Promise<import('./run').RunResult>} runUnity
 * @param {string} projectRoot
 * @returns {Promise<UnsavedWork | { error: string }>}
 */
async function unsavedWork(runUnity, projectRoot) {
  const scenes = await dirtyScenes(runUnity, projectRoot);
  if ('error' in scenes) return scenes;
  const stage = await unsavedPrefabStage(runUnity, projectRoot);
  return { names: scenes.names, prefabPaths: 'assetPath' in stage ? [stage.assetPath] : [] };
}

/**
 * Unsaved work by kind: scenes by path or name, and prefabs open in a Prefab Stage by asset path.
 * @typedef {{ names: string[], prefabPaths?: string[] }} UnsavedWork
 */

/**
 * What the D39 refusal tells the model to do about the unsaved items: `editor save_all` saves scenes, and no Pipeline
 * 1.1.0 command saves an open Prefab Stage (`prefab save_contents` saves a prefab it loads itself), so a prefab is the
 * user's to save.
 * @param {boolean} hasScenes @param {boolean} hasPrefabs
 * @returns {string}
 */
function saveAdvice(hasScenes, hasPrefabs) {
  const saveScenes = `with unity_command ${UNITY_COMMANDS.saveAll} if they are yours, or ask the user`;
  if (!hasPrefabs) return `Save them ${saveScenes}.`;
  if (!hasScenes) return 'No Unity command saves a Prefab Stage, so ask the user to save the prefab in Unity.';
  return `Save the scenes ${saveScenes}; no Unity command saves a Prefab Stage, so ask the user to save the prefab in Unity.`;
}

/**
 * The D39 refusal sentence, or null when nothing is unsaved.
 * @param {UnsavedWork | { error: string }} state
 * @returns {string|null}
 */
function unsavedWorkReason(state) {
  if ('error' in state) {
    return `Could not check Unity for unsaved changes (${state.error}). Save them with unity_command ${UNITY_COMMANDS.saveAll} if they are yours, or ask the user.`;
  }
  const prefabPaths = state.prefabPaths || [];
  const items = [...state.names, ...prefabPaths.map((assetPath) => `${assetPath} ${PREFAB_STAGE_LABEL}`)];
  if (!items.length) return null;
  return `Unity has unsaved changes in ${items.join(', ')}. ${saveAdvice(state.names.length > 0, prefabPaths.length > 0)}`;
}

module.exports = {
  helperTier,
  resolveProjectPath,
  pruneEmptyScratchDirs,
  SCRATCH_DIRS,
  dirtyScenes,
  unsavedPrefabStage,
  unsavedWork,
  unsavedWorkReason,
  compareVersions,
  toolkitCommandOf,
  SCRIPTS_OFF,
  SCRIPTS_DISABLED_LOCALLY,
  CONSENT_MISSING,
};
