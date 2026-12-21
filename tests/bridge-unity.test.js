'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { executeUnity, executeUnityProject, CANCELLED } = require('../lib/bridge/unity/ops');
const { CONSENT_MISSING } = require('../lib/bridge/unity/guard');
const { resolveProjectPath, SCRIPTS_OFF, SCRIPTS_DISABLED_LOCALLY } = require('../lib/bridge/unity/guard');
const { discoverUnity, probeDevServer, createWorkspace, UNKNOWN_COMMAND_MEMORY_MS } = require('../lib/bridge/unity/discover');
const { createAutomation, MAX_LOGGED_REASON } = require('../lib/bridge/unity/automation');
const { makeExecuteDispatch, makeHello, makeDevServerProbe } = require('../lib/bridge/cli');
const { BRIDGE_PROTOCOL_VERSION } = require('../lib/bridge/protocol');
const { targetEnginesOf } = require('../lib/bridge/policy');
const { TARGET_MISSING } = require('../lib/bridge/targets');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-bridge-unity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A minimal Unity project in a scratch dir. */
function unityProject(t, extra = {}) {
  const root = fs.realpathSync(scratch(t));
  fs.mkdirSync(path.join(root, 'Assets'));
  fs.mkdirSync(path.join(root, 'ProjectSettings'));
  fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.10f1\n');
  return { key: 'k1', name: path.basename(root), root, toolkitVersion: '9.28.0', productGuid: 'f'.repeat(32), ...extra };
}

/** The most words a command name takes on the command line: a group and a verb. */
const MAX_COMMAND_WORDS = 2;

/**
 * The Editor command a Unity CLI call runs, as one name: `['command', 'scene', 'list_open', '--project-path', …]` →
 * `scene list_open`, `['command', 'set_transform', '--project-path', …]` → `set_transform`; '' for a listing
 * (`--query`) or another subcommand. The helper always puts the CLI's options right after the name.
 * @param {string[]} args
 * @returns {string}
 */
function commandOf(args) {
  if (args[0] !== 'command') return '';
  const words = [];
  for (const arg of args.slice(1, 1 + MAX_COMMAND_WORDS)) {
    if (arg.startsWith('-')) break;
    words.push(arg);
  }
  return words.join(' ');
}

/** An earlier 1.x CLI's envelope around a command result. */
const envelope = (result, success = true, errors = []) =>
  JSON.stringify({ success, command: 'command', data: { result }, errors, warnings: [] });
/** A `unity command --query` listing as CLI 1.3.0 prints it: bare. */
const bareListing = (commands) => JSON.stringify({ commands, count: commands.length, total: commands.length, offset: 0, limit: 200 });
/** The same listing in an earlier 1.x CLI's envelope. */
const envelopeListing = (commands) => JSON.stringify({ success: true, command: 'command', data: { commands }, errors: [] });

/**
 * A fake runProcess: `answer(args)` returns a partial RunResult (or throws); every call is recorded.
 * `launch` is the fake detached launcher (`unity open`): its calls land in the same list, marked
 * `launched: true`, so a test can tell which calls would have outlived the helper.
 * @param {(args: string[], opts: any) => any} [answer]
 */
function fakeRun(answer = () => ({ stdout: envelope({}) })) {
  const calls = [];
  const runProcess = async (file, args, opts = {}) => {
    calls.push({ file, args, opts, launched: false });
    const r = (await answer(args, opts)) || {};
    return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false, ...r };
  };
  const launch = async (file, args, opts = {}) => {
    calls.push({ file, args, opts, launched: true });
    const r = (await answer(args, opts)) || {};
    return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false, ...r };
  };
  return { calls, runProcess, launch };
}

function collector() {
  const events = [];
  return { events, emit: async (e) => void events.push(e) };
}

const quietLog = () => {
  const lines = [];
  return { lines, info: (m) => lines.push(m), op: (tier, label) => lines.push(`op ${tier} ${label}`), error: (m) => lines.push(m) };
};

const CLI = { path: '/fake/unity', version: '1.0.0' };
/** A job; an operation that needs a project and names none runs in the Unity project "P". */
const dispatchOf = (op, extra = {}) => ({
  jobId: 'job1',
  op: targetEnginesOf(op).length ? { target: { engine: 'unity', project: 'P' }, ...op } : op,
  allowScripts: false,
  consentGranted: false,
  ...extra,
});

async function run(t, op, { extra, answer, project, api, automation, noScripts, signal } = {}) {
  const P = project || unityProject(t);
  const { calls, runProcess, launch } = fakeRun(answer);
  const { events, emit } = collector();
  const log = quietLog();
  const auto = automation || createAutomation();
  await executeUnity(dispatchOf(op, extra), {
    project: P,
    cli: CLI,
    emit,
    signal,
    noScripts,
    runProcess,
    launch,
    api,
    ensureAutomation: auto.ensureAutomation,
    log,
  });
  return { P, calls, events, log };
}

const final = (events) => events.find((e) => e.type === 'final');
const refused = (events) => events.find((e) => e.type === 'refused');

test('gameobject set_transform → group and verb as two args, --project-path P, never --yes', async (t) => {
  const { P, calls, events } = await run(t, { kind: 'unity.command', name: 'gameobject set_transform', params: { target: '/A', position: [0, 1, 0] } });
  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.deepEqual(args.slice(0, 3), ['command', 'gameobject', 'set_transform']);
  // The command's params ride after `--`, so none can become an option of the CLI itself (D41).
  const dd = args.indexOf('--');
  assert.deepEqual(args.slice(dd + 1), ['--target', '/A', '--position', '[0,1,0]']);
  assert.ok(args.indexOf('--project-path') < dd && args.indexOf('--timeout') < dd);
  const i = args.indexOf('--project-path');
  assert.equal(args[i + 1], P.root);
  assert.ok(args.includes('--non-interactive'));
  assert.ok(args.includes('--format'));
  assert.ok(!args.includes('--yes'));
  assert.equal(args[args.indexOf('--timeout') + 1], '110');
  assert.equal(final(events).result.ok, true);
  assert.deepEqual(events.map((e) => e.type), ['started', 'final']);
});

test('unity.cli logs → no --project-path (it reads the Hub log and rejects that option); recompile keeps it (control)', async (t) => {
  const logs = await run(t, { kind: 'unity.cli', args: ['logs', '--tail', '50'] });
  assert.deepEqual(logs.calls[0].args.slice(0, 3), ['logs', '--tail', '50']);
  assert.ok(!logs.calls[0].args.includes('--project-path'));
  const rc = await run(t, { kind: 'unity.cli', args: ['recompile'] });
  const i = rc.calls[0].args.indexOf('--project-path');
  assert.ok(i > 0);
  assert.equal(rc.calls[0].args[i + 1], rc.P.root);
});

test('unity.cli projects info|verify|clean|upgrade and test → the project as a trailing POSITIONAL, never --project-path (T24-1); cwd is the project root', async (t) => {
  for (const args of [['projects', 'info'], ['projects', 'verify'], ['projects', 'clean'], ['projects', 'upgrade'], ['test'], ['test', '--mode', 'EditMode']]) {
    const r = await run(t, { kind: 'unity.cli', args }, { extra: { consentGranted: true } });
    const a = r.calls[0].args;
    assert.ok(!a.includes('--project-path'), `${args.join(' ')} must not get --project-path`);
    assert.deepEqual(a.slice(0, args.length + 1), [...args, r.P.root], args.join(' '));
    assert.equal(r.calls[0].opts.cwd, r.P.root);
  }
  // control: a positional the model already gave is not doubled
  const own = await run(t, { kind: 'unity.cli', args: ['projects', 'info', 'Other'] });
  assert.deepEqual(own.calls[0].args.slice(0, 4), ['projects', 'info', 'Other', '--format']);
  // control: `recompile` takes the option (the removed `list` verb no longer does)
  const recompile = await run(t, { kind: 'unity.cli', args: ['recompile', '--strict'] });
  assert.equal(recompile.calls[0].args[recompile.calls[0].args.indexOf('--project-path') + 1], recompile.P.root);
});

test('unity.list with ≤ 5 matches also fetches --detail full and prints each parameter (T24-2); > 5 stays compact (control)', async (t) => {
  const compact = [{ command: 'gameobject set_transform', name: 'set_transform', description: 'Set a transform' }];
  const full = [
    {
      command: 'gameobject set_transform',
      name: 'set_transform',
      description: 'Set a transform',
      parameters: [
        { name: 'target', type: 'String', required: true, description: 'Hierarchy path' },
        { name: 'space', type: 'String', required: false, defaultValue: 'world', description: 'world or local' },
      ],
    },
  ];
  // CLI 1.3.0 prints the listing bare; an earlier 1.x CLI in the envelope — both read the same.
  for (const listEnv of [bareListing, envelopeListing]) {
    const narrow = await run(t, { kind: 'unity.list', query: 'transform' }, {
      answer: (args) => ({ stdout: listEnv(args[args.indexOf('--detail') + 1] === 'full' ? full : compact) }),
    });
    assert.deepEqual(narrow.calls.map((c) => c.args[c.args.indexOf('--detail') + 1]), ['compact', 'full']);
    const text = final(narrow.events).result.text;
    assert.ok(text.includes('gameobject set_transform — Set a transform'), text);
    assert.ok(text.includes('--target <String> (required) — Hierarchy path'), text);
    assert.ok(text.includes('--space <String> (optional, default "world") — world or local'), text);
    const many = Array.from({ length: 6 }, (_, i) => ({ command: `group c${i}`, name: `c${i}`, description: 'd' }));
    const wide = await run(t, { kind: 'unity.list', query: 'c' }, { answer: () => ({ stdout: listEnv(many) }) });
    assert.equal(wide.calls.length, 1);
    assert.ok(!final(wide.events).result.text.includes('--'));
  }
});

