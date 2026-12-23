'use strict';

/**
 * Packages a companion Unreal project for the web (plan T10, D-P7, D-P8): refuses up front when the engine has no
 * Wasm platform or no emscripten, rewrites the cooked map list and the late-chunk rules from the project's levels,
 * runs the engine's BuildCookRun into `<project>/Export/Wasm` (never inside the web app), and ends with the module
 * audit that proves no editor-control module reached the game.
 *
 * Three kinds of package: the quick one (Development) for trying a change on this computer, the release (Shipping) for
 * players on computers, and the release with mobile, which adds a second cook with phone textures to the same site. Phones
 * are a choice: most of their GPUs cannot read desktop (BC) textures, so they need that cook, and it costs time and space.
 * The recipe for it is the engine's own, `Engine/Platforms/Wasm/Skills/web-texture-sets/SKILL.md`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { WASM_MISSING_WARNING, shortVersion } = require('./discover');
const { runEngineProcess, scriptCommand, engineTools } = require('./engine-process');
const { applyIniEdits, readIniValue, GAME_INI, ENGINE_INI, SECTIONS, START_LEVEL, NEVER_COOK_LINES } = require('./scaffold');

/** The refusal when the engine's emscripten SDK check fails. */
const EMSCRIPTEN_MISSING =
  'Emscripten for the Wasm platform is missing — run `RunUAT Turnkey -command=InstallSdk -platform=Wasm`, then package again.';
/** The section holding the chunk rules. */
const ASSET_MANAGER_SECTION = '[/Script/Engine.AssetManagerSettings]';
/** Content folders that never hold a playable level of their own. */
const NON_LEVEL_FOLDERS = new Set(['__ExternalActors__', '__ExternalObjects__', 'Developers', 'Collections']);
/** The export folder, relative to the project root, and the game folder inside it. */
const EXPORT_FOLDER = 'Export';
const EXPORT_GAME_FOLDER = 'Wasm';
/** How long the SDK check and the whole package may take. */
const VERIFY_SDK_TIMEOUT_MS = 10 * 60_000;
const PACKAGE_TIMEOUT_MS = 4 * 60 * 60_000;
/** The cook flavor with ASTC textures, for phones and tablets, and the folder the engine stages it into. */
const PHONE_COOK_FLAVOR = 'ASTC';
const PHONE_STAGE_FOLDER = `Wasm_${PHONE_COOK_FLAVOR}`;
/** Leaves out the Brotli copies of a stage no player downloads: they take minutes, and the merged site makes its own. */
const INTERMEDIATE_STAGE_SWITCH = '-WasmNoBrotli';
/** The name an export's texture-sets tag gives the phone set; an export without it has desktop textures only. */
const PHONE_TEXTURE_SET_TAG = /<meta name="ue-texture-sets" content="[^"]*astc=/;
/** The emsdk folder the recipe uses when neither WASM_EMSDK_ROOT nor EMSDK is set. */
const DEFAULT_EMSDK_FOLDER = 'emsdk';
/** The first port the export server tries; the base URL a package result suggests before anything is served. */
const DEFAULT_SERVE_PORT = 8900;
/** How many error lines a failure report quotes. */
const REPORTED_ERROR_LINES = 6;
/** How many UAT summary lines, and when there are neither errors nor a summary how many last lines, a failure quotes. */
const REPORTED_SUMMARY_LINES = 2;
const REPORTED_LAST_LINES = 3;
/** Milliseconds in an hour, for the timeout sentence. */
const MILLISECONDS_PER_HOUR = 3_600_000;
const MILLISECONDS_PER_MINUTE = 60_000;

