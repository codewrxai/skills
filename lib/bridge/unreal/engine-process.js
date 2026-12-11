'use strict';

/**
 * Runs the engine's long command-line tools for the companion project (plan T9, T10): the editor build, the headless
 * editor commandlets and RunUAT. Never through a shell (a Windows batch file goes through `cmd.exe /c`), always with
 * a hard timeout. Every output line, stdout and stderr alike, is written to a log file and handed to `onLine`, and the
 * last lines are kept so a failure can be explained from the log rather than only its exit code.
 */

const fs = require('fs');
const path = require('path');
const { spawn: defaultSpawn } = require('child_process');

/** How many of the last output lines a result keeps for failure reports. */
const TAIL_LINES = 400;
/** How long a cancelled or timed-out tool gets to stop before it is killed. */
const KILL_GRACE_MS = 10_000;

/**
 * @typedef {{ code: number|null, timedOut: boolean, aborted: boolean, tail: string[], logFile?: string }} EngineRunResult
 * @typedef {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs: number,
 *   signal?: AbortSignal,
 *   onLine?: (line: string) => void,
 *   logFile?: string,
 *   spawn?: typeof defaultSpawn,
 * }} EngineRunOptions
 * @typedef {(file: string, args: string[], options: EngineRunOptions) => Promise<EngineRunResult>} RunEngineProcess
 * @typedef {{ file: string, args: string[] }} EngineCommand
 */

/**
 * The command that runs one of the engine's scripts: a `.sh` script directly, a `.bat` file through `cmd.exe /c`.
 * @param {string} script - Absolute path of the script.
 * @param {string[]} args
 * @returns {EngineCommand}
 */
function scriptCommand(script, args) {
  if (/\.bat$/i.test(script)) return { file: 'cmd.exe', args: ['/d', '/c', script, ...args] };
  return { file: script, args };
}

/**
 * The engine's per-OS names and tool paths.
 * @param {string} engineRoot
 * @param {string} platform - A Node `process.platform` value.
 * @returns {{ hostPlatform: string, buildScript: string, runUat: string, editorCommand: string }}
 */
function engineTools(engineRoot, platform) {
  if (platform === 'win32') {
    const join = path.win32.join;
    return {
      hostPlatform: 'Win64',
      buildScript: join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'Build.bat'),
      runUat: join(engineRoot, 'Engine', 'Build', 'BatchFiles', 'RunUAT.bat'),
      editorCommand: join(engineRoot, 'Engine', 'Binaries', 'Win64', 'UnrealEditor-Cmd.exe'),
    };
  }
  const hostFolder = platform === 'darwin' ? 'Mac' : 'Linux';
  const join = path.posix.join;
  return {
    hostPlatform: hostFolder,
    buildScript: join(engineRoot, 'Engine/Build/BatchFiles', hostFolder, 'Build.sh'),
    runUat: join(engineRoot, 'Engine/Build/BatchFiles/RunUAT.sh'),
    editorCommand: join(engineRoot, 'Engine/Binaries', hostFolder, 'UnrealEditor-Cmd'),
  };
}

/**
 * Runs one engine tool to completion (see the file comment).
 * @type {RunEngineProcess}
 */
function runEngineProcess(file, args, { cwd, env, timeoutMs, signal, onLine, logFile, spawn = defaultSpawn }) {
  return new Promise((resolve) => {
    /** @type {string[]} */
    const tail = [];
    let partial = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    /** @type {fs.WriteStream|undefined} */
    let logStream;
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      logStream = fs.createWriteStream(logFile, { flags: 'w' });
    }

    /** @param {string} line */
    const takeLine = (line) => {
      const trimmed = line.replace(/\r$/, '');
      if (!trimmed.trim()) return;
      tail.push(trimmed);
      if (tail.length > TAIL_LINES) tail.shift();
      if (!onLine) return;
      try {
        onLine(trimmed);
      } catch {
        // a progress sink must never break the run
      }
    };
    /** @param {Buffer} chunk */
    const takeChunk = (chunk) => {
      if (logStream) logStream.write(chunk);
      partial += chunk.toString('utf8');
      const lines = partial.split('\n');
      partial = lines.pop() || '';
      for (const line of lines) takeLine(line);
    };

    /** @type {import('child_process').ChildProcess} */
    let child;
    try {
      child = spawn(file, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      if (logStream) logStream.end();
      const message = error instanceof Error ? error.message : String(error);
      resolve({ code: null, timedOut, aborted, tail: [message], logFile });
      return;
    }

    /** @type {NodeJS.Timeout|undefined} */
    let killTimer;
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, KILL_GRACE_MS);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    if (child.stdout) child.stdout.on('data', takeChunk);
    if (child.stderr) child.stderr.on('data', takeChunk);

    /** @param {number|null} code @param {string} [spawnError] */
    const finish = (code, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (partial) takeLine(partial);
      if (spawnError) takeLine(spawnError);
      const result = { code, timedOut, aborted, tail, logFile };
      if (logStream) logStream.end(() => resolve(result));
      else resolve(result);
    };
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));
  });
}

module.exports = { runEngineProcess, scriptCommand, engineTools, TAIL_LINES };
