'use strict';

/**
 * The Unity CLI contract the helper relies on: the Editor command names it calls itself, how a command name goes on the
 * command line, and how to read what one CLI call printed, whatever the CLI version printed it as.
 *
 * Unity CLI 1.3.0 and 1.4.0 print two shapes:
 *   - Most subcommands (`status`, `pipeline editors`, `env`, `projects …`, `close`) and `unity command --detach` print
 *     the envelope `{ success, command, data, errors[], warnings[] }` on stdout.
 *   - `unity command <name>` prints the Editor's result bare on stdout (exit 0), and a failure as `error: <message>`
 *     (or `{"error": "…", "candidates": […]}`) on stderr with an empty stdout and the exit code: 6 the command ran
 *     and failed, 12 no Editor answered, 13 the Editor rejected the call, 14 timed out. A `script run` compile error
 *     is the exception: it still prints `{ result: null, diagnostics: […] }` on stdout and exits 6.
 * CLI 1.4.0 adds five exit codes: 10 the Editor did not become ready in time, 16 a job waits on a person to resume
 * it, 17 the Editor is busy (a busy main thread, which 1.3.0 reported as 6), 18 a dialog or prompt waits on a
 * person, 19 the command answered but part of its report could not be read (its result may still be printed).
 * Earlier 1.x CLIs printed the envelope for `unity command` too. `readEnvelope` turns all of them into one shape, so
 * every caller branches on `success` and `failure` and reads the result with `resultOf`.
 */

const { TOOLKIT_GROUP } = require('./command-names');

/**
 * The Editor commands the helper calls itself, by their Pipeline 1.x names (`unity command --query <group>`).
 * `commandArgv` puts a grouped name on the command line.
 */
const UNITY_COMMANDS = Object.freeze({
  editorStatus: 'editor status',
  saveAll: 'editor save_all',
  listOpenScenes: 'scene list_open',
  evaluate: 'script eval',
  runScript: 'script run',
  recompileScripts: 'script recompile',
  batch: 'job batch',
  waitFor: 'job wait',
  packageAdd: 'package add',
  packageRemove: 'package remove',
  packageResolve: 'package resolve',
  packageStatus: 'package status',
  captureGameView: 'capture game_view',
  captureSceneView: 'capture scene_view',
  toolkitAutomation: `${TOOLKIT_GROUP} automation`,
  toolkitExportLevel: `${TOOLKIT_GROUP} export_level`,
  toolkitDevServerStart: `${TOOLKIT_GROUP} devserver_start`,
  toolkitDevServerStatus: `${TOOLKIT_GROUP} devserver_status`,
});

/** The exit codes of a Unity CLI 1.3.0 / 1.4.0 call that the helper tells apart (`unity-cli-reference.md` §2, `unity --help`). */
const EXIT_CODES = Object.freeze({
  commandFailed: 6,
  readyTimeout: 10,
  noEditor: 12,
  rejected: 13,
  timedOut: 14,
  jobSuspended: 16,
  editorBusy: 17,
  awaitingInput: 18,
  partialResult: 19,
});

/**
 * What kind of failure an exit code reports.
 * @typedef {'command-failed'|'rejected'|'no-editor'|'timeout'|'ready-timeout'|'job-suspended'|'editor-busy'|'awaiting-input'|'partial-result'|'error'} CliFailure
 */

/** @type {ReadonlyMap<number, CliFailure>} */
const FAILURE_BY_EXIT_CODE = new Map([
  [EXIT_CODES.commandFailed, 'command-failed'],
  [EXIT_CODES.readyTimeout, 'ready-timeout'],
  [EXIT_CODES.noEditor, 'no-editor'],
  [EXIT_CODES.rejected, 'rejected'],
  [EXIT_CODES.timedOut, 'timeout'],
  [EXIT_CODES.jobSuspended, 'job-suspended'],
  [EXIT_CODES.editorBusy, 'editor-busy'],
  [EXIT_CODES.awaitingInput, 'awaiting-input'],
  [EXIT_CODES.partialResult, 'partial-result'],
]);

