'use strict';

/**
 * companion-project-locations T4 — every job runs in the project it names (`target`): two projects of an engine side
 * by side, the refusals, results that name their project, the per-project facts of the hello, and the project a
 * `codewrx unreal` command works in. Nothing depends on which project an earlier job opened.
 * Every test runs in a temporary HOME with fake editors; no Unity, Unreal or Blender is started.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeExecuteDispatch, makeHello, makeDevServerProbe } = require('../lib/bridge/cli');
const { createWorkspace } = require('../lib/bridge/unity/discover');
const { createUnrealWorkspace } = require('../lib/bridge/unreal/discover');
const { createEditorRegistry, recordPort } = require('../lib/bridge/unreal/editor');
const { createExportServer } = require('../lib/bridge/unreal/serve');
const { runUnrealCli } = require('../lib/bridge/unreal/local-cli');
const { createBlenderWorkspace } = require('../lib/bridge/blender/project');
const { createBlenderExportServer } = require('../lib/bridge/blender/serve');
const { TARGET_MISSING, projectReference } = require('../lib/bridge/targets');

const UNITY_CLI = { path: '/fake/unity', version: '1.0.0' };
const BLENDER = { path: '/fake/blender', version: '5.3.0' };
/** An engine as discovery reports a usable one; nothing here starts it. */
const ENGINE = Object.freeze({ root: '/fake/UE_5.9', version: '5.9.0', association: '5.9', usable: true, hasWasmPlatform: true, hasMcpPlugin: true, hasToolsets: true });
/** The fields a hello of protocol 4 had for the one project it called current. */
const DROPPED_HELLO_FIELDS = ['currentProject', 'currentUnrealProject', 'currentBlenderProject', 'devServer', 'unrealEditor', 'unrealServe', 'blenderServe'];