test('bt export_level with a dirty open scene → refused naming it, and no export call', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, {
    answer: (args) =>
      commandOf(args) === 'scene list_open' ? { stdout: envelope({ scenes: [{ path: 'Assets/A.unity', isDirty: true }] }) } : { stdout: envelope({}) },
  });
  const r = refused(events);
  assert.ok(r && r.reason.includes('Assets/A.unity'));
  assert.ok(r.reason.includes('unity_command editor save_all'), r.reason);
  assert.ok(!calls.some((c) => commandOf(c.args) === 'bt export_level'));
  assert.ok(!events.some((e) => e.type === 'started'));
});

test('an unreadable open-scene list refuses the export with the reason', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, {
    answer: (args) => (commandOf(args) === 'scene list_open' ? { code: 1, stdout: '', stderr: 'No Unity Editor is running' } : { stdout: envelope({}) }),
  });
  assert.ok(refused(events).reason.includes('No Unity Editor is running'));
  assert.ok(!calls.some((c) => commandOf(c.args) === 'bt export_level'));
});

test('unity.editor close also runs the unsaved-work guard', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.editor', action: 'close' }, {
    answer: (args) => (commandOf(args) === 'scene list_open' ? { stdout: envelope({ scenes: [{ name: 'Main', dirty: true }] }) } : { stdout: envelope({}) }),
  });
  assert.ok(refused(events).reason.includes('Main'));
  assert.ok(!calls.some((c) => c.args[0] === 'close'));
});

test('run_script: outer success true but data.result.success false → ok false; the .cs is written then removed', async (t) => {
  let sawFile = false;
  const { P, calls, events } = await run(
    t,
    { kind: 'unity.script', source: 'public static class S { public static void Run() {} }', entry: 'S.Run' },
    {
      extra: { allowScripts: true },
      answer: (args, opts) => {
        const rel = args[args.indexOf('--file') + 1];
        sawFile = fs.existsSync(path.join(opts.cwd, rel));
        return { stdout: envelope({ success: false, error: 'boom' }) };
      },
    }
  );
  assert.equal(sawFile, true);
  assert.equal(commandOf(calls[0].args), 'script run');
  assert.equal(calls[0].args[calls[0].args.indexOf('--entry') + 1], 'S.Run');
  assert.equal(final(events).result.ok, false);
  assert.equal(fs.existsSync(path.join(P.root, '.bridge', 'scripts', 'job1.cs')), false);
});

test('a capture → image.base64 set, and the scratch PNG is removed', async (t) => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const { P, calls, events } = await run(t, { kind: 'unity.capture', view: 'game', width: 512, height: 256 }, {
    answer: (args) => {
      fs.writeFileSync(args[args.indexOf('--output-path') + 1], png);
      return { stdout: envelope({ path: 'x' }) };
    },
  });
  const f = final(events).result;
  assert.equal(f.ok, true);
  assert.equal(f.image.base64, png.toString('base64'));
  assert.equal(f.image.mimeType, 'image/png');
  assert.equal(commandOf(calls[0].args), 'capture game_view');
  assert.equal(calls[0].args[calls[0].args.indexOf('--width') + 1], '512');
  assert.ok(!calls[0].args.includes('--view'), 'the view is chosen by the command name, not a parameter');
  assert.equal(fs.existsSync(path.join(P.root, '.bridge', 'out', 'job1.png')), false);
});

test('a capture over the image cap retries once at half size, then fails "capture too large"', async (t) => {
  const big = Buffer.alloc(400_000); // base64 > 400_000 chars
  const { calls, events } = await run(t, { kind: 'unity.capture', view: 'scene', width: 1024, height: 1024 }, {
    answer: (args) => {
      fs.writeFileSync(args[args.indexOf('--output-path') + 1], big);
      return { stdout: envelope({}) };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(commandOf(calls[0].args), 'capture scene_view');
  assert.equal(calls[1].args[calls[1].args.indexOf('--width') + 1], '512');
  assert.equal(final(events).result.text, 'capture too large');
});

test('a consent-tier op without consentGranted → refused, nothing run', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'delete_gameobject', params: { target: '/A' } });
  assert.equal(refused(events).reason, 'consent was not granted');
  assert.equal(calls.length, 0);
});

test('a consent-tier op WITH consentGranted runs (control)', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'delete_gameobject', params: { target: '/A' } }, { extra: { consentGranted: true } });
  assert.equal(calls.length, 1);
  assert.equal(final(events).result.ok, true);
});

test('D58: Allow scripts off → refused naming the dialog switch; nothing runs', async (t) => {
  const op = { kind: 'unity.script', source: 'class A {}', entry: 'A.Run' };
  const a = await run(t, op);
  assert.equal(
    refused(a.events).reason,
    'Scripts are off for this computer — the user can turn on Allow scripts in the Desktop Client Bridge dialog (the cube icon in the App Builder).'
  );
  assert.equal(refused(a.events).reason, SCRIPTS_OFF);
  assert.equal(a.calls.length, 0);
});

test('D58: --no-scripts → its own sentence, and it wins over the switch whichever way the switch is', async (t) => {
  const op = { kind: 'unity.script', source: 'class A {}', entry: 'A.Run' };
  for (const allowScripts of [true, false]) {
    const b = await run(t, op, { extra: { allowScripts }, noScripts: true });
    assert.equal(refused(b.events).reason, 'Scripts are disabled on this computer (--no-scripts) — the Allow scripts switch has no effect; the user must re-run the install command from the Desktop Client Bridge dialog without --no-scripts.');
    assert.equal(refused(b.events).reason, SCRIPTS_DISABLED_LOCALLY);
    assert.equal(b.calls.length, 0);
  }
});

test('D58 control: Allow scripts on and no --no-scripts → the script runs', async (t) => {
  const op = { kind: 'unity.script', source: 'class A { static void Run() {} }', entry: 'A.Run' };
  const c = await run(t, op, { extra: { allowScripts: true }, noScripts: false });
  assert.equal(refused(c.events), undefined);
  assert.ok(c.calls.length >= 1);
  assert.equal(final(c.events).result.ok, true);
});

test('toolkit 9.12.0 + bt_status → refused with the upgrade sentence', async (t) => {
  const project = unityProject(t, { toolkitVersion: '9.12.0' });
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'bt status', params: {} }, { project });
  assert.ok(refused(events).reason.includes('older than 9.25.1'));
  assert.equal(calls.length, 0);
});

test('cancel → the final text contains "Cancel requested"', async (t) => {
  const controller = new AbortController();
  const { events } = await run(t, { kind: 'unity.command', name: 'bake_lighting', params: {} }, {
    signal: controller.signal,
    answer: async (args, opts) => {
      controller.abort();
      return { aborted: Boolean(opts.signal && opts.signal.aborted), code: null };
    },
  });
  assert.ok(final(events).result.text.includes('Cancel requested'));
  assert.equal(final(events).result.text, CANCELLED);
});

test('a long command gets the 1800 s timeouts', async (t) => {
  const { calls } = await run(t, { kind: 'unity.command', name: 'bake_lighting', params: {} });
  assert.equal(calls[0].args[calls[0].args.indexOf('--timeout') + 1], '1800');
  assert.equal(calls[0].opts.timeoutMs, 1_800_000);
});

test('screenshot with no output → P/.bridge/out/<jobId>.png; a path param resolves under P', async (t) => {
  const a = await run(t, { kind: 'unity.command', name: 'screenshot', params: {} });
  assert.equal(commandOf(a.calls[0].args), 'capture game_view', 'the pre-1.0.1 name is renamed');
  assert.equal(a.calls[0].args[a.calls[0].args.indexOf('--output-path') + 1], path.join(a.P.root, '.bridge', 'out', 'job1.png'));
  const b = await run(t, { kind: 'unity.command', name: 'capture_game_view', params: { save_path: 'Shots/B.png' } });
  assert.equal(commandOf(b.calls[0].args), 'capture game_view');
  assert.equal(b.calls[0].args[b.calls[0].args.indexOf('--output-path') + 1], path.join(b.P.root, 'Shots', 'B.png'));
});

test('an unsafe path param is refused before anything runs', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'screenshot', params: { output: '../x.png' } });
  assert.ok(refused(events));
  assert.equal(calls.length, 0);
});

test('stderr lines become progress events, at most one per 500 ms', async (t) => {
  const { events } = await run(t, { kind: 'unity.command', name: 'set_transform', params: {} }, {
    answer: (args, opts) => {
      opts.onLine('first');
      opts.onLine('second');
      return { stdout: envelope({}) };
    },
  });
  const progress = events.filter((e) => e.type === 'progress');
  assert.equal(progress.length, 1);
  assert.equal(progress[0].line, 'first');
});

test('resolveProjectPath: ../x → null, Assets/x → under P, drive-relative C:x → null', () => {
  const P = path.resolve(os.tmpdir(), 'proj');
  assert.equal(resolveProjectPath(P, '../x'), null);
  assert.equal(resolveProjectPath(P, 'Assets/x'), path.join(P, 'Assets', 'x'));
  assert.equal(resolveProjectPath(P, 'C:x'), null);
  assert.equal(resolveProjectPath(P, '/etc/passwd'), null);
  assert.equal(resolveProjectPath(P, 'Assets/../../x'), null);
});