/** Module and plugin names that drive the editor and must never be in a game build (D-P8). */
const EDITOR_CONTROL_MODULE_PATTERNS = Object.freeze([/^ModelContextProtocol/i, /^ToolsetRegistry/i, /Toolset/i, /^PythonScript/i, /^AgentLook$/i, /^AIAssistant/i]);
/**
 * Engine-default modules every UE 5.9 game links that match those patterns but control nothing (checked on the live
 * BridgeDemo link, plan T10): the runtime geometry library MeshModelingToolset, the core types module ToolsetCore
 * (Engine/Source/Runtime), and PythonScriptPluginPreload, which Niagara and RigVM pull in and which compiles empty
 * without WITH_PYTHON, as on Wasm.
 */
const EXEMPT_MODULE_PATTERNS = Object.freeze([/^MeshModelingToolset/i, /^ToolsetCore$/i, /^PythonScriptPluginPreload$/i]);
/**
 * Plugins a receipt may list for the same reason. PythonScriptPlugin's only module that can reach a game is the
 * preload above (its editor module is UncookedOnly), and the linked modules are audited one by one.
 */
const EXEMPT_PLUGIN_PATTERNS = Object.freeze([/^MeshModelingToolset$/i, /^PythonScriptPlugin$/i]);
/** Linked objects in a link response file sit in `<config>/<Module>/` folders. */
const LINKED_MODULE_FOLDER = /\/(?:Development|Shipping|Test|Debug|DebugGame)\/([A-Za-z0-9_]+)\/[^/\s"]+\.(?:o|a|obj|lib)\b/g;
/** How deep the Wasm intermediates are searched for module folders and link response files. */
const INTERMEDIATE_SEARCH_DEPTH = 6;

/**
 * @typedef {{
 *   ok: boolean,
 *   text: string,
 *   refused?: boolean,
 *   exportFolder?: string,
 *   levels?: string[],
 *   lateChunks?: string[],
 *   sceneEnv?: { VITE_SCENE_BASE_URL: string, VITE_SCENE_LIST: string },
 *   audit?: ModuleAudit,
 * }} PackageResult
 * @typedef {{ ok: boolean, offenders: string[], checkedNames: number, receipts: string[] }} ModuleAudit
 */

// ── levels and cook settings ──

/**
 * Every level in the project's `Content/` folder as a `/Game/...` path, skipping external-actor folders and
 * `Developers`.
 * @param {string} root
 * @returns {string[]} Sorted.
 */
function listProjectLevels(root) {
  const contentRoot = path.join(root, 'Content');
  /** @type {string[]} */
  const levels = [];
  /** @param {string} folder @param {string} gamePath */
  const walk = (folder, gamePath) => {
    let entries = [];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!NON_LEVEL_FOLDERS.has(entry.name)) walk(path.join(folder, entry.name), `${gamePath}/${entry.name}`);
      } else if (entry.name.toLowerCase().endsWith('.umap')) {
        levels.push(`${gamePath}/${entry.name.slice(0, -'.umap'.length)}`);
      }
    }
  };
  walk(contentRoot, '/Game');
  return levels.sort((left, right) => left.localeCompare(right));
}

/**
 * The level the game starts in: the project's `GameDefaultMap` without its object suffix, or `Lvl_Start`.
 * @param {string} root
 * @returns {string}
 */
function startLevelOf(root) {
  const configured = readIniValue(path.join(root, ENGINE_INI), SECTIONS.maps, 'GameDefaultMap');
  if (!configured) return START_LEVEL;
  return configured.replace(/^"|"$/g, '').replace(/\.[^/.]+$/, '');
}

/**
 * The levels with the start level first (chunk 0) and the rest in name order.
 * @param {string[]} levels
 * @param {string} startLevel
 * @returns {string[]}
 */
function orderLevels(levels, startLevel) {
  const others = levels.filter((level) => level !== startLevel);
  return levels.includes(startLevel) ? [startLevel, ...others] : others;
}

/**
 * The cook and chunk settings for a level list (D-P7): `MapsToCook` names every level, and every level after the
 * start level gets its own late chunk through a `PrimaryAssetRules` entry, and the walled editor-control plugins'
 * content is never cooked. Entries this job wrote before for levels that are gone are removed; everything else in
 * the sections is kept.
 * @param {string[]} orderedLevels - Start level first.
 * @returns {import('./scaffold').IniEdit[]}
 */
