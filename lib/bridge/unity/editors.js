'use strict';

/**
 * The Unity Editors on this computer, as Unity's own command-line tool lists them (`unity editors --installed`):
 * which versions, and whether each can build for the web. The command-line tool alone builds nothing, so the hello,
 * a new project and `codewrx doctor` all ask here before calling Unity ready. Local paths never leave this module.
 */

const { execFileSync } = require('child_process');
const { readEnvelope } = require('./cli-contract');
const { runProcess: defaultRunProcess } = require('./run');

/** The first Unity whose editor the web player package works with (unity-engine-platform.md §2). */
const MIN_WEB_PLAYER_MAJOR = 6000;
/** How long one list is reused: an editor or module the user installs meanwhile shows up at the next look. */
const EDITORS_EVERY_MS = 60_000;
/** How often a missing command-line tool is looked for again. */
const MISSING_CLI_EVERY_MS = 30_000;
const LIST_TIMEOUT_MS = 15_000;
const LIST_ARGS = ['editors', '--installed', '--format', 'json', '--non-interactive'];
/** The Web module's name: "Web" in CLI 1.4, "Web Build Support" or "WebGL Build Support" elsewhere. */
const WEB_MODULE = /^web(gl)?\b/i;

/**
 * @typedef {{ version: string, web: boolean }} UnityEditor
 *   (`web`: it has the Web Build Support module)
 * @typedef {UnityEditor & { isDefault?: boolean }} ListedUnityEditor
 * @typedef {{ path: string, version: string }} UnityCli
 */

/**
 * @param {string} version - `6000.7.1f1`.
 * @returns {number[]} Its numbers, in order.
 */
function versionNumbers(version) {
  return (version.match(/\d+/g) || []).map(Number);
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number} Negative when `left` is older.
 */
function compareUnityVersions(left, right) {
  const a = versionNumbers(left);
  const b = versionNumbers(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] || 0) - (b[i] || 0);
    if (difference) return difference;
  }
  return 0;
}

/** @param {any} item @returns {string[]} */
function moduleNamesOf(item) {
  if (Array.isArray(item.moduleNames)) return item.moduleNames.map(String);
  return typeof item.modules === 'string' ? item.modules.split(',').map((/** @type {string} */ name) => name.trim()) : [];
}

/**
 * Reads the answer of `unity editors --installed`, newest editor first.
 * @param {{ stdout: string, stderr?: string, code?: number|null }} result
 * @returns {ListedUnityEditor[]|undefined} Undefined when it is not a list — "unknown", never "none installed".
 */
function parseUnityEditors(result) {
  const envelope = readEnvelope(/** @type {any} */ ({ stderr: '', code: 0, ...result }));
  const items = envelope && envelope.success === true && envelope.data && envelope.data.items;
  if (!Array.isArray(items)) return undefined;
  /** @type {ListedUnityEditor[]} */
  const editors = [];
  for (const item of items) {
    if (!item || typeof item.version !== 'string' || item.installed === false) continue;
    /** @type {ListedUnityEditor} */
    const editor = { version: item.version, web: moduleNamesOf(item).some((name) => WEB_MODULE.test(name)) };
    if (item.default === true) editor.isDefault = true;
    editors.push(editor);
  }
  return editors.sort((a, b) => compareUnityVersions(b.version, a.version));
}

/**
 * Lists the editors now, blocking — for `codewrx doctor`.
 * @param {UnityCli} cli
 * @returns {ListedUnityEditor[]|undefined}
 */