test('discovery: ProjectVersion.txt + packages-lock.json + ProjectSettings.asset → versions and productGuid', (t) => {
  const root = path.join(fs.realpathSync(scratch(t)), 'Game');
  fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ProjectSettings'));
  fs.mkdirSync(path.join(root, 'Packages'));
  fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.10f1\nm_EditorVersionWithRevision: 6000.5.10f1 (x)\n');
  fs.writeFileSync(
    path.join(root, 'ProjectSettings', 'ProjectSettings.asset'),
    '%YAML 1.1\nPlayerSettings:\n  m_ObjectHideFlags: 0\n  productGUID: F435F3E6AE3B441248AE556FC2EF566E\n  AndroidProfiler: 0\n'
  );
  fs.writeFileSync(
    path.join(root, 'Packages', 'packages-lock.json'),
    JSON.stringify({ dependencies: { 'com.babylontoolkit.editor': { version: '9.28.0' }, 'com.unity.pipeline': { version: '0.8.0-exp.1' } } })
  );
  const exec = (file, args) => (args[0] === '--version' ? '1.0.0-beta.11\n' : file === 'which' ? '/usr/local/bin/unity\n' : undefined);
  const found = discoverUnity({ projectsDir: path.dirname(root), cwd: root, env: { HOME: root }, platform: 'darwin', exec });
  assert.equal(found.projects.length, 1);
  const p = found.projects[0];
  assert.equal(p.unityVersion, '6000.5.10f1');
  assert.equal(p.productGuid, 'f435f3e6ae3b441248ae556fc2ef566e');
  assert.equal(p.toolkitVersion, '9.28.0');
  assert.equal(p.pipelineVersion, '0.8.0-exp.1');
  assert.equal(p.name, path.basename(root));
  assert.match(p.key, /^[0-9a-f]{12}$/);
  assert.deepEqual(found.cli, { path: '/usr/local/bin/unity', version: '1.0.0-beta.11' });
});

test('discovery: an embedded toolkit (file: lock entry) is read from its own package.json; a non-project --unity path is reported', (t) => {
  const root = path.join(fs.realpathSync(scratch(t)), 'Game');
  fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ProjectSettings'));
  fs.mkdirSync(path.join(root, 'Packages', 'com.babylontoolkit.editor'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0.1f1\n');
  fs.writeFileSync(path.join(root, 'Packages', 'com.babylontoolkit.editor', 'package.json'), JSON.stringify({ version: '9.26.0' }));
  fs.writeFileSync(
    path.join(root, 'Packages', 'packages-lock.json'),
    JSON.stringify({ dependencies: { 'com.babylontoolkit.editor': { version: 'file:com.babylontoolkit.editor' } } })
  );
  const other = scratch(t);
  const found = discoverUnity({ projectsDir: path.join(root, 'none'), unityPaths: [root, other], cwd: root, env: { HOME: root }, platform: 'darwin', exec: () => undefined });
  assert.equal(found.projects[0].toolkitVersion, '9.26.0');
  assert.equal(found.projects[0].productGuid, undefined);
  assert.deepEqual(found.notProjects, [other]);
  assert.equal(found.cli, undefined);
});

/** The toolkit's dev-server commands as the Editor lists them when the toolkit registers the `bt` group. */
const GROUP_TOOLKIT_LISTING = bareListing([
  { command: 'bt devserver_start', name: 'devserver_start', group: 'bt', description: 'Start the toolkit dev web server' },
  { command: 'bt devserver_status', name: 'devserver_status', group: 'bt', description: 'Server state, root, ports' },
]);

/**
 * A probe's runProcess: the toolkit-form listing (`--query`) answers the `bt` group; every other call answers `answer`.
 * @param {(args: string[]) => object} answer
 */
const probeRunProcess = (answer) => async (_file, args) => {
  const printed = args.includes('--query') ? { stdout: GROUP_TOOLKIT_LISTING } : answer(args);
  return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false, ...printed };
};

test('devServer probe: key : value lines → origin + scenes; any error → running:false', async (t) => {
  const root = fs.realpathSync(scratch(t));
  const exportDir = path.join(root, 'export');
  fs.mkdirSync(path.join(exportDir, 'scenes'), { recursive: true });
  for (const n of ['Level01.gltf', 'Level02.glb', 'Level01.bin']) fs.writeFileSync(path.join(exportDir, 'scenes', n), '');
  const text = `started   : True\nsupported : True\nroot      : ${exportDir}\nport      : 8888\nproject   : Babylon Toolkit\nlisten    : all`;
  const project = { root, toolkitVersion: '9.28.0' };
  const statusCalls = [];
  const ok = await probeDevServer({
    cli: CLI,
    project,
    runProcess: probeRunProcess((args) => (statusCalls.push(args), { stdout: JSON.stringify(text) })),
  });
  assert.deepEqual(ok, { running: true, origin: 'http://localhost:8888', project: 'Babylon Toolkit', listen: 'all', scenes: ['Level01.gltf', 'Level02.glb'] });
  assert.deepEqual(statusCalls[0].slice(0, 3), ['command', 'bt', 'devserver_status']);
  const stopped = await probeDevServer({ cli: CLI, project, runProcess: probeRunProcess(() => ({ stdout: 'started : False\nport : 0' })) });
  assert.deepEqual(stopped, { running: false });
  const broken = await probeDevServer({ cli: CLI, project, runProcess: async () => { throw new Error('x'); } });
  assert.deepEqual(broken, { running: false });
});

// ── automation grants (D51) ───────────────────────────────────────────────────────────────────

function fakeApi(answer) {
  const posts = [];
  return {
    posts,
    post: async (p, body) => {
      posts.push({ path: p, body });
      return answer(p, body);
    },
  };
}

const exportAnswer = (args) =>
  commandOf(args) === 'scene list_open' ? { stdout: envelope({ scenes: [{ path: 'Assets/A.unity', isDirty: false }] }) } : { stdout: envelope({ ok: true }) };

test('automation: the grant is handed to Unity BEFORE the export, and never appears in events or results', async (t) => {
  const GRANT = 'g-secret-grant-token';
  const api = fakeApi(() => ({ status: 200, body: { grant: GRANT, expiresAt: Date.now() + 12 * 3600_000 } }));
  const automation = createAutomation();
  const { calls, events, log } = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, { api, automation, answer: exportAnswer });
  assert.equal(api.posts.length, 1);
  assert.equal(api.posts[0].path, '/api/bridge/grant');
  assert.equal(api.posts[0].body.productGuid, 'f'.repeat(32));
  const iGrant = calls.findIndex((c) => commandOf(c.args) === 'bt automation');
  const iExport = calls.findIndex((c) => commandOf(c.args) === 'bt export_level');
  assert.ok(iGrant >= 0 && iExport > iGrant);
  // The grant is a parameter of `bt automation`, after `--`, never an option of the CLI.
  assert.deepEqual(calls[iGrant].args.slice(0, 3), ['command', 'bt', 'automation']);
  assert.deepEqual(calls[iGrant].args.slice(-3), ['--', '--grant', GRANT]);
  assert.equal(calls[iGrant].opts.onLine, undefined);
  assert.ok(!JSON.stringify(events).includes(GRANT));
  assert.ok(!log.lines.join('\n').includes(GRANT));
  assert.equal(final(events).result.ok, true);
});

test('automation: a second toolkit job within the grant life → no second POST (but bt automation runs again)', async (t) => {
  const api = fakeApi(() => ({ status: 200, body: { grant: 'g', expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() } }));
  const automation = createAutomation();
  const project = unityProject(t);
  const a = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, { api, automation, project, answer: exportAnswer });
  const b = await run(t, { kind: 'unity.command', name: 'bt status', params: {} }, { api, automation, project, answer: exportAnswer });
  assert.equal(api.posts.length, 1);
  assert.ok(a.calls.some((c) => commandOf(c.args) === 'bt automation'));
  assert.ok(b.calls.some((c) => commandOf(c.args) === 'bt automation'));
});

test('automation: a grant with under 2 h left is refreshed', async (t) => {
  const api = fakeApi(() => ({ status: 200, body: { grant: 'g', expiresAt: Date.now() + 3600_000 } }));
  const automation = createAutomation();
  const project = unityProject(t);
  await run(t, { kind: 'unity.command', name: 'bt status', params: {} }, { api, automation, project });
  await run(t, { kind: 'unity.command', name: 'bt status', params: {} }, { api, automation, project });
  assert.equal(api.posts.length, 2);
});

test('automation: the api answers 403 → the export still runs, and the log says exports use your own licence (once)', async (t) => {
  const api = fakeApi(() => ({ status: 403, body: { error: true, message: 'No active subscription or credits.' } }));
  const automation = createAutomation();
  const project = unityProject(t);
  const a = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, { api, automation, project, answer: exportAnswer });
  assert.ok(a.calls.some((c) => commandOf(c.args) === 'bt export_level'));
  assert.ok(!a.calls.some((c) => commandOf(c.args) === 'bt automation'));
  assert.equal(final(a.events).result.ok, true);
  assert.ok(a.log.lines.some((l) => l.includes('exports use your own Babylon Toolkit licence')));
  const b = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, { api, automation, project, answer: exportAnswer });
  assert.ok(!b.log.lines.some((l) => l.includes('exports use your own Babylon Toolkit licence')));
});

test('automation: the log line is capped at ~200 chars, and a DIFFERENT later failure is still logged (once each)', async () => {
  const automation = createAutomation();
  const lines = [];
  const log = { info: (m) => lines.push(m) };
  const project = { productGuid: 'g'.repeat(32), root: '/p/A' };
  const api = fakeApi(() => ({ status: 200, body: { grant: 'gg', expiresAt: Date.now() + 12 * 3600_000 } }));
  const huge = `No command named 'bt automation'. Available: ${Array.from({ length: 300 }, (_, i) => `cmd_${i}`).join(', ')}`;
  let message = huge;
  const runUnity = async () => ({ code: 13, stdout: '', stderr: `error: ${message}` });
  await automation.ensureAutomation(project, { api, runUnity, log });
  assert.equal(lines.length, 1);
  const reason = lines[0].slice('Unity automation unavailable: '.length, lines[0].indexOf(' — exports use'));
  assert.ok(reason.length <= MAX_LOGGED_REASON, `reason is ${reason.length} chars`);
  assert.ok(reason.endsWith('…'));
  await automation.ensureAutomation(project, { api, runUnity, log });
  assert.equal(lines.length, 1, 'the same failure is logged once');
  message = 'Automation grant refused: expired';
  await automation.ensureAutomation(project, { api, runUnity, log });
  assert.equal(lines.length, 2, 'a different failure is not hidden by the first');
  assert.ok(lines[1].includes('Automation grant refused: expired'));
});

