'use strict';

/**
 * Desktop Client Bridge wire protocol.
 *
 * Port of the App Builder's `app/lib/bridge/protocol.ts` — keep the constants identical (D3).
 * The types live there as TypeScript; here they are described in JSDoc only.
 */

const BRIDGE_POLL_HOLD_MS = 25_000;
const BRIDGE_PRESENCE_MS = 45_000;
const BRIDGE_PICKUP_TIMEOUT_MS = 30_000;
const BRIDGE_SYNC_WAIT_MS = 60_000;
const BRIDGE_JOB_WAIT_MAX_S = 90;
const BRIDGE_CONSENT_TIMEOUT_MS = 120_000;
const BRIDGE_JOB_RETENTION_MS = 600_000;
const BRIDGE_LAST_SEEN_WRITE_MS = 60_000;
const BRIDGE_MAX_RESULT_CHARS = 20_000;
const BRIDGE_MAX_IMAGE_BASE64 = 400_000;
const BRIDGE_MAX_CAPTURE_PX = 1024;
const BRIDGE_TOOLKIT_MIN_VERSION = '9.25.1';
/**
 * Version 3 added the Unreal hello fields and the `unreal.*` operations (plan D-P12). Version 4 adds headless level
 * builds and editor scripts (`unreal.project` `build_level` / `run_script`), the editor `window`, `switch` and
 * `takeover`, and the open-editor hello fields (headless-unreal-control D10). Version 5 makes every operation that works
 * inside a project name it (`target`), and reports servers and editors on the project they belong to. Version 6 speaks
 * the Unity Pipeline 1.1 command names (`group verb`, the toolkit's `bt <name>`) and maps 0.x names onto them. The App
 * Builder accepts no older helper.
 */
const BRIDGE_PROTOCOL_VERSION = 6;

