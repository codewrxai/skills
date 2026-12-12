'use strict';

/**
 * Serves a companion project's Wasm export where it is (plan T10, D-P11, D60: served, never copied), with the
 * `serve.py` packaging archives beside the game (the engine's own copy when it is missing), which sends the
 * isolation headers the game needs.
 *
 * The server runs detached and is recorded in `<project>/Saved/Bridge/serve.json` (pid and port), so the helper and
 * the local `codewrx unreal` commands see the same server, and a restarted helper finds the one it started.
 *
 * Every companion origin and preview pattern (`../preview-origins`, D3) is passed as `--allow-origin`, so the export
 * answers the paired App Builders' previews with CORS. A `serve.py` older than that flag exits with an argparse usage
 * error; the server is then started again without the flags and the out-of-date script is logged. Before starting,
 * the project's UnrealToolkit copy (`Tools/serve.py`, extracted with the plugin) replaces the export's `serve.py` when
 * they differ, so that retry is a rare fallback for companions created before the toolkit shipped it.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { isLoopbackPortFree, firstFreePort } = require('./editor');
const { exportPaths, DEFAULT_SERVE_PORT } = require('./package');
const { PROJECT_SERVE_TOOL } = require('./scaffold');
const log = require('../log');

/** Relative to the engine root: the engine's copy of the export server. */
const ENGINE_SERVE_SCRIPT = 'Engine/Platforms/Wasm/Build/Tools/web/serve.py';
/** The record of a running export server, relative to the project root. */
const SERVE_RECORD = 'Saved/Bridge/serve.json';
/** How long a starting server gets to answer. */
const SERVE_READY_TIMEOUT_MS = 20_000;
const SERVE_POLL_EVERY_MS = 250;
/** How long one readiness probe may take. */
const PROBE_TIMEOUT_MS = 2_000;
/** The flag that lets one origin or subdomain pattern load the export (repeatable). */
const ALLOW_ORIGIN_FLAG = '--allow-origin';
/** What argparse writes when a `serve.py` older than `--allow-origin` is given the flag. */
const UNKNOWN_ALLOW_ORIGIN = /unrecognized arguments:.*--allow-origin/;
/** The export server's log, relative to the project root. */
const SERVE_LOG = path.join('Saved', 'Logs', 'BridgeServe.log');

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
 *   allowOrigins?: () => string[],
 *   logger?: { info: (message: string) => void, error: (message: string) => void },
 * }} ServeDeps
 *   `allowOrigins` are the exact origins and subdomain patterns passed to `serve.py` as `--allow-origin`.
 * @typedef {{ ok: true, pid: number } | { ok: false, pid: number, rejectsAllowOrigin: boolean }} LaunchOutcome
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
 * The size of a file in bytes, 0 when it does not exist yet.
 * @param {string} file
 * @returns {number}
 */
function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * The text appended to a file from a byte offset, empty when it cannot be read.
 * @param {string} file
 * @param {number} offset
 * @returns {string}
 */
