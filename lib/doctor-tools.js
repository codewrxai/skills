'use strict';

/**
 * What `codewrx doctor` says about the three tools games are made with — Unity, Unreal Engine and Blender: what is on
 * this computer, whether the App Builder can use it, and the one next step when it cannot. codewrx installs Blender;
 * Unity and Unreal Engine are installed from their makers. Informational: a missing tool never fails the doctor.
 */

const { MIN_BLENDER_VERSION } = require('./bridge/blender/discover');
const { unityEditorText, webBuildProblem } = require('./bridge/unity/editors');
const { MIN_UNREAL_VERSION, WASM_MISSING_WARNING, shortVersion } = require('./bridge/unreal/discover');

const UNITY_CLI_INSTALL =
  process.platform === 'win32'
    ? "$env:UNITY_CLI_CHANNEL='beta'; irm https://unity.com/install.ps1 | iex"
    : 'curl -fsSL https://unity.com/install.sh | UNITY_CLI_CHANNEL=beta bash';

/**
 * @typedef {{
 *   unityCli: boolean,
 *   unityCliVersion: string|null,
 *   unityEditors: import('./bridge/unity/editors').UnityEditor[]|null,
 *   unrealEngines: import('./bridge/unreal/discover').UnrealEngineInfo[]|null,
 *   blender: import('./bridge/blender/discover').BlenderInstall|null,
 *   failedChecks: string[],
 * }} ToolReport
 *   `failedChecks` names the checks that crashed (`unity`, `unreal`, `blender`): unknown, never "not installed".
 */

const COULD_NOT_CHECK = 'could not be checked';

/** @param {ToolReport} report @returns {string[]} The status, then any next steps. */
function unityText({ unityCli, unityCliVersion, unityEditors, failedChecks }) {
  if (failedChecks.includes('unity')) return [COULD_NOT_CHECK];
  if (!unityCli) return ["command-line tool not found — the App Builder needs it to use Unity", `Install it: ${UNITY_CLI_INSTALL}`];
  const tool = `command-line tool ${unityCliVersion}`;
  if (!unityEditors) return [`${tool}; its editors ${COULD_NOT_CHECK}`];
  if (!unityEditors.length) return [`${tool}; no editor installed`, 'Install one from the Unity Hub: Installs → Install Editor, with Web Build Support'];
  const lines = [`${tool}; editors: ${unityEditors.map(unityEditorText).join(', ')}`];
  const problems = unityEditors.map(webBuildProblem);
  // One editor that builds for the web is enough: new web games are made with it.
  if (problems.every(Boolean)) lines.push(/** @type {string} */ (problems[0]));
  return lines;
}

/** @param {ToolReport} report @returns {string[]} */
function unrealText({ unrealEngines, failedChecks }) {
  if (failedChecks.includes('unreal') || !unrealEngines) return [COULD_NOT_CHECK];
  if (!unrealEngines.length) return [`not found — install Unreal Engine ${MIN_UNREAL_VERSION} or newer from the Epic Games Launcher`];
  return unrealEngines.flatMap((engine) => {
    if (!engine.usable) return [`${engine.version} at ${engine.root} (not usable)`, String(engine.reason)];
    const status = `${engine.version} at ${engine.root} (usable${engine.hasWasmPlatform ? ', web builds' : ', no web builds'})`;
    return engine.hasWasmPlatform ? [status] : [status, WASM_MISSING_WARNING(shortVersion(engine.version))];
  });
}

/** @param {ToolReport} report @returns {string[]} */
function blenderText({ blender, failedChecks }) {
  if (failedChecks.includes('blender')) return [COULD_NOT_CHECK];
  if (!blender) return [`not found — run codewrx blender install (${MIN_BLENDER_VERSION} or newer)`];
  const owner = blender.managed ? 'installed by codewrx' : 'your own install';
  if (!blender.usable) return [`${blender.version} at ${blender.path} (not usable — ${blender.reason})`, 'Run codewrx blender install'];
  return [`${blender.version} at ${blender.path} (usable, ${owner})`];
}

/**
 * The doctor's lines for the three tools.
 * @param {ToolReport} report
 * @returns {string[]}
 */
function toolLines(report) {
  return [
    ['unity', unityText(report)],
    ['unreal', unrealText(report)],
    ['blender', blenderText(report)],
  ].flatMap(([tool, texts]) =>
    /** @type {string[]} */ (texts).map((text, index) => `  ${(index ? '' : String(tool)).padEnd(8)}${index ? '→ ' : ''}${text}`)
  );
}

module.exports = { toolLines };
