'use strict';

/**
 * open-anywhere — projects outside the projects folders, for every engine: linking, finding them by name,
 * the remembered lists in bridge.json, also after a restart, vanished projects and the default folders.
 * Every test runs in a temporary HOME; the real ~/.codewrx is never touched.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readSettings, saveLinkedProjects, migrateSettings, MAX_LINKED_PROJECTS } = require('../lib/bridge/config');
const { defaultProjectsFolder } = require('../lib/bridge/linked-projects');
const { createUnrealWorkspace } = require('../lib/bridge/unreal/discover');
const { createWorkspace, discoverUnity } = require('../lib/bridge/unity/discover');
const { createBlenderWorkspace, executeBlenderCompanion } = require('../lib/bridge/blender/project');
const { serve, startBlender } = require('../lib/bridge/cli');
const { CONSENT_MISSING } = require('../lib/bridge/unity/guard');

/** A temporary HOME, removed after the test. @param {import('node:test').TestContext} t @returns {string} */
function scratchHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-open-anywhere-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** Writes an Unreal project. @param {string} root @returns {string} its .uproject */
function makeUnrealProject(root) {
  fs.mkdirSync(root, { recursive: true });
  const uproject = path.join(root, `${path.basename(root)}.uproject`);
  fs.writeFileSync(uproject, JSON.stringify({ FileVersion: 3, EngineAssociation: '5.9' }));
  return uproject;
}

/** Writes a Unity project. @param {string} root @returns {string} */
function makeUnityProject(root) {
  fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.10f1\n');
  return root;
}

/** Writes a Blender project (its marker). @param {string} root @returns {string} */
function makeBlenderProject(root) {
  fs.mkdirSync(path.join(root, '.bridge'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bridge', 'project.json'), '{}\n');
  return root;
}

/**
 * Writes the Unity Hub's project location as a Hub on `platform` does.
 * @param {string} home @param {string} platform @param {string} content @returns {{ home: string, platform: string, env: Record<string, string> }} the host to ask
 */
function writeHubFile(home, platform, content) {
  const env = { APPDATA: path.join(home, 'AppData', 'Roaming') };
  /** @type {Record<string, string>} */
  const settingsFolders = { darwin: path.join(home, 'Library', 'Application Support'), win32: env.APPDATA, linux: path.join(home, '.config') };
  const hubFolder = path.join(settingsFolders[platform], 'UnityHub');
  fs.mkdirSync(hubFolder, { recursive: true });
  fs.writeFileSync(path.join(hubFolder, 'projectDir.json'), content);
  return { home, platform, env };
}

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`default folders on ${platform}: Unity follows the Unity Hub on every call, else ~/Documents/Unity Projects`, (t) => {
    const home = scratchHome(t);
    const fallback = path.join(home, 'Documents', 'Unity Projects');
    const env = { APPDATA: path.join(home, 'AppData', 'Roaming') };
    assert.equal(defaultProjectsFolder('Unity', { home, platform, env }), fallback, 'no Hub file');

    const chosen = platform === 'win32' ? 'D:\\Games\\Unity' : '/Volumes/Work/Unity';
    const host = writeHubFile(home, platform, JSON.stringify({ directoryPath: chosen }));
    assert.equal(defaultProjectsFolder('Unity', host), chosen);
    assert.equal(defaultProjectsFolder('Unreal', host), path.join(home, 'Documents', 'Unreal Projects'));
    assert.equal(defaultProjectsFolder('Blender', host), path.join(home, 'Documents', 'Blender Projects'));

    const unusable = ['not json', '{}', 'null', '[]', '{"directoryPath":""}', '{"directoryPath":"Games/Unity"}', '{"directoryPath":7}', ''];
    for (const content of unusable) {
      writeHubFile(home, platform, content);
      assert.equal(defaultProjectsFolder('Unity', host), fallback, `unusable Hub file: ${content}`);
    }
    assert.equal(fs.existsSync(path.join(home, 'Documents')), false, 'asking creates nothing');
  });
}