function listUnityEditorsSync(cli) {
  try {
    const stdout = execFileSync(cli.path, LIST_ARGS, {
      encoding: 'utf8',
      timeout: LIST_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return parseUnityEditors({ stdout });
  } catch {
    return undefined;
  }
}

/** @param {UnityEditor} editor @returns {boolean} Whether a Unity Engine game can be built for the web with it. */
function canBuildWebPlayer(editor) {
  return editor.web && versionNumbers(editor.version)[0] >= MIN_WEB_PLAYER_MAJOR;
}

/**
 * Why an editor cannot build a web game, with the fix.
 * @param {UnityEditor} editor
 * @returns {string|undefined} Undefined when it can.
 */
function webBuildProblem(editor) {
  if (canBuildWebPlayer(editor)) return undefined;
  if (versionNumbers(editor.version)[0] < MIN_WEB_PLAYER_MAJOR) {
    return `Unity ${editor.version} is too old for Unity Engine web games: install Unity 6 or newer from the Unity Hub, with Web Build Support.`;
  }
  return `Unity ${editor.version} cannot build web games yet: it lacks Web Build Support. Add it in the Unity Hub: Installs → the editor's gear → Add modules → Web Build Support.`;
}

/**
 * The editor a new project is made with: the user's default editor, else the newest — but a game built for the web
 * takes one that can build it whenever there is one.
 * @param {ListedUnityEditor[]} editors - Newest first.
 * @param {{ needsWeb: boolean }} need
 * @returns {ListedUnityEditor|undefined}
 */
function pickUnityEditor(editors, { needsWeb }) {
  const capable = needsWeb ? editors.filter(canBuildWebPlayer) : [];
  const choices = capable.length ? capable : editors;
  return choices.find((editor) => editor.isDefault) || choices[0];
}

/**
 * Keeps what the helper knows about Unity current while it runs: a command-line tool installed after the helper
 * started is found, and so is an editor or a module.
 * @param {{
 *   cli?: UnityCli,
 *   findCli?: () => UnityCli|undefined,
 *   runProcess?: import('./run').RunProcess,
 *   onFound?: (cli: UnityCli) => void,
 *   now?: () => number,
 * }} options
 * @returns {{ cli: () => UnityCli|undefined, editors: () => Promise<ListedUnityEditor[]|undefined> }}
 */
function createUnityProbe({ cli: firstCli, findCli, runProcess = defaultRunProcess, onFound, now = Date.now }) {
  let known = firstCli;
  let lookedAt = now();
  /** @type {Promise<ListedUnityEditor[]|undefined>|undefined} */
  let listing;
  let listedAt = -Infinity;
  /** The last list that could be read: one failed look must not make installed editors disappear. @type {ListedUnityEditor[]|undefined} */
  let lastRead;

  const cli = () => {
    if (known || !findCli || now() - lookedAt < MISSING_CLI_EVERY_MS) return known;
    lookedAt = now();
    known = findCli();
    if (known && onFound) onFound(known);
    return known;
  };

  const list = async (/** @type {UnityCli} */ found) => {
    try {
      const result = await runProcess(found.path, LIST_ARGS, { cwd: process.cwd(), timeoutMs: LIST_TIMEOUT_MS });
      lastRead = (result.timedOut ? undefined : parseUnityEditors(result)) || lastRead;
    } catch {
      // keep the last list
    }
    return lastRead;
  };

  const editors = async () => {
    const found = cli();
    if (!found) return undefined;
    if (!listing || now() - listedAt >= EDITORS_EVERY_MS) {
      listedAt = now();
      listing = list(found);
    }
    return listing;
  };

  return { cli, editors };
}

/**
 * One editor in words, for a terminal line.
 * @param {UnityEditor} editor
 * @returns {string} For example `6000.7.1f1 (web builds)`.
 */
function unityEditorText(editor) {
  return `${editor.version} (${editor.web ? 'web builds' : 'no Web Build Support'})`;
}

module.exports = {
  createUnityProbe,
  listUnityEditorsSync,
  parseUnityEditors,
  pickUnityEditor,
  canBuildWebPlayer,
  webBuildProblem,
  compareUnityVersions,
  unityEditorText,
  EDITORS_EVERY_MS,
  MISSING_CLI_EVERY_MS,
};
