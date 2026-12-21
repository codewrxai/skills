'use strict';

/**
 * Which form a project's Babylon Toolkit commands are registered in, learned from the Editor's own listing.
 *
 * Toolkit builds for Pipeline 1.x register the `bt` group (`unity command bt export_level`); builds made for
 * Pipeline 0.x register flat names (`bt_export_level`, listed as `global bt_export_level`). A project can also add its
 * own one-name commands that start with `bt_` (`bt_mat_capture`) beside a `bt` group toolkit. So the form is chosen
 * per verb: the group form when the group lists that verb, the flat form when only `bt_<verb>` is listed, and the
 * project's main form (the group whenever it lists any group command) for a verb neither lists.
 *
 * One listing call (`unity command --query bt`) per project learns the forms; it is remembered until the Editor's
 * session may have changed — the Editor stopped answering, a toolkit command was rejected, or a command that
 * reloads the domain (a recompile, a package change, an Editor open or close) ran — and then asked again.
 */

const { readEnvelope, resultOf } = require('./cli-contract');
const { TOOLKIT_GROUP, LEGACY_TOOLKIT_PREFIX } = require('./command-names');

/** The two forms a toolkit registers its commands in. */
const TOOLKIT_FORMS = Object.freeze({ group: 'group', legacy: 'legacy' });

/** The answer when the Editor answered the listing and it holds no toolkit command (none installed or compiled in). */
const NO_TOOLKIT = 'none';

/** How a one-name command is listed: in the `global` group (`global bt_export_level`). */
const GLOBAL_GROUP_PREFIX = 'global ';

/** The most commands the form listing asks for — the toolkit has 17, and the query also matches names holding "bt". */
const LISTING_LIMIT = 200;

/** The toolkit's prefix in its 1.x form: the group and one space. */
const TOOLKIT_GROUP_PREFIX = `${TOOLKIT_GROUP} `;

/** Where a toolkit verb starts in a 1.x toolkit name. */
const GROUP_VERB_START = TOOLKIT_GROUP_PREFIX.length;

/** A toolkit verb: lower case, digits and `_`. */
const TOOLKIT_VERB = /^[a-z][a-z0-9_]*$/;

/**
 * @typedef {'group'|'legacy'} ToolkitForm
 * @typedef {{ form: ToolkitForm, groupVerbs: ReadonlySet<string>, legacyVerbs: ReadonlySet<string> }} ToolkitListing
 *   `form` is the project's main form; the verb sets say which form lists each verb.
 * @typedef {ToolkitListing|'none'|undefined} DetectedToolkit undefined when the Editor could not be asked
 * @typedef {(args: string[]) => Promise<import('./run').RunResult>} RunUnity
 * @typedef {{ info: (message: string) => void }} InfoLog
 */

/**
 * The toolkit verb of a command name in either form (`bt export_level` or `bt_export_level` → `export_level`).
 * @param {unknown} name
 * @returns {string|undefined} undefined when the name is not a toolkit command.
 */
function toolkitVerbOf(name) {
  if (typeof name !== 'string') return undefined;
  let verb;
  if (name.startsWith(TOOLKIT_GROUP_PREFIX)) verb = name.slice(GROUP_VERB_START);
  else if (name.startsWith(LEGACY_TOOLKIT_PREFIX)) verb = name.slice(LEGACY_TOOLKIT_PREFIX.length);
  return verb !== undefined && TOOLKIT_VERB.test(verb) ? verb : undefined;
}

/**
 * Whether a command name is a Babylon Toolkit command, in either form.
 * @param {unknown} name
 * @returns {boolean}
 */
function isToolkitCommand(name) {
  return toolkitVerbOf(name) !== undefined;
}

/**
 * A toolkit command's name in the form the project's Editor lists that verb in: the group when it lists `bt <verb>`,
 * the flat name when it lists only `bt_<verb>`, else the project's main form. An unknown toolkit sends the group form.
 * @param {string} name - A toolkit command in either form.
 * @param {DetectedToolkit} toolkit
 * @returns {string}
 */
function toolkitCommandIn(name, toolkit) {
  const verb = toolkitVerbOf(name);
  if (verb === undefined) return name;
  return formOfVerb(verb, toolkit) === TOOLKIT_FORMS.legacy ? `${LEGACY_TOOLKIT_PREFIX}${verb}` : `${TOOLKIT_GROUP_PREFIX}${verb}`;
}

/**
 * The form one toolkit verb is sent in.
 * @param {string} verb
 * @param {DetectedToolkit} toolkit
 * @returns {ToolkitForm}
 */
function formOfVerb(verb, toolkit) {
  if (toolkit === undefined || toolkit === NO_TOOLKIT) return TOOLKIT_FORMS.group;
  if (toolkit.groupVerbs.has(verb)) return TOOLKIT_FORMS.group;
  if (toolkit.legacyVerbs.has(verb)) return TOOLKIT_FORMS.legacy;
  return toolkit.form;
}

/**
 * A listed command's name as the model calls it: the listing's full `command` field (`bt export_level`), or its
 * `name`; a one-name command loses the `global ` group its listing adds.
 * @param {any} listed - One entry of a listing.
 * @returns {string}
 */