function cookSettingsEdits(orderedLevels) {
  const cookLines = orderedLevels.map((level) => `+MapsToCook=(FilePath="${level}")`);
  const ruleLines = orderedLevels
    .slice(1)
    .map((level, index) => `+PrimaryAssetRules=(PrimaryAssetId="Map:${level}",Rules=(ChunkId=${index + 1},bApplyRecursively=True,CookRule=AlwaysCook))`);
  return [
    {
      file: GAME_INI,
      section: SECTIONS.packaging,
      set: { bGenerateChunks: 'True' },
      remove: (line) => line.startsWith('+MapsToCook=') && !cookLines.includes(line),
      add: [...cookLines, ...NEVER_COOK_LINES],
    },
    {
      file: GAME_INI,
      section: ASSET_MANAGER_SECTION,
      remove: (line) => line.startsWith('+PrimaryAssetRules=(PrimaryAssetId="Map:') && !ruleLines.includes(line),
      add: ruleLines,
    },
  ];
}

/**
 * Rewrites the project's cook list and chunk rules from its levels.
 * @param {string} root
 * @returns {{ levels: string[], changes: string[] }} The levels, start level first, and the ini changes.
 */
function rewriteCookSettings(root) {
  const levels = orderLevels(listProjectLevels(root), startLevelOf(root));
  const changes = levels.length ? applyIniEdits(root, cookSettingsEdits(levels)) : [];
  return { levels, changes };
}

// ── the environment and the SDK check ──

/**
 * The environment for the engine's Wasm tools: the recipe's `~/emsdk` as `WASM_EMSDK_ROOT` when neither it nor
 * `EMSDK` is set and that folder exists (package-wasm.sh does the same).
 * @param {NodeJS.ProcessEnv} env
 * @param {string} home
 * @returns {NodeJS.ProcessEnv}
 */
function wasmEnvironment(env, home) {
  if (env.WASM_EMSDK_ROOT || env.EMSDK) return env;
  const emsdk = path.join(home, DEFAULT_EMSDK_FOLDER);
  return fs.existsSync(emsdk) ? { ...env, WASM_EMSDK_ROOT: emsdk } : env;
}

// ── failures ──

/**
 * A failed package explained from its log: the last `Error:` lines and the UAT summary, not only the exit code.
 * @param {import('./engine-process').EngineRunResult} result
 * @returns {string}
 */
function packageFailureText(result) {
  if (result.aborted) return 'Packaging was cancelled.';
  if (result.timedOut) return `Packaging did not finish within ${PACKAGE_TIMEOUT_MS / MILLISECONDS_PER_HOUR} hours.`;
  const errorLines = result.tail.filter((line) => /\bError:/.test(line)).slice(-REPORTED_ERROR_LINES);
  const summaryLines = result.tail.filter((line) => /BUILD FAILED|AutomationTool exiting with ExitCode|BUILD SUCCESSFUL|Took [\d.]+s to run/.test(line)).slice(-REPORTED_SUMMARY_LINES);
  const parts = [`Packaging failed (exit code ${result.code}).`];
  if (errorLines.length) parts.push(`Errors:\n${errorLines.map((line) => `- ${line.trim()}`).join('\n')}`);
  if (summaryLines.length) parts.push(`UAT: ${summaryLines.map((line) => line.trim()).join(' | ')}`);
  if (!errorLines.length && !summaryLines.length) parts.push(`Last output: ${result.tail.slice(-REPORTED_LAST_LINES).join(' | ')}`);
  if (result.logFile) parts.push(`Full log: ${result.logFile}`);
  return parts.join('\n');
}

// ── the module audit ──

/**
 * Whether a name is an editor-control one (D-P8), apart from the engine defaults exempt for its kind.
 * @param {string} name
 * @param {readonly RegExp[]} exemptPatterns
 * @returns {boolean}
 */
