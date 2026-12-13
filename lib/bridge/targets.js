'use strict';

/**
 * Which project a job runs in. Every job that works inside a project names it (`op.target`: an engine and a project
 * reference), and this module turns that into one of the projects the helper knows: those in the engine's projects
 * folder and those opened by their path. There is no "last opened" project to fall back on.
 *
 * A project reference is the project's name, or `<folder>/<name>` when two projects of an engine share a name. The
 * folder part grows to `<parent>/<folder>` only when the folders share a name too. It is never a path.
 */

const path = require('path');

const { projectPathKey } = require('./linked-projects');

/**
 * @typedef {'unity'|'unreal'|'blender'} CompanionEngine
 * @typedef {{ name: string, root: string }} KnownProject
 */

/** How each engine is named in a sentence. @type {Readonly<Record<CompanionEngine, string>>} */
const ENGINE_LABELS = Object.freeze({ unity: 'Unity', unreal: 'Unreal', blender: 'Blender' });

/** The refusal for a job that needs a project and names none. */
const TARGET_MISSING = 'This job does not say which project to run in — name the project, or open or create one first.';
/** The longest reference a refusal repeats. */
const MAX_REFERENCE_CHARS = 256;

/**
 * The refusal for a name (or anything else, such as a path) that is no project the bridge knows.
 * @param {CompanionEngine} engine
 * @param {unknown} reference
 * @returns {string}
 */
function unknownProjectSentence(engine, reference) {
  const shown = String(reference).slice(0, MAX_REFERENCE_CHARS);
  return `There is no ${ENGINE_LABELS[engine]} project named "${shown}" that the bridge knows — open it once by its path, or create it.`;
}

/**
 * The refusal for a name several projects share, listing the references that tell them apart.
 * @param {CompanionEngine} engine
 * @param {string} reference
 * @param {string[]} choices - `<folder>/<name>` of each.
 * @returns {string}
 */
function sharedNameSentence(engine, reference, choices) {
  return `More than one ${ENGINE_LABELS[engine]} project is named "${reference}" — say which folder: ${choices.join(', ')}.`;
}

/**
 * An engine's project with its article: `a Unity project`, `an Unreal project`, `a Blender project`.
 * @param {CompanionEngine} engine
 * @returns {string}
 */
function oneProjectOf(engine) {
  return `${engine === 'unreal' ? 'an' : 'a'} ${ENGINE_LABELS[engine]} project`;
}

/**
 * The refusal for a job that names a project of another engine.
 * @param {CompanionEngine} needed
 * @param {CompanionEngine} named
 * @returns {string}
 */
function wrongEngineSentence(needed, named) {
  return `This job runs in ${oneProjectOf(needed)}, not in ${oneProjectOf(named)}.`;
}

/**
 * The names of the folders a project is in, outermost first.
 * @param {KnownProject} project
 * @returns {string[]}
 */
function parentFolderNames(project) {
  return path.dirname(project.root).split(/[\\/]/).filter(Boolean);
}

/**
 * The folder that tells a project apart from the others with its name: its parent folder's name, with as many folders
 * above it as it takes when those share a name too.
 * @param {KnownProject} project
 * @param {KnownProject[]} projects - Every known project of the engine.
 * @returns {string|undefined} Undefined when no other project has the name.
 */
function sharedNameFolder(project, projects) {
  const others = projects.filter((other) => other.name === project.name && other.root !== project.root).map(parentFolderNames);
  if (!others.length) return undefined;
  const folders = parentFolderNames(project);
  for (let depth = 1; depth < folders.length; depth += 1) {
    const label = folders.slice(-depth).join('/');
    if (!others.some((otherFolders) => otherFolders.slice(-depth).join('/') === label)) return label;
  }
  return folders.join('/');
}

/**
 * The reference a project is reached by now: its name, or `<folder>/<name>` when the name is shared.
 * @param {KnownProject} project
 * @param {KnownProject[]} projects - Every known project of the engine.
 * @returns {string}
 */
function projectReference(project, projects) {
  const folder = sharedNameFolder(project, projects);
  return folder === undefined ? project.name : `${folder}/${project.name}`;
}