function listedCommandName(listed) {
  const full = listed && typeof listed.command === 'string' && listed.command ? listed.command : listed && listed.name;
  const name = typeof full === 'string' ? full : '';
  return name.startsWith(GLOBAL_GROUP_PREFIX) ? name.slice(GLOBAL_GROUP_PREFIX.length) : name;
}

/**
 * The commands of a listing outcome: CLI 1.3.0 and 1.4.0 print the listing bare, older CLIs in the envelope's `data`.
 * @param {import('./cli-contract').CliOutcome|undefined} outcome - A successful listing.
 * @returns {any[]}
 */
function listedCommands(outcome) {
  const listing = resultOf(outcome);
  if (Array.isArray(listing)) return listing;
  return listing && Array.isArray(listing.commands) ? listing.commands : [];
}

/**
 * The toolkit verbs a listing holds, by the form each is listed in.
 * @param {any[]} commands - A listing's commands.
 * @returns {{ groupVerbs: Set<string>, legacyVerbs: Set<string> }}
 */
function toolkitVerbsListed(commands) {
  const groupVerbs = new Set();
  const legacyVerbs = new Set();
  for (const listed of commands) {
    const name = listedCommandName(listed);
    const verb = toolkitVerbOf(name);
    if (verb === undefined) continue;
    if (name.startsWith(TOOLKIT_GROUP_PREFIX)) groupVerbs.add(verb);
    else legacyVerbs.add(verb);
  }
  return { groupVerbs, legacyVerbs };
}

/**
 * The Unity CLI arguments of the form listing for one project.
 * @param {string} projectRoot
 * @returns {string[]}
 */
function formListingArgs(projectRoot) {
  return [
    'command',
    '--query',
    TOOLKIT_GROUP,
    '--detail',
    'compact',
    '--limit',
    String(LISTING_LIMIT),
    '--project-path',
    projectRoot,
    '--format',
    'json',
    '--non-interactive',
  ];
}

/**
 * A fresh, independent store of toolkit listings, keyed by project root (tests use their own; the helper the module one).
 * @returns {{
 *   toolkitOf: (projectRoot: string, runUnity: RunUnity, log?: InfoLog) => Promise<DetectedToolkit>,
 *   forget: (projectRoot: string) => void,
 *   reset: () => void,
 * }}
 */
function createToolkitForms() {
  /** @type {Map<string, ToolkitListing>} */
  const listings = new Map();
  /** Projects whose duplicate verbs (one verb in both forms) were already noted in the log. @type {Set<string>} */
  const notedDuplicates = new Set();

  /**
   * Notes, once per project, that its Editor lists the same toolkit verbs in both forms and the group is used for them.
   * @param {string} projectRoot
   * @param {string[]} verbs - The verbs listed both as `bt <verb>` and `bt_<verb>`.
   * @param {InfoLog|undefined} log
   */
  const noteDuplicate = (projectRoot, verbs, log) => {
    if (notedDuplicates.has(projectRoot)) return;
    notedDuplicates.add(projectRoot);
    if (log) log.info(`The Unity Editor for ${projectRoot} lists ${verbs.join(', ')} both as \`bt <name>\` and \`bt_<name>\`; using the \`bt\` group for them.`);
  };

  /**
   * The project's toolkit listing: remembered, or learned from one listing call.
   * @param {string} projectRoot
   * @param {RunUnity} runUnity - Runs the Unity CLI for this project.
   * @param {InfoLog} [log]
   * @returns {Promise<DetectedToolkit>} `none` when the Editor lists no toolkit command; undefined when it did not answer.
   */
  async function toolkitOf(projectRoot, runUnity, log) {
    const known = listings.get(projectRoot);
    if (known) return known;
    /** The listing call's raw result. @type {import('./run').RunResult} */
    let listingResult;
    try {
      listingResult = await runUnity(formListingArgs(projectRoot));
    } catch {
      return undefined;
    }
    if (listingResult.timedOut || listingResult.aborted) return undefined;
    const outcome = readEnvelope(listingResult);
    if (!outcome || outcome.success !== true) return undefined;
    const { groupVerbs, legacyVerbs } = toolkitVerbsListed(listedCommands(outcome));
    if (!groupVerbs.size && !legacyVerbs.size) return NO_TOOLKIT;
    const duplicateVerbs = [...legacyVerbs].filter((verb) => groupVerbs.has(verb));
    if (duplicateVerbs.length) noteDuplicate(projectRoot, duplicateVerbs, log);
    /** @type {ToolkitListing} */
    const listing = { form: groupVerbs.size ? TOOLKIT_FORMS.group : TOOLKIT_FORMS.legacy, groupVerbs, legacyVerbs };
    listings.set(projectRoot, listing);
    return listing;
  }

  return {
    toolkitOf,
    forget: (projectRoot) => void listings.delete(projectRoot),
    reset: () => {
      listings.clear();
      notedDuplicates.clear();
    },
  };
}

/** The helper's own store, shared by the job runner and the dev-server probe. */
const shared = createToolkitForms();

module.exports = {
  TOOLKIT_FORMS,
  NO_TOOLKIT,
  createToolkitForms,
  toolkitForms: shared,
  toolkitVerbOf,
  isToolkitCommand,
  toolkitCommandIn,
  listedCommandName,
  listedCommands,
  formListingArgs,
};
