'use strict';

/**
 * The Blender the bridge owns (plan T1, assumption 3): status, install, update and remove.
 *
 * - Install and update download the newest stable Blender ≥ 5.3 from download.blender.org, verify its published
 *   SHA-256, extract it into a staging folder BESIDE the target and swap it in only once complete (the
 *   `installReference` pattern), so a failed download, checksum or extraction leaves any existing Blender untouched.
 * - Every install the bridge makes is recorded as `managedBlender {path, version, installedAt}` in `bridge.json`.
 * - A Blender the user installed is never replaced without `replaceUserInstall: true` (consent in the chat, `--yes`
 *   in a terminal); remove only ever deletes the recorded install.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { readSettings, saveManagedBlender, bridgeConfigPath } = require('../config');
const { runProcess: defaultRunProcess } = require('../unity/run');
const { helperTier } = require('../unity/guard');
const { capText, isSafeJobId } = require('../protocol');
const defaultLog = require('../log');
const { discoverBlender, listBlenderInstalls, versionFromOutput, unusableReason, MIN_BLENDER_VERSION } = require('./discover');
const { findLatestRelease } = require('./release-index');
const { downloadVerified, extractArchive } = require('./archive');
const {
  compareVersions,
  executableIn,
  installDirOf,
  installTarget,
  isBlenderInstallDir,
  launcherEntryPath,
  overrideRoot,
} = require('./install-locations');

/** The sentence when update or install would overwrite a Blender the bridge did not install. */
const REPLACE_NEEDS_CONSENT = (/** @type {string} */ dir) =>
  `A Blender the bridge did not install is at ${dir}. Replacing it needs your consent (replaceUserInstall: true, or --yes in a terminal); nothing was changed.`;
/** The sentence when update finds no bridge-installed Blender. */
const UPDATE_UNRECORDED =
  'The bridge has not installed a Blender, so it updates none: a Blender you installed is only replaced with your consent (replaceUserInstall: true, or --yes in a terminal). Run install to add one.';
/** The sentence when remove finds no bridge-installed Blender. */
const NOTHING_TO_REMOVE = 'The bridge has not installed a Blender, so nothing was removed (a Blender you installed is never removed).';
const DOWNLOADS_FOLDER = 'downloads';
const PROGRESS_LINE_MAX_CHARS = 500;
/** A fresh Blender's first `--version` can take a while (macOS verifies the app on first launch). */
const FIRST_RUN_TIMEOUT_MS = 120_000;

/**
 * @typedef {import('./discover').BlenderInstall} BlenderInstall
 * @typedef {import('../config').ManagedBlender} ManagedBlender
 * @typedef {{
 *   settingsFile?: string,
 *   platform?: string,
 *   arch?: string,
 *   env?: Record<string, string|undefined>,
 *   home?: string,
 *   explicit?: string,
 *   root?: string,
 *   replaceUserInstall?: boolean,
 *   exec?: import('./discover').Exec,
 *   fetchText?: import('./release-index').FetchText,
 *   fetchImpl?: import('./archive').FetchLike,
 *   runProcess?: import('../unity/run').RunProcess,
 *   isWritable?: (folder: string) => boolean,
 *   systemApplicationsDir?: string,
 *   listDir?: (folder: string) => string[],
 *   downloadsDir?: string,
 *   now?: () => number,
 *   onProgress?: (line: string) => void,
 * }} ManagedOptions
 *   Everything the computer supplies, injectable for tests. `root` replaces the Applications root (`--root`).
 * @typedef {{ ok: boolean, changed: boolean, text: string, blender?: BlenderInstall, installs?: BlenderInstall[], managedBlender?: ManagedBlender }} SetupOutcome
 *   `changed` is true when the install on disk changed (the helper then re-discovers and sends a new hello).
 */

/**
 * Fills in the computer's own values for every option a caller left out.
 * @param {ManagedOptions} options
 */
function resolveOptions(options) {
  return {
    ...options,
    settingsFile: options.settingsFile || bridgeConfigPath(),
    platform: options.platform || process.platform,
    arch: options.arch || process.arch,
    env: options.env || process.env,
    home: options.home || os.homedir(),
    runProcess: options.runProcess || defaultRunProcess,
    now: options.now || Date.now,
    onProgress: options.onProgress || (() => {}),
  };
}

