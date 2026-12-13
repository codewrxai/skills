'use strict';

/**
 * Companion Blender projects: `~/Documents/Blender Projects/<Name>/`, plus linked projects anywhere that the user
 * named by path. A project holds its `.blend` sources, an `export/` folder the helper serves to the game, and a
 * `.bridge/` folder whose `project.json` marks it as one.
 *
 * Runs the `blender.project` (list, create, adopt, select) and `blender.serve` (start, stop, status) jobs.
 */

const fs = require('fs');
const path = require('path');

const defaultLog = require('../log');
const { capText, isSafeJobId } = require('../protocol');
const { helperTier } = require('../unity/guard');
const { isDirectlyInside, uniqueProjects, createLinkedRoots } = require('../linked-projects');
const { createProjectLookup, projectReference, resolveTarget } = require('../targets');

/** The folder a project's GLB / glTF exports go in, served by `blender.serve`. */
const EXPORT_FOLDER = 'export';
/** The helper's folder inside a project. */
const BRIDGE_FOLDER = '.bridge';
/** The marker that makes a folder a companion Blender project, relative to its root. */
const PROJECT_MARKER = path.join(BRIDGE_FOLDER, 'project.json');
/** The refusal when the helper runs without its Blender half. */
const NO_BLENDER_FOLDER = 'This Desktop Agent cannot run Blender projects.';

/**
 * @typedef {{ name: string, root: string, linked?: boolean }} BlenderProject
 *   `linked` marks a project outside the Blender folder that the user named by its path (open-anywhere).
 * @typedef {ReturnType<typeof createBlenderWorkspace>} BlenderWorkspace
 * @typedef {{ ok: boolean, text: string, project?: string }} JobResult
 *   `project` is the name the project is reached by from now on, after a create, adopt or select.
 */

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
 * The Blender projects the helper knows: the Blender folder's and the linked ones. A folder project is a folder directly
 * inside the Blender folder that holds `.bridge/project.json`; dot folders are never projects. A linked project is a
 * project anywhere else that the user selected, adopted or created by path (open-anywhere): it is listed and named by
 * jobs like the folder's own, and skipped while its marker is gone.
 * @param {{
 *   blenderDir: string,
 *   linkedRoots?: string[],
 *   onLinkedChange?: (roots: string[]) => void,
 *   platform?: string,
 * }} options - `linkedRoots` are the remembered `settings.linkedBlenderProjects` and `onLinkedChange` saves a new list.
 */
function createBlenderWorkspace({ blenderDir, linkedRoots = [], onLinkedChange, platform = process.platform }) {
  const folder = path.resolve(blenderDir);
  const linked = createLinkedRoots({
    roots: linkedRoots,
    onChange: onLinkedChange,
    platform,
    isProjectRoot: isBlenderProject,
    isInFolders: (root) => isDirectlyInside(root, folder, platform),
  });

  /** @returns {BlenderProject[]} */
  const folderProjects = () =>
    listFolder(folder)
      .filter((entry) => !entry.startsWith('.'))
      .sort((left, right) => left.localeCompare(right))
      .map((entry) => ({ name: entry, root: path.join(folder, entry) }))
      .filter((project) => isBlenderProject(project.root));

  /** @returns {BlenderProject[]} */
  const linkedProjects = () => linked.roots().map((root) => ({ name: path.basename(root), root, linked: true }));

  /** @returns {BlenderProject[]} */
  const projects = () => uniqueProjects([...folderProjects(), ...linkedProjects()], platform);

  const lookup = createProjectLookup({ engine: 'blender', projects, platform });

  /**
   * Remembers a project the user named by path, so jobs can name it from now on.
   * @param {string} root - Absolute project folder.
   * @returns {BlenderProject|undefined} The project at that root, or undefined when it is not a Blender project.
   */
  const link = (root) => {
    linked.link(root);
    return lookup.at(root);
  };

  return { folder, projects, link, ...lookup };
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
  const projects = workspace.projects();
  if (!projects.length) {
    return 'The bridge knows no Blender projects yet — create one with blender_project action "create", or select one anywhere on this computer with "select" and the absolute path of its folder.';
  }
  const lines = projects.map((project) => `- ${projectReference(project, projects)}${project.linked ? ` (linked: ${project.root})` : ''}`);
  return `The bridge knows ${projects.length} Blender project(s) (the Blender folder ${workspace.folder}, then linked ones):\n${lines.join('\n')}`;
}

/**
 * The result of an action that leaves a known project: its text, and the name jobs reach it by. The project is looked
 * up, because the root may be spelled another way than the known one (a symbolic link, other letter case).
 * @param {BlenderWorkspace} workspace
 * @param {string} root
 * @param {(reference: string) => string} textFor
 * @returns {JobResult}
 */
function projectResult(workspace, root, textFor) {
  const project = workspace.at(root);
  if (!project) return { ok: false, text: `The bridge cannot use ${root} as a Blender project — a folder whose name starts with a dot is never one.` };
  workspace.markUsed(project);
  const reference = workspace.referenceOf(project);
  return { ok: true, text: textFor(reference), project: reference };
}

/**
 * Creates `<folder>/<Name>/` with `export/` and `.bridge/`, built under a dot folder and renamed into place, and links
 * it when the operation named the folder. The folder is created when missing.
 * @param {BlenderWorkspace} workspace
 * @param {string} name
 * @param {string|undefined} parentFolder - The absolute folder the operation named, or undefined for the Blender folder.
 * @param {() => number} now
 * @returns {JobResult}
 */