function isEditorControlName(name, exemptPatterns = EXEMPT_MODULE_PATTERNS) {
  if (exemptPatterns.some((pattern) => pattern.test(name))) return false;
  return EDITOR_CONTROL_MODULE_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * The files under a folder, a few levels deep, whose names end with a suffix.
 * @param {string} folder
 * @param {string} suffix
 * @param {number} depth
 * @returns {string[]}
 */
function filesEndingWith(folder, suffix, depth) {
  if (depth < 0) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return filesEndingWith(full, suffix, depth - 1);
    return entry.name.endsWith(suffix) ? [full] : [];
  });
}

/**
 * The modules a link response file (`<Target>.js.rsp`) links: the module folder of every object and library in it,
 * the engine's prebuilt ones included.
 * @param {string} responseFile
 * @returns {string[]}
 */
function linkedModuleNames(responseFile) {
  let text = '';
  try {
    text = fs.readFileSync(responseFile, 'utf8');
  } catch {
    return [];
  }
  return [...text.replace(/\\/g, '/').matchAll(LINKED_MODULE_FOLDER)].map((match) => match[1]);
}

/**
 * The module folder names under a folder, a few levels deep.
 * @param {string} folder
 * @param {number} depth
 * @returns {string[]}
 */
function folderNames(folder, depth) {
  if (depth < 0) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => entry.isDirectory()).flatMap((entry) => [entry.name, ...folderNames(path.join(folder, entry.name), depth - 1)]);
}

/**
 * The plugin names a target receipt (`Binaries/Wasm/*.target`) records: its `BuildPlugins` and the plugin files among
 * its runtime dependencies.
 * @param {string} receiptFile
 * @returns {string[]}
 */
function receiptNames(receiptFile) {
  try {
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    const buildPlugins = Array.isArray(receipt.BuildPlugins) ? receipt.BuildPlugins.filter((name) => typeof name === 'string') : [];
    const dependencies = Array.isArray(receipt.RuntimeDependencies) ? receipt.RuntimeDependencies : [];
    const pluginFiles = dependencies
      .map((dependency) => (dependency && typeof dependency.Path === 'string' ? dependency.Path : ''))
      .filter((dependencyPath) => dependencyPath.toLowerCase().endsWith('.uplugin'))
      .map((dependencyPath) => path.posix.basename(dependencyPath.replace(/\\/g, '/'), '.uplugin'));
    return [...buildPlugins, ...pluginFiles];
  } catch {
    return [];
  }
}

/**
 * The module audit (D-P8): fails when the Wasm build links an MCP, toolset, Python, AgentLook or AIAssistant module —
 * read from the link response files and module folders under `Intermediate/Build/Wasm/**` — or its target receipt
 * (`Binaries/Wasm/*.target`) names such a plugin. The engine defaults in `EXEMPT_MODULE_PATTERNS` and
 * `EXEMPT_PLUGIN_PATTERNS` are allowed. A project with no Wasm receipt fails too, since nothing proves what was linked.
 * @param {string} root
 * @returns {ModuleAudit}
 */
function auditWasmModules(root) {
  const intermediateFolder = path.join(root, 'Intermediate', 'Build', 'Wasm');
  const moduleNames = folderNames(intermediateFolder, INTERMEDIATE_SEARCH_DEPTH);
  for (const responseFile of filesEndingWith(intermediateFolder, '.rsp', INTERMEDIATE_SEARCH_DEPTH)) moduleNames.push(...linkedModuleNames(responseFile));
  const binariesFolder = path.join(root, 'Binaries', 'Wasm');
  let receipts = [];
  try {
    receipts = fs.readdirSync(binariesFolder).filter((entry) => entry.endsWith('.target'));
  } catch {
    receipts = [];
  }
  const pluginNames = receipts.flatMap((receipt) => receiptNames(path.join(binariesFolder, receipt)));
  const offenders = [
    ...moduleNames.filter((name) => isEditorControlName(name, EXEMPT_MODULE_PATTERNS)),
    ...pluginNames.filter((name) => isEditorControlName(name, EXEMPT_PLUGIN_PATTERNS)),
  ];
  const uniqueOffenders = [...new Set(offenders)].sort();
  return { ok: uniqueOffenders.length === 0 && receipts.length > 0, offenders: uniqueOffenders, checkedNames: moduleNames.length + pluginNames.length, receipts };
}

