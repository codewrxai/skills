'use strict';

const readline = require('readline');
const { StringDecoder } = require('string_decoder');

/**
 * Where questions are asked. Questions go to stderr, so `--json` output on stdout stays clean.
 * @typedef {object} Terminal
 * @property {NodeJS.ReadStream} input
 * @property {NodeJS.WritableStream} output
 */

/**
 * One value of a login to ask for.
 * @typedef {object} LoginQuestion
 * @property {string} name - The property the answer is returned under.
 * @property {string} label - Shown in front of the answer, e.g. `Password`.
 * @property {boolean} isHidden - True for a key or password.
 * @property {(answers: Record<string, string>) => boolean} [isNeeded] - Decides from the answers so far; default yes.
 */

const CTRL_C = '\x03';
const CTRL_D = '\x04';
const ESCAPE = '\x1b';
const BACKSPACE_CHARACTERS = ['\x7f', '\b'];
/** The first character that is not a control character. */
const FIRST_PRINTABLE_CHARACTER = ' ';

/** The user pressed Ctrl+C or closed the input instead of answering. */
class PromptCancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'PromptCancelledError';
  }
}

/**
 * The terminal of the running process.
 * @returns {Terminal}
 */
function processTerminal() {
  return { input: process.stdin, output: process.stderr };
}

/**
 * Asks for one line of text, shown while it is typed.
 * @param {string} question - Printed as it is; end it with a space.
 * @param {Terminal} [terminal]
 * @returns {Promise<string>} Without surrounding spaces.
 * @throws {PromptCancelledError} On Ctrl+C, or when the input ends.
 */
function askText(question, terminal = processTerminal()) {
  return new Promise((resolve, reject) => {
    const reader = readline.createInterface({ input: terminal.input, output: terminal.output });
    let answer = null;
    reader.on('SIGINT', () => {
      terminal.output.write('\n');
      reader.close();
    });
    reader.on('close', () => {
      if (answer === null) reject(new PromptCancelledError());
      else resolve(answer.trim());
    });
    reader.question(question, (line) => {
      answer = line;
      reader.close();
    });
  });
}

/**
 * Asks a yes/no question. Only `y` or `yes` is a yes; Enter, anything else and Ctrl+C are a no.
 * @param {string} question - Without the choices, e.g. `Deploy now?`.
 * @param {Terminal} [terminal]
 * @returns {Promise<boolean>}
 */
async function askYesNo(question, terminal = processTerminal()) {
  try {
    const answer = await askText(`${question} (y/N) `, terminal);
    return /^y(es)?$/i.test(answer);
  } catch (error) {
    if (error instanceof PromptCancelledError) return false;
    throw error;
  }
}

/**
 * Collects the characters of a hidden line. Arrow keys and the marks around pasted text arrive as escape sequences and
 * are left out.
 */
class HiddenLine {
  constructor() {
    /** @type {string[]} */
    this.characters = [];
    /** True between the start of an escape sequence and its last character. */
    this.isInEscapeSequence = false;
    /** The characters of the running escape sequence, after the escape itself. */
    this.escapeSequence = '';
  }

  /**
   * Takes one typed character that does not end the line.
   * @param {string} character
   */
  add(character) {
    if (this.isInEscapeSequence) this.continueEscapeSequence(character);
    else if (character === ESCAPE) this.isInEscapeSequence = true;
    else if (BACKSPACE_CHARACTERS.includes(character)) this.characters.pop();
    else if (character >= FIRST_PRINTABLE_CHARACTER) this.characters.push(character);
  }

  /**
   * Follows an escape sequence to its end: `ESC [ … letter`, `ESC O letter`, or one character after the escape.
   * @param {string} character
   */
  continueEscapeSequence(character) {
    this.escapeSequence += character;
    const isIntroducer = this.escapeSequence === '[' || this.escapeSequence === 'O';
    const isLongSequence = this.escapeSequence.startsWith('[');
    const isLastCharacter = isLongSequence ? /[@-~]/.test(character) : true;
    if (isIntroducer || !isLastCharacter) return;
    this.isInEscapeSequence = false;
    this.escapeSequence = '';
  }

  /** @returns {string} The line so far. */
  text() {
    return this.characters.join('');
  }
}

/**
 * Asks for a key or password. Nothing is shown while it is typed or pasted; Backspace and Ctrl+C work.
 * @param {string} question - Printed as it is; end it with a space.
 * @param {Terminal} [terminal] - `input` must be a terminal.
 * @returns {Promise<string>} The line exactly as typed.
 * @throws {PromptCancelledError} On Ctrl+C, on Ctrl+D, or when the input ends.
 */
function askHidden(question, terminal = processTerminal()) {
  const { input, output } = terminal;
  return new Promise((resolve, reject) => {
    const hiddenLine = new HiddenLine();
    const decoder = new StringDecoder('utf8');
    const wasRaw = input.isRaw === true;

    /** Gives the terminal back as it was, then settles. */
    const finish = (settle) => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      settle();
    };
    const cancel = () => finish(() => reject(new PromptCancelledError()));
    const onEnd = cancel;
    const onError = (error) => finish(() => reject(error));
    const onData = (chunk) => {
      const characters = [...(typeof chunk === 'string' ? chunk : decoder.write(chunk))];
      for (let i = 0; i < characters.length; i++) {
        const character = characters[i];
        if (character === CTRL_C || character === CTRL_D) return cancel();
        if (character === '\r' || character === '\n') {
          // Two lines pasted at once: the second one answers the next question.
          const nextLines = characters.slice(i + 1).join('').replace(/^\n/, '');
          finish(() => resolve(hiddenLine.text()));
          if (nextLines) input.unshift(Buffer.from(nextLines));
          return;
        }
        hiddenLine.add(character);
      }
    };

    // Raw mode comes before the question, so nothing typed early is shown.
    input.setRawMode(true);
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    output.write(question);
    input.resume();
  });
}

/**
 * Asks for a login: in a terminal question by question, otherwise one line per value from the input, so a script can
 * pipe the values in and no secret has to be an option.
 * @param {LoginQuestion[]} questions
 * @param {Terminal} [terminal]
 * @returns {Promise<Record<string, string>>} The answers by question name. Only the asked questions are present.
 * @throws {PromptCancelledError} When the user cancels.
 * @throws {Error} When an answer is empty, or the input has too few lines.
 */
async function askLogin(questions, terminal = processTerminal()) {
  const isTerminal = terminal.input.isTTY === true;
  const lineReader = isTerminal ? null : readline.createInterface({ input: terminal.input });
  const lines = lineReader && lineReader[Symbol.asyncIterator]();

  const readAnswer = async ({ label, isHidden }) => {
    if (isTerminal) return isHidden ? askHidden(`${label}: `, terminal) : askText(`${label}: `, terminal);
    const { value, done } = await lines.next();
    if (done) throw new Error(`${label} is missing. Without a terminal the values are read from the input, one per line: ${questions.map((question) => question.label).join(', ')}.`);
    return value;
  };

  /** @type {Record<string, string>} */
  const answers = {};
  try {
    for (const question of questions) {
      if (question.isNeeded && !question.isNeeded(answers)) continue;
      const answer = await readAnswer(question);
      if (!answer.trim()) throw new Error(`${question.label} is empty. Nothing was saved.`);
      answers[question.name] = answer;
    }
  } finally {
    if (lineReader) lineReader.close();
  }
  return answers;
}

module.exports = { askYesNo, askText, askHidden, askLogin, PromptCancelledError };
