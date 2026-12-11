'use strict';

/**
 * Companion Blender projects (plan T2, assumption 5): `<App Builder projects>/Blender/<Name>/`, beside the `Unity`
 * projects folder exactly like the Unreal companion's `Unreal` folder. A project holds its `.blend` sources, an
 * `export/` folder the helper serves to the game, and a `.bridge/` folder whose `project.json` marks it as one.
 *
 * Runs the `blender.project` (list, create, adopt, select) and `blender.serve` (start, stop, status) jobs.
 */

const fs = require('fs');
const path = require('path');

const defaultLog = require('../log');
const { capText, isSafeJobId } = require('../protocol');
const { helperTier } = require('../unity/guard');

/** The companion folder's name beside the Unity projects folder. */
const BLENDER_FOLDER_NAME = 'Blender';
/** The folder a project's GLB / glTF exports go in, served by `blender.serve`. */
const EXPORT_FOLDER = 'export';
/** The helper's folder inside a project. */
const BRIDGE_FOLDER = '.bridge';
/** The marker that makes a folder a companion Blender project, relative to its root. */
const PROJECT_MARKER = path.join(BRIDGE_FOLDER, 'project.json');
/** The refusal when the helper has no projects folder to put the Blender folder beside. */
const NO_BLENDER_FOLDER =
  'This Desktop Agent has no projects folder, so it has no Blender folder — start it with --projects <folder> (the Desktop Client Bridge dialog puts it in the command).';
/** The refusal when a serve job has no current Blender project. */
const NO_BLENDER_PROJECT = 'No Blender project is selected. Use blender_project to create or select one.';

/**
 * @typedef {{ name: string, root: string }} BlenderProject
 * @typedef {{
 *   folder: string,
 *   projects: () => BlenderProject[],
 *   current: () => BlenderProject|undefined,
 *   resolve: (name: string) => BlenderProject|undefined,
 *   setCurrent: (root: string|undefined) => BlenderProject|undefined,
 * }} BlenderWorkspace
 * @typedef {{ ok: boolean, text: string }} JobResult
 */

/**
 * The companion Blender projects folder for a Unity projects folder: its sibling `Blender`, so
 * `<App Builder projects>/Unity` gives `<App Builder projects>/Blender`.
 * @param {string} unityProjectsFolder - Absolute path of the Unity projects folder.
 * @returns {string}
 */
function blenderProjectsFolder(unityProjectsFolder) {
  return path.join(path.dirname(path.resolve(unityProjectsFolder)), BLENDER_FOLDER_NAME);
}

/**
 * Lists a folder's entries; a missing folder has none.
 * @param {string} folder
 * @returns {string[]}
 */