test('automation: a network error or a refused bt_automation never fails the job', async (t) => {
  const down = fakeApi(() => {
    throw new Error('ECONNREFUSED');
  });
  const a = await run(t, { kind: 'unity.command', name: 'bt status', params: {} }, { api: down, automation: createAutomation() });
  assert.equal(final(a.events).result.ok, true);
  const api = fakeApi(() => ({ status: 200, body: { grant: 'gg', expiresAt: Date.now() + 12 * 3600_000 } }));
  const b = await run(t, { kind: 'unity.command', name: 'bt status', params: {} }, {
    api,
    automation: createAutomation(),
    answer: (args) =>
      commandOf(args) === 'bt automation'
        ? { code: 6, stdout: '', stderr: 'error: Automation grant refused: expired' }
        : { stdout: envelope({}) },
  });
  assert.equal(final(b.events).result.ok, true);
  assert.ok(b.log.lines.some((l) => l.includes('Automation grant refused: expired')));
});

test('automation: a non-toolkit command (gameobject set_transform) → no grant request and no bt automation call', async (t) => {
  const api = fakeApi(() => ({ status: 200, body: { grant: 'g', expiresAt: Date.now() + 12 * 3600_000 } }));
  const { calls } = await run(t, { kind: 'unity.command', name: 'set_transform', params: {} }, { api, automation: createAutomation() });
  assert.equal(api.posts.length, 0);
  assert.ok(!calls.some((c) => commandOf(c.args) === 'bt automation'));
});

// ── routing (cli.js) ─────────────────────────────────────────────────────────────────────────

/** A workspace that knows the project `P` (created by `unityProject`). */
const workspaceWith = (P) => createWorkspace({ projectsDir: path.join(P.root, 'no projects folder'), extraRoots: [P.root] });

test('a Unity, dev-server or Blender job that names no project is refused — nothing runs', async (t) => {
  const { events, emit } = collector();
  const { calls, runProcess } = fakeRun();
  const exec = makeExecuteDispatch({ workspace: workspaceWith(unityProject(t)), cli: CLI, noScripts: false, runProcess });
  for (const op of [
    { kind: 'unity.list' },
    { kind: 'unity.command', name: 'set_transform', params: {} },
    { kind: 'devserver.status' },
    { kind: 'blender.script', source: 'x', inputs: [], outputs: [], timeoutSeconds: 60 },
  ]) {
    await exec({ ...dispatchOf({}), op }, emit, new AbortController().signal);
  }
  assert.equal(calls.length, 0);
  assert.equal(events.length, 4);
  for (const event of events) assert.deepEqual(event, { jobId: 'job1', type: 'refused', reason: TARGET_MISSING });
});

test('unity.* and devserver.* dispatches reach the Unity runner for the project they name', async (t) => {
  const { events, emit } = collector();
  const { calls, runProcess } = fakeRun();
  const P = unityProject(t);
  const exec = makeExecuteDispatch({ workspace: workspaceWith(P), cli: CLI, noScripts: false, runProcess });
  await exec(dispatchOf({ kind: 'devserver.start', port: 8888, target: { engine: 'unity', project: P.name } }), emit, new AbortController().signal);
  const start = calls.find((c) => commandOf(c.args) === 'bt devserver_start');
  assert.ok(start, JSON.stringify(calls.map((c) => c.args)));
  assert.equal(start.args[start.args.indexOf('--project-path') + 1], P.root);
  assert.deepEqual(start.args.slice(start.args.indexOf('--') + 1), ['--port', '8888']);
  assert.equal(final(events).result.ok, true);
});

test('64-bit Unity instance ids survive exactly; a string result is shown as is', async (t) => {
  const hierarchy = '{"roots":[{"instanceId":568105584918862612,"n":1.5}]}';
  for (const stdout of [hierarchy, `{"success":true,"command":"command","data":{"result":${hierarchy}},"errors":[]}`]) {
    const a = await run(t, { kind: 'unity.command', name: 'scene get_hierarchy', params: {} }, { answer: () => ({ stdout }) });
    assert.deepEqual(JSON.parse(final(a.events).result.text), { roots: [{ instanceId: '568105584918862612', n: 1.5 }] });
  }
  const b = await run(t, { kind: 'devserver.status' }, { answer: () => ({ stdout: envelope('started : True\nport : 8888') }) });
  assert.equal(final(b.events).result.text, 'started : True\nport : 8888');
});

test('a real command param named timeout or format reaches the COMMAND, never the CLI', async (t) => {
  const { calls } = await run(t, { kind: 'unity.command', name: 'component get_fields', params: { format: 'yaml', timeout: 5 } });
  const args = calls[0].args;
  const dd = args.indexOf('--');
  assert.deepEqual(args.slice(dd + 1), ['--format', 'yaml', '--timeout', '5']);
  assert.equal(args[args.indexOf('--format') + 1], 'json');
  assert.equal(args[args.indexOf('--timeout') + 1], '110');
});

