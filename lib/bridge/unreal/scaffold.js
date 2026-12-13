'use strict';

/**
 * Creates a companion Unreal project, or adds the bridge to an existing one (plan T9, D-P5, D-P6, D-P8, D-P11).
 *
 * A new project is built inside `<Unreal>/.<Name>.partial/` and renamed to `<Unreal>/<Name>/` only after its editor
 * builds, its start level is built and the UnrealToolkit tests pass; any failure removes the partial folder, so a
 * project is all or nothing. An adopted project gets the same settings merged into its own files: every existing
 * setting is kept unless the bridge needs it changed, every change is listed, and a failed adopt puts every file back.
 *
 * The recipe is UnrealToolkit's TestProject and the Agent Reference's unreal-engine-platform.md §3 and §8.
 */

const fs = require('fs');
const path = require('path');

const { REFUSED_UNREAL_TOOLSETS } = require('./tiers');
const { firstFreePort, isLoopbackPortFree, FIRST_MCP_PORT, EDITOR_SETTINGS_INI, MCP_SETTINGS_SECTION } = require('./editor');
const { runEngineProcess, scriptCommand, engineTools } = require('./engine-process');
const { previewOriginPatterns } = require('../preview-origins');

/** The public UnrealToolkit repository as one tarball (unreal-engine-platform.md §3 step 2). */
const PLUGIN_ARCHIVE_URL = 'https://codeload.github.com/codewrxai/UnrealToolkit/tar.gz/refs/heads/main';
/** The top folder inside that tarball. */
const PLUGIN_ARCHIVE_ROOT = 'UnrealToolkit-main';
/** The plugin's intro shell, relative to the plugin folder, and where packaging stages it from. */
const PLUGIN_SHELL_FILE = 'Resources/Wasm/shell/unreal-toolkit-shell.js';
const PROJECT_SHELL_FILE = 'Build/Wasm/Template/shell/unreal-toolkit-shell.js';
/** The UnrealToolkit's trust-aware export server inside a companion project (extracted with the plugin). */
const PROJECT_SERVE_TOOL = 'Tools/serve.py';
/** The start-up level every companion project opens with. */
const START_LEVEL = '/Game/Maps/Lvl_Start';
/** UnrealTemplate's dev server, always allowed to embed the game. */
const DEFAULT_APP_ORIGIN = 'http://localhost:5173';
/**
 * The end of a create (or adopt) result where the hidden editor is unavailable: its finish step starts the editor
 * hidden only, never a window (D6).
 */
const EDITOR_NOT_STARTED = 'The editor was not started — headless jobs need no editor; start it with window "visible" to watch.';
/** The plugins that drive the editor: enabled for the editor target only, so no game build ever links them (D-P8). */
const EDITOR_CONTROL_PLUGINS = Object.freeze(['ModelContextProtocol', 'ToolsetRegistry', 'AllToolsets', 'PythonScriptPlugin', 'EditorScriptingUtilities', 'AgentLook']);
/**
 * Plugins kept off: the engine's own AI assistant, and the MCP client toolset whose proxied toolsets would escape the
 * ToolsetRegistry block list (plan T6 decision).
 */
const DISABLED_PLUGINS = Object.freeze(['AIAssistant', 'MCPClientToolset']);
/**
 * Content of the walled editor-control plugins that the cooker would still pick up (the plugin is enabled, its
 * module is not in the game): ToolsetRegistry's generated manifests import an editor-only class and fail the Wasm
 * cook (found live on UE 5.9.0, plan T10). Every package lists these as never cooked.
 */
const NEVER_COOKED_PLUGIN_CONTENT = Object.freeze(['/ToolsetRegistry', '/PythonScriptPlugin']);
/** The `DirectoriesToNeverCook` entries for that content. */
const NEVER_COOK_LINES = Object.freeze(NEVER_COOKED_PLUGIN_CONTENT.map((mountPoint) => `+DirectoriesToNeverCook=(Path="${mountPoint}")`));
/** The editor-only wall every editor-control plugin entry carries. */
const EDITOR_ONLY_TARGETS = Object.freeze(['Editor']);
/** A companion project name: a letter, then up to 19 letters or digits (it is also the C++ module name). */
const PROJECT_NAME = /^[A-Za-z][A-Za-z0-9]{0,19}$/;
const MAX_PROJECT_NAME_CHARS = 20;

/** The ini files the scaffold writes, relative to the project root. */
const ENGINE_INI = 'Config/DefaultEngine.ini';
const GAME_INI = 'Config/DefaultGame.ini';
const WASM_ENGINE_INI = 'Platforms/Wasm/Config/WasmEngine.ini';
/** The ini sections the scaffold writes. */
const SECTIONS = Object.freeze({
  maps: '[/Script/EngineSettings.GameMapsSettings]',
  renderer: '[/Script/Engine.RendererSettings]',
  hardware: '[/Script/HardwareTargeting.HardwareTargetingSettings]',
  mac: '[/Script/MacTargetPlatform.MacTargetSettings]',
  general: '[/Script/EngineSettings.GeneralProjectSettings]',
  packaging: '[/Script/UnrealEd.ProjectPackagingSettings]',
  webMessageBus: '[/Script/UnrealToolkit.WebMessageBusSettings]',
  toolsetRegistry: '[/Script/ToolsetRegistry.ToolsetRegistrySettings]',
  wasmTarget: '[/Script/WasmTargetPlatform.WasmTargetSettings]',
});

/**
 * UnrealToolkit tests bound to the plugin's own TestProject: they open its levels `/Game/Maps/Lvl_Test02` and
 * `Lvl_Test03`, which no other project has, so they cannot pass in a companion project and are left out of the verdict.
 */
const TESTPROJECT_BOUND_TESTS = Object.freeze(['UnrealToolkit.Level.OpenLevelRequest', 'UnrealToolkit.Level.SubscriptionsSurvive']);

/** How long each engine step may take. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const BUILD_EDITOR_TIMEOUT_MS = 90 * 60_000;
const BUILD_LEVEL_TIMEOUT_MS = 30 * 60_000;
const RUN_TESTS_TIMEOUT_MS = 30 * 60_000;

/** The scaffold's steps, numbered as the plan numbers them. */
const STEP_NAMES = Object.freeze({
  1: 'write the .uproject',
  2: 'write the C++ module',
  3: 'write DefaultEngine.ini',
  4: 'write DefaultGame.ini',
  5: 'write the editor and Wasm settings',
  6: 'download the UnrealToolkit plugin',
  7: 'build the editor',
  8: 'build Lvl_Start',
  9: 'run the UnrealToolkit tests',
  10: 'finish the project',
});
const STEP_COUNT = 10;
/** Where a failed scaffold's engine logs are kept, inside the folder the project was to be created in. */
const FAILURE_LOG_FOLDER = '.logs';
/** How many output lines a failed tar extraction and a failed engine step quote. */
const TAR_FAILURE_LINES = 3;
const ENGINE_FAILURE_LINES = 5;
/** The templates shipped beside this file. */
const TEMPLATE_FOLDER = path.join(__dirname, 'scaffold');
const START_LEVEL_SCENE = path.join(TEMPLATE_FOLDER, 'start-level.json');
/** The message the web app's Ping button sends, and the file-name ending of the subsystem that answers it. */
const PING_MESSAGE = 'demo:ping';
const PING_ANSWERER_SUFFIX = 'PingAnswerer';