test('unity: a workspace on the Hub folder follows a change made in the Hub while the helper runs', (t) => {
  const home = scratchHome(t);
  const first = path.join(home, 'First');
  const second = path.join(home, 'Second');
  makeUnityProject(path.join(first, 'Kart'));
  makeUnityProject(path.join(second, 'Maze'));
  const host = writeHubFile(home, 'linux', JSON.stringify({ directoryPath: first }));
  const workspace = createWorkspace({ projectsDir: () => defaultProjectsFolder('Unity', host), everyMs: 0 });
  assert.deepEqual([workspace.projectsDir, workspace.projectsDirName], [first, 'First']);
  assert.deepEqual(workspace.projects().map((project) => project.name), ['Kart']);
  writeHubFile(home, 'linux', JSON.stringify({ directoryPath: second }));
  assert.equal(workspace.projectsDir, second);
  assert.deepEqual(workspace.projects().map((project) => project.name), ['Maze']);
});

test('bridge: --projects names the Unity folder only; Unreal and Blender keep their own, and nothing is created', async (t) => {
  const home = scratchHome(t);
  const unityFolder = path.join(home, 'App Builder', 'Unity');
  fs.mkdirSync(unityFolder, { recursive: true });
  makeBlenderProject(path.join(home, 'App Builder', 'Blender', 'Sibling'));
  makeUnrealProject(path.join(home, 'App Builder', 'Unreal', 'Sibling'));
  makeBlenderProject(path.join(home, 'Documents', 'Blender Projects', 'Ship'));
  makeUnrealProject(path.join(home, 'Documents', 'Unreal Projects', 'Arena'));
  const controller = new AbortController();
  /** @type {any} */
  let hello;
  const { server, deviceId, token } = { server: 'http://localhost:5173', deviceId: 'd', token: 't' };
  await serve(
    { creds: [{ server, deviceId, token }], projects: [unityFolder], unity: [], noScripts: false, signal: controller.signal, sleep: async () => undefined, foreground: false },
    /** @type {any} */ ({
      home,
      platform: 'linux',
      env: {},
      cwd: home,
      settingsFile: path.join(home, '.codewrx', 'bridge.json'),
      deviceName: 'test',
      logger: { info: () => undefined, op: () => undefined, error: () => undefined },
      discover: (/** @type {any} */ options) => discoverUnity({ ...options, env: {}, platform: 'linux', exec: () => undefined }),
      findBlender: () => undefined,
      discoverUnreal: () => [],
      blenderSetupOptions: {},
      makeApi: () => ({
        server,
        post: async (/** @type {string} */ _path, /** @type {any} */ body) => {
          if (body && body.hello) hello = body.hello;
          controller.abort();
          return { status: 200, body: { jobs: [] } };
        },
      }),
    })
  );
  assert.equal(hello.projectsDir, 'Unity');
  assert.deepEqual(hello.unrealProjects.map((/** @type {any} */ project) => project.name), ['Arena']);
  assert.deepEqual(hello.blenderProjects.map((/** @type {any} */ project) => project.name), ['Ship']);
  assert.deepEqual(fs.readdirSync(unityFolder), []);
  assert.deepEqual(fs.readdirSync(path.join(home, 'Documents')).sort(), ['Blender Projects', 'Unreal Projects'], 'no Unity folder was created');
});

test('settings: the linked lists are sanitised, capped and saved per engine', (t) => {
  const home = scratchHome(t);
  const settingsFile = path.join(home, '.codewrx', 'bridge.json');
  const migrated = migrateSettings({ linkedUnrealProjects: ['/a', '/a', 'relative', 7, '/b'], linkedBlenderProjects: 'not a list' });
  assert.deepEqual(migrated.linkedUnrealProjects, ['/a', '/b']);
  assert.equal(migrated.linkedBlenderProjects, undefined);

  const many = Array.from({ length: MAX_LINKED_PROJECTS + 5 }, (_unused, index) => `/games/${index}`);
  saveLinkedProjects('linkedUnityProjects', many, settingsFile);
  const stored = readSettings(settingsFile).linkedUnityProjects || [];
  assert.equal(stored.length, MAX_LINKED_PROJECTS);
  assert.equal(stored[stored.length - 1], `/games/${MAX_LINKED_PROJECTS + 4}`, 'the newest are kept');
  assert.equal((fs.statSync(settingsFile).mode & 0o777).toString(8), '600');

  saveLinkedProjects('linkedUnityProjects', [], settingsFile);
  assert.equal(readSettings(settingsFile).linkedUnityProjects, undefined);
});

