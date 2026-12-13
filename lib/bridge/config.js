'use strict';

const fs = require('fs');
const path = require('path');

const { stateDir } = require('../paths');

/**
 * The bridge settings (D42, D55): `~/.codewrx/bridge.json`, mode 0600.
 *
 * One file holds the credential for every App Builder this computer is paired with, plus the settings
 * the start-at-login service runs with (written by `--install-service`). A file in the old single-server
 * shape `{ server, deviceId, token }` is read as one entry in `servers`.
 *
 * @typedef {{ server: string, deviceId: string, token: string, sandboxProvider?: string }} BridgeConfig one server's
 *   credential. `sandboxProvider` is the workspace runtime that App Builder last reported (`nodepod`, `webcontainer`),
 *   from the claim reply and every poll reply (D2); it decides whether the WebContainer preview pattern is honoured.
 * @typedef {{
 *   servers: BridgeConfig[],
 *   projects: string[],
 *   unity: string[],
 *   blender?: string,
 *   unreal?: string,
 *   noScripts: boolean,
 *   linkedUnityProjects?: string[],
 *   linkedUnrealProjects?: string[],
 *   linkedBlenderProjects?: string[],
 *   managedBlender?: ManagedBlender,
 * }} BridgeSettings
 * @typedef {{ path: string, version: string, installedAt: string }} ManagedBlender
 *   The Blender the bridge installed itself (plan T1): its executable, version and ISO install time. Only this install
 *   is ever updated or removed without consent.
 * `unreal` — the engine root given with `--unreal` (optional; engines are discovered otherwise).
 * `linkedUnityProjects`, `linkedUnrealProjects`, `linkedBlenderProjects` — the absolute roots of the projects the user
 * opened, adopted or created by path (open-anywhere), oldest first; each is listed, and named by jobs, like a project in
 * the projects folder.
 * Settings an older helper stored and this one does not know (`currentProject` and its like) are ignored, and gone after
 * the next write.
 */

/** The settings keys of the projects remembered by path, one list per engine. */
const LINKED_PROJECT_KEYS = /** @type {const} */ (['linkedUnityProjects', 'linkedUnrealProjects', 'linkedBlenderProjects']);
/** The most linked projects remembered per engine; linking one more forgets the oldest. */
const MAX_LINKED_PROJECTS = 50;

function bridgeConfigPath() {
  return path.join(stateDir('global'), 'bridge.json');
}

/** @returns {BridgeSettings} */
function emptySettings() {
  return { servers: [], projects: [], unity: [], noScripts: false };
}

/** @param {any} c @returns {c is BridgeConfig} */
function isCredential(c) {
  return Boolean(c) && typeof c.server === 'string' && typeof c.deviceId === 'string' && typeof c.token === 'string';
}

/**
 * The fields of a credential to keep, in the stored shape: the runtime only when it is a non-empty string.
 * @param {BridgeConfig} credential
 * @returns {BridgeConfig}
 */
function credentialOf(credential) {
  /** @type {BridgeConfig} */
  const stored = { server: credential.server, deviceId: credential.deviceId, token: credential.token };
  if (typeof credential.sandboxProvider === 'string' && credential.sandboxProvider) stored.sandboxProvider = credential.sandboxProvider;
  return stored;
}

/** @param {unknown} v @returns {string[]} */
function strings(v) {
  return Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s.length > 0) : [];
}

/**
 * A remembered list of linked project roots, sanitised: absolute strings only, each once, the newest
 * `MAX_LINKED_PROJECTS`.
 * @param {unknown} value
 * @returns {string[]}
 */
function linkedRootsOf(value) {
  const roots = [...new Set(strings(value).filter((root) => path.isAbsolute(root)))];
  return roots.slice(-MAX_LINKED_PROJECTS);
}

/**
 * The recorded bridge-installed Blender, when the value on disk has every field.
 * @param {any} raw
 * @returns {ManagedBlender|undefined}
 */
function managedBlenderOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const { path: executable, version, installedAt } = raw;
  const complete = [executable, version, installedAt].every((value) => typeof value === 'string' && value.length > 0);
  return complete ? { path: executable, version, installedAt } : undefined;
}

/**
 * Normalises whatever is on disk into the current shape — including the old single-credential file.
 * @param {any} raw
 * @returns {BridgeSettings}
 */
function migrateSettings(raw) {
  const out = emptySettings();
  if (!raw || typeof raw !== 'object') return out;
  if (Array.isArray(raw.servers)) {
    for (const c of raw.servers) {
      if (isCredential(c) && !out.servers.some((s) => s.server === c.server)) {
        out.servers.push(credentialOf(c));
      }
    }
  } else if (isCredential(raw)) {
    out.servers.push(credentialOf(raw));
  }
  out.projects = strings(raw.projects);
  out.unity = strings(raw.unity);
  if (typeof raw.blender === 'string' && raw.blender) out.blender = raw.blender;
  if (typeof raw.unreal === 'string' && raw.unreal) out.unreal = raw.unreal;
  out.noScripts = raw.noScripts === true;
  for (const key of LINKED_PROJECT_KEYS) {
    const roots = linkedRootsOf(raw[key]);
    if (roots.length) out[key] = roots;
  }
  const managedBlender = managedBlenderOf(raw.managedBlender);
  if (managedBlender) out.managedBlender = managedBlender;
  return out;
}