/**
 * The discovery options for these settings: the recorded install comes right after `--blender` and `BLENDER`.
 * @param {ReturnType<typeof resolveOptions>} resolved
 * @param {ManagedBlender|undefined} managedBlender
 * @returns {import('./discover').DiscoverOptions}
 */
function discoveryOptions(resolved, managedBlender) {
  return {
    explicit: resolved.explicit,
    managedPath: managedBlender && managedBlender.path,
    platform: resolved.platform,
    env: resolved.env,
    home: resolved.home,
    exec: resolved.exec,
    systemApplicationsDir: resolved.systemApplicationsDir,
    listDir: resolved.listDir,
  };
}

/**
 * The install folder of the recorded Blender, or undefined.
 * @param {ManagedBlender|undefined} managedBlender
 * @param {string} platform
 * @returns {string|undefined}
 */
function recordedDir(managedBlender, platform) {
  return managedBlender ? installDirOf(managedBlender.path, platform) : undefined;
}

/**
 * The Applications root a recorded install lives in, so an update lands beside it.
 * @param {string} dir - The recorded install folder.
 * @param {string} platform
 * @returns {string}
 */
function rootOfInstallDir(dir, platform) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  // Windows nests the versioned folder in `Blender Foundation`.
  return platform === 'win32' ? paths.dirname(paths.dirname(dir)) : paths.dirname(dir);
}

/**
 * Which Blender the bridge uses, every Blender found, and the recorded install.
 * @param {ManagedOptions} [options]
 * @returns {SetupOutcome}
 */
function blenderStatus(options = {}) {
  const resolved = resolveOptions(options);
  const { managedBlender } = readSettings(resolved.settingsFile);
  const installs = listBlenderInstalls(discoveryOptions(resolved, managedBlender));
  const blender = installs.find((install) => install.usable) || installs[0];
  /** @type {SetupOutcome} */
  const outcome = { ok: true, changed: false, text: statusSentence(blender), installs };
  if (blender) outcome.blender = blender;
  if (managedBlender) outcome.managedBlender = managedBlender;
  return outcome;
}

/**
 * One sentence on the Blender in use.
 * @param {BlenderInstall|undefined} blender
 * @returns {string}
 */
function statusSentence(blender) {
  if (!blender) return `No Blender was found; install Blender ${MIN_BLENDER_VERSION} or newer with blender.setup install.`;
  const owner = blender.managed ? 'bridge-managed' : 'not bridge-managed';
  if (!blender.usable) return `Blender ${blender.version} at ${blender.path} is not usable (${blender.reason}); ${owner}. Install ${MIN_BLENDER_VERSION} or newer with blender.setup install.`;
  return `Blender ${blender.version} at ${blender.path} is usable; ${owner}.`;
}

/**
 * Installs the newest stable Blender ≥ 5.3. When a usable Blender is already found (and no `--root` override is
 * given) nothing is installed; an existing Blender at the target that the bridge did not install is replaced only
 * with `replaceUserInstall`.
 * @param {ManagedOptions} [options]
 * @returns {Promise<SetupOutcome>}
 */
async function installBlender(options = {}) {
  const resolved = resolveOptions(options);
  const { managedBlender } = readSettings(resolved.settingsFile);
  const hasOverride = Boolean(overrideRoot(resolved.env, resolved.root));
  if (!hasOverride && !resolved.replaceUserInstall) {
    const found = discoverBlender(discoveryOptions(resolved, managedBlender));
    if (found && found.usable) {
      return { ok: true, changed: false, text: `Blender ${found.version} at ${found.path} is already usable; nothing was installed.`, blender: found };
    }
  }
  return installLatest(resolved, { root: resolved.root, managedBlender });
}

/**
 * Updates the bridge's own Blender to the newest stable release. A Blender the bridge did not install is replaced
 * only with `replaceUserInstall` (it is then installed at the platform's target, as install does).
 * @param {ManagedOptions} [options]
 * @returns {Promise<SetupOutcome>}
 */
async function updateBlender(options = {}) {
  const resolved = resolveOptions(options);
  const { managedBlender } = readSettings(resolved.settingsFile);
  if (!managedBlender) {
    if (!resolved.replaceUserInstall) return { ok: false, changed: false, text: UPDATE_UNRECORDED };
    return installLatest(resolved, { root: resolved.root, managedBlender });
  }
  const currentDir = /** @type {string} */ (recordedDir(managedBlender, resolved.platform));
  const root = resolved.root || rootOfInstallDir(currentDir, resolved.platform);
  return installLatest(resolved, { root, managedBlender });
}

