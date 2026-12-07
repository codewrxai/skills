#!/usr/bin/env node
/**
 * bt-admin's helper — one place to see and clean up everything the bt-* skills leave under a project's `.agents/`.
 *
 * Usage — run anywhere inside a project (the nearest `.agents/` above the working directory is used, never the home
 * folder's own `~/.agents/`), or point at one with --project <folder> (a project, a folder inside it, or its .agents/):
 *   node agents.mjs scan      [--project <dir>] [--json]
 *       Lists every piece of work under .agents/ — kind, status, size, age, notes — and what it does not manage.
 *   node agents.mjs dashboard [--project <dir>] [--open]
 *       Writes .agents/dashboard.html and its data, .agents/dashboard.js (a snapshot: rerun to refresh).
 *   node agents.mjs clean     [--project <dir>] [<id>…] [--kind k,…] [--status s,…] [--older-than 30d] [--all]
 *                             [--force] [--yes] [--json]
 *       Picks items by id (`specs/kart-shadows`, `recon/session-camera`) and/or by filter, and prints what it would
 *       delete. Nothing is deleted without --yes. A filter never picks a guarded item (running now, changed in the last
 *       30 minutes, open follow-ups, an undo record); an id picks it only with --force.
 *   node agents.mjs serve     [--project <dir>] [--port 4477] [--open] [--max-hours 4]
 *       Serves the dashboard on 127.0.0.1 with working Delete buttons, until stopped or --max-hours pass.
 *
 * Only what a bt-* skill writes is ever deleted: anything else under .agents/ (another host's `skills/`, `AGENTS.md`,
 * a folder the user made) is listed as unmanaged and never touched, and neither are the folders that hold the work
 * (`specs/`, `recon/` …) — only what is inside them. Nothing is committed: tracked files come back with git until the
 * user commits the deletion.
 */
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The folders every project's .agents/ keeps, each with a .gitkeep (the Reference's default `.agents` folders). */
const DEFAULT_FOLDERS = ['specs', 'profile', 'recon'];
/** Work that changed this recently may still be running, so a filter never picks it. */
const RECENT_ACTIVITY_MINUTES = 30;
/** The first port `serve` tries; it moves up when that one is taken. */
const DEFAULT_PORT = 4477;
/** How many ports above the first `serve` tries before giving up. */
const PORT_ATTEMPTS = 10;
/** A served dashboard stops itself after this long, so a forgotten server does not linger. */
const DEFAULT_MAX_HOURS = 4;
/** The most bytes read from a file to find its title. */
const TITLE_READ_BYTES = 4096;
/** The largest request body `serve` accepts. */
const MAXIMUM_REQUEST_BYTES = 64 * 1024;
/** Files bt-admin keeps for itself or ignores in every folder. */
const IGNORED_NAMES = new Set(['.gitkeep', '.DS_Store', 'Thumbs.db']);
/** bt-admin's own files directly under .agents/. */
const OWN_FILES = new Set(['dashboard.html', 'dashboard.js']);
/** Every kind of work bt-admin manages, keyed by the folder under .agents/ that holds it, in dashboard order. */
const KIND_FOLDERS = [
  { folder: 'specs', kind: 'feature', label: 'Features', skill: 'bt-spec / bt-plan / bt-execute' },
  { folder: 'recon', kind: 'recon', label: 'Recons', skill: 'bt-recon' },
  { folder: 'profile', kind: 'profile', label: 'Profiles', skill: 'bt-profile' },
  { folder: 'gauntlet', kind: 'gauntlet', label: 'Gauntlets', skill: 'bt-gauntlet' },
  { folder: 'optimize', kind: 'optimize', label: 'Optimize runs', skill: 'bt-optimize' },
  { folder: 'prototypes', kind: 'prototype', label: 'Prototypes', skill: 'bt-prototype' },
  { folder: 'tests', kind: 'tests', label: 'Agent tests', skill: 'any bt-* skill' },
];
/** Where each kind's main page or document is, tried in order, relative to the item's folder. */
const OPEN_CANDIDATES = {
  profile: ['dashboard.html', 'findings.md'],
  gauntlet: ['progress.md', 'loop-card.md'],
  optimize: ['report.md', 'survey.md', 'working-copy.txt'],
  prototype: ['index.html', '_hero-brief.md'],
};
/** Content types `serve` sends, by file extension. */
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};
/** Command-line options that take a value; every other `--flag` is a switch. */
const VALUE_OPTIONS = new Set(['project', 'kind', 'status', 'older-than', 'port', 'max-hours']);
/** The commands the helper knows. */
const KNOWN_COMMANDS = new Set(['scan', 'dashboard', 'clean', 'serve']);
/** The one-line usage shown for an unknown command. */
const USAGE = 'usage: agents.mjs scan|dashboard|clean|serve [--project <folder>] … (see the header of this file)';
/** The dashboard page template, copied to .agents/dashboard.html. */
const TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'dashboard.html');
/** One second, one minute and one day in milliseconds. */
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;

// ─── Command line ────────────────────────────────────────────────────────────

/**
 * Splits the command line into the command, its positional arguments and its options.
 * @param {string[]} argumentList The arguments after the script path.
 * @returns {{ command: string, positionals: string[], options: Record<string, string | boolean> }}
 */
function parseArguments(argumentList) {
  const [command = '', ...rest] = argumentList;
  const positionals = [];
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const argument = rest[i];
    if (!argument.startsWith('--')) {
      positionals.push(argument);
      continue;
    }
    const [name, inlineValue] = argument.slice(2).split(/=(.*)/s, 2);
    if (!VALUE_OPTIONS.has(name)) {
      options[name] = true;
      continue;
    }
    const value = inlineValue !== undefined ? inlineValue : rest[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    options[name] = value;
  }
  return { command, positionals, options };
}