/**
 * The stored settings; an absent or unreadable file is empty settings (nothing paired).
 * @param {string} [file]
 * @returns {BridgeSettings}
 */
function readSettings(file = bridgeConfigPath()) {
  try {
    return migrateSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return emptySettings();
  }
}

/**
 * @param {BridgeSettings} settings
 * @param {string} [file]
 * @returns {string} the file written
 */
function writeSettings(settings, file = bridgeConfigPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  /** @type {Record<string, unknown>} */
  const out = {
    servers: settings.servers.map(credentialOf),
    projects: settings.projects,
    unity: settings.unity,
    noScripts: settings.noScripts === true,
  };
  if (settings.blender) out.blender = settings.blender;
  if (settings.unreal) out.unreal = settings.unreal;
  for (const key of LINKED_PROJECT_KEYS) {
    const roots = linkedRootsOf(settings[key]);
    if (roots.length) out[key] = roots;
  }
  if (settings.managedBlender) out.managedBlender = { ...settings.managedBlender };
  fs.writeFileSync(file, JSON.stringify(out, null, 2), { mode: 0o600 });
  // `mode` only applies when the file is created; tighten an existing one too.
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  return file;
}

/**
 * The stored credential for `server` — or, with no server, the first one. Null when not paired
 * (a credential for one App Builder is "not paired" for every other one).
 * @param {string} [server]
 * @param {string} [file]
 * @returns {BridgeConfig|null}
 */
function readBridgeConfig(server, file) {
  const { servers } = readSettings(file);
  const found = server === undefined ? servers[0] : servers.find((c) => c.server === server);
  return found ? { ...found } : null;
}

/**
 * Adds or replaces one server's credential, keeping every other setting.
 * @param {BridgeConfig} cfg
 * @param {string} [file]
 */
function writeBridgeConfig(cfg, file) {
  const settings = readSettings(file);
  settings.servers = settings.servers.filter((c) => c.server !== cfg.server);
  settings.servers.push(credentialOf(cfg));
  return writeSettings(settings, file);
}

/**
 * Records the workspace runtime a paired App Builder reported (D2), keeping every other setting. Nothing is written
 * when the server is not paired or the stored value is already the same.
 * @param {string} server - The App Builder URL the credential is stored under.
 * @param {string} sandboxProvider - The runtime its last reply named.
 * @param {string} [file]
 * @returns {boolean} True when the stored credential changed.
 */
function saveSandboxProvider(server, sandboxProvider, file = bridgeConfigPath()) {
  const settings = readSettings(file);
  const credential = settings.servers.find((c) => c.server === server);
  if (!credential || credential.sandboxProvider === sandboxProvider) return false;
  credential.sandboxProvider = sandboxProvider;
  writeSettings(settings, file);
  return true;
}

/**
 * Forgets one server's credential (or, with no server, the whole file).
 * @param {string} [server]
 * @param {string} [file]
 */
function deleteBridgeConfig(server, file = bridgeConfigPath()) {
  if (server === undefined) {
    fs.rmSync(file, { force: true });
    return;
  }
  if (!fs.existsSync(file)) return;
  const settings = readSettings(file);
  settings.servers = settings.servers.filter((c) => c.server !== server);
  writeSettings(settings, file);
}

/**
 * Remembers one engine's linked projects (their roots), keeping every other setting. Never throws — losing this only
 * costs opening a project by its path again, and it must never fail the job that opened it.
 * @param {typeof LINKED_PROJECT_KEYS[number]} key - Which engine's list.
 * @param {string[]} roots
 * @param {string} [file]
 */
function saveLinkedProjects(key, roots, file = bridgeConfigPath()) {
  try {
    const settings = readSettings(file);
    const next = linkedRootsOf(roots);
    const stored = settings[key] || [];
    if (next.length === stored.length && next.every((root, index) => root === stored[index])) return;
    if (next.length) settings[key] = next;
    else delete settings[key];
    writeSettings(settings, file);
  } catch {
    /* best effort */
  }
}

/**
 * Records (or, with undefined, forgets) the Blender the bridge installed, keeping every other setting.
 * @param {ManagedBlender|undefined} managedBlender
 * @param {string} [file]
 * @returns {string} the file written
 */
function saveManagedBlender(managedBlender, file = bridgeConfigPath()) {
  const settings = readSettings(file);
  if (managedBlender) settings.managedBlender = { ...managedBlender };
  else delete settings.managedBlender;
  return writeSettings(settings, file);
}

module.exports = {
  saveManagedBlender,
  saveLinkedProjects,
  MAX_LINKED_PROJECTS,
  bridgeConfigPath,
  readSettings,
  writeSettings,
  migrateSettings,
  emptySettings,
  readBridgeConfig,
  writeBridgeConfig,
  saveSandboxProvider,
  deleteBridgeConfig,
};