test('a ../../Assets jobId never reaches runProcess and deletes nothing', async (t) => {
  const P = unityProject(t);
  fs.writeFileSync(path.join(P.root, 'Assets', 'Keep.txt'), 'x');
  const { calls, runProcess } = fakeRun();
  const { events, emit } = collector();
  const evil = { jobId: '../../Assets', allowScripts: true, consentGranted: true };
  for (const op of [
    { kind: 'unity.capture', view: 'game', width: 64, height: 64 },
    { kind: 'unity.script', source: 'class A {}', entry: 'A.Run' },
    { kind: 'unity.command', name: 'screenshot', params: {} },
  ]) {
    await executeUnity({ ...evil, op }, { project: P, cli: CLI, emit, runProcess, log: quietLog() });
    const exec = makeExecuteDispatch({ workspace: workspaceWith(P), cli: CLI, noScripts: false, runProcess });
    await exec({ ...evil, op }, emit, new AbortController().signal);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(events, []);
  assert.ok(fs.existsSync(path.join(P.root, 'Assets', 'Keep.txt')));
  assert.equal(fs.existsSync(path.join(P.root, '.bridge')), false);
});

test('params {yes:true} or {"project-path": …} → refused before anything runs', async (t) => {
  for (const params of [{ yes: true }, { 'project-path': '/elsewhere' }]) {
    const { calls, events } = await run(t, { kind: 'unity.command', name: 'set_transform', params });
    assert.ok(refused(events).reason.includes('reserved'));
    assert.equal(calls.length, 0);
  }
});

// ── projects folder + unity.project (D54) ─────────────────────────────────────────────────────

/** A minimal Unity project at `dir`. */
function makeProject(dir, { pipeline = false } = {}) {
  fs.mkdirSync(path.join(dir, 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.10f1\n');
  if (pipeline) {
    fs.mkdirSync(path.join(dir, 'Packages'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Packages', 'manifest.json'), JSON.stringify({ dependencies: { 'com.unity.pipeline': '0.8.0-exp.1' } }));
  }
  return dir;
}

const noExec = () => undefined;

test('discovery: the projects directly inside the projects folder are listed, and the --unity paths beside them', (t) => {
  const home = fs.realpathSync(scratch(t));
  const folder = path.join(home, 'Games');
  makeProject(path.join(folder, 'Zed'));
  makeProject(path.join(folder, 'Alpha'));
  makeProject(path.join(folder, 'Alpha', 'Nested')); // one level only
  makeProject(path.join(folder, '.hidden'));
  fs.mkdirSync(path.join(folder, 'NotAProject'));
  const extra = makeProject(path.join(home, 'Elsewhere', 'Extra'));
  const options = { projectsDir: folder, env: { HOME: home }, platform: 'darwin', exec: noExec };
  const found = discoverUnity({ ...options, cwd: makeProject(path.join(home, 'Here', 'HereGame')) });
  assert.equal(found.projectsDir, folder);
  assert.deepEqual(found.projects.map((p) => p.name), ['Alpha', 'Zed'], 'the folder the command runs in adds nothing');
  const withUnity = discoverUnity({ ...options, cwd: home, unityPaths: [extra] });
  assert.deepEqual(withUnity.projects.map((p) => p.name), ['Alpha', 'Zed', 'Extra']);
  assert.deepEqual(withUnity.extraRoots, [extra]);
});

/** A fake Unity CLI for unity.project: `projects create` makes the folder; `status` reports `ready` for `readyRoots`. */
function projectCli({ readyAfterOpen = true, readyRoots = [] } = {}) {
  const ready = new Set(readyRoots);
  return fakeRun((args) => {
    if (args[0] === 'projects' && args[1] === 'create') {
      const dir = path.join(args[args.indexOf('--output-dir') + 1], args[2]);
      makeProject(dir);
      return { stdout: JSON.stringify({ command: 'projects', success: true, data: { path: dir, version: '6000.5.10f1', opened: false }, errors: [] }) };
    }
    if (args[0] === 'pipeline') return { stdout: JSON.stringify({ command: 'pipeline', success: true, data: { alreadyInstalled: false }, errors: [] }) };
    if (args[0] === 'open') {
      if (readyAfterOpen) ready.add(args[1]);
      return { stdout: '' };
    }
    if (args[0] === 'status') {
      const instances = [...ready].map((p) => ({ project: p, state: 'ready' }));
      return { stdout: JSON.stringify({ command: 'status', success: instances.length > 0, data: { instances }, errors: [] }) };
    }
    return { stdout: envelope({}) };
  });
}

async function runProject(t, op, { workspace, cli = projectCli(), openWaitMs = 1_000, consentGranted = false } = {}) {
  const { events, emit } = collector();
  let clock = 0;
  await executeUnityProject(dispatchOf({ kind: 'unity.project', ...op }, { consentGranted }), {
    workspace,
    cli: CLI,
    emit,
    runProcess: cli.runProcess,
    launch: cli.launch,
    log: quietLog(),
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    openWaitMs,
  });
  return { calls: cli.calls, events };
}

// The create scaffold (D56) is pinned in tests/bridge-unity-scaffold.test.js.

test('unity.project create refuses an existing folder and a traversal name — nothing runs', async (t) => {
  const folder = fs.realpathSync(scratch(t));
  fs.mkdirSync(path.join(folder, 'Taken'));
  const workspace = createWorkspace({ projectsDir: folder });
  const taken = await runProject(t, { action: 'create', name: 'Taken' }, { workspace });
  assert.match(refused(taken.events).reason, /already exists/);
  assert.equal(taken.calls.length, 0);
  const evil = await runProject(t, { action: 'create', name: '../x' }, { workspace });
  assert.equal(refused(evil.events).reason, 'The Unity project name "../x" is not valid — use letters, numbers, spaces, dots, dashes or underscores.');
  assert.equal(evil.calls.length, 0);
  assert.equal(fs.existsSync(path.join(path.dirname(folder), 'x')), false);
  assert.equal('project' in refused(evil.events), false);
});

test('unity.project open: only a known project — a sibling outside the projects folder is refused', async (t) => {
  const home = fs.realpathSync(scratch(t));
  const folder = path.join(home, 'Projects');
  makeProject(path.join(home, 'Outside'));
  makeProject(path.join(folder, 'Inside'), { pipeline: true });
  fs.mkdirSync(path.join(folder, 'PlainFolder'));
  const workspace = createWorkspace({ projectsDir: folder });
  for (const name of ['Outside', 'PlainFolder']) {
    const r = await runProject(t, { action: 'open', name }, { workspace });
    assert.equal(refused(r.events).reason, `There is no Unity project named "${name}" that the bridge knows — open it once by its path, or create it.`);
    assert.equal(r.calls.length, 0);
  }
  const traversal = await runProject(t, { action: 'open', name: '../Outside' }, { workspace });
  assert.ok(refused(traversal.events));
  assert.equal(traversal.calls.length, 0);

  const ok = await runProject(t, { action: 'open', name: 'Inside' }, { workspace });
  assert.equal(ok.calls.some((c) => c.args[0] === 'pipeline'), false); // already has the Pipeline package
  assert.equal(final(ok.events).result.ok, true);
  assert.ok(!final(ok.events).result.text.includes('Pipeline'), 'control: nothing to disclose when the package was already there');
  assert.equal(final(ok.events).result.project, 'Inside');
});

test('unity.project open: an Editor that never reports ready → ok:false after the wait, and the result still names the project', async (t) => {
  const folder = fs.realpathSync(scratch(t));
  makeProject(path.join(folder, 'Slow'), { pipeline: true });
  const workspace = createWorkspace({ projectsDir: folder });
  const r = await runProject(t, { action: 'open', name: 'Slow' }, { workspace, cli: projectCli({ readyAfterOpen: false }) });
  assert.equal(final(r.events).result.ok, false);
  assert.match(final(r.events).result.text, /did not report the project "Slow" as ready/);
  assert.equal(final(r.events).result.project, 'Slow');
});

test('unity.project open: "ready" waits until editor status answers — a 503 Server Busy (or compiling) is NOT ready (T24 item 12)', async (t) => {
  const folder = fs.realpathSync(scratch(t));
  makeProject(path.join(folder, 'Busy'), { pipeline: true });
  const workspace = createWorkspace({ projectsDir: folder });
  const answers = [
    { code: 1, stdout: JSON.stringify({ command: 'command', success: false, error: 'Server Busy', status: 'busy', retryable: true, errors: [{ message: 'Server Busy (503)' }] }) },
    { stdout: envelope({ status: 'compiling', compiling: true }) },
    { stdout: envelope({ status: 'ready', compiling: false, domainReloadInProgress: false }) },
  ];
  let asked = 0;
  const base = projectCli();
  const cli = fakeRun((args, opts) => {
    if (args[0] === 'command' && commandOf(args) === 'editor status') return answers[Math.min(asked++, answers.length - 1)];
    if (args[0] === 'open' || args[0] === 'status' || args[0] === 'pipeline') return base.runProcess('/fake/unity', args, opts).then((r) => r);
    return { stdout: envelope({}) };
  });
  const r = await runProject(t, { action: 'open', name: 'Busy' }, { workspace, cli, openWaitMs: 60_000 });
  assert.equal(final(r.events).result.ok, true);
  assert.equal(asked, 3, 'polled past the busy and compiling answers');
  // control: an Editor that stays busy for the whole budget is reported as not ready
  asked = 0;
  answers.splice(1);
  const busy = await runProject(t, { action: 'open', name: 'Busy' }, { workspace, cli, openWaitMs: 20_000 });
  assert.equal(final(busy.events).result.ok, false);
  assert.match(final(busy.events).result.text, /did not report the project "Busy" as ready/);
});

test('unity.project list: names with versions; no CLI call', async (t) => {
  const folder = fs.realpathSync(scratch(t));
  makeProject(path.join(folder, 'A'));
  makeProject(path.join(folder, 'B'));
  const workspace = createWorkspace({ projectsDir: folder });
  const r = await runProject(t, { action: 'list' }, { workspace });
  assert.equal(r.calls.length, 0);
  const text = final(r.events).result.text;
  assert.match(text, /- A — Unity 6000\.5\.10f1, no Babylon Toolkit package\n- B — Unity 6000\.5\.10f1, no Babylon Toolkit package$/);
  assert.ok(!text.includes(folder));
});

test('hello (protocol 6): projectsDir is the folder NAME only — no absolute path leaves this computer', async (t) => {
  const home = fs.realpathSync(scratch(t));
  const folder = path.join(home, 'My Unity Projects');
  makeProject(path.join(folder, 'Game'));
  makeProject(path.join(folder, 'Other'));
  const workspace = createWorkspace({ projectsDir: folder });
  workspace.markUsed(workspace.projects()[0]);
  const hello = await makeHello({
    workspace,
    cli: CLI,
    noScripts: false,
    devServer: async () => ({ running: true, origin: 'http://localhost:8888' }),
    helperVersion: '9.9.9',
    os: 'darwin',
  })();
  assert.equal(BRIDGE_PROTOCOL_VERSION, 6);
  assert.equal(hello.protocol, 6);
  assert.deepEqual(hello.unrealEngines, [], 'no Unreal sources → an empty engine list');
  assert.deepEqual(hello.unrealProjects, []);
  assert.equal(hello.projectsDir, 'My Unity Projects');
  assert.deepEqual(hello.unityProjects.map((p) => p.name), ['Game', 'Other']);
  assert.ok(hello.unityProjects.every((p) => !('root' in p)));
  assert.deepEqual(hello.unityProjects[0].devServer, { running: true, origin: 'http://localhost:8888' });
  assert.equal('devServer' in hello.unityProjects[1], false, 'a project no job has used is never probed');
  const wire = JSON.stringify(hello);
  assert.ok(!wire.includes(home), 'no absolute path in the hello');
  assert.ok(!wire.includes(os.tmpdir()), 'no absolute path in the hello');

  const none = await makeHello({ workspace: createWorkspace({ projectsDir: folder }), noScripts: true, devServer: async () => undefined })();
  assert.equal(none.scriptsDisabledLocally, true);
});

test('the dev-server probe asks each project on its own and keeps its answer for 30 s', async () => {
  let clock = 0;
  const probed = [];
  const probe = makeDevServerProbe({
    cli: CLI,
    now: () => clock,
    runProcess: probeRunProcess((args) => {
      probed.push(args[args.indexOf('--project-path') + 1]);
      return { stdout: JSON.stringify('started : False') };
    }),
  });
  const a = { root: '/p/A', toolkitVersion: '9.28.0' };
  const b = { root: '/p/B', toolkitVersion: '9.28.0' };
  await probe(a);
  await probe(b);
  await probe(a);
  await probe(b);
  assert.deepEqual(probed, ['/p/A', '/p/B']);
  clock += 30_000;
  await probe(a);
  assert.deepEqual(probed, ['/p/A', '/p/B', '/p/A']);
});

test('unity.project open by name is case-insensitive on macOS/Windows only, and answers with the project\'s own name', async (t) => {
  const folder = fs.realpathSync(scratch(t));
  const real = makeProject(path.join(folder, 'Real'), { pipeline: true });
  const rootOf = (platform, name) => {
    const found = createWorkspace({ projectsDir: folder, platform }).find(name);
    return found.ok ? found.project.root : undefined;
  };
  const mac = createWorkspace({ projectsDir: folder, platform: 'darwin' });
  const r = await runProject(t, { action: 'open', name: 'real' }, { workspace: mac, cli: projectCli({ readyRoots: [real] }) });
  assert.equal(final(r.events).result.ok, true);
  assert.match(final(r.events).result.text, /the project "Real"/);
  assert.equal(final(r.events).result.project, 'Real');
  assert.equal(rootOf('darwin', 'real'), real);
  assert.equal(rootOf('win32', 'REAL'), real);
  assert.equal(rootOf('linux', 'real'), undefined);
  assert.equal(rootOf('linux', 'Real'), real);
});

// ── the Editor outlives the helper (e2e fix 1) ──────────────────────────────────────────────────────

const { EventEmitter } = require('events');
const { runProcess: realRunProcess, launchDetached } = require('../lib/bridge/unity/run');

/** A fake child_process.spawn: records every call; the child exits with `code` on the next tick. */
function fakeSpawn(code = 0) {
  const calls = [];
  const spawn = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.unrefCalled = false;
    child.unref = () => void (child.unrefCalled = true);
    child.kill = () => true;
    calls.push({ file, args, opts, child });
    setImmediate(() => {
      child.exitCode = code;
      child.emit('exit', code);
      child.emit('close', code);
    });
    return child;
  };
  return { calls, spawn };
}

test('launchDetached spawns detached, with no pipes and no shell, and unrefs the launcher', async () => {
  const { calls, spawn } = fakeSpawn(0);
  const res = await launchDetached('/fake/unity', ['open', '/p', '--non-interactive'], { cwd: '/p', spawn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].child.unrefCalled, true);
  assert.equal(res.code, 0);
  const failed = await launchDetached('/fake/unity', ['open', '/p'], { spawn: fakeSpawn(3).spawn });
  assert.equal(failed.code, 3, 'a launcher that fails reports its exit code');
});

test('runProcess (every ordinary job) is NOT detached — it stays killable with the helper (control)', async () => {
  const { calls, spawn } = fakeSpawn(0);
  const res = await realRunProcess('/fake/unity', ['status'], { spawn, timeoutMs: 1_000 });
  assert.equal(res.code, 0);
  assert.notEqual(calls[0].opts.detached, true);
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
});

test('unity.project open launches the Editor detached; every other Unity call is an ordinary process', async (t) => {
  const folder = fs.realpathSync(scratch(t));
  makeProject(path.join(folder, 'Game'));
  const workspace = createWorkspace({ projectsDir: folder });
  const r = await runProject(t, { action: 'open', name: 'Game' }, { workspace });
  assert.equal(final(r.events).result.ok, true);
  const opens = r.calls.filter((c) => c.args[0] === 'open');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].launched, true);
  const others = r.calls.filter((c) => c.args[0] !== 'open');
  assert.ok(others.some((c) => c.args[0] === 'pipeline') && others.some((c) => c.args[0] === 'status'));
  assert.ok(others.every((c) => c.launched === false), 'pipeline install / status are never detached');
});

test('unity.editor open launches detached too; a launcher that exits non-zero → ok:false, no poll', async (t) => {
  const P = unityProject(t);
  const ready = await run(t, { kind: 'unity.editor', action: 'open' }, {
    project: P,
    answer: (args) =>
      args[0] === 'status'
        ? { stdout: JSON.stringify({ command: 'status', success: true, data: { instances: [{ project: P.root, state: 'ready' }] }, errors: [] }) }
        : commandOf(args) === 'editor status'
          ? { stdout: envelope({ status: 'ready' }) }
          : { stdout: '' },
  });
  assert.equal(final(ready.events).result.ok, true);
  assert.equal(ready.calls.find((c) => c.args[0] === 'open').launched, true);
  assert.ok(ready.calls.filter((c) => c.args[0] !== 'open').every((c) => !c.launched));

  const broken = await run(t, { kind: 'unity.editor', action: 'open' }, { answer: (args) => (args[0] === 'open' ? { code: 1 } : {}) });
  assert.equal(final(broken.events).result.ok, false);
  assert.match(final(broken.events).result.text, /unity open exited with code 1/);
  assert.equal(broken.calls.some((c) => c.args[0] === 'status'), false);
});

// ── empty scratch folders are removed (e2e fix 3) ──────────────────────────────────────────────────

test('after a capture or a script, empty .bridge/out, .bridge/scripts and .bridge are removed', async (t) => {
  const cap = await run(t, { kind: 'unity.capture', view: 'game', width: 128, height: 128 }, {
    answer: (args) => {
      fs.writeFileSync(args[args.indexOf('--output-path') + 1], Buffer.from([1]));
      return { stdout: envelope({}) };
    },
  });
  assert.equal(fs.existsSync(path.join(cap.P.root, '.bridge')), false);
  const script = await run(t, { kind: 'unity.script', source: 'class S { static void Run() {} }', entry: 'S.Run' }, { extra: { allowScripts: true } });
  assert.equal(final(script.events).result.ok, true);
  assert.equal(fs.existsSync(path.join(script.P.root, '.bridge')), false);
});

test('pruning never deletes other content: a kept file keeps its folder and .bridge (control)', async (t) => {
  const P = unityProject(t);
  const kept = path.join(P.root, '.bridge', 'out', 'keep.png');
  fs.mkdirSync(path.dirname(kept), { recursive: true });
  fs.writeFileSync(kept, 'x');
  fs.mkdirSync(path.join(P.root, '.bridge', 'notes'));
  await run(t, { kind: 'unity.script', source: 'class S { static void Run() {} }', entry: 'S.Run' }, { project: P, extra: { allowScripts: true } });
  assert.equal(fs.readFileSync(kept, 'utf8'), 'x');
  assert.equal(fs.existsSync(path.join(P.root, '.bridge', 'scripts')), false, 'the empty scripts folder is removed');
  assert.equal(fs.existsSync(path.join(P.root, '.bridge', 'notes')), true, 'a folder that is not the helper’s is left alone');
});

// ── the start-up line (e2e fix 4) ──────────────────────────────────────────────────────────────────

test('the projects-folder line counts only the folder, adding "+m from --unity" when m > 0', async () => {
  const { projectsFolderLine } = require('../lib/bridge/cli');
  assert.equal(projectsFolderLine({ projectsDir: '/x/P', projects: [{}], folderProjectCount: 0 }), 'Unity projects: 0 in /x/P, +1 from --unity.');
  assert.equal(projectsFolderLine({ projectsDir: '/x/P', projects: [{}, {}], folderProjectCount: 2 }), 'Unity projects: 2 in /x/P.');
});

test('discovery: folderProjectCount excludes a --unity project from outside the folder', (t) => {
  const home = fs.realpathSync(scratch(t));
  const folder = path.join(home, 'Empty');
  fs.mkdirSync(folder);
  const extra = makeProject(path.join(home, 'Extra'));
  const d = discoverUnity({ unityPaths: [extra], projectsDir: folder, cwd: home, exec: noExec });
  assert.equal(d.projects.length, 1);
  assert.equal(d.folderProjectCount, 0);
});

test('launchDetached keeps the process alive while it waits (its timer is ref’d), and a cancel ends the wait without killing', async () => {
  // A launcher that never exits: only the wait timer or the abort can settle it.
  const calls = [];
  const spawn = (file, args, opts) => {
    const child = new EventEmitter();
    child.unref = () => {};
    child.kill = () => void calls.push('kill');
    calls.push(opts);
    return child;
  };
  const realSetTimeout = global.setTimeout;
  let timerRef;
  global.setTimeout = (fn, ms) => (timerRef = realSetTimeout(fn, ms));
  const controller = new AbortController();
  let pending;
  try {
    pending = launchDetached('/fake/unity', ['open', '/p'], { spawn, waitMs: 60_000, signal: controller.signal });
  } finally {
    global.setTimeout = realSetTimeout;
  }
  assert.equal(timerRef.hasRef(), true, 'an unref’d wait lets an otherwise idle helper exit mid-job');
  controller.abort();
  const res = await pending;
  assert.equal(res.aborted, true);
  assert.ok(!calls.includes('kill'), 'the launcher (and the Editor it starts) is never killed');
});

// ── several projects folders (D55: --projects is repeatable) ────────────────────────────────────

/** A minimal Unity project folder `name` inside `folder`. */
function unityIn(folder, name) {
  const dir = path.join(folder, name);
  fs.mkdirSync(path.join(dir, 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.10f1\n');
  return dir;
}

test('discovery lists projects across every --projects folder; create goes to the first one', (t) => {
  const base = fs.realpathSync(scratch(t));
  const a = path.join(base, 'Studio');
  const b = path.join(base, 'Archive');
  unityIn(a, 'Kart');
  unityIn(b, 'Old Game');
  const d = discoverUnity({ projectsDir: [a, b, a], cwd: base, env: { HOME: base }, platform: 'darwin', exec: () => undefined });
  assert.deepEqual(d.projectsDirs, [a, b]);
  assert.equal(d.projectsDir, a);
  assert.deepEqual(d.projects.map((p) => p.name), ['Kart', 'Old Game']);
  assert.equal(d.folderProjectCount, 2);
  assert.deepEqual(d.missingDirs, []);
  const ws = createWorkspace({ projectsDir: d.projectsDir, projectsDirs: d.projectsDirs });
  assert.equal(ws.projectsDir, a);
  assert.equal(ws.projectsDirName, 'Studio, Archive');
  assert.equal(ws.find('Old Game').project.root, path.join(b, 'Old Game'));
  const missing = discoverUnity({ projectsDir: [a, path.join(base, 'Nope')], cwd: base, env: { HOME: base }, platform: 'darwin', exec: () => undefined });
  assert.deepEqual(missing.missingDirs, [path.join(base, 'Nope')]);
});

test('a name in two projects folders is ambiguous; "<folder>/<name>" picks one', (t) => {
  const base = fs.realpathSync(scratch(t));
  const a = path.join(base, 'Studio');
  const b = path.join(base, 'Archive');
  unityIn(a, 'Kart');
  unityIn(b, 'Kart');
  const ws = createWorkspace({ projectsDir: a, projectsDirs: [a, b], platform: 'linux' });
  const rootOf = (reference) => {
    const found = ws.find(reference);
    return found.ok ? found.project.root : undefined;
  };
  assert.deepEqual(ws.find('Kart'), { ok: false, reason: 'More than one Unity project is named "Kart" — say which folder: Studio/Kart, Archive/Kart.' });
  assert.equal(rootOf('Archive/Kart'), path.join(b, 'Kart'));
  assert.equal(rootOf('Studio/Kart'), path.join(a, 'Kart'));
  for (const unknown of ['Nowhere/Kart', '../Kart', 'Studio/../Kart', 'a/b/c']) assert.equal(rootOf(unknown), undefined, unknown);
});

test('unity.project open of an ambiguous name answers with the folders — nothing runs; "<folder>/<name>" opens it', async (t) => {
  const base = fs.realpathSync(scratch(t));
  const a = path.join(base, 'Studio');
  const b = path.join(base, 'Archive');
  unityIn(a, 'Kart');
  const archived = unityIn(b, 'Kart');
  const workspace = createWorkspace({ projectsDir: a, projectsDirs: [a, b], platform: 'linux' });
  const amb = await runProject(t, { action: 'open', name: 'Kart' }, { workspace });
  assert.equal(
    refused(amb.events).reason,
    'More than one Unity project is named "Kart" — say which folder: Studio/Kart, Archive/Kart.'
  );
  assert.equal(amb.calls.length, 0);
  const picked = await runProject(t, { action: 'open', name: 'Archive/Kart' }, { workspace });
  assert.ok(picked.calls.some((c) => c.args[0] === 'open' && c.args[1] === archived));
  assert.equal(final(picked.events).result.project, 'Archive/Kart');
});

// ── the dev-server probe never spams "No command named 'bt_devserver_status'" (D56 follow-up) ──────────

/**
 * A probe runner that answers the toolkit-form listing with the `bt` group and `answer` for `bt devserver_status`;
 * `probed` lists the project of each status call (the listing prints nothing to the Unity console, so it is not counted).
 */
function devServerRunner(answer) {
  const probed = [];
  return {
    probed,
    runProcess: probeRunProcess((args) => {
      probed.push(args[args.indexOf('--project-path') + 1]);
      return answer;
    }),
  };
}

test('dev-server probe: no Toolkit, or one older than 9.25.1 → running:false and the command is NOT run', async () => {
  const r = devServerRunner({ stdout: JSON.stringify('started : True\nport : 8888') });
  assert.deepEqual(await probeDevServer({ cli: CLI, project: { root: '/p/None' }, runProcess: r.runProcess }), { running: false });
  assert.deepEqual(await probeDevServer({ cli: CLI, project: { root: '/p/Old', toolkitVersion: '9.25.0' }, runProcess: r.runProcess }), { running: false });
  assert.deepEqual(r.probed, []);
  // control: 9.25.1 exactly is asked
  const on = await probeDevServer({ cli: CLI, project: { root: '/p/New', toolkitVersion: '9.25.1' }, runProcess: r.runProcess });
  assert.deepEqual(r.probed, ['/p/New']);
  assert.equal(on.running, true);
});

test('dev-server probe: an unknown-command answer is remembered per project + Toolkit version; a new version is asked again', async () => {
  const r = devServerRunner({ code: 13, stderr: "error: No command named 'bt devserver_status' is available." });
  const memo = new Map();
  const project = { root: '/p/A', toolkitVersion: '9.26.0' };
  assert.deepEqual(await probeDevServer({ cli: CLI, project, runProcess: r.runProcess, memo }), { running: false });
  assert.deepEqual(await probeDevServer({ cli: CLI, project, runProcess: r.runProcess, memo }), { running: false });
  assert.equal(r.probed.length, 1, 'asked once, then remembered');
  // another project is its own entry
  await probeDevServer({ cli: CLI, project: { root: '/p/B', toolkitVersion: '9.26.0' }, runProcess: r.runProcess, memo });
  assert.equal(r.probed.length, 2);
  // the Toolkit was upgraded → asked again
  await probeDevServer({ cli: CLI, project: { root: '/p/A', toolkitVersion: '9.28.0' }, runProcess: r.runProcess, memo });
  assert.deepEqual(r.probed, ['/p/A', '/p/B', '/p/A']);
  // control: an ordinary failure (Editor not running) is NOT remembered
  const down = devServerRunner({ code: 12, stderr: 'error: Could not connect to the Unity Editor.' });
  const memo2 = new Map();
  await probeDevServer({ cli: CLI, project, runProcess: down.runProcess, memo: memo2 });
  await probeDevServer({ cli: CLI, project, runProcess: down.runProcess, memo: memo2 });
  assert.equal(down.probed.length, 2);
});

test('dev-server probe: the unknown-command memory EXPIRES after 5 minutes — a Toolkit just added via package add recovers without a restart', async () => {
  let clock = 1_000_000;
  const r = devServerRunner({ code: 1, stderr: "No command named 'bt devserver_status'." });
  const memo = new Map();
  const project = { root: '/p/A', toolkitVersion: '9.28.0' };
  const ask = () => probeDevServer({ cli: CLI, project, runProcess: r.runProcess, memo, now: () => clock });
  await ask();
  assert.equal(r.probed.length, 1);
  clock += UNKNOWN_COMMAND_MEMORY_MS - 1;
  await ask();
  assert.equal(r.probed.length, 1, 'suppressed inside 5 minutes');
  clock += 1;
  await ask();
  assert.equal(r.probed.length, 2, 'asked again once 5 minutes have passed');
  assert.equal(UNKNOWN_COMMAND_MEMORY_MS, 5 * 60_000);
});

test('dev-server probe: never asks a project whose create scaffold is running', async () => {
  const r = devServerRunner({ stdout: JSON.stringify('started : False') });
  const project = { root: '/p/New', toolkitVersion: '9.28.0' };
  assert.deepEqual(await probeDevServer({ cli: CLI, project, runProcess: r.runProcess, busy: (root) => root === '/p/New' }), { running: false });
  assert.deepEqual(r.probed, []);
  await probeDevServer({ cli: CLI, project, runProcess: r.runProcess, busy: () => false });
  assert.deepEqual(r.probed, ['/p/New'], 'control: asked once the scaffold is done');
});

test('makeDevServerProbe keeps the unknown-command memory (within 5 minutes) and honours busy', async () => {
  let clock = 0;
  let busy = false;
  const r = devServerRunner({ code: 13, stdout: '', stderr: "error: No command named 'bt devserver_status' is available." });
  const project = { root: '/p/A', toolkitVersion: '9.26.0' };
  const probe = makeDevServerProbe({ cli: CLI, now: () => clock, runProcess: r.runProcess, busy: () => busy });
  busy = true;
  assert.deepEqual(await probe(project), { running: false });
  assert.equal(r.probed.length, 0);
  busy = false;
  clock += 60_000;
  await probe(project);
  clock += 60_000;
  await probe(project);
  clock += 60_000;
  await probe(project);
  assert.equal(r.probed.length, 1, 'one unknown-command answer, then never again for this Toolkit version');
});

// ── Unity CLI 1.0.1 (editor 6000.5.10f1): bare command results, failures on stderr, renamed commands ──────
// Fixtures are the CLI's real output, captured from `unity command … --format json` against an open Editor.

/** `unity command get_hierarchy` — printed bare on stdout, exit 0. */
const REAL_HIERARCHY =
  '{"sceneName":"","scenePath":"","isDirty":false,"isActive":true,"roots":[{"name":"Main Camera","instanceId":568105589213754082,"hierarchyPath":"/Main Camera","activeSelf":true,"components":["Transform","Camera","AudioListener"],"children":[]},{"name":"Directional Light","instanceId":568105589213754074,"hierarchyPath":"/Directional Light","activeSelf":true,"components":["Transform","Light"],"children":[]}]}\n';
/** `unity command list_open` (`scene list_open`) — bare, exit 0. */
const REAL_LIST_OPEN = '{"name":"","path":"","isLoaded":true,"isDirty":false,"isActive":true,"rootCount":2}\n';
/** An unknown command — empty stdout, the error as JSON on stderr, exit 13. */
const REAL_UNKNOWN_COMMAND = {
  code: 13,
  stdout: '',
  stderr:
    '{"error":"No command named \'get_component\' is available.","candidates":[{"name":"component get_fields","description":"Read serialized fields of a component/asset.","effect":"readOnly"},{"name":"component get_properties","description":"Get a component\'s serialized properties as a JSON map.","effect":"readOnly"}]}\n',
};
/** `script run` whose entry point threw — empty stdout, text and a stack trace on stderr, exit 6. */
const REAL_SCRIPT_THREW = {
  code: 6,
  stdout: '',
  stderr:
    'error: The entry point threw Exception: boom\n  at BridgeProbe.Boom () [0x00001] in /p/.bridge/scripts/probe.cs:1 \n  at System.Reflection.RuntimeMethodInfo.Invoke (System.Object obj) [0x0006a] in <52dc19907c3246f3bba74a85740591e7>:0 \n',
};

test('Unity CLI 1.0.1: a bare get_hierarchy result is read as success, 64-bit ids exact', async (t) => {
  const { events } = await run(t, { kind: 'unity.command', name: 'scene get_hierarchy', params: {} }, { answer: () => ({ stdout: REAL_HIERARCHY }) });
  const result = final(events).result;
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(result.text).roots[0].name, 'Main Camera');
  assert.ok(result.text.includes('"568105589213754082"'), 'the instance id is kept exact, as a string');
});

test('Unity CLI 1.0.1: a bare list_open result is read as success', async (t) => {
  const { events } = await run(t, { kind: 'unity.command', name: 'scene list_open', params: {} }, { answer: () => ({ stdout: REAL_LIST_OPEN }) });
  assert.equal(final(events).result.ok, true);
  assert.equal(JSON.parse(final(events).result.text).rootCount, 2);
});

test('Unity CLI 1.0.1: a failure on stderr is reported with its own message (and the suggested commands)', async (t) => {
  const { events } = await run(t, { kind: 'unity.command', name: 'component get_properties', params: {} }, { answer: () => REAL_UNKNOWN_COMMAND });
  const result = final(events).result;
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 13);
  assert.equal(
    result.text,
    "The Editor has no command by that name, or a handle did not resolve: No command named 'get_component' is available. Similar commands: component get_fields, component get_properties. — list commands with `unity_list_commands`"
  );
});

test('Unity CLI 1.0.1: a script that threw → its message without the stack trace', async (t) => {
  const { calls, events } = await run(t, { kind: 'unity.script', source: 'public static class S { public static void Run() {} }', entry: 'S.Run' }, {
    extra: { allowScripts: true },
    answer: () => REAL_SCRIPT_THREW,
  });
  assert.equal(commandOf(calls[0].args), 'script run');
  assert.equal(final(events).result.ok, false);
  assert.equal(final(events).result.text, 'The command ran and failed: The entry point threw Exception: boom');
});

test('Unity CLI 1.0.1: a script result printed bare is the result text', async (t) => {
  const bare = '{"result":"hi from script run","diagnostics":[],"compileMs":258,"executeMs":0,"assemblyName":"PipelineRunScript_probe"}\n';
  const { events } = await run(t, { kind: 'unity.script', source: 'public static class S { public static string Run() { return "hi"; } }', entry: 'S.Run' }, {
    extra: { allowScripts: true },
    answer: () => ({ stdout: bare }),
  });
  assert.equal(final(events).result.ok, true);
  assert.equal(JSON.parse(final(events).result.text).result, 'hi from script run');
});

test('Unity CLI 1.0.1: unity_capture calls capture game_view / capture scene_view with --output-path', async (t) => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]);
  for (const view of ['game', 'scene']) {
    const { calls, events } = await run(t, { kind: 'unity.capture', view, width: 640, height: 360 }, {
      answer: (args) => {
        const file = args[args.indexOf('--output-path') + 1];
        fs.writeFileSync(file, png);
        return { stdout: JSON.stringify({ width: 640, height: 360, encoding: 'png', bytes: png.length, source: 'screen', savedPath: file }) };
      },
    });
    assert.equal(commandOf(calls[0].args), `capture ${view}_view`);
    assert.deepEqual(calls[0].args.slice(calls[0].args.indexOf('--') + 2), [calls[0].args[calls[0].args.indexOf('--output-path') + 1], '--width', '640', '--height', '360']);
    assert.equal(final(events).result.ok, true);
    assert.equal(final(events).result.image.base64, png.toString('base64'));
  }
});