/**
 * Splits a comma- or space-separated option into its lower-case values.
 * @param {string | boolean | undefined} value The option's value.
 * @returns {string[]}
 */
function listOption(value) {
  if (typeof value !== 'string') return [];
  return value.split(/[\s,]+/).map((part) => part.trim().toLowerCase()).filter(Boolean);
}

/**
 * Reads an age such as `30d`, `2w`, `12h` or a bare number of days.
 * @param {string | boolean | undefined} value The `--older-than` value.
 * @returns {number} The age in days, or 0 when none was given.
 */
function parseAgeDays(value) {
  if (typeof value !== 'string') return 0;
  const match = /^(\d+(?:\.\d+)?)\s*([hdwm]?)$/i.exec(value.trim());
  if (!match) throw new Error(`--older-than takes an age like 30d, 2w, 12h or 3m — not "${value}"`);
  const amount = Number(match[1]);
  const unitDays = { h: 1 / 24, d: 1, '': 1, w: 7, m: 30 };
  return amount * unitDays[match[2].toLowerCase()];
}

// ─── Reading the folder ──────────────────────────────────────────────────────

/**
 * Whether `child` is `parent` itself or sits inside it.
 * @param {string} parent An absolute folder.
 * @param {string} child An absolute path.
 * @returns {boolean}
 */
function isInside(parent, child) {
  const fromParent = relative(parent, child);
  return fromParent === '' || (!fromParent.startsWith('..') && !fromParent.startsWith(sep) && !/^[a-z]:/i.test(fromParent));
}

/**
 * A path relative to .agents/, with forward slashes, as the dashboard and the ids use it.
 * @param {string} agentsDir The .agents folder.
 * @param {string} absolutePath A path inside it.
 * @returns {string}
 */
function agentsPath(agentsDir, absolutePath) {
  return relative(agentsDir, absolutePath).split(sep).join('/');
}

/**
 * Lists a folder's entries, skipping the ones bt-admin ignores; an unreadable folder lists nothing.
 * @param {string} folder The folder.
 * @returns {import('node:fs').Dirent[]}
 */
function listEntries(folder) {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => !IGNORED_NAMES.has(entry.name));
  } catch {
    return [];
  }
}

/**
 * Totals the size, file count and latest change of some files and folders, walking folders without following links.
 * @param {string[]} absolutePaths The paths.
 * @returns {{ bytes: number, files: number, modifiedMs: number }}
 */
function measure(absolutePaths) {
  const total = { bytes: 0, files: 0, modifiedMs: 0 };
  const visit = (path) => {
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      return;
    }
    if (!stats.isDirectory()) {
      total.modifiedMs = Math.max(total.modifiedMs, stats.mtimeMs);
      total.bytes += stats.size;
      total.files += 1;
      return;
    }
    // A folder's own time changes whenever an entry is added or removed, so only an empty folder counts its own.
    const children = readdirSync(path);
    if (!children.length) total.modifiedMs = Math.max(total.modifiedMs, stats.mtimeMs);
    for (const entry of children) visit(join(path, entry));
  };
  absolutePaths.forEach(visit);
  return total;
}

/**
 * Reads a data file written as one `window.NAME = <strict JSON>;` line, as the feature and profile dashboards keep them.
 * @param {string} file The data file.
 * @returns {any} The parsed value, or null when the file is missing or unreadable.
 */
function readWindowData(file) {
  try {
    const text = readFileSync(file, 'utf8');
    const equalsAt = text.indexOf('=');
    if (equalsAt < 0) return null;
    return JSON.parse(text.slice(equalsAt + 1).trim().replace(/;\s*$/, ''));
  } catch {
    return null;
  }
}

/**
 * Reads the start of a text file, for titles and status lines.
 * @param {string} file The file.
 * @param {number} [byteCount] How much to read; the whole file when omitted.
 * @returns {string} The text, or '' when it cannot be read.
 */
function readText(file, byteCount) {
  try {
    const text = readFileSync(file, 'utf8');
    return byteCount ? text.slice(0, byteCount) : text;
  } catch {
    return '';
  }
}

/**
 * The first Markdown heading of a file.
 * @param {string} file A Markdown file.
 * @returns {string} The heading text, or '' when it has none.
 */
function markdownTitle(file) {
  const match = /^#\s+(.+)$/m.exec(readText(file, TITLE_READ_BYTES));
  return match ? match[1].trim() : '';
}

/**
 * The first of some candidate files that exists in a folder.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder The item's folder.
 * @param {string[]} candidates File names to try, in order.
 * @returns {string} Its path relative to .agents/, or ''.
 */
function firstExisting(agentsDir, folder, candidates) {
  const found = candidates.map((name) => join(folder, name)).find((path) => existsSync(path));
  return found ? agentsPath(agentsDir, found) : '';
}

/**
 * Turns an entry name into a readable title: `kart-shadows` → `Kart shadows`.
 * @param {string} name A file or folder name.
 * @returns {string}
 */