/**
 * The sentence for an audit result.
 * @param {ModuleAudit} audit
 * @returns {string}
 */
function auditText(audit) {
  if (!audit.receipts.length) return 'Module audit failed: the Wasm build left no target receipt (Binaries/Wasm/*.target) to check.';
  if (!audit.ok) return `Module audit failed: the Wasm build links editor-control modules: ${audit.offenders.join(', ')}.`;
  return `Module audit passed: no MCP, toolset, Python, AgentLook or AIAssistant module in the Wasm build (${audit.checkedNames} names checked).`;
}

// ── results ──

/**
 * Whether a file is a level chunk from 1 to `lastLevelChunk` (Brotli siblings are not counted twice).
 * @param {string} fileName
 * @param {number} lastLevelChunk
 * @returns {boolean}
 */
function isLevelChunkFile(fileName, lastLevelChunk) {
  const match = /^pakchunk(\d+)-/.exec(fileName);
  if (!match || fileName.endsWith('.br')) return false;
  const chunkId = parseInt(match[1], 10);
  return chunkId >= 1 && chunkId <= lastLevelChunk;
}

/**
 * The late level chunks of an export: `pakchunk<N>` files with N from 1 to the last level chunk (chunk 0 is the
 * start-up download; the engine's own high-numbered chunks, such as 99, are not level chunks).
 * @param {string} exportGameFolder
 * @param {number} lastLevelChunk - The highest chunk id the chunk rules gave a level.
 * @returns {string[]} File names.
 */
function lateChunkFiles(exportGameFolder, lastLevelChunk) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} folder @param {number} depth */
  const walk = (folder, depth) => {
    if (depth < 0) return;
    let entries = [];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(folder, entry.name), depth - 1);
      else if (isLevelChunkFile(entry.name, lastLevelChunk)) files.push(entry.name);
    }
  };
  const searchDepth = 4;
  walk(exportGameFolder, searchDepth);
  return files.sort();
}

/**
 * The scene list UnrealTemplate reads: `Name|/Game/Path,…`, named after each level without its `Lvl_` prefix.
 * @param {string[]} levels
 * @returns {string}
 */
function sceneListOf(levels) {
  return levels.map((level) => `${path.posix.basename(level).replace(/^Lvl_/, '').replace(/_/g, ' ')}|${level}`).join(',');
}

/**
 * The paths of a project's export.
 * @param {string} root
 * @returns {{ exportFolder: string, gameFolder: string, serveScript: string }}
 */
function exportPaths(root) {
  const exportFolder = path.join(root, EXPORT_FOLDER);
  return { exportFolder, gameFolder: path.join(exportFolder, EXPORT_GAME_FOLDER), serveScript: path.join(exportFolder, 'serve.py') };
}

// ── the packaging steps ──

/**
 * @typedef {{ progress: string, logName: string, args: string[] }} PackageStep
 */

/**
 * The BuildCookRun commands of a package, in order. Without mobile it is one build with desktop textures: Development, or
 * Shipping for a release. With mobile it is always Shipping (an iPhone's browser can close a Development build's tab) and
 * three commands: build and cook the desktop set, cook the phone set from the same binaries, then stage again with the
 * phone set merged in, so each player downloads only the set their GPU uses.
 * @param {{ uproject: string, root: string, gameFolder: string, release: boolean, mobile: boolean, platform?: string }} options
 * @returns {PackageStep[]}
 */
