'use strict';

/**
 * The Unity CLI contract the helper relies on: the Editor command names it calls itself, and how to read
 * what one CLI call printed, whatever the CLI version printed it as.
 *
 * Unity CLI 1.0.1 prints two shapes:
 *   - Most subcommands (`status`, `pipeline …`, `projects …`) print the envelope
 *     `{ success, command, data, errors[], warnings[] }` on stdout.
 *   - `unity command <name>` prints the Editor's result bare on stdout (exit 0), and a failure on stderr
 *     with an empty stdout and a non-zero exit: either `{"error": "…", "candidates": […]}` or text such as
 *     `error: RUNTIME_EXCEPTION: Runtime Error. Exception: boom` followed by a stack trace.
 * Older CLIs printed the envelope for `unity command` too. `readEnvelope` turns all of them into the envelope,
 * so every caller branches on `success` and reads `data` the same way.
 */

/**
 * The Editor commands the helper calls itself, by their Unity CLI 1.0.1 names (`unity command --query <group>`).
 * A two-word name is passed to the CLI as one argument (`unity command "editor status"`).
 */
const UNITY_COMMANDS = Object.freeze({
  editorStatus: 'editor status',
  listOpenScenes: 'scene list_open',
  evaluate: 'script eval',
  runScript: 'script run',
  packageAdd: 'package add',
  packageStatus: 'package status',
  captureGameView: 'capture game_view',
  captureSceneView: 'capture scene_view',
});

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

/** A stack-trace line (`  at Type.Method () [0x0] in file.cs:12`), dropped from failure text. */
const STACK_TRACE_LINE = /^\s+at\s/;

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
 * Whether a printed value is the CLI's envelope rather than a bare command result.
 * @param {any} value
 * @returns {boolean}
 */
function isEnvelope(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.success === 'boolean' && ('data' in value || 'errors' in value);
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
 * The envelope for a failed call that printed no envelope: its message from stderr (or stdout).
 * @param {import('./run').RunResult} res
 * @returns {{ success: false, data: any, errors: { message: string }[] }}
 */
function failureEnvelope(res) {
  const printedText = [res.stderr, res.stdout].map((text) => String(text || '').trim()).find(Boolean) || '';
  const parsed = tryParseJson(printedText);
  const printed = parsed ? parsed.value : undefined;
  if (printed && typeof printed === 'object' && typeof printed.error === 'string') {
    return { success: false, data: printed, errors: [{ message: jsonFailureMessage(printed) }] };
  }
  const message = textFailureMessage(printedText) || `unity exited with code ${res.code}`;
  return { success: false, data: null, errors: [{ message }] };
}

/**
 * One Unity CLI call's output as the envelope `{ success, data, errors[] }`:
 *   - an envelope on stdout is returned as is (any subcommand, any CLI version);
 *   - a non-zero exit without one is a failure, its message read from stderr;
 *   - a bare result on stdout with exit 0 is a success whose `data.result` is that result, where older CLIs put it.
 * Returns undefined when the call printed nothing readable and did not fail (or was stopped before it exited).
 * @param {import('./run').RunResult} res
 * @returns {any}
 */
function readEnvelope(res) {
  const parsed = tryParseJson(res.stdout);
  if (parsed && isEnvelope(parsed.value)) return parsed.value;
  const exitedWithFailure = typeof res.code === 'number' && res.code !== 0;
  if (exitedWithFailure) return failureEnvelope(res);
  if (!parsed) return undefined;
  // Older CLIs nested a command's result as `data.result`; a bare result is put in the same place.
  return { success: true, data: { result: parsed.value }, errors: [] };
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

module.exports = { UNITY_COMMANDS, readEnvelope, firstError, parseJsonExact };