function titleFromName(name) {
  const words = name.replace(/\.[a-z0-9]+$/i, '').replace(/^\d+[-_]/, '').replace(/[-_]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
}

// ─── One scanner per kind ────────────────────────────────────────────────────

/**
 * Creates an item: one piece of work that is deleted as a whole.
 * @param {string} folder The folder under .agents/ that holds it (`specs`, `recon` …).
 * @param {string} name Its name inside that folder; with the folder it makes the id.
 * @param {string} kind Its kind.
 * @returns {{ id: string, kind: string, name: string, title: string, status: string, notes: string[], guard: string, open: string, paths: string[] }}
 */
function newItem(folder, name, kind) {
  return { id: `${folder}/${name}`, kind, name, title: '', status: '', notes: [], guard: '', open: '', paths: [] };
}

/**
 * Collects an item per name in a kind's folder, creating it on first sight.
 * @param {string} folder The folder under .agents/.
 * @param {string} kind The kind of its items.
 * @returns {{ get: (name: string) => ReturnType<typeof newItem>, items: () => ReturnType<typeof newItem>[] }}
 */
function itemCollector(folder, kind) {
  const byName = new Map();
  return {
    get(name) {
      if (!byName.has(name)) byName.set(name, newItem(folder, name, kind));
      return byName.get(name);
    },
    items: () => [...byName.values()],
  };
}

/**
 * Features: `.agents/specs/<slug>/` folders, and the flat `<slug>_spec.md` / `<slug>_plan.md` files of older plans.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/specs`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanFeatures(agentsDir, folder) {
  const collector = itemCollector('specs', 'feature');
  for (const entry of listEntries(folder)) {
    const path = join(folder, entry.name);
    if (!entry.isDirectory()) {
      const slug = entry.name.replace(/\.[a-z0-9]+$/i, '').replace(/_[^_]*$/, '') || entry.name;
      const item = collector.get(slug);
      item.paths.push(path);
      if (!item.open && /_plan\.md$|_spec\.md$/.test(entry.name)) item.open = agentsPath(agentsDir, path);
      continue;
    }
    const item = collector.get(entry.name);
    item.paths.push(path);
    describeFeature(agentsDir, item, path);
  }
  for (const item of collector.items()) {
    if (item.title) continue;
    item.title = titleFromName(item.name);
    item.status = 'legacy';
    item.notes.push('older flat spec/plan files');
  }
  return collector.items();
}

/**
 * Fills in a feature's title, status, open follow-ups and page from its dashboard data.
 * @param {string} agentsDir The .agents folder.
 * @param {ReturnType<typeof newItem>} item The feature.
 * @param {string} path Its folder.
 */
function describeFeature(agentsDir, item, path) {
  const documents = join(path, 'documents');
  const ownData = join(documents, `${item.name}_dashboard.js`);
  const anyData = listEntries(documents).map((entry) => entry.name).find((name) => name.endsWith('_dashboard.js'));
  const dataFile = existsSync(ownData) ? ownData : anyData ? join(documents, anyData) : '';
  const data = dataFile ? readWindowData(dataFile) : null;
  item.open = firstExisting(agentsDir, path, ['dashboard.html', `documents/${item.name}_plan.md`, `documents/${item.name}_spec.md`]);
  if (!data) {
    item.title = titleFromName(item.name);
    item.status = 'unknown';
    return;
  }
  item.title = (data.feature && data.feature.title) || titleFromName(item.name);
  item.status = String(data.status || 'unknown');
  const followUps = Array.isArray(data.followUps) ? data.followUps : [];
  const isOpen = (followUp) => typeof followUp === 'string' || !followUp.status || followUp.status === 'partial';
  const openCount = followUps.filter(isOpen).length;
  const takenOnCount = followUps.length - openCount - followUps.filter((followUp) => followUp && followUp.status === 'done').length;
  if (openCount) {
    item.notes.push(`${openCount} open follow-up${openCount === 1 ? '' : 's'}`);
    item.guard = `${openCount} open follow-up${openCount === 1 ? '' : 's'} would be lost`;
  }
  if (takenOnCount > 0) item.notes.push(`${takenOnCount} follow-up${takenOnCount === 1 ? '' : 's'} taken on by another feature`);
  if (item.status === 'in-progress') item.guard = 'a bt-execute run is marked in progress';
}

/**
 * Recons: `<slug>_recon.md`, `<slug>_guide.md` and the `<slug>_recon/` screenshot folder, kept together as one item.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/recon`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanRecons(agentsDir, folder) {
  const collector = itemCollector('recon', 'recon');
  for (const entry of listEntries(folder)) {
    const slug = entry.name.replace(/_(recon|guide)(\.md)?$/i, '').replace(/\.md$/i, '');
    collector.get(slug).paths.push(join(folder, entry.name));
  }
  for (const item of collector.items()) {
    const reconFile = join(folder, `${item.name}_recon.md`);
    const guideFile = join(folder, `${item.name}_guide.md`);
    item.title = markdownTitle(reconFile) || markdownTitle(guideFile) || titleFromName(item.name);
    item.status = 'done';
    item.open = existsSync(reconFile) ? agentsPath(agentsDir, reconFile) : existsSync(guideFile) ? agentsPath(agentsDir, guideFile) : '';
    if (existsSync(guideFile)) item.notes.push('with user guide');
  }
  return collector.items();
}

/**
 * Profiles: `.agents/profile/<slug>/`, its status and title read from `data/progress.js`.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/profile`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanProfiles(agentsDir, folder) {
  return scanFolders(agentsDir, folder, 'profile', 'profile', (item, path) => {
    const progress = readWindowData(join(path, 'data', 'progress.js'));
    item.title = (progress && progress.title) || titleFromName(item.name);
    item.status = (progress && progress.status) || 'unknown';
    if (progress && Array.isArray(progress.fixes) && progress.fixes.length) item.notes.push(`${progress.fixes.length} fixes listed`);
    if (item.status === 'running') item.guard = 'a bt-profile run is marked running';
  });
}

/**
 * Gauntlets: `.agents/gauntlet/<name>/`, its progress read from `progress.md` (rounds, parts passed).
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/gauntlet`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanGauntlets(agentsDir, folder) {
  return scanFolders(agentsDir, folder, 'gauntlet', 'gauntlet', (item, path) => {
    const progress = readText(join(path, 'progress.md'));
    item.title = titleFromName(item.name);
    const round = /^Round:\s*(\d+)/m.exec(progress);
    const parts = progress.match(/^- \[[ x~]\]/gm) || [];
    const passed = parts.filter((part) => part.includes('[x]')).length;
    if (round) item.notes.push(`round ${round[1]}`);
    if (parts.length) item.notes.push(`${passed}/${parts.length} parts passed`);
    item.status = !progress ? 'unknown' : parts.length && passed === parts.length ? 'done' : 'parked';
  });
}

/**
 * Optimize runs: `.agents/optimize/<Scene>/` per source and working copy, the shared QA tools cache, and the undo
 * record of exporter settings bt-optimize changed.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/optimize`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanOptimizeRuns(agentsDir, folder) {
  return scanFolders(agentsDir, folder, 'optimize', 'optimize', (item, path, isDirectory) => {
    item.title = item.name;
    item.status = 'done';
    if (item.name === '.qa-tools') {
      item.kind = 'cache';
      item.title = 'bt-optimize QA tools';
      item.notes.push('copied in again by the next bt-optimize run');
      return;
    }
    if (item.name === 'exporter-settings-undo.txt') {
      item.title = 'Exporter settings undo record';
      item.guard = 'it restores the exporter settings bt-optimize changed — delete it only once they are reverted or kept for good';
      return;
    }
    if (isDirectory && existsSync(join(path, 'working-copy.txt'))) item.notes.push('working copy');
  });
}

/**
 * Prototypes: `.agents/prototypes/<NN-slug>/` each, plus the batch's `_directions.md`.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/prototypes`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanPrototypes(agentsDir, folder) {
  return scanFolders(agentsDir, folder, 'prototypes', 'prototype', (item) => {
    item.title = item.name === '_directions.md' ? 'Prototype batch directions' : titleFromName(item.name);
    item.status = 'done';
  });
}

/**
 * Agent tests that belong to no plan: the whole `.agents/tests/` folder as one item.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder `.agents/tests`.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanTests(agentsDir, folder) {
  if (!listEntries(folder).length) return [];
  const item = newItem('tests', '', 'tests');
  item.id = 'tests';
  item.title = 'Agent tests outside any plan';
  item.status = 'done';
  item.paths = listEntries(folder).map((entry) => join(folder, entry.name));
  item.open = 'tests/';
  return [item];
}

/**
 * Makes one item per entry of a kind's folder — the usual layout, one folder per run.
 * @param {string} agentsDir The .agents folder.
 * @param {string} folder The kind's folder.
 * @param {string} folderName Its name under .agents/.
 * @param {string} kind The kind.
 * @param {(item: ReturnType<typeof newItem>, path: string, isDirectory: boolean) => void} describe Fills in an item.
 * @returns {ReturnType<typeof newItem>[]}
 */
function scanFolders(agentsDir, folder, folderName, kind, describe) {
  return listEntries(folder).map((entry) => {
    const path = join(folder, entry.name);
    const item = newItem(folderName, entry.name, kind);
    item.paths.push(path);
    describe(item, path, entry.isDirectory());
    if (!item.open && entry.isDirectory()) item.open = firstExisting(agentsDir, path, OPEN_CANDIDATES[kind] || []);
    if (!item.open && !entry.isDirectory()) item.open = agentsPath(agentsDir, path);
    return item;
  });
}

/** The scanner for each kind's folder. */
const SCANNERS = {
  specs: scanFeatures,
  recon: scanRecons,
  profile: scanProfiles,
  gauntlet: scanGauntlets,
  optimize: scanOptimizeRuns,
  prototypes: scanPrototypes,
  tests: scanTests,
};

// ─── The inventory ───────────────────────────────────────────────────────────

/**
 * Finds the project to manage: the nearest folder with an `.agents/` folder, searching up from `--project` (a project,
 * any folder inside one, or its `.agents/` folder itself) or else from the working directory. The search never reaches
 * the home folder: `~/.agents/` holds another host's global skills, not a project's work.
 * @param {string | boolean | undefined} projectOption The `--project` option.
 * @returns {{ found: boolean, projectRoot: string, agentsDir: string, searchedFrom: string }}
 */
function locateProject(projectOption) {
  const given = typeof projectOption === 'string' ? resolve(projectOption.replace(/^~(?=$|[\\/])/, homedir())) : process.cwd();
  const searchedFrom = realPath(basename(given) === '.agents' ? dirname(given) : given);
  // Compared as real paths: the working directory comes back resolved (/private/var/…) while HOME may be a link (/var/…).
  const home = realPath(homedir());
  let folder = searchedFrom;
  while (folder !== home) {
    if (isDirectory(join(folder, '.agents'))) return { found: true, projectRoot: folder, agentsDir: join(folder, '.agents'), searchedFrom };
    const parent = dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  return { found: false, projectRoot: searchedFrom, agentsDir: join(searchedFrom, '.agents'), searchedFrom };
}

/**
 * A path with its links resolved, or the path as given when it does not exist.
 * @param {string} path The path.
 * @returns {string}
 */
function realPath(path) {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

/**
 * Whether a path is an existing folder.
 * @param {string} path The path.
 * @returns {boolean}
 */
function isDirectory(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Lists everything under .agents/: every piece of work bt-admin manages, and every entry it does not.
 * @param {string} projectRoot The project root.
 * @param {string} agentsDir Its .agents folder.
 * @param {number} [nowMs] The time to measure ages from.
 * @returns {object} The inventory the dashboard shows (see the template's header for its fields).
 */
function buildInventory(projectRoot, agentsDir, nowMs = Date.now()) {
  const items = [];
  const unmanaged = [];
  const knownFolders = new Set(KIND_FOLDERS.map((entry) => entry.folder));
  for (const entry of listEntries(agentsDir)) {
    const path = join(agentsDir, entry.name);
    if (entry.isDirectory() && knownFolders.has(entry.name)) {
      items.push(...SCANNERS[entry.name](agentsDir, path).filter((item) => item.paths.length));
      continue;
    }
    if (OWN_FILES.has(entry.name)) continue;
    const { bytes, files } = measure([path]);
    const note = entry.name === 'skills' || entry.name === 'AGENTS.md' ? 'agent skills installed for another host' : 'not written by a bt-* skill';
    unmanaged.push({ path: entry.isDirectory() ? `${entry.name}/` : entry.name, bytes, files, note });
  }
  for (const item of items) finishItem(agentsDir, item, nowMs);
  items.sort((first, second) => kindOrder(first.kind) - kindOrder(second.kind) || second.modifiedMs - first.modifiedMs);
  const kinds = KIND_FOLDERS.map(({ kind, label, skill }) => summarizeKind(items, kind, label, skill));
  kinds.push(summarizeKind(items, 'cache', 'Tool caches', 'bt-optimize'));
  return {
    schema: 1,
    generatedAt: new Date(nowMs).toISOString(),
    project: basename(projectRoot),
    exists: existsSync(agentsDir),
    totals: { items: items.length, bytes: items.reduce((sum, item) => sum + item.bytes, 0) },
    kinds: kinds.filter((entry) => entry.count),
    items: items.map(({ modifiedMs, ...rest }) => rest),
    unmanaged,
  };
}

/**
 * Measures an item, turns its paths relative to .agents/, and guards it when it changed very recently.
 * @param {string} agentsDir The .agents folder.
 * @param {ReturnType<typeof newItem> & Record<string, any>} item The item, completed in place.
 * @param {number} nowMs The time to measure its age from.
 */
function finishItem(agentsDir, item, nowMs) {
  const { bytes, files, modifiedMs } = measure(item.paths);
  const minutesSinceChange = (nowMs - modifiedMs) / MINUTE_MS;
  Object.assign(item, {
    bytes,
    files,
    modifiedMs,
    modified: new Date(modifiedMs).toISOString(),
    ageDays: Math.max(0, Math.floor((nowMs - modifiedMs) / DAY_MS)),
    paths: item.paths.map((path) => agentsPath(agentsDir, path)),
  });
  if (minutesSinceChange < RECENT_ACTIVITY_MINUTES) {
    const recent = `changed in the last ${RECENT_ACTIVITY_MINUTES} minutes — it may still be running`;
    item.guard = item.guard ? `${item.guard}; ${recent}` : recent;
  }
}

/**
 * Where a kind sorts on the dashboard.
 * @param {string} kind The kind.
 * @returns {number}
 */
function kindOrder(kind) {
  const index = KIND_FOLDERS.findIndex((entry) => entry.kind === kind);
  return index < 0 ? KIND_FOLDERS.length : index;
}

/**
 * Counts and sizes one kind's items.
 * @param {object[]} items Every item.
 * @param {string} kind The kind.
 * @param {string} label Its plural label.
 * @param {string} skill The skill that writes it.
 * @returns {{ kind: string, label: string, skill: string, count: number, bytes: number }}
 */
function summarizeKind(items, kind, label, skill) {
  const ofKind = items.filter((item) => item.kind === kind);
  return { kind, label, skill, count: ofKind.length, bytes: ofKind.reduce((sum, item) => sum + item.bytes, 0) };
}

// ─── Choosing and deleting ───────────────────────────────────────────────────

/**
 * Normalises an id the way users type it: `@.agents/specs/foo/`, `.agents/specs/foo` and `specs/foo` are the same.
 * @param {string} id The typed id.
 * @returns {string}
 */
function normalizeId(id) {
  return id.trim().replace(/^@/, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\.agents\//, '').replace(/\/+$/, '');
}

/**
 * Picks the items to delete: by id and/or by filter (all filters must match; ids and filters add up).
 * @param {object} inventory The inventory.
 * @param {{ ids: string[], kinds: string[], statuses: string[], olderThanDays: number, all: boolean, force: boolean }} selection
 * @returns {{ selected: object[], skipped: { id: string, reason: string }[] }}
 */
function selectItems(inventory, selection) {
  const { ids, kinds, statuses, olderThanDays, all, force } = selection;
  const hasFilter = all || kinds.length > 0 || statuses.length > 0 || olderThanDays > 0;
  if (!ids.length && !hasFilter) throw new Error('name what to clean: ids (specs/<slug>, recon/<slug> …), --kind, --status, --older-than or --all');
  const selected = new Map();
  const skipped = [];
  for (const typedId of ids) {
    const id = normalizeId(typedId);
    const item = inventory.items.find((candidate) => candidate.id === id || candidate.paths.includes(id));
    if (!item) {
      const isUnmanaged = inventory.unmanaged.some((entry) => entry.path.replace(/\/$/, '') === id.split('/')[0]);
      skipped.push({ id, reason: isUnmanaged ? 'not written by a bt-* skill — bt-admin never deletes it' : 'no such item under .agents/' });
      continue;
    }
    if (item.guard && !force) {
      skipped.push({ id: item.id, reason: `${item.guard} (name it with --force to delete it anyway)` });
      continue;
    }
    selected.set(item.id, item);
  }
  if (hasFilter) {
    const matchesFilters = (item) =>
      (!kinds.length || kinds.includes(item.kind)) &&
      (!statuses.length || statuses.includes(String(item.status).toLowerCase())) &&
      (!olderThanDays || item.ageDays >= olderThanDays);
    for (const item of inventory.items.filter(matchesFilters)) {
      if (selected.has(item.id)) continue;
      if (item.guard) {
        skipped.push({ id: item.id, reason: `${item.guard} (a filter never picks it; name it with --force)` });
        continue;
      }
      selected.set(item.id, item);
    }
  }
  return { selected: [...selected.values()], skipped };
}

/**
 * Deletes the chosen items' files and folders — only inside .agents/, never a folder that holds the work itself.
 * @param {string} agentsDir The .agents folder.
 * @param {object[]} items The items to delete.
 * @returns {{ deleted: string[], freedBytes: number }}
 * @throws {Error} When a path would leave .agents/ or remove a kind's own folder (the inventory never produces one).
 */
function deleteItems(agentsDir, items) {
  const protectedFolders = new Set([agentsDir, ...KIND_FOLDERS.map((entry) => join(agentsDir, entry.folder))]);
  const deleted = [];
  let freedBytes = 0;
  for (const item of items) {
    for (const path of item.paths) {
      const absolute = resolve(agentsDir, path);
      if (!isInside(agentsDir, absolute) || protectedFolders.has(absolute)) throw new Error(`refusing to delete ${path}: outside the work bt-admin manages`);
    }
    for (const path of item.paths) rmSync(resolve(agentsDir, path), { recursive: true, force: true });
    deleted.push(item.id);
    freedBytes += item.bytes;
  }
  ensureDefaultFolders(agentsDir);
  return { deleted, freedBytes };
}

/**
 * Makes sure the default .agents folders exist with their .gitkeep, writing only what is missing.
 * @param {string} agentsDir The .agents folder; nothing is created when it does not exist.
 */
function ensureDefaultFolders(agentsDir) {
  if (!existsSync(agentsDir)) return;
  for (const folder of DEFAULT_FOLDERS) {
    const path = join(agentsDir, folder);
    mkdirSync(path, { recursive: true });
    const keep = join(path, '.gitkeep');
    if (!existsSync(keep)) writeFileSync(keep, '');
  }
}

// ─── The dashboard ───────────────────────────────────────────────────────────

/**
 * Writes .agents/dashboard.html (the template) and .agents/dashboard.js (the inventory) atomically.
 * @param {string} agentsDir The .agents folder.
 * @param {object} inventory The inventory.
 * @returns {string} The dashboard page's path.
 */
function writeDashboard(agentsDir, inventory) {
  mkdirSync(agentsDir, { recursive: true });
  const pagePath = join(agentsDir, 'dashboard.html');
  writeAtomically(pagePath, readFileSync(TEMPLATE_PATH, 'utf8'));
  writeAtomically(join(agentsDir, 'dashboard.js'), `window.AGENTS_INVENTORY = ${JSON.stringify(inventory)};\n`);
  return pagePath;
}

/**
 * Writes a file through a temporary neighbour, so a reader never sees half of it.
 * @param {string} path The file.
 * @param {string} text Its new contents.
 */
function writeAtomically(path, text) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

/**
 * Opens a page or address in the user's browser, without waiting for it.
 * @param {string} target A file path or URL.
 */
function openInBrowser(target) {
  const [command, ...prefix] = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  spawn(command, [...prefix, target], { detached: true, stdio: 'ignore' }).unref();
}

// ─── Text output ─────────────────────────────────────────────────────────────

/**
 * A byte count as a short readable size.
 * @param {number} bytes The size.
 * @returns {string}
 */
function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

/**
 * One item as a fixed-width line.
 * @param {string} action What happens to it (DELETE, SKIP, or blank).
 * @param {object} item The item.
 * @returns {string}
 */
function itemLine(action, item) {
  const age = item.ageDays === 0 ? 'today' : `${item.ageDays}d`;
  const notes = item.notes.length ? `  · ${item.notes.join(' · ')}` : '';
  return `  ${action.padEnd(7)}${item.id.padEnd(44)}${item.kind.padEnd(11)}${String(item.status).padEnd(13)}${formatBytes(item.bytes).padStart(10)}  ${age.padStart(6)}${notes}`;
}

/**
 * Prints the inventory as text.
 * @param {object} inventory The inventory.
 * @param {string} projectRoot The project it belongs to.
 */
function printInventory(inventory, projectRoot) {
  console.log(`${join(projectRoot, '.agents')}: ${inventory.totals.items} items, ${formatBytes(inventory.totals.bytes)}`);
  for (const kind of inventory.kinds) {
    console.log(`\n${kind.label} (${kind.count}, ${formatBytes(kind.bytes)})`);
    for (const item of inventory.items.filter((candidate) => candidate.kind === kind.kind)) console.log(itemLine(item.guard ? 'GUARD' : '', item));
  }
  if (inventory.unmanaged.length) {
    console.log('\nNot managed (never deleted by bt-admin)');
    for (const entry of inventory.unmanaged) console.log(`         ${entry.path.padEnd(44)}${formatBytes(entry.bytes).padStart(34)}  · ${entry.note}`);
  }
}

/**
 * Prints a clean's plan or result.
 * @param {{ selected: object[], skipped: object[] }} choice What was chosen and what was skipped.
 * @param {boolean} deleted Whether the selection was deleted.
 * @param {string[]} commandArguments The clean command's own arguments, to print the confirming command.
 * @param {string} projectRoot The project it belongs to.
 */
function printClean(choice, deleted, commandArguments, projectRoot) {
  const freedBytes = choice.selected.reduce((sum, item) => sum + item.bytes, 0);
  const where = join(projectRoot, '.agents');
  console.log(deleted ? `bt-admin clean — deleted from ${where}:` : `bt-admin clean — dry run in ${where}, nothing deleted yet:`);
  choice.selected.forEach((item) => console.log(itemLine('DELETE', item)));
  choice.skipped.forEach((entry) => console.log(`  SKIP   ${entry.id.padEnd(44)}${entry.reason}`));
  const count = `${choice.selected.length} item${choice.selected.length === 1 ? '' : 's'}`;
  if (deleted) {
    console.log(`\nFreed ${formatBytes(freedBytes)} in ${count}. Tracked files come back with git until the deletion is committed.`);
    return;
  }
  if (!choice.selected.length) {
    console.log('\nNothing to delete.');
    return;
  }
  const script = relative(process.cwd(), fileURLToPath(import.meta.url)) || fileURLToPath(import.meta.url);
  console.log(`\nWould free ${formatBytes(freedBytes)} in ${count}. To delete them:\n  node ${script} clean ${commandArguments.join(' ')} --yes`);
}

// ─── serve ───────────────────────────────────────────────────────────────────

/**
 * Serves the dashboard on 127.0.0.1 with working Delete buttons. Every delete needs the page's random token in a
 * request header (so no other site can trigger one) and the request must name this server's own host.
 * @param {string} projectRoot The project root.
 * @param {string} agentsDir Its .agents folder.
 * @param {{ port: number, open: boolean, maxHours: number }} settings Where and how long to serve.
 */
function serveDashboard(projectRoot, agentsDir, settings) {
  const token = randomBytes(16).toString('hex');
  let boundPort = settings.port;
  const handler = (request, response) => {
    handleRequest(request, response, { projectRoot, agentsDir, token, port: boundPort }).catch((error) => {
      sendJson(response, 500, { error: error.message });
    });
  };
  const server = createServer(handler);
  const listen = (attempt) => {
    boundPort = settings.port + attempt;
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE' && attempt < PORT_ATTEMPTS) return listen(attempt + 1);
      console.error(`bt-admin: could not serve — ${error.message}`);
      process.exitCode = 1;
    });
    server.listen(boundPort, '127.0.0.1', () => {
      const address = `http://127.0.0.1:${boundPort}/`;
      console.log(`bt-admin dashboard: ${address}  (stops after ${settings.maxHours} h, or Ctrl-C)`);
      if (settings.open) openInBrowser(address);
      setTimeout(() => server.close(() => process.exit(0)), settings.maxHours * 60 * MINUTE_MS).unref();
    });
  };
  listen(0);
}

/**
 * Answers one request: the page, its fresh data, the delete call, and any file under .agents/ the page links to.
 * @param {import('node:http').IncomingMessage} request The request.
 * @param {import('node:http').ServerResponse} response The response.
 * @param {{ projectRoot: string, agentsDir: string, token: string, port: number }} context The server's state.
 */
async function handleRequest(request, response, context) {
  const allowedHosts = [`127.0.0.1:${context.port}`, `localhost:${context.port}`];
  if (!allowedHosts.includes(String(request.headers.host || ''))) return sendJson(response, 403, { error: 'wrong host' });
  const url = new URL(request.url || '/', `http://${request.headers.host}`);
  if (request.method === 'POST' && url.pathname === '/api/delete') return handleDelete(request, response, context);
  if (request.method !== 'GET') return sendJson(response, 405, { error: 'method not allowed' });
  if (url.pathname === '/' || url.pathname === '/dashboard.html') {
    const serverInfo = `<script>window.AGENTS_SERVER = ${JSON.stringify({ token: context.token })};</script>`;
    const page = readFileSync(TEMPLATE_PATH, 'utf8').replace('</head>', `${serverInfo}\n</head>`);
    return send(response, 200, CONTENT_TYPES['.html'], page);
  }
  if (url.pathname === '/dashboard.js') {
    const inventory = buildInventory(context.projectRoot, context.agentsDir);
    return send(response, 200, CONTENT_TYPES['.js'], `window.AGENTS_INVENTORY = ${JSON.stringify(inventory)};\n`);
  }
  return sendAgentsFile(response, context.agentsDir, decodeURIComponent(url.pathname));
}

/**
 * Deletes the ids a request names, after checking its token, and answers with the result and the new inventory.
 * @param {import('node:http').IncomingMessage} request The request: JSON `{ "ids": [...], "force": true|false }`.
 * @param {import('node:http').ServerResponse} response The response.
 * @param {{ projectRoot: string, agentsDir: string, token: string }} context The server's state.
 */
async function handleDelete(request, response, context) {
  if (request.headers['x-agents-token'] !== context.token) return sendJson(response, 403, { error: 'missing or wrong token — reload the page' });
  const body = await readBody(request);
  const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string') : [];
  if (!ids.length) return sendJson(response, 400, { error: 'no ids to delete' });
  const inventory = buildInventory(context.projectRoot, context.agentsDir);
  const choice = selectItems(inventory, { ids, kinds: [], statuses: [], olderThanDays: 0, all: false, force: body.force === true });
  const { deleted, freedBytes } = deleteItems(context.agentsDir, choice.selected);
  const fresh = buildInventory(context.projectRoot, context.agentsDir);
  if (existsSync(join(context.agentsDir, 'dashboard.js'))) writeDashboard(context.agentsDir, fresh);
  console.log(`bt-admin: deleted ${deleted.join(', ') || 'nothing'} (${formatBytes(freedBytes)})`);
  return sendJson(response, 200, { deleted, skipped: choice.skipped, freedBytes, inventory: fresh });
}

/**
 * Reads a small JSON request body.
 * @param {import('node:http').IncomingMessage} request The request.
 * @returns {Promise<any>} The parsed body.
 * @throws {Error} When it is too large or not JSON.
 */
function readBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      text += chunk;
      if (text.length > MAXIMUM_REQUEST_BYTES) {
        rejectBody(new Error('request too large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolveBody(JSON.parse(text || '{}'));
      } catch {
        rejectBody(new Error('request body is not JSON'));
      }
    });
    request.on('error', rejectBody);
  });
}

/**
 * Sends a file from inside .agents/, so the page's Open links work when served.
 * @param {import('node:http').ServerResponse} response The response.
 * @param {string} agentsDir The .agents folder.
 * @param {string} requestPath The decoded request path.
 */
function sendAgentsFile(response, agentsDir, requestPath) {
  const absolute = resolve(agentsDir, `.${requestPath}`);
  if (!isInside(agentsDir, absolute)) return sendJson(response, 403, { error: 'outside .agents/' });
  let stats;
  try {
    stats = lstatSync(absolute);
  } catch {
    return sendJson(response, 404, { error: 'not found' });
  }
  if (stats.isDirectory()) {
    const listing = readdirSync(absolute).map((name) => `<li><a href="${encodeURIComponent(name)}${lstatSync(join(absolute, name)).isDirectory() ? '/' : ''}">${escapeHtml(name)}</a></li>`);
    return send(response, 200, CONTENT_TYPES['.html'], `<!doctype html><meta charset="utf-8"><title>${escapeHtml(requestPath)}</title><ul>${listing.join('')}</ul>`);
  }
  const type = CONTENT_TYPES[extname(absolute).toLowerCase()] || 'application/octet-stream';
  return send(response, 200, type, readFileSync(absolute));
}

/**
 * Escapes text for HTML.
 * @param {string} text The text.
 * @returns {string}
 */
function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

/**
 * Sends a response that is never cached.
 * @param {import('node:http').ServerResponse} response The response.
 * @param {number} status The HTTP status.
 * @param {string} type The content type.
 * @param {string | Buffer} body The body.
 */
function send(response, status, type, body) {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(body);
}

/**
 * Sends a JSON response.
 * @param {import('node:http').ServerResponse} response The response.
 * @param {number} status The HTTP status.
 * @param {object} value The body.
 */
function sendJson(response, status, value) {
  send(response, status, CONTENT_TYPES['.json'], JSON.stringify(value));
}

// ─── Main ────────────────────────────────────────────────────────────────────

/**
 * Runs one command.
 * @param {string[]} argumentList The arguments after the script path.
 */
function main(argumentList) {
  const { command, positionals, options } = parseArguments(argumentList);
  if (!KNOWN_COMMANDS.has(command)) throw new Error(USAGE);
  const { found, projectRoot, agentsDir, searchedFrom } = locateProject(options.project);
  if (!found) {
    console.log(`No .agents/ folder in ${searchedFrom} or any folder above it (the home folder's own ~/.agents/ is not a project) — nothing to manage. Pass --project <folder> to point at a project.`);
    if (command === 'clean' || command === 'serve') process.exitCode = 1;
    return;
  }
  if (command === 'scan') {
    const inventory = buildInventory(projectRoot, agentsDir);
    if (options.json) console.log(JSON.stringify({ projectRoot, ...inventory }, null, 2));
    else printInventory(inventory, projectRoot);
    return;
  }
  if (command === 'dashboard') {
    const inventory = buildInventory(projectRoot, agentsDir);
    const pagePath = writeDashboard(agentsDir, inventory);
    console.log(`bt-admin dashboard: ${pagePath} — ${inventory.totals.items} items, ${formatBytes(inventory.totals.bytes)}`);
    if (options.open) openInBrowser(pagePath);
    return;
  }
  if (command === 'clean') {
    const inventory = buildInventory(projectRoot, agentsDir);
    const selection = {
      ids: positionals,
      kinds: listOption(options.kind),
      statuses: listOption(options.status),
      olderThanDays: parseAgeDays(options['older-than']),
      all: options.all === true,
      force: options.force === true,
    };
    const choice = selectItems(inventory, selection);
    const deleteNow = options.yes === true && choice.selected.length > 0;
    if (deleteNow) deleteItems(agentsDir, choice.selected);
    if (deleteNow && existsSync(join(agentsDir, 'dashboard.js'))) writeDashboard(agentsDir, buildInventory(projectRoot, agentsDir));
    if (options.json) {
      console.log(JSON.stringify({ deleted: deleteNow, selected: choice.selected, skipped: choice.skipped }, null, 2));
      return;
    }
    const echoed = argumentList.slice(1).filter((argument, index, all) =>
      argument !== '--yes' && argument !== '--json' && argument !== '--project' && all[index - 1] !== '--project' && !argument.startsWith('--project='));
    printClean(choice, deleteNow, [...echoed, '--project', JSON.stringify(projectRoot)], projectRoot);
    return;
  }
  if (command === 'serve') {
    const port = options.port ? Number(options.port) : DEFAULT_PORT;
    const maxHours = options['max-hours'] ? Number(options['max-hours']) : DEFAULT_MAX_HOURS;
    if (!Number.isInteger(port) || port <= 0) throw new Error('--port takes a port number');
    if (!(maxHours > 0)) throw new Error('--max-hours takes a positive number');
    serveDashboard(projectRoot, agentsDir, { port, open: options.open === true, maxHours });
    return;
  }
  throw new Error(USAGE);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`bt-admin: ${error.message}`);
  process.exitCode = 1;
}