/**
 * One CLI call's output, read: `success`, the payload in `data` (a bare result sits in `data.result`), the errors,
 * the exit code, the failure kind (only when `success` is false) and whether the call printed its result bare.
 * @typedef {{
 *   success: boolean,
 *   data: any,
 *   errors: any[],
 *   exitCode?: number,
 *   failure?: CliFailure,
 *   bare: boolean,
 * }} CliOutcome
 */

/**
 * A command name as Unity CLI arguments: a grouped name goes as its group and its verb, the way a shell splits
 * `unity command editor status` (the form the Agent Reference verified on CLI 1.3.0, and CLI 1.4.0 keeps); a flat name is one argument.
 * @example commandArgv('editor.playmode start') // ['editor.playmode', 'start']
 * @param {string} name - A validated command name (no extra whitespace — validation refused that).
 * @returns {string[]}
 */
function commandArgv(name) {
  return name.split(' ');
}

/** Does this Node hand JSON.parse revivers the source text (Node 21+)? */
const REVIVER_HAS_SOURCE = (() => {
  let seen = false;
  JSON.parse('1', (_key, value, context) => {
    seen = Boolean(context && context.source === '1');
    return value;
  });
  return seen;
})();

/** At most this many suggested commands are named after a "No command named …" failure. */
const MAX_SUGGESTED_COMMANDS = 5;

/**
 * A stack-trace line, dropped from failure text: a frame (`  at Type.Method () [0x0] in file.cs:12`) or .NET's
 * `--- End of stack trace from previous location … ---` separator.
 */
const STACK_TRACE_LINE = /^\s+at\s|^\s*--- End of /;

/**
 * JSON.parse that keeps 64-bit integers exact: Unity instance ids (e.g. 568105584918862612) are beyond
 * Number's safe range, and a rounded id handed back to the model names a different object — or none.
 * They come back as strings, which is how the CLI passes them anyway.
 * @param {string} text
 * @returns {any}
 * @throws {SyntaxError} When the text is not JSON.
 */
function parseJsonExact(text) {
  if (REVIVER_HAS_SOURCE) {
    return JSON.parse(text, (_key, value, context) =>
      typeof value === 'number' && !Number.isSafeInteger(value) && context && /^-?\d+$/.test(context.source) ? context.source : value
    );
  }
  return JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"'));
}

/**
 * Parses printed text as JSON, or returns undefined when it is empty or not JSON.
 * @param {string|undefined} text
 * @returns {{ value: any } | undefined} The parsed value, boxed so a printed `null` is told apart from nothing.
 */
function tryParseJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return undefined;
  try {
    return { value: parseJsonExact(trimmed) };
  } catch {
    return undefined;
  }
}

/**
 * Whether a printed value is the CLI's envelope rather than a bare command result: only a string `command` beside a
 * boolean `success` marks one, so a bare result that happens to hold `success` / `data` keys is never misread.
 * @param {any} value
 * @returns {boolean}
 */
function isEnvelope(value) {
  return value !== null && typeof value === 'object' && typeof value.command === 'string' && typeof value.success === 'boolean';
}

/**
 * The failure sentence from a `{"error": …}` object, naming the commands the CLI suggests instead.
 * @param {{ error: string, candidates?: unknown }} printed
 * @returns {string}
 */
function jsonFailureMessage(printed) {
  const candidates = Array.isArray(printed.candidates) ? printed.candidates : [];
  const names = candidates
    .map((/** @type {any} */ candidate) => (candidate && typeof candidate.name === 'string' ? candidate.name : undefined))
    .filter(Boolean)
    .slice(0, MAX_SUGGESTED_COMMANDS);
  return names.length ? `${printed.error} Similar commands: ${names.join(', ')}.` : printed.error;
}

/**
 * The failure sentence from text output: the `error: ` prefix and the stack trace removed.
 * @param {string} text
 * @returns {string}
 */
function textFailureMessage(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !STACK_TRACE_LINE.test(line))
    .join('\n')
    .replace(/^error:\s*/i, '')
    .trim();
}

/**
 * The outcome of a failed call that printed no envelope: its message from stderr (or stdout), and whatever it printed
 * bare on stdout as `data.result` (a `script run` compile error prints its diagnostics there).
 * @param {import('./run').RunResult} res
 * @returns {{ success: false, data: any, errors: { message: string }[] }}
 */