/**
 * Removes the Blender the bridge installed — only the recorded folder — and forgets it.
 * @param {ManagedOptions} [options]
 * @returns {Promise<SetupOutcome>}
 */
async function removeBlender(options = {}) {
  const resolved = resolveOptions(options);
  const { managedBlender } = readSettings(resolved.settingsFile);
  if (!managedBlender) return { ok: false, changed: false, text: NOTHING_TO_REMOVE };
  const dir = /** @type {string} */ (recordedDir(managedBlender, resolved.platform));
  if (!isBlenderInstallDir(dir, resolved.platform)) {
    return { ok: false, changed: false, text: `The recorded Blender folder ${dir} does not look like a Blender install, so it was not removed.` };
  }
  fs.rmSync(dir, { recursive: true, force: true });
  removeLauncherEntry(resolved, managedBlender.path);
  saveManagedBlender(undefined, resolved.settingsFile);
  return { ok: true, changed: true, text: `Removed the bridge-managed Blender ${managedBlender.version} at ${dir}.` };
}

/**
 * Downloads, verifies, stages and swaps in the newest release at the target for `root`, then records it.
 * @param {ReturnType<typeof resolveOptions>} resolved
 * @param {{ root?: string, managedBlender?: ManagedBlender }} where
 * @returns {Promise<SetupOutcome>}
 */
async function installLatest(resolved, { root, managedBlender }) {
  const { platform, env, home } = resolved;
  let release;
  try {
    release = await findLatestRelease({ platform, arch: resolved.arch, minimum: MIN_BLENDER_VERSION, fetchText: resolved.fetchText });
  } catch (error) {
    return { ok: false, changed: false, text: `Could not read the Blender releases: ${messageOf(error)}` };
  }
  const target = installTarget({ platform, env, home, version: release.version, root, isWritable: resolved.isWritable, systemApplicationsDir: resolved.systemApplicationsDir });
  const previousDir = recordedDir(managedBlender, platform);
  const isOwnTarget = target.dir === previousDir;
  if (isOwnTarget && managedBlender && compareVersions(managedBlender.version, release.version) >= 0) {
    return { ok: true, changed: false, text: `The bridge-managed Blender ${managedBlender.version} at ${target.dir} is up to date.` };
  }
  if (fs.existsSync(target.dir) && !isOwnTarget && !resolved.replaceUserInstall) {
    return { ok: false, changed: false, text: REPLACE_NEEDS_CONSENT(target.dir) };
  }

  try {
    await stageAndSwap(resolved, release, target);
  } catch (error) {
    return { ok: false, changed: false, text: messageOf(error) };
  }
  if (previousDir && !isOwnTarget && isBlenderInstallDir(previousDir, platform)) fs.rmSync(previousDir, { recursive: true, force: true });
  if (!overrideRoot(env, resolved.root)) await writeLauncherEntry(resolved, target.executable);
  /** @type {ManagedBlender} */
  const record = { path: target.executable, version: release.version, installedAt: new Date(resolved.now()).toISOString() };
  saveManagedBlender(record, resolved.settingsFile);
  return {
    ok: true,
    changed: true,
    text: `Installed Blender ${release.version} at ${target.dir} (official build, SHA-256 verified; bridge-managed).`,
    blender: { path: target.executable, version: release.version, usable: true, managed: true },
    managedBlender: record,
  };
}

/**
 * Downloads and verifies the archive, extracts it into a staging folder beside the target, checks the staged
 * Blender answers with a usable version, then swaps it in. Any failure removes the download and the staging folder
 * and leaves the target as it was.
 * @param {ReturnType<typeof resolveOptions>} resolved
 * @param {import('./release-index').BlenderRelease} release
 * @param {import('./install-locations').InstallTarget} target
 * @returns {Promise<void>}
 * @throws {Error} With a sentence on any failure.
 */