function createProject(workspace, name, parentFolder, now) {
  const folder = parentFolder === undefined ? workspace.folder : path.resolve(parentFolder);
  const folderWords = parentFolder === undefined ? 'The Blender folder' : `The folder ${folder}`;
  const existing = listFolder(folder).find((entry) => entry.toLowerCase() === name.toLowerCase());
  if (existing) return { ok: false, text: `${folderWords} already has "${existing}" — select it, or adopt it if it is not a project yet.` };
  fs.mkdirSync(folder, { recursive: true });
  const root = path.join(folder, name);
  const partial = path.join(folder, `.${name}.partial`);
  fs.rmSync(partial, { recursive: true, force: true });
  writeProjectLayout(partial, name, now);
  fs.renameSync(partial, root);
  if (parentFolder !== undefined) workspace.link(root);
  return projectResult(workspace, root, (reference) => `Created the Blender project "${reference}" in ${folder} (export/ is served by blender_serve).`);
}

/**
 * Adopts a folder the user made — by name inside the Blender folder, or by its absolute path anywhere (open-anywhere,
 * then linked): adds `export/` and `.bridge/`, keeping every file.
 * @param {BlenderWorkspace} workspace
 * @param {{ name?: string, path?: string }} target
 * @param {() => number} now
 * @returns {JobResult}
 */
function adoptProject(workspace, target, now) {
  const root = adoptRoot(workspace, target);
  if (!root) {
    const missing = target.path !== undefined ? `There is no folder at ${target.path} to adopt.` : `The Blender folder has no folder "${target.name}" to adopt.`;
    return { ok: false, text: missing };
  }
  const entry = path.basename(root);
  if (isBlenderProject(root)) return { ok: false, text: `"${entry}" is already a Blender project — select it.` };
  writeProjectLayout(root, entry, now);
  if (target.path !== undefined) workspace.link(root);
  return projectResult(workspace, root, (reference) => `Adopted "${reference}" (${root}) as a Blender project (added export/ and .bridge/, kept every file).`);
}

/**
 * The existing folder an adopt names, or undefined: the absolute path when it names one, else the Blender folder's
 * entry with that name (ignoring case).
 * @param {BlenderWorkspace} workspace
 * @param {{ name?: string, path?: string }} target
 * @returns {string|undefined}
 */
function adoptRoot(workspace, target) {
  const wantedName = String(target.name).toLowerCase();
  const entry = listFolder(workspace.folder).find((candidate) => candidate.toLowerCase() === wantedName);
  const root = target.path !== undefined ? path.resolve(target.path) : entry ? path.join(workspace.folder, entry) : undefined;
  try {
    return root && fs.statSync(root).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Finds a project by name (a folder or linked project), or remembers one anywhere by the absolute path of its folder
 * (open-anywhere), so jobs can name it.
 * @param {BlenderWorkspace} workspace
 * @param {{ name?: string, path?: string }} target
 * @returns {JobResult}
 */
function selectProject(workspace, target) {
  let root;
  if (target.path !== undefined) {
    root = path.resolve(target.path);
    if (!isBlenderProject(root)) {
      return { ok: false, text: `${root} is not a Blender project yet — call blender_project action "adopt" with the same path to make it one (it asks the user first).` };
    }
    workspace.link(root);
  } else {
    const found = workspace.find(target.name);
    if (!found.ok) return { ok: false, text: found.reason };
    root = found.project.root;
  }
  const selectedRoot = root;
  return projectResult(workspace, selectedRoot, (reference) => `The Blender project "${reference}" (${selectedRoot}) is ready — name it in the Blender jobs that read and write inside it.`);
}

/**
 * Runs one `blender.project` action.
 * @param {{ action: string, name?: string, path?: string }} op
 * @param {BlenderWorkspace} workspace
 * @param {() => number} now
 * @returns {JobResult}
 */
function runProjectAction(op, workspace, now) {
  switch (op.action) {
    case 'list':
      return { ok: true, text: projectListText(workspace) };
    case 'create':
      return createProject(workspace, String(op.name), op.path, now);
    case 'adopt':
      return adoptProject(workspace, op, now);
    default:
      return selectProject(workspace, op);
  }
}

/**
 * Runs one `blender.serve` action on a project.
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
 * The wire payload of a result: the export server's own fields stay on this computer.
 * @param {JobResult} result
 * @returns {import('../protocol').BridgeResultPayload}
 */
function payloadOf({ ok, text, project }) {
  return project === undefined ? { ok, text: capText(text) } : { ok, text: capText(text), project };
}

/**
 * Runs a `blender.project` job, or a `blender.serve` job in the project it names: tiers first (adopt asks first), then
 * the action.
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
    const target = resolveTarget(op, { blender: workspace });
    if (!target.ok) return refuse(target.reason);
    if (!exportServer) return refuse('This Desktop Agent cannot serve Blender exports.');
    await emit({ jobId, type: 'started' });
    log.op(tier.tier, `blender.serve ${op.action}`);
    result = await runServeAction(op.action, target.project, exportServer);
  }
  await emit({ jobId, type: 'final', result: payloadOf(result) });
}

module.exports = {
  EXPORT_FOLDER,
  PROJECT_MARKER,
  NO_BLENDER_FOLDER,
  createBlenderWorkspace,
  executeBlenderCompanion,
};