function failureEnvelope(res) {
  const stderrText = String(res.stderr || '').trim();
  const printedText = stderrText || String(res.stdout || '').trim();
  const parsed = tryParseJson(printedText);
  const printed = parsed ? parsed.value : undefined;
  if (printed && typeof printed === 'object' && typeof printed.error === 'string') {
    return { success: false, data: printed, errors: [{ message: jsonFailureMessage(printed) }] };
  }
  const stdoutResult = tryParseJson(res.stdout);
  const data = stdoutResult ? { result: stdoutResult.value } : null;
  // A result printed on stdout with nothing on stderr (exit 19, a partial result) is the result, never the message.
  const messageText = stdoutResult && !stderrText ? '' : printedText;
  const message = textFailureMessage(messageText) || `unity exited with code ${res.code}`;
  return { success: false, data, errors: [{ message }] };
}

/**
 * The failure kind of an unsuccessful call: by its exit code, `error` for any other.
 * @param {number|undefined} exitCode
 * @returns {CliFailure}
 */
function failureOf(exitCode) {
  return (exitCode !== undefined && FAILURE_BY_EXIT_CODE.get(exitCode)) || 'error';
}

/**
 * A read envelope completed with the exit code, the failure kind and the shape it was printed in.
 * @param {{ success: boolean, data?: any, errors?: any[] }} envelope
 * @param {number|undefined} exitCode
 * @param {boolean} bare - Whether the result was printed bare (no envelope).
 * @returns {CliOutcome}
 */
function withOutcome(envelope, exitCode, bare) {
  const errors = Array.isArray(envelope.errors) ? envelope.errors : [];
  const outcome = { ...envelope, errors, exitCode, bare };
  return envelope.success === true ? outcome : { ...outcome, failure: failureOf(exitCode) };
}

/**
 * One Unity CLI call's output as a `CliOutcome`:
 *   - an envelope on stdout is read as it is (any subcommand, any CLI version, `--detach`'s `data.jobId` included);
 *   - a non-zero exit without one is a failure, its message read from stderr;
 *   - a bare result on stdout with exit 0 is a success whose `data.result` is that result, where older CLIs put it.
 * The failure kind comes from the exit code either way (CLI 1.3.0 and 1.4.0 print a "no Editor" envelope with exit 12).
 * Returns undefined when the call printed nothing readable and did not fail (or was stopped before it exited).
 * @param {import('./run').RunResult} res
 * @returns {CliOutcome|undefined}
 */
function readEnvelope(res) {
  const exitCode = typeof res.code === 'number' ? res.code : undefined;
  const parsed = tryParseJson(res.stdout);
  if (parsed && isEnvelope(parsed.value)) return withOutcome(parsed.value, exitCode, false);
  const exitedWithFailure = exitCode !== undefined && exitCode !== 0;
  if (exitedWithFailure) return withOutcome(failureEnvelope(res), exitCode, true);
  if (!parsed) return undefined;
  // Older CLIs nested a command's result as `data.result`; a bare result is put in the same place.
  return withOutcome({ success: true, data: { result: parsed.value }, errors: [] }, exitCode, true);
}

/**
 * The command's own result in a read outcome: the bare result first, else an envelope's `data.result`, else its `data`.
 * @param {CliOutcome|undefined} outcome
 * @returns {any}
 */
function resultOf(outcome) {
  if (!outcome) return undefined;
  const data = outcome.data;
  if (outcome.bare) return data ? data.result : undefined;
  return data && data.result !== undefined ? data.result : data;
}

/**
 * The first error message of an envelope, or a generic sentence when it carries none.
 * @param {any} env
 * @returns {string}
 */
function firstError(env) {
  const first = env && Array.isArray(env.errors) ? env.errors[0] : undefined;
  if (first && typeof first.message === 'string') return first.message;
  if (typeof first === 'string') return first;
  return 'Unity reported a failure.';
}

module.exports = {
  UNITY_COMMANDS,
  EXIT_CODES,
  commandArgv,
  isEnvelope,
  readEnvelope,
  resultOf,
  firstError,
  parseJsonExact,
};