/**
 * @typedef {{ engine: 'unity'|'unreal'|'blender', project: string }} BridgeTarget
 *   (the project a job runs in: its name, or `<folder>/<name>` when two projects of the engine share a name — never a
 *   path; `targets.js` resolves it)
 * @typedef {{ key: string, name: string, folder?: string, productGuid?: string, unityVersion?: string, toolkitVersion?: string, pipelineVersion?: string, devServer?: BridgeDevServerInfo }} BridgeUnityProject
 *   (every project: `folder` only when another project of the engine has the same name. Its servers and editor are
 *   there only once a job has used the project since the helper started)
 * @typedef {{ running: boolean, origin?: string, root?: string, project?: string, listen?: 'loopback'|'all', scenes?: string[] }} BridgeDevServerInfo
 * @typedef {import('./unreal/discover').UnrealEngineInfo} BridgeUnrealEngine
 * @typedef {{ name: string, folder?: string, engineAssociation?: string, editor?: BridgeUnrealEditor, serve?: BridgeUnrealServe }} BridgeUnrealProject
 *   (a companion project — its name only, never its local path)
 * @typedef {'hidden'|'visible'} UnrealEditorWindow
 *   (the window an editor the bridge launches opens with; `start` without one means `hidden`, D6)
 * @typedef {{ state: 'starting'|'ready'|'busy'|'stopped', port?: number, sessionId?: string, window?: UnrealEditorWindow }} BridgeUnrealEditor
 *   (`sessionId` is the editor's MCP session; a new one tells the App Builder to forget its tool catalog, D-P3)
 * @typedef {{ name: string, companion: boolean, servesMcp: boolean, openedBy: 'bridge'|'user', headless: boolean }} BridgeUnrealOpenEditor
 *   (one Unreal project open in an engine process on this computer, as the hello reports it — never a path, D7)
 * @typedef {{ level: string, mode?: 'replace'|'edit', [key: string]: unknown }} UnrealSceneFile
 *   (the documented `build_level.py` scene file; only `level` and `mode` are checked by the bridge, the tool checks
 *   the rest)
 * @typedef {{ kind: 'unreal.project', action: 'build_level', scene: UnrealSceneFile, overwrite?: boolean }} UnrealBuildLevelOperation
 *   (a level built from a scene object in a windowless engine process — no editor window, no GPU)
 * @typedef {{ kind: 'unreal.project', action: 'run_script', source: string, timeoutSeconds?: number }} UnrealRunScriptOperation
 *   (an editor Python script run in a windowless engine process; `timeoutSeconds` 10–3600, default 600)
 * @typedef {{ kind: 'unreal.editor', action: 'status'|'stop' }
 *   | { kind: 'unreal.editor', action: 'start', window?: UnrealEditorWindow }
 *   | { kind: 'unreal.editor', action: 'switch', window: UnrealEditorWindow }
 *   | { kind: 'unreal.editor', action: 'takeover', name?: string, path?: string }} UnrealEditorOperation
 *   (`start` without a window opens the hidden editor, D6)
 * @typedef {{ running: boolean, origin?: string }} BridgeUnrealServe
 * @typedef {{ version: string, usable: boolean, managed: boolean, reason?: string }} BridgeBlender
 *   (the Blender the helper uses — never its path; `reason` says why it is not usable, plan T2)
 * @typedef {{ name: string, folder?: string, serve?: BridgeBlenderServe }} BridgeBlenderProject
 *   (a companion project — its name only)
 * @typedef {{ port: number }} BridgeBlenderServe
 *   (the loopback port serving the project's `export/` at `http://localhost:<port>/`)
 * @typedef {{
 *   protocol: number,
 *   helperVersion: string,
 *   os: 'darwin'|'win32'|'linux',
 *   unityCli?: { path: string, version: string },
 *   unityEditors?: import('./unity/editors').UnityEditor[],
 *   blender?: BridgeBlender,
 *   projectsDir: string,
 *   unityProjects: BridgeUnityProject[],
 *   scriptsDisabledLocally: boolean,
 *   unrealEngines: BridgeUnrealEngine[],
 *   unrealProjects: BridgeUnrealProject[],
 *   unrealOpenEditors?: BridgeUnrealOpenEditor[],
 *   unrealHiddenEditor?: boolean,
 *   unrealPackageOptions?: boolean,
 *   blenderProjects?: BridgeBlenderProject[],
 * }} BridgeHello
 *   (`unityEditors` is every installed Unity Editor, newest first, and whether it can build for the web; absent when
 *   Unity's tool could not list them, `[]` when there is none. `projectsDir` is the BASENAME of the Unity projects folder — a full local path never leaves this computer.)
 * @typedef {{ kind: string, target?: BridgeTarget, [key: string]: unknown }} BridgeOperation
 *   (`target` is required on every operation that works inside a project and optional on `unity.cli`; see
 *   `targetEnginesOf` in `policy.js`. Includes
 *   `{ kind: 'unity.project', action: 'list'|'open'|'create', name?: string, path?: string, babylonToolkit?: boolean }`,
 *   D54 (`babylonToolkit` is read by create only: `false` makes a plain Unity project), and the `unreal.*` kinds:
 *   `unreal.project { action: 'list'|'status'|'create'|'open'|'adopt'|'origins', name?, path?, origins? }`,
 *   `UnrealBuildLevelOperation`, `UnrealRunScriptOperation`, `UnrealEditorOperation`, `unreal.tools { toolset? }`,
 *   `unreal.call { tool, arguments }`,
 *   `unreal.package { release?: boolean, mobile?: boolean }` (release: a Shipping build; mobile: Shipping with phone textures too) and `unreal.serve { action: 'start'|'stop'|'status' }`, D-P2; and the `blender.*` kinds:
 *   `blender.script { source, inputs[], outputs[], timeoutSeconds }`,
 *   `blender.setup { action: 'status'|'install'|'update'|'remove', replaceUserInstall?: boolean }`,
 *   `blender.project { action: 'list'|'create'|'adopt'|'select', name?, path? }` and
 *   `blender.serve { action: 'start'|'stop'|'status' }`, plan T2)
 * @typedef {{ jobId: string, op: BridgeOperation, allowScripts: boolean, consentGranted: boolean }} BridgeDispatch
 * @typedef {{ jobId: string, cancel: true }} BridgeCancel
 * @typedef {{ jobs: BridgeDispatch[], cancels: BridgeCancel[] }} BridgePollResponse
 * @typedef {{ ok: boolean, text: string, project?: string, image?: { base64: string, mimeType: string }, exitCode?: number }} BridgeResultPayload
 *   (`project` is the name to use from then on, after a create, open, adopt, select or takeover)
 *   (`mimeType` is `image/png` for Unity captures; an Unreal Editor tool may return `image/jpeg` too)
 * @typedef {{ jobId: string, type: 'started' }
 *   | { jobId: string, type: 'progress', line: string }
 *   | { jobId: string, type: 'final', result: BridgeResultPayload }
 *   | { jobId: string, type: 'refused', reason: string }} BridgeJobEvent
 */

/**
 * A job id is used in file names on this computer (`.bridge/…/<jobId>`), so the helper accepts only
 * this shape whatever the server sent (D3). The App Builder mints `brg_<time>_<hex>`.
 */
const SAFE_JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** @param {unknown} jobId @returns {jobId is string} */
function isSafeJobId(jobId) {
  return typeof jobId === 'string' && SAFE_JOB_ID.test(jobId);
}

/**
 * Keep the TAIL; announce truncation.
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
function capText(text, max = BRIDGE_MAX_RESULT_CHARS) {
  return text.length <= max ? text : `…(earlier output truncated)\n${text.slice(text.length - max)}`;
}

module.exports = {
  BRIDGE_POLL_HOLD_MS,
  BRIDGE_PRESENCE_MS,
  BRIDGE_PICKUP_TIMEOUT_MS,
  BRIDGE_SYNC_WAIT_MS,
  BRIDGE_JOB_WAIT_MAX_S,
  BRIDGE_CONSENT_TIMEOUT_MS,
  BRIDGE_JOB_RETENTION_MS,
  BRIDGE_LAST_SEEN_WRITE_MS,
  BRIDGE_MAX_RESULT_CHARS,
  BRIDGE_MAX_IMAGE_BASE64,
  BRIDGE_MAX_CAPTURE_PX,
  BRIDGE_TOOLKIT_MIN_VERSION,
  BRIDGE_PROTOCOL_VERSION,
  capText,
  SAFE_JOB_ID,
  isSafeJobId,
};