test('unreal: a linked project is listed and found by its name, never by its path', (t) => {
  const home = scratchHome(t);
  const unrealDir = path.join(home, 'Unreal');
  makeUnrealProject(path.join(unrealDir, 'Arena'));
  const outsideUproject = makeUnrealProject(path.join(home, 'Elsewhere', 'Racer'));
  const outsideRoot = path.dirname(outsideUproject);
  /** @type {string[][]} */
  const saved = [];
  const workspace = createUnrealWorkspace({ unrealDir, onLinkedChange: (roots) => saved.push(roots) });

  const linked = workspace.link(outsideRoot);
  assert.equal(linked && linked.name, 'Racer');
  assert.deepEqual(saved, [[outsideRoot]]);
  assert.deepEqual(
    workspace.projects().map((project) => [project.name, project.linked === true]),
    [
      ['Arena', false],
      ['Racer', true],
    ]
  );
  assert.deepEqual(workspace.find('Racer'), { ok: true, project: linked });
  assert.equal(workspace.find('racer').ok, process.platform !== 'linux');
  for (const reference of [outsideRoot, outsideUproject]) {
    assert.deepEqual(workspace.find(reference), { ok: false, reason: `There is no Unreal project named "${reference}" that the bridge knows — open it once by its path, or create it.` });
  }
  workspace.link(outsideRoot);
  assert.equal(saved.length, 1, 'linking a linked project again changes nothing');
});

test('unreal: a project opened by its path stays known when the projects folder it is in changes', (t) => {
  const home = scratchHome(t);
  const unrealDir = path.join(home, 'Unreal');
  const arena = path.dirname(makeUnrealProject(path.join(unrealDir, 'Arena')));
  /** @type {string[]} */
  let linkedRoots = [];
  const workspace = createUnrealWorkspace({ unrealDir, onLinkedChange: (roots) => (linkedRoots = roots) });
  workspace.link(arena);
  assert.deepEqual(workspace.projects().map((project) => [project.name, project.linked === true]), [['Arena', false]], 'listed once, as a folder project');
  const moved = createUnrealWorkspace({ unrealDir: path.join(home, 'Other Unreal'), linkedRoots });
  assert.deepEqual(moved.projects().map((project) => [project.name, project.linked === true]), [['Arena', true]]);
});

test('unreal: a name two projects share is refused with both folders, and a vanished linked project is skipped then forgotten', (t) => {
  const home = scratchHome(t);
  const unrealDir = path.join(home, 'Unreal');
  const arena = path.dirname(makeUnrealProject(path.join(unrealDir, 'Arena')));
  const namesake = path.dirname(makeUnrealProject(path.join(home, 'Other', 'Arena')));
  const vanishing = path.dirname(makeUnrealProject(path.join(home, 'Gone', 'Ghost')));
  /** @type {string[][]} */
  const saved = [];
  const workspace = createUnrealWorkspace({ unrealDir, linkedRoots: [namesake, vanishing], onLinkedChange: (roots) => saved.push(roots) });
  assert.deepEqual(workspace.find('Arena'), { ok: false, reason: 'More than one Unreal project is named "Arena" — say which folder: Unreal/Arena, Other/Arena.' });
  const rootOf = (/** @type {string} */ reference) => {
    const found = workspace.find(reference);
    return found.ok ? found.project.root : undefined;
  };
  assert.equal(rootOf('Unreal/Arena'), arena);
  assert.equal(rootOf('Other/Arena'), namesake);

  fs.rmSync(vanishing, { recursive: true, force: true });
  assert.deepEqual(
    workspace.projects().map((project) => project.root),
    [arena, namesake]
  );
  const next = path.dirname(makeUnrealProject(path.join(home, 'New', 'Fresh')));
  workspace.link(next);
  assert.deepEqual(saved, [[namesake, next]], 'the vanished root is dropped on the next link');
});

