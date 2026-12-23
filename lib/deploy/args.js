'use strict';

const { UsageError } = require('./usage-error');

/**
 * The options given on the command line. A property is present only when its option was given, so "not given" and
 * "given as empty" stay apart: the settings let every present option win over `deploy.json`.
 * @typedef {object} DeployOptions
 * @property {string} [config] - `deploy.json` to read.
 * @property {string} [target]
 * @property {string} [folder]
 * @property {string} [host]
 * @property {string} [region]
 * @property {string} [bucket]
 * @property {string} [remotePath] - May be empty: the bucket root.
 * @property {string} [cloudfront] - May be empty: no invalidation.
 * @property {string} [profile] - May be empty: ignore the target's profile.
 * @property {string} [endpoint]
 * @property {string} [cacheControl]
 * @property {string} [acl]
 * @property {boolean} [invalidate] - False with `--no-invalidate`.
 * @property {string} [address]
 * @property {string} [username]
 * @property {boolean} [secure]
 * @property {boolean} [binary]
 * @property {boolean} [passive]
 * @property {number} [timeout] - Seconds.
 * @property {boolean} [allowInvalidCertificate]
 * @property {string[]} [exclude]
 * @property {boolean} [dryRun]
 * @property {boolean} [yes]
 * @property {boolean} [force]
 * @property {boolean} [rehash]
 * @property {boolean} [refreshManifest] - False with `--no-manifest`.
 * @property {boolean} [check]
 * @property {boolean} [all] - Every saved login of the platform.
 * @property {boolean} [json]
 */

/**
 * A parsed `codewrx deploy …` command line.
 * @typedef {object} DeployArguments
 * @property {'aws'|'ftp'|'targets'|'login'|'logout'|'init'|'manifest'|'invalidate'|'help'} command
 * @property {'aws'|'ftp'|null} kind - The platform; null for the commands that have none.
 * @property {string|null} helpTopic - With `help`: the command to explain; null for the overview.
 * @property {boolean} isBare - True for `codewrx deploy` with nothing after it: help plus the targets found.
 * @property {DeployOptions} options
 */

/** The commands that are followed by `aws` or `ftp`. */
const COMMANDS_WITH_KIND = ['login', 'logout'];
/** Every word that may follow `codewrx deploy`. */
const COMMANDS = ['aws', 'ftp', 'targets', 'login', 'logout', 'init', 'manifest', 'invalidate', 'help'];
/** How each platform is named in a message. */
const PLATFORM_NAMES = { aws: 'AWS', ftp: 'FTP' };

/** Usage scopes (a command, with its platform where it takes one) that share options. */
const DEPLOYS = ['aws', 'ftp'];
const AWS_LOGINS = ['login aws', 'logout aws'];
const FTP_LOGINS = ['login ftp', 'logout ftp'];

/**
 * One option: how it is written, the property it sets, and the commands that accept it.
 * @typedef {object} OptionDefinition
 * @property {string} name - As typed, e.g. `--remote-path`.
 * @property {keyof DeployOptions} property
 * @property {string[]} scopes - The commands that accept it.
 * @property {string} [valueName] - Shown in messages, e.g. `<name>`. Present on an option that takes a value.
 * @property {boolean} [switchValue] - What an option without a value sets.
 * @property {boolean} [allowsEmpty] - The value may be empty, to clear what the target says.
 * @property {boolean} [repeatable] - Collects every value in a list.
 * @property {(text: string, name: string) => unknown} [parse] - Turns the text into the value; throws UsageError.
 */