function textSince(file, offset) {
  try {
    return fs.readFileSync(file).subarray(offset).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * The out-of-date line logged when `serve.py` refuses `--allow-origin`.
 * @param {string} projectName
 * @returns {string}
 */
function outOfDateServeText(projectName) {
  return `The export server of ${projectName} is out of date: its serve.py does not take --allow-origin, so it was started without the allowed origins and a WebContainer preview cannot load it. Update the project's UnrealToolkit plugin (with its ${PROJECT_SERVE_TOOL}) and serve again.`;
}

/**
 * Replaces the export's `serve.py` with the project's UnrealToolkit copy when that copy exists and differs.
 * @param {string} root - The project root.
 * @param {string} exportServeScript - The export's `serve.py`.
 * @returns {boolean} True when the export's script was replaced (or added).
 */
function refreshExportServeScript(root, exportServeScript) {
  const toolkitScript = path.join(root, ...PROJECT_SERVE_TOOL.split('/'));
  if (!fs.existsSync(toolkitScript)) return false;
  const toolkitBytes = fs.readFileSync(toolkitScript);
  if (fs.existsSync(exportServeScript) && fs.readFileSync(exportServeScript).equals(toolkitBytes)) return false;
  fs.writeFileSync(exportServeScript, toolkitBytes);
  return true;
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
  const allowOrigins = deps.allowOrigins || (() => []);
  const logger = deps.logger || log;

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
   * Starts `serve.py` with the given arguments, records it and waits for it to answer. A server that never answers is
   * stopped and its record removed; the outcome says whether it refused `--allow-origin`.
   * @param {string} root - The project root.
   * @param {string} exportFolder - The working folder.
   * @param {string[]} args - The python arguments.
   * @param {number} port
   * @returns {Promise<LaunchOutcome>}
   */
  const launchAndWait = async (root, exportFolder, args, port) => {
    const logFile = path.join(root, SERVE_LOG);
    const logOffset = fileSize(logFile);
    const { pid } = launch(pythonCommand, args, { cwd: exportFolder, logFile });
    const record = { pid, port, startedAt: new Date(now()).toISOString() };
    fs.mkdirSync(path.dirname(path.join(root, SERVE_RECORD)), { recursive: true });
    fs.writeFileSync(path.join(root, SERVE_RECORD), `${JSON.stringify(record, null, 2)}\n`);

    const deadline = now() + SERVE_READY_TIMEOUT_MS;
    while (now() < deadline) {
      if (await answers(indexUrl(port))) return { ok: true, pid };
      if (!isAlive(pid)) break;
      await sleep(SERVE_POLL_EVERY_MS);
    }
    kill(pid);
    fs.rmSync(path.join(root, SERVE_RECORD), { force: true });
    return { ok: false, pid, rejectsAllowOrigin: UNKNOWN_ALLOW_ORIGIN.test(textSince(logFile, logOffset)) };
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
    if (refreshExportServeScript(project.root, serveScript)) {
      logger.info(`Replaced the export server of ${project.name} (Export/serve.py) with its UnrealToolkit copy (${PROJECT_SERVE_TOOL}, which takes --allow-origin).`);
    }
    const script = serveScriptFor(serveScript, engine);
    if (!fs.existsSync(script)) return { ok: false, text: `No serve.py beside the export or in the engine (${ENGINE_SERVE_SCRIPT}).` };
    const port = await firstFreePort(DEFAULT_SERVE_PORT, isPortFree);
    const baseArgs = ['-I', '-B', script, '--root', gameFolder, '--port', String(port), '--log-json', path.join(exportFolder, 'serve-log.jsonl')];
    const originArgs = allowOrigins().flatMap((origin) => [ALLOW_ORIGIN_FLAG, origin]);

    let outcome = await launchAndWait(project.root, exportFolder, [...baseArgs, ...originArgs], port);
    let outOfDate = false;
    if (!outcome.ok && outcome.rejectsAllowOrigin && originArgs.length > 0) {
      outOfDate = true;
      logger.error(outOfDateServeText(project.name));
      outcome = await launchAndWait(project.root, exportFolder, baseArgs, port);
    }
    if (!outcome.ok) return { ok: false, text: `The export server for ${project.name} did not answer on port ${port} (log: Saved/Logs/BridgeServe.log).` };
    const served = `Serving the export of ${project.name} at ${indexUrl(port)} (in place, never copied).`;
    const text = outOfDate ? `${served} ${outOfDateServeText(project.name)}` : served;
    return { ok: true, text, url: indexUrl(port), port, pid: outcome.pid };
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

module.exports = { createExportServer, readServeRecord, indexUrl, SERVE_RECORD, SERVE_LOG, PROJECT_SERVE_TOOL, ENGINE_SERVE_SCRIPT, ALLOW_ORIGIN_FLAG };
