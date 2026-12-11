'use strict';

/**
 * `codewrx blender …` (plan T1): the bridge's Blender from a terminal — which Blender the bridge uses, and install,
 * update or remove of the Blender the bridge owns. The tiers are the helper's own (`blender.setup` in policy.js):
 * removing, and replacing a Blender the user installed, need `--yes`.
 */

const path = require('path');

const { readSettings } = require('../config');
const { classifyOperation } = require('../policy');
const { blenderStatus, installBlender, updateBlender, removeBlender } = require('./managed');
const { MIN_BLENDER_VERSION } = require('./discover');

const USAGE = `
codewrx blender — the Blender the Desktop Client Bridge uses (${MIN_BLENDER_VERSION} or newer)

Usage
  codewrx blender status                  Which Blender the bridge uses: path, version, usable, bridge-managed
  codewrx blender install [--root <dir>]  Install the newest stable official Blender (SHA-256 verified)
  codewrx blender update [--yes]          Update the bridge-managed Blender (--yes replaces one you installed)
  codewrx blender remove --yes            Remove the bridge-managed Blender (never one you installed)

Options
  --root <dir>      Install into this folder instead of the Applications folder (also CODEWRX_APPLICATIONS_DIR)
  --blender <path>  The Blender executable to check first (also the BLENDER env var)
  --yes             Allow removing, or replacing a Blender you installed
`;

/** The exit code of a command line that could not be understood (the usage is printed). */
const USAGE_EXIT_CODE = 2;
const SETUP_ACTIONS = new Set(['status', 'install', 'update', 'remove']);

/**
 * @typedef {{ command: string, root?: string, blender?: string, yes: boolean, help: boolean }} BlenderCliArgs
 * @typedef {{ write: (text: string) => void, error: (text: string) => void }} CliOutput
 */

/**
 * Parses `codewrx blender` arguments.
 * @param {string[]} argv
 * @returns {BlenderCliArgs}
 * @throws {Error} On an option without its value, an unknown option or a second command.
 */
function parseBlenderArgs(argv) {
  /** @type {BlenderCliArgs} */
  const parsed = { command: '', yes: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
      i += 1;
      return value;
    };
    if (arg === '-h' || arg === '--help') parsed.help = true;
    else if (arg === '--root') parsed.root = path.resolve(takeValue());
    else if (arg === '--blender') parsed.blender = path.resolve(takeValue());
    else if (arg === '--yes') parsed.yes = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.`);
    else if (!parsed.command) parsed.command = arg;
    else throw new Error(`Unexpected argument ${arg}.`);
  }
  return parsed;
}

/**
 * The status lines: the Blender in use (path, version, usable, managed), then every other Blender found.
 * @param {import('./managed').SetupOutcome} outcome
 * @returns {string[]}
 */
function statusLines(outcome) {
  const { blender, installs = [] } = outcome;
  if (!blender) return [`Blender: not found (${MIN_BLENDER_VERSION} or newer is needed) — run codewrx blender install`];
  const lines = [
    `Blender: ${blender.path}`,
    `Version: ${blender.version}`,
    `Usable:  ${blender.usable ? 'yes' : `no — ${blender.reason}`}`,
    `Managed: ${blender.managed ? 'yes (installed by the bridge)' : 'no (the bridge never updates or removes it without --yes)'}`,
  ];
  for (const other of installs.filter((install) => install.path !== blender.path)) {
    lines.push(`Also found: ${other.path} (${other.version}, ${other.usable ? 'usable' : `not usable — ${other.reason}`})`);
  }
  return lines;
}

/**
 * Runs `codewrx blender …`.
 * @param {string[]} argv - The arguments after `blender`.
 * @param {{ output?: CliOutput, settingsFile?: string, managedOptions?: import('./managed').ManagedOptions }} [deps]
 *   `managedOptions` replaces the computer for tests.
 * @returns {Promise<number>} The exit code.
 */
async function runBlenderCli(argv, deps = {}) {
  const output = deps.output || { write: (text) => console.log(text), error: (text) => console.error(text) };
  let args;
  try {
    args = parseBlenderArgs(argv);
  } catch (error) {
    output.error(`${/** @type {Error} */ (error).message}\n${USAGE}`);
    return USAGE_EXIT_CODE;
  }
  if (args.help || !args.command) {
    output.write(USAGE);
    return 0;
  }
  if (!SETUP_ACTIONS.has(args.command)) {
    output.error(`Unknown command "${args.command}".\n${USAGE}`);
    return USAGE_EXIT_CODE;
  }

  const settings = readSettings(deps.settingsFile);
  /** @type {import('./managed').ManagedOptions} */
  const options = {
    ...deps.managedOptions,
    settingsFile: deps.settingsFile,
    explicit: args.blender || settings.blender,
    root: args.root,
    replaceUserInstall: args.yes && args.command !== 'remove',
    onProgress: (line) => output.write(line),
  };
  const decision = classifyOperation({ kind: 'blender.setup', action: args.command, replaceUserInstall: options.replaceUserInstall });
  if (decision.tier === 'consent' && !args.yes) {
    output.error(`${args.command} needs --yes: it removes or replaces a Blender install.`);
    return 1;
  }

  if (args.command === 'status') {
    for (const line of statusLines(blenderStatus(options))) output.write(line);
    return 0;
  }
  const run = { install: installBlender, update: updateBlender, remove: removeBlender }[args.command];
  const outcome = await run(options);
  if (outcome.ok) output.write(outcome.text);
  else output.error(outcome.text);
  return outcome.ok ? 0 : 1;
}

module.exports = { runBlenderCli, parseBlenderArgs, statusLines, USAGE };
