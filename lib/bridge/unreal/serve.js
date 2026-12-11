'use strict';

/**
 * Serves a companion project's Wasm export where it is (plan T10, D-P11, D60: served, never copied), with the
 * `serve.py` packaging archives beside the game (the engine's own copy when it is missing), which sends the
 * isolation headers the game needs.
 *
 * The server runs detached and is recorded in `<project>/Saved/Bridge/serve.json` (pid and port), so the helper and
 * the local `codewrx unreal` commands see the same server, and a restarted helper finds the one it started.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { isLoopbackPortFree, firstFreePort } = require('./editor');
const { exportPaths, DEFAULT_SERVE_PORT } = require('./package');

/** Relative to the engine root: the engine's copy of the export server. */
const ENGINE_SERVE_SCRIPT = 'Engine/Platforms/Wasm/Build/Tools/web/serve.py';
/** The record of a running export server, relative to the project root. */
const SERVE_RECORD = 'Saved/Bridge/serve.json';
/** How long a starting server gets to answer. */
const SERVE_READY_TIMEOUT_MS = 20_000;
const SERVE_POLL_EVERY_MS = 250;
/** How long one readiness probe may take. */
const PROBE_TIMEOUT_MS = 2_000;

/**
 * @typedef {{ pid: number, port: number, startedAt: string }} ServeRecord
 * @typedef {{ ok: boolean, text: string, url?: string, port?: number, pid?: number }} ServeOutcome
 * @typedef {(file: string, args: string[], options: { cwd: string, logFile: string }) => { pid: number }} LaunchServer
 * @typedef {{
 *   launch?: LaunchServer,
 *   isPortFree?: (port: number) => Promise<boolean>,
 *   isAlive?: (pid: number) => boolean,
 *   kill?: (pid: number) => void,
 *   answers?: (url: string) => Promise<boolean>,
 *   sleep?: (delayMilliseconds: number) => Promise<void>,
 *   now?: () => number,
 *   platform?: string,
 *   pythonCommand?: string,
 * }} ServeDeps
 */

/** @type {LaunchServer} */
function launchDetachedServer(file, args, { cwd, logFile }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const output = fs.openSync(logFile, 'a');
  const child = spawn(file, args, { cwd, detached: true, stdio: ['ignore', output, output], shell: false, windowsHide: true });
  child.unref();
  fs.closeSync(output);
  return { pid: child.pid || 0 };
}

/**
 * Whether a process id is still running.
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * Stops a process, ignoring one that is already gone.
 * @param {number} pid
 */
function killProcess(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // gone already
  }
}

/**
 * Whether a URL answers with a success status.
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function urlAnswers(url) {
  try {
    const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * The `index.html` URL of an export served on a port.
 * @param {number} port
 * @returns {string}
 */
function indexUrl(port) {
  return `http://localhost:${port}/index.html`;
}

/**
 * Reads a project's serve record, or undefined.
 * @param {string} root
 * @returns {ServeRecord|undefined}
 */
function readServeRecord(root) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(root, SERVE_RECORD), 'utf8'));
    return Number.isInteger(record.pid) && Number.isInteger(record.port) ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The export server of every companion project.
 * @param {ServeDeps} [deps] - Replaces the computer for tests.
 */