/** @type {OptionDefinition[]} */
const OPTION_DEFINITIONS = [
  // Both platforms
  { name: '--config', property: 'config', valueName: '<file>', scopes: [...DEPLOYS, 'targets', 'invalidate', ...AWS_LOGINS, ...FTP_LOGINS] },
  { name: '--target', property: 'target', valueName: '<name>', scopes: [...DEPLOYS, 'invalidate', ...AWS_LOGINS, ...FTP_LOGINS] },
  { name: '--folder', property: 'folder', valueName: '<folder>', scopes: [...DEPLOYS, 'manifest'] },
  { name: '--host', property: 'host', valueName: '<url>', scopes: DEPLOYS, allowsEmpty: true },
  { name: '--exclude', property: 'exclude', valueName: '<pattern>', scopes: DEPLOYS, repeatable: true },
  { name: '--dry-run', property: 'dryRun', switchValue: true, scopes: [...DEPLOYS, 'invalidate'] },
  { name: '--yes', property: 'yes', switchValue: true, scopes: [...DEPLOYS, 'invalidate', 'login aws'] },
  { name: '--force', property: 'force', switchValue: true, scopes: DEPLOYS },
  { name: '--rehash', property: 'rehash', switchValue: true, scopes: [...DEPLOYS, 'manifest'] },
  { name: '--no-manifest', property: 'refreshManifest', switchValue: false, scopes: DEPLOYS },
  { name: '--json', property: 'json', switchValue: true, scopes: [...DEPLOYS, 'targets', 'manifest', 'invalidate'] },

  // AWS
  { name: '--region', property: 'region', valueName: '<region>', scopes: ['aws'] },
  { name: '--bucket', property: 'bucket', valueName: '<name>', scopes: ['aws', 'invalidate', ...AWS_LOGINS] },
  { name: '--remote-path', property: 'remotePath', valueName: '<path>', scopes: ['aws'], allowsEmpty: true },
  { name: '--cloudfront', property: 'cloudfront', valueName: '<id>', scopes: ['aws', 'invalidate'], allowsEmpty: true },
  { name: '--no-invalidate', property: 'invalidate', switchValue: false, scopes: ['aws'] },
  { name: '--profile', property: 'profile', valueName: '<name>', scopes: ['aws', 'invalidate', 'login aws'], allowsEmpty: true },
  { name: '--endpoint', property: 'endpoint', valueName: '<url>', scopes: ['aws', ...AWS_LOGINS] },
  { name: '--cache-control', property: 'cacheControl', valueName: '<value>', scopes: ['aws'], allowsEmpty: true },
  { name: '--acl', property: 'acl', valueName: '<acl>', scopes: ['aws'], allowsEmpty: true },

  // FTP
  { name: '--address', property: 'address', valueName: '<ftp://server/folder>', scopes: ['ftp', ...FTP_LOGINS] },
  { name: '--username', property: 'username', valueName: '<name>', scopes: ['ftp', 'login ftp'] },
  { name: '--secure', property: 'secure', switchValue: true, scopes: ['ftp'] },
  { name: '--no-secure', property: 'secure', switchValue: false, scopes: ['ftp'] },
  { name: '--binary', property: 'binary', switchValue: true, scopes: ['ftp'] },
  { name: '--ascii', property: 'binary', switchValue: false, scopes: ['ftp'] },
  { name: '--passive', property: 'passive', switchValue: true, scopes: ['ftp'] },
  { name: '--active', property: 'passive', switchValue: false, scopes: ['ftp'] },
  { name: '--timeout', property: 'timeout', valueName: '<seconds>', scopes: ['ftp'], parse: parseSeconds },
  { name: '--allow-invalid-certificate', property: 'allowInvalidCertificate', switchValue: true, scopes: ['ftp'] },

  // `codewrx deploy logout`
  { name: '--all', property: 'all', switchValue: true, scopes: ['logout aws', 'logout ftp'] },

  // `codewrx deploy manifest`
  { name: '--check', property: 'check', switchValue: true, scopes: ['manifest'] },
];

/** The option definitions by the name the user types. */
const OPTIONS_BY_NAME = new Map(OPTION_DEFINITIONS.map((definition) => [definition.name, definition]));

/** Options people try for a key or password; none exists, because options end up in shell history (D7). */
const SECRET_OPTION_NAMES = new Set([
  '--access-key', '--access-key-id', '--aws-access-key-id',
  '--secret-key', '--secret-access-key', '--aws-secret-access-key',
  '--session-token', '--token', '--password', '--pass',
]);

/**
 * Reads a number of seconds.
 * @param {string} text
 * @param {string} optionName - For the message.
 * @returns {number}
 * @throws {UsageError} When the text is not a number above zero.
 */
function parseSeconds(text, optionName) {
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds > 0) return seconds;
  throw new UsageError(`${optionName} needs a number of seconds above 0, e.g. ${optionName} 30`);
}

/**
 * Names where an option belongs, for the message that refuses it elsewhere.
 * @param {OptionDefinition} definition
 * @param {string} scope - The command it was given to.
 * @returns {string} e.g. "is an FTP option" or "belongs to `codewrx deploy manifest`".
 */
function describeOwner(definition, scope) {
  const platforms = DEPLOYS.filter((platform) => definition.scopes.includes(platform));
  if (platforms.length === 1 && !scope.endsWith(platforms[0])) return `is an ${PLATFORM_NAMES[platforms[0]]} option`;
  return `belongs to ${definition.scopes.map((scope) => `\`codewrx deploy ${scope}\``).join(', ')}`;
}

/**
 * Finds the definition of a typed option and checks that the command accepts it.
 * @param {string} name - The option without its value.
 * @param {string} scope - The command it was given to.
 * @returns {OptionDefinition}
 * @throws {UsageError} When the option is a secret, unknown, or belongs to another command.
 */
function findOption(name, scope) {
  if (SECRET_OPTION_NAMES.has(name)) {
    const kind = scope.includes('ftp') ? 'ftp' : 'aws';
    throw new UsageError(`${name} is not an option: keys and passwords would stay in your shell history. Save them once with \`codewrx deploy login ${kind}\`.`);
  }
  const definition = OPTIONS_BY_NAME.get(name);
  if (!definition) throw new UsageError(`Unknown option: ${name}`);
  if (!definition.scopes.includes(scope)) {
    throw new UsageError(`${name} ${describeOwner(definition, scope)}; \`codewrx deploy ${scope}\` does not take it.`);
  }
  return definition;
}

/**
 * Reads the options that follow the command words.
 * @param {string[]} words
 * @param {string} scope - The command, with its platform where it takes one.
 * @returns {DeployOptions}
 * @throws {UsageError}
 */