test('unreal: the linked projects survive a restart through bridge.json', (t) => {
  const home = scratchHome(t);
  const settingsFile = path.join(home, '.codewrx', 'bridge.json');
  const unrealDir = path.join(home, 'Unreal');
  const outsideRoot = path.dirname(makeUnrealProject(path.join(home, 'Elsewhere', 'Racer')));
  const first = createUnrealWorkspace({ unrealDir, onLinkedChange: (roots) => saveLinkedProjects('linkedUnrealProjects', roots, settingsFile) });
  first.link(outsideRoot);

  const settings = readSettings(settingsFile);
  const restarted = createUnrealWorkspace({ unrealDir, linkedRoots: settings.linkedUnrealProjects });
  assert.deepEqual(restarted.projects().map((project) => [project.name, project.linked]), [['Racer', true]]);
});

test('unity: a linked project is listed and found by name, also after a restart', (t) => {
  const home = scratchHome(t);
  const folder = path.join(home, 'Unity');
  makeUnityProject(path.join(folder, 'Home'));
  const outside = makeUnityProject(path.join(home, 'Elsewhere', 'Outsider'));
  const settingsFile = path.join(home, '.codewrx', 'bridge.json');
  const workspace = createWorkspace({ projectsDir: folder, onLinkedChange: (roots) => saveLinkedProjects('linkedUnityProjects', roots, settingsFile) });
  workspace.link(outside);
  assert.deepEqual(workspace.projects().map((project) => project.name), ['Home', 'Outsider']);
  assert.equal(workspace.at(outside)?.name, 'Outsider');
  assert.equal(workspace.find('Outsider').ok, true);
  assert.equal(workspace.isLinked(outside), true);
  assert.equal(workspace.isLinked(path.join(folder, 'Home')), false);

  const linkedRoots = readSettings(settingsFile).linkedUnityProjects;
  assert.deepEqual(linkedRoots, [outside]);
  assert.equal(createWorkspace({ projectsDir: folder, linkedRoots }).find('Outsider').ok, true);

  fs.rmSync(outside, { recursive: true, force: true });
  const restarted = createWorkspace({ projectsDir: folder, linkedRoots });
  assert.deepEqual(restarted.projects().map((project) => project.name), ['Home'], 'a vanished linked project is skipped');
});

/**
 * Runs one Blender job against a workspace and returns its final or refused event.
 * @param {import('../lib/bridge/blender/project').BlenderWorkspace} workspace
 * @param {Record<string, unknown>} op
 * @param {boolean} [consentGranted]
 * @returns {Promise<any>}
 */
async function runBlender(workspace, op, consentGranted = false) {
  /** @type {any[]} */
  const events = [];
  await executeBlenderCompanion(
    { jobId: 'brg_blender_1', op: { kind: 'blender.project', ...op }, allowScripts: false, consentGranted },
    { workspace, emit: async (event) => void events.push(event), log: { op: () => undefined } }
  );
  return events.find((event) => event.type === 'final' || event.type === 'refused');
}