function createExportServer(deps = {}) {
  const launch = deps.launch || launchDetachedServer;
  const isPortFree = deps.isPortFree || isLoopbackPortFree;
  const isAlive = deps.isAlive || isProcessAlive;
  const kill = deps.kill || killProcess;
  const answers = deps.answers || urlAnswers;
  const sleep = deps.sleep || ((/** @type {number} */ delayMilliseconds) => new Promise((resolve) => setTimeout(resolve, delayMilliseconds)));
  const now = deps.now || Date.now;
  const platform = deps.platform || process.platform;
  const pythonCommand = deps.pythonCommand || (platform === 'win32' ? 'python' : 'python3');

  /**
   * The project's live server record: its process runs. A record whose process is gone is deleted.
   * @param {string} root
   * @returns {ServeRecord|undefined}
   */
  const liveRecord = (root) => {
    const record = readServeRecord(root);
    if (!record) return undefined;
    if (isAlive(record.pid)) return record;
    fs.rmSync(path.join(root, SERVE_RECORD), { force: true });
    return undefined;
  };

  /**
   * Serves the project's export, or returns the server already serving it.
   * @param {import('./discover').UnrealProject} project
   * @param {import('./discover').UnrealEngineInfo} [engine] - Its `serve.py` is used when the export has none.
   * @returns {Promise<ServeOutcome>}
   */
  const start = async (project, engine) => {
    const running = liveRecord(project.root);
    if (running) return { ok: true, text: `The export of ${project.name} is already served at ${indexUrl(running.port)}.`, url: indexUrl(running.port), port: running.port, pid: running.pid };
    const { exportFolder, gameFolder, serveScript } = exportPaths(project.root);
    if (!fs.existsSync(path.join(gameFolder, 'index.html'))) {
      return { ok: false, text: `${project.name} has no packaged export yet (Export/Wasm/index.html) — package it with unreal_package first.` };
    }
    const script = serveScriptFor(serveScript, engine);
    if (!fs.existsSync(script)) return { ok: false, text: `No serve.py beside the export or in the engine (${ENGINE_SERVE_SCRIPT}).` };
    const port = await firstFreePort(DEFAULT_SERVE_PORT, isPortFree);
    const args = ['-I', '-B', script, '--root', gameFolder, '--port', String(port), '--log-json', path.join(exportFolder, 'serve-log.jsonl')];
    const { pid } = launch(pythonCommand, args, { cwd: exportFolder, logFile: path.join(project.root, 'Saved', 'Logs', 'BridgeServe.log') });
    const record = { pid, port, startedAt: new Date(now()).toISOString() };
    fs.mkdirSync(path.dirname(path.join(project.root, SERVE_RECORD)), { recursive: true });
    fs.writeFileSync(path.join(project.root, SERVE_RECORD), `${JSON.stringify(record, null, 2)}\n`);

    const deadline = now() + SERVE_READY_TIMEOUT_MS;
    while (now() < deadline) {
      if (await answers(indexUrl(port))) return { ok: true, text: `Serving the export of ${project.name} at ${indexUrl(port)} (in place, never copied).`, url: indexUrl(port), port, pid };
      if (!isAlive(pid)) break;
      await sleep(SERVE_POLL_EVERY_MS);
    }
    kill(pid);
    fs.rmSync(path.join(project.root, SERVE_RECORD), { force: true });
    return { ok: false, text: `The export server for ${project.name} did not answer on port ${port} (log: Saved/Logs/BridgeServe.log).` };
  };

  /**
   * Stops the project's export server.
   * @param {import('./discover').UnrealProject} project
   * @returns {ServeOutcome}
   */
  const stop = (project) => {
    const running = liveRecord(project.root);
    if (!running) return { ok: true, text: `The export of ${project.name} is not being served.` };
    kill(running.pid);
    fs.rmSync(path.join(project.root, SERVE_RECORD), { force: true });
    return { ok: true, text: `Stopped serving the export of ${project.name} (port ${running.port}).`, port: running.port, pid: running.pid };
  };

  /**
   * The project's export server, as a sentence.
   * @param {import('./discover').UnrealProject} project
   * @returns {ServeOutcome}
   */
  const status = (project) => {
    const running = liveRecord(project.root);
    if (!running) return { ok: true, text: `The export of ${project.name} is not being served.` };
    return { ok: true, text: `The export of ${project.name} is served at ${indexUrl(running.port)}.`, url: indexUrl(running.port), port: running.port, pid: running.pid };
  };

  /**
   * The hello's `unrealServe` for a project (D-P12).
   * @param {import('./discover').UnrealProject|undefined} project
   * @returns {import('../protocol').BridgeUnrealServe|undefined}
   */
  const helloOf = (project) => {
    if (!project) return undefined;
    const running = liveRecord(project.root);
    return running ? { running: true, origin: `http://localhost:${running.port}`, project: project.name } : { running: false, project: project.name };
  };

  return { start, stop, status, helloOf };
}

/**
 * The serve.py to run: the one beside the export, else the engine's, else the export's own path (which then does not
 * exist, and the caller refuses).
 * @param {string} exportServeScript
 * @param {import('./discover').UnrealEngineInfo|undefined} engine
 * @returns {string}
 */
function serveScriptFor(exportServeScript, engine) {
  if (fs.existsSync(exportServeScript) || !engine) return exportServeScript;
  return path.join(engine.root, ...ENGINE_SERVE_SCRIPT.split('/'));
}

module.exports = { createExportServer, readServeRecord, indexUrl, SERVE_RECORD, ENGINE_SERVE_SCRIPT };