function packageSteps({ uproject, root, gameFolder, release, mobile, platform = process.platform }) {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const base = ['BuildCookRun', `-project=${uproject}`, '-platform=Wasm', `-clientconfig=${release || mobile ? 'Shipping' : 'Development'}`];
  const stage = ['-stage', '-pak', '-iostore', '-package'];
  const archive = ['-archive', `-archivedirectory=${gameFolder}`];
  const quiet = ['-unattended', '-utf8output', '-nop4'];
  if (!mobile) return [{ progress: 'Building, cooking and packaging…', logName: 'BridgePackage.log', args: [...base, '-build', '-cook', ...stage, ...archive, ...quiet] }];
  return [
    { progress: 'Step 1 of 3: building the game and cooking desktop textures…', logName: 'BridgePackage-1-desktop.log', args: [...base, '-build', '-cook', ...stage, INTERMEDIATE_STAGE_SWITCH, ...quiet] },
    {
      progress: 'Step 2 of 3: cooking phone and tablet textures…',
      logName: 'BridgePackage-2-phone.log',
      args: [...base, '-skipbuild', '-cook', `-cookflavor=${PHONE_COOK_FLAVOR}`, ...stage, INTERMEDIATE_STAGE_SWITCH, ...quiet],
    },
    {
      progress: 'Step 3 of 3: putting both texture sets into one site…',
      logName: 'BridgePackage-3-merge.log',
      args: [...base, '-skipbuild', '-skipcook', ...stage, ...archive, `-WasmAddTextureSet=${join(root, 'Saved', 'StagedBuilds', PHONE_STAGE_FOLDER)}`, ...quiet],
    },
  ];
}

/**
 * Whether an export's page offers the phone texture set.
 * @param {string} gameFolder
 * @returns {boolean}
 */