test('blender: select by path asks first and remembers the project; then it selects by name', async (t) => {
  const home = scratchHome(t);
  const outside = makeBlenderProject(path.join(home, 'Art', 'Ship'));
  const workspace = createBlenderWorkspace({ blenderDir: path.join(home, 'Blender') });
  assert.equal((await runBlender(workspace, { action: 'select', path: outside })).reason, CONSENT_MISSING);

  const selected = await runBlender(workspace, { action: 'select', path: outside }, true);
  assert.equal(selected.result.ok, true, selected.result.text);
  assert.equal(selected.result.project, 'Ship');
  assert.equal(workspace.at(outside)?.linked, true);
  const byName = await runBlender(workspace, { action: 'select', name: 'Ship' });
  assert.equal(byName.result.ok, true, 'a linked project then selects by name without asking');
  const listed = await runBlender(workspace, { action: 'list' });
  assert.ok(listed.result.text.includes(`- Ship (linked: ${outside})`), listed.result.text);

  const plain = path.join(home, 'Art', 'Plain');
  fs.mkdirSync(plain);
  const notProject = await runBlender(workspace, { action: 'select', path: plain }, true);
  assert.equal(notProject.result.ok, false);
  assert.match(notProject.result.text, /is not a Blender project yet — call blender_project action "adopt" with the same path/);
});

/**
 * The name a Blender job answers with, after checking that the next job finds the project at `root` by it.
 * @param {import('../lib/bridge/blender/project').BlenderWorkspace} workspace
 * @param {Record<string, unknown>} op
 * @param {string} root - The project's real folder.
 * @returns {Promise<string>}
 */
async function answeredName(workspace, op, root) {
  const { result } = await runBlender(workspace, op, true);
  assert.equal(result.ok, true, result.text);
  const found = workspace.find(result.project);
  assert.equal(found.ok && found.project.root, root, 'the next job finds the project by the answered name');
  return result.project;
}

test('blender: select, adopt and create through a link to a folder above answer with the name the next job uses', async (t) => {
  const home = scratchHome(t);
  const ship = makeBlenderProject(path.join(home, 'Drive', 'Art', 'Ship'));
  const plain = path.join(home, 'Drive', 'Art', 'Plain');
  fs.mkdirSync(plain);
  fs.symlinkSync(path.join(home, 'Drive'), path.join(home, 'Alias'));
  const aliasFolder = path.join(home, 'Alias', 'Art');
  const workspace = createBlenderWorkspace({ blenderDir: path.join(home, 'Blender') });
  assert.equal(await answeredName(workspace, { action: 'select', path: path.join(aliasFolder, 'Ship') }, ship), 'Ship');
  assert.equal(await answeredName(workspace, { action: 'adopt', path: path.join(aliasFolder, 'Plain') }, plain), 'Plain');
  assert.equal(await answeredName(workspace, { action: 'create', name: 'Fresh', path: aliasFolder }, path.join(home, 'Drive', 'Art', 'Fresh')), 'Fresh');
});

test('blender: a link to the project itself answers with the name of its real folder', async (t) => {
  const home = scratchHome(t);
  const ship = makeBlenderProject(path.join(home, 'Art', 'Ship'));
  fs.symlinkSync(ship, path.join(home, 'Boat'));
  const workspace = createBlenderWorkspace({ blenderDir: path.join(home, 'Blender') });
  assert.equal(await answeredName(workspace, { action: 'select', path: path.join(home, 'Boat') }, ship), 'Ship');
});

test('blender: other letter case in the path answers with the name as the disk spells it', async (t) => {
  const home = scratchHome(t);
  const ship = makeBlenderProject(path.join(home, 'Art', 'Ship'));
  const otherCase = path.join(home, 'art', 'SHIP');
  if (!fs.existsSync(otherCase)) return t.skip('this disk tells letter case apart');
  const workspace = createBlenderWorkspace({ blenderDir: path.join(home, 'Blender') });
  assert.equal(await answeredName(workspace, { action: 'select', path: otherCase }, ship), 'Ship');
});