/**
 * The projects a reference matches among the known ones: exact names first, else — on macOS and Windows, whose file
 * systems ignore case — names that differ only in case.
 * @template {KnownProject} Project
 * @param {Project[]} projects
 * @param {string} reference
 * @param {string} platform
 * @returns {Project[]}
 */
function matchingProjects(projects, reference, platform) {
  // File names and typed names may carry the same accented letter in different Unicode forms.
  const comparable = (/** @type {string} */ text) => text.normalize('NFC');
  const folded = (/** @type {string} */ text) => comparable(text).toLowerCase();
  const names = reference.split('/');
  const matchedBy = (/** @type {(text: string) => string} */ form) =>
    projects.filter((project) => {
      const ownNames = [...parentFolderNames(project), project.name].slice(-names.length);
      return ownNames.length === names.length && ownNames.every((name, index) => form(name) === form(names[index]));
    });
  const exact = matchedBy(comparable);
  const ignoresCase = platform === 'darwin' || platform === 'win32';
  return exact.length || !ignoresCase ? exact : matchedBy(folded);
}

/**
 * The lookups every engine's workspace shares, over its own list of known projects.
 * @template {KnownProject} Project
 * @param {{
 *   engine: CompanionEngine,
 *   projects: () => Project[],
 *   platform?: string,
 * }} options - `projects` reads the known projects from disk, each project once.
 */
function createProjectLookup({ engine, projects, platform = process.platform }) {
  /** The comparable roots of the projects a job has used since the helper started. @type {Set<string>} */
  const usedRoots = new Set();
  const keyOf = (/** @type {KnownProject} */ project) => projectPathKey(project.root, platform);

  return {
    /**
     * The one project a reference means.
     * @param {unknown} reference
     * @returns {{ ok: true, project: Project } | { ok: false, reason: string }}
     */
    find(reference) {
      if (typeof reference !== 'string' || !reference || path.isAbsolute(reference)) return { ok: false, reason: unknownProjectSentence(engine, reference) };
      const known = projects();
      const matches = matchingProjects(known, reference, platform);
      if (matches.length === 1) return { ok: true, project: matches[0] };
      if (!matches.length) return { ok: false, reason: unknownProjectSentence(engine, reference) };
      return { ok: false, reason: sharedNameSentence(engine, reference, matches.map((project) => projectReference(project, known))) };
    },

    /**
     * The known project whose folder is `root`.
     * @param {string} root - Absolute project folder.
     * @returns {Project|undefined}
     */
    at(root) {
      return projects().find((project) => keyOf(project) === projectPathKey(root, platform));
    },

    /**
     * The reference a known project is reached by from now on (`result.project`).
     * @param {KnownProject} project
     * @returns {string}
     */
    referenceOf(project) {
      return projectReference(project, projects());
    },

    /** Remembers that a job used a project, so the hello reports its servers and editor. @param {KnownProject} project */
    markUsed(project) {
      usedRoots.add(keyOf(project));
    },

    /** Whether a job has used a project since the helper started. @param {KnownProject} project @returns {boolean} */
    isUsed(project) {
      return usedRoots.has(keyOf(project));
    },
  };
}

/**
 * The project a job's `target` names, marked as used.
 * @param {import('./protocol').BridgeOperation} op - An operation `validateOperation` accepted.
 * @param {Partial<Record<CompanionEngine, ReturnType<typeof createProjectLookup>>>} workspaces - The projects of each engine.
 * @returns {{ ok: true, engine: CompanionEngine, project: any } | { ok: false, reason: string }}
 */
function resolveTarget(op, workspaces) {
  const target = /** @type {import('./protocol').BridgeTarget|undefined} */ (op.target);
  if (!target) return { ok: false, reason: TARGET_MISSING };
  const workspace = workspaces[target.engine];
  if (!workspace) return { ok: false, reason: unknownProjectSentence(target.engine, target.project) };
  const found = workspace.find(target.project);
  if (!found.ok) return found;
  workspace.markUsed(found.project);
  return { ok: true, engine: target.engine, project: found.project };
}

module.exports = {
  ENGINE_LABELS,
  TARGET_MISSING,
  MAX_REFERENCE_CHARS,
  unknownProjectSentence,
  sharedNameSentence,
  wrongEngineSentence,
  sharedNameFolder,
  projectReference,
  createProjectLookup,
  resolveTarget,
};