function listFolder(folder) {
  try {
    return fs.readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * Whether a folder is a companion Blender project (it holds the marker).
 * @param {string} root
 * @returns {boolean}
 */
function isBlenderProject(root) {
  return fs.existsSync(path.join(root, PROJECT_MARKER));
}

/**
 * The companion Blender folder and the current project in it. A project is a folder directly inside the Blender
 * folder that holds `.bridge/project.json`; dot folders are never projects.
 * @param {{ blenderDir: string, currentRoot?: string, onCurrentChange?: (root: string|undefined) => void }} options
 *   `currentRoot` is the remembered `settings.currentBlenderProject`; `onCurrentChange` saves a new one.
 * @returns {BlenderWorkspace}
 */
function createBlenderWorkspace({ blenderDir, currentRoot, onCurrentChange }) {
  const folder = path.resolve(blenderDir);

  /** @returns {BlenderProject[]} */
  const projects = () =>
    listFolder(folder)
      .filter((entry) => !entry.startsWith('.'))
      .sort((left, right) => left.localeCompare(right))
      .map((entry) => ({ name: entry, root: path.join(folder, entry) }))
      .filter((project) => isBlenderProject(project.root));

  let currentProjectRoot = currentRoot ? path.resolve(currentRoot) : undefined;

  /** @param {string} name @returns {BlenderProject|undefined} */
  const resolve = (name) => {
    const all = projects();
    return all.find((project) => project.name === name) || all.find((project) => project.name.toLowerCase() === name.toLowerCase());
  };

  /** @returns {BlenderProject|undefined} */
  const current = () => (currentProjectRoot ? projects().find((project) => project.root === currentProjectRoot) : undefined);

  /** @param {string|undefined} root @returns {BlenderProject|undefined} */
  const setCurrent = (root) => {
    currentProjectRoot = root ? path.resolve(root) : undefined;
    if (onCurrentChange) onCurrentChange(currentProjectRoot);
    return current();
  };

  return { folder, projects, current, resolve, setCurrent };
}

/**
 * Gives a folder the companion layout: `export/` and the `.bridge/project.json` marker.
 * @param {string} root
 * @param {string} name
 * @param {() => number} now
 */
function writeProjectLayout(root, name, now) {
  fs.mkdirSync(path.join(root, EXPORT_FOLDER), { recursive: true });
  fs.mkdirSync(path.join(root, BRIDGE_FOLDER), { recursive: true });
  fs.writeFileSync(path.join(root, PROJECT_MARKER), `${JSON.stringify({ name, createdAt: new Date(now()).toISOString() }, null, 2)}\n`);
}

/**
 * The project list as text for the model.
 * @param {BlenderWorkspace} workspace
 * @returns {string}
 */
function projectListText(workspace) {
  const current = workspace.current();
  const projects = workspace.projects();
  if (!projects.length) return 'The Blender folder has no projects yet — create one with blender_project action "create".';
  const lines = projects.map((project) => `- ${project.name}${current && current.root === project.root ? ' (current)' : ''}`);
  return `The Blender folder holds ${projects.length} project(s):\n${lines.join('\n')}`;
}

/**
 * Creates `<Blender>/<Name>/` with `export/` and `.bridge/`, built under a dot folder and renamed into place, and
 * makes it current.
 * @param {BlenderWorkspace} workspace
 * @param {string} name
 * @param {() => number} now
 * @returns {JobResult}
 */
function createProject(workspace, name, now) {
  const existing = listFolder(workspace.folder).find((entry) => entry.toLowerCase() === name.toLowerCase());
  if (existing) return { ok: false, text: `The Blender folder already has "${existing}" — select it, or adopt it if it is not a project yet.` };
  const root = path.join(workspace.folder, name);
  const partial = path.join(workspace.folder, `.${name}.partial`);
  fs.rmSync(partial, { recursive: true, force: true });
  writeProjectLayout(partial, name, now);
  fs.renameSync(partial, root);
  workspace.setCurrent(root);
  return { ok: true, text: `Created the Blender project "${name}" (export/ is served by blender_serve) and made it current.` };
}

/**
 * Adopts a folder the user made inside the Blender folder: adds `export/` and `.bridge/`, keeping every file.
 * @param {BlenderWorkspace} workspace
 * @param {string} name
 * @param {() => number} now
 * @returns {JobResult}
 */
function adoptProject(workspace, name, now) {
  const entry = listFolder(workspace.folder).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  const root = entry ? path.join(workspace.folder, entry) : undefined;
  if (!root || !fs.statSync(root).isDirectory()) return { ok: false, text: `The Blender folder has no folder "${name}" to adopt.` };
  if (isBlenderProject(root)) return { ok: false, text: `"${entry}" is already a Blender project — select it.` };
  writeProjectLayout(root, /** @type {string} */ (entry), now);
  workspace.setCurrent(root);
  return { ok: true, text: `Adopted "${entry}" as a Blender project (added export/ and .bridge/, kept every file) and made it current.` };
}

/**
 * Runs one `blender.project` action.
 * @param {{ action: string, name?: string }} op
 * @param {BlenderWorkspace} workspace
 * @param {() => number} now
 * @returns {JobResult}
 */
function runProjectAction(op, workspace, now) {
  const name = String(op.name);
  switch (op.action) {
    case 'list':
      return { ok: true, text: projectListText(workspace) };
    case 'create':
      return createProject(workspace, name, now);
    case 'adopt':
      return adoptProject(workspace, name, now);
    default: {
      const project = workspace.resolve(name);
      if (!project) return { ok: false, text: `There is no Blender project "${name}". ${projectListText(workspace)}` };
      workspace.setCurrent(project.root);
      return { ok: true, text: `The Blender project "${project.name}" is now current; Blender scripts read and write inside it.` };
    }
  }
}

/**
 * Runs one `blender.serve` action on the current project.
 * @param {string} action
 * @param {BlenderProject} project
 * @param {ReturnType<typeof import('./serve').createBlenderExportServer>} exportServer
 * @returns {Promise<JobResult>}
 */
async function runServeAction(action, project, exportServer) {
  if (action === 'start') return exportServer.start(project);
  if (action === 'stop') return exportServer.stop(project);
  return exportServer.status(project);
}

/**
 * Runs a `blender.project` or `blender.serve` job: tiers first (adopt asks first), then the action.
 * @param {import('../protocol').BridgeDispatch} dispatch
 * @param {{
 *   workspace?: BlenderWorkspace,
 *   exportServer?: ReturnType<typeof import('./serve').createBlenderExportServer>,
 *   emit: (event: import('../protocol').BridgeJobEvent) => Promise<void>,
 *   log?: { op: (tier: string, label: string) => void },
 *   now?: () => number,
 * }} deps
 * @returns {Promise<void>}
 */
async function executeBlenderCompanion(dispatch, deps) {
  const { workspace, exportServer, emit, log = defaultLog, now = Date.now } = deps;
  const jobId = dispatch.jobId;
  if (!isSafeJobId(jobId)) return;
  const op = /** @type {any} */ (dispatch.op);
  /** @param {string} reason */
  const refuse = (reason) => emit({ jobId, type: 'refused', reason });
  const tier = helperTier(dispatch, {}, {});
  if (!tier.ok) return refuse(tier.reason);
  if (!workspace) return refuse(NO_BLENDER_FOLDER);

  /** @type {JobResult} */
  let result;
  if (op.kind === 'blender.project') {
    await emit({ jobId, type: 'started' });
    log.op(tier.tier, `blender.project ${op.action}`);
    result = runProjectAction(op, workspace, now);
  } else {
    const project = workspace.current();
    if (!project) return refuse(NO_BLENDER_PROJECT);
    if (!exportServer) return refuse('This Desktop Agent cannot serve Blender exports.');
    await emit({ jobId, type: 'started' });
    log.op(tier.tier, `blender.serve ${op.action}`);
    result = await runServeAction(op.action, project, exportServer);
  }
  await emit({ jobId, type: 'final', result: { ok: result.ok, text: capText(result.text) } });
}

module.exports = {
  BLENDER_FOLDER_NAME,
  EXPORT_FOLDER,
  PROJECT_MARKER,
  NO_BLENDER_FOLDER,
  NO_BLENDER_PROJECT,
  blenderProjectsFolder,
  createBlenderWorkspace,
  executeBlenderCompanion,
};