function hasPhoneTextures(gameFolder) {
  try {
    return PHONE_TEXTURE_SET_TAG.test(fs.readFileSync(path.join(gameFolder, 'index.html'), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Which devices a finished package is for, and how to add phones, so the choice is always visible.
 * @param {{ release: boolean, mobile: boolean }} options
 * @returns {string}
 */
function devicesText({ release, mobile }) {
  if (mobile) return 'Devices: computers, phones and tablets — each downloads only its own textures. Phones need a current Chrome, or iOS 26 or later.';
  const addMobile = 'Most phones cannot run it; to add them, package with mobile (in a terminal: --mobile).';
  if (release) return `Devices: computers. ${addMobile}`;
  return `Devices: computers, for testing. To publish, package with release (in a terminal: --release). ${addMobile}`;
}

// ── the job ──

/**
 * Packages a companion project for Wasm, then audits its modules: a quick Development build, with `release` a Shipping
 * build, and with `mobile` a Shipping build that also has phone textures.
 * @param {{
 *   project: import('./discover').UnrealProject,
 *   engine: import('./discover').UnrealEngineInfo,
 *   release?: boolean,
 *   mobile?: boolean,
 *   onProgress?: (line: string) => void,
 *   signal?: AbortSignal,
 *   runEngine?: import('./engine-process').RunEngineProcess,
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   baseUrl?: string,
 * }} options - `baseUrl` is the export server's `index.html` URL when one is running.
 * @returns {Promise<PackageResult>}
 */
async function packageCompanionProject({
  project,
  engine,
  release = false,
  mobile = false,
  onProgress = () => undefined,
  signal,
  runEngine = runEngineProcess,
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  baseUrl = `http://localhost:${DEFAULT_SERVE_PORT}/index.html`,
}) {
  if (!engine.hasWasmPlatform) return { ok: false, refused: true, text: WASM_MISSING_WARNING(shortVersion(engine.version)) };
  const tools = engineTools(engine.root, platform);
  const toolEnv = wasmEnvironment(env, home);
  onProgress('Checking the Wasm SDK (emscripten)…');
  const verifyCommand = scriptCommand(tools.runUat, ['Turnkey', '-command=VerifySdk', '-platform=Wasm', '-unattended']);
  const verify = await runEngine(verifyCommand.file, verifyCommand.args, { cwd: project.root, env: toolEnv, timeoutMs: VERIFY_SDK_TIMEOUT_MS, signal });
  if (verify.aborted) return { ok: false, text: 'Packaging was cancelled.' };
  if (verify.timedOut) return { ok: false, text: `The Wasm SDK check (Turnkey VerifySdk) did not finish within ${VERIFY_SDK_TIMEOUT_MS / MILLISECONDS_PER_MINUTE} minutes — try packaging again.` };
  if (verify.code !== 0) return { ok: false, refused: true, text: EMSCRIPTEN_MISSING };

  const { levels, changes } = rewriteCookSettings(project.root);
  if (!levels.length) return { ok: false, text: `${project.name} has no levels under Content/ to package.` };
  onProgress(`Cooking ${levels.length} level(s): ${levels.join(', ')}${changes.length ? ` (${changes.length} cook setting change(s))` : ''}`);

  const { exportFolder, gameFolder } = exportPaths(project.root);
  for (const step of packageSteps({ uproject: project.uproject, root: project.root, gameFolder, release, mobile, platform })) {
    onProgress(step.progress);
    const command = scriptCommand(tools.runUat, step.args);
    const packaged = await runEngine(command.file, command.args, {
      cwd: project.root,
      env: toolEnv,
      timeoutMs: PACKAGE_TIMEOUT_MS,
      signal,
      onLine: onProgress,
      logFile: path.join(project.root, 'Saved', 'Logs', step.logName),
    });
    if (packaged.code !== 0 || packaged.aborted || packaged.timedOut) return { ok: false, text: packageFailureText(packaged), levels };
  }
  if (mobile && !hasPhoneTextures(gameFolder)) {
    return { ok: false, text: `The game was packaged, but ${EXPORT_FOLDER}/${EXPORT_GAME_FOLDER}/index.html lists no phone texture set, so phones could not run it.`, levels, exportFolder };
  }

  const audit = auditWasmModules(project.root);
  if (!audit.ok) return { ok: false, text: auditText(audit), audit, levels, exportFolder };
  const lateChunks = lateChunkFiles(gameFolder, levels.length - 1);
  const sceneEnv = { VITE_SCENE_BASE_URL: baseUrl, VITE_SCENE_LIST: sceneListOf(levels) };
  const chunkNote =
    levels.length > 1 && !lateChunks.length ? ' Warning: no late chunk (pakchunk1+) was produced, so every level is in the start-up download.' : '';
  const text = [
    `Packaged ${project.name} for the web (Wasm, ${release || mobile ? 'Shipping' : 'Development'}) into ${EXPORT_FOLDER}/${EXPORT_GAME_FOLDER} of the project.`,
    `Levels: ${levels.join(', ')}. Late chunk files: ${lateChunks.length}.${chunkNote}`,
    devicesText({ release, mobile }),
    auditText(audit),
    `For UnrealTemplate: VITE_SCENE_BASE_URL=${sceneEnv.VITE_SCENE_BASE_URL} VITE_SCENE_LIST="${sceneEnv.VITE_SCENE_LIST}" — serve it with unreal_serve start (in a terminal: codewrx unreal serve start).`,
  ].join('\n');
  return { ok: true, text, exportFolder, levels, lateChunks, sceneEnv, audit };
}

module.exports = {
  packageCompanionProject,
  packageSteps,
  hasPhoneTextures,
  devicesText,
  listProjectLevels,
  startLevelOf,
  orderLevels,
  rewriteCookSettings,
  cookSettingsEdits,
  auditWasmModules,
  auditText,
  isEditorControlName,
  packageFailureText,
  lateChunkFiles,
  sceneListOf,
  exportPaths,
  wasmEnvironment,
  EMSCRIPTEN_MISSING,
  ASSET_MANAGER_SECTION,
  DEFAULT_SERVE_PORT,
};
