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
 * `takeover`, and the open-editor hello fields (headless-unreal-control D10). The App Builder still accepts a version
 * 2 or 3 helper for the older operations and refuses the new ones with its helper-too-old sentence.
 */
const BRIDGE_PROTOCOL_VERSION = 4;

/**
 * @typedef {{ key: string, name: string, productGuid?: string, unityVersion?: string, toolkitVersion?: string, pipelineVersion?: string }} BridgeUnityProject
 * @typedef {{ running: boolean, origin?: string, root?: string, project?: string, listen?: 'loopback'|'all', scenes?: string[] }} BridgeDevServerInfo
 * @typedef {import('./unreal/discover').UnrealEngineInfo} BridgeUnrealEngine
 * @typedef {{ name: string, engineAssociation?: string }} BridgeUnrealProject
 *   (a companion project inside the Unreal folder — its name only, never its local path)
 * @typedef {'hidden'|'visible'} UnrealEditorWindow
 *   (the window an editor the bridge launches opens with; `start` without one means `hidden`, D6)
 * @typedef {{ state: 'starting'|'ready'|'busy'|'stopped', project: string, port?: number, sessionId?: string, window?: UnrealEditorWindow }} BridgeUnrealEditor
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
 * @typedef {{ running: boolean, origin?: string, project?: string }} BridgeUnrealServe
 * @typedef {{ version: string, usable: boolean, managed: boolean, reason?: string }} BridgeBlender
 *   (the Blender the helper uses — never its path; `reason` says why it is not usable, plan T2)
 * @typedef {{ name: string }} BridgeBlenderProject
 *   (a companion project in `<projects>/Blender/` — its name only)
 * @typedef {{ port: number }} BridgeBlenderServe
 *   (the loopback port serving the current Blender project's `export/` at `http://localhost:<port>/`)
 * @typedef {{
 *   protocol: number,
 *   helperVersion: string,
 *   os: 'darwin'|'win32'|'linux',
 *   unityCli?: { path: string, version: string },
 *   blender?: BridgeBlender,
 *   projectsDir: string,
 *   unityProjects: BridgeUnityProject[],
 *   currentProject?: string,
 *   devServer?: BridgeDevServerInfo,
 *   scriptsDisabledLocally: boolean,
 *   unrealEngines: BridgeUnrealEngine[],
 *   unrealProjects: BridgeUnrealProject[],
 *   currentUnrealProject?: string,
 *   unrealEditor?: BridgeUnrealEditor,
 *   unrealOpenEditors?: BridgeUnrealOpenEditor[],
 *   unrealHiddenEditor?: boolean,
 *   unrealServe?: BridgeUnrealServe,
 *   blenderProjects?: BridgeBlenderProject[],
 *   currentBlenderProject?: string,
 *   blenderServe?: BridgeBlenderServe,
 * }} BridgeHello
 *   (`projectsDir` is the BASENAME of the projects folder — a full local path never leaves this computer;
 *   `currentProject` names the project every Unity/Blender job runs against, D54.)
 * @typedef {{ kind: string, [key: string]: unknown }} BridgeOperation
 *   (includes `{ kind: 'unity.project', action: 'list'|'open'|'create', name?: string }`, D54, and the `unreal.*`
 *   kinds: `unreal.project { action: 'list'|'status'|'create'|'open'|'adopt'|'origins', name?, path?, origins? }`,
 *   `UnrealBuildLevelOperation`, `UnrealRunScriptOperation`, `UnrealEditorOperation`, `unreal.tools { toolset? }`,
 *   `unreal.call { tool, arguments }`,
 *   `unreal.package {}` and `unreal.serve { action: 'start'|'stop'|'status' }`, D-P2; and the `blender.*` kinds:
 *   `blender.script { source, inputs[], outputs[], timeoutSeconds }`,
 *   `blender.setup { action: 'status'|'install'|'update'|'remove', replaceUserInstall?: boolean }`,
 *   `blender.project { action: 'list'|'create'|'adopt'|'select', name? }` and
 *   `blender.serve { action: 'start'|'stop'|'status' }`, plan T2)
 * @typedef {{ jobId: string, op: BridgeOperation, allowScripts: boolean, consentGranted: boolean }} BridgeDispatch
 * @typedef {{ jobId: string, cancel: true }} BridgeCancel
 * @typedef {{ jobs: BridgeDispatch[], cancels: BridgeCancel[] }} BridgePollResponse
 * @typedef {{ ok: boolean, text: string, image?: { base64: string, mimeType: string }, exitCode?: number }} BridgeResultPayload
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