/** A temporary HOME, removed after the test. @param {import('node:test').TestContext} t @returns {string} */
function scratchHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bridge-target-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** Writes a Unity project whose Toolkit has the dev-server command. @param {string} root @returns {string} */
function makeUnityProject(root) {
  for (const folder of ['Assets', 'ProjectSettings', 'Packages']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.10f1\n');
  const dependencies = { 'com.babylontoolkit.editor': { version: '9.28.0' }, 'com.unity.pipeline': { version: '1.1.0' } };
  fs.writeFileSync(path.join(root, 'Packages', 'packages-lock.json'), JSON.stringify({ dependencies }));
  return root;
}

/** Writes a companion Unreal project. @param {string} root @returns {string} */
function makeUnrealProject(root) {
  fs.mkdirSync(root, { recursive: true });
  const plugins = [{ Name: 'ModelContextProtocol', Enabled: true, TargetAllowList: ['Editor'] }];
  fs.writeFileSync(path.join(root, `${path.basename(root)}.uproject`), JSON.stringify({ FileVersion: 3, EngineAssociation: '5.9', Plugins: plugins }));
  return root;
}

/** Writes a Blender project (its marker). @param {string} root @returns {string} */
function makeBlenderProject(root) {
  fs.mkdirSync(path.join(root, '.bridge'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bridge', 'project.json'), '{}\n');
  return root;
}

/** Every file under a folder, relative, sorted. @param {string} folder @returns {string[]} */
function filesIn(folder) {
  return fs
    .readdirSync(folder, { recursive: true })
    .map(String)
    .filter((entry) => fs.statSync(path.join(folder, entry)).isFile())
    .sort();
}

/**
 * The helper's job runner and hello over a temporary HOME, with every editor replaced.
 * @param {import('node:test').TestContext} t
 * @param {{ home?: string, processes?: { pid: number, args: string }[], answerUnity?: (args: string[]) => string }} [options]
 *   `processes` are the programs running on the computer; `answerUnity` prints what `unity …` prints.
 */
function makeHelper(t, { home = scratchHome(t), processes = [], answerUnity = () => '{}' } = {}) {
  /** @type {{ file: string, args: string[] }[]} */
  const calls = [];
  /** @type {import('../lib/bridge/unity/run').RunProcess} */
  const runProcess = async (file, args) => {
    calls.push({ file, args });
    if (file === BLENDER.path) {
      const { outputs } = JSON.parse(fs.readFileSync(args[args.length - 1], 'utf8'));
      for (const output of outputs) fs.writeFileSync(output, 'made by Blender');
      return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
    }
    return { code: 0, stdout: answerUnity(args), stderr: '', timedOut: false, aborted: false };
  };
  const workspace = createWorkspace({ projectsDir: path.join(home, 'Unity'), everyMs: 0 });
  const unrealWorkspace = createUnrealWorkspace({ unrealDir: path.join(home, 'Unreal') });
  const blenderWorkspace = createBlenderWorkspace({ blenderDir: path.join(home, 'Blender') });
  const blenderServer = createBlenderExportServer({});
  t.after(() => blenderServer.closeAll());
  /** @type {number[]} */
  const askedPorts = [];
  const editors = createEditorRegistry({
    listProcesses: async () => processes,
    probeMcp: async () => false,
    fetch: async (url) => {
      askedPorts.push(Number(new URL(String(url)).port));
      throw new Error('nothing answers');
    },
    launch: () => {
      throw new Error('no editor may start in a test');
    },
  });
  const unrealServer = createExportServer({});
  const unreal = {
    engines: () => [ENGINE],
    workspace: unrealWorkspace,
    editors,
    exportServer: unrealServer,
    editor: (/** @type {any} */ project) => editors.statusOf(project),
    serve: (/** @type {any} */ project) => unrealServer.helloOf(project),
  };
  const blenderCompanion = { workspace: blenderWorkspace, exportServer: blenderServer };
  const log = { info: () => undefined, op: () => undefined, error: () => undefined };
  const execute = makeExecuteDispatch({ workspace, cli: UNITY_CLI, blender: BLENDER, blenderCompanion, noScripts: false, runProcess, unreal, log });
  const hello = makeHello({ workspace, cli: UNITY_CLI, blender: BLENDER, blenderCompanion, noScripts: false, unreal, devServer: makeDevServerProbe({ cli: UNITY_CLI, runProcess }) });
  let jobNumber = 0;
  /**
   * Runs one job and returns its last event.
   * @param {Record<string, unknown>} op
   * @param {{ consentGranted?: boolean }} [answers]
   * @returns {Promise<any>}
   */
  const run = async (op, { consentGranted = false } = {}) => {
    jobNumber += 1;
    /** @type {any[]} */
    const events = [];
    const dispatch = /** @type {any} */ ({ jobId: `job_${jobNumber}`, op, allowScripts: true, consentGranted });
    await execute(dispatch, async (event) => void events.push(event), new AbortController().signal);
    return events[events.length - 1];
  };
  return { home, run, hello, calls, askedPorts, workspace, unrealWorkspace, blenderWorkspace };
}

/** The `--project-path` of a Unity call. @param {{ args: string[] }} call */
const projectPathOf = (call) => call.args[call.args.indexOf('--project-path') + 1];
/** @param {'unity'|'unreal'|'blender'} engine @param {string} project */
const inProject = (engine, project) => ({ target: { engine, project } });
/** A Blender script that writes one model. @param {'unity'|'unreal'|'blender'} engine @param {string} project @param {string} output */
const modelScript = (engine, project, output) => ({ kind: 'blender.script', ...inProject(engine, project), source: 'x', inputs: [], outputs: [output], timeoutSeconds: 60 });

test('two Unity projects: each job runs in the one it names, whatever the job before it named', async (t) => {
  const helper = makeHelper(t);
  const kart = makeUnityProject(path.join(helper.home, 'Unity', 'Kart'));
  const maze = makeUnityProject(path.join(helper.home, 'Elsewhere', 'Maze'));
  helper.workspace.link(maze);
  for (const [project, root] of [['Kart', kart], ['Maze', maze], ['Kart', kart], ['Kart', kart], ['Maze', maze]]) {
    helper.calls.length = 0;
    const event = await helper.run({ kind: 'unity.command', name: 'scene get_hierarchy', params: {}, ...inProject('unity', project) });
    assert.equal(event.type, 'final', JSON.stringify(event));
    assert.deepEqual(helper.calls.map(projectPathOf), [root]);
  }
});

test('two Unreal projects: each job works in the one it names', async (t) => {
  const helper = makeHelper(t);
  const arena = makeUnrealProject(path.join(helper.home, 'Unreal', 'Arena'));
  const racer = makeUnrealProject(path.join(helper.home, 'Elsewhere', 'Racer'));
  helper.unrealWorkspace.link(racer);
  const untouched = filesIn(arena);
  const origins = { kind: 'unreal.project', action: 'origins', origins: ['https://game.example'] };
  assert.equal((await helper.run({ ...origins, ...inProject('unreal', 'Racer') })).result.ok, true);
  assert.deepEqual(filesIn(arena), untouched);
  assert.ok(filesIn(racer).length > untouched.length);
  for (const name of ['Arena', 'Racer', 'Arena']) {
    const status = await helper.run({ kind: 'unreal.project', action: 'status', ...inProject('unreal', name) });
    assert.match(status.result.text, new RegExp(`^Companion Unreal project ${name}\\b`));
    assert.equal(status.result.text.includes('https://game.example'), name === 'Racer');
  }
});

test('a Blender script writes into the Unity, Unreal or Blender project it names, and into no other', async (t) => {
  const helper = makeHelper(t);
  const roots = {
    unity: makeUnityProject(path.join(helper.home, 'Unity', 'Kart')),
    unreal: makeUnrealProject(path.join(helper.home, 'Unreal', 'Arena')),
    blender: makeBlenderProject(path.join(helper.home, 'Blender', 'Ship')),
  };
  const engines = /** @type {(keyof typeof roots)[]} */ (['unity', 'unreal', 'blender']);
  const snapshot = () => Object.fromEntries(engines.map((engine) => [engine, filesIn(roots[engine])]));
  for (const engine of engines) {
    const before = snapshot();
    const output = { unity: 'Assets/Wheel.fbx', unreal: 'Wheel.fbx', blender: 'Wheel.glb' }[engine];
    const event = await helper.run(modelScript(engine, path.basename(roots[engine]), output));
    assert.equal(event.result && event.result.ok, true, JSON.stringify(event));
    assert.ok(filesIn(roots[engine]).includes(path.normalize(output)));
    for (const other of engines.filter((name) => name !== engine)) assert.deepEqual(filesIn(roots[other]), before[other], `${other} after a ${engine} job`);
  }
});

test('an unknown name, a shared name, a path, another engine or no target is refused, and nothing runs', async (t) => {
  const helper = makeHelper(t);
  const kart = makeUnityProject(path.join(helper.home, 'Unity', 'Kart'));
  helper.workspace.link(makeUnityProject(path.join(helper.home, 'Archive', 'Kart')));
  makeBlenderProject(path.join(helper.home, 'Blender', 'Ship'));
  const list = { kind: 'unity.list' };
  const unknown = (/** @type {string} */ engine, /** @type {string} */ name) => `There is no ${engine} project named "${name}" that the bridge knows — open it once by its path, or create it.`;
  const shared = 'More than one Unity project is named "Kart" — say which folder: Unity/Kart, Archive/Kart.';
  const before = filesIn(helper.home);
  for (const [op, reason] of /** @type {[any, string][]} */ ([
    [{ ...list, ...inProject('unity', 'Maze') }, unknown('Unity', 'Maze')],
    [{ ...list, ...inProject('unity', 'Kart') }, shared],
    [{ ...list, ...inProject('unity', kart) }, unknown('Unity', kart)],
    [{ ...list, ...inProject('blender', 'Ship') }, 'This job runs in a Unity project, not in a Blender project.'],
    [list, TARGET_MISSING],
    [{ kind: 'unity.project', action: 'open', name: 'Kart' }, shared],
    [{ kind: 'unreal.package', ...inProject('unreal', 'Arena') }, unknown('Unreal', 'Arena')],
    [{ kind: 'unreal.serve', action: 'start' }, TARGET_MISSING],
    [{ kind: 'blender.serve', action: 'start', ...inProject('blender', 'Plane') }, unknown('Blender', 'Plane')],
    [modelScript('blender', 'Plane', 'Wheel.glb'), unknown('Blender', 'Plane')],
    [{ ...modelScript('unity', 'Kart', 'Assets/Wheel.fbx'), target: undefined }, TARGET_MISSING],
  ])) {
    const event = await helper.run(op);
    assert.deepEqual([event.type, event.reason], ['refused', reason]);
  }
  assert.deepEqual(helper.calls, []);
  assert.deepEqual(filesIn(helper.home), before);
});

test('"<folder>/<name>" picks one of two projects with a name, with more folders when those share a name too', async (t) => {
  const helper = makeHelper(t);
  const roots = ['Unity/Kart', 'Archive/Kart', 'Old/Archive/Kart'].map((folder) => makeUnityProject(path.join(helper.home, ...folder.split('/'))));
  helper.workspace.link(roots[1]);
  await helper.run({ kind: 'unity.list', ...inProject('unity', 'Archive/Kart') });
  assert.equal(projectPathOf(helper.calls[0]), roots[1]);

  helper.workspace.link(roots[2]);
  const home = path.basename(helper.home);
  const refused = await helper.run({ kind: 'unity.list', ...inProject('unity', 'Archive/Kart') });
  assert.equal(refused.reason, `More than one Unity project is named "Archive/Kart" — say which folder: ${home}/Archive/Kart, Old/Archive/Kart.`);
  const projects = helper.workspace.projects();
  for (const project of projects) {
    helper.calls.length = 0;
    await helper.run({ kind: 'unity.list', ...inProject('unity', projectReference(project, projects)) });
    assert.equal(projectPathOf(helper.calls[0]), project.root);
  }
});

test('a project anywhere works by its name once it was opened by its path, which asks first', async (t) => {
  const helper = makeHelper(t);
  const ship = makeBlenderProject(path.join(helper.home, 'Art', 'Ship (2)'));
  const racer = makeUnrealProject(path.join(helper.home, 'Games', 'Racer'));
  const openShip = { kind: 'blender.project', action: 'select', path: ship };
  const openRacer = { kind: 'unreal.project', action: 'open', path: path.join(racer, 'Racer.uproject') };
  for (const op of [openShip, openRacer]) assert.equal((await helper.run(op)).type, 'refused');
  assert.equal((await helper.run(modelScript('blender', 'Ship (2)', 'Wheel.glb'))).type, 'refused');

  assert.equal((await helper.run(openShip, { consentGranted: true })).result.project, 'Ship (2)');
  assert.equal((await helper.run(openRacer, { consentGranted: true })).result.project, 'Racer');
  assert.equal((await helper.run(modelScript('blender', 'Ship (2)', 'Wheel.glb'))).result.ok, true);
  assert.equal((await helper.run({ kind: 'unreal.project', action: 'status', ...inProject('unreal', 'Racer') })).result.ok, true);
});

test('unity.cli runs outside every project when it names none, unless its subcommand needs one', async (t) => {
  const helper = makeHelper(t);
  makeUnityProject(path.join(helper.home, 'Unity', 'Kart'));
  const listed = await helper.run({ kind: 'unity.cli', args: ['editors', 'list'] });
  assert.equal(listed.type, 'final', JSON.stringify(listed));
  assert.equal(helper.calls.length, 1);
  assert.equal(helper.calls[0].args.some((arg) => arg.includes('Kart')), false);
  const needsProject = await helper.run({ kind: 'unity.cli', args: ['recompile'] });
  assert.deepEqual([needsProject.type, needsProject.reason], ['refused', TARGET_MISSING]);
  assert.equal(helper.calls.length, 1);
});

test('the editor of one Unreal project is never driven for another one that recorded the same MCP port', async (t) => {
  const home = scratchHome(t);
  const arena = makeUnrealProject(path.join(home, 'Unreal', 'Arena'));
  const racer = makeUnrealProject(path.join(home, 'Unreal', 'Racer'));
  for (const root of [arena, racer]) recordPort(root, 8123);
  const processes = [{ pid: 4242, args: `/fake/UE_5.9/UnrealEditor ${path.join(arena, 'Arena.uproject')} -ModelContextProtocolPort=8123` }];
  const helper = makeHelper(t, { home, processes });
  const status = (/** @type {string} */ name) => helper.run({ kind: 'unreal.editor', action: 'status', ...inProject('unreal', name) });
  await status('Racer');
  assert.deepEqual(helper.askedPorts, [], 'Racer has no editor: the port is Arena\'s');
  await status('Arena');
  assert.ok(helper.askedPorts.includes(8123), 'control: Arena\'s own editor is asked');
});

test('an editor the user opened through a symbolic link is seen as the editor of its project', { skip: process.platform === 'win32' }, async (t) => {
  const home = scratchHome(t);
  const arena = makeUnrealProject(path.join(home, 'Unreal', 'Arena'));
  fs.symlinkSync(path.join(home, 'Unreal'), path.join(home, 'Shortcut'));
  const opened = path.join(home, 'Shortcut', 'Arena', 'Arena.uproject');
  const helper = makeHelper(t, { home, processes: [{ pid: 4242, args: `/fake/UE_5.9/UnrealEditor ${opened}` }] });
  const script = { kind: 'unreal.project', action: 'run_script', source: 'print(1)', ...inProject('unreal', 'Arena') };
  const refused = await helper.run(script, { consentGranted: true });
  assert.deepEqual([refused.type, /^Arena is open in your Unreal Editor/.test(refused.reason)], ['refused', true], JSON.stringify(refused));
  assert.equal(fs.existsSync(path.join(arena, '.bridge')), false);
});

test('two Blender projects are served at the same time, each on its own port', async (t) => {
  const helper = makeHelper(t);
  for (const name of ['Ship', 'Plane']) {
    const root = makeBlenderProject(path.join(helper.home, 'Blender', name));
    fs.mkdirSync(path.join(root, 'export'));
    fs.writeFileSync(path.join(root, 'export', 'model.txt'), name);
    assert.equal((await helper.run({ kind: 'blender.serve', action: 'start', ...inProject('blender', name) })).result.ok, true);
  }
  const { blenderProjects = [] } = await helper.hello();
  const ports = Object.fromEntries(blenderProjects.map((project) => [project.name, project.serve && project.serve.port]));
  assert.notEqual(ports.Ship, ports.Plane);
  for (const name of ['Ship', 'Plane']) assert.equal(await (await fetch(`http://127.0.0.1:${ports[name]}/model.txt`)).text(), name);

  await helper.run({ kind: 'blender.serve', action: 'stop', ...inProject('blender', 'Ship') });
  assert.deepEqual((await helper.hello()).blenderProjects, [{ name: 'Plane', serve: { port: ports.Plane } }, { name: 'Ship' }]);
});

test('the hello reports servers and editors with the project they belong to, only for projects a job has used, and no path', async (t) => {
  const ports = { Kart: 8888, Maze: 8889 };
  const answerUnity = (/** @type {string[]} */ args) => {
    if (args.includes('--query')) return JSON.stringify({ commands: [{ command: 'bt devserver_status', name: 'devserver_status', group: 'bt' }] });
    if (args.slice(1, 3).join(' ') !== 'bt devserver_status') return '{}';
    const name = path.basename(projectPathOf({ args }));
    return JSON.stringify(`started : True\nport : ${ports[/** @type {keyof typeof ports} */ (name)]}`);
  };
  const helper = makeHelper(t, { answerUnity });
  for (const name of ['Kart', 'Maze', 'Unused']) makeUnityProject(path.join(helper.home, 'Unity', name));
  for (const folder of ['Unreal', 'Games']) makeUnrealProject(path.join(helper.home, folder, 'Arena'));
  helper.unrealWorkspace.link(path.join(helper.home, 'Games', 'Arena'));
  makeBlenderProject(path.join(helper.home, 'Blender', 'Ship'));

  const before = await helper.hello();
  assert.deepEqual(helper.calls, [], 'no editor is asked before a job used its project');
  assert.ok([...(before.unityProjects || []), ...(before.unrealProjects || [])].every((project) => !('devServer' in project) && !('editor' in project) && !('serve' in project)));

  for (const name of ['Kart', 'Maze']) await helper.run({ kind: 'unity.list', ...inProject('unity', name) });
  await helper.run({ kind: 'unreal.editor', action: 'status', ...inProject('unreal', 'Games/Arena') });
  const hello = await helper.hello();
  assert.equal(hello.protocol, 6);
  assert.deepEqual(hello.unityProjects.map((project) => [project.name, project.devServer && project.devServer.origin]), [
    ['Kart', 'http://localhost:8888'],
    ['Maze', 'http://localhost:8889'],
    ['Unused', undefined],
  ]);
  assert.deepEqual(hello.unrealProjects, [
    { name: 'Arena', folder: 'Unreal', engineAssociation: '5.9' },
    { name: 'Arena', folder: 'Games', engineAssociation: '5.9', editor: { state: 'stopped' }, serve: { running: false } },
  ]);
  assert.deepEqual(DROPPED_HELLO_FIELDS.filter((field) => field in hello), []);
  assert.equal(JSON.stringify(hello).includes(helper.home), false, 'no absolute path leaves this computer');
});

// ── codewrx unreal ──

/**
 * Runs `codewrx unreal …` in a temporary HOME.
 * @param {string} home
 * @param {string[]} argv
 * @param {string} cwd
 * @returns {Promise<{ code: number, text: string }>}
 */
async function runLocalUnreal(home, argv, cwd) {
  /** @type {string[]} */
  const lines = [];
  const code = await runUnrealCli(argv, {
    home,
    cwd,
    settingsFile: path.join(home, '.codewrx', 'bridge.json'),
    engines: () => [ENGINE],
    editorDeps: { listProcesses: async () => [], probeMcp: async () => false },
    output: { write: (text) => void lines.push(text), error: (text) => void lines.push(text) },
  });
  return { code, text: lines.join('\n') };
}

test('codewrx unreal works in the --project it names, else the project folder it runs in, else the only project there is', async (t) => {
  const home = scratchHome(t);
  const unrealFolder = path.join(home, 'Documents', 'Unreal Projects');
  const none = await runLocalUnreal(home, ['status'], home);
  assert.deepEqual([none.code, none.text], [1, `There is no companion Unreal project yet — codewrx unreal create <Name> makes one in ${unrealFolder}.`]);

  makeUnrealProject(path.join(unrealFolder, 'Arena'));
  assert.match((await runLocalUnreal(home, ['status'], home)).text, /^Companion Unreal project Arena\b/, 'the only one');

  const racer = makeUnrealProject(path.join(home, 'Games', 'Racer'));
  const insideRacer = path.join(racer, 'Content', 'Maps');
  fs.mkdirSync(insideRacer, { recursive: true });
  assert.match((await runLocalUnreal(home, ['status'], insideRacer)).text, /^Companion Unreal project Racer\b/, 'the folder it runs in');
  assert.match((await runLocalUnreal(home, ['status', '--project', 'Arena'], insideRacer)).text, /^Companion Unreal project Arena\b/, '--project wins');
  assert.match((await runLocalUnreal(home, ['status', '--project', 'Racer'], home)).text, /^Companion Unreal project Racer\b/, 'remembered since');

  const several = await runLocalUnreal(home, ['package'], home);
  assert.deepEqual([several.code, several.text], [1, 'Say which companion project with --project <Name>, or run this in its folder: Arena, Racer.']);
  const unknown = await runLocalUnreal(home, ['serve', 'start', '--project', 'Nope'], insideRacer);
  assert.deepEqual([unknown.code, unknown.text], [1, 'There is no Unreal project named "Nope" that the bridge knows — open it once by its path, or create it.']);
});

test('codewrx unreal in an Unreal project the bridge has not set up says how to adopt it', async (t) => {
  const home = scratchHome(t);
  makeUnrealProject(path.join(home, 'Documents', 'Unreal Projects', 'Arena'));
  const plain = path.join(home, 'Games', 'Plain');
  fs.mkdirSync(plain, { recursive: true });
  const uproject = path.join(plain, 'Plain.uproject');
  fs.writeFileSync(uproject, '{}');
  const { code, text } = await runLocalUnreal(home, ['package'], plain);
  assert.deepEqual([code, text], [1, `${uproject} is not set up for the Desktop Client Bridge yet — run codewrx unreal adopt "${uproject}".`]);
});