function parseOptions(words, scope) {
  /** @type {DeployOptions} */
  const options = {};
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith('-')) {
      throw new UsageError(`Unexpected word: ${word}. Put a value with spaces in quotes, and every value after its option.`);
    }
    const equalsIndex = word.indexOf('=');
    const name = equalsIndex === -1 ? word : word.slice(0, equalsIndex);
    const definition = findOption(name, scope);

    if (definition.switchValue !== undefined) {
      if (equalsIndex !== -1) throw new UsageError(`${name} takes no value.`);
      options[definition.property] = definition.switchValue;
      continue;
    }

    let text;
    if (equalsIndex !== -1) {
      text = word.slice(equalsIndex + 1);
    } else {
      i++;
      text = words[i];
      if (text === undefined || text.startsWith('-')) {
        throw new UsageError(`${name} needs a value: ${name} ${definition.valueName} (write ${name}=${definition.valueName} when it starts with a dash).`);
      }
    }
    // An unset shell variable gives an empty value; deploying with the default instead could reach the wrong place.
    if (!text.trim() && !definition.allowsEmpty) throw new UsageError(`${name} is empty: ${name} ${definition.valueName}`);

    const value = definition.parse ? definition.parse(text, name) : text;
    if (definition.repeatable) options[definition.property] = [...(options[definition.property] || []), value];
    else options[definition.property] = value;
  }
  return options;
}

/**
 * Builds the result that asks for help.
 * @param {string|undefined} topic - The command to explain; an unknown word gives the overview.
 * @param {boolean} isBare
 * @returns {DeployArguments}
 */
function helpArguments(topic, isBare = false) {
  const helpTopic = COMMANDS.includes(topic) && topic !== 'help' ? topic : null;
  return { command: 'help', kind: null, helpTopic, isBare, options: {} };
}

/**
 * Finds the platform a command works on, and how many words named it.
 * @param {string} command
 * @param {string|undefined} nextWord - The word after the command.
 * @returns {{ kind: 'aws'|'ftp'|null, wordCount: number }}
 * @throws {UsageError} When a needed platform is missing, or CloudFront is asked of FTP.
 */
function readKind(command, nextWord) {
  if (command === 'aws' || command === 'ftp') return { kind: command, wordCount: 0 };
  if (COMMANDS_WITH_KIND.includes(command)) {
    if (nextWord === 'aws' || nextWord === 'ftp') return { kind: nextWord, wordCount: 1 };
    throw new UsageError(`Say which login: \`codewrx deploy ${command} aws\` or \`codewrx deploy ${command} ftp\`.`);
  }
  if (command === 'invalidate') {
    if (nextWord === 'ftp') throw new UsageError('Only AWS deploys have a CloudFront invalidation: `codewrx deploy invalidate --target <name>`.');
    return { kind: 'aws', wordCount: nextWord === 'aws' ? 1 : 0 };
  }
  return { kind: null, wordCount: 0 };
}

/**
 * Checks the options of `login aws --profile`: a profile belongs to no bucket or target.
 * @param {DeployOptions} options
 * @throws {UsageError}
 */
function checkProfileLogin({ profile, bucket, target, config, endpoint }) {
  if (profile === undefined) return;
  // An unset shell variable must not save the keys somewhere else.
  if (!profile.trim()) throw new UsageError('--profile is empty: --profile <name>');
  if ([bucket, target, config, endpoint].some((value) => value !== undefined)) {
    throw new UsageError('--profile saves the keys in the AWS credentials file, not for a bucket or target. Pass --profile alone.');
  }
}

/**
 * Parses everything after `codewrx deploy`.
 * @param {string[]} argv
 * @returns {DeployArguments}
 * @throws {UsageError} When the platform is missing, or an option is unknown, misplaced or without its value.
 * @example parseDeployArgs(['aws', '--target', 'Production', '--dry-run'])
 */
function parseDeployArgs(argv) {
  if (!argv.length) return helpArguments(undefined, true);
  const [command, nextWord] = argv;
  if (command === 'help') return helpArguments(nextWord);
  if (argv.includes('--help') || argv.includes('-h')) return helpArguments(command);
  if (!COMMANDS.includes(command)) {
    const problem = command.startsWith('-') ? 'The kind of deploy comes first' : `Unknown deploy command: ${command}`;
    throw new UsageError(`${problem}. Say where to deploy: \`codewrx deploy aws …\` or \`codewrx deploy ftp …\`.`);
  }

  const { kind, wordCount } = readKind(command, nextWord);
  const scope = COMMANDS_WITH_KIND.includes(command) ? `${command} ${kind}` : command;
  const options = parseOptions(argv.slice(1 + wordCount), scope);
  if (command === 'manifest' && options.folder === undefined) {
    throw new UsageError('Say which folder holds the scenes: `codewrx deploy manifest --folder <folder>`.');
  }
  if (scope === 'login aws') checkProfileLogin(options);
  if (options.all && Object.keys(options).length > 1) {
    throw new UsageError('--all removes every saved login. Leave it out to remove only one.');
  }
  return { command, kind, helpTopic: null, isBare: false, options };
}

module.exports = { parseDeployArgs, OPTION_DEFINITIONS };