/**
 * @typedef {{ ok: boolean, text: string }} StepOutcome
 * @typedef {{
 *   root: string,
 *   name: string,
 *   uproject: string,
 *   engine: import('./discover').UnrealEngineInfo,
 *   platform: string,
 *   signal?: AbortSignal,
 *   onLine: (line: string) => void,
 * }} StepContext
 *   `name` is the C++ module name, whose `<name>Editor` target the build step builds.
 * @typedef {{
 *   downloadPlugin: (context: StepContext) => Promise<StepOutcome>,
 *   buildEditor: (context: StepContext) => Promise<StepOutcome>,
 *   buildLevel: (context: StepContext & { sceneFile: string }) => Promise<StepOutcome>,
 *   runTests: (context: StepContext) => Promise<StepOutcome>,
 * }} ScaffoldSteps
 * @typedef {{
 *   file: string,
 *   section: string,
 *   set?: Record<string, string>,
 *   add?: string[],
 *   remove?: (line: string) => boolean,
 * }} IniEdit
 *   `set` keys hold one value; `add` lines are array entries (`+Key=value`, `-Key=value`) added when missing;
 *   `remove` drops the section lines it matches before anything is added.
 * @typedef {{ ok: true, name: string, root: string, uproject: string, port: number, text: string, changes: string[] }} ScaffoldSuccess
 * @typedef {{ ok: false, text: string }} ScaffoldFailure
 * @typedef {{
 *   engine: import('./discover').UnrealEngineInfo,
 *   origins?: string[],
 *   onProgress?: (line: string) => void,
 *   signal?: AbortSignal,
 *   steps?: Partial<ScaffoldSteps>,
 *   platform?: string,
 *   isPortFree?: (port: number) => Promise<boolean>,
 * }} ScaffoldOptions
 */

// ── ini files ──

/**
 * Applies one edit to the text of an ini file and lists what it changed. Lines outside the section are untouched.
 * @param {string} text
 * @param {IniEdit} edit
 * @returns {{ text: string, changes: string[] }}
 */
function applyIniEdit(text, edit) {
  const lines = text.length ? text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n') : [];
  /** @type {string[]} */
  const changes = [];
  const where = `${edit.file} ${edit.section}`;
  let start = lines.findIndex((line) => line.trim() === edit.section);
  if (start < 0) {
    if (lines.length) lines.push('');
    lines.push(edit.section);
    start = lines.length - 1;
  }
  const afterHeader = lines.slice(start + 1);
  const nextHeader = afterHeader.findIndex((line) => line.trim().startsWith('['));
  let body = nextHeader < 0 ? afterHeader : afterHeader.slice(0, nextHeader);
  const rest = nextHeader < 0 ? [] : afterHeader.slice(nextHeader);

  if (edit.remove) {
    const removing = /** @type {(line: string) => boolean} */ (edit.remove);
    const kept = body.filter((line) => !removing(line.trim()));
    for (const line of body) if (removing(line.trim())) changes.push(`${where}: removed ${line.trim()}`);
    body = kept;
  }
  for (const [key, value] of Object.entries(edit.set || {})) {
    const keyPattern = new RegExp(`^${escapeRegExp(key)}\\s*=`, 'i');
    const index = body.findIndex((line) => keyPattern.test(line.trim()));
    const wanted = `${key}=${value}`;
    if (index < 0) {
      body = insertBeforeTrailingBlanks(body, wanted);
      changes.push(`${where}: added ${wanted}`);
    } else if (body[index].trim() !== wanted) {
      changes.push(`${where}: ${body[index].trim()} → ${wanted}`);
      body[index] = wanted;
    }
  }
  for (const entry of edit.add || []) {
    if (body.some((line) => line.trim() === entry)) continue;
    body = insertBeforeTrailingBlanks(body, entry);
    changes.push(`${where}: added ${entry}`);
  }
  const updated = [...lines.slice(0, start + 1), ...body, ...rest].join('\n') + '\n';
  return { text: updated, changes };
}

/**
 * Adds a line at the end of a section body, before the blank lines that separate it from the next section.
 * @param {string[]} body
 * @param {string} line
 * @returns {string[]}
 */
function insertBeforeTrailingBlanks(body, line) {
  let end = body.length;
  while (end > 0 && body[end - 1].trim() === '') end -= 1;
  return [...body.slice(0, end), line, ...body.slice(end)];
}

/**
 * Escapes a string for use inside a regular expression.
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Applies ini edits to the files of a project, creating files and folders as needed.
 * @param {string} root - The project folder.
 * @param {IniEdit[]} edits
 * @returns {string[]} Every change made, one sentence each.
 */
function applyIniEdits(root, edits) {
  /** @type {string[]} */
  const changes = [];
  for (const edit of edits) {
    const file = path.join(root, edit.file);
    const before = readText(file);
    const result = applyIniEdit(before, edit);
    if (result.text === before) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, result.text);
    changes.push(...result.changes);
  }
  return changes;
}

/**
 * The value of one key in one section of an ini file, or undefined.
 * @param {string} file
 * @param {string} section
 * @param {string} key
 * @returns {string|undefined}
 */
function readIniValue(file, section, key) {
  const lines = readText(file).split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === section);
  if (start < 0) return undefined;
  const keyPattern = new RegExp(`^${escapeRegExp(key)}\\s*=`, 'i');
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) return undefined;
    if (keyPattern.test(trimmed)) return trimmed.slice(trimmed.indexOf('=') + 1).trim();
  }
  return undefined;
}

/**
 * A file's text, or '' when it does not exist.
 * @param {string} file
 * @returns {string}
 */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// ── the settings the bridge needs ──

/**
 * `"<origin>"` as an `AllowedOrigins` array entry, quoted because Unreal's ini parser cuts an unquoted value at `//`.
 * @param {string} origin
 * @returns {string}
 */
function allowedOriginLine(origin) {
  return `+AllowedOrigins="${origin}"`;
}

/**
 * The origins allowed to embed the game: each paired App Builder's origin, UnrealTemplate's dev server, any origin
 * the user named and, last, the preview patterns the paired builds earn (`https://*.webcontainer-api.io` only while
 * one reported a WebContainer runtime, D1/D2), without duplicates.
 * @param {{ servers?: Array<string | { server: string, sandboxProvider?: string }>, extra?: string[] }} sources -
 *   `servers` are App Builder URLs or their stored credentials (a bare URL carries no runtime); `extra` are origins.
 * @returns {string[]}
 */
function companionOrigins({ servers = [], extra = [] }) {
  const credentials = servers.map((entry) => (typeof entry === 'string' ? { server: entry } : entry));
  /** @type {string[]} */
  const origins = [];
  const candidates = [...credentials.map((credential) => originOf(credential.server)), DEFAULT_APP_ORIGIN, ...extra.map(originOf), ...previewOriginPatterns(credentials)];
  for (const origin of candidates) if (origin && !origins.includes(origin)) origins.push(origin);
  return origins;
}

/**
 * The origin of a URL, or undefined when it is not an http(s) URL.
 * @param {string} url
 * @returns {string|undefined}
 */
function originOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when a value is a web origin written as one (`https://example.com`, a trailing slash allowed): http or https,
 * with no path, query or fragment. A `*` in the host is not an origin (the URL parser accepts one): a subdomain
 * pattern is checked by `isWebOriginPattern` instead.
 * @param {unknown} value
 * @returns {boolean}
 */
function isWebOrigin(value) {
  return typeof value === 'string' && !value.includes('*') && originOf(value) === value.replace(/\/$/, '');
}

/**
 * The `DefaultEngine.ini` of a new companion project: the start level, TestProject's renderer recipe, and every web
 * renderer the engine can build.
 * @returns {IniEdit[]}
 */
function engineSettingsEdits() {
  const startMap = `${START_LEVEL}.${path.posix.basename(START_LEVEL)}`;
  return [
    {
      file: ENGINE_INI,
      section: SECTIONS.maps,
      set: { EditorStartupMap: startMap, GameDefaultMap: startMap, GlobalDefaultGameMode: '/Script/Engine.GameModeBase', GameInstanceClass: '/Script/Engine.GameInstance' },
    },
    {
      file: ENGINE_INI,
      section: SECTIONS.renderer,
      set: {
        'r.ReflectionMethod': '1',
        'r.DynamicGlobalIlluminationMethod': '1',
        'r.GenerateMeshDistanceFields': 'True',
        'r.AllowStaticLighting': 'False',
        'r.DefaultFeature.AutoExposure.ExtendDefaultLuminanceRange': 'True',
        'r.MobileHDR': 'True',
      },
    },
    // The web renderers to build beside mobile forward, which is always built: mobile deferred (it needs Mobile HDR) and
    // desktop SM5. The exported page picks one for each player: SM5 only where the browser and the GPU's speed allow it.
    { file: ENGINE_INI, section: SECTIONS.wasmTarget, set: { bTargetMobileDeferredTier: 'True', bTargetDesktopTier: 'True' } },
    {
      file: ENGINE_INI,
      section: SECTIONS.hardware,
      set: { TargetedHardwareClass: 'Desktop', AppliedTargetedHardwareClass: 'Desktop', DefaultGraphicsPerformance: 'Maximum', AppliedDefaultGraphicsPerformance: 'Maximum' },
    },
    { file: ENGINE_INI, section: SECTIONS.mac, add: ['-TargetedRHIs=SF_METAL_SM5', '+TargetedRHIs=SF_METAL_SM6'] },
  ];
}

/**
 * The `DefaultGame.ini` settings: chunked packaging that never cooks the walled plugins' content, the origins, the
 * bridge's level handling and the editor's toolset block list. A new project also gets its name, Development packaging and the start level in `MapsToCook`.
 * @param {{ name: string, origins: string[], isNewProject: boolean }} options
 * @returns {IniEdit[]}
 */
function gameSettingsEdits({ name, origins, isNewProject }) {
  /** @type {IniEdit[]} */
  const edits = [];
  if (isNewProject) {
    edits.push({ file: GAME_INI, section: SECTIONS.general, set: { ProjectName: name, Description: 'Companion Unreal project of the App Builder' } });
  }
  edits.push({
    file: GAME_INI,
    section: SECTIONS.packaging,
    set: isNewProject ? { bGenerateChunks: 'True', BuildConfiguration: 'PPBC_Development' } : { bGenerateChunks: 'True' },
    add: isNewProject ? [`+MapsToCook=(FilePath="${START_LEVEL}")`, ...NEVER_COOK_LINES] : [...NEVER_COOK_LINES],
  });
  edits.push({
    file: GAME_INI,
    section: SECTIONS.webMessageBus,
    add: origins.map(allowedOriginLine),
    set: { bForwardLoadEvents: 'True', bHandleOpenLevelRequests: 'True' },
  });
  edits.push({ file: GAME_INI, section: SECTIONS.toolsetRegistry, add: REFUSED_UNREAL_TOOLSETS.map((toolset) => `+BlockedNames="${toolset}"`) });
  return edits;
}

/**
 * The editor's MCP server settings (D-P11) and the Wasm platform settings (occlusion off, the intro shell).
 * @param {number} port
 * @returns {IniEdit[]}
 */
function editorAndWasmEdits(port) {
  return [
    { file: EDITOR_SETTINGS_INI, section: MCP_SETTINGS_SECTION, set: { ServerPortNumber: String(port), bAutoStartServer: 'True', bEnableToolSearch: 'False' } },
    { file: WASM_ENGINE_INI, section: SECTIONS.renderer, set: { 'r.AllowOcclusionQueries': 'False' } },
    { file: WASM_ENGINE_INI, section: SECTIONS.wasmTarget, set: { IntroShellScript: 'shell/unreal-toolkit-shell.js' } },
  ];
}

// ── the .uproject ──

/**
 * Merges the bridge's needs into a `.uproject` descriptor: UnrealToolkit enabled, the editor-control plugins enabled
 * for the editor target only, AIAssistant and MCPClientToolset off, and the game module when one is being added.
 * Every other entry is kept.
 * @param {Record<string, any>} descriptor - Parsed `.uproject`; it is changed in place.
 * @param {{ moduleName?: string }} options - `moduleName` adds that Runtime module when the project lacks it.
 * @returns {string[]} The changes made.
 */
function mergeUprojectDescriptor(descriptor, { moduleName }) {
  /** @type {string[]} */
  const changes = [];
  if (moduleName) {
    descriptor.Modules = Array.isArray(descriptor.Modules) ? descriptor.Modules : [];
    if (!descriptor.Modules.some((/** @type {any} */ module) => module && module.Name === moduleName)) {
      descriptor.Modules.push({ Name: moduleName, Type: 'Runtime', LoadingPhase: 'Default', AdditionalDependencies: ['Engine'] });
      changes.push(`.uproject: added the C++ module ${moduleName}`);
    }
  }
  descriptor.Plugins = Array.isArray(descriptor.Plugins) ? descriptor.Plugins : [];
  /** @type {[string, Record<string, unknown>][]} */
  const wanted = [
    ['UnrealToolkit', { Enabled: true }],
    ...EDITOR_CONTROL_PLUGINS.map((name) => /** @type {[string, Record<string, unknown>]} */ ([name, { Enabled: true, TargetAllowList: [...EDITOR_ONLY_TARGETS] }])),
    ...DISABLED_PLUGINS.map((name) => /** @type {[string, Record<string, unknown>]} */ ([name, { Enabled: false }])),
  ];
  for (const [name, fields] of wanted) {
    let entry = descriptor.Plugins.find((/** @type {any} */ plugin) => plugin && plugin.Name === name);
    if (!entry) {
      entry = { Name: name };
      descriptor.Plugins.push(entry);
    }
    for (const [field, value] of Object.entries(fields)) {
      if (JSON.stringify(entry[field]) === JSON.stringify(value)) continue;
      changes.push(`.uproject: ${name} ${field} ${JSON.stringify(entry[field])} → ${JSON.stringify(value)}`);
      entry[field] = value;
    }
  }
  return changes;
}

/**
 * The `.uproject` descriptor of a new companion project.
 * @param {{ name: string, association: string }} options
 * @returns {Record<string, any>}
 */