test('Unity CLI 1.0.1: a capture that fails on stderr is reported, not read as a missing file', async (t) => {
  const { events } = await run(t, { kind: 'unity.capture', view: 'game', width: 64, height: 64 }, {
    answer: () => ({ code: 6, stdout: '', stderr: 'error: COMMAND_FAILED: The Game view is not open.\n' }),
  });
  assert.equal(final(events).result.ok, false);
  assert.equal(final(events).result.text, 'COMMAND_FAILED: The Game view is not open.');
});

test('Unity CLI 1.0.1: unity_list_commands reads a bare listing', async (t) => {
  const listing = {
    commands: [
      { command: 'capture game_view', name: 'game_view', group: 'capture', description: 'Capture the game view as a PNG.', parameters: [] },
      { command: 'capture scene_view', name: 'scene_view', group: 'capture', description: 'Capture the active Scene View as a PNG.', parameters: [] },
    ],
    count: 2,
    total: 2,
    offset: 0,
    limit: 200,
  };
  const { events } = await run(t, { kind: 'unity.list', query: 'capture' }, { answer: () => ({ stdout: JSON.stringify(listing) }) });
  assert.equal(final(events).result.ok, true);
  assert.match(final(events).result.text, /^2 command\(s\):\ncapture game_view — Capture the game view as a PNG\./);
});