test('a project linked by path and reachable through a link in the projects folder is listed once, for every engine', (t) => {
  const home = scratchHome(t);
  const engines = [
    { folder: path.join(home, 'Blender'), make: makeBlenderProject, workspaceOf: (/** @type {string} */ blenderDir) => createBlenderWorkspace({ blenderDir }) },
    { folder: path.join(home, 'Unreal'), make: makeUnrealProject, workspaceOf: (/** @type {string} */ unrealDir) => createUnrealWorkspace({ unrealDir }) },
    { folder: path.join(home, 'Unity'), make: makeUnityProject, workspaceOf: (/** @type {string} */ projectsDir) => createWorkspace({ projectsDir }) },
  ];
  for (const { folder, make, workspaceOf } of engines) {
    const outside = path.join(home, 'Elsewhere', path.basename(folder), 'Kart');
    make(outside);
    fs.mkdirSync(folder);
    fs.symlinkSync(outside, path.join(folder, 'Kart'));
    const workspace = workspaceOf(folder);
    workspace.link(outside);
    assert.deepEqual(workspace.projects().map((project) => project.name), ['Kart'], folder);
    assert.equal(workspace.find('Kart').ok, true, 'its bare name is not refused as shared');
  }
});

test('blender: adopt by path and create in a named folder remember the project and answer with its name', async (t) => {
  const home = scratchHome(t);
  const workspace = createBlenderWorkspace({ blenderDir: path.join(home, 'Blender') });
  const folder = path.join(home, 'Art', 'Kart');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'kart.blend'), 'blend');
  const adopted = await runBlender(workspace, { action: 'adopt', path: folder }, true);
  assert.equal(adopted.result.ok, true, adopted.result.text);
  assert.ok(fs.existsSync(path.join(folder, 'kart.blend')), 'every file is kept');
  assert.equal(adopted.result.project, 'Kart');
  assert.equal(workspace.at(folder)?.linked, true);

  const parent = path.join(home, 'New Art');
  assert.equal((await runBlender(workspace, { action: 'create', name: 'Plane', path: parent })).reason, CONSENT_MISSING);
  const created = await runBlender(workspace, { action: 'create', name: 'Plane', path: parent }, true);
  assert.equal(created.result.ok, true, created.result.text);
  assert.equal(created.result.project, 'Plane');
  assert.equal(workspace.at(path.join(parent, 'Plane'))?.linked, true);

  const inDefault = await runBlender(workspace, { action: 'create', name: 'Home' });
  assert.equal(inDefault.result.ok, true, 'create without a path runs straight away and makes the Blender folder');
  assert.equal(inDefault.result.project, 'Home');
  assert.ok(workspace.at(path.join(workspace.folder, 'Home')));
});

test('blender: with no projects folder the bridge uses ~/Documents/Blender Projects and still knows the linked projects', (t) => {
  const home = scratchHome(t);
  const settingsFile = path.join(home, '.codewrx', 'bridge.json');
  const outside = makeBlenderProject(path.join(home, 'Art', 'Ship'));
  saveLinkedProjects('linkedBlenderProjects', [outside], settingsFile);

  const companion = startBlender(
    {},
    { findBlender: () => undefined, settingsFile, logger: { info: () => undefined, op: () => undefined, error: () => undefined }, blenderSetupOptions: {}, home }
  );
  assert.equal(companion.workspace?.folder, path.join(home, 'Documents', 'Blender Projects'));
  assert.deepEqual(companion.workspace?.projects(), [{ name: 'Ship', root: outside, linked: true }]);
});

test('codewrx unreal: create goes to ~/Documents/Unreal Projects, or to the folder --path names; --projects is gone', () => {
  const { parseUnrealArgs, operationFor } = require('../lib/bridge/unreal/local-cli');
  assert.deepEqual(operationFor(parseUnrealArgs(['create', 'Arena'])), { op: { kind: 'unreal.project', action: 'create', name: 'Arena' } });
  assert.deepEqual(operationFor(parseUnrealArgs(['create', 'Arena', '--path', '/Volumes/Work/Games'])), {
    op: { kind: 'unreal.project', action: 'create', name: 'Arena', path: path.resolve('/Volumes/Work/Games') },
  });
  assert.throws(() => parseUnrealArgs(['list', '--projects', '/Volumes/Work/Unity']), /Unknown option --projects/);
});