function newUprojectDescriptor({ name, association }) {
  const descriptor = { FileVersion: 3, EngineAssociation: association, Category: '', Description: 'Companion Unreal project of the App Builder.' };
  mergeUprojectDescriptor(descriptor, { moduleName: name });
  return descriptor;
}

/**
 * Writes a `.uproject` descriptor the way the editor does (tabs, a final newline).
 * @param {string} file
 * @param {Record<string, any>} descriptor
 */
function writeUproject(file, descriptor) {
  fs.writeFileSync(file, `${JSON.stringify(descriptor, null, '\t')}\n`);
}

// ── the C++ module ──

/**
 * Fills a template from the scaffold folder.
 * @param {string} templateName
 * @param {string} moduleName
 * @returns {string}
 */
function renderTemplate(templateName, moduleName) {
  return fs.readFileSync(path.join(TEMPLATE_FOLDER, templateName), 'utf8').replace(/\{\{Name\}\}/g, moduleName);
}

/**
 * Writes files under the root, creating their folders.
 * @param {string} root
 * @param {Record<string, string>} files - Text by path relative to the root.
 * @returns {string[]} The files written, relative to the root.
 */
function writeProjectFiles(root, files) {
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return Object.keys(files);
}

/**
 * The ping answerer's two source files: a game instance subsystem that answers `demo:ping` with `{ pong: true }` in
 * every level, as the UnrealToolkit TestProject's echo actor does.
 * @param {string} moduleName
 * @returns {Record<string, string>} Text by path relative to the project root.
 */
function pingAnswererFiles(moduleName) {
  return {
    [`Source/${moduleName}/${moduleName}${PING_ANSWERER_SUFFIX}.h`]: renderTemplate('PingAnswerer.h.txt', moduleName),
    [`Source/${moduleName}/${moduleName}${PING_ANSWERER_SUFFIX}.cpp`]: renderTemplate('PingAnswerer.cpp.txt', moduleName),
  };
}

/**
 * Writes the game module, its ping answerer and its two targets (BuildSettingsVersion V8, include order 5.9, depending
 * on UnrealToolkit).
 * @param {string} root
 * @param {string} moduleName
 * @returns {string[]} The files written, relative to the root.
 */
function writeModuleSources(root, moduleName) {
  return writeProjectFiles(root, {
    [`Source/${moduleName}/${moduleName}.Build.cs`]: renderTemplate('Module.Build.cs.txt', moduleName),
    [`Source/${moduleName}/${moduleName}.cpp`]: renderTemplate('Module.cpp.txt', moduleName),
    ...pingAnswererFiles(moduleName),
    [`Source/${moduleName}.Target.cs`]: renderTemplate('Game.Target.cs.txt', moduleName),
    [`Source/${moduleName}Editor.Target.cs`]: renderTemplate('Editor.Target.cs.txt', moduleName),
  });
}

/**
 * True when some C++ file under `Source/` already handles `demo:ping` (the project has its own answerer).
 * @param {string} root
 * @returns {boolean}
 */
function hasPingAnswerer(root) {
  const pending = [path.join(root, 'Source')];
  while (pending.length) {
    const folder = /** @type {string} */ (pending.pop());
    let entries = [];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(folder, entry.name);
      if (entry.isDirectory()) pending.push(entryPath);
      else if (/\.(h|hpp|cpp)$/.test(entry.name) && readText(entryPath).includes(PING_MESSAGE)) return true;
    }
  }
  return false;
}

/**
 * Adds the ping answerer to an adopted C++ project's game module, unless the project already answers `demo:ping`.
 * The module gets an UnrealToolkit dependency when its Build.cs has none.
 * @param {string} root
 * @param {string} moduleName
 * @returns {string[]} The changes made, or the one sentence saying why none were.
 */
function addPingAnswerer(root, moduleName) {
  if (hasPingAnswerer(root)) return [`kept the project's own ${PING_MESSAGE} answerer`];
  const buildFileRelative = `Source/${moduleName}/${moduleName}.Build.cs`;
  const buildFile = path.join(root, ...buildFileRelative.split('/'));
  const buildText = readText(buildFile);
  if (!buildText) return [`no ${PING_MESSAGE} answerer added: ${buildFileRelative} was not found`];
  /** @type {string[]} */
  const changes = [];
  if (!buildText.includes('"UnrealToolkit"')) {
    const constructorStart = /(:\s*base\s*\(\s*Target\s*\)\s*\{)/;
    if (!constructorStart.test(buildText)) return [`no ${PING_MESSAGE} answerer added: ${buildFileRelative} has no ModuleRules constructor to add the UnrealToolkit dependency to`];
    fs.writeFileSync(buildFile, buildText.replace(constructorStart, '$1\n\t\tPrivateDependencyModuleNames.Add("UnrealToolkit");'));
    changes.push(`${buildFileRelative}: added the UnrealToolkit dependency`);
  }
  changes.push(...writeProjectFiles(root, pingAnswererFiles(moduleName)).map((file) => `added ${file}`));
  return changes;
}

/**
 * The editor target a C++ project builds: the name before `Editor.Target.cs` in `Source/`, or undefined.
 * @param {string} root
 * @returns {string|undefined} For example `MyGame` for `Source/MyGameEditor.Target.cs`.
 */
function editorTargetModule(root) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(root, 'Source'));
  } catch {
    return undefined;
  }
  const target = entries.find((entry) => /Editor\.Target\.cs$/.test(entry));
  return target ? target.replace(/Editor\.Target\.cs$/, '') : undefined;
}

/**
 * A C++ module name made from a project name: letters and digits only, starting with a letter.
 * @param {string} projectName
 * @returns {string}
 */
function moduleNameFor(projectName) {
  const letters = projectName.replace(/[^A-Za-z0-9]/g, '');
  const named = /^[A-Za-z]/.test(letters) ? letters : `Game${letters}`;
  return named.slice(0, MAX_PROJECT_NAME_CHARS);
}

// ── the engine steps ──

/**
 * The real engine steps: download the plugin, build the editor, build a level headless and run the plugin's tests.
 * @param {{ runEngine?: import('./engine-process').RunEngineProcess, fetch?: typeof globalThis.fetch }} [deps]
 * @returns {ScaffoldSteps}
 */
function defaultScaffoldSteps({ runEngine = runEngineProcess, fetch: fetchImpl = globalThis.fetch } = {}) {
  return {
    downloadPlugin: (context) => downloadPlugin(context, { runEngine, fetchImpl }),
    buildEditor: (context) => buildEditor(context, runEngine),
    buildLevel: (context) => buildLevel(context, runEngine),
    runTests: (context) => runToolkitTests(context, runEngine),
  };
}

/**
 * Downloads the UnrealToolkit tarball and extracts `Plugins/UnrealToolkit` and `Tools/build_level.py` into the
 * project (D-P6), plus `Tools/serve.py` when the tarball has it (`unreal_serve` copies it over the export's).
 * Works in `Saved/Bridge/` so the move stays on one volume.
 * @param {StepContext} context
 * @param {{ runEngine: import('./engine-process').RunEngineProcess, fetchImpl: typeof globalThis.fetch }} deps
 * @returns {Promise<StepOutcome>}
 */