test('Unity CLI 1.0.1: an unsaved untitled scene (bare scene list_open) refuses the export as "Untitled"', async (t) => {
  const dirtyUntitled = '{"name":"","path":"","isLoaded":true,"isDirty":true,"isActive":true,"rootCount":2}';
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'bt export_level', params: {} }, {
    answer: (args) => (commandOf(args) === 'scene list_open' ? { stdout: dirtyUntitled } : { stdout: '{}' }),
  });
  assert.match(refused(events).reason, /unsaved changes in Untitled\./);
  assert.ok(!calls.some((c) => commandOf(c.args) === 'bt export_level'));
});

test('Unity CLI 1.0.1: pre-1.0.1 command names the model may still use are renamed', async (t) => {
  const renamed = [
    ['editor_status', {}, 'editor status', []],
    ['package_status', {}, 'package status', []],
    ['package_add', { identifier: 'com.unity.x@1.0.0', confirm: true }, 'package add', ['--confirm', 'true', '--name', 'com.unity.x@1.0.0']],
    ['screenshot', { view: 'scene', width: 64 }, 'capture scene_view', ['--width', '64', '--output-path']],
  ];
  for (const [name, params, current, expectedParams] of renamed) {
    const { calls } = await run(t, { kind: 'unity.command', name, params }, { extra: { consentGranted: true } });
    assert.equal(commandOf(calls[0].args), current, `${name} → ${current}`);
    const passed = calls[0].args.slice(calls[0].args.indexOf('--') + 1);
    assert.deepEqual(passed.slice(0, expectedParams.length), expectedParams);
  }
});