async function stageAndSwap(resolved, release, target) {
  const downloadsDir = resolved.downloadsDir || path.join(path.dirname(resolved.settingsFile), DOWNLOADS_FOLDER);
  const parent = path.dirname(target.dir);
  const stagingDir = path.join(parent, `.${path.basename(target.dir)}.staging-${process.pid}`);
  resolved.onProgress(`Downloading ${release.fileName}`);
  const archive = await downloadVerified({
    url: release.url,
    destination: path.join(downloadsDir, release.fileName),
    sha256: release.sha256,
    fetchImpl: resolved.fetchImpl,
    onProgress: resolved.onProgress,
  });
  try {
    fs.mkdirSync(parent, { recursive: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
    resolved.onProgress(`Checksum verified; extracting ${release.fileName}`);
    const extracted = await extractArchive({ archive, kind: release.kind, stagingDir, platform: resolved.platform, runProcess: resolved.runProcess });
    verifyStaged(resolved, executableIn(extracted, resolved.platform));
    swapIn(extracted, target.dir);
  } finally {
    fs.rmSync(archive, { force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * Checks the staged Blender exists and answers `--version` with a usable version.
 * @param {ReturnType<typeof resolveOptions>} resolved
 * @param {string} executable
 * @throws {Error} When it is missing, does not answer or is too old.
 */
function verifyStaged(resolved, executable) {
  if (!fs.existsSync(executable)) throw new Error(`The Blender archive has no ${path.basename(executable)} where it was expected; nothing was installed.`);
  const output = resolved.exec ? resolved.exec(executable, ['--version']) : runVersion(executable);
  const version = versionFromOutput(output);
  if (!version) throw new Error('The downloaded Blender did not answer --version; nothing was installed.');
  const reason = unusableReason(version);
  if (reason) throw new Error(`The downloaded Blender is not usable (${reason}); nothing was installed.`);
}

/**
 * Runs `<executable> --version`, or undefined when it fails.
 * @param {string} executable
 * @returns {string|undefined}
 */
function runVersion(executable) {
  try {
    return execFileSync(executable, ['--version'], { encoding: 'utf8', timeout: FIRST_RUN_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return undefined;
  }
}

/**
 * Moves a staged folder into place: the old target is renamed aside, the staged one renamed in, then the old one is
 * deleted. When the second rename fails the old target is put back.
 * @param {string} staged
 * @param {string} targetDir
 * @throws {Error} When the swap cannot be made.
 */
function swapIn(staged, targetDir) {
  const aside = path.join(path.dirname(targetDir), `.${path.basename(targetDir)}.old-${process.pid}`);
  fs.rmSync(aside, { recursive: true, force: true });
  const hadTarget = fs.existsSync(targetDir);
  if (hadTarget) fs.renameSync(targetDir, aside);
  try {
    fs.renameSync(staged, targetDir);
  } catch (error) {
    if (hadTarget) fs.renameSync(aside, targetDir);
    throw error;
  }
  fs.rmSync(aside, { recursive: true, force: true });
}

/**
 * Adds the launcher entry so the user opens the installed Blender like any app: the Linux `.desktop` file or the
 * Windows Start Menu shortcut. Best effort — a missing launcher never fails the install.
 * @param {ReturnType<typeof resolveOptions>} resolved
 * @param {string} executable
 * @returns {Promise<void>}
 */
async function writeLauncherEntry(resolved, executable) {
  const entry = launcherEntryPath(resolved);
  if (!entry) return;
  try {
    if (resolved.platform === 'linux') {
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, desktopEntry(executable));
      return;
    }
    const quote = (/** @type {string} */ value) => `'${value.replace(/'/g, "''")}'`;
    const command = `$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut(${quote(entry)}); $shortcut.TargetPath = ${quote(executable)}; $shortcut.Save()`;
    await resolved.runProcess('powershell', ['-NoProfile', '-NonInteractive', '-Command', command]);
  } catch {
    // best effort: Blender itself is installed
  }
}

/**
 * The Linux `.desktop` entry for an installed Blender.
 * @param {string} executable
 * @returns {string}
 */
function desktopEntry(executable) {
  const dir = path.posix.dirname(executable);
  return ['[Desktop Entry]', 'Type=Application', 'Name=Blender', 'Comment=3D modelling and rendering', `Exec="${executable}" %f`, `Icon=${dir}/blender.svg`, 'Terminal=false', 'Categories=Graphics;3DGraphics;', 'MimeType=application/x-blender;', ''].join('\n');
}

/**
 * Removes the launcher entry the bridge wrote for this executable (a `.desktop` file naming another Blender stays).
 * @param {ReturnType<typeof resolveOptions>} resolved
 * @param {string} executable
 */
function removeLauncherEntry(resolved, executable) {
  const entry = launcherEntryPath(resolved);
  if (!entry || !fs.existsSync(entry)) return;
  const isOurs = resolved.platform !== 'linux' || fs.readFileSync(entry, 'utf8').includes(executable);
  if (isOurs) fs.rmSync(entry, { force: true });
}

/**
 * The hello's `blender` for an install: no path, so the full path never leaves this computer (the hello rule).
 * @param {BlenderInstall|undefined} install
 * @returns {{ version: string, usable: boolean, managed: boolean, reason?: string }|undefined}
 */
function blenderHelloOf(install) {
  if (!install) return undefined;
  /** @type {{ version: string, usable: boolean, managed: boolean, reason?: string }} */
  const hello = { version: install.version, usable: install.usable, managed: install.managed };
  if (install.reason) hello.reason = install.reason;
  return hello;
}

/**
 * Runs a `blender.setup` job: tiers first (remove and replacing a user install need consent), then the action.
 * When the install on disk changed, `onChanged` re-discovers Blender so the next hello carries the new one.
 * @param {import('../protocol').BridgeDispatch} dispatch
 * @param {{
 *   emit: (event: import('../protocol').BridgeJobEvent) => Promise<void>,
 *   managedOptions?: ManagedOptions,
 *   onChanged?: () => void,
 *   log?: { op: (tier: string, label: string) => void },
 * }} deps
 * @returns {Promise<void>}
 */
async function executeBlenderSetup(dispatch, { emit, managedOptions = {}, onChanged, log = defaultLog }) {
  const jobId = dispatch.jobId;
  if (!isSafeJobId(jobId)) return;
  const op = /** @type {{ action: string, replaceUserInstall?: boolean }} */ (/** @type {unknown} */ (dispatch.op));
  const tier = helperTier(dispatch, {}, {});
  if (!tier.ok) {
    await emit({ jobId, type: 'refused', reason: tier.reason });
    return;
  }
  await emit({ jobId, type: 'started' });
  log.op(tier.tier, `blender.setup ${op.action}`);
  /** @param {string} line */
  const onProgress = (line) => void emit({ jobId, type: 'progress', line: capText(line, PROGRESS_LINE_MAX_CHARS) }).catch(() => undefined);
  const options = { ...managedOptions, replaceUserInstall: op.replaceUserInstall === true, onProgress };
  const outcome = await runSetupAction(op.action, options);
  if (outcome.changed && onChanged) onChanged();
  await emit({ jobId, type: 'final', result: { ok: outcome.ok, text: capText(outcome.text) } });
}

/**
 * Runs one setup action; status answers without the local path.
 * @param {string} action
 * @param {ManagedOptions} options
 * @returns {Promise<SetupOutcome>}
 */
async function runSetupAction(action, options) {
  if (action === 'install') return installBlender(options);
  if (action === 'update') return updateBlender(options);
  if (action === 'remove') return removeBlender(options);
  const status = blenderStatus(options);
  return { ...status, text: helloStatusSentence(status.blender) };
}

/**
 * The status sentence for the App Builder: version, usable and managed, without the local path.
 * @param {BlenderInstall|undefined} blender
 * @returns {string}
 */
function helloStatusSentence(blender) {
  if (!blender) return `No Blender was found on this computer. Run blender.setup install to install Blender ${MIN_BLENDER_VERSION} or newer.`;
  const owner = blender.managed ? 'installed by the bridge' : 'installed by the user (replaced or removed only with consent)';
  if (!blender.usable) return `Blender ${blender.version} is not usable (${blender.reason}); ${owner}. Run blender.setup install to install ${MIN_BLENDER_VERSION} or newer.`;
  return `Blender ${blender.version} is usable; ${owner}.`;
}

/**
 * The message of a thrown value.
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

module.exports = {
  blenderStatus,
  installBlender,
  updateBlender,
  removeBlender,
  statusSentence,
  blenderHelloOf,
  executeBlenderSetup,
  REPLACE_NEEDS_CONSENT,
  UPDATE_UNRECORDED,
  NOTHING_TO_REMOVE,
};