async function downloadPlugin({ root, signal }, { runEngine, fetchImpl }) {
  const workFolder = path.join(root, 'Saved', 'Bridge', `download-${Date.now()}`);
  fs.mkdirSync(workFolder, { recursive: true });
  try {
    const response = await fetchImpl(PLUGIN_ARCHIVE_URL, { signal });
    if (!response.ok) return { ok: false, text: `the download of ${PLUGIN_ARCHIVE_URL} answered HTTP ${response.status}.` };
    const archive = path.join(workFolder, 'UnrealToolkit.tar.gz');
    fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    const pluginEntry = `${PLUGIN_ARCHIVE_ROOT}/Plugins/UnrealToolkit`;
    const levelToolEntry = `${PLUGIN_ARCHIVE_ROOT}/Tools/build_level.py`;
    const extract = await runEngine('tar', ['-xzf', archive, '-C', workFolder, pluginEntry, levelToolEntry], { timeoutMs: DOWNLOAD_TIMEOUT_MS, signal });
    if (extract.code !== 0) return { ok: false, text: `tar could not extract the plugin: ${extract.tail.slice(-TAR_FAILURE_LINES).join(' ') || `exit code ${extract.code}`}` };
    fs.mkdirSync(path.join(root, 'Plugins'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Tools'), { recursive: true });
    fs.renameSync(path.join(workFolder, ...pluginEntry.split('/')), path.join(root, 'Plugins', 'UnrealToolkit'));
    fs.renameSync(path.join(workFolder, ...levelToolEntry.split('/')), path.join(root, 'Tools', 'build_level.py'));
    await extractServeTool({ archive, workFolder, root, signal }, runEngine);
    return { ok: true, text: `UnrealToolkit ${pluginVersion(root) || '(no version)'}` };
  } catch (error) {
    return { ok: false, text: `the plugin download failed: ${/** @type {Error} */ (error).message}` };
  } finally {
    fs.rmSync(workFolder, { recursive: true, force: true });
  }
}

/**
 * Extracts the toolkit's trust-aware export server (`Tools/serve.py`) into the project. Optional: a tarball from
 * before the toolkit shipped it lacks the file, and then nothing changes (serving falls back to the export's own).
 * @param {{ archive: string, workFolder: string, root: string, signal?: AbortSignal }} paths
 * @param {import('./engine-process').RunEngineProcess} runEngine
 * @returns {Promise<boolean>} True when the file was extracted.
 */
async function extractServeTool({ archive, workFolder, root, signal }, runEngine) {
  const entry = `${PLUGIN_ARCHIVE_ROOT}/${PROJECT_SERVE_TOOL}`;
  const extract = await runEngine('tar', ['-xzf', archive, '-C', workFolder, entry], { timeoutMs: DOWNLOAD_TIMEOUT_MS, signal });
  const extracted = path.join(workFolder, ...entry.split('/'));
  if (extract.code !== 0 || !fs.existsSync(extracted)) return false;
  fs.renameSync(extracted, path.join(root, ...PROJECT_SERVE_TOOL.split('/')));
  return true;
}

/**
 * The `VersionName` of the project's UnrealToolkit plugin, or undefined.
 * @param {string} root
 * @returns {string|undefined}
 */
function pluginVersion(root) {
  try {
    const descriptor = JSON.parse(fs.readFileSync(path.join(root, 'Plugins', 'UnrealToolkit', 'UnrealToolkit.uplugin'), 'utf8'));
    return typeof descriptor.VersionName === 'string' ? descriptor.VersionName : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds the project's editor target (`<Module>Editor <Host> Development`).
 * @param {StepContext} context
 * @param {import('./engine-process').RunEngineProcess} runEngine
 * @returns {Promise<StepOutcome>}
 */
async function buildEditor({ root, name, uproject, engine, platform, signal, onLine }, runEngine) {
  const tools = engineTools(engine.root, platform);
  const command = scriptCommand(tools.buildScript, [`${name}Editor`, tools.hostPlatform, 'Development', `-Project=${uproject}`, '-WaitMutex']);
  const logFile = path.join(root, 'Saved', 'Logs', 'BridgeBuildEditor.log');
  const result = await runEngine(command.file, command.args, { cwd: root, timeoutMs: BUILD_EDITOR_TIMEOUT_MS, signal, onLine, logFile });
  if (result.code === 0) return { ok: true, text: `${name}Editor built.` };
  return { ok: false, text: failureSummary(result, 'the editor build') };
}

/**
 * The log a headless level build writes by default.
 * @param {string} root - The project root.
 * @returns {string}
 */
function buildLevelLogOf(root) {
  return path.join(root, 'Saved', 'Logs', 'BridgeBuildLevel.log');
}

/**
 * Builds a level from a scene file with UnrealToolkit's `build_level.py` in a headless editor. The editor's exit code
 * is not trusted; the log's last `BUILDLEVEL DONE` line decides, as `build-level.sh` does.
 * @param {StepContext & { sceneFile: string, editorLog?: string }} context - `editorLog` is the editor's log file
 *   (default `Saved/Logs/BridgeBuildLevel.log`).
 * @param {import('./engine-process').RunEngineProcess} runEngine
 * @returns {Promise<StepOutcome>}
 */
async function buildLevel({ root, uproject, engine, platform, signal, onLine, sceneFile, editorLog = buildLevelLogOf(root) }, runEngine) {
  const tools = engineTools(engine.root, platform);
  const args = [
    uproject,
    '-run=pythonscript',
    `-script=${path.join(root, 'Tools', 'build_level.py')}`,
    '-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities',
    '-unattended',
    '-nosplash',
    '-nullrhi',
    `-abslog=${editorLog}`,
  ];
  const env = { ...process.env, UNREAL_TOOLKIT_SCENE: sceneFile };
  const result = await runEngine(tools.editorCommand, args, { cwd: root, env, timeoutMs: BUILD_LEVEL_TIMEOUT_MS, signal, onLine });
  if (result.aborted || result.timedOut) return { ok: false, text: failureSummary(result, 'the level build') };
  const doneLines = readText(editorLog)
    .split(/\r?\n/)
    .filter((line) => line.includes('BUILDLEVEL DONE'));
  const lastDone = doneLines.length ? doneLines[doneLines.length - 1] : '';
  if (lastDone.includes('BUILDLEVEL DONE ok')) return { ok: true, text: lastDone.slice(lastDone.indexOf('BUILDLEVEL')) };
  if (lastDone) return { ok: false, text: lastDone.slice(lastDone.indexOf('BUILDLEVEL')) };
  return { ok: false, text: `the editor stopped before build_level.py finished (log: ${editorLog}).` };
}

/**
 * Runs the UnrealToolkit automation tests headless; every one in the report must succeed.
 * @param {StepContext} context
 * @param {import('./engine-process').RunEngineProcess} runEngine
 * @returns {Promise<StepOutcome>}
 */
async function runToolkitTests({ root, uproject, engine, platform, signal, onLine }, runEngine) {
  const tools = engineTools(engine.root, platform);
  const reportFolder = path.join(root, 'Saved', 'Bridge', 'ToolkitTests');
  fs.rmSync(reportFolder, { recursive: true, force: true });
  const editorLog = path.join(root, 'Saved', 'Logs', 'BridgeToolkitTests.log');
  const args = [
    uproject,
    '-ExecCmds=Automation RunTests UnrealToolkit; Quit',
    '-nullrhi',
    '-unattended',
    '-nosplash',
    `-ReportExportPath=${reportFolder}`,
    `-abslog=${editorLog}`,
  ];
  const result = await runEngine(tools.editorCommand, args, { cwd: root, timeoutMs: RUN_TESTS_TIMEOUT_MS, signal, onLine });
  if (result.aborted || result.timedOut) return { ok: false, text: failureSummary(result, 'the UnrealToolkit tests') };
  return readTestReport(path.join(reportFolder, 'index.json'));
}

/**
 * Judges an automation report: at least one UnrealToolkit test, and every one a success, apart from the tests
 * bound to the plugin's TestProject levels (`TESTPROJECT_BOUND_TESTS`), which are reported as not applicable.
 * @param {string} reportFile - The report's `index.json` (UTF-8, often with a byte-order mark).
 * @returns {StepOutcome}
 */
function readTestReport(reportFile) {
  let report;
  try {
    report = JSON.parse(readText(reportFile).replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, text: `the test run wrote no report (${reportFile}).` };
  }
  const toolkitTests = Array.isArray(report.tests) ? report.tests.filter((test) => String(test.fullTestPath || '').startsWith('UnrealToolkit.')) : [];
  const tests = toolkitTests.filter((test) => !TESTPROJECT_BOUND_TESTS.includes(test.fullTestPath));
  const notApplicable = toolkitTests.length - tests.length;
  if (!tests.length) return { ok: false, text: 'the test run found no UnrealToolkit tests.' };
  const failed = tests.filter((test) => test.state !== 'Success');
  if (failed.length) return { ok: false, text: `${failed.length} of ${tests.length} UnrealToolkit tests failed: ${failed.map((test) => test.fullTestPath).join(', ')}.` };
  const skippedNote = notApplicable ? ` (${notApplicable} more need the plugin's TestProject levels and do not apply here)` : '';
  return { ok: true, text: `${tests.length} of ${tests.length} UnrealToolkit tests passed${skippedNote}.` };
}

/**
 * A failed engine step in one sentence: cancelled, timed out, or the last error lines of its output.
 * @param {import('./engine-process').EngineRunResult} result
 * @param {string} what
 * @returns {string}
 */
function failureSummary(result, what) {
  if (result.aborted) return `${what} was cancelled.`;
  if (result.timedOut) return `${what} timed out.`;
  const errorLines = result.tail.filter((line) => /\berror\b/i.test(line)).slice(-ENGINE_FAILURE_LINES);
  const shown = (errorLines.length ? errorLines : result.tail.slice(-ENGINE_FAILURE_LINES)).join(' | ');
  const logNote = result.logFile ? ` (log: ${result.logFile})` : '';
  return `${what} failed with exit code ${result.code}: ${shown}${logNote}`;
}

// ── naming ──

/**
 * The first free project name in a folder: the name itself, else the name with 2, 3 … appended (a digit,
 * not `-2`, because the name is also the C++ module name). Compared case-insensitively.
 * @param {string} unrealDir
 * @param {string} name
 * @returns {string}
 */
function availableProjectName(unrealDir, name) {
  let taken = [];
  try {
    taken = fs.readdirSync(unrealDir).map((entry) => entry.toLowerCase());
  } catch {
    taken = [];
  }
  const isTaken = (/** @type {string} */ candidate) => taken.includes(candidate.toLowerCase()) || taken.includes(`.${candidate.toLowerCase()}.partial`);
  if (!isTaken(name)) return name;
  for (let suffix = 2; ; suffix += 1) {
    const ending = String(suffix);
    const candidate = `${name.slice(0, MAX_PROJECT_NAME_CHARS - ending.length)}${ending}`;
    if (!isTaken(candidate)) return candidate;
  }
}

// ── create ──

/**
 * Creates a companion project (steps 1–9 of T9 plus the rename of step 10). The caller remembers it and
 * starts its editor hidden where the hidden editor is supported; elsewhere it ends with `EDITOR_NOT_STARTED` (D6).
 * @param {{ name: string, unrealDir: string } & ScaffoldOptions} options
 * @returns {Promise<ScaffoldSuccess|ScaffoldFailure>}
 */
async function createCompanionProject({ name, unrealDir, engine, origins = [DEFAULT_APP_ORIGIN], onProgress = () => undefined, signal, steps = {}, platform = process.platform, isPortFree = isLoopbackPortFree }) {
  if (!PROJECT_NAME.test(name)) return { ok: false, text: `The Unreal project name "${name}" is not valid — start with a letter, then use at most 19 letters or digits.` };
  fs.mkdirSync(unrealDir, { recursive: true });
  const projectName = availableProjectName(unrealDir, name);
  /** The folder as the texts name it: without its path, which stays on this computer. */
  const folderName = path.basename(unrealDir);
  const partialRoot = path.join(unrealDir, `.${projectName}.partial`);
  const finalRoot = path.join(unrealDir, projectName);
  fs.rmSync(partialRoot, { recursive: true, force: true });
  fs.mkdirSync(partialRoot, { recursive: true });
  const engineSteps = { ...defaultScaffoldSteps(), ...steps };
  const runner = createStepRunner(onProgress, signal);

  try {
    const port = await firstFreePort(FIRST_MCP_PORT, isPortFree);
    const partialUproject = path.join(partialRoot, `${projectName}.uproject`);
    runner.begin(1);
    writeUproject(partialUproject, newUprojectDescriptor({ name: projectName, association: engine.association }));
    runner.begin(2);
    writeModuleSources(partialRoot, projectName);
    runner.begin(3);
    applyIniEdits(partialRoot, engineSettingsEdits());
    runner.begin(4);
    applyIniEdits(partialRoot, gameSettingsEdits({ name: projectName, origins, isNewProject: true }));
    runner.begin(5);
    applyIniEdits(partialRoot, editorAndWasmEdits(port));
    const context = { root: partialRoot, name: projectName, uproject: partialUproject, engine, platform, signal, onLine: runner.onLine };
    const pluginText = await runner.run(6, () => installPlugin(partialRoot, context, engineSteps));
    await runner.run(7, () => engineSteps.buildEditor(context));
    const levelText = await runner.run(8, () => engineSteps.buildLevel({ ...context, sceneFile: START_LEVEL_SCENE }));
    const testText = await runner.run(9, () => engineSteps.runTests(context));
    runner.begin(10);
    fs.rmSync(path.join(partialRoot, 'Saved', 'Bridge'), { recursive: true, force: true });
    fs.renameSync(partialRoot, finalRoot);
    const text =
      `Created the companion Unreal project "${projectName}" in the folder "${folderName}" for Unreal Engine ${engine.version}: ` +
      `the editor builds, ${testText} ${levelText.replace(/^BUILDLEVEL DONE ok\s*/, 'Start level: ')}. ${pluginText} is installed; the editor's MCP port is ${port}; ` +
      `${origins.length} origin(s) may embed the game.`;
    return { ok: true, name: projectName, root: finalRoot, uproject: path.join(finalRoot, `${projectName}.uproject`), port, text, changes: [] };
  } catch (error) {
    const keptLogs = keepFailureLogs(partialRoot, unrealDir, projectName);
    fs.rmSync(partialRoot, { recursive: true, force: true });
    const logNote = keptLogs ? ` The engine logs are kept in ${folderName}/${keptLogs}.` : '';
    return { ok: false, text: `${runner.failureText(error)} Nothing was created.${logNote}` };
  }
}

/**
 * Moves a failed scaffold's engine logs to `.logs/<Name>` in the folder the project was to be created in (a dot
 * folder, never listed as a project), so the failure can still be read after the partial folder is removed.
 * Never throws: logs that cannot be moved are given up, so the caller still removes the partial folder.
 * @param {string} partialRoot
 * @param {string} unrealDir
 * @param {string} projectName
 * @returns {string|undefined} The kept folder relative to `unrealDir`, or undefined when there were no logs
 *   or they could not be moved.
 */
function keepFailureLogs(partialRoot, unrealDir, projectName) {
  const logs = path.join(partialRoot, 'Saved', 'Logs');
  if (!fs.existsSync(logs)) return undefined;
  const relative = path.join(FAILURE_LOG_FOLDER, projectName);
  const target = path.join(unrealDir, relative);
  try {
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(logs, target);
    return relative;
  } catch {
    return undefined;
  }
}

/**
 * Step 6: the plugin and `build_level.py` from the tarball, then the plugin's intro shell staged for packaging.
 * @param {string} root
 * @param {StepContext} context
 * @param {ScaffoldSteps} engineSteps
 * @returns {Promise<StepOutcome>}
 */
async function installPlugin(root, context, engineSteps) {
  const downloaded = await engineSteps.downloadPlugin(context);
  if (!downloaded.ok) return downloaded;
  const shellSource = path.join(root, 'Plugins', 'UnrealToolkit', ...PLUGIN_SHELL_FILE.split('/'));
  if (!fs.existsSync(shellSource)) return { ok: false, text: `the plugin has no intro shell (${PLUGIN_SHELL_FILE}).` };
  const shellTarget = path.join(root, ...PROJECT_SHELL_FILE.split('/'));
  fs.mkdirSync(path.dirname(shellTarget), { recursive: true });
  fs.copyFileSync(shellSource, shellTarget);
  return downloaded;
}

/** A failed step, carried as an exception so the scaffold stops at the first failure. */
class StepFailure extends Error {}

/**
 * Numbers the steps, reports each one as `n/10 …`, forwards engine output as progress and turns a failed step
 * into a `StepFailure` that names it.
 * @param {(line: string) => void} onProgress
 * @param {AbortSignal|undefined} signal
 */
function createStepRunner(onProgress, signal) {
  let currentStep = 0;
  /** @param {number} step */
  const begin = (step) => {
    if (signal && signal.aborted) throw new StepFailure('cancelled.');
    currentStep = step;
    onProgress(`${step}/${STEP_COUNT} ${STEP_NAMES[/** @type {keyof typeof STEP_NAMES} */ (step)]}`);
  };
  return {
    begin,
    /** @param {string} line */
    onLine: (line) => onProgress(`${currentStep}/${STEP_COUNT} ${line}`),
    /**
     * Runs one engine step and returns its text, or throws when it failed.
     * @param {number} step
     * @param {() => Promise<StepOutcome>} work
     * @returns {Promise<string>}
     */
    async run(step, work) {
      begin(step);
      const outcome = await work();
      if (!outcome.ok) throw new StepFailure(outcome.text);
      return outcome.text;
    },
    /**
     * The sentence for whatever stopped the scaffold.
     * @param {unknown} error
     * @returns {string}
     */
    failureText(error) {
      const message = error instanceof Error ? error.message : String(error);
      const stepName = STEP_NAMES[/** @type {keyof typeof STEP_NAMES} */ (currentStep)] || 'prepare';
      return `Step ${currentStep}/${STEP_COUNT} (${stepName}) failed: ${message}`;
    },
  };
}

// ── adopt ──

/**
 * Adds the bridge to an existing project: steps 1 and 4–9 of T9 merged into its own files. A Blueprint-only project
 * gets the C++ module first. The start level is built only when the project names no `GameDefaultMap` of its own.
 * On any failure every file the adopt added is removed and every file it changed is put back, so the plugin is never
 * left half-enabled.
 * @param {{ uproject: string } & ScaffoldOptions} options
 * @returns {Promise<ScaffoldSuccess|ScaffoldFailure>}
 */
async function adoptProject({ uproject, engine, origins = [DEFAULT_APP_ORIGIN], onProgress = () => undefined, signal, steps = {}, platform = process.platform, isPortFree = isLoopbackPortFree }) {
  const root = path.dirname(uproject);
  const projectName = path.basename(uproject, path.extname(uproject));
  let descriptor;
  try {
    descriptor = JSON.parse(fs.readFileSync(uproject, 'utf8'));
  } catch {
    return { ok: false, text: `${uproject} is not a readable .uproject file.` };
  }
  const isBlueprintOnly = !fs.existsSync(path.join(root, 'Source'));
  const moduleName = isBlueprintOnly ? moduleNameFor(projectName) : editorTargetModule(root);
  if (!moduleName) return { ok: false, text: `${projectName} has a Source folder but no editor target (Source/<Name>Editor.Target.cs).` };
  const hasOwnStartMap = Boolean(readIniValue(path.join(root, ENGINE_INI), SECTIONS.maps, 'GameDefaultMap'));
  const backup = backUpProjectFiles(root, uproject, moduleName);
  const engineSteps = { ...defaultScaffoldSteps(), ...steps };
  const runner = createStepRunner(onProgress, signal);
  /** @type {string[]} */
  const changes = [];

  try {
    const port = await firstFreePort(FIRST_MCP_PORT, isPortFree);
    runner.begin(1);
    changes.push(...mergeUprojectDescriptor(descriptor, { moduleName: isBlueprintOnly ? moduleName : undefined }));
    writeUproject(uproject, descriptor);
    runner.begin(2);
    if (isBlueprintOnly) changes.push(...writeModuleSources(root, moduleName).map((file) => `added ${file}`));
    else changes.push(...addPingAnswerer(root, moduleName));
    runner.begin(4);
    changes.push(...applyIniEdits(root, gameSettingsEdits({ name: projectName, origins, isNewProject: false })));
    runner.begin(5);
    changes.push(...applyIniEdits(root, editorAndWasmEdits(port)));
    const context = { root, name: moduleName, uproject, engine, platform, signal, onLine: runner.onLine };
    const hasPlugin = fs.existsSync(path.join(root, 'Plugins', 'UnrealToolkit', 'UnrealToolkit.uplugin'));
    const hasLevelTool = fs.existsSync(path.join(root, 'Tools', 'build_level.py'));
    const serveTool = path.join(root, ...PROJECT_SERVE_TOOL.split('/'));
    const hadServeTool = fs.existsSync(serveTool);
    if (!hasPlugin || !hasLevelTool) {
      await runner.run(6, () => installPluginForAdopt(root, context, engineSteps, { hasPlugin, hasLevelTool }));
      if (!hasPlugin) changes.push('added Plugins/UnrealToolkit');
      if (!hasLevelTool) changes.push('added Tools/build_level.py');
      if (!hadServeTool && fs.existsSync(serveTool)) changes.push(`added ${PROJECT_SERVE_TOOL}`);
      changes.push(`added ${PROJECT_SHELL_FILE}`);
    }
    await runner.run(7, () => engineSteps.buildEditor(context));
    if (!hasOwnStartMap) {
      await runner.run(8, () => engineSteps.buildLevel({ ...context, sceneFile: START_LEVEL_SCENE }));
      changes.push(`built ${START_LEVEL}`);
    }
    const testText = await runner.run(9, () => engineSteps.runTests(context));
    fs.rmSync(path.join(root, 'Saved', 'Bridge', 'ToolkitTests'), { recursive: true, force: true });
    const text =
      `Added the Desktop Client Bridge to "${projectName}": the editor builds and ${testText} The editor's MCP port is ${port}. ` +
      `Changes (${changes.length}):\n- ${changes.join('\n- ')}`;
    return { ok: true, name: projectName, root, uproject, port, text, changes };
  } catch (error) {
    backup.restore();
    return { ok: false, text: `${runner.failureText(error)} Every file the adopt added or changed was put back.` };
  }
}

/**
 * Step 6 of an adopt: download only what is missing (an existing plugin folder is kept), then stage the shell.
 * @param {string} root
 * @param {StepContext} context
 * @param {ScaffoldSteps} engineSteps
 * @param {{ hasPlugin: boolean, hasLevelTool: boolean }} present
 * @returns {Promise<StepOutcome>}
 */
async function installPluginForAdopt(root, context, engineSteps, { hasPlugin, hasLevelTool }) {
  fs.mkdirSync(path.join(root, 'Saved'), { recursive: true });
  const scratchRoot = fs.mkdtempSync(path.join(root, 'Saved', '.bridge-adopt-'));
  try {
    const downloaded = await installPlugin(scratchRoot, { ...context, root: scratchRoot }, engineSteps);
    if (!downloaded.ok) return downloaded;
    if (!hasPlugin) moveInto(path.join(scratchRoot, 'Plugins', 'UnrealToolkit'), path.join(root, 'Plugins', 'UnrealToolkit'));
    if (!hasLevelTool) moveInto(path.join(scratchRoot, 'Tools', 'build_level.py'), path.join(root, 'Tools', 'build_level.py'));
    const scratchServeTool = path.join(scratchRoot, ...PROJECT_SERVE_TOOL.split('/'));
    const projectServeTool = path.join(root, ...PROJECT_SERVE_TOOL.split('/'));
    // The project's own serve tool, when it has one, is kept like its build_level.py.
    if (fs.existsSync(scratchServeTool) && !fs.existsSync(projectServeTool)) moveInto(scratchServeTool, projectServeTool);
    moveInto(path.join(scratchRoot, ...PROJECT_SHELL_FILE.split('/')), path.join(root, ...PROJECT_SHELL_FILE.split('/')));
    return downloaded;
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

/**
 * Moves a file or folder, creating the target's parent folder.
 * @param {string} source
 * @param {string} target
 */
function moveInto(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(source, target);
}

/**
 * Remembers the files an adopt may change, and which of the paths it may add did not exist, so a failed adopt can
 * put the project back exactly as it was.
 * @param {string} root
 * @param {string} uproject
 * @param {string} moduleName - The game module, whose Build.cs and ping answerer the adopt may change or add.
 * @returns {{ restore: () => void }}
 */
function backUpProjectFiles(root, uproject, moduleName) {
  const buildFile = `Source/${moduleName}/${moduleName}.Build.cs`;
  const editedFiles = [uproject, ...[GAME_INI, EDITOR_SETTINGS_INI, WASM_ENGINE_INI, buildFile].map((relative) => path.join(root, ...relative.split('/')))];
  // Saved, Intermediate and Binaries count as added only when the project had none: a failed build leaves them behind
  const addable = ['Source', ...Object.keys(pingAnswererFiles(moduleName)), 'Plugins/UnrealToolkit', 'Tools/build_level.py', PROJECT_SERVE_TOOL, PROJECT_SHELL_FILE, 'Saved', 'Intermediate', 'Binaries'];
  const addedPaths = addable.map((relative) => path.join(root, ...relative.split('/')));
  /** @type {Map<string, string|undefined>} */
  const originals = new Map(editedFiles.map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined]));
  const missingBefore = addedPaths.filter((added) => !fs.existsSync(added));
  return {
    restore() {
      for (const [file, text] of originals) {
        if (text === undefined) fs.rmSync(file, { force: true });
        else fs.writeFileSync(file, text);
      }
      for (const added of missingBefore) fs.rmSync(added, { recursive: true, force: true });
      for (const created of ['Platforms/Wasm/Config', 'Platforms/Wasm', 'Platforms', 'Build/Wasm/Template/shell', 'Build/Wasm/Template', 'Build/Wasm', 'Build', 'Tools', 'Plugins', 'Config']) {
        removeIfEmpty(path.join(root, ...created.split('/')));
      }
    },
  };
}

/**
 * Removes a folder when it exists and is empty.
 * @param {string} folder
 */
function removeIfEmpty(folder) {
  try {
    if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
  } catch {
    // missing or not empty: leave it
  }
}

// ── origins ──

/**
 * Adds origins to the project's `AllowedOrigins`, quoted (the `origins` action). A packaged export reads them at
 * start-up, so they apply from the next package.
 * @param {{ root: string, origins: string[] }} options
 * @returns {string[]} The changes made (none when every origin was already allowed).
 */
function addAllowedOrigins({ root, origins }) {
  return applyIniEdits(root, [{ file: GAME_INI, section: SECTIONS.webMessageBus, add: origins.map(allowedOriginLine) }]);
}

/**
 * The origins a project allows, in file order.
 * @param {string} root
 * @returns {string[]}
 */
function allowedOriginsOf(root) {
  const lines = readText(path.join(root, GAME_INI)).split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === SECTIONS.webMessageBus);
  if (start < 0) return [];
  /** @type {string[]} */
  const origins = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) break;
    const match = /^\+AllowedOrigins="?([^"]*)"?$/.exec(trimmed);
    if (match) origins.push(match[1]);
  }
  return origins;
}

module.exports = {
  createCompanionProject,
  adoptProject,
  addAllowedOrigins,
  allowedOriginsOf,
  companionOrigins,
  isWebOrigin,
  originOf,
  availableProjectName,
  mergeUprojectDescriptor,
  applyIniEdit,
  applyIniEdits,
  readIniValue,
  readTestReport,
  defaultScaffoldSteps,
  buildEditor,
  buildLevel,
  buildLevelLogOf,
  editorTargetModule,
  pluginVersion,
  PLUGIN_ARCHIVE_URL,
  START_LEVEL,
  DEFAULT_APP_ORIGIN,
  PROJECT_SERVE_TOOL,
  EDITOR_NOT_STARTED,
  EDITOR_CONTROL_PLUGINS,
  DISABLED_PLUGINS,
  GAME_INI,
  ENGINE_INI,
  WASM_ENGINE_INI,
  SECTIONS,
  STEP_NAMES,
  TESTPROJECT_BOUND_TESTS,
  NEVER_COOK_LINES,
  PING_MESSAGE,
};