test('Unity CLI 1.0.1 policy: "run" (script run) needs Allow scripts; an output-path outside the project is refused', async (t) => {
  const { classifyOperation } = require('../lib/bridge/policy');
  assert.equal(classifyOperation({ kind: 'unity.command', name: 'run', params: {} }).tier, 'scripts');
  const { calls, events } = await run(t, { kind: 'unity.command', name: 'game_view', params: { 'output-path': '../x.png' } }, { extra: { consentGranted: true } });
  assert.ok(refused(events));
  assert.equal(calls.length, 0);
});

test('the classic envelope (other subcommands, older CLIs) is still read as before', async (t) => {
  const { events } = await run(t, { kind: 'unity.command', name: 'scene get_hierarchy', params: {} }, {
    answer: () => ({ code: 1, stdout: JSON.stringify({ success: false, command: 'command', data: null, errors: [{ code: 'COMMAND_FAILED', message: 'Scene not loaded' }] }) }),
  });
  assert.equal(final(events).result.ok, false);
  assert.equal(final(events).result.text, 'Scene not loaded');
});

// ── open-anywhere: a Unity project anywhere opens by path (asked first), and create takes a parent folder ──

test('open-anywhere: unity.project open by path asks first, adds the Pipeline package and remembers the project', async (t) => {
  const home = fs.realpathSync(scratch(t));
  const folder = path.join(home, 'Unity');
  fs.mkdirSync(folder);
  const outside = makeProject(path.join(home, 'Elsewhere', 'Outsider'));
  /** @type {string[][]} */
  const saved = [];
  const workspace = createWorkspace({ projectsDir: folder, onLinkedChange: (roots) => saved.push(roots) });

  const asked = await runProject(t, { action: 'open', path: outside }, { workspace });
  assert.equal(refused(asked.events).reason, CONSENT_MISSING);
  assert.equal(asked.calls.length, 0);

  const opened = await runProject(t, { action: 'open', path: outside }, { workspace, consentGranted: true });
  assert.equal(final(opened.events).result.ok, true, final(opened.events).result.text);
  assert.ok(opened.calls.some((call) => call.args[0] === 'pipeline' && call.args[1] === 'install'), 'the Pipeline package is added on open');
  assert.equal(final(opened.events).result.project, 'Outsider');
  assert.equal(workspace.isLinked(outside), true);
  assert.deepEqual(saved, [[outside]], 'saved as settings.linkedUnityProjects');

  const byName = await runProject(t, { action: 'open', name: 'Outsider' }, { workspace, cli: projectCli({ readyRoots: [outside] }) });
  assert.equal(final(byName.events).result.ok, true, 'a linked project then opens by name without asking');
  const listed = await runProject(t, { action: 'list' }, { workspace });
  assert.ok(final(listed.events).result.text.includes(`- Outsider — Unity 6000.5.10f1, no Babylon Toolkit package (linked: ${outside})`), final(listed.events).result.text);
});

test('open-anywhere: unity.project open by path refuses a folder that is not a Unity project', async (t) => {
  const home = fs.realpathSync(scratch(t));
  const workspace = createWorkspace({ projectsDir: home });
  const notProject = path.join(home, 'JustAFolder');
  fs.mkdirSync(notProject);
  const { events, calls } = await runProject(t, { action: 'open', path: notProject }, { workspace, consentGranted: true });
  assert.equal(refused(events).reason, `There is no Unity project at ${notProject} — a Unity project folder holds Assets/ and ProjectSettings/ProjectVersion.txt.`);
  assert.equal(calls.length, 0);
  assert.equal(workspace.isLinked(notProject), false);
});

test('open-anywhere: unity.project create with a path creates the folder and the project in it', async (t) => {
  const home = fs.realpathSync(scratch(t));
  const workspace = createWorkspace({ projectsDir: path.join(home, 'Unity') });
  const parent = path.join(home, 'My Games', 'Unity');
  const { calls } = await runProject(t, { action: 'create', name: 'Placed', path: parent }, { workspace, consentGranted: true });
  const create = calls.find((call) => call.args[0] === 'projects' && call.args[1] === 'create');
  assert.ok(create, 'projects create ran');
  assert.equal(create.args[create.args.indexOf('--output-dir') + 1], parent);
  assert.ok(fs.statSync(path.join(parent, 'Placed', 'Assets')).isDirectory());
});
